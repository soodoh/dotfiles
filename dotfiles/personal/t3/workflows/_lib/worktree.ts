import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { runCommandAsync } from "./exec.ts";

export interface WritableWorktreeSpec {
  readonly stage: "implement" | "fix";
  readonly baseBranch: string;
  readonly branchSlug?: string;
}

export interface ProvisionWritableWorktreeInput extends WritableWorktreeSpec {
  readonly projectPath: string;
  readonly worktreesRootDir?: string;
  readonly env?: Record<string, string | undefined>;
}

export interface ProvisionedWorktree {
  readonly worktreePath: string;
  readonly branch: string;
  readonly baseCommit: string;
  readonly bunInstalled: boolean;
  readonly installWarning?: string;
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

function resolveT3HomeDir(env: Record<string, string | undefined>): string {
  const effectiveHome = env.HOME?.trim() || process.env.HOME?.trim() || os.homedir();
  const raw = (env.T3CODE_HOME ?? process.env.T3CODE_HOME ?? "").trim();
  if (raw === "") return path.join(effectiveHome, ".t3");
  if (raw === "~") return effectiveHome;
  if (raw.startsWith("~/") || raw.startsWith("~\\")) {
    return path.join(effectiveHome, raw.slice(2));
  }
  return path.resolve(raw);
}

export function resolveT3WorktreesRootDir(env: Record<string, string | undefined> = {}): string {
  const effectiveHome = env.HOME?.trim() || process.env.HOME?.trim() || os.homedir();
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
        const raw = parsed.worktreesDirectory.trim();
        const expanded =
          raw === "~"
            ? effectiveHome
            : raw.startsWith("~/") || raw.startsWith("~\\")
              ? path.join(effectiveHome, raw.slice(2))
              : raw;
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

function buildBunPathEnv(
  overrides: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  const home = overrides.HOME?.trim() || process.env.HOME?.trim() || os.homedir();
  const currentPath = overrides.PATH ?? process.env.PATH ?? "";
  const entries = currentPath.split(path.delimiter).filter((entry) => entry.length > 0);
  const fallbackDirs = [
    path.join(home, ".local", "share", "mise", "shims"),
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
  return {
    ...overrides,
    PATH: entries.join(path.delimiter),
  };
}

export async function provisionWritableWorktreeAsync(
  input: ProvisionWritableWorktreeInput,
): Promise<ProvisionedWorktree> {
  const projectPath = path.resolve(input.projectPath);
  const remoteBranch = normalizeRemoteBaseBranch(input.baseBranch);
  if (!remoteBranch) {
    throw new Error("baseBranch must not be empty");
  }

  const worktreesRoot = path.resolve(
    input.worktreesRootDir ?? resolveT3WorktreesRootDir(input.env),
  );
  const repoDirName = path.basename(projectPath);
  const token = crypto.randomBytes(12).toString("hex");
  const worktreeDirName = `t3-${token.slice(0, 8)}-${token.slice(8)}`;
  const worktreePath = path.join(worktreesRoot, repoDirName, worktreeDirName);

  const slug = sanitizeWorktreeBranchSlug(input.branchSlug ?? `${input.stage}-${remoteBranch}`);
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

  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  await runCommandAsync(
    "git",
    ["worktree", "add", "--no-track", "-b", branch, worktreePath, baseCommit],
    {
      cwd: projectPath,
      env: input.env,
      timeoutMs: 120_000,
    },
  );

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

    const bunLockPath = path.join(worktreePath, "bun.lock");
    if (!fs.existsSync(bunLockPath)) {
      succeeded = true;
      return {
        worktreePath,
        branch,
        baseCommit,
        bunInstalled: false,
      };
    }

    try {
      await runCommandAsync("bun", ["install", "--frozen-lockfile"], {
        cwd: worktreePath,
        env: buildBunPathEnv(input.env),
        timeoutMs: 180_000,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const isSpawnFailure = /\b(?:ENOENT|EACCES)\b/.test(message);
      if (input.stage === "fix" && !isSpawnFailure) {
        succeeded = true;
        return {
          worktreePath,
          branch,
          baseCommit,
          bunInstalled: false,
          installWarning: message,
        };
      }
      throw error;
    }

    succeeded = true;
    return {
      worktreePath,
      branch,
      baseCommit,
      bunInstalled: true,
    };
  } finally {
    if (!succeeded) {
      await runCommandAsync("git", ["worktree", "remove", "--force", worktreePath], {
        cwd: projectPath,
        env: input.env,
        allowFailure: true,
      });
      fs.rmSync(worktreePath, { recursive: true, force: true });
      await runCommandAsync("git", ["branch", "-D", branch], {
        cwd: projectPath,
        env: input.env,
        allowFailure: true,
      });
    }
  }
}

export function ProvisionedWorktreeSchema() {
  return Schema.Struct({
    worktreePath: Schema.String,
    branch: Schema.String,
    baseCommit: Schema.String,
    bunInstalled: Schema.Boolean,
    installWarning: Schema.optional(Schema.String),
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
