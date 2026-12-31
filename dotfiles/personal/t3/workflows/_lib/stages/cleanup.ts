import { MANAGED_REPOS } from "../config.ts";
import { runGhJson } from "../exec.ts";
import { readFreeWorktreeDiskBytes } from "../routing.ts";
import {
  cleanupFinishedWorktreesAsync,
  clearIdleCargoTargetsAsync,
  isDiskLow,
  stopOrphanedWorktreeProcessesAsync,
  type WorktreePr,
} from "../worktree-cleanup.ts";
import { isActiveStatus, type WorkflowRegistry } from "./shared.ts";

/** How often a disk that stays low gets another cleanup: each one lists every repo's PRs. */
const LOW_DISK_CLEANUP_INTERVAL_MS = 5 * 60_000;

/**
 * Starts a cleanup ahead of the hourly one while the worktrees' disk is low. A cleanup that is already
 * queued or running reads the disk itself, so it needs no second one.
 */
export function startCleanupIfDiskLow(
  cleanup: NonNullable<WorkflowRegistry["cleanup"]>,
): T3WorkflowTypes.Effect<void> {
  return Effect.gen(function* () {
    if (!isDiskLow(readFreeWorktreeDiskBytes())) return;
    const nowMs = Date.now();
    const key = `cleanup/low-disk/${Math.floor(nowMs / LOW_DISK_CLEANUP_INTERVAL_MS)}`;
    const recent = yield* T3.runs({ workflow: cleanup, limit: 10 });
    if (recent.some((run) => isActiveStatus(run.status) || run.key === key)) return;
    yield* T3.start(cleanup, { scheduledAt: new Date(nowMs).toISOString() }, { key });
  });
}

/**
 * Frees the disk space of finished work, since each worktree holds its own dependencies and build output,
 * and of build output that idle worktrees hold. Runs hourly, and sooner when the dispatcher finds the
 * disk low.
 */
export function registerCleanupWorkflow() {
  const { workflow, step, title, tags, every, Tick } = T3;

  return workflow(
    "cleanup",
    {
      version: 1,
      payload: Tick,
      triggers: [every("1 hour")],
      concurrency: 1,
    },
    Effect.fn(function* () {
      yield* title("Clean up finished worktrees");
      yield* tags(["cleanup"]);

      const removed: string[] = [];
      // Paused repos too: their finished worktrees still take up space.
      for (const policy of MANAGED_REPOS) {
        const attempt = yield* step.try(
          `cleanup-${policy.id}`,
          { returns: Schema.Array(Schema.String) },
          Effect.gen(function* () {
            const prs = yield* runGhJson<ReadonlyArray<WorktreePr>>([
              "pr",
              "list",
              "-R",
              policy.repo,
              "--state",
              "all",
              "--limit",
              "1000",
              "--json",
              "number,state,headRefName,headRefOid",
            ]);
            return yield* Effect.tryPromise({
              try: () =>
                cleanupFinishedWorktreesAsync({ projectPath: policy.projectPath, nowMs: Date.now(), prs }),
              catch: (error) => (error instanceof Error ? error : new Error(String(error))),
            });
          }),
        );
        if (attempt.outcome === "done") removed.push(...attempt.value);
      }

      // One step for all repos, so the longest idle output goes first whichever repo holds it. It needs
      // nothing from GitHub, and new cleanup steps are appended so earlier runs replay their own steps.
      const buildOutput = yield* step.try(
        "clear-build-output",
        {
          returns: Schema.Struct({
            cleared: Schema.Array(Schema.String),
            failed: Schema.Array(Schema.String),
          }),
        },
        Effect.tryPromise({
          try: () =>
            clearIdleCargoTargetsAsync({
              projectPaths: MANAGED_REPOS.map((policy) => policy.projectPath),
              nowMs: Date.now(),
              readFreeBytes: readFreeWorktreeDiskBytes,
            }),
          catch: (error) => (error instanceof Error ? error : new Error(String(error))),
        }),
      );
      // Appended after clear-build-output so earlier runs replay their own steps before this one runs.
      yield* step.try(
        "stop-orphaned-processes",
        { returns: Schema.Array(Schema.Number) },
        Effect.tryPromise({
          try: () => stopOrphanedWorktreeProcessesAsync(),
          catch: (error) => (error instanceof Error ? error : new Error(String(error))),
        }),
      );
      if (buildOutput.outcome === "failed") return { removed, failed: [] };
      return { removed: [...removed, ...buildOutput.value.cleared], failed: buildOutput.value.failed };
    }),
  );
}
