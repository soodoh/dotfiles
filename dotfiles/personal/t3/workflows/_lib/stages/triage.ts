import { getRepoPolicy, hasTriagedRole, isTrustedOperator, WORKFLOW_LABELS } from "../config.ts";
import {
  addSubIssueAndBlockers,
  clearWorkingLabel,
  commentOnIssue,
  editIssueLabels,
  viewIssue,
} from "../github.ts";
import { buildTriageBrief } from "../prompts.ts";
import { recordRunNote } from "../run-notes.ts";
import {
  type IssueTargetPayload,
  IssueTargetPayloadSchema,
  runAgentWithFallback,
  WORKFLOW_RESUME_AFTER,
  type WorkflowRegistry,
} from "./shared.ts";

export function registerTriageWorkflow(registry: WorkflowRegistry) {
  const { workflow, step, ask, within, title, tags, subject, stop, skip, start } = T3;

  const TriageResultSchema = Schema.Struct({
    nextRole: Schema.Literals(["ready-for-agent", "ready-for-human", "needs-info", "wontfix"]),
    isSpec: Schema.Boolean,
    needsStrongModel: Schema.Boolean,
    blockerIssueNumbers: Schema.Array(Schema.Number),
    summary: Schema.String,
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
    "triage",
    {
      version: 1,
      payload: IssueTargetPayloadSchema(),
      resumeAfter: WORKFLOW_RESUME_AFTER,
      concurrency: 32,
      asks: {
        external: "Untrusted external issue",
      },
      onEnd: (payload) => clearWorkingLabel(payload.repo, payload.issueNumber),
    },
    Effect.fn(function* (payload: IssueTargetPayload, run) {
      const policy = getRepoPolicy(payload.repo);
      if (!policy) return yield* skip(`unmanaged repo ${payload.repo}`);

      yield* title(`Triage ${policy.id}#${payload.issueNumber}`);
      yield* tags(["triage", policy.id]);

      const issue = yield* step(
        "load-issue",
        { returns: IssueSnapshotSchema, retry: { times: 2, schedule: Schedule.exponential("2 seconds") } },
        viewIssue(policy.repo, payload.issueNumber),
      );

      yield* subject(issue.url);

      if (issue.state !== "OPEN") {
        return yield* skip(`issue #${issue.number} is ${issue.state}`);
      }
      if (hasTriagedRole(issue.labels)) {
        return yield* skip(`issue #${issue.number} is already triaged (${issue.labels.join(", ")})`);
      }

      const authorTrusted = isTrustedOperator(issue.author, policy);
      if (!authorTrusted) {
        const decision = yield* ask("approve-external-triage", {
          kind: "external",
          title: `External issue ${policy.id}#${issue.number} by @${issue.author}: run read-only triage?`,
          choices: [
            { value: "triage", description: "Run read-only triage (will never mark ready-for-agent)" },
            { value: "skip", description: "Skip and leave for manual review" },
          ],
          links: [{ label: `${policy.repo}#${issue.number}`, url: issue.url }],
          timeout: "7 days",
        });
        if (Option.isNone(decision) || decision.value.choice !== "triage") {
          return yield* stop(`external issue #${issue.number} skipped`);
        }
      }

      yield* step(
        "mark-working",
        { returns: Schema.Void },
        editIssueLabels(policy.repo, issue.number, { add: [WORKFLOW_LABELS.agentWorking] }),
      );

      const attempt = yield* within(
        "agent-pool:triage",
        { limit: 2 },
        runAgentWithFallback({
          name: "triage-agent",
          tier: "standard",
          seed: `${policy.repo}#${issue.number}:triage`,
          preferredProvider: payload.preferredProvider,
          project: policy.projectPath,
          issue: { project: policy.projectPath, url: issue.url },
          brief: buildTriageBrief(policy, issue, authorTrusted),
          returns: TriageResultSchema,
          workspace: {
            type: "worktree",
            baseRef: `origin/${policy.defaultBranch}`,
            startFromOrigin: true,
          },
          interactionMode: "default",
          runtimeMode: "full-access",
          title: `Triage ${policy.id}#${issue.number}: ${issue.title}`,
          timeout: "20 minutes",
        }),
      );

      if (attempt.outcome === "failed") {
        yield* step(
          "escalate-triage-failure",
          { returns: Schema.Void },
          editIssueLabels(policy.repo, issue.number, {
            add: [WORKFLOW_LABELS.readyForHuman],
            remove: [WORKFLOW_LABELS.needsTriage, WORKFLOW_LABELS.agentWorking],
          }),
        );
        return yield* stop(`triage failed: ${attempt.reason}`);
      }

      const result = attempt.value;
      // Enforce trust boundary in deterministic code: untrusted authors can never become ready-for-agent.
      const effectiveRole =
        !authorTrusted && result.nextRole === "ready-for-agent"
          ? "ready-for-human"
          : result.nextRole;

      const addLabels: string[] = [effectiveRole];
      if (result.isSpec) addLabels.push(WORKFLOW_LABELS.spec);
      if (result.needsStrongModel) addLabels.push(WORKFLOW_LABELS.tierStrong);

      yield* step(
        "apply-triage-labels",
        { returns: Schema.Void },
        Effect.gen(function* () {
          if (result.blockerIssueNumbers.length > 0) {
            yield* addSubIssueAndBlockers(policy.repo, 0, issue.number, result.blockerIssueNumbers);
          }
          yield* editIssueLabels(policy.repo, issue.number, {
            add: addLabels,
            remove: [WORKFLOW_LABELS.needsTriage, WORKFLOW_LABELS.agentWorking],
          });
        }),
      );

      yield* step(
        "comment-triage-summary",
        { returns: Schema.Void },
        commentOnIssue(
          policy.repo,
          issue.number,
          `### Triage Summary\n\n- **Role:** \`${effectiveRole}\`${result.isSpec ? "\n- **Spec:** yes (`to-tickets`)" : ""}${result.needsStrongModel ? "\n- **Tier:** `strong`" : ""}\n\n${result.summary}`,
        ),
      );

      yield* step(
        "record-triage-note",
        { returns: Schema.Void },
        recordRunNote(policy.id, {
          runId: run.id,
          repo: policy.repo,
          stage: "triage",
          targetRef: `#${issue.number}`,
          outcome: effectiveRole,
          notes: result.runNotes || result.summary.slice(0, 400),
          fixRounds: 0,
        }),
      );

      // Chain immediately into to-tickets or implement when ready-for-agent and unblocked.
      if (effectiveRole === "ready-for-agent" && result.blockerIssueNumbers.length === 0) {
        const nextWorkflow = result.isSpec ? registry.toTickets : registry.implement;
        if (nextWorkflow) {
          yield* step(
            "chain-next-stage",
            { returns: Schema.Void },
            Effect.gen(function* () {
              yield* start(
                nextWorkflow,
                { repo: policy.repo, issueNumber: issue.number, reason: "triage" },
                {
                  key: `${result.isSpec ? "to-tickets" : "implement"}/${policy.repo}#${issue.number}/${issue.updatedAt}`,
                  subject: issue.url,
                },
              );
            }),
          );
        }
      }

      return { issueNumber: issue.number, nextRole: effectiveRole, isSpec: result.isSpec };
    }),
  );
}
