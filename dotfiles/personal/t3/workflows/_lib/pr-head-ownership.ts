import { isActiveStatus } from "./stages/shared.ts";

/** TTL for an in-flight local `pushAndCreatePr` claim (exact target SHA is recorded). */
export const PENDING_PUSH_HEAD_MOVE_TTL_MS = 2 * 60_000;
/**
 * TTL for an in-flight server-side `update-branch` claim (merge SHA isn't known ahead of time).
 * Covers `pullRequests.act("update-branch")` plus `waitForNewPrHead` (~30s) with margin, while
 * expiring well within one 3-minute dispatcher tick so a crashed run cannot block the PR.
 */
export const PENDING_UPDATE_BRANCH_HEAD_MOVE_TTL_MS = 90_000;
/** Grace window for a lagging GitHub PR view still reporting the pre-push SHA right after a push. */
const PREVIOUS_HEAD_SHA_GRACE_MS = 60_000;

export interface ActivePrSha {
  readonly runId: string;
  readonly headSha: string;
  readonly previousHeadSha?: string;
  readonly previousHeadShaExpiresAt?: number;
}

export type PendingPrHeadMove =
  | {
      readonly kind: "push";
      readonly runId: string;
      readonly fromHeadSha: string;
      readonly targetHeadSha: string;
      readonly expiresAt: number;
    }
  | {
      readonly kind: "update-branch";
      readonly runId: string;
      readonly fromHeadSha: string;
      readonly expiresAt: number;
    };

export interface PrHeadOwnershipState {
  readonly activeSha: ActivePrSha | null;
  readonly pendingMove: PendingPrHeadMove | null;
}

export function activePrShaKey(policyId: string, prNumber: number): string {
  return `pr-active-sha/${policyId}/${prNumber}`;
}

export function pendingPrHeadMoveKey(policyId: string, prNumber: number): string {
  return `pr-pending-head-move/${policyId}/${prNumber}`;
}

function ActivePrShaSchema() {
  return Schema.Struct({
    runId: Schema.String,
    headSha: Schema.String,
    previousHeadSha: Schema.optional(Schema.String),
    previousHeadShaExpiresAt: Schema.optional(Schema.Number),
  });
}

function PendingPrHeadMoveSchema() {
  return Schema.Union([
    Schema.Struct({
      kind: Schema.Literals(["push"]),
      runId: Schema.String,
      fromHeadSha: Schema.String,
      targetHeadSha: Schema.String,
      expiresAt: Schema.Number,
    }),
    Schema.Struct({
      kind: Schema.Literals(["update-branch"]),
      runId: Schema.String,
      fromHeadSha: Schema.String,
      expiresAt: Schema.Number,
    }),
  ]);
}

function deletePendingMoveIfOwnedInTx(
  policyId: string,
  prNumber: number,
  runId: string,
): T3WorkflowTypes.Effect<void> {
  return Effect.gen(function* () {
    const entry = T3.store.entry(
      pendingPrHeadMoveKey(policyId, prNumber),
      PendingPrHeadMoveSchema(),
    );
    const current = yield* entry.get;
    if (Option.isSome(current) && current.value.runId === runId) {
      yield* entry.delete;
    }
  });
}

export function claimInitialActivePrSha(
  policyId: string,
  prNumber: number,
  runId: string,
  headSha: string,
): T3WorkflowTypes.Effect<void> {
  return T3.store
    .entry(activePrShaKey(policyId, prNumber), ActivePrShaSchema())
    .set({ runId, headSha });
}

export function readPushedHeadForRun(
  policyId: string,
  prNumber: number,
  runId: string,
): T3WorkflowTypes.Effect<string | null> {
  return Effect.gen(function* () {
    const saved = yield* T3.store
      .entry(activePrShaKey(policyId, prNumber), ActivePrShaSchema())
      .get;
    return Option.isSome(saved) && saved.value.runId === runId ? saved.value.headSha : null;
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
  return T3.store.transaction(deletePendingMoveIfOwnedInTx(policyId, prNumber, runId));
}

export function recordActivePrShaAndClearPendingMove(input: {
  readonly policyId: string;
  readonly prNumber: number;
  readonly runId: string;
  readonly headSha: string;
  readonly fromHeadSha?: string;
}): T3WorkflowTypes.Effect<void> {
  return T3.store.transaction(
    Effect.gen(function* () {
      const activeEntry = T3.store.entry(
        activePrShaKey(input.policyId, input.prNumber),
        ActivePrShaSchema(),
      );
      const currentActive = yield* activeEntry.get;
      let previousHeadSha: string | undefined;
      let previousHeadShaExpiresAt: number | undefined;
      if (Option.isSome(currentActive) && currentActive.value.runId === input.runId) {
        if (currentActive.value.headSha !== input.headSha) {
          // Prefer the exact SHA `pr-active-sha` just transitioned from: `reload-pr-*` can lag
          // behind a prior self-push and report an older `fromHeadSha`.
          previousHeadSha = currentActive.value.headSha;
          previousHeadShaExpiresAt = Date.now() + PREVIOUS_HEAD_SHA_GRACE_MS;
        } else if (currentActive.value.previousHeadSha !== undefined) {
          previousHeadSha = currentActive.value.previousHeadSha;
          previousHeadShaExpiresAt = currentActive.value.previousHeadShaExpiresAt;
        } else if (input.fromHeadSha && input.fromHeadSha !== input.headSha) {
          previousHeadSha = input.fromHeadSha;
          previousHeadShaExpiresAt = Date.now() + PREVIOUS_HEAD_SHA_GRACE_MS;
        }
      } else if (input.fromHeadSha && input.fromHeadSha !== input.headSha) {
        previousHeadSha = input.fromHeadSha;
        previousHeadShaExpiresAt = Date.now() + PREVIOUS_HEAD_SHA_GRACE_MS;
      }

      const nextActive: ActivePrSha =
        previousHeadSha !== undefined
          ? {
              runId: input.runId,
              headSha: input.headSha,
              previousHeadSha,
              ...(previousHeadShaExpiresAt !== undefined ? { previousHeadShaExpiresAt } : {}),
            }
          : { runId: input.runId, headSha: input.headSha };

      yield* activeEntry.set(nextActive);
      yield* deletePendingMoveIfOwnedInTx(input.policyId, input.prNumber, input.runId);
    }),
  );
}

export function readPrHeadOwnershipState(
  policyId: string,
  prNumber: number,
): T3WorkflowTypes.Effect<PrHeadOwnershipState> {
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
 * Classifies a head SHA observed when `update-branch-*` sees the PR head already moved away
 * from `fromHeadSha`:
 * - `"already_recorded"`: this run already recorded `observedHeadSha` as `pr-active-sha` (replay).
 * - `"pending_update_branch"`: this run holds an unexpired `update-branch` claim from `fromHeadSha`
 *   (retry after `pullRequests.act` — caller must still confirm the commit is a clean base merge).
 * - `"unowned"`: external push or expired/unrelated claim; must not be attributed to this run.
 */
export function classifyObservedUpdateBranchHead(input: {
  readonly ownership: PrHeadOwnershipState;
  readonly runId: string;
  readonly fromHeadSha: string;
  readonly observedHeadSha: string;
  readonly nowMs: number;
}): "already_recorded" | "pending_update_branch" | "unowned" {
  const { activeSha, pendingMove } = input.ownership;
  if (activeSha?.runId === input.runId && activeSha.headSha === input.observedHeadSha) {
    return "already_recorded";
  }
  if (
    pendingMove !== null &&
    pendingMove.kind === "update-branch" &&
    pendingMove.runId === input.runId &&
    pendingMove.fromHeadSha === input.fromHeadSha &&
    input.nowMs < pendingMove.expiresAt
  ) {
    return "pending_update_branch";
  }
  return "unowned";
}

/**
 * Whether `headSha` is already handled by an existing run (exact run key) or an active
 * `pr-lifecycle` run's recorded / in-flight head move, so the dispatcher must not cancel active
 * runs or start a duplicate one for this head.
 */
export function isPrHeadHandled(input: {
  readonly targetKey: string;
  readonly headSha: string;
  readonly prRuns: ReadonlyArray<T3WorkflowTypes.RunSummary>;
  readonly ownership: PrHeadOwnershipState;
  readonly nowMs: number;
  readonly allowPreviousHeadGrace?: boolean;
}): boolean {
  if (input.prRuns.some((r) => r.key === input.targetKey)) {
    return true;
  }
  const { activeSha, pendingMove } = input.ownership;
  if (
    activeSha !== null &&
    input.prRuns.some((r) => r.id === activeSha.runId && isActiveStatus(r.status))
  ) {
    if (activeSha.headSha === input.headSha) {
      return true;
    }
    if (
      input.allowPreviousHeadGrace &&
      activeSha.previousHeadSha === input.headSha &&
      activeSha.previousHeadShaExpiresAt !== undefined &&
      input.nowMs < activeSha.previousHeadShaExpiresAt
    ) {
      return true;
    }
  }
  if (
    pendingMove !== null &&
    input.nowMs < pendingMove.expiresAt &&
    input.prRuns.some((r) => r.id === pendingMove.runId && isActiveStatus(r.status))
  ) {
    return pendingMove.kind === "push" ? pendingMove.targetHeadSha === input.headSha : true;
  }
  return false;
}
