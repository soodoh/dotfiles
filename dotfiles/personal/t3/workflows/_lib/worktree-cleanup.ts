import * as fs from "node:fs";
import * as path from "node:path";

import { ENOUGH_FREE_DISK_BYTES, LOW_FREE_DISK_BYTES } from "./config.ts";
import { runCommandAsync } from "./exec.ts";
import {
  isPathInside,
  removeWritableWorktreeAsync,
  resolveT3WorktreesRootDir,
  stopMatchingProcessesAsync,
} from "./worktree.ts";

/**
 * Grace after the last commit or checkout, so a run that is still wrapping up keeps its files. Cargo's
 * build output goes after the same time, whatever became of the PR.
 */
export const ENDED_WORKTREE_MIN_IDLE_MS = 60 * 60_000;

/** The grace for build output while the disk is low. */
export const LOW_DISK_MIN_IDLE_MS = 10 * 60_000;

const CARGO_TAG = "CACHEDIR.TAG";

/** Build output written to this recently belongs to a build that may still be running. */
const RECENT_WRITE_MS = 10 * 60_000;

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
  /** `null` on a detached head. */
  readonly branch: string | null;
}

type IdleWorktree = ListedWorktree & {
  /** Git writes to it on every commit and checkout. */
  readonly headLogPath: string;
  /** Time since the last commit or checkout. */
  readonly idleMs: number;
};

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

/** Skips the main checkout, which git lists first, and locked worktrees. */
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
      const branch = field("branch")?.replace(/^refs\/heads\//, "") ?? null;
      const locked = lines.some((line) => line === "locked" || line.startsWith("locked "));
      return worktreePath && headSha && !locked ? [{ worktreePath, headSha, branch }] : [];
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

interface CleanupInput {
  readonly projectPath: string;
  readonly prs: ReadonlyArray<WorktreePr>;
  readonly nowMs: number;
  readonly env?: Record<string, string | undefined>;
}

/** The project's registered worktrees, wherever they are, except its main checkout and locked ones. */
async function listWorktrees(input: Omit<CleanupInput, "prs">): Promise<ReadonlyArray<IdleWorktree>> {
  if (!fs.existsSync(input.projectPath)) return [];
  const listed = await runGit(input, input.projectPath, ["worktree", "list", "--porcelain"]);
  if (listed.exitCode !== 0) return [];

  const worktrees: IdleWorktree[] = [];
  for (const worktree of parseWorktreeList(listed.stdout)) {
    const { worktreePath } = worktree;
    if (!fs.existsSync(worktreePath)) continue;
    const headLog = await runGit(input, worktreePath, ["rev-parse", "--git-path", "logs/HEAD"]);
    if (headLog.exitCode !== 0) continue;
    const headLogPath = path.resolve(worktreePath, headLog.stdout.trim());
    if (!fs.existsSync(headLogPath)) continue;
    worktrees.push({ ...worktree, headLogPath, idleMs: input.nowMs - fs.statSync(headLogPath).mtimeMs });
  }
  return worktrees;
}

/** The worktrees T3 made for a branch of the project: the only ones that may be removed whole. */
async function listT3Worktrees(
  input: Omit<CleanupInput, "prs">,
): Promise<ReadonlyArray<IdleWorktree & { readonly branch: string }>> {
  const rawRoot = resolveT3WorktreesRootDir(input.env);
  if (!fs.existsSync(rawRoot)) return [];
  const root = fs.realpathSync.native(rawRoot);
  return (await listWorktrees(input)).filter(
    (worktree): worktree is IdleWorktree & { readonly branch: string } =>
      worktree.branch !== null &&
      isPathInside(worktree.worktreePath, root) &&
      path.basename(worktree.worktreePath).startsWith("t3-"),
  );
}

function runGit(input: Pick<CleanupInput, "env">, cwd: string, args: ReadonlyArray<string>) {
  return runCommandAsync("git", ["--no-optional-locks", ...args], {
    cwd,
    env: input.env,
    allowFailure: true,
  });
}

function hasProcessInside(dir: string): boolean {
  return processWorkingDirs().some((cwd) => isPathInside(cwd, dir));
}

function missingT3WorktreeDir(candidate: string, roots: ReadonlyArray<string>): boolean {
  for (const root of roots) {
    if (!isPathInside(candidate, root)) continue;
    const rel = path.relative(root, path.resolve(candidate));
    const parts = rel.split(path.sep);
    // T3 worktrees live at `<root>/<repo>/t3-*`, though also handle `<root>/t3-*`.
    const worktreeDir =
      parts.length >= 2 && parts[1]!.startsWith("t3-")
        ? path.join(root, parts[0]!, parts[1]!)
        : parts.length >= 1 && parts[0]!.startsWith("t3-")
          ? path.join(root, parts[0]!)
          : null;
    if (worktreeDir !== null && !fs.existsSync(worktreeDir)) return true;
  }
  return false;
}

/**
 * Ends processes whose working directory, executable, or `CARGO_MANIFEST_DIR` points into a `t3-*`
 * directory under T3's worktrees root that no longer exists, catching worktrees removed outside
 * `removeWritableWorktreeAsync` and `discardFailedWorktreeAsync`.
 */
export async function stopOrphanedWorktreeProcessesAsync(
  env?: Record<string, string | undefined>,
): Promise<ReadonlyArray<number>> {
  const rawRoot = path.resolve(resolveT3WorktreesRootDir(env));
  const roots = [rawRoot];
  try {
    const realRoot = fs.realpathSync.native(rawRoot);
    if (realRoot !== rawRoot) roots.push(realRoot);
  } catch {
    // Worktrees root may not exist yet or may have been removed.
  }
  return stopMatchingProcessesAsync((locations) =>
    locations.some((location) => missingT3WorktreeDir(location, roots)),
  );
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

export function isDiskLow(freeBytes: number | null): boolean {
  return freeBytes !== null && freeBytes < LOW_FREE_DISK_BYTES;
}

/**
 * Deletes Cargo's build output from worktrees that no agent is using, and returns the deleted paths and
 * those it could not delete. A PR can wait hours for its turn to merge with 8 to 20 GB of it; a later fix
 * round builds it again. Covers every registered worktree of the projects, also those an agent made
 * outside T3's folder. Only a directory Cargo itself tagged as a cache goes, never a source directory
 * that is also named `target`, and never one that is being written to.
 *
 * While the disk is low, output goes after `LOW_DISK_MIN_IDLE_MS`, longest idle first, until
 * `ENOUGH_FREE_DISK_BYTES` is free.
 */
export async function clearIdleCargoTargetsAsync(input: {
  readonly projectPaths: ReadonlyArray<string>;
  readonly nowMs: number;
  readonly readFreeBytes: () => number | null;
  readonly env?: Record<string, string | undefined>;
}): Promise<{ readonly cleared: ReadonlyArray<string>; readonly failed: ReadonlyArray<string> }> {
  const worktrees: IdleWorktree[] = [];
  for (const projectPath of input.projectPaths) {
    worktrees.push(...(await listWorktrees({ projectPath, nowMs: input.nowMs, env: input.env })));
  }
  worktrees.sort((a, b) => b.idleMs - a.idleMs);

  const low = isDiskLow(input.readFreeBytes());
  const cleared: string[] = [];
  const failed: string[] = [];
  for (const { worktreePath, headLogPath, idleMs } of worktrees) {
    const freeBytes = low ? input.readFreeBytes() : null;
    if (freeBytes !== null && freeBytes >= ENOUGH_FREE_DISK_BYTES) break;
    const minIdleMs = freeBytes === null ? ENDED_WORKTREE_MIN_IDLE_MS : LOW_DISK_MIN_IDLE_MS;
    if (idleMs < minIdleMs) break;

    if (!fs.existsSync(worktreePath)) continue;
    // `/proc` shows real paths, while git keeps the path a checkout was made with.
    const checkout = fs.realpathSync.native(worktreePath);
    const target = path.join(checkout, "target");
    if (!isCargoCache(target) || (await hasWriteSince(target, input.nowMs - RECENT_WRITE_MS))) continue;
    if (await holdsCheckout(target, { cwd: checkout, env: input.env })) continue;
    // Last, since the walk above and the deletes before it can take a while: an agent may be back.
    const headLog = fs.statSync(headLogPath, { throwIfNoEntry: false });
    if (!headLog || input.nowMs - headLog.mtimeMs < minIdleMs || hasProcessInside(checkout)) continue;
    try {
      await deleteCargoCache(target);
      cleared.push(target);
    } catch {
      failed.push(target);
    }
  }
  return { cleared, failed };
}

/** Whether a checkout sits inside `dir`: agents also make worktrees in ignored folders like `target`. */
async function holdsCheckout(
  dir: string,
  { cwd, env }: { readonly cwd: string; readonly env?: Record<string, string | undefined> },
): Promise<boolean> {
  const listed = await runGit({ env }, cwd, ["worktree", "list", "--porcelain"]);
  if (listed.exitCode !== 0) return true;
  return [...listed.stdout.matchAll(/^worktree (.+)$/gm)].some(
    ([, checkout]) => fs.existsSync(checkout!) && isPathInside(fs.realpathSync.native(checkout!), dir),
  );
}

/** Whether anything in `dir` was written to since then, or can't be checked, as when a build changes it. */
async function hasWriteSince(dir: string, sinceMs: number): Promise<boolean> {
  try {
    if ((await fs.promises.lstat(dir)).mtimeMs >= sinceMs) return true;
    for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
      const entryPath = path.join(dir, entry.name);
      const written = entry.isDirectory()
        ? await hasWriteSince(entryPath, sinceMs)
        : (await fs.promises.lstat(entryPath)).mtimeMs >= sinceMs;
      if (written) return true;
    }
    return false;
  } catch {
    return true;
  }
}

/** Deletes Cargo's tag last, so a later cleanup still recognizes what an interrupted delete left. */
async function deleteCargoCache(dir: string): Promise<void> {
  // Not the synchronous call: this many files would block the T3 server that runs the workflows.
  for (const entry of await fs.promises.readdir(dir)) {
    if (entry !== CARGO_TAG) await fs.promises.rm(path.join(dir, entry), { recursive: true, force: true });
  }
  await fs.promises.rm(dir, { recursive: true, force: true });
}

function isCargoCache(dir: string): boolean {
  try {
    if (!fs.lstatSync(dir).isDirectory()) return false;
    return /created by cargo/i.test(fs.readFileSync(path.join(dir, CARGO_TAG), "utf8"));
  } catch {
    return false;
  }
}
