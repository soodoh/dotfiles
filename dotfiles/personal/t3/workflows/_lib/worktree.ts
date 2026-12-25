import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { runCommandAsync } from "./exec.ts";

export interface WorktreeBinding {
  readonly worktreePath: string;
  readonly branch: string;
}

export interface WritableWorktreeSpec {
  readonly stage: "implement" | "fix";
  readonly baseBranch: string;
  readonly branchSlug?: string;
}

export interface ProvisionWritableWorktreeInput extends WritableWorktreeSpec {
  readonly projectPath: string;
  readonly env?: Record<string, string | undefined>;
}

/** The `bun` on the server's inherited PATH differs from the one the repo's `packageManager` pins. */
export interface StaleBun {
  readonly pinned: string;
  readonly actual: string;
  /** False when `<miseDataDir>/installs/bun/<pinned>` is absent locally; omitted on legacy journals. */
  readonly pinnedInstalled?: boolean;
}

export interface ProvisionedWorktree extends WorktreeBinding {
  readonly baseCommit: string;
  readonly bunInstalled: boolean;
  readonly staleBun?: StaleBun;
}

function normalizeRemoteBaseBranch(baseRef: string): string {
  const trimmed = baseRef.trim();
  if (trimmed.startsWith("refs/remotes/origin/")) {
    return trimmed.slice("refs/remotes/origin/".length);
  }
  if (trimmed.startsWith("origin/")) {
    return trimmed.slice("origin/".length);
  }
  if (trimmed.startsWith("refs/heads/")) {
    return trimmed.slice("refs/heads/".length);
  }
  return trimmed;
}

function sanitizeWorktreeBranchSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return cleaned.length > 0 ? cleaned : "work";
}

function resolveHomeDir(env: Record<string, string | undefined> = {}): string {
  return env.HOME?.trim() || process.env.HOME?.trim() || os.homedir();
}

function expandHomePath(rawPath: string, home: string): string {
  if (rawPath === "~") return home;
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return path.join(home, rawPath.slice(2));
  }
  return rawPath;
}

function resolveT3HomeDir(env: Record<string, string | undefined>): string {
  const home = resolveHomeDir(env);
  const raw = (env.T3CODE_HOME ?? process.env.T3CODE_HOME ?? "").trim();
  if (raw === "") return path.join(home, ".t3");
  return path.resolve(expandHomePath(raw, home));
}

export function resolveT3WorktreesRootDir(env: Record<string, string | undefined> = {}): string {
  const home = resolveHomeDir(env);
  const t3Home = resolveT3HomeDir(env);
  const defaultRoot = path.join(t3Home, "worktrees");
  try {
    const settingsPath = path.join(t3Home, "userdata", "settings.json");
    if (fs.existsSync(settingsPath)) {
      const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as {
        readonly worktreesDirectory?: unknown;
      };
      if (
        typeof parsed.worktreesDirectory === "string" &&
        parsed.worktreesDirectory.trim().length > 0
      ) {
        const expanded = expandHomePath(parsed.worktreesDirectory.trim(), home);
        if (path.isAbsolute(expanded)) {
          const resolved = path.resolve(expanded);
          if (path.dirname(resolved) !== resolved) {
            return resolved;
          }
        }
      }
    }
  } catch {
    // Fall back to default <t3Home>/worktrees on missing or unreadable settings.
  }
  return defaultRoot;
}

function resolveMiseDataDir(env: Record<string, string | undefined>): string {
  const home = resolveHomeDir(env);
  return (
    env.MISE_DATA_DIR?.trim() ||
    process.env.MISE_DATA_DIR?.trim() ||
    path.join(home, ".local", "share", "mise")
  );
}

function isPinnedBunInstalled(
  env: Record<string, string | undefined>,
  pinnedBun: string | undefined,
): boolean {
  if (!pinnedBun) return false;
  return fs.existsSync(path.join(resolveMiseDataDir(env), "installs", "bun", pinnedBun));
}

export function buildBunPathEnv(
  overrides: Record<string, string | undefined> = {},
  pinnedBun?: string,
): Record<string, string | undefined> {
  const home = resolveHomeDir(overrides);
  const currentPath = overrides.PATH ?? process.env.PATH ?? "";
  const entries = currentPath.split(path.delimiter).filter((entry) => entry.length > 0);
  // A long-running server keeps the versioned install dirs of its start time on PATH; the shims
  // resolve what mise selects now, so they have to come first.
  const shims = path.join(home, ".local", "share", "mise", "shims");
  const firstInstall = entries.findIndex((entry) => /[\\/]mise[\\/]installs[\\/]/.test(entry));
  if (firstInstall !== -1) {
    entries.splice(firstInstall, 0, shims);
  }
  const fallbackDirs = [
    shims,
    path.join(home, ".local", "bin"),
    path.join(home, ".bun", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  for (const dir of fallbackDirs) {
    if (!entries.includes(dir)) {
      entries.push(dir);
    }
  }
  const hasPinnedBun = isPinnedBunInstalled(overrides, pinnedBun);
  return {
    ...overrides,
    PATH: [...new Set(entries)].join(path.delimiter),
    ...(hasPinnedBun ? { MISE_BUN_VERSION: pinnedBun } : {}),
  };
}

export function readPinnedBunVersion(worktreePath: string): string | undefined {
  try {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(worktreePath, "package.json"), "utf8"),
    ) as { readonly packageManager?: unknown };
    return typeof manifest.packageManager === "string"
      ? /^bun@(\d+(?:\.\d+)*(?:-[0-9A-Za-z.-]+)?)(?:\+|$)/.exec(manifest.packageManager)?.[1]
      : undefined;
  } catch {
    return undefined;
  }
}

/** Agent shells get the server's PATH as is, so this asks without `buildBunPathEnv`. */
async function findStaleBunAsync(
  worktreePath: string,
  env: Record<string, string | undefined> | undefined,
  pinned: string | undefined,
): Promise<StaleBun | undefined> {
  if (!pinned) return undefined;
  const res = await runCommandAsync("bun", ["--version"], {
    cwd: worktreePath,
    env,
    allowFailure: true,
  });
  const actual = res.stdout.trim();
  if (res.exitCode !== 0 || actual === pinned) return undefined;
  return { pinned, actual, pinnedInstalled: isPinnedBunInstalled(env ?? {}, pinned) };
}

export async function removeWritableWorktreeAsync(
  projectPath: string,
  target: WorktreeBinding,
  env?: Record<string, string | undefined>,
): Promise<void> {
  await runCommandAsync("git", ["worktree", "remove", "--force", target.worktreePath], {
    cwd: projectPath,
    env,
    allowFailure: true,
  });
  fs.rmSync(target.worktreePath, { recursive: true, force: true });
  await runCommandAsync("git", ["worktree", "prune"], {
    cwd: projectPath,
    env,
    allowFailure: true,
  });
  await runCommandAsync("git", ["branch", "-D", target.branch], {
    cwd: projectPath,
    env,
    allowFailure: true,
  });
}

/**
 * Removes a failed attempt's worktree, first committing what it left uncommitted. The branch stays
 * when it holds any work, so a later attempt can pick that up; the disk space is freed either way.
 */
export async function discardFailedWorktreeAsync(
  projectPath: string,
  target: ProvisionedWorktree,
  env?: Record<string, string | undefined>,
): Promise<void> {
  const git = (cwd: string, args: ReadonlyArray<string>) =>
    runCommandAsync("git", args, { cwd, env, allowFailure: true });
  if (fs.existsSync(target.worktreePath)) {
    // On another branch, or detached mid-rebase, no single commit holds the work: keep it all.
    const head = await git(target.worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    if (head.stdout.trim() !== target.branch) return;
    await git(target.worktreePath, ["add", "--all"]);
    // A nested repository is staged as a bare link, which would lose its contents with the worktree.
    const staged = await git(target.worktreePath, ["diff", "--cached", "--raw", target.baseCommit]);
    if (staged.exitCode !== 0 || /^:\d+ 160000 /m.test(staged.stdout)) return;
    await git(target.worktreePath, [
      "-c",
      "user.name=T3 workflows",
      "-c",
      "user.email=t3-workflows@localhost",
      "-c",
      "commit.gpgSign=false",
      "commit",
      "--quiet",
      "--no-verify",
      "--message",
      "wip: partial work of an interrupted agent",
    ]);
    const status = await git(target.worktreePath, ["status", "--porcelain"]);
    // The work could not be committed, so the worktree is its only copy.
    if (status.exitCode !== 0 || status.stdout.trim() !== "") return;
  }
  const tip = await git(projectPath, ["rev-parse", "--verify", `refs/heads/${target.branch}`]);
  if (tip.exitCode !== 0 || tip.stdout.trim() === target.baseCommit) {
    await removeWritableWorktreeAsync(projectPath, target, env);
    return;
  }
  await git(projectPath, ["worktree", "remove", "--force", target.worktreePath]);
  fs.rmSync(target.worktreePath, { recursive: true, force: true });
  await git(projectPath, ["worktree", "prune"]);
}

export async function provisionWritableWorktreeAsync(
  input: ProvisionWritableWorktreeInput,
): Promise<ProvisionedWorktree> {
  const resolvedProjectPath = path.resolve(input.projectPath);
  const projectPath = fs.existsSync(resolvedProjectPath)
    ? fs.realpathSync.native(resolvedProjectPath)
    : resolvedProjectPath;
  const remoteBranch = normalizeRemoteBaseBranch(input.baseBranch);
  if (!remoteBranch) {
    throw new Error("baseBranch must not be empty");
  }

  const rawWorktreesRoot = path.resolve(resolveT3WorktreesRootDir(input.env));
  const repoDirName = path.basename(projectPath);
  const rawRepoWorktreesDir = path.join(rawWorktreesRoot, repoDirName);
  fs.mkdirSync(rawRepoWorktreesDir, { recursive: true });
  const repoWorktreesDir = fs.realpathSync.native(rawRepoWorktreesDir);

  const token = crypto.randomBytes(12).toString("hex");
  const worktreeDirName = `t3-${token.slice(0, 8)}-${token.slice(8)}`;
  const worktreePath = path.join(repoWorktreesDir, worktreeDirName);

  const slug = sanitizeWorktreeBranchSlug(input.branchSlug ?? remoteBranch);
  const branch = `t3/${slug}-${token.slice(0, 6)}`;

  const originCheck = await runCommandAsync("git", ["remote", "get-url", "origin"], {
    cwd: projectPath,
    env: input.env,
    allowFailure: true,
  });
  const hasOrigin = originCheck.exitCode === 0;

  let startRef = remoteBranch;
  if (hasOrigin) {
    const refspec = `+refs/heads/${remoteBranch}:refs/remotes/origin/${remoteBranch}`;
    let fetchRes = await runCommandAsync("git", ["fetch", "--no-tags", "origin", refspec], {
      cwd: projectPath,
      env: input.env,
      allowFailure: true,
      timeoutMs: 120_000,
    });
    if (fetchRes.exitCode !== 0) {
      await runCommandAsync("git", ["remote", "prune", "origin"], {
        cwd: projectPath,
        env: input.env,
        allowFailure: true,
      });
      fetchRes = await runCommandAsync("git", ["fetch", "--no-tags", "origin", refspec], {
        cwd: projectPath,
        env: input.env,
        timeoutMs: 120_000,
      });
    }
    startRef = `refs/remotes/origin/${remoteBranch}`;
  }

  const commitRes = await runCommandAsync("git", ["rev-parse", "--verify", `${startRef}^{commit}`], {
    cwd: projectPath,
    env: input.env,
  });
  const baseCommit = commitRes.stdout.trim();

  await runCommandAsync(
    "git",
    ["worktree", "add", "--no-track", "-b", branch, worktreePath, baseCommit],
    {
      cwd: projectPath,
      env: input.env,
      timeoutMs: 120_000,
    },
  );
  const canonicalWorktreePath = fs.realpathSync.native(worktreePath);

  let succeeded = false;
  try {
    await runCommandAsync("git", ["config", `branch.${branch}.t3-merge-base`, remoteBranch], {
      cwd: projectPath,
      env: input.env,
      allowFailure: true,
    });
    if (hasOrigin) {
      await runCommandAsync(
        "git",
        ["config", `branch.${branch}.t3-merge-base-ref`, `refs/remotes/origin/${remoteBranch}`],
        {
          cwd: projectPath,
          env: input.env,
          allowFailure: true,
        },
      );
    }
    await runCommandAsync("git", ["config", `branch.${branch}.gh-merge-base`, remoteBranch], {
      cwd: projectPath,
      env: input.env,
      allowFailure: true,
    });

    const pinnedBun = readPinnedBunVersion(canonicalWorktreePath);
    const staleBun = await findStaleBunAsync(canonicalWorktreePath, input.env, pinnedBun);
    const provisioned = {
      worktreePath: canonicalWorktreePath,
      branch,
      baseCommit,
      ...(staleBun ? { staleBun } : {}),
    };

    const bunLockPath = path.join(canonicalWorktreePath, "bun.lock");
    if (!fs.existsSync(bunLockPath)) {
      succeeded = true;
      return { ...provisioned, bunInstalled: false };
    }

    const installRes = await runCommandAsync("bun", ["install", "--frozen-lockfile"], {
      cwd: canonicalWorktreePath,
      env: buildBunPathEnv(input.env, pinnedBun),
      timeoutMs: 180_000,
      allowFailure: true,
    });

    if (installRes.exitCode !== 0) {
      const isHostOrTimeoutFailure =
        installRes.spawnErrorCode !== undefined ||
        installRes.signal !== undefined ||
        installRes.exitCode === 127;
      if (input.stage === "fix" && !isHostOrTimeoutFailure) {
        // Let fix agents enter PR branches whose CI failed due to a drifted/broken bun.lock.
        fs.rmSync(path.join(canonicalWorktreePath, "node_modules"), {
          recursive: true,
          force: true,
        });
        succeeded = true;
        return { ...provisioned, bunInstalled: false };
      }
      const detail =
        installRes.stderr.trim() ||
        installRes.stdout.trim() ||
        installRes.spawnErrorCode ||
        installRes.signal ||
        "non-zero exit";
      throw new Error(
        `bun install --frozen-lockfile failed (exit ${installRes.exitCode}): ${detail}`,
      );
    }

    succeeded = true;
    return { ...provisioned, bunInstalled: true };
  } finally {
    if (!succeeded) {
      await removeWritableWorktreeAsync(
        projectPath,
        { worktreePath: canonicalWorktreePath, branch },
        input.env,
      );
    }
  }
}

export function ProvisionedWorktreeSchema() {
  return Schema.Struct({
    worktreePath: Schema.String,
    branch: Schema.String,
    baseCommit: Schema.String,
    bunInstalled: Schema.Boolean,
    staleBun: Schema.optional(
      Schema.Struct({
        pinned: Schema.String,
        actual: Schema.String,
        pinnedInstalled: Schema.optional(Schema.Boolean),
      }),
    ),
  });
}

export function provisionWritableWorktree(
  input: ProvisionWritableWorktreeInput,
): T3WorkflowTypes.Effect<ProvisionedWorktree> {
  return Effect.tryPromise({
    try: () => provisionWritableWorktreeAsync(input),
    catch: (error) => (error instanceof Error ? error : new Error(String(error))),
  });
}

export function discardFailedWorktree(
  projectPath: string,
  target: ProvisionedWorktree,
): T3WorkflowTypes.Effect<void> {
  return Effect.tryPromise({
    try: () => discardFailedWorktreeAsync(projectPath, target),
    catch: (error) => (error instanceof Error ? error : new Error(String(error))),
  });
}
