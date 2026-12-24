/**
 * Holds a ticket while its planned files overlap with work in progress: the planned files of a ticket
 * whose `implement` run is active, or the files changed by an open PR from a trusted author or from
 * Renovate.
 *
 * Every path that starts `implement` asks `createStartCheck` first, so a held ticket costs no run.
 * `implement` asks again with `holdOverlappingRun`, which settles two paths starting overlapping
 * tickets at the same moment. A ticket with no planned files passes the first check; `implement`
 * estimates them (`stages/estimate-files.ts`) before it asks again.
 */
import {
  isRenovateBot,
  isTrustedOperator,
  isTrustedPrAuthor,
  parseIssueNumberFromRunKey,
  type RepoPolicy,
  WORKFLOW_LABELS,
} from "./config.ts";
import {
  createLabelIfMissing,
  extractWorkflowPrIssueNumbers,
  type GhPrSummary,
  listOpenPrs,
  prLinksIssue,
  tryCreateIssueComment,
  tryEditIssueComment,
  tryListIssueComments,
  tryListPrFiles,
  tryViewIssue,
} from "./github.ts";
import { extractPlannedFiles, findFileOverlap } from "./planned-files.ts";
import { WORKFLOW_COMMENT_PREFIXES } from "./prompts.ts";
import { isActiveStatus } from "./stages/shared.ts";

export interface StartCandidate {
  readonly number: number;
  readonly body: string;
  readonly labels: ReadonlyArray<string>;
}

/** Work in progress that holds a ticket. `files` is null when its files could not be read. */
interface Holder {
  readonly kind: "PR" | "ticket";
  readonly number: number;
  readonly files: ReadonlyArray<string> | null;
}

/** T3's maximum. Waiting and paused runs can be older than many finished ones. */
const RUN_LOOKUP_LIMIT = 500;
const MAX_FILES_SHOWN = 5;

const startedBefore = (a: T3WorkflowTypes.RunSummary, b: T3WorkflowTypes.RunSummary) =>
  a.startedAt === b.startedAt ? a.id < b.id : a.startedAt < b.startedAt;

/** Anyone can open a PR on a public repo, so a stranger's must not be able to delay a ticket. */
function canHoldTickets(pr: GhPrSummary, policy: RepoPolicy): boolean {
  return isTrustedPrAuthor(pr, policy) || (isRenovateBot(pr.author) && !pr.isCrossRepository);
}

/**
 * Finds what holds a ticket. One finder serves one pass over a repo's tickets: it reads each PR that
 * can hold and each running ticket once, and re-reads which runs are active for every ticket, so a
 * ticket started earlier in the pass counts.
 */
function createHolderFinder(policy: RepoPolicy) {
  const plannedByTicket = new Map<number, ReadonlyArray<string> | null>();
  let openPrs: ReadonlyArray<{
    readonly pr: GhPrSummary;
    readonly files: ReadonlyArray<string> | null;
  }> | null = null;

  /**
   * With `runId`, a run that started after that one counts only if it already went ahead, so of two
   * runs exactly one yields. Checks of one repo must then not run at the same time.
   */
  return (issue: StartCandidate, runId?: string): T3WorkflowTypes.Effect<ReadonlyArray<Holder>> =>
    Effect.gen(function* () {
      const planned = extractPlannedFiles(issue.body);
      if (planned.length === 0 || issue.labels.includes(WORKFLOW_LABELS.startAnyway)) return [];

      // Runs before PRs: a run that ends in between has its PR open by then.
      const runs = yield* T3.runs({
        workflow: "implement",
        keyPrefix: `implement/${policy.repo}#`,
        limit: RUN_LOOKUP_LIMIT,
      });
      const self = runs.find((run) => run.id === runId);
      for (const run of runs) {
        if (!isActiveStatus(run.status)) continue;
        const ticket = parseIssueNumberFromRunKey(run.key, "implement", policy.repo);
        if (ticket === null || ticket === issue.number || plannedByTicket.has(ticket)) continue;
        // A later run can go ahead while an earlier one still estimates its files.
        if (self && !startedBefore(run, self)) {
          const passed = yield* lastPassedRun(policy, ticket).get;
          if (Option.isNone(passed) || passed.value.runId !== run.id) continue;
        }
        const running = yield* tryViewIssue(policy.repo, ticket);
        // Closing a ticket does not end its run, which can stay paused or wait on the owner for days.
        const files = running?.state === "OPEN" ? extractPlannedFiles(running.body) : [];
        plannedByTicket.set(ticket, running && files);
      }
      if (!openPrs) {
        const loaded = [];
        for (const pr of yield* listOpenPrs(policy.repo, 100)) {
          if (!canHoldTickets(pr, policy)) continue;
          loaded.push({ pr, files: yield* tryListPrFiles(policy.repo, pr.number) });
        }
        openPrs = loaded;
      }

      const holders: Holder[] = [];
      const addIfOverlapping = (kind: Holder["kind"], number: number, files: Holder["files"]) => {
        const shared = files && findFileOverlap(planned, files, policy);
        if (shared === null || shared.length > 0) holders.push({ kind, number, files: shared });
      };
      for (const { pr, files } of openPrs) {
        if (!prLinksIssue(policy, pr, issue.number)) addIfOverlapping("PR", pr.number, files);
      }
      // A PR's real files replace its ticket's estimate. A fork's PR may name a ticket it has no part in.
      const ticketsWithPr = new Set(
        openPrs.flatMap(({ pr }) => (pr.isCrossRepository ? [] : extractWorkflowPrIssueNumbers(policy, pr))),
      );
      for (const [ticket, files] of plannedByTicket) {
        if (ticket !== issue.number && !ticketsWithPr.has(ticket)) addIfOverlapping("ticket", ticket, files);
      }
      return holders;
    });
}

/**
 * GitHub lists the newest issue first. Going through tickets in this order instead keeps newer ones
 * from taking the place of an older one that was held, over and over.
 */
export function oldestFirst<T extends { readonly number: number }>(
  issues: ReadonlyArray<T>,
): ReadonlyArray<T> {
  return [...issues].sort((a, b) => a.number - b.number);
}

/**
 * Whether to hold back each ticket of one pass, for the paths that start `implement`. Call it last,
 * right before the start, on a ticket that is otherwise ready: a held ticket gets a comment that says
 * what it waits for. Must be called inside a `step`.
 */
export function createStartCheck(
  policy: RepoPolicy,
): (issue: StartCandidate) => T3WorkflowTypes.Effect<boolean> {
  const findHolders = createHolderFinder(policy);
  return (issue) =>
    Effect.gen(function* () {
      const holders = yield* findHolders(issue);
      yield* showHolders(policy, issue.number, holders);
      return holders.length > 0;
    });
}

/**
 * Why this `implement` run must not go ahead, or null when it may. The dispatcher starts the ticket
 * again once nothing holds it (see `nextIssueRunKey`). Must be called inside a `step`.
 */
export function holdOverlappingRun(
  policy: RepoPolicy,
  issue: StartCandidate,
  runId: string,
): T3WorkflowTypes.Effect<string | null> {
  return Effect.gen(function* () {
    const holders = yield* createHolderFinder(policy)(issue, runId);
    if (holders.length === 0) {
      yield* lastPassedRun(policy, issue.number).set({ runId });
      yield* markStarted(policy, issue.number);
      return null;
    }
    yield* showHolders(policy, issue.number, holders);
    const names = holders.map((h) => `${h.kind} #${h.number}${h.files ? "" : " (files could not be read)"}`);
    return `issue #${issue.number} is held by file overlap with ${names.join(", ")}`;
  });
}

/** The ticket's last `implement` run that `holdOverlappingRun` let go ahead. */
function lastPassedRun(policy: RepoPolicy, issueNumber: number) {
  return T3.store.entry(`start-passed/${policy.repo}#${issueNumber}`, Schema.Struct({ runId: Schema.String }));
}

// A ticket has at most one hold comment. It is edited when what holds the ticket changes, and the
// store remembers its text, so a poll that finds no change neither reads nor writes comments.

function holdComment(policy: RepoPolicy, issueNumber: number) {
  return T3.store.entry(
    `start-hold/${policy.repo}#${issueNumber}`,
    Schema.Struct({ commentId: Schema.Number, body: Schema.String }),
  );
}

function formatHolders(holders: ReadonlyArray<Holder>): string {
  const lines = holders.map(({ kind, number, files }) => {
    const name = kind === "PR" ? `PR #${number}` : `#${number}`;
    if (!files) return `- ${name}, whose files could not be read`;
    const shown = files.slice(0, MAX_FILES_SHOWN).map((file) => `\`${file}\``).join(", ");
    const more = files.length > MAX_FILES_SHOWN ? ` and ${files.length - MAX_FILES_SHOWN} more` : "";
    return `- ${name}, which ${kind === "PR" ? "changes" : "is running and plans to change"} ${shown}${more}`;
  });
  return `${WORKFLOW_COMMENT_PREFIXES.startHeld} this ticket must not run next to work in progress on the same files. It waits for:

${lines.join("\n")}

It starts on its own once nothing overlaps. To start it anyway, add the \`${WORKFLOW_LABELS.startAnyway}\` label.`;
}

/** Best-effort: a comment that cannot be written is tried again on the next poll. */
function showHolders(
  policy: RepoPolicy,
  issueNumber: number,
  holders: ReadonlyArray<Holder>,
): T3WorkflowTypes.Effect<void> {
  return Effect.gen(function* () {
    if (holders.length === 0) return;
    const body = formatHolders(holders);
    const entry = holdComment(policy, issueNumber);
    const saved = yield* entry.get;
    if (Option.isSome(saved) && saved.value.body === body) return;

    let commentId: number | null = Option.isSome(saved) ? saved.value.commentId : null;
    if (commentId === null) {
      const comments = yield* tryListIssueComments(policy.repo, issueNumber);
      if (!comments) return;
      const existing = comments.find(
        (c) =>
          isTrustedOperator(c.author, policy) && c.body.startsWith(WORKFLOW_COMMENT_PREFIXES.startHeld),
      );
      commentId = Number(/#issuecomment-(\d+)$/.exec(existing?.url ?? "")?.[1] ?? 0) || null;
    }
    if (commentId === null) {
      // The owner can only pick a label that exists.
      yield* createLabelIfMissing(
        policy.repo,
        WORKFLOW_LABELS.startAnyway,
        "Start this ticket although its files overlap with work in progress",
      );
      commentId = yield* tryCreateIssueComment(policy.repo, issueNumber, body);
    } else if (!(yield* tryEditIssueComment(policy.repo, commentId, body))) {
      // It may have been deleted. Look for it again next time.
      yield* entry.delete;
      return;
    }
    if (commentId !== null) yield* entry.set({ commentId, body });
  });
}

function markStarted(policy: RepoPolicy, issueNumber: number): T3WorkflowTypes.Effect<void> {
  return Effect.gen(function* () {
    const entry = holdComment(policy, issueNumber);
    const saved = yield* entry.get;
    if (Option.isNone(saved)) return;
    yield* tryEditIssueComment(
      policy.repo,
      saved.value.commentId,
      `${WORKFLOW_COMMENT_PREFIXES.startHeld} no longer. This ticket has started.`,
    );
    yield* entry.delete;
  });
}
