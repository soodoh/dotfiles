import { getRepoPolicy, isTrustedIssueAuthor, MAX_AUTO_TICKETS, WORKFLOW_LABELS } from "../config.ts";
import {
  addSubIssueAndBlockers,
  clearWorkingLabel,
  commentOnIssue,
  createIssue,
  editIssueLabels,
  viewIssue,
} from "../github.ts";
import { buildToTicketsPlanBrief } from "../prompts.ts";
import { recordRunNote } from "../run-notes.ts";
import {
  type IssueTargetPayload,
  IssueTargetPayloadSchema,
  runAgentWithFallback,
  WORKFLOW_RESUME_AFTER,
  type WorkflowRegistry,
} from "./shared.ts";

export function registerToTicketsWorkflow(registry: WorkflowRegistry) {
  const { workflow, step, ask, within, title, tags, subject, stop, skip, start, runs } = T3;

  const DraftTicketSchema = Schema.Struct({
    draftId: Schema.String,
    title: Schema.String,
    body: Schema.String,
    blockedBy: Schema.Array(Schema.String),
    strongTier: Schema.Boolean,
  });

  const TicketPlanSchema = Schema.Struct({
    summary: Schema.String,
    tickets: Schema.Array(DraftTicketSchema),
    runNotes: Schema.String,
  });

  const IssueSnapshotSchema = Schema.Struct({
    number: Schema.Number,
    title: Schema.String,
    body: Schema.String,
    url: Schema.String,
    state: Schema.String,
    author: Schema.String,
    labels: Schema.Array(Schema.String),
    updatedAt: Schema.String,
    createdAt: Schema.String,
  });

  return workflow(
    "to-tickets",
    {
      version: 1,
      payload: IssueTargetPayloadSchema(),
      resumeAfter: WORKFLOW_RESUME_AFTER,
      concurrency: 32,
      asks: {
        tickets: "Approve ticket breakdown",
      },
      onEnd: (payload) => clearWorkingLabel(payload.repo, payload.issueNumber),
    },
    Effect.fn(function* (payload: IssueTargetPayload, run) {
      const policy = getRepoPolicy(payload.repo);
      if (!policy) return yield* skip(`unmanaged repo ${payload.repo}`);

      yield* title(`To-Tickets ${policy.id}#${payload.issueNumber}`);
      yield* tags(["to-tickets", policy.id]);

      const issue = yield* step(
        "load-spec",
        { returns: IssueSnapshotSchema },
        viewIssue(policy.repo, payload.issueNumber),
      );
      yield* subject(issue.url);

      if (issue.state !== "OPEN" || !isTrustedIssueAuthor(issue, policy)) {
        return yield* skip(`spec #${issue.number} not open or not authored by trusted operator`);
      }

      yield* step(
        "mark-working",
        { returns: Schema.Void },
        editIssueLabels(policy.repo, issue.number, { add: [WORKFLOW_LABELS.agentWorking] }),
      );

      // Pass 1: Draft vertical-slice tickets read-only (strong model).
      const draftAttempt = yield* within(
        "agent-pool:to-tickets",
        { limit: 1 },
        runAgentWithFallback({
          name: "plan-tickets",
          tier: "strong",
          seed: `${policy.repo}#${issue.number}:to-tickets`,
          preferredProvider: payload.preferredProvider,
          project: policy.projectPath,
          issue: { project: policy.projectPath, url: issue.url },
          brief: buildToTicketsPlanBrief(policy, issue),
          returns: TicketPlanSchema,
          workspace: {
            type: "worktree",
            baseRef: `origin/${policy.defaultBranch}`,
            startFromOrigin: true,
          },
          interactionMode: "default",
          runtimeMode: "full-access",
          title: `Plan tickets for ${policy.id}#${issue.number}`,
          timeout: "30 minutes",
        }),
      );

      if (draftAttempt.outcome === "failed") {
        yield* step(
          "mark-plan-failed",
          { returns: Schema.Void },
          editIssueLabels(policy.repo, issue.number, {
            add: [WORKFLOW_LABELS.readyForHuman],
            remove: [WORKFLOW_LABELS.agentWorking],
          }),
        );
        return yield* stop(`to-tickets planning failed: ${draftAttempt.reason}`);
      }

      const plan = draftAttempt.value;
      const needsHumanApproval =
        plan.tickets.length > MAX_AUTO_TICKETS ||
        issue.labels.includes(WORKFLOW_LABELS.specConfirm);

      if (needsHumanApproval) {
        const preview = plan.tickets
          .map(
            (t) =>
              `- **${t.draftId}**: ${t.title}${t.strongTier ? " `[tier:strong]`" : ""}${t.blockedBy.length > 0 ? ` (blocked by ${t.blockedBy.join(", ")})` : ""}`,
          )
          .join("\n");

        yield* step(
          "mark-waiting-approval",
          { returns: Schema.Void },
          editIssueLabels(policy.repo, issue.number, {
            add: [WORKFLOW_LABELS.agentWaiting],
            remove: [WORKFLOW_LABELS.agentWorking],
          }),
        );

        const approval = yield* ask("approve-tickets", {
          kind: "tickets",
          title: `Create ${plan.tickets.length} sub-issues for ${policy.id}#${issue.number}?`,
          choices: [
            { value: "create", description: "Create all sub-issues, attach blockers, and queue unblocked work" },
            { value: "cancel", description: "Do not create sub-issues" },
          ],
          data: { summary: plan.summary, preview },
          links: [{ label: `${policy.repo}#${issue.number}`, url: issue.url }],
          timeout: "7 days",
        });

        if (Option.isNone(approval) || approval.value.choice !== "create") {
          yield* step(
            "clear-waiting-cancelled",
            { returns: Schema.Void },
            editIssueLabels(policy.repo, issue.number, {
              remove: [WORKFLOW_LABELS.agentWaiting],
              add: [WORKFLOW_LABELS.readyForHuman],
            }),
          );
          return yield* stop("ticket breakdown not approved");
        }
      }

      // Pass 2: Deterministically create sub-issues in dependency order and wire blocking edges.
      const created = yield* step(
        "create-sub-issues",
        {
          returns: Schema.Array(
            Schema.Struct({
              draftId: Schema.String,
              number: Schema.Number,
              url: Schema.String,
              unblocked: Schema.Boolean,
            }),
          ),
        },
        Effect.gen(function* () {
          const idMap = new Map<string, number>();
          const results: Array<{
            readonly draftId: string;
            readonly number: number;
            readonly url: string;
            readonly unblocked: boolean;
          }> = [];

          for (const ticket of plan.tickets) {
            const labels: string[] = [];
            if (ticket.strongTier) labels.push(WORKFLOW_LABELS.tierStrong);
            if (issue.labels.includes(WORKFLOW_LABELS.archReview)) {
              labels.push(WORKFLOW_LABELS.archReview);
            }
            if (issue.labels.includes(WORKFLOW_LABELS.retro)) {
              labels.push(WORKFLOW_LABELS.retro);
            }

            const createdIssue = yield* createIssue(policy.repo, {
              title: ticket.title,
              body: `${ticket.body}\n\nParent spec: #${issue.number}`,
              labels,
            });
            idMap.set(ticket.draftId, createdIssue.number);

            const blockerNumbers = ticket.blockedBy
              .map((dep) => idMap.get(dep))
              .filter((n): n is number => typeof n === "number" && n > 0 && n !== createdIssue.number);

            yield* addSubIssueAndBlockers(
              policy.repo,
              issue.number,
              createdIssue.number,
              blockerNumbers,
            );

            // Attach ready-for-agent ONLY after blocking edges are wired.
            yield* editIssueLabels(policy.repo, createdIssue.number, {
              add: [WORKFLOW_LABELS.readyForAgent],
            });

            results.push({
              draftId: ticket.draftId,
              number: createdIssue.number,
              url: createdIssue.url,
              unblocked: blockerNumbers.length === 0,
            });
          }

          return results;
        }),
      );

      yield* step(
        "post-created-summary",
        { returns: Schema.Void },
        Effect.gen(function* () {
          const lines = created.map(
            (c) => `- ${c.draftId} -> #${c.number} (${c.unblocked ? "unblocked" : "blocked"})`,
          );
          yield* commentOnIssue(
            policy.repo,
            issue.number,
            `### Sub-issues Created\n\n${lines.join("\n")}`,
          );
          yield* editIssueLabels(policy.repo, issue.number, {
            remove: [
              WORKFLOW_LABELS.readyForAgent,
              WORKFLOW_LABELS.agentWorking,
              WORKFLOW_LABELS.agentWaiting,
            ],
          });
        }),
      );

      yield* step(
        "record-to-tickets-note",
        { returns: Schema.Void },
        recordRunNote(policy.id, {
          runId: run.id,
          repo: policy.repo,
          stage: "to-tickets",
          targetRef: `#${issue.number}`,
          outcome: `created:${created.length}`,
          notes: plan.runNotes || plan.summary.slice(0, 400),
          fixRounds: 0,
        }),
      );

      // Start implement for every newly unblocked sub-issue.
      if (registry.implement) {
        const implWorkflow = registry.implement;
        yield* step(
          "queue-unblocked-sub-issues",
          { returns: Schema.Void },
          Effect.gen(function* () {
            for (const ticket of created) {
              if (!ticket.unblocked) continue;
              const activeImpl = yield* runs({
                workflow: implWorkflow,
                keyPrefix: `implement/${policy.repo}#${ticket.number}/`,
                limit: 10,
              });
              if (
                activeImpl.some(
                  (r) => r.status === "running" || r.status === "waiting" || r.status === "paused",
                )
              ) {
                continue;
              }
              yield* start(
                implWorkflow,
                { repo: policy.repo, issueNumber: ticket.number, reason: "to-tickets" },
                {
                  key: `implement/${policy.repo}#${ticket.number}/created`,
                  subject: ticket.url,
                },
              );
            }
          }),
        );
      }

      return { parentIssue: issue.number, createdCount: created.length };
    }),
  );
}
