/**
 * Follow-ups: facts an agent working on one PR found that another open ticket needs. They wait in
 * the workflow store until the PR merges, then become one handoff comment on each ticket, where the
 * next brief for that ticket picks them up (see `formatIssueCommentSections`).
 */
import { isTrustedOperator, type RepoPolicy } from "./config.ts";
import {
  commentOnIssue,
  extractWorkflowPrIssueNumbers,
  type GhPrSummary,
  tryListIssueComments,
  tryViewIssue,
  tryViewPr,
} from "./github.ts";

export interface FollowUp {
  readonly issueNumber: number;
  readonly note: string;
}

export type FollowUpStage = "implement" | "fix" | "review";

interface PendingFollowUps {
  readonly prNumber: number;
  readonly notes: ReadonlyArray<FollowUp & { readonly stage: FollowUpStage }>;
  /** Deliveries that left some ticket without its comment. */
  readonly failedDeliveries: number;
  /** The PR was closed unmerged. Kept, without polling GitHub, in case it is reopened. */
  readonly closed: boolean;
}

export const MAX_FOLLOW_UP_NOTE_CHARS = 1_500;
const MAX_HANDOFF_NOTES_CHARS = 6_000;
/**
 * One try per 3-minute dispatcher poll, so about half an hour. An unknown issue number looks the
 * same as a failed lookup, so retries must end.
 */
const MAX_FAILED_DELIVERIES = 10;

/** The optional `followUps` field of an agent's structured output. */
export function FollowUpsSchema() {
  return Schema.Array(Schema.Struct({ issueNumber: Schema.Number, note: Schema.String }));
}

function PendingFollowUpsSchema() {
  return Schema.Struct({
    prNumber: Schema.Number,
    notes: Schema.Array(
      Schema.Struct({
        issueNumber: Schema.Number,
        note: Schema.String,
        stage: Schema.Literals(["implement", "fix", "review"]),
      }),
    ),
    failedDeliveries: Schema.Number,
    closed: Schema.Boolean,
  });
}

const pendingPrefix = (policy: RepoPolicy) => `pr-follow-ups/${policy.id}/`;
const pendingEntry = (policy: RepoPolicy, prNumber: number) =>
  T3.store.entry(`${pendingPrefix(policy)}${prNumber}`, PendingFollowUpsSchema());

const ticketsOf = (notes: PendingFollowUps["notes"]) => [...new Set(notes.map((n) => n.issueNumber))];

/** First line of a handoff comment. Also the marker that keeps one PR from commenting twice. */
const handoffHeading = (prNumber: number) => `### Handoff from PR #${prNumber}`;

const firstLine = (body: string) => body.trim().split(/\r?\n/, 1)[0]!.trim();

export function isHandoffComment(body: string): boolean {
  return /^### Handoff from PR #\d+$/.test(firstLine(body));
}

function formatHandoffComment(prNumber: number, notes: PendingFollowUps["notes"]): string {
  const lines: string[] = [];
  let usedChars = 0;
  for (const { stage, note } of notes) {
    const bounded =
      note.length > MAX_FOLLOW_UP_NOTE_CHARS
        ? `${note.slice(0, MAX_FOLLOW_UP_NOTE_CHARS)} ...[truncated]`
        : note;
    if (usedChars + bounded.length > MAX_HANDOFF_NOTES_CHARS) {
      lines.push(`- _(${notes.length - lines.length} more note(s) left out to keep this comment short.)_`);
      break;
    }
    usedChars += bounded.length;
    lines.push(`- **${stage}:** ${bounded.replaceAll("\n", "\n  ")}`);
  }
  return `${handoffHeading(prNumber)}

_Written by the agents that worked on PR #${prNumber}, for whoever picks up this ticket. This is background to verify against the current code, not an acceptance criterion or an owner decision._

${lines.join("\n")}`;
}

/**
 * Whether a merged PR still owes this ticket its comment, so nothing may start the ticket yet. Posts
 * nothing: the dispatcher delivers. Call it inside a `step`, after reading the ticket's blockers: a
 * PR that merges after this check had not unblocked the ticket when they were read.
 */
export function isAwaitingFollowUps(
  policy: RepoPolicy,
  issueNumber: number,
): T3WorkflowTypes.Effect<boolean> {
  return Effect.gen(function* () {
    const waiting = yield* T3.store.entries(pendingPrefix(policy), PendingFollowUpsSchema());
    for (const { value: pending } of waiting) {
      if (pending.closed || !ticketsOf(pending.notes).includes(issueNumber)) continue;
      const pr = yield* tryViewPr(policy.repo, pending.prNumber);
      // A PR that cannot be read may have merged.
      if (!pr) return true;
      // A PR never comments on the tickets it closes itself.
      if (pr.state === "MERGED" && !extractWorkflowPrIssueNumbers(pr).includes(issueNumber)) return true;
    }
    return false;
  });
}

/** Adds an agent's follow-ups to the ones waiting for this PR to merge. Must be called inside a `step`. */
export function saveFollowUps(
  policy: RepoPolicy,
  prNumber: number,
  stage: FollowUpStage,
  followUps: ReadonlyArray<FollowUp>,
): T3WorkflowTypes.Effect<void> {
  return Effect.gen(function* () {
    // `pushAndCreatePr` yields 0 when it cannot read the new PR's number.
    if (prNumber <= 0) return;
    const entry = pendingEntry(policy, prNumber);
    const saved = yield* entry.get;
    const notes = Option.isSome(saved) ? [...saved.value.notes] : [];
    for (const { issueNumber, note: rawNote } of followUps) {
      const note = rawNote.trim();
      if (!Number.isInteger(issueNumber) || issueNumber <= 0 || !note) continue;
      // A retried step, or a later review, can report the same note again.
      if (notes.some((n) => n.issueNumber === issueNumber && n.note === note)) continue;
      notes.push({ issueNumber, note, stage });
    }
    if (notes.length === 0) return;
    yield* entry.set({ prNumber, notes, failedDeliveries: 0, closed: false });
  });
}

/** Whether this ticket is settled: it has the comment, or it must not get one. */
function deliverToTicket(
  policy: RepoPolicy,
  prNumber: number,
  issueNumber: number,
  notes: PendingFollowUps["notes"],
): T3WorkflowTypes.Effect<boolean> {
  return Effect.gen(function* () {
    const issue = yield* tryViewIssue(policy.repo, issueNumber);
    if (!issue) return false;
    // `gh issue view` also resolves PR numbers and follows issues transferred to another repo.
    const inRepo = issue.url.toLowerCase().includes(`/${policy.repo.toLowerCase()}/issues/`);
    if (issue.state !== "OPEN" || !inRepo) return true;
    const comments = yield* tryListIssueComments(policy.repo, issueNumber);
    if (!comments) return false;
    const alreadyPosted = comments.some(
      (c) => isTrustedOperator(c.author, policy) && firstLine(c.body) === handoffHeading(prNumber),
    );
    if (alreadyPosted) return true;
    return yield* commentOnIssue(policy.repo, issueNumber, formatHandoffComment(prNumber, notes), {
      bestEffort: true,
    });
  });
}

/**
 * Posts a merged PR's follow-ups, one comment per open ticket in this repo that the PR does not
 * itself close. Never fails on a ticket it cannot comment on: that one stays pending for
 * `deliverPendingFollowUps`. Yields the tickets still pending, which should not be started before
 * they have their comment. Must be called inside a `step`.
 */
export function deliverFollowUps(
  policy: RepoPolicy,
  pr: Pick<GhPrSummary, "number" | "body" | "headRefName">,
): T3WorkflowTypes.Effect<ReadonlyArray<number>> {
  return Effect.gen(function* () {
    const entry = pendingEntry(policy, pr.number);
    const saved = yield* entry.get;
    if (Option.isNone(saved)) return [];
    const pending = saved.value;
    const ownIssues = extractWorkflowPrIssueNumbers(pr);
    const tickets = ticketsOf(pending.notes).filter((issueNumber) => !ownIssues.includes(issueNumber));

    const undelivered: PendingFollowUps["notes"][number][] = [];
    for (const issueNumber of tickets) {
      const notes = pending.notes.filter((n) => n.issueNumber === issueNumber);
      if (!(yield* deliverToTicket(policy, pr.number, issueNumber, notes))) undelivered.push(...notes);
    }
    const failedDeliveries = pending.failedDeliveries + 1;
    if (undelivered.length === 0 || failedDeliveries >= MAX_FAILED_DELIVERIES) {
      yield* entry.delete;
      return [];
    }
    yield* entry.set({ ...pending, notes: undelivered, failedDeliveries, closed: false });
    return ticketsOf(undelivered);
  });
}

/**
 * Delivers the follow-ups of PRs that merged without their lifecycle run posting them: merged by
 * hand after the run stopped, or left over from a failed delivery. Yields the tickets whose comment
 * is still on its way, for the dispatcher to hold back. Must be called inside a `step`.
 */
export function deliverPendingFollowUps(
  policy: RepoPolicy,
  prLifecycle: T3WorkflowTypes.WorkflowDefinition<any, any>,
  openPrNumbers: ReadonlySet<number>,
): T3WorkflowTypes.Effect<ReadonlyArray<number>> {
  return Effect.gen(function* () {
    const undelivered: number[] = [];
    const waiting = yield* T3.store.entries(pendingPrefix(policy), PendingFollowUpsSchema());
    for (const { value: pending } of waiting) {
      const { prNumber } = pending;
      if (openPrNumbers.has(prNumber)) {
        if (pending.closed) yield* pendingEntry(policy, prNumber).set({ ...pending, closed: false });
        continue;
      }
      if (pending.closed) continue;
      // An executing run posts these itself, so read its status afresh rather than rely on the
      // dispatcher's earlier (and capped) listing: two posters could both miss the other's comment.
      const prRuns = yield* T3.runs({
        workflow: prLifecycle,
        keyPrefix: `pr/${policy.repo}#${prNumber}/`,
        limit: 20,
      });
      const pr = prRuns.some((run) => run.status === "running")
        ? null
        : yield* tryViewPr(policy.repo, prNumber);
      if (!pr) undelivered.push(...ticketsOf(pending.notes));
      if (pr?.state === "MERGED") undelivered.push(...(yield* deliverFollowUps(policy, pr)));
      if (pr?.state === "CLOSED") yield* pendingEntry(policy, prNumber).set({ ...pending, closed: true });
    }
    return undelivered;
  });
}
