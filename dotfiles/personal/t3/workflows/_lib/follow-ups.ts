/**
 * What an agent working on one PR found for work outside it. Follow-ups wait in the workflow store
 * until the PR merges. New issues are filed once a trusted or Renovate review verifies them, at once
 * when a CI fix asks for a rerun or for the owner (`fileNewIssuesAtOnce`), or on merge if no review runs:
 * - Follow-ups: facts another open ticket needs. They become one handoff comment on each ticket,
 *   where the next brief for that ticket picks them up (see `formatIssueCommentSections`).
 * - New issues: existing defects no ticket covers. Each becomes one `needs-triage` issue. A review
 *   drops one that another open issue has come to cover since it was reported, or that the PR or
 *   `origin/<base>` has since fixed (or that the PR itself caused), and rewrites the body of one
 *   fixed in part. For one already filed, the fix becomes a follow-up on its issue instead.
 */
import { isTrustedOperator, type RepoPolicy, WORKFLOW_LABELS } from "./config.ts";
import {
  commentOnIssue,
  createIssue,
  extractWorkflowPrIssueNumbers,
  findTicketWithSameTitle,
  type GhPrSummary,
  normalizeTicketTitle,
  tryListIssueComments,
  tryListNewestIssuesViaRest,
  tryViewIssue,
  tryViewPr,
} from "./github.ts";

export interface FollowUp {
  readonly issueNumber: number;
  readonly note: string;
}

export interface NewIssue {
  readonly title: string;
  readonly body: string;
}

/** A recorded new issue that the open issue `issueNumber` covers. */
export interface CoveredNewIssue {
  readonly title: string;
  readonly issueNumber: number;
}

/** A recorded new issue the PR or `origin/<base>` has since fixed: in part with a `body`, which replaces the recorded one. */
export interface RevisedNewIssue {
  readonly title: string;
  readonly body?: string;
}

/** The optional output fields of a stage that works on a PR. */
export interface OutOfScopeFindings {
  readonly followUps?: ReadonlyArray<FollowUp>;
  readonly newIssues?: ReadonlyArray<NewIssue>;
  /** Only reviews return these two. */
  readonly coveredNewIssues?: ReadonlyArray<CoveredNewIssue>;
  readonly revisedNewIssues?: ReadonlyArray<RevisedNewIssue>;
}

export type FollowUpStage = "implement" | "fix" | "review";

type PendingNewIssue = NewIssue & {
  readonly stage: FollowUpStage;
  /**
   * The issue that already tracks this defect: one filed before the merge, or an open one with the same
   * title. Kept so that later stages don't report the defect again and the merge files nothing for it.
   */
  readonly filedAs?: number;
  /** Filed, and the latest review found all of it fixed. */
  readonly fixed?: boolean;
  /** Filed, and a review has since replaced `body`, because only part of the defect remains. */
  readonly rewritten?: boolean;
};

interface PendingFollowUps {
  readonly prNumber: number;
  readonly notes: ReadonlyArray<FollowUp & { readonly stage: FollowUpStage }>;
  /** Absent from entries saved before agents could report new issues. */
  readonly newIssues?: ReadonlyArray<PendingNewIssue>;
  /** Deliveries that left some ticket without its comment, or some new issue unfiled. */
  readonly failedDeliveries: number;
  /** The PR was closed unmerged. Kept, without polling GitHub, in case it is reopened. */
  readonly closed: boolean;
}

export const MAX_FOLLOW_UP_NOTE_CHARS = 1_500;
const MAX_HANDOFF_NOTES_CHARS = 6_000;
/** Per PR, counting every round of a stage together, except that a report filed at once counts alone. */
export const MAX_NEW_ISSUES_PER_STAGE = 2;
export const MAX_NEW_ISSUE_BODY_CHARS = 16_000;
/** GitHub rejects titles over 256 characters. */
const MAX_NEW_ISSUE_TITLE_CHARS = 200;
/**
 * One try per 3-minute dispatcher poll, so about half an hour. An unknown issue number looks the
 * same as a failed lookup, so retries must end.
 */
const MAX_FAILED_DELIVERIES = 10;

/** The optional `followUps` field of an agent's structured output. */
export function FollowUpsSchema() {
  return Schema.Array(Schema.Struct({ issueNumber: Schema.Number, note: Schema.String }));
}

/** The optional `newIssues` field of an agent's structured output. */
export function NewIssuesSchema() {
  return Schema.Array(Schema.Struct({ title: Schema.String, body: Schema.String }));
}

/** The optional `coveredNewIssues` field of a review's structured output. */
export function CoveredNewIssuesSchema() {
  return Schema.Array(Schema.Struct({ title: Schema.String, issueNumber: Schema.Number }));
}

/** The optional `revisedNewIssues` field of a review's structured output. */
export function RevisedNewIssuesSchema() {
  return Schema.Array(Schema.Struct({ title: Schema.String, body: Schema.optional(Schema.String) }));
}

function PendingFollowUpsSchema() {
  const stage = Schema.Literals(["implement", "fix", "review"]);
  return Schema.Struct({
    prNumber: Schema.Number,
    notes: Schema.Array(
      Schema.Struct({
        issueNumber: Schema.Number,
        note: Schema.String,
        stage,
      }),
    ),
    newIssues: Schema.optional(
      Schema.Array(
        Schema.Struct({
          title: Schema.String,
          body: Schema.String,
          stage,
          // Absent from entries saved before anything was filed ahead of the merge.
          filedAs: Schema.optional(Schema.Number),
          fixed: Schema.optional(Schema.Boolean),
          rewritten: Schema.optional(Schema.Boolean),
        }),
      ),
    ),
    failedDeliveries: Schema.Number,
    closed: Schema.Boolean,
  });
}

/** The new issues in a PR's saved entry, if it has one. */
const recordedIn = (saved: T3WorkflowTypes.Option<PendingFollowUps>): ReadonlyArray<PendingNewIssue> =>
  Option.isSome(saved) ? (saved.value.newIssues ?? []) : [];

const pendingPrefix = (policy: RepoPolicy) => `pr-follow-ups/${policy.id}/`;
const pendingEntry = (policy: RepoPolicy, prNumber: number) =>
  T3.store.entry(`${pendingPrefix(policy)}${prNumber}`, PendingFollowUpsSchema());

const isUnfiled = (newIssue: PendingNewIssue) => newIssue.filedAs === undefined;

/** The pending notes, and one for each filed defect a review found fixed: its issue does not know yet. */
function notesOf({ notes, newIssues = [] }: PendingFollowUps): PendingFollowUps["notes"] {
  const lead = "A review of the PR checked this defect again. The PR or its base branch has already fixed";
  return [
    ...notes,
    ...newIssues.flatMap(({ filedAs, fixed, rewritten, body }) =>
      filedAs === undefined || !(fixed || rewritten)
        ? []
        : [
            {
              issueNumber: filedAs,
              note: fixed ? `${lead} all of it.` : `${lead} part of it. What remains:\n\n${body}`,
              stage: "review" as const,
            },
          ],
    ),
  ];
}

const ticketsOf = (notes: PendingFollowUps["notes"]) => [...new Set(notes.map((n) => n.issueNumber))];

/** First line of a handoff comment. Also the marker that keeps one PR from commenting twice. */
const handoffHeading = (prNumber: number) => `### Handoff from PR #${prNumber}`;

/** First line of triage's comment on a covering issue. Also the marker that keeps it from being posted twice. */
export const duplicateReportHeading = (duplicate: number) => `### Duplicate report from #${duplicate}`;

const firstLine = (body: string) => body.trim().split(/\r?\n/, 1)[0]!.trim();

/** Whether the workflow wrote this comment as background for another ticket: a handoff or a duplicate report. */
export function isHandoffComment(body: string): boolean {
  return /^### (Handoff from PR|Duplicate report from) #\d+$/.test(firstLine(body));
}

const cleanTitle = (title: string) => title.replace(/\s+/g, " ").trim().slice(0, MAX_NEW_ISSUE_TITLE_CHARS);

type FenceContainer =
  | { readonly kind: "blockquote"; readonly prefix: string }
  | { readonly kind: "list"; readonly marker: string; readonly width: number; readonly prefix: string };

type EndFenceState =
  | { readonly kind: "open"; readonly closingFence: string }
  | { readonly kind: "closedOnLastLine" }
  | { readonly kind: "none" };

const isThematicBreak = (line: string) => /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(line);

function consumeIndent(
  line: string,
  startCol: number,
  targetWidth: number,
): { readonly rest: string; readonly col: number } | null {
  let idx = 0;
  let col = startCol;
  while (idx < line.length && col - startCol < targetWidth) {
    const ch = line[idx];
    if (ch === " ") {
      col += 1;
      idx += 1;
    } else if (ch === "\t") {
      const nextCol = col + (4 - (col % 4));
      if (nextCol - startCol > targetWidth) {
        return { rest: " ".repeat(nextCol - startCol - targetWidth) + line.slice(idx + 1), col: startCol + targetWidth };
      }
      col = nextCol;
      idx += 1;
    } else {
      return null;
    }
  }
  return col - startCol >= targetWidth ? { rest: line.slice(idx), col } : null;
}

function matchBlockquote(line: string, startCol: number): { readonly rest: string; readonly col: number } | null {
  let idx = 0;
  let col = startCol;
  while (idx < line.length && line[idx] === " " && col - startCol < 3) {
    idx += 1;
    col += 1;
  }
  if (line[idx] !== ">") return null;
  idx += 1;
  col += 1;
  if (line[idx] === " ") {
    idx += 1;
    col += 1;
  } else if (line[idx] === "\t") {
    const nextCol = col + (4 - (col % 4));
    return { rest: " ".repeat(nextCol - col - 1) + line.slice(idx + 1), col: col + 1 };
  }
  return { rest: line.slice(idx), col };
}

function matchListOpener(
  line: string,
  startCol: number,
): { readonly marker: string; readonly width: number; readonly rest: string; readonly col: number; readonly canInterrupt: boolean } | null {
  if (isThematicBreak(line)) return null;
  const match = /^( {0,3})([-+*]|\d{1,9}[.)])([\s\S]*)$/.exec(line);
  if (!match) return null;
  const leadingSpaces = match[1]!.length;
  const rawMarker = match[2]!;
  const afterMarker = match[3]!;
  if (afterMarker.length > 0 && afterMarker[0] !== " " && afterMarker[0] !== "\t") return null;
  const markerEndCol = startCol + leadingSpaces + rawMarker.length;
  let idx = 0;
  let col = markerEndCol;
  while (idx < afterMarker.length && (afterMarker[idx] === " " || afterMarker[idx] === "\t")) {
    col += afterMarker[idx] === " " ? 1 : 4 - (col % 4);
    idx += 1;
  }
  const empty = idx === afterMarker.length;
  const postSpaces = col - markerEndCol;
  // Per CommonMark §5.2, blank content or 5+ columns after the marker yields width = marker + 1.
  const width = leadingSpaces + rawMarker.length + (empty || postSpaces >= 5 ? 1 : Math.max(postSpaces, 1));
  const rest = empty || postSpaces >= 5
    ? " ".repeat(Math.max(0, postSpaces - 1)) + afterMarker.slice(idx)
    : afterMarker.slice(idx);
  const marker = rawMarker.at(-1)!;
  const isBullet = marker === "-" || marker === "+" || marker === "*";
  return { marker, width, rest, col: startCol + width, canInterrupt: !empty && (isBullet || /^0*1[.)]$/.test(rawMarker)) };
}

/**
 * CommonMark §4.5 fenced code block state at the end of `text`, tracking enclosing blockquotes and
 * list items (§5.1–§5.2) so closing fences carry the container prefix that keeps them inside.
 * Pass `firstLineHasText` when the caller prepends prose before line 0 (e.g. a handoff bullet).
 */
function endFenceState(text: string, firstLineHasText = false): EndFenceState {
  const containers: FenceContainer[] = [];
  let open: { readonly char: "`" | "~"; readonly length: number; readonly depth: number } | null = null;
  let closedOnLastLine = false;
  let inParagraph = false;
  const lines = text.split(/\r?\n|\r/);
  for (let i = 0; i < lines.length; i++) {
    closedOnLastLine = false;
    if (i === 0 && firstLineHasText) {
      inParagraph = true;
      continue;
    }
    let rest = lines[i]!;
    let col = 0;
    let matched = 0;
    for (; matched < containers.length; matched++) {
      const container = containers[matched]!;
      if (container.kind === "blockquote") {
        const bq = matchBlockquote(rest, col);
        if (!bq) break;
        rest = bq.rest;
        col = bq.col;
      } else {
        const indented = consumeIndent(rest, col, container.width);
        if (indented) {
          rest = indented.rest;
          col = indented.col;
        } else if (/^[ \t]*$/.test(rest)) {
          rest = "";
        } else {
          break;
        }
      }
    }
    const popped = containers.splice(matched);
    // A fenced code block cannot lazily continue past a closed container.
    if (open !== null && open.depth > matched) open = null;

    if (open !== null) {
      const match = /^ {0,3}(`+|~+)[ \t]*$/.exec(rest);
      if (!match) continue;
      const fence = match[1]!;
      if (fence[0] === open.char && fence.length >= open.length) {
        open = null;
        closedOnLastLine = true;
        inParagraph = false;
      }
      continue;
    }

    let siblingMarker = popped[0]?.kind === "list" ? popped[0].marker : undefined;
    while (true) {
      const bq = matchBlockquote(rest, col);
      if (bq) {
        containers.push({ kind: "blockquote", prefix: "> " });
        rest = bq.rest;
        col = bq.col;
        siblingMarker = undefined;
        inParagraph = false;
        continue;
      }
      const list = matchListOpener(rest, col);
      if (list && (!inParagraph || list.canInterrupt || siblingMarker === list.marker)) {
        containers.push({ kind: "list", marker: list.marker, width: list.width, prefix: " ".repeat(list.width) });
        rest = list.rest;
        col = list.col;
        siblingMarker = undefined;
        inParagraph = false;
        continue;
      }
      break;
    }

    const opener = /^ {0,3}(`{3,}|~{3,})([\s\S]*)$/.exec(rest);
    if (opener) {
      const fence = opener[1]!;
      const info = opener[2]!;
      const char = fence[0] as "`" | "~";
      // Per CommonMark, backtick info strings cannot contain backticks.
      if (!(char === "`" && info.includes("`"))) {
        open = { char, length: fence.length, depth: containers.length };
        inParagraph = false;
        continue;
      }
    }
    inParagraph = !/^[ \t]*$/.test(rest) && !/^ {0,3}#{1,6}(?:[ \t]|$)/.test(rest) && !isThematicBreak(rest);
  }
  if (open !== null) {
    const containerPrefix = containers.slice(0, open.depth).map((c) => c.prefix).join("");
    return { kind: "open", closingFence: `${containerPrefix}${open.char.repeat(open.length)}` };
  }
  return closedOnLastLine ? { kind: "closedOnLastLine" } : { kind: "none" };
}

const truncate = (
  text: string,
  maxChars: number,
  { firstLineHasText = false }: { readonly firstLineHasText?: boolean } = {},
) => {
  if (text.length <= maxChars) return text;
  const prefix = text.slice(0, maxChars);
  const state = endFenceState(prefix, firstLineHasText);
  if (state.kind === "open") {
    const newline = prefix.endsWith("\n") || prefix.endsWith("\r") ? "" : "\n";
    return `${prefix}${newline}${state.closingFence}\n...[truncated]`;
  }
  return state.kind === "closedOnLastLine" ? `${prefix}\n...[truncated]` : `${prefix} ...[truncated]`;
};

function formatHandoffComment(prNumber: number, notes: PendingFollowUps["notes"]): string {
  const lines: string[] = [];
  let usedChars = 0;
  for (const { stage, note } of notes) {
    const bounded = truncate(note.replace(/\r\n|\r/g, "\n"), MAX_FOLLOW_UP_NOTE_CHARS, { firstLineHasText: true });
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

const hasLine = (body: string, line: string) => body.split(/\r?\n/).some((l) => l.trim() === line);

/**
 * Last line of a filed issue; other lines, such as planned files, can follow later. A repeated delivery
 * finds the issue by it even after triage renamed, relabeled, or closed the issue.
 */
const newIssueMarker = (prNumber: number, title: string) =>
  `<!-- filed-from-pr: ${prNumber} ${normalizeTicketTitle(title)} -->`;

/** Whether `fileNewIssues` wrote this body. Lines such as planned files can follow the marker. */
export const isFiledFromPr = (body: string): boolean => /^<!-- filed-from-pr: \d+ .*-->\s*$/m.test(body);

function formatNewIssueBody(prNumber: number, { title, body, stage }: PendingNewIssue): string {
  return `${truncate(body, MAX_NEW_ISSUE_BODY_CHARS)}

---
_Reported by the ${stage} agent that worked on PR #${prNumber}, as a defect outside that PR's scope. Reproduce it against the current code before acting on it._
${newIssueMarker(prNumber, title)}`;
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
      if (pending.closed || !ticketsOf(notesOf(pending)).includes(issueNumber)) continue;
      const pr = yield* tryViewPr(policy.repo, pending.prNumber);
      // A PR that cannot be read may have merged.
      if (!pr) return true;
      // A PR never comments on the tickets it closes itself.
      if (pr.state === "MERGED" && !extractWorkflowPrIssueNumbers(policy, pr).includes(issueNumber)) return true;
    }
    return false;
  });
}

/** `gh issue view` also resolves PR numbers and follows issues transferred to another repo. */
export const isOpenIssueIn = (policy: RepoPolicy, issue: { readonly url: string; readonly state: string }) =>
  issue.state === "OPEN" && issue.url.toLowerCase().includes(`/${policy.repo.toLowerCase()}/issues/`);

/**
 * The recorded new issues that an open issue in this repo covers. One whose covering issue cannot be
 * read stays recorded, so a wrong number cannot lose a defect.
 */
function findCoveredNewIssues(
  policy: RepoPolicy,
  recorded: ReadonlyArray<PendingNewIssue>,
  covered: ReadonlyArray<CoveredNewIssue>,
): T3WorkflowTypes.Effect<ReadonlyArray<PendingNewIssue>> {
  return Effect.gen(function* () {
    const matched: PendingNewIssue[] = [];
    for (const { title, issueNumber } of covered) {
      const defect = findTicketWithSameTitle(title, recorded);
      if (!defect || !Number.isInteger(issueNumber) || issueNumber <= 0) continue;
      const issue = yield* tryViewIssue(policy.repo, issueNumber);
      if (issue && isOpenIssueIn(policy, issue)) matched.push(defect);
    }
    return matched;
  });
}

/**
 * The recorded new issues with a review's revisions: one returned without a `body` is left out, and
 * a `body` replaces the recorded one. The title stays, because `newIssueMarker` and the duplicate
 * checks find the defect by it. A blank `body` changes nothing, so it cannot lose a defect. One already
 * filed is always kept, marked with what its issue should be told.
 */
function reviseNewIssues(
  recorded: ReadonlyArray<PendingNewIssue>,
  revised: ReadonlyArray<RevisedNewIssue>,
): { readonly kept: PendingNewIssue[]; readonly fixed: ReadonlyArray<PendingNewIssue> } {
  const kept = [...recorded];
  const fixed: PendingNewIssue[] = [];
  for (const { title, body: rawBody } of revised) {
    const defect = findTicketWithSameTitle(title, kept);
    const body = rawBody?.trim();
    if (!defect || body === "") continue;
    const index = kept.indexOf(defect);
    if (body !== undefined) kept[index] = { ...defect, body, ...(isUnfiled(defect) ? {} : { rewritten: true }) };
    else if (isUnfiled(defect)) fixed.push(...kept.splice(index, 1));
    else kept[index] = { ...defect, fixed: true };
  }
  return { kept, fixed };
}

/**
 * Adds what an agent reported to what waits for this PR to merge, and drops or rewrites the recorded
 * new issues it found covered or fixed. With `atOnce`, for `fileNewIssuesAtOnce`, the limit on new issues
 * counts this report alone: what earlier stages found must not hold back a flake that blocks the PR.
 * Must be called inside a `step`.
 */
export function saveFollowUps(
  policy: RepoPolicy,
  prNumber: number,
  stage: FollowUpStage,
  found: OutOfScopeFindings,
  { atOnce = false }: { readonly atOnce?: boolean } = {},
): T3WorkflowTypes.Effect<void> {
  return Effect.gen(function* () {
    // `pushAndCreatePr` yields 0 when it cannot read the new PR's number.
    if (prNumber <= 0) return;
    const entry = pendingEntry(policy, prNumber);
    const saved = yield* entry.get;
    const notes = Option.isSome(saved) ? [...saved.value.notes] : [];
    for (const { issueNumber, note: rawNote } of found.followUps ?? []) {
      const note = rawNote.trim();
      if (!Number.isInteger(issueNumber) || issueNumber <= 0 || !note) continue;
      // A retried step, or a later review, can report the same note again.
      if (notes.some((n) => n.issueNumber === issueNumber && n.note === note)) continue;
      notes.push({ issueNumber, note, stage });
    }
    const recorded = recordedIn(saved);
    // The issue filed for a defect covers it too, and triage closes that one if it is a duplicate.
    const covered = yield* findCoveredNewIssues(policy, recorded.filter(isUnfiled), found.coveredNewIssues ?? []);
    const { kept: newIssues, fixed } = reviseNewIssues(
      recorded
        .filter((i) => !covered.includes(i))
        // A review returns every defect that is fixed, so one it leaves out is back.
        .map((i) => (stage === "review" && i.fixed ? { ...i, fixed: false } : i)),
      found.revisedNewIssues ?? [],
    );
    const dropped = [...covered, ...fixed];
    let accepted = 0;
    for (const { title: rawTitle, body: rawBody } of found.newIssues ?? []) {
      const title = cleanTitle(rawTitle);
      const body = rawBody.trim();
      if (!normalizeTicketTitle(title) || !body) continue;
      if (atOnce && accepted++ >= MAX_NEW_ISSUES_PER_STAGE) break;
      // Another stage, or a retried step, can report the same defect again.
      if (findTicketWithSameTitle(title, [...dropped, ...newIssues])) continue;
      if (!atOnce && newIssues.filter((i) => i.stage === stage).length >= MAX_NEW_ISSUES_PER_STAGE) break;
      newIssues.push({ title, body, stage });
    }
    if (notes.length === 0 && newIssues.length === 0) {
      if (dropped.length > 0) yield* entry.delete;
      return;
    }
    yield* entry.set({ prNumber, notes, newIssues, failedDeliveries: 0, closed: false });
  });
}

/**
 * Titles of the new issues recorded for this PR, filed or not, for the briefs of its later stages: two
 * agents rarely word one defect the same way. Must be called inside a `step`.
 */
export function listRecordedNewIssues(
  policy: RepoPolicy,
  prNumber: number,
): T3WorkflowTypes.Effect<ReadonlyArray<string>> {
  return Effect.gen(function* () {
    return recordedIn(yield* pendingEntry(policy, prNumber).get).map((i) => i.title);
  });
}

/**
 * The recorded new issues with their bodies, as one document for a review to check them against the
 * PR head and `origin/<base>`, or `null` when none are recorded. Must be called inside a `step`.
 */
export function formatRecordedNewIssues(
  policy: RepoPolicy,
  prNumber: number,
): T3WorkflowTypes.Effect<string | null> {
  return Effect.gen(function* () {
    const recorded = recordedIn(yield* pendingEntry(policy, prNumber).get);
    if (recorded.length === 0) return null;
    const sections = recorded.map(
      ({ title, body, filedAs }) =>
        `## ${title}\n\n${filedAs === undefined ? "" : `_Already filed as #${filedAs}._\n\n`}${truncate(body, MAX_NEW_ISSUE_BODY_CHARS)}`,
    );
    return `# Defects recorded for PR #${prNumber}\n\n${sections.join("\n\n")}\n`;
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
    if (!isOpenIssueIn(policy, issue)) return true;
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
 * Files a PR's new issues and yields them all, with `filedAs` on each one an issue now tracks. Creates
 * none for one this PR already filed, or whose title an open issue already has. After a creation that
 * failed, or whose step was not journaled, the issue may exist, so every call looks before it creates.
 * Leaves the ones that are not `due` alone.
 */
function fileNewIssues(
  policy: RepoPolicy,
  prNumber: number,
  newIssues: ReadonlyArray<PendingNewIssue>,
  due: (newIssue: PendingNewIssue) => boolean = () => true,
): T3WorkflowTypes.Effect<ReadonlyArray<PendingNewIssue>> {
  return Effect.gen(function* () {
    const mustFile = (newIssue: PendingNewIssue) => isUnfiled(newIssue) && due(newIssue);
    if (!newIssues.some(mustFile)) return newIssues;
    const existing = yield* tryListNewestIssuesViaRest(policy.repo);
    if (!existing) return newIssues;
    const openIssues = existing.filter((i) => i.isOpen);
    const results: PendingNewIssue[] = [];
    for (const newIssue of newIssues) {
      if (!mustFile(newIssue)) {
        results.push(newIssue);
        continue;
      }
      const marker = newIssueMarker(prNumber, newIssue.title);
      const tracking =
        existing.find((i) => isTrustedOperator(i.author, policy) && hasLine(i.body, marker)) ??
        findTicketWithSameTitle(newIssue.title, openIssues);
      if (tracking) {
        results.push({ ...newIssue, filedAs: tracking.number });
        continue;
      }
      const created = yield* createIssue(
        policy.repo,
        {
          title: newIssue.title,
          body: formatNewIssueBody(prNumber, newIssue),
          labels: [WORKFLOW_LABELS.needsTriage],
        },
        { bestEffort: true },
      );
      results.push(created.number > 0 ? { ...newIssue, filedAs: created.number } : newIssue);
    }
    return results;
  });
}

/**
 * Files unfiled new issues recorded for a PR without waiting for the merge: after a review verifies
 * them, or at once when a CI fix asks for a rerun or for the owner. Pass `reported` to file only the
 * entries it names; omit it to file every unfiled entry remaining in the store. One that cannot be
 * filed stays unfiled to be retried on a later review or at merge. Call it after `saveFollowUps`,
 * inside a `step`.
 */
export function fileNewIssuesAtOnce(
  policy: RepoPolicy,
  prNumber: number,
  reported?: ReadonlyArray<NewIssue>,
): T3WorkflowTypes.Effect<void> {
  return Effect.gen(function* () {
    const entry = pendingEntry(policy, prNumber);
    const saved = yield* entry.get;
    if (Option.isNone(saved)) return;
    const titles = reported?.map((i) => ({ title: cleanTitle(i.title) }));
    const due = titles
      ? (i: PendingNewIssue) => findTicketWithSameTitle(i.title, titles) !== undefined
      : () => true;
    const current = recordedIn(saved);
    const newIssues = yield* fileNewIssues(policy, prNumber, current, due);
    if (newIssues.every((item, i) => item === current[i])) return;
    yield* entry.set({ ...saved.value, newIssues });
  });
}

/**
 * Files a merged PR's new issues and posts its follow-ups, one comment per open ticket in this repo
 * that the PR does not itself close. Never fails on one it cannot deliver: that one stays pending for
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
    const ownIssues = extractWorkflowPrIssueNumbers(policy, pr);
    const allNotes = notesOf(pending);
    const tickets = ticketsOf(allNotes).filter((issueNumber) => !ownIssues.includes(issueNumber));

    const undelivered: PendingFollowUps["notes"][number][] = [];
    for (const issueNumber of tickets) {
      const notes = allNotes.filter((n) => n.issueNumber === issueNumber);
      if (!(yield* deliverToTicket(policy, pr.number, issueNumber, notes))) undelivered.push(...notes);
    }
    const unfiled = (yield* fileNewIssues(policy, pr.number, pending.newIssues ?? [])).filter(isUnfiled);
    const failedDeliveries = pending.failedDeliveries + 1;
    if (undelivered.length + unfiled.length === 0 || failedDeliveries >= MAX_FAILED_DELIVERIES) {
      yield* entry.delete;
      return [];
    }
    yield* entry.set({
      ...pending,
      notes: undelivered,
      newIssues: unfiled,
      failedDeliveries,
      closed: false,
    });
    return ticketsOf(undelivered);
  });
}

/**
 * Delivers what PRs that merged without their lifecycle run delivering it still owe: merged by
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
      // An executing run delivers these itself, so read its status afresh rather than rely on the
      // dispatcher's earlier (and capped) listing: two runs could both miss what the other posted.
      const prRuns = yield* T3.runs({
        workflow: prLifecycle,
        keyPrefix: `pr/${policy.repo}#${prNumber}/`,
        limit: 20,
      });
      const pr = prRuns.some((run) => run.status === "running")
        ? null
        : yield* tryViewPr(policy.repo, prNumber);
      if (!pr) undelivered.push(...ticketsOf(notesOf(pending)));
      if (pr?.state === "MERGED") undelivered.push(...(yield* deliverFollowUps(policy, pr)));
      if (pr?.state === "CLOSED") yield* pendingEntry(policy, prNumber).set({ ...pending, closed: true });
    }
    return undelivered;
  });
}
