import { MANAGED_REPOS } from "../config.ts";
import { runGhJson } from "../exec.ts";
import {
  cleanupFinishedWorktreesAsync,
  clearIdleCargoTargetsAsync,
  type WorktreePr,
} from "../worktree-cleanup.ts";

/**
 * Frees the disk space of finished work, since each worktree holds its own dependencies and build output,
 * and of build output that idle worktrees of open PRs hold.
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
              try: async () => {
                const input = { projectPath: policy.projectPath, nowMs: Date.now() };
                const finished = await cleanupFinishedWorktreesAsync({ ...input, prs });
                return [...finished, ...(await clearIdleCargoTargetsAsync(input))];
              },
              catch: (error) => (error instanceof Error ? error : new Error(String(error))),
            });
          }),
        );
        if (attempt.outcome === "done") removed.push(...attempt.value);
      }
      return { removed };
    }),
  );
}
