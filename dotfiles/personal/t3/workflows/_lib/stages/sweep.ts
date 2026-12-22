import {
  getEnabledRepos,
  isRenovateBot,
  isTrustedIssueAuthor,
  isTrustedPrAuthor,
  WORKFLOW_LABELS,
} from "../config.ts";
import { isAwaitingFollowUps } from "../follow-ups.ts";
import {
  findOpenPrForIssue,
  listOpenIssues,
  listOpenPrs,
  tryGetIssueRelations,
} from "../github.ts";
import {
  findInFlightToTicketsParents,
  WORKFLOW_RESUME_AFTER,
  type WorkflowRegistry,
} from "./shared.ts";
import { extractParentSpecNumber, isHeldByMilestoneGate, loadDispatchGates } from "./to-tickets.ts";

export function registerSweepWorkflow(registry: WorkflowRegistry) {
  const { workflow, step, title, tags, daily, start, Tick } = T3;

  return workflow(
    "sweep",
    {
      version: 1,
      payload: Tick,
      triggers: [daily("07:17")],
      resumeAfter: WORKFLOW_RESUME_AFTER,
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

            const inFlightParentSpecs = yield* findInFlightToTicketsParents(policy.repo, registry);
            const readyIssues = yield* listOpenIssues(
              policy.repo,
              WORKFLOW_LABELS.readyForAgent,
              1000,
            );
            const gates = readyIssues.length > 0 ? yield* loadDispatchGates(policy) : undefined;
            for (const issue of readyIssues) {
              if (issue.state !== "OPEN") continue;
              // Specs go to `to-tickets`, which isn't milestone-gated.
              if (!issue.labels.includes(WORKFLOW_LABELS.spec) && isHeldByMilestoneGate(issue, gates)) {
                continue;
              }
              if (!isTrustedIssueAuthor(issue, policy)) continue;
              if (issue.labels.includes(WORKFLOW_LABELS.specSplit)) continue;
              if (issue.labels.includes(WORKFLOW_LABELS.agentWorking)) continue;
              if (issue.labels.includes(WORKFLOW_LABELS.agentWaiting)) continue;
              const parentSpecNum = extractParentSpecNumber(issue.body);
              if (parentSpecNum !== null && inFlightParentSpecs.has(parentSpecNum)) continue;

              const relations = yield* tryGetIssueRelations(policy.repo, issue.number);
              if (!relations) continue;
              if (relations.subIssueCount > 0 || relations.openBlockers.length > 0) continue;
              const existingPr = yield* findOpenPrForIssue(policy.repo, issue.number);
              if (existingPr) continue;
              if (yield* isAwaitingFollowUps(policy, issue.number)) continue;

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
                if (!isTrustedPrAuthor(pr, policy) && !isRenovateBot(pr.author)) continue;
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
