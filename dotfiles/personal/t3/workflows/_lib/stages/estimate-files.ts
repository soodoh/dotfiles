/**
 * Lists the files of a ticket that lists none, so the start check can compare it with work in
 * progress (see `start-check.ts`). Best-effort: a ticket whose estimate fails starts without a list.
 */
import { ESTIMATE_LIMIT, isTrustedParentSpec, type RepoPolicy } from "../config.ts";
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

/**
 * Records the ticket's planned files at the end of its body, unless it has a list by now. Call from a
 * run's body, not a `step`.
 */
export function estimatePlannedFiles(
  policy: RepoPolicy,
  issue: GhIssueSummary,
  run: { readonly runId: string; readonly preferredProvider?: ProviderRouteId },
): T3WorkflowTypes.Effect<void> {
  const retry = { times: 2, schedule: Schedule.exponential("2 seconds") };

  const startWithoutList = (reason: string) =>
    T3.step(
      "record-estimate-failure",
      { returns: Schema.Void },
      recordRunNote(policy.id, {
        runId: run.runId,
        repo: policy.repo,
        stage: "implement",
        targetRef: `#${issue.number}`,
        outcome: "estimate-failed",
        notes: `Planned-file estimate failed; the ticket can start without a list: ${reason.slice(0, 400)}`,
        fixRounds: 0,
      }),
    );

  const estimate = Effect.gen(function* () {
    const loaded = yield* T3.step.try(
      "load-estimate-context",
      { returns: Schema.Struct({ listed: Schema.Boolean, brief: Schema.String }), retry },
      Effect.gen(function* () {
        const live = yield* viewIssueWithComments(policy.repo, issue.number);
        const parentNumber =
          (yield* tryGetParentSpecStatus(policy.repo, issue.number))?.number ??
          extractParentSpecNumber(live.body);
        const parent = parentNumber ? yield* tryViewIssueWithComments(policy.repo, parentNumber) : null;
        const context = [
          formatLinkedIssueContext(policy, live),
          ...(parent && isTrustedParentSpec(parent, policy) ? [formatParentSpec(policy, parent)] : []),
        ].join("\n\n");
        return {
          listed: extractPlannedFiles(live.body).length > 0,
          brief: buildFileEstimateBrief(policy, issue.number, context),
        };
      }),
    );
    if (loaded.outcome === "failed") return yield* startWithoutList(loaded.reason);
    // Listed while this run waited for its turn.
    if (loaded.value.listed) return;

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
    if (attempt.outcome === "failed") return yield* startWithoutList(attempt.reason);
    const files = normalizeRepoPaths(attempt.value.plannedFiles);
    if (files.length === 0) return yield* startWithoutList(`no file named. ${attempt.value.summary}`);

    const recorded = yield* T3.step.try(
      "record-planned-files",
      { returns: Schema.Void, retry },
      Effect.gen(function* () {
        // Read again, so an edit made during the estimate is kept.
        const live = yield* viewIssue(policy.repo, issue.number);
        if (extractPlannedFiles(live.body).length > 0) return;
        const body = [live.body.trimEnd(), formatPlannedFiles(files)].filter(Boolean).join("\n\n");
        yield* editIssueBody(policy.repo, issue.number, body);
      }),
    );
    if (recorded.outcome === "failed") yield* startWithoutList(recorded.reason);
  });

  return T3.within("agent-pool:estimate", { limit: ESTIMATE_LIMIT }, estimate);
}
