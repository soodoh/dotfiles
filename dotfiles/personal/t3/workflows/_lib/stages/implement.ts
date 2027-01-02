import {
  getRepoPolicy,
  isTrustedIssueAuthor,
  type RepoPolicy,
  tierOfLabels,
  WORKFLOW_LABELS,
} from "../config.ts";
import { FollowUpsSchema, NewIssuesSchema, saveFollowUps } from "../follow-ups.ts";
import {
  addSubIssueAndBlockers,
  checkPrePublishGuards,
  commentOnIssue,
  editIssueLabels,
  findOpenPrForIssue,
  findRecentMergeClosingIssue,
  extractClosingIssueNumbers,
  extractWorkflowPrIssueNumbers,
  getIssueRelations,
  listRecentMergedPrs,
  type MergedPrSummary,
  pushAndCreatePr,
  viewIssue,
  viewIssueWithComments,
  waitForChecksRegistration,
} from "../github.ts";
import {
  appendOperatorDecision,
  buildOperatorDecisionRecord,
} from "../operator-decisions.ts";
import {
  buildImplementBrief,
  buildPrTitleBrief,
  formatLinkedIssueContext,
  implementTicketContentKey,
  type OperatorDecisionRecord,
  restoreFailedLinkedComments,
  WORKFLOW_COMMENT_PREFIXES,
} from "../prompts.ts";
import { extractPlannedFiles, hasRecentPlannedFiles } from "../planned-files.ts";
import { resolvePrTitle } from "../pr-title.ts";
import { recordRunNote } from "../run-notes.ts";
import { holdOverlappingRun } from "../start-check.ts";
import {
  claimWorkingLabel,
  clearWorkingLabelOnEnd,
  type IssueTargetPayload,
  IssueTargetPayloadSchema,
  loadLinkedComments,
  releaseWorkingClaim,
  runAgentWithFallback,
  WORKFLOW_RESUME_AFTER,
  voided,
  type WorkflowRegistry,
  withCodingSlot,
  withNewTicketSlot,
} from "./shared.ts";
import { estimatePlannedFiles } from "./estimate-files.ts";
import { isHeldByMilestoneGate, loadDispatchGates } from "./to-tickets.ts";

/**
 * When implement returns no publishable changes, the issue may already be done (a racing run,
 * or work that landed elsewhere). Only GitHub's word ends the run silently: the issue is closed,
 * or a merged PR claims it. An agent saying "already on main" still goes to a human.
 */
export function findNoOutputDelivery(policy: RepoPolicy, input: {
  readonly issueNumber: number;
  readonly issueState: string;
  readonly mergedPrs: ReadonlyArray<MergedPrSummary>;
}): string | null {
  if (input.issueState !== "OPEN") return `issue #${input.issueNumber} is ${input.issueState}`;
  const merged = input.mergedPrs.find((pr) =>
    extractWorkflowPrIssueNumbers(policy, pr).includes(input.issueNumber),
  );
  return merged ? `merged PR #${merged.number} already delivers #${input.issueNumber}` : null;
}

/** Why the ticket's state and labels no longer make it agent work, or null. */
function whyNotAgentWork(ticket: {
  readonly number: number;
  readonly state: string;
  readonly labels: ReadonlyArray<string>;
}): string | null {
  if (ticket.state !== "OPEN") return `issue #${ticket.number} is ${ticket.state}`;
  if (ticket.labels.includes(WORKFLOW_LABELS.spec) || ticket.labels.includes(WORKFLOW_LABELS.specSplit)) {
    return `issue #${ticket.number} is labeled spec (must go through to-tickets)`;
  }
  // A run can start after the issue was handed to a human (e.g. its PR was closed) or released.
  // Only `ready-for-agent` makes it agent work; `ready-for-human` next to it is an operator's retry.
  if (!ticket.labels.includes(WORKFLOW_LABELS.readyForAgent)) {
    return `issue #${ticket.number} is not labeled ${WORKFLOW_LABELS.readyForAgent}`;
  }
  return null;
}

/** The PR body, which a squash merge can also use as the commit message. */
export function buildImplementPrBody(policy: RepoPolicy, input: {
  readonly issueNumber: number;
  readonly summary: string;
  readonly runNotes: string;
}): string {
  const closing = extractClosingIssueNumbers(policy, input.summary).includes(input.issueNumber)
    ? ""
    : `\n\nCloses #${input.issueNumber}`;
  const notes = input.runNotes ? `\n\n### Run notes\n${input.runNotes}` : "";
  return `${input.summary}${closing}${notes}`;
}

/**
 * Version 2 adds the file-overlap check. A run journaled on version 1 may already have an agent at
 * work, so it must not be held. Version 3 first estimates the files of a ticket that lists none,
 * claiming the ticket meanwhile, and makes one overlap check at a time in a repo. Version 4 leaves coding
 * slots free for PR fixes. Version 5 refreshes the ticket before each fresh implement agent starts.
 * Version 6 saves the owner's `clarify-implement` answer as an operator decision on the opened PR
 * before starting `pr-lifecycle`. Version 7 also estimates again a list that is old or records no
 * time, before the overlap check.
 */
export function registerImplementWorkflow(
  registry: WorkflowRegistry,
  version: 1 | 2 | 3 | 4 | 5 | 6 | 7 = 7,
) {
  const { workflow, step, ask, title, tags, subject, stop, skip, start } = T3;

  const ImplementOutcomeSchema = Schema.Struct({
    outcome: Schema.Literals(["implemented", "needs_info", "self_blocked", "no_output"]),
    branch: Schema.String,
    headSha: Schema.String,
    prTitle: Schema.String,
    summary: Schema.String,
    question: Schema.optional(Schema.String),
    blockerIssueNumbers: Schema.optional(Schema.Array(Schema.Number)),
    runNotes: Schema.String,
    /** Facts other open tickets need, posted on them when this PR merges. */
    followUps: Schema.optional(FollowUpsSchema()),
    /** Existing defects no ticket covers, filed as issues when this PR merges. */
    newIssues: Schema.optional(NewIssuesSchema()),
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
  });

  const IssueContextSnapshotSchema = Schema.Struct({
    issue: IssueSnapshotSchema,
    linkedIssueContext: Schema.String,
    contentKey: Schema.String,
  });

  const PrePublishSchema = Schema.Struct({
    ok: Schema.Boolean,
    reason: Schema.String,
    commitsAhead: Schema.Number,
    changedFiles: Schema.Array(Schema.String),
    protectedFiles: Schema.Array(Schema.String),
    hasConflictMarkers: Schema.Boolean,
  });

  const PrTitleCheckSchema = Schema.Struct({
    title: Schema.NullOr(Schema.String),
    rejection: Schema.String,
  });

  const PrTitleReplySchema = Schema.Struct({ prTitle: Schema.String });

  return workflow(
    "implement",
    {
      version,
      payload: IssueTargetPayloadSchema(),
      resumeAfter: WORKFLOW_RESUME_AFTER,
      concurrency: 32,
      asks: {
        clarify: "Agent needs clarification",
        publish: "Approve protected-path PR",
      },
      onEnd: clearWorkingLabelOnEnd,
    },
    Effect.fn(function* (payload: IssueTargetPayload, run) {
      const policy = getRepoPolicy(payload.repo);
      if (!policy) return yield* skip(`unmanaged repo ${payload.repo}`);

      yield* title(`Implement ${policy.id}#${payload.issueNumber}`);
      yield* tags(["implement", policy.id]);

      const issue = yield* step(
        "load-issue",
        { returns: IssueSnapshotSchema },
        viewIssue(policy.repo, payload.issueNumber),
      );
      yield* subject(issue.url);

      const notAgentWork = whyNotAgentWork(issue);
      if (notAgentWork) return yield* skip(notAgentWork);
      if (issue.labels.includes(WORKFLOW_LABELS.agentWorking)) {
        return yield* skip(`issue #${issue.number} already has agent-working label`);
      }
      if (!isTrustedIssueAuthor(issue, policy)) {
        return yield* stop(`refusing unattended implement on untrusted author @${issue.author}`);
      }

      /** Why the ticket is not ready to start, or null. `check` prefixes the names of its steps. */
      const whyNotReady = (ticket: typeof issue, check: "check" | "recheck") =>
        Effect.gen(function* () {
          const relations = yield* step(
            `${check}-relations`,
            {
              returns: Schema.Struct({
                openBlockers: Schema.Array(Schema.Number),
                subIssueCount: Schema.Number,
              }),
            },
            getIssueRelations(policy.repo, ticket.number),
          );
          if (relations.subIssueCount > 0) {
            return `issue #${ticket.number} already has ${relations.subIssueCount} sub-issues`;
          }
          if (relations.openBlockers.length > 0) {
            return `issue #${ticket.number} is blocked by #${relations.openBlockers.join(", #")}`;
          }

          const heldByGate = yield* step(
            `${check}-milestone-gate`,
            { returns: Schema.Boolean },
            Effect.gen(function* () {
              const gates = yield* loadDispatchGates(policy);
              return isHeldByMilestoneGate(ticket, gates);
            }),
          );
          if (heldByGate) {
            return `issue #${ticket.number} is held by its milestone gate`;
          }

          const existingPr = yield* step(
            `${check}-existing-pr`,
            { returns: Schema.NullOr(Schema.Struct({ number: Schema.Number, url: Schema.String })) },
            Effect.gen(function* () {
              const found = yield* findOpenPrForIssue(policy, ticket.number);
              return found ? { number: found.number, url: found.url } : null;
            }),
          );
          if (existingPr) {
            return `open PR #${existingPr.number} already exists for #${ticket.number}`;
          }

          // Right after a merge the issue is still open and ready but no open PR claims it, until
          // GitHub or post-merge cleanup closes it. Don't redo work that was just merged.
          const recentMerge = yield* step(
            `${check}-recently-merged-pr`,
            { returns: Schema.NullOr(Schema.Struct({ number: Schema.Number, url: Schema.String })) },
            Effect.gen(function* () {
              const merged = yield* listRecentMergedPrs(policy.repo, 50);
              const found = findRecentMergeClosingIssue(policy, merged, ticket.number, Date.now());
              return found ? { number: found.number, url: found.url } : null;
            }),
          );
          return recentMerge
            ? `#${ticket.number} was just delivered by merged PR #${recentMerge.number}`
            : null;
        });

      const notReady = yield* whyNotReady(issue, "check");
      if (notReady) return yield* skip(notReady);

      let candidate = issue;
      const needsEstimate =
        version >= 7
          ? // A step, so a replay takes the same path however much time has passed.
            yield* step(
              "check-planned-files-age",
              { returns: Schema.Boolean },
              Effect.sync(() => !hasRecentPlannedFiles(issue.body)),
            )
          : version >= 3 && extractPlannedFiles(issue.body).length === 0;
      if (needsEstimate) {
        // The estimate can wait and run for long: no other run may take the ticket meanwhile.
        yield* step(
          "mark-working-for-estimate",
          { returns: Schema.Void },
          claimWorkingLabel(policy.repo, issue.number, run.id),
        );
        yield* estimatePlannedFiles(policy, issue, {
          runId: run.id,
          preferredProvider: payload.preferredProvider,
          refresh: version >= 7,
        });
        candidate = yield* step(
          "reload-issue",
          { returns: IssueSnapshotSchema },
          viewIssue(policy.repo, issue.number),
        );
        const changed = whyNotAgentWork(candidate) ?? (yield* whyNotReady(candidate, "recheck"));
        if (changed) return yield* skip(changed);
      }

      if (version >= 2) {
        const check = step(
          "check-file-overlap",
          {
            returns: Schema.NullOr(Schema.String),
            retry: { times: 2, schedule: Schedule.exponential("2 seconds") },
          },
          holdOverlappingRun(policy, candidate, run.id),
        );
        // Two checks at once could each miss that the other ticket goes ahead.
        const held = yield* version >= 3
          ? T3.within(`start-check:${policy.repo}`, { limit: 1 }, check)
          : check;
        if (held) return yield* skip(held);
      }

      const loadIssueContextSnapshot = (previousLinkedIssueContext?: string) =>
        Effect.gen(function* () {
          const withComments = yield* viewIssueWithComments(policy.repo, issue.number);
          const context = formatLinkedIssueContext(policy, withComments);
          // Read in this step: a new one would break the replay of in-flight runs.
          const rawLinked = yield* loadLinkedComments(policy, [withComments], context);
          const linked = previousLinkedIssueContext
            ? restoreFailedLinkedComments(rawLinked, previousLinkedIssueContext)
            : rawLinked;
          const { comments: _comments, ...snapshot } = withComments;
          return {
            issue: snapshot,
            linkedIssueContext: [context, linked].filter(Boolean).join("\n\n"),
            contentKey: implementTicketContentKey(policy, withComments, linked),
          };
        });

      // The same context the reviewer grades against: triage Agent Brief and owner comments.
      let latestSnapshot: {
        readonly issue: typeof candidate;
        readonly linkedIssueContext: string;
        readonly contentKey: string | null;
      };
      if (version >= 5) {
        latestSnapshot = yield* step(
          "load-issue-context",
          {
            returns: IssueContextSnapshotSchema,
            retry: { times: 2, schedule: Schedule.exponential("2 seconds") },
          },
          loadIssueContextSnapshot(),
        );
      } else {
        const linkedIssueContext = yield* step(
          "load-issue-context",
          { returns: Schema.String, retry: { times: 2, schedule: Schedule.exponential("2 seconds") } },
          Effect.gen(function* () {
            const loaded = yield* loadIssueContextSnapshot();
            return loaded.linkedIssueContext;
          }),
        );
        latestSnapshot = { issue: candidate, linkedIssueContext, contentKey: null };
      }

      yield* step(
        "mark-working",
        { returns: Schema.Void },
        claimWorkingLabel(policy.repo, issue.number, run.id),
      );

      const tier = tierOfLabels(candidate.labels);
      // A queued full check can wait up to 30 minutes and run 45–60 more, and large tickets need
      // more than one. Anything from 360 minutes up leaves the 90-minute quiet grace of `longChecks` unclamped.
      const agentTimeout = tier === "strong" ? "390 minutes" : "360 minutes";
      let previousLaunchContentKey: string | null = null;

      const baseImplementAgent = {
        name: "implement-agent",
        tier,
        seed: `${policy.repo}#${issue.number}:implement`,
        preferredProvider: payload.preferredProvider,
        project: policy.projectPath,
        issue: { project: policy.projectPath, url: issue.url },
        brief: buildImplementBrief(policy, latestSnapshot.issue, {
          linkedIssueContext: latestSnapshot.linkedIssueContext,
          reason: payload.reason,
        }),
        returns: ImplementOutcomeSchema,
        writableWorktree: {
          stage: "implement" as const,
          baseBranch: policy.defaultBranch,
          branchSlug: `issue-${issue.number}-${candidate.title}`,
        },
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        title: `Implement ${policy.id}#${issue.number}: ${latestSnapshot.issue.title}`,
        timeout: agentTimeout,
        longChecks: true,
      };

      const refreshBeforeLaunch = (stepPrefix: string) =>
        Effect.gen(function* () {
          const refreshed = yield* T3.step.try(
            `${stepPrefix}-refresh-issue`,
            {
              returns: IssueContextSnapshotSchema,
              retry: { times: 2, schedule: Schedule.exponential("2 seconds") },
            },
            loadIssueContextSnapshot(latestSnapshot.linkedIssueContext),
          );
          if (refreshed.outcome === "done") {
            const stoppedReason = whyNotAgentWork(refreshed.value.issue);
            if (stoppedReason) return { skipReason: stoppedReason };
            latestSnapshot = refreshed.value;
          }
          const ticketChanged =
            previousLaunchContentKey !== null &&
            latestSnapshot.contentKey !== null &&
            latestSnapshot.contentKey !== previousLaunchContentKey;
          previousLaunchContentKey = latestSnapshot.contentKey;
          return {
            skipReason: null,
            brief: buildImplementBrief(policy, latestSnapshot.issue, {
              linkedIssueContext: latestSnapshot.linkedIssueContext,
              reason: payload.reason,
              ticketChanged,
            }),
            title: `Implement ${policy.id}#${issue.number}: ${latestSnapshot.issue.title}`,
            issue: { project: policy.projectPath, url: latestSnapshot.issue.url },
          };
        });

      // Cap heavy work per repo and in total; see REPO_WORK_LIMIT.
      const implAttempt = yield* (version >= 4 ? withNewTicketSlot : withCodingSlot)(
        policy.id,
        version >= 5
          ? runAgentWithFallback({
              ...baseImplementAgent,
              beforeEachLaunch: true,
              beforeLaunch: refreshBeforeLaunch,
            })
          : runAgentWithFallback(baseImplementAgent),
      );

      if (implAttempt.outcome === "skipped") {
        return yield* skip(implAttempt.reason);
      }

      if (implAttempt.outcome === "failed") {
        yield* step(
          "escalate-implement-failure",
          { returns: Schema.Void },
          Effect.gen(function* () {
            yield* editIssueLabels(policy.repo, issue.number, {
              add: [WORKFLOW_LABELS.readyForHuman],
              remove: [WORKFLOW_LABELS.readyForAgent, WORKFLOW_LABELS.agentWorking],
            });
            yield* releaseWorkingClaim(policy.repo, issue.number, run.id);
            yield* commentOnIssue(
              policy.repo,
              issue.number,
              `${WORKFLOW_COMMENT_PREFIXES.implementFailed}\n\n> ${implAttempt.reason}`,
            );
          }),
        );
        return yield* stop(`implement failed: ${implAttempt.reason}`);
      }

      let result = implAttempt.value;
      let thread = implAttempt.thread;
      let threadProvider = implAttempt.provider;
      let clarifyDecision: OperatorDecisionRecord | null = null;

      const recordExitNote = (outcome: string, current: typeof result) =>
        recordRunNote(policy.id, {
          runId: run.id,
          repo: policy.repo,
          stage: "implement",
          targetRef: `#${issue.number}`,
          outcome,
          notes: current.runNotes || current.summary.slice(0, 400),
          fixRounds: 0,
        });

      // Handle interactive NeedsInfo directly in T3's Needs You inbox, then resume the same thread!
      if (result.outcome === "needs_info") {
        // Recorded before marking waiting or asking, so the first attempt's notes survive
        // holds, failed resumes, and replays of in-flight runs without this step.
        yield* step(
          "record-implement-needs-info-note",
          { returns: Schema.Void },
          recordExitNote("needs-info", result),
        );

        yield* step(
          "mark-waiting-info",
          { returns: Schema.Void },
          Effect.gen(function* () {
            yield* editIssueLabels(policy.repo, issue.number, {
              add: [WORKFLOW_LABELS.agentWaiting],
              remove: [WORKFLOW_LABELS.agentWorking],
            });
            yield* releaseWorkingClaim(policy.repo, issue.number, run.id);
          }),
        );

        const clarifyAskTitle = `${policy.id}#${issue.number}: ${result.question || "Agent needs clarification"}`;
        const answer = yield* ask("clarify-implement", {
          kind: "clarify",
          title: clarifyAskTitle,
          choices: [
            { value: "reply", description: "Provide answer and continue implementation", requireReason: true },
            { value: "hold", description: "Stop and hand off to human" },
          ],
          links: [{ label: `${policy.repo}#${issue.number}`, url: issue.url }],
          timeout: "7 days",
        });

        if (Option.isNone(answer) || answer.value.choice !== "reply" || !answer.value.reason) {
          yield* step(
            "handoff-needs-info",
            { returns: Schema.Void },
            voided(editIssueLabels(policy.repo, issue.number, {
              add: [WORKFLOW_LABELS.needsInfo],
              remove: [WORKFLOW_LABELS.agentWaiting, WORKFLOW_LABELS.readyForAgent],
            })),
          );
          return yield* stop("operator held issue needing clarification");
        }

        if (version >= 6) {
          clarifyDecision = buildOperatorDecisionRecord("clarify-implement", answer.value, clarifyAskTitle);
        }

        const resumed = yield* withCodingSlot(
          policy.id,
          runAgentWithFallback({
            name: "implement-resume",
            tier,
            seed: `${policy.repo}#${issue.number}:implement-resume`,
            thread,
            threadProvider,
            brief: `Operator answered your question:\n\n> ${answer.value.reason}\n\nProceed with implementation on your current worktree branch, run verification checks to completion (awaiting any background task wakeups before calling \`t3_submit_output\`), commit locally (do NOT push), and return the structured outcome.`,
            returns: ImplementOutcomeSchema,
            timeout: agentTimeout,
            longChecks: true,
          }),
        );

        if (resumed.outcome === "failed") {
          return yield* stop(`resumed implement failed: ${resumed.reason}`);
        }
        result = resumed.value;
        thread = resumed.thread;
        threadProvider = resumed.provider ?? threadProvider;
      }

      if (result.outcome === "self_blocked") {
        yield* step(
          "wire-self-blockers",
          { returns: Schema.Void },
          Effect.gen(function* () {
            if ((result.blockerIssueNumbers ?? []).length > 0) {
              yield* addSubIssueAndBlockers(
                policy.repo,
                0,
                issue.number,
                result.blockerIssueNumbers ?? [],
              );
            }
            yield* commentOnIssue(
              policy.repo,
              issue.number,
              `${WORKFLOW_COMMENT_PREFIXES.implementPausedBlocked} ${result.summary}`,
            );
            yield* editIssueLabels(policy.repo, issue.number, {
              remove: [WORKFLOW_LABELS.agentWorking],
            });
            yield* releaseWorkingClaim(policy.repo, issue.number, run.id);
            yield* recordExitNote("self-blocked", result);
          }),
        );
        return yield* stop(`self-blocked: ${result.summary}`);
      }

      if (result.outcome !== "implemented") {
        const delivered = yield* step(
          "check-no-output-delivered",
          { returns: Schema.NullOr(Schema.String) },
          Effect.gen(function* () {
            const live = yield* viewIssue(policy.repo, issue.number);
            if (live.state !== "OPEN") {
              return findNoOutputDelivery(policy, { issueNumber: issue.number, issueState: live.state, mergedPrs: [] });
            }
            return findNoOutputDelivery(policy, {
              issueNumber: issue.number,
              issueState: live.state,
              mergedPrs: yield* listRecentMergedPrs(policy.repo, 50),
            });
          }),
        );
        if (delivered) {
          yield* step(
            "release-delivered-no-output",
            { returns: Schema.Void },
            Effect.gen(function* () {
              // Nothing is left to implement, so drop the claim labels without asking anyone.
              yield* editIssueLabels(policy.repo, issue.number, {
                remove: [WORKFLOW_LABELS.readyForAgent, WORKFLOW_LABELS.agentWorking],
              });
              yield* releaseWorkingClaim(policy.repo, issue.number, run.id);
              yield* recordExitNote("no-output-delivered", result);
            }),
          );
          return yield* skip(`no output: ${delivered}`);
        }
        yield* step(
          "handle-no-output",
          { returns: Schema.Void },
          Effect.gen(function* () {
            yield* commentOnIssue(
              policy.repo,
              issue.number,
              `${WORKFLOW_COMMENT_PREFIXES.implementNoOutput}\n\n${result.summary}`,
            );
            yield* editIssueLabels(policy.repo, issue.number, {
              add: [WORKFLOW_LABELS.readyForHuman],
              remove: [WORKFLOW_LABELS.readyForAgent, WORKFLOW_LABELS.agentWorking],
            });
            yield* releaseWorkingClaim(policy.repo, issue.number, run.id);
            yield* recordExitNote("no-output", result);
          }),
        );
        return yield* stop(`no output: ${result.summary}`);
      }

      /** Hands the issue to a human with the unpublished branch and why it was held back. */
      const blockPublish = (stepName: string, reason: string, noteOutcome: string) =>
        step(
          stepName,
          { returns: Schema.Void },
          Effect.gen(function* () {
            yield* commentOnIssue(
              policy.repo,
              issue.number,
              `${WORKFLOW_COMMENT_PREFIXES.prePublishGuardBlocked} \`${result.branch}\`:\n\n> ${reason.replaceAll("\n", "\n> ")}`,
            );
            yield* editIssueLabels(policy.repo, issue.number, {
              add: [WORKFLOW_LABELS.readyForHuman],
              remove: [WORKFLOW_LABELS.readyForAgent, WORKFLOW_LABELS.agentWorking],
            });
            yield* releaseWorkingClaim(policy.repo, issue.number, run.id);
            yield* recordExitNote(noteOutcome, result);
          }),
        );

      // Deterministic pre-publish guards before pushing anything to GitHub.
      const guards = yield* step(
        "pre-publish-guards",
        { returns: PrePublishSchema },
        checkPrePublishGuards(policy, result.branch),
      );

      if (!guards.ok) {
        yield* blockPublish("report-guard-failure", guards.reason, "pre-publish-guard-failed");
        return yield* stop(`pre-publish guard failed: ${guards.reason}`);
      }

      // The repo's CI lints the PR title, so lint it before the PR exists.
      const checkTitle = (stepName: string, proposedTitle: string) =>
        T3.step.try(
          stepName,
          {
            returns: PrTitleCheckSchema,
            retry: { times: 2, schedule: Schedule.exponential("3 seconds") },
          },
          resolvePrTitle(policy, { branch: result.branch, proposedTitle }),
        );

      let titleCheck = yield* checkTitle("check-pr-title", result.prTitle || latestSnapshot.issue.title);

      if (titleCheck.outcome === "done" && titleCheck.value.title === null) {
        const retitled = yield* withCodingSlot(
          policy.id,
          runAgentWithFallback({
            name: "implement-retitle",
            tier,
            seed: `${policy.repo}#${issue.number}:implement-retitle`,
            thread,
            threadProvider,
            brief: buildPrTitleBrief(titleCheck.value.rejection),
            returns: PrTitleReplySchema,
            timeout: "15 minutes",
          }),
        );
        if (retitled.outcome === "done") {
          thread = retitled.thread;
          titleCheck = yield* checkTitle("check-corrected-pr-title", retitled.value.prTitle);
        }
        // The agent had the worktree again, so guard whatever the branch holds now.
        const recheck = yield* step(
          "pre-publish-guards-after-retitle",
          { returns: PrePublishSchema },
          checkPrePublishGuards(policy, result.branch),
        );
        if (!recheck.ok) {
          yield* blockPublish("report-guard-failure", recheck.reason, "pre-publish-guard-failed");
          return yield* stop(`pre-publish guard failed: ${recheck.reason}`);
        }
      }
      if (titleCheck.outcome === "failed" || titleCheck.value.title === null) {
        const reason =
          titleCheck.outcome === "failed"
            ? `could not lint the PR title: ${titleCheck.reason}`
            : `commitlint rejected the PR title:\n\n\`\`\`\n${titleCheck.value.rejection}\n\`\`\``;
        yield* blockPublish("report-title-failure", reason, "pr-title-failed");
        return yield* stop(`no lint-passing PR title for ${result.branch}`);
      }
      const prTitle = titleCheck.value.title;

      const prBody = buildImplementPrBody(policy, {
        issueNumber: issue.number,
        summary: result.summary,
        runNotes: result.runNotes,
      });
      const pr = yield* step(
        "push-and-open-pr",
        {
          returns: Schema.Struct({
            number: Schema.Number,
            url: Schema.String,
            headSha: Schema.String,
          }),
          retry: { times: 2, schedule: Schedule.exponential("3 seconds") },
        },
        pushAndCreatePr(policy, {
          branch: result.branch,
          title: prTitle,
          body: prBody,
        }),
      );

      if (version >= 6 && clarifyDecision) {
        yield* step(
          "save-operator-decision-clarify-implement",
          { returns: Schema.Void },
          appendOperatorDecision(policy.id, pr.number, clarifyDecision),
        );
      }

      if (result.followUps?.length || result.newIssues?.length) {
        yield* step(
          "save-follow-ups",
          { returns: Schema.Void },
          saveFollowUps(policy, pr.number, "implement", result),
        );
      }

      // Give the new head's workflow runs time to register, so the lifecycle's checks wait never
      // sees an empty check list on a PR whose CI has not started yet.
      yield* step(
        "await-pr-checks-registration",
        { returns: Schema.Void },
        waitForChecksRegistration(),
      );

      yield* step(
        "record-implement-note",
        { returns: Schema.Void },
        Effect.gen(function* () {
          yield* editIssueLabels(policy.repo, issue.number, {
            remove: [WORKFLOW_LABELS.agentWorking, WORKFLOW_LABELS.agentWaiting],
          });
          yield* releaseWorkingClaim(policy.repo, issue.number, run.id);
          yield* recordRunNote(policy.id, {
            runId: run.id,
            repo: policy.repo,
            stage: "implement",
            targetRef: `#${issue.number} -> PR #${pr.number}`,
            outcome: "pr-opened",
            notes: result.runNotes || result.summary.slice(0, 400),
            fixRounds: 0,
          });
        }),
      );

      // Immediately hand off to pr-lifecycle carrying the worktree thread for zero-cold-start fixes.
      if (registry.prLifecycle) {
        const prWorkflow = registry.prLifecycle;
        yield* step(
          "start-pr-lifecycle",
          { returns: Schema.Void },
          Effect.gen(function* () {
            yield* start(
              prWorkflow,
              {
                repo: policy.repo,
                prNumber: pr.number,
                headSha: pr.headSha,
                implementThreadId: thread.threadId,
                ...(threadProvider !== undefined ? { implementProvider: threadProvider } : {}),
                reason: "implement",
              },
              {
                key: `pr/${policy.repo}#${pr.number}/${pr.headSha}`,
                subject: pr.url,
              },
            );
          }),
        );
      }

      return { issueNumber: issue.number, prNumber: pr.number, prUrl: pr.url };
    }),
  );
}
