import type { RepoPolicy } from "./config.ts";
import { runCommand, runGit } from "./exec.ts";
import { buildBunPathEnv, readPinnedBunVersion } from "./worktree.ts";

const COMMITLINT_ARGS = ["--bun", "commitlint"];
export const PR_TITLE_LINT_COMMAND = `printf '%s\\n' "$title" | bunx ${COMMITLINT_ARGS.join(" ")}`;

const COMMITLINT_CONFIG = /^commitlint\.config\.[cm]?[jt]s$/m;
const MAX_REJECTION_CHARS = 2_000;

export interface PrTitleCheck {
  /** A title fit to open the PR with, or null when neither the proposal nor a commit subject passes. */
  readonly title: string | null;
  /** Why the proposed title was refused, when `title` is null. */
  readonly rejection: string;
}

function findWorktreeForBranch(porcelain: string, branch: string): string | undefined {
  const entry = porcelain
    .split("\n\n")
    .map((block) => block.split("\n"))
    .find((lines) => lines.includes(`branch refs/heads/${branch}`));
  return entry?.find((line) => line.startsWith("worktree "))?.slice("worktree ".length);
}

/**
 * Picks the PR title for `branch`. A repo without a commitlint config keeps the proposed title.
 * Otherwise its own commitlint, run in the branch's worktree (where dependencies are installed),
 * has to accept the title; a rejected one gives way to the first commit subject that passes.
 * Fails when commitlint cannot be run at all.
 * Titles are agent data, so they only ever reach commitlint on stdin.
 */
export function resolvePrTitle(
  policy: Pick<RepoPolicy, "projectPath" | "defaultBranch">,
  input: { readonly branch: string; readonly proposedTitle: string },
): T3WorkflowTypes.Effect<PrTitleCheck> {
  return Effect.gen(function* () {
    const rootFiles = yield* runGit(policy.projectPath, ["ls-tree", "--name-only", input.branch]);
    if (!COMMITLINT_CONFIG.test(rootFiles.stdout)) {
      return { title: input.proposedTitle, rejection: "" };
    }

    const worktrees = yield* runGit(policy.projectPath, ["worktree", "list", "--porcelain"]);
    const worktreePath = findWorktreeForBranch(worktrees.stdout, input.branch);
    if (!worktreePath) {
      return yield* Effect.fail(
        new Error(`No worktree has ${input.branch} checked out, so its commitlint cannot run.`),
      );
    }

    const bunEnv = buildBunPathEnv({}, readPinnedBunVersion(worktreePath));
    const lint = (title: string) =>
      Effect.gen(function* () {
        const res = yield* runCommand("bunx", COMMITLINT_ARGS, {
          cwd: worktreePath,
          env: bunEnv,
          input: `${title}\n`,
          allowFailure: true,
        });
        // A commitlint that never ran gives no verdict, so it is not a rejection.
        if (res.spawnErrorCode || res.signal) {
          return yield* Effect.fail(
            new Error(`commitlint did not run: ${res.spawnErrorCode ?? res.signal}`),
          );
        }
        return res;
      });

    const proposed = yield* lint(input.proposedTitle);
    if (proposed.exitCode === 0) return { title: input.proposedTitle, rejection: "" };

    // commitlint ignores merge and autosquash subjects rather than checking them.
    const log = yield* runGit(policy.projectPath, [
      "log",
      "--no-merges",
      "--reverse",
      "--format=%s",
      `origin/${policy.defaultBranch}..${input.branch}`,
    ]);
    for (const subject of log.stdout.split("\n")) {
      if (!subject || /^(fixup|squash|amend)! /.test(subject)) continue;
      if ((yield* lint(subject)).exitCode === 0) return { title: subject, rejection: "" };
    }

    return {
      title: null,
      rejection: `${proposed.stdout}${proposed.stderr}`.trim().slice(0, MAX_REJECTION_CHARS),
    };
  });
}
