import {
  isTrustedIssueAuthor,
  parseIssueNumberFromRunKey,
  REPO_WORK_LIMIT,
  SLOTS_KEPT_FOR_FIXES,
  type RepoPolicy,
  TOTAL_WORK_LIMIT,
  WORKFLOW_LABELS,
} from "../config.ts";
import {
  clearWorkingLabel,
  editIssueLabels,
  extractIssueCommentLinks,
  type GhIssueWithComments,
  type MilestoneGateIndex,
  tryLoadMilestoneGateIndex,
  tryViewIssueComment,
} from "../github.ts";
import {
  formatLinkedComments,
  type LinkedComment,
  MAX_LINKED_COMMENTS,
  withPartialWorkNotice,
  withStaleBunNotice,
  withStaleRustNotice,
} from "../prompts.ts";
import {
  checkRouteForStage,
  formatSleepDuration,
  isInterruptedTurnError,
  isQuotaOrRateLimitError,
  MAX_QUOTA_WAIT_ROUNDS,
  PROVIDER_ROUTE_IDS,
  type ModelTier,
  type ProviderRouteId,
  QUOTA_RATE_LIMIT_COOLDOWN_MS,
  QUOTA_UNKNOWN_RESET_WAIT_MS,
  RouteCheckSchema,
  type RouteDecision,
} from "../routing.ts";
import {
  type ProvisionedWorktree,
  ProvisionedWorktreeSchema,
  discardFailedWorktree,
  provisionWritableWorktree,
  type WritableWorktreeSpec,
} from "../worktree.ts";

export function isActiveStatus(status: T3WorkflowTypes.RunSummary["status"]): boolean {
  return status === "running" || status === "waiting" || status === "paused";
}

/** Skips by `implement` and `to-tickets` that only mean the issue has to wait for other work. */
const WAITING_SKIP = /is blocked by #|is held by its milestone gate|is held by file overlap/;

/**
 * The key for starting an issue's next run, or null when this state of the issue already had its run.
 *
 * Keys name the issue's `updatedAt`, which a closing blocker doesn't change. A run that was skipped
 * only because the issue had to wait must not use up the key, or the issue would never start. Start
 * the run only once the blockers are known to be closed.
 */
export function nextIssueRunKey(
  issueKey: string,
  existing: ReadonlyArray<T3WorkflowTypes.RunSummary>,
): string | null {
  if (existing.some((run) => isActiveStatus(run.status))) return null;
  const attempts = existing.filter(
    (run) => run.key === issueKey || run.key.startsWith(`${issueKey}/retry-`),
  );
  if (attempts.length === 0) return issueKey;
  const onlyWaited = attempts.every(
    (run) => run.status === "skipped" && WAITING_SKIP.test(run.detail ?? ""),
  );
  return onlyWaited ? `${issueKey}/retry-${attempts.length}` : null;
}

/** `M2`, `m2`, `M2 Local daily driver` -> 2. */
export function parseMilestoneOrdinal(value: string | undefined): number | null {
  const match = /^M(\d+)\b/i.exec((value ?? "").trim());
  return match ? Number(match[1]) : null;
}

/**
 * The open `M<n-1> accepted` gate that holds a ticket in milestone `M<n>`, or `null` when the
 * ticket has no `M<n>` milestone or the previous milestone has no open gate. Gates are enforced
 * here (by the dispatcher and `to-tickets`' own queueing) rather than as `blocked_by` edges,
 * because GitHub caps an issue at 100 blocking relations.
 */
export function openPreviousMilestoneGate(
  milestoneTitle: string | undefined,
  index: MilestoneGateIndex,
): number | null {
  const n = parseMilestoneOrdinal(milestoneTitle);
  if (n === null) return null;
  for (const gate of index.gates) {
    if (parseMilestoneOrdinal(gate.title) === n - 1 && gate.state.toUpperCase() === "OPEN") {
      return gate.number;
    }
  }
  return null;
}

/**
 * Gate state for holding tickets: `undefined` for a repo without `milestoneGates`, `"unknown"`
 * when GitHub couldn't be read (hold every ticket that has a milestone), else the gate index.
 */
export type DispatchGates = MilestoneGateIndex | "unknown" | undefined;

/** Loads `DispatchGates` once per repo per pass. */
export function loadDispatchGates(policy: {
  readonly repo: string;
  readonly milestoneGates?: boolean;
}): T3WorkflowTypes.Effect<DispatchGates> {
  return Effect.gen(function* () {
    if (!policy.milestoneGates) return undefined;
    return (yield* tryLoadMilestoneGateIndex(policy.repo)) ?? "unknown";
  });
}

/**
 * Whether an open `M<n-1> accepted` gate holds this issue back from implementation. The owner's
 * `start-early` label lifts only this hold: a `blocked_by` link, also one to a gate issue, still counts.
 */
export function isHeldByMilestoneGate(
  issue: { readonly milestone?: string; readonly labels: ReadonlyArray<string> },
  gates: DispatchGates,
): boolean {
  if (gates === undefined || issue.labels.includes(WORKFLOW_LABELS.startEarly)) return false;
  if (gates === "unknown") return parseMilestoneOrdinal(issue.milestone) !== null;
  return openPreviousMilestoneGate(issue.milestone, gates) !== null;
}

/**
 * Whether an issue's own state, labels, author, and milestone gate let the dispatcher start it
 * (`to-tickets` for a `spec`, `implement` otherwise). Callers also check relations, claiming PRs,
 * parent specs, and run keys (`nextIssueRunKey`).
 */
export function canStartIssue(
  issue: {
    readonly state: string;
    readonly author: string;
    readonly labels: ReadonlyArray<string>;
    readonly milestone?: string;
  },
  policy: RepoPolicy,
  gates: DispatchGates,
  options?: { readonly implementOnly?: boolean; readonly hasActiveRun?: boolean },
): boolean {
  if (issue.state !== "OPEN" || !issue.labels.includes(WORKFLOW_LABELS.readyForAgent)) return false;
  const isSpec = issue.labels.includes(WORKFLOW_LABELS.spec);
  if (options?.implementOnly && isSpec) return false;
  // Specs go to `to-tickets`, which isn't gated (see triage), so only implementable tickets are held.
  if (!isSpec && isHeldByMilestoneGate(issue, gates)) return false;
  if (!isTrustedIssueAuthor(issue, policy)) return false;
  if (issue.labels.includes(WORKFLOW_LABELS.specSplit)) return false;
  if (
    !options?.hasActiveRun &&
    (issue.labels.includes(WORKFLOW_LABELS.agentWorking) ||
      issue.labels.includes(WORKFLOW_LABELS.agentWaiting))
  ) {
    return false;
  }
  return true;
}

/**
 * The brief section for the comments the tickets' bodies link, or "". `context` is the issue text the
 * brief already holds. Links inside the fetched comments are not followed. `maxChars` is
 * `formatLinkedComments`'s.
 */
export function loadLinkedComments(
  policy: RepoPolicy,
  tickets: ReadonlyArray<Pick<GhIssueWithComments, "number" | "body" | "comments">>,
  context: string,
  maxChars?: number,
): T3WorkflowTypes.Effect<string> {
  return Effect.gen(function* () {
    const linked = new Map<string, LinkedComment>();
    for (const ticket of tickets) {
      for (const link of extractIssueCommentLinks(ticket.body, [policy.repo, ...(policy.formerRepos ?? [])])) {
        if (!linked.has(link.commentId)) linked.set(link.commentId, { ticketNumber: ticket.number, link });
      }
    }
    const found: LinkedComment[] = [];
    let lookups = 0;
    for (const each of linked.values()) {
      const anchor = `#issuecomment-${each.link.commentId}`;
      const loaded = tickets.flatMap((ticket) => ticket.comments).find((comment) => comment.url.endsWith(anchor));
      if (loaded) {
        found.push({ ...each, comment: loaded });
      } else if (lookups < MAX_LINKED_COMMENTS) {
        lookups++;
        found.push({ ...each, comment: yield* tryViewIssueComment(policy.repo, each.link.commentId) });
      } else {
        found.push(each);
      }
    }
    return formatLinkedComments(policy, found, context, maxChars);
  });
}
function workingClaimKey(repo: string, issueNumber: number): string {
  return `working-claim/${repo}#${issueNumber}`;
}

function WorkingClaimSchema() {
  return Schema.Struct({ runId: Schema.String });
}

export function claimWorkingLabel(
  repo: string,
  issueNumber: number,
  runId: string,
): T3WorkflowTypes.Effect<void> {
  return Effect.gen(function* () {
    yield* T3.store
      .entry(workingClaimKey(repo, issueNumber), WorkingClaimSchema())
      .set({ runId });
    yield* editIssueLabels(repo, issueNumber, { add: [WORKFLOW_LABELS.agentWorking] });
  });
}

export function releaseWorkingClaim(
  repo: string,
  issueNumber: number,
  runId: string,
): T3WorkflowTypes.Effect<void> {
  return Effect.gen(function* () {
    const entry = T3.store.entry(workingClaimKey(repo, issueNumber), WorkingClaimSchema());
    const current = yield* entry.get;
    if (Option.isSome(current) && current.value.runId === runId) {
      yield* entry.delete;
    }
  });
}

export function ownsWorkingClaim(
  repo: string,
  issueNumber: number,
  runId: string,
): T3WorkflowTypes.Effect<boolean> {
  return Effect.gen(function* () {
    const current = yield* T3.store
      .entry(workingClaimKey(repo, issueNumber), WorkingClaimSchema())
      .get;
    return Option.isSome(current) && current.value.runId === runId;
  });
}

/**
 * True when no run holds the issue's claim. A claim is always stored before its `agent-working` label is
 * added, so a label without one is left over from a server stop that lost the stored claim.
 */
export function isWorkingClaimMissing(
  repo: string,
  issueNumber: number,
): T3WorkflowTypes.Effect<boolean> {
  return Effect.gen(function* () {
    const current = yield* T3.store
      .entry(workingClaimKey(repo, issueNumber), WorkingClaimSchema())
      .get;
    return Option.isNone(current);
  });
}

export function clearWorkingLabelIfOwned(
  repo: string,
  issueNumber: number,
  runId: string,
): T3WorkflowTypes.Effect<void> {
  return Effect.gen(function* () {
    const entry = T3.store.entry(workingClaimKey(repo, issueNumber), WorkingClaimSchema());
    const current = yield* entry.get;
    if (!Option.isSome(current) || current.value.runId !== runId) {
      return;
    }
    yield* entry.delete;
    yield* clearWorkingLabel(repo, issueNumber);
  });
}

export function clearWorkingLabelOnEnd(
  payload: IssueTargetPayload,
  end: T3WorkflowTypes.WorkflowEndInfo,
): T3WorkflowTypes.Effect<void> {
  return clearWorkingLabelIfOwned(payload.repo, payload.issueNumber, end.id);
}

/** TTL for an in-flight local `pushAndCreatePr` claim (exact target SHA is recorded). */
export const PENDING_PUSH_HEAD_MOVE_TTL_MS = 2 * 60_000;
/**
 * TTL for an in-flight server-side `update-branch` claim (merge SHA isn't known ahead of time).
 * Covers `pullRequests.act("update-branch")` plus `waitForNewPrHead` (~30s) with margin, while
 * expiring well within one 3-minute dispatcher tick so a crashed run cannot block the PR.
 */
export const PENDING_UPDATE_BRANCH_HEAD_MOVE_TTL_MS = 90_000;
/** Grace window for a lagging GitHub PR view still reporting the pre-push SHA right after a push. */
export const PREVIOUS_HEAD_SHA_GRACE_MS = 60_000;

export interface ActivePrSha {
  readonly runId: string;
  readonly headSha: string;
  readonly previousHeadSha?: string;
  readonly previousHeadShaExpiresAt?: number;
}

export function activePrShaKey(policyId: string, prNumber: number): string {
  return `pr-active-sha/${policyId}/${prNumber}`;
}

export function ActivePrShaSchema() {
  return Schema.Struct({
    runId: Schema.String,
    headSha: Schema.String,
    previousHeadSha: Schema.optional(Schema.String),
    previousHeadShaExpiresAt: Schema.optional(Schema.Number),
  });
}

export interface PendingPrHeadMove {
  readonly runId: string;
  readonly fromHeadSha: string;
  readonly targetHeadSha?: string;
  readonly expiresAt: number;
}

export function pendingPrHeadMoveKey(policyId: string, prNumber: number): string {
  return `pr-pending-head-move/${policyId}/${prNumber}`;
}

export function PendingPrHeadMoveSchema() {
  return Schema.Struct({
    runId: Schema.String,
    fromHeadSha: Schema.String,
    targetHeadSha: Schema.optional(Schema.String),
    expiresAt: Schema.Number,
  });
}

export function claimPendingPrHeadMove(
  policyId: string,
  prNumber: number,
  claim: PendingPrHeadMove,
): T3WorkflowTypes.Effect<void> {
  return T3.store
    .entry(pendingPrHeadMoveKey(policyId, prNumber), PendingPrHeadMoveSchema())
    .set(claim);
}

export function clearPendingPrHeadMoveIfOwned(
  policyId: string,
  prNumber: number,
  runId: string,
): T3WorkflowTypes.Effect<void> {
  return T3.store.transaction(
    Effect.gen(function* () {
      const entry = T3.store.entry(
        pendingPrHeadMoveKey(policyId, prNumber),
        PendingPrHeadMoveSchema(),
      );
      const current = yield* entry.get;
      if (Option.isSome(current) && current.value.runId === runId) {
        yield* entry.delete;
      }
    }),
  );
}

export function recordActivePrShaAndClearPendingMove(
  policyId: string,
  prNumber: number,
  runId: string,
  headSha: string,
  fromHeadSha?: string,
  nowMs: number = Date.now(),
): T3WorkflowTypes.Effect<void> {
  return T3.store.transaction(
    Effect.gen(function* () {
      const nextActive: ActivePrSha =
        fromHeadSha && fromHeadSha !== headSha
          ? {
              runId,
              headSha,
              previousHeadSha: fromHeadSha,
              previousHeadShaExpiresAt: nowMs + PREVIOUS_HEAD_SHA_GRACE_MS,
            }
          : { runId, headSha };
      yield* T3.store.entry(activePrShaKey(policyId, prNumber), ActivePrShaSchema()).set(nextActive);
      const pendingEntry = T3.store.entry(
        pendingPrHeadMoveKey(policyId, prNumber),
        PendingPrHeadMoveSchema(),
      );
      const current = yield* pendingEntry.get;
      if (Option.isSome(current) && current.value.runId === runId) {
        yield* pendingEntry.delete;
      }
    }),
  );
}

export function readPrHeadOwnershipState(
  policyId: string,
  prNumber: number,
): T3WorkflowTypes.Effect<{
  readonly activeSha: ActivePrSha | null;
  readonly pendingMove: PendingPrHeadMove | null;
}> {
  return T3.store.transaction(
    Effect.gen(function* () {
      const pendingOpt = yield* T3.store
        .entry(pendingPrHeadMoveKey(policyId, prNumber), PendingPrHeadMoveSchema())
        .get;
      const activeOpt = yield* T3.store
        .entry(activePrShaKey(policyId, prNumber), ActivePrShaSchema())
        .get;
      return {
        activeSha: Option.isSome(activeOpt) ? activeOpt.value : null,
        pendingMove: Option.isSome(pendingOpt) ? pendingOpt.value : null,
      };
    }),
  );
}

/**
 * Whether `headSha` is already owned by an existing or in-progress `pr-lifecycle` run on the PR,
 * so the dispatcher must not cancel active runs or start a duplicate one for this head.
 */
export function isPrHeadCoveredByActiveRun(input: {
  readonly targetKey: string;
  readonly headSha: string;
  readonly prRuns: ReadonlyArray<T3WorkflowTypes.RunSummary>;
  readonly activeSha: ActivePrSha | null;
  readonly pendingMove: PendingPrHeadMove | null;
  readonly nowMs: number;
  readonly allowPreviousHeadGrace?: boolean;
}): boolean {
  if (input.prRuns.some((r) => r.key === input.targetKey)) {
    return true;
  }
  if (
    input.activeSha !== null &&
    input.prRuns.some((r) => r.id === input.activeSha!.runId && isActiveStatus(r.status))
  ) {
    if (input.activeSha.headSha === input.headSha) {
      return true;
    }
    if (
      input.allowPreviousHeadGrace &&
      input.activeSha.previousHeadSha === input.headSha &&
      input.activeSha.previousHeadShaExpiresAt !== undefined &&
      input.nowMs < input.activeSha.previousHeadShaExpiresAt
    ) {
      return true;
    }
  }
  if (
    input.pendingMove !== null &&
    input.nowMs < input.pendingMove.expiresAt &&
    input.prRuns.some((r) => r.id === input.pendingMove!.runId && isActiveStatus(r.status))
  ) {
    if (input.pendingMove.targetHeadSha !== undefined) {
      return input.pendingMove.targetHeadSha === input.headSha;
    }
    return true;
  }
  return false;
}

/**
 * Returns parent spec issue numbers whose `to-tickets` run is currently `running` or `paused`
 * (excluding `"waiting"` on human approval, where no sub-issues have been created yet), so
 * discovery/unblock loops never start `implement` on a child ticket before its `blocked_by`
 * edges finish wiring.
 */
export function findInFlightToTicketsParents(
  repo: string,
  registry: WorkflowRegistry,
): T3WorkflowTypes.Effect<ReadonlySet<number>> {
  return Effect.gen(function* () {
    const parents = new Set<number>();
    if (!registry.toTickets) return parents;
    const keyPrefix = `to-tickets/${repo}#`;
    const running = yield* T3.runs({
      workflow: registry.toTickets,
      status: "running",
      keyPrefix,
      limit: 50,
    });
    const paused = yield* T3.runs({
      workflow: registry.toTickets,
      status: "paused",
      keyPrefix,
      limit: 50,
    });
    for (const run of [...running, ...paused]) {
      const parentNum = parseIssueNumberFromRunKey(run.key, "to-tickets", repo);
      if (parentNum !== null) parents.add(parentNum);
    }
    return parents;
  });
}

/**
 * Extended auto-resume schedule for paused workflow runs.
 * Covers > 7 hours (well beyond a 5-hour quota window or transient outage, unlike T3's
 * 105-minute default) and automatically wakes already-paused runs that hit the 3-pause cap.
 */
export const WORKFLOW_RESUME_AFTER: ReadonlyArray<string> = [
  "5 minutes",
  "15 minutes",
  "30 minutes",
  "30 minutes",
  "1 hour",
  "1 hour",
  "1 hour",
  "1 hour",
  "1 hour",
  "1 hour",
];

const MAX_RATE_LIMIT_AGENT_RETRIES = 2;
const DEFAULT_AGENT_TIMEOUT = "45 minutes";
const DEFAULT_ANTIGRAVITY_QUIET_MS = 5 * 60_000;
const LONG_CHECK_QUIET_MS = 30 * 60_000;

function parseDurationMs(duration: string): number | null {
  const match =
    /^(\d+(?:\.\d+)?)\s*(ms|millis|millisecond|milliseconds|s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|week|weeks)$/i.exec(
      duration.trim(),
    );
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const unit = match[2].toLowerCase();
  if (unit === "w" || unit.startsWith("week")) return Math.round(amount * 7 * 86_400_000);
  if (unit === "d" || unit.startsWith("day")) return Math.round(amount * 86_400_000);
  if (unit === "h" || unit.startsWith("hr") || unit.startsWith("hour")) {
    return Math.round(amount * 3_600_000);
  }
  if (unit === "m" || unit.startsWith("min")) return Math.round(amount * 60_000);
  if (unit === "ms" || unit.startsWith("milli")) return Math.round(amount);
  return Math.round(amount * 1_000);
}

function providerRouteIdOf(model: T3WorkflowTypes.AgentModel): ProviderRouteId | undefined {
  if (model.instanceId === "claudeAgent") return "claudeAgent";
  if (model.instanceId !== "antigravity") return undefined;
  // Both agy routes share the instance; the model decides which quota pool a thread draws on.
  return model.model.startsWith("claude-") ? "antigravityClaude" : "antigravity";
}

/**
 * Passing `quiet` tells T3 Code's `WorkflowAgentThreads.result` to wait for
 * `run.output-submitted` across reactive wakeup turns (resetting on each wakeup turn and
 * completing immediately once `t3_submit_output` is called) instead of firing an immediate
 * `t3_submit_output` correction prompt on turn end.
 *
 * Antigravity ACP caps `run_command` synchronous wait at 10s (`WaitMsBeforeAsync <= 10000`), so
 * Antigravity threads always receive a 5-minute grace window by default. Non-coding `Claude`
 * runs omit `quiet` (both fresh and continued threads tagged `claudeAgent`) so genuinely idle
 * turns receive immediate correction prompts. Coding stages that run long verification checks
 * opt in with `longChecks: true` (for Claude's 10-minute foreground Bash limit as well as
 * Antigravity), extending the cap to 30 minutes on both providers: a full check can take 22
 * minutes after waiting 5 for a test slot. `quiet` is clamped to `timeout / 4`, so the three quiet
 * periods around two correction prompts fit inside the cumulative step `timeout`. A coding stage
 * therefore needs a timeout of at least 120 minutes to get the full grace.
 */
export function resolveAgentQuiet(options: {
  readonly timeout?: string;
  readonly model?: T3WorkflowTypes.AgentModel;
  readonly isContinuedThread?: boolean;
  readonly threadProvider?: ProviderRouteId;
  readonly longChecks?: boolean;
}): string | undefined {
  const needsBackgroundWakeGrace =
    options.longChecks === true ||
    (options.isContinuedThread
      ? options.threadProvider !== "claudeAgent"
      : options.model?.instanceId === "antigravity");
  if (!needsBackgroundWakeGrace) {
    return undefined;
  }
  const capMs = options.longChecks ? LONG_CHECK_QUIET_MS : DEFAULT_ANTIGRAVITY_QUIET_MS;
  const timeoutMs = parseDurationMs(options.timeout ?? DEFAULT_AGENT_TIMEOUT);
  const quietMs =
    timeoutMs !== null
      ? Math.max(1_000, Math.min(capMs, Math.floor(timeoutMs / 4)))
      : capMs;
  return formatSleepDuration(quietMs);
}

export interface IssueTargetPayload {
  readonly repo: string;
  readonly issueNumber: number;
  readonly reason?: string;
  readonly preferredProvider?: ProviderRouteId;
}

export interface PrTargetPayload {
  readonly repo: string;
  readonly prNumber: number;
  readonly headSha?: string;
  readonly implementThreadId?: string;
  readonly implementProvider?: ProviderRouteId;
  readonly reason?: string;
}

export interface WorkflowRegistry {
  triage?: T3WorkflowTypes.WorkflowDefinition<IssueTargetPayload, unknown>;
  toTickets?: T3WorkflowTypes.WorkflowDefinition<IssueTargetPayload, unknown>;
  implement?: T3WorkflowTypes.WorkflowDefinition<IssueTargetPayload, unknown>;
  prLifecycle?: T3WorkflowTypes.WorkflowDefinition<PrTargetPayload, unknown>;
  sweep?: T3WorkflowTypes.WorkflowDefinition<T3WorkflowTypes.TickPayload, unknown>;
  retro?: T3WorkflowTypes.WorkflowDefinition<T3WorkflowTypes.TickPayload, unknown>;
  archReview?: T3WorkflowTypes.WorkflowDefinition<T3WorkflowTypes.TickPayload, unknown>;
  dispatcher?: T3WorkflowTypes.WorkflowDefinition<T3WorkflowTypes.TickPayload, unknown>;
  cleanup?: T3WorkflowTypes.WorkflowDefinition<T3WorkflowTypes.TickPayload, unknown>;
  smoke?: T3WorkflowTypes.WorkflowDefinition<
    { readonly provider?: ProviderRouteId; readonly repo?: string },
    unknown
  >;
}

export function IssueTargetPayloadSchema() {
  return Schema.Struct({
    repo: Schema.String,
    issueNumber: Schema.Number,
    reason: Schema.optional(Schema.String),
    preferredProvider: Schema.optional(Schema.Literals(PROVIDER_ROUTE_IDS)),
  });
}

export function PrTargetPayloadSchema() {
  return Schema.Struct({
    repo: Schema.String,
    prNumber: Schema.Number,
    headSha: Schema.optional(Schema.String),
    implementThreadId: Schema.optional(Schema.String),
    implementProvider: Schema.optional(Schema.Literals(PROVIDER_ROUTE_IDS)),
    reason: Schema.optional(Schema.String),
  });
}

function waitForAvailableRoute(input: {
  readonly stepPrefix: string;
  readonly tier: ModelTier;
  readonly seed: string;
  readonly preferredProvider?: ProviderRouteId;
  readonly minInitialSleepMs?: number;
}): T3WorkflowTypes.Effect<RouteDecision> {
  return Effect.gen(function* () {
    const { step, sleep } = T3;
    let cooledDown = false;

    for (let attempt = 1; attempt <= MAX_QUOTA_WAIT_ROUNDS; attempt++) {
      const stepName = attempt === 1 ? `${input.stepPrefix}-route` : `${input.stepPrefix}-route-${attempt}`;
      const check = yield* step(
        stepName,
        { returns: RouteCheckSchema() },
        checkRouteForStage(input.tier, input.seed, input.preferredProvider),
      );

      if (check.primary !== null) {
        if (input.minInitialSleepMs && !cooledDown) {
          cooledDown = true;
          yield* sleep(
            `${input.stepPrefix}-quota-wait-${attempt}`,
            formatSleepDuration(input.minInitialSleepMs),
          );
          continue;
        }
        return {
          primary: check.primary,
          fallback: check.fallback,
          readings: check.readings,
        };
      }

      if (attempt >= MAX_QUOTA_WAIT_ROUNDS) {
        return yield* Effect.fail(
          new Error(check.waitReason ?? "Timed out waiting for available model quota"),
        );
      }

      cooledDown = true;
      yield* sleep(
        `${input.stepPrefix}-${check.waitFor ?? "quota"}-wait-${attempt}`,
        formatSleepDuration(check.waitMs ?? QUOTA_UNKNOWN_RESET_WAIT_MS),
      );
    }

    return yield* Effect.fail(new Error("Timed out waiting for available model quota"));
  });
}

export interface BeforeAgentLaunchResult {
  readonly skipReason: string | null;
  readonly brief?: string;
  readonly title?: string;
  readonly issue?: T3WorkflowTypes.IssueAddressByUrl;
}

export type RunAgentResult<A> =
  | {
      readonly outcome: "done";
      readonly value: A;
      readonly thread: T3WorkflowTypes.AgentThread;
      readonly provider?: ProviderRouteId;
    }
  | {
      readonly outcome: "failed";
      readonly reason: string;
      readonly thread?: T3WorkflowTypes.AgentThread;
    };

export interface RunAgentBaseInput<A> {
  readonly name: string;
  readonly tier: ModelTier;
  readonly seed: string;
  readonly preferredProvider?: ProviderRouteId;
  readonly project?: string;
  readonly thread?: T3WorkflowTypes.AgentThread;
  readonly threadProvider?: ProviderRouteId;
  readonly brief: string;
  readonly returns: T3WorkflowTypes.SchemaCodec<A>;
  readonly workspace?: T3WorkflowTypes.WorkspaceStrategy;
  readonly writableWorktree?: WritableWorktreeSpec;
  readonly runtimeMode?: T3WorkflowTypes.RuntimeMode;
  readonly interactionMode?: T3WorkflowTypes.InteractionMode;
  readonly title?: string;
  readonly issue?: T3WorkflowTypes.IssueAddressByUrl;
  readonly timeout?: string;
  /**
   * Extends `quiet` grace up to 30 minutes (still clamped to `timeout / 4`, so it takes a timeout
   * of 120 minutes) and enables it on Claude as well as Antigravity so backgrounded verification
   * checks finish without reminders.
   */
  readonly longChecks?: boolean;
  /**
   * Whether a fresh agent whose turn was cut short is retried like a quota error, which T3 reports
   * the same way. Off for runs whose journal may already hold such a failure without the retry.
   */
  readonly retryInterrupted?: boolean;
}

type SkippedAgentLaunch = { readonly outcome: "skipped"; readonly reason: string };

export function runAgentWithFallback<A>(
  input: RunAgentBaseInput<A>,
): T3WorkflowTypes.Effect<RunAgentResult<A>>;
export function runAgentWithFallback<A>(
  input: RunAgentBaseInput<A> & {
    readonly beforeLaunch: (stepPrefix: string) => T3WorkflowTypes.Effect<BeforeAgentLaunchResult>;
    /** Run `beforeLaunch` before fallback launches too, not only before each attempt's primary agent. */
    readonly beforeEachLaunch?: boolean;
  },
): T3WorkflowTypes.Effect<RunAgentResult<A> | SkippedAgentLaunch>;
export function runAgentWithFallback<A>(
  input: RunAgentBaseInput<A> & {
    readonly beforeLaunch?: (stepPrefix: string) => T3WorkflowTypes.Effect<BeforeAgentLaunchResult>;
    readonly beforeEachLaunch?: boolean;
  },
): T3WorkflowTypes.Effect<RunAgentResult<A> | SkippedAgentLaunch> {
  return Effect.gen(function* () {
    const { agent } = T3;
    const timeout = input.timeout ?? DEFAULT_AGENT_TIMEOUT;

    type ProviderTaggedAttempt = RunAgentResult<A> & { readonly provisioningFailed?: boolean };
    const attachProvider = (
      attempt:
        | { readonly outcome: "done"; readonly value: A; readonly thread: T3WorkflowTypes.AgentThread }
        | {
            readonly outcome: "failed";
            readonly reason: string;
            readonly thread?: T3WorkflowTypes.AgentThread;
            readonly provisioningFailed?: boolean;
          },
      provider: ProviderRouteId | undefined,
    ): ProviderTaggedAttempt =>
      attempt.outcome === "done" && provider !== undefined ? { ...attempt, provider } : attempt;

    // Continued threads keep their original model/project/modes; don't pass new-thread options.
    if (input.thread) {
      const continuedQuiet = resolveAgentQuiet({
        timeout,
        isContinuedThread: true,
        threadProvider: input.threadProvider,
        longChecks: input.longChecks,
      });
      const continuedOptions = {
        thread: input.thread,
        brief: input.brief,
        returns: input.returns,
        timeout,
        ...(continuedQuiet !== undefined ? { quiet: continuedQuiet } : {}),
      };

      let attempt = yield* agent.try(input.name, continuedOptions);
      for (let retry = 1; retry <= MAX_RATE_LIMIT_AGENT_RETRIES; retry++) {
        if (attempt.outcome === "done" || !isQuotaOrRateLimitError(attempt.reason)) {
          return attachProvider(attempt, input.threadProvider);
        }
        yield* waitForAvailableRoute({
          stepPrefix: `${input.name}-retry-${retry}`,
          tier: input.tier,
          seed: `${input.seed}:retry:${retry}`,
          // The thread stays on its provider, so its reserve applies to this follow-up work.
          preferredProvider: input.threadProvider ?? input.preferredProvider,
          minInitialSleepMs: QUOTA_RATE_LIMIT_COOLDOWN_MS,
        });
        attempt = yield* agent.try(`${input.name}-retry-${retry}`, continuedOptions);
      }
      return attachProvider(attempt, input.threadProvider);
    }

    type FreshLaunchAttempt =
      | {
          readonly outcome: "done";
          readonly value: A;
          readonly thread: T3WorkflowTypes.AgentThread;
        }
      | {
          readonly outcome: "failed";
          readonly reason: string;
          readonly thread?: T3WorkflowTypes.AgentThread;
          readonly provisioningFailed?: boolean;
        };

    const failedAttempts: ProvisionedWorktree[] = [];
    const launchFreshAgent = (
      agentStepName: string,
      model: T3WorkflowTypes.AgentModel,
      launch: {
        readonly brief: string;
        readonly title: string | undefined;
        readonly issue: T3WorkflowTypes.IssueAddressByUrl | undefined;
      },
    ): T3WorkflowTypes.Effect<FreshLaunchAttempt> =>
      Effect.gen(function* () {
        let workspace = input.workspace;
        let provisioned: ProvisionedWorktree | undefined;
        if (input.writableWorktree && input.project) {
          const provisionAttempt = yield* T3.step.try(
            `${agentStepName}-worktree`,
            {
              returns: ProvisionedWorktreeSchema(),
              retry: { times: 2, schedule: Schedule.exponential("3 seconds") },
            },
            provisionWritableWorktree({
              projectPath: input.project,
              stage: input.writableWorktree.stage,
              baseBranch: input.writableWorktree.baseBranch,
              branchSlug: input.writableWorktree.branchSlug,
            }),
          );
          if (provisionAttempt.outcome === "failed") {
            return {
              outcome: "failed" as const,
              reason: `worktree provisioning failed: ${provisionAttempt.reason}`,
              provisioningFailed: true,
            };
          }
          provisioned = provisionAttempt.value;
          workspace = {
            type: "existing_worktree" as const,
            worktreePath: provisioned.worktreePath,
            branch: provisioned.branch,
          };
        }

        const quiet = resolveAgentQuiet({ timeout, model, longChecks: input.longChecks });
        const agentAttempt = yield* agent.try(agentStepName, {
          project: input.project,
          brief: withStaleRustNotice(
            withStaleBunNotice(
              withPartialWorkNotice(launch.brief, failedAttempts),
              provisioned?.staleBun,
            ),
            provisioned?.staleRust,
          ),
          returns: input.returns,
          model,
          workspace,
          runtimeMode: input.runtimeMode,
          interactionMode: input.interactionMode,
          title: launch.title,
          issue: launch.issue,
          timeout,
          ...(quiet !== undefined ? { quiet } : {}),
        });

        // Clean up immediately when an attempt fails so rate-limit sleeps or quota timeouts never leak worktrees.
        if (agentAttempt.outcome !== "done" && provisioned && input.project) {
          yield* T3.step.try(
            `${agentStepName}-worktree-cleanup`,
            { returns: Schema.Void },
            discardFailedWorktree(input.project, provisioned),
          );
          failedAttempts.push(provisioned);
        }
        return agentAttempt;
      });

    const runFreshAttempt = (stepPrefix: string, seed: string, minInitialSleepMs?: number) =>
      Effect.gen(function* (): Generator<
        T3WorkflowTypes.Effect<any, any, any>,
        ProviderTaggedAttempt | SkippedAgentLaunch,
        any
      > {
        const route = yield* waitForAvailableRoute({
          stepPrefix,
          tier: input.tier,
          seed,
          preferredProvider: input.preferredProvider,
          minInitialSleepMs,
        });

        let brief = input.brief;
        let title = input.title;
        let issue = input.issue;
        const applyBeforeLaunch = (launchStepPrefix: string) =>
          Effect.gen(function* () {
            if (!input.beforeLaunch) return null;
            const pre = yield* input.beforeLaunch(launchStepPrefix);
            if (pre.skipReason !== null) {
              return { outcome: "skipped" as const, reason: pre.skipReason };
            }
            if (pre.brief !== undefined) brief = pre.brief;
            if (pre.title !== undefined) title = pre.title;
            if (pre.issue !== undefined) issue = pre.issue;
            return null;
          });

        const skippedPrimary = yield* applyBeforeLaunch(stepPrefix);
        if (skippedPrimary) return skippedPrimary;

        const primaryAttempt = yield* launchFreshAgent(stepPrefix, route.primary, {
          brief,
          title,
          issue,
        });
        if (
          primaryAttempt.outcome === "done" ||
          primaryAttempt.provisioningFailed ||
          !route.fallback
        ) {
          return attachProvider(primaryAttempt, providerRouteIdOf(route.primary));
        }

        if (input.beforeEachLaunch) {
          const skippedFallback = yield* applyBeforeLaunch(`${stepPrefix}-fallback`);
          if (skippedFallback) return skippedFallback;
        }

        const fallbackAttempt = yield* launchFreshAgent(`${stepPrefix}-fallback`, route.fallback, {
          brief,
          title: title ? `${title} (fallback)` : undefined,
          issue,
        });
        return attachProvider(fallbackAttempt, providerRouteIdOf(route.fallback));
      });

    let attempt = yield* runFreshAttempt(input.name, input.seed);
    for (let retry = 1; retry <= MAX_RATE_LIMIT_AGENT_RETRIES; retry++) {
      if (
        attempt.outcome === "done" ||
        attempt.outcome === "skipped" ||
        attempt.provisioningFailed ||
        !(
          isQuotaOrRateLimitError(attempt.reason) ||
          (input.retryInterrupted !== false && isInterruptedTurnError(attempt.reason))
        )
      ) {
        break;
      }
      attempt = yield* runFreshAttempt(
        `${input.name}-retry-${retry}`,
        `${input.seed}:retry:${retry}`,
        QUOTA_RATE_LIMIT_COOLDOWN_MS,
      );
    }
    if (attempt.outcome === "failed") {
      return {
        outcome: "failed" as const,
        reason: attempt.reason,
        ...(attempt.thread ? { thread: attempt.thread } : {}),
      };
    }
    return attempt;
  });
}

/** Runs an effect for its side effects only, for a step that returns `Schema.Void`. */
export function voided<A>(effect: T3WorkflowTypes.Effect<A>): T3WorkflowTypes.Effect<void> {
  return Effect.gen(function* () {
    yield* effect;
  });
}

/**
 * Runs a coding agent inside its repo's pool and the machine-wide one. Always take the repo's place
 * first, so two runs can never each hold the place the other needs.
 */
export function withCodingSlot<A>(
  repoId: string,
  body: T3WorkflowTypes.Effect<A>,
): T3WorkflowTypes.Effect<A> {
  return T3.within(
    `repo-work:${repoId}`,
    { limit: REPO_WORK_LIMIT },
    T3.within("coding-agents", { limit: TOTAL_WORK_LIMIT }, body),
  );
}

/**
 * `withCodingSlot` for an agent that starts a new ticket, which leaves `SLOTS_KEPT_FOR_FIXES` places in
 * both pools. Each extra pool is taken right before the one it guards, so a ticket that waits for the
 * machine never holds a repo place that a fix needs.
 */
export function withNewTicketSlot<A>(
  repoId: string,
  body: T3WorkflowTypes.Effect<A>,
): T3WorkflowTypes.Effect<A> {
  return T3.within(
    `new-tickets:${repoId}`,
    { limit: REPO_WORK_LIMIT - SLOTS_KEPT_FOR_FIXES },
    T3.within(
      `repo-work:${repoId}`,
      { limit: REPO_WORK_LIMIT },
      T3.within(
        "new-tickets",
        { limit: TOTAL_WORK_LIMIT - SLOTS_KEPT_FOR_FIXES },
        T3.within("coding-agents", { limit: TOTAL_WORK_LIMIT }, body),
      ),
    ),
  );
}
