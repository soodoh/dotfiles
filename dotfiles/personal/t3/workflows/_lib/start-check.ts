/**
 * Holds a ticket while its planned files overlap with work in progress: the planned files of a ticket
 * whose `implement` run is active, or the files changed by an open PR from a trusted author or from
 * Renovate.
 *
 * A held ticket that other tickets wait for also reserves its planned files: a ticket that nothing waits
 * for may not start on them first. Otherwise a stream of small fixes to the same files can hold it for
 * good. A reservation never holds a ticket that others wait for, so two held tickets can't wait for each
 * other. A small ticket may pass a reservation while larger work holds the reserved ticket, which could
 * not start yet anyway. Once only small work holds it, no more small tickets pass, so it gets its turn.
 *
 * Every path that starts `implement` asks `createStartCheck` first, so a held ticket costs no run.
 * `implement` asks again with `holdOverlappingRun`, which settles two paths starting overlapping
 * tickets at the same moment. A ticket with no planned files passes the first check; `implement`
 * estimates them (`stages/estimate-files.ts`) before it asks again.
 */
import {
  canHoldTickets,
  isTrustedOperator,
  parseIssueNumberFromRunKey,
  type RepoPolicy,
  SMALL_WORK_MAX_FILES,
  WORKFLOW_LABELS,
} from "./config.ts";
import {
  createLabelIfMissing,
  extractWorkflowPrIssueNumbers,
  type GhPrSummary,
  type IssueRelations,
  listOpenPrs,
  prLinksIssue,
  tryCreateIssueComment,
  tryEditIssueComment,
  tryGetIssueRelations,
  tryListIssueComments,
  tryListOpenDependents,
  tryListPrFiles,
  tryViewIssue,
} from "./github.ts";
import { countNonTrivialFiles, extractPlannedFiles, findFileOverlap } from "./planned-files.ts";
import { WORKFLOW_COMMENT_PREFIXES } from "./prompts.ts";
import {
  canStartIssue,
  type DispatchGates,
  isActiveStatus,
  loadDispatchGates,
  nextIssueRunKey,
} from "./stages/shared.ts";

export interface StartCandidate {
  readonly number: number;
  readonly body: string;
  readonly labels: ReadonlyArray<string>;
}

/**
 * What holds a ticket: work in progress, or a held ticket's reservation. `files` is null when its files
 * could not be read.
 */
interface Holder {
  readonly kind: "PR" | "ticket" | "reservation";
  readonly number: number;
  readonly files: ReadonlyArray<string> | null;
}

/** T3's maximum. Waiting and paused runs can be older than many finished ones. */
const RUN_LOOKUP_LIMIT = 500;
const MAX_FILES_SHOWN = 5;

const startedBefore = (a: T3WorkflowTypes.RunSummary, b: T3WorkflowTypes.RunSummary) =>
  a.startedAt === b.startedAt ? a.id < b.id : a.startedAt < b.startedAt;

/**
 * Finds what holds a ticket. One finder serves one pass over a repo's tickets: it reads each PR that
 * can hold, each running ticket and the reservations once, and re-reads which runs are active for every
 * ticket, so a ticket started earlier in the pass counts.
 */
function createHolderFinder(policy: RepoPolicy) {
  const plannedByTicket = new Map<number, ReadonlyArray<string> | null>();
  let openPrs: ReadonlyArray<{
    readonly pr: GhPrSummary;
    readonly files: ReadonlyArray<string> | null;
  }> | null = null;
  let reservations: ReadonlyMap<number, ReadonlyArray<string>> | null = null;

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

      const isSmall = (files: ReadonlyArray<string>) =>
        countNonTrivialFiles(files, policy) <= SMALL_WORK_MAX_FILES;
      // Work whose files could not be read is left out, so it lets nothing pass a reservation.
      const largerWork = [
        ...openPrs.map(({ files }) => files),
        ...[...plannedByTicket]
          .filter(([ticket]) => ticket !== issue.number && !ticketsWithPr.has(ticket))
          .map(([, files]) => files),
      ].filter((files) => files !== null && !isSmall(files));
      const mayPass = (reserved: ReadonlyArray<string>) =>
        isSmall(planned) &&
        largerWork.some((files) => files && findFileOverlap(reserved, files, policy).length > 0);

      const overlapping: Holder[] = [];
      for (const [ticket, files] of (reservations ??= yield* loadReservations(policy, openPrs))) {
        if (ticket === issue.number || plannedByTicket.has(ticket) || ticketsWithPr.has(ticket)) continue;
        const shared = findFileOverlap(planned, files, policy);
        if (shared.length > 0 && !mayPass(files)) overlapping.push({ kind: "reservation", number: ticket, files: shared });
      }
      // Only priority is at stake here, so a ticket whose dependents can't be read is not held.
      if (overlapping.length > 0) {
        const dependents = yield* tryListOpenDependents(policy.repo, issue.number);
        if (dependents?.length === 0) holders.push(...overlapping);
      }
      return holders;
    });
}

/**
 * The planned files of each ticket that a start check held, that could start if its file overlap
 * were gone, and that other tickets wait for.
 */
function loadReservations(
  policy: RepoPolicy,
  openPrs: ReadonlyArray<{ readonly pr: GhPrSummary }>,
): T3WorkflowTypes.Effect<ReadonlyMap<number, ReadonlyArray<string>>> {
  return Effect.gen(function* () {
    const reservations = new Map<number, ReadonlyArray<string>>();
    const prefix = holdPrefix(policy);
    let gates: DispatchGates = undefined;
    let gatesLoaded = false;
    for (const { key } of yield* T3.store.entries(prefix, HoldSchema())) {
      const number = Number(key.slice(prefix.length));
      if (openPrs.some(({ pr }) => prLinksIssue(policy, pr, number))) continue;
      const ticket = yield* tryViewIssue(policy.repo, number);
      if (!ticket || !canStartIssue(ticket, policy, undefined, { implementOnly: true, hasActiveRun: true })) {
        continue;
      }
      const files = extractPlannedFiles(ticket.body);
      if (files.length === 0) continue;
      const runPrefix = `implement/${policy.repo}#${number}/`;
      const existing = yield* T3.runs({
        workflow: "implement",
        keyPrefix: runPrefix,
        limit: 50,
      });
      const hasActiveRun = existing.some((run) => isActiveStatus(run.status));
      if (!hasActiveRun && !nextIssueRunKey(`${runPrefix}${ticket.updatedAt}`, existing)) continue;
      if (!canStartIssue(ticket, policy, undefined, { implementOnly: true, hasActiveRun })) continue;
      const dependents = yield* tryListOpenDependents(policy.repo, number);
      if (!dependents?.length) continue;
      const relations = yield* tryGetIssueRelations(policy.repo, number);
      if (relations?.subIssueCount !== 0 || relations.openBlockers.length !== 0) continue;
      if (
        !gatesLoaded &&
        policy.milestoneGates &&
        ticket.milestone &&
        !ticket.labels.includes(WORKFLOW_LABELS.startEarly)
      ) {
        gates = yield* loadDispatchGates(policy);
        gatesLoaded = true;
      }
      if (canStartIssue(ticket, policy, gates, { implementOnly: true, hasActiveRun })) {
        reservations.set(number, files);
      }
    }
    return reservations;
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
 * The order in which to start tickets: first the one that the most others wait for, directly or through
 * another ticket, because everything behind it stands still until it merges. Ties go oldest first.
 * `relations` covers the ready tickets of the pass; one missing from it counts as waited for by none.
 */
export function mostAwaitedFirst<T extends { readonly number: number }>(
  issues: ReadonlyArray<T>,
  relations: ReadonlyMap<number, Pick<IssueRelations, "openBlockers">>,
): ReadonlyArray<T> {
  const waitingFor = new Map<number, number[]>();
  for (const [number, { openBlockers }] of relations) {
    for (const blocker of openBlockers) {
      waitingFor.set(blocker, [...(waitingFor.get(blocker) ?? []), number]);
    }
  }
  const countAwaiting = (number: number): number => {
    const seen = new Set([number]);
    // A Set's iteration also visits what is added on the way. It guards against a cycle of blockers.
    for (const next of seen) {
      for (const dependent of waitingFor.get(next) ?? []) seen.add(dependent);
    }
    return seen.size - 1;
  };
  const awaiting = new Map(issues.map(({ number }) => [number, countAwaiting(number)]));
  return [...issues].sort(
    (a, b) => (awaiting.get(b.number) ?? 0) - (awaiting.get(a.number) ?? 0) || a.number - b.number,
  );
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
    const names = holders.map(
      (h) =>
        `${h.kind === "PR" ? "PR" : "ticket"} #${h.number}${h.files ? "" : " (files could not be read)"}`,
    );
    return `issue #${issue.number} is held by file overlap with ${names.join(", ")}`;
  });
}

/** The ticket's last `implement` run that `holdOverlappingRun` let go ahead. */
function lastPassedRun(policy: RepoPolicy, issueNumber: number) {
  return T3.store.entry(`start-passed/${policy.repo}#${issueNumber}`, Schema.Struct({ runId: Schema.String }));
}

// A ticket has at most one hold comment. It is edited when what holds the ticket changes, and the
// store remembers its text, so a poll that finds no change neither reads nor writes comments.

export interface HoldTarget {
  readonly kind: "PR" | "ticket" | "reservation";
  readonly number: number;
}

export interface StartHoldEntry {
  readonly issueNumber: number;
  readonly holders: ReadonlyArray<HoldTarget>;
}

const holdPrefix = (policy: RepoPolicy) => `start-hold/${policy.repo}#`;

// A function, because `Schema` is not there yet when T3 loads this file.
const HoldTargetSchema = () =>
  Schema.Struct({
    kind: Schema.Literals(["PR", "ticket", "reservation"]),
    number: Schema.Number,
  });

const HoldSchema = () =>
  Schema.Struct({
    commentId: Schema.Number,
    body: Schema.String,
    holders: Schema.optional(Schema.Array(HoldTargetSchema())),
  });

function parseHoldTargetsFromBody(body: string): ReadonlyArray<HoldTarget> {
  const targets: HoldTarget[] = [];
  for (const line of body.split("\n")) {
    const match = /^- (PR )?#(\d+),\s*(.*)$/.exec(line.trim());
    if (!match) continue;
    const number = Number(match[2]);
    if (!Number.isInteger(number) || number <= 0) continue;
    const kind: HoldTarget["kind"] = match[1]
      ? "PR"
      : match[3]?.startsWith("which goes first")
        ? "reservation"
        : "ticket";
    targets.push({ kind, number });
  }
  return targets;
}

/**
 * All tickets currently held by file overlap in `policy`, with what holds each one.
 * Legacy entries lacking structured `holders` remain readable and fall back to parsing `body`.
 */
export function listStartHolds(
  policy: RepoPolicy,
): T3WorkflowTypes.Effect<ReadonlyArray<StartHoldEntry>> {
  return Effect.gen(function* () {
    const prefix = holdPrefix(policy);
    const entries = yield* T3.store.entries(prefix, HoldSchema());
    const holds: StartHoldEntry[] = [];
    for (const { key, value } of entries) {
      const issueNumber = Number(key.slice(prefix.length));
      if (!Number.isInteger(issueNumber) || issueNumber <= 0) continue;
      holds.push({
        issueNumber,
        holders: value.holders ?? parseHoldTargetsFromBody(value.body),
      });
    }
    return holds;
  });
}

/** Exists while a ticket is held, so `loadReservations` also finds held tickets by it. */
function holdComment(policy: RepoPolicy, issueNumber: number) {
  return T3.store.entry(`${holdPrefix(policy)}${issueNumber}`, HoldSchema());
}

function formatHolders(holders: ReadonlyArray<Holder>): string {
  const lines = holders.map(({ kind, number, files }) => {
    const name = kind === "PR" ? `PR #${number}` : `#${number}`;
    if (!files) return `- ${name}, whose files could not be read`;
    const shown = files.slice(0, MAX_FILES_SHOWN).map((file) => `\`${file}\``).join(", ");
    const more = files.length > MAX_FILES_SHOWN ? ` and ${files.length - MAX_FILES_SHOWN} more` : "";
    const does = {
      PR: "changes",
      ticket: "is running and plans to change",
      reservation: "goes first because other tickets wait for it, and plans to change",
    }[kind];
    return `- ${name}, which ${does} ${shown}${more}`;
  });
  return `${WORKFLOW_COMMENT_PREFIXES.startHeld} this ticket must not start on these files yet. It waits for:

${lines.join("\n")}

It starts on its own once nothing holds it. To start it anyway, add the \`${WORKFLOW_LABELS.startAnyway}\` label.`;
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
    const structuredHolders: ReadonlyArray<HoldTarget> = holders.map(({ kind, number }) => ({
      kind,
      number,
    }));
    const entry = holdComment(policy, issueNumber);
    const saved = yield* entry.get;
    if (Option.isSome(saved) && saved.value.body === body) {
      if (saved.value.holders === undefined) {
        yield* entry.set({ commentId: saved.value.commentId, body, holders: structuredHolders });
      }
      return;
    }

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
        "Start this ticket despite overlapping work or a ticket that goes first",
      );
      commentId = yield* tryCreateIssueComment(policy.repo, issueNumber, body);
    } else if (!(yield* tryEditIssueComment(policy.repo, commentId, body))) {
      // It may have been deleted. Look for it again next time.
      yield* entry.delete;
      return;
    }
    if (commentId !== null) yield* entry.set({ commentId, body, holders: structuredHolders });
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
