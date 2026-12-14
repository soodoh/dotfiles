import {
  findProtectedPaths,
  isRenovateBot,
  isRenovateUsesOnlyDiff,
  type RepoPolicy,
  WORKFLOW_LABELS,
} from "./config.ts";
import { runGh, runGhJson, runGit } from "./exec.ts";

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
}

export interface GhPrSummary {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly url: string;
  readonly state: string;
  readonly isDraft: boolean;
  readonly author: string;
  readonly isCrossRepository?: boolean;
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
}

export interface PrePublishCheckResult {
  readonly ok: boolean;
  readonly reason: string;
  readonly commitsAhead: number;
  readonly changedFiles: ReadonlyArray<string>;
  readonly protectedFiles: ReadonlyArray<string>;
  readonly hasConflictMarkers: boolean;
}

export interface DiffInspection {
  readonly headSha: string;
  readonly patchId: string;
  readonly changedFiles: ReadonlyArray<string>;
  readonly protectedFiles: ReadonlyArray<string>;
  readonly renovateExempt: boolean;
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

export function extractClosingIssueNumbers(text: string): ReadonlyArray<number> {
  const found = new Set<number>();
  const pattern = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)\b/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const num = Number(match[1]);
    if (Number.isInteger(num) && num > 0) found.add(num);
  }
  return [...found];
}

export interface MergedPrSummary {
  readonly number: number;
  readonly url: string;
  readonly body: string;
  readonly mergedAt: string;
}

/**
 * Most recently merged PR (other than `selfNumber`) whose body closes any of `issueNumbers`.
 * Used to attribute an empty-diff PR to the PR that already delivered its work.
 */
export function findSupersedingMergedPr(
  candidates: ReadonlyArray<MergedPrSummary>,
  issueNumbers: ReadonlyArray<number>,
  selfNumber: number,
): MergedPrSummary | null {
  if (issueNumbers.length === 0) return null;
  const wanted = new Set(issueNumbers);
  let best: MergedPrSummary | null = null;
  for (const candidate of candidates) {
    if (candidate.number === selfNumber) continue;
    if (!extractClosingIssueNumbers(candidate.body).some((n) => wanted.has(n))) continue;
    if (best === null || candidate.mergedAt > best.mergedAt) best = candidate;
  }
  return best;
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
      "number,title,body,url,state,author,labels,updatedAt,createdAt",
    ];
    if (label) args.push("--label", label);
    const raw = yield* runGhJson<ReadonlyArray<RawGhIssue>>(args);
    return raw.map(normalizeIssue);
  });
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
      "number,title,body,url,state,author,labels,updatedAt,createdAt",
    ];
    if (label) args.push("--label", label);
    const raw = yield* runGhJson<ReadonlyArray<RawGhIssue>>(args);
    return raw.map(normalizeIssue);
  });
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
      "number,title,body,url,state,author,labels,updatedAt,createdAt",
    ]);
    return normalizeIssue(raw);
  });
}

export function listIssueComments(
  repo: string,
  number: number,
): T3WorkflowTypes.Effect<ReadonlyArray<GhComment>> {
  return Effect.gen(function* () {
    const raw = yield* runGhJson<{
      readonly comments?: ReadonlyArray<{
        readonly id: string;
        readonly author?: { readonly login?: string } | null;
        readonly body?: string;
        readonly createdAt: string;
        readonly url: string;
      }>;
    }>(["issue", "view", String(number), "-R", repo, "--json", "comments"]);
    return (raw.comments ?? []).map((c) => ({
      id: c.id,
      author: c.author?.login ?? "",
      body: c.body ?? "",
      createdAt: c.createdAt,
      url: c.url,
    }));
  });
}

export function editIssueLabels(
  repo: string,
  number: number,
  options: {
    readonly add?: ReadonlyArray<string>;
    readonly remove?: ReadonlyArray<string>;
  },
): T3WorkflowTypes.Effect<void> {
  return Effect.gen(function* () {
    const toRemove = [...new Set(options.remove ?? [])].filter((l) => l.length > 0);
    const toAdd = [...new Set(options.add ?? [])].filter((l) => l.length > 0);

    // Removals are best-effort and isolated from additions so a missing removed label never blocks adds.
    if (toRemove.length > 0) {
      const removeArgs = ["issue", "edit", String(number), "-R", repo];
      for (const label of toRemove) removeArgs.push("--remove-label", label);
      yield* runGh(removeArgs, { allowFailure: true });
    }

    if (toAdd.length > 0) {
      const addArgs = ["issue", "edit", String(number), "-R", repo];
      for (const label of toAdd) addArgs.push("--add-label", label);
      const first = yield* runGh(addArgs, { allowFailure: true });
      if (first.exitCode !== 0) {
        const detail = `${first.stderr}\n${first.stdout}`;
        if (/not found/i.test(detail)) {
          for (const label of toAdd) {
            yield* runGh(
              ["label", "create", label, "-R", repo, "--color", "5319E7", "--force"],
              { allowFailure: true },
            );
          }
          yield* runGh(addArgs);
        } else {
          return yield* Effect.fail(
            new Error(`Failed to add labels [${toAdd.join(", ")}] to ${repo}#${number}: ${detail.trim()}`),
          );
        }
      }
    }
  });
}

export function commentOnIssue(
  repo: string,
  number: number,
  body: string,
): T3WorkflowTypes.Effect<void> {
  return Effect.gen(function* () {
    yield* runGh(["issue", "comment", String(number), "-R", repo, "--body", body]);
  });
}

export function closeIssue(
  repo: string,
  number: number,
  reason: "completed" | "not planned",
  comment?: string,
): T3WorkflowTypes.Effect<void> {
  return Effect.gen(function* () {
    const args = ["issue", "close", String(number), "-R", repo, "--reason", reason];
    if (comment) args.push("--comment", comment);
    yield* runGh(args, { allowFailure: true });
  });
}

export function createIssue(
  repo: string,
  input: {
    readonly title: string;
    readonly body: string;
    readonly labels?: ReadonlyArray<string>;
  },
): T3WorkflowTypes.Effect<{ readonly number: number; readonly url: string }> {
  return Effect.gen(function* () {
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
    for (const label of input.labels ?? []) {
      args.push("--label", label);
    }
    const res = yield* runGh(args);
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

/**
 * Queries both open `blockedBy` dependencies and `subIssuesSummary.total` in one GraphQL call.
 * Fails open to `{ openBlockers: [], subIssueCount: 0 }` if the API does not expose them.
 */
export function getIssueRelations(
  repo: string,
  number: number,
): T3WorkflowTypes.Effect<IssueRelations> {
  return Effect.gen(function* () {
    const [owner, name] = repo.split("/");
    if (!owner || !name) return { openBlockers: [], subIssueCount: 0 };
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
    if (res.exitCode !== 0 || !res.stdout.trim()) return { openBlockers: [], subIssueCount: 0 };
    try {
      const parsed = JSON.parse(res.stdout) as {
        readonly data?: {
          readonly repository?: {
            readonly issue?: {
              readonly blockedBy?: {
                readonly nodes?: ReadonlyArray<{ readonly number: number; readonly state: string }>;
              };
              readonly subIssuesSummary?: { readonly total?: number } | null;
            };
          };
        };
      };
      const issueNode = parsed.data?.repository?.issue;
      const nodes = issueNode?.blockedBy?.nodes ?? [];
      return {
        openBlockers: nodes.filter((n) => n.state === "OPEN").map((n) => n.number),
        subIssueCount: issueNode?.subIssuesSummary?.total ?? 0,
      };
    } catch {
      return { openBlockers: [], subIssueCount: 0 };
    }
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
    if (res.exitCode !== 0 || !res.stdout.trim()) return null;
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
      return null;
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

export function addSubIssueAndBlockers(
  repo: string,
  parentNumber: number,
  childNumber: number,
  blockedByNumbers: ReadonlyArray<number>,
): T3WorkflowTypes.Effect<void> {
  return Effect.gen(function* () {
    const [owner, name] = repo.split("/");
    if (!owner || !name) return;

    const getId = (issueNum: number) =>
      Effect.gen(function* () {
        const out = yield* runGh(
          [
            "api",
            `repos/${owner}/${name}/issues/${issueNum}`,
            "--jq",
            ".id",
          ],
          { allowFailure: true },
        );
        return out.exitCode === 0 ? Number(out.stdout.trim()) : 0;
      });

    const childId = yield* getId(childNumber);
    if (parentNumber > 0 && childId > 0) {
      yield* runGh(
        [
          "api",
          "--method",
          "POST",
          `repos/${owner}/${name}/issues/${parentNumber}/sub_issues`,
          "-F",
          `sub_issue_id=${childId}`,
        ],
        { allowFailure: true },
      );
    }

    for (const blockerNum of blockedByNumbers) {
      if (blockerNum === childNumber) continue;
      const blockerId = yield* getId(blockerNum);
      if (blockerId > 0) {
        yield* runGh(
          [
            "api",
            "--method",
            "POST",
            `repos/${owner}/${name}/issues/${childNumber}/dependencies/blocked_by`,
            "-F",
            `issue_id=${blockerId}`,
          ],
          { allowFailure: true },
        );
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
      "number,title,body,url,state,isDraft,author,isCrossRepository,headRefName,headRefOid,baseRefName,mergeable,updatedAt,labels",
    ]);
    return raw.map(normalizePr);
  });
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
      "number,title,body,url,state,isDraft,author,isCrossRepository,headRefName,headRefOid,baseRefName,mergeable,updatedAt,labels",
    ]);
    return normalizePr(raw);
  });
}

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
      "number,url,body,mergedAt",
    ]);
    return raw.map((p) => ({
      number: p.number,
      url: p.url,
      body: p.body ?? "",
      mergedAt: p.mergedAt ?? "",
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

export function listPrComments(
  repo: string,
  number: number,
): T3WorkflowTypes.Effect<ReadonlyArray<GhComment>> {
  return Effect.gen(function* () {
    const raw = yield* runGhJson<{
      readonly comments?: ReadonlyArray<{
        readonly id: string;
        readonly author?: { readonly login?: string } | null;
        readonly body?: string;
        readonly createdAt: string;
        readonly url: string;
      }>;
    }>(["pr", "view", String(number), "-R", repo, "--json", "comments"]);
    return (raw.comments ?? []).map((c) => ({
      id: c.id,
      author: c.author?.login ?? "",
      body: c.body ?? "",
      createdAt: c.createdAt,
      url: c.url,
    }));
  });
}

export function findOpenPrForIssue(
  repo: string,
  issueNumber: number,
): T3WorkflowTypes.Effect<GhPrSummary | null> {
  return Effect.gen(function* () {
    const prs = yield* listOpenPrs(repo, 50);
    const match = prs.find(
      (pr) =>
        extractClosingIssueNumbers(pr.body).includes(issueNumber) ||
        pr.headRefName.includes(`issue-${issueNumber}`) ||
        pr.headRefName.endsWith(`/${issueNumber}`),
    );
    return match ?? null;
  });
}

export function extractGitHubActionsJobId(link: string | undefined): string | null {
  if (!link) return null;
  const match = /\/actions\/runs\/\d+\/job\/(\d+)\b/.exec(link);
  return match?.[1] ?? null;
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

  const startIdx = Math.max(0, endIdx - maxLines);
  const excerpt = cleanedLines.slice(startIdx, endIdx).join("\n");
  return excerpt.length > maxChars ? excerpt.slice(excerpt.length - maxChars) : excerpt;
}

export function getFailedChecksSummary(
  repo: string,
  prNumber: number,
): T3WorkflowTypes.Effect<string> {
  return Effect.gen(function* () {
    const res = yield* runGh(
      ["pr", "checks", String(prNumber), "-R", repo, "--json", "name,state,bucket,link"],
      { allowFailure: true },
    );
    if (res.exitCode !== 0 || !res.stdout.trim()) {
      return res.stderr.trim() || "Unable to fetch PR checks details.";
    }
    try {
      const checks = JSON.parse(res.stdout) as ReadonlyArray<{
        readonly name: string;
        readonly state: string;
        readonly bucket?: string;
        readonly link?: string;
      }>;
      const failed = checks.filter(
        (c) => c.bucket === "fail" || c.state === "FAILURE" || c.state === "ERROR",
      );
      if (failed.length === 0) return "No failing checks reported.";

      const summaryLines = failed.map(
        (c) => `- ${c.name}: ${c.state}${c.link ? ` (${c.link})` : ""}`,
      );

      // Prefer concrete failed jobs over umbrella gate checks when attaching log excerpts.
      const concrete = failed.filter((c) => c.name.toLowerCase() !== "ci gate");
      const toInspect = (concrete.length > 0 ? concrete : failed).slice(0, 3);
      const excerpts: string[] = [];

      for (const check of toInspect) {
        const jobId = extractGitHubActionsJobId(check.link);
        if (!jobId) continue;
        const logRes = yield* runGh(
          ["run", "view", "--repo", repo, "--job", jobId, "--log-failed"],
          { allowFailure: true, timeoutMs: 20_000 },
        );
        if (logRes.exitCode !== 0 || !logRes.stdout.trim()) continue;
        const excerpt = extractFailedJobLogExcerpt(logRes.stdout);
        if (excerpt) {
          excerpts.push(`#### ${check.name} (job ${jobId})\n\`\`\`\n${excerpt}\n\`\`\``);
        }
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
    const protectedFiles = findProtectedPaths(changedFiles, policy);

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

export function waitForChecksRegistration(ms = 20_000): T3WorkflowTypes.Effect<void> {
  return Effect.tryPromise(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));
}

export function pushAndCreatePr(
  policy: RepoPolicy,
  input: {
    readonly branch: string;
    readonly title: string;
    readonly body: string;
    readonly existingPrNumber?: number;
    readonly targetBranch?: string;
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
      // Always push local worktree branch explicitly to the PR's head branch (T3 worktrees often use `t3/*` local names).
      yield* runGit(policy.projectPath, ["push", "origin", `${input.branch}:refs/heads/${remoteBranch}`]);
      const pr = yield* viewPr(policy.repo, input.existingPrNumber);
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

export function inspectPrDiff(
  policy: RepoPolicy,
  pr: GhPrSummary,
): T3WorkflowTypes.Effect<DiffInspection> {
  return Effect.gen(function* () {
    const baseRef = `origin/${pr.baseRefName || policy.defaultBranch}`;
    const prRef = `refs/remotes/origin/pr-${pr.number}`;

    yield* runGit(policy.projectPath, [
      "fetch",
      "origin",
      pr.baseRefName || policy.defaultBranch,
      `+refs/pull/${pr.number}/head:${prRef}`,
    ]);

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
    const protectedFiles = findProtectedPaths(changedFiles, policy);

    const renovateExempt =
      protectedFiles.length > 0 &&
      policy.renovateUsesExemption &&
      isRenovateBot(pr.author) &&
      isRenovateUsesOnlyDiff(changedFiles, diffRes.stdout);

    // Compute a stable verbatim patch-id for carry-review across pure base merges/rebases.
    const patchRes = yield* runGit(
      policy.projectPath,
      ["diff", "--no-color", "--binary", `${baseRef}...${prRef}`],
      { allowFailure: true },
    );
    let patchId = "";
    if (patchRes.exitCode === 0 && patchRes.stdout.length > 0) {
      const { createHash } = yield* Effect.tryPromise(() => import("node:crypto"));
      // Normalize hunk line numbers (`@@ -a,b +c,d @@`) so pure base-branch shifts produce identical digests.
      const normalizedPatch = patchRes.stdout
        .split("\n")
        .filter((line) => !line.startsWith("index ") && !line.startsWith("@@ "))
        .join("\n");
      patchId = createHash("sha256").update(normalizedPatch).digest("hex");
    }

    return {
      headSha: pr.headRefOid,
      patchId,
      changedFiles,
      protectedFiles,
      renovateExempt,
    };
  });
}

export function clearWorkingLabel(repo: string, issueNumber: number): T3WorkflowTypes.Effect<void> {
  return editIssueLabels(repo, issueNumber, { remove: [WORKFLOW_LABELS.agentWorking] });
}
