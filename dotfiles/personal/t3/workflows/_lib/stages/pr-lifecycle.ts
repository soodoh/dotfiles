import * as fs from "node:fs";
import * as path from "node:path";

import {
  maybeStartArchReviewIfDue,
  recordArchReviewMergeEvent,
} from "../arch-review-state.ts";
import {
  agentFixBudgets,
  canAutoFixRenovatePr,
  DEFAULT_BUDGETS,
  getRepoPolicy,
  isRenovateBot,
  isTrustedIssueAuthor,
  isTrustedParentSpec,
  isTrustedPrAuthor,
  ISSUE_CLAIM_LABELS,
  type MergePolicy,
  type RepoPolicy,
  WORKFLOW_LABELS,
  REVIEW_LIMIT,
} from "../config.ts";
import {
  CoveredNewIssuesSchema,
  deliverFollowUps,
  fileNewIssuesAtOnce,
  FollowUpsSchema,
  formatRecordedNewIssues,
  isAwaitingFollowUps,
  listRecordedNewIssues,
  NewIssuesSchema,
  type OutOfScopeFindings,
  RevisedNewIssuesSchema,
  saveFollowUps,
} from "../follow-ups.ts";
import {
  addPrLabelsBestEffort,
  assessHeadChecks,
  type GhPrSummary,
  checkPrePublishGuards,
  cleanupReviewWorktree,
  cleanupRunReviewWorktrees,
  closeIssue,
  commentOnIssue,
  editIssueLabels,
  extractClosingIssueNumbers,
  extractWorkflowPrIssueNumbers,
  extractReferencedNumbers,
  failedCheckNames,
  findMergeBlocker,
  findStuckJobs,
  findSupersedingMergedPr,
  findUntestedBaseFiles,
  getFailedChecksSummary,
  getHeadChecks,
  getParentSpecStatus,
  getPrMergeCommitSha,
  getPrState,
  hasJobWithoutRunner,
  hasPassingGateInRun,
  inspectPrDiff,
  isCleanBaseMerge,
  type HeadChecksAssessment,
  isCommitOnRemoteBranch,
  isFailedCheck,
  isPendingCheck,
  isPrDiffEmpty,
  listOpenIssues,
  listPrComments,
  listRecentMergedPrs,
  mergePrAtHead,
  onlyMergedBaseSince,
  parentSpecDirFor,
  prepareReviewWorktree,
  pushAndCreatePr,
  recordedIssuesFileFor,
  reviewSpecFileFor,
  rerunAbandonedChecks,
  rerunFailedChecks,
  type ReviewCiCheck,
  type ReviewParentSpecs,
  tryGetIssueRelations,
  tryGetParentSpecStatus,
  tryViewIssueWithComments,
  tryViewPr,
  viewIssue,
  viewIssueWithComments,
  viewPr,
  waitForChecksRegistration,
  waitForNewPrHead,
  listOpenPrs,
  loadIssueRelationsBatch,
  prHoldsIssue,
  publishPrBodyCorrection,
  rerunActionsJob,
  type GhIssueSummary,
  type GhIssueWithComments,
} from "../github.ts";
import { releaseMergeTurnOnEnd, withPriorityMergeTurn } from "../merge-queue.ts";
import {
  appendOperatorDecision,
  buildOperatorDecisionRecord,
  OperatorDecisionSchema as makeOperatorDecisionSchema,
  operatorDecisionsKey as prOperatorDecisionsKey,
} from "../operator-decisions.ts";
import {
  buildFixBrief,
  buildReviewBrief,
  canCorrectPrDescription,
  formatLinkedIssueContext,
  formatOperatorDecisions,
  formatOwnerPrComments,
  formatParentSpec,
  formatReviewSpec,
  hasFailedLinkedCommentLookup,
  issueViewCommand,
  MAX_REFERENCE_LOOKUPS,
  ownerPrCommentsContentKey,
  WORKFLOW_COMMENT_PREFIXES,
} from "../prompts.ts";
import {
  blockingFindings,
  cachedChangesReviewForBaseMerge,
  cachedReviewFor,
  decideReviewBudget,
  deriveReviewVerdict,
  EMPTY_FIX_BUDGET,
  formatAdvisorySection,
  formatFinding,
  formatLedger,
  formatReviewComment,
  newlyClosedIds,
  normalizeFindings,
  type PrFixBudget,
  recordFixRound,
  recordReview,
  reviewContextKey,
  type ReviewFinding,
  type ReviewLedger,
  type ReviewVerdict,
  roundsToGrant,
} from "../pr-review-state.ts";
import {
  isActiveRoute,
  isInterruptedTurnError,
  isQuotaOrRateLimitError,
  PROVIDER_ROUTE_IDS,
  type ProviderRouteId,
} from "../routing.ts";
import { maybeStartRetroIfDue, recordRunNote } from "../run-notes.ts";
import { createStartCheck, mostAwaitedFirst, oldestFirst } from "../start-check.ts";
import { releaseLinkedIssuesOfEndedPr } from "./ended-pr.ts";
import {
  claimInitialActivePrSha,
  claimPendingPrHeadMove,
  classifyObservedUpdateBranchHead,
  clearPendingPrHeadMoveIfOwned,
  PENDING_PUSH_HEAD_MOVE_TTL_MS,
  PENDING_UPDATE_BRANCH_HEAD_MOVE_TTL_MS,
  readPrHeadOwnershipState,
  readPushedHeadForRun,
  recordActivePrShaAndClearPendingMove,
} from "../pr-head-ownership.ts";
import {
  findInFlightToTicketsParents,
  nextIssueRunKey,
  loadLinkedComments,
  type PrTargetPayload,
  PrTargetPayloadSchema,
  runAgentWithFallback,
  WORKFLOW_RESUME_AFTER,
  type WorkflowRegistry,
  withCodingSlot,
} from "./shared.ts";
import { extractParentSpecNumber, isHeldByMilestoneGate, loadDispatchGates } from "./to-tickets.ts";

export type EscalationKind = "conflict" | "ci" | "review" | "merge" | "stale_base";

/** Polls (20s each) for checks to register on a head before a repo with none counts as having no CI. */
const CHECKS_REGISTRATION_POLLS = 6;
/** Durable sleeps between re-checks when the checks wait returns while a check is still unfinished. */
const CHECKS_SETTLE_POLLS = 30;
const CHECKS_SETTLE_SLEEP = "3 minutes";
/**
 * While a run holds the repo's merge turn, every PR behind it waits too. After one normal sleep, when CI
 * is likely to finish, it re-checks this often, this many times. Slow CI then gets the normal sleep
 * again, because each re-check spends GitHub API quota.
 */
const MERGE_TURN_FAST_SLEEP = "30 seconds";
const MERGE_TURN_FAST_POLLS = 10;
/** How long one checks wait lasts before the owner is asked, or the merge turn is given up. */
const CHECKS_WAIT_MINUTES = 90;
/**
 * T3's checks wait lasts as long as a required check is unfinished, so the run waits in parts, and looks
 * between them for a job stuck after its conclusion and, when it may give up its merge turn, for a job
 * without a runner. T3 needs 2 minutes to report a head with no checks, so the first part must be longer
 * than that.
 */
const FIRST_WAIT_MINUTES = 5;
const NEXT_WAIT_MINUTES = 3;
const MERGE_TURN_NEXT_WAIT_MINUTES = 2;
/**
 * Times per PR that a run gives up its merge turn over a job without a runner. The base can move
 * meanwhile, and the next turn then needs another update and another runner, so without a limit the PR
 * might never merge.
 */
const MAX_TURN_GIVE_UPS = 2;
/** Pause before re-reading a failing standing that no finished check explains. */
const UNCONFIRMED_FAILURE_SLEEP = "1 minute";

/**
 * One line for an ask title from a failed `gh pr merge`: GitHub's own refusal, without the command
 * echo, the CLI's `X` marker, or its `--auto`/`--admin` hints.
 */
export function summarizeMergeRefusal(reason: string): string {
  const afterCommand = reason.replace(/^[\s\S]*?failed \(exit \d+\):\s*/, "");
  const firstLine = afterCommand.split("\n").find((line) => line.trim() !== "") ?? afterCommand;
  const cleaned = firstLine.replace(/^\s*X\s+/, "").trim();
  return cleaned.length > 160 ? `${cleaned.slice(0, 157)}...` : cleaned;
}

export function buildEscalationChoices(
  kind: EscalationKind,
  canGrantAgentRound: boolean,
  options?: { readonly allowMerge?: boolean },
): ReadonlyArray<T3WorkflowTypes.AskChoiceObject> {
  if (kind === "merge") {
    // The review already passed and no check failed, so no agent round can help.
    return [
      { value: "retry", description: "I cleared the blocker; retry the merge at the reviewed head" },
      { value: "hold", description: "Stop workflow and handle manually" },
    ];
  }
  if (kind === "stale_base") {
    return [
      { value: "retry", description: "Update the branch, re-run its checks, and merge if they pass" },
      { value: "hold", description: "Stop workflow and handle manually" },
    ];
  }
  const grantChoice: T3WorkflowTypes.AskChoiceObject =
    kind === "conflict"
      ? { value: "grant_round", description: "Grant 1 more agent conflict-fix round" }
      : kind === "ci"
        ? { value: "grant_round", description: "Grant 1 more agent CI-fix round" }
        : { value: "grant_round", description: "Grant 1 more agent review-fix round" };

  if (kind === "conflict") {
    return [
      ...(canGrantAgentRound ? [grantChoice] : []),
      { value: "retry", description: "I resolved conflicts; re-check PR" },
      { value: "hold", description: "Stop workflow and handle manually" },
    ];
  }
  if (kind === "ci") {
    return [
      ...(canGrantAgentRound ? [grantChoice] : []),
      { value: "retry", description: "Re-check CI after manual fix" },
      { value: "hold", description: "Stop workflow and handle manually" },
    ];
  }
  return [
    ...(canGrantAgentRound ? [grantChoice] : []),
    ...(options?.allowMerge !== false
      ? [{ value: "merge", description: "Override and squash-merge anyway" }]
      : []),
    { value: "retry", description: "I pushed fixes or answered on the linked issue; re-run CI & review" },
    { value: "hold", description: "Stop workflow and leave PR open" },
  ];
}

/**
 * Repos whose `mergePolicy` was `manual` before merge gating became risk-assessed. A run whose
 * diff inspection was journaled then still asks a human, as it did when it was written.
 */
export const LEGACY_MANUAL_POLICY_REPOS: ReadonlyArray<string> = ["dotfiles", "stead"];

export interface ReviewRisk {
  readonly level: "low" | "medium" | "high";
  readonly rationale: string;
}

/**
 * Deterministic merge gate: the reasons this PR needs a human merge (empty = auto-merge).
 * Elevated-Review Paths alone never ask; they need a reviewer risk assessment that is present
 * and not `high`, unless the operator already chose to merge. The hard floor, a `human`
 * verdict, `mergePolicy: "manual"`, and external authors always ask.
 */
export function mergeGateReasons(input: {
  readonly verdict: ReviewVerdict;
  readonly hardFloorReasons: ReadonlyArray<string>;
  readonly elevatedFiles: ReadonlyArray<string>;
  readonly risk: ReviewRisk | undefined;
  readonly operatorApprovedMerge: boolean;
  readonly mergePolicy: MergePolicy;
  readonly trustedAuthor: boolean;
  readonly renovateAuthor: boolean;
  readonly author: string;
}): ReadonlyArray<string> {
  const reasons: string[] = [];
  if (input.verdict === "human") reasons.push("reviewer requested human judgment");
  for (const reason of input.hardFloorReasons) reasons.push(`hard floor: ${reason}`);
  if (input.elevatedFiles.length > 0 && input.verdict !== "human" && !input.operatorApprovedMerge) {
    if (!input.risk) {
      reasons.push(`no reviewer risk assessment for elevated paths: ${input.elevatedFiles.join(", ")}`);
    } else if (input.risk.level === "high") {
      reasons.push(`reviewer rated the elevated change high risk: ${input.risk.rationale}`);
    }
  }
  if (input.mergePolicy === "manual") reasons.push("repo merge policy is manual");
  if (!input.trustedAuthor && !input.renovateAuthor) reasons.push(`external author @${input.author}`);
  return reasons;
}

export function formatReviewRisk(risk: ReviewRisk | undefined): string {
  return risk ? `**Risk (elevated paths): ${risk.level}.** ${risk.rationale}` : "";
}

/** Cap on closed issues in the brief; unused closed-issue slots carry over to referenced ones (up to `2 * MAX_ISSUES_PER_KIND` total). */
const MAX_ISSUES_PER_KIND = 3;

/**
 * Linked Issue Context for a review: the issues the PR closes and the comments their bodies link,
 * then, given `pr`, the issues its body only refers to and the referenced PRs still open. `labels` are
 * the closed issues' alone.
 *
 * `linkedNumbers` is `closingNumbers` without those that resolve to a pull request: prose such as "the
 * closed #40" names one, and it is no issue to review against or close. A number that can't be
 * resolved stays, so a GitHub failure never drops a ticket.
 *
 * A mention is enough to be referenced, and the context reaches full-access fix agents, so an
 * untrusted author's referenced issue or PR contributes no text, only its number.
 */
export function loadLinkedIssuesForReview(
  policy: RepoPolicy,
  closingNumbers: ReadonlyArray<number>,
  pr?: Pick<GhPrSummary, "number" | "body" | "author">,
): T3WorkflowTypes.Effect<{
  readonly context: string;
  readonly labels: ReadonlyArray<string>;
  readonly linkedNumbers: ReadonlyArray<number>;
}> {
  return Effect.gen(function* () {
    const { context, labels, linkedNumbers } = yield* collectLinkedIssues(policy, closingNumbers, pr);
    return { context, labels, linkedNumbers };
  });
}

/**
 * `loadLinkedIssuesForReview`, also saying whether a lookup failed and left text out. `uncut` drops the
 * size and count limits (within `MAX_REFERENCE_LOOKUPS`), and makes no lookup that can fail the caller.
 */
function collectLinkedIssues(
  policy: RepoPolicy,
  closingNumbers: ReadonlyArray<number>,
  pr: Pick<GhPrSummary, "number" | "body" | "author"> | undefined,
  { uncut = false }: { readonly uncut?: boolean } = {},
) {
  return Effect.gen(function* () {
    let lookupFailed = false;
    const chunks: string[] = [];
    const closed: GhIssueWithComments[] = [];
    const labelSet = new Set<string>();
    const linkedNumbers: number[] = [];
    const failedLookups: number[] = [];
    const overLimit: number[] = [];
    for (const num of closingNumbers) {
      const withinCap = linkedNumbers.length < MAX_ISSUES_PER_KIND;
      let issue = yield* tryViewIssueWithComments(policy.repo, num);
      // A second failed read fails the step, rather than review the PR without its ticket. The uncut
      // text is only a copy, so it is given up instead.
      if (!issue && withinCap) {
        issue = uncut
          ? yield* tryViewIssueWithComments(policy.repo, num)
          : yield* viewIssueWithComments(policy.repo, num);
      }
      if (issue?.url.includes("/pull/")) continue;
      linkedNumbers.push(num);
      if (!issue) {
        lookupFailed = true;
        failedLookups.push(num);
        continue;
      }
      if (!uncut && !withinCap) {
        overLimit.push(num);
        continue;
      }
      // Only issues within `MAX_ISSUES_PER_KIND` enter `closed`, so `uncut` adds no extra `gh api`
      // comment lookups for 4th+ closing issues even when an earlier closing issue failed lookup.
      if (withinCap) closed.push(issue);
      chunks.push(formatLinkedIssueContext(policy, issue, { uncut }));
      for (const label of issue.labels) {
        labelSet.add(label);
      }
    }

    // Renovate bodies quote upstream changelogs, whose numbers are not this repo's.
    const referenced =
      pr && !isRenovateBot(pr.author)
        ? extractReferencedNumbers(pr.body, [policy.repo, ...(policy.formerRepos ?? [])]).filter(
            (num) => num !== pr.number && !linkedNumbers.includes(num),
          )
        : [];
    // Appended last: an oversized brief is cut from its end, and the short lists below must outlive these.
    const referencedChunks: string[] = [];
    const unmerged: string[] = [];
    const untrusted: number[] = [];
    overLimit.push(...referenced.slice(MAX_REFERENCE_LOOKUPS));
    const maxReferenced = uncut
      ? Infinity
      : Math.max(MAX_ISSUES_PER_KIND, 2 * MAX_ISSUES_PER_KIND - closed.length);
    const listNumbers = (numbers: ReadonlyArray<number>) =>
      [...numbers].sort((a, b) => a - b).map((num) => `#${num}`).join(", ");
    for (const num of referenced.slice(0, MAX_REFERENCE_LOOKUPS)) {
      const found = yield* tryViewIssueWithComments(policy.repo, num);
      if (!found) {
        lookupFailed = true;
        failedLookups.push(num);
      } else if (found.url.includes("/pull/")) {
        if (found.state !== "OPEN") continue;
        const title = isTrustedIssueAuthor(found, policy) ? `: ${found.title}` : " (title withheld: untrusted author)";
        unmerged.push(`- #${found.number}${title} (${found.state})`);
      } else if (!isTrustedIssueAuthor(found, policy)) {
        untrusted.push(num);
      } else if (referencedChunks.length < maxReferenced) {
        referencedChunks.push(formatLinkedIssueContext(policy, found, { referenced: true, uncut }));
      } else {
        overLimit.push(num);
      }
    }
    if (unmerged.length > 0) chunks.push(`#### Unmerged dependencies\n${unmerged.join("\n")}`);
    if (failedLookups.length > 0) {
      chunks.push(
        `Linked but not loaded (lookup failed; \`${issueViewCommand(policy, "<N>")}\` reads one): ${listNumbers(failedLookups)}`,
      );
    }
    if (overLimit.length > 0) {
      chunks.push(
        `Linked but not loaded (over the limit; \`${issueViewCommand(policy, "<N>")}\` reads one): ${listNumbers(overLimit)}`,
      );
    }
    if (untrusted.length > 0) {
      chunks.push(`Referenced but not loaded (untrusted author, so not spec): ${listNumbers(untrusted)}`);
    }
    // Read within the calling step: a new one would break the replay of in-flight runs.
    const linkedComments = yield* loadLinkedComments(
      policy,
      closed,
      // Whole, a referenced issue can hold a comment the brief's cut copy drops. It is only background
      // there, so the uncut text lists such a comment as linked too.
      (uncut ? chunks : [...chunks, ...referencedChunks]).join("\n\n"),
      uncut ? Infinity : undefined,
    );
    if (hasFailedLinkedCommentLookup(linkedComments)) lookupFailed = true;
    // After the short lists and before the background: they are spec, and a cut names the ones it drops.
    const context = [...chunks, linkedComments, ...referencedChunks].filter(Boolean).join("\n\n");
    return { context, labels: [...labelSet], linkedNumbers, lookupFailed };
  });
}

/**
 * Retry limit for stalled checks: automatic merge retries after a refusal from pending or
 * abandoned checks, re-runs of abandoned jobs, re-runs per head of jobs stuck after their conclusion,
 * and re-checks of a failing standing with no failed check.
 */
export const MAX_STALLED_CHECK_RETRIES = 2;
/**
 * Failed-check reruns per head SHA of each kind: automatic (after a clean base merge over a prior
 * passing review) and agent-requested (`rerun_ci`). Before version 18 the two kinds share it.
 */
const MAX_FLAKE_RERUNS_PER_HEAD = 1;
type FlakeRerunKind = "auto" | "agent";
/** Extra rounds per run for checks that start between the settle gate and the merge. */
const MAX_PENDING_MERGE_ROUNDS = 2;
/** Automatic branch updates per PR when its base moved; beyond them the owner is asked. */
const MAX_BASE_UPDATES = 10;
const MAX_BASE_UPDATES_BEFORE_V9 = 3;
/**
 * Conflict fixes per PR. Other PRs merging first cause conflicts, so a high count says the repo is
 * busy, not that this PR is bad: the cap only stops a PR that never gets through. A fix that fails
 * asks the owner at once.
 */
const MAX_CONFLICT_FIXES = 8;

type MergeResult =
  | { readonly outcome: "merged" }
  /** `staleBase`: a retry answer has to grant a branch update, not just another merge attempt. */
  | { readonly outcome: "refused"; readonly reason: string; readonly staleBase?: boolean }
  /** The checks or the base changed under the merge: the next round waits for checks or fixes CI. */
  | { readonly outcome: "next_round"; readonly updatedBranch?: boolean };

/** Runs `lookup` once more when it yields `failed`, as one transient `gh` failure does. */
function retryOnce<T>(
  lookup: () => T3WorkflowTypes.Effect<T>,
  failed: NoInfer<T>,
): T3WorkflowTypes.Effect<T> {
  return Effect.gen(function* () {
    const first = yield* lookup();
    return first === failed ? yield* lookup() : first;
  });
}

/**
 * Writes the parent spec of each linked issue beside the review worktree. A parent spec is too long
 * to inline, and some review sub-agents have no shell to fetch it. A lookup that fails twice is reported
 * as a gap.
 */
function writeParentSpecsForReview(
  policy: RepoPolicy,
  linkedNumbers: ReadonlyArray<number>,
  worktreePath: string,
): T3WorkflowTypes.Effect<ReviewParentSpecs> {
  return Effect.gen(function* () {
    const parents = new Set<number>();
    const gaps: string[] = [];
    const viewIssueRetrying = (num: number) =>
      retryOnce(() => tryViewIssueWithComments(policy.repo, num), null);
    for (const num of linkedNumbers.slice(0, 3)) {
      const parent = yield* retryOnce(() => tryGetParentSpecStatus(policy.repo, num), undefined);
      let parentNumber = parent?.number;
      if (parentNumber === undefined) {
        const issue = yield* viewIssueRetrying(num);
        parentNumber = (issue && extractParentSpecNumber(issue.body)) ?? undefined;
        // `null` is a definite "no parent"; a failed read of either source is not.
        if (parentNumber === undefined && (parent === undefined || !issue)) {
          gaps.push(`The parent spec of #${num} could not be looked up.`);
        }
      }
      // Written even when the PR closes it too: the inlined copy can drop its continuations.
      if (parentNumber !== undefined) parents.add(parentNumber);
    }

    const dir = parentSpecDirFor(worktreePath);
    yield* Effect.sync(() => fs.rmSync(dir, { recursive: true, force: true }));
    const files: Array<{ number: number; path: string }> = [];
    for (const number of parents) {
      const spec = yield* viewIssueRetrying(number);
      if (!spec) {
        gaps.push(`Parent spec #${number} could not be loaded.`);
        continue;
      }
      if (!isTrustedParentSpec(spec, policy)) {
        gaps.push(`Parent spec #${number} was not loaded: its author is not trusted.`);
        continue;
      }
      const file = path.join(dir, `${number}.md`);
      yield* Effect.sync(() => {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(file, formatParentSpec(policy, spec));
      });
      files.push({ number, path: file });
    }
    return { files, gaps };
  });
}

/**
 * Writes the PR's description and linked issue text, without the brief's size and count limits
 * (within `MAX_REFERENCE_LOOKUPS`), beside the review worktree. Yields the file, or `undefined` when
 * a lookup or the write fails: the reviewer then writes the spec itself, from the brief.
 */
function writeReviewSpecForReview(
  policy: RepoPolicy,
  pr: GhPrSummary,
  worktreePath: string,
): T3WorkflowTypes.Effect<string | undefined> {
  return Effect.gen(function* () {
    const { context, lookupFailed } = yield* collectLinkedIssues(
      policy,
      extractClosingIssueNumbers(policy, pr.body),
      pr,
      { uncut: true },
    );
    return yield* Effect.sync(() => {
      const file = reviewSpecFileFor(worktreePath);
      try {
        // An earlier attempt's file must not pass for this one's.
        fs.rmSync(file, { force: true });
        if (lookupFailed) return undefined;
        fs.writeFileSync(file, formatReviewSpec(pr, context));
        return file;
      } catch {
        return undefined;
      }
    });
  });
}

/**
 * Writes the defects recorded for the PR, with their bodies, beside the review worktree: they are too
 * long to inline. Yields the file, or `undefined` when none are recorded.
 */
function writeRecordedNewIssuesForReview(
  policy: RepoPolicy,
  prNumber: number,
  worktreePath: string,
): T3WorkflowTypes.Effect<string | undefined> {
  return Effect.gen(function* () {
    const recorded = yield* formatRecordedNewIssues(policy, prNumber);
    if (recorded === null) return undefined;
    const file = recordedIssuesFileFor(worktreePath);
    yield* Effect.sync(() => fs.writeFileSync(file, recorded));
    return file;
  });
}

/**
 * Version 2 waits for every head check to settle before review and before merge. Version 3 also
 * reads the checks in the step that merges, and asks before merging over a failed one. Version 4
 * starts a CI fix only once a check is listed as failed. Version 5 merges one PR per repo at a
 * time, and updates the branch and re-runs its checks when the base gained commits they never ran
 * against. Version 6 keeps its turn to merge while those checks run, so no other PR merges in between
 * and makes them stale again. Version 7 retries an agent whose turn was cut short. Version 8
 * also merges in that turn when the base changed lines next to the PR's own, instead of reviewing the
 * PR again. Version 9 allows more branch updates and conflict fixes before it asks the owner, and asks
 * where earlier versions stopped with the PR still open: a failed fix, a blocked push, checks that never
 * finish, or too many rounds. Version 10 gives a conflict fix the linked issue, the owner's PR
 * comments, and the open advisory findings, and has it follow rules the merge brings in. Version 11
 * gives up its merge turn, at most twice per PR, when a job gets no runner. Version 12 re-runs a job,
 * at most twice per head, that GitHub leaves unfinished after it has a conclusion. Version 13 keeps a
 * passing review when the PR only took in its base since, with no conflict outside Cargo.lock and no
 * package there that neither side had. Version 14 reviews a trusted author's PR while its checks still
 * run, and waits for them after the review. Version 15 passes linked issue context and owner PR
 * comments to CI fixes, automatically re-runs failed checks once per head after a clean base merge
 * over a prior passing review, and accepts a bounded `rerun_ci` outcome from CI fixes for unrelated
 * flakes. Version 16 persists non-empty operator answers from `Needs You` asks per PR, loads them
 * alongside trusted owner PR comments before review cache lookup (folding both into
 * `reviewContextKey`), and forwards both into `buildReviewBrief`'s trusted `### Owner Decisions`
 * section. Version 17 settles checks without launching `fix-ci` or `fix-conflict` (stuck/abandoned
 * check reruns may still occur) inside `escalate-review` when review-budget escalation fires while
 * checks are still pending, omits the `merge` override choice unless checks settle green, folds
 * conflict or failed-check details into `escalate-review` and into `reviewFixDetails` on
 * `grant_round`, and keeps `retry` from launching `fix-ci` or `fix-conflict` while the head is
 * unchanged. Version 18 counts the automatic flake rerun and the agent-requested one separately, so a
 * CI fix can still rerun a head the workflow already reran. Version 19 files the new issues of a CI
 * fix that asks for a rerun or for the owner at once, since the flake they describe can block the merge
 * that would file them, and keeps the findings of a fix that needs the owner or asked for a rerun it
 * may not have. Version 20 settles checks (or reports an uncovered failure) after a wait timeout
 * when a workflow run's configured `gateCheck` passed (so a stuck job with conclusion `success` that
 * T3's wait still treats as pending does not wait 90 minutes). Version 21 coordinates a repo's merge
 * turn in `T3.store` ahead of `within("merge:<policy.id>", { limit: 1 }, ...)` by transitive open
 * waiting tickets across `blocked_by` links and file-overlap holds, with starvation protection
 * (`MAX_MERGE_PASS_OVERS`), durable `T3.wait`/`T3.signal` wake-ups, and inactive-run pruning /
 * `onEnd` cleanup. Version 22 reuses a cached `changes` review when the PR only cleanly merged
 * `origin/<baseRefName>` since (matching `baseRefName` and `contextKey`, gated on
 * `ownerCommentsLoaded`, via a journaled `step.try` around `onlyMergedBaseSince`). Version 23
 * clears the per-PR pending head-move claim via a journaled `step.try` immediately when
 * `update-branch-*` fails, so the escalated ask does not hold a wildcard claim against a human
 * push (all versions record the claim inside existing push/update-branch steps and release it on
 * `onEnd`). Version 24 files remaining unfiled `newIssues` via a journaled `step.try` immediately
 * after a trusted or Renovate review completes. Earlier versions stay registered
 * until their runs finish: T3 replays a run from the top, so a check read its journal never
 * recorded would run live, and could start a fix agent ahead of the owner's recorded answer.
 */
export function registerPrLifecycleWorkflow(
  registry: WorkflowRegistry,
  version: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15 | 16 | 17 | 18 | 19 | 20 | 21 | 22 | 23 | 24 = 24,
) {
  const settleGates = version >= 2;
  const guardMerges = version >= 3;
  const confirmFailures = version >= 4;
  const guardBase = version >= 5;
  const holdMergeTurn = version >= 6;
  const retryInterrupted = version >= 7;
  const acceptCleanMerges = version >= 8;
  const askBeforeStopping = version >= 9;
  const briefConflictFixes = version >= 10;
  const yieldWithoutRunner = version >= 11;
  const mayRerunStuckJobs = version >= 12;
  const carryBaseMerges = version >= 13;
  const reviewWhileChecksRun = version >= 14;
  const handleCiFlakes = version >= 15;
  const forwardOperatorDecisions = version >= 16;
  const settleEscalationWithoutFix = version >= 17;
  const splitFlakeReruns = version >= 18;
  const fileCiIssuesAtOnce = version >= 19;
  const settleOnPassingGate = version >= 20;
  const prioritizeMergeTurn = version >= 21;
  const carryChangesAcrossBaseMerges = version >= 22;
  const clearFailedUpdateBranchClaim = version >= 23;
  const fileReviewedIssues = version >= 24;
  const maxBaseUpdates = version >= 9 ? MAX_BASE_UPDATES : MAX_BASE_UPDATES_BEFORE_V9;
  const conflictAttempts = version >= 9 ? MAX_CONFLICT_FIXES : DEFAULT_BUDGETS.conflictAttempts;
  const {
    workflow,
    step,
    ask,
    within,
    title,
    tags,
    subject,
    stop,
    skip,
    start,
    runs,
    store,
    pullRequests,
    sleep,
  } = T3;

  const PrSnapshotSchema = Schema.Struct({
    number: Schema.Number,
    title: Schema.String,
    body: Schema.String,
    url: Schema.String,
    state: Schema.String,
    isDraft: Schema.Boolean,
    author: Schema.String,
    isCrossRepository: Schema.optional(Schema.Boolean),
    headRefName: Schema.String,
    headRefOid: Schema.String,
    baseRefName: Schema.String,
    mergeable: Schema.String,
    updatedAt: Schema.String,
    labels: Schema.Array(Schema.String),
  });

  const DiffInspectionSchema = Schema.Struct({
    headSha: Schema.String,
    patchId: Schema.String,
    changedFiles: Schema.Array(Schema.String),
    /** Elevated-Review Paths (journaled under the pre-rename field name). */
    protectedFiles: Schema.Array(Schema.String),
    renovateExempt: Schema.Boolean,
    // Absent in journals from before the hard floor; the gate then applies the legacy rule.
    hardFloorReasons: Schema.optional(Schema.Array(Schema.String)),
  });

  const ReviewRiskSchema = Schema.Struct({
    level: Schema.Literals(["low", "medium", "high"]),
    rationale: Schema.String,
  });

  const FindingSeveritySchema = Schema.Literals(["blocking", "advisory"]);

  const ReviewFindingSchema = Schema.Struct({
    id: Schema.String,
    severity: FindingSeveritySchema,
    file: Schema.optional(Schema.String),
    line: Schema.optional(Schema.Number),
    scenario: Schema.String,
    fix: Schema.String,
  });

  const ReviewOutcomeSchema = Schema.Struct({
    verdict: Schema.Literals(["pass", "changes", "human", "incomplete"]),
    summary: Schema.String,
    // Plain strings in journals from before severities; they count as blocking findings.
    findings: Schema.Union([Schema.Array(ReviewFindingSchema), Schema.Array(Schema.String)]),
    runNotes: Schema.String,
    risk: Schema.optional(ReviewRiskSchema),
    /** What an `incomplete` review could not cover, and why. */
    gaps: Schema.optional(Schema.Array(Schema.String)),
    /** Why a `human` verdict needs the owner. Informational: it never changes the verdict. */
    humanReason: Schema.optional(
      Schema.Literals([
        "product_decision",
        "breaking_public_contract",
        "security_or_trust_boundary",
        "irreversible_data_change",
        "spec_conflict",
        "dependency_major_breaking",
      ]),
    ),
    /** The option the reviewer recommends for a `human` verdict, shown in the merge ask. */
    recommendedOption: Schema.optional(Schema.String),
    /** Facts other open tickets need, posted on them when the PR merges. */
    followUps: Schema.optional(FollowUpsSchema()),
    /** Existing defects no ticket covers, filed as issues when the PR merges. */
    newIssues: Schema.optional(NewIssuesSchema()),
    /** Recorded new issues that another open issue covers, which are then not filed. */
    coveredNewIssues: Schema.optional(CoveredNewIssuesSchema()),
    /** Recorded new issues the PR has since fixed: dropped, or rewritten when a `body` is given. A filed one gets a comment. */
    revisedNewIssues: Schema.optional(RevisedNewIssuesSchema()),
  });

  const DispositionStatusSchema = Schema.Literals(["fixed", "disputed", "out_of_scope"]);

  const ReviewLedgerSchema = Schema.Struct({
    reviews: Schema.Number,
    reviewedSha: Schema.String,
    reviewerProvider: Schema.optional(Schema.String),
    findings: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        severity: FindingSeveritySchema,
        file: Schema.optional(Schema.String),
        line: Schema.optional(Schema.Number),
        scenario: Schema.String,
        fix: Schema.String,
        status: Schema.Literals(["open", "resolved", "not_reported"]),
        firstReview: Schema.Number,
        fixAttempts: Schema.Number,
        disposition: Schema.optional(
          Schema.Struct({ status: DispositionStatusSchema, evidence: Schema.String }),
        ),
      }),
    ),
    lastReview: Schema.optional(
      Schema.Struct({
        headSha: Schema.String,
        contextKey: Schema.optional(Schema.String),
        baseRefName: Schema.optional(Schema.String),
        verdict: Schema.Literals(["pass", "changes", "human"]),
        summary: Schema.String,
        findings: Schema.Array(ReviewFindingSchema),
        risk: Schema.optional(ReviewRiskSchema),
      }),
    ),
  });

  const FixBudgetSchema = Schema.Struct({
    ciFixesUsed: Schema.Number,
    reviewFixesUsed: Schema.Number,
    conflictFixesUsed: Schema.Number,
    ciGranted: Schema.Number,
    reviewGranted: Schema.Number,
    conflictGranted: Schema.Number,
  });

  const ReviewWorktreeSchema = Schema.Struct({
    worktreePath: Schema.String,
    headSha: Schema.String,
    baseRubricDir: Schema.optional(Schema.String),
    baseRubricFiles: Schema.optional(Schema.Array(Schema.String)),
    baseRubricIndex: Schema.optional(Schema.String),
    parentSpecs: Schema.optional(
      Schema.Struct({
        files: Schema.Array(Schema.Struct({ number: Schema.Number, path: Schema.String })),
        gaps: Schema.Array(Schema.String),
      }),
    ),
    recordedIssuesFile: Schema.optional(Schema.String),
    specFile: Schema.optional(Schema.String),
  });

  const ReviewCiCheckSchema = Schema.Struct({
    name: Schema.String,
    state: Schema.String,
    bucket: Schema.optional(Schema.String),
    link: Schema.optional(Schema.String),
  });

  const MergeBlockerSchema = Schema.Struct({
    kind: Schema.Literals(["failing", "pending", "unreadable", "stale_base"]),
    names: Schema.Array(Schema.String),
  });

  const FixOutcomeSchema = Schema.Struct({
    outcome: Schema.Literals(["fixed", "needs_info", "rerun_ci"]),
    branch: Schema.String,
    headSha: Schema.String,
    summary: Schema.String,
    question: Schema.optional(Schema.String),
    runNotes: Schema.String,
    /** The whole PR description, corrected, when the fix made a statement in it false. */
    prBody: Schema.optional(Schema.String),
    /** Review fixes: the fixer's claim for each blocking finding id. */
    dispositions: Schema.optional(
      Schema.Array(
        Schema.Struct({ id: Schema.String, status: DispositionStatusSchema, evidence: Schema.String }),
      ),
    ),
    /** Both as in `ReviewOutcomeSchema`, but a CI fix can have its new issues filed at once. */
    followUps: Schema.optional(FollowUpsSchema()),
    newIssues: Schema.optional(NewIssuesSchema()),
  });

  const LastPassSchema = Schema.Struct({
    headSha: Schema.String,
    patchId: Schema.String,
    passedAt: Schema.String,
    risk: Schema.optional(ReviewRiskSchema),
    /** The base this patch passed against; absent in passes saved before this field. */
    baseRefName: Schema.optional(Schema.String),
    /** An operator merged over a `changes` review: no review passed this patch, so it never carries. */
    overridden: Schema.optional(Schema.Boolean),
  });

  /** Re-runs (stuck jobs or flaky checks) spent on one head. */
  const HeadRerunsSchema = Schema.Struct({
    headSha: Schema.String,
    reruns: Schema.Number,
  });

  const HeadFlakeRerunsSchema = Schema.Struct({
    headSha: Schema.String,
    reruns: Schema.Number,
    /** The kind of each rerun, written from version 18. An older entry names none. */
    kinds: Schema.optional(Schema.Array(Schema.Literals(["auto", "agent"]))),
  });

  const RerunChecksSchema = Schema.Struct({
    pending: Schema.Number,
    rerunRunIds: Schema.Array(Schema.String),
    refused: Schema.Number,
  });

  const PrePublishSchema = Schema.Struct({
    ok: Schema.Boolean,
    reason: Schema.String,
    commitsAhead: Schema.Number,
    changedFiles: Schema.Array(Schema.String),
    protectedFiles: Schema.Array(Schema.String),
    hasConflictMarkers: Schema.Boolean,
  });

  const OperatorDecisionSchema = makeOperatorDecisionSchema();

  return workflow(
    "pr-lifecycle",
    {
      version,
      payload: PrTargetPayloadSchema(),
      resumeAfter: WORKFLOW_RESUME_AFTER,
      concurrency: 32,
      asks: {
        external: "Untrusted external PR",
        merge: "Approve PR merge",
        escalate: "PR needs human intervention",
      },
      onEnd: (payload, end) =>
        Effect.gen(function* () {
          const policy = getRepoPolicy(payload.repo);
          if (!policy) return;
          yield* cleanupRunReviewWorktrees(policy, payload.prNumber, end.id);
          yield* clearPendingPrHeadMoveIfOwned(policy.id, payload.prNumber, end.id);
          if (prioritizeMergeTurn) {
            yield* releaseMergeTurnOnEnd(policy, end.id);
          }
          if (end.outcome !== "stopped") return;
          // The dispatcher leaves an executing run's issues alone, and by the time the run stops (often
          // after a long agent step) its closed PR may have aged out of the dispatcher's window. So any
          // stop with the PR closed hands its issues to a human here, best-effort like the dispatcher.
          const endedPr = yield* tryViewPr(policy.repo, payload.prNumber);
          if (endedPr?.state === "CLOSED") {
            yield* releaseLinkedIssuesOfEndedPr(policy, endedPr, "CLOSED");
          }
          yield* recordRunNote(policy.id, {
            runId: end.id,
            repo: policy.repo,
            stage: "pr",
            targetRef: `PR #${payload.prNumber}`,
            outcome: "stopped",
            notes: end.reason || "PR lifecycle stopped before merge",
            fixRounds: 0,
          });
          yield* maybeStartRetroIfDue(registry.retro, policy);
        }),
    },
    Effect.fn(function* (payload: PrTargetPayload, run) {
      const policy = getRepoPolicy(payload.repo);
      if (!policy) return yield* skip(`unmanaged repo ${payload.repo}`);

      yield* title(`PR ${policy.id}#${payload.prNumber}`);
      yield* tags(["pr", policy.id]);

      const initialPr = yield* step(
        "load-pr-initial",
        { returns: PrSnapshotSchema, retry: { times: 2, schedule: Schedule.exponential("2 seconds") } },
        viewPr(policy.repo, payload.prNumber),
      );
      yield* subject(initialPr.url);

      if (initialPr.state !== "OPEN" || initialPr.isDraft) {
        return yield* skip(
          `PR #${initialPr.number} is ${initialPr.isDraft ? "draft" : initialPr.state}`,
        );
      }

      // Snapshots journaled before `isCrossRepository` joined the schema decode without it, and an
      // unknown origin counts as a fork: a same-repo Renovate PR then got 0 fix rounds and escalated
      // red CI as "0/0 auto-fixes used". Read the origin afresh instead of failing closed on a gap.
      const isCrossRepository =
        initialPr.isCrossRepository ??
        (yield* step(
          "load-pr-origin",
          { returns: Schema.Boolean, retry: { times: 2, schedule: Schedule.exponential("2 seconds") } },
          Effect.gen(function* () {
            return (yield* viewPr(policy.repo, payload.prNumber)).isCrossRepository;
          }),
        ));
      let pr: GhPrSummary = { ...initialPr, isCrossRepository };

      const trustedAuthor = isTrustedPrAuthor(pr, policy);
      const renovateAuthor = isRenovateBot(pr.author);
      // Trusted authors and same-repo Renovate PRs get agent fix rounds; everyone else gets none.
      const canAutoFix = trustedAuthor || canAutoFixRenovatePr(pr);
      const budgets = { ...agentFixBudgets(pr, policy), conflictAttempts: canAutoFix ? conflictAttempts : 0 };

      if (!trustedAuthor && !renovateAuthor) {
        const externalDecision = yield* ask("approve-external-pr", {
          kind: "external",
          title: `External PR ${policy.id}#${pr.number} by @${pr.author}: run read-only review?`,
          choices: [
            { value: "review", description: "Run read-only review (will never auto-merge)" },
            { value: "skip", description: "Skip external PR" },
          ],
          links: [{ label: `${policy.repo}#${pr.number}`, url: pr.url }],
          timeout: "7 days",
        });
        if (Option.isNone(externalDecision) || externalDecision.value.choice !== "review") {
          return yield* stop(`external PR #${pr.number} skipped`);
        }
      }

      const LinkedIssuesInfoSchema = Schema.Union([
        Schema.String,
        Schema.Struct({
          context: Schema.String,
          labels: Schema.Array(Schema.String),
          linkedNumbers: Schema.optional(Schema.Array(Schema.Number)),
        }),
      ]);

      let linkedNumbers = extractClosingIssueNumbers(policy, pr.body);
      // Accept legacy string journals from runs started before arch-review added `labels`.
      const linkedIssuesInfo = yield* step(
        "load-linked-issues",
        { returns: LinkedIssuesInfoSchema },
        loadLinkedIssuesForReview(policy, linkedNumbers, pr),
      );
      let linkedIssueContext =
        typeof linkedIssuesInfo === "string" ? linkedIssuesInfo : linkedIssuesInfo.context;
      let linkedIssueLabels =
        typeof linkedIssuesInfo === "string" ? [] : linkedIssuesInfo.labels;
      // A result journaled without `linkedNumbers` keeps the unfiltered list its run started with.
      if (typeof linkedIssuesInfo !== "string") linkedNumbers = linkedIssuesInfo.linkedNumbers ?? linkedNumbers;

      let activeThread: T3WorkflowTypes.AgentThread | undefined = payload.implementThreadId
        ? { threadId: payload.implementThreadId }
        : undefined;
      let activeThreadProvider: ProviderRouteId | undefined = payload.implementProvider;
      const freshFixTarget = (branchSlug: string) => ({
        project: policy.projectPath,
        writableWorktree: {
          stage: "fix" as const,
          baseBranch: pr.headRefName,
          branchSlug,
        },
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
      });

      /**
       * The owner's PR comments for a fix brief. Best effort: a failed lookup leaves them out
       * rather than stopping the fix.
       */
      const loadOwnerPrComments = (name: string) =>
        Effect.gen(function* () {
          const loaded = yield* step.try(
            name,
            { returns: Schema.String },
            Effect.gen(function* () {
              return formatOwnerPrComments(policy, pr, yield* listPrComments(policy.repo, pr.number));
            }),
          );
          return loaded.outcome === "done" ? loaded.value : "";
        });

      /**
       * Runs a fix agent, continuing the active thread unless `fresh` is set. A continued thread
       * that fails for any reason but quota gets one more try in a fresh worktree before the run
       * gives up: the thread's own state (a stale worktree, a confused session) is the likely cause.
       */
      const runFixAgent = (input: {
        readonly name: string;
        readonly tier: "standard" | "strong";
        readonly seed: string;
        readonly branchSlug: string;
        readonly title: string;
        readonly brief: string;
        readonly fresh?: boolean;
      }) =>
        Effect.gen(function* () {
          const common = {
            tier: input.tier,
            seed: input.seed,
            title: input.title,
            brief: input.brief,
            returns: FixOutcomeSchema,
            timeout: "240 minutes",
            longChecks: true,
            retryInterrupted,
          };
          // A thread keeps its provider, so one on a route since switched off is not continued.
          const threadRouteOff =
            activeThreadProvider !== undefined && !isActiveRoute(activeThreadProvider);
          const thread = input.fresh || threadRouteOff ? undefined : activeThread;
          const attempt = yield* runAgentWithFallback({
            name: input.name,
            ...common,
            ...(thread
              ? { thread, threadProvider: activeThreadProvider }
              : freshFixTarget(input.branchSlug)),
          });
          if (attempt.outcome === "done" || !thread || isQuotaOrRateLimitError(attempt.reason)) {
            return attempt;
          }
          return yield* runAgentWithFallback({
            name: `${input.name}-fresh-retry`,
            ...common,
            ...freshFixTarget(`${input.branchSlug}-retry`),
          });
        });

      /**
       * Keeps an agent's follow-ups and new issues until the PR merges, or with `atOnce` files its new
       * issues at once. An external author's diff could steer what its reviewer writes, and both are
       * posted from the trusted account, so those are dropped.
       */
      const keepFollowUps = (
        source: string,
        stage: "fix" | "review",
        found: OutOfScopeFindings,
        {
          atOnce = false,
          mayWithdrawFix = false,
        }: {
          readonly atOnce?: boolean;
          /** A review of recorded defects that says nothing about one says that it is not fixed. */
          readonly mayWithdrawFix?: boolean;
        } = {},
      ) =>
        Effect.gen(function* () {
          if (!trustedAuthor && !renovateAuthor) return;
          // An issue this PR closes covers nothing: it closes at merge, taking the defect with it.
          const ownIssues = extractWorkflowPrIssueNumbers(policy, pr);
          const coveredNewIssues = found.coveredNewIssues?.filter((c) => !ownIssues.includes(c.issueNumber));
          const { followUps, newIssues, revisedNewIssues } = found;
          const foundNothing = ![followUps, newIssues, coveredNewIssues, revisedNewIssues].some((list) => list?.length);
          if (foundNothing && !mayWithdrawFix) return;
          yield* step(
            `save-follow-ups-${source}`,
            { returns: Schema.Void },
            saveFollowUps(policy, pr.number, stage, { ...found, coveredNewIssues }, { atOnce }),
          );
          if (!atOnce || !newIssues?.length) return;
          // A failure never blocks the fix round: what is not filed here is filed at merge.
          yield* step.try(
            `file-new-issues-${source}`,
            { returns: Schema.Void },
            fileNewIssuesAtOnce(policy, pr.number, newIssues),
          );
        });

      /**
       * The PR as a fix starts: its description can have been edited since the round loaded it,
       * across CI waits, a review, or a days-long ask. A failed read keeps the round's snapshot.
       */
      const loadFixPr = (source: string) =>
        Effect.gen(function* () {
          if (!canCorrectPrDescription(policy, pr)) return pr;
          const loaded = yield* step.try(
            `load-fix-pr-body-${source}`,
            { returns: Schema.String },
            Effect.gen(function* () {
              return (yield* viewPr(policy.repo, pr.number)).body;
            }),
          );
          return loaded.outcome === "done" ? { ...pr, body: loaded.value } : pr;
        });

      /**
       * Publishes a pushed fix's corrected description. It never fails the fix round: a Run Note
       * says why the old description stayed. Steps run only for a fix that returned one, so a
       * journal from before `prBody` replays unchanged.
       */
      const correctPrDescription = (source: string, fixPr: GhPrSummary, prBody: string | undefined) =>
        Effect.gen(function* () {
          if (!prBody?.trim() || !canCorrectPrDescription(policy, fixPr)) return;
          const published = yield* step.try(
            `publish-pr-body-${source}`,
            { returns: Schema.String },
            publishPrBodyCorrection(policy, fixPr, prBody),
          );
          const kept =
            published.outcome === "done" ? published.value : `the update failed: ${published.reason}`;
          if (!kept) return;
          yield* step(
            `note-pr-body-${source}`,
            { returns: Schema.Void },
            recordRunNote(policy.id, {
              runId: run.id,
              repo: policy.repo,
              stage: "fix",
              targetRef: `PR #${pr.number}`,
              outcome: "pr-body-kept",
              notes: `Kept the description of PR #${pr.number}: ${kept}.`,
              fixRounds: ciFixesUsed + reviewFixesUsed + conflictFixesUsed,
            }),
          );
        });

      /**
       * Keeps a finished fix's Run Notes for `retro`. Callers record them before the pre-publish guard, so
       * a fix the guard refuses keeps them too. A run journaled without this step runs it on replay, which
       * only writes the note.
       */
      const noteFixRunNotes = (
        kind: "ci" | "review" | "conflict" | "owner",
        round: number,
        attempt: number,
        fix: { readonly runNotes: string; readonly summary: string },
        outcomeOverride?: string,
      ) =>
        step(
          `note-${kind}-fix-${round}`,
          { returns: Schema.Void },
          recordRunNote(policy.id, {
            runId: run.id,
            repo: policy.repo,
            stage: "fix",
            targetRef: `PR #${pr.number}`,
            outcome: outcomeOverride ?? `${kind}-fix-${attempt}`,
            notes: fix.runNotes || fix.summary.slice(0, 400),
            fixRounds: ciFixesUsed + reviewFixesUsed + conflictFixesUsed,
          }),
        );

      const loadReviewLedger = (name: string) =>
        step(
          name,
          { returns: Schema.NullOr(ReviewLedgerSchema) },
          Effect.gen(function* () {
            const saved = yield* store.entry(reviewLedgerKey, ReviewLedgerSchema).get;
            return Option.isSome(saved) ? saved.value : null;
          }),
        );

      const loadRecordedNewIssues = (source: string) =>
        step(
          `load-recorded-new-issues-${source}`,
          { returns: Schema.Array(Schema.String) },
          listRecordedNewIssues(policy, pr.number),
        );

      const prRef = { project: policy.projectPath, url: pr.url };
      const passStoreKey = `pr-pass/${policy.id}/${pr.number}`;
      const fixBudgetKey = `pr-fix-budget/${policy.id}/${pr.number}`;
      const reviewLedgerKey = `pr-review-ledger/${policy.id}/${pr.number}`;
      const baseUpdatesKey = `pr-base-updates/${policy.id}/${pr.number}`;
      const turnGiveUpsKey = `pr-turn-give-ups/${policy.id}/${pr.number}`;
      const stuckRerunsKey = `pr-stuck-reruns/${policy.id}/${pr.number}`;
      const flakeRerunsKey = `pr-flake-reruns/${policy.id}/${pr.number}`;
      const operatorDecisionsKey = prOperatorDecisionsKey(policy.id, pr.number);

      /**
       * Persists a non-empty operator answer from a workflow `ask(...)` prompt so subsequent
       * reviews (including across rounds and new runs on pushed heads) treat it as settled.
       */
      const recordOperatorDecision = (
        stage: string,
        answer: T3WorkflowTypes.AskAnswer,
        question: string,
      ) =>
        Effect.gen(function* () {
          if (!forwardOperatorDecisions) return;
          const entry = buildOperatorDecisionRecord(stage, answer, question);
          if (!entry) return;
          yield* step(
            `save-operator-decision-${stage}`,
            { returns: Schema.Void },
            appendOperatorDecision(policy.id, pr.number, entry),
          );
        });

      const pushFixBranch = (branch: string) =>
        Effect.gen(function* () {
          const fromHeadSha = pr.headRefOid;
          const pushed = yield* pushAndCreatePr(policy, {
            branch,
            title: pr.title,
            body: pr.body,
            existingPrNumber: pr.number,
            targetBranch: pr.headRefName,
            expectedRemoteSha: fromHeadSha,
            onBeforePush: (targetHeadSha) =>
              claimPendingPrHeadMove(policy.id, pr.number, {
                kind: "push",
                runId: run.id,
                fromHeadSha,
                targetHeadSha,
                expiresAt: Date.now() + PENDING_PUSH_HEAD_MOVE_TTL_MS,
              }),
            onPushFailed: () => clearPendingPrHeadMoveIfOwned(policy.id, pr.number, run.id),
          });
          yield* recordActivePrShaAndClearPendingMove({
            policyId: policy.id,
            prNumber: pr.number,
            runId: run.id,
            headSha: pushed.headSha,
            fromHeadSha,
          });
          yield* waitForChecksRegistration();
          return pushed;
        });

      yield* step(
        "claim-active-sha-initial",
        { returns: Schema.Void },
        claimInitialActivePrSha(policy.id, pr.number, run.id, pr.headRefOid),
      );

      // Fix rounds are spent per PR, not per run: a push (human, Renovate, or rebase) starts a new
      // run on the new head, which must not get a fresh budget.
      const savedBudget = yield* step(
        "load-fix-budget",
        { returns: FixBudgetSchema },
        Effect.gen(function* () {
          const saved = yield* store.entry(fixBudgetKey, FixBudgetSchema).get;
          return Option.isSome(saved) ? saved.value : EMPTY_FIX_BUDGET;
        }),
      );
      let ciFixesUsed = savedBudget.ciFixesUsed;
      let reviewFixesUsed = savedBudget.reviewFixesUsed;
      let conflictFixesUsed = savedBudget.conflictFixesUsed;
      let maxCiFixes = budgets.ciFixAttempts + savedBudget.ciGranted;
      let maxReviewFixes = budgets.reviewRounds + savedBudget.reviewGranted;
      let maxConflictFixes = budgets.conflictAttempts + savedBudget.conflictGranted;
      // A safety net on loop iterations: every fix is bounded by its budget, and every grant or
      // retry answer raises this too.
      let maxTotalLoops =
        DEFAULT_BUDGETS.ciFixAttempts +
        DEFAULT_BUDGETS.reviewRoundsHardCap +
        conflictAttempts +
        1;
      const saveFixBudget = (name: string) => {
        const budget: PrFixBudget = {
          ciFixesUsed,
          reviewFixesUsed,
          conflictFixesUsed,
          ciGranted: maxCiFixes - budgets.ciFixAttempts,
          reviewGranted: maxReviewFixes - budgets.reviewRounds,
          conflictGranted: maxConflictFixes - budgets.conflictAttempts,
        };
        return step(name, { returns: Schema.Void }, store.entry(fixBudgetKey, FixBudgetSchema).set(budget));
      };

      /**
       * Asks the owner where the run would otherwise end with the PR still open: nothing starts a new
       * run for an unchanged head, so the PR would wait unseen. Returns only when the owner wants the
       * run to go on. Never call it while holding the merge turn. Versions before 9 stop.
       */
      const askInsteadOfStopping = (
        name: string,
        problem: string,
        options: {
          readonly detail?: string;
          readonly retry: string;
          readonly again?: string;
          readonly recordDecision?: boolean;
        },
      ) =>
        Effect.gen(function* () {
          if (!askBeforeStopping) return yield* stop(problem);
          // The PR can have been merged or closed while an agent worked or checks ran.
          const state = yield* step(
            `verify-open-before-${name}`,
            { returns: Schema.String },
            getPrState(policy.repo, payload.prNumber),
          );
          if (state && state !== "OPEN") return yield* stop(problem);
          const detail = options.detail?.replace(/\s+/g, " ").trim();
          const decision = yield* ask(name, {
            kind: "escalate",
            title: `PR ${policy.id}#${pr.number}: ${problem}${detail ? `: ${detail}` : ""}`.slice(0, 300),
            choices: [
              ...(options.again ? [{ value: "grant_round", description: options.again }] : []),
              { value: "retry", description: options.retry },
              { value: "hold", description: "Stop workflow and leave PR open" },
            ],
            data: { problem, detail: options.detail ?? "" },
            links: [{ label: `${policy.repo}#${pr.number}`, url: pr.url }],
            timeout: "7 days",
          });
          if (Option.isNone(decision) || decision.value.choice === "hold") return yield* stop(problem);
          maxTotalLoops++;
          const note = decision.value.reason?.trim() ?? "";
          if (options.recordDecision) {
            yield* recordOperatorDecision(
              name,
              decision.value,
              detail ? `${problem}: ${detail}` : problem,
            );
          }
          return { choice: decision.value.choice, note };
        });

      /**
       * Runs a fix agent in a coding slot, and asks the owner when it fails or needs an answer. Returns
       * the finished fix, or undefined when the owner wants the PR checked again instead.
       */
      type RerunCiPolicy = "allow" | "budget_spent" | "unsupported";

      const runFixOrAsk = (
        input: Parameters<typeof runFixAgent>[0],
        problem: string,
        rerunCiPolicy: RerunCiPolicy = "unsupported",
      ) =>
        Effect.gen(function* () {
          let attemptInput = input;
          for (let again = 1; ; again++) {
            const fix = yield* withCodingSlot(policy.id, runFixAgent(attemptInput));
            if (
              fix.outcome === "done" &&
              (fix.value.outcome === "fixed" ||
                (rerunCiPolicy === "allow" && fix.value.outcome === "rerun_ci"))
            ) {
              return fix;
            }
            const rejectedRerun = fix.outcome === "done" && fix.value.outcome === "rerun_ci";
            if (fix.outcome === "done") {
              // Recorded before checking PR state or asking, so every needs_info attempt reaches retro
              // even on stop, close, or a pre-v9 run. A replayed run without this step writes it once.
              yield* step(
                `note-${attemptInput.name}-needs-info`,
                { returns: Schema.Void },
                recordRunNote(policy.id, {
                  runId: run.id,
                  repo: policy.repo,
                  stage: "fix",
                  targetRef: `PR #${pr.number}`,
                  outcome: `${attemptInput.name}-${rejectedRerun ? "rerun-ci-rejected" : "needs-info"}`,
                  notes: fix.value.runNotes || fix.value.summary.slice(0, 400),
                  fixRounds: ciFixesUsed + reviewFixesUsed + conflictFixesUsed,
                }),
              );
              // Before asking: the owner can take days to answer, or end the run.
              if (fileCiIssuesAtOnce) {
                yield* keepFollowUps(attemptInput.name, "fix", fix.value, {
                  // Only a CI fix can be offered a rerun, whether or not one is left for this head.
                  atOnce: rerunCiPolicy !== "unsupported",
                });
              }
            }
            const nowRecorded =
              fileCiIssuesAtOnce && fix.outcome === "done" && fix.value.newIssues?.length
                ? yield* loadRecordedNewIssues(attemptInput.name)
                : [];
            const rejectionReason =
              rerunCiPolicy === "budget_spent"
                ? "rerun budget already used for this head"
                : "not allowed for this fix stage";
            const question =
              fix.outcome === "done"
                ? rejectedRerun
                  ? `Agent requested rerun_ci, which is not allowed here (${rejectionReason}): ${fix.value.summary}`
                  : fix.value.question || fix.value.summary
                : "";
            const next = yield* askInsteadOfStopping(`escalate-${attemptInput.name}`, problem, {
              detail: fix.outcome === "done" ? question : fix.reason,
              again: "Run the fix agent again, with your note if you add one",
              retry: "I fixed it myself; re-check the PR",
              recordDecision: true,
            });
            if (next.choice !== "grant_round") return undefined;
            attemptInput = {
              ...input,
              name: `${input.name}-again-${again}`,
              branchSlug: `${input.branchSlug}-again-${again}`,
              // A fresh agent saw none of the exchange, so it gets every question with its answer.
              brief: [
                attemptInput.brief,
                question ? `An earlier agent on this fix asked: ${question}` : "",
                nowRecorded.length > 0
                  ? `Now recorded for this PR, under the same rules as the defects already recorded: ${nowRecorded.join("; ")}`
                  : "",
                next.note ? `Operator note: ${next.note}` : "",
              ]
                .filter(Boolean)
                .join("\n\n"),
              fresh: true,
            };
          }
        });

      /** For a fix the pre-publish guard refused to push. */
      const askAboutGuard = (source: string, reason: string) =>
        askInsteadOfStopping(`escalate-guard-${source}`, `pre-publish guard failed: ${reason}`, {
          retry: "Re-check the PR, which can start a new fix",
        });

      const readHeadChecks = (stepName: string) =>
        step(
          stepName,
          { returns: Schema.Array(ReviewCiCheckSchema) },
          getHeadChecks(policy, pr.number),
        );

      // Counted per PR: a new run on a pushed head must not start over.
      let turnGiveUps = yieldWithoutRunner
        ? yield* step(
            "load-turn-give-ups",
            { returns: Schema.Number },
            Effect.gen(function* () {
              const saved = yield* store.entry(turnGiveUpsKey, Schema.Number).get;
              return Option.isSome(saved) ? saved.value : 0;
            }),
          )
        : 0;
      /** More re-runs of abandoned jobs for the next round, in place of those a kept turn would have had. */
      let extraReruns = 0;
      const canGiveUpTurn = (holdsMergeTurn: boolean) =>
        yieldWithoutRunner && holdsMergeTurn && turnGiveUps < MAX_TURN_GIVE_UPS;
      /**
       * Counts one give-up against the PR's limit when one of `checks` gets no runner. On true the
       * caller must give up the merge turn, so that other PRs can merge meanwhile.
       */
      const tryGiveUpTurn = (label: string, checks: ReadonlyArray<ReviewCiCheck>) =>
        Effect.gen(function* () {
          const used = turnGiveUps + 1;
          const giveUp = yield* step(
            `find-job-without-runner-${label}`,
            { returns: Schema.Boolean },
            Effect.gen(function* () {
              if (!(yield* hasJobWithoutRunner(policy.repo, checks))) return false;
              yield* store.entry(turnGiveUpsKey, Schema.Number).set(used);
              return true;
            }),
          );
          if (giveUp) {
            turnGiveUps = used;
            extraReruns = MAX_STALLED_CHECK_RETRIES;
          }
          return giveUp;
        });

      /**
       * Re-runs the jobs behind `checks` that GitHub left unfinished after their conclusion, within the
       * limit per head. True when it re-ran one.
       */
      const rerunStuckChecks = (label: string, checks: ReadonlyArray<ReviewCiCheck>) =>
        Effect.gen(function* () {
          if (!mayRerunStuckJobs || !checks.some(isPendingCheck)) return false;
          return yield* step(
            `rerun-stuck-${label}`,
            { returns: Schema.Boolean },
            Effect.gen(function* () {
              const entry = store.entry(stuckRerunsKey, HeadRerunsSchema);
              let rerun = false;
              for (const job of yield* findStuckJobs(policy.repo, checks, policy.gateCheck)) {
                const saved = yield* entry.get;
                const used = Option.isSome(saved) && saved.value.headSha === job.headSha ? saved.value.reruns : 0;
                // A refused re-run costs nothing: the next look tries again.
                if (used >= MAX_STALLED_CHECK_RETRIES || !(yield* rerunActionsJob(policy.repo, job.jobId))) continue;
                yield* entry.set({ headSha: job.headSha, reruns: used + 1 });
                rerun = true;
              }
              return rerun;
            }),
          );
        });

      /**
       * Waits until every check on the PR's head has reached a terminal state, so review and merge
       * never rely on CI that is still queued or running. A failing or cancelled check, a conflict,
       * or a PR that is no longer open ends the wait early for the caller to route. Only a new head
       * (`awaitRegistration`) waits for checks to register; by the merge gate none means no CI. `label` keeps
       * step names distinct per call site and poll, so a replayed run reads its own journal. When checks
       * never finish it asks the owner, or returns `pending` if the run holds the merge turn or the
       * caller asks for that with `returnOnTimeout`. It also
       * returns `pending` when the run should give up that turn over a job without a runner. A job stuck
       * after its conclusion is re-run on the way, which starts the wait over.
       */
      const settleChecks = (
        label: string,
        awaitRegistration: boolean,
        overridden: ReadonlyArray<string> = [],
        holdsMergeTurn = false,
        returnOnTimeout = false,
      ) =>
        Effect.gen(function* () {
          let maxPolls = CHECKS_SETTLE_POLLS + (holdsMergeTurn ? MERGE_TURN_FAST_POLLS : 0);
          const returnsPending = returnOnTimeout || (askBeforeStopping && holdsMergeTurn);
          const askAboutChecks = (poll: number, problem: string, detail?: string) =>
            askInsteadOfStopping(`escalate-checks-${label}-${poll}`, problem, {
              detail,
              retry: "Wait for the checks again (re-run a stuck one on GitHub first)",
            });
          let registrationPolls = 0;
          let pendingSleeps = 0;
          let waitedMinutes = 0;
          for (let poll = 0; ; poll++) {
            const mayGiveUp = canGiveUpTurn(holdsMergeTurn);
            const waitInParts = mayGiveUp || mayRerunStuckJobs;
            const waitMinutes = !waitInParts
              ? CHECKS_WAIT_MINUTES
              : waitedMinutes === 0
                ? FIRST_WAIT_MINUTES
                : mayGiveUp
                  ? MERGE_TURN_NEXT_WAIT_MINUTES
                  : NEXT_WAIT_MINUTES;
            /** A re-run job gets the whole wait again, as an abandoned one does after its re-run. */
            const restartWait = () => {
              waitedMinutes = 0;
              maxPolls = Math.max(maxPolls, poll + CHECKS_SETTLE_POLLS);
            };
            const waited = yield* pullRequests.wait(
              poll === 0 ? `wait-checks-${label}` : `wait-checks-${label}-${poll}`,
              prRef,
              { until: "checks", timeout: `${waitMinutes} minutes` },
            );
            if (Option.isNone(waited)) {
              waitedMinutes += waitMinutes;
              const ranOut = waitedMinutes >= CHECKS_WAIT_MINUTES;
              // The last part looks too, or a job that stuck late would be left to the ask.
              if (waitInParts && (!ranOut || mayRerunStuckJobs)) {
                const unfinished = yield* readHeadChecks(`read-settle-checks-${label}-${poll}`);
                if (!(mayGiveUp && !ranOut && (yield* tryGiveUpTurn(`${label}-${poll}`, unfinished)))) {
                  if (yield* rerunStuckChecks(`${label}-${poll}`, unfinished)) {
                    restartWait();
                    continue;
                  }
                  if (
                    settleOnPassingGate &&
                    policy.gateCheck &&
                    hasPassingGateInRun(unfinished, policy.gateCheck)
                  ) {
                    const blocker = findMergeBlocker(unfinished, overridden, policy.gateCheck);
                    if (blocker === null || blocker.kind === "failing") {
                      return {
                        standing: {
                          state: "open",
                          checks:
                            blocker?.kind === "failing" || failedCheckNames(unfinished).length > 0
                              ? "failing"
                              : "passing",
                          mergeability: "unknown",
                          url: pr.url,
                        } as const,
                        assessment: (blocker?.kind === "failing"
                          ? "failing"
                          : "settled") as HeadChecksAssessment,
                      };
                    }
                  }
                  if (!ranOut) {
                    // The time limit bounds these waits, not the poll limit.
                    maxPolls++;
                    continue;
                  }
                }
              }
              if (returnsPending) {
                return {
                  standing: { state: "open", checks: "pending", mergeability: "unknown", url: pr.url } as const,
                  assessment: "pending" as HeadChecksAssessment,
                };
              }
              yield* askAboutChecks(poll, `timed out waiting for CI checks on PR #${pr.number}`);
              waitedMinutes = 0;
              maxPolls = poll + CHECKS_SETTLE_POLLS;
              continue;
            }
            waitedMinutes = 0;
            const standing = waited.value;
            // Version 1 journaled no check reads: it acts on the wait's standing alone.
            if (
              !settleGates ||
              standing.state !== "open" ||
              standing.mergeability === "conflicting" ||
              pr.mergeable === "CONFLICTING"
            ) {
              return { standing, assessment: "settled" as HeadChecksAssessment };
            }

            const headChecks = yield* readHeadChecks(`read-settle-checks-${label}-${poll}`);
            const assessment = assessHeadChecks(
              standing.checks,
              headChecks,
              awaitRegistration && registrationPolls < CHECKS_REGISTRATION_POLLS,
              overridden,
              policy.gateCheck,
            );
            // Also when the standing reads failing with no failed check: the caller then settles again.
            // A failed check goes to the CI fix instead, whose push starts every check over.
            if (
              findMergeBlocker(headChecks, overridden, policy.gateCheck)?.kind === "pending" &&
              (yield* rerunStuckChecks(`${label}-${poll}`, headChecks))
            ) {
              restartWait();
            }
            if (assessment === "settled" || assessment === "failing") return { standing, assessment };
            if (mayGiveUp && (yield* tryGiveUpTurn(`${label}-${poll}`, headChecks))) {
              return { standing, assessment: "pending" as HeadChecksAssessment };
            }

            if (poll >= maxPolls) {
              if (returnsPending) return { standing, assessment };
              yield* askAboutChecks(
                poll,
                `CI checks on PR #${pr.number} were still ${assessment} after waiting`,
                headChecks.filter(isPendingCheck).map((check) => check.name).join(", "),
              );
              maxPolls = poll + CHECKS_SETTLE_POLLS;
              continue;
            }
            if (assessment === "registering") {
              registrationPolls++;
              yield* step(
                `await-checks-registration-${label}-${poll}`,
                { returns: Schema.Void },
                waitForChecksRegistration(),
              );
            } else {
              const fast = holdsMergeTurn && pendingSleeps > 0 && pendingSleeps <= MERGE_TURN_FAST_POLLS;
              pendingSleeps++;
              yield* sleep(
                `checks-pending-sleep-${label}-${poll}`,
                fast ? MERGE_TURN_FAST_SLEEP : CHECKS_SETTLE_SLEEP,
              );
            }
          }
        });

      /** Where `settleChecks` left a head. */
      type SettledChecks = {
        readonly standing: T3WorkflowTypes.PullRequestStanding;
        readonly assessment: HeadChecksAssessment;
      };

      /** Whether the settled checks of an open, mergeable PR call for a CI fix. */
      const isCiFailing = (
        { standing, assessment }: SettledChecks,
        overridden: ReadonlyArray<string> = [],
      ) =>
        standing.state === "open" &&
        standing.mergeability !== "conflicting" &&
        pr.mergeable !== "CONFLICTING" &&
        // Under an override the wait still says failing; the assessment accounts for it.
        ((overridden.length === 0 && standing.checks === "failing") || assessment === "failing");

      /**
       * Re-runs Actions jobs GitHub abandoned without a runner, which no CI fix can repair, and
       * settles again, up to `maxReruns` times. Returns where the checks then stand;
       * checks that are not failing come back untouched.
       */
      const recoverAbandonedChecks = (
        label: string,
        initial: SettledChecks,
        overridden: ReadonlyArray<string> = [],
        holdsMergeTurn = false,
        maxReruns = MAX_STALLED_CHECK_RETRIES,
      ) =>
        Effect.gen(function* () {
          let settled = initial;
          let attempts = 0;
          for (let poll = 0; attempts < maxReruns && poll < CHECKS_SETTLE_POLLS; poll++) {
            if (!isCiFailing(settled, overridden)) break;
            const stalled = yield* step(
              `rerun-abandoned-${label}-${poll}`,
              { returns: RerunChecksSchema },
              rerunAbandonedChecks(policy, pr.number),
            );
            if (stalled.rerunRunIds.length > 0) {
              attempts++;
              yield* step(
                `rerun-registration-${label}-${poll}`,
                { returns: Schema.Void },
                waitForChecksRegistration(),
              );
            } else {
              if (stalled.refused === 0) break;
              // A refusal while other jobs of the run are still going costs no attempt.
              if (stalled.pending === 0) attempts++;
              if (canGiveUpTurn(holdsMergeTurn)) {
                const checks = yield* readHeadChecks(`read-refused-checks-${label}-${poll}`);
                if (yield* tryGiveUpTurn(`refused-${label}-${poll}`, checks)) break;
              }
              yield* sleep(`rerun-refused-sleep-${label}-${poll}`, CHECKS_SETTLE_SLEEP);
            }
            settled = yield* settleChecks(
              `rerun-${label}-${poll}`,
              false,
              overridden,
              askBeforeStopping && holdsMergeTurn,
            );
          }
          return settled;
        });

      /**
       * Whether `headSha` only merged `origin/${pr.baseRefName}` cleanly since the last passing
       * review recorded in `passStoreKey` (never an operator override, never across bases, and
       * never when a later review stands in between).
       */
      const hasOnlyMergedBaseSincePass = (headSha: string) =>
        Effect.gen(function* () {
          const prev = yield* store.entry(passStoreKey, LastPassSchema).get;
          if (Option.isNone(prev) || prev.value.overridden) return false;
          // Against another base the same head is another change.
          if (prev.value.baseRefName !== pr.baseRefName) return false;
          if (prev.value.headSha === headSha) return false;
          const reviews = yield* store.entry(reviewLedgerKey, ReviewLedgerSchema).get;
          const latestReviewSha = Option.isSome(reviews) ? reviews.value.reviewedSha : undefined;
          return yield* onlyMergedBaseSince(
            policy,
            pr,
            { headSha: prev.value.headSha, latestReviewSha },
            headSha,
          );
        });

      const readHeadFlakeReruns = () =>
        Effect.gen(function* () {
          const saved = yield* store.entry(flakeRerunsKey, HeadFlakeRerunsSchema).get;
          return Option.isSome(saved) && saved.value.headSha === pr.headRefOid ? saved.value : undefined;
        });

      /**
       * The reruns of the current head that count against `kind`. An entry that names no kinds may have
       * spent either one, so it counts against both.
       */
      const readFlakeRerunsUsed = (kind: FlakeRerunKind) =>
        Effect.gen(function* () {
          const spent = yield* readHeadFlakeReruns();
          if (!spent) return 0;
          if (!splitFlakeReruns || !spent.kinds) return spent.reruns;
          return spent.kinds.filter((k) => k === kind).length;
        });

      /**
       * Re-runs failed Actions runs on the current PR head once for a flake, waiting for in-progress
       * sibling jobs when GitHub refuses while a workflow run is still going (including when one
       * workflow run reran and another run's sibling is still pending). Records the spent `kind` of
       * re-run against `pr.headRefOid` atomically with the first successful re-run in this pass. Returns
       * true when any run was re-run or failures cleared while waiting for siblings.
       */
      const rerunFlakeChecks = (kind: FlakeRerunKind, label: string) =>
        Effect.gen(function* () {
          const rerunSoFar = new Set<string>();
          for (let poll = 0; poll < CHECKS_SETTLE_POLLS; poll++) {
            const startedPass = rerunSoFar.size > 0;
            const exclude = startedPass ? new Set(rerunSoFar) : undefined;
            const rerun = yield* step(
              `rerun-failed-checks-${label}-${poll}`,
              { returns: RerunChecksSchema },
              Effect.gen(function* () {
                if (!startedPass && (yield* readFlakeRerunsUsed(kind)) >= MAX_FLAKE_RERUNS_PER_HEAD) {
                  return { pending: 0, rerunRunIds: [], refused: 0 };
                }
                const res = yield* rerunFailedChecks(policy, pr.number, exclude);
                if (res.rerunRunIds.length > 0 && !startedPass) {
                  const spent = yield* readHeadFlakeReruns();
                  yield* store.entry(flakeRerunsKey, HeadFlakeRerunsSchema).set({
                    headSha: pr.headRefOid,
                    reruns: (spent?.reruns ?? 0) + 1,
                    ...(splitFlakeReruns ? { kinds: [...(spent?.kinds ?? []), kind] } : {}),
                  });
                }
                return res;
              }),
            );
            if (rerun.rerunRunIds.length > 0) {
              for (const runId of rerun.rerunRunIds) rerunSoFar.add(runId);
              yield* step(
                `rerun-failed-registration-${label}-${poll}`,
                { returns: Schema.Void },
                waitForChecksRegistration(),
              );
            }
            if (rerun.refused > 0 && rerun.pending > 0 && poll + 1 < CHECKS_SETTLE_POLLS) {
              yield* sleep(`rerun-failed-refused-sleep-${label}-${poll}`, CHECKS_SETTLE_SLEEP);
              continue;
            }
            return rerunSoFar.size > 0 || (poll > 0 && rerun.refused === 0);
          }
          return rerunSoFar.size > 0;
        });

      /**
       * The wait's standing can read failing while no check on the head has failed, as just after a
       * re-run, and a CI fix would have nothing to repair. Settles again until a failed check is
       * listed or the standing catches up. `mismatch` says what was read instead when neither
       * happens within MAX_STALLED_CHECK_RETRIES; checks still running cost no retry.
       */
      const confirmFailedCheck = (label: string, initial: SettledChecks) =>
        Effect.gen(function* () {
          let settled = initial;
          let retries = 0;
          for (let poll = 0; isCiFailing(settled); poll++) {
            const checks = yield* readHeadChecks(`confirm-failed-checks-${label}-${poll}`);
            if (failedCheckNames(checks).length > 0) break;
            const running = checks.some(isPendingCheck);
            if (running ? poll >= CHECKS_SETTLE_POLLS : retries >= MAX_STALLED_CHECK_RETRIES) {
              const mismatch = running
                ? "no check has failed and some are still running"
                : checks.length === 0
                  ? "its checks could not be read"
                  : "no check failed";
              return { ...settled, mismatch };
            }
            if (!running) retries++;
            yield* sleep(
              `unconfirmed-failure-sleep-${label}-${poll}`,
              running ? CHECKS_SETTLE_SLEEP : UNCONFIRMED_FAILURE_SLEEP,
            );
            const next = yield* settleChecks(`unconfirmed-${label}-${poll}`, false);
            settled = yield* recoverAbandonedChecks(`unconfirmed-${label}-${poll}`, next);
          }
          return { ...settled, mismatch: undefined };
        });

      // Counted per PR like the fix rounds, so a new run on a pushed head does not start over.
      let baseUpdatesUsed = guardBase
        ? yield* step(
            "load-base-updates",
            { returns: Schema.Number },
            Effect.gen(function* () {
              const saved = yield* store.entry(baseUpdatesKey, Schema.Number).get;
              return Option.isSome(saved) ? saved.value : 0;
            }),
          )
        : 0;

      /**
       * What was reviewed, and what the owner approved or overrode, at a head a base update then
       * replaced. It holds for the updated head alone, and only for the patch recorded here.
       */
      let heldApproval:
        | {
            readonly headSha: string;
            readonly patchId: string;
            readonly verdict: ReviewVerdict;
            readonly summary: string;
            readonly findings: ReadonlyArray<ReviewFinding>;
            readonly risk: ReviewRisk | undefined;
            readonly operatorApprovedMerge: boolean;
            readonly reasons: ReadonlyArray<string>;
          }
        | undefined;
      let pendingMergeRounds = 0;
      // The owner's note on a granted CI round, held until a CI fix uses it.
      let ciOperatorNote = "";
      // Once a CI fix triggered a rerun in this run, settle those checks before starting a review.
      let hadCiRerun = false;
      // After `retry` on a failing/conflicting `escalate-review`, defer checks on the same head so
      // `passChecks` cannot launch `fix-ci`/`fix-conflict` ahead of the open blocking findings.
      let deferChecksToEscalationHead = "";

      /** What the last `human` review asked the owner. The ledger does not keep it for a later round. */
      let lastHumanDecision:
        | { readonly headSha: string; readonly reason?: string; readonly recommendedOption?: string }
        | undefined;

      for (let round = 1; ; round++) {
        if (round > maxTotalLoops) {
          yield* askInsteadOfStopping(
            `escalate-rounds-${round}`,
            `PR #${pr.number} exceeded maximum lifecycle loops`,
            { retry: "Re-check the PR for another round" },
          );
        }
        /**
         * Whether a refused merge goes to the next round's conflict fix. From version 9 it always does:
         * conflict fixes have their own limit, and a merge retry cannot clear a conflict.
         */
        const goesToConflictFix = (mergeable: string) => {
          if (mergeable !== "CONFLICTING") return false;
          if (!askBeforeStopping) return round < maxTotalLoops;
          maxTotalLoops++;
          return true;
        };
        if (round > 1) {
          const reloadedPr = yield* step(
            `reload-pr-${round}`,
            { returns: PrSnapshotSchema },
            viewPr(policy.repo, payload.prNumber),
          );
          // A PR's origin never changes; keep the one resolved above if this snapshot predates it.
          pr = {
            ...reloadedPr,
            isCrossRepository: reloadedPr.isCrossRepository ?? pr.isCrossRepository,
          };
          if (pr.state !== "OPEN") {
            return yield* stop(`PR #${pr.number} is now ${pr.state}`);
          }
          linkedNumbers = extractClosingIssueNumbers(policy, pr.body);
          const refreshedIssues = yield* step(
            `reload-linked-issues-${round}`,
            { returns: LinkedIssuesInfoSchema },
            loadLinkedIssuesForReview(policy, linkedNumbers, pr),
          );
          linkedIssueContext =
            typeof refreshedIssues === "string" ? refreshedIssues : refreshedIssues.context;
          linkedIssueLabels =
            typeof refreshedIssues === "string" ? [] : refreshedIssues.labels;
          if (typeof refreshedIssues !== "string") linkedNumbers = refreshedIssues.linkedNumbers ?? linkedNumbers;
        }

        // 0. A PR whose net diff against base is empty (e.g. main already received the same work) has nothing
        // to review or merge: close it as superseded without CI wait, review, or a human ask.
        // Trusted/Renovate authors only; external PRs keep the explicit approval flow.
        if (trustedAuthor || renovateAuthor) {
          const diffIsEmpty = yield* step(
            `check-empty-diff-${round}`,
            { returns: Schema.Boolean },
            isPrDiffEmpty(policy, pr),
          );
          if (diffIsEmpty) {
            const superseding = yield* step(
              `find-superseding-pr-${round}`,
              { returns: Schema.Struct({ number: Schema.Number, url: Schema.String }) },
              Effect.gen(function* () {
                if (linkedNumbers.length === 0) return { number: 0, url: "" };
                const merged = yield* listRecentMergedPrs(policy.repo);
                const found = findSupersedingMergedPr(policy, merged, linkedNumbers, pr.number);
                return found ? { number: found.number, url: found.url } : { number: 0, url: "" };
              }),
            );
            const supersededBy = superseding.number > 0 ? `#${superseding.number}` : "";

            yield* step(
              `comment-superseded-${round}`,
              { returns: Schema.Void },
              pullRequests.comment(
                prRef,
                supersededBy
                  ? `Closing as superseded: this PR has no remaining changes against \`${pr.baseRefName}\` because ${supersededBy} already delivered the same work.`
                  : `Closing as superseded: this PR has no remaining changes against \`${pr.baseRefName}\`, so its work is already on the base branch.`,
              ),
            );
            yield* step(`close-superseded-${round}`, { returns: Schema.Void }, pullRequests.act(prRef, "close"));

            yield* step(
              `resolve-superseded-issues-${round}`,
              { returns: Schema.Void },
              Effect.gen(function* () {
                for (const issueNum of linkedNumbers.slice(0, 3)) {
                  const issue = yield* viewIssue(policy.repo, issueNum);
                  if (issue.state !== "OPEN") continue;
                  if (supersededBy) {
                    yield* editIssueLabels(policy.repo, issueNum, {
                      remove: ISSUE_CLAIM_LABELS,
                    });
                    yield* closeIssue(
                      policy.repo,
                      issueNum,
                      "completed",
                      `${WORKFLOW_COMMENT_PREFIXES.supersededPrClosed} delivered by ${supersededBy} (${superseding.url}); PR #${pr.number} was closed as superseded.`,
                    );
                  } else {
                    yield* commentOnIssue(
                      policy.repo,
                      issueNum,
                      `${WORKFLOW_COMMENT_PREFIXES.supersededPrClosed} PR #${pr.number} was closed as superseded (empty diff against \`${pr.baseRefName}\`), but no merged PR claiming this issue was found. Verify that the work is on \`${pr.baseRefName}\` before closing.`,
                    );
                  }
                }
              }),
            );

            yield* step(
              `note-superseded-${round}`,
              { returns: Schema.Void },
              recordRunNote(policy.id, {
                runId: run.id,
                repo: policy.repo,
                stage: "pr",
                targetRef: `PR #${pr.number}`,
                outcome: "superseded",
                notes: `Closed PR #${pr.number} with an empty diff against ${pr.baseRefName}${supersededBy ? `; superseded by ${supersededBy}` : "; no merged PR attributed"}.`,
                fixRounds: ciFixesUsed + reviewFixesUsed + conflictFixesUsed,
              }),
            );
            return {
              prNumber: pr.number,
              merged: false,
              superseded: true,
              fixRounds: ciFixesUsed + reviewFixesUsed,
            };
          }
        }

        const mergeConflictInstruction = `Merge \`origin/${pr.baseRefName}\` into the current worktree branch (for PR head \`${pr.headRefName}\`), resolve all conflicts cleanly without dropping intentional changes, and verify checks pass.`;
        const settleAndConfirmChecks = (label: string) =>
          Effect.gen(function* () {
            let headChecks = yield* settleChecks(label, true);
            if (settleGates) {
              const maxReruns = MAX_STALLED_CHECK_RETRIES + extraReruns;
              extraReruns = 0;
              headChecks = yield* recoverAbandonedChecks(label, headChecks, [], false, maxReruns);
            }
            return confirmFailures
              ? yield* confirmFailedCheck(label, headChecks)
              : { ...headChecks, mismatch: undefined };
          });

        /**
         * 1-3. Waits for the head's checks and deals with a conflict or a failed check. "next-round" means
         * the round is over: a fix was pushed, or the owner asked for another look.
         */
        const passChecks = (carriedCleanBaseMerge = false) =>
          Effect.gen(function* () {
            const escalateUnconfirmedFailure = (detail: string) =>
              Effect.gen(function* () {
                const problem = `reads as failing, but ${detail}`;
                const decision = yield* ask(`escalate-ci-unconfirmed-${round}`, {
                  kind: "escalate",
                  title: `CI on ${policy.id}#${pr.number} ${problem}`,
                  choices: buildEscalationChoices("ci", false),
                  links: [{ label: `${policy.repo}#${pr.number}`, url: pr.url }],
                  timeout: "7 days",
                });
                if (Option.isSome(decision) && decision.value.choice === "retry") {
                  maxTotalLoops++;
                  return "next-round" as const;
                }
                return yield* stop(`CI on PR #${pr.number} ${problem}; handed off to human`);
              });

            const { standing, assessment: checksAssessment, mismatch } =
              yield* settleAndConfirmChecks(`${round}`);
            if (standing.state !== "open") {
              return yield* stop(`PR #${pr.number} became ${standing.state} while waiting for checks`);
            }

            // 2. Handle merge conflicts (trusted and same-repo Renovate authors only; never execute untrusted
            // PR branches). Renovate stops rebasing a branch someone else committed to, so after any agent
            // fix the workflow owns conflict resolution; it merges the base in and fast-forward pushes.
            if (standing.mergeability === "conflicting" || pr.mergeable === "CONFLICTING") {
              let operatorNote = "";
              if (!canAutoFix || conflictFixesUsed >= maxConflictFixes) {
                const conflictAskTitle = canAutoFix
                  ? `PR ${policy.id}#${pr.number} has merge conflicts (${conflictFixesUsed}/${maxConflictFixes} fix rounds used)`
                  : `PR ${policy.id}#${pr.number} has merge conflicts`;
                const choice = yield* ask(`escalate-conflict-${round}`, {
                  kind: "escalate",
                  title: conflictAskTitle,
                  choices: buildEscalationChoices("conflict", canAutoFix),
                  links: [{ label: `${policy.repo}#${pr.number}`, url: pr.url }],
                  timeout: "7 days",
                });
                if (Option.isNone(choice) || choice.value.choice === "hold") {
                  return yield* stop("merge conflicts handed off to human");
                }
                if (choice.value.choice === "grant_round" && canAutoFix) {
                  maxConflictFixes += roundsToGrant(conflictFixesUsed, maxConflictFixes);
                  maxTotalLoops++;
                  operatorNote = choice.value.reason?.trim() ?? "";
                  yield* recordOperatorDecision(`escalate-conflict-${round}`, choice.value, conflictAskTitle);
                } else if (choice.value.choice === "retry") {
                  maxTotalLoops++;
                  yield* recordOperatorDecision(`escalate-conflict-${round}`, choice.value, conflictAskTitle);
                  return "next-round" as const;
                } else {
                  return yield* stop("merge conflicts handed off to human");
                }
              }

              conflictFixesUsed++;
              yield* saveFixBudget(`save-fix-budget-conflict-${round}`);
              // Advisory findings stay open in the ledger until the next review leaves them out, so this
              // fix returns no dispositions for them.
              let advisorySection = "";
              let conflictOwnerComments = "";
              if (briefConflictFixes) {
                const saved = yield* loadReviewLedger(`load-review-ledger-conflict-${round}`);
                advisorySection = formatAdvisorySection(
                  saved?.findings.filter((f) => f.status === "open") ?? [],
                  "Still open from earlier reviews. They are not blocking: fix one only when it is trivial and in scope.",
                );
                conflictOwnerComments = yield* loadOwnerPrComments(`load-owner-pr-comments-conflict-${round}`);
              }
              const conflictDetails =
                `${mergeConflictInstruction}${operatorNote ? `\n\nOperator note: ${operatorNote}` : ""}${advisorySection ? `\n\n${advisorySection}` : ""}`;
              const recordedNewIssues = yield* loadRecordedNewIssues(`conflict-${round}`);
              const fixPr = yield* loadFixPr(`conflict-${round}`);
              const conflictFix = yield* runFixOrAsk(
                {
                  name: `fix-conflict-${round}`,
                  tier: "standard",
                  seed: `${policy.repo}#${pr.number}:conflict:${round}`,
                  branchSlug: `pr-${pr.number}-conflict-${round}`,
                  title: `Resolve conflicts ${policy.id}#${pr.number}`,
                  brief: buildFixBrief(policy, fixPr, "conflict", conflictDetails, {
                    ...(briefConflictFixes
                      ? { linkedIssueContext, ownerPrComments: conflictOwnerComments, followMergedRules: true }
                      : {}),
                    recordedNewIssues,
                  }),
                },
                `conflict resolution failed on round ${round}`,
              );
              if (!conflictFix) return "next-round" as const;
              activeThread = conflictFix.thread;
              activeThreadProvider = conflictFix.provider ?? activeThreadProvider;
              yield* noteFixRunNotes("conflict", round, conflictFixesUsed, conflictFix.value);

              const guard = yield* step(
                `guard-conflict-${round}`,
                { returns: PrePublishSchema },
                checkPrePublishGuards(policy, conflictFix.value.branch),
              );
              if (!guard.ok) {
                yield* askAboutGuard(`conflict-${round}`, guard.reason);
                return "next-round" as const;
              }

              yield* step(
                `push-conflict-${round}`,
                { returns: Schema.Struct({ number: Schema.Number, url: Schema.String, headSha: Schema.String }) },
                pushFixBranch(conflictFix.value.branch),
              );
              yield* correctPrDescription(`conflict-${round}`, fixPr, conflictFix.value.prBody);
              yield* keepFollowUps(`conflict-${round}`, "fix", conflictFix.value);
              return "next-round" as const;
            }

            // 3. Handle failing CI checks.
            if (mismatch) {
              return yield* escalateUnconfirmedFailure(mismatch);
            }
            if (standing.checks === "failing" || checksAssessment === "failing") {
              // After a clean base merge over a prior passing review, auto-rerun failed checks
              // at most once per head SHA before spending a CI-fix agent round.
              if (handleCiFlakes && (trustedAuthor || renovateAuthor)) {
                const eligible = yield* step.try(
                  `check-auto-rerun-clean-base-${round}`,
                  { returns: Schema.Boolean, retry: { times: 2, schedule: Schedule.exponential("2 seconds") } },
                  Effect.gen(function* () {
                    if ((yield* readFlakeRerunsUsed("auto")) >= MAX_FLAKE_RERUNS_PER_HEAD) return false;
                    return carriedCleanBaseMerge || (yield* hasOnlyMergedBaseSincePass(pr.headRefOid));
                  }),
                );
                if (eligible.outcome === "done" && eligible.value) {
                  if (yield* rerunFlakeChecks("auto", `auto-${round}`)) {
                    let rerunSettled = yield* settleChecks(`auto-flake-${round}`, false);
                    rerunSettled = yield* recoverAbandonedChecks(`auto-flake-${round}`, rerunSettled);
                    const reconfirmed = yield* confirmFailedCheck(`auto-flake-${round}`, rerunSettled);
                    if (reconfirmed.standing.state !== "open") {
                      return yield* stop(
                        `PR #${pr.number} became ${reconfirmed.standing.state} while waiting for checks`,
                      );
                    }
                    if (reconfirmed.standing.mergeability === "conflicting") {
                      maxTotalLoops++;
                      return "next-round" as const;
                    }
                    if (reconfirmed.mismatch) {
                      return yield* escalateUnconfirmedFailure(reconfirmed.mismatch);
                    }
                    if (reconfirmed.standing.checks !== "failing" && reconfirmed.assessment !== "failing") {
                      return "settled" as const;
                    }
                  }
                }
              }

              const ciDetails = yield* step(
                `read-failed-checks-${round}`,
                { returns: Schema.String },
                getFailedChecksSummary(policy, pr.number),
              );

              if (!canAutoFix || ciFixesUsed >= maxCiFixes) {
                const ciAskTitle = `CI failed on ${policy.id}#${pr.number} (${ciFixesUsed}/${maxCiFixes} auto-fixes used)`;
                const ciDecision = yield* ask(`escalate-ci-${round}`, {
                  kind: "escalate",
                  title: ciAskTitle,
                  choices: buildEscalationChoices("ci", canAutoFix),
                  data: { failedChecks: ciDetails },
                  links: [{ label: `${policy.repo}#${pr.number}`, url: pr.url }],
                  timeout: "7 days",
                });
                if (Option.isNone(ciDecision) || ciDecision.value.choice === "hold") {
                  return yield* stop("CI failure escalated to human");
                }
                if (ciDecision.value.choice === "grant_round" && canAutoFix) {
                  maxCiFixes += roundsToGrant(ciFixesUsed, maxCiFixes);
                  maxTotalLoops++;
                  ciOperatorNote = ciDecision.value.reason?.trim() ?? "";
                  yield* recordOperatorDecision(`escalate-ci-${round}`, ciDecision.value, ciAskTitle);
                  // The ask can wait days: spend the granted round only if a check still reads failed.
                  if (confirmFailures) {
                    const latest = yield* readHeadChecks(`confirm-failed-checks-granted-${round}`);
                    if (failedCheckNames(latest).length === 0) {
                      yield* saveFixBudget(`save-fix-budget-grant-${round}`);
                      maxTotalLoops++;
                      return "next-round" as const;
                    }
                  }
                } else if (ciDecision.value.choice === "retry") {
                  maxTotalLoops++;
                  yield* recordOperatorDecision(`escalate-ci-${round}`, ciDecision.value, ciAskTitle);
                  return "next-round" as const;
                } else {
                  return yield* stop("CI failure escalated to human");
                }
              }

              ciFixesUsed++;
              yield* saveFixBudget(`save-fix-budget-ci-${round}`);
              const agentRerunsUsed = handleCiFlakes
                ? yield* step(
                    `load-flake-reruns-ci-${round}`,
                    { returns: Schema.Number },
                    readFlakeRerunsUsed("agent"),
                  )
                : 0;
              const canRerunCi = handleCiFlakes && agentRerunsUsed < MAX_FLAKE_RERUNS_PER_HEAD;
              const autoRerunsUsed =
                splitFlakeReruns && canRerunCi
                  ? yield* step(
                      `load-auto-rerun-ci-${round}`,
                      { returns: Schema.Number },
                      readFlakeRerunsUsed("auto"),
                    )
                  : 0;
              let rerunBudgetNote = "";
              if (handleCiFlakes && !canRerunCi) {
                // From version 18 a stored entry may not say who spent the rerun, so no cause is given.
                const cause = splitFlakeReruns ? "" : "failed checks were already rerun once on this head SHA; ";
                rerunBudgetNote = `Note: ${cause}\`rerun_ci\` is no longer available for this head — either fix the failure in scope or return \`needs_info\`.`;
              } else if (autoRerunsUsed > 0) {
                rerunBudgetNote =
                  "Note: failed checks were already rerun automatically on this head SHA; `rerun_ci` is still available to you for this head.";
              }
              const ciFixDetails = [
                ciDetails,
                ciOperatorNote ? `Operator note: ${ciOperatorNote}` : "",
                rerunBudgetNote,
              ]
                .filter(Boolean)
                .join("\n\n");
              ciOperatorNote = "";
              const ciOwnerComments = handleCiFlakes
                ? yield* loadOwnerPrComments(`load-owner-pr-comments-ci-${round}`)
                : "";
              const recordedNewIssues = yield* loadRecordedNewIssues(`ci-${round}`);
              const fixPr = yield* loadFixPr(`ci-${round}`);
              const ciFix = yield* runFixOrAsk(
                {
                  name: `fix-ci-${round}`,
                  tier: "standard",
                  seed: `${policy.repo}#${pr.number}:ci:${round}`,
                  branchSlug: `pr-${pr.number}-ci-${ciFixesUsed}`,
                  title: `Fix CI ${policy.id}#${pr.number} (round ${ciFixesUsed})`,
                  brief: buildFixBrief(policy, fixPr, "ci", ciFixDetails, {
                    ...(handleCiFlakes
                      ? { linkedIssueContext, ownerPrComments: ciOwnerComments }
                      : { allowRerunCi: false }),
                    sharedRerunBudget: !splitFlakeReruns,
                    holdNewIssuesForMerge: !fileCiIssuesAtOnce,
                    recordedNewIssues,
                  }),
                },
                `CI fix failed on round ${round}`,
                handleCiFlakes ? (canRerunCi ? "allow" : "budget_spent") : "unsupported",
              );
              if (!ciFix) return "next-round" as const;
              activeThread = ciFix.thread;
              activeThreadProvider = ciFix.provider ?? activeThreadProvider;
              if (ciFix.value.outcome === "rerun_ci") {
                yield* noteFixRunNotes("ci", round, ciFixesUsed, ciFix.value, "ci-rerun");
                yield* keepFollowUps(`ci-${round}`, "fix", ciFix.value, { atOnce: fileCiIssuesAtOnce });
                if (!(yield* rerunFlakeChecks("agent", `ci-${round}`))) {
                  yield* askInsteadOfStopping(
                    `escalate-ci-rerun-${round}`,
                    `could not rerun failed CI checks on round ${round}`,
                    {
                      detail: ciFix.value.summary,
                      retry: "Re-check CI on the PR",
                    },
                  );
                  return "next-round" as const;
                }
                ciFixesUsed = Math.max(0, ciFixesUsed - 1);
                yield* saveFixBudget(`save-fix-budget-ci-rerun-${round}`);
                hadCiRerun = true;
                maxTotalLoops++;
                return "next-round" as const;
              }
              yield* noteFixRunNotes("ci", round, ciFixesUsed, ciFix.value);

              const guard = yield* step(
                `guard-ci-${round}`,
                { returns: PrePublishSchema },
                checkPrePublishGuards(policy, ciFix.value.branch),
              );
              if (!guard.ok) {
                yield* askAboutGuard(`ci-${round}`, guard.reason);
                return "next-round" as const;
              }

              yield* step(
                `push-ci-${round}`,
                { returns: Schema.Struct({ number: Schema.Number, url: Schema.String, headSha: Schema.String }) },
                pushFixBranch(ciFix.value.branch),
              );
              yield* correctPrDescription(`ci-${round}`, fixPr, ciFix.value.prBody);
              yield* keepFollowUps(`ci-${round}`, "fix", ciFix.value);
              return "next-round" as const;
            }
            return "settled" as const;
          });

        // The review and the checks each take many minutes, so they run side by side. Once CI has failed
        // on a PR its checks go first again: a review of a head that CI then rejects is wasted.
        let reviewsFirst = false;
        if (
          reviewWhileChecksRun &&
          trustedAuthor &&
          ciFixesUsed === 0 &&
          !hadCiRerun &&
          pr.mergeable !== "CONFLICTING"
        ) {
          const pushedHead = yield* step(
            `read-pushed-head-${round}`,
            { returns: Schema.NullOr(Schema.String) },
            readPushedHeadForRun(policy.id, pr.number, run.id),
          );
          // Just after a push GitHub can still show the old head, which must not be reviewed again.
          if (pushedHead === null || pushedHead === pr.headRefOid) {
            const checks = yield* readHeadChecks(`read-early-checks-${round}`);
            reviewsFirst = checks.some(isPendingCheck) && !checks.some(isFailedCheck);
          }
        }
        const deferChecks =
          settleEscalationWithoutFix && deferChecksToEscalationHead === pr.headRefOid;
        deferChecksToEscalationHead = "";
        if (!reviewsFirst && !deferChecks && (yield* passChecks()) === "next-round") continue;
        let checksPassed = !reviewsFirst && !deferChecks;

        // 4. Inspect diff: Elevated-Review Paths, the merge hard floor, and patch-id carry-review.
        const inspection = yield* step(
          `inspect-diff-${round}`,
          { returns: DiffInspectionSchema },
          inspectPrDiff(policy, pr),
        );

        const samePatchPassed = yield* step(
          `check-carry-review-${round}`,
          { returns: Schema.Boolean },
          Effect.gen(function* () {
            if (!inspection.patchId) return false;
            const prev = yield* store.entry(passStoreKey, LastPassSchema).get;
            // An operator override is not a reviewed pass, so it never carries to a new head.
            return (
              Option.isSome(prev) && prev.value.patchId === inspection.patchId && !prev.value.overridden
            );
          }),
        );

        let baseMergesCarry = false;
        if (carryBaseMerges && !samePatchPassed && inspection.patchId) {
          // A check that fails leaves the PR to a review.
          const checked = yield* step.try(
            `check-base-merges-${round}`,
            { returns: Schema.Boolean, retry: { times: 2, schedule: Schedule.exponential("2 seconds") } },
            hasOnlyMergedBaseSincePass(inspection.headSha),
          );
          baseMergesCarry = checked.outcome === "done" && checked.value;
        }
        const carriedPass = samePatchPassed || baseMergesCarry;

        let verdict: ReviewVerdict = "pass";
        let reviewSummary = baseMergesCarry
          ? "Carried over prior passing review (only base merges since, with no conflict outside Cargo.lock)."
          : "Carried over prior passing review (verbatim patch-id match after base update).";
        let findings: ReadonlyArray<ReviewFinding> = [];
        // Reviews journaled before severities keep their old path (verdict as reported, no ladder).
        let legacyReview = false;
        let ledger: ReviewLedger | undefined;
        let risk: ReviewRisk | undefined;
        // Set only by a `human` review of this run; shown to the owner in the merge ask.
        let humanDecision: { readonly reason?: string; readonly recommendedOption?: string } | undefined;
        let operatorApprovedMerge = false;
        // Journals from before the hard floor carry no `hardFloorReasons`: keep their old
        // path-based gate, including the manual merge policy those repos had then, so a replayed
        // run reaches the same ask (and reads the answer given to it) instead of merging. Elevated
        // paths are not recomputed for them: in the repos that were already `auto`, that would add
        // asks a replayed run never journaled.
        const legacyInspection = inspection.hardFloorReasons === undefined;
        const elevatedFiles = legacyInspection ? [] : inspection.protectedFiles;
        const hardFloorReasons = legacyInspection
          ? [
              ...(inspection.protectedFiles.length > 0 && !inspection.renovateExempt
                ? [`protected paths touched: ${inspection.protectedFiles.join(", ")}`]
                : []),
              ...(LEGACY_MANUAL_POLICY_REPOS.includes(policy.id) ? ["repo merge policy was manual"] : []),
            ]
          : (inspection.hardFloorReasons ?? []);

        const approval =
          inspection.patchId &&
          heldApproval?.headSha === inspection.headSha &&
          heldApproval.patchId === inspection.patchId
            ? heldApproval
            : undefined;
        if (approval) {
          ({ verdict, summary: reviewSummary, findings, risk, operatorApprovedMerge } = approval);
        } else if (carriedPass && elevatedFiles.length > 0) {
          const carriedRisk = yield* step(
            `load-carried-risk-${round}`,
            { returns: Schema.NullOr(ReviewRiskSchema) },
            Effect.gen(function* () {
              const prev = yield* store.entry(passStoreKey, LastPassSchema).get;
              return Option.isSome(prev) ? (prev.value.risk ?? null) : null;
            }),
          );
          risk = carriedRisk ?? undefined;
        }

        if (!carriedPass && !approval) {
          const loadedLedger = yield* loadReviewLedger(`load-review-ledger-${round}`);
          const ledgerBefore: ReviewLedger | undefined = loadedLedger ?? undefined;
          let reviewOwnerComments = "";
          let reviewOwnerCommentsKey = "";
          let ownerCommentsLoaded = true;
          let reviewOperatorDecisions = "";
          let operatorDecisionsKeyText = "";
          if (forwardOperatorDecisions) {
            const loadedComments = yield* step.try(
              `load-owner-pr-comments-review-stage-${round}`,
              { returns: Schema.Struct({ formatted: Schema.String, contentKey: Schema.String }) },
              Effect.gen(function* () {
                const comments = yield* listPrComments(policy.repo, pr.number);
                return {
                  formatted: formatOwnerPrComments(policy, pr, comments),
                  contentKey: ownerPrCommentsContentKey(policy, comments),
                };
              }),
            );
            if (loadedComments.outcome === "done") {
              reviewOwnerComments = loadedComments.value.formatted;
              reviewOwnerCommentsKey = loadedComments.value.contentKey;
            } else {
              // Fail closed on cache lookup when PR comments cannot be read, so a transient GitHub
              // error never serves a stale review or caches an incomplete context.
              ownerCommentsLoaded = false;
            }
            const loadedDecisions = yield* step(
              `load-operator-decisions-${round}`,
              { returns: Schema.Array(OperatorDecisionSchema) },
              Effect.gen(function* () {
                const saved = yield* store.entry(operatorDecisionsKey, Schema.Array(OperatorDecisionSchema)).get;
                return Option.isSome(saved) ? saved.value : [];
              }),
            );
            const nonEmptyDecisions = loadedDecisions.filter((d) => d.note.trim().length > 0);
            reviewOperatorDecisions = formatOperatorDecisions(nonEmptyDecisions);
            operatorDecisionsKeyText =
              nonEmptyDecisions.length > 0 ? JSON.stringify(nonEmptyDecisions) : "";
          }
          // A retry answer (or a new run) on a head that already has a completed review reuses it,
          // unless the linked issues, owner PR comments, or operator decisions changed since.
          const ownerDecisionContextParts = [
            operatorDecisionsKeyText ? `operator-decisions:\n${operatorDecisionsKeyText}` : "",
            reviewOwnerCommentsKey ? `owner-pr-comments:\n${reviewOwnerCommentsKey}` : "",
          ].filter(Boolean);
          const contextKey =
            forwardOperatorDecisions && ownerDecisionContextParts.length > 0
              ? reviewContextKey([linkedIssueContext, ...ownerDecisionContextParts].join("\n\n---\n\n"))
              : reviewContextKey(linkedIssueContext);
          let cached = ownerCommentsLoaded
            ? cachedReviewFor(ledgerBefore, inspection.headSha, contextKey)
            : undefined;
          if (carryChangesAcrossBaseMerges && !cached && ownerCommentsLoaded) {
            const candidate = cachedChangesReviewForBaseMerge(
              ledgerBefore,
              inspection.headSha,
              pr.baseRefName,
              contextKey,
            );
            if (candidate) {
              const checked = yield* step.try(
                `check-changes-base-merges-${round}`,
                { returns: Schema.Boolean, retry: { times: 2, schedule: Schedule.exponential("2 seconds") } },
                onlyMergedBaseSince(policy, pr, { headSha: candidate.headSha }, inspection.headSha),
              );
              if (checked.outcome === "done" && checked.value) {
                cached = candidate;
              }
            }
          }

          if (cached) {
            verdict = cached.verdict;
            reviewSummary = cached.summary;
            findings = cached.findings;
            risk = cached.risk;
            ledger = ledgerBefore;
            if (verdict === "human" && lastHumanDecision?.headSha === inspection.headSha) {
              humanDecision = lastHumanDecision;
            }
          } else {
            const reviewNumber = (ledgerBefore?.reviews ?? 0) + 1;
            const preferredReviewer = PROVIDER_ROUTE_IDS.find((id) => id === ledgerBefore?.reviewerProvider);
            const recordedNewIssues = yield* loadRecordedNewIssues(`review-${round}`);
            const runReview = (suffix: string, seed: string) =>
              within(
                "agent-pool:review",
                { limit: REVIEW_LIMIT },
                Effect.gen(function* () {
                  const reviewWorktree = yield* step(
                    `prepare-review-worktree-${round}${suffix}`,
                    { returns: ReviewWorktreeSchema },
                    // Loaded in this step: a new one would break the replay of in-flight runs.
                    Effect.gen(function* () {
                      const worktree = yield* prepareReviewWorktree(policy, pr, {
                        runId: run.id,
                        round,
                        expectedHeadSha: inspection.headSha,
                      });
                      const parentSpecs = yield* writeParentSpecsForReview(
                        policy,
                        linkedNumbers,
                        worktree.worktreePath,
                      );
                      // An external author's review is not asked about them.
                      const recordedIssuesFile =
                        trustedAuthor || renovateAuthor
                          ? yield* writeRecordedNewIssuesForReview(policy, pr.number, worktree.worktreePath)
                          : undefined;
                      const specFile = yield* writeReviewSpecForReview(policy, pr, worktree.worktreePath);
                      return { ...worktree, parentSpecs, recordedIssuesFile, specFile };
                    }),
                  );

                  const ciChecks = yield* readHeadChecks(`read-review-checks-${round}${suffix}`);

                  const attempt = yield* runAgentWithFallback({
                    name: `review-${round}${suffix}`,
                    tier: "strong",
                    // Stable per PR, and later rounds prefer the first reviewer's provider, so the
                    // bar does not move between models from round to round.
                    seed,
                    ...(preferredReviewer ? { preferredProvider: preferredReviewer } : {}),
                    project: policy.projectPath,
                    brief: buildReviewBrief(
                      policy,
                      pr,
                      inspection.changedFiles,
                      linkedIssueContext,
                      renovateAuthor,
                      reviewWorktree.headSha,
                      {
                        elevatedFiles,
                        baseRubric:
                          reviewWorktree.baseRubricDir && reviewWorktree.baseRubricFiles
                            ? {
                                dir: reviewWorktree.baseRubricDir,
                                files: reviewWorktree.baseRubricFiles,
                                index: reviewWorktree.baseRubricIndex,
                              }
                            : undefined,
                        history: { reviewNumber, ledger: ledgerBefore },
                        ciChecks,
                        recordedNewIssues,
                        recordedIssuesFile: reviewWorktree.recordedIssuesFile,
                        parentSpecs: reviewWorktree.parentSpecs,
                        specFile: reviewWorktree.specFile,
                        ...(forwardOperatorDecisions
                          ? {
                              operatorDecisions: reviewOperatorDecisions,
                              ownerPrComments: reviewOwnerComments,
                            }
                          : {}),
                      },
                    ),
                    returns: ReviewOutcomeSchema,
                    workspace: {
                      type: "existing_worktree",
                      worktreePath: reviewWorktree.worktreePath,
                    },
                    interactionMode: "default",
                    runtimeMode: "full-access",
                    title: `Review ${policy.id}#${pr.number} (round ${round})`,
                    timeout: "30 minutes",
                    retryInterrupted,
                  });

                  yield* step(
                    `cleanup-review-worktree-${round}${suffix}`,
                    { returns: Schema.Void },
                    cleanupReviewWorktree(policy, reviewWorktree.worktreePath),
                  );

                  return attempt;
                }),
              );

            let reviewAttempt = yield* runReview("", `${policy.repo}#${pr.number}:review`);
            // Partial coverage (a sub-agent that never reported, a missing tool) and a failed
            // attempt that was not already retried (a quota error or a cut-off turn) get one re-run.
            if (
              (reviewAttempt.outcome === "done" && reviewAttempt.value.verdict === "incomplete") ||
              (reviewAttempt.outcome === "failed" &&
                !isQuotaOrRateLimitError(reviewAttempt.reason) &&
                !(retryInterrupted && isInterruptedTurnError(reviewAttempt.reason)))
            ) {
              reviewAttempt = yield* runReview("-rerun", `${policy.repo}#${pr.number}:review:retry`);
            }

            const normalized =
              reviewAttempt.outcome === "done"
                ? normalizeFindings(reviewAttempt.value.findings, reviewNumber)
                : undefined;
            const derived =
              reviewAttempt.outcome === "done" && normalized
                ? deriveReviewVerdict(reviewAttempt.value.verdict, normalized)
                : undefined;
            if (reviewAttempt.outcome === "failed" || !normalized || !derived || derived === "incomplete") {
              const gaps = reviewAttempt.outcome === "done" ? (reviewAttempt.value.gaps ?? []) : [];
              const problem =
                reviewAttempt.outcome === "failed"
                  ? `review failed: ${reviewAttempt.reason}`
                  : `review incomplete after a re-run${gaps.length > 0 ? `: ${gaps.join("; ")}` : ""}`;
              // Nothing re-dispatches a run for an unchanged head, so put the PR in the human
              // queue instead of stopping silently.
              const unreviewed = yield* ask(`escalate-review-incomplete-${round}`, {
                kind: "escalate",
                title: `Review of ${policy.id}#${pr.number} did not complete: ${problem}`.slice(0, 300),
                choices: [
                  { value: "retry", description: "Re-run CI & review" },
                  { value: "hold", description: "Stop workflow and leave PR open" },
                ],
                data: { problem, gaps },
                links: [{ label: `${policy.repo}#${pr.number}`, url: pr.url }],
                timeout: "7 days",
              });
              if (Option.isSome(unreviewed) && unreviewed.value.choice === "retry") {
                maxTotalLoops++;
                continue;
              }
              return yield* stop(problem);
            }
            verdict = derived;
            reviewSummary = reviewAttempt.value.summary;
            findings = normalized.findings;
            // A `changes` with no findings has nothing for the ledger to track: it takes the plain
            // budgeted path (no automatic grants), as such a review always did before severities.
            legacyReview = normalized.legacy || (verdict === "changes" && findings.length === 0);
            risk = reviewAttempt.value.risk;
            if (verdict === "human") {
              humanDecision = {
                reason: reviewAttempt.value.humanReason,
                recommendedOption: reviewAttempt.value.recommendedOption,
              };
              lastHumanDecision = { ...humanDecision, headSha: inspection.headSha };
            }
            const updatedLedger = recordReview(ledgerBefore, {
              headSha: inspection.headSha,
              provider: reviewAttempt.provider,
              verdict,
              summary: reviewSummary,
              findings,
              risk,
              contextKey,
              baseRefName: pr.baseRefName,
              cacheable: !legacyReview && ownerCommentsLoaded,
            });
            ledger = updatedLedger;

            // Before the ledger is saved: a new run on this head reuses the saved review, which carries
            // none of these.
            yield* keepFollowUps(`review-${round}`, "review", reviewAttempt.value, {
              mayWithdrawFix: fileCiIssuesAtOnce && recordedNewIssues.length > 0,
            });
            if (
              fileReviewedIssues &&
              (trustedAuthor || renovateAuthor) &&
              (recordedNewIssues.length > 0 || Boolean(reviewAttempt.value.newIssues?.length))
            ) {
              // A failure never blocks the review round: what is not filed here is retried on a
              // later review or at merge.
              yield* step.try(
                `file-new-issues-review-${round}`,
                { returns: Schema.Void },
                fileNewIssuesAtOnce(policy, pr.number),
              );
            }
            yield* step(
              `save-review-ledger-${round}`,
              { returns: Schema.Void },
              store.entry(reviewLedgerKey, ReviewLedgerSchema).set(updatedLedger),
            );

            yield* step(
              `comment-review-${round}`,
              { returns: Schema.Void },
              pullRequests.comment(
                prRef,
                formatReviewComment({
                  verdict,
                  summary: reviewSummary,
                  riskLine: formatReviewRisk(risk),
                  findings,
                  ...newlyClosedIds(ledgerBefore, updatedLedger),
                }),
              ),
            );

            yield* step(
              `note-review-${round}`,
              { returns: Schema.Void },
              recordRunNote(policy.id, {
                runId: run.id,
                repo: policy.repo,
                stage: "review",
                targetRef: `PR #${pr.number}`,
                outcome: verdict,
                notes: reviewAttempt.value.runNotes || reviewSummary.slice(0, 400),
                fixRounds: ciFixesUsed + reviewFixesUsed,
              }),
            );
          }
        }

        // 5. Handle requested changes via bounded fix loop (trusted and same-repo Renovate authors only).
        if (verdict === "changes") {
          let runReviewFix = true;
          let operatorNote = "";
          let escalationChecksNote = "";
          let escalationReason = "";
          if (!canAutoFix) {
            escalationReason = "agent fixes are disabled for this PR (external author, fork, or Renovate lock-file maintenance)";
          } else if (legacyReview || !ledger) {
            if (reviewFixesUsed >= maxReviewFixes) escalationReason = "fix rounds used up";
          } else {
            const decision = decideReviewBudget({
              ledger,
              reviewFixesUsed,
              maxReviewFixes,
              hardCap: DEFAULT_BUDGETS.reviewRoundsHardCap,
            });
            if (decision.action === "auto_grant") {
              maxReviewFixes = reviewFixesUsed + 1;
              maxTotalLoops++;
            } else if (decision.action === "escalate") {
              escalationReason = decision.reason;
            }
          }

          if (escalationReason) {
            let escalationTitleSuffix = "";
            let escalationDataExtra: Record<string, unknown> = {};
            if (!checksPassed) {
              if (settleEscalationWithoutFix) {
                const { standing, assessment: checksAssessment, mismatch } =
                  yield* settleAndConfirmChecks(`escalate-review-${round}`);
                if (standing.state !== "open") {
                  return yield* stop(`PR #${pr.number} became ${standing.state} while waiting for checks`);
                }
                if (standing.mergeability === "conflicting" || pr.mergeable === "CONFLICTING") {
                  escalationTitleSuffix = " and has merge conflicts";
                  escalationDataExtra = { conflict: mergeConflictInstruction };
                  escalationChecksNote = `#### Merge conflict\n${mergeConflictInstruction}`;
                } else if (mismatch) {
                  const mismatchDetail = `CI reads as failing, but ${mismatch}`;
                  escalationTitleSuffix = ` and ${mismatchDetail}`;
                  escalationDataExtra = { failedChecks: mismatchDetail };
                  escalationChecksNote = `#### CI status\n${mismatchDetail}. Check the PR status and verify checks pass.`;
                } else if (standing.checks === "failing" || checksAssessment === "failing") {
                  const ciDetails = yield* step(
                    `read-escalate-failed-checks-${round}`,
                    { returns: Schema.String },
                    getFailedChecksSummary(policy, pr.number),
                  );
                  escalationTitleSuffix = " and CI failed";
                  escalationDataExtra = { failedChecks: ciDetails };
                  escalationChecksNote = `#### Failing CI checks\n${ciDetails}`;
                } else {
                  checksPassed = true;
                }
              } else {
                // The owner's override holds for this head alone, so a CI or conflict fix must not follow it.
                if ((yield* passChecks()) === "next-round") continue;
                checksPassed = true;
              }
            }
            const reviewAskTitle = `PR ${policy.id}#${pr.number} still needs changes (${reviewFixesUsed}/${maxReviewFixes} fix rounds used)${escalationTitleSuffix}: ${escalationReason}`;
            const escalateReview = yield* ask(`escalate-review-${round}`, {
              kind: "escalate",
              title: reviewAskTitle,
              choices: buildEscalationChoices("review", canAutoFix, { allowMerge: checksPassed }),
              data: {
                summary: reviewSummary,
                findings: findings.map(formatFinding),
                reason: escalationReason,
                ...escalationDataExtra,
              },
              links: [{ label: `${policy.repo}#${pr.number}`, url: pr.url }],
              timeout: "7 days",
            });
            if (Option.isNone(escalateReview) || escalateReview.value.choice === "hold") {
              return yield* stop("review changes escalated to human");
            }
            if (escalateReview.value.choice === "grant_round" && canAutoFix) {
              maxReviewFixes += roundsToGrant(reviewFixesUsed, maxReviewFixes);
              maxTotalLoops++;
              operatorNote = escalateReview.value.reason?.trim() ?? "";
              yield* recordOperatorDecision(`escalate-review-${round}`, escalateReview.value, reviewAskTitle);
            } else if (escalateReview.value.choice === "retry") {
              if (settleEscalationWithoutFix && !checksPassed) {
                deferChecksToEscalationHead = pr.headRefOid;
              }
              maxTotalLoops++;
              yield* recordOperatorDecision(`escalate-review-${round}`, escalateReview.value, reviewAskTitle);
              continue;
            } else if (escalateReview.value.choice === "merge" && checksPassed) {
              // Fall through to merge on explicit operator override.
              verdict = "pass";
              runReviewFix = false;
              operatorApprovedMerge = true;
            } else {
              return yield* stop("review changes escalated to human");
            }
          }

          if (runReviewFix) {
            reviewFixesUsed++;
            yield* saveFixBudget(`save-fix-budget-review-${round}`);
            // From the second review fix on, a stronger model in a fresh worktree takes over: the
            // implementer's thread has already failed to satisfy this review once.
            const freshStrongFix = !legacyReview && reviewFixesUsed >= 2;
            const blocking = blockingFindings(findings);
            const findingsText = [
              blocking.length > 0 ? `#### Blocking findings\n${blocking.map((f) => `- ${formatFinding(f)}`).join("\n")}` : "",
              formatAdvisorySection(findings),
              freshStrongFix && ledger ? `#### Findings ledger (all review rounds)\n${formatLedger(ledger)}` : "",
            ]
              .filter(Boolean)
              .join("\n\n");
            const reviewFixDetails = [
              reviewSummary,
              findingsText,
              escalationChecksNote,
              operatorNote ? `Operator note: ${operatorNote}` : "",
            ]
              .filter(Boolean)
              .join("\n\n");
            const reviewOwnerComments = yield* loadOwnerPrComments(`load-owner-pr-comments-review-${round}`);
            const recordedNewIssues = yield* loadRecordedNewIssues(`review-fix-${round}`);
            const fixPr = yield* loadFixPr(`review-fix-${round}`);
            const reviewFix = yield* runFixOrAsk(
              {
                name: freshStrongFix ? `fix-review-${round}-fresh` : `fix-review-${round}`,
                tier: freshStrongFix ? "strong" : "standard",
                seed: `${policy.repo}#${pr.number}:review-fix:${round}`,
                branchSlug: `pr-${pr.number}-review-${reviewFixesUsed}`,
                title: `Fix review ${policy.id}#${pr.number} (round ${reviewFixesUsed})`,
                brief: buildFixBrief(policy, fixPr, "review", reviewFixDetails, {
                  linkedIssueContext,
                  ownerPrComments: reviewOwnerComments,
                  recordedNewIssues,
                }),
                fresh: freshStrongFix,
              },
              `review fix failed on round ${round}`,
            );
            if (!reviewFix) continue;
            activeThread = reviewFix.thread;
            activeThreadProvider = reviewFix.provider ?? activeThreadProvider;
            yield* noteFixRunNotes("review", round, reviewFixesUsed, reviewFix.value);

            if (ledger) {
              const afterFix = recordFixRound(ledger, reviewFix.value.dispositions);
              ledger = afterFix;
              yield* step(
                `save-review-fix-ledger-${round}`,
                { returns: Schema.Void },
                store.entry(reviewLedgerKey, ReviewLedgerSchema).set(afterFix),
              );
            }

            const guard = yield* step(
              `guard-review-fix-${round}`,
              { returns: PrePublishSchema },
              checkPrePublishGuards(policy, reviewFix.value.branch),
            );
            if (!guard.ok) {
              yield* askAboutGuard(`review-fix-${round}`, guard.reason);
              continue;
            }

            yield* step(
              `push-review-fix-${round}`,
              { returns: Schema.Struct({ number: Schema.Number, url: Schema.String, headSha: Schema.String }) },
              pushFixBranch(reviewFix.value.branch),
            );
            yield* correctPrDescription(`review-fix-${round}`, fixPr, reviewFix.value.prBody);
            yield* keepFollowUps(`review-fix-${round}`, "fix", reviewFix.value);
            continue;
          }
        }

        // When checks were deferred behind a carried verbatim-patch review, record whether this head
        // only cleanly merged the base before `save-pass-patch` advances `passStoreKey` to it.
        let carriedCleanBaseMerge = baseMergesCarry;
        if (handleCiFlakes && !checksPassed && samePatchPassed) {
          const checked = yield* step.try(
            `check-base-merges-before-checks-${round}`,
            { returns: Schema.Boolean, retry: { times: 2, schedule: Schedule.exponential("2 seconds") } },
            hasOnlyMergedBaseSincePass(inspection.headSha),
          );
          carriedCleanBaseMerge = checked.outcome === "done" && checked.value;
        }

        // Record the passing patch-id for future carry-review; an operator override is marked so it
        // never counts as one.
        if (verdict === "pass" && inspection.patchId) {
          yield* step(
            `save-pass-patch-${round}`,
            { returns: Schema.Void },
            store.entry(passStoreKey, LastPassSchema).set({
              headSha: inspection.headSha,
              patchId: inspection.patchId,
              passedAt: new Date().toISOString(),
              baseRefName: pr.baseRefName,
              risk,
              overridden: operatorApprovedMerge ? true : undefined,
            }),
          );
        }

        // After the pass is saved, so a conflict fix that only takes in the base keeps it. Requested changes
        // don't get here: their fix is pushed at once, and the checks start over on it.
        if (!checksPassed && (yield* passChecks(carriedCleanBaseMerge)) === "next-round") continue;

        // 6. Deterministic Merge Gate: hard floor, elevated-path risk, manual policy, external PRs, or `human` verdict.
        const reasons = mergeGateReasons({
          verdict,
          hardFloorReasons,
          elevatedFiles,
          risk,
          operatorApprovedMerge,
          mergePolicy: policy.mergePolicy,
          trustedAuthor,
          renovateAuthor,
          author: pr.author,
        });
        const requiresHumanApproval = reasons.length > 0;
        const alreadyApproved =
          approval !== undefined && reasons.every((reason) => approval.reasons.includes(reason));
        // Failed checks the operator chose to merge over, at this round's reviewed head only.
        let overriddenChecks: ReadonlyArray<string> = [];

        if (requiresHumanApproval && !alreadyApproved) {
          const stateBeforeApproval = yield* step(
            `verify-open-before-approval-${round}`,
            { returns: Schema.String },
            getPrState(policy.repo, payload.prNumber),
          );
          if (stateBeforeApproval && stateBeforeApproval !== "OPEN") {
            return yield* stop(`PR #${pr.number} is already ${stateBeforeApproval}`);
          }

          // A check can fail while the review runs.
          const failedChecks = guardMerges
            ? (yield* readHeadChecks(`read-approval-checks-${round}`)).filter(isFailedCheck)
            : [];
          const failedNames = failedCheckNames(failedChecks);
          const failedList = failedNames.join(", ");

          const mergeAskTitle =
            failedNames.length > 0
              ? `Merge ${policy.id}#${pr.number} over failed checks: ${failedList}? (${reasons.join("; ")})`
              : `Merge ${policy.id}#${pr.number}? (${reasons.join("; ")})`;

          const mergeDecision = yield* ask(`approve-merge-${round}`, {
            kind: "merge",
            title: mergeAskTitle,
            choices: [
              failedNames.length > 0
                ? { value: "merge_failed_checks", description: `Squash-merge anyway over failed checks: ${failedList}` }
                : { value: "merge", description: "Squash-merge PR now" },
              { value: "fix", description: "Request agent fixes with instructions", requireReason: true },
              { value: "hold", description: "Leave open for manual handling" },
            ],
            data: {
              summary: reviewSummary,
              findings: findings.map(formatFinding),
              elevatedFiles,
              hardFloorReasons,
              ...(failedChecks.length > 0 ? { failedChecks } : {}),
              ...(risk ? { risk } : {}),
              ...(humanDecision?.reason ? { humanReason: humanDecision.reason } : {}),
              ...(humanDecision?.recommendedOption
                ? { recommendedOption: humanDecision.recommendedOption }
                : {}),
            },
            links: [{ label: `${policy.repo}#${pr.number}`, url: pr.url }],
            timeout: "7 days",
          });

          if (Option.isNone(mergeDecision) || mergeDecision.value.choice === "hold") {
            return yield* stop(`merge held: ${reasons.join("; ")}`);
          }

          if (mergeDecision.value.choice === "fix" && mergeDecision.value.reason) {
            if (!canAutoFix) {
              return yield* stop("cannot run unattended fix on external PR");
            }
            yield* recordOperatorDecision(`approve-merge-${round}`, mergeDecision.value, mergeAskTitle);
            const ownerFixComments = yield* loadOwnerPrComments(`load-owner-pr-comments-owner-${round}`);
            const recordedNewIssues = yield* loadRecordedNewIssues(`owner-fix-${round}`);
            const fixPr = yield* loadFixPr(`owner-fix-${round}`);
            const ownerFix = yield* runFixOrAsk(
              {
                name: `fix-owner-${round}`,
                tier: "standard",
                seed: `${policy.repo}#${pr.number}:owner:${round}`,
                branchSlug: `pr-${pr.number}-owner-${round}`,
                title: `Operator fix ${policy.id}#${pr.number}`,
                brief: buildFixBrief(policy, fixPr, "owner", mergeDecision.value.reason, {
                  linkedIssueContext,
                  ownerPrComments: ownerFixComments,
                  recordedNewIssues,
                }),
              },
              "operator-requested fix failed",
            );
            if (!ownerFix) continue;
            activeThread = ownerFix.thread;
            activeThreadProvider = ownerFix.provider ?? activeThreadProvider;
            // Owner fixes spend no budget, so the loop round tells them apart.
            yield* noteFixRunNotes("owner", round, round, ownerFix.value);

            // This guard step is newer than `push-owner-fix-N`: a run replaying a journaled push
            // reaches it live, possibly after the fix branch was garbage-collected. A fix commit
            // already on the PR branch was published, so there is nothing left to guard.
            const guard = yield* step(
              `guard-owner-fix-${round}`,
              { returns: PrePublishSchema },
              Effect.gen(function* () {
                if (yield* isCommitOnRemoteBranch(policy, pr.headRefName, ownerFix.value.headSha)) {
                  return {
                    ok: true,
                    reason: "fix commit already published",
                    commitsAhead: 0,
                    changedFiles: [],
                    protectedFiles: [],
                    hasConflictMarkers: false,
                  };
                }
                return yield* checkPrePublishGuards(policy, ownerFix.value.branch);
              }),
            );
            if (!guard.ok) {
              yield* askAboutGuard(`owner-fix-${round}`, guard.reason);
              continue;
            }

            yield* step(
              `push-owner-fix-${round}`,
              { returns: Schema.Struct({ number: Schema.Number, url: Schema.String, headSha: Schema.String }) },
              pushFixBranch(ownerFix.value.branch),
            );
            yield* correctPrDescription(`owner-fix-${round}`, fixPr, ownerFix.value.prBody);
            yield* keepFollowUps(`owner-fix-${round}`, "fix", ownerFix.value);
            maxTotalLoops++;
            continue;
          }

          if (mergeDecision.value.choice === "merge_failed_checks") {
            overriddenChecks = failedNames;
          }
        }

        // 7. Squash-merge PR and trigger post-merge cleanup + unblock!
        const beforeMerge = yield* step(
          `verify-before-merge-${round}`,
          {
            returns: Schema.Struct({ state: Schema.String, headSha: Schema.String }),
            retry: { times: 2, schedule: Schedule.exponential("2 seconds") },
          },
          Effect.gen(function* () {
            const latest = yield* viewPr(policy.repo, payload.prNumber);
            return { state: latest.state, headSha: latest.headRefOid };
          }),
        );
        if (beforeMerge.state === "CLOSED") {
          return yield* stop(`PR #${pr.number} was closed externally`);
        }

        if (beforeMerge.state !== "MERGED") {
          // Merge only the head this round reviewed: a push after review (or while the PR was a draft,
          // which the dispatcher ignores) gets its own review instead of riding along on this approval.
          const stopHeadMoved = (headSha: string, when: string) =>
            stop(
              `PR #${pr.number} head moved from ${inspection.headSha.slice(0, 8)} to ${headSha.slice(0, 8)} ${when}; not merging unreviewed changes`,
            );
          if (beforeMerge.headSha !== inspection.headSha) {
            return yield* stopHeadMoved(beforeMerge.headSha, "after review");
          }
          // Checks can start or re-queue while a human weighs the merge ask; never merge on them.
          if (settleGates) {
            const settled = yield* settleChecks(`merge-${round}`, false, overriddenChecks);
            const gate = yield* recoverAbandonedChecks(`merge-${round}`, settled, overriddenChecks);
            if (gate.assessment === "failing") {
              maxTotalLoops++;
              continue;
            }
          }
          /** Carries this round's review and approval to the next round, for an updated head. */
          const holdApproval = (headSha: string, patchId: string) => {
            heldApproval = {
              headSha,
              patchId,
              verdict,
              summary: reviewSummary,
              findings,
              risk,
              operatorApprovedMerge,
              reasons,
            };
          };
          /** Takes the base into the PR's branch, for the next round to check the result. */
          const updateStaleBranch = (
            stepName: string,
            files: ReadonlyArray<string>,
            granted: boolean,
          ) =>
            Effect.gen(function* () {
              const gained = `${pr.baseRefName} gained changes the checks never ran against (${files.slice(0, 3).join(", ")}${files.length > 3 ? ", ..." : ""})`;
              // An update drops an override of failed checks, so that needs the operator's word too.
              if (!granted && (overriddenChecks.length > 0 || baseUpdatesUsed >= maxBaseUpdates)) {
                const why =
                  overriddenChecks.length > 0
                    ? "an update would drop the override of failed checks"
                    : `the branch was already updated ${baseUpdatesUsed} times`;
                return { outcome: "refused", reason: `${gained}; ${why}`, staleBase: true } satisfies MergeResult;
              }
              const used = ++baseUpdatesUsed;
              const updated = yield* step.try(
                `update-branch-${stepName}`,
                {
                  returns: Schema.String,
                  retry: { times: 2, schedule: Schedule.exponential("5 seconds") },
                },
                Effect.gen(function* () {
                  yield* store.entry(baseUpdatesKey, Schema.Number).set(used);
                  // T3 refuses to update a current branch, so a try repeated after the update landed must
                  // not ask again. A head someone else pushed gets its own review in the next round, and
                  // must not be claimed as this run's own head move.
                  const latest = yield* viewPr(policy.repo, pr.number);
                  let headSha: string;
                  let movedByThisRun = false;
                  if (latest.headRefOid === inspection.headSha) {
                    yield* claimPendingPrHeadMove(policy.id, pr.number, {
                      kind: "update-branch",
                      runId: run.id,
                      fromHeadSha: inspection.headSha,
                      expiresAt: Date.now() + PENDING_UPDATE_BRANCH_HEAD_MOVE_TTL_MS,
                    });
                    yield* pullRequests.act(prRef, "update-branch");
                    movedByThisRun = true;
                    headSha = yield* waitForNewPrHead(policy.repo, pr.number, inspection.headSha);
                  } else {
                    headSha = latest.headRefOid;
                    const ownership = yield* readPrHeadOwnershipState(policy.id, pr.number);
                    const attribution = classifyObservedUpdateBranchHead({
                      ownership,
                      runId: run.id,
                      fromHeadSha: inspection.headSha,
                      observedHeadSha: headSha,
                      nowMs: Date.now(),
                    });
                    if (attribution === "already_recorded") {
                      movedByThisRun = true;
                    } else if (attribution === "pending_update_branch") {
                      // Confirm the head is actually a clean base merge of `inspection.headSha`,
                      // so an external push arriving during retry backoff after a failed
                      // `update-branch` is never recorded into `pr-active-sha` or masked by the
                      // wildcard claim.
                      movedByThisRun = yield* isCleanBaseMerge(
                        policy,
                        pr,
                        inspection.headSha,
                        headSha,
                      );
                      if (!movedByThisRun) {
                        yield* clearPendingPrHeadMoveIfOwned(policy.id, pr.number, run.id);
                      }
                    }
                  }
                  if (movedByThisRun) {
                    yield* recordActivePrShaAndClearPendingMove({
                      policyId: policy.id,
                      prNumber: pr.number,
                      runId: run.id,
                      headSha,
                      fromHeadSha: inspection.headSha,
                    });
                  }
                  yield* waitForChecksRegistration();
                  return headSha;
                }),
              );
              if (updated.outcome === "failed") {
                if (clearFailedUpdateBranchClaim) {
                  yield* step.try(
                    `clear-pending-head-move-${stepName}`,
                    { returns: Schema.Void },
                    clearPendingPrHeadMoveIfOwned(policy.id, pr.number, run.id),
                  );
                }
                return {
                  outcome: "refused",
                  reason: `${gained}; updating the branch failed: ${updated.reason}`,
                  staleBase: true,
                } satisfies MergeResult;
              }
              if (requiresHumanApproval || operatorApprovedMerge) {
                holdApproval(updated.value, inspection.patchId);
              }
              maxTotalLoops++;
              return { outcome: "next_round", updatedBranch: true } satisfies MergeResult;
            });
          const mergeOptions = { retry: { times: 2, schedule: Schedule.exponential("5 seconds") } };
          const guardedMerge = (stepName: string, headSha: string, overridden: ReadonlyArray<string>) =>
            step.try(
              stepName,
              { ...mergeOptions, returns: Schema.NullOr(MergeBlockerSchema) },
              Effect.gen(function* () {
                const checks = yield* getHeadChecks(policy, pr.number);
                let blocker = findMergeBlocker(checks, overridden, policy.gateCheck);
                if (!blocker && guardBase) {
                  const untested = yield* findUntestedBaseFiles(policy, pr, headSha);
                  if (untested.length > 0) blocker = { kind: "stale_base", names: untested.slice(0, 20) };
                }
                if (!blocker) {
                  yield* mergePrAtHead(policy.repo, pr.number, headSha);
                  return null;
                }
                // An earlier try can have merged and still errored; that merge needs its cleanup.
                return (yield* getPrState(policy.repo, pr.number)) === "MERGED" ? null : blocker;
              }),
            );
          /**
           * The head a base update just made, or undefined when it carries anything but the change this
           * round reviewed.
           */
          const inspectUpdatedHead = (stepName: string) =>
            Effect.gen(function* () {
              const updated = yield* step(
                `inspect-diff-turn-${stepName}`,
                { returns: DiffInspectionSchema },
                Effect.gen(function* () {
                  return yield* inspectPrDiff(policy, yield* viewPr(policy.repo, pr.number));
                }),
              );
              // The base can change what these say about the same patch.
              const sameGates =
                JSON.stringify([updated.protectedFiles, updated.hardFloorReasons]) ===
                JSON.stringify([inspection.protectedFiles, inspection.hardFloorReasons]);
              // An empty patch id means no diff, or one that could not be read.
              if (inspection.patchId === "" || updated.patchId === "" || !sameGates) return undefined;
              if (updated.patchId !== inspection.patchId) {
                // The patch id covers the lines around each change, so the base can alter it too.
                const clean =
                  acceptCleanMerges &&
                  (yield* step(
                    `check-clean-merge-turn-${stepName}`,
                    { returns: Schema.Boolean },
                    isCleanBaseMerge(policy, pr, inspection.headSha, updated.headSha),
                  ));
                if (!clean) return undefined;
              }
              return updated;
            });
          /**
           * Checks and merges the head a base update just made, while the run still holds the repo's
           * merge turn. Returns false for anything but the change this round reviewed with passing
           * checks: the next round then takes the head through every gate, without the turn.
           */
          const mergeUpdatedHead = (stepName: string) =>
            Effect.gen(function* () {
              const giveUpsBefore = turnGiveUps;
              const settled = yield* recoverAbandonedChecks(
                `turn-${stepName}`,
                yield* settleChecks(`turn-${stepName}`, true, [], true),
                [],
                true,
              );
              if (turnGiveUps > giveUpsBefore) {
                // The next round must not repeat a review or an ask that a kept turn would have skipped.
                const updated = yield* inspectUpdatedHead(stepName);
                if (updated) holdApproval(updated.headSha, updated.patchId);
                return false;
              }
              const { standing } = settled;
              if (
                standing.state !== "open" ||
                standing.mergeability === "conflicting" ||
                settled.assessment === "pending" ||
                isCiFailing(settled)
              ) {
                return false;
              }
              const updated = yield* inspectUpdatedHead(stepName);
              if (!updated) return false;
              const merged = yield* guardedMerge(`${stepName}-updated`, updated.headSha, []);
              if (merged.outcome === "done") return merged.value === null;
              // The merge can land and still report an error.
              return yield* step(
                `verify-after-${stepName}-updated`,
                { returns: Schema.Boolean },
                Effect.gen(function* () {
                  return (yield* getPrState(policy.repo, pr.number)) === "MERGED";
                }),
              );
            });
          /**
           * The only way this round merges. The checks are read inside the merging step, so every
           * try, including a step retry or a resumed run, sees them as they stand. A `next_round`
           * result has already raised the loop limit for that round.
           */
          const attemptMerge = (
            stepName: string,
            updateGranted = false,
          ): T3WorkflowTypes.Effect<MergeResult> =>
            Effect.gen(function* () {
              if (holdMergeTurn) {
                const mergeInTurn = within(
                  `merge:${policy.id}`,
                  { limit: 1 },
                  Effect.gen(function* () {
                    const once = yield* attemptMergeOnce(stepName, updateGranted);
                    if (once.outcome !== "next_round" || !once.updatedBranch) return once;
                    return (yield* mergeUpdatedHead(stepName))
                      ? ({ outcome: "merged" } satisfies MergeResult)
                      : once;
                  }),
                );
                return yield* prioritizeMergeTurn
                  ? withPriorityMergeTurn(
                      policy,
                      { runId: run.id, prNumber: pr.number, linkedNumbers, stepName },
                      mergeInTurn,
                    )
                  : mergeInTurn;
              }
              return yield* attemptMergeOnce(stepName, updateGranted);
            });
          const attemptMergeOnce = (
            stepName: string,
            updateGranted: boolean,
          ): T3WorkflowTypes.Effect<MergeResult> =>
            Effect.gen(function* () {
              if (!guardMerges) {
                const unguarded = yield* step.try(
                  stepName,
                  { ...mergeOptions, returns: Schema.Void },
                  mergePrAtHead(policy.repo, pr.number, inspection.headSha),
                );
                return (
                  unguarded.outcome === "done"
                    ? { outcome: "merged" }
                    : { outcome: "refused", reason: unguarded.reason }
                ) satisfies MergeResult;
              }
              const mergeStep = guardedMerge(stepName, inspection.headSha, overriddenChecks);
              // One merge at a time per repo, from the base check through the merge, or two green PRs
              // could both pass the check. T3 gives the place back when its body ends or the run pauses or
              // stops. Version 6 already holds the place here, and never while waiting for a person.
              const attempt = yield* guardBase && !holdMergeTurn
                ? within(`merge:${policy.id}`, { limit: 1 }, mergeStep)
                : mergeStep;
              if (attempt.outcome === "failed") {
                return { outcome: "refused", reason: attempt.reason } satisfies MergeResult;
              }
              const blocker = attempt.value;
              if (!blocker) return { outcome: "merged" } satisfies MergeResult;
              if (blocker.kind === "stale_base") {
                return yield* updateStaleBranch(stepName, blocker.names, updateGranted);
              }
              // A failed check goes to the CI fix. A running one gets a few rounds to finish, unless
              // an override is in hand, which the next round would not carry.
              const waitForPending =
                blocker.kind === "pending" &&
                overriddenChecks.length === 0 &&
                pendingMergeRounds < MAX_PENDING_MERGE_ROUNDS;
              if (waitForPending) pendingMergeRounds++;
              if (blocker.kind === "failing" || waitForPending) {
                maxTotalLoops++;
                return { outcome: "next_round" } satisfies MergeResult;
              }
              return {
                outcome: "refused",
                reason:
                  blocker.kind === "pending"
                    ? `Checks are still running: ${blocker.names.join(", ")}`
                    : "No check could be read for the reviewed head",
              } satisfies MergeResult;
            });

          const mergeAttempt = yield* attemptMerge(`merge-pr-${round}`);
          if (mergeAttempt.outcome === "next_round") continue;

          if (mergeAttempt.outcome === "refused") {
            const afterMergeErr = yield* step(
              `verify-after-merge-error-${round}`,
              { returns: PrSnapshotSchema },
              viewPr(policy.repo, payload.prNumber),
            );
            if (afterMergeErr.state === "CLOSED") {
              return yield* stop(`PR #${pr.number} was closed externally`);
            }
            if (afterMergeErr.state !== "MERGED") {
              // --match-head-commit refuses a head that moved after the check above.
              if (afterMergeErr.headRefOid !== inspection.headSha) {
                return yield* stopHeadMoved(afterMergeErr.headRefOid, "during merge");
              }
              if (goesToConflictFix(afterMergeErr.mergeable)) {
                continue;
              }
              // Any other refusal (a ruleset or branch-protection requirement, a GitHub outage) needs
              // someone to clear the blocker. Ask, then retry at the reviewed head; never stop on a
              // step that a resume could only fail again.
              let refusal = mergeAttempt.reason;
              let staleBase = mergeAttempt.staleBase === true;
              let nextRound = false;
              // A refusal from checks still running, or from an Actions job GitHub abandoned without a
              // runner, clears itself: re-run the abandoned jobs, wait for checks, and merge again
              // before asking anyone.
              let autoMerged = false;
              // Re-reads the PR around an automatic retry, since it can be merged, closed, pushed to,
              // or made conflicting meanwhile. Only "open" leaves the reviewed head to merge.
              const recheckForAutoMerge = (stepName: string, when: string) =>
                Effect.gen(function* () {
                  const latest = yield* step(
                    stepName,
                    { returns: PrSnapshotSchema },
                    viewPr(policy.repo, payload.prNumber),
                  );
                  if (latest.state === "MERGED") return "merged" as const;
                  if (latest.state === "CLOSED") {
                    return yield* stop(`PR #${pr.number} was closed externally`);
                  }
                  if (latest.headRefOid !== inspection.headSha) {
                    return yield* stopHeadMoved(latest.headRefOid, when);
                  }
                  return goesToConflictFix(latest.mergeable)
                    ? ("conflicting" as const)
                    : ("open" as const);
                });
              for (let auto = 1; auto <= MAX_STALLED_CHECK_RETRIES; auto++) {
                const stalled = yield* step(
                  `stalled-checks-${round}-${auto}`,
                  {
                    returns: Schema.Struct({
                      pending: Schema.Number,
                      rerunRunIds: Schema.Array(Schema.String),
                    }),
                  },
                  rerunAbandonedChecks(policy, pr.number),
                );
                if (stalled.pending === 0 && stalled.rerunRunIds.length === 0) break;
                if (stalled.rerunRunIds.length > 0) {
                  yield* step(
                    `stalled-checks-register-${round}-${auto}`,
                    { returns: Schema.Void },
                    waitForChecksRegistration(),
                  );
                }
                // T3's wait alone never looks for a stuck job, so from version 12 this settles the checks.
                // A timeout still leads to the refused-merge ask below.
                if (mayRerunStuckJobs) {
                  const settled = yield* settleChecks(`stalled-${round}-${auto}`, false, overriddenChecks, false, true);
                  if (settled.assessment === "pending") break;
                } else {
                  const settled = yield* pullRequests.wait(`wait-stalled-checks-${round}-${auto}`, prRef, {
                    until: "checks",
                    timeout: "90 minutes",
                  });
                  if (Option.isNone(settled)) break;
                }
                const beforeAuto = yield* recheckForAutoMerge(
                  `verify-before-merge-auto-${round}-${auto}`,
                  "while checks were re-run",
                );
                if (beforeAuto !== "open") {
                  autoMerged = beforeAuto === "merged";
                  nextRound = beforeAuto === "conflicting";
                  break;
                }
                const autoRetry = yield* attemptMerge(`merge-pr-${round}-auto-${auto}`);
                if (autoRetry.outcome !== "refused") {
                  autoMerged = autoRetry.outcome === "merged";
                  nextRound = autoRetry.outcome === "next_round";
                  break;
                }
                const afterAuto = yield* recheckForAutoMerge(
                  `verify-after-merge-auto-${round}-${auto}`,
                  "during merge",
                );
                if (afterAuto !== "open") {
                  autoMerged = afterAuto === "merged";
                  nextRound = afterAuto === "conflicting";
                  break;
                }
                refusal = autoRetry.reason;
                staleBase = autoRetry.staleBase === true;
              }
              for (let attempt = 1; !autoMerged && !nextRound; attempt++) {
                const decision = yield* ask(`escalate-merge-${round}-${attempt}`, {
                  kind: "escalate",
                  title: `Merge of ${policy.id}#${pr.number} was refused: ${summarizeMergeRefusal(refusal)}`,
                  choices: buildEscalationChoices(staleBase ? "stale_base" : "merge", false),
                  data: { error: refusal, reviewedHead: inspection.headSha },
                  links: [{ label: `${policy.repo}#${pr.number}`, url: pr.url }],
                  timeout: "7 days",
                });
                if (Option.isNone(decision) || decision.value.choice !== "retry") {
                  return yield* stop(`merge refused, handed off to human: ${summarizeMergeRefusal(refusal)}`);
                }

                const beforeRetry = yield* step(
                  `verify-before-merge-retry-${round}-${attempt}`,
                  { returns: PrSnapshotSchema },
                  viewPr(policy.repo, payload.prNumber),
                );
                if (beforeRetry.state === "MERGED") break;
                if (beforeRetry.state === "CLOSED") {
                  return yield* stop(`PR #${pr.number} was closed externally`);
                }
                if (beforeRetry.headRefOid !== inspection.headSha) {
                  return yield* stopHeadMoved(beforeRetry.headRefOid, "while the merge was refused");
                }

                const retry = yield* attemptMerge(`merge-pr-${round}-retry-${attempt}`, staleBase);
                if (retry.outcome !== "refused") {
                  nextRound = retry.outcome === "next_round";
                  break;
                }

                const afterRetry = yield* step(
                  `verify-after-merge-retry-${round}-${attempt}`,
                  { returns: PrSnapshotSchema },
                  viewPr(policy.repo, payload.prNumber),
                );
                if (afterRetry.state === "MERGED") break;
                if (afterRetry.state === "CLOSED") {
                  return yield* stop(`PR #${pr.number} was closed externally`);
                }
                if (afterRetry.headRefOid !== inspection.headSha) {
                  return yield* stopHeadMoved(afterRetry.headRefOid, "during merge");
                }
                if (goesToConflictFix(afterRetry.mergeable)) {
                  nextRound = true;
                  break;
                }
                refusal = retry.reason;
                staleBase = retry.staleBase === true;
              }
              if (nextRound) continue;
            }
          }

          // Elevated changes merged without a human get a label so the owner can audit them later.
          if (!requiresHumanApproval && elevatedFiles.length > 0) {
            yield* step(
              `label-auto-merged-elevated-${round}`,
              { returns: Schema.Boolean },
              addPrLabelsBestEffort(policy.repo, pr.number, [WORKFLOW_LABELS.autoMergedElevated]),
            );
          }
        }

        // Before the unblock step, which starts the tickets these comments are for. A failure never
        // blocks the merge's cleanup: the notes stay stored, which holds those tickets until the
        // dispatcher delivers them.
        yield* step.try(
          `post-follow-ups-${round}`,
          { returns: Schema.Array(Schema.Number) },
          deliverFollowUps(policy, pr),
        );

        yield* step(
          `post-merge-unblock-${round}`,
          { returns: Schema.Void },
          Effect.gen(function* () {
            const seenParentSpecs = new Set<number>();
            const completedSpecs: Array<{ readonly number: number; readonly title: string }> = [];
            let parentHasExcludedLabel = false;

            for (const issueNum of linkedNumbers) {
              yield* editIssueLabels(policy.repo, issueNum, {
                remove: ISSUE_CLAIM_LABELS,
              });
              yield* closeIssue(policy.repo, issueNum, "completed");

              const parent = yield* getParentSpecStatus(policy.repo, issueNum, linkedNumbers);
              if (!parent || seenParentSpecs.has(parent.number)) continue;
              seenParentSpecs.add(parent.number);

              const parentIsExcluded =
                parent.labels.includes(WORKFLOW_LABELS.archReview) ||
                parent.labels.includes(WORKFLOW_LABELS.retro);
              if (parentIsExcluded) {
                parentHasExcludedLabel = true;
              }

              if (
                parent.state === "OPEN" &&
                parent.labels.includes(WORKFLOW_LABELS.spec) &&
                parent.allSubIssuesClosed
              ) {
                yield* editIssueLabels(policy.repo, parent.number, {
                  remove: ISSUE_CLAIM_LABELS,
                });
                yield* closeIssue(
                  policy.repo,
                  parent.number,
                  "completed",
                  `All ${parent.totalSubIssues} sub-issues completed (final PR #${pr.number}).`,
                );
                if (!parentIsExcluded) {
                  completedSpecs.push({ number: parent.number, title: parent.title });
                }
              }
            }

            if (policy.archReviewEnabled) {
              const isExcludedForArchReview =
                renovateAuthor ||
                parentHasExcludedLabel ||
                pr.labels.includes(WORKFLOW_LABELS.archReview) ||
                pr.labels.includes(WORKFLOW_LABELS.retro) ||
                linkedIssueLabels.includes(WORKFLOW_LABELS.archReview) ||
                linkedIssueLabels.includes(WORKFLOW_LABELS.retro);
              const excludeCommitSha = isExcludedForArchReview
                ? yield* getPrMergeCommitSha(policy.repo, pr.number)
                : undefined;
              yield* recordArchReviewMergeEvent(policy, {
                excludeCommitSha,
                completedSpecs,
              });
            }

            yield* recordRunNote(policy.id, {
              runId: run.id,
              repo: policy.repo,
              stage: "pr",
              targetRef: `PR #${pr.number}`,
              outcome: "merged",
              notes: `Merged PR #${pr.number} (${ciFixesUsed} CI fix, ${reviewFixesUsed} review fix, ${conflictFixesUsed} conflict fix). ${reviewSummary.slice(0, 260)}`,
              fixRounds: ciFixesUsed + reviewFixesUsed + conflictFixesUsed,
            });
            yield* maybeStartRetroIfDue(registry.retro, policy);

            if (registry.implement || registry.toTickets) {
              const inFlightParentSpecs = yield* findInFlightToTicketsParents(
                policy.repo,
                registry,
              );
              const readyIssues = yield* listOpenIssues(
                policy.repo,
                WORKFLOW_LABELS.readyForAgent,
                1000,
              );
              const gates = readyIssues.length > 0 ? yield* loadDispatchGates(policy) : undefined;
              const unblockCandidates: GhIssueSummary[] = [];
              for (const candidate of oldestFirst(readyIssues)) {
                if (candidate.state !== "OPEN") continue;
                // Specs go to `to-tickets`, which isn't milestone-gated.
                if (
                  !candidate.labels.includes(WORKFLOW_LABELS.spec) &&
                  isHeldByMilestoneGate(candidate, gates)
                ) {
                  continue;
                }
                if (!isTrustedIssueAuthor(candidate, policy)) continue;
                if (candidate.labels.includes(WORKFLOW_LABELS.specSplit)) continue;
                if (candidate.labels.includes(WORKFLOW_LABELS.agentWorking)) continue;
                if (candidate.labels.includes(WORKFLOW_LABELS.agentWaiting)) continue;
                const parentSpecNum = extractParentSpecNumber(candidate.body);
                if (parentSpecNum !== null && inFlightParentSpecs.has(parentSpecNum)) continue;
                unblockCandidates.push(candidate);
              }

              // One query for every candidate; only an issue it couldn't read is looked up on its own.
              const batchRelations = yield* loadIssueRelationsBatch(
                policy.repo,
                unblockCandidates.map((candidate) => candidate.number),
              );
              const openPrs = unblockCandidates.length > 0 ? yield* listOpenPrs(policy.repo, 50) : [];
              const isHeldByOverlap = createStartCheck(policy);
              for (const candidate of mostAwaitedFirst(unblockCandidates, batchRelations)) {
                const relations =
                  batchRelations.get(candidate.number) ??
                  (yield* tryGetIssueRelations(policy.repo, candidate.number));
                if (!relations) continue;
                if (relations.subIssueCount > 0 || relations.openBlockers.length > 0) continue;
                if (openPrs.some((open) => prHoldsIssue(policy, open, candidate.number))) continue;

                const isSpec = candidate.labels.includes(WORKFLOW_LABELS.spec);
                const nextWorkflow = isSpec ? registry.toTickets : registry.implement;
                if (!nextWorkflow) continue;
                const stagePrefix = `${isSpec ? "to-tickets" : "implement"}/${policy.repo}#${candidate.number}/`;
                const existing = yield* runs({
                  workflow: nextWorkflow,
                  keyPrefix: stagePrefix,
                  limit: 50,
                });
                const key = nextIssueRunKey(`${stagePrefix}${candidate.updatedAt}`, existing);
                if (!key) continue;
                // Any merged PR's notes, not only this one's.
                if (yield* isAwaitingFollowUps(policy, candidate.number)) continue;
                if (!isSpec && (yield* isHeldByOverlap(candidate))) continue;
                yield* start(
                  nextWorkflow,
                  {
                    repo: policy.repo,
                    issueNumber: candidate.number,
                    reason: `unblocked-by-pr-${pr.number}`,
                  },
                  {
                    key,
                    subject: candidate.url,
                  },
                );
              }
            }

            // Evaluate arch-review AFTER unblocking dependent tickets so `hasActiveRepoWork` sees newly queued runs.
            yield* maybeStartArchReviewIfDue(registry.archReview, policy, registry);
          }),
        );

        return { prNumber: pr.number, merged: true, fixRounds: ciFixesUsed + reviewFixesUsed };
      }
    }),
  );
}
