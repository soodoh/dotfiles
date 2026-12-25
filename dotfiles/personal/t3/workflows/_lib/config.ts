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
  /** Names before a rename; links under them in PR bodies still mean this repo. */
  readonly formerRepos?: ReadonlyArray<string>;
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
  /**
   * CI check that decides whether an Actions job that never got a runner blocks a PR. While it passes,
   * such a job in its workflow run counts as skipped. Without one, the job is re-run.
   */
  readonly gateCheck?: string;
  readonly visualTesting?: VisualTestingConfig;
  /**
   * Repo-specific Elevated-Review Paths on top of the defaults: literal files, or directory
   * prefixes ending in `/` (no globs). See `isElevatedPath`.
   */
  readonly extraElevatedPaths: ReadonlyArray<string>;
  /**
   * Files that two tickets may edit at once, because their conflicts are small or resolved by a
   * command: lockfiles, and files most tickets add a line to (same forms). See `findFileOverlap`.
   */
  readonly trivialFiles: ReadonlyArray<string>;
  /**
   * Opt-in milestone gating for `to-tickets`. Each drafted ticket names its `M<n>` milestone; on
   * approval the ticket gets the GitHub milestone whose title starts with `M<n>`. While the
   * `M<n-1> accepted` gate issue is open, the dispatcher (and `to-tickets`' own queueing) holds
   * every `M<n>` ticket unless the owner adds `start-early`, which keeps later-milestone work out
   * of the frontier until the owner closes the gate. Gates are not `blocked_by` edges: GitHub caps
   * an issue at 100 blocking relations.
   */
  readonly milestoneGates?: boolean;
  /** Repo-relative directory holding the vendored skill catalog. Defaults to `.agents/skills`. */
  readonly skillsDir?: string;
  /**
   * Further review guidance the repo's standards docs point to, on top of `REVIEW_RUBRIC_DOCS`:
   * literal files, or directory prefixes ending in `/`. Read from the base branch, and elevated.
   */
  readonly reviewRubricPaths?: ReadonlyArray<string>;
  /**
   * Paths whose base-branch files are only listed for the reviewer (same forms). Defaults to
   * `DEFAULT_REVIEW_INDEX_PATHS`; elevated too.
   */
  readonly reviewIndexPaths?: ReadonlyArray<string>;
}

export const DEFAULT_SKILLS_DIR = ".agents/skills";

/** Repo docs the reviewer grades against; read from the base branch, never the PR head. */
export const REVIEW_RUBRIC_DOCS: ReadonlyArray<string> = [
  "AGENTS.md",
  "CODING_STANDARDS.md",
  "GLOSSARY.md",
];

export const DEFAULT_REVIEW_INDEX_PATHS: ReadonlyArray<string> = ["docs/adr/"];

export function reviewIndexPaths(policy: Pick<RepoPolicy, "reviewIndexPaths">): ReadonlyArray<string> {
  return policy.reviewIndexPaths ?? DEFAULT_REVIEW_INDEX_PATHS;
}

/** Literal matching: an exact file, or a directory prefix ending in `/`. */
export function matchesRepoPath(filePath: string, patterns: ReadonlyArray<string>): boolean {
  return patterns.some((pattern) =>
    pattern.endsWith("/") ? filePath.startsWith(pattern) : filePath === pattern,
  );
}

/** Optional repo helper that splits the review diff; executed only from the base branch. */
export const REVIEW_DIFF_SCRIPT = "scripts/review-diff.sh";

/** Repo-relative directory of the vendored `code-review` skill. */
export function reviewSkillDir(policy: Pick<RepoPolicy, "skillsDir">): string {
  return `${policy.skillsDir ?? DEFAULT_SKILLS_DIR}/code-review`;
}

export interface AttemptBudgets {
  readonly reviewRounds: number;
  /**
   * Most review-fix rounds a PR may spend before a human is asked, counting rounds the workflow
   * grants itself while the review converges (see `decideReviewBudget`). Operator grants may exceed it.
   */
  readonly reviewRoundsHardCap: number;
  readonly ciFixAttempts: number;
  readonly conflictAttempts: number;
}

/**
 * Coding agents (implement runs and PR fix rounds) working in one repo at once. Each repo has its own
 * pool. Every run gets its own worktree and build output, so the cap is about AI quota, merge conflicts
 * between parallel PRs, and CI runners rather than safety.
 */
export const REPO_WORK_LIMIT = 5;

/**
 * Coding agents working at once across every repo, on top of `REPO_WORK_LIMIT`: they all share one
 * machine's CPU. `test-slot.sh` separately caps how many of them run a full test suite at once.
 */
export const TOTAL_WORK_LIMIT = 6;

/**
 * No new agent starts while the worktrees' disk has less free space than this. A full disk cuts off
 * every running agent, and builds already under way keep growing: a stead worktree's build output is
 * usually 7-11 GB and has reached 21 GB.
 */
export const MIN_FREE_DISK_BYTES = 30 * 1024 ** 3;

/**
 * Below this, the dispatcher starts a cleanup without waiting for the hourly one, and the cleanup clears
 * build output sooner. High enough above `MIN_FREE_DISK_BYTES` that agents rarely have to wait.
 */
export const LOW_FREE_DISK_BYTES = 60 * 1024 ** 3;

/** A cleanup that found the disk low stops clearing build output once this much is free. */
export const ENOUGH_FREE_DISK_BYTES = 90 * 1024 ** 3;

/** PR reviews running at once, across every repo. */
export const REVIEW_LIMIT = 6;

/** Issue triages running at once, across every repo. */
export const TRIAGE_LIMIT = 4;

/** Planned-file estimates for unlisted tickets running at once, across every repo. */
export const ESTIMATE_LIMIT = 4;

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
  /** Issues without a tier label run on the standard tier. */
  tierStrong: "tier:strong",
  tierSmall: "tier:small",
  /** Triage's agent run failed; the dispatcher retries with backoff before a human is asked. */
  triageFailed: "triage-failed",
  /** The owner lets a ticket start despite overlapping work or a ticket that goes first. */
  startAnyway: "start-anyway",
  /** The owner lets a ticket start although the previous milestone's gate is still open. */
  startEarly: "start-early",
  /** PR auto-merged after the reviewer risk-assessed changes to Elevated-Review Paths. */
  autoMergedElevated: "auto-merged:elevated",
} as const;

/** Labels that mark an issue as claimed for (or being worked by) an agent run; cleared when its work ends. */
export const ISSUE_CLAIM_LABELS = [
  WORKFLOW_LABELS.readyForAgent,
  WORKFLOW_LABELS.agentWorking,
  WORKFLOW_LABELS.agentWaiting,
] as const;

/** The model tier an issue's labels ask for; the larger one if both are set. */
export function tierOfLabels(labels: ReadonlyArray<string>): "small" | "standard" | "strong" {
  if (labels.includes(WORKFLOW_LABELS.tierStrong)) return "strong";
  return labels.includes(WORKFLOW_LABELS.tierSmall) ? "small" : "standard";
}

/** The label for an agent's own sizing of an issue, if it is not standard. */
export function tierLabelFor(sizing: {
  readonly strong: boolean;
  readonly small: boolean | undefined;
}): string | undefined {
  if (sizing.strong) return WORKFLOW_LABELS.tierStrong;
  return sizing.small ? WORKFLOW_LABELS.tierSmall : undefined;
}

export const DEFAULT_TRUSTED_OPERATORS: ReadonlyArray<string> = [
  "soodoh",
  "app/soodoh-agent",
  "soodoh-agent[bot]",
];

export const RENOVATE_BOT_LOGINS: ReadonlyArray<string> = ["renovate[bot]", "app/renovate"];

/**
 * Elevated-Review Paths (every repo): agent harness config, CI, and the files that steer agents.
 * Touching one never forces a human merge by itself; the reviewer must give an explicit risk
 * assessment instead (see `buildReviewBrief`). The deterministic human floor is
 * `findMergeHardFloorReasons`.
 */
export const DEFAULT_ELEVATED_PREFIXES: ReadonlyArray<string> = [
  ".github/",
  ".agent-workflows/",
  ".claude/",
  ".codex/",
  ".pi/",
  ".agents/",
];

/** Repo-root files that are elevated, including the diff helper the reviewer runs. */
export const DEFAULT_ELEVATED_EXACT: ReadonlyArray<string> = [
  "CODEOWNERS",
  "renovate.json",
  REVIEW_DIFF_SCRIPT,
];

/**
 * Agent instruction files and every review rubric doc, elevated wherever they live (nested ones
 * scope a subtree). Derived from `REVIEW_RUBRIC_DOCS` so a doc the reviewer grades against can
 * never change without a risk assessment.
 */
export const DEFAULT_ELEVATED_BASENAMES: ReadonlyArray<string> = [
  ...new Set([...REVIEW_RUBRIC_DOCS.map((doc) => path.posix.basename(doc)), "CLAUDE.md"]),
];

/**
 * Files agent harnesses load on their own when a session starts in a checkout (project
 * instructions, settings and hooks, MCP servers, skills). The review worktree resets them to the
 * base branch so the PR under review cannot steer its own reviewer.
 */
const HARNESS_AUTOLOAD_BASENAMES: ReadonlyArray<string> = [
  "AGENTS.md",
  "AGENTS.override.md",
  "CLAUDE.md",
  "CLAUDE.local.md",
  "GEMINI.md",
];
const HARNESS_AUTOLOAD_ROOT_DIRS: ReadonlyArray<string> = [
  ".claude",
  ".codex",
  ".pi",
  ".agents",
  ".agent",
  ".gemini",
];
const HARNESS_AUTOLOAD_ROOT_FILES: ReadonlyArray<string> = [".mcp.json"];

export function isHarnessAutoloadPath(
  filePath: string,
  policy: Pick<RepoPolicy, "skillsDir">,
): boolean {
  const normalized = filePath.replace(/^\/+/, "");
  if (HARNESS_AUTOLOAD_BASENAMES.includes(path.posix.basename(normalized))) return true;
  if (HARNESS_AUTOLOAD_ROOT_FILES.includes(normalized)) return true;
  const dirs = [...HARNESS_AUTOLOAD_ROOT_DIRS, policy.skillsDir ?? DEFAULT_SKILLS_DIR];
  return dirs.some((dir) => normalized === dir || normalized.startsWith(`${dir}/`));
}

export const DEFAULT_BUDGETS: AttemptBudgets = {
  reviewRounds: 2,
  reviewRoundsHardCap: 4,
  ciFixAttempts: 2,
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

/**
 * Whether the dispatcher starts `triage` for this issue. Repos with `autoTriage` triage every
 * eligible issue; the others triage only `retro` findings the workflow filed as `needs-triage`
 * (both labels need repo write access), so a finding's premise is checked before any work starts.
 */
export function isTriageDispatchable(
  policy: Pick<RepoPolicy, "autoTriage">,
  issue: {
    readonly labels: ReadonlyArray<string>;
    readonly author: string;
    readonly subIssueCount?: number;
  },
): boolean {
  if (!needsAutoTriage(issue)) return false;
  if (policy.autoTriage) return true;
  return (
    issue.labels.includes(WORKFLOW_LABELS.needsTriage) &&
    issue.labels.includes(WORKFLOW_LABELS.retro)
  );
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
  return resolveLiveCheckoutPath();
}

/** The checkout whose workflows and skills runs actually use; `mise run t3:deploy` updates it. */
export function resolveLiveCheckoutPath(): string {
  return process.env.T3_LIVE_CHECKOUT || path.join(homeDir(), ".local", "share", "dotfiles-repo");
}

/**
 * The command an agent runs for a check. Full test suites and visual tests go through `test-slot.sh`, which
 * makes them take turns across every worktree on the machine.
 */
export function verificationCommand(check: string): string {
  const isFullSuite = /\btest\b/.test(check) || check === "mise run check";
  if (!isFullSuite) return check;
  const script = path.join(
    resolveDotfilesProjectPath(),
    "dotfiles/personal/t3/test-slot.sh",
  );
  return fs.existsSync(script) ? `${script} ${check}` : check;
}

function projectPath(name: string): string {
  const base = process.env.T3_PROJECTS_DIR || path.join(homeDir(), "Projects");
  return path.join(base, name);
}

/**
 * Managed repositories.
 *
 * Set a repo's `enabled: false` to pause it, for example to conserve LLM usage.
 *
 * `stead` verifies with `mise run check`, the same entry point its Linux PR CI runs. Its
 * recorded protocol and harness fixtures are elevated so a re-recording is risk-assessed;
 * TUI `insta` snapshots are not.
 *
 * `dotfiles` is the `retro` target for cross-repo workflow/prompt/skill improvements.
 *
 * Merge gating is risk-assessed, not path-based. `extraElevatedPaths` (on top of the
 * `DEFAULT_ELEVATED_*` paths) marks files whose changes the reviewer must risk-assess
 * explicitly: for dotfiles that is the workflow's own source and every profile's and platform's
 * T3 settings, the agent skill catalogs, the Claude/Pi/agy harness configs and Pi extensions,
 * the worker image, and the mise configs (they map `~/.t3/workflows` and the harness settings
 * to their checkout sources, define `validate:fast`, and with `mise.lock.py` hold the code the
 * write-token repository-updates workflow runs). `mise.toml` is elevated even though Renovate
 * touches it often: a bump costs the reviewer one `risk` line. A reasonable,
 * well-tested change to them auto-merges (labelled `auto-merged:elevated`, with the risk
 * rationale in the review comment); the reviewer returns `human` when one weakens a guard or
 * widens trust. The reviewer reads its rubric from the base branch, so a PR cannot rewrite
 * the rules it is graded against. Independent of the reviewer, `findMergeHardFloorReasons`
 * (CODEOWNERS, credential-bearing or privileged GitHub workflows), external authors, and
 * `mergePolicy: "manual"` always ask a human.
 */
export const MANAGED_REPOS: ReadonlyArray<RepoPolicy> = [
  {
    id: "openfit",
    repo: "soodoh/openfit",
    projectPath: projectPath("openfit"),
    defaultBranch: "main",
    enabled: true,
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
    extraElevatedPaths: [
      "apps/openfit/scripts/Dockerfile.visual",
      "apps/openfit/scripts/visual-test.sh",
      "apps/openfit/playwright.visual.config.ts",
      "apps/openfit/vitest.visual.config.ts",
    ],
    trivialFiles: ["bun.lock", "skills-lock.json"],
  },
  {
    id: "openbudget",
    repo: "soodoh/openbudget",
    projectPath: projectPath("openbudget"),
    defaultBranch: "main",
    enabled: true,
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
      "bun run test:smoke",
    ],
    visualTesting: {
      compareCommands: [
        "bash apps/web/scripts/visual-test.sh components",
        "bash apps/web/scripts/visual-test.sh app",
      ],
      updateHint: "bash apps/web/scripts/visual-test.sh {components|app} --update <filter>",
      referencePaths: [
        "apps/web/visual/components/__screenshots__/",
        "apps/web/e2e/visual/__screenshots__/",
      ],
    },
    extraElevatedPaths: [
      "apps/web/scripts/Dockerfile.visual",
      "apps/web/scripts/visual-test.sh",
      "apps/web/playwright.visual.config.ts",
      "apps/web/vitest.visual.config.ts",
    ],
    trivialFiles: ["bun.lock", "skills-lock.json"],
    reviewRubricPaths: [
      "apps/web/TESTING.md",
      "apps/web/src/lib/migration/README.md",
      "docs/agents/",
    ],
  },
  {
    id: "openstudy",
    repo: "soodoh/openstudy",
    projectPath: projectPath("openstudy"),
    defaultBranch: "main",
    enabled: true,
    autoTriage: true,
    retroEnabled: true,
    archReviewEnabled: true,
    mergePolicy: "auto",
    renovateUsesExemption: true,
    trustedOperators: DEFAULT_TRUSTED_OPERATORS,
    verificationChecks: ["bun run lint", "bun run typecheck", "bun run test", "bun run build"],
    extraElevatedPaths: [],
    trivialFiles: ["bun.lock", "skills-lock.json"],
  },
  {
    id: "stead",
    repo: "soodoh/stead",
    formerRepos: ["soodoh/hame"],
    projectPath: projectPath("stead"),
    defaultBranch: "main",
    enabled: true,
    autoTriage: true,
    retroEnabled: true,
    archReviewEnabled: true,
    mergePolicy: "auto",
    renovateUsesExemption: true,
    trustedOperators: DEFAULT_TRUSTED_OPERATORS,
    verificationChecks: ["mise run check"],
    gateCheck: "CI gate",
    extraElevatedPaths: ["fixtures/protocol/", "crates/stead-harness/fixtures/"],
    trivialFiles: [
      "Cargo.lock",
      "bun.lock",
      "mise.lock",
      "skills-lock.json",
      "crates/stead-harness/src/lib.rs",
      // Many PRs add a line or two: the `os_paths` list, and notes on each harness.
      ".github/workflows/ci.yml",
      "docs/agents/harness-quirks.md",
    ],
    milestoneGates: true,
    reviewRubricPaths: [
      "docs/agents/",
      ".agents/skills/domain-modeling/",
      ".agents/skills/writing-for-agents/",
    ],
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
    mergePolicy: "auto",
    renovateUsesExemption: true,
    trustedOperators: DEFAULT_TRUSTED_OPERATORS,
    verificationChecks: ["mise run validate:fast"],
    extraElevatedPaths: [
      "mise.toml",
      "mise.personal.toml",
      "mise.work.toml",
      "mise.macos.toml",
      "mise.linux.toml",
      "mise.lock.py",
      "mise_resolution.py",
      "dotfiles/common/t3/",
      "dotfiles/personal/t3/",
      "dotfiles/work/t3/",
      "dotfiles/macos/t3/",
      "dotfiles/linux/t3/",
      "pi-extensions/",
      "dotfiles/personal/agents/",
      "dotfiles/work/agents/",
      "dotfiles/common/claude/",
      "dotfiles/personal/claude/",
      "dotfiles/work/claude/",
      "dotfiles/common/pi/",
      "dotfiles/personal/pi/",
      "dotfiles/work/pi/",
      "dotfiles/common/antigravity/",
      "dotfiles/personal/antigravity/",
      "dotfiles/work/antigravity/",
      "docker/",
    ],
    trivialFiles: [
      "bun.lock",
      "ai-usage/bun.lock",
      "pi-extensions/bun.lock",
      "mise.lock",
      "mise.personal.lock",
      "mise.work.lock",
      "dotfiles/common/nvim/lazy-lock.json",
      "dotfiles/personal/agents/.skill-lock.json",
      "dotfiles/work/agents/.skill-lock.json",
    ],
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
 * The workflow's GitHub App was retired before this time. Issues GitHub reports as authored by
 * `app/` and created earlier are the retired agent's; a later `app/` issue could be any other
 * deleted App's.
 */
export const LEGACY_APP_AUTHOR_CUTOFF = "2026-12-11T00:00:00Z";

/**
 * Trust check for issue authors (`triage`, `to-tickets`, `implement`):
 * - Standard trusted operators (`soodoh`, `app/soodoh-agent`, etc.) are always trusted.
 * - After retiring a GitHub App, GitHub's GraphQL API reports its historical issues as
 *   `author.login = "app/"`. Trust those when the issue was created before
 *   `LEGACY_APP_AUTHOR_CUTOFF` in this managed repo, or when it already carries the
 *   repo-write-gated `ready-for-agent` label (external users cannot apply labels).
 */
export function isTrustedIssueAuthor(
  issue: {
    readonly author: string;
    readonly labels: ReadonlyArray<string>;
    readonly createdAt?: string;
  },
  policy: RepoPolicy,
): boolean {
  if (isTrustedOperator(issue.author, policy)) return true;
  if (normalizeLogin(issue.author) !== "app/") return false;
  if (issue.labels.includes(WORKFLOW_LABELS.readyForAgent)) return true;
  const createdMs = Date.parse(issue.createdAt ?? "");
  return Number.isFinite(createdMs) && createdMs < Date.parse(LEGACY_APP_AUTHOR_CUTOFF);
}

/** Any ticket author can name a parent spec in the body. `spec:split` marks one that was trusted. */
export function isTrustedParentSpec(
  spec: { readonly author: string; readonly labels: ReadonlyArray<string> },
  policy: RepoPolicy,
): boolean {
  return isTrustedIssueAuthor(spec, policy) || spec.labels.includes(WORKFLOW_LABELS.specSplit);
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

/** Branch Renovate uses for lock-file maintenance (`branchPrefix` + `lock-file-maintenance`). */
export function isRenovateLockMaintenanceBranch(headRefName: string | undefined): boolean {
  return /(^|\/)lock-file-maintenance$/.test(headRefName ?? "");
}

/**
 * Same-repo Renovate PRs (never forks) get the agent fix loop: the reviewer assesses the bump and
 * fix agents adopt it (migrations, config, code for removed APIs). An unknown origin counts as a fork.
 * Lock-file maintenance is excluded: it skips `minimumReleaseAge`, so it can pull transitive
 * versions published minutes earlier, and fix agents would install and run them with the owner's
 * token. It is reviewed and merged, or escalated, without agent fixes.
 */
export function canAutoFixRenovatePr(pr: {
  readonly author: string;
  readonly isCrossRepository?: boolean;
  readonly headRefName?: string;
}): boolean {
  return (
    isRenovateBot(pr.author) &&
    pr.isCrossRepository === false &&
    !isRenovateLockMaintenanceBranch(pr.headRefName)
  );
}

/**
 * Whether a PR that has not merged may keep a ticket from starting: a trusted author's, or a same-repo
 * Renovate PR. Anyone can open a PR on a public repo, so a stranger's must not be able to delay one.
 */
export function canHoldTickets(
  pr: { readonly author: string; readonly isCrossRepository?: boolean; readonly headRefName: string },
  policy: RepoPolicy,
): boolean {
  return isTrustedPrAuthor(pr, policy) || (isRenovateBot(pr.author) && pr.isCrossRepository === false);
}

export type AgentFixBudgets = Pick<AttemptBudgets, "ciFixAttempts" | "reviewRounds" | "conflictAttempts">;

/**
 * Starting agent fix rounds for a PR. Trusted authors and same-repo Renovate PRs share
 * `DEFAULT_BUDGETS`; any other author (external, forked Renovate) gets none, so no agent ever
 * executes or pushes to their branch.
 */
export function agentFixBudgets(
  pr: { readonly author: string; readonly isCrossRepository?: boolean; readonly headRefName: string },
  policy: RepoPolicy,
): AgentFixBudgets {
  const eligible = isTrustedPrAuthor(pr, policy) || canAutoFixRenovatePr(pr);
  return {
    ciFixAttempts: eligible ? DEFAULT_BUDGETS.ciFixAttempts : 0,
    reviewRounds: eligible ? DEFAULT_BUDGETS.reviewRounds : 0,
    conflictAttempts: eligible ? DEFAULT_BUDGETS.conflictAttempts : 0,
  };
}

/**
 * Elevated-Review Paths: changes here need an explicit reviewer risk assessment (not a human).
 * Matching is literal (`matchesRepoPath`). A repo's review rubric and index paths count.
 */
export function isElevatedPath(filePath: string, policy: RepoPolicy): boolean {
  const normalized = filePath.replace(/^\/+/, "");
  if (DEFAULT_ELEVATED_EXACT.includes(normalized)) return true;
  if (DEFAULT_ELEVATED_BASENAMES.includes(path.posix.basename(normalized))) return true;
  if (DEFAULT_ELEVATED_PREFIXES.some((prefix) => normalized.startsWith(prefix))) return true;
  // The skill catalog holds the reviewer's own `code-review` skill, wherever the repo keeps it.
  if (normalized.startsWith(`${policy.skillsDir ?? DEFAULT_SKILLS_DIR}/`)) return true;
  return matchesRepoPath(normalized, [
    ...policy.extraElevatedPaths,
    ...(policy.reviewRubricPaths ?? []),
    ...reviewIndexPaths(policy),
  ]);
}

export function findElevatedPaths(
  changedFiles: ReadonlyArray<string>,
  policy: RepoPolicy,
): ReadonlyArray<string> {
  return changedFiles.filter((filePath) => isElevatedPath(filePath, policy));
}

/** GitHub reads CODEOWNERS from these locations only. */
const CODEOWNERS_PATHS: ReadonlyArray<string> = ["CODEOWNERS", ".github/CODEOWNERS", "docs/CODEOWNERS"];

export function isGithubWorkflowFile(filePath: string): boolean {
  return /^\.github\/workflows\/.+\.ya?ml$/.test(filePath);
}

/** Local actions (`.github/actions/<name>/action.yml`) run inside workflow jobs with their token. */
export function isGithubActionFile(filePath: string): boolean {
  return /^\.github\/actions\/(?:.+\/)?action\.ya?ml$/.test(filePath);
}

/** Files whose content the hard floor scans: workflows and the local actions they run. */
export function isPrivilegedCiFile(filePath: string): boolean {
  return isGithubWorkflowFile(filePath) || isGithubActionFile(filePath);
}

const PRIVILEGED_LABELS = {
  secrets: "references secrets",
  write: "grants write permissions",
  trigger: "uses a privileged trigger (pull_request_target or workflow_run)",
  environment: "uses a deployment environment",
} as const;

/**
 * Constructs that give a GitHub workflow credentials or privilege. `outsideOnly` entries match
 * text outside `${{ ... }}` expressions (scanned separately by `scanWorkflowExpressions` so quoted
 * expression strings stay silent); the rest match raw lines so an unclosed `${{` cannot hide YAML
 * keys or values. YAML comments are included because `${{ }}` is interpolated inside shell comments
 * in `run:`.
 */
const PRIVILEGED_WORKFLOW_PATTERNS: ReadonlyArray<{
  readonly label: string;
  readonly pattern: RegExp;
  readonly outsideOnly?: boolean;
}> = [
  // Outside `${{ }}`: `secrets.X`, `secrets['X']`, `secrets: inherit` / a `secrets:` block,
  // quoted `"secrets":` / `'secrets':`, or `toJSON(secrets)`. Not after a `/`: expressions have
  // no such operator, so `settings/secrets.rs` is a file path. Case-sensitive so prose such as
  // `# Secrets: rotate quarterly` stays silent.
  {
    label: PRIVILEGED_LABELS.secrets,
    pattern: /(?<!\/)\bsecrets\s*(?:\.|\[|:|\))|(?<![\w-])(?:"secrets"|'secrets')\s*:/,
    outsideOnly: true,
  },
  { label: PRIVILEGED_LABELS.write, pattern: /:\s*(?:"write"|'write'|write\b)|\bwrite-all\b/ },
  { label: PRIVILEGED_LABELS.trigger, pattern: /\b(?:pull_request_target|workflow_run)\b/ },
  {
    label: PRIVILEGED_LABELS.environment,
    pattern: /(?:^\s*(?:-\s*)?|[{,]\s*)(?:"environment"|'environment'|environment)\s*:/,
  },
];

/** Matches a mapping key whose scalar value may wrap onto the next non-comment line. */
const KEY_WITH_PENDING_VALUE_PATTERN = /:\s*(?:#.*)?$/;
const WRAPPED_WRITE_VALUE_PATTERN = /^\s*(?:"write"|'write'|write\b)(?:\s*[,}]|\s*$|\s+#)/;

/** Inside `${{ }}`, any case-insensitive use of the `secrets` context identifier counts. */
const SECRETS_EXPRESSION_PATTERN = /(?<![\w-])secrets(?![\w-])/i;

/** The job token (`github.token`, `github['token']`, `GITHUB_TOKEN`): privileged unless permissions are read-only. */
const WORKFLOW_TOKEN_DOT_PATTERN = /(?<![\w-])github\s*\.\s*token(?![\w-])/i;
const WORKFLOW_TOKEN_BRACKET_PATTERN = /(?<![\w-])github\s*\[\s*(?:'token'|"token")\s*\](?![\w-])/i;
const WORKFLOW_TOKEN_ENV_PATTERN = /\bGITHUB_TOKEN\b/;

/**
 * Placeholder left in `outside` where a closed `${{ ... }}` expression stood so adjacent tokens
 * never merge into a fake keyword. Ambiguous/unclosed segments follow it with a space so the
 * trailing `_` cannot block `(?<![\w-])` on the restored text.
 */
const EXPRESSION_PLACEHOLDER = "__EXPR__";

const TOP_LEVEL_PERMISSIONS_KEY_PATTERN = /^(?:"permissions"|'permissions'|permissions)\s*:/;
const PERMISSIONS_KEY_PATTERN = /^\s*(?:"permissions"|'permissions'|permissions)\s*:/;
const BLOCK_SCALAR_HEADER_PATTERN = /^[|>](?:[1-9][+-]?|[+-][1-9]?)?(?:\s+#.*|\s*)$/;

function skipHorizontalWs(text: string, i: number): number {
  let cur = i;
  while (cur < text.length && (text[cur] === " " || text[cur] === "\t")) cur += 1;
  return cur;
}

function lineEndOf(text: string, i: number): number {
  const nl = text.indexOf("\n", i);
  return nl === -1 ? text.length : nl;
}

function nextLineStart(text: string, i: number): number {
  const nl = text.indexOf("\n", i);
  return nl === -1 ? text.length : nl + 1;
}

function hasTrailingFlowDelimiter(text: string, lineEnd: number): boolean {
  let i = lineEnd - 1;
  while (i >= 0 && (text[i] === " " || text[i] === "\t" || text[i] === "\r")) i -= 1;
  if (i < 0) return false;
  const ch = text[i]!;
  if (ch === "," || ch === "]") return true;
  return ch === "}" && text[i - 1] !== "}";
}

function findPlainFlowComma(text: string, start: number, lineEnd: number): number {
  for (let i = start; i < lineEnd; i += 1) {
    const ch = text[i]!;
    if (ch === "'" || ch === '"' || ch === "\r") return -1;
    if (ch === "$" && text[i + 1] === "{" && text[i + 2] === "{") return -1;
    if (ch === "#" && (i === start || text[i - 1] === " " || text[i - 1] === "\t")) return -1;
    if (ch === ",") return i;
  }
  return -1;
}

function isQuotedScalarTerminator(text: string, i: number): boolean {
  const cur = skipHorizontalWs(text, i);
  if (cur >= text.length) return true;
  const ch = text[cur]!;
  return ch === "\n" || ch === "\r" || ch === "#" || ch === "," || ch === "}" || ch === "]";
}

function isFlowScalarTerminator(text: string, i: number): boolean {
  let cur = i;
  while (
    cur < text.length &&
    (text[cur] === " " || text[cur] === "\t" || text[cur] === "\r" || text[cur] === "\n")
  ) {
    cur += 1;
  }
  if (cur >= text.length) return true;
  const ch = text[cur]!;
  return ch === "#" || ch === "," || ch === "}" || ch === "]" || ch === ":";
}

function scanYamlSingleQuotedEnd(text: string, start: number): { end: number; closed: boolean } {
  let i = start + 1;
  while (i < text.length) {
    if (text[i] === "'") {
      if (text[i + 1] === "'") {
        i += 2;
        continue;
      }
      return { end: i + 1, closed: true };
    }
    i += 1;
  }
  return { end: text.length, closed: false };
}

function scanYamlDoubleQuotedEnd(text: string, start: number): { end: number; closed: boolean } {
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === '"') return { end: i + 1, closed: true };
    i += 1;
  }
  return { end: text.length, closed: false };
}

function findPlainBlockKeyColon(text: string, start: number, lineEnd: number): number {
  for (let i = start; i < lineEnd; i += 1) {
    const ch = text[i]!;
    if (ch === "\r") return -1;
    if (ch === "#" && (i === start || text[i - 1] === " " || text[i - 1] === "\t")) return -1;
    if (ch === ":") {
      const next = text[i + 1];
      if (i + 1 >= lineEnd || next === " " || next === "\t" || next === "\r") {
        return i > start ? i : -1;
      }
    }
  }
  return -1;
}

/**
 * Scans a single expression stream linearly (no backtracking) for `${{ ... }}` expressions.
 * Starts clean (`outActive = true, inActive = false`), stripping string literals (preserving
 * bracket-indexed `'token'`). Enters a 2-boolean subset state `(outActive, inActive)` only when
 * `:` appears outside a string or `${{` appears after a newline inside an open string literal,
 * recording expression text only while `outActive` is true (plus bracket-indexed `'token'`) so
 * closed multiline literals cannot leak subsequent YAML steps into `expressions`.
 */
function scanExpressionStream(
  text: string,
  expressions: string[],
  outsideParts: string[],
): void {
  let pos = 0;

  const emitFailClosed = (segment: string) => {
    expressions.push(segment);
    outsideParts.push(`${EXPRESSION_PLACEHOLDER} ${segment}`);
  };

  while (pos < text.length) {
    const start = text.indexOf("${{", pos);
    if (start === -1) {
      outsideParts.push(text.slice(pos));
      break;
    }
    outsideParts.push(text.slice(pos, start));
    const bodyStart = start + 3;
    let i = bodyStart;
    let outActive = true;
    let inActive = false;
    let ambiguous = false;
    let strStart = -1;
    let inBracketString = false;
    let lastNonWs = "";
    let stripped = "";
    let firstNewlineInString = -1;
    let ambiguousExpr = "";
    let ambiguousOutsideStart = bodyStart;
    let ambiguousLastNonWs = "";
    let ambiguousBracketStrStart = -1;
    let closed = false;
    let aborted = false;

    const emitAmbiguousOutside = (endPos: number, appendTrailingPlaceholder: boolean) => {
      const slice = text.slice(ambiguousOutsideStart, endPos);
      const trailing = appendTrailingPlaceholder ? ` ${EXPRESSION_PLACEHOLDER}` : "";
      outsideParts.push(`${EXPRESSION_PLACEHOLDER} ${slice}${trailing}`);
    };

    while (i < text.length) {
      const ch = text[i]!;
      if (ambiguous) {
        if (ch === "'") {
          if (text[i + 1] === "'") {
            if (outActive) {
              ambiguousExpr += "''";
              ambiguousLastNonWs = "'";
            }
            ambiguousBracketStrStart = -1;
            i += 2;
            continue;
          }
          const prevOut: boolean = outActive;
          outActive = inActive;
          inActive = prevOut;
          if (!prevOut && outActive) {
            if (ambiguousBracketStrStart !== -1) {
              const literal = text.slice(ambiguousBracketStrStart, i);
              if (/^token$/i.test(literal)) ambiguousExpr += literal;
              ambiguousBracketStrStart = -1;
            }
            ambiguousExpr += "'";
            ambiguousLastNonWs = "'";
          } else if (prevOut && !outActive) {
            ambiguousExpr += "'";
            ambiguousBracketStrStart = ambiguousLastNonWs === "[" ? i + 1 : -1;
          } else {
            ambiguousExpr += "'";
            ambiguousLastNonWs = "'";
            ambiguousBracketStrStart = -1;
          }
          i += 1;
          continue;
        }
        if (ch === "$" && text[i + 1] === "{" && text[i + 2] === "{") {
          if (!inActive) {
            expressions.push(ambiguousExpr);
            emitAmbiguousOutside(i, false);
            pos = i;
            aborted = true;
            break;
          }
          outActive = true;
          ambiguousExpr += " ";
          ambiguousLastNonWs = "";
          ambiguousBracketStrStart = -1;
          i += 3;
          continue;
        }
        if (outActive && ch === "}" && text[i + 1] === "}") {
          outActive = false;
          ambiguousExpr += " ";
          ambiguousLastNonWs = "";
          ambiguousBracketStrStart = -1;
          if (!inActive) {
            expressions.push(ambiguousExpr);
            emitAmbiguousOutside(i, true);
            pos = i + 2;
            closed = true;
            break;
          }
          i += 2;
          continue;
        }
        if (outActive) {
          ambiguousExpr += ch;
          if (!/\s/.test(ch)) ambiguousLastNonWs = ch;
        }
        i += 1;
        continue;
      }

      if (inActive) {
        if (ch === "\n") {
          if (firstNewlineInString === -1) firstNewlineInString = i;
          i += 1;
          continue;
        }
        // Only enter the 2-boolean subset state when `${{` appears after a newline inside an
        // open string literal, distinguishing folded strings from unclosed `# ${{ isn't` lines.
        if (
          firstNewlineInString !== -1 &&
          ch === "$" &&
          text[i + 1] === "{" &&
          text[i + 2] === "{"
        ) {
          ambiguous = true;
          outActive = true;
          ambiguousExpr = `${stripped} `;
          ambiguousOutsideStart = firstNewlineInString;
          ambiguousLastNonWs = "";
          ambiguousBracketStrStart = -1;
          i += 3;
          continue;
        }
        if (ch === "'") {
          if (text[i + 1] === "'") {
            i += 2;
            continue;
          }
          // Preserve a literal `'token'` inside bracket indexing so `github['token']` matches
          // without exposing arbitrary string literals like `'github["token"]'`.
          if (inBracketString) {
            const literal = text.slice(strStart, i);
            if (/^token$/i.test(literal)) stripped += literal;
          }
          inActive = false;
          outActive = true;
          stripped += "'";
          lastNonWs = "'";
        }
        i += 1;
        continue;
      }

      // Another `${{` outside a string before `}}` means the earlier open was ambiguous
      // (e.g. `# ${{` in a YAML comment): fail closed on the span and restart cleanly at it.
      if (ch === "$" && text[i + 1] === "{" && text[i + 2] === "{") {
        emitFailClosed(text.slice(bodyStart, i));
        pos = i;
        aborted = true;
        break;
      }
      if (ch === "'") {
        inActive = true;
        outActive = false;
        strStart = i + 1;
        inBracketString = lastNonWs === "[";
        stripped += "'";
        i += 1;
        continue;
      }
      if (ch === "}" && text[i + 1] === "}") {
        expressions.push(stripped);
        if (firstNewlineInString !== -1) {
          outsideParts.push(
            `${EXPRESSION_PLACEHOLDER}${text.slice(firstNewlineInString, i)}\n${EXPRESSION_PLACEHOLDER}`,
          );
        } else {
          outsideParts.push(EXPRESSION_PLACEHOLDER);
        }
        pos = i + 2;
        closed = true;
        break;
      }
      if (ch === ":") {
        // Expressions have no `:` operator: switch to ambiguous mode so outside YAML is preserved.
        ambiguous = true;
        ambiguousExpr = `${stripped}:`;
        ambiguousOutsideStart = bodyStart;
        ambiguousLastNonWs = ":";
        ambiguousBracketStrStart = -1;
        i += 1;
        continue;
      }
      stripped += ch;
      if (!/\s/.test(ch)) lastNonWs = ch;
      i += 1;
    }

    if (!closed && !aborted) {
      // Unclosed expressions fail closed: scan the remainder both as expression text and as YAML
      // so an unclosed `${{ '` cannot hide a later `'secrets':` or token reference.
      if (ambiguous) {
        expressions.push(ambiguousExpr);
        emitAmbiguousOutside(text.length, false);
      } else {
        emitFailClosed(text.slice(bodyStart));
      }
      break;
    }
  }
}

/**
 * Scans `text` in O(n) linear time (no backtracking) for GitHub Actions `${{ ... }}` expressions.
 * First isolates YAML single-quoted scalars (unescaping `''` -> `'`) and closed double-quoted
 * scalars outside `|`/`>` block scalars and `#` comments whenever they contain `${{` (covering
 * block/flow keys, values, sequences, and single changed diff lines from flow collections). Then
 * scans the remaining text stream with `scanExpressionStream`.
 */
function scanWorkflowExpressions(text: string): {
  readonly outside: string;
  readonly expressions: ReadonlyArray<string>;
} {
  if (!text.includes("${{")) {
    return { outside: text, expressions: [] };
  }
  const expressions: string[] = [];
  if (!text.includes("'") && !text.includes('"')) {
    const outsideParts: string[] = [];
    scanExpressionStream(text, expressions, outsideParts);
    return { outside: outsideParts.join(""), expressions };
  }

  const outerParts: string[] = [];
  const scalarOutsideParts: string[] = [];

  const emitSingleQuotedScalar = (scalarStart: number, end: number, closed: boolean) => {
    const raw = text.slice(scalarStart, end);
    if (!raw.includes("${{")) {
      outerParts.push(raw);
      return;
    }
    const inner = text.slice(scalarStart + 1, closed ? end - 1 : end);
    const unescaped = inner.replaceAll("''", "'");
    const subOutside: string[] = [];
    scanExpressionStream(unescaped, expressions, subOutside);
    scalarOutsideParts.push(`'${subOutside.join("")}${closed ? "'" : ""}`);
    outerParts.push(closed ? `'${EXPRESSION_PLACEHOLDER}'` : `'${EXPRESSION_PLACEHOLDER}`);
  };

  const emitDoubleQuotedScalar = (scalarStart: number, end: number) => {
    const raw = text.slice(scalarStart, end);
    if (!raw.includes("${{")) {
      outerParts.push(raw);
      return;
    }
    const inner = text.slice(scalarStart + 1, end - 1);
    const subOutside: string[] = [];
    scanExpressionStream(inner, expressions, subOutside);
    scalarOutsideParts.push(`"${subOutside.join("")}"`);
    outerParts.push(`"${EXPRESSION_PLACEHOLDER}"`);
  };

  let pos = 0;
  let blockParentIndent: number | null = null;
  let pendingValueIndent: number | null = null;

  const consumeFlow = (startPos: number, singleLine = false): number => {
    let limit = singleLine ? lineEndOf(text, startPos) : text.length;
    let cur = startPos;
    let chunkStart = startPos;
    let flowDepth = 0;
    let expectFlowValue = true;
    let justClosedFlowJsonKey = false;

    while (cur < limit) {
      const ch = text[cur]!;
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
        cur += 1;
        continue;
      }
      if (
        ch === "#" &&
        (cur === 0 ||
          text[cur - 1] === " " ||
          text[cur - 1] === "\t" ||
          text[cur - 1] === "\n" ||
          text[cur - 1] === "\r")
      ) {
        cur = Math.min(lineEndOf(text, cur), limit);
        continue;
      }
      if ((ch === "{" || ch === "[") && expectFlowValue) {
        flowDepth += 1;
        expectFlowValue = true;
        justClosedFlowJsonKey = false;
        cur += 1;
        continue;
      }
      if (ch === "}" || ch === "]") {
        flowDepth -= 1;
        expectFlowValue = false;
        justClosedFlowJsonKey = true;
        cur += 1;
        if (flowDepth <= 0) {
          flowDepth = 0;
          const after = skipHorizontalWs(text, cur);
          const afterCh = text[after];
          if (afterCh !== "," && afterCh !== "}" && afterCh !== "]") {
            break;
          }
          limit = lineEndOf(text, cur);
        }
        continue;
      }
      if (ch === ",") {
        expectFlowValue = true;
        justClosedFlowJsonKey = false;
        cur += 1;
        continue;
      }
      if (ch === ":") {
        const next = text[cur + 1];
        if (
          justClosedFlowJsonKey ||
          cur + 1 >= limit ||
          next === " " ||
          next === "\t" ||
          next === "\r" ||
          next === "\n" ||
          next === "," ||
          next === "{" ||
          next === "[" ||
          next === "}" ||
          next === "]"
        ) {
          expectFlowValue = true;
          justClosedFlowJsonKey = false;
          cur += 1;
          continue;
        }
      }
      if (ch === '"' && expectFlowValue) {
        const { end, closed } = scanYamlDoubleQuotedEnd(text, cur);
        if (closed && isFlowScalarTerminator(text, end)) {
          outerParts.push(text.slice(chunkStart, cur));
          emitDoubleQuotedScalar(cur, end);
          chunkStart = end;
          cur = end;
          expectFlowValue = false;
          justClosedFlowJsonKey = true;
          continue;
        }
      }
      if (ch === "'" && expectFlowValue) {
        const { end, closed } = scanYamlSingleQuotedEnd(text, cur);
        if (!closed || isFlowScalarTerminator(text, end)) {
          outerParts.push(text.slice(chunkStart, cur));
          emitSingleQuotedScalar(cur, end, closed);
          chunkStart = end;
          cur = end;
          expectFlowValue = false;
          justClosedFlowJsonKey = true;
          continue;
        }
      }
      cur += 1;
      expectFlowValue = false;
      justClosedFlowJsonKey = false;
    }

    const endLineNext = nextLineStart(text, cur);
    outerParts.push(text.slice(chunkStart, endLineNext));
    return endLineNext;
  };

  const finishQuotedScalarLine = (
    scalarStart: number,
    end: number,
    closed: boolean,
    isSingle: boolean,
  ): void => {
    outerParts.push(text.slice(pos, scalarStart));
    if (isSingle) {
      emitSingleQuotedScalar(scalarStart, end, closed);
    } else {
      emitDoubleQuotedScalar(scalarStart, end);
    }
    const after = skipHorizontalWs(text, end);
    const afterCh = text[after];
    if (closed && (afterCh === "," || afterCh === "}" || afterCh === "]")) {
      pos = consumeFlow(end, true);
    } else {
      const endLineNext = nextLineStart(text, end);
      outerParts.push(text.slice(end, endLineNext));
      pos = endLineNext;
    }
    pendingValueIndent = null;
  };

  const consumeBlockValue = (
    valStart: number,
    valLineEnd: number,
    ownerIndent: number,
    allowBlockScalar: boolean,
    allowPlainFlowTail = false,
  ): void => {
    const v = skipHorizontalWs(text, valStart);
    const valNextLine = valLineEnd < text.length ? valLineEnd + 1 : text.length;
    if (v >= valLineEnd || text[v] === "\r" || text[v] === "#") {
      outerParts.push(text.slice(pos, valNextLine));
      pos = valNextLine;
      pendingValueIndent = ownerIndent;
      return;
    }
    if (
      allowBlockScalar &&
      BLOCK_SCALAR_HEADER_PATTERN.test(text.slice(v, valLineEnd).replace(/\r$/, ""))
    ) {
      outerParts.push(text.slice(pos, valNextLine));
      pos = valNextLine;
      blockParentIndent = ownerIndent;
      pendingValueIndent = null;
      return;
    }
    if (text[v] === "{" || text[v] === "[") {
      outerParts.push(text.slice(pos, v));
      pos = consumeFlow(v);
      pendingValueIndent = null;
      return;
    }
    if (text[v] === "'") {
      const { end, closed } = scanYamlSingleQuotedEnd(text, v);
      if (!closed || isQuotedScalarTerminator(text, end)) {
        finishQuotedScalarLine(v, end, closed, true);
        return;
      }
    }
    if (text[v] === '"') {
      const { end, closed } = scanYamlDoubleQuotedEnd(text, v);
      if (closed && isQuotedScalarTerminator(text, end)) {
        finishQuotedScalarLine(v, end, true, false);
        return;
      }
    }
    if (allowPlainFlowTail && hasTrailingFlowDelimiter(text, valLineEnd)) {
      const commaIdx = findPlainFlowComma(text, v, valLineEnd);
      if (commaIdx !== -1) {
        outerParts.push(text.slice(pos, commaIdx));
        pos = consumeFlow(commaIdx, true);
        pendingValueIndent = null;
        return;
      }
    }
    outerParts.push(text.slice(pos, valNextLine));
    pos = valNextLine;
    pendingValueIndent = null;
  };

  while (pos < text.length) {
    const lineStart = pos;
    const lineEnd = lineEndOf(text, lineStart);
    const nextLine = lineEnd < text.length ? lineEnd + 1 : text.length;
    const contentStart = skipHorizontalWs(text, lineStart);

    // Blank lines never exit a block scalar or clear a pending mapping/sequence value.
    if (contentStart >= lineEnd || text[contentStart] === "\r") {
      outerParts.push(text.slice(pos, nextLine));
      pos = nextLine;
      continue;
    }

    const indent = contentStart - lineStart;
    if (blockParentIndent !== null) {
      if (indent > blockParentIndent) {
        outerParts.push(text.slice(pos, nextLine));
        pos = nextLine;
        continue;
      }
      blockParentIndent = null;
    }

    if (text[contentStart] === "#") {
      outerParts.push(text.slice(pos, nextLine));
      pos = nextLine;
      continue;
    }

    let cur = contentStart;
    let lastDashIndent: number | null = null;
    while (cur < lineEnd && text[cur] === "-") {
      const afterDash = text[cur + 1];
      if (cur + 1 >= lineEnd || afterDash === " " || afterDash === "\t" || afterDash === "\r") {
        lastDashIndent = cur - lineStart;
        cur = skipHorizontalWs(text, cur + 1);
        continue;
      }
      break;
    }
    if (cur >= lineEnd || text[cur] === "\r" || text[cur] === "#") {
      outerParts.push(text.slice(pos, nextLine));
      pos = nextLine;
      pendingValueIndent = lastDashIndent;
      continue;
    }

    const itemStart = cur;
    const itemIndent = itemStart - lineStart;
    const afterDash = lastDashIndent !== null;
    const ownerIndent = lastDashIndent ?? pendingValueIndent ?? itemIndent;
    const singleLineFlowTail = lineStart === 0 && lineEnd === text.length && !afterDash;

    if (text[itemStart] === "'") {
      const { end, closed } = scanYamlSingleQuotedEnd(text, itemStart);
      const afterKey = skipHorizontalWs(text, end);
      if (closed && text[afterKey] === ":") {
        outerParts.push(text.slice(pos, itemStart));
        emitSingleQuotedScalar(itemStart, end, true);
        pos = end;
        consumeBlockValue(afterKey + 1, lineEndOf(text, afterKey), itemIndent, true, singleLineFlowTail);
      } else if (
        (!closed || isQuotedScalarTerminator(text, end)) &&
        (afterDash || pendingValueIndent !== null || lineStart === 0)
      ) {
        finishQuotedScalarLine(itemStart, end, closed, true);
      } else {
        outerParts.push(text.slice(pos, nextLine));
        pos = nextLine;
        pendingValueIndent = null;
      }
      continue;
    }

    if (text[itemStart] === '"') {
      const { end, closed } = scanYamlDoubleQuotedEnd(text, itemStart);
      const afterKey = skipHorizontalWs(text, end);
      if (closed && text[afterKey] === ":") {
        outerParts.push(text.slice(pos, itemStart));
        emitDoubleQuotedScalar(itemStart, end);
        pos = end;
        consumeBlockValue(afterKey + 1, lineEndOf(text, afterKey), itemIndent, true, singleLineFlowTail);
      } else if (
        closed &&
        isQuotedScalarTerminator(text, end) &&
        (afterDash || pendingValueIndent !== null || lineStart === 0)
      ) {
        finishQuotedScalarLine(itemStart, end, true, false);
      } else {
        outerParts.push(text.slice(pos, nextLine));
        pos = nextLine;
        pendingValueIndent = null;
      }
      continue;
    }

    if (text[itemStart] === "{" || text[itemStart] === "[") {
      outerParts.push(text.slice(pos, itemStart));
      pos = consumeFlow(itemStart);
      pendingValueIndent = null;
      continue;
    }

    const colonAt = findPlainBlockKeyColon(text, itemStart, lineEnd);
    if (colonAt !== -1) {
      consumeBlockValue(colonAt + 1, lineEnd, itemIndent, true, singleLineFlowTail);
    } else {
      consumeBlockValue(
        itemStart,
        lineEnd,
        ownerIndent,
        afterDash || pendingValueIndent !== null,
        singleLineFlowTail,
      );
    }
  }

  const finalOutsideParts: string[] = [];
  scanExpressionStream(outerParts.join(""), expressions, finalOutsideParts);
  if (scalarOutsideParts.length > 0) {
    finalOutsideParts.push("\n", scalarOutsideParts.join("\n"));
  }
  return { outside: finalOutsideParts.join(""), expressions };
}

function usesWorkflowToken(text: string): boolean {
  return (
    WORKFLOW_TOKEN_DOT_PATTERN.test(text) ||
    WORKFLOW_TOKEN_BRACKET_PATTERN.test(text) ||
    WORKFLOW_TOKEN_ENV_PATTERN.test(text)
  );
}

function scanPrivilegedLabels(text: string): {
  readonly labels: Set<string>;
  readonly usesToken: boolean;
} {
  const { outside, expressions } = scanWorkflowExpressions(text);
  const labels = new Set<string>();
  let usesToken = false;

  for (const expr of expressions) {
    if (SECRETS_EXPRESSION_PATTERN.test(expr)) labels.add(PRIVILEGED_LABELS.secrets);
    if (usesWorkflowToken(expr)) usesToken = true;
  }

  for (const line of outside.split("\n")) {
    for (const { label, pattern, outsideOnly } of PRIVILEGED_WORKFLOW_PATTERNS) {
      if (outsideOnly && pattern.test(line)) labels.add(label);
    }
    if (usesWorkflowToken(line)) usesToken = true;
  }

  let prevKeyColon = false;
  for (const line of text.split("\n")) {
    for (const { label, pattern, outsideOnly } of PRIVILEGED_WORKFLOW_PATTERNS) {
      if (!outsideOnly && pattern.test(line)) labels.add(label);
    }
    const trimmed = line.trim();
    if (trimmed !== "" && !trimmed.startsWith("#")) {
      if (prevKeyColon && WRAPPED_WRITE_VALUE_PATTERN.test(line)) {
        labels.add(PRIVILEGED_LABELS.write);
      }
      prevKeyColon = KEY_WITH_PENDING_VALUE_PATTERN.test(line);
    }
  }

  return { labels, usesToken };
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

/**
 * True when a workflow leaves its token permissions to the repository default (read-write on
 * older repositories): no top-level `permissions:` key and at least one job without its own.
 * A line-based reading of the usual block-style YAML; anything it cannot follow counts as
 * undeclared, so the check fails closed.
 */
export function workflowInheritsDefaultPermissions(content: string): boolean {
  const lines = content.split("\n").filter((l) => l.trim() !== "" && !l.trimStart().startsWith("#"));
  if (lines.some((l) => TOP_LEVEL_PERMISSIONS_KEY_PATTERN.test(l))) return false;
  const jobsAt = lines.findIndex((l) => /^jobs\s*:\s*$/.test(l));
  if (jobsAt === -1) return true;
  let jobIndent = -1;
  let jobs = 0;
  let current: { propIndent: number; declared: boolean } | null = null;
  const undeclared = () => current !== null && !current.declared;
  for (const line of lines.slice(jobsAt + 1)) {
    const indent = indentOf(line);
    if (indent === 0) break;
    if (jobIndent === -1) jobIndent = indent;
    if (indent === jobIndent) {
      if (undeclared()) return true;
      current = { propIndent: -1, declared: false };
      jobs++;
      continue;
    }
    if (!current || indent < jobIndent) return true;
    if (current.propIndent === -1) current.propIndent = indent;
    if (indent === current.propIndent && PERMISSIONS_KEY_PATTERN.test(line)) current.declared = true;
  }
  return jobs === 0 || undeclared();
}

/**
 * A changed workflow line that only moves a dependency pin: an action `uses:` ref or a
 * `version:` input (e.g. `jdx/mise-action`'s). Renovate bumps exactly these.
 */
function isDependencyPinLine(line: string): boolean {
  return /^\s*-?\s*uses:\s+\S+(\s+#.*)?$/.test(line) || /^\s*version:\s*\S+(\s+#.*)?$/.test(line);
}

function privilegedContentReasons(content: string, workflow: boolean): ReadonlyArray<string> {
  const { labels: reasons, usesToken } = scanPrivilegedLabels(content);
  const inherits = workflow && workflowInheritsDefaultPermissions(content);
  if (inherits) reasons.add("permissions not declared (inherits the repository default token)");
  if (usesToken && (inherits || reasons.has(PRIVILEGED_LABELS.write))) {
    reasons.add("uses the job token with write or undeclared permissions");
  }
  return [...reasons];
}

/** Changed (added or removed) lines per file in a unified diff, keyed by post-change path. */
export function changedLinesByFile(unifiedDiff: string): ReadonlyMap<string, ReadonlyArray<string>> {
  const byFile = new Map<string, string[]>();
  let current: string | null = null;
  let inHeader = false;
  for (const line of unifiedDiff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      inHeader = true;
      current = /^diff --git a\/.+ b\/(.+)$/.exec(line)?.[1] ?? null;
      continue;
    }
    if (inHeader) {
      if (line.startsWith("+++ ") && line !== "+++ /dev/null") {
        current = line.slice(4).replace(/^b\//, "");
      } else if (line.startsWith("@@")) {
        inHeader = false;
      }
      continue;
    }
    if (current === null || line.startsWith("@@")) continue;
    if (line.startsWith("+") || line.startsWith("-")) {
      const lines = byFile.get(current) ?? [];
      lines.push(line.slice(1));
      byFile.set(current, lines);
    }
  }
  return byFile;
}

export interface ChangedWorkflowFile {
  readonly path: string;
  /** File content at the PR head; null when deleted or unreadable. */
  readonly content: string | null;
  readonly deleted: boolean;
  /**
   * File content at the current base tip; null when the file is new there. The merge combines
   * both sides, so a secret the base gained after the PR branched reaches the PR's new steps.
   */
  readonly baseContent?: string | null;
}

/**
 * Deterministic merge floor: reasons a PR must always get a human merge, whatever the
 * reviewer says. CODEOWNERS changes; and changed `.github/workflows/*.yml|yaml` files (and
 * local `.github/actions/**\/action.yml` files) whose content at the PR head or the base tip
 * (not just the diff: a new step inherits job-level secret env and token permissions)
 * references secrets, grants write permissions, leaves permissions undeclared, uses privileged
 * triggers, or uses a deployment environment, or whose diff adds/removes such lines or a
 * `permissions:` key.
 *
 * `renovatePinBumpEligible` (a same-repo Renovate PR in a repo with `renovateUsesExemption`)
 * relaxes this per file: a file whose changed lines are all dependency pins (`uses:` refs,
 * `version:` inputs) skips the content scans, so a grouped bump that also touches non-workflow
 * files still merges on the reviewer's assessment. Any other changed line in that file, and
 * CODEOWNERS, keep the floor.
 */
export function findMergeHardFloorReasons(input: {
  readonly changedFiles: ReadonlyArray<string>;
  readonly unifiedDiff: string;
  readonly workflowFiles: ReadonlyArray<ChangedWorkflowFile>;
  readonly renovatePinBumpEligible: boolean;
}): ReadonlyArray<string> {
  const reasons: string[] = [];
  const codeowners = input.changedFiles.filter((f) => CODEOWNERS_PATHS.includes(f));
  if (codeowners.length > 0) reasons.push(`CODEOWNERS changed (${codeowners.join(", ")})`);

  const diffLines = changedLinesByFile(input.unifiedDiff);
  for (const filePath of input.changedFiles.filter(isPrivilegedCiFile)) {
    const changed = diffLines.get(filePath) ?? [];
    const pinOnly = changed.length > 0 && changed.every(isDependencyPinLine);
    if (input.renovatePinBumpEligible && pinOnly) continue;

    const workflow = isGithubWorkflowFile(filePath);
    const fileReasons = new Set<string>();
    const snapshot = input.workflowFiles.find((f) => f.path === filePath);
    if (!snapshot || (!snapshot.deleted && snapshot.content === null)) {
      // Fail closed: an unreadable workflow cannot be shown to be credential-free.
      fileReasons.add("post-change content could not be read");
    } else if (snapshot.content !== null) {
      for (const reason of privilegedContentReasons(snapshot.content, workflow)) fileReasons.add(reason);
    }
    if (snapshot?.baseContent) {
      for (const reason of privilegedContentReasons(snapshot.baseContent, workflow)) fileReasons.add(reason);
    }
    for (const line of changed) {
      for (const label of scanPrivilegedLabels(line).labels) {
        fileReasons.add(`diff changes a line that ${label}`);
      }
      if (PERMISSIONS_KEY_PATTERN.test(line)) fileReasons.add("diff changes a permissions block");
    }
    for (const reason of fileReasons) reasons.push(`${filePath}: ${reason}`);
  }
  return reasons;
}

/**
 * Returns true if the diff only changes `uses:` lines in `.github/workflows/*.yml|*.yaml`.
 * Feeds `DiffInspection.renovateExempt`, which only journals from before the hard floor read;
 * the floor itself applies the Renovate pin exemption per file.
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
