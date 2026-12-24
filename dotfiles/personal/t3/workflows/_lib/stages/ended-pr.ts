import {
  ISSUE_CLAIM_LABELS,
  isTrustedOperator,
  isTrustedPrAuthor,
  type RepoPolicy,
  WORKFLOW_LABELS,
} from "../config.ts";
import {
  commentOnIssue,
  editIssueLabels,
  type ClosedPrSummary,
  extractWorkflowPrIssueNumbers,
  isWorkflowOwnedBranch,
  tryListIssueComments,
  tryViewIssue,
} from "../github.ts";
import { WORKFLOW_COMMENT_PREFIXES } from "../prompts.ts";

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
 * The hand-off happens once per PR: after its comment exists, a person re-adding `ready-for-agent`
 * is a retry, and the issue is dispatched like any other retried escalation.
 */
export function releaseLinkedIssuesOfEndedPr(
  policy: RepoPolicy,
  pr: Pick<
    ClosedPrSummary,
    "number" | "body" | "headRefName" | "author" | "isCrossRepository"
  >,
  outcome: "MERGED" | "CLOSED",
): T3WorkflowTypes.Effect<ReadonlyArray<number>> {
  return Effect.gen(function* () {
    const repo = policy.repo;
    const held: Array<number> = [];
    // Only PRs the workflow opened, from this repo: anyone can open and close a fork PR named t3/*.
    if (!isWorkflowOwnedBranch(pr.headRefName)) return held;
    if (pr.isCrossRepository || !isTrustedPrAuthor(pr, policy)) return held;
    for (const issueNumber of extractWorkflowPrIssueNumbers(policy, pr).slice(0, MAX_LINKED_ISSUES_PER_PR)) {
      const issue = yield* tryViewIssue(repo, issueNumber);
      // A failed lookup says nothing about the issue: it may still be labeled ready-for-agent, so
      // hold it rather than let the dispatcher implement it again before the next poll retries.
      if (!issue) {
        held.push(issueNumber);
        continue;
      }
      if (issue.state !== "OPEN") continue;
      const claimed = ISSUE_CLAIM_LABELS.filter((label) => issue.labels.includes(label));
      if (outcome === "MERGED") {
        if (claimed.length > 0) {
          yield* editIssueLabels(repo, issueNumber, { remove: claimed });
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
      // One hand-off per PR, recorded by a comment from a trusted account (anyone can comment, and a
      // forged marker must not suppress the hand-off). Once that comment exists, a `ready-for-agent`
      // on the issue is the retry that comment offers, so the issue is dispatched as usual.
      if (
        comments.some(
          (comment) => isTrustedOperator(comment.author, policy) && comment.body.startsWith(marker),
        )
      ) {
        continue;
      }

      // Add before removing, so a failure part-way leaves the issue held rather than re-implemented.
      held.push(issueNumber);
      const handedOff = yield* editIssueLabels(
        repo,
        issueNumber,
        { add: [WORKFLOW_LABELS.readyForHuman] },
        { bestEffort: true },
      );
      if (!handedOff) continue;
      yield* editIssueLabels(repo, issueNumber, { remove: claimed });
      // The comment turns a later `ready-for-agent` into a retry, so post it only once the claim
      // labels are confirmed gone (removals never report failure); otherwise retry next poll.
      const after = yield* tryViewIssue(repo, issueNumber);
      if (!after || ISSUE_CLAIM_LABELS.some((label) => after.labels.includes(label))) continue;
      yield* commentOnIssue(
        repo,
        issueNumber,
        `${marker}is closed, so this issue moved to \`${WORKFLOW_LABELS.readyForHuman}\` instead of being implemented again. Add \`${WORKFLOW_LABELS.readyForAgent}\` to retry.`,
        { bestEffort: true },
      );
    }
    return held;
  });
}
