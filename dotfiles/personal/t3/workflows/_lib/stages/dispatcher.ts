import {
  getEnabledRepos,
  ISSUE_CLAIM_LABELS,
  isTrustedIssueAuthor,
  isTrustedPrAuthor,
  needsAutoTriage,
  parsePrNumberFromRunKey,
  type RepoPolicy,
  WORKFLOW_LABELS,
} from "../config.ts";
import {
  commentOnIssue,
  editIssueLabels,
  extractLinkedIssueNumbers,
  findOpenPrForIssue,
  findRecentMergeClosingIssue,
  type GhIssueSummary,
  type GhPrSummary,
  filterRecentlyClosedPrs,
  isWorkflowOwnedBranch,
  listClosedUnmergedPrs,
  listOpenIssues,
  listOpenPrs,
  listRecentMergedPrs,
  type MergedPrSummary,
  tryGetIssueRelations,
  tryListIssueComments,
  tryListLabelAddedTimes,
  tryLoadLiveTriageState,
  tryViewIssue,
  tryViewPr,
} from "../github.ts";
import { WORKFLOW_COMMENT_PREFIXES } from "../prompts.ts";
import { findInFlightToTicketsParents, isActiveStatus, type WorkflowRegistry } from "./shared.ts";
import { extractParentSpecNumber } from "./to-tickets.ts";

/** A PR rarely closes more issues than this; bounds the GitHub calls a mislinked PR can cause. */
const MAX_LINKED_ISSUES_PER_PR = 5;

/**
 * Settle the issues a workflow PR closes once that PR has ended outside its lifecycle run.
 * Merged: drop the claim labels (GitHub closes the issues). Closed unmerged: hand the issue to a
 * human, since closing the PR means "not this" rather than "try again"; otherwise the dispatcher
 * would implement it again straight away. Returns the issues the dispatcher must hold back this
 * poll: the ones it settled, plus the ones whose hand-off failed and will be retried.
 *
 * Every GitHub call is best-effort, so one issue that cannot be updated (locked, deleted, rate
 * limited) never fails the poll that also dispatches every other repo's work.
 *
 * The comment goes first and is posted once per PR: a failed label edit is retried on the next
 * poll without a second comment, and a person re-adding `ready-for-agent` after the hand-off is
 * respected: `ready-for-human` is cleared and the issue is dispatched normally.
 */
function releaseLinkedIssuesOfEndedPr(
  policy: RepoPolicy,
  pr: {
    readonly number: number;
    readonly body: string;
    readonly headRefName: string;
    readonly author: string;
    readonly isCrossRepository: boolean;
  },
  outcome: "MERGED" | "CLOSED",
): T3WorkflowTypes.Effect<ReadonlyArray<number>> {
  return Effect.gen(function* () {
    const repo = policy.repo;
    const held: Array<number> = [];
    // Only PRs the workflow opened, from this repo: anyone can open and close a fork PR named t3/*.
    if (!isWorkflowOwnedBranch(pr.headRefName)) return held;
    if (pr.isCrossRepository || !isTrustedPrAuthor(pr, policy)) return held;
    for (const issueNumber of extractLinkedIssueNumbers(pr).slice(0, MAX_LINKED_ISSUES_PER_PR)) {
      const issue = yield* tryViewIssue(repo, issueNumber);
      if (!issue || issue.state !== "OPEN") continue;
      const claimed = ISSUE_CLAIM_LABELS.filter((label) => issue.labels.includes(label));
      if (outcome === "MERGED") {
        if (claimed.length > 0) {
          yield* editIssueLabels(repo, issueNumber, { remove: claimed }, { bestEffort: true });
        }
        held.push(issueNumber);
        continue;
      }
      if (!issue.labels.includes(WORKFLOW_LABELS.readyForAgent)) continue;

      const marker = `${WORKFLOW_COMMENT_PREFIXES.workflowPrClosedUnmerged} #${pr.number} `;
      const comments = yield* tryListIssueComments(repo, issueNumber);
      if (comments === null) {
        held.push(issueNumber);
        continue;
      }
      const handoffComment = comments.find((comment) => comment.body.startsWith(marker));
      if (handoffComment) {
        // A `ready-for-agent` added after the hand-off is the retry its comment offered. Only that
        // label event counts: `updatedAt` also moves on unrelated comments and label changes.
        const readdedTimes = yield* tryListLabelAddedTimes(
          repo,
          issueNumber,
          WORKFLOW_LABELS.readyForAgent,
        );
        // Without the timeline a retry cannot be told from an unfinished hand-off, and guessing
        // wrong would undo the operator's retry, so wait for the next poll.
        if (readdedTimes === null) {
          held.push(issueNumber);
          continue;
        }
        const commentedMs = Date.parse(handoffComment.createdAt);
        if (readdedTimes.some((time) => Date.parse(time) > commentedMs)) {
          // The operator retried as the comment asked, but the hand-off's own `ready-for-human` is
          // still there and implement refuses issues that carry it. Clear it, and let the next poll
          // dispatch once the issue is plainly ready for an agent.
          if (issue.labels.includes(WORKFLOW_LABELS.readyForHuman)) {
            yield* editIssueLabels(
              repo,
              issueNumber,
              { remove: [WORKFLOW_LABELS.readyForHuman] },
              { bestEffort: true },
            );
            held.push(issueNumber);
          }
          continue;
        }
      } else {
        const commented = yield* commentOnIssue(
          repo,
          issueNumber,
          `${marker}is closed, so this issue moved to \`${WORKFLOW_LABELS.readyForHuman}\` instead of being implemented again. Add \`${WORKFLOW_LABELS.readyForAgent}\` to retry.`,
          { bestEffort: true },
        );
        if (!commented) {
          held.push(issueNumber);
          continue;
        }
      }
      yield* editIssueLabels(
        repo,
        issueNumber,
        { add: [WORKFLOW_LABELS.readyForHuman], remove: claimed },
        { bestEffort: true },
      );
      held.push(issueNumber);
    }
    return held;
  });
}

export function registerDispatcherWorkflow(registry: WorkflowRegistry) {
  const { workflow, step, every, skip, start, runs, cancel, store, Tick } = T3;

  const ActivePrShaSchema = Schema.Struct({
    runId: Schema.String,
    headSha: Schema.String,
  });

  return workflow(
    "dispatcher",
    {
      version: 1,
      payload: Tick,
      triggers: [every("1 minute")],
      concurrency: 1,
    },
    Effect.fn(function* () {
      const enabledRepos = getEnabledRepos();
      if (enabledRepos.length === 0) {
        return yield* skip("no enabled repos configured");
      }

      const dispatchAttempt = yield* step.try(
        "poll-and-dispatch",
        {
          returns: Schema.Struct({
            triageStarted: Schema.Number,
            toTicketsStarted: Schema.Number,
            implementStarted: Schema.Number,
            prStarted: Schema.Number,
            supersededCancelled: Schema.Number,
            stalePrCancelled: Schema.Number,
          }),
          retry: { times: 2, schedule: Schedule.exponential("5 seconds") },
        },
        Effect.gen(function* () {
          let triageStarted = 0;
          let toTicketsStarted = 0;
          let implementStarted = 0;
          let prStarted = 0;
          let supersededCancelled = 0;
          let stalePrCancelled = 0;

          for (const policy of enabledRepos) {
            const openIssues = yield* listOpenIssues(policy.repo, undefined, 50);
            const liveIssuesByNumber = new Map<number, GhIssueSummary>();

            // 1. Issues needing triage (`needs-triage` OR newly opened without a workflow/wayfinder label or sub-issues).
            if (policy.autoTriage && registry.triage) {
              for (const issue of openIssues) {
                if (!needsAutoTriage(issue)) continue;
                const prefix = `triage/${policy.repo}#${issue.number}/`;
                const existing = yield* runs({
                  workflow: registry.triage,
                  keyPrefix: prefix,
                  limit: 10,
                });
                const snapshotKey = `${prefix}${issue.updatedAt}`;
                if (existing.some((r) => isActiveStatus(r.status) || r.key === snapshotKey)) {
                  continue;
                }

                // Re-check live GitHub labels and sub-issue count before dispatching triage so
                // decomposed parent specs (`subIssuesSummary.total > 0`) and freshly labeled child
                // tickets never race into triage from a lagging `issue list` snapshot.
                const liveTriage = yield* tryLoadLiveTriageState(policy.repo, issue.number);
                if (!liveTriage) continue;
                liveIssuesByNumber.set(issue.number, liveTriage.issue);
                if (!liveTriage.eligible) continue;

                const liveKey = `${prefix}${liveTriage.issue.updatedAt}`;
                if (existing.some((r) => isActiveStatus(r.status) || r.key === liveKey)) continue;

                yield* start(
                  registry.triage,
                  { repo: policy.repo, issueNumber: liveTriage.issue.number, reason: "poll" },
                  { key: liveKey, subject: liveTriage.issue.url },
                );
                triageStarted++;
              }
            }

            const repoPrRuns = registry.prLifecycle
              ? yield* runs({
                  workflow: registry.prLifecycle,
                  keyPrefix: `pr/${policy.repo}#`,
                  limit: 50,
                })
              : [];

            // Settle ended PRs before any issue is dispatched below. A closed workflow PR still leaves
            // its issue labeled ready-for-agent until this hands it to a human, and dispatching first
            // would implement it again. Closed PRs are found by scanning recent closures, not via a
            // lifecycle run, because the run may have stopped, finished, or never existed.
            const settledIssues = new Set<number>();
            const executingPrNumbers = new Set<number>();
            for (const run of repoPrRuns) {
              if (run.status !== "running") continue;
              const prNum = parsePrNumberFromRunKey(run.key, policy.repo);
              if (prNum) executingPrNumbers.add(prNum);
            }
            for (const closedPr of filterRecentlyClosedPrs(
              yield* listClosedUnmergedPrs(policy.repo, 50),
              Date.now(),
            )) {
              // A run that is still executing may have closed its own PR as superseded and be about to
              // close the issue as completed. Leave the issue alone, and keep it from being dispatched.
              if (executingPrNumbers.has(closedPr.number)) {
                for (const issueNumber of extractLinkedIssueNumbers(closedPr)) {
                  settledIssues.add(issueNumber);
                }
                continue;
              }
              for (const issueNumber of yield* releaseLinkedIssuesOfEndedPr(
                policy,
                closedPr,
                "CLOSED",
              )) {
                settledIssues.add(issueNumber);
              }
            }

            const openPrs = registry.prLifecycle ? yield* listOpenPrs(policy.repo, 50) : [];
            if (registry.prLifecycle) {
              const openPrNumbers = new Set(openPrs.map((pr) => pr.number));
              // Cancel active/paused pr-lifecycle runs whose PR is no longer open (e.g. manually merged/closed).
              const endedPrs = new Map<number, GhPrSummary | null>();
              for (const activeRun of repoPrRuns) {
                if (!isActiveStatus(activeRun.status)) continue;
                // A run that is executing steps right now is usually merging, closing as superseded, or
                // doing its own post-merge cleanup. It re-checks the PR state itself; cancelling it here
                // would cut that cleanup short.
                if (activeRun.status === "running") continue;
                const prNum = parsePrNumberFromRunKey(activeRun.key, policy.repo);
                if (!prNum || openPrNumbers.has(prNum)) continue;

                let endedPr = endedPrs.get(prNum);
                if (endedPr === undefined) {
                  endedPr = yield* tryViewPr(policy.repo, prNum);
                  endedPrs.set(prNum, endedPr);
                  if (endedPr && endedPr.state !== "OPEN") {
                    for (const issueNumber of yield* releaseLinkedIssuesOfEndedPr(
                      policy,
                      endedPr,
                      endedPr.state === "MERGED" ? "MERGED" : "CLOSED",
                    )) {
                      settledIssues.add(issueNumber);
                    }
                  }
                }
                if (endedPr && endedPr.state !== "OPEN") {
                  yield* cancel(activeRun.id, `PR #${prNum} is ${endedPr.state}`);
                  stalePrCancelled++;
                }
              }

            }

            // 2. Issues ready for agent (`ready-for-agent`): specs -> to-tickets, tasks -> implement.
            const inFlightParentSpecs = yield* findInFlightToTicketsParents(policy.repo, registry);

            const effectiveOpenIssues = openIssues.map(
              (issue) => liveIssuesByNumber.get(issue.number) ?? issue,
            );
            const readyIssues = effectiveOpenIssues.filter(
              (issue) =>
                issue.state === "OPEN" && issue.labels.includes(WORKFLOW_LABELS.readyForAgent),
            );
            let recentMergedPrs: ReadonlyArray<MergedPrSummary> | undefined;
            for (const issue of readyIssues) {
              if (settledIssues.has(issue.number)) continue;
              if (!isTrustedIssueAuthor(issue, policy)) continue;
              if (issue.labels.includes(WORKFLOW_LABELS.specSplit)) continue;
              if (issue.labels.includes(WORKFLOW_LABELS.agentWorking)) continue;
              if (issue.labels.includes(WORKFLOW_LABELS.agentWaiting)) continue;

              // Defer child tickets while their parent's `to-tickets` run is still running/paused
              // and wiring `blocked_by` edges (`to-tickets` queues unblocked children itself).
              const parentSpecNum = extractParentSpecNumber(issue.body);
              if (parentSpecNum !== null && inFlightParentSpecs.has(parentSpecNum)) continue;

              const relations = yield* tryGetIssueRelations(policy.repo, issue.number);
              if (!relations) continue;
              // Never run monolithic implement or re-split a parent spec that already has sub-issues,
              // and wait until open blockers resolve before decomposing specs or implementing tasks.
              if (relations.subIssueCount > 0 || relations.openBlockers.length > 0) continue;

              const existingPr = yield* findOpenPrForIssue(policy.repo, issue.number);
              if (existingPr) continue;
              // Between a merge and the linked issue closing, no open PR claims the issue.
              if (!recentMergedPrs) recentMergedPrs = yield* listRecentMergedPrs(policy.repo, 50);
              if (findRecentMergeClosingIssue(recentMergedPrs, issue.number, Date.now())) continue;

              if (issue.labels.includes(WORKFLOW_LABELS.spec)) {
                if (registry.toTickets) {
                  const prefix = `to-tickets/${policy.repo}#${issue.number}/`;
                  const existing = yield* runs({
                    workflow: registry.toTickets,
                    keyPrefix: prefix,
                    limit: 10,
                  });
                  const key = `${prefix}${issue.updatedAt}`;
                  if (existing.some((r) => isActiveStatus(r.status) || r.key === key)) continue;

                  yield* start(
                    registry.toTickets,
                    { repo: policy.repo, issueNumber: issue.number, reason: "poll" },
                    { key, subject: issue.url },
                  );
                  toTicketsStarted++;
                }
                continue;
              }

              if (registry.implement) {
                const prefix = `implement/${policy.repo}#${issue.number}/`;
                const existing = yield* runs({
                  workflow: registry.implement,
                  keyPrefix: prefix,
                  limit: 10,
                });
                const key = `${prefix}${issue.updatedAt}`;
                if (existing.some((r) => isActiveStatus(r.status) || r.key === key)) continue;

                yield* start(
                  registry.implement,
                  { repo: policy.repo, issueNumber: issue.number, reason: "poll" },
                  { key, subject: issue.url },
                );
                implementStarted++;
              }
            }

            // 3. Open PRs: start per-head-SHA lifecycle and cancel superseded runs (respecting self-pushes!).
            //    Stale runs of ended PRs were reconciled before step 2.
            if (registry.prLifecycle) {
              for (const pr of openPrs) {
                if (pr.isDraft) continue;

                const targetKey = `pr/${policy.repo}#${pr.number}/${pr.headRefOid}`;
                const prRuns = yield* runs({
                  workflow: registry.prLifecycle,
                  keyPrefix: `pr/${policy.repo}#${pr.number}/`,
                  limit: 20,
                });

                // Skip if a run already exists for this exact head SHA.
                if (prRuns.some((r) => r.key === targetKey)) continue;

                // Skip if an active pr-lifecycle run itself pushed this head SHA during a fix loop.
                const activeShaOpt = yield* store
                  .entry(`pr-active-sha/${policy.id}/${pr.number}`, ActivePrShaSchema)
                  .get;
                if (Option.isSome(activeShaOpt) && activeShaOpt.value.headSha === pr.headRefOid) {
                  const ownerActive = prRuns.some(
                    (r) => r.id === activeShaOpt.value.runId && isActiveStatus(r.status),
                  );
                  if (ownerActive) continue;
                }

                // Cancel any older active lifecycle run on a superseded head SHA.
                for (const older of prRuns) {
                  if (isActiveStatus(older.status)) {
                    yield* cancel(older.id, `superseded by new head SHA ${pr.headRefOid}`);
                    supersededCancelled++;
                  }
                }

                yield* start(
                  registry.prLifecycle,
                  {
                    repo: policy.repo,
                    prNumber: pr.number,
                    headSha: pr.headRefOid,
                    reason: "poll",
                  },
                  {
                    key: targetKey,
                    subject: pr.url,
                  },
                );
                prStarted++;
              }
            }
          }

          return {
            triageStarted,
            toTicketsStarted,
            implementStarted,
            prStarted,
            supersededCancelled,
            stalePrCancelled,
          };
        }),
      );

      if (dispatchAttempt.outcome === "failed") {
        return yield* skip(`transient poll error: ${dispatchAttempt.reason}`);
      }
      const dispatched = dispatchAttempt.value;

      // Keep quiet idle polls out of the main Runs list (`skip` hides them cleanly).
      const total =
        dispatched.triageStarted +
        dispatched.toTicketsStarted +
        dispatched.implementStarted +
        dispatched.prStarted +
        dispatched.stalePrCancelled;
      if (total === 0) {
        return yield* skip("no new work detected");
      }

      return dispatched;
    }),
  );
}
