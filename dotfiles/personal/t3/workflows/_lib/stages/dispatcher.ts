import {
  getEnabledRepos,
  isTrustedOperator,
  needsAutoTriage,
  WORKFLOW_LABELS,
} from "../config.ts";
import {
  findOpenPrForIssue,
  getIssueRelations,
  listOpenIssues,
  listOpenPrs,
} from "../github.ts";
import type { WorkflowRegistry } from "./shared.ts";

function isActiveStatus(status: T3WorkflowTypes.RunSummary["status"]): boolean {
  return status === "running" || status === "waiting" || status === "paused";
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

      const dispatched = yield* step(
        "poll-and-dispatch",
        {
          returns: Schema.Struct({
            triageStarted: Schema.Number,
            toTicketsStarted: Schema.Number,
            implementStarted: Schema.Number,
            prStarted: Schema.Number,
            supersededCancelled: Schema.Number,
          }),
        },
        Effect.gen(function* () {
          let triageStarted = 0;
          let toTicketsStarted = 0;
          let implementStarted = 0;
          let prStarted = 0;
          let supersededCancelled = 0;

          for (const policy of enabledRepos) {
            const openIssues = yield* listOpenIssues(policy.repo, undefined, 50);

            // 1. Issues needing triage (`needs-triage` OR newly opened without a workflow/wayfinder label).
            if (policy.autoTriage && registry.triage) {
              for (const issue of openIssues) {
                if (!needsAutoTriage(issue)) continue;
                const prefix = `triage/${policy.repo}#${issue.number}/`;
                const existing = yield* runs({
                  workflow: registry.triage,
                  keyPrefix: prefix,
                  limit: 10,
                });
                const key = `${prefix}${issue.updatedAt}`;
                if (existing.some((r) => isActiveStatus(r.status) || r.key === key)) continue;

                yield* start(
                  registry.triage,
                  { repo: policy.repo, issueNumber: issue.number, reason: "poll" },
                  { key, subject: issue.url },
                );
                triageStarted++;
              }
            }

            // 2. Issues ready for agent (`ready-for-agent`): specs -> to-tickets, tasks -> implement.
            const readyIssues = openIssues.filter((issue) =>
              issue.labels.includes(WORKFLOW_LABELS.readyForAgent),
            );
            for (const issue of readyIssues) {
              if (!isTrustedOperator(issue.author, policy)) continue;
              if (issue.labels.includes(WORKFLOW_LABELS.agentWorking)) continue;
              if (issue.labels.includes(WORKFLOW_LABELS.agentWaiting)) continue;

              const relations = yield* getIssueRelations(policy.repo, issue.number);
              // Never run monolithic implement or re-split a parent spec that already has sub-issues,
              // and wait until open blockers resolve before decomposing specs or implementing tasks.
              if (relations.subIssueCount > 0 || relations.openBlockers.length > 0) continue;

              const existingPr = yield* findOpenPrForIssue(policy.repo, issue.number);
              if (existingPr) continue;

              if (issue.labels.includes(WORKFLOW_LABELS.spec)) {
                if (registry.toTickets) {
                  const prefix = `to-tickets/${policy.repo}#${issue.number}/`;
                  const currentRuns = yield* runs({
                    workflow: registry.toTickets,
                    keyPrefix: prefix,
                    limit: 10,
                  });
                  const legacyRuns = yield* runs({
                    workflow: "aw-to-tickets",
                    keyPrefix: prefix,
                    limit: 10,
                  });
                  const key = `${prefix}${issue.updatedAt}`;
                  if (
                    currentRuns.some((r) => isActiveStatus(r.status) || r.key === key) ||
                    legacyRuns.some((r) => isActiveStatus(r.status))
                  ) {
                    continue;
                  }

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
                const currentRuns = yield* runs({
                  workflow: registry.implement,
                  keyPrefix: prefix,
                  limit: 10,
                });
                const legacyRuns = yield* runs({
                  workflow: "aw-implement",
                  keyPrefix: prefix,
                  limit: 10,
                });
                const key = `${prefix}${issue.updatedAt}`;
                if (
                  currentRuns.some((r) => isActiveStatus(r.status) || r.key === key) ||
                  legacyRuns.some((r) => isActiveStatus(r.status))
                ) {
                  continue;
                }

                yield* start(
                  registry.implement,
                  { repo: policy.repo, issueNumber: issue.number, reason: "poll" },
                  { key, subject: issue.url },
                );
                implementStarted++;
              }
            }

            // 3. Open PRs: start per-head-SHA lifecycle and cancel superseded runs (respecting self-pushes!).
            if (registry.prLifecycle) {
              const openPrs = yield* listOpenPrs(policy.repo, 30);
              for (const pr of openPrs) {
                if (pr.isDraft) continue;

                const targetKey = `pr/${policy.repo}#${pr.number}/${pr.headRefOid}`;
                const prPrefix = `pr/${policy.repo}#${pr.number}/`;
                const currentPrRuns = yield* runs({
                  workflow: registry.prLifecycle,
                  keyPrefix: prPrefix,
                  limit: 20,
                });
                const legacyPrRuns = yield* runs({
                  workflow: "aw-pr-lifecycle",
                  keyPrefix: prPrefix,
                  limit: 20,
                });
                const prRuns = [...currentPrRuns, ...legacyPrRuns];

                // Skip if a clean-named run already exists for this SHA, or an active/completed legacy run covers it.
                if (
                  currentPrRuns.some((r) => r.key === targetKey) ||
                  legacyPrRuns.some(
                    (r) =>
                      r.key === targetKey && (isActiveStatus(r.status) || r.status === "completed"),
                  )
                ) {
                  continue;
                }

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
          };
        }),
      );

      // Keep quiet idle polls out of the main Runs list (`skip` hides them cleanly).
      const total =
        dispatched.triageStarted +
        dispatched.toTicketsStarted +
        dispatched.implementStarted +
        dispatched.prStarted;
      if (total === 0) {
        return yield* skip("no new work detected");
      }

      return dispatched;
    }),
  );
}
