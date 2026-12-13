import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { runCommandAsync } from "./exec.ts";

export type ModelTier = "standard" | "strong";
export type ProviderRouteId = "claudeAgent" | "antigravity";

export interface RouteModelConfig {
  readonly id: ProviderRouteId;
  readonly providerKey: "anthropic" | "antigravity";
  readonly standard: T3WorkflowTypes.AgentModel;
  readonly strong: T3WorkflowTypes.AgentModel;
}

export interface ProviderUsageReading {
  readonly providerKey: "anthropic" | "antigravity";
  readonly status: "ok" | "exhausted" | "reauth_required" | "unknown";
  readonly usedPercent: number | null;
  readonly source: string;
}

export interface RouteDecision {
  readonly primary: T3WorkflowTypes.AgentModel;
  readonly fallback: T3WorkflowTypes.AgentModel | null;
  readonly readings: ReadonlyArray<ProviderUsageReading>;
}

export const MAX_USAGE_PERCENT = 90;
export const MAX_SNAPSHOT_AGE_MS = 30 * 60_000;

/**
 * Two configured personal subscriptions:
 * - `claudeAgent`: Claude Sonnet 5.5 / Opus 5.5 via CLIProxyAPI (`ANTHROPIC_BASE_URL`)
 * - `antigravity`: Gemini 4 Carbon / Neon via direct OAuth (`authMethod: "oauth-personal"`)
 */
export const ROUTE_CATALOG: ReadonlyArray<RouteModelConfig> = [
  {
    id: "claudeAgent",
    providerKey: "anthropic",
    standard: {
      instanceId: "claudeAgent",
      model: "claude-sonnet-5-5",
      options: [{ id: "effort", value: "high" }],
    },
    strong: {
      instanceId: "claudeAgent",
      model: "claude-opus-5-5",
      options: [{ id: "effort", value: "high" }],
    },
  },
  {
    id: "antigravity",
    providerKey: "antigravity",
    standard: {
      instanceId: "antigravity",
      model: "gemini-4-carbon-high",
    },
    strong: {
      instanceId: "antigravity",
      model: "gemini-4-neon-high",
    },
  },
];

export function modelForRoute(route: RouteModelConfig, tier: ModelTier): T3WorkflowTypes.AgentModel {
  return tier === "strong" ? route.strong : route.standard;
}

function stableHash(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/**
 * Pure route selector:
 * - Excludes routes whose usage reading is `exhausted` (>= maxPercent) or `reauth_required`.
 * - If all routes are explicitly exhausted/reauth_required, returns `null` (fail-closed).
 * - If multiple routes are eligible, balances uniformly using `seed` (or prefers confirmed
 *   healthy routes over `unknown` probes, and prefers lower utilization when spread >= 15%).
 */
export function chooseRoute(
  tier: ModelTier,
  readings: ReadonlyArray<ProviderUsageReading>,
  seed: string,
  preferredProvider?: ProviderRouteId,
  maxPercent: number = MAX_USAGE_PERCENT,
): RouteDecision | null {
  const byProvider = new Map(readings.map((r) => [r.providerKey, r]));

  const eligible = ROUTE_CATALOG.filter((route) => {
    const reading = byProvider.get(route.providerKey);
    if (!reading) return true;
    if (reading.status === "reauth_required" || reading.status === "exhausted") return false;
    if (reading.usedPercent !== null && reading.usedPercent >= maxPercent) return false;
    return true;
  });

  if (eligible.length === 0) {
    return null;
  }

  if (preferredProvider) {
    const forced = eligible.find((r) => r.id === preferredProvider);
    if (forced) {
      const other = eligible.find((r) => r.id !== forced.id);
      return {
        primary: modelForRoute(forced, tier),
        fallback: other ? modelForRoute(other, tier) : null,
        readings,
      };
    }
  }

  if (eligible.length === 1) {
    return {
      primary: modelForRoute(eligible[0], tier),
      fallback: null,
      readings,
    };
  }

  const [a, b] = eligible;
  const readingA = byProvider.get(a.providerKey);
  const readingB = byProvider.get(b.providerKey);

  // Prefer confirmed healthy readings over unknown probes when only one probe succeeded.
  if (readingA?.status === "ok" && readingB?.status === "unknown") {
    return {
      primary: modelForRoute(a, tier),
      fallback: modelForRoute(b, tier),
      readings,
    };
  }
  if (readingB?.status === "ok" && readingA?.status === "unknown") {
    return {
      primary: modelForRoute(b, tier),
      fallback: modelForRoute(a, tier),
      readings,
    };
  }

  // If both have fresh numeric usage and one has >= 15% more headroom, bias to the fresher pool.
  if (
    readingA?.status === "ok" &&
    readingA.usedPercent !== null &&
    readingB?.status === "ok" &&
    readingB.usedPercent !== null &&
    Math.abs(readingA.usedPercent - readingB.usedPercent) >= 15
  ) {
    const primaryRoute = readingA.usedPercent <= readingB.usedPercent ? a : b;
    const fallbackRoute = primaryRoute === a ? b : a;
    return {
      primary: modelForRoute(primaryRoute, tier),
      fallback: modelForRoute(fallbackRoute, tier),
      readings,
    };
  }

  // Otherwise distribute uniformly across eligible subscriptions using the deterministic seed.
  const index = stableHash(`${seed}:${tier}`) % eligible.length;
  const primaryRoute = eligible[index];
  const fallbackRoute = eligible[(index + 1) % eligible.length];
  return {
    primary: modelForRoute(primaryRoute, tier),
    fallback: modelForRoute(fallbackRoute, tier),
    readings,
  };
}

export function parseAgyUsageJson(raw: string): ProviderUsageReading {
  try {
    const parsed = JSON.parse(raw) as {
      readonly status?: string;
      readonly command?: {
        readonly data?: {
          readonly groups?: ReadonlyArray<{
            readonly name?: string;
            readonly buckets?: ReadonlyArray<{ readonly remaining_fraction?: number }>;
          }>;
        };
      };
    };
    const groups = parsed.command?.data?.groups ?? [];
    const geminiGroup =
      groups.find((g) => (g.name ?? "").toLowerCase().includes("gemini")) ?? groups[0];
    const fractions = (geminiGroup?.buckets ?? [])
      .map((b) => b.remaining_fraction)
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    if (fractions.length === 0) {
      return {
        providerKey: "antigravity",
        status: "unknown",
        usedPercent: null,
        source: "agy usage --json (no buckets)",
      };
    }
    const minRemaining = Math.min(...fractions);
    const usedPercent = Math.max(0, Math.min(100, (1 - minRemaining) * 100));
    return {
      providerKey: "antigravity",
      status: usedPercent >= MAX_USAGE_PERCENT ? "exhausted" : "ok",
      usedPercent: Math.round(usedPercent * 10) / 10,
      source: "agy usage --json",
    };
  } catch {
    return {
      providerKey: "antigravity",
      status: "unknown",
      usedPercent: null,
      source: "agy usage --json (parse error)",
    };
  }
}

interface SnapshotUsageWindow {
  readonly scoped?: boolean;
  readonly usedPercent?: number | null;
  readonly resetAt?: number | string | null;
}

interface SnapshotProviderEntry {
  readonly id?: string;
  readonly auth?: string;
  readonly stale?: boolean;
  readonly usedPercent?: number | null;
  readonly windows?: ReadonlyArray<SnapshotUsageWindow>;
  readonly accounts?: ReadonlyArray<{
    readonly windows?: ReadonlyArray<SnapshotUsageWindow>;
  }>;
}

function parseTimestampMs(value: number | string | null | undefined): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function maxWindowUsedPercent(
  windows: ReadonlyArray<SnapshotUsageWindow> | undefined,
  nowMs: number,
): number | null {
  if (!Array.isArray(windows) || windows.length === 0) return null;
  const active = windows.filter((w) => {
    if (typeof w.usedPercent !== "number" || !Number.isFinite(w.usedPercent)) return false;
    const resetMs = parseTimestampMs(w.resetAt);
    if (resetMs !== null && resetMs > 0 && resetMs <= nowMs) return false;
    return true;
  });
  if (active.length === 0) return null;
  const primary = active.filter((w) => w.scoped !== true);
  const chosen = primary.length > 0 ? primary : active;
  const maxUsed = Math.max(...chosen.map((w) => w.usedPercent as number));
  return Math.max(0, Math.min(100, Math.round(maxUsed * 10) / 10));
}

function extractEntryUsedPercent(entry: SnapshotProviderEntry, nowMs: number): number | null {
  if (typeof entry.usedPercent === "number" && Number.isFinite(entry.usedPercent)) {
    return Math.max(0, Math.min(100, Math.round(entry.usedPercent * 10) / 10));
  }
  if (Array.isArray(entry.accounts) && entry.accounts.length > 0) {
    const perAccount = entry.accounts
      .map((acct) => maxWindowUsedPercent(acct.windows, nowMs))
      .filter((v): v is number => v !== null);
    if (perAccount.length > 0) {
      // Across multiple accounts in a pool, effective headroom is governed by the least-used account.
      return Math.min(...perAccount);
    }
  }
  return maxWindowUsedPercent(entry.windows, nowMs);
}

export function parseAiUsageSnapshot(
  raw: string,
  nowMs: number,
  providerKey: "anthropic" | "antigravity",
): ProviderUsageReading | null {
  try {
    const parsed = JSON.parse(raw) as {
      readonly generatedAt?: string | number;
      readonly providers?: ReadonlyArray<SnapshotProviderEntry>;
      readonly hidden?: ReadonlyArray<SnapshotProviderEntry>;
    };
    const generatedMs = parseTimestampMs(parsed.generatedAt);
    if (generatedMs === null || nowMs - generatedMs > MAX_SNAPSHOT_AGE_MS) {
      return null;
    }
    const all = [...(parsed.providers ?? []), ...(parsed.hidden ?? [])];
    const entry = all.find((p) => p.id === providerKey);
    if (!entry) return null;
    const used = extractEntryUsedPercent(entry, nowMs);
    if (entry.auth === "reauth_required" || entry.auth === "signed_out") {
      return {
        providerKey,
        status: "reauth_required",
        usedPercent: used,
        source: "ai-usage snapshot",
      };
    }
    if (used === null) {
      return {
        providerKey,
        status: "unknown",
        usedPercent: null,
        source: "ai-usage snapshot (no windows)",
      };
    }
    return {
      providerKey,
      status: used >= MAX_USAGE_PERCENT ? "exhausted" : "ok",
      usedPercent: used,
      source: "ai-usage snapshot",
    };
  } catch {
    return null;
  }
}

function findT3AntigravityTokenPath(home: string): string | null {
  const userdata = path.join(process.env.T3CODE_HOME || path.join(home, ".t3"), "userdata");
  const providersRoot = path.join(userdata, "providers", "antigravity");
  if (!fs.existsSync(providersRoot)) return null;

  const defaultHash = crypto.createHash("sha256").update("antigravity").digest("hex");
  const direct = path.join(providersRoot, defaultHash, "antigravity-acp", "antigravity-oauth-token");
  if (fs.existsSync(direct)) return direct;

  try {
    for (const entry of fs.readdirSync(providersRoot)) {
      const candidate = path.join(providersRoot, entry, "antigravity-acp", "antigravity-oauth-token");
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch {
    // Ignore unreadable provider directories.
  }
  return null;
}

function readCliProxyStatusKey(): string | undefined {
  const fromEnv = process.env.CLIPROXY_USAGE_STATUS_KEY || process.env.CLIPROXYAPI_API_KEY;
  if (fromEnv && fromEnv.trim().length > 0) return fromEnv.trim();
  const secretFile = "/run/secrets/t3code_cli_proxy_api_key";
  try {
    if (fs.existsSync(secretFile)) {
      const token = fs.readFileSync(secretFile, "utf8").trim();
      if (token.length > 0) return token;
    }
  } catch {
    // Not running inside the t3code container with Docker secrets.
  }
  return undefined;
}

async function readAnthropicUsageAsync(nowMs: number): Promise<ProviderUsageReading> {
  const home = process.env.HOME || os.homedir();
  const snapshotPath =
    process.env.AI_USAGE_SNAPSHOT || path.join(home, ".cache", "ai-usage", "snapshot.json");
  if (fs.existsSync(snapshotPath)) {
    const fromSnapshot = parseAiUsageSnapshot(
      fs.readFileSync(snapshotPath, "utf8"),
      nowMs,
      "anthropic",
    );
    if (fromSnapshot) return fromSnapshot;
  }

  const statusUrl =
    process.env.CLIPROXY_USAGE_STATUS_URL || "http://cli-proxy-usage-status:8318/v1/provider-status";
  const statusKey = readCliProxyStatusKey();
  if (statusKey) {
    try {
      const response = await fetch(statusUrl, {
        headers: { Authorization: `Bearer ${statusKey}` },
        signal: AbortSignal.timeout(5_000),
      });
      if (response.ok) {
        const body = await response.text();
        const fromHttp = parseAiUsageSnapshot(body, nowMs, "anthropic");
        if (fromHttp) {
          return { ...fromHttp, source: statusUrl };
        }
      }
    } catch {
      // Usage sidecar may not be reachable or keyed for t3code yet; degrade gracefully.
    }
  }

  return {
    providerKey: "anthropic",
    status: "unknown",
    usedPercent: null,
    source: "unconfigured",
  };
}

async function readAntigravityUsageAsync(nowMs: number): Promise<ProviderUsageReading> {
  const home = process.env.HOME || os.homedir();
  const snapshotPath =
    process.env.AI_USAGE_SNAPSHOT || path.join(home, ".cache", "ai-usage", "snapshot.json");
  if (fs.existsSync(snapshotPath)) {
    const fromSnapshot = parseAiUsageSnapshot(
      fs.readFileSync(snapshotPath, "utf8"),
      nowMs,
      "antigravity",
    );
    if (fromSnapshot) return fromSnapshot;
  }

  // Probe direct personal Antigravity OAuth quota via `agy usage --json`.
  // T3 Code stores its isolated OAuth token under ~/.t3/userdata/providers/antigravity/<hash>/;
  // stage it into a private temp HOME with AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 just like ai-usage.
  let isolatedHome: string | undefined;
  try {
    const tokenPath = findT3AntigravityTokenPath(home);
    const agyEnv: Record<string, string | undefined> = {
      GEMINI_API_KEY: undefined,
      GOOGLE_API_KEY: undefined,
      GOOGLE_GEMINI_BASE_URL: undefined,
      AGY_ADC_AUTH: undefined,
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    };
    if (tokenPath) {
      isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "aw-agy-usage-"));
      fs.chmodSync(isolatedHome, 0o700);
      const cliDir = path.join(isolatedHome, ".gemini", "antigravity-cli");
      fs.mkdirSync(cliDir, { recursive: true, mode: 0o700 });
      const stagedToken = path.join(cliDir, "antigravity-oauth-token");
      fs.copyFileSync(tokenPath, stagedToken);
      fs.chmodSync(stagedToken, 0o600);
      agyEnv.HOME = isolatedHome;
      agyEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "1";
    }

    const res = await runCommandAsync("agy", ["usage", "--json"], {
      cwd: isolatedHome,
      env: agyEnv,
      timeoutMs: 20_000,
      allowFailure: true,
    });
    if (res.exitCode === 0 && res.stdout.trim().length > 0) {
      return parseAgyUsageJson(res.stdout);
    }
    const detail = `${res.stderr}\n${res.stdout}`;
    if (/please sign in|not logged in/i.test(detail)) {
      return {
        providerKey: "antigravity",
        status: "reauth_required",
        usedPercent: null,
        source: "agy usage --json (sign-in required)",
      };
    }
  } catch {
    // agy not on PATH or offline
  } finally {
    if (isolatedHome) {
      fs.rmSync(isolatedHome, { recursive: true, force: true });
    }
  }

  return {
    providerKey: "antigravity",
    status: "unknown",
    usedPercent: null,
    source: "unconfigured",
  };
}

export function selectModelForStage(
  tier: ModelTier,
  seed: string,
  preferredProvider?: ProviderRouteId,
): T3WorkflowTypes.Effect<RouteDecision> {
  return Effect.tryPromise({
    try: async () => {
      const nowMs = Date.now();
      const readings = await Promise.all([
        readAnthropicUsageAsync(nowMs),
        readAntigravityUsageAsync(nowMs),
      ]);
      const decision = chooseRoute(tier, readings, seed, preferredProvider);
      if (!decision) {
        const detail = readings
          .map((r) => `${r.providerKey}=${r.status}(${r.usedPercent ?? "?"}%)`)
          .join(", ");
        throw new Error(`All configured model routes are over budget or unavailable: ${detail}`);
      }
      return decision;
    },
    catch: (error) => (error instanceof Error ? error : new Error(String(error))),
  });
}

export const RouteDecisionSchema = () =>
  Schema.Struct({
    primary: Schema.Struct({
      instanceId: Schema.String,
      model: Schema.String,
      options: Schema.optional(
        Schema.Array(
          Schema.Struct({
            id: Schema.String,
            value: Schema.String,
          }),
        ),
      ),
    }),
    fallback: Schema.NullOr(
      Schema.Struct({
        instanceId: Schema.String,
        model: Schema.String,
        options: Schema.optional(
          Schema.Array(
            Schema.Struct({
              id: Schema.String,
              value: Schema.String,
            }),
          ),
        ),
      }),
    ),
    readings: Schema.Array(
      Schema.Struct({
        providerKey: Schema.Literals(["anthropic", "antigravity"]),
        status: Schema.Literals(["ok", "exhausted", "reauth_required", "unknown"]),
        usedPercent: Schema.NullOr(Schema.Number),
        source: Schema.String,
      }),
    ),
  });
