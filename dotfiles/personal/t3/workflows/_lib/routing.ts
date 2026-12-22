import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { MIN_FREE_DISK_BYTES } from "./config.ts";
import { runCommandAsync } from "./exec.ts";
import { resolveT3WorktreesRootDir } from "./worktree.ts";

export type ModelTier = "standard" | "strong";
export const PROVIDER_ROUTE_IDS = ["claudeAgent", "antigravity", "antigravityClaude"] as const;
export type ProviderRouteId = (typeof PROVIDER_ROUTE_IDS)[number];

/**
 * Independent quota pools gating routes:
 * - `anthropic`: the Claude subscription behind CLIProxyAPI
 * - `antigravity`: agy's Gemini pool (key kept for replay of recorded route checks)
 * - `antigravity-claude`: agy's separate Claude/GPT pool
 */
export const USAGE_POOL_KEYS = ["anthropic", "antigravity", "antigravity-claude"] as const;
export type UsagePoolKey = (typeof USAGE_POOL_KEYS)[number];
type AntigravityPoolKey = Exclude<UsagePoolKey, "anthropic">;

export interface RouteModelConfig {
  readonly id: ProviderRouteId;
  readonly providerKey: UsagePoolKey;
  readonly standard: T3WorkflowTypes.AgentModel;
  readonly strong: T3WorkflowTypes.AgentModel;
}

export interface ProviderUsageReading {
  readonly providerKey: UsagePoolKey;
  readonly status: "ok" | "exhausted" | "reauth_required" | "unknown";
  readonly usedPercent: number | null;
  readonly source: string;
  readonly resetAtMs?: number | null;
}

export interface RouteDecision {
  readonly primary: T3WorkflowTypes.AgentModel;
  readonly fallback: T3WorkflowTypes.AgentModel | null;
  readonly readings: ReadonlyArray<ProviderUsageReading>;
}

export interface RouteCheckResult {
  readonly primary: T3WorkflowTypes.AgentModel | null;
  readonly fallback: T3WorkflowTypes.AgentModel | null;
  readonly readings: ReadonlyArray<ProviderUsageReading>;
  readonly waitMs?: number;
  readonly resetAt?: string | null;
  readonly waitReason?: string;
}

/**
 * Agents start until a quota pool reads this full, then wait for its reset. Temporarily 100 at the
 * owner's request, to use the whole Claude subscription; set back to 90 to keep a reserve.
 */
export const MAX_USAGE_PERCENT = 100;
export const MAX_SNAPSHOT_AGE_MS = 30 * 60_000;
export const QUOTA_RESET_BUFFER_MS = 60_000;
export const QUOTA_MIN_WAIT_MS = 60_000;
export const QUOTA_MID_POLL_MS = 30 * 60_000;
export const QUOTA_LONG_POLL_MS = 60 * 60_000;
export const QUOTA_LONG_HORIZON_MS = 6 * 60 * 60_000;
export const QUOTA_UNKNOWN_RESET_WAIT_MS = 15 * 60_000;
export const QUOTA_RATE_LIMIT_COOLDOWN_MS = 15 * 60_000;
export const MAX_QUOTA_WAIT_ROUNDS = 200;
export const LOW_DISK_WAIT_MS = 10 * 60_000;

/**
 * Routes across two personal subscriptions and three quota pools:
 * - `claudeAgent`: Claude Sonnet 5.6 / Opus 5.6 via CLIProxyAPI (`ANTHROPIC_BASE_URL`)
 * - `antigravity`: Gemini 4 Carbon / Neon via direct OAuth (`authMethod: "oauth-personal"`)
 * - `antigravityClaude`: Claude Sonnet 5.5 / Opus 5.5 on the same agy OAuth, gated by
 *   agy's Claude/GPT pool rather than its Gemini pool
 */
export const ROUTE_CATALOG: ReadonlyArray<RouteModelConfig> = [
  {
    id: "claudeAgent",
    providerKey: "anthropic",
    standard: {
      instanceId: "claudeAgent",
      model: "claude-sonnet-5-6",
      options: [{ id: "effort", value: "high" }],
    },
    strong: {
      instanceId: "claudeAgent",
      model: "claude-opus-5-6",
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
  {
    id: "antigravityClaude",
    providerKey: "antigravity-claude",
    standard: {
      instanceId: "antigravity",
      model: "claude-sonnet-5-5",
    },
    strong: {
      instanceId: "antigravity",
      model: "claude-opus-5-5",
      options: [{ id: "thought_level", value: "high" }],
    },
  },
];

/**
 * Routes switched off for now: every agent runs on the Claude subscription (Sonnet 5.6 / Opus 5.6).
 * Remove an id to bring that route back. The catalog keeps the entries, so recorded runs still decode.
 */
const DISABLED_ROUTE_IDS: ReadonlySet<ProviderRouteId> = new Set(["antigravity", "antigravityClaude"]);

/** The routes live stages choose from. */
export const ACTIVE_ROUTES: ReadonlyArray<RouteModelConfig> = ROUTE_CATALOG.filter(
  (route) => !DISABLED_ROUTE_IDS.has(route.id),
);

/** Whether agent threads started on this route may still be continued. */
export function isActiveRoute(id: ProviderRouteId): boolean {
  return ACTIVE_ROUTES.some((route) => route.id === id);
}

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

const HEADROOM_BIAS_PERCENT = 15;

function isConfirmed(reading: ProviderUsageReading | undefined): reading is ProviderUsageReading & {
  readonly usedPercent: number;
} {
  return reading?.status === "ok" && reading.usedPercent !== null;
}

/**
 * Pure route selector:
 * - Excludes routes whose quota pool reading is `exhausted` (>= maxPercent) or `reauth_required`.
 * - If every route is excluded, returns `null` (fail-closed).
 * - Primary: prefers routes with confirmed healthy readings over `unknown` probes, then the
 *   routes within 15% of the most headroom, balanced uniformly across them using `seed`.
 * - Fallback: the best remaining route, preferring another provider instance so one outage
 *   cannot take down both attempts.
 */
export function chooseRoute(
  tier: ModelTier,
  readings: ReadonlyArray<ProviderUsageReading>,
  seed: string,
  preferredProvider?: ProviderRouteId,
  maxPercent: number = MAX_USAGE_PERCENT,
  routes: ReadonlyArray<RouteModelConfig> = ROUTE_CATALOG,
): RouteDecision | null {
  const byProvider = new Map(readings.map((r) => [r.providerKey, r]));
  const readingFor = (route: RouteModelConfig) => byProvider.get(route.providerKey);

  const eligible = routes.filter((route) => {
    const reading = readingFor(route);
    if (!reading) return true;
    if (reading.status === "reauth_required" || reading.status === "exhausted") return false;
    if (reading.usedPercent !== null && reading.usedPercent >= maxPercent) return false;
    return true;
  });

  if (eligible.length === 0) {
    return null;
  }

  // Confirmed routes by ascending usage, then unconfirmed probes in catalog order.
  const ranked = [
    ...eligible
      .filter((route) => isConfirmed(readingFor(route)))
      .sort((a, b) => (readingFor(a)?.usedPercent ?? 0) - (readingFor(b)?.usedPercent ?? 0)),
    ...eligible.filter((route) => !isConfirmed(readingFor(route))),
  ];

  const pickPrimary = (): RouteModelConfig => {
    const forced = preferredProvider ? eligible.find((r) => r.id === preferredProvider) : undefined;
    if (forced) return forced;
    const leastUsed = readingFor(ranked[0]);
    const candidates = isConfirmed(leastUsed)
      ? ranked.filter((route) => {
          const reading = readingFor(route);
          return (
            isConfirmed(reading) &&
            reading.usedPercent - leastUsed.usedPercent < HEADROOM_BIAS_PERCENT
          );
        })
      : ranked;
    return candidates[stableHash(`${seed}:${tier}`) % candidates.length];
  };

  const primaryRoute = pickPrimary();
  const remaining = ranked.filter((route) => route !== primaryRoute);
  const fallbackRoute =
    remaining.find((route) => route.standard.instanceId !== primaryRoute.standard.instanceId) ??
    remaining[0];

  return {
    primary: modelForRoute(primaryRoute, tier),
    fallback: fallbackRoute ? modelForRoute(fallbackRoute, tier) : null,
    readings,
  };
}

const AGY_POOL_GROUP_PATTERNS: Record<AntigravityPoolKey, RegExp> = {
  antigravity: /gemini/i,
  "antigravity-claude": /claude/i,
};

/**
 * Reads one agy quota pool (a `groups[]` entry such as "Gemini Models" or
 * "Claude and GPT models") from `agy usage --json`.
 */
export function parseAgyUsageJson(
  raw: string,
  nowMs: number = Date.now(),
  pool: AntigravityPoolKey = "antigravity",
): ProviderUsageReading {
  const label = pool === "antigravity" ? "Gemini" : "Claude/GPT";
  try {
    const parsed = JSON.parse(raw) as {
      readonly status?: string;
      readonly command?: {
        readonly data?: {
          readonly groups?: ReadonlyArray<{
            readonly name?: string;
            readonly displayName?: string;
            readonly display_name?: string;
            readonly buckets?: ReadonlyArray<{
              readonly disabled?: boolean;
              readonly remaining_fraction?: number | string;
              readonly remainingFraction?: number | string;
              readonly reset_time?: number | string | null;
              readonly resetTime?: number | string | null;
            }>;
          }>;
        };
      };
    };
    const groups = parsed.command?.data?.groups ?? [];
    const groupName = (g: (typeof groups)[number]) => g.name ?? g.displayName ?? g.display_name ?? "";
    const otherPools = Object.entries(AGY_POOL_GROUP_PATTERNS)
      .filter(([key]) => key !== pool)
      .map(([, pattern]) => pattern);
    // An unnamed lone group has always been read as the Gemini pool.
    const poolGroup =
      groups.find((g) => AGY_POOL_GROUP_PATTERNS[pool].test(groupName(g))) ??
      (pool === "antigravity"
        ? groups.find((g) => !otherPools.some((pattern) => pattern.test(groupName(g))))
        : undefined);
    const windows: SnapshotUsageWindow[] = [];
    for (const bucket of poolGroup?.buckets ?? []) {
      if (bucket.disabled === true) continue;
      const rawRemaining = bucket.remaining_fraction ?? bucket.remainingFraction;
      const remaining =
        typeof rawRemaining === "number"
          ? rawRemaining
          : typeof rawRemaining === "string" && rawRemaining.trim().length > 0
            ? Number(rawRemaining)
            : Number.NaN;
      if (!Number.isFinite(remaining)) continue;
      windows.push({
        scoped: false,
        usedPercent: Math.max(0, Math.min(100, (1 - remaining) * 100)),
        resetAt: bucket.reset_time ?? bucket.resetTime ?? null,
      });
    }
    const summary = summarizeWindows(windows, nowMs);
    if (!summary) {
      return {
        providerKey: pool,
        status: "unknown",
        usedPercent: null,
        resetAtMs: null,
        source: `agy usage --json (no ${label} buckets)`,
      };
    }
    return {
      providerKey: pool,
      status: summary.usedPercent >= MAX_USAGE_PERCENT ? "exhausted" : "ok",
      usedPercent: summary.usedPercent,
      resetAtMs: summary.resetAtMs,
      source: `agy usage --json (${label})`,
    };
  } catch {
    return {
      providerKey: pool,
      status: "unknown",
      usedPercent: null,
      resetAtMs: null,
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

interface UsageSummary {
  readonly usedPercent: number;
  readonly resetAtMs: number | null;
}

function parseTimestampMs(value: number | string | null | undefined): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    if (value <= 0) return null;
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric)) {
      if (numeric <= 0) return null;
      return numeric < 1e12 ? numeric * 1000 : numeric;
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function summarizeWindows(
  windows: ReadonlyArray<SnapshotUsageWindow> | undefined,
  nowMs: number,
  maxPercent: number = MAX_USAGE_PERCENT,
): UsageSummary | null {
  if (!Array.isArray(windows) || windows.length === 0) return null;
  const active: Array<{
    readonly scoped: boolean;
    readonly usedPercent: number;
    readonly resetAtMs: number | null;
  }> = [];
  for (const w of windows) {
    if (typeof w.usedPercent !== "number" || !Number.isFinite(w.usedPercent)) continue;
    const resetMs = parseTimestampMs(w.resetAt);
    if (resetMs !== null && resetMs <= nowMs) continue;
    active.push({
      scoped: w.scoped === true,
      usedPercent: w.usedPercent,
      resetAtMs: resetMs,
    });
  }
  if (active.length === 0) return null;
  const primary = active.filter((w) => !w.scoped);
  const chosen = primary.length > 0 ? primary : active;
  const maxUsed = Math.max(...chosen.map((w) => w.usedPercent));
  const usedPercent = Math.max(0, Math.min(100, Math.round(maxUsed * 10) / 10));

  // An exhausted account/pool regains capacity only once ALL blocking (>= maxPercent) windows reset.
  const blocking = chosen.filter((w) => w.usedPercent >= maxPercent);
  let resetAtMs: number | null = null;
  if (blocking.length > 0 && blocking.every((w) => w.resetAtMs !== null && w.resetAtMs > nowMs)) {
    resetAtMs = Math.max(...blocking.map((w) => w.resetAtMs as number));
  }
  return { usedPercent, resetAtMs };
}

function extractEntryUsage(
  entry: SnapshotProviderEntry,
  nowMs: number,
  maxPercent: number = MAX_USAGE_PERCENT,
): UsageSummary | null {
  if (
    Array.isArray(entry.accounts) &&
    entry.accounts.some((acct) => Array.isArray(acct.windows) && acct.windows.length > 0)
  ) {
    const perAccount = entry.accounts
      .map((acct) => summarizeWindows(acct.windows, nowMs, maxPercent))
      .filter((v): v is UsageSummary => v !== null);
    if (perAccount.length > 0) {
      // Across multiple accounts in a pool, effective headroom is governed by the least-used account,
      // and capacity returns as soon as the earliest exhausted account resets.
      const usedPercent = Math.min(...perAccount.map((acct) => acct.usedPercent));
      const knownResets = perAccount
        .filter((acct) => acct.usedPercent >= maxPercent && acct.resetAtMs !== null)
        .map((acct) => acct.resetAtMs as number);
      const resetAtMs =
        usedPercent >= maxPercent && knownResets.length > 0 ? Math.min(...knownResets) : null;
      return { usedPercent, resetAtMs };
    }
    return null;
  }
  if (Array.isArray(entry.windows) && entry.windows.length > 0) {
    return summarizeWindows(entry.windows, nowMs, maxPercent);
  }
  if (typeof entry.usedPercent === "number" && Number.isFinite(entry.usedPercent)) {
    return {
      usedPercent: Math.max(0, Math.min(100, Math.round(entry.usedPercent * 10) / 10)),
      resetAtMs: null,
    };
  }
  return null;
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
    const summary = extractEntryUsage(entry, nowMs);
    if (entry.auth === "reauth_required" || entry.auth === "signed_out") {
      return {
        providerKey,
        status: "reauth_required",
        usedPercent: summary?.usedPercent ?? null,
        resetAtMs: null,
        source: "ai-usage snapshot",
      };
    }
    if (!summary) {
      return {
        providerKey,
        status: "unknown",
        usedPercent: null,
        resetAtMs: null,
        source: "ai-usage snapshot (no windows)",
      };
    }
    return {
      providerKey,
      status: summary.usedPercent >= MAX_USAGE_PERCENT ? "exhausted" : "ok",
      usedPercent: summary.usedPercent,
      resetAtMs: summary.resetAtMs,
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

const ANTIGRAVITY_POOLS: ReadonlyArray<AntigravityPoolKey> = ["antigravity", "antigravity-claude"];

function forEachAntigravityPool(
  reading: Omit<ProviderUsageReading, "providerKey">,
): ProviderUsageReading[] {
  return ANTIGRAVITY_POOLS.map((providerKey) => ({ ...reading, providerKey }));
}

async function readAntigravityUsageAsync(nowMs: number): Promise<ProviderUsageReading[]> {
  const home = process.env.HOME || os.homedir();
  const snapshotPath =
    process.env.AI_USAGE_SNAPSHOT || path.join(home, ".cache", "ai-usage", "snapshot.json");
  const fromSnapshot = fs.existsSync(snapshotPath)
    ? parseAiUsageSnapshot(fs.readFileSync(snapshotPath, "utf8"), nowMs, "antigravity")
    : null;
  // The snapshot reports only agy's tightest pool, which settles every pool when it shows
  // headroom or a sign-in problem; otherwise ask agy which pool is short.
  if (fromSnapshot && (fromSnapshot.status === "ok" || fromSnapshot.status === "reauth_required")) {
    return forEachAntigravityPool(fromSnapshot);
  }

  const probed = await probeAgyUsageAsync(home, nowMs);
  if (probed) return probed;

  return forEachAntigravityPool(
    fromSnapshot ?? { status: "unknown", usedPercent: null, source: "unconfigured" },
  );
}

/** Per-pool quota of the direct personal Antigravity OAuth via `agy usage --json`. */
async function probeAgyUsageAsync(
  home: string,
  nowMs: number,
): Promise<ProviderUsageReading[] | null> {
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
      return ANTIGRAVITY_POOLS.map((pool) => parseAgyUsageJson(res.stdout, nowMs, pool));
    }
    const detail = `${res.stderr}\n${res.stdout}`;
    if (/please sign in|not logged in/i.test(detail)) {
      return forEachAntigravityPool({
        status: "reauth_required",
        usedPercent: null,
        source: "agy usage --json (sign-in required)",
      });
    }
  } catch {
    // agy not on PATH or offline
  } finally {
    if (isolatedHome) {
      fs.rmSync(isolatedHome, { recursive: true, force: true });
    }
  }
  return null;
}

/**
 * Computes how long a workflow should durably sleep before re-checking model quota:
 * - If a blocking window resets within 30 minutes, wakes ~1 minute after the reset.
 * - If a reset is within 6 hours (e.g. a 5-hour window), wakes every 30 minutes so early
 *   recovery (reset credits, alternate provider recovery) is picked up promptly, then lands
 *   on the exact reset time on the final segment.
 * - If a reset is more than 6 hours away (e.g. weekly limit), wakes hourly.
 * - If no reset timestamp is available, polls every 15 minutes.
 */
export function computeQuotaWaitMs(earliestResetAtMs: number | null, nowMs: number): number {
  if (earliestResetAtMs === null || !Number.isFinite(earliestResetAtMs)) {
    return QUOTA_UNKNOWN_RESET_WAIT_MS;
  }
  const remainingMs = earliestResetAtMs - nowMs;
  if (remainingMs <= 0) {
    return QUOTA_MIN_WAIT_MS;
  }
  const withBufferMs = remainingMs + QUOTA_RESET_BUFFER_MS;
  if (withBufferMs <= QUOTA_MID_POLL_MS) {
    return Math.max(QUOTA_MIN_WAIT_MS, Math.ceil(withBufferMs / 1000) * 1000);
  }
  if (remainingMs <= QUOTA_LONG_HORIZON_MS) {
    return QUOTA_MID_POLL_MS;
  }
  return QUOTA_LONG_POLL_MS;
}

export function formatSleepDuration(ms: number): string {
  const totalSeconds = Math.max(1, Math.ceil(ms / 1000));
  if (totalSeconds % 3600 === 0) {
    const hours = totalSeconds / 3600;
    return hours === 1 ? "1 hour" : `${hours} hours`;
  }
  if (totalSeconds % 60 === 0) {
    const minutes = totalSeconds / 60;
    return minutes === 1 ? "1 minute" : `${minutes} minutes`;
  }
  return totalSeconds === 1 ? "1 second" : `${totalSeconds} seconds`;
}

export function isQuotaOrRateLimitError(reason: string): boolean {
  return /\b(?:429|rate[\s_-]*limit(?:ed|s)?|usage[\s_-]*limit|quota(?:\s+exceeded|\s+exhausted)?|over\s+budget|too\s+many\s+requests|hit\s+your\s+limit|5[\s-]*hour\s+(?:window|limit))\b/i.test(
    reason,
  );
}

/**
 * T3 reports a turn that failed for any reason, a used-up quota included, only as this. Stopping a
 * thread by hand reads "stopped" instead, and is not matched.
 */
export function isInterruptedTurnError(reason: string): boolean {
  return /\bturn was cut short: failed\b/.test(reason);
}

export function formatUsageReadings(readings: ReadonlyArray<ProviderUsageReading>): string {
  return readings
    .map((r) => {
      const resetSuffix =
        r.resetAtMs !== null && r.resetAtMs !== undefined
          ? `, resets ${new Date(r.resetAtMs).toISOString()}`
          : "";
      return `${r.providerKey}=${r.status}(${r.usedPercent ?? "?"}%${resetSuffix})`;
    })
    .join(", ");
}

/**
 * Pure route availability check for durable workflows:
 * - Returns an immediate route when any configured provider has headroom.
 * - Throws immediately when NO provider is quota-exhausted (e.g. all require re-auth),
 *   so operator attention is surfaced right away instead of sleeping indefinitely.
 * - Otherwise returns a wait decision with the next sleep interval derived from the
 *   earliest exhausted provider reset timestamp.
 */
export function evaluateRouteAvailability(
  tier: ModelTier,
  readings: ReadonlyArray<ProviderUsageReading>,
  seed: string,
  nowMs: number,
  preferredProvider?: ProviderRouteId,
  maxPercent: number = MAX_USAGE_PERCENT,
  routes: ReadonlyArray<RouteModelConfig> = ROUTE_CATALOG,
): RouteCheckResult {
  const decision = chooseRoute(tier, readings, seed, preferredProvider, maxPercent, routes);
  if (decision) {
    return {
      primary: decision.primary,
      fallback: decision.fallback,
      readings: decision.readings,
    };
  }

  const exhaustedReadings = readings.filter(
    (r) => r.status === "exhausted" || (r.usedPercent !== null && r.usedPercent >= maxPercent),
  );
  const detail = formatUsageReadings(readings);
  if (exhaustedReadings.length === 0) {
    throw new Error(`All configured model routes require attention: ${detail}`);
  }

  const futureResets = exhaustedReadings
    .map((r) => r.resetAtMs ?? null)
    .filter((ms): ms is number => ms !== null && Number.isFinite(ms) && ms > nowMs);
  const earliestResetAtMs = futureResets.length > 0 ? Math.min(...futureResets) : null;
  const waitMs = computeQuotaWaitMs(earliestResetAtMs, nowMs);

  return {
    primary: null,
    fallback: null,
    readings,
    waitMs,
    resetAt: earliestResetAtMs !== null ? new Date(earliestResetAtMs).toISOString() : null,
    waitReason: `All configured model routes are over budget (${detail}); waiting ${formatSleepDuration(waitMs)}`,
  };
}

async function readAllUsageAsync(nowMs: number): Promise<ProviderUsageReading[]> {
  // Read only the pools an active route draws on: a disabled route's pool must not decide a wait.
  const active = new Set(ACTIVE_ROUTES.map((route) => route.providerKey));
  const [anthropic, antigravity] = await Promise.all([
    active.has("anthropic") ? readAnthropicUsageAsync(nowMs).then((r) => [r]) : [],
    ANTIGRAVITY_POOLS.some((pool) => active.has(pool)) ? readAntigravityUsageAsync(nowMs) : [],
  ]);
  return [...anthropic, ...antigravity].filter((reading) => active.has(reading.providerKey));
}

/** Free bytes on the worktrees' disk, or `null` when it can't be read. */
function readFreeWorktreeDiskBytes(): number | null {
  try {
    const stats = fs.statfsSync(resolveT3WorktreesRootDir());
    return stats.bavail * stats.bsize;
  } catch {
    return null;
  }
}

/** Turns an available route into a wait while the disk is low. An unreadable disk doesn't hold agents. */
export function holdRouteOnLowDisk(
  check: RouteCheckResult,
  freeBytes: number | null,
): RouteCheckResult {
  if (check.primary === null || freeBytes === null || freeBytes >= MIN_FREE_DISK_BYTES) return check;
  const freeGb = (freeBytes / 1024 ** 3).toFixed(1);
  return {
    primary: null,
    fallback: null,
    readings: check.readings,
    waitMs: LOW_DISK_WAIT_MS,
    waitReason: `Only ${freeGb} GB free on the worktrees' disk; waiting for ${MIN_FREE_DISK_BYTES / 1024 ** 3} GB`,
  };
}

export function checkRouteForStage(
  tier: ModelTier,
  seed: string,
  preferredProvider?: ProviderRouteId,
): T3WorkflowTypes.Effect<RouteCheckResult> {
  return Effect.tryPromise({
    try: async () => {
      const nowMs = Date.now();
      const readings = await readAllUsageAsync(nowMs);
      const check = evaluateRouteAvailability(
        tier,
        readings,
        seed,
        nowMs,
        preferredProvider,
        MAX_USAGE_PERCENT,
        ACTIVE_ROUTES,
      );
      return holdRouteOnLowDisk(check, readFreeWorktreeDiskBytes());
    },
    catch: (error) => (error instanceof Error ? error : new Error(String(error))),
  });
}

export function selectModelForStage(
  tier: ModelTier,
  seed: string,
  preferredProvider?: ProviderRouteId,
): T3WorkflowTypes.Effect<RouteDecision> {
  return Effect.tryPromise({
    try: async () => {
      const nowMs = Date.now();
      const readings = await readAllUsageAsync(nowMs);
      const decision = chooseRoute(
        tier,
        readings,
        seed,
        preferredProvider,
        MAX_USAGE_PERCENT,
        ACTIVE_ROUTES,
      );
      if (!decision) {
        const detail = formatUsageReadings(readings);
        throw new Error(`All configured model routes are over budget or unavailable: ${detail}`);
      }
      return decision;
    },
    catch: (error) => (error instanceof Error ? error : new Error(String(error))),
  });
}

const AgentModelSchema = () =>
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
  });

const ProviderUsageReadingSchema = () =>
  Schema.Struct({
    providerKey: Schema.Literals(USAGE_POOL_KEYS),
    status: Schema.Literals(["ok", "exhausted", "reauth_required", "unknown"]),
    usedPercent: Schema.NullOr(Schema.Number),
    source: Schema.String,
    resetAtMs: Schema.optional(Schema.NullOr(Schema.Number)),
  });

export const RouteDecisionSchema = () =>
  Schema.Struct({
    primary: AgentModelSchema(),
    fallback: Schema.NullOr(AgentModelSchema()),
    readings: Schema.Array(ProviderUsageReadingSchema()),
  });

export const RouteCheckSchema = () =>
  Schema.Struct({
    primary: Schema.NullOr(AgentModelSchema()),
    fallback: Schema.NullOr(AgentModelSchema()),
    readings: Schema.Array(ProviderUsageReadingSchema()),
    waitMs: Schema.optional(Schema.Number),
    resetAt: Schema.optional(Schema.NullOr(Schema.String)),
    waitReason: Schema.optional(Schema.String),
  });
