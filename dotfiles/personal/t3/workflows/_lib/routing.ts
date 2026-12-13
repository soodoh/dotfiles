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

export function parseAiUsageSnapshot(
  raw: string,
  nowMs: number,
  providerKey: "anthropic" | "antigravity",
): ProviderUsageReading | null {
  try {
    const parsed = JSON.parse(raw) as {
      readonly generatedAt?: string | number;
      readonly providers?: ReadonlyArray<{
        readonly id?: string;
        readonly auth?: string;
        readonly stale?: boolean;
        readonly usedPercent?: number | null;
      }>;
      readonly hidden?: ReadonlyArray<{
        readonly id?: string;
        readonly auth?: string;
        readonly stale?: boolean;
        readonly usedPercent?: number | null;
      }>;
    };
    const generatedMs =
      typeof parsed.generatedAt === "number"
        ? parsed.generatedAt
        : typeof parsed.generatedAt === "string"
          ? Date.parse(parsed.generatedAt)
          : Number.NaN;
    if (!Number.isFinite(generatedMs) || nowMs - generatedMs > MAX_SNAPSHOT_AGE_MS) {
      return null;
    }
    const all = [...(parsed.providers ?? []), ...(parsed.hidden ?? [])];
    const entry = all.find((p) => p.id === providerKey);
    if (!entry) return null;
    if (entry.auth === "reauth_required" || entry.auth === "signed_out") {
      return {
        providerKey,
        status: "reauth_required",
        usedPercent: entry.usedPercent ?? null,
        source: "ai-usage snapshot",
      };
    }
    const used = typeof entry.usedPercent === "number" ? entry.usedPercent : null;
    return {
      providerKey,
      status: used !== null && used >= MAX_USAGE_PERCENT ? "exhausted" : "ok",
      usedPercent: used,
      source: "ai-usage snapshot",
    };
  } catch {
    return null;
  }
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
  const statusKey = process.env.CLIPROXY_USAGE_STATUS_KEY || process.env.CLIPROXYAPI_API_KEY;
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
  // When T3 Code stores the antigravity token under ~/.t3/userdata/providers/antigravity,
  // `agy` still reads its configured token or profile; failure degrades gracefully to `unknown`.
  try {
    const res = await runCommandAsync("agy", ["usage", "--json"], {
      timeoutMs: 15_000,
      allowFailure: true,
    });
    if (res.exitCode === 0 && res.stdout.trim().length > 0) {
      return parseAgyUsageJson(res.stdout);
    }
  } catch {
    // agy not on PATH or offline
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
