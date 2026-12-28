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

/** T3's `pr-lifecycle` concurrency is 32; 200 comfortably covers all active runs across all repos. */
const LIVE_RUN_LOOKUP_LIMIT = 200;

export interface MergeQueueHolder {
  readonly runId: string;
  readonly prNumber: number;
  readonly turnSeq: number;
}

export interface MergeQueueWaiter {
  readonly runId: string;
  readonly prNumber: number;
  readonly waitingTickets: number;
  readonly passedOver: number;
  readonly enqueuedAt: number;
  readonly waitName: string;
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
  readonly deadWaiterKeys: ReadonlySet<string>;
}

export const EMPTY_MERGE_QUEUE_STATE: MergeQueueState = {
  lastEnqueuedAt: 0,
  turnSeq: 0,
  holder: null,
  waiters: [],
};

// Schema factories: `Schema` is injected on globalThis at runtime by T3.
export const MergeQueueWakeTargetSchema = () =>
  Schema.Struct({
    runId: Schema.String,
    waitName: Schema.String,
    turnSeq: Schema.Number,
  });

export const MergeQueueClaimResultSchema = () =>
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

function mergeQueueKey(policy: Pick<RepoPolicy, "id">): string {
  return `merge-queue/${policy.id}`;
}

function waiterIdentityKey(waiter: Pick<MergeQueueWaiter, "runId" | "enqueuedAt" | "waitName">): string {
  return `${waiter.runId}:${waiter.enqueuedAt}:${waiter.waitName}`;
}

function isOlderEnqueue(
  a: Pick<MergeQueueWaiter, "enqueuedAt" | "prNumber">,
  b: Pick<MergeQueueWaiter, "enqueuedAt" | "prNumber">,
): boolean {
  return a.enqueuedAt < b.enqueuedAt || (a.enqueuedAt === b.enqueuedAt && a.prNumber < b.prNumber);
}

/**
 * Comparator for picking the next merge-turn holder:
 * 1. Any waiter with `passedOver >= maxPassOvers` first (oldest enqueue, then lowest PR number).
 * 2. Otherwise highest `waitingTickets` (oldest enqueue, then lowest PR number).
 */
export function compareMergeWaiters(
  a: MergeQueueWaiter,
  b: MergeQueueWaiter,
  maxPassOvers: number = MAX_MERGE_PASS_OVERS,
): number {
  const aStarving = a.passedOver >= maxPassOvers;
  const bStarving = b.passedOver >= maxPassOvers;
  if (aStarving !== bStarving) return aStarving ? -1 : 1;
  if (aStarving) {
    return a.enqueuedAt - b.enqueuedAt || a.prNumber - b.prNumber || a.runId.localeCompare(b.runId);
  }
  return (
    b.waitingTickets - a.waitingTickets ||
    a.enqueuedAt - b.enqueuedAt ||
    a.prNumber - b.prNumber ||
    a.runId.localeCompare(b.runId)
  );
}

/** Returns the highest-priority waiter according to `compareMergeWaiters`, or null when empty. */
export function selectNextMergeWaiter(
  waiters: ReadonlyArray<MergeQueueWaiter>,
  maxPassOvers: number = MAX_MERGE_PASS_OVERS,
): MergeQueueWaiter | null {
  if (waiters.length === 0) return null;
  let best = waiters[0]!;
  for (let i = 1; i < waiters.length; i++) {
    const candidate = waiters[i]!;
    if (compareMergeWaiters(candidate, best, maxPassOvers) < 0) {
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
  const nextWaiters = state.waiters.filter((w) => !pruned.deadWaiterKeys.has(waiterIdentityKey(w)));
  const changed = holderDead || nextWaiters.length !== state.waiters.length;
  return changed
    ? { state: { ...state, holder: nextHolder, waiters: nextWaiters }, changed: true }
    : { state, changed: false };
}

function promoteNextHolder(
  state: MergeQueueState,
  maxPassOvers: number = MAX_MERGE_PASS_OVERS,
): { readonly state: MergeQueueState; readonly wakeTarget: MergeQueueWakeTarget | null } {
  if (state.holder !== null) return { state, wakeTarget: null };
  const winner = selectNextMergeWaiter(state.waiters, maxPassOvers);
  if (!winner) return { state, wakeTarget: null };
  const nextTurnSeq = state.turnSeq + 1;
  const remainingWaiters = state.waiters
    .filter((w) => w.runId !== winner.runId)
    .map((w) => (isOlderEnqueue(w, winner) ? { ...w, passedOver: w.passedOver + 1 } : w));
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
  maxPassOvers: number = MAX_MERGE_PASS_OVERS,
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

  const promoted = promoteNextHolder(state, maxPassOvers);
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
  maxPassOvers: number = MAX_MERGE_PASS_OVERS,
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
    const promoted = promoteNextHolder(state, maxPassOvers);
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

/**
 * Only `running` and `waiting` `pr-lifecycle` runs can actively hold or wait on a merge turn.
 * `paused` runs have already released `within("merge:...")` in T3, and `stopped`/`cancelled`/
 * `completed`/`skipped` runs are ended, so all of those must be pruned to prevent deadlocks.
 */
function listLivePrLifecycleRunIds(): T3WorkflowTypes.Effect<ReadonlySet<string>> {
  return Effect.gen(function* () {
    const running = yield* T3.runs({
      workflow: "pr-lifecycle",
      status: "running",
      limit: LIVE_RUN_LOOKUP_LIMIT,
    });
    const waiting = yield* T3.runs({
      workflow: "pr-lifecycle",
      status: "waiting",
      limit: LIVE_RUN_LOOKUP_LIMIT,
    });
    return new Set([...running, ...waiting].map((run) => run.id));
  });
}

/**
 * Identifies inactive queue entries observed *before* calling `T3.runs`, keyed by `(runId, turnSeq)`
 * for the holder and `(runId, enqueuedAt, waitName)` for waiters. Because only entries already in
 * the queue prior to the `T3.runs` snapshot can be pruned, a brand-new live run that joins
 * concurrently is never falsely pruned.
 */
function inspectDeadEntries(
  before: MergeQueueState | undefined,
  selfRunId: string,
): T3WorkflowTypes.Effect<MergeQueuePrunedEntries> {
  return Effect.gen(function* () {
    const empty: MergeQueuePrunedEntries = { deadHolder: null, deadWaiterKeys: new Set() };
    if (!before) return empty;
    const hasOtherHolder = before.holder !== null && before.holder.runId !== selfRunId;
    const hasOtherWaiters = before.waiters.some((w) => w.runId !== selfRunId);
    if (!hasOtherHolder && !hasOtherWaiters) return empty;

    const liveIds = yield* listLivePrLifecycleRunIds();
    const deadHolder =
      before.holder && before.holder.runId !== selfRunId && !liveIds.has(before.holder.runId)
        ? { runId: before.holder.runId, turnSeq: before.holder.turnSeq }
        : null;
    const deadWaiterKeys = new Set<string>();
    for (const waiter of before.waiters) {
      if (waiter.runId !== selfRunId && !liveIds.has(waiter.runId)) {
        deadWaiterKeys.add(waiterIdentityKey(waiter));
      }
    }
    return { deadHolder, deadWaiterKeys };
  });
}

/**
 * Enqueues or polls the caller in the repo's priority merge queue inside `T3.store.transaction`.
 * Returns `{ acquired: true }` once this run is the active holder, or `{ acquired: false, wakeTarget }`
 * when it must wait (and optionally signal another live waiter it just promoted over a dead holder).
 */
export function tryAcquireMergeTurn(
  policy: Pick<RepoPolicy, "id">,
  request: MergeQueueAcquireRequest,
): T3WorkflowTypes.Effect<MergeQueueClaimResult> {
  return Effect.gen(function* () {
    const entry = T3.store.entry(mergeQueueKey(policy), MergeQueueStateSchema());
    const before = yield* entry.get;
    const pruned = yield* inspectDeadEntries(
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
 * Returns the promoted waiter to signal, or null when no waiter was promoted.
 */
export function releaseMergeTurnInStore(
  policy: Pick<RepoPolicy, "id">,
  runId: string,
): T3WorkflowTypes.Effect<MergeQueueWakeTarget | null> {
  return Effect.gen(function* () {
    const entry = T3.store.entry(mergeQueueKey(policy), MergeQueueStateSchema());
    const before = yield* entry.get;
    if (Option.isNone(before)) return null;
    const pruned = yield* inspectDeadEntries(before.value, runId);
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
