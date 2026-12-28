/**
 * Priority merge-turn queue and waiting-ticket count for `pr-lifecycle`.
 *
 * Counts distinct open non-milestone-gate tickets waiting behind a PR transitively through GitHub
 * `blocked_by`/`blocking` links and `start-hold/` file-overlap holds, and coordinates per-repo
 * merge-turn ordering in `T3.store` with starvation protection.
 */
import type { RepoPolicy } from "./config.ts";
import { isMilestoneGateTitle, tryListOpenDependents, tryViewIssue } from "./github.ts";
import { listStartHolds } from "./start-check.ts";

/** Hard bound on graph nodes expanded while counting waiting tickets for one PR. */
const MAX_WAITING_TICKET_LOOKUPS = 100;

/**
 * Maximum times an older waiting PR may be passed over by higher-dependent PRs before it is
 * promoted ahead of non-starving waiters.
 */
export const MAX_MERGE_PASS_OVERS = 2;

/**
 * Bounded durable wait timeout while waiting in the merge queue. Normal handoffs wake immediately
 * via `T3.signal`; this timeout bounds recovery if a holder stops/pauses/crashes without releasing.
 */
export const MERGE_TURN_WAIT_TIMEOUT = "2 minutes";

/** T3's maximum page size for `T3.runs` (matches `start-check.ts`). */
const RUN_LOOKUP_LIMIT = 500;
const PR_RUN_LOOKUP_LIMIT = 50;

export interface MergeQueueHolder {
  readonly runId: string;
  readonly prNumber: number;
  readonly turnSeq: number;
}

export interface MergeQueueWaiterRef {
  readonly runId: string;
  readonly enqueuedAt: number;
  readonly waitName: string;
}

export interface MergeQueueWaiter extends MergeQueueWaiterRef {
  readonly prNumber: number;
  readonly waitingTickets: number;
  readonly passedOver: number;
}

export interface MergeQueueState {
  readonly lastEnqueuedAt: number;
  readonly turnSeq: number;
  readonly holder: MergeQueueHolder | null;
  readonly waiters: ReadonlyArray<MergeQueueWaiter>;
}

export interface MergeQueueWakeTarget {
  readonly runId: string;
  readonly waitName: string;
  readonly turnSeq: number;
}

export interface MergeQueueClaimResult {
  readonly acquired: boolean;
  readonly wakeTarget: MergeQueueWakeTarget | null;
}

export interface MergeQueueAcquireRequest {
  readonly runId: string;
  readonly prNumber: number;
  readonly waitingTickets: number;
  readonly waitName: string;
}

export interface MergeQueuePrunedEntries {
  readonly deadHolder: { readonly runId: string; readonly turnSeq: number } | null;
  readonly deadWaiters: ReadonlyArray<MergeQueueWaiterRef>;
}

export const EMPTY_MERGE_QUEUE_STATE: MergeQueueState = {
  lastEnqueuedAt: 0,
  turnSeq: 0,
  holder: null,
  waiters: [],
};

// Schema factories: `Schema` is injected on globalThis at runtime by T3.
const MergeQueueWakeTargetSchema = () =>
  Schema.Struct({
    runId: Schema.String,
    waitName: Schema.String,
    turnSeq: Schema.Number,
  });

const MergeQueueClaimResultSchema = () =>
  Schema.Struct({
    acquired: Schema.Boolean,
    wakeTarget: Schema.NullOr(MergeQueueWakeTargetSchema()),
  });

const MergeQueueHolderSchema = () =>
  Schema.Struct({
    runId: Schema.String,
    prNumber: Schema.Number,
    turnSeq: Schema.Number,
  });

const MergeQueueWaiterSchema = () =>
  Schema.Struct({
    runId: Schema.String,
    prNumber: Schema.Number,
    waitingTickets: Schema.Number,
    passedOver: Schema.Number,
    enqueuedAt: Schema.Number,
    waitName: Schema.String,
  });

const MergeQueueStateSchema = () =>
  Schema.Struct({
    lastEnqueuedAt: Schema.Number,
    turnSeq: Schema.Number,
    holder: Schema.NullOr(MergeQueueHolderSchema()),
    waiters: Schema.Array(MergeQueueWaiterSchema()),
  });

const CompletedTurnsSchema = () => Schema.Array(Schema.String);

function mergeQueueKey(policy: Pick<RepoPolicy, "id">): string {
  return `merge-queue/${policy.id}`;
}

function completedTurnsKey(policy: Pick<RepoPolicy, "id">, runId: string): string {
  return `merge-turn-done/${policy.id}/${runId}`;
}

function waiterIdentityKey(waiter: MergeQueueWaiterRef): string {
  return `${waiter.runId}:${waiter.enqueuedAt}:${waiter.waitName}`;
}

function compareEnqueueOrder(
  a: Pick<MergeQueueWaiter, "enqueuedAt" | "prNumber" | "runId">,
  b: Pick<MergeQueueWaiter, "enqueuedAt" | "prNumber" | "runId">,
): number {
  return a.enqueuedAt - b.enqueuedAt || a.prNumber - b.prNumber || a.runId.localeCompare(b.runId);
}

/**
 * Comparator for picking the next merge-turn holder:
 * 1. Any waiter with `passedOver >= MAX_MERGE_PASS_OVERS` first (oldest enqueue, then lowest PR number).
 * 2. Otherwise highest `waitingTickets` (oldest enqueue, then lowest PR number).
 */
function compareMergeWaiters(a: MergeQueueWaiter, b: MergeQueueWaiter): number {
  const aStarving = a.passedOver >= MAX_MERGE_PASS_OVERS;
  const bStarving = b.passedOver >= MAX_MERGE_PASS_OVERS;
  if (aStarving !== bStarving) return aStarving ? -1 : 1;
  if (aStarving) return compareEnqueueOrder(a, b);
  return b.waitingTickets - a.waitingTickets || compareEnqueueOrder(a, b);
}

/** Returns the highest-priority waiter according to merge-turn priority and starvation rules, or null when empty. */
export function selectNextMergeWaiter(
  waiters: ReadonlyArray<MergeQueueWaiter>,
): MergeQueueWaiter | null {
  if (waiters.length === 0) return null;
  let best = waiters[0]!;
  for (let i = 1; i < waiters.length; i++) {
    const candidate = waiters[i]!;
    if (compareMergeWaiters(candidate, best) < 0) {
      best = candidate;
    }
  }
  return best;
}

function pruneDeadEntries(
  state: MergeQueueState,
  pruned: MergeQueuePrunedEntries,
): { readonly state: MergeQueueState; readonly changed: boolean } {
  const holderDead = Boolean(
    state.holder &&
      pruned.deadHolder &&
      state.holder.runId === pruned.deadHolder.runId &&
      state.holder.turnSeq === pruned.deadHolder.turnSeq,
  );
  const nextHolder = holderDead ? null : state.holder;
  const deadWaiterKeys =
    pruned.deadWaiters.length > 0
      ? new Set(pruned.deadWaiters.map(waiterIdentityKey))
      : null;
  const nextWaiters = deadWaiterKeys
    ? state.waiters.filter((w) => !deadWaiterKeys.has(waiterIdentityKey(w)))
    : state.waiters;
  const changed = holderDead || nextWaiters.length !== state.waiters.length;
  return changed
    ? { state: { ...state, holder: nextHolder, waiters: nextWaiters }, changed: true }
    : { state, changed: false };
}

function promoteNextHolder(
  state: MergeQueueState,
): { readonly state: MergeQueueState; readonly wakeTarget: MergeQueueWakeTarget | null } {
  if (state.holder !== null) return { state, wakeTarget: null };
  const winner = selectNextMergeWaiter(state.waiters);
  if (!winner) return { state, wakeTarget: null };
  const nextTurnSeq = state.turnSeq + 1;
  const remainingWaiters = state.waiters
    .filter((w) => w.runId !== winner.runId)
    .map((w) => (compareEnqueueOrder(w, winner) < 0 ? { ...w, passedOver: w.passedOver + 1 } : w));
  return {
    state: {
      ...state,
      turnSeq: nextTurnSeq,
      holder: { runId: winner.runId, prNumber: winner.prNumber, turnSeq: nextTurnSeq },
      waiters: remainingWaiters,
    },
    wakeTarget: { runId: winner.runId, waitName: winner.waitName, turnSeq: nextTurnSeq },
  };
}

/**
 * Pure transition for acquiring or polling a merge-turn reservation.
 * Keeps `enqueuedAt` and `passedOver` stable across polls while refreshing `waitName`,
 * and promotes a winner only when no live holder holds the turn.
 */
export function applyAcquireMergeTurn(
  initial: MergeQueueState,
  request: MergeQueueAcquireRequest,
  pruned: MergeQueuePrunedEntries,
  nowMs: number,
): {
  readonly state: MergeQueueState;
  readonly acquired: boolean;
  readonly wakeTarget: MergeQueueWakeTarget | null;
} {
  let { state } = pruneDeadEntries(initial, pruned);

  if (state.holder?.runId === request.runId) {
    const cleanedWaiters = state.waiters.filter((w) => w.runId !== request.runId);
    if (cleanedWaiters.length !== state.waiters.length) {
      state = { ...state, waiters: cleanedWaiters };
    }
    return { state, acquired: true, wakeTarget: null };
  }

  const existingIndex = state.waiters.findIndex((w) => w.runId === request.runId);
  if (existingIndex >= 0) {
    const existing = state.waiters[existingIndex]!;
    const updatedWaiters = [...state.waiters];
    updatedWaiters[existingIndex] = {
      ...existing,
      prNumber: request.prNumber,
      waitingTickets: request.waitingTickets,
      waitName: request.waitName,
    };
    state = { ...state, waiters: updatedWaiters };
  } else {
    const enqueuedAt = Math.max(nowMs, state.lastEnqueuedAt + 1);
    const waiter: MergeQueueWaiter = {
      runId: request.runId,
      prNumber: request.prNumber,
      waitingTickets: request.waitingTickets,
      passedOver: 0,
      enqueuedAt,
      waitName: request.waitName,
    };
    state = {
      ...state,
      lastEnqueuedAt: enqueuedAt,
      waiters: [...state.waiters, waiter],
    };
  }

  if (state.holder !== null) {
    return { state, acquired: false, wakeTarget: null };
  }

  const promoted = promoteNextHolder(state);
  if (promoted.wakeTarget?.runId === request.runId) {
    return { state: promoted.state, acquired: true, wakeTarget: null };
  }
  return { state: promoted.state, acquired: false, wakeTarget: promoted.wakeTarget };
}

/**
 * Pure transition for releasing a holder or removing a stopped/cancelled waiter, promoting the
 * next live waiter when the turn becomes free.
 */
export function applyReleaseMergeTurn(
  initial: MergeQueueState,
  runId: string,
  pruned: MergeQueuePrunedEntries,
): {
  readonly state: MergeQueueState;
  readonly wakeTarget: MergeQueueWakeTarget | null;
  readonly changed: boolean;
} {
  const afterPrune = pruneDeadEntries(initial, pruned);
  let state = afterPrune.state;
  let changed = afterPrune.changed;

  const withoutWaiter = state.waiters.filter((w) => w.runId !== runId);
  if (withoutWaiter.length !== state.waiters.length) {
    state = { ...state, waiters: withoutWaiter };
    changed = true;
  }

  if (state.holder?.runId === runId) {
    state = { ...state, holder: null };
    changed = true;
  }

  if (state.holder === null) {
    const promoted = promoteNextHolder(state);
    if (promoted.wakeTarget) {
      return { state: promoted.state, wakeTarget: promoted.wakeTarget, changed: true };
    }
  }

  return { state, wakeTarget: null, changed };
}

/**
 * Counts distinct open, non-milestone-gate tickets waiting behind `prNumber` and its linked closing
 * issues (`linkedNumbers`), transitively through GitHub `blocked_by`/`blocking` links and
 * `start-hold/<repo>#<issue>` file-overlap holds. Cycle-safe and best-effort: individual lookup
 * failures exclude only the unreadable edge/candidate and never throw.
 */
export function countWaitingTickets(
  policy: RepoPolicy,
  prNumber: number,
  linkedNumbers: ReadonlyArray<number>,
): T3WorkflowTypes.Effect<number> {
  return Effect.gen(function* () {
    const holds = yield* listStartHolds(policy);
    const heldByPr: number[] = [];
    const heldByIssue = new Map<number, number[]>();
    for (const entry of holds) {
      for (const holder of entry.holders) {
        if (holder.kind === "PR") {
          if (holder.number === prNumber) heldByPr.push(entry.issueNumber);
        } else {
          const list = heldByIssue.get(holder.number);
          if (list) list.push(entry.issueNumber);
          else heldByIssue.set(holder.number, [entry.issueNumber]);
        }
      }
    }

    const ownIssues = new Set(linkedNumbers);
    const waiting = new Set<number>();
    const expanded = new Set<number>();
    const checkedOpen = new Map<number, boolean>();
    const queue: number[] = [...ownIssues];

    const enqueueHoldCandidate = (candidate: number): T3WorkflowTypes.Effect<void> =>
      Effect.gen(function* () {
        if (ownIssues.has(candidate) || waiting.has(candidate)) return;
        let isOpenTicket = checkedOpen.get(candidate);
        if (isOpenTicket === undefined) {
          const issue = yield* tryViewIssue(policy.repo, candidate);
          isOpenTicket = Boolean(
            issue &&
              issue.state === "OPEN" &&
              !issue.url.includes("/pull/") &&
              !isMilestoneGateTitle(issue.title),
          );
          checkedOpen.set(candidate, isOpenTicket);
        }
        if (isOpenTicket) {
          waiting.add(candidate);
          queue.push(candidate);
        }
      });

    for (const candidate of heldByPr) {
      yield* enqueueHoldCandidate(candidate);
    }

    while (queue.length > 0 && expanded.size < MAX_WAITING_TICKET_LOOKUPS) {
      const current = queue.shift()!;
      if (expanded.has(current)) continue;
      expanded.add(current);

      const dependents = yield* tryListOpenDependents(policy.repo, current);
      if (dependents !== null) {
        for (const dep of dependents) {
          if (ownIssues.has(dep) || waiting.has(dep)) continue;
          waiting.add(dep);
          queue.push(dep);
        }
      }

      for (const held of heldByIssue.get(current) ?? []) {
        yield* enqueueHoldCandidate(held);
      }
    }

    return waiting.size;
  });
}

function isLiveMergeRunStatus(status: T3WorkflowTypes.RunSummary["status"]): boolean {
  return status === "running" || status === "waiting";
}

function listRunIdsByStatus(
  status: T3WorkflowTypes.RunSummary["status"],
): T3WorkflowTypes.Effect<{ readonly ids: ReadonlySet<string>; readonly truncated: boolean }> {
  return Effect.gen(function* () {
    const found = yield* T3.runs({
      workflow: "pr-lifecycle",
      status,
      limit: RUN_LOOKUP_LIMIT,
    });
    return {
      ids: new Set(found.map((run) => run.id)),
      truncated: found.length >= RUN_LOOKUP_LIMIT,
    };
  });
}

/**
 * Confirms which candidates absent from the initial `running ∪ waiting` snapshot are genuinely
 * inactive, preventing false pruning across split-query `waiting -> running` transitions or
 * `RUN_LOOKUP_LIMIT` truncation:
 * 1. Queries the PR-scoped key prefix (`pr/<repo>#<prNumber>/`) as a single atomic status read.
 * 2. For any run using a non-standard key or deleted from the DB, performs a reverse-order
 *    confirmation pass (`waiting` then `running`) and, when truncated, requires an explicit
 *    inactive status observation before pruning.
 */
function confirmInactiveRunIds(
  policy: Pick<RepoPolicy, "repo">,
  candidates: ReadonlyArray<{ readonly runId: string; readonly prNumber: number }>,
  initialTruncated: boolean,
): T3WorkflowTypes.Effect<ReadonlySet<string>> {
  return Effect.gen(function* () {
    const dead = new Set<string>();
    const unresolved: string[] = [];
    const runsByPr = new Map<number, ReadonlyArray<T3WorkflowTypes.RunSummary>>();

    for (const { runId, prNumber } of candidates) {
      let prRuns = runsByPr.get(prNumber);
      if (!prRuns) {
        prRuns = yield* T3.runs({
          workflow: "pr-lifecycle",
          keyPrefix: `pr/${policy.repo}#${prNumber}/`,
          limit: PR_RUN_LOOKUP_LIMIT,
        });
        runsByPr.set(prNumber, prRuns);
      }
      const match = prRuns.find((run) => run.id === runId);
      if (match) {
        if (!isLiveMergeRunStatus(match.status)) dead.add(runId);
      } else {
        unresolved.push(runId);
      }
    }

    if (unresolved.length === 0) return dead;

    const waiting2 = yield* listRunIdsByStatus("waiting");
    const running2 = yield* listRunIdsByStatus("running");
    const stillMissing = unresolved.filter(
      (id) => !waiting2.ids.has(id) && !running2.ids.has(id),
    );
    if (stillMissing.length === 0) return dead;

    if (initialTruncated || waiting2.truncated || running2.truncated) {
      const inactiveStatuses: ReadonlyArray<T3WorkflowTypes.RunSummary["status"]> = [
        "paused",
        "cancelled",
        "stopped",
        "completed",
        "skipped",
      ];
      const confirmedInactive = new Set<string>();
      for (const status of inactiveStatuses) {
        const res = yield* listRunIdsByStatus(status);
        for (const id of res.ids) confirmedInactive.add(id);
      }
      for (const id of stillMissing) {
        if (confirmedInactive.has(id)) dead.add(id);
      }
      return dead;
    }

    for (const id of stillMissing) dead.add(id);
    return dead;
  });
}

/**
 * Identifies inactive queue entries observed *before* calling `T3.runs`, keyed by `(runId, turnSeq)`
 * for the holder and `(runId, enqueuedAt, waitName)` for waiters. Because only entries already in
 * the queue prior to the `T3.runs` snapshot can be pruned, a brand-new live run that joins
 * concurrently is never falsely pruned.
 */
function inspectDeadEntries(
  policy: Pick<RepoPolicy, "repo">,
  before: MergeQueueState | undefined,
  selfRunId: string,
): T3WorkflowTypes.Effect<MergeQueuePrunedEntries> {
  return Effect.gen(function* () {
    const empty: MergeQueuePrunedEntries = { deadHolder: null, deadWaiters: [] };
    if (!before) return empty;
    const candidates: Array<{ readonly runId: string; readonly prNumber: number }> = [];
    const seen = new Set<string>();
    const addCandidate = (runId: string, prNumber: number) => {
      if (runId === selfRunId || seen.has(runId)) return;
      seen.add(runId);
      candidates.push({ runId, prNumber });
    };
    if (before.holder) addCandidate(before.holder.runId, before.holder.prNumber);
    for (const waiter of before.waiters) addCandidate(waiter.runId, waiter.prNumber);
    if (candidates.length === 0) return empty;

    const running1 = yield* listRunIdsByStatus("running");
    const waiting1 = yield* listRunIdsByStatus("waiting");
    const missing = candidates.filter(
      ({ runId }) => !running1.ids.has(runId) && !waiting1.ids.has(runId),
    );
    if (missing.length === 0) return empty;

    const deadIds = yield* confirmInactiveRunIds(
      policy,
      missing,
      running1.truncated || waiting1.truncated,
    );
    if (deadIds.size === 0) return empty;

    const deadHolder =
      before.holder && deadIds.has(before.holder.runId)
        ? { runId: before.holder.runId, turnSeq: before.holder.turnSeq }
        : null;
    const deadWaiters: MergeQueueWaiterRef[] = [];
    for (const waiter of before.waiters) {
      if (deadIds.has(waiter.runId)) {
        deadWaiters.push({
          runId: waiter.runId,
          enqueuedAt: waiter.enqueuedAt,
          waitName: waiter.waitName,
        });
      }
    }
    return { deadHolder, deadWaiters };
  });
}

/**
 * Enqueues or polls the caller in the repo's priority merge queue inside `T3.store.transaction`.
 * Returns `{ acquired: true }` once this run is the active holder, or `{ acquired: false, wakeTarget }`
 * when it must wait (and optionally signal another live waiter it just promoted over a dead holder).
 */
export function tryAcquireMergeTurn(
  policy: Pick<RepoPolicy, "id" | "repo">,
  request: MergeQueueAcquireRequest,
): T3WorkflowTypes.Effect<MergeQueueClaimResult> {
  return Effect.gen(function* () {
    const entry = T3.store.entry(mergeQueueKey(policy), MergeQueueStateSchema());
    const before = yield* entry.get;
    const pruned = yield* inspectDeadEntries(
      policy,
      Option.isSome(before) ? before.value : undefined,
      request.runId,
    );
    return yield* T3.store.transaction(
      Effect.gen(function* () {
        const current = yield* entry.get;
        const state = Option.isSome(current) ? current.value : EMPTY_MERGE_QUEUE_STATE;
        const next = applyAcquireMergeTurn(state, request, pruned, Date.now());
        yield* entry.set(next.state);
        return { acquired: next.acquired, wakeTarget: next.wakeTarget };
      }),
    );
  });
}

/**
 * Releases `runId` from the repo's priority merge queue (whether holder or waiter) inside
 * `T3.store.transaction`, pruning inactive runs and promoting the next live waiter.
 * Short-circuits without querying `T3.runs` or opening a transaction when `runId` is not in the queue.
 */
export function releaseMergeTurnInStore(
  policy: Pick<RepoPolicy, "id" | "repo">,
  runId: string,
): T3WorkflowTypes.Effect<MergeQueueWakeTarget | null> {
  return Effect.gen(function* () {
    const entry = T3.store.entry(mergeQueueKey(policy), MergeQueueStateSchema());
    const before = yield* entry.get;
    if (Option.isNone(before)) return null;
    const isParticipant =
      before.value.holder?.runId === runId ||
      before.value.waiters.some((w) => w.runId === runId);
    if (!isParticipant) return null;

    const pruned = yield* inspectDeadEntries(policy, before.value, runId);
    return yield* T3.store.transaction(
      Effect.gen(function* () {
        const current = yield* entry.get;
        if (Option.isNone(current)) return null;
        const next = applyReleaseMergeTurn(current.value, runId, pruned);
        if (next.changed) yield* entry.set(next.state);
        return next.wakeTarget;
      }),
    );
  });
}

/** Wakes a promoted merge-turn holder directly on its journaled wait step (buffered if not waiting yet). */
export function signalMergeTurnHolder(
  target: MergeQueueWakeTarget,
): T3WorkflowTypes.Effect<void> {
  return Effect.gen(function* () {
    yield* T3.signal(
      { runId: target.runId, wait: target.waitName },
      { turnSeq: target.turnSeq },
      { id: `merge-turn:${target.runId}:${target.turnSeq}`, ttl: "5 minutes" },
    );
  });
}

function hasCompletedMergeTurnStep(
  policy: Pick<RepoPolicy, "id">,
  runId: string,
  stepName: string,
): T3WorkflowTypes.Effect<boolean> {
  return Effect.gen(function* () {
    const saved = yield* T3.store.entry(completedTurnsKey(policy, runId), CompletedTurnsSchema()).get;
    return Option.isSome(saved) && saved.value.includes(stepName);
  });
}

function recordCompletedMergeTurnStep(
  policy: Pick<RepoPolicy, "id">,
  runId: string,
  stepName: string,
): T3WorkflowTypes.Effect<void> {
  return Effect.gen(function* () {
    const entry = T3.store.entry(completedTurnsKey(policy, runId), CompletedTurnsSchema());
    const saved = yield* entry.get;
    const current = Option.isSome(saved) ? saved.value : [];
    if (!current.includes(stepName)) {
      yield* entry.set([...current, stepName]);
    }
  });
}

function isCurrentMergeTurnHolder(
  policy: Pick<RepoPolicy, "id">,
  runId: string,
): T3WorkflowTypes.Effect<boolean> {
  return Effect.gen(function* () {
    const saved = yield* T3.store.entry(mergeQueueKey(policy), MergeQueueStateSchema()).get;
    return Option.isSome(saved) && saved.value.holder?.runId === runId;
  });
}

/**
 * Coordinates a repo's priority merge turn around `body` (which remains wrapped in
 * `within("merge:<policy.id>", { limit: 1 }, ...)` for mutual exclusion with earlier versions).
 * Re-acquires the priority queue if the run was paused and pruned mid-turn before resuming.
 */
export function withPriorityMergeTurn<A>(
  policy: RepoPolicy,
  target: {
    readonly runId: string;
    readonly prNumber: number;
    readonly linkedNumbers: ReadonlyArray<number>;
    readonly stepName: string;
  },
  body: T3WorkflowTypes.Effect<A>,
): T3WorkflowTypes.Effect<A> {
  return Effect.gen(function* () {
    const { runId, prNumber, linkedNumbers, stepName } = target;
    const waiting = yield* T3.step.try(
      `count-waiting-tickets-${stepName}`,
      { returns: Schema.Number },
      countWaitingTickets(policy, prNumber, linkedNumbers),
    );
    const waitingTickets = waiting.outcome === "done" ? waiting.value : 0;

    const acquireLoop = (prefix: string) =>
      Effect.gen(function* () {
        for (let poll = 0; ; poll++) {
          const waitName = `wait-${prefix}-${stepName}-${poll}`;
          const claim = yield* T3.step(
            `${prefix}-${stepName}-${poll}`,
            {
              returns: MergeQueueClaimResultSchema(),
              retry: { times: 2, schedule: Schedule.exponential("2 seconds") },
            },
            tryAcquireMergeTurn(policy, { runId, prNumber, waitingTickets, waitName }),
          );
          if (claim.wakeTarget) {
            yield* T3.step.try(
              `signal-${prefix}-${stepName}-${poll}`,
              { returns: Schema.Void },
              signalMergeTurnHolder(claim.wakeTarget),
            );
          }
          if (claim.acquired) return;
          yield* T3.wait(waitName, {
            returns: Schema.Unknown,
            timeout: MERGE_TURN_WAIT_TIMEOUT,
          });
        }
      });

    yield* acquireLoop("acquire-merge-turn");

    // If the run paused mid-turn and was pruned before auto-resuming, re-acquire in priority order
    // before re-entering `within`; skip once `stepName` has already completed so later rounds replay cleanly.
    if (!(yield* hasCompletedMergeTurnStep(policy, runId, stepName))) {
      for (let attempt = 0; !(yield* isCurrentMergeTurnHolder(policy, runId)); attempt++) {
        yield* acquireLoop(`reacquire-merge-turn-${attempt}`);
      }
    }

    const result = yield* body;

    const wakeTarget = yield* T3.step(
      `release-merge-turn-${stepName}`,
      {
        returns: Schema.NullOr(MergeQueueWakeTargetSchema()),
        retry: { times: 2, schedule: Schedule.exponential("2 seconds") },
      },
      Effect.gen(function* () {
        const next = yield* releaseMergeTurnInStore(policy, runId);
        yield* recordCompletedMergeTurnStep(policy, runId, stepName);
        return next;
      }),
    );
    if (wakeTarget) {
      yield* T3.step.try(
        `signal-merge-turn-release-${stepName}`,
        { returns: Schema.Void },
        signalMergeTurnHolder(wakeTarget),
      );
    }

    return result;
  });
}

/**
 * Cleans up a finished/stopped/cancelled run's merge-queue entry and per-run turn marker in `onEnd`,
 * immediately signaling any promoted next holder before subsequent `onEnd` cleanup runs.
 */
export function releaseMergeTurnOnEnd(
  policy: Pick<RepoPolicy, "id" | "repo">,
  runId: string,
): T3WorkflowTypes.Effect<void> {
  return Effect.gen(function* () {
    yield* T3.store.entry(completedTurnsKey(policy, runId), CompletedTurnsSchema()).delete;
    const nextHolder = yield* releaseMergeTurnInStore(policy, runId);
    if (nextHolder) {
      yield* signalMergeTurnHolder(nextHolder);
    }
  });
}
