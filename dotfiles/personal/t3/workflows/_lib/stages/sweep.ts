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
  loadIssueRelationsBatch,
  tryGetIssueRelations,
} from "../github.ts";
import { createStartCheck, mostAwaitedFirst } from "../start-check.ts";
import {
  findInFlightToTicketsParents,
  isActiveStatus,
  nextIssueRunKey,
  WORKFLOW_RESUME_AFTER,
  type WorkflowRegistry,
} from "./shared.ts";
import { extractParentSpecNumber, isHeldByMilestoneGate, loadDispatchGates } from "./to-tickets.ts";

export function registerSweepWorkflow(registry: WorkflowRegistry) {
  const { workflow, step, title, tags, daily, runs, start, Tick } = T3;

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
            const isHeldByOverlap = createStartCheck(policy);
            const relationsByIssue = yield* loadIssueRelationsBatch(
              policy.repo,
              readyIssues.map((issue) => issue.number),
            );
            for (const issue of mostAwaitedFirst(readyIssues, relationsByIssue)) {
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
              const existingPr = yield* findOpenPrForIssue(policy, issue.number);
              if (existingPr) continue;
              if (yield* isAwaitingFollowUps(policy, issue.number)) continue;

              const isSpec = issue.labels.includes(WORKFLOW_LABELS.spec);
              const target = isSpec ? registry.toTickets : registry.implement;
              if (!target) continue;
              const prefix = `${isSpec ? "to-tickets" : "implement"}/${policy.repo}#${issue.number}/`;
              const existing = yield* runs({ workflow: target, keyPrefix: prefix, limit: 50 });
              const key = nextIssueRunKey(`${prefix}${issue.updatedAt}`, existing);
              if (!key) continue;
              if (!isSpec && (yield* isHeldByOverlap(issue))) continue;
              yield* start(
                target,
                { repo: policy.repo, issueNumber: issue.number, reason: "daily-sweep" },
                { key, subject: issue.url },
              );
              queuedIssues++;
            }

            // Re-check open trusted/Renovate PRs (e.g. conflicted or waiting after base updates).
            if (registry.prLifecycle) {
              const openPrs = yield* listOpenPrs(policy.repo, 30);
              for (const pr of openPrs) {
                if (pr.isDraft) continue;
                if (!isTrustedPrAuthor(pr, policy) && !isRenovateBot(pr.author)) continue;
                // An active run's own pushes move the head away from the one its key names. The
                // dispatcher replaces a run whose head someone else moved.
                const prRuns = yield* runs({
                  workflow: registry.prLifecycle,
                  keyPrefix: `pr/${policy.repo}#${pr.number}/`,
                  limit: 20,
                });
                if (prRuns.some((r) => isActiveStatus(r.status))) continue;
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
