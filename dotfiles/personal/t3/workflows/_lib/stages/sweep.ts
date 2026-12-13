import {
  getEnabledRepos,
  isRenovateBot,
  isTrustedOperator,
  WORKFLOW_LABELS,
} from "../config.ts";
import {
  findOpenPrForIssue,
  getIssueRelations,
  listOpenIssues,
  listOpenPrs,
} from "../github.ts";
import type { WorkflowRegistry } from "./shared.ts";

export function registerSweepWorkflow(registry: WorkflowRegistry) {
  const { workflow, step, title, tags, daily, start, Tick } = T3;

  return workflow(
    "aw-sweep",
    {
      version: 1,
      payload: Tick,
      triggers: [daily("07:17")],
      concurrency: 1,
    },
    Effect.fn(function* (tick) {
      yield* title(`Daily sweep ${tick.scheduledAt.slice(0, 10)}`);
      yield* tags(["sweep"]);

      const enabledRepos = getEnabledRepos();
      const summary = yield* step(
        "sweep-repos",
        {
          returns: Schema.Array(
            Schema.Struct({
              repo: Schema.String,
              queuedIssues: Schema.Number,
              queuedPrs: Schema.Number,
            }),
          ),
        },
        Effect.gen(function* () {
          const results: Array<{
            readonly repo: string;
            readonly queuedIssues: number;
            readonly queuedPrs: number;
          }> = [];

          for (const policy of enabledRepos) {
            let queuedIssues = 0;
            let queuedPrs = 0;

            const readyIssues = yield* listOpenIssues(
              policy.repo,
              WORKFLOW_LABELS.readyForAgent,
              30,
            );
            for (const issue of readyIssues) {
              if (!isTrustedOperator(issue.author, policy)) continue;
              if (issue.labels.includes(WORKFLOW_LABELS.agentWorking)) continue;
              if (issue.labels.includes(WORKFLOW_LABELS.agentWaiting)) continue;

              const relations = yield* getIssueRelations(policy.repo, issue.number);
              if (relations.subIssueCount > 0) continue;

              const isSpec = issue.labels.includes(WORKFLOW_LABELS.spec);
              if (isSpec) {
                if (registry.toTickets) {
                  yield* start(
                    registry.toTickets,
                    { repo: policy.repo, issueNumber: issue.number, reason: "daily-sweep" },
                    {
                      key: `to-tickets/${policy.repo}#${issue.number}/${issue.updatedAt}`,
                      subject: issue.url,
                    },
                  );
                  queuedIssues++;
                }
                continue;
              }

              if (relations.openBlockers.length > 0) continue;
              const existingPr = yield* findOpenPrForIssue(policy.repo, issue.number);
              if (existingPr) continue;

              if (registry.implement) {
                yield* start(
                  registry.implement,
                  { repo: policy.repo, issueNumber: issue.number, reason: "daily-sweep" },
                  {
                    key: `implement/${policy.repo}#${issue.number}/${issue.updatedAt}`,
                    subject: issue.url,
                  },
                );
                queuedIssues++;
              }
            }

            // Re-check open trusted/Renovate PRs (e.g. conflicted or waiting after base updates).
            if (registry.prLifecycle) {
              const openPrs = yield* listOpenPrs(policy.repo, 30);
              for (const pr of openPrs) {
                if (pr.isDraft) continue;
                if (!isTrustedOperator(pr.author, policy) && !isRenovateBot(pr.author)) continue;
                yield* start(
                  registry.prLifecycle,
                  {
                    repo: policy.repo,
                    prNumber: pr.number,
                    headSha: pr.headRefOid,
                    reason: "daily-sweep",
                  },
                  {
                    key: `pr/${policy.repo}#${pr.number}/${pr.headRefOid}`,
                    subject: pr.url,
                  },
                );
                queuedPrs++;
              }
            }

            results.push({ repo: policy.repo, queuedIssues, queuedPrs });
          }

          return results;
        }),
      );

      return { swept: summary };
    }),
  );
}
