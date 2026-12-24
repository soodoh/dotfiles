/**
 * Lists the files of a ticket that lists none, so the start check can compare it with work in
 * progress (see `start-check.ts`). Best-effort: a ticket whose estimate fails starts without a list.
 */
import { ESTIMATE_LIMIT, isTrustedIssueAuthor, type RepoPolicy, WORKFLOW_LABELS } from "../config.ts";
import {
  editIssueBody,
  type GhIssueSummary,
  tryGetParentSpecStatus,
  tryViewIssueWithComments,
  viewIssue,
  viewIssueWithComments,
} from "../github.ts";
import { extractPlannedFiles, formatPlannedFiles, normalizeRepoPaths } from "../planned-files.ts";
import { buildFileEstimateBrief, formatLinkedIssueContext, formatParentSpec } from "../prompts.ts";
import type { ProviderRouteId } from "../routing.ts";
import { recordRunNote } from "../run-notes.ts";
import { runAgentWithFallback } from "./shared.ts";
import { extractParentSpecNumber } from "./to-tickets.ts";

export interface EstimatedTicket {
  readonly number: number;
  readonly body: string;
  readonly state: string;
  readonly labels: ReadonlyArray<string>;
}

const snapshot = ({ number, body, state, labels }: GhIssueSummary): EstimatedTicket => ({
  number,
  body,
  state,
  labels,
});

/** Call from a run's body, not a `step`. Returns the ticket as it now is, with any list recorded. */
export function estimatePlannedFiles(
  policy: RepoPolicy,
  issue: GhIssueSummary,
  run: { readonly runId: string; readonly preferredProvider?: ProviderRouteId },
): T3WorkflowTypes.Effect<EstimatedTicket> {
  const TicketSchema = Schema.Struct({
    number: Schema.Number,
    body: Schema.String,
    state: Schema.String,
    labels: Schema.Array(Schema.String),
  });
  const retry = { times: 2, schedule: Schedule.exponential("2 seconds") };

  const estimate = Effect.gen(function* () {
    let ticket = snapshot(issue);
    const fail = (reason: string) =>
      Effect.gen(function* () {
        yield* T3.step(
          "record-estimate-failure",
          { returns: Schema.Void },
          recordRunNote(policy.id, {
            runId: run.runId,
            repo: policy.repo,
            stage: "implement",
            targetRef: `#${issue.number}`,
            outcome: "estimate-failed",
            notes: `Started with no planned files, so not held for overlapping work: ${reason.slice(0, 400)}`,
            fixRounds: 0,
          }),
        );
        return ticket;
      });

    const loaded = yield* T3.step.try(
      "load-estimate-context",
      { returns: Schema.Struct({ ticket: TicketSchema, brief: Schema.String }), retry },
      Effect.gen(function* () {
        const live = yield* viewIssueWithComments(policy.repo, issue.number);
        const parentNumber =
          extractParentSpecNumber(live.body) ??
          (yield* tryGetParentSpecStatus(policy.repo, issue.number))?.number;
        const parent = parentNumber ? yield* tryViewIssueWithComments(policy.repo, parentNumber) : null;
        // Any ticket author can name a spec in the body. `spec:split` marks one that was trusted.
        const trusted =
          parent &&
          (isTrustedIssueAuthor(parent, policy) || parent.labels.includes(WORKFLOW_LABELS.specSplit));
        const context = [
          formatLinkedIssueContext(policy, live),
          ...(trusted ? [formatParentSpec(policy, parent)] : []),
        ].join("\n\n");
        return { ticket: snapshot(live), brief: buildFileEstimateBrief(policy, issue.number, context) };
      }),
    );
    if (loaded.outcome === "failed") return yield* fail(loaded.reason);
    ticket = loaded.value.ticket;
    // Listed while this run waited for its turn.
    if (extractPlannedFiles(ticket.body).length > 0) return ticket;

    const attempt = yield* runAgentWithFallback({
      name: "estimate-files",
      tier: "small",
      seed: `${policy.repo}#${issue.number}:estimate-files`,
      preferredProvider: run.preferredProvider,
      project: policy.projectPath,
      issue: { project: policy.projectPath, url: issue.url },
      brief: loaded.value.brief,
      returns: Schema.Struct({ plannedFiles: Schema.Array(Schema.String), summary: Schema.String }),
      workspace: {
        type: "worktree",
        baseRef: `origin/${policy.defaultBranch}`,
        startFromOrigin: true,
      },
      runtimeMode: "full-access",
      interactionMode: "default",
      title: `Estimate files ${policy.id}#${issue.number}: ${issue.title}`,
      timeout: "15 minutes",
    });
    if (attempt.outcome === "failed") return yield* fail(attempt.reason);
    const files = normalizeRepoPaths(attempt.value.plannedFiles);
    if (files.length === 0) return yield* fail(`no file named. ${attempt.value.summary}`);

    const recorded = yield* T3.step.try(
      "record-planned-files",
      { returns: TicketSchema, retry },
      Effect.gen(function* () {
        // Read again, so an edit made during the estimate is kept.
        const live = snapshot(yield* viewIssue(policy.repo, issue.number));
        if (extractPlannedFiles(live.body).length > 0) return live;
        const body = [live.body.trimEnd(), formatPlannedFiles(files)].filter(Boolean).join("\n\n");
        yield* editIssueBody(policy.repo, issue.number, body);
        return { ...live, body };
      }),
    );
    if (recorded.outcome === "failed") return yield* fail(recorded.reason);
    return recorded.value;
  });

  return T3.within("agent-pool:estimate", { limit: ESTIMATE_LIMIT }, estimate);
}
