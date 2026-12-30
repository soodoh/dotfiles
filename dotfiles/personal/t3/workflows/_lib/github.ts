import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  canHoldTickets,
  type ChangedWorkflowFile,
  findElevatedPaths,
  findMergeHardFloorReasons,
  isHarnessAutoloadPath,
  isPrivilegedCiFile,
  isRenovateBot,
  isRenovateUsesOnlyDiff,
  needsAutoTriage,
  REVIEW_DIFF_SCRIPT,
  REVIEW_RUBRIC_DOCS,
  reviewIndexPaths,
  type RepoPolicy,
  reviewSkillDir,
  WORKFLOW_LABELS,
} from "./config.ts";
import { type ExecResult, runGh, runGhJson, runGit } from "./exec.ts";

export interface GhIssueSummary {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly url: string;
  readonly state: string;
  readonly author: string;
  readonly labels: ReadonlyArray<string>;
  readonly updatedAt: string;
  readonly createdAt: string;
  /** GitHub milestone title, when the issue has one. */
  readonly milestone?: string;
}

export interface GhPrSummary {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly url: string;
  readonly state: string;
  readonly isDraft: boolean;
  readonly author: string;
  readonly isCrossRepository: boolean;
  readonly headRefName: string;
  readonly headRefOid: string;
  readonly baseRefName: string;
  readonly mergeable: string;
  readonly updatedAt: string;
  readonly labels: ReadonlyArray<string>;
}

export interface GhComment {
  readonly id: string;
  readonly author: string;
  readonly body: string;
  readonly createdAt: string;
  readonly url: string;
  readonly isMinimized?: boolean;
}

export interface GhIssueWithComments extends GhIssueSummary {
  readonly comments: ReadonlyArray<GhComment>;
}

export interface PrePublishCheckResult {
  readonly ok: boolean;
  readonly reason: string;
  readonly commitsAhead: number;
  readonly changedFiles: ReadonlyArray<string>;
  /** Elevated-Review Paths among `changedFiles` (journaled under its original name). */
  readonly protectedFiles: ReadonlyArray<string>;
  readonly hasConflictMarkers: boolean;
}

export interface DiffInspection {
  readonly headSha: string;
  readonly patchId: string;
  readonly changedFiles: ReadonlyArray<string>;
  /** Elevated-Review Paths among `changedFiles` (journaled under its original name). */
  readonly protectedFiles: ReadonlyArray<string>;
  /** Renovate `uses:`-only pin bump that skips the workflow hard floor. */
  readonly renovateExempt: boolean;
  /** `findMergeHardFloorReasons` output; absent in journals from before the hard floor existed. */
  readonly hardFloorReasons?: ReadonlyArray<string>;
}

export interface ReviewWorktree {
  readonly worktreePath: string;
  readonly headSha: string;
  /** Directory holding base-branch copies of the review rubric (`<dir>/<repo path>`). */
  readonly baseRubricDir?: string;
  /** Repo-relative rubric paths that exist on the base branch and were copied to `baseRubricDir`. */
  readonly baseRubricFiles?: ReadonlyArray<string>;
  /** `<dir>/INDEX.txt`, listing the base branch's `reviewIndexPaths` files; absent when none. */
  readonly baseRubricIndex?: string;
  readonly parentSpecs?: ReviewParentSpecs;
}

export const MAX_PUBLISH_FILE_BYTES = 10 * 1024 * 1024; // 10 MiB (well under GitHub's 100 MiB hard limit)

export function isCoreDumpPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  return /(?:^|\/)core(?:\.\d+)?$/.test(normalized);
}

export function findBlockedPublishArtifacts(
  files: ReadonlyArray<{ readonly path: string; readonly bytes: number }>,
  maxBytes: number = MAX_PUBLISH_FILE_BYTES,
): ReadonlyArray<string> {
  const blocked: string[] = [];
  for (const file of files) {
    if (isCoreDumpPath(file.path)) {
      blocked.push(`${file.path} (core dump)`);
    } else if (file.bytes > maxBytes) {
      const mb = (file.bytes / (1024 * 1024)).toFixed(1);
      blocked.push(`${file.path} (${mb} MiB exceeds ${(maxBytes / (1024 * 1024)).toFixed(0)} MiB limit)`);
    }
  }
  return blocked;
}

export function parseGitLsTreeSizes(
  stdout: string,
): ReadonlyArray<{ readonly path: string; readonly bytes: number }> {
  const results: Array<{ readonly path: string; readonly bytes: number }> = [];
  for (const line of stdout.split("\n")) {
    const tabIdx = line.indexOf("\t");
    if (tabIdx === -1) continue;
    const meta = line.slice(0, tabIdx).trim().split(/\s+/);
    const sizeRaw = meta[3] ?? "";
    const bytes = sizeRaw === "-" ? 0 : Number(sizeRaw);
    const filePath = line.slice(tabIdx + 1).trim();
    if (filePath.length > 0 && Number.isFinite(bytes)) {
      results.push({ path: filePath, bytes });
    }
  }
  return results;
}

export function scanConflictMarkers(unifiedDiff: string): boolean {
  for (const line of unifiedDiff.split("\n")) {
    if (!line.startsWith("+") || line.startsWith("+++")) continue;
    const added = line.slice(1);
    if (
      added.startsWith("<<<<<<< ") ||
      added === "=======" ||
      added.startsWith(">>>>>>> ")
    ) {
      return true;
    }
  }
  return false;
}

const CLOSING_KEYWORD = "(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)";

/** The names a repo's own issue references can use. */
type RepoNames = Pick<RepoPolicy, "repo" | "formerRepos">;

/** Markdown without what GitHub's rendering reads no references in. */
function withoutCodeAndComments(markdown: string): string {
  return markdown
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/^[ \t]*(`{3,}|~{3,})[\s\S]*?^[ \t]*\1[^\n]*$/gm, " ")
    // A fence left open runs to the end. Backticks after the marker make it inline code instead.
    .replace(/^[ \t]*(?:`{3,}(?![^\n]*`)|~{3,})[\s\S]*/m, " ")
    .replace(/(`+)[^\n]*?\1/g, " ");
}

/**
 * Every `owner/repo#N` a closing keyword in `text` names, in any form GitHub accepts. `urlKinds`
 * says which GitHub URLs count.
 */
function closingReferences(
  text: string,
  { repo, formerRepos = [] }: RepoNames,
  urlKinds: "issues" | "issues|pull" = "issues|pull",
): ReadonlyArray<string> {
  const url = String.raw`<?https?://(?:www\.)?github\.com/([\w.-]+/[\w.-]+)/(?:${urlKinds})/`;
  const pattern = new RegExp(
    String.raw`\b${CLOSING_KEYWORD}(?:\s*:\s*|\s+)(?:${url}|([\w.-]+/[\w.-]+)#|#|GH-)(\d+)\b`,
    "gi",
  );
  const ownNames = new Set([repo, ...formerRepos].map((name) => name.toLowerCase()));
  const found = new Set<string>();
  for (const [, urlRepo, namedRepo, num] of text.matchAll(pattern)) {
    const named = (urlRepo ?? namedRepo ?? repo).toLowerCase();
    found.add(`${ownNames.has(named) ? repo.toLowerCase() : named}#${Number(num)}`);
  }
  return [...found];
}

/** This repo's issues that `text` closes. A pull request's URL names no issue. */
export function extractClosingIssueNumbers(policy: RepoNames, text: string): ReadonlyArray<number> {
  const own = `${policy.repo.toLowerCase()}#`;
  return closingReferences(text, policy, "issues")
    .filter((reference) => reference.startsWith(own))
    .map((reference) => Number(reference.slice(own.length)))
    .filter((num) => Number.isInteger(num) && num > 0);
}

/**
 * Whether two PR bodies close the same issues, however each is read: rendered on the PR page, as the
 * raw squash commit message (where code hides nothing), and by the workflow itself.
 */
export function closesSameIssues(
  policy: RepoNames,
  before: string,
  after: string,
): boolean {
  const readings = (body: string) =>
    JSON.stringify(
      [
        closingReferences(withoutCodeAndComments(body), policy),
        closingReferences(body, policy),
        extractClosingIssueNumbers(policy, body),
      ].map((found) => [...found].sort()),
    );
  return readings(before) === readings(after);
}

/**
 * Issue and PR numbers a body refers to without necessarily closing them: URLs under any of
 * `repos` (the repo's current and former names) and bare `#N`, in order of first mention. Like
 * GitHub, ignores code and comments. A link's text belongs to its target, so `[#3](other repo)`
 * is not this repo's #3.
 */
export function extractReferencedNumbers(
  text: string,
  repos: ReadonlyArray<string>,
): ReadonlyArray<number> {
  const names = repos.map((repo) => repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const sameRepoUrl = new RegExp(`^https?://github\\.com/(?:${names})/(?:issues|pull)/(\\d+)(?![\\w-])`, "i");
  const prose = withoutCodeAndComments(text).replace(/\[(?:[^[\]]|\[[^[\]]*\])*\]\(\s*<?(https?:\/\/[^)\s>]+)[^)]*\)/g, " $1 ");
  const found = new Set<number>();
  for (const [, url, bare] of prose.matchAll(/(https?:\/\/[^\s)\]>"']+)|(?<![\w#&.\\])#(\d+)(?!\w|-\w)/g)) {
    const num = Number(url ? sameRepoUrl.exec(url)?.[1] : bare);
    if (Number.isInteger(num) && num > 0) found.add(num);
  }
  return [...found];
}

/** A link to one comment of an issue, as a ticket body writes it. */
export interface IssueCommentLink {
  readonly url: string;
  readonly issueNumber: number;
  readonly commentId: string;
}

/**
 * Links to issue comments under any of `repos`, one per comment, in order of first mention. Like
 * `extractReferencedNumbers`, ignores code and comments.
 */
export function extractIssueCommentLinks(
  text: string,
  repos: ReadonlyArray<string>,
): ReadonlyArray<IssueCommentLink> {
  const names = repos.map((repo) => repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const commentUrl = new RegExp(
    `https?://(?:www\\.)?github\\.com/(?:${names})/issues/(\\d+)#issuecomment-(\\d+)(?![\\w-])`,
    "gi",
  );
  const found = new Map<string, IssueCommentLink>();
  for (const [url, issueNumber, commentId] of withoutCodeAndComments(text).matchAll(commentUrl)) {
    if (!found.has(commentId!)) found.set(commentId!, { url, issueNumber: Number(issueNumber), commentId: commentId! });
  }
  return [...found.values()];
}

export interface MergedPrSummary {
  readonly number: number;
  readonly url: string;
  readonly body: string;
  readonly headRefName: string;
  readonly mergedAt: string;
}

/** A PR closed without merging. */
export interface ClosedPrSummary {
  readonly number: number;
  readonly url: string;
  readonly body: string;
  readonly headRefName: string;
  readonly author: string;
  readonly isCrossRepository: boolean;
  readonly closedAt: string;
}

/**
 * Issues a PR may claim: closing keywords in its body, `issue-N` anywhere in its branch, or a
 * trailing `/N` branch. Deliberately loose, for checks that only hold an issue back.
 */
export function extractLinkedIssueNumbers(
  policy: RepoNames,
  pr: { readonly body: string; readonly headRefName: string },
): ReadonlyArray<number> {
  const numbers = new Set(extractWorkflowPrIssueNumbers(policy, pr));
  for (const match of pr.headRefName.matchAll(/issue-(\d+)/g)) numbers.add(Number(match[1]));
  return [...numbers];
}

/**
 * Issues a workflow PR was opened for: closing keywords in its body, the `t3/issue-N-…` prefix of
 * an implement branch, or a trailing `/N` branch. Strict enough to change those issues' labels: the
 * rest of an implement branch is the issue's title, which can mention other issues.
 */
export function extractWorkflowPrIssueNumbers(
  policy: RepoNames,
  pr: { readonly body: string; readonly headRefName: string },
): ReadonlyArray<number> {
  const numbers = new Set(extractClosingIssueNumbers(policy, pr.body));
  const implemented = /^t3\/issue-(\d+)(?!\d)/.exec(pr.headRefName);
  if (implemented) numbers.add(Number(implemented[1]));
  const trailing = /\/(\d+)$/.exec(pr.headRefName);
  if (trailing) numbers.add(Number(trailing[1]));
  return [...numbers];
}

/**
 * Whether a PR claims `issueNumber` by closing keyword in its body or by its branch name. Anyone's PR
 * can claim any issue, so ask `canHoldTickets` too before an unmerged one holds it back. Post-merge cleanup and
 * `findSupersedingMergedPr` read closing keywords in the body only.
 */
export function prLinksIssue(
  policy: RepoNames,
  pr: { readonly body: string; readonly headRefName: string },
  issueNumber: number,
): boolean {
  return extractLinkedIssueNumbers(policy, pr).includes(issueNumber);
}

/** Whether an open PR keeps `issueNumber` from starting: it claims the issue and `canHoldTickets`. */
export function prHoldsIssue(
  policy: RepoPolicy,
  pr: Pick<GhPrSummary, "author" | "body" | "headRefName" | "isCrossRepository">,
  issueNumber: number,
): boolean {
  return canHoldTickets(pr, policy) && prLinksIssue(policy, pr, issueNumber);
}

/** Whether `timestamp` is a valid ISO time within `windowMs` before `nowMs`. */
function isWithinWindow(timestamp: string, nowMs: number, windowMs: number): boolean {
  const ms = Date.parse(timestamp);
  return Number.isFinite(ms) && nowMs - ms <= windowMs;
}

/**
 * Most recently merged PR (other than `selfNumber`) whose body closes any of `issueNumbers`.
 * Used to attribute an empty-diff PR to the PR that already delivered its work.
 */
export function findSupersedingMergedPr(
  policy: RepoNames,
  candidates: ReadonlyArray<MergedPrSummary>,
  issueNumbers: ReadonlyArray<number>,
  selfNumber: number,
): MergedPrSummary | null {
  if (issueNumbers.length === 0) return null;
  const wanted = new Set(issueNumbers);
  let best: MergedPrSummary | null = null;
  for (const candidate of candidates) {
    if (candidate.number === selfNumber) continue;
    if (!extractClosingIssueNumbers(policy, candidate.body).some((n) => wanted.has(n))) continue;
    if (best === null || candidate.mergedAt > best.mergedAt) best = candidate;
  }
  return best;
}

/**
 * How long after a PR ends (merged or closed unmerged) the dispatcher still acts on it. For a merge,
 * GitHub and post-merge cleanup close the issue within seconds, so this only has to outlast that.
 */
export const RECENT_PR_END_WINDOW_MS = 15 * 60_000;

/**
 * A PR merged within `windowMs` that claims `issueNumber` (see `prLinksIssue`). Between a merge and the issue
 * closing, the issue still looks open and ready while no open PR claims it; callers use this to
 * avoid re-implementing work that was just merged.
 */
export function findRecentMergeClosingIssue(
  policy: RepoNames,
  candidates: ReadonlyArray<MergedPrSummary>,
  issueNumber: number,
  nowMs: number,
  windowMs = RECENT_PR_END_WINDOW_MS,
): MergedPrSummary | null {
  let best: MergedPrSummary | null = null;
  for (const candidate of candidates) {
    if (!isWithinWindow(candidate.mergedAt, nowMs, windowMs)) continue;
    if (!prLinksIssue(policy, candidate, issueNumber)) continue;
    if (best === null || candidate.mergedAt > best.mergedAt) best = candidate;
  }
  return best;
}

/** PRs closed unmerged within `windowMs` of `nowMs`, newest first. */
export function filterRecentlyClosedPrs(
  candidates: ReadonlyArray<ClosedPrSummary>,
  nowMs: number,
  windowMs = RECENT_PR_END_WINDOW_MS,
): ReadonlyArray<ClosedPrSummary> {
  return candidates
    .filter((candidate) => isWithinWindow(candidate.closedAt, nowMs, windowMs))
    .sort((a, b) => b.closedAt.localeCompare(a.closedAt));
}

/** Branches the workflows create and own (implement PRs, fix worktrees). */
export function isWorkflowOwnedBranch(branch: string): boolean {
  return branch.startsWith("t3/");
}

/** A title reduced to its lowercase letters and digits, for comparing titles. */
export function normalizeTicketTitle(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/** Returns the existing ticket whose title matches the draft title exactly (modulo case/punctuation). */
export function findTicketWithSameTitle<T extends { readonly title: string }>(
  title: string,
  existing: ReadonlyArray<T>,
): T | undefined {
  const wanted = normalizeTicketTitle(title);
  if (wanted.length === 0) return undefined;
  return existing.find((i) => normalizeTicketTitle(i.title) === wanted);
}

export function extractPatchIdHash(stdout: string): string {
  const lines = stdout
    .split("\n")
    .map((l) => l.trim().split(/\s+/)[0] ?? "")
    .filter((h) => h.length > 0)
    .sort();
  return lines.join(":");
}

interface RawGhIssue {
  readonly number: number;
  readonly title: string;
  readonly body?: string | null;
  readonly url: string;
  readonly state: string;
  readonly author?: { readonly login?: string } | null;
  readonly labels?: ReadonlyArray<{ readonly name: string }>;
  readonly updatedAt: string;
  readonly createdAt: string;
  readonly milestone?: { readonly title?: string } | null;
}

function normalizeIssue(raw: RawGhIssue): GhIssueSummary {
  return {
    number: raw.number,
    title: raw.title,
    body: raw.body ?? "",
    url: raw.url,
    state: raw.state,
    author: raw.author?.login ?? "",
    labels: (raw.labels ?? []).map((l) => l.name),
    updatedAt: raw.updatedAt,
    createdAt: raw.createdAt,
    ...(raw.milestone?.title ? { milestone: raw.milestone.title } : {}),
  };
}

interface RawGhPr {
  readonly number: number;
  readonly title: string;
  readonly body?: string | null;
  readonly url: string;
  readonly state: string;
  readonly isDraft?: boolean;
  readonly author?: { readonly login?: string } | null;
  readonly isCrossRepository?: boolean;
  readonly headRefName: string;
  readonly headRefOid: string;
  readonly baseRefName: string;
  readonly mergeable?: string;
  readonly updatedAt: string;
  readonly labels?: ReadonlyArray<{ readonly name: string }>;
}

function normalizePr(raw: RawGhPr): GhPrSummary {
  return {
    number: raw.number,
    title: raw.title,
    body: raw.body ?? "",
    url: raw.url,
    state: raw.state,
    isDraft: Boolean(raw.isDraft),
    author: raw.author?.login ?? "",
    isCrossRepository: raw.isCrossRepository ?? true,
    headRefName: raw.headRefName,
    headRefOid: raw.headRefOid,
    baseRefName: raw.baseRefName,
    mergeable: raw.mergeable ?? "UNKNOWN",
    updatedAt: raw.updatedAt,
    labels: (raw.labels ?? []).map((l) => l.name),
  };
}

const PR_JSON_FIELDS =
  "number,title,body,url,state,isDraft,author,isCrossRepository,headRefName,headRefOid,baseRefName,mergeable,updatedAt,labels";

const ISSUE_JSON_FIELDS = "number,title,body,url,state,author,labels,updatedAt,createdAt,milestone";
const ISSUE_WITH_COMMENTS_JSON_FIELDS = `${ISSUE_JSON_FIELDS},comments`;

type RawGhIssueWithComments = RawGhIssue & { readonly comments?: ReadonlyArray<RawGhComment> };

function normalizeIssueWithComments(raw: RawGhIssueWithComments): GhIssueWithComments {
  return { ...normalizeIssue(raw), comments: normalizeComments(raw.comments) };
}

export function listOpenIssues(
  repo: string,
  label?: string,
  limit = 50,
): T3WorkflowTypes.Effect<ReadonlyArray<GhIssueSummary>> {
  return Effect.gen(function* () {
    const args = [
      "issue",
      "list",
      "-R",
      repo,
      "--state",
      "open",
      "--limit",
      String(limit),
      "--json",
      ISSUE_JSON_FIELDS,
    ];
    if (label) args.push("--label", label);
    const raw = yield* runGhJson<ReadonlyArray<RawGhIssue>>(args);
    return raw.map(normalizeIssue);
  });
}

/**
 * Open issues with `label`, from the REST list. `gh issue list --label` goes through GitHub's search
 * index, which can miss an issue created moments ago.
 */
export function listOpenIssuesByLabelViaRest(
  repo: string,
  label: string,
): T3WorkflowTypes.Effect<
  ReadonlyArray<{ readonly number: number; readonly title: string; readonly url: string }>
> {
  return Effect.gen(function* () {
    const raw = yield* runGhJson<
      ReadonlyArray<{
        readonly number: number;
        readonly title: string;
        readonly html_url: string;
        readonly pull_request?: unknown;
      }>
    >(["api", `repos/${repo}/issues?state=open&per_page=100&labels=${encodeURIComponent(label)}`]);
    // The REST list also returns pull requests.
    return raw
      .filter((i) => !i.pull_request)
      .map((i) => ({ number: i.number, title: i.title, url: i.html_url }));
  });
}

export interface RecentIssue {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly author: string;
  readonly isOpen: boolean;
}

/**
 * The newest issues in any state, from the REST list, which does not lag behind a creation like the
 * search index. The page of 100 also counts pull requests. A failed lookup yields null.
 */
export function tryListNewestIssuesViaRest(
  repo: string,
): T3WorkflowTypes.Effect<ReadonlyArray<RecentIssue> | null> {
  return tryGhJson<
    ReadonlyArray<{
      readonly number: number;
      readonly title: string;
      readonly body?: string | null;
      readonly state: string;
      readonly user?: { readonly login?: string } | null;
      readonly pull_request?: unknown;
    }>,
    ReadonlyArray<RecentIssue>
  >(["api", `repos/${repo}/issues?state=all&sort=created&direction=desc&per_page=100`], (raw) =>
    raw
      .filter((i) => !i.pull_request)
      .map((i) => ({
        number: i.number,
        title: i.title,
        body: i.body ?? "",
        author: i.user?.login ?? "",
        isOpen: i.state.toLowerCase() === "open",
      })),
  );
}

export function listRecentClosedIssues(
  repo: string,
  label?: string,
  limit = 50,
): T3WorkflowTypes.Effect<ReadonlyArray<GhIssueSummary>> {
  return Effect.gen(function* () {
    const args = [
      "issue",
      "list",
      "-R",
      repo,
      "--state",
      "closed",
      "--limit",
      String(limit),
      "--json",
      ISSUE_JSON_FIELDS,
    ];
    if (label) args.push("--label", label);
    const raw = yield* runGhJson<ReadonlyArray<RawGhIssue>>(args);
    return raw.map(normalizeIssue);
  });
}

interface RawGhComment {
  readonly id: string;
  readonly author?: { readonly login?: string } | null;
  readonly body?: string | null;
  readonly createdAt: string;
  readonly url: string;
  readonly isMinimized?: boolean;
}

function normalizeComments(raw: ReadonlyArray<RawGhComment> | undefined): ReadonlyArray<GhComment> {
  return (raw ?? []).map((c) => ({
    id: c.id,
    author: c.author?.login ?? "",
    body: c.body ?? "",
    createdAt: c.createdAt,
    url: c.url,
    isMinimized: Boolean(c.isMinimized),
  }));
}

export function viewIssue(
  repo: string,
  number: number,
): T3WorkflowTypes.Effect<GhIssueSummary> {
  return Effect.gen(function* () {
    const raw = yield* runGhJson<RawGhIssue>([
      "issue",
      "view",
      String(number),
      "-R",
      repo,
      "--json",
      ISSUE_JSON_FIELDS,
    ]);
    return normalizeIssue(raw);
  });
}

export function viewIssueWithComments(
  repo: string,
  number: number,
): T3WorkflowTypes.Effect<GhIssueWithComments> {
  return Effect.gen(function* () {
    const raw = yield* runGhJson<RawGhIssueWithComments>([
      "issue",
      "view",
      String(number),
      "-R",
      repo,
      "--json",
      ISSUE_WITH_COMMENTS_JSON_FIELDS,
    ]);
    return normalizeIssueWithComments(raw);
  });
}

export function listIssueComments(
  repo: string,
  number: number,
): T3WorkflowTypes.Effect<ReadonlyArray<GhComment>> {
  return Effect.gen(function* () {
    const raw = yield* runGhJson<{ readonly comments?: ReadonlyArray<RawGhComment> }>([
      "issue",
      "view",
      String(number),
      "-R",
      repo,
      "--json",
      "comments",
    ]);
    return normalizeComments(raw.comments);
  });
}

/** Like `listIssueComments`, but a failed lookup yields null instead of failing the caller. */
export function tryListIssueComments(
  repo: string,
  number: number,
): T3WorkflowTypes.Effect<ReadonlyArray<GhComment> | null> {
  return tryViewJson<{ readonly comments?: ReadonlyArray<RawGhComment> }, ReadonlyArray<GhComment>>(
    "issue",
    repo,
    number,
    "comments",
    (raw) => normalizeComments(raw.comments),
  );
}

function runGhWithMissingLabelCreation(
  repo: string,
  args: ReadonlyArray<string>,
  labels: ReadonlyArray<string>,
  errorContext: string,
  { bestEffort = false }: { readonly bestEffort?: boolean } = {},
): T3WorkflowTypes.Effect<ExecResult> {
  return Effect.gen(function* () {
    if (labels.length === 0) {
      return yield* runGh(args, { allowFailure: bestEffort });
    }
    const first = yield* runGh(args, { allowFailure: true });
    if (first.exitCode === 0) {
      return first;
    }
    const detail = `${first.stderr}\n${first.stdout}`;
    if (/not found/i.test(detail)) {
      for (const label of labels) {
        yield* runGh(
          ["label", "create", label, "-R", repo, "--color", "5319E7", "--force"],
          { allowFailure: true },
        );
      }
      return yield* runGh(args, { allowFailure: bestEffort });
    }
    if (bestEffort) return first;
    return yield* Effect.fail(new Error(`${errorContext}: ${detail.trim()}`));
  });
}

export function editIssueBody(
  repo: string,
  number: number,
  body: string,
): T3WorkflowTypes.Effect<void> {
  return Effect.gen(function* () {
    yield* runGh(["issue", "edit", String(number), "-R", repo, "--body", body]);
  });
}

export function editIssueLabels(
  repo: string,
  number: number,
  options: {
    readonly add?: ReadonlyArray<string>;
    readonly remove?: ReadonlyArray<string>;
  },
  /** With `bestEffort`, a failed addition yields `false` instead of failing the caller. */
  { bestEffort = false }: { readonly bestEffort?: boolean } = {},
): T3WorkflowTypes.Effect<boolean> {
  return Effect.gen(function* () {
    const toRemove = [...new Set(options.remove ?? [])].filter((l) => l.length > 0);
    const toAdd = [...new Set(options.add ?? [])].filter((l) => l.length > 0);

    // Removals are best-effort and isolated from additions so a missing removed label never blocks adds.
    // One call per label: `gh` rejects a whole edit when any named label is missing from the repo,
    // which would silently leave claim labels like `agent-working` behind.
    for (const label of toRemove) {
      yield* runGh(["issue", "edit", String(number), "-R", repo, "--remove-label", label], {
        allowFailure: true,
      });
    }

    if (toAdd.length > 0) {
      const addArgs = ["issue", "edit", String(number), "-R", repo];
      for (const label of toAdd) addArgs.push("--add-label", label);
      const added = yield* runGhWithMissingLabelCreation(
        repo,
        addArgs,
        toAdd,
        `Failed to add labels [${toAdd.join(", ")}] to ${repo}#${number}`,
        { bestEffort },
      );
      return added.exitCode === 0;
    }
    return true;
  });
}

/**
 * Adds labels to a PR, creating missing labels first. Best-effort: never fails the caller and
 * yields whether the labels were applied.
 */
export function addPrLabelsBestEffort(
  repo: string,
  number: number,
  labels: ReadonlyArray<string>,
): T3WorkflowTypes.Effect<boolean> {
  return Effect.gen(function* () {
    const toAdd = [...new Set(labels)].filter((l) => l.length > 0);
    if (toAdd.length === 0) return true;
    const args = ["pr", "edit", String(number), "-R", repo];
    for (const label of toAdd) args.push("--add-label", label);
    const added = yield* runGhWithMissingLabelCreation(
      repo,
      args,
      toAdd,
      `Failed to add labels [${toAdd.join(", ")}] to ${repo}#${number}`,
      { bestEffort: true },
    );
    return added.exitCode === 0;
  });
}

/** Comment on an issue. With `bestEffort`, a failed comment yields `false` instead of failing the caller. */
export function commentOnIssue(
  repo: string,
  number: number,
  body: string,
  { bestEffort = false }: { readonly bestEffort?: boolean } = {},
): T3WorkflowTypes.Effect<boolean> {
  return Effect.gen(function* () {
    const res = yield* runGh(["issue", "comment", String(number), "-R", repo, "--body", body], {
      allowFailure: bestEffort,
    });
    return res.exitCode === 0;
  });
}

/** Yields the new comment's ID, or null when it could not be created. */
export function tryCreateIssueComment(
  repo: string,
  number: number,
  body: string,
): T3WorkflowTypes.Effect<number | null> {
  return tryGhJson<{ readonly id: number }, number>(
    ["api", "--method", "POST", `repos/${repo}/issues/${number}/comments`, "-f", `body=${body}`],
    (raw) => raw.id,
  );
}

/** Replaces a comment's text and yields whether that worked. Unlike a new comment, it notifies nobody. */
export function tryEditIssueComment(
  repo: string,
  commentId: number,
  body: string,
): T3WorkflowTypes.Effect<boolean> {
  return Effect.gen(function* () {
    const res = yield* runGh(
      ["api", "--method", "PATCH", `repos/${repo}/issues/comments/${commentId}`, "-f", `body=${body}`],
      { allowFailure: true },
    );
    return res.exitCode === 0;
  });
}

/** Best-effort, and leaves a label that exists as it is. */
export function createLabelIfMissing(
  repo: string,
  label: string,
  description: string,
): T3WorkflowTypes.Effect<void> {
  return Effect.gen(function* () {
    yield* runGh(
      ["label", "create", label, "-R", repo, "--color", "5319E7", "--description", description],
      { allowFailure: true },
    );
  });
}

export function closeIssue(
  repo: string,
  number: number,
  reason: "completed" | "not planned",
  comment?: string,
): T3WorkflowTypes.Effect<boolean> {
  return Effect.gen(function* () {
    const args = ["issue", "close", String(number), "-R", repo, "--reason", reason];
    if (comment) args.push("--comment", comment);
    const res = yield* runGh(args, { allowFailure: true });
    return res.exitCode === 0;
  });
}

/**
 * Creates an issue. With `bestEffort`, a failed creation yields an empty `url` instead of failing the
 * caller; GitHub may still have created the issue.
 */
export function createIssue(
  repo: string,
  input: {
    readonly title: string;
    readonly body: string;
    readonly labels?: ReadonlyArray<string>;
    /** GitHub milestone title. */
    readonly milestone?: string;
  },
  { bestEffort = false }: { readonly bestEffort?: boolean } = {},
): T3WorkflowTypes.Effect<{ readonly number: number; readonly url: string }> {
  return Effect.gen(function* () {
    const labels = [...new Set(input.labels ?? [])].filter((l) => l.length > 0);
    const args = [
      "issue",
      "create",
      "-R",
      repo,
      "--title",
      input.title,
      "--body",
      input.body,
    ];
    for (const label of labels) {
      args.push("--label", label);
    }
    if (input.milestone) {
      args.push("--milestone", input.milestone);
    }

    const res = yield* runGhWithMissingLabelCreation(
      repo,
      args,
      labels,
      `Failed to create issue in ${repo}`,
      { bestEffort },
    );
    if (res.exitCode !== 0) return { number: 0, url: "" };

    const url = res.stdout.trim().split("\n").pop()?.trim() ?? "";
    const match = /\/issues\/(\d+)$/.exec(url);
    const number = match ? Number(match[1]) : 0;
    return { number, url };
  });
}

export interface IssueRelations {
  readonly openBlockers: ReadonlyArray<number>;
  readonly subIssueCount: number;
}

type IssueRelationsAttempt =
  | { readonly ok: true; readonly value: IssueRelations }
  | { readonly ok: false; readonly reason: string };

function queryIssueRelationsAttempt(
  repo: string,
  number: number,
): T3WorkflowTypes.Effect<IssueRelationsAttempt> {
  return Effect.gen(function* () {
    const [owner, name] = repo.split("/");
    if (!owner || !name) {
      return { ok: false, reason: `Invalid repository '${repo}'` };
    }
    const query = `
      query($owner: String!, $name: String!, $number: Int!) {
        repository(owner: $owner, name: $name) {
          issue(number: $number) {
            blockedBy(first: 25) {
              nodes { number state }
            }
            subIssuesSummary {
              total
            }
          }
        }
      }
    `;
    const res = yield* runGh(
      [
        "api",
        "graphql",
        "-H",
        "GraphQL-Features: issue_dependencies, sub_issues",
        "-f",
        `query=${query}`,
        "-F",
        `owner=${owner}`,
        "-F",
        `name=${name}`,
        "-F",
        `number=${number}`,
      ],
      { allowFailure: true },
    );
    if (res.exitCode !== 0 || !res.stdout.trim()) {
      return {
        ok: false,
        reason: `Unable to query issue relations for ${repo}#${number}: ${res.stderr.trim() || `exit ${res.exitCode}`}`,
      };
    }
    try {
      const parsed = JSON.parse(res.stdout) as {
        readonly data?: {
          readonly repository?: {
            readonly issue?: {
              readonly blockedBy?: {
                readonly nodes?: ReadonlyArray<{ readonly number: number; readonly state: string }>;
              } | null;
              readonly subIssuesSummary?: { readonly total?: number } | null;
            } | null;
          } | null;
        };
        readonly errors?: ReadonlyArray<{ readonly message?: string }>;
      };
      const issueNode = parsed.data?.repository?.issue;
      if ((parsed.errors?.length ?? 0) > 0 || !issueNode) {
        const errMsg = (parsed.errors ?? [])
          .map((e) => e.message ?? "")
          .filter((m) => m.length > 0)
          .join("; ");
        return {
          ok: false,
          reason: `Unable to read issue relations for ${repo}#${number}${errMsg ? `: ${errMsg}` : ""}`,
        };
      }
      const nodes = issueNode.blockedBy?.nodes ?? [];
      return {
        ok: true,
        value: {
          openBlockers: nodes.filter((n) => n.state === "OPEN").map((n) => n.number),
          subIssueCount: issueNode.subIssuesSummary?.total ?? 0,
        },
      };
    } catch (err) {
      return {
        ok: false,
        reason: `Malformed GraphQL response for ${repo}#${number}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  });
}

/**
 * Queries both open `blockedBy` dependencies and `subIssuesSummary.total` in one GraphQL call.
 * Fails closed on CLI/network/GraphQL errors (including partial GraphQL `errors[]`) so transient
 * GitHub failures never treat blocked tickets as unblocked or split parent specs as having zero sub-issues.
 */
export function getIssueRelations(
  repo: string,
  number: number,
): T3WorkflowTypes.Effect<IssueRelations> {
  return Effect.gen(function* () {
    const attempt = yield* queryIssueRelationsAttempt(repo, number);
    if (!attempt.ok) {
      return yield* Effect.fail(new Error(attempt.reason));
    }
    return attempt.value;
  });
}

/**
 * Per-issue isolated variant for batch loops (`dispatcher`, `sweep`, `pr-lifecycle`): returns
 * `null` on transient API/GraphQL failures so callers fail closed for that single issue without
 * aborting remaining issues, PRs, or repositories in the batch.
 */
export function tryGetIssueRelations(
  repo: string,
  number: number,
): T3WorkflowTypes.Effect<IssueRelations | null> {
  return Effect.gen(function* () {
    const attempt = yield* queryIssueRelationsAttempt(repo, number);
    return attempt.ok ? attempt.value : null;
  });
}

/** Whether an issue title names a milestone gate (`M<n> accepted…`). */
export function isMilestoneGateTitle(title: string): boolean {
  return /^M\d+ accepted\b/i.test(title);
}

const DEPENDENTS_PAGE_SIZE = 50;
const MAX_DEPENDENTS_PAGES = 4;

/**
 * Open issues that wait for this one through a `blocked_by` link, without milestone gates, which wait
 * for every ticket of their milestone. Paginates up to `MAX_DEPENDENTS_PAGES` pages. Null when GitHub
 * could not be read.
 */
export function tryListOpenDependents(
  repo: string,
  number: number,
): T3WorkflowTypes.Effect<ReadonlyArray<number> | null> {
  return Effect.gen(function* () {
    const [owner, name] = repo.split("/");
    if (!owner || !name) return null;
    const dependents = new Set<number>();
    let after: string | undefined;
    for (let page = 0; page < MAX_DEPENDENTS_PAGES; page++) {
      const args = [
        "api",
        "graphql",
        "-H",
        "GraphQL-Features: issue_dependencies, sub_issues",
        "-f",
        `query=query($owner: String!, $name: String!, $number: Int!, $after: String) { repository(owner: $owner, name: $name) { issue(number: $number) { blocking(first: ${DEPENDENTS_PAGE_SIZE}, after: $after) { nodes { number title state } pageInfo { hasNextPage endCursor } } } } }`,
        "-F",
        `owner=${owner}`,
        "-F",
        `name=${name}`,
        "-F",
        `number=${number}`,
      ];
      if (after) args.push("-f", `after=${after}`);
      const res = yield* runGh(args, { allowFailure: true });
      if (res.exitCode !== 0) return null;
      try {
        const parsed = JSON.parse(res.stdout) as {
          readonly data?: {
            readonly repository?: {
              readonly issue?: {
                readonly blocking?: {
                  readonly nodes?: ReadonlyArray<{
                    readonly number: number;
                    readonly title: string;
                    readonly state: string;
                  }>;
                  readonly pageInfo?: {
                    readonly hasNextPage?: boolean;
                    readonly endCursor?: string | null;
                  } | null;
                } | null;
              } | null;
            } | null;
          };
          readonly errors?: ReadonlyArray<unknown>;
        };
        if ((parsed.errors?.length ?? 0) > 0) return null;
        const blocking = parsed.data?.repository?.issue?.blocking;
        const nodes = blocking?.nodes;
        if (!nodes) return null;
        for (const n of nodes) {
          if (n.state === "OPEN" && !isMilestoneGateTitle(n.title)) {
            dependents.add(n.number);
          }
        }
        const pageInfo = blocking.pageInfo;
        if (!pageInfo?.hasNextPage || !pageInfo.endCursor || pageInfo.endCursor === after) {
          break;
        }
        after = pageInfo.endCursor;
      } catch {
        return null;
      }
    }
    return [...dependents];
  });
}

const RELATIONS_BATCH_SIZE = 50;

/**
 * Relations of many issues for one GraphQL point per batch, where asking per issue costs one each. An
 * issue missing from the result could not be read, so callers must look it up themselves.
 */
export function loadIssueRelationsBatch(
  repo: string,
  numbers: ReadonlyArray<number>,
): T3WorkflowTypes.Effect<ReadonlyMap<number, IssueRelations>> {
  return Effect.gen(function* () {
    const relations = new Map<number, IssueRelations>();
    const [owner, name] = repo.split("/");
    if (!owner || !name) return relations;
    for (let start = 0; start < numbers.length; start += RELATIONS_BATCH_SIZE) {
      const batch = numbers.slice(start, start + RELATIONS_BATCH_SIZE);
      const fields = batch
        .map(
          (n) =>
            `issue${n}: issue(number: ${n}) { blockedBy(first: 25) { nodes { number state } } subIssuesSummary { total } }`,
        )
        .join("\n");
      const res = yield* runGh(
        [
          "api",
          "graphql",
          "-H",
          "GraphQL-Features: issue_dependencies, sub_issues",
          "-f",
          `query=query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }`,
          "-F",
          `owner=${owner}`,
          "-F",
          `name=${name}`,
        ],
        { allowFailure: true },
      );
      if (res.exitCode !== 0) continue;
      try {
        const parsed = JSON.parse(res.stdout) as {
          readonly data?: {
            readonly repository?: Readonly<
              Record<
                string,
                {
                  readonly blockedBy?: {
                    readonly nodes?: ReadonlyArray<{ readonly number: number; readonly state: string }>;
                  } | null;
                  readonly subIssuesSummary?: { readonly total?: number } | null;
                } | null
              >
            > | null;
          };
          readonly errors?: ReadonlyArray<unknown>;
        };
        if ((parsed.errors?.length ?? 0) > 0) continue;
        for (const n of batch) {
          const node = parsed.data?.repository?.[`issue${n}`];
          if (!node?.blockedBy?.nodes || node.subIssuesSummary?.total === undefined) continue;
          relations.set(n, {
            openBlockers: node.blockedBy.nodes.filter((b) => b.state === "OPEN").map((b) => b.number),
            subIssueCount: node.subIssuesSummary.total,
          });
        }
      } catch {
        // Unreadable output: these issues are looked up one by one.
      }
    }
    return relations;
  });
}

export interface LiveTriageState {
  readonly issue: GhIssueSummary;
  readonly subIssueCount: number;
  readonly eligible: boolean;
}

/**
 * Fetches live GitHub issue labels/state and (when not explicitly labeled `needs-triage`)
 * `subIssuesSummary.total` to determine whether an issue currently qualifies for `triage`.
 */
export function loadLiveTriageState(
  repo: string,
  issueNumber: number,
): T3WorkflowTypes.Effect<LiveTriageState> {
  return Effect.gen(function* () {
    const issue = yield* viewIssue(repo, issueNumber);
    if (issue.state !== "OPEN" || !needsAutoTriage(issue)) {
      return { issue, subIssueCount: 0, eligible: false };
    }
    if (issue.labels.includes(WORKFLOW_LABELS.needsTriage)) {
      return { issue, subIssueCount: 0, eligible: true };
    }
    const relations = yield* getIssueRelations(repo, issue.number);
    const eligible = needsAutoTriage({ ...issue, subIssueCount: relations.subIssueCount });
    return { issue, subIssueCount: relations.subIssueCount, eligible };
  });
}

/**
 * Per-issue isolated variant of `loadLiveTriageState` for `dispatcher` batch polling: returns
 * `null` on transient API/GraphQL errors so a single failing issue neither fails open into `triage`
 * nor aborts polling of remaining issues/PRs.
 */
export function tryLoadLiveTriageState(
  repo: string,
  issueNumber: number,
): T3WorkflowTypes.Effect<LiveTriageState | null> {
  return Effect.gen(function* () {
    const viewRes = yield* runGh(
      [
        "issue",
        "view",
        String(issueNumber),
        "-R",
        repo,
        "--json",
        ISSUE_JSON_FIELDS,
      ],
      { allowFailure: true },
    );
    if (viewRes.exitCode !== 0 || !viewRes.stdout.trim()) {
      return null;
    }
    let issue: GhIssueSummary;
    try {
      issue = normalizeIssue(JSON.parse(viewRes.stdout) as RawGhIssue);
    } catch {
      return null;
    }
    if (issue.state !== "OPEN" || !needsAutoTriage(issue)) {
      return { issue, subIssueCount: 0, eligible: false };
    }
    if (issue.labels.includes(WORKFLOW_LABELS.needsTriage)) {
      return { issue, subIssueCount: 0, eligible: true };
    }
    const relations = yield* tryGetIssueRelations(repo, issue.number);
    if (!relations) {
      return null;
    }
    const eligible = needsAutoTriage({ ...issue, subIssueCount: relations.subIssueCount });
    return { issue, subIssueCount: relations.subIssueCount, eligible };
  });
}

export function getOpenBlockerNumbers(
  repo: string,
  number: number,
): T3WorkflowTypes.Effect<ReadonlyArray<number>> {
  return Effect.gen(function* () {
    const relations = yield* getIssueRelations(repo, number);
    return relations.openBlockers;
  });
}

/** The linked issues' parent specs as the review brief reports them. */
export interface ReviewParentSpecs {
  /** Specs written to files under `parentSpecDirFor`. */
  readonly files: ReadonlyArray<{ readonly number: number; readonly path: string }>;
  /** One sentence for each parent spec that could not be provided. */
  readonly gaps: ReadonlyArray<string>;
}

export interface ParentSpecStatus {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly state: string;
  readonly labels: ReadonlyArray<string>;
  readonly totalSubIssues: number;
  readonly completedSubIssues: number;
  readonly allSubIssuesClosed: boolean;
}

/**
 * Queries the parent issue (if any) of a child issue using GitHub's `sub_issues` GraphQL API.
 * Counts `justClosedNumbers` as closed to avoid eventual-consistency lag right after closing.
 */
export function getParentSpecStatus(
  repo: string,
  childNumber: number,
  justClosedNumbers: ReadonlyArray<number> = [],
): T3WorkflowTypes.Effect<ParentSpecStatus | null> {
  return Effect.gen(function* () {
    return (yield* tryGetParentSpecStatus(repo, childNumber, justClosedNumbers)) ?? null;
  });
}

/** `getParentSpecStatus`, but a failed lookup yields `undefined`, unlike `null` for no parent. */
export function tryGetParentSpecStatus(
  repo: string,
  childNumber: number,
  justClosedNumbers: ReadonlyArray<number> = [],
): T3WorkflowTypes.Effect<ParentSpecStatus | null | undefined> {
  return Effect.gen(function* () {
    const [owner, name] = repo.split("/");
    if (!owner || !name) return null;
    const query = `
      query($owner: String!, $name: String!, $number: Int!) {
        repository(owner: $owner, name: $name) {
          issue(number: $number) {
            parent {
              number
              title
              url
              state
              labels(first: 20) {
                nodes { name }
              }
              subIssuesSummary {
                total
                completed
              }
              subIssues(first: 50) {
                nodes { number state }
              }
            }
          }
        }
      }
    `;
    const res = yield* runGh(
      [
        "api",
        "graphql",
        "-H",
        "GraphQL-Features: sub_issues",
        "-f",
        `query=${query}`,
        "-F",
        `owner=${owner}`,
        "-F",
        `name=${name}`,
        "-F",
        `number=${childNumber}`,
      ],
      { allowFailure: true },
    );
    if (res.exitCode !== 0 || !res.stdout.trim()) return undefined;
    try {
      const parsed = JSON.parse(res.stdout) as {
        readonly data?: {
          readonly repository?: {
            readonly issue?: {
              readonly parent?: {
                readonly number: number;
                readonly title: string;
                readonly url: string;
                readonly state: string;
                readonly labels?: { readonly nodes?: ReadonlyArray<{ readonly name: string }> };
                readonly subIssuesSummary?: {
                  readonly total?: number;
                  readonly completed?: number;
                } | null;
                readonly subIssues?: {
                  readonly nodes?: ReadonlyArray<{ readonly number: number; readonly state: string }>;
                } | null;
              } | null;
            };
          };
        };
      };
      const parent = parsed.data?.repository?.issue?.parent;
      if (!parent) return null;

      const justClosed = new Set(justClosedNumbers);
      const nodes = parent.subIssues?.nodes ?? [];
      const summaryTotal = parent.subIssuesSummary?.total ?? 0;
      const summaryCompleted = parent.subIssuesSummary?.completed ?? 0;
      const totalSubIssues = Math.max(summaryTotal, nodes.length);

      let completedSubIssues = summaryCompleted;
      let allSubIssuesClosed = false;
      if (totalSubIssues > 0 && nodes.length >= totalSubIssues) {
        completedSubIssues = nodes.filter(
          (n) => n.state === "CLOSED" || justClosed.has(n.number),
        ).length;
        allSubIssuesClosed = completedSubIssues >= totalSubIssues;
      } else if (totalSubIssues > 0) {
        allSubIssuesClosed = completedSubIssues >= totalSubIssues;
      }

      return {
        number: parent.number,
        title: parent.title,
        url: parent.url,
        state: parent.state,
        labels: (parent.labels?.nodes ?? []).map((l) => l.name),
        totalSubIssues,
        completedSubIssues,
        allSubIssuesClosed,
      };
    } catch {
      return undefined;
    }
  });
}

export function getPrMergeCommitSha(
  repo: string,
  prNumber: number,
): T3WorkflowTypes.Effect<string> {
  return Effect.gen(function* () {
    const res = yield* runGh(
      [
        "pr",
        "view",
        String(prNumber),
        "-R",
        repo,
        "--json",
        "mergeCommit",
        "--jq",
        ".mergeCommit.oid // \"\"",
      ],
      { allowFailure: true },
    );
    return res.exitCode === 0 ? res.stdout.trim() : "";
  });
}

export function getOriginBranchHeadSha(
  projectPath: string,
  defaultBranch: string,
): T3WorkflowTypes.Effect<string> {
  return Effect.gen(function* () {
    yield* runGit(projectPath, ["fetch", "origin", defaultBranch, "--quiet"], {
      allowFailure: true,
    });
    const rev = yield* runGit(projectPath, ["rev-parse", `origin/${defaultBranch}`], {
      allowFailure: true,
    });
    return rev.exitCode === 0 ? rev.stdout.trim() : "";
  });
}

export function readGitLogNumstatAndAdded(
  projectPath: string,
  fromSha: string,
  toSha: string,
): T3WorkflowTypes.Effect<{ readonly numstat: string; readonly added: string; readonly ok: boolean }> {
  return Effect.gen(function* () {
    if (!fromSha || !toSha || fromSha === toSha) {
      return { numstat: "", added: "", ok: true };
    }
    const ancestor = yield* runGit(projectPath, ["merge-base", "--is-ancestor", fromSha, toSha], {
      allowFailure: true,
    });
    if (ancestor.exitCode !== 0) {
      return { numstat: "", added: "", ok: false };
    }
    const range = `${fromSha}..${toSha}`;
    const numstatRes = yield* runGit(
      projectPath,
      ["log", "--no-merges", "--numstat", "--format=__COMMIT__%H%x09%an%x09%s", range],
      { allowFailure: true },
    );
    const addedRes = yield* runGit(
      projectPath,
      ["log", "--no-merges", "--diff-filter=A", "--name-only", "--format=__COMMIT__%H", range],
      { allowFailure: true },
    );
    return {
      numstat: numstatRes.exitCode === 0 ? numstatRes.stdout : "",
      added: addedRes.exitCode === 0 ? addedRes.stdout : "",
      ok: numstatRes.exitCode === 0 && addedRes.exitCode === 0,
    };
  });
}

export function isIdempotentLinkError(detail: string): boolean {
  return (
    /\b(?:422|unprocessable)\b/i.test(detail) &&
    /\b(?:already|duplicat(?:e|ed|ing)|exists)\b/i.test(detail)
  );
}

export function addSubIssueAndBlockers(
  repo: string,
  parentNumber: number,
  childNumber: number,
  blockedByNumbers: ReadonlyArray<number>,
  options?: {
    readonly quarantineOnFailure?: boolean;
    readonly onQuarantined?: T3WorkflowTypes.Effect<void>;
  },
): T3WorkflowTypes.Effect<void> {
  return Effect.gen(function* () {
    const [owner, name] = repo.split("/");
    if (!owner || !name) {
      return yield* Effect.fail(new Error(`Invalid repository '${repo}'`));
    }

    const quarantineAndFail = (message: string): T3WorkflowTypes.Effect<never> =>
      Effect.gen(function* () {
        if (options?.quarantineOnFailure) {
          if (options.onQuarantined) {
            yield* options.onQuarantined;
          }
          yield* editIssueLabels(repo, childNumber, {
            add: [WORKFLOW_LABELS.readyForHuman],
            remove: [WORKFLOW_LABELS.readyForAgent],
          });
        }
        return yield* Effect.fail(new Error(message));
      });

    // A read, so retry it: one transient `gh` failure here used to pause the whole to-tickets run.
    const getId = (issueNum: number): T3WorkflowTypes.Effect<{ readonly id: number; readonly detail: string }> =>
      Effect.gen(function* () {
        let detail = "";
        for (let attempt = 1; attempt <= ISSUE_ID_LOOKUP_ATTEMPTS; attempt++) {
          if (attempt > 1) yield* delay(2_000 * (attempt - 1));
          const out = yield* runGh(
            [
              "api",
              `repos/${owner}/${name}/issues/${issueNum}`,
              "--jq",
              ".id",
            ],
            { allowFailure: true },
          );
          const id = out.exitCode === 0 ? Number(out.stdout.trim()) : 0;
          if (Number.isFinite(id) && id > 0) return { id, detail: "" };
          detail = `${out.stderr}\n${out.stdout}`.trim() || `exit ${out.exitCode}`;
        }
        return { id: 0, detail };
      });

    if (parentNumber > 0) {
      const childLookup = yield* getId(childNumber);
      if (childLookup.id <= 0) {
        return yield* quarantineAndFail(
          `Failed to resolve database ID for sub-issue ${repo}#${childNumber}: ${childLookup.detail}`,
        );
      }
      const subRes = yield* runGh(
        [
          "api",
          "--method",
          "POST",
          `repos/${owner}/${name}/issues/${parentNumber}/sub_issues`,
          "-F",
          `sub_issue_id=${childLookup.id}`,
        ],
        { allowFailure: true },
      );
      if (subRes.exitCode !== 0) {
        const detail = `${subRes.stderr}\n${subRes.stdout}`.trim();
        if (!isIdempotentLinkError(detail)) {
          return yield* quarantineAndFail(
            `Failed to attach ${repo}#${childNumber} as sub-issue of #${parentNumber}: ${detail || `exit ${subRes.exitCode}`}`,
          );
        }
      }
    }

    for (const blockerNum of blockedByNumbers) {
      if (blockerNum === childNumber) continue;
      const blockerLookup = yield* getId(blockerNum);
      if (blockerLookup.id <= 0) {
        return yield* quarantineAndFail(
          `Failed to resolve blocker database ID for ${repo}#${blockerNum} (blocking #${childNumber}): ${blockerLookup.detail}`,
        );
      }
      const blkRes = yield* runGh(
        [
          "api",
          "--method",
          "POST",
          `repos/${owner}/${name}/issues/${childNumber}/dependencies/blocked_by`,
          "-F",
          `issue_id=${blockerLookup.id}`,
        ],
        { allowFailure: true },
      );
      if (blkRes.exitCode !== 0) {
        const detail = `${blkRes.stderr}\n${blkRes.stdout}`.trim();
        if (!isIdempotentLinkError(detail)) {
          return yield* quarantineAndFail(
            `Failed to wire blocked_by #${blockerNum} on ${repo}#${childNumber}: ${detail || `exit ${blkRes.exitCode}`}`,
          );
        }
      }
    }
  });
}

export function listOpenPrs(
  repo: string,
  limit = 40,
): T3WorkflowTypes.Effect<ReadonlyArray<GhPrSummary>> {
  return Effect.gen(function* () {
    const raw = yield* runGhJson<ReadonlyArray<RawGhPr>>([
      "pr",
      "list",
      "-R",
      repo,
      "--state",
      "open",
      "--limit",
      String(limit),
      "--json",
      PR_JSON_FIELDS,
    ]);
    return raw.map(normalizePr);
  });
}

/**
 * Every file a PR changes, with a renamed file's old path too, or null when they could not be read.
 * From REST, because `gh pr view --json files` stops at 100 files and leaves out old paths.
 */
export function tryListPrFiles(
  repo: string,
  number: number,
): T3WorkflowTypes.Effect<ReadonlyArray<string> | null> {
  return Effect.gen(function* () {
    const res = yield* runGh(
      [
        "api",
        "--paginate",
        `repos/${repo}/pulls/${number}/files?per_page=100`,
        "--jq",
        ".[] | .filename, (.previous_filename // empty)",
      ],
      { allowFailure: true },
    );
    return res.exitCode === 0 ? res.stdout.split("\n").filter(Boolean) : null;
  });
}

/** Run `gh` and parse its JSON; a failed or empty lookup yields null instead of failing the caller. */
function tryGhJson<Raw, T>(
  args: ReadonlyArray<string>,
  normalize: (raw: Raw) => T,
): T3WorkflowTypes.Effect<T | null> {
  return Effect.gen(function* () {
    const res = yield* runGh(args, { allowFailure: true });
    if (res.exitCode !== 0 || !res.stdout.trim()) return null;
    try {
      return normalize(JSON.parse(res.stdout) as Raw);
    } catch {
      return null;
    }
  });
}

function tryViewJson<Raw, T>(
  kind: "pr" | "issue",
  repo: string,
  number: number,
  fields: string,
  normalize: (raw: Raw) => T,
): T3WorkflowTypes.Effect<T | null> {
  return tryGhJson([kind, "view", String(number), "-R", repo, "--json", fields], normalize);
}

export function tryViewPr(repo: string, number: number): T3WorkflowTypes.Effect<GhPrSummary | null> {
  return tryViewJson<RawGhPr, GhPrSummary>("pr", repo, number, PR_JSON_FIELDS, normalizePr);
}

/** Also resolves a PR number; its `url` then has `/pull/`. */
export function tryViewIssueWithComments(
  repo: string,
  number: number,
): T3WorkflowTypes.Effect<GhIssueWithComments | null> {
  return tryViewJson<RawGhIssueWithComments, GhIssueWithComments>(
    "issue",
    repo,
    number,
    ISSUE_WITH_COMMENTS_JSON_FIELDS,
    normalizeIssueWithComments,
  );
}

interface RawRestComment {
  readonly node_id?: string;
  readonly user?: { readonly login?: string } | null;
  readonly body: string;
  readonly created_at: string;
  readonly html_url: string;
  /** Set when the comment is hidden on GitHub. */
  readonly minimized?: unknown;
}

/** One issue comment by the id in its URL, or null when the lookup fails. */
export function tryViewIssueComment(repo: string, commentId: string): T3WorkflowTypes.Effect<GhComment | null> {
  return tryGhJson<RawRestComment, GhComment>(["api", `repos/${repo}/issues/comments/${commentId}`], (raw) => {
    if (typeof raw.body !== "string") throw new Error("not a comment");
    return {
      id: raw.node_id ?? commentId,
      author: raw.user?.login ?? "",
      body: raw.body,
      createdAt: raw.created_at,
      url: raw.html_url,
      isMinimized: Boolean(raw.minimized),
    };
  });
}

export function tryViewIssue(
  repo: string,
  number: number,
): T3WorkflowTypes.Effect<GhIssueSummary | null> {
  return tryViewJson<RawGhIssue, GhIssueSummary>(
    "issue",
    repo,
    number,
    ISSUE_JSON_FIELDS,
    normalizeIssue,
  );
}

export function viewPr(repo: string, number: number): T3WorkflowTypes.Effect<GhPrSummary> {
  return Effect.gen(function* () {
    const raw = yield* runGhJson<RawGhPr>([
      "pr",
      "view",
      String(number),
      "-R",
      repo,
      "--json",
      PR_JSON_FIELDS,
    ]);
    return normalizePr(raw);
  });
}

// These listings back race guards, so they use `gh pr list` without `--search`: the search index lags
// behind merges and closes by seconds to minutes (longer than the races) and is rate-limited per minute.
// The list API orders by creation, newest first, which covers PRs from the current stretch of work.

export function listRecentMergedPrs(
  repo: string,
  limit = 100,
): T3WorkflowTypes.Effect<ReadonlyArray<MergedPrSummary>> {
  return Effect.gen(function* () {
    const raw = yield* runGhJson<
      ReadonlyArray<{
        readonly number: number;
        readonly url: string;
        readonly body?: string | null;
        readonly headRefName?: string | null;
        readonly mergedAt?: string | null;
      }>
    >([
      "pr",
      "list",
      "-R",
      repo,
      "--state",
      "merged",
      "--limit",
      String(limit),
      "--json",
      "number,url,body,headRefName,mergedAt",
    ]);
    return raw
      .map((p) => ({
        number: p.number,
        url: p.url,
        body: p.body ?? "",
        headRefName: p.headRefName ?? "",
        mergedAt: p.mergedAt ?? "",
      }))
      .sort((a, b) => b.mergedAt.localeCompare(a.mergedAt));
  });
}

/**
 * PRs closed without merging, in the list API's order: by creation, newest first (a PR created long
 * ago but closed just now can fall outside `limit`). `gh pr list --state closed` also returns
 * merged PRs, so those are dropped here: a just-merged PR's issue is about to close and must not be
 * handed to a human.
 */
export function listClosedUnmergedPrs(
  repo: string,
  limit: number,
): T3WorkflowTypes.Effect<ReadonlyArray<ClosedPrSummary>> {
  return Effect.gen(function* () {
    const raw = yield* runGhJson<
      ReadonlyArray<{
        readonly number: number;
        readonly url: string;
        readonly body?: string | null;
        readonly headRefName?: string | null;
        readonly author?: { readonly login?: string } | null;
        readonly isCrossRepository?: boolean | null;
        readonly closedAt?: string | null;
        readonly mergedAt?: string | null;
      }>
    >([
      "pr",
      "list",
      "-R",
      repo,
      "--state",
      "closed",
      "--limit",
      String(limit),
      "--json",
      "number,url,body,headRefName,author,isCrossRepository,closedAt,mergedAt",
    ]);
    return raw
      .filter((p) => !p.mergedAt)
      .map((p) => ({
        number: p.number,
        url: p.url,
        body: p.body ?? "",
        headRefName: p.headRefName ?? "",
        author: p.author?.login ?? "",
        isCrossRepository: p.isCrossRepository ?? true,
        closedAt: p.closedAt ?? "",
      }));
  });
}

/**
 * True only when the PR's net diff against its base branch is provably empty
 * (`git diff --quiet` exit 0). Any fetch/diff failure returns false so the normal lifecycle proceeds.
 */
export function isPrDiffEmpty(policy: RepoPolicy, pr: GhPrSummary): T3WorkflowTypes.Effect<boolean> {
  return Effect.gen(function* () {
    const base = pr.baseRefName || policy.defaultBranch;
    const prRef = `refs/remotes/origin/pr-${pr.number}`;
    const fetched = yield* runGit(
      policy.projectPath,
      ["fetch", "origin", base, `+refs/pull/${pr.number}/head:${prRef}`],
      { allowFailure: true },
    );
    if (fetched.exitCode !== 0) return false;
    const diff = yield* runGit(policy.projectPath, ["diff", "--quiet", `origin/${base}...${prRef}`], {
      allowFailure: true,
    });
    return diff.exitCode === 0;
  });
}

/**
 * Best-effort PR state check (`"OPEN"`, `"MERGED"`, `"CLOSED"`, or `""` on transient failure).
 */
export function getPrState(repo: string, number: number): T3WorkflowTypes.Effect<string> {
  return Effect.gen(function* () {
    const res = yield* runGh(
      ["pr", "view", String(number), "-R", repo, "--json", "state", "--jq", ".state"],
      { allowFailure: true },
    );
    return res.exitCode === 0 ? res.stdout.trim().toUpperCase() : "";
  });
}

/**
 * Replaces a PR description with a fix agent's correction, keeping the workflow's run notes when the
 * correction left them out. Yields why the old description stayed, or "" when nothing is left to do.
 */
export function publishPrBodyCorrection(
  policy: RepoPolicy,
  pr: Pick<GhPrSummary, "number" | "body">,
  correction: string,
): T3WorkflowTypes.Effect<string> {
  return Effect.gen(function* () {
    const runNotesHeading = /^### Run notes[ \t]*\r?$/m;
    const runNotesAt = pr.body.search(runNotesHeading);
    const next =
      runNotesAt < 0 || runNotesHeading.test(correction)
        ? correction
        : `${correction.trimEnd()}\n\n${pr.body.slice(runNotesAt)}`;
    if (!closesSameIssues(policy, pr.body, next)) {
      return "the correction adds or drops a closing reference";
    }
    const current = (yield* viewPr(policy.repo, pr.number)).body;
    // A retried step whose earlier attempt already published has nothing left to do.
    if (current === next) return "";
    if (current !== pr.body) return "the description was edited while the fix ran";
    yield* runGh(["pr", "edit", String(pr.number), "-R", policy.repo, "--body", next]);
    return "";
  });
}

/**
 * Squash-merge a PR only if its head is still `headSha`, so a push that lands after review
 * (or while the PR was a draft the dispatcher ignores) is never merged unreviewed.
 */
export function mergePrAtHead(
  repo: string,
  number: number,
  headSha: string,
): T3WorkflowTypes.Effect<void> {
  return Effect.gen(function* () {
    yield* runGh([
      "pr",
      "merge",
      String(number),
      "-R",
      repo,
      "--squash",
      "--match-head-commit",
      headSha,
    ]);
  });
}

export function listPrComments(
  repo: string,
  number: number,
): T3WorkflowTypes.Effect<ReadonlyArray<GhComment>> {
  return Effect.gen(function* () {
    const raw = yield* runGhJson<{ readonly comments?: ReadonlyArray<RawGhComment> }>([
      "pr",
      "view",
      String(number),
      "-R",
      repo,
      "--json",
      "comments",
    ]);
    return normalizeComments(raw.comments);
  });
}

export function findOpenPrForIssue(
  policy: RepoPolicy,
  issueNumber: number,
): T3WorkflowTypes.Effect<GhPrSummary | null> {
  return Effect.gen(function* () {
    const prs = yield* listOpenPrs(policy.repo, 50);
    const match = prs.find((pr) => prHoldsIssue(policy, pr, issueNumber));
    return match ?? null;
  });
}

/** The workflow run and job behind a check's link, or null when it is not an Actions job. */
function parseGitHubActionsJobLink(
  link: string | undefined,
): { readonly runId: string; readonly jobId: string } | null {
  const match = /\/actions\/runs\/(\d+)\/job\/(\d+)\b/.exec(link ?? "");
  return match ? { runId: match[1]!, jobId: match[2]! } : null;
}

export function extractGitHubActionsJobId(link: string | undefined): string | null {
  return parseGitHubActionsJobLink(link)?.jobId ?? null;
}

/**
 * A GitHub Actions job that never got a runner: GitHub gives up after 15 minutes and reports it
 * `cancelled` (or `failure`) with no runner and no steps. Re-running it usually succeeds.
 */
export function isAbandonedActionsJob(job: {
  readonly conclusion: string | null;
  readonly runnerName: string | null;
  readonly stepCount: number;
}): boolean {
  return (
    (job.conclusion === "cancelled" || job.conclusion === "failure") &&
    !job.runnerName &&
    job.stepCount === 0
  );
}

/** Looks up whether a finished job never got a runner. Best effort: a failed lookup says it did. */
function wasActionsJobAbandoned(repo: string, jobId: string): T3WorkflowTypes.Effect<boolean> {
  return Effect.gen(function* () {
    const res = yield* runGh(
      [
        "api",
        `repos/${repo}/actions/jobs/${jobId}`,
        "--jq",
        "{conclusion, runnerName: .runner_name, stepCount: (.steps | length)}",
      ],
      { allowFailure: true },
    );
    if (res.exitCode !== 0) return false;
    try {
      return isAbandonedActionsJob(JSON.parse(res.stdout));
    } catch {
      return false;
    }
  });
}

export interface CheckRerunResult {
  /** Checks still pending on the PR head. */
  readonly pending: number;
  /** Workflow runs whose failed jobs were re-run. */
  readonly rerunRunIds: ReadonlyArray<string>;
  /** Matching runs whose re-run GitHub refused, as it does while the run is still going. */
  readonly refused: number;
}

function rerunMatchingFailedChecks(
  policy: Pick<RepoPolicy, "repo" | "gateCheck">,
  prNumber: number,
  options?: {
    readonly shouldRerunJob?: (jobId: string) => T3WorkflowTypes.Effect<boolean>;
    readonly excludeRunIds?: ReadonlySet<string>;
  },
): T3WorkflowTypes.Effect<CheckRerunResult> {
  return Effect.gen(function* () {
    const { repo } = policy;
    const checks = yield* getHeadChecks(policy, prNumber);
    const pending = checks.filter(isPendingCheck).length;
    const rerunRunIds = new Set<string>();
    const refusedRunIds = new Set<string>();
    for (const check of checks) {
      if (!isFailedCheck(check)) continue;
      const job = parseGitHubActionsJobLink(check.link);
      if (
        !job ||
        options?.excludeRunIds?.has(job.runId) ||
        rerunRunIds.has(job.runId) ||
        refusedRunIds.has(job.runId)
      ) {
        continue;
      }
      if (options?.shouldRerunJob && !(yield* options.shouldRerunJob(job.jobId))) continue;
      const rerun = yield* runGh(["run", "rerun", job.runId, "-R", repo, "--failed"], {
        allowFailure: true,
      });
      (rerun.exitCode === 0 ? rerunRunIds : refusedRunIds).add(job.runId);
    }
    return { pending, rerunRunIds: [...rerunRunIds], refused: refusedRunIds.size };
  });
}

/**
 * Finds checks that block a merge for reasons a wait or a re-run clears: checks still pending, and
 * Actions jobs abandoned without a runner (re-running each such run's failed jobs). Best effort: a
 * failed lookup reports nothing stalled, which leaves the refusal to a human.
 */
export function rerunAbandonedChecks(
  policy: Pick<RepoPolicy, "repo" | "gateCheck">,
  prNumber: number,
): T3WorkflowTypes.Effect<CheckRerunResult> {
  return rerunMatchingFailedChecks(policy, prNumber, {
    shouldRerunJob: (jobId) => wasActionsJobAbandoned(policy.repo, jobId),
  });
}

/**
 * Re-runs failed jobs for every failed or cancelled Actions workflow run on the PR head (`--failed`),
 * deduplicated per run (skipping any run IDs in `excludeRunIds`). Reports `{ pending, rerunRunIds, refused }`
 * so callers can wait and retry when sibling jobs in a run are still in progress.
 */
export function rerunFailedChecks(
  policy: Pick<RepoPolicy, "repo" | "gateCheck">,
  prNumber: number,
  excludeRunIds?: ReadonlySet<string>,
): T3WorkflowTypes.Effect<CheckRerunResult> {
  return rerunMatchingFailedChecks(policy, prNumber, { excludeRunIds });
}

const NON_FAILURE_TEST_LINE = /^\s*(?:PASS|SKIP|IGNORED)\s+\[/;
const DIAGNOSTIC_HEADER_LINE =
  /^\s*error\[[^\]]+\]:|^\s*FAIL(?:\s|:|$)|^\s*(?:thread\s+'.+'\s+(?:\([^)]+\)\s+)?)?panicked at\b|^\s*(?:E\s+|raise\s+)?AssertionError\b|\.\.\.\s+FAILED$/;
const HEADER_TRUNCATION_WINDOW_LINES = 3;

interface TextBudget {
  readonly maxLines: number;
  readonly maxChars: number;
}

function isDiagnosticLine(line: string): boolean {
  return !NON_FAILURE_TEST_LINE.test(line) && DIAGNOSTIC_HEADER_LINE.test(line);
}

function findTailStartWithinBudget(
  lines: ReadonlyArray<string>,
  endIdx: number,
  budget: TextBudget,
): number {
  const minIdx = Math.max(0, endIdx - budget.maxLines);
  let startIdx = endIdx;
  let usedChars = 0;
  for (let i = endIdx - 1; i >= minIdx; i--) {
    const added = (lines[i]?.length ?? 0) + (startIdx < endIdx ? 1 : 0);
    if (usedChars + added > budget.maxChars) break;
    usedChars += added;
    startIdx = i;
  }
  return startIdx;
}

function takeTailWithinBudget(
  lines: ReadonlyArray<string>,
  endIdx: number,
  budget: TextBudget,
): string {
  if (budget.maxChars <= 0 || budget.maxLines <= 0 || endIdx <= 0) return "";
  const startIdx = findTailStartWithinBudget(lines, endIdx, budget);
  if (startIdx < endIdx) return lines.slice(startIdx, endIdx).join("\n");
  const lastLine = lines[endIdx - 1] ?? "";
  return lastLine.length > budget.maxChars
    ? lastLine.slice(lastLine.length - budget.maxChars)
    : lastLine;
}

interface DiagnosticBlock {
  readonly lines: ReadonlyArray<string>;
  readonly chars: number;
  readonly endIdx: number;
  readonly stoppedByBudget: boolean;
  readonly truncatedFirstLine: boolean;
}

interface CollectDiagnosticBlockOptions {
  readonly lines: ReadonlyArray<string>;
  readonly start: number;
  readonly scanEndIdx: number;
  readonly budget: TextBudget;
  readonly breakBeforeLaterHeader: boolean;
}

function collectDiagnosticBlock(options: CollectDiagnosticBlockOptions): DiagnosticBlock {
  const { lines, start, scanEndIdx, budget, breakBeforeLaterHeader } = options;
  const blockLines: string[] = [];
  let blockChars = 0;
  let i = start;
  let stoppedByBudget = false;
  let truncatedFirstLine = false;
  for (; i < scanEndIdx; i++) {
    const line = lines[i] ?? "";
    if (i > start && NON_FAILURE_TEST_LINE.test(line)) break;
    if (blockLines.length >= budget.maxLines) {
      stoppedByBudget = true;
      break;
    }
    if (
      breakBeforeLaterHeader &&
      i > start &&
      isDiagnosticLine(line) &&
      blockLines.length >= budget.maxLines - HEADER_TRUNCATION_WINDOW_LINES
    ) {
      break;
    }
    const added = line.length + (blockLines.length > 0 ? 1 : 0);
    if (blockChars + added > budget.maxChars) {
      stoppedByBudget = true;
      if (blockLines.length === 0) {
        blockLines.push(line.slice(0, budget.maxChars));
        blockChars = blockLines[0]?.length ?? 0;
        truncatedFirstLine = true;
        i++;
      }
      break;
    }
    blockLines.push(line);
    blockChars += added;
  }
  return {
    lines: blockLines,
    chars: blockChars,
    endIdx: i,
    stoppedByBudget,
    truncatedFirstLine,
  };
}

export function extractFailedJobLogExcerpt(
  rawLog: string,
  maxLines = 35,
  maxChars = 2500,
): string {
  const cleanedLines = rawLog
    .replace(/\r\n/g, "\n")
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .split("\n")
    .map((line) => {
      const parts = line.split("\t");
      const content = parts.length >= 3 ? parts.slice(2).join("\t") : line;
      return content.replace(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z\s*/, "");
    })
    .filter((line) => line.trim().length > 0);

  if (cleanedLines.length === 0) return "";

  let endIdx = cleanedLines.length;
  for (let i = cleanedLines.length - 1; i >= 0; i--) {
    if (cleanedLines[i]?.includes("##[error]")) {
      endIdx = i + 1;
      break;
    }
  }
  if (endIdx === cleanedLines.length) {
    const postCleanupIdx = cleanedLines.findIndex((line) => line.startsWith("Post job cleanup."));
    if (postCleanupIdx > 0) endIdx = postCleanupIdx;
  }

  const tailStartIdx = Math.max(0, endIdx - maxLines);
  const tailText = cleanedLines.slice(tailStartIdx, endIdx).join("\n");
  const defaultTail = tailText.length > maxChars ? tailText.slice(tailText.length - maxChars) : tailText;

  const separator = "\n...\n";
  if (maxLines < 3 || maxChars <= separator.length + 2) return defaultTail;

  const earlierEndIdx = Math.min(
    findTailStartWithinBudget(cleanedLines, endIdx, { maxLines, maxChars }),
    endIdx - 1,
  );
  let hasEarlierDiagnostic = false;
  for (let i = 0; i < earlierEndIdx; i++) {
    if (isDiagnosticLine(cleanedLines[i] ?? "")) {
      hasEarlierDiagnostic = true;
      break;
    }
  }
  if (!hasEarlierDiagnostic) return defaultTail;

  const matchIndices: number[] = [];
  for (let i = 0; i < endIdx - 1; i++) {
    if (isDiagnosticLine(cleanedLines[i] ?? "")) matchIndices.push(i);
  }

  const diagMaxChars = Math.floor((maxChars - separator.length) * 0.6);
  const diagMaxLines = Math.max(1, Math.min(maxLines - 2, Math.floor(maxLines * 0.55)));
  const maxBlocks = 3;
  const blocks: string[] = [];
  let usedDiagLines = 0;
  let usedDiagChars = 0;
  let cursor = 0;
  let lastBlockTruncated = false;

  for (const start of matchIndices) {
    if (start < cursor) continue;
    const isContiguous = blocks.length > 0 && start === cursor && !lastBlockTruncated;
    const nextBlockCount = isContiguous ? blocks.length : blocks.length + 1;
    if (nextBlockCount > maxBlocks) continue;

    const sepLines = blocks.length === 0 || isContiguous ? 0 : 1;
    const sepChars = blocks.length === 0 ? 0 : isContiguous ? 1 : separator.length;

    if (blocks.length > 0) {
      if (!lastBlockTruncated) {
        const noSepTailStart = findTailStartWithinBudget(cleanedLines, endIdx, {
          maxLines: maxLines - usedDiagLines,
          maxChars: maxChars - usedDiagChars - 1,
        });
        if (cursor >= noSepTailStart) break;
      }
      if (!isContiguous) {
        const tailStartWithSep = findTailStartWithinBudget(cleanedLines, endIdx, {
          maxLines: maxLines - usedDiagLines - 1,
          maxChars: maxChars - usedDiagChars - separator.length,
        });
        if (start >= tailStartWithSep) break;
      }
    }

    const remainingChars = diagMaxChars - usedDiagChars - sepChars;
    const remainingLines = diagMaxLines - usedDiagLines - sepLines;
    if (remainingChars <= 0 || remainingLines <= 0) break;

    const fullBlock = collectDiagnosticBlock({
      lines: cleanedLines,
      start,
      scanEndIdx: endIdx - 1,
      budget: { maxLines: remainingLines, maxChars: remainingChars },
      breakBeforeLaterHeader: false,
    });

    let chosenBlock = fullBlock;
    const canReserve =
      nextBlockCount < maxBlocks &&
      remainingLines >= 3 &&
      remainingChars > separator.length + 1;
    if (canReserve) {
      const reservedBudget: TextBudget = {
        maxLines: Math.max(
          1,
          Math.min(remainingLines - 2, Math.max(6, Math.floor(remainingLines / 2))),
        ),
        maxChars: Math.max(
          1,
          Math.min(remainingChars - separator.length - 1, Math.floor(remainingChars / 2)),
        ),
      };
      const alreadyFitsReserved =
        fullBlock.lines.length <= reservedBudget.maxLines &&
        fullBlock.chars <= reservedBudget.maxChars;
      if (!alreadyFitsReserved) {
        const reservedBlock = collectDiagnosticBlock({
          lines: cleanedLines,
          start,
          scanEndIdx: endIdx - 1,
          budget: reservedBudget,
          breakBeforeLaterHeader: true,
        });
        const hasUncoveredInternalMatch =
          !fullBlock.stoppedByBudget &&
          matchIndices.some(
            (idx) =>
              idx > start &&
              idx < fullBlock.endIdx &&
              (idx > reservedBlock.endIdx ||
                (idx === reservedBlock.endIdx && reservedBlock.truncatedFirstLine)),
          );
        const fullLeavesRoomForLater =
          remainingLines - fullBlock.lines.length - 1 >= 3 &&
          remainingChars - fullBlock.chars - separator.length >=
            Math.max(separator.length + 2, Math.floor(remainingChars / 4));
        const canReservePastFullBlock =
          !hasUncoveredInternalMatch ||
          (nextBlockCount < maxBlocks - 1 && !fullLeavesRoomForLater);
        if (canReservePastFullBlock) {
          const noSepTailStartAfterFull = findTailStartWithinBudget(cleanedLines, endIdx, {
            maxLines: maxLines - (usedDiagLines + sepLines + fullBlock.lines.length),
            maxChars: maxChars - (usedDiagChars + sepChars + fullBlock.chars) - 1,
          });
          const tailStartAfterFull =
            !fullBlock.truncatedFirstLine && fullBlock.endIdx >= noSepTailStartAfterFull
              ? noSepTailStartAfterFull
              : findTailStartWithinBudget(cleanedLines, endIdx, {
                  maxLines: maxLines - (usedDiagLines + sepLines + fullBlock.lines.length) - 1,
                  maxChars: maxChars - (usedDiagChars + sepChars + fullBlock.chars) - separator.length,
                });
          const shouldReserveForLaterMatch = matchIndices.some(
            (idx) =>
              idx > start &&
              idx < tailStartAfterFull &&
              (idx >= fullBlock.endIdx ||
                (fullBlock.stoppedByBudget &&
                  fullBlock.endIdx - idx <= HEADER_TRUNCATION_WINDOW_LINES &&
                  (reservedBlock.endIdx < idx || reservedBlock.truncatedFirstLine))),
          );
          if (shouldReserveForLaterMatch) chosenBlock = reservedBlock;
        }
      }
    }

    if (chosenBlock.lines.length === 0) continue;
    const blockText = chosenBlock.lines.join("\n");
    if (isContiguous) {
      blocks[blocks.length - 1] = `${blocks[blocks.length - 1]}\n${blockText}`;
    } else {
      blocks.push(blockText);
    }
    usedDiagLines += sepLines + chosenBlock.lines.length;
    usedDiagChars += sepChars + chosenBlock.chars;
    cursor = chosenBlock.endIdx;
    lastBlockTruncated = chosenBlock.truncatedFirstLine;
  }

  const diagText = blocks.join(separator);
  const noSepTailStart = findTailStartWithinBudget(cleanedLines, endIdx, {
    maxLines: maxLines - usedDiagLines,
    maxChars: maxChars - diagText.length - 1,
  });
  if (!lastBlockTruncated && cursor >= noSepTailStart) {
    return cursor < endIdx
      ? `${diagText}\n${cleanedLines.slice(cursor, endIdx).join("\n")}`
      : diagText;
  }
  const tailBudget: TextBudget = {
    maxLines: Math.max(1, maxLines - usedDiagLines - 1),
    maxChars: maxChars - diagText.length - separator.length,
  };
  const tailSnippet = takeTailWithinBudget(cleanedLines, endIdx, tailBudget);
  return `${diagText}${separator}${tailSnippet}`;
}

/** One check run from `gh pr checks --json name,state,bucket,link`. */
export interface ReviewCiCheck {
  readonly name: string;
  readonly state: string;
  readonly bucket?: string;
  readonly link?: string;
}

/** How long past its completion time a job may stay unfinished before it counts as stuck. */
const STUCK_JOB_LIMIT_MS = 5 * 60_000;

interface CheckRunState {
  readonly status?: string;
  readonly conclusion?: string | null;
  readonly completed_at?: string | null;
  readonly head_sha?: string;
}

function tryGetCheckRun(repo: string, jobId: string): T3WorkflowTypes.Effect<CheckRunState | null> {
  // An Actions job and its check run share one id.
  return tryGhJson(["api", `repos/${repo}/check-runs/${jobId}`], (raw: CheckRunState) => raw);
}

function isStuckCheckRun(run: CheckRunState | null): run is CheckRunState & {
  readonly head_sha: string;
  readonly conclusion: string;
} {
  if (!run?.head_sha || run.status === "completed" || !run.conclusion) return false;
  // A missing completion time parses as NaN, which is never past the limit.
  return Date.now() - Date.parse(run.completed_at ?? "") >= STUCK_JOB_LIMIT_MS;
}

function checksInRun(
  checks: ReadonlyArray<ReviewCiCheck>,
  runId: string,
): ReadonlyArray<ReviewCiCheck> {
  return checks.filter((c) => parseGitHubActionsJobLink(c.link)?.runId === runId);
}

/** Whether at least one check named `gateCheck` is present and every one of them passed. */
function hasPassingGate(
  checks: ReadonlyArray<ReviewCiCheck>,
  gateCheck: string,
): boolean {
  const gates = checks.filter((c) => c.name === gateCheck);
  return gates.length > 0 && gates.every((gate) => gate.bucket === "pass");
}

/** Whether any Actions workflow run in `checks` has a passing `gateCheck` (with no non-passing duplicate in that run). */
export function hasPassingGateInRun(
  checks: ReadonlyArray<ReviewCiCheck>,
  gateCheck: string,
): boolean {
  const runIds = new Set<string>();
  for (const check of checks) {
    if (check.name !== gateCheck) continue;
    const runId = parseGitHubActionsJobLink(check.link)?.runId;
    if (runId) runIds.add(runId);
  }
  for (const runId of runIds) {
    if (hasPassingGate(checksInRun(checks, runId), gateCheck)) return true;
  }
  return false;
}

/** Whether `gateCheck` passed in `runId` and may waive `check` (never the gate check itself). */
function isWaivedByPassingGateInRun(
  gateCheck: string | undefined,
  checks: ReadonlyArray<ReviewCiCheck>,
  check: ReviewCiCheck,
  runId: string,
): boolean {
  if (!gateCheck || check.name === gateCheck) return false;
  return hasPassingGate(checksInRun(checks, runId), gateCheck);
}

/**
 * Applies the repo's `gateCheck`:
 * - jobs that never got a runner are skipped once the gate of their workflow run passed, and
 *   pending while that run may still register or finish it (staying failed when the gate ended any
 *   other way, or their run completed without one);
 * - stuck pending jobs with conclusion `success` are treated as passed once the gate of their
 *   workflow run passed (never rewriting the gate check itself).
 */
function applyGateCheck(
  policy: Pick<RepoPolicy, "repo" | "gateCheck">,
  checks: ReadonlyArray<ReviewCiCheck>,
): T3WorkflowTypes.Effect<ReadonlyArray<ReviewCiCheck>> {
  return Effect.gen(function* () {
    if (!policy.gateCheck) return checks;
    const runStatuses = new Map<string, string>();
    const result: ReviewCiCheck[] = [];
    for (const check of checks) {
      const job = parseGitHubActionsJobLink(check.link);
      const pending = isPendingCheck(check);
      if (!job || (!isFailedCheck(check) && !pending)) {
        result.push(check);
        continue;
      }
      if (pending) {
        if (isWaivedByPassingGateInRun(policy.gateCheck, checks, check, job.runId)) {
          const run = yield* tryGetCheckRun(policy.repo, job.jobId);
          if (isStuckCheckRun(run) && run.conclusion === "success") {
            result.push({ ...check, state: "SUCCESS", bucket: "pass" });
            continue;
          }
        }
        result.push(check);
        continue;
      }
      const inRun = checksInRun(checks, job.runId);
      const gate = inRun.find((c) => c.name === policy.gateCheck);
      if (
        check === gate ||
        (gate && gate.bucket !== "pass" && !isPendingCheck(gate)) ||
        !(yield* wasActionsJobAbandoned(policy.repo, job.jobId))
      ) {
        result.push(check);
        continue;
      }
      if (gate?.bucket === "pass") {
        result.push({ ...check, state: "SKIPPED (no runner available)", bucket: "skipping" });
        continue;
      }
      // The gate job registers only after the jobs it needs have finished. A run that completed
      // without one, such as a workflow that defines no gate, never will.
      if (!gate && !inRun.some(isPendingCheck)) {
        let status = runStatuses.get(job.runId);
        if (status === undefined) {
          // A failed lookup leaves the status empty, so the next read asks again.
          const res = yield* runGh(
            ["api", `repos/${policy.repo}/actions/runs/${job.runId}`, "--jq", ".status"],
            { allowFailure: true },
          );
          status = res.exitCode === 0 ? res.stdout.trim() : "";
          runStatuses.set(job.runId, status);
        }
        if (status === "completed") {
          result.push(check);
          continue;
        }
      }
      result.push({ ...check, state: "PENDING", bucket: "pending" });
    }
    return result;
  });
}

/**
 * Every check run on the PR's current head (`gh pr checks`), with the repo's `gateCheck` applied. Best
 * effort: a failed or unparseable lookup yields no checks rather than blocking the review.
 */
export function getHeadChecks(
  policy: Pick<RepoPolicy, "repo" | "gateCheck">,
  prNumber: number,
): T3WorkflowTypes.Effect<ReadonlyArray<ReviewCiCheck>> {
  return Effect.gen(function* () {
    const { repo } = policy;
    const res = yield* runGh(
      ["pr", "checks", String(prNumber), "-R", repo, "--json", "name,state,bucket,link"],
      { allowFailure: true },
    );
    if (res.exitCode !== 0 || !res.stdout.trim()) return [];
    try {
      const parsed = JSON.parse(res.stdout) as ReadonlyArray<ReviewCiCheck>;
      if (!Array.isArray(parsed)) return [];
      const checks = parsed.filter((c) => typeof c?.name === "string" && typeof c.state === "string");
      return yield* applyGateCheck(policy, checks);
    } catch {
      return [];
    }
  });
}

const PENDING_CHECK_STATES = new Set([
  "QUEUED",
  "IN_PROGRESS",
  "PENDING",
  "WAITING",
  "REQUESTED",
  "EXPECTED",
]);

/** Whether a check has not reached a terminal state (queued, running, or waiting to start). */
export function isPendingCheck(check: ReviewCiCheck): boolean {
  if (check.bucket !== undefined && check.bucket !== "") return check.bucket === "pending";
  return PENDING_CHECK_STATES.has(check.state.toUpperCase());
}

/** How long a queued job may go without a runner; one that is free usually takes it within seconds. */
const RUNNER_WAIT_LIMIT_MS = 5 * 60_000;

/**
 * Whether an Actions job behind one of `checks` has been queued without a runner for about 5 minutes.
 * GitHub dates a re-run job from its re-run. Best effort: a failed lookup counts as no such job.
 */
export function hasJobWithoutRunner(
  repo: string,
  checks: ReadonlyArray<ReviewCiCheck>,
): T3WorkflowTypes.Effect<boolean> {
  return Effect.gen(function* () {
    for (const check of checks) {
      const jobId = extractGitHubActionsJobId(check.link);
      if (!jobId || check.state.toUpperCase() !== "QUEUED") continue;
      const res = yield* runGh(["api", `repos/${repo}/actions/jobs/${jobId}`], { allowFailure: true });
      if (res.exitCode !== 0) continue;
      try {
        const job = JSON.parse(res.stdout) as {
          readonly status?: string;
          readonly runner_name?: string | null;
          readonly created_at?: string;
        };
        const queuedMs = Date.now() - Date.parse(job.created_at ?? "");
        if (job.status === "queued" && !job.runner_name && queuedMs >= RUNNER_WAIT_LIMIT_MS) return true;
      } catch {
        continue;
      }
    }
    return false;
  });
}

/**
 * The Actions jobs behind `checks` that GitHub has left unfinished for about 5 minutes after they got a
 * conclusion and a completion time, each with the head it ran on. Excludes a stuck job with conclusion
 * `success` when `gateCheck` passed in the same workflow run. Best effort: a failed lookup finds none.
 */
export function findStuckJobs(
  repo: string,
  checks: ReadonlyArray<ReviewCiCheck>,
  gateCheck?: string,
): T3WorkflowTypes.Effect<ReadonlyArray<{ readonly jobId: string; readonly headSha: string }>> {
  return Effect.gen(function* () {
    const stuck: Array<{ jobId: string; headSha: string }> = [];
    for (const check of checks) {
      const job = parseGitHubActionsJobLink(check.link);
      if (!job || !isPendingCheck(check)) continue;
      const run = yield* tryGetCheckRun(repo, job.jobId);
      if (!isStuckCheckRun(run)) continue;
      if (
        run.conclusion === "success" &&
        isWaivedByPassingGateInRun(gateCheck, checks, check, job.runId)
      ) {
        continue;
      }
      stuck.push({ jobId: job.jobId, headSha: run.head_sha });
    }
    return stuck;
  });
}

/** Re-runs one Actions job. False when GitHub refuses, as it does while the job's run is still going. */
export function rerunActionsJob(repo: string, jobId: string): T3WorkflowTypes.Effect<boolean> {
  return Effect.gen(function* () {
    const res = yield* runGh(["run", "rerun", "--job", jobId, "-R", repo], { allowFailure: true });
    return res.exitCode === 0;
  });
}

/** Whether a check ended in a state that blocks merging: it failed or was cancelled. */
export function isFailedCheck(check: ReviewCiCheck): boolean {
  return check.bucket === "fail" || check.bucket === "cancel";
}

/** Names of the failed or cancelled checks, once each. */
export function failedCheckNames(checks: ReadonlyArray<ReviewCiCheck>): ReadonlyArray<string> {
  return [...new Set(checks.filter(isFailedCheck).map((check) => check.name))];
}

function uncoveredFailures(
  failed: ReadonlyArray<string>,
  overridden: ReadonlyArray<string>,
): ReadonlyArray<string> {
  return failed.filter((name) => !overridden.includes(name));
}

export interface MergeBlocker {
  readonly kind: "failing" | "pending" | "unreadable" | "stale_base";
  /** Check names, or for `stale_base` the files the base gained. */
  readonly names: ReadonlyArray<string>;
}

/**
 * Why a head must not be merged on these checks, or null when it may. The workflows' account bypasses
 * repo rulesets, so GitHub does not enforce this. `getHeadChecks` returns [] when its lookup fails,
 * so an empty list blocks too. `overridden` names the checks an operator chose to merge over (including
 * a missing `gateCheck`).
 */
export function findMergeBlocker(
  checks: ReadonlyArray<ReviewCiCheck>,
  overridden: ReadonlyArray<string> = [],
  gateCheck?: string,
): MergeBlocker | null {
  if (checks.length === 0) return { kind: "unreadable", names: [] };
  const failed = uncoveredFailures(failedCheckNames(checks), overridden);
  if (failed.length > 0) return { kind: "failing", names: failed };
  const pending = checks.filter(isPendingCheck).map((check) => check.name);
  if (pending.length > 0) return { kind: "pending", names: pending };
  if (
    gateCheck &&
    !overridden.includes(gateCheck) &&
    !checks.some((check) => check.name === gateCheck)
  ) {
    return { kind: "pending", names: [gateCheck] };
  }
  return null;
}

/**
 * Where a PR head's checks stand before review or merge:
 * - `failing`: a check failed or was cancelled (route to the CI fix, even while others still run);
 * - `pending`: a check is still queued or running, so CI results cannot be relied on yet;
 * - `registering`: no check has registered on a new head (or `gateCheck` has not appeared yet on a
 *   non-empty check list unless overridden), and `registrationOpen` says to keep waiting for it;
 *   once that window closes a repo with no CI counts as `settled`, while a missing `gateCheck` stays
 *   `pending`;
 * - `settled`: every registered check reached a terminal state (and any configured `gateCheck` is
 *   present or overridden, unless the check lookup returned empty).
 */
export type HeadChecksAssessment = "failing" | "pending" | "registering" | "settled";

export function assessHeadChecks(
  standing: "passing" | "failing" | "pending" | "none",
  checks: ReadonlyArray<ReviewCiCheck>,
  registrationOpen: boolean,
  overridden: ReadonlyArray<string> = [],
  gateCheck?: string,
): HeadChecksAssessment {
  const failed = failedCheckNames(checks);
  // A failing standing with no failed check listed cannot be covered by an override.
  if (uncoveredFailures(failed, overridden).length > 0 || (standing === "failing" && failed.length === 0)) {
    return "failing";
  }
  if (standing === "pending" || checks.some(isPendingCheck)) return "pending";
  if (standing === "none" && checks.length === 0 && registrationOpen) return "registering";
  if (
    gateCheck &&
    checks.length > 0 &&
    !overridden.includes(gateCheck) &&
    !checks.some((check) => check.name === gateCheck)
  ) {
    return registrationOpen ? "registering" : "pending";
  }
  return "settled";
}

export function getFailedChecksSummary(
  policy: Pick<RepoPolicy, "repo" | "gateCheck">,
  prNumber: number,
): T3WorkflowTypes.Effect<string> {
  return Effect.gen(function* () {
    const { repo } = policy;
    const res = yield* runGh(
      ["pr", "checks", String(prNumber), "-R", repo, "--json", "name,state,bucket,link"],
      { allowFailure: true },
    );
    if (res.exitCode !== 0 || !res.stdout.trim()) {
      return res.stderr.trim() || "Unable to fetch PR checks details.";
    }
    try {
      const checks = yield* applyGateCheck(
        policy,
        JSON.parse(res.stdout) as ReadonlyArray<ReviewCiCheck>,
      );
      const failed = checks.filter(
        (c) => isFailedCheck(c) || c.state === "FAILURE" || c.state === "ERROR",
      );
      if (failed.length === 0) return "No failing checks reported.";

      const summaryLines = failed.map(
        (c) => `- ${c.name}: ${c.state}${c.link ? ` (${c.link})` : ""}`,
      );

      // Prefer concrete failed jobs over umbrella gate checks when attaching log excerpts.
      const gateNames = ["ci gate", policy.gateCheck?.toLowerCase()];
      const concrete = failed.filter((c) => !gateNames.includes(c.name.toLowerCase()));
      const toInspect = (concrete.length > 0 ? concrete : failed).slice(0, 3);
      const excerpts: string[] = [];

      for (const check of toInspect) {
        const jobId = extractGitHubActionsJobId(check.link);
        if (!jobId) continue;
        // `gh run view` refuses a finished job's log while any other job in its run is still going;
        // the jobs API serves it as soon as the job ends.
        const apiArgs = [
          "api",
          "--allow-escape-sequences",
          `repos/${repo}/actions/jobs/${jobId}/logs`,
        ];
        const logOptions = { allowFailure: true, timeoutMs: 20_000 };
        let logRes = yield* runGh(
          ["run", "view", "--repo", repo, "--job", jobId, "--log-failed"],
          logOptions,
        );
        if (logRes.exitCode !== 0 || !logRes.stdout.trim()) {
          logRes = yield* runGh(apiArgs, logOptions);
        }
        const excerpt = logRes.exitCode === 0 ? extractFailedJobLogExcerpt(logRes.stdout) : "";
        const fetchCommand = `gh ${apiArgs.join(" ")}`;
        const body = excerpt
          ? `Full log: \`${fetchCommand}\`\n\`\`\`\n${excerpt}\n\`\`\``
          : `Log unavailable. Fetch it with \`${fetchCommand}\`.`;
        excerpts.push(`#### ${check.name} (job ${jobId})\n${body}`);
      }

      if (excerpts.length === 0) return summaryLines.join("\n");
      return `${summaryLines.join("\n")}\n\n### Failed Job Log Excerpts\n${excerpts.join("\n\n")}`;
    } catch {
      return res.stdout.trim().slice(0, 2000);
    }
  });
}

export function checkPrePublishGuards(
  policy: RepoPolicy,
  branch: string,
): T3WorkflowTypes.Effect<PrePublishCheckResult> {
  return Effect.gen(function* () {
    const baseRef = `origin/${policy.defaultBranch}`;
    yield* runGit(policy.projectPath, ["fetch", "origin", policy.defaultBranch], {
      allowFailure: true,
    });

    if (!branch || branch === policy.defaultBranch || branch === "main" || branch === "master") {
      return {
        ok: false,
        reason: `Refusing to publish protected/default branch '${branch}'.`,
        commitsAhead: 0,
        changedFiles: [],
        protectedFiles: [],
        hasConflictMarkers: false,
      };
    }

    const revCheck = yield* runGit(policy.projectPath, ["rev-parse", "--verify", branch], {
      allowFailure: true,
    });
    if (revCheck.exitCode !== 0) {
      return {
        ok: false,
        reason: `Local branch '${branch}' does not exist.`,
        commitsAhead: 0,
        changedFiles: [],
        protectedFiles: [],
        hasConflictMarkers: false,
      };
    }

    const aheadRes = yield* runGit(policy.projectPath, [
      "rev-list",
      "--count",
      `${baseRef}..${branch}`,
    ]);
    const commitsAhead = Number(aheadRes.stdout.trim()) || 0;
    if (commitsAhead === 0) {
      return {
        ok: false,
        reason: `Branch '${branch}' has 0 commits ahead of ${baseRef}.`,
        commitsAhead: 0,
        changedFiles: [],
        protectedFiles: [],
        hasConflictMarkers: false,
      };
    }

    const filesRes = yield* runGit(policy.projectPath, [
      "diff",
      "--name-only",
      `${baseRef}...${branch}`,
    ]);
    const changedFiles = filesRes.stdout
      .split("\n")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

    const diffRes = yield* runGit(policy.projectPath, ["diff", `${baseRef}...${branch}`]);
    const hasConflictMarkers = scanConflictMarkers(diffRes.stdout);
    const protectedFiles = findElevatedPaths(changedFiles, policy);

    if (hasConflictMarkers) {
      return {
        ok: false,
        reason: `Leftover merge conflict markers detected in diff for '${branch}'.`,
        commitsAhead,
        changedFiles,
        protectedFiles,
        hasConflictMarkers: true,
      };
    }

    if (changedFiles.length > 0) {
      const sizesRes = yield* runGit(
        policy.projectPath,
        ["ls-tree", "-r", "-l", branch, "--", ...changedFiles],
        { allowFailure: true },
      );
      const fileSizes =
        sizesRes.exitCode === 0
          ? parseGitLsTreeSizes(sizesRes.stdout)
          : changedFiles.map((filePath) => ({ path: filePath, bytes: 0 }));
      const blockedArtifacts = findBlockedPublishArtifacts(fileSizes);
      if (blockedArtifacts.length > 0) {
        return {
          ok: false,
          reason: `Refusing to publish blocked artifacts on '${branch}': ${blockedArtifacts.join(", ")}`,
          commitsAhead,
          changedFiles,
          protectedFiles,
          hasConflictMarkers: false,
        };
      }
    }

    return {
      ok: true,
      reason: "ok",
      commitsAhead,
      changedFiles,
      protectedFiles,
      hasConflictMarkers: false,
    };
  });
}

/** Whether `sha` is already on `origin/<branch>` (fetched afresh). Unknown commits are not. */
export function isCommitOnRemoteBranch(
  policy: Pick<RepoPolicy, "projectPath">,
  branch: string,
  sha: string,
): T3WorkflowTypes.Effect<boolean> {
  return Effect.gen(function* () {
    if (!sha.trim()) return false;
    yield* runGit(
      policy.projectPath,
      ["fetch", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`],
      { allowFailure: true },
    );
    const res = yield* runGit(
      policy.projectPath,
      ["merge-base", "--is-ancestor", sha, `refs/remotes/origin/${branch}`],
      { allowFailure: true },
    );
    return res.exitCode === 0;
  });
}

/** Attempts at reading an issue's database id before wiring a relation fails. */
const ISSUE_ID_LOOKUP_ATTEMPTS = 3;

/** A `gh` failure's message: stderr, else stdout, else the exit code, so it is never empty. */
function ghFailureDetail(res: { readonly stderr: string; readonly stdout: string; readonly exitCode: number }): string {
  return res.stderr.trim() || res.stdout.trim() || `exit ${res.exitCode}`;
}

/** Waits `ms` inside a step, as a pause between attempts. */
function delay(ms: number): T3WorkflowTypes.Effect<void> {
  return Effect.tryPromise(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));
}

export function waitForChecksRegistration(ms = 20_000): T3WorkflowTypes.Effect<void> {
  return Effect.tryPromise(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));
}

/**
 * Whether local `branch` rewrote history it once had at `sha`: it no longer contains `sha`, but its
 * reflog shows it was there before a rebase or amend. A branch that still contains `sha` needs no
 * force, and a fix from a stale worktree that never had `sha` must not replace it.
 */
function branchRewroteFrom(
  projectPath: string,
  branch: string,
  sha: string,
): T3WorkflowTypes.Effect<boolean> {
  return Effect.gen(function* () {
    const ancestor = yield* runGit(projectPath, ["merge-base", "--is-ancestor", sha, branch], {
      allowFailure: true,
    });
    if (ancestor.exitCode === 0) return false;
    const reflog = yield* runGit(projectPath, ["reflog", "show", "--format=%H", `refs/heads/${branch}`], {
      allowFailure: true,
    });
    return reflog.exitCode === 0 && reflog.stdout.split("\n").some((line) => line.trim() === sha);
  });
}

export function pushAndCreatePr(
  policy: RepoPolicy,
  input: {
    readonly branch: string;
    readonly title: string;
    readonly body: string;
    readonly existingPrNumber?: number;
    readonly targetBranch?: string;
    /**
     * PR head the fix started from. On workflow-owned branches the push may replace history
     * (an agent that rebased or amended), but only while the remote still points here.
     */
    readonly expectedRemoteSha?: string;
    /** Runs once the exact pushed SHA is resolved and validated, right before `git push`. */
    readonly onBeforePush?: (headSha: string) => T3WorkflowTypes.Effect<void>;
    /** Runs when `git push` exits non-zero, before failing the effect. */
    readonly onPushFailed?: (headSha: string) => T3WorkflowTypes.Effect<void>;
  },
): T3WorkflowTypes.Effect<{ readonly number: number; readonly url: string; readonly headSha: string }> {
  return Effect.gen(function* () {
    const shaRes = yield* runGit(policy.projectPath, ["rev-parse", input.branch]);
    const headSha = shaRes.stdout.trim();

    if (input.existingPrNumber) {
      const prBefore = yield* viewPr(policy.repo, input.existingPrNumber);
      const remoteBranch = input.targetBranch || prBefore.headRefName;
      if (!remoteBranch || remoteBranch === policy.defaultBranch) {
        return yield* Effect.fail(
          new Error(`Refusing to push PR #${input.existingPrNumber} to protected branch '${remoteBranch}'`),
        );
      }
      const remoteRef = `refs/heads/${remoteBranch}`;
      const remoteHead = yield* runGit(policy.projectPath, ["ls-remote", "origin", remoteRef], {
        allowFailure: true,
      });
      const remoteSha = remoteHead.exitCode === 0 ? (remoteHead.stdout.split(/\s+/)[0] ?? "") : "";
      if (input.onBeforePush) {
        yield* input.onBeforePush(headSha);
      }
      // A retried step whose earlier attempt already pushed has nothing left to do.
      if (remoteSha !== headSha) {
        // Always push local worktree branch explicitly to the PR's head branch (T3 worktrees often use `t3/*` local names).
        // A fast-forward needs no lease and lands on any newer head it builds on. Replacing history is
        // allowed only on the workflow's own same-repo branches, and only while the remote is still
        // the head the fix rewrote.
        const lease =
          input.expectedRemoteSha &&
          !prBefore.isCrossRepository &&
          isWorkflowOwnedBranch(remoteBranch) &&
          (yield* branchRewroteFrom(policy.projectPath, input.branch, input.expectedRemoteSha))
            ? [`--force-with-lease=${remoteRef}:${input.expectedRemoteSha}`]
            : [];
        const pushArgs = ["push", ...lease, "origin", `${input.branch}:${remoteRef}`];
        const pushRes = yield* runGit(policy.projectPath, pushArgs, { allowFailure: true });
        if (pushRes.exitCode !== 0) {
          if (input.onPushFailed) {
            yield* input.onPushFailed(headSha);
          }
          return yield* Effect.fail(
            new Error(
              `git ${pushArgs.join(" ")} failed (exit ${pushRes.exitCode}): ${pushRes.stderr.trim() || pushRes.stdout.trim() || pushRes.signal || pushRes.spawnErrorCode || "unknown error"}`,
            ),
          );
        }
      }
      // `prBefore` already validated number and URL; fall back to it on a transient post-push
      // GitHub read error so the caller still updates `pr-active-sha` immediately after pushing.
      const pr = (yield* tryViewPr(policy.repo, input.existingPrNumber)) ?? prBefore;
      return { number: pr.number, url: pr.url, headSha };
    }

    yield* runGit(policy.projectPath, ["push", "-u", "origin", input.branch]);

    // Check if a PR already exists for this branch (idempotent on step retry).
    const existingRes = yield* runGh(
      [
        "pr",
        "list",
        "-R",
        policy.repo,
        "--head",
        input.branch,
        "--state",
        "open",
        "--json",
        "number,url",
      ],
      { allowFailure: true },
    );
    if (existingRes.exitCode === 0 && existingRes.stdout.trim()) {
      const list = JSON.parse(existingRes.stdout) as ReadonlyArray<{
        readonly number: number;
        readonly url: string;
      }>;
      if (list[0]) {
        return { number: list[0].number, url: list[0].url, headSha };
      }
    }

    const createRes = yield* runGh([
      "pr",
      "create",
      "-R",
      policy.repo,
      "--base",
      policy.defaultBranch,
      "--head",
      input.branch,
      "--title",
      input.title,
      "--body",
      input.body,
    ]);
    const url = createRes.stdout.trim().split("\n").pop()?.trim() ?? "";
    const match = /\/pull\/(\d+)$/.exec(url);
    const number = match ? Number(match[1]) : 0;
    return { number, url, headSha };
  });
}

function fetchPrRefs(
  policy: RepoPolicy,
  pr: Pick<GhPrSummary, "number" | "baseRefName" | "headRefOid">,
): T3WorkflowTypes.Effect<{
  readonly baseRef: string;
  readonly prRef: string;
  readonly fetchedHeadSha: string;
}> {
  return Effect.gen(function* () {
    const baseBranch = pr.baseRefName || policy.defaultBranch;
    const baseRef = `origin/${baseBranch}`;
    const prRef = `refs/remotes/origin/pr-${pr.number}`;

    yield* runGit(policy.projectPath, [
      "fetch",
      "origin",
      `+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`,
      `+refs/pull/${pr.number}/head:${prRef}`,
    ]);

    const headRes = yield* runGit(policy.projectPath, [
      "rev-parse",
      "--verify",
      `${prRef}^{commit}`,
    ]);
    return {
      baseRef,
      prRef,
      fetchedHeadSha: headRes.stdout.trim(),
    };
  });
}

/** Whether a release writes this file whatever its content: changesets and changelogs. */
function isReleaseNoteFile(filePath: string): boolean {
  return filePath.startsWith(".changeset/") || path.posix.basename(filePath) === "CHANGELOG.md";
}

/** Files that carry a package's own version next to content that matters to CI. */
const VERSIONED_FILES: ReadonlyArray<string> = ["package.json", "bun.lock"];

/** Whether a `git diff -U0` of one file changes nothing but `"version": "..."` lines. */
function isVersionBumpDiff(fileDiff: string): boolean {
  const firstHunk = fileDiff.search(/^@@ /m);
  if (firstHunk === -1) return false;
  const changed = fileDiff.slice(firstHunk).split("\n").filter((line) => /^[+-]/.test(line));
  return changed.length > 0 && changed.every((line) => /^[+-]\s*"version":\s*"[^"]*",?\s*$/.test(line));
}

/**
 * Files the PR's base changed since `headSha` last took it in, leaving out what a release commit
 * writes. Checks on `headSha` may never have seen them. GitHub does not say which base commit a
 * pull request's checks merged with, so this counts from the merge base, the newest base commit they
 * are certain to have included: it can report a commit they did see, never miss one they did not.
 */
export function findUntestedBaseFiles(
  policy: RepoPolicy,
  pr: Pick<GhPrSummary, "number" | "baseRefName" | "headRefOid">,
  headSha: string,
): T3WorkflowTypes.Effect<ReadonlyArray<string>> {
  return Effect.gen(function* () {
    const { baseRef } = yield* fetchPrRefs(policy, pr);
    const mergeBase = (yield* runGit(policy.projectPath, ["merge-base", baseRef, headSha])).stdout.trim();
    const changed = yield* runGit(policy.projectPath, [
      "diff",
      "--name-only",
      "--no-renames",
      "-z",
      mergeBase,
      baseRef,
    ]);
    const untested: string[] = [];
    for (const filePath of changed.stdout.split("\0").filter(Boolean)) {
      if (isReleaseNoteFile(filePath)) continue;
      if (VERSIONED_FILES.includes(path.posix.basename(filePath))) {
        const fileDiff = yield* runGit(policy.projectPath, [
          "diff",
          "-U0",
          "--no-color",
          "--no-ext-diff",
          mergeBase,
          baseRef,
          "--",
          filePath,
        ]);
        if (isVersionBumpDiff(fileDiff.stdout)) continue;
      }
      untested.push(filePath);
    }
    return untested;
  });
}

const HEAD_CHANGE_ATTEMPTS = 10;
const HEAD_CHANGE_INTERVAL_MS = 3_000;

/** The PR's head once it is no longer `oldHeadSha`. GitHub can show a branch update late. */
export function waitForNewPrHead(
  repo: string,
  number: number,
  oldHeadSha: string,
): T3WorkflowTypes.Effect<string> {
  return Effect.gen(function* () {
    for (let attempt = 1; ; attempt++) {
      const { headRefOid } = yield* viewPr(repo, number);
      if (headRefOid !== oldHeadSha) return headRefOid;
      if (attempt >= HEAD_CHANGE_ATTEMPTS) {
        return yield* Effect.fail(new Error(`PR #${number} still has head ${oldHeadSha.slice(0, 8)}`));
      }
      yield* delay(HEAD_CHANGE_INTERVAL_MS);
    }
  });
}

/**
 * Whether `headSha` is `reviewedSha` with the base merged in and nothing else: git makes the same
 * merge of the two on its own, without a conflict. A commit on top, or an edit inside the merge, is not.
 */
export function isCleanBaseMerge(
  policy: RepoPolicy,
  pr: Pick<GhPrSummary, "number" | "baseRefName" | "headRefOid">,
  reviewedSha: string,
  headSha: string,
): T3WorkflowTypes.Effect<boolean> {
  return Effect.gen(function* () {
    const { baseRef } = yield* fetchPrRefs(policy, pr);
    const git = (...args: string[]) => runGit(policy.projectPath, args, { allowFailure: true });
    const [, ...parents] = (yield* git("rev-list", "--parents", "-n", "1", headSha)).stdout.trim().split(" ");
    const [first, base] = parents;
    if (parents.length !== 2 || first !== reviewedSha || !base) return false;
    if ((yield* git("merge-base", "--is-ancestor", base, baseRef)).exitCode !== 0) return false;
    const merged = yield* git("merge-tree", "--write-tree", first, base);
    const actual = yield* git("rev-parse", "--verify", `${headSha}^{tree}`);
    return merged.exitCode === 0 && actual.exitCode === 0 && merged.stdout.trim() === actual.stdout.trim();
  });
}

const CARGO_LOCK = "Cargo.lock";

/** A `[[package]]` entry exactly as Cargo writes it, up to the next entry's header. */
const CARGO_LOCK_PACKAGE =
  /^name = "([^"\\\n]+)"\nversion = "([^"\\\n]+)"\n(?:source = "([^"\\\n]+)"\n)?(?:checksum = "([^"\\\n]+)"\n)?(?:dependencies = \[\n(?: "[^"\\\n]+",\n)*\]\n)?\n*$/;

/**
 * The packages of a Cargo.lock, each as its name, version, source and checksum. Undefined when the
 * file holds anything else, such as a conflict marker, a `[metadata]` table or an unused patch.
 */
function parseCargoLockPackages(lockfile: string): ReadonlySet<string> | undefined {
  const [header = "", ...entries] = lockfile.split(/^\[\[package\]\]\n/m);
  if (!header.split("\n").every((line) => /^(?:#.*|version = \d+)?$/.test(line))) return undefined;
  const packages = new Set<string>();
  for (const entry of entries) {
    const fields = CARGO_LOCK_PACKAGE.exec(entry);
    if (!fields) return undefined;
    packages.add(JSON.stringify(fields.slice(1, 5)));
  }
  return packages;
}

/**
 * Whether a merged Cargo.lock holds only packages that one of the merge's parents had, and all of the
 * base's. Takes the text of each lockfile, empty for a parent without one. A lockfile it cannot read
 * counts as no.
 */
export function cargoLockComesFromParents(merged: string, branch: string, base: string): boolean {
  const mergedPackages = parseCargoLockPackages(merged);
  const branchPackages = parseCargoLockPackages(branch);
  const basePackages = parseCargoLockPackages(base);
  if (!mergedPackages || !branchPackages || !basePackages) return false;
  return (
    [...mergedPackages].every((pkg) => branchPackages.has(pkg) || basePackages.has(pkg)) &&
    [...basePackages].every((pkg) => mergedPackages.has(pkg))
  );
}

/**
 * The tree git makes of a merge on its own, or undefined when anything but Cargo.lock conflicts. Reads
 * `git merge-tree --write-tree -z --name-only`: the tree, the conflicted files, an empty field, then
 * messages of `<path count> <paths...> <type> <text>`. Some conflicts are only in the messages, and a
 * resolution can equal the tree git left, so comparing trees does not show every conflict.
 */
function autoMergedTree(merge: ExecResult): string | undefined {
  const fields = merge.stdout.split("\0");
  const tree = fields[0]?.trim();
  if (!tree) return undefined;
  if (merge.exitCode === 0) return tree;
  if (merge.exitCode !== 1) return undefined;
  const filesEnd = fields.indexOf("", 1);
  if (filesEnd <= 1 || fields.slice(1, filesEnd).some((file) => file !== CARGO_LOCK)) return undefined;
  for (let at = filesEnd + 1; at < fields.length - 1; ) {
    const type = at + 1 + Number(fields[at]);
    if (!Number.isInteger(type) || type >= fields.length) return undefined;
    const onlyCargoLock = fields.slice(at + 1, type).every((file) => file === CARGO_LOCK);
    if (fields[type] !== "Auto-merging" && !onlyCargoLock) return undefined;
    at = type + 2;
  }
  return tree;
}

/**
 * Whether the PR only took in its base since `passed.headSha`: every commit on the first-parent chain
 * from there to `headSha` merges a base commit, just as git merges the two on its own, except that
 * Cargo.lock may differ. `cargoLockComesFromParents` must hold for every merge, a clean one too. False
 * when one of the merges had a review of its own (`latestReviewSha`): that review stands, not the pass.
 */
export function onlyMergedBaseSince(
  policy: RepoPolicy,
  pr: Pick<GhPrSummary, "number" | "baseRefName" | "headRefOid">,
  passed: { readonly headSha: string; readonly latestReviewSha?: string },
  headSha: string,
): T3WorkflowTypes.Effect<boolean> {
  return Effect.gen(function* () {
    const { baseRef } = yield* fetchPrRefs(policy, pr);
    const git = (...args: string[]) => runGit(policy.projectPath, args);
    const tryGit = (...args: string[]) => runGit(policy.projectPath, args, { allowFailure: true });
    // A head that was force-pushed away can be gone.
    const chain = yield* tryGit("rev-list", "--first-parent", "--parents", `${passed.headSha}..${headSha}`);
    const commits = chain.stdout.split("\n").filter(Boolean);
    if (chain.exitCode !== 0 || commits.length === 0) return false;

    const readCargoLock = (commit: string) =>
      Effect.gen(function* () {
        const listed = yield* git("ls-tree", commit, "--", CARGO_LOCK);
        return listed.stdout === "" ? "" : (yield* git("cat-file", "blob", `${commit}:${CARGO_LOCK}`)).stdout;
      });

    let expected = headSha;
    for (const line of commits) {
      const [commit, branch, base, ...others] = line.split(" ");
      if (commit !== expected || !branch || !base || others.length > 0) return false;
      if (commit === passed.latestReviewSha) return false;
      if ((yield* tryGit("merge-base", "--is-ancestor", base, baseRef)).exitCode !== 0) return false;
      const tree = autoMergedTree(yield* tryGit("merge-tree", "--write-tree", "-z", "--name-only", branch, base));
      if (!tree) return false;
      // The checkout's `.gitmodules` can otherwise hide a changed submodule.
      const edited = yield* git(
        "diff-tree",
        "-r",
        "-z",
        "--name-only",
        "--no-renames",
        "--ignore-submodules=none",
        tree,
        commit,
      );
      if (edited.stdout.split("\0").some((file) => file !== "" && file !== CARGO_LOCK)) return false;
      const lockfiles = [];
      for (const side of [commit, branch, base]) lockfiles.push(yield* readCargoLock(side));
      const [merged = "", ofBranch = "", ofBase = ""] = lockfiles;
      if (!cargoLockComesFromParents(merged, ofBranch, ofBase)) return false;
      expected = branch;
    }
    return expected === passed.headSha;
  });
}

export function inspectPrDiff(
  policy: RepoPolicy,
  pr: GhPrSummary,
): T3WorkflowTypes.Effect<DiffInspection> {
  return Effect.gen(function* () {
    const { baseRef, prRef, fetchedHeadSha } = yield* fetchPrRefs(policy, pr);
    const headSha = fetchedHeadSha || pr.headRefOid;

    const filesRes = yield* runGit(policy.projectPath, [
      "diff",
      "--name-only",
      `${baseRef}...${prRef}`,
    ]);
    const changedFiles = filesRes.stdout
      .split("\n")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

    const diffRes = yield* runGit(policy.projectPath, ["diff", `${baseRef}...${prRef}`]);
    const protectedFiles = findElevatedPaths(changedFiles, policy);

    const renovateExempt =
      protectedFiles.length > 0 &&
      policy.renovateUsesExemption &&
      isRenovateBot(pr.author) &&
      isRenovateUsesOnlyDiff(changedFiles, diffRes.stdout);

    // The hard floor judges each changed workflow's whole file, read at the PR head and at the
    // base tip (the squash merge combines both sides).
    const deletedRes = yield* runGit(policy.projectPath, [
      "diff",
      "--name-only",
      "--diff-filter=D",
      `${baseRef}...${prRef}`,
    ]);
    const deletedFiles = new Set(
      deletedRes.stdout
        .split("\n")
        .map((s) => s.trim())
        .filter((s) => s.length > 0),
    );
    const workflowFiles: ChangedWorkflowFile[] = [];
    for (const filePath of changedFiles.filter(isPrivilegedCiFile)) {
      const onBase = yield* runGit(policy.projectPath, ["show", `${baseRef}:${filePath}`], {
        allowFailure: true,
      });
      const baseContent = onBase.exitCode === 0 ? onBase.stdout : null;
      if (deletedFiles.has(filePath)) {
        workflowFiles.push({ path: filePath, content: null, deleted: true, baseContent });
        continue;
      }
      const shown = yield* runGit(policy.projectPath, ["show", `${prRef}:${filePath}`], {
        allowFailure: true,
      });
      workflowFiles.push({
        path: filePath,
        content: shown.exitCode === 0 ? shown.stdout : null,
        deleted: false,
        baseContent,
      });
    }
    const hardFloorReasons = findMergeHardFloorReasons({
      changedFiles,
      unifiedDiff: diffRes.stdout,
      workflowFiles,
      renovatePinBumpEligible:
        policy.renovateUsesExemption && isRenovateBot(pr.author) && pr.isCrossRepository === false,
    });

    // Compute a stable verbatim patch-id for carry-review across pure base merges/rebases.
    const patchRes = yield* runGit(
      policy.projectPath,
      ["diff", "--no-color", "--binary", `${baseRef}...${prRef}`],
      { allowFailure: true },
    );
    let patchId = "";
    if (patchRes.exitCode === 0 && patchRes.stdout.length > 0) {
      // Normalize hunk line numbers (`@@ -a,b +c,d @@`) so pure base-branch shifts produce identical digests.
      const normalizedPatch = patchRes.stdout
        .split("\n")
        .filter((line) => !line.startsWith("index ") && !line.startsWith("@@ "))
        .join("\n");
      patchId = createHash("sha256").update(normalizedPatch).digest("hex");
    }

    return {
      headSha,
      patchId,
      changedFiles,
      protectedFiles,
      renovateExempt,
      hardFloorReasons,
    };
  });
}

export function resolveReviewWorktreesRoot(t3HomeOverride?: string): string {
  const raw = (t3HomeOverride ?? process.env.T3CODE_HOME ?? "").trim();
  const home = process.env.HOME || os.homedir();
  let t3Home: string;
  if (raw === "") {
    t3Home = path.join(home, ".t3");
  } else if (raw === "~") {
    t3Home = home;
  } else if (raw.startsWith("~/") || raw.startsWith("~\\")) {
    t3Home = path.join(home, raw.slice(2));
  } else {
    t3Home = path.resolve(raw);
  }
  return path.join(t3Home, "worktrees");
}

function reviewWorktreeRunToken(runId: string): string {
  return createHash("sha256").update(runId).digest("hex").slice(0, 12);
}

/** Holds a spec too long for a planning thread's first message. */
export function planSpecFileFor(projectPath: string, issueNumber: number, runId: string): string {
  const name = `plan-spec-${issueNumber}-${reviewWorktreeRunToken(runId)}.md`;
  return path.join(resolveReviewWorktreesRoot(), path.basename(path.resolve(projectPath)), name);
}

/** Sibling of a review worktree that holds base-branch copies of the review rubric. */
export function baseRubricDirFor(worktreePath: string): string {
  return `${path.resolve(worktreePath)}-base-rubric`;
}

/** Sibling of a review worktree that holds the linked issues' parent specs, one file each. */
export function parentSpecDirFor(worktreePath: string): string {
  return `${path.resolve(worktreePath)}-parent-specs`;
}

/** Sibling of a review worktree that holds the PR's spec: its description and linked issue text. */
export function reviewSpecFileFor(worktreePath: string): string {
  return `${path.resolve(worktreePath)}-spec.md`;
}

/** Sibling of a review worktree that holds the defects recorded for the PR, with their bodies. */
export function recordedIssuesFileFor(worktreePath: string): string {
  return `${path.resolve(worktreePath)}-recorded-issues.md`;
}

/**
 * Copies the review rubric (code-review skill, repo standards docs and `reviewRubricPaths`,
 * review-diff script) from the base branch into `rubricDir`, so a PR cannot rewrite the rules it
 * is graded against or plant a script the reviewer runs. Also lists the base branch's
 * `reviewIndexPaths` files in `INDEX.txt`, for sub-agents that cannot list directories.
 */
function materializeBaseRubric(
  policy: RepoPolicy,
  baseRef: string,
  rubricDir: string,
): T3WorkflowTypes.Effect<Pick<ReviewWorktree, "baseRubricFiles" | "baseRubricIndex">> {
  return Effect.gen(function* () {
    const expanded = yield* listTreePaths(policy.projectPath, baseRef, [
      `${reviewSkillDir(policy)}/`,
      ...(policy.reviewRubricPaths ?? []),
    ]);
    const candidates = new Set([...expanded, ...REVIEW_RUBRIC_DOCS, REVIEW_DIFF_SCRIPT]);

    yield* Effect.sync(() => {
      fs.rmSync(rubricDir, { recursive: true, force: true });
      fs.mkdirSync(rubricDir, { recursive: true });
    });
    const copied: string[] = [];
    for (const repoPath of candidates) {
      const target = path.resolve(rubricDir, repoPath);
      if (!target.startsWith(`${rubricDir}${path.sep}`)) continue;
      const shown = yield* runGit(policy.projectPath, ["show", `${baseRef}:${repoPath}`], {
        allowFailure: true,
      });
      if (shown.exitCode !== 0) continue;
      yield* Effect.sync(() => {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, shown.stdout);
      });
      copied.push(repoPath);
    }

    const indexed = yield* listTreePaths(policy.projectPath, baseRef, reviewIndexPaths(policy));
    if (indexed.length === 0) return { baseRubricFiles: copied };
    const index = path.join(rubricDir, "INDEX.txt");
    yield* Effect.sync(() => {
      fs.writeFileSync(index, `${indexed.join("\n")}\n`);
    });
    return { baseRubricFiles: copied, baseRubricIndex: index };
  });
}

/** Files of `ref`, limited to `paths` when given (an empty list matches nothing). */
function listTreePaths(
  cwd: string,
  ref: string,
  paths?: ReadonlyArray<string>,
): T3WorkflowTypes.Effect<ReadonlyArray<string>> {
  return Effect.gen(function* () {
    // Without this guard an empty list would list the whole tree.
    if (paths && paths.length === 0) return [];
    const res = yield* runGit(cwd, ["ls-tree", "-r", "--name-only", "-z", ref, "--", ...(paths ?? [])]);
    return res.stdout.split("\0").filter((s) => s.length > 0);
  });
}

/**
 * Agent harnesses auto-load project instructions, settings, hooks, and skills from the session's
 * checkout before reading the brief. In the review worktree those come from the PR under review,
 * so reset each of them to its base-branch version (or remove it when base has none). The
 * reviewer still sees the PR's versions through `git diff` and `git show HEAD:<path>`.
 */
function resetHarnessAutoloadFiles(
  policy: RepoPolicy,
  worktreePath: string,
  baseRef: string,
): T3WorkflowTypes.Effect<void> {
  return Effect.gen(function* () {
    const autoload = (paths: ReadonlyArray<string>) =>
      paths.filter((p) => isHarnessAutoloadPath(p, policy));
    const onHead = autoload(yield* listTreePaths(worktreePath, "HEAD"));
    const onBase = autoload(yield* listTreePaths(worktreePath, baseRef));
    const root = path.resolve(worktreePath);
    yield* Effect.sync(() => {
      for (const repoPath of onHead) {
        const target = path.resolve(root, repoPath);
        if (target.startsWith(`${root}${path.sep}`)) fs.rmSync(target, { force: true });
      }
    });
    const chunkSize = 200;
    for (let i = 0; i < onBase.length; i += chunkSize) {
      yield* runGit(worktreePath, [
        "--literal-pathspecs",
        "checkout",
        baseRef,
        "--",
        ...onBase.slice(i, i + chunkSize),
      ]);
    }
  });
}

export function cleanupReviewWorktree(
  policy: Pick<RepoPolicy, "projectPath">,
  worktreePath: string,
): T3WorkflowTypes.Effect<void> {
  return Effect.gen(function* () {
    if (!worktreePath || !path.isAbsolute(worktreePath)) return;
    const resolvedTarget = path.resolve(worktreePath);
    const resolvedProject = path.resolve(policy.projectPath);
    if (resolvedTarget === resolvedProject || path.dirname(resolvedTarget) === resolvedTarget) {
      return;
    }

    yield* runGit(
      policy.projectPath,
      ["worktree", "remove", "--force", resolvedTarget],
      { allowFailure: true },
    );
    yield* Effect.sync(() => {
      fs.rmSync(resolvedTarget, { recursive: true, force: true });
      fs.rmSync(baseRubricDirFor(resolvedTarget), { recursive: true, force: true });
      fs.rmSync(parentSpecDirFor(resolvedTarget), { recursive: true, force: true });
      fs.rmSync(recordedIssuesFileFor(resolvedTarget), { force: true });
      fs.rmSync(reviewSpecFileFor(resolvedTarget), { force: true });
    });
    yield* runGit(policy.projectPath, ["worktree", "prune"], { allowFailure: true });
  });
}

export function cleanupRunReviewWorktrees(
  policy: Pick<RepoPolicy, "projectPath">,
  prNumber: number,
  runId: string,
  worktreesRoot?: string,
): T3WorkflowTypes.Effect<void> {
  return Effect.gen(function* () {
    const root = path.resolve(worktreesRoot ?? resolveReviewWorktreesRoot());
    const repoWorktreesDir = path.join(root, path.basename(path.resolve(policy.projectPath)));
    const prefix = `review-pr-${prNumber}-${reviewWorktreeRunToken(runId)}-r`;

    const entries = yield* Effect.sync(() => {
      try {
        return fs.readdirSync(repoWorktreesDir);
      } catch {
        return [] as string[];
      }
    });

    for (const entry of entries) {
      if (entry.startsWith(prefix)) {
        yield* cleanupReviewWorktree(policy, path.join(repoWorktreesDir, entry));
      }
    }
  });
}

export function prepareReviewWorktree(
  policy: RepoPolicy,
  pr: Pick<GhPrSummary, "number" | "baseRefName" | "headRefOid">,
  options: {
    readonly runId: string;
    readonly round: number;
    readonly expectedHeadSha?: string;
    readonly worktreesRoot?: string;
  },
): T3WorkflowTypes.Effect<ReviewWorktree> {
  return Effect.gen(function* () {
    const { baseRef, fetchedHeadSha } = yield* fetchPrRefs(policy, pr);

    let targetHeadSha = fetchedHeadSha;
    const expected = options.expectedHeadSha?.trim();
    if (expected && expected !== fetchedHeadSha) {
      let verifyExpected = yield* runGit(
        policy.projectPath,
        ["rev-parse", "--verify", "--quiet", `${expected}^{commit}`],
        { allowFailure: true },
      );
      if (verifyExpected.exitCode !== 0) {
        yield* runGit(policy.projectPath, ["fetch", "origin", expected], { allowFailure: true });
        verifyExpected = yield* runGit(
          policy.projectPath,
          ["rev-parse", "--verify", "--quiet", `${expected}^{commit}`],
          { allowFailure: true },
        );
      }
      if (verifyExpected.exitCode !== 0 || !verifyExpected.stdout.trim()) {
        // The review is recorded (and the merge pinned) under the expected head, so reviewing
        // any other commit in its place would approve code nobody reviewed.
        return yield* Effect.fail(
          new Error(
            `Expected PR head ${expected.slice(0, 12)} is not available (PR head is now ${fetchedHeadSha.slice(0, 12)}); not reviewing a different commit`,
          ),
        );
      }
      targetHeadSha = verifyExpected.stdout.trim();
    }

    const root = path.resolve(options.worktreesRoot ?? resolveReviewWorktreesRoot());
    const repoWorktreesDir = path.join(root, path.basename(path.resolve(policy.projectPath)));
    const worktreePath = path.join(
      repoWorktreesDir,
      `review-pr-${pr.number}-${reviewWorktreeRunToken(options.runId)}-r${options.round}`,
    );

    yield* Effect.sync(() => {
      fs.mkdirSync(repoWorktreesDir, { recursive: true });
    });

    const alreadyExists = yield* Effect.sync(() => fs.existsSync(worktreePath));
    if (alreadyExists) {
      yield* cleanupReviewWorktree(policy, worktreePath);
    } else {
      yield* runGit(policy.projectPath, ["worktree", "prune"], { allowFailure: true });
    }

    yield* runGit(policy.projectPath, [
      "worktree",
      "add",
      "--detach",
      worktreePath,
      targetHeadSha,
    ]);

    yield* resetHarnessAutoloadFiles(policy, worktreePath, baseRef);

    const baseRubricDir = baseRubricDirFor(worktreePath);
    const rubric = yield* materializeBaseRubric(policy, baseRef, baseRubricDir);

    return {
      worktreePath,
      headSha: targetHeadSha,
      baseRubricDir,
      ...rubric,
    };
  });
}

export function clearWorkingLabel(repo: string, issueNumber: number): T3WorkflowTypes.Effect<void> {
  return Effect.gen(function* () {
    yield* editIssueLabels(repo, issueNumber, { remove: [WORKFLOW_LABELS.agentWorking] });
  });
}

export interface MilestoneGateIndex {
  /** GitHub milestone titles in the repo (any state). */
  readonly milestones: ReadonlyArray<string>;
  /** Issues titled `M<n> accepted…`, the milestone gates. */
  readonly gates: ReadonlyArray<{
    readonly number: number;
    readonly title: string;
    readonly state: string;
  }>;
}

/**
 * Loads the repo's milestones and its `M<n> accepted` gate issues for `to-tickets` milestone
 * gating. Fails (rather than returning an empty index) so a GitHub error never creates tickets
 * without their gates.
 */
export function loadMilestoneGateIndex(repo: string): T3WorkflowTypes.Effect<MilestoneGateIndex> {
  return Effect.gen(function* () {
    const attempt = yield* loadMilestoneGateIndexAttempt(repo);
    if (!attempt.ok) return yield* Effect.fail(new Error(attempt.error));
    return attempt.value;
  });
}

/** Like `loadMilestoneGateIndex`, but yields `null` on a GitHub error instead of failing. */
export function tryLoadMilestoneGateIndex(
  repo: string,
): T3WorkflowTypes.Effect<MilestoneGateIndex | null> {
  return Effect.gen(function* () {
    const attempt = yield* loadMilestoneGateIndexAttempt(repo);
    return attempt.ok ? attempt.value : null;
  });
}

function loadMilestoneGateIndexAttempt(
  repo: string,
): T3WorkflowTypes.Effect<
  { readonly ok: true; readonly value: MilestoneGateIndex } | { readonly ok: false; readonly error: string }
> {
  return Effect.gen(function* () {
    const ms = yield* runGh(
      ["api", `repos/${repo}/milestones?state=all&per_page=100`, "--jq", "[.[].title]"],
      { allowFailure: true },
    );
    if (ms.exitCode !== 0) {
      return { ok: false, error: `Failed to list milestones in ${repo}: ${ghFailureDetail(ms)}` } as const;
    }
    const gatesRes = yield* runGh(
      [
        "issue",
        "list",
        "-R",
        repo,
        "--state",
        "all",
        "--search",
        "accepted in:title",
        "--limit",
        "200",
        "--json",
        "number,title,state",
      ],
      { allowFailure: true },
    );
    if (gatesRes.exitCode !== 0) {
      return {
        ok: false,
        error: `Failed to list milestone gates in ${repo}: ${ghFailureDetail(gatesRes)}`,
      } as const;
    }
    let milestones: ReadonlyArray<string>;
    let issues: ReadonlyArray<{ number: number; title: string; state: string }>;
    try {
      milestones = JSON.parse(ms.stdout || "[]") as ReadonlyArray<string>;
      issues = JSON.parse(gatesRes.stdout || "[]") as ReadonlyArray<{
        number: number;
        title: string;
        state: string;
      }>;
    } catch (error) {
      return {
        ok: false,
        error: `Failed to parse milestones or gates in ${repo}: ${error instanceof Error ? error.message : String(error)}`,
      } as const;
    }
    return {
      ok: true,
      value: {
        milestones,
        gates: issues.filter((i) => isMilestoneGateTitle(i.title)),
      },
    } as const;
  });
}
