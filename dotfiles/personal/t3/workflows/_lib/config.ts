import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type MergePolicy = "auto" | "manual";

export interface RepoPolicy {
  readonly id: string;
  readonly repo: string; // owner/name
  readonly projectPath: string;
  readonly defaultBranch: string;
  readonly enabled: boolean;
  readonly mergePolicy: MergePolicy;
  readonly renovateUsesExemption: boolean;
  readonly trustedOperators: ReadonlyArray<string>;
  readonly verificationChecks: ReadonlyArray<string>;
  readonly extraProtectedPaths: ReadonlyArray<string>;
}

export interface AttemptBudgets {
  readonly reviewRounds: number;
  readonly ciFixAttempts: number;
  readonly conflictAttempts: number;
}

export const WORKFLOW_LABELS = {
  needsTriage: "needs-triage",
  needsInfo: "needs-info",
  readyForAgent: "ready-for-agent",
  readyForHuman: "ready-for-human",
  agentWorking: "agent-working",
  agentWaiting: "agent-waiting",
  wontfix: "wontfix",
  spec: "spec",
  retro: "retro",
  tierStrong: "tier:strong",
} as const;

export const DEFAULT_TRUSTED_OPERATORS: ReadonlyArray<string> = [
  "soodoh",
  "app/soodoh-agent",
  "soodoh-agent[bot]",
];

export const RENOVATE_BOT_LOGINS: ReadonlyArray<string> = ["renovate[bot]", "app/renovate"];

export const DEFAULT_PROTECTED_PREFIXES: ReadonlyArray<string> = [
  ".github/",
  ".agent-workflows/",
  ".claude/",
  ".codex/",
  ".pi/",
  ".agents/",
];

export const DEFAULT_PROTECTED_EXACT: ReadonlyArray<string> = ["CODEOWNERS"];

export const DEFAULT_BUDGETS: AttemptBudgets = {
  reviewRounds: 2,
  ciFixAttempts: 2,
  conflictAttempts: 2,
};

export const RETRO_THRESHOLDS = {
  minRunNotes: 10,
  maxAgeDays: 7,
  maxFindings: 5,
  dismissCooldownDays: 30,
} as const;

function homeDir(): string {
  return process.env.HOME || os.homedir();
}

export function resolveDotfilesProjectPath(): string {
  if (process.env.T3_DOTFILES_PROJECT) {
    return process.env.T3_DOTFILES_PROJECT;
  }
  const projectsCheckout = path.join(homeDir(), "Projects", "dotfiles");
  if (fs.existsSync(path.join(projectsCheckout, ".git"))) {
    return projectsCheckout;
  }
  return path.join(homeDir(), ".local", "share", "dotfiles-repo");
}

function projectPath(name: string): string {
  const base = process.env.T3_PROJECTS_DIR || path.join(homeDir(), "Projects");
  return path.join(base, name);
}

/**
 * Managed repositories.
 *
 * Canary rollout starts with `openfit` enabled. Flip `openbudget` and `openstudy`
 * to `enabled: true` once `openfit` passes end-to-end verification, then remove
 * `.github/workflows/agents.yml` from each repo.
 *
 * `dotfiles` stays `mergePolicy: "manual"` and serves as the `retro` target for
 * cross-repo workflow/prompt/skill improvements.
 */
export const MANAGED_REPOS: ReadonlyArray<RepoPolicy> = [
  {
    id: "openfit",
    repo: "soodoh/openfit",
    projectPath: projectPath("openfit"),
    defaultBranch: "main",
    enabled: true,
    mergePolicy: "auto",
    renovateUsesExemption: true,
    trustedOperators: DEFAULT_TRUSTED_OPERATORS,
    verificationChecks: ["bun run lint", "bun run typecheck", "bun run test:run"],
    extraProtectedPaths: [],
  },
  {
    id: "openbudget",
    repo: "soodoh/openbudget",
    projectPath: projectPath("openbudget"),
    defaultBranch: "main",
    enabled: false,
    mergePolicy: "auto",
    renovateUsesExemption: true,
    trustedOperators: DEFAULT_TRUSTED_OPERATORS,
    verificationChecks: [
      "bun run lint",
      "bun run db:check",
      "bun run typecheck",
      "bun run test:run",
    ],
    extraProtectedPaths: [],
  },
  {
    id: "openstudy",
    repo: "soodoh/openstudy",
    projectPath: projectPath("openstudy"),
    defaultBranch: "main",
    enabled: false,
    mergePolicy: "auto",
    renovateUsesExemption: true,
    trustedOperators: DEFAULT_TRUSTED_OPERATORS,
    verificationChecks: ["bun run lint", "bun run typecheck", "bun run test", "bun run build"],
    extraProtectedPaths: [],
  },
  {
    id: "dotfiles",
    repo: "soodoh/dotfiles",
    projectPath: resolveDotfilesProjectPath(),
    defaultBranch: "main",
    enabled: false,
    mergePolicy: "manual",
    renovateUsesExemption: false,
    trustedOperators: DEFAULT_TRUSTED_OPERATORS,
    verificationChecks: ["mise run validate:fast"],
    extraProtectedPaths: ["dotfiles/personal/t3/workflows/"],
  },
];

export function getRepoPolicy(repoOrId: string): RepoPolicy | undefined {
  return MANAGED_REPOS.find((entry) => entry.repo === repoOrId || entry.id === repoOrId);
}

export function getEnabledRepos(): ReadonlyArray<RepoPolicy> {
  return MANAGED_REPOS.filter((entry) => entry.enabled);
}

export function getDotfilesRepoPolicy(): RepoPolicy {
  const found = MANAGED_REPOS.find((entry) => entry.id === "dotfiles");
  if (!found) {
    throw new Error("Missing required 'dotfiles' entry in MANAGED_REPOS");
  }
  return found;
}

export function normalizeLogin(login: string): string {
  return login.trim().toLowerCase();
}

export function isTrustedOperator(login: string, policy: RepoPolicy): boolean {
  const normalized = normalizeLogin(login);
  return policy.trustedOperators.some((op) => normalizeLogin(op) === normalized);
}

export function isRenovateBot(login: string): boolean {
  const normalized = normalizeLogin(login);
  return RENOVATE_BOT_LOGINS.some((bot) => normalizeLogin(bot) === normalized);
}

export function isProtectedPath(filePath: string, policy: RepoPolicy): boolean {
  const normalized = filePath.replace(/^\/+/, "");
  if (DEFAULT_PROTECTED_EXACT.includes(normalized)) return true;
  if (DEFAULT_PROTECTED_PREFIXES.some((prefix) => normalized.startsWith(prefix))) return true;
  return policy.extraProtectedPaths.some((pattern) =>
    pattern.endsWith("/") ? normalized.startsWith(pattern) : normalized === pattern,
  );
}

export function findProtectedPaths(
  changedFiles: ReadonlyArray<string>,
  policy: RepoPolicy,
): ReadonlyArray<string> {
  return changedFiles.filter((filePath) => isProtectedPath(filePath, policy));
}

/**
 * Returns true if the diff only changes `uses:` lines in `.github/workflows/*.yml|*.yaml`
 * (allowing Renovate GitHub Actions SHA bumps to auto-merge when `renovateUsesExemption` is true).
 */
export function isRenovateUsesOnlyDiff(
  changedFiles: ReadonlyArray<string>,
  unifiedDiff: string,
): boolean {
  if (changedFiles.length === 0) return false;
  const allWorkflowYaml = changedFiles.every((filePath) =>
    /^\.github\/workflows\/[^/]+\.ya?ml$/.test(filePath),
  );
  if (!allWorkflowYaml) return false;

  let sawChange = false;
  for (const line of unifiedDiff.split("\n")) {
    if (
      line.startsWith("+++") ||
      line.startsWith("---") ||
      line.startsWith("@@") ||
      line.startsWith("diff ") ||
      line.startsWith("index ")
    ) {
      continue;
    }
    if (line.startsWith("+") || line.startsWith("-")) {
      sawChange = true;
      const body = line.slice(1);
      if (!/^\s*-?\s*uses:\s+\S+/.test(body)) {
        return false;
      }
    }
  }
  return sawChange;
}
