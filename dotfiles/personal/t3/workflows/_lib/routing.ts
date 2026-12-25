import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { MIN_FREE_DISK_BYTES } from "./config.ts";
import { runCommandAsync } from "./exec.ts";
import { resolveT3WorktreesRootDir } from "./worktree.ts";

export const MODEL_TIERS = ["small", "standard", "strong"] as const;
export type ModelTier = (typeof MODEL_TIERS)[number];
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
  readonly small: T3WorkflowTypes.AgentModel;
  readonly standard: T3WorkflowTypes.AgentModel;
  readonly strong: T3WorkflowTypes.AgentModel;
}

export interface ProviderUsageReading {
  readonly providerKey: UsagePoolKey;
  readonly status: "ok" | "exhausted" | "reauth_required" | "unknown";
  readonly usedPercent: number | null;
  readonly source: string;
  /** When the pool takes new work again, if it does not now. */
  readonly resetAtMs?: number | null;
  /** Not used up, but over its weekly limit: only a pinned provider's follow-up work may use it. */
  readonly reserved?: boolean;
  /** Allowance that is lost at `preferUntilMs` unless used before, so this pool goes first. */
  readonly prefer?: "expiring_reset" | "week_ends_soon";
  readonly preferUntilMs?: number;
  /** Weekly (non-session) window utilization and reset time, used for burn-rate pacing. */
  readonly weeklyUsedPercent?: number;
  readonly weeklyResetAtMs?: number | null;
  /** Short (5-hour) session window utilization, used to avoid starting turns right at a cap. */
  readonly sessionUsedPercent?: number;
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
  /** What the wait is for when it isn't AI quota. Absent in checks journaled before it existed. */
  readonly waitFor?: "disk";
}

const FULL_USAGE_PERCENT = 100;
/**
 * New work stops once a weekly window reads this full, which keeps a reserve for the owner and for
 * follow-up work. The limit is lifted when the reserve would go to waste: a banked reset expires
 * within `BANKED_RESET_HORIZON_MS`, or the week ends within `WEEK_END_HORIZON_MS`. 5-hour windows
 * have no reserve.
 */
export const WEEKLY_LIMIT_PERCENT = 95;
const BANKED_RESET_HORIZON_MS = 7 * 24 * 60 * 60_000;
const WEEK_END_HORIZON_MS = 12 * 60 * 60_000;
const WEEK_DURATION_MS = 7 * 24 * 60 * 60_000;
const MIN_BURN_RATE_HORIZON_MS = 15 * 60_000;
const BURN_RATE_BALANCE_RATIO = 0.85;
export const SESSION_SOFT_LIMIT_PERCENT = 90;
export const MAX_SNAPSHOT_AGE_MS = 30 * 60_000;
export const QUOTA_RESET_BUFFER_MS = 60_000;
export const QUOTA_MIN_WAIT_MS = 60_000;
export const QUOTA_MID_POLL_MS = 30 * 60_000;
export const QUOTA_LONG_POLL_MS = 60 * 60_000;
export const QUOTA_LONG_HORIZON_MS = 6 * 60 * 60_000;
export const QUOTA_UNKNOWN_RESET_WAIT_MS = 15 * 60_000;
export const QUOTA_RATE_LIMIT_COOLDOWN_MS = 15 * 60_000;
/** Covers a whole week even at the 15-minute interval: a run that hits this limit cannot resume. */
export const MAX_QUOTA_WAIT_ROUNDS = 800;
export const LOW_DISK_WAIT_MS = 10 * 60_000;

/**
 * Routes across two personal subscriptions and three quota pools:
 * - `claudeAgent`: Claude Sonnet 5.6 / Opus 5.6 via CLIProxyAPI (`ANTHROPIC_BASE_URL`)
 * - `antigravity`: Gemini Helium / Neon via direct OAuth (`authMethod: "oauth-personal"`)
 * - `antigravityClaude`: Claude Sonnet 5.5 / Opus 5.5 on the same agy OAuth, gated by
 *   agy's Claude/GPT pool rather than its Gemini pool
 *
 * agy models name their effort in the slug, as `agy models` lists them: T3 passes the slug through,
 * but drops a `thought_level` option it does not know for the model (it lists none for Helium).
 */
export const ROUTE_CATALOG: ReadonlyArray<RouteModelConfig> = [
  {
    id: "claudeAgent",
    providerKey: "anthropic",
    small: {
      instanceId: "claudeAgent",
      model: "claude-sonnet-5-6",
      options: [{ id: "effort", value: "medium" }],
    },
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
    small: {
      instanceId: "antigravity",
      model: "gemini-helium-high",
    },
    standard: {
      instanceId: "antigravity",
      model: "gemini-helium-xhigh",
    },
    strong: {
      instanceId: "antigravity",
      model: "gemini-4-neon-xhigh",
    },
  },
  {
    id: "antigravityClaude",
    providerKey: "antigravity-claude",
    small: {
      instanceId: "antigravity",
      model: "claude-sonnet-5-5-high",
    },
    standard: {
      instanceId: "antigravity",
      model: "claude-sonnet-5-5-high",
    },
    strong: {
      instanceId: "antigravity",
      model: "claude-opus-5-5-high",
    },
  },
];

/**
 * Routes switched off, for example while a provider has problems. Add an id to stop new work on that
 * route. The catalog keeps the entry, so recorded runs still decode.
 */
const DISABLED_ROUTE_IDS: ReadonlySet<ProviderRouteId> = new Set([]);

/** The routes live stages choose from. */
export const ACTIVE_ROUTES: ReadonlyArray<RouteModelConfig> = ROUTE_CATALOG.filter(
  (route) => !DISABLED_ROUTE_IDS.has(route.id),
);

/** Whether agent threads started on this route may still be continued. */
export function isActiveRoute(id: ProviderRouteId): boolean {
  return ACTIVE_ROUTES.some((route) => route.id === id);
}

export function modelForRoute(route: RouteModelConfig, tier: ModelTier): T3WorkflowTypes.AgentModel {
  return route[tier];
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

function isUsable(reading: ProviderUsageReading | undefined): boolean {
  if (!reading) return true;
  if (reading.status === "reauth_required" || reading.status === "exhausted") return false;
  return reading.usedPercent === null || reading.usedPercent < FULL_USAGE_PERCENT;
}

type PreferredUse = Pick<
  ProviderUsageReading,
  "prefer" | "preferUntilMs" | "usedPercent" | "weeklyUsedPercent" | "weeklyResetAtMs" | "sessionUsedPercent"
>;
const PREFER_ORDER = ["expiring_reset", "week_ends_soon"] as const;

function isSessionNearCap(reading: Pick<ProviderUsageReading, "sessionUsedPercent">): boolean {
  return (
    reading.sessionUsedPercent !== undefined &&
    reading.sessionUsedPercent >= SESSION_SOFT_LIMIT_PERCENT
  );
}

/**
 * Hourly weekly burn rate (% per hour) required to use the remaining weekly quota before reset.
 * An unstarted/reset-less weekly window defaults to a full 7-day horizon so active expiring pools
 * drain first.
 */
export function requiredBurnRatePerHour(
  reading: Pick<ProviderUsageReading, "usedPercent" | "weeklyUsedPercent" | "weeklyResetAtMs">,
  nowMs: number,
): number {
  const weeklyUsed = reading.weeklyUsedPercent ?? reading.usedPercent ?? 0;
  const remainingPercent = Math.max(0, FULL_USAGE_PERCENT - weeklyUsed);
  const remainingMs =
    reading.weeklyResetAtMs != null
      ? Math.max(MIN_BURN_RATE_HORIZON_MS, reading.weeklyResetAtMs - nowMs)
      : WEEK_DURATION_MS;
  return remainingPercent / (remainingMs / 3_600_000);
}

/** Sorts pools whose allowance would be lost first: expiring resets first, then week ends soon. */
function comparePreferred(a: PreferredUse, b: PreferredUse, nowMs: number): number {
  const rank = (r: PreferredUse) =>
    r.prefer ? PREFER_ORDER.indexOf(r.prefer) : PREFER_ORDER.length;
  const rankDiff = rank(a) - rank(b);
  if (rankDiff !== 0) return rankDiff;
  if (a.prefer === "expiring_reset") {
    return (a.preferUntilMs ?? 0) - (b.preferUntilMs ?? 0);
  }
  if (a.prefer === "week_ends_soon") {
    const sessionDiff = (isSessionNearCap(a) ? 1 : 0) - (isSessionNearCap(b) ? 1 : 0);
    if (sessionDiff !== 0) return sessionDiff;
    if (a.weeklyResetAtMs != null || b.weeklyResetAtMs != null) {
      const rateDiff = requiredBurnRatePerHour(b, nowMs) - requiredBurnRatePerHour(a, nowMs);
      if (rateDiff !== 0) return rateDiff;
    }
    return (a.preferUntilMs ?? 0) - (b.preferUntilMs ?? 0);
  }
  return 0;
}

/**
 * Pure route selector:
 * - New work skips routes whose quota pool is used up, `reserved`, or needs a sign-in.
 *   `preferredProvider` (a re-review by the first reviewer) may still use a reserved pool.
 * - If every route is excluded, returns `null` (fail-closed).
 * - Primary:
 *   1. Pools with allowance about to be lost (`expiring_reset`, then `week_ends_soon`).
 *   2. Pools whose 5-hour session window has headroom (`< SESSION_SOFT_LIMIT_PERCENT`) ahead of
 *      pools right against a 5-hour cap.
 *   3. Highest required weekly burn rate (`remaining% / hoursUntilReset`) so every subscription
 *      drains smoothly toward 100% before its reset, balanced uniformly across routes within
 *      `BURN_RATE_BALANCE_RATIO` of the top burn rate. Falls back to lowest raw `usedPercent`
 *      (within `HEADROOM_BIAS_PERCENT`) when no pool reports a weekly reset time.
 *   4. Pools whose usage is unknown.
 * - Fallback: the best remaining route, preferring another provider instance so one outage
 *   cannot take down both attempts.
 */
export function chooseRoute(
  tier: ModelTier,
  readings: ReadonlyArray<ProviderUsageReading>,
  seed: string,
  preferredProvider?: ProviderRouteId,
  routes: ReadonlyArray<RouteModelConfig> = ROUTE_CATALOG,
  nowMs: number = Date.now(),
): RouteDecision | null {
  const byProvider = new Map(readings.map((r) => [r.providerKey, r]));
  const readingFor = (route: RouteModelConfig) => byProvider.get(route.providerKey);

  const usable = routes.filter((route) => isUsable(readingFor(route)));
  const eligible = usable.filter((route) => readingFor(route)?.reserved !== true);
  const pinned = preferredProvider ? usable.find((r) => r.id === preferredProvider) : undefined;

  const confirmed = eligible.flatMap((route) => {
    const reading = readingFor(route);
    return isConfirmed(reading) ? [{ route, reading }] : [];
  });
  const useBurnRate = confirmed.some(({ reading }) => reading.weeklyResetAtMs != null);

  confirmed.sort((a, b) => {
    const prefDiff = comparePreferred(a.reading, b.reading, nowMs);
    if (prefDiff !== 0) return prefDiff;
    const sessionDiff =
      (isSessionNearCap(a.reading) ? 1 : 0) - (isSessionNearCap(b.reading) ? 1 : 0);
    if (sessionDiff !== 0) return sessionDiff;
    if (useBurnRate) {
      const rateDiff =
        requiredBurnRatePerHour(b.reading, nowMs) - requiredBurnRatePerHour(a.reading, nowMs);
      if (rateDiff !== 0) return rateDiff;
    }
    return a.reading.usedPercent - b.reading.usedPercent;
  });
  const ranked = [
    ...confirmed.map(({ route }) => route),
    ...eligible.filter((route) => !isConfirmed(readingFor(route))),
  ];

  const pickPrimary = (): RouteModelConfig | undefined => {
    if (pinned) return pinned;
    const best = confirmed[0]?.reading;
    if (!best) {
      return ranked[stableHash(`${seed}:${tier}`) % ranked.length];
    }
    if (best.prefer === "expiring_reset") return confirmed[0]!.route;

    const bestSessionHot = isSessionNearCap(best);
    const tierPool = confirmed.filter(
      ({ reading }) =>
        reading.prefer === best.prefer && isSessionNearCap(reading) === bestSessionHot,
    );

    if (best.prefer === "week_ends_soon") {
      if (!useBurnRate) return confirmed[0]!.route;
      const bestRate = requiredBurnRatePerHour(best, nowMs);
      const candidates = tierPool
        .filter(
          ({ reading }) =>
            requiredBurnRatePerHour(reading, nowMs) >= bestRate * BURN_RATE_BALANCE_RATIO,
        )
        .map(({ route }) => route);
      return candidates[stableHash(`${seed}:${tier}`) % candidates.length];
    }

    const candidates = useBurnRate
      ? (() => {
          const bestRate = requiredBurnRatePerHour(best, nowMs);
          return tierPool
            .filter(
              ({ reading }) =>
                requiredBurnRatePerHour(reading, nowMs) >= bestRate * BURN_RATE_BALANCE_RATIO,
            )
            .map(({ route }) => route);
        })()
      : tierPool
          .filter(({ reading }) => reading.usedPercent - best.usedPercent < HEADROOM_BIAS_PERCENT)
          .map(({ route }) => route);
    return candidates[stableHash(`${seed}:${tier}`) % candidates.length];
  };

  const primaryRoute = pickPrimary();
  if (!primaryRoute) return null;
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
              readonly id?: string;
              readonly window?: string;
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
        kind: (bucket.window ?? bucket.id ?? "").endsWith("5h") ? "session" : "weekly",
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
    return { providerKey: pool, ...summary, source: `agy usage --json (${label})` };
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
  readonly id?: string;
  readonly kind?: string;
  readonly scoped?: boolean;
  readonly usedPercent?: number | null;
  readonly resetAt?: number | string | null;
}

/** A banked limit reset, as the usage sidecar reports it. */
interface SnapshotBankedReset {
  readonly expiresAt?: number | null;
  readonly clears?: ReadonlyArray<string>;
  readonly givesBackWeekly?: boolean;
  readonly paused?: boolean;
}

interface SnapshotProviderEntry {
  readonly id?: string;
  readonly auth?: string;
  readonly stale?: boolean;
  readonly usedPercent?: number | null;
  readonly windows?: ReadonlyArray<SnapshotUsageWindow>;
  readonly accounts?: ReadonlyArray<{
    readonly windows?: ReadonlyArray<SnapshotUsageWindow>;
    /** `items` is absent while the banked resets could not be read, which lifts no limit. */
    readonly resets?: { readonly items?: ReadonlyArray<SnapshotBankedReset> };
  }>;
}

/** What a pool's or account's windows say about starting new work on it. */
type UsageSummary = Pick<
  ProviderUsageReading,
  "reserved" | "prefer" | "preferUntilMs" | "weeklyUsedPercent" | "weeklyResetAtMs" | "sessionUsedPercent"
> & {
  readonly status: "ok" | "exhausted";
  readonly usedPercent: number;
  readonly resetAtMs: number | null;
};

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

/** When the first banked reset that refills the whole week expires, if that is soon. */
function expiringResetAtMs(
  resets: ReadonlyArray<SnapshotBankedReset>,
  nowMs: number,
): number | null {
  const expiries = resets.flatMap((reset) => {
    const expiresAtMs = parseTimestampMs(reset.expiresAt);
    // A give-back reset returns only what some models used, not the week.
    const refillsWeek = reset.givesBackWeekly !== true && reset.clears?.includes("seven_day");
    return refillsWeek &&
      reset.paused !== true &&
      expiresAtMs !== null &&
      expiresAtMs > nowMs &&
      expiresAtMs - nowMs < BANKED_RESET_HORIZON_MS
      ? [expiresAtMs]
      : [];
  });
  return expiries.length > 0 ? Math.min(...expiries) : null;
}

function roundPercent(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

function summarizeWindows(
  windows: ReadonlyArray<SnapshotUsageWindow> | undefined,
  nowMs: number,
  bankedResets: ReadonlyArray<SnapshotBankedReset> = [],
): UsageSummary | null {
  const active = (windows ?? []).flatMap((w) => {
    if (typeof w.usedPercent !== "number" || !Number.isFinite(w.usedPercent)) return [];
    const resetAtMs = parseTimestampMs(w.resetAt);
    if (resetAtMs !== null && resetAtMs <= nowMs) return [];
    const session = w.kind === "session" || w.id === "five_hour";
    return [{ scoped: w.scoped === true, session, usedPercent: w.usedPercent, resetAtMs }];
  });
  if (active.length === 0) return null;
  const unscoped = active.filter((w) => !w.scoped);
  const chosen = unscoped.length > 0 ? unscoped : active;
  const maxUsed = Math.max(...chosen.map((w) => w.usedPercent));
  const sessionWindows = chosen.filter((w) => w.session);
  const weeklyWindows = chosen.filter((w) => !w.session);
  const sessionUsedPercent =
    sessionWindows.length > 0
      ? roundPercent(Math.max(...sessionWindows.map((w) => w.usedPercent)))
      : undefined;
  const primaryWeekly = [...weeklyWindows].sort(
    (a, b) =>
      b.usedPercent - a.usedPercent ||
      (a.resetAtMs ?? Infinity) - (b.resetAtMs ?? Infinity),
  )[0];

  const resetExpiresAtMs = expiringResetAtMs(bankedResets, nowMs);
  // When each window that blocks new work stops doing so; `null` when it does not say.
  const blockedUntil: Array<number | null> = [];
  let weekEndsAtMs: number | null = null;
  let full = false;
  for (const w of chosen) {
    const endsSoon =
      !w.session && w.resetAtMs !== null && w.resetAtMs - nowMs <= WEEK_END_HORIZON_MS;
    if (endsSoon) weekEndsAtMs = Math.min(weekEndsAtMs ?? Infinity, w.resetAtMs as number);
    if (w.usedPercent >= FULL_USAGE_PERCENT) {
      full = true;
      blockedUntil.push(w.resetAtMs);
    } else if (
      !w.session &&
      w.usedPercent >= WEEKLY_LIMIT_PERCENT &&
      !endsSoon &&
      resetExpiresAtMs === null
    ) {
      blockedUntil.push(w.resetAtMs === null ? null : w.resetAtMs - WEEK_END_HORIZON_MS);
    }
  }

  return {
    status: full ? "exhausted" : "ok",
    usedPercent: roundPercent(maxUsed),
    // New work can start only once EVERY blocking window lets it.
    resetAtMs:
      blockedUntil.length > 0 && blockedUntil.every((ms) => ms !== null)
        ? Math.max(...(blockedUntil as number[]))
        : null,
    ...(blockedUntil.length > 0 && !full ? { reserved: true } : {}),
    ...(resetExpiresAtMs !== null
      ? { prefer: "expiring_reset" as const, preferUntilMs: resetExpiresAtMs }
      : weekEndsAtMs !== null
        ? { prefer: "week_ends_soon" as const, preferUntilMs: weekEndsAtMs }
        : {}),
    ...(primaryWeekly
      ? {
          weeklyUsedPercent: roundPercent(primaryWeekly.usedPercent),
          weeklyResetAtMs: primaryWeekly.resetAtMs,
        }
      : {}),
    ...(sessionUsedPercent !== undefined ? { sessionUsedPercent } : {}),
  };
}

/** Combines the accounts of one pool, which serves work while any of its accounts can. */
function summarizeAccounts(
  accounts: ReadonlyArray<UsageSummary>,
  nowMs: number,
): UsageSummary | null {
  const open = accounts.filter((a) => a.status === "ok" && !a.reserved);
  const reserved = accounts.filter((a) => a.reserved);
  const group = open.length > 0 ? open : reserved.length > 0 ? reserved : accounts;
  const useBurnRate = open.length > 0 && open.some((a) => a.weeklyResetAtMs != null);
  const best = [...group].sort((a, b) => {
    if (open.length > 0) {
      const prefDiff = comparePreferred(a, b, nowMs);
      if (prefDiff !== 0) return prefDiff;
      const sessionDiff = (isSessionNearCap(a) ? 1 : 0) - (isSessionNearCap(b) ? 1 : 0);
      if (sessionDiff !== 0) return sessionDiff;
      if (useBurnRate) {
        const rateDiff = requiredBurnRatePerHour(b, nowMs) - requiredBurnRatePerHour(a, nowMs);
        if (rateDiff !== 0) return rateDiff;
      }
    }
    return a.usedPercent - b.usedPercent;
  })[0];
  if (!best) return null;
  const resets = open.length > 0 ? [] : accounts.flatMap((a) => a.resetAtMs ?? []);
  // With no open account, a full one about to be reset still says when to look again.
  const preferred = (open.length > 0 ? open : accounts)
    .filter((a) => a.prefer)
    .sort((a, b) => comparePreferred(a, b, nowMs))[0];
  return {
    status: best.status,
    usedPercent: best.usedPercent,
    resetAtMs: resets.length > 0 ? Math.min(...resets) : null,
    ...(best.reserved ? { reserved: true } : {}),
    ...(preferred ? { prefer: preferred.prefer, preferUntilMs: preferred.preferUntilMs } : {}),
    ...(best.weeklyUsedPercent !== undefined ? { weeklyUsedPercent: best.weeklyUsedPercent } : {}),
    ...(best.weeklyResetAtMs !== undefined ? { weeklyResetAtMs: best.weeklyResetAtMs } : {}),
    ...(best.sessionUsedPercent !== undefined
      ? { sessionUsedPercent: best.sessionUsedPercent }
      : {}),
  };
}

function extractEntryUsage(entry: SnapshotProviderEntry, nowMs: number): UsageSummary | null {
  if (entry.accounts?.some((acct) => (acct.windows?.length ?? 0) > 0)) {
    return summarizeAccounts(
      entry.accounts.flatMap(
        (acct) => summarizeWindows(acct.windows, nowMs, acct.resets?.items) ?? [],
      ),
      nowMs,
    );
  }
  if (entry.windows && entry.windows.length > 0) {
    return summarizeWindows(entry.windows, nowMs);
  }
  // A bare percentage may be the 5-hour window's, which has no reserve.
  return summarizeWindows([{ kind: "session", usedPercent: entry.usedPercent }], nowMs);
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
    return { providerKey, ...summary, source: "ai-usage snapshot" };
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
  const fromSnapshot = fs.existsSync(snapshotPath)
    ? parseAiUsageSnapshot(fs.readFileSync(snapshotPath, "utf8"), nowMs, "anthropic")
    : null;
  if (fromSnapshot && (fromSnapshot.weeklyResetAtMs != null || fromSnapshot.status !== "ok")) {
    return fromSnapshot;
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

  if (fromSnapshot) return fromSnapshot;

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
  if (fromSnapshot?.status === "reauth_required") {
    return forEachAntigravityPool(fromSnapshot);
  }

  // Probe agy directly so each pool (Gemini vs Claude/GPT) reports its own weekly utilization,
  // 5-hour session headroom, and reset timestamp; the snapshot only carries the tightest pool.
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
          ? `, ${r.reserved ? "available" : "resets"} ${new Date(r.resetAtMs).toISOString()}`
          : "";
      const reserveSuffix = r.reserved ? `, over the ${WEEKLY_LIMIT_PERCENT}% weekly limit` : "";
      return `${r.providerKey}=${r.status}(${r.usedPercent ?? "?"}%${reserveSuffix}${resetSuffix})`;
    })
    .join(", ");
}

/**
 * Pure route availability check for durable workflows:
 * - Returns an immediate route when any configured provider has headroom.
 * - Throws immediately when NO provider is quota-exhausted (e.g. all require re-auth),
 *   so operator attention is surfaced right away instead of sleeping indefinitely.
 * - Otherwise returns a wait decision with the next sleep interval derived from the
 *   earliest time a used-up or reserved pool takes work again. A used-up pool with an expiring
 *   banked reset is re-checked sooner, since that reset is spent as soon as it is full.
 */
export function evaluateRouteAvailability(
  tier: ModelTier,
  readings: ReadonlyArray<ProviderUsageReading>,
  seed: string,
  nowMs: number,
  preferredProvider?: ProviderRouteId,
  routes: ReadonlyArray<RouteModelConfig> = ROUTE_CATALOG,
): RouteCheckResult {
  const decision = chooseRoute(tier, readings, seed, preferredProvider, routes, nowMs);
  if (decision) {
    return {
      primary: decision.primary,
      fallback: decision.fallback,
      readings: decision.readings,
    };
  }

  const exhaustedReadings = readings.filter(
    (r) =>
      r.status === "exhausted" ||
      r.reserved === true ||
      (r.usedPercent !== null && r.usedPercent >= FULL_USAGE_PERCENT),
  );
  const detail = formatUsageReadings(readings);
  if (exhaustedReadings.length === 0) {
    throw new Error(`All configured model routes require attention: ${detail}`);
  }

  const futureResets = exhaustedReadings
    .map((r) => r.resetAtMs ?? null)
    .filter((ms): ms is number => ms !== null && Number.isFinite(ms) && ms > nowMs);
  const earliestResetAtMs = futureResets.length > 0 ? Math.min(...futureResets) : null;
  const resetSpendExpected = exhaustedReadings.some((r) => r.prefer === "expiring_reset");
  const waitMs = Math.min(
    computeQuotaWaitMs(earliestResetAtMs, nowMs),
    resetSpendExpected ? QUOTA_UNKNOWN_RESET_WAIT_MS : Infinity,
  );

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
export function readFreeWorktreeDiskBytes(): number | null {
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
    waitFor: "disk",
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
        ACTIVE_ROUTES,
        nowMs,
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
    reserved: Schema.optional(Schema.Boolean),
    prefer: Schema.optional(Schema.Literals(PREFER_ORDER)),
    preferUntilMs: Schema.optional(Schema.Number),
    weeklyUsedPercent: Schema.optional(Schema.Number),
    weeklyResetAtMs: Schema.optional(Schema.NullOr(Schema.Number)),
    sessionUsedPercent: Schema.optional(Schema.Number),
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
    waitFor: Schema.optional(Schema.Literals(["disk"])),
  });
