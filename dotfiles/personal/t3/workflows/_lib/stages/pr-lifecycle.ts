import {
  maybeStartArchReviewIfDue,
  recordArchReviewMergeEvent,
} from "../arch-review-state.ts";
import {
  canAutoFixRenovatePr,
  DEFAULT_BUDGETS,
  getRepoPolicy,
  isRenovateBot,
  isTrustedIssueAuthor,
  isTrustedPrAuthor,
  ISSUE_CLAIM_LABELS,
  type RepoPolicy,
  WORKFLOW_LABELS,
} from "../config.ts";
import {
  checkPrePublishGuards,
  cleanupReviewWorktree,
  cleanupRunReviewWorktrees,
  closeIssue,
  commentOnIssue,
  editIssueLabels,
  extractClosingIssueNumbers,
  findOpenPrForIssue,
  findSupersedingMergedPr,
  getFailedChecksSummary,
  getParentSpecStatus,
  getPrMergeCommitSha,
  getPrState,
  inspectPrDiff,
  isPrDiffEmpty,
  listOpenIssues,
  listRecentMergedPrs,
  mergePrAtHead,
  prepareReviewWorktree,
  pushAndCreatePr,
  tryGetIssueRelations,
  viewIssue,
  viewIssueWithComments,
  viewPr,
  waitForChecksRegistration,
} from "../github.ts";
import {
  buildFixBrief,
  buildReviewBrief,
  formatLinkedIssueContext,
  WORKFLOW_COMMENT_PREFIXES,
} from "../prompts.ts";
import type { ProviderRouteId } from "../routing.ts";
import { maybeStartRetroIfDue, recordRunNote } from "../run-notes.ts";
import { releaseLinkedIssuesOfEndedPr } from "./ended-pr.ts";
import {
  findInFlightToTicketsParents,
  isActiveStatus,
  type PrTargetPayload,
  PrTargetPayloadSchema,
  runAgentWithFallback,
  WORKFLOW_RESUME_AFTER,
  type WorkflowRegistry,
} from "./shared.ts";
import { extractParentSpecNumber } from "./to-tickets.ts";

export type EscalationKind = "conflict" | "ci" | "review";

export function buildEscalationChoices(
  kind: EscalationKind,
  canGrantAgentRound: boolean,
): ReadonlyArray<T3WorkflowTypes.AskChoiceObject> {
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
    { value: "merge", description: "Override and squash-merge anyway" },
    { value: "retry", description: "I pushed fixes; re-run CI & review" },
    { value: "hold", description: "Stop workflow and leave PR open" },
  ];
}

export function loadLinkedIssuesForReview(
  policy: RepoPolicy,
  linkedNumbers: ReadonlyArray<number>,
): T3WorkflowTypes.Effect<{ readonly context: string; readonly labels: ReadonlyArray<string> }> {
  return Effect.gen(function* () {
    if (linkedNumbers.length === 0) return { context: "", labels: [] };
    const chunks: string[] = [];
    const labelSet = new Set<string>();
    for (const num of linkedNumbers.slice(0, 3)) {
      const issue = yield* viewIssueWithComments(policy.repo, num);
      chunks.push(formatLinkedIssueContext(policy, issue));
      for (const label of issue.labels) {
        labelSet.add(label);
      }
    }
    return { context: chunks.join("\n\n"), labels: [...labelSet] };
  });
}

export function registerPrLifecycleWorkflow(registry: WorkflowRegistry) {
  const { workflow, step, ask, within, title, tags, subject, stop, skip, start, runs, store, pullRequests } =
    T3;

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
    protectedFiles: Schema.Array(Schema.String),
    renovateExempt: Schema.Boolean,
  });

  const ReviewOutcomeSchema = Schema.Struct({
    verdict: Schema.Literals(["pass", "changes", "human"]),
    summary: Schema.String,
    findings: Schema.Array(Schema.String),
    runNotes: Schema.String,
  });

  const ReviewWorktreeSchema = Schema.Struct({
    worktreePath: Schema.String,
    headSha: Schema.String,
  });

  const FixOutcomeSchema = Schema.Struct({
    outcome: Schema.Literals(["fixed", "needs_info"]),
    branch: Schema.String,
    headSha: Schema.String,
    summary: Schema.String,
    question: Schema.optional(Schema.String),
    runNotes: Schema.String,
  });

  const LastPassSchema = Schema.Struct({
    headSha: Schema.String,
    patchId: Schema.String,
    passedAt: Schema.String,
  });

  const ActivePrShaSchema = Schema.Struct({
    runId: Schema.String,
    headSha: Schema.String,
  });

  const PrePublishSchema = Schema.Struct({
    ok: Schema.Boolean,
    reason: Schema.String,
    commitsAhead: Schema.Number,
    changedFiles: Schema.Array(Schema.String),
    protectedFiles: Schema.Array(Schema.String),
    hasConflictMarkers: Schema.Boolean,
  });

  return workflow(
    "pr-lifecycle",
    {
      version: 1,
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
          if (end.outcome !== "stopped") return;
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

      let pr = yield* step(
        "load-pr-initial",
        { returns: PrSnapshotSchema, retry: { times: 2, schedule: Schedule.exponential("2 seconds") } },
        viewPr(policy.repo, payload.prNumber),
      );
      yield* subject(pr.url);

      if (pr.state !== "OPEN" || pr.isDraft) {
        return yield* skip(`PR #${pr.number} is ${pr.isDraft ? "draft" : pr.state}`);
      }

      const trustedAuthor = isTrustedPrAuthor(pr, policy);
      const renovateAuthor = isRenovateBot(pr.author);
      const canAutoFixCi = trustedAuthor || canAutoFixRenovatePr(pr);
      let maxCiFixes = trustedAuthor
        ? DEFAULT_BUDGETS.ciFixAttempts
        : canAutoFixRenovatePr(pr)
          ? DEFAULT_BUDGETS.renovateCiFixAttempts
          : 0;
      let maxReviewFixes = trustedAuthor ? DEFAULT_BUDGETS.reviewRounds : 0;
      let maxConflictFixes = trustedAuthor ? DEFAULT_BUDGETS.conflictAttempts : 0;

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
        }),
      ]);

      let linkedNumbers = extractClosingIssueNumbers(pr.body);
      // Accept legacy string journals from runs started before arch-review added `labels`.
      const linkedIssuesInfo = yield* step(
        "load-linked-issues",
        { returns: LinkedIssuesInfoSchema },
        loadLinkedIssuesForReview(policy, linkedNumbers),
      );
      let linkedIssueContext =
        typeof linkedIssuesInfo === "string" ? linkedIssuesInfo : linkedIssuesInfo.context;
      let linkedIssueLabels =
        typeof linkedIssuesInfo === "string" ? [] : linkedIssuesInfo.labels;

      let activeThread: T3WorkflowTypes.AgentThread | undefined = payload.implementThreadId
        ? { threadId: payload.implementThreadId }
        : undefined;
      let activeThreadProvider: ProviderRouteId | undefined = payload.implementProvider;
      const buildFixSessionTarget = (headRefName: string, branchSlug: string) =>
        activeThread
          ? { thread: activeThread, threadProvider: activeThreadProvider }
          : {
              project: policy.projectPath,
              writableWorktree: {
                stage: "fix" as const,
                baseBranch: headRefName,
                branchSlug,
              },
              runtimeMode: "full-access" as const,
              interactionMode: "default" as const,
            };

      let ciFixesUsed = 0;
      let reviewFixesUsed = 0;
      let conflictFixesUsed = 0;
      let maxTotalLoops =
        DEFAULT_BUDGETS.ciFixAttempts +
        DEFAULT_BUDGETS.reviewRounds +
        DEFAULT_BUDGETS.conflictAttempts +
        1;

      const prRef = { project: policy.projectPath, url: pr.url };
      // The dispatcher leaves a running PR alone, and by the time this run stops the PR may have aged
      // out of its closed-PR window. A PR closed under this run hands its issues to a human here, so
      // they are not implemented again; it is the same best-effort hand-off the dispatcher performs.
      const handOffClosedPr = (name: string) =>
        step(
          name,
          { returns: Schema.Void },
          Effect.gen(function* () {
            yield* releaseLinkedIssuesOfEndedPr(
              policy,
              { ...pr, isCrossRepository: pr.isCrossRepository ?? true },
              "CLOSED",
            );
          }),
        );
      const passStoreKey = `pr-pass/${policy.id}/${pr.number}`;
      const activeShaKey = `pr-active-sha/${policy.id}/${pr.number}`;

      yield* step(
        "claim-active-sha-initial",
        { returns: Schema.Void },
        store.entry(activeShaKey, ActivePrShaSchema).set({
          runId: run.id,
          headSha: pr.headRefOid,
        }),
      );

      for (let round = 1; round <= maxTotalLoops; round++) {
        if (round > 1) {
          pr = yield* step(
            `reload-pr-${round}`,
            { returns: PrSnapshotSchema },
            viewPr(policy.repo, payload.prNumber),
          );
          if (pr.state !== "OPEN") {
            if (pr.state === "CLOSED") yield* handOffClosedPr(`hand-off-closed-pr-${round}`);
            return yield* stop(`PR #${pr.number} is now ${pr.state}`);
          }
          linkedNumbers = extractClosingIssueNumbers(pr.body);
          const refreshedIssues = yield* step(
            `reload-linked-issues-${round}`,
            { returns: LinkedIssuesInfoSchema },
            loadLinkedIssuesForReview(policy, linkedNumbers),
          );
          linkedIssueContext =
            typeof refreshedIssues === "string" ? refreshedIssues : refreshedIssues.context;
          linkedIssueLabels =
            typeof refreshedIssues === "string" ? [] : refreshedIssues.labels;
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
                const found = findSupersedingMergedPr(merged, linkedNumbers, pr.number);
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

        // 1. Wait for GitHub Actions CI (`ci.yml`) to settle BEFORE spending strong-model review quota.
        const standingOpt = yield* pullRequests.wait(`wait-checks-${round}`, prRef, {
          until: "checks",
          timeout: "90 minutes",
        });

        if (Option.isNone(standingOpt)) {
          return yield* stop(`timed out waiting for CI checks on PR #${pr.number}`);
        }
        const standing = standingOpt.value;
        if (standing.state !== "open") {
          if (standing.state === "closed") yield* handOffClosedPr(`hand-off-closed-pr-${round}`);
          return yield* stop(`PR #${pr.number} became ${standing.state} while waiting for checks`);
        }

        // 2. Handle merge conflicts (trusted authors only; never execute untrusted PR branches).
        if (standing.mergeability === "conflicting" || pr.mergeable === "CONFLICTING") {
          let operatorNote = "";
          if (!trustedAuthor || conflictFixesUsed >= maxConflictFixes) {
            const choice = yield* ask(`escalate-conflict-${round}`, {
              kind: "escalate",
              title: trustedAuthor
                ? `PR ${policy.id}#${pr.number} has merge conflicts (${conflictFixesUsed}/${maxConflictFixes} fix rounds used)`
                : `PR ${policy.id}#${pr.number} has merge conflicts`,
              choices: buildEscalationChoices("conflict", trustedAuthor),
              links: [{ label: `${policy.repo}#${pr.number}`, url: pr.url }],
              timeout: "7 days",
            });
            if (Option.isNone(choice) || choice.value.choice === "hold") {
              return yield* stop("merge conflicts handed off to human");
            }
            if (choice.value.choice === "grant_round" && trustedAuthor) {
              maxConflictFixes++;
              maxTotalLoops++;
              operatorNote = choice.value.reason?.trim() ?? "";
            } else if (choice.value.choice === "retry") {
              maxTotalLoops++;
              continue;
            } else {
              return yield* stop("merge conflicts handed off to human");
            }
          }

          conflictFixesUsed++;
          const conflictDetails =
            `Merge \`origin/${pr.baseRefName}\` into \`${pr.headRefName}\`, resolve all conflicts cleanly without dropping intentional changes, and verify checks pass.${operatorNote ? `\n\nOperator note: ${operatorNote}` : ""}`;
          const conflictFix = yield* within(
            `repo-work:${policy.id}`,
            { limit: 1 },
            runAgentWithFallback({
              name: `fix-conflict-${round}`,
              tier: "standard",
              seed: `${policy.repo}#${pr.number}:conflict:${round}`,
              ...buildFixSessionTarget(pr.headRefName, `pr-${pr.number}-conflict-${round}`),
              title: `Resolve conflicts ${policy.id}#${pr.number}`,
              brief: buildFixBrief(policy, pr, "conflict", conflictDetails),
              returns: FixOutcomeSchema,
              timeout: "45 minutes",
            }),
          );

          if (conflictFix.outcome !== "done" || conflictFix.value.outcome !== "fixed") {
            return yield* stop(`conflict resolution failed on round ${round}`);
          }
          activeThread = conflictFix.thread;
          activeThreadProvider = conflictFix.provider ?? activeThreadProvider;

          const guard = yield* step(
            `guard-conflict-${round}`,
            { returns: PrePublishSchema },
            checkPrePublishGuards(policy, conflictFix.value.branch),
          );
          if (!guard.ok) return yield* stop(`pre-publish guard failed: ${guard.reason}`);

          yield* step(
            `push-conflict-${round}`,
            { returns: Schema.Struct({ number: Schema.Number, url: Schema.String, headSha: Schema.String }) },
            Effect.gen(function* () {
              const pushed = yield* pushAndCreatePr(policy, {
                branch: conflictFix.value.branch,
                title: pr.title,
                body: pr.body,
                existingPrNumber: pr.number,
                targetBranch: pr.headRefName,
                expectedRemoteSha: pr.headRefOid,
              });
              yield* store.entry(activeShaKey, ActivePrShaSchema).set({
                runId: run.id,
                headSha: pushed.headSha,
              });
              yield* waitForChecksRegistration();
              return pushed;
            }),
          );
          continue;
        }

        // 3. Handle failing CI checks.
        if (standing.checks === "failing") {
          const ciDetails = yield* step(
            `read-failed-checks-${round}`,
            { returns: Schema.String },
            getFailedChecksSummary(policy.repo, pr.number),
          );

          let operatorNote = "";
          if (!canAutoFixCi || ciFixesUsed >= maxCiFixes) {
            const ciDecision = yield* ask(`escalate-ci-${round}`, {
              kind: "escalate",
              title: `CI failed on ${policy.id}#${pr.number} (${ciFixesUsed}/${maxCiFixes} auto-fixes used)`,
              choices: buildEscalationChoices("ci", canAutoFixCi),
              data: { failedChecks: ciDetails },
              links: [{ label: `${policy.repo}#${pr.number}`, url: pr.url }],
              timeout: "7 days",
            });
            if (Option.isNone(ciDecision) || ciDecision.value.choice === "hold") {
              return yield* stop("CI failure escalated to human");
            }
            if (ciDecision.value.choice === "grant_round" && canAutoFixCi) {
              maxCiFixes++;
              maxTotalLoops++;
              operatorNote = ciDecision.value.reason?.trim() ?? "";
            } else if (ciDecision.value.choice === "retry") {
              maxTotalLoops++;
              continue;
            } else {
              return yield* stop("CI failure escalated to human");
            }
          }

          ciFixesUsed++;
          const ciFixDetails = operatorNote ? `${ciDetails}\n\nOperator note: ${operatorNote}` : ciDetails;
          const ciFix = yield* within(
            `repo-work:${policy.id}`,
            { limit: 1 },
            runAgentWithFallback({
              name: `fix-ci-${round}`,
              tier: "standard",
              seed: `${policy.repo}#${pr.number}:ci:${round}`,
              ...buildFixSessionTarget(pr.headRefName, `pr-${pr.number}-ci-${ciFixesUsed}`),
              title: `Fix CI ${policy.id}#${pr.number} (round ${ciFixesUsed})`,
              brief: buildFixBrief(policy, pr, "ci", ciFixDetails),
              returns: FixOutcomeSchema,
              timeout: "45 minutes",
            }),
          );

          if (ciFix.outcome !== "done" || ciFix.value.outcome !== "fixed") {
            return yield* stop(`CI fix failed on round ${round}`);
          }
          activeThread = ciFix.thread;
          activeThreadProvider = ciFix.provider ?? activeThreadProvider;

          const guard = yield* step(
            `guard-ci-${round}`,
            { returns: PrePublishSchema },
            checkPrePublishGuards(policy, ciFix.value.branch),
          );
          if (!guard.ok) return yield* stop(`pre-publish guard failed: ${guard.reason}`);

          yield* step(
            `push-ci-${round}`,
            { returns: Schema.Struct({ number: Schema.Number, url: Schema.String, headSha: Schema.String }) },
            Effect.gen(function* () {
              const pushed = yield* pushAndCreatePr(policy, {
                branch: ciFix.value.branch,
                title: pr.title,
                body: pr.body,
                existingPrNumber: pr.number,
                targetBranch: pr.headRefName,
                expectedRemoteSha: pr.headRefOid,
              });
              yield* store.entry(activeShaKey, ActivePrShaSchema).set({
                runId: run.id,
                headSha: pushed.headSha,
              });
              yield* waitForChecksRegistration();
              return pushed;
            }),
          );

          yield* step(
            `note-ci-fix-${round}`,
            { returns: Schema.Void },
            recordRunNote(policy.id, {
              runId: run.id,
              repo: policy.repo,
              stage: "fix",
              targetRef: `PR #${pr.number}`,
              outcome: `ci-fix-${ciFixesUsed}`,
              notes: ciFix.value.runNotes || ciFix.value.summary,
              fixRounds: ciFixesUsed + reviewFixesUsed,
            }),
          );
          continue;
        }

        // 4. Inspect diff: Protected Paths + Renovate uses:-only exemption + patch-id carry-review.
        const inspection = yield* step(
          `inspect-diff-${round}`,
          { returns: DiffInspectionSchema },
          inspectPrDiff(policy, pr),
        );

        const carriedPass = yield* step(
          `check-carry-review-${round}`,
          { returns: Schema.Boolean },
          Effect.gen(function* () {
            if (!inspection.patchId) return false;
            const prev = yield* store.entry(passStoreKey, LastPassSchema).get;
            return Option.isSome(prev) && prev.value.patchId === inspection.patchId;
          }),
        );

        let verdict: "pass" | "changes" | "human" = "pass";
        let reviewSummary = "Carried over prior passing review (verbatim patch-id match after base update).";
        let findings: ReadonlyArray<string> = [];

        if (!carriedPass) {
          const reviewAttempt = yield* within(
            "agent-pool:review",
            { limit: 3 },
            Effect.gen(function* () {
              const reviewWorktree = yield* step(
                `prepare-review-worktree-${round}`,
                { returns: ReviewWorktreeSchema },
                prepareReviewWorktree(policy, pr, {
                  runId: run.id,
                  round,
                  expectedHeadSha: inspection.headSha,
                }),
              );

              const attempt = yield* runAgentWithFallback({
                name: `review-${round}`,
                tier: "strong",
                seed: `${policy.repo}#${pr.number}:review:${reviewWorktree.headSha}`,
                project: policy.projectPath,
                brief: buildReviewBrief(
                  policy,
                  pr,
                  inspection.changedFiles,
                  linkedIssueContext,
                  renovateAuthor,
                  reviewWorktree.headSha,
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
              });

              yield* step(
                `cleanup-review-worktree-${round}`,
                { returns: Schema.Void },
                cleanupReviewWorktree(policy, reviewWorktree.worktreePath),
              );

              return attempt;
            }),
          );

          if (reviewAttempt.outcome === "failed") {
            return yield* stop(`review failed: ${reviewAttempt.reason}`);
          }

          verdict = reviewAttempt.value.verdict;
          reviewSummary = reviewAttempt.value.summary;
          findings = reviewAttempt.value.findings;

          yield* step(
            `comment-review-${round}`,
            { returns: Schema.Void },
            pullRequests.comment(
              prRef,
              `### Agent Review (${verdict})\n\n${reviewSummary}${findings.length > 0 ? `\n\n**Findings:**\n${findings.map((f) => `- ${f}`).join("\n")}` : ""}`,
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

        // 5. Handle requested changes via bounded fix loop (trusted authors only).
        if (verdict === "changes") {
          let runReviewFix = true;
          let operatorNote = "";
          if (!trustedAuthor || reviewFixesUsed >= maxReviewFixes) {
            const escalateReview = yield* ask(`escalate-review-${round}`, {
              kind: "escalate",
              title: `PR ${policy.id}#${pr.number} still needs changes (${reviewFixesUsed}/${maxReviewFixes} fix rounds used)`,
              choices: buildEscalationChoices("review", trustedAuthor),
              data: { summary: reviewSummary, findings },
              links: [{ label: `${policy.repo}#${pr.number}`, url: pr.url }],
              timeout: "7 days",
            });
            if (Option.isNone(escalateReview) || escalateReview.value.choice === "hold") {
              return yield* stop("review changes escalated to human");
            }
            if (escalateReview.value.choice === "grant_round" && trustedAuthor) {
              maxReviewFixes++;
              maxTotalLoops++;
              operatorNote = escalateReview.value.reason?.trim() ?? "";
            } else if (escalateReview.value.choice === "retry") {
              maxTotalLoops++;
              continue;
            } else if (escalateReview.value.choice === "merge") {
              // Fall through to merge on explicit operator override.
              verdict = "pass";
              runReviewFix = false;
            } else {
              return yield* stop("review changes escalated to human");
            }
          }

          if (runReviewFix) {
            reviewFixesUsed++;
            const reviewFixDetails = `${reviewSummary}\n\n${findings.map((f) => `- ${f}`).join("\n")}${operatorNote ? `\n\nOperator note: ${operatorNote}` : ""}`;
            const reviewFix = yield* within(
              `repo-work:${policy.id}`,
              { limit: 1 },
              runAgentWithFallback({
                name: `fix-review-${round}`,
                tier: "standard",
                seed: `${policy.repo}#${pr.number}:review-fix:${round}`,
                ...buildFixSessionTarget(pr.headRefName, `pr-${pr.number}-review-${reviewFixesUsed}`),
                title: `Fix review ${policy.id}#${pr.number} (round ${reviewFixesUsed})`,
                brief: buildFixBrief(policy, pr, "review", reviewFixDetails),
                returns: FixOutcomeSchema,
                timeout: "45 minutes",
              }),
            );

            if (reviewFix.outcome !== "done" || reviewFix.value.outcome !== "fixed") {
              return yield* stop(`review fix failed on round ${round}`);
            }
            activeThread = reviewFix.thread;
            activeThreadProvider = reviewFix.provider ?? activeThreadProvider;

            const guard = yield* step(
              `guard-review-fix-${round}`,
              { returns: PrePublishSchema },
              checkPrePublishGuards(policy, reviewFix.value.branch),
            );
            if (!guard.ok) return yield* stop(`pre-publish guard failed: ${guard.reason}`);

            yield* step(
              `push-review-fix-${round}`,
              { returns: Schema.Struct({ number: Schema.Number, url: Schema.String, headSha: Schema.String }) },
              Effect.gen(function* () {
                const pushed = yield* pushAndCreatePr(policy, {
                  branch: reviewFix.value.branch,
                  title: pr.title,
                  body: pr.body,
                  existingPrNumber: pr.number,
                  targetBranch: pr.headRefName,
                  expectedRemoteSha: pr.headRefOid,
                });
                yield* store.entry(activeShaKey, ActivePrShaSchema).set({
                  runId: run.id,
                  headSha: pushed.headSha,
                });
                yield* waitForChecksRegistration();
                return pushed;
              }),
            );
            continue;
          }
        }

        // Record passing patch-id for future carry-review.
        if (verdict === "pass" && inspection.patchId) {
          yield* step(
            `save-pass-patch-${round}`,
            { returns: Schema.Void },
            store.entry(passStoreKey, LastPassSchema).set({
              headSha: inspection.headSha,
              patchId: inspection.patchId,
              passedAt: new Date().toISOString(),
            }),
          );
        }

        // 6. Deterministic Merge Gate: Protected Paths, manual merge policy, external PRs, or `human` verdict.
        const touchedProtected =
          inspection.protectedFiles.length > 0 && !inspection.renovateExempt;
        const requiresHumanApproval =
          verdict === "human" ||
          touchedProtected ||
          policy.mergePolicy === "manual" ||
          (!trustedAuthor && !renovateAuthor);

        if (requiresHumanApproval) {
          const stateBeforeApproval = yield* step(
            `verify-open-before-approval-${round}`,
            { returns: Schema.String },
            getPrState(policy.repo, payload.prNumber),
          );
          if (stateBeforeApproval && stateBeforeApproval !== "OPEN") {
            if (stateBeforeApproval === "CLOSED") {
              yield* handOffClosedPr(`hand-off-closed-pr-${round}`);
            }
            return yield* stop(`PR #${pr.number} is already ${stateBeforeApproval}`);
          }

          const reasons: string[] = [];
          if (verdict === "human") reasons.push("reviewer requested human judgment");
          if (touchedProtected) {
            reasons.push(`protected paths touched: ${inspection.protectedFiles.join(", ")}`);
          }
          if (policy.mergePolicy === "manual") reasons.push("repo merge policy is manual");
          if (!trustedAuthor && !renovateAuthor) reasons.push(`external author @${pr.author}`);

          const mergeDecision = yield* ask(`approve-merge-${round}`, {
            kind: "merge",
            title: `Merge ${policy.id}#${pr.number}? (${reasons.join("; ")})`,
            choices: [
              { value: "merge", description: "Squash-merge PR now" },
              { value: "fix", description: "Request agent fixes with instructions", requireReason: true },
              { value: "hold", description: "Leave open for manual handling" },
            ],
            data: { summary: reviewSummary, findings, protectedFiles: inspection.protectedFiles },
            links: [{ label: `${policy.repo}#${pr.number}`, url: pr.url }],
            timeout: "7 days",
          });

          if (Option.isNone(mergeDecision) || mergeDecision.value.choice === "hold") {
            return yield* stop(`merge held: ${reasons.join("; ")}`);
          }

          if (mergeDecision.value.choice === "fix" && mergeDecision.value.reason) {
            if (!canAutoFixCi) {
              return yield* stop("cannot run unattended fix on external PR");
            }
            const ownerFix = yield* within(
              `repo-work:${policy.id}`,
              { limit: 1 },
              runAgentWithFallback({
                name: `fix-owner-${round}`,
                tier: "standard",
                seed: `${policy.repo}#${pr.number}:owner:${round}`,
                ...buildFixSessionTarget(pr.headRefName, `pr-${pr.number}-owner-${round}`),
                title: `Operator fix ${policy.id}#${pr.number}`,
                brief: buildFixBrief(policy, pr, "owner", mergeDecision.value.reason),
                returns: FixOutcomeSchema,
                timeout: "45 minutes",
              }),
            );
            if (ownerFix.outcome !== "done" || ownerFix.value.outcome !== "fixed") {
              return yield* stop("operator-requested fix failed");
            }
            activeThread = ownerFix.thread;
            activeThreadProvider = ownerFix.provider ?? activeThreadProvider;
            yield* step(
              `push-owner-fix-${round}`,
              { returns: Schema.Struct({ number: Schema.Number, url: Schema.String, headSha: Schema.String }) },
              Effect.gen(function* () {
                const pushed = yield* pushAndCreatePr(policy, {
                  branch: ownerFix.value.branch,
                  title: pr.title,
                  body: pr.body,
                  existingPrNumber: pr.number,
                  targetBranch: pr.headRefName,
                  expectedRemoteSha: pr.headRefOid,
                });
                yield* store.entry(activeShaKey, ActivePrShaSchema).set({
                  runId: run.id,
                  headSha: pushed.headSha,
                });
                yield* waitForChecksRegistration();
                return pushed;
              }),
            );
            maxTotalLoops++;
            continue;
          }
        }

        // 7. Squash-merge PR and trigger post-merge cleanup + unblock!
        const beforeMerge = yield* step(
          `verify-before-merge-${round}`,
          { returns: Schema.Struct({ state: Schema.String, headSha: Schema.String }) },
          Effect.gen(function* () {
            const latest = yield* viewPr(policy.repo, payload.prNumber);
            return { state: latest.state, headSha: latest.headRefOid };
          }),
        );
        if (beforeMerge.state === "CLOSED") {
          yield* handOffClosedPr(`hand-off-closed-pr-${round}`);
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
          const mergeAttempt = yield* step.try(
            `merge-pr-${round}`,
            { returns: Schema.Void, retry: { times: 2, schedule: Schedule.exponential("5 seconds") } },
            mergePrAtHead(policy.repo, pr.number, inspection.headSha),
          );

          if (mergeAttempt.outcome === "failed") {
            const afterMergeErr = yield* step(
              `verify-after-merge-error-${round}`,
              { returns: PrSnapshotSchema },
              viewPr(policy.repo, payload.prNumber),
            );
            if (afterMergeErr.state === "CLOSED") {
              yield* handOffClosedPr(`hand-off-closed-pr-${round}`);
              return yield* stop(`PR #${pr.number} was closed externally`);
            }
            if (afterMergeErr.state !== "MERGED") {
              // --match-head-commit refuses a head that moved after the check above.
              if (afterMergeErr.headRefOid !== inspection.headSha) {
                return yield* stopHeadMoved(afterMergeErr.headRefOid, "during merge");
              }
              if (afterMergeErr.mergeable === "CONFLICTING" && round < maxTotalLoops) {
                continue;
              }
              yield* step(
                `merge-pr-failed-${round}`,
                { returns: Schema.Void },
                Effect.fail(new Error(mergeAttempt.reason)),
              );
            }
          }
        }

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
                25,
              );
              for (const candidate of readyIssues) {
                if (candidate.state !== "OPEN") continue;
                if (!isTrustedIssueAuthor(candidate, policy)) continue;
                if (candidate.labels.includes(WORKFLOW_LABELS.specSplit)) continue;
                if (candidate.labels.includes(WORKFLOW_LABELS.agentWorking)) continue;
                if (candidate.labels.includes(WORKFLOW_LABELS.agentWaiting)) continue;
                const parentSpecNum = extractParentSpecNumber(candidate.body);
                if (parentSpecNum !== null && inFlightParentSpecs.has(parentSpecNum)) continue;
                const relations = yield* tryGetIssueRelations(policy.repo, candidate.number);
                if (!relations) continue;
                if (relations.subIssueCount > 0 || relations.openBlockers.length > 0) continue;
                const existing = yield* findOpenPrForIssue(policy.repo, candidate.number);
                if (existing) continue;

                const isSpec = candidate.labels.includes(WORKFLOW_LABELS.spec);
                const nextWorkflow = isSpec ? registry.toTickets : registry.implement;
                if (!nextWorkflow) continue;
                const stagePrefix = `${isSpec ? "to-tickets" : "implement"}/${policy.repo}#${candidate.number}/`;
                const activeRuns = yield* runs({
                  workflow: nextWorkflow,
                  keyPrefix: stagePrefix,
                  limit: 10,
                });
                if (activeRuns.some((r) => isActiveStatus(r.status))) {
                  continue;
                }
                yield* start(
                  nextWorkflow,
                  {
                    repo: policy.repo,
                    issueNumber: candidate.number,
                    reason: `unblocked-by-pr-${pr.number}`,
                  },
                  {
                    key: `${stagePrefix}${candidate.updatedAt}`,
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

      return yield* stop(`PR #${pr.number} exceeded maximum lifecycle loops`);
    }),
  );
}
