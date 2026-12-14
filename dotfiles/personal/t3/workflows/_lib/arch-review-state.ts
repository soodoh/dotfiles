import * as fs from "node:fs";
import * as path from "node:path";

import { ARCH_REVIEW_THRESHOLDS, type RepoPolicy, WORKFLOW_LABELS } from "./config.ts";
import {
  getOriginBranchHeadSha,
  listOpenIssues,
  readGitLogNumstatAndAdded,
} from "./github.ts";
import type { WorkflowRegistry } from "./stages/shared.ts";

export interface CompletedSpecRecord {
  readonly number: number;
  readonly title: string;
  readonly completedAt: string;
}

export interface ArchReviewWatermark {
  readonly lastReviewedAt: string;
  readonly lastReviewedSha: string;
  readonly completedSpecs: ReadonlyArray<CompletedSpecRecord>;
  readonly excludedShas: ReadonlyArray<string>;
}

export interface FileHotspot {
  readonly file: string;
  readonly linesChanged: number;
  readonly added: boolean;
}

export interface ProductDiffStats {
  readonly changedFiles: ReadonlyArray<string>;
  readonly addedFiles: ReadonlyArray<string>;
  readonly changedLines: number;
  readonly productCommitCount: number;
  readonly topHotspots: ReadonlyArray<FileHotspot>;
  readonly recentSubjects: ReadonlyArray<string>;
}

export interface ArchReviewDueInput {
  readonly diff: ProductDiffStats;
  readonly completedSpecCount: number;
  readonly openArchIssueCount: number;
  readonly hasActiveWork: boolean;
}

export interface ArchReviewDueResult {
  readonly due: boolean;
  readonly reason: string;
}

const SOURCE_CODE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".go",
  ".rs",
  ".swift",
  ".rb",
  ".java",
  ".kt",
  ".cs",
  ".cpp",
  ".cc",
  ".c",
  ".h",
  ".hpp",
  ".ex",
  ".exs",
  ".zig",
  ".sql",
  ".prisma",
  ".graphql",
  ".gql",
  ".vue",
  ".svelte",
  ".astro",
]);

export function ArchReviewWatermarkSchema() {
  return Schema.Struct({
    lastReviewedAt: Schema.String,
    lastReviewedSha: Schema.String,
    completedSpecs: Schema.Array(
      Schema.Struct({
        number: Schema.Number,
        title: Schema.String,
        completedAt: Schema.String,
      }),
    ),
    excludedShas: Schema.Array(Schema.String),
  });
}

export function archReviewWatermarkKey(repoId: string): string {
  return `arch-review/watermark/${repoId}`;
}

export function normalizeRepoPath(filePath: string): string {
  return filePath
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "")
    .replace(/\/+/g, "/");
}

export function normalizeGitNumstatPath(rawPath: string): string {
  let resolved = rawPath.trim();
  if (resolved.includes(" => ")) {
    if (resolved.includes("{") && resolved.includes("}")) {
      resolved = resolved.replace(/\{[^{}]*?\s+=>\s+([^{}]*?)\}/g, "$1");
    } else {
      const idx = resolved.lastIndexOf(" => ");
      resolved = resolved.slice(idx + 4);
    }
  }
  return normalizeRepoPath(resolved);
}

/**
 * Identifies product source code files (excluding tests, docs, lockfiles, configs,
 * generated artifacts, and dot-directories) so architectural change signals reflect
 * real product code rather than scaffolding or test-only churn.
 */
export function isProductSourceFile(filePath: string): boolean {
  const normalized = normalizeRepoPath(filePath);
  if (!normalized || normalized.includes("..")) return false;

  // Exclude dot-directories, build outputs, generated artifacts, and test directories.
  if (
    /(?:^|\/)(?:\.[^/]+|node_modules|dist|build|out|coverage|generated|__generated__|vendor|target|__tests__|__mocks__|__snapshots__|tests?|specs?|fixtures|mocks)\//i.test(
      normalized,
    )
  ) {
    return false;
  }

  const base = normalized.split("/").pop() ?? "";
  if (!base || base.startsWith(".")) return false;

  // Exclude declaration files, generated files, test/spec/story files, and tool config files.
  if (
    /\.d\.ts$/i.test(base) ||
    /\.(?:generated|gen)\.[^/]+$/i.test(base) ||
    /(?:\.|_)(?:test|spec)\.[^/]+$/i.test(base) ||
    /\.stories\.[^/]+$/i.test(base) ||
    /\.config\.[^/]+$/i.test(base)
  ) {
    return false;
  }

  const dotIdx = base.lastIndexOf(".");
  if (dotIdx <= 0) return false;
  const ext = base.slice(dotIdx).toLowerCase();
  return SOURCE_CODE_EXTENSIONS.has(ext);
}

function isExcludedAuthor(author: string): boolean {
  const normalized = author.trim().toLowerCase();
  return normalized === "renovate[bot]" || normalized === "renovate" || normalized === "app/renovate";
}

/**
 * Parses `git log --no-merges --numstat --format=__COMMIT__%H%x09%an%x09%s` and
 * `git log --no-merges --diff-filter=A --name-only --format=__COMMIT__%H` into
 * product-only diff stats, excluding Renovate and recorded non-product merge SHAs.
 */
export function parseProductGitDiff(
  numstatStdout: string,
  addedStdout: string,
  excludedShas: ReadonlyArray<string> = [],
): ProductDiffStats {
  const excludedSet = new Set(excludedShas.map((s) => s.trim().toLowerCase()).filter(Boolean));
  const addedFileSet = new Set<string>();

  // 1. Parse added files per non-excluded commit.
  let currentAddedSha = "";
  let skipAddedCommit = false;
  for (const rawLine of addedStdout.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("__COMMIT__")) {
      currentAddedSha = line.slice("__COMMIT__".length).trim().toLowerCase();
      skipAddedCommit = excludedSet.has(currentAddedSha);
      continue;
    }
    if (!currentAddedSha || skipAddedCommit) continue;
    const filePath = normalizeRepoPath(line);
    if (isProductSourceFile(filePath)) {
      addedFileSet.add(filePath);
    }
  }

  // 2. Parse numstat per non-excluded commit.
  const fileLineCounts = new Map<string, number>();
  const recentSubjects: string[] = [];
  let productCommitCount = 0;
  let currentSha = "";
  let skipCommit = false;
  let currentCommitHasProductFile = false;
  let currentSubject = "";

  const finalizeCommit = () => {
    if (currentSha && !skipCommit && currentCommitHasProductFile) {
      productCommitCount++;
      if (currentSubject && recentSubjects.length < 25) {
        recentSubjects.push(currentSubject);
      }
    }
  };

  for (const rawLine of numstatStdout.split("\n")) {
    if (!rawLine.trim()) continue;
    if (rawLine.startsWith("__COMMIT__")) {
      finalizeCommit();
      const rest = rawLine.slice("__COMMIT__".length);
      const [sha = "", author = "", ...subjectParts] = rest.split("\t");
      currentSha = sha.trim().toLowerCase();
      currentSubject = subjectParts.join("\t").trim();
      skipCommit = !currentSha || excludedSet.has(currentSha) || isExcludedAuthor(author);
      currentCommitHasProductFile = false;
      continue;
    }
    if (!currentSha || skipCommit) continue;

    const parts = rawLine.split("\t");
    if (parts.length < 3) continue;
    const [insRaw, delRaw, ...pathParts] = parts;
    if (insRaw === "-" || delRaw === "-") continue;
    const ins = Number(insRaw);
    const del = Number(delRaw);
    if (!Number.isFinite(ins) || !Number.isFinite(del)) continue;

    const filePath = normalizeGitNumstatPath(pathParts.join("\t"));
    if (!isProductSourceFile(filePath)) continue;

    currentCommitHasProductFile = true;
    fileLineCounts.set(filePath, (fileLineCounts.get(filePath) ?? 0) + ins + del);
  }
  finalizeCommit();

  // Only keep added files that belong to included product commits.
  const addedFiles = [...addedFileSet].filter((f) => fileLineCounts.has(f)).sort();
  const changedFiles = [...fileLineCounts.keys()].sort();
  let changedLines = 0;
  for (const lines of fileLineCounts.values()) {
    changedLines += lines;
  }

  const addedLookup = new Set(addedFiles);
  const topHotspots: FileHotspot[] = [...fileLineCounts.entries()]
    .map(([file, linesChanged]) => ({
      file,
      linesChanged,
      added: addedLookup.has(file),
    }))
    .sort((a, b) => b.linesChanged - a.linesChanged || a.file.localeCompare(b.file))
    .slice(0, 15);

  return {
    changedFiles,
    addedFiles,
    changedLines,
    productCommitCount,
    topHotspots,
    recentSubjects,
  };
}

/**
 * Pure, temporally agnostic trigger predicate for `arch-review`.
 * Fires purely on real product-code change since `lastReviewedSha` plus
 * structural readiness gates (zero open arch-review issues, quiet repo).
 */
export function evaluateArchReviewDue(input: ArchReviewDueInput): ArchReviewDueResult {
  if (input.openArchIssueCount > ARCH_REVIEW_THRESHOLDS.maxOpenArchIssues) {
    return {
      due: false,
      reason: `${input.openArchIssueCount} open arch-review issue(s) still pending`,
    };
  }
  if (input.hasActiveWork) {
    return { due: false, reason: "repo has active implement/to-tickets runs" };
  }

  const changedFileCount = input.diff.changedFiles.length;
  const addedFileCount = input.diff.addedFiles.length;
  const changedLines = input.diff.changedLines;

  if (
    input.completedSpecCount >= 1 &&
    changedFileCount >= ARCH_REVIEW_THRESHOLDS.specMinChangedFiles &&
    changedLines >= ARCH_REVIEW_THRESHOLDS.specMinChangedLines
  ) {
    return {
      due: true,
      reason: `completed-spec (${input.completedSpecCount} spec, ${changedFileCount} files, ${changedLines} lines)`,
    };
  }

  if (
    changedFileCount >= ARCH_REVIEW_THRESHOLDS.churnMinChangedFiles &&
    changedLines >= ARCH_REVIEW_THRESHOLDS.churnMinChangedLines
  ) {
    return {
      due: true,
      reason: `product-churn (${changedFileCount} files, ${changedLines} lines)`,
    };
  }

  if (
    addedFileCount >= ARCH_REVIEW_THRESHOLDS.burstMinAddedFiles &&
    changedLines >= ARCH_REVIEW_THRESHOLDS.burstMinChangedLines
  ) {
    return {
      due: true,
      reason: `new-module-burst (${addedFileCount} added files, ${changedLines} lines)`,
    };
  }

  return {
    due: false,
    reason: `below threshold (${changedFileCount} files, ${addedFileCount} added, ${changedLines} lines, ${input.completedSpecCount} specs)`,
  };
}

export function isArchDismissedActive(dismissedAt: string, nowMs: number): boolean {
  const dismissedMs = Date.parse(dismissedAt);
  if (!Number.isFinite(dismissedMs)) return false;
  const ageDays = (nowMs - dismissedMs) / (24 * 60 * 60 * 1000);
  return ageDays < ARCH_REVIEW_THRESHOLDS.dismissCooldownDays;
}

export function hasHighFileOverlap(
  candidateFiles: ReadonlyArray<string>,
  existingFiles: ReadonlyArray<string>,
  threshold = 0.5,
): boolean {
  const a = new Set(candidateFiles.map(normalizeRepoPath).filter(Boolean));
  const b = new Set(existingFiles.map(normalizeRepoPath).filter(Boolean));
  if (a.size === 0 || b.size === 0) return false;

  let shared = 0;
  for (const file of a) {
    if (b.has(file)) shared++;
  }
  return shared / Math.min(a.size, b.size) >= threshold;
}

const FILES_METADATA_PATTERN = /<!--\s*arch-review-files:\s*(\[[\s\S]*?\])\s*-->/;

export function formatArchReviewFilesMetadata(files: ReadonlyArray<string>): string {
  const unique = [...new Set(files.map(normalizeRepoPath).filter(Boolean))].sort();
  return `<!-- arch-review-files: ${JSON.stringify(unique)} -->`;
}

export function extractFilesFromIssueBody(body: string): ReadonlyArray<string> {
  const match = FILES_METADATA_PATTERN.exec(body);
  if (!match?.[1]) return [];
  try {
    const parsed = JSON.parse(match[1]) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is string => typeof item === "string")
      .map(normalizeRepoPath)
      .filter(Boolean);
  } catch {
    return [];
  }
}

function immediateModuleDir(filePath: string): string | null {
  const normalized = normalizeRepoPath(filePath);
  const parts = normalized.split("/");
  if (parts.length < 3) return null; // avoid over-serializing shallow root or top-level src/* files
  return parts.slice(0, -1).join("/");
}

/**
 * Deterministically serializes candidates that touch overlapping files or module
 * directories (depth >= 2) while preserving valid earlier explicit `blockedBy` edges
 * without introducing cycles.
 */
export function computeFileOverlapBlockers<
  T extends {
    readonly draftId: string;
    readonly files: ReadonlyArray<string>;
    readonly blockedBy: ReadonlyArray<string>;
  },
>(candidates: ReadonlyArray<T>): ReadonlyArray<ReadonlyArray<string>> {
  const priorByIndex = candidates.map((c) => {
    const files = new Set(c.files.map(normalizeRepoPath).filter(Boolean));
    const dirs = new Set(
      [...files].map(immediateModuleDir).filter((d): d is string => d !== null),
    );
    return { draftId: c.draftId, files, dirs };
  });

  const indexById = new Map<string, number>();
  for (let i = 0; i < candidates.length; i++) {
    indexById.set(candidates[i].draftId, i);
  }

  return candidates.map((candidate, idx) => {
    const blockers = new Set<string>();

    // Preserve explicit dependencies that point strictly earlier (guarantees acyclic DAG).
    for (const dep of candidate.blockedBy) {
      const depIdx = indexById.get(dep);
      if (depIdx !== undefined && depIdx < idx) {
        blockers.add(dep);
      }
    }

    const current = priorByIndex[idx];
    for (let j = 0; j < idx; j++) {
      const prev = priorByIndex[j];
      let overlaps = false;
      for (const file of current.files) {
        if (prev.files.has(file)) {
          overlaps = true;
          break;
        }
      }
      if (!overlaps) {
        for (const dir of current.dirs) {
          if (prev.dirs.has(dir)) {
            overlaps = true;
            break;
          }
        }
      }
      if (overlaps) {
        blockers.add(prev.draftId);
      }
    }

    return [...blockers];
  });
}

export function filterExistingRepoFiles(
  projectPath: string,
  files: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const root = path.resolve(projectPath);
  const existing: string[] = [];
  const seen = new Set<string>();
  for (const raw of files) {
    const normalized = normalizeRepoPath(raw);
    if (!normalized || normalized.includes("..") || seen.has(normalized)) continue;
    const abs = path.resolve(root, normalized);
    if (!abs.startsWith(`${root}${path.sep}`)) continue;
    if (fs.existsSync(abs)) {
      seen.add(normalized);
      existing.push(normalized);
    }
  }
  return existing;
}

function isActiveRunStatus(status: T3WorkflowTypes.RunSummary["status"]): boolean {
  return status === "running" || status === "waiting" || status === "paused";
}

export function hasActiveRepoWork(
  repo: string,
  registry: Pick<WorkflowRegistry, "implement" | "toTickets">,
): T3WorkflowTypes.Effect<boolean> {
  return Effect.gen(function* () {
    if (registry.implement) {
      const implRuns = yield* T3.runs({
        workflow: registry.implement,
        keyPrefix: `implement/${repo}#`,
        limit: 20,
      });
      if (implRuns.some((r) => isActiveRunStatus(r.status))) return true;
    }
    if (registry.toTickets) {
      const ticketRuns = yield* T3.runs({
        workflow: registry.toTickets,
        keyPrefix: `to-tickets/${repo}#`,
        limit: 20,
      });
      if (ticketRuns.some((r) => isActiveRunStatus(r.status))) return true;
    }
    return false;
  });
}

export function loadArchReviewWatermark(
  repoId: string,
): T3WorkflowTypes.Effect<ArchReviewWatermark | null> {
  return Effect.gen(function* () {
    const opt = yield* T3.store.entry(archReviewWatermarkKey(repoId), ArchReviewWatermarkSchema()).get;
    return Option.isSome(opt) ? opt.value : null;
  });
}

export function saveArchReviewWatermark(
  repoId: string,
  watermark: ArchReviewWatermark,
): T3WorkflowTypes.Effect<void> {
  return T3.store.entry(archReviewWatermarkKey(repoId), ArchReviewWatermarkSchema()).set(watermark);
}

/**
 * Updates the repo's arch-review watermark after a PR merges:
 * - Seeds `lastReviewedSha` on first sight (no surprise day-1 blast).
 * - Appends excluded merge commit SHAs (`arch-review`, `retro`, `renovate[bot]`) so
 *   non-product merges never self-trigger another architecture review.
 * - Records completed parent `spec` issues.
 * Must be called inside a `step` or `onEnd`.
 */
export function recordArchReviewMergeEvent(
  policy: Pick<RepoPolicy, "id" | "projectPath" | "defaultBranch" | "archReviewEnabled">,
  event: {
    readonly excludeCommitSha?: string;
    readonly completedSpecs?: ReadonlyArray<{ readonly number: number; readonly title: string }>;
  },
): T3WorkflowTypes.Effect<void> {
  return Effect.gen(function* () {
    if (!policy.archReviewEnabled) return;
    const nowIso = new Date().toISOString();
    let watermark = yield* loadArchReviewWatermark(policy.id);

    if (!watermark) {
      const headSha = yield* getOriginBranchHeadSha(policy.projectPath, policy.defaultBranch);
      if (!headSha) return;
      watermark = {
        lastReviewedAt: nowIso,
        lastReviewedSha: headSha,
        completedSpecs: [],
        excludedShas: [],
      };
      yield* saveArchReviewWatermark(policy.id, watermark);
      return;
    }

    const nextExcluded = [...watermark.excludedShas];
    if (event.excludeCommitSha) {
      const normalizedSha = event.excludeCommitSha.trim().toLowerCase();
      if (normalizedSha && !nextExcluded.includes(normalizedSha)) {
        nextExcluded.push(normalizedSha);
      }
    }
    const boundedExcluded =
      nextExcluded.length > ARCH_REVIEW_THRESHOLDS.maxTrackedExcludedShas
        ? nextExcluded.slice(-ARCH_REVIEW_THRESHOLDS.maxTrackedExcludedShas)
        : nextExcluded;

    const existingSpecNums = new Set(watermark.completedSpecs.map((s) => s.number));
    const nextSpecs = [...watermark.completedSpecs];
    for (const spec of event.completedSpecs ?? []) {
      if (!existingSpecNums.has(spec.number)) {
        existingSpecNums.add(spec.number);
        nextSpecs.push({
          number: spec.number,
          title: spec.title,
          completedAt: nowIso,
        });
      }
    }

    if (
      boundedExcluded.length !== watermark.excludedShas.length ||
      nextSpecs.length !== watermark.completedSpecs.length
    ) {
      yield* saveArchReviewWatermark(policy.id, {
        ...watermark,
        completedSpecs: nextSpecs,
        excludedShas: boundedExcluded,
      });
    }
  });
}

/**
 * Evaluates whether a repo's accumulated product changes warrant an `arch-review` run
 * and starts one single-flight when due. Must be called inside a `step` or `onEnd`.
 */
export function maybeStartArchReviewIfDue(
  archReviewWorkflow: T3WorkflowTypes.WorkflowDefinition<T3WorkflowTypes.TickPayload, unknown> | undefined,
  policy: RepoPolicy,
  registry: Pick<WorkflowRegistry, "implement" | "toTickets">,
  keyPrefix = "arch-review",
): T3WorkflowTypes.Effect<boolean> {
  return Effect.gen(function* () {
    if (!archReviewWorkflow || !policy.archReviewEnabled) return false;

    const existingRuns = yield* T3.runs({ workflow: archReviewWorkflow, limit: 10 });
    if (existingRuns.some((r) => isActiveRunStatus(r.status))) return false;

    const headSha = yield* getOriginBranchHeadSha(policy.projectPath, policy.defaultBranch);
    if (!headSha) return false;

    const watermark = yield* loadArchReviewWatermark(policy.id);
    if (!watermark) {
      yield* saveArchReviewWatermark(policy.id, {
        lastReviewedAt: new Date().toISOString(),
        lastReviewedSha: headSha,
        completedSpecs: [],
        excludedShas: [],
      });
      return false;
    }

    const activeWork = yield* hasActiveRepoWork(policy.repo, registry);
    if (activeWork) return false;

    const openArchIssues = yield* listOpenIssues(policy.repo, WORKFLOW_LABELS.archReview, 20);
    if (openArchIssues.length > ARCH_REVIEW_THRESHOLDS.maxOpenArchIssues) return false;

    const gitLog = yield* readGitLogNumstatAndAdded(
      policy.projectPath,
      watermark.lastReviewedSha,
      headSha,
    );
    if (!gitLog.ok) {
      // Re-anchor safely if history was rewritten past the stored watermark.
      yield* saveArchReviewWatermark(policy.id, {
        lastReviewedAt: new Date().toISOString(),
        lastReviewedSha: headSha,
        completedSpecs: [],
        excludedShas: [],
      });
      return false;
    }

    const diff = parseProductGitDiff(gitLog.numstat, gitLog.added, watermark.excludedShas);
    const decision = evaluateArchReviewDue({
      diff,
      completedSpecCount: watermark.completedSpecs.length,
      openArchIssueCount: openArchIssues.length,
      hasActiveWork: false,
    });
    if (!decision.due) return false;

    const nowIso = new Date().toISOString();
    yield* T3.start(
      archReviewWorkflow,
      { scheduledAt: nowIso },
      { key: `${keyPrefix}/${policy.id}/${headSha.slice(0, 12)}` },
    );
    return true;
  });
}
