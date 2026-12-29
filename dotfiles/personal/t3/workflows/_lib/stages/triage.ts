import {
  canHoldTickets,
  getRepoPolicy,
  isTrustedIssueAuthor,
  isTrustedOperator,
  type RepoPolicy,
  needsAutoTriage,
  resolveTriageRole,
  tierLabelFor,
  WORKFLOW_LABELS,
  TRIAGE_LIMIT,
} from "../config.ts";
import {
  addSubIssueAndBlockers,
  closeIssue,
  commentOnIssue,
  editIssueLabels,
  getIssueRelations,
  listIssueComments,
  listOpenIssues,
  listOpenPrs,
  loadLiveTriageState,
  tryListIssueComments,
  tryViewIssue,
  viewIssueWithComments,
} from "../github.ts";
import {
  duplicateReportHeading,
  isAwaitingFollowUps,
  isFiledFromPr,
  isOpenIssueIn,
} from "../follow-ups.ts";
import { buildTriageBrief, WORKFLOW_COMMENT_PREFIXES } from "../prompts.ts";
import { recordRunNote } from "../run-notes.ts";
import { createStartCheck } from "../start-check.ts";
import {
  claimWorkingLabel,
  clearWorkingLabelIfOwned,
  clearWorkingLabelOnEnd,
  isWorkingClaimMissing,
  type IssueTargetPayload,
  IssueTargetPayloadSchema,
  ownsWorkingClaim,
  releaseWorkingClaim,
  runAgentWithFallback,
  WORKFLOW_RESUME_AFTER,
  voided,
  type WorkflowRegistry,
} from "./shared.ts";
import {
  extractParentSpecNumber,
  findOpenSpecChildren,
  isHeldByMilestoneGate,
  loadDispatchGates,
} from "./to-tickets.ts";

/** Maximum trusted open issues offered to standalone triage's duplicate check. */
const MAX_STANDALONE_OVERLAP_ISSUES = 100;

/** Consecutive failed triage runs before the issue goes to a human, and the first retry delay. */
export const TRIAGE_FAILURE_RETRY = {
  maxConsecutiveFailures: 3,
  baseBackoffMs: 15 * 60_000,
} as const;

/** Consecutive triage failures for one issue; deleted when triage succeeds or escalates. */
export interface TriageFailureRecord {
  readonly failures: number;
  /** ISO time before which the dispatcher must not start triage again. */
  readonly nextAttemptAfter: string;
  readonly lastReason: string;
}

export function triageFailureKey(repo: string, issueNumber: number): string {
  return `triage-failure/${repo}#${issueNumber}`;
}

export function TriageFailureSchema() {
  return Schema.Struct({
    failures: Schema.Number,
    nextAttemptAfter: Schema.String,
    lastReason: Schema.String,
  });
}

export type TriageFailureDecision =
  | { readonly action: "retry"; readonly record: TriageFailureRecord }
  | { readonly action: "escalate"; readonly failures: number };

/**
 * A failed triage run is retried with exponential backoff (15m, then 30m) and goes to a human
 * only after `maxConsecutiveFailures` in a row, so a provider blip never parks an issue.
 */
export function decideTriageFailure(
  previous: TriageFailureRecord | undefined,
  nowMs: number,
  reason: string,
): TriageFailureDecision {
  const failures = (previous?.failures ?? 0) + 1;
  if (failures >= TRIAGE_FAILURE_RETRY.maxConsecutiveFailures) {
    return { action: "escalate", failures };
  }
  const delayMs = TRIAGE_FAILURE_RETRY.baseBackoffMs * 2 ** (failures - 1);
  return {
    action: "retry",
    record: {
      failures,
      nextAttemptAfter: new Date(nowMs + delayMs).toISOString(),
      lastReason: reason,
    },
  };
}

/** Whether a recorded failure still holds the issue back from another triage run. */
export function isTriageBackedOff(record: TriageFailureRecord | undefined, nowMs: number): boolean {
  if (!record) return false;
  const nextMs = Date.parse(record.nextAttemptAfter);
  return Number.isFinite(nextMs) && nowMs < nextMs;
}

/**
 * Copies what triage found about a duplicate to the open `ready-for-agent` issue that covers it, and
 * yields whether that issue has it. Must be called inside a `step`.
 */
function reportToCoveringIssue(
  policy: RepoPolicy,
  coveringNumber: number,
  duplicate: { readonly number: number; readonly url: string },
  summary: string,
): T3WorkflowTypes.Effect<boolean> {
  return Effect.gen(function* () {
    const covering = yield* tryViewIssue(policy.repo, coveringNumber);
    // An untriaged one could be closed as this issue's duplicate in turn.
    if (
      !covering ||
      !isOpenIssueIn(policy, covering) ||
      !covering.labels.includes(WORKFLOW_LABELS.readyForAgent) ||
      covering.labels.includes(WORKFLOW_LABELS.needsTriage)
    ) {
      return false;
    }
    const comments = yield* tryListIssueComments(policy.repo, coveringNumber);
    if (!comments) return false;
    const heading = duplicateReportHeading(duplicate.number);
    // A retried step finds the comment it posted before.
    if (comments.some((c) => isTrustedOperator(c.author, policy) && c.body.startsWith(`${heading}\n`))) {
      return true;
    }
    // Quoted, so an "Agent Brief" heading in the summary cannot replace the covering issue's brief.
    return yield* commentOnIssue(
      policy.repo,
      coveringNumber,
      `${heading}\n\nTriage of ${duplicate.url} found that this issue covers all of it. What triage reported is below: background to verify against the current code, not an acceptance criterion or an owner decision.\n\n${summary.replace(/^/gm, "> ")}`,
      { bestEffort: true },
    );
  });
}

export function registerTriageWorkflow(registry: WorkflowRegistry) {
  const { workflow, step, ask, within, title, tags, subject, stop, skip, start, store } = T3;

  const TriageResultSchema = Schema.Struct({
    nextRole: Schema.Literals(["ready-for-agent", "ready-for-human", "needs-info", "wontfix"]),
    isSpec: Schema.Boolean,
    needsStrongModel: Schema.Boolean,
    // Optional so results journaled before this field still decode.
    fitsSmallModel: Schema.optional(Schema.Boolean),
    blockerIssueNumbers: Schema.Array(Schema.Number),
    likelyDuplicateOf: Schema.Array(Schema.Number),
    // The one open ticket that covers all of an issue filed from a PR. Optional like `fitsSmallModel`.
    fullyCoveredBy: Schema.optional(Schema.Number),
    summary: Schema.String,
    runNotes: Schema.String,
  });

  const TicketRefSchema = Schema.Struct({ number: Schema.Number, title: Schema.String });

  const OverlapContextSchema = Schema.Struct({
    siblings: Schema.Array(TicketRefSchema),
    openPrs: Schema.Array(
      Schema.Struct({
        number: Schema.Number,
        title: Schema.String,
        // Optional so results journaled before this field still decode.
        headRefOid: Schema.optional(Schema.String),
      }),
    ),
    parentSpec: Schema.NullOr(Schema.Number),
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
    milestone: Schema.optional(Schema.String),
    comments: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        author: Schema.String,
        body: Schema.String,
        createdAt: Schema.String,
        url: Schema.String,
        isMinimized: Schema.optional(Schema.Boolean),
      }),
    ),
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
      onEnd: clearWorkingLabelOnEnd,
    },
    Effect.fn(function* (payload: IssueTargetPayload, run) {
      const policy = getRepoPolicy(payload.repo);
      if (!policy) return yield* skip(`unmanaged repo ${payload.repo}`);

      yield* title(`Triage ${policy.id}#${payload.issueNumber}`);
      yield* tags(["triage", policy.id]);

      const initialIssue = yield* step(
        "load-issue",
        { returns: IssueSnapshotSchema, retry: { times: 2, schedule: Schedule.exponential("2 seconds") } },
        viewIssueWithComments(policy.repo, payload.issueNumber),
      );

      yield* subject(initialIssue.url);

      if (initialIssue.state !== "OPEN") {
        return yield* skip(`issue #${initialIssue.number} is ${initialIssue.state}`);
      }
      if (!needsAutoTriage(initialIssue)) {
        return yield* skip(
          `issue #${initialIssue.number} does not need triage (${initialIssue.labels.join(", ") || "excluded"})`,
        );
      }

      if (!initialIssue.labels.includes(WORKFLOW_LABELS.needsTriage)) {
        const initialRelations = yield* step(
          "check-issue-relations",
          {
            returns: Schema.Struct({
              openBlockers: Schema.Array(Schema.Number),
              subIssueCount: Schema.Number,
            }),
          },
          getIssueRelations(policy.repo, initialIssue.number),
        );
        if (initialRelations.subIssueCount > 0) {
          return yield* skip(
            `issue #${initialIssue.number} already has ${initialRelations.subIssueCount} sub-issues`,
          );
        }
      }

      const initialAuthorTrusted = isTrustedIssueAuthor(initialIssue, policy);
      if (!initialAuthorTrusted) {
        const decision = yield* ask("approve-external-triage", {
          kind: "external",
          title: `External issue ${policy.id}#${initialIssue.number} by @${initialIssue.author}: run read-only triage?`,
          choices: [
            { value: "triage", description: "Run read-only triage (will never mark ready-for-agent)" },
            { value: "skip", description: "Skip and leave for manual review" },
          ],
          links: [{ label: `${policy.repo}#${initialIssue.number}`, url: initialIssue.url }],
          timeout: "7 days",
        });
        if (Option.isNone(decision) || decision.value.choice !== "triage") {
          return yield* stop(`external issue #${initialIssue.number} skipped`);
        }
      }

      let latestIssue = initialIssue;
      let everClaimedWorking = false;

      // Gather open overlap tickets (same parent spec, or trusted open issues when standalone)
      // and open PRs so triage can catch duplicates.
      const overlap = yield* step(
        "load-overlap-context",
        { returns: OverlapContextSchema },
        Effect.gen(function* () {
          const parentSpec = extractParentSpecNumber(initialIssue.body);
          const openIssues = yield* listOpenIssues(policy.repo, undefined, 200);
          const siblings = (
            parentSpec === null
              ? openIssues
                  .filter(
                    (i) =>
                      i.state === "OPEN" &&
                      i.number !== initialIssue.number &&
                      isTrustedIssueAuthor(i, policy),
                  )
                  .slice(0, MAX_STANDALONE_OVERLAP_ISSUES)
              : findOpenSpecChildren(openIssues, parentSpec, policy, initialIssue.number)
          ).map((i) => ({ number: i.number, title: i.title }));
          const openPrs = (yield* listOpenPrs(policy.repo, 100))
            .filter((p) => canHoldTickets(p, policy))
            .map((p) => ({
              number: p.number,
              title: p.title,
              headRefOid: p.headRefOid,
            }));
          return { siblings, openPrs, parentSpec };
        }),
      );

      const attempt = yield* within(
        "agent-pool:triage",
        { limit: TRIAGE_LIMIT },
        runAgentWithFallback({
          name: "triage-agent",
          tier: "small",
          seed: `${policy.repo}#${initialIssue.number}:triage`,
          preferredProvider: payload.preferredProvider,
          project: policy.projectPath,
          issue: { project: policy.projectPath, url: initialIssue.url },
          brief: buildTriageBrief(policy, initialIssue, initialAuthorTrusted, overlap),
          returns: TriageResultSchema,
          workspace: {
            type: "worktree",
            baseRef: `origin/${policy.defaultBranch}`,
            startFromOrigin: true,
          },
          interactionMode: "default",
          runtimeMode: "full-access",
          title: `Triage ${policy.id}#${initialIssue.number}: ${initialIssue.title}`,
          timeout: "20 minutes",
          beforeLaunch: (stepPrefix: string) =>
            Effect.gen(function* () {
              // Re-check live GitHub labels, sub-issues, and `working-claim` ownership immediately
              // before launching `triage-agent` (after pool queuing, quota sleep, or 429 cooldown).
              const liveCheck = yield* step(
                `${stepPrefix}-recheck-live`,
                {
                  returns: Schema.Struct({
                    issue: IssueSnapshotSchema,
                    subIssueCount: Schema.Number,
                    ownsClaim: Schema.Boolean,
                  }),
                },
                Effect.gen(function* () {
                  const ownsClaim = yield* ownsWorkingClaim(
                    policy.repo,
                    payload.issueNumber,
                    run.id,
                  );
                  if (!ownsClaim) {
                    const state = yield* loadLiveTriageState(policy.repo, payload.issueNumber);
                    const comments = yield* listIssueComments(policy.repo, payload.issueNumber);
                    // Otherwise a replay takes its own leftover label for another run's, and the issue
                    // keeps it for good: nothing starts work on an `agent-working` issue.
                    const labels = (yield* isWorkingClaimMissing(policy.repo, payload.issueNumber))
                      ? state.issue.labels.filter((l) => l !== WORKFLOW_LABELS.agentWorking)
                      : state.issue.labels;
                    return {
                      issue: { ...state.issue, labels, comments },
                      subIssueCount: state.subIssueCount,
                      ownsClaim: false,
                    };
                  }
                  const live = yield* viewIssueWithComments(policy.repo, payload.issueNumber);
                  if (live.state !== "OPEN" || live.labels.includes(WORKFLOW_LABELS.needsTriage)) {
                    return { issue: live, subIssueCount: 0, ownsClaim: true };
                  }
                  const rel = yield* getIssueRelations(policy.repo, live.number);
                  return { issue: live, subIssueCount: rel.subIssueCount, ownsClaim: true };
                }),
              );

              const liveIssue = liveCheck.issue;
              latestIssue = liveIssue;
              const labelsWithoutSelfClaim = liveCheck.ownsClaim
                ? liveIssue.labels.filter((l) => l !== WORKFLOW_LABELS.agentWorking)
                : liveIssue.labels;

              if (liveIssue.state !== "OPEN") {
                return { skipReason: `issue #${liveIssue.number} is ${liveIssue.state}` };
              }
              if (
                !needsAutoTriage({
                  author: liveIssue.author,
                  labels: labelsWithoutSelfClaim,
                  subIssueCount: liveCheck.subIssueCount,
                })
              ) {
                return {
                  skipReason: `issue #${liveIssue.number} no longer needs triage (${labelsWithoutSelfClaim.join(", ") || `${liveCheck.subIssueCount} sub-issues`})`,
                };
              }

              if (
                !liveCheck.ownsClaim ||
                !liveIssue.labels.includes(WORKFLOW_LABELS.agentWorking)
              ) {
                const markStepName =
                  stepPrefix === "triage-agent" ? "mark-working" : `${stepPrefix}-mark-working`;
                yield* step(
                  markStepName,
                  { returns: Schema.Void },
                  claimWorkingLabel(policy.repo, liveIssue.number, run.id),
                );
              }
              everClaimedWorking = true;

              const liveAuthorTrusted = isTrustedIssueAuthor(liveIssue, policy);
              return {
                skipReason: null,
                brief: buildTriageBrief(policy, liveIssue, liveAuthorTrusted, overlap),
                title: `Triage ${policy.id}#${liveIssue.number}: ${liveIssue.title}`,
                issue: { project: policy.projectPath, url: liveIssue.url },
              };
            }),
        }),
      );

      if (attempt.outcome === "skipped") {
        if (everClaimedWorking) {
          yield* step(
            "release-working-on-skip",
            { returns: Schema.Void },
            clearWorkingLabelIfOwned(policy.repo, payload.issueNumber, run.id),
          );
        }
        return yield* skip(attempt.reason);
      }

      const issue = latestIssue;
      const authorTrusted = isTrustedIssueAuthor(issue, policy);
      const failureEntry = store.entry(triageFailureKey(policy.repo, issue.number), TriageFailureSchema());

      if (attempt.outcome === "failed") {
        const failureReason = attempt.reason;
        const failure = yield* step(
          "record-triage-failure",
          {
            returns: Schema.Struct({
              escalate: Schema.Boolean,
              failures: Schema.Number,
              nextAttemptAfter: Schema.String,
            }),
          },
          Effect.gen(function* () {
            const previous = yield* failureEntry.get;
            const decision = decideTriageFailure(
              Option.isSome(previous) ? previous.value : undefined,
              Date.now(),
              failureReason,
            );
            if (decision.action === "escalate") {
              yield* failureEntry.delete;
              return { escalate: true, failures: decision.failures, nextAttemptAfter: "" };
            }
            yield* failureEntry.set(decision.record);
            return {
              escalate: false,
              failures: decision.record.failures,
              nextAttemptAfter: decision.record.nextAttemptAfter,
            };
          }),
        );

        if (failure.escalate) {
          yield* step(
            "escalate-triage-failure",
            { returns: Schema.Void },
            Effect.gen(function* () {
              yield* editIssueLabels(policy.repo, issue.number, {
                add: [WORKFLOW_LABELS.readyForHuman],
                remove: [
                  WORKFLOW_LABELS.needsTriage,
                  WORKFLOW_LABELS.agentWorking,
                  WORKFLOW_LABELS.specSplit,
                ],
              });
              yield* releaseWorkingClaim(policy.repo, issue.number, run.id);
              yield* commentOnIssue(
                policy.repo,
                issue.number,
                `${WORKFLOW_COMMENT_PREFIXES.triageFailed} ${failure.failures} times in a row and needs human attention. Last failure:\n\n> ${failureReason}`,
              );
            }),
          );
          return yield* stop(`triage failed ${failure.failures} times: ${failureReason}`);
        }

        // Keep `needs-triage` so the dispatcher retries after the backoff.
        yield* step(
          "report-triage-failure",
          { returns: Schema.Void },
          Effect.gen(function* () {
            yield* editIssueLabels(policy.repo, issue.number, {
              add: [WORKFLOW_LABELS.triageFailed],
              remove: [WORKFLOW_LABELS.agentWorking],
            });
            yield* releaseWorkingClaim(policy.repo, issue.number, run.id);
            yield* commentOnIssue(
              policy.repo,
              issue.number,
              `${WORKFLOW_COMMENT_PREFIXES.triageFailed} (attempt ${failure.failures} of ${TRIAGE_FAILURE_RETRY.maxConsecutiveFailures}); the workflow retries after ${failure.nextAttemptAfter}.\n\n> ${failureReason}`,
            );
          }),
        );
        return yield* stop(`triage failed (attempt ${failure.failures}): ${failureReason}`);
      }

      const result = attempt.value;
      // Enforce trust boundary and duplicate hold in deterministic code.
      // Only numbers actually offered as overlap count, never this issue or its parent spec.
      const offeredNumbers = new Set([...overlap.siblings, ...overlap.openPrs].map((t) => t.number));
      const isOffered = (n: number) =>
        offeredNumbers.has(n) && n !== initialIssue.number && n !== overlap.parentSpec;
      // A ticket that covers all of the issue is a likely duplicate too, listed there or not.
      const likelyDuplicateOf = [
        ...new Set([
          ...result.likelyDuplicateOf,
          ...(result.fullyCoveredBy === undefined ? [] : [result.fullyCoveredBy]),
        ]),
      ].filter(isOffered);

      // An open PR cannot cover it: it can be closed without merging.
      const coveringNumber = overlap.siblings.find(
        (t) => t.number === result.fullyCoveredBy && isOffered(t.number),
      )?.number;
      const claimsFullCover =
        result.fullyCoveredBy !== undefined && authorTrusted && isFiledFromPr(issue.body);
      let closedAsDuplicateOf: number | undefined;
      if (claimsFullCover && coveringNumber !== undefined) {
        const reported = yield* step(
          "report-to-covering-issue",
          { returns: Schema.Boolean },
          reportToCoveringIssue(policy, coveringNumber, issue, result.summary),
        );
        const closed =
          reported &&
          (yield* step(
            "close-covered-duplicate",
            { returns: Schema.Boolean },
            Effect.gen(function* () {
              // `gh` can report a failure, such as a timeout, after GitHub applied the close.
              if (
                !(yield* closeIssue(policy.repo, issue.number, "not planned")) &&
                (yield* tryViewIssue(policy.repo, issue.number))?.state !== "CLOSED"
              ) {
                return false;
              }
              // Not `gh issue close --comment`: that posts even when the close then fails.
              yield* commentOnIssue(
                policy.repo,
                issue.number,
                `Closed as a duplicate of #${coveringNumber}, which covers all of it. If this issue is distinct, reopen it and replace \`${WORKFLOW_LABELS.wontfix}\` with \`${WORKFLOW_LABELS.readyForAgent}\`.`,
                { bestEffort: true },
              );
              return true;
            }),
          ));
        if (closed) closedAsDuplicateOf = coveringNumber;
      }

      // `wontfix` keeps a reopened duplicate from being triaged, and so closed, again. A claimed full
      // cover that did not close goes to the owner whatever the agent picked: left `wontfix` or
      // `ready-for-human`, the issue would not name its duplicate.
      const effectiveRole =
        closedAsDuplicateOf !== undefined
          ? "wontfix"
          : claimsFullCover && likelyDuplicateOf.length > 0
            ? "needs-info"
            : resolveTriageRole(result.nextRole, authorTrusted, likelyDuplicateOf);
      // Name the duplicate whether the workflow overrode ready-for-agent or the agent chose needs-info.
      const heldAsDuplicate = effectiveRole === "needs-info" && likelyDuplicateOf.length > 0;
      // A closed duplicate needs no spec split, tier or blockers.
      const applied =
        closedAsDuplicateOf === undefined
          ? result
          : { ...result, isSpec: false, needsStrongModel: false, fitsSmallModel: false, blockerIssueNumbers: [] };

      const addLabels: string[] = [effectiveRole];
      if (applied.isSpec) addLabels.push(WORKFLOW_LABELS.spec);
      const tierLabel = tierLabelFor({
        strong: applied.needsStrongModel,
        small: applied.fitsSmallModel,
      });
      if (tierLabel) addLabels.push(tierLabel);

      yield* step(
        "apply-triage-labels",
        { returns: Schema.Void },
        Effect.gen(function* () {
          if (applied.blockerIssueNumbers.length > 0) {
            yield* addSubIssueAndBlockers(policy.repo, 0, issue.number, applied.blockerIssueNumbers);
          }
          yield* editIssueLabels(policy.repo, issue.number, {
            add: addLabels,
            remove: [
              WORKFLOW_LABELS.needsTriage,
              WORKFLOW_LABELS.agentWorking,
              WORKFLOW_LABELS.specSplit,
              WORKFLOW_LABELS.triageFailed,
            ],
          });
          yield* releaseWorkingClaim(policy.repo, issue.number, run.id);
          yield* failureEntry.delete;
        }),
      );

      yield* step(
        "comment-triage-summary",
        { returns: Schema.Void },
        voided(commentOnIssue(
          policy.repo,
          issue.number,
          `### Triage Summary\n\n- **Role:** \`${effectiveRole}\`${applied.isSpec ? "\n- **Spec:** yes (`to-tickets`)" : ""}${tierLabel ? `\n- **Tier:** \`${tierLabel.replace("tier:", "")}\`` : ""}${heldAsDuplicate ? `\n- **Held:** likely duplicate of ${likelyDuplicateOf.map((n) => `#${n}`).join(", ")}; confirm it is distinct (or close it) before re-labelling \`ready-for-agent\`` : ""}${closedAsDuplicateOf === undefined ? "" : `\n- **Closed:** duplicate of #${closedAsDuplicateOf}`}\n\n${result.summary}`,
        )),
      );

      yield* step(
        "record-triage-note",
        { returns: Schema.Void },
        recordRunNote(policy.id, {
          runId: run.id,
          repo: policy.repo,
          stage: "triage",
          targetRef: `#${issue.number}`,
          outcome: closedAsDuplicateOf === undefined ? effectiveRole : "closed-duplicate",
          notes: result.runNotes || result.summary.slice(0, 400),
          fixRounds: 0,
        }),
      );

      // Chain immediately into to-tickets or implement when ready-for-agent and unblocked
      // (checking both newly discovered blockers and any pre-existing native GitHub blockers/sub-issues).
      if (effectiveRole === "ready-for-agent" && result.blockerIssueNumbers.length === 0) {
        const nextWorkflow = result.isSpec ? registry.toTickets : registry.implement;
        if (nextWorkflow) {
          const postRelations = yield* step(
            "check-post-triage-relations",
            {
              returns: Schema.Struct({
                openBlockers: Schema.Array(Schema.Number),
                subIssueCount: Schema.Number,
              }),
            },
            getIssueRelations(policy.repo, issue.number),
          );
          // Milestone gates are enforced by the dispatcher, not `blocked_by`; a spec goes to
          // `to-tickets`, which isn't gated, so only hold implementable tickets here.
          const held = result.isSpec
            ? false
            : yield* step(
                "check-milestone-gate",
                { returns: Schema.Boolean },
                Effect.gen(function* () {
                  const gates = yield* loadDispatchGates(policy);
                  return isHeldByMilestoneGate(issue, gates);
                }),
              );
          if (!held && postRelations.openBlockers.length === 0 && postRelations.subIssueCount === 0) {
            yield* step(
              "chain-next-stage",
              { returns: Schema.Void, retry: { times: 2, schedule: Schedule.exponential("2 seconds") } },
              Effect.gen(function* () {
                // The dispatcher starts it once the comment is there.
                if (yield* isAwaitingFollowUps(policy, issue.number)) return;
                if (!result.isSpec && (yield* createStartCheck(policy)(issue))) return;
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
      }

      return { issueNumber: issue.number, nextRole: effectiveRole, isSpec: applied.isSpec };
    }),
  );
}
