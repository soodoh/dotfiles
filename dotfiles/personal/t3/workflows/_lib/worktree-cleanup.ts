import * as fs from "node:fs";
import * as path from "node:path";

import { runCommandAsync } from "./exec.ts";
import { removeWritableWorktreeAsync, resolveT3WorktreesRootDir } from "./worktree.ts";

/**
 * Grace after the last commit or checkout, so a run that is still wrapping up keeps its files. An open
 * PR's Cargo build output goes after the same time.
 */
export const ENDED_WORKTREE_MIN_IDLE_MS = 60 * 60_000;

/**
 * Worktrees without a PR (review and planning agents, abandoned runs) have no end event, so age decides.
 * Longer than the 7 days an implement run waits for an answer before it continues in its worktree.
 */
export const NO_PR_WORKTREE_MIN_IDLE_MS = 8 * 24 * 60 * 60_000;

export interface WorktreePr {
  readonly number: number;
  readonly state: string;
  readonly headRefName: string;
  readonly headRefOid: string;
}

interface ListedWorktree {
  readonly worktreePath: string;
  readonly headSha: string;
  readonly branch: string;
}

/**
 * How long a worktree must be idle before it can go, or `null` while a PR it belongs to is open. A branch
 * belongs to the PRs opened from it, or, for a `t3/pr-<number>-…` fix branch, to the PR it fixed.
 */
export function requiredIdleMs(branch: string, prs: ReadonlyArray<WorktreePr>): number | null {
  const fixedPr = /^t3\/pr-(\d+)-/.exec(branch)?.[1];
  const owners = prs.filter(
    (pr) => pr.headRefName === branch || (fixedPr !== undefined && pr.number === Number(fixedPr)),
  );
  if (owners.length === 0) return NO_PR_WORKTREE_MIN_IDLE_MS;
  const ended = owners.every((pr) => pr.state === "MERGED" || pr.state === "CLOSED");
  return ended ? ENDED_WORKTREE_MIN_IDLE_MS : null;
}

/** Branch worktrees only: skips the main checkout, detached heads and locked worktrees. */
function parseWorktreeList(porcelain: string): ReadonlyArray<ListedWorktree> {
  return porcelain
    .split("\n\n")
    .slice(1)
    .flatMap((block) => {
      const lines = block.split("\n");
      const field = (name: string) =>
        lines.find((line) => line.startsWith(`${name} `))?.slice(name.length + 1);
      const worktreePath = field("worktree");
      const headSha = field("HEAD");
      const branch = field("branch")?.replace(/^refs\/heads\//, "");
      const locked = lines.some((line) => line === "locked" || line.startsWith("locked "));
      return worktreePath && headSha && branch && !locked ? [{ worktreePath, headSha, branch }] : [];
    });
}

/** Working directories of every process we can see. Empty where `/proc` is missing. */
function processWorkingDirs(): ReadonlyArray<string> {
  let pids: string[];
  try {
    pids = fs.readdirSync("/proc").filter((entry) => /^\d+$/.test(entry));
  } catch {
    return [];
  }
  return pids.flatMap((pid) => {
    try {
      return [fs.readlinkSync(`/proc/${pid}/cwd`)];
    } catch {
      return [];
    }
  });
}

function isInside(dir: string, parent: string): boolean {
  return dir === parent || dir.startsWith(parent + path.sep);
}

interface CleanupInput {
  readonly projectPath: string;
  readonly prs: ReadonlyArray<WorktreePr>;
  readonly nowMs: number;
  readonly env?: Record<string, string | undefined>;
}

/** T3's own worktrees of the project, with the time since each one's last commit or checkout. */
async function listT3Worktrees(
  input: Omit<CleanupInput, "prs">,
): Promise<ReadonlyArray<ListedWorktree & { readonly idleMs: number }>> {
  const rawRoot = resolveT3WorktreesRootDir(input.env);
  if (!fs.existsSync(rawRoot) || !fs.existsSync(input.projectPath)) return [];
  const root = fs.realpathSync.native(rawRoot);
  const listed = await runGit(input, input.projectPath, ["worktree", "list", "--porcelain"]);
  if (listed.exitCode !== 0) return [];

  const worktrees: Array<ListedWorktree & { readonly idleMs: number }> = [];
  for (const worktree of parseWorktreeList(listed.stdout)) {
    const { worktreePath } = worktree;
    if (!isInside(worktreePath, root) || !path.basename(worktreePath).startsWith("t3-")) continue;
    if (!fs.existsSync(worktreePath)) continue;
    const headLog = await runGit(input, worktreePath, ["rev-parse", "--git-path", "logs/HEAD"]);
    if (headLog.exitCode !== 0) continue;
    const headLogPath = path.resolve(worktreePath, headLog.stdout.trim());
    if (!fs.existsSync(headLogPath)) continue;
    worktrees.push({ ...worktree, idleMs: input.nowMs - fs.statSync(headLogPath).mtimeMs });
  }
  return worktrees;
}

function runGit(input: Pick<CleanupInput, "env">, cwd: string, args: ReadonlyArray<string>) {
  return runCommandAsync("git", ["--no-optional-locks", ...args], {
    cwd,
    env: input.env,
    allowFailure: true,
  });
}

function hasProcessInside(dir: string): boolean {
  return processWorkingDirs().some((cwd) => isInside(cwd, dir));
}

/**
 * Removes the T3 worktrees of merged and closed PRs, and long-idle ones that never had a PR, and returns
 * their paths. A worktree stays when removing it could lose work or break a running agent: uncommitted or
 * untracked files, a commit GitHub doesn't have, a recent commit, or a process running inside it.
 */
export async function cleanupFinishedWorktreesAsync(input: CleanupInput): Promise<ReadonlyArray<string>> {
  const removed: string[] = [];
  for (const { worktreePath, headSha, branch, idleMs } of await listT3Worktrees(input)) {
    const minIdleMs = requiredIdleMs(branch, input.prs);
    if (minIdleMs === null || idleMs < minIdleMs) continue;

    const status = await runGit(input, worktreePath, ["status", "--porcelain"]);
    if (status.exitCode !== 0 || status.stdout.trim() !== "") continue;

    // GitHub keeps a PR's head commit after its branch is deleted.
    if (!input.prs.some((pr) => pr.headRefOid === headSha)) {
      const remoteRefs = await runGit(input, input.projectPath, [
        "for-each-ref",
        "--count=1",
        `--contains=${headSha}`,
        "refs/remotes",
      ]);
      if (remoteRefs.exitCode !== 0 || remoteRefs.stdout.trim() === "") continue;
    }

    if (hasProcessInside(worktreePath)) continue;

    await removeWritableWorktreeAsync(input.projectPath, { worktreePath, branch }, input.env);
    removed.push(worktreePath);
  }
  return removed;
}

/**
 * Deletes Cargo's build output from T3 worktrees that no agent is using, and returns the deleted paths. A
 * PR can wait hours for its turn to merge with 8 to 20 GB of it; a later fix round builds it again. Only a
 * directory Cargo itself tagged as a cache goes, never a source directory that is also named `target`.
 */
export async function clearIdleCargoTargetsAsync(
  input: Omit<CleanupInput, "prs">,
): Promise<ReadonlyArray<string>> {
  const cleared: string[] = [];
  for (const { worktreePath, idleMs } of await listT3Worktrees(input)) {
    const target = path.join(worktreePath, "target");
    if (idleMs < ENDED_WORKTREE_MIN_IDLE_MS || !isCargoCache(target) || hasProcessInside(worktreePath)) {
      continue;
    }
    // Not the synchronous call: this many files would block the T3 server that runs the workflows.
    await fs.promises.rm(target, { recursive: true, force: true });
    cleared.push(target);
  }
  return cleared;
}

function isCargoCache(dir: string): boolean {
  try {
    if (!fs.lstatSync(dir).isDirectory()) return false;
    return /created by cargo/i.test(fs.readFileSync(path.join(dir, "CACHEDIR.TAG"), "utf8"));
  } catch {
    return false;
  }
}
