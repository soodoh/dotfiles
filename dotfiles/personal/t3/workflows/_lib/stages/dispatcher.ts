import {
  canHoldTickets,
  getEnabledRepos,
  isTriageDispatchable,
  parsePrNumberFromRunKey,
  WORKFLOW_LABELS,
} from "../config.ts";
import { deliverPendingFollowUps, isAwaitingFollowUps } from "../follow-ups.ts";
import {
  extractLinkedIssueNumbers,
  findRecentMergeClosingIssue,
  type GhIssueSummary,
  type GhPrSummary,
  filterRecentlyClosedPrs,
  listClosedUnmergedPrs,
  listOpenIssues,
  listOpenPrs,
  listRecentMergedPrs,
  loadIssueRelationsBatch,
  type MergedPrSummary,
  prHoldsIssue,
  tryGetIssueRelations,
  tryLoadLiveTriageState,
  tryViewPr,
} from "../github.ts";
import { createStartCheck, mostAwaitedFirst, oldestFirst } from "../start-check.ts";
import { startCleanupIfDiskLow } from "./cleanup.ts";
import { releaseLinkedIssuesOfEndedPr } from "./ended-pr.ts";
import {
  canStartIssue,
  findInFlightToTicketsParents,
  isActiveStatus,
  isPrHeadCoveredByActiveRun,
  loadDispatchGates,
  nextIssueRunKey,
  readPrHeadOwnershipState,
  type WorkflowRegistry,
} from "./shared.ts";
import { extractParentSpecNumber } from "./to-tickets.ts";
import { isTriageBackedOff, triageFailureKey, TriageFailureSchema } from "./triage.ts";

export function registerDispatcherWorkflow(registry: WorkflowRegistry) {
  const { workflow, step, every, skip, start, runs, cancel, store, Tick } = T3;

  return workflow(
    "dispatcher",
    {
      version: 1,
      payload: Tick,
      triggers: [every("3 minutes")],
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

          // First, so a GitHub error can't hold it up. In this step: a new one would break the replay
          // of in-flight runs.
          if (registry.cleanup) yield* startCleanupIfDiskLow(registry.cleanup);

          for (const policy of enabledRepos) {
            // Wide enough to reach every ready ticket: a spec split can add a few hundred at once.
            const openIssues = yield* listOpenIssues(policy.repo, undefined, 1000);
            const liveIssuesByNumber = new Map<number, GhIssueSummary>();

            // 1. Issues needing triage (`needs-triage` OR newly opened without a workflow/wayfinder label or
            //    sub-issues); repos without auto-triage only triage workflow-filed retro findings.
            if (registry.triage) {
              for (const issue of openIssues) {
                if (!isTriageDispatchable(policy, issue)) continue;
                // A failed triage run backs off before the next attempt (see `decideTriageFailure`).
                const failure = yield* store
                  .entry(triageFailureKey(policy.repo, issue.number), TriageFailureSchema())
                  .get;
                if (Option.isSome(failure) && isTriageBackedOff(failure.value, Date.now())) continue;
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
                if (!liveTriage.eligible || !isTriageDispatchable(policy, liveTriage.issue)) continue;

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
            const heldIssues = new Set<number>();
            const executingPrNumbers = new Set<number>();
            for (const run of repoPrRuns) {
              if (run.status !== "running") continue;
              const prNum = parsePrNumberFromRunKey(run.key, policy.repo);
              if (prNum) executingPrNumbers.add(prNum);
            }
            const openPrs = registry.prLifecycle ? yield* listOpenPrs(policy.repo, 50) : [];
            for (const closedPr of filterRecentlyClosedPrs(
              yield* listClosedUnmergedPrs(policy.repo, 50),
              Date.now(),
            )) {
              // A run that is still executing may have closed its own PR as superseded and be about to
              // close the issue as completed. Leave the issue alone, and keep it from being dispatched.
              if (executingPrNumbers.has(closedPr.number)) {
                // The listing already carries the body and branch, so this hold survives a failed
                // `tryViewPr` below.
                if (canHoldTickets(closedPr, policy)) {
                  for (const issueNumber of extractLinkedIssueNumbers(policy, closedPr)) {
                    heldIssues.add(issueNumber);
                  }
                }
                continue;
              }
              for (const issueNumber of yield* releaseLinkedIssuesOfEndedPr(
                policy,
                closedPr,
                "CLOSED",
              )) {
                heldIssues.add(issueNumber);
              }
            }
            // A run executing a long agent step only notices its PR ended afterwards, and that PR can
            // age out of the closed-PR window first. Hold the issues of every executing run whose PR is
            // no longer open until the run hands them off itself, however long that takes.
            let holdAllReadyIssues = false;
            const openPrNumbers = new Set(openPrs.map((pr) => pr.number));
            for (const prNum of executingPrNumbers) {
              if (openPrNumbers.has(prNum)) continue;
              const executingPr = yield* tryViewPr(policy.repo, prNum);
              // Past the closed-PR window this lookup is the only hold, and a run key names no issue.
              // Fail closed: dispatch nothing for this repo until a later poll can see the PR.
              if (!executingPr) {
                holdAllReadyIssues = true;
                continue;
              }
              if (executingPr.state === "OPEN") continue;
              // A merge delivered the work whoever wrote it.
              if (executingPr.state !== "MERGED" && !canHoldTickets(executingPr, policy)) continue;
              for (const issueNumber of extractLinkedIssueNumbers(policy, executingPr)) {
                heldIssues.add(issueNumber);
              }
            }

            if (registry.prLifecycle) {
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
                      heldIssues.add(issueNumber);
                    }
                  }
                }
                if (endedPr && endedPr.state !== "OPEN") {
                  yield* cancel(activeRun.id, `PR #${prNum} is ${endedPr.state}`);
                  stalePrCancelled++;
                }
              }

              // Before any issue is dispatched below, so a new implement brief includes the comments.
              for (const issueNumber of yield* deliverPendingFollowUps(
                policy,
                registry.prLifecycle,
                openPrNumbers,
              )) {
                heldIssues.add(issueNumber);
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
            const gates = readyIssues.length > 0 ? yield* loadDispatchGates(policy) : undefined;
            const candidates: Array<{
              readonly issue: GhIssueSummary;
              readonly target: NonNullable<typeof registry.implement>;
              readonly key: string;
            }> = [];
            for (const issue of oldestFirst(readyIssues)) {
              if (holdAllReadyIssues || heldIssues.has(issue.number)) continue;
              if (!canStartIssue(issue, policy, gates)) continue;

              // Defer child tickets while their parent's `to-tickets` run is still running/paused
              // and wiring `blocked_by` edges (`to-tickets` queues unblocked children itself).
              const parentSpecNum = extractParentSpecNumber(issue.body);
              if (parentSpecNum !== null && inFlightParentSpecs.has(parentSpecNum)) continue;

              // T3's own run records are free to read; asking GitHub about an issue is not.
              const isSpec = issue.labels.includes(WORKFLOW_LABELS.spec);
              const target = isSpec ? registry.toTickets : registry.implement;
              if (!target) continue;
              const prefix = `${isSpec ? "to-tickets" : "implement"}/${policy.repo}#${issue.number}/`;
              const existing = yield* runs({ workflow: target, keyPrefix: prefix, limit: 50 });
              const key = nextIssueRunKey(`${prefix}${issue.updatedAt}`, existing);
              if (!key) continue;
              candidates.push({ issue, target, key });
            }

            // Most ready tickets wait on another issue. Rule those out in one query, then re-check the
            // few that are left against live state right before starting them.
            const batchRelations =
              candidates.length > 1
                ? yield* loadIssueRelationsBatch(policy.repo, candidates.map(({ issue }) => issue.number))
                : undefined;
            const isHeldByOverlap = createStartCheck(policy);
            let openPrsForIssues = registry.prLifecycle ? openPrs : undefined;
            const byNumber = new Map(candidates.map((candidate) => [candidate.issue.number, candidate]));
            const ordered = mostAwaitedFirst(candidates.map(({ issue }) => issue), batchRelations ?? new Map());
            for (const { number } of ordered) {
              const { issue, target, key } = byNumber.get(number)!;
              const known = batchRelations?.get(issue.number);
              if (known && (known.subIssueCount > 0 || known.openBlockers.length > 0)) continue;

              const relations = yield* tryGetIssueRelations(policy.repo, issue.number);
              if (!relations) continue;
              // Never run monolithic implement or re-split a parent spec that already has sub-issues,
              // and wait until open blockers resolve before decomposing specs or implementing tasks.
              if (relations.subIssueCount > 0 || relations.openBlockers.length > 0) continue;

              // The implement run looks for an open PR again before it does any work.
              if (!openPrsForIssues) openPrsForIssues = yield* listOpenPrs(policy.repo, 50);
              if (openPrsForIssues.some((pr) => prHoldsIssue(policy, pr, issue.number))) continue;
              // Between a merge and the linked issue closing, no open PR claims the issue.
              if (!recentMergedPrs) recentMergedPrs = yield* listRecentMergedPrs(policy.repo, 50);
              if (findRecentMergeClosingIssue(policy, recentMergedPrs, issue.number, Date.now())) continue;
              // A PR can merge after `deliverPendingFollowUps` saw it open.
              if (yield* isAwaitingFollowUps(policy, issue.number)) continue;
              if (target === registry.implement && (yield* isHeldByOverlap(issue))) continue;

              yield* start(
                target,
                { repo: policy.repo, issueNumber: issue.number, reason: "poll" },
                { key, subject: issue.url },
              );
              if (target === registry.toTickets) toTicketsStarted++;
              else implementStarted++;
            }

            // 3. Open PRs: start per-head-SHA lifecycle and cancel superseded runs (respecting self-pushes!).
            //    Stale runs of ended PRs were reconciled before step 2.
            if (registry.prLifecycle) {
              for (const pr of openPrs) {
                if (pr.isDraft) continue;

                const keyPrefix = `pr/${policy.repo}#${pr.number}/`;
                const targetKey = `${keyPrefix}${pr.headRefOid}`;
                let prRuns = yield* runs({
                  workflow: registry.prLifecycle,
                  keyPrefix,
                  limit: 20,
                });

                // Fast path: a run already exists for this exact head SHA.
                if (prRuns.some((r) => r.key === targetKey)) continue;

                const ownership = yield* readPrHeadOwnershipState(policy.id, pr.number);
                if (
                  isPrHeadCoveredByActiveRun({
                    targetKey,
                    headSha: pr.headRefOid,
                    prRuns,
                    activeSha: ownership.activeSha,
                    pendingMove: ownership.pendingMove,
                    nowMs: Date.now(),
                  })
                ) {
                  continue;
                }

                // Re-read the PR's live head, runs, and store ownership before cancelling or starting:
                // `openPrs` was fetched at the start of the tick, and an active run may have pushed or
                // updated its branch since then. Fail safe on an unreadable live PR.
                const livePr = yield* tryViewPr(policy.repo, pr.number);
                if (!livePr || livePr.state !== "OPEN" || livePr.isDraft) continue;

                prRuns = yield* runs({
                  workflow: registry.prLifecycle,
                  keyPrefix,
                  limit: 20,
                });
                const liveTargetKey = `${keyPrefix}${livePr.headRefOid}`;
                const liveOwnership = yield* readPrHeadOwnershipState(policy.id, pr.number);
                if (
                  isPrHeadCoveredByActiveRun({
                    targetKey: liveTargetKey,
                    headSha: livePr.headRefOid,
                    prRuns,
                    activeSha: liveOwnership.activeSha,
                    pendingMove: liveOwnership.pendingMove,
                    nowMs: Date.now(),
                    allowPreviousHeadGrace: true,
                  })
                ) {
                  continue;
                }

                // Cancel any older active lifecycle run on a superseded head SHA.
                for (const older of prRuns) {
                  if (isActiveStatus(older.status)) {
                    yield* cancel(older.id, `superseded by new head SHA ${livePr.headRefOid}`);
                    supersededCancelled++;
                  }
                }

                yield* start(
                  registry.prLifecycle,
                  {
                    repo: policy.repo,
                    prNumber: livePr.number,
                    headSha: livePr.headRefOid,
                    reason: "poll",
                  },
                  {
                    key: liveTargetKey,
                    subject: livePr.url,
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
