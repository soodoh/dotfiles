import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type MergePolicy = "auto" | "manual";

export interface VisualTestingConfig {
  readonly compareCommands: ReadonlyArray<string>;
  readonly updateHint: string;
  readonly referencePaths: ReadonlyArray<string>;
}

export interface RepoPolicy {
  readonly id: string;
  readonly repo: string; // owner/name
  readonly projectPath: string;
  readonly defaultBranch: string;
  readonly enabled: boolean;
  readonly autoTriage: boolean;
  readonly retroEnabled: boolean;
  readonly archReviewEnabled: boolean;
  readonly mergePolicy: MergePolicy;
  readonly renovateUsesExemption: boolean;
  readonly trustedOperators: ReadonlyArray<string>;
  readonly verificationChecks: ReadonlyArray<string>;
  readonly visualTesting?: VisualTestingConfig;
  readonly extraProtectedPaths: ReadonlyArray<string>;
  /** Repo-relative directory holding the vendored skill catalog. Defaults to `.agents/skills`. */
  readonly skillsDir?: string;
}

export const DEFAULT_SKILLS_DIR = ".agents/skills";

export interface AttemptBudgets {
  readonly reviewRounds: number;
  readonly ciFixAttempts: number;
  readonly renovateCiFixAttempts: number;
  readonly conflictAttempts: number;
}

export const MAX_AUTO_TICKETS = 8;

export const WORKFLOW_LABELS = {
  needsTriage: "needs-triage",
  needsInfo: "needs-info",
  readyForAgent: "ready-for-agent",
  readyForHuman: "ready-for-human",
  agentWorking: "agent-working",
  agentWaiting: "agent-waiting",
  wontfix: "wontfix",
  spec: "spec",
  specConfirm: "spec:confirm",
  specSplit: "spec:split",
  retro: "retro",
  archReview: "arch-review",
  tierStrong: "tier:strong",
} as const;

/** Labels that mark an issue as claimed for (or being worked by) an agent run; cleared when its work ends. */
export const ISSUE_CLAIM_LABELS = [
  WORKFLOW_LABELS.readyForAgent,
  WORKFLOW_LABELS.agentWorking,
  WORKFLOW_LABELS.agentWaiting,
] as const;

export function isStrongTier(labels: ReadonlyArray<string>): boolean {
  return labels.includes(WORKFLOW_LABELS.tierStrong);
}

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
  renovateCiFixAttempts: 1,
  conflictAttempts: 2,
};

export const RETRO_THRESHOLDS = {
  minCompletedPrs: 10,
  maxBatchCompletedPrs: 12,
  maxAgeDays: 7,
  maxFindings: 5,
  dismissCooldownDays: 30,
} as const;

export const ARCH_REVIEW_THRESHOLDS = {
  specMinChangedFiles: 6,
  specMinChangedLines: 300,
  churnMinChangedFiles: 12,
  churnMinChangedLines: 600,
  burstMinAddedFiles: 5,
  burstMinChangedLines: 400,
  maxCandidates: 3,
  maxOpenArchIssues: 0,
  dismissCooldownDays: 60,
  maxTrackedExcludedShas: 500,
} as const;

export const WORKFLOW_ROLE_LABELS: ReadonlyArray<string> = [
  WORKFLOW_LABELS.needsTriage,
  WORKFLOW_LABELS.needsInfo,
  WORKFLOW_LABELS.readyForAgent,
  WORKFLOW_LABELS.readyForHuman,
  WORKFLOW_LABELS.agentWorking,
  WORKFLOW_LABELS.agentWaiting,
  WORKFLOW_LABELS.wontfix,
  WORKFLOW_LABELS.specSplit,
];

/**
 * Deterministic role resolution for triage: untrusted authors never become ready-for-agent, and a
 * ticket flagged as a likely duplicate of another open ticket/PR is held in needs-info instead.
 */
export function resolveTriageRole(
  nextRole: "ready-for-agent" | "ready-for-human" | "needs-info" | "wontfix",
  authorTrusted: boolean,
  likelyDuplicateOf: ReadonlyArray<number>,
): "ready-for-agent" | "ready-for-human" | "needs-info" | "wontfix" {
  if (nextRole !== "ready-for-agent") return nextRole;
  if (!authorTrusted) return "ready-for-human";
  if (likelyDuplicateOf.length > 0) return "needs-info";
  return nextRole;
}

export function hasTriagedRole(labels: ReadonlyArray<string>): boolean {
  if (labels.includes(WORKFLOW_LABELS.needsTriage)) return false;
  return (
    labels.includes(WORKFLOW_LABELS.readyForAgent) ||
    labels.includes(WORKFLOW_LABELS.readyForHuman) ||
    labels.includes(WORKFLOW_LABELS.needsInfo) ||
    labels.includes(WORKFLOW_LABELS.wontfix) ||
    labels.includes(WORKFLOW_LABELS.specSplit)
  );
}

/**
 * Returns true when an open issue should be picked up by `triage`:
 * - Explicitly labeled `needs-triage` (and not already working/waiting), OR
 * - Newly opened without any workflow role label, `wayfinder:*` HITL label, or existing sub-issues
 *   (excluding Renovate's Dependency Dashboard).
 */
export function needsAutoTriage(issue: {
  readonly labels: ReadonlyArray<string>;
  readonly author: string;
  readonly subIssueCount?: number;
}): boolean {
  if (
    issue.labels.includes(WORKFLOW_LABELS.agentWorking) ||
    issue.labels.includes(WORKFLOW_LABELS.agentWaiting)
  ) {
    return false;
  }
  if (issue.labels.includes(WORKFLOW_LABELS.needsTriage)) {
    return true;
  }
  if ((issue.subIssueCount ?? 0) > 0) {
    return false;
  }
  if (isRenovateBot(issue.author)) {
    return false;
  }
  if (issue.labels.some((label) => label.startsWith("wayfinder:"))) {
    return false;
  }
  return !issue.labels.some((label) => WORKFLOW_ROLE_LABELS.includes(label));
}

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
 * `openfit`, `openbudget`, and `openstudy` are temporarily paused
 * (`enabled: false`) to conserve LLM usage; flip them back to `enabled: true`
 * to resume. `hame` stays `mergePolicy: "manual"` until its CI runs
 * typecheck and tests, not just lint.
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
    enabled: false,
    autoTriage: true,
    retroEnabled: true,
    archReviewEnabled: true,
    mergePolicy: "auto",
    renovateUsesExemption: true,
    trustedOperators: DEFAULT_TRUSTED_OPERATORS,
    verificationChecks: ["bun run lint", "bun run typecheck", "bun run test:run"],
    visualTesting: {
      compareCommands: [
        "apps/openfit/scripts/visual-test.sh components",
        "apps/openfit/scripts/visual-test.sh app",
      ],
      updateHint:
        "apps/openfit/scripts/visual-test.sh {components|app} --update <test-file> [<test-file>...]",
      referencePaths: [
        "apps/openfit/visual/components/__screenshots__/",
        "apps/openfit/e2e/visual/__screenshots__/",
      ],
    },
    extraProtectedPaths: [
      "apps/openfit/scripts/Dockerfile.visual",
      "apps/openfit/scripts/visual-test.sh",
      "apps/openfit/playwright.visual.config.ts",
      "apps/openfit/vitest.visual.config.ts",
    ],
  },
  {
    id: "openbudget",
    repo: "soodoh/openbudget",
    projectPath: projectPath("openbudget"),
    defaultBranch: "main",
    enabled: false,
    autoTriage: true,
    retroEnabled: true,
    archReviewEnabled: true,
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
    autoTriage: true,
    retroEnabled: true,
    archReviewEnabled: true,
    mergePolicy: "auto",
    renovateUsesExemption: true,
    trustedOperators: DEFAULT_TRUSTED_OPERATORS,
    verificationChecks: ["bun run lint", "bun run typecheck", "bun run test", "bun run build"],
    extraProtectedPaths: [],
  },
  {
    id: "hame",
    repo: "soodoh/hame",
    projectPath: projectPath("hame"),
    defaultBranch: "main",
    enabled: true,
    autoTriage: true,
    retroEnabled: true,
    archReviewEnabled: true,
    mergePolicy: "manual",
    renovateUsesExemption: true,
    trustedOperators: DEFAULT_TRUSTED_OPERATORS,
    verificationChecks: ["bun run lint"],
    extraProtectedPaths: [],
  },
  {
    id: "dotfiles",
    repo: "soodoh/dotfiles",
    projectPath: resolveDotfilesProjectPath(),
    defaultBranch: "main",
    enabled: true,
    autoTriage: false,
    retroEnabled: false,
    archReviewEnabled: false,
    mergePolicy: "manual",
    renovateUsesExemption: false,
    trustedOperators: DEFAULT_TRUSTED_OPERATORS,
    verificationChecks: ["mise run validate:fast"],
    extraProtectedPaths: ["dotfiles/personal/t3/workflows/"],
    skillsDir: "dotfiles/personal/agents/skills",
  },
];

function withResolvedProjectPath(entry: RepoPolicy): RepoPolicy {
  const resolvedPath =
    entry.id === "dotfiles" ? resolveDotfilesProjectPath() : projectPath(entry.id);
  return resolvedPath === entry.projectPath ? entry : { ...entry, projectPath: resolvedPath };
}

export function getRepoPolicy(repoOrId: string): RepoPolicy | undefined {
  const found = MANAGED_REPOS.find((entry) => entry.repo === repoOrId || entry.id === repoOrId);
  return found ? withResolvedProjectPath(found) : undefined;
}

export function getEnabledRepos(): ReadonlyArray<RepoPolicy> {
  return MANAGED_REPOS.filter((entry) => entry.enabled).map(withResolvedProjectPath);
}

export function getRetroRepos(): ReadonlyArray<RepoPolicy> {
  return MANAGED_REPOS.filter((entry) => entry.enabled && entry.retroEnabled).map(
    withResolvedProjectPath,
  );
}

export function getArchReviewRepos(): ReadonlyArray<RepoPolicy> {
  return MANAGED_REPOS.filter((entry) => entry.enabled && entry.archReviewEnabled).map(
    withResolvedProjectPath,
  );
}

export function getDotfilesRepoPolicy(): RepoPolicy {
  const found = MANAGED_REPOS.find((entry) => entry.id === "dotfiles");
  if (!found) {
    throw new Error("Missing required 'dotfiles' entry in MANAGED_REPOS");
  }
  return withResolvedProjectPath(found);
}

export function normalizeLogin(login: string): string {
  return login.trim().toLowerCase();
}

export function isTrustedOperator(login: string, policy: RepoPolicy): boolean {
  const normalized = normalizeLogin(login);
  return policy.trustedOperators.some((op) => normalizeLogin(op) === normalized);
}

/**
 * Trust check for issues eligible for unattended execution (`to-tickets` / `implement`):
 * - Standard trusted operators (`soodoh`, `app/soodoh-agent`, etc.) are always trusted.
 * - After retiring a GitHub App, GitHub's GraphQL API reports its historical issues as
 *   `author.login = "app/"`. Trust those ONLY when the issue already carries the
 *   repo-write-gated `ready-for-agent` label (external users cannot apply labels).
 */
export function isTrustedIssueAuthor(
  issue: {
    readonly author: string;
    readonly labels: ReadonlyArray<string>;
  },
  policy: RepoPolicy,
): boolean {
  if (isTrustedOperator(issue.author, policy)) return true;
  return (
    normalizeLogin(issue.author) === "app/" &&
    issue.labels.includes(WORKFLOW_LABELS.readyForAgent)
  );
}

/**
 * Extracts the issue number from an issue-stage idempotency key (`<stage>/<owner>/<repo>#<num>/...`).
 */
export function parseIssueNumberFromRunKey(
  key: string,
  stage: string,
  repo: string,
): number | null {
  const prefix = `${stage}/${repo}#`;
  if (!key.startsWith(prefix)) return null;
  const rest = key.slice(prefix.length);
  const slashIdx = rest.indexOf("/");
  const numStr = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
  if (!/^\d+$/.test(numStr)) return null;
  const num = Number(numStr);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

/**
 * Extracts the PR number from a `pr-lifecycle` idempotency key (`pr/<owner>/<repo>#<num>/<sha>`).
 */
export function parsePrNumberFromRunKey(key: string, repo: string): number | null {
  return parseIssueNumberFromRunKey(key, "pr", repo);
}

/**
 * Trust check for PR authors:
 * - Standard trusted operators (`soodoh`, `app/soodoh-agent`, etc.) are always trusted.
 * - After retiring a GitHub App, GitHub's GraphQL API reports its historical PRs as
 *   `author.login = "app/"`. Trust those ONLY when the PR head branch lives on the base
 *   repository itself (`isCrossRepository === false`, impossible for external forks) AND
 *   uses the historical `agent/` branch prefix.
 */
export function isTrustedPrAuthor(
  pr: {
    readonly author: string;
    readonly isCrossRepository?: boolean;
    readonly headRefName: string;
  },
  policy: RepoPolicy,
): boolean {
  if (isTrustedOperator(pr.author, policy)) return true;
  return (
    normalizeLogin(pr.author) === "app/" &&
    pr.isCrossRepository === false &&
    pr.headRefName.startsWith("agent/")
  );
}

export function isRenovateBot(login: string): boolean {
  const normalized = normalizeLogin(login);
  return RENOVATE_BOT_LOGINS.some((bot) => normalizeLogin(bot) === normalized);
}

/**
 * Same-repo Renovate PRs (never forks) are eligible for a single bounded CI auto-fix round.
 */
export function canAutoFixRenovatePr(pr: {
  readonly author: string;
  readonly isCrossRepository?: boolean;
}): boolean {
  return isRenovateBot(pr.author) && pr.isCrossRepository === false;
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
