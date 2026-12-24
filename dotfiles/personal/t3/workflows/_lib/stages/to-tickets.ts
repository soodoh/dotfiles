import * as fs from "node:fs";
import * as path from "node:path";

import {
  getRepoPolicy,
  isTrustedIssueAuthor,
  MAX_AUTO_TICKETS,
  tierLabelFor,
  WORKFLOW_LABELS,
} from "../config.ts";
import {
  addSubIssueAndBlockers,
  commentOnIssue,
  createIssue,
  editIssueLabels,
  findTicketWithSameTitle,
  type GhIssueSummary,
  getIssueRelations,
  listOpenIssues,
  loadMilestoneGateIndex,
  type MilestoneGateIndex,
  planSpecFileFor,
  tryLoadMilestoneGateIndex,
  viewIssue,
  viewIssueWithComments,
} from "../github.ts";
import { extractPlannedFiles, formatPlannedFiles } from "../planned-files.ts";
import { buildToTicketsPlanBrief, WORKFLOW_COMMENT_PREFIXES } from "../prompts.ts";
import { recordRunNote } from "../run-notes.ts";
import { createStartCheck } from "../start-check.ts";
import {
  claimWorkingLabel,
  clearWorkingLabelOnEnd,
  type IssueTargetPayload,
  IssueTargetPayloadSchema,
  releaseWorkingClaim,
  runAgentWithFallback,
  WORKFLOW_RESUME_AFTER,
  voided,
  type WorkflowRegistry,
} from "./shared.ts";

export function buildChildTicketLabels(
  ticket: { readonly strongTier: boolean; readonly smallTier?: boolean },
  parentLabels: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const labels: string[] = [WORKFLOW_LABELS.readyForAgent];
  const tierLabel = tierLabelFor({ strong: ticket.strongTier, small: ticket.smallTier });
  if (tierLabel) labels.push(tierLabel);
  if (parentLabels.includes(WORKFLOW_LABELS.archReview)) {
    labels.push(WORKFLOW_LABELS.archReview);
  }
  if (parentLabels.includes(WORKFLOW_LABELS.retro)) {
    labels.push(WORKFLOW_LABELS.retro);
  }
  return labels;
}

const PARENT_SPEC_REF_PATTERN =
  "[*_]{0,2}Parent\\s+spec[*_]{0,2}\\s*:[*_]{0,2}\\s*[*_`]{0,2}(?:[A-Za-z0-9_.-]+\\/[A-Za-z0-9_.-]+)?#(\\d+)[*_`]{0,2}";

const PARENT_SPEC_LINE_RE = new RegExp(`^(?:[-*]\\s+)?${PARENT_SPEC_REF_PATTERN}\\s*$`, "i");

function parsePositiveIssueNumber(raw: string | undefined): number | null {
  if (!raw) return null;
  const num = Number(raw);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

function matchParentSpecLine(line: string): number | null {
  const match = PARENT_SPEC_LINE_RE.exec(line.trim());
  return parsePositiveIssueNumber(match?.[1]);
}

function extractAllInlineParentSpecNumbers(text: string): ReadonlyArray<number> {
  const re = new RegExp(PARENT_SPEC_REF_PATTERN, "gi");
  const nums: number[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const num = parsePositiveIssueNumber(match[1]);
    if (num !== null) nums.push(num);
  }
  return nums;
}

export function extractParentSpecNumber(body: string): number | null {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const lineNum = matchParentSpecLine(lines[i] ?? "");
    if (lineNum !== null) return lineNum;
  }
  const inline = extractAllInlineParentSpecNumbers(body);
  return inline.length > 0 ? (inline[inline.length - 1] ?? null) : null;
}

/** Open tickets already created for a spec (children carry its `Parent spec: #N` reference). */
export function findOpenSpecChildren(
  issues: ReadonlyArray<GhIssueSummary>,
  specNumber: number,
  excludeNumber?: number,
): ReadonlyArray<GhIssueSummary> {
  return issues.filter(
    (i) =>
      i.state === "OPEN" &&
      i.number !== excludeNumber &&
      i.number !== specNumber &&
      extractParentSpecNumber(i.body) === specNumber,
  );
}

/** Maps each draft whose title matches an existing child ticket to that ticket. */
export function findDuplicateDrafts(
  drafts: ReadonlyArray<{ readonly draftId: string; readonly title: string }>,
  existing: ReadonlyArray<{ readonly number: number; readonly title: string }>,
): ReadonlyMap<string, { readonly number: number; readonly title: string }> {
  const duplicates = new Map<string, { readonly number: number; readonly title: string }>();
  for (const draft of drafts) {
    const match = findTicketWithSameTitle(draft.title, existing);
    if (match) duplicates.set(draft.draftId, match);
  }
  return duplicates;
}

export function formatChildTicketBody(
  body: string,
  parentIssueNumber: number,
  plannedFiles: ReadonlyArray<string> = [],
): string {
  const withParent = withParentSpecLine(body, parentIssueNumber);
  return plannedFiles.length > 0 ? `${withParent}\n\n${formatPlannedFiles(plannedFiles)}` : withParent;
}

function withParentSpecLine(body: string, parentIssueNumber: number): string {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  while (lines.length > 0) {
    const last = lines[lines.length - 1]?.trim() ?? "";
    if (last.length === 0 || matchParentSpecLine(last) === parentIssueNumber) {
      lines.pop();
      continue;
    }
    break;
  }

  const cleaned = lines.join("\n").trim();
  if (cleaned.length === 0) {
    return `Parent spec: #${parentIssueNumber}`;
  }
  if (extractAllInlineParentSpecNumbers(cleaned).includes(parentIssueNumber)) {
    return cleaned;
  }
  return `${cleaned}\n\nParent spec: #${parentIssueNumber}`;
}

export function orderDraftTickets<
  T extends { readonly draftId: string; readonly blockedBy: ReadonlyArray<string> },
>(tickets: ReadonlyArray<T>): ReadonlyArray<T> {
  const byId = new Map<string, T>();
  for (const ticket of tickets) {
    if (!byId.has(ticket.draftId)) {
      byId.set(ticket.draftId, ticket);
    }
  }

  const visiting = new Set<string>();
  const visited = new Set<string>();
  const ordered: T[] = [];

  const visit = (ticket: T) => {
    if (visited.has(ticket.draftId) || visiting.has(ticket.draftId)) return;
    visiting.add(ticket.draftId);
    for (const depId of ticket.blockedBy) {
      const dep = byId.get(depId);
      if (dep && dep.draftId !== ticket.draftId) {
        visit(dep);
      }
    }
    visiting.delete(ticket.draftId);
    visited.add(ticket.draftId);
    ordered.push(ticket);
  };

  for (const ticket of tickets) {
    visit(ticket);
  }
  const placed = new Set<T>(ordered);
  for (const ticket of tickets) {
    if (!placed.has(ticket)) ordered.push(ticket);
  }
  return ordered;
}

/**
 * Chains tickets that add schema migrations in plan order, each blocked by the previous one, so
 * migrations never land concurrently and need resequencing. Expects tickets already in
 * dependency order (`orderDraftTickets`); edges only point backwards, so no cycle can form.
 */
export function serializeMigrationDrafts<
  T extends {
    readonly draftId: string;
    readonly blockedBy: ReadonlyArray<string>;
    readonly schemaMigration?: boolean;
  },
>(ordered: ReadonlyArray<T>): ReadonlyArray<T> {
  let previousMigration: string | null = null;
  return ordered.map((ticket) => {
    if (!ticket.schemaMigration) return ticket;
    const prev = previousMigration;
    previousMigration = ticket.draftId;
    if (prev === null || ticket.blockedBy.includes(prev)) return ticket;
    return { ...ticket, blockedBy: [...ticket.blockedBy, prev] };
  });
}

const EXTERNAL_BLOCKER_REF = /^#(\d+)$/;

/** `#173` -> 173: a `blockedBy` entry naming an existing GitHub issue rather than a draft ID. */
function parseExternalBlockerRef(dep: string): number | null {
  const match = EXTERNAL_BLOCKER_REF.exec(dep.trim());
  return parsePositiveIssueNumber(match?.[1]);
}

/**
 * Existing issues that drafts name as blockers (`#N`) and that are still open and not the parent
 * spec. Closed or unknown numbers are dropped so a stale reference can't fail `addSubIssueAndBlockers`
 * and quarantine a child.
 */
export function findOpenExternalBlockers<I extends { readonly number: number }>(
  drafts: ReadonlyArray<{ readonly blockedBy: ReadonlyArray<string> }>,
  openIssues: ReadonlyArray<I>,
  parentNumber: number,
): ReadonlyArray<I> {
  const referenced = new Set<number>();
  for (const draft of drafts) {
    for (const dep of draft.blockedBy) {
      const n = parseExternalBlockerRef(dep);
      if (n !== null && n !== parentNumber) referenced.add(n);
    }
  }
  const seen = new Set<number>();
  return openIssues.filter((issue) => {
    if (!referenced.has(issue.number) || seen.has(issue.number)) return false;
    seen.add(issue.number);
    return true;
  });
}

/** The approval-preview form of `blockedBy`, flagging `#N` entries that will be ignored. */
export function formatBlockedByPreview(
  blockedBy: ReadonlyArray<string>,
  openExternal: ReadonlySet<number>,
): string {
  return blockedBy
    .map((dep) => {
      const n = parseExternalBlockerRef(dep);
      return n !== null && !openExternal.has(n) ? `${dep} (ignored: not an open issue)` : dep;
    })
    .join(", ");
}

export function resolveChildTicketBlockers(input: {
  readonly ticketBlockedBy: ReadonlyArray<string>;
  /** Open external `#N` blockers, validated by `findOpenExternalBlockers`. */
  readonly externalBlockers?: ReadonlyArray<number>;
  readonly idMap: ReadonlyMap<string, number>;
  readonly parentNumber: number;
  readonly childNumber: number;
  readonly parentOpenBlockers: ReadonlyArray<number>;
}): ReadonlyArray<number> {
  const usable = (n: number) => n > 0 && n !== input.childNumber && n !== input.parentNumber;
  const intra = input.ticketBlockedBy
    .map((dep) => input.idMap.get(dep))
    .filter((n): n is number => typeof n === "number" && usable(n));
  // An external blocker alone must not suppress the blockers inherited from the parent spec.
  const base = intra.length > 0 ? intra : input.parentOpenBlockers.filter(usable);
  return [...new Set([...base, ...(input.externalBlockers ?? []).filter(usable)])];
}

export interface MilestoneGating {
  /** GitHub milestone title to set on the ticket. */
  readonly milestoneTitle: string;
  /** Open gate of the previous milestone; the dispatcher holds the ticket while it is open. */
  readonly previousGate: number | null;
}

/** `M2`, `m2`, `M2 Local daily driver` -> 2. */
export function parseMilestoneOrdinal(value: string | undefined): number | null {
  const match = /^M(\d+)\b/i.exec((value ?? "").trim());
  return match ? Number(match[1]) : null;
}

/**
 * Resolves each draft's `M<n>` milestone against the repo's GitHub milestones and `M<n> accepted`
 * gate issues. Errors (a missing or unknown milestone, or a ticket blocked by a ticket in a later
 * milestone, which would deadlock on the gates) stop ticket creation instead of creating tickets
 * that skip their gates.
 */
export function planMilestoneGating(
  drafts: ReadonlyArray<{
    readonly draftId: string;
    readonly blockedBy: ReadonlyArray<string>;
    readonly milestone?: string;
  }>,
  index: MilestoneGateIndex,
  /** Open issues named by `#N` blockers, so a blocker in a later milestone is caught. */
  externalBlockers: ReadonlyArray<{ readonly number: number; readonly milestone?: string }> = [],
):
  | { readonly ok: true; readonly byDraft: ReadonlyMap<string, MilestoneGating> }
  | { readonly ok: false; readonly errors: ReadonlyArray<string> } {
  const titleByOrdinal = new Map<number, string>();
  for (const title of index.milestones) {
    const n = parseMilestoneOrdinal(title);
    if (n !== null && !titleByOrdinal.has(n)) titleByOrdinal.set(n, title);
  }
  const openGateByOrdinal = new Map<number, number>();
  for (const gate of index.gates) {
    const n = parseMilestoneOrdinal(gate.title);
    if (n !== null && gate.state.toUpperCase() === "OPEN" && !openGateByOrdinal.has(n)) {
      openGateByOrdinal.set(n, gate.number);
    }
  }

  const externalMilestoneByNumber = new Map(externalBlockers.map((i) => [i.number, i.milestone]));

  const errors: string[] = [];
  const ordinalByDraft = new Map<string, number>();
  for (const draft of drafts) {
    const n = parseMilestoneOrdinal(draft.milestone);
    if (n === null) {
      errors.push(`${draft.draftId} has no \`M<n>\` milestone`);
    } else if (!titleByOrdinal.has(n)) {
      errors.push(`${draft.draftId} names M${n}, but the repo has no milestone titled M${n}`);
    } else {
      ordinalByDraft.set(draft.draftId, n);
    }
  }
  for (const draft of drafts) {
    const own = ordinalByDraft.get(draft.draftId);
    if (own === undefined) continue;
    for (const dep of draft.blockedBy) {
      const externalNumber = parseExternalBlockerRef(dep);
      const depOrdinal =
        externalNumber === null
          ? ordinalByDraft.get(dep)
          : parseMilestoneOrdinal(externalMilestoneByNumber.get(externalNumber));
      if (depOrdinal !== undefined && depOrdinal !== null && depOrdinal > own) {
        errors.push(`${draft.draftId} (M${own}) is blocked by ${dep} (M${depOrdinal}), a later milestone`);
      }
    }
  }
  if (errors.length > 0) return { ok: false, errors };

  const byDraft = new Map<string, MilestoneGating>();
  for (const [draftId, n] of ordinalByDraft) {
    const milestoneTitle = titleByOrdinal.get(n);
    if (milestoneTitle === undefined) continue;
    byDraft.set(draftId, {
      milestoneTitle,
      previousGate: openGateByOrdinal.get(n - 1) ?? null,
    });
  }
  return { ok: true, byDraft };
}

/**
 * The open `M<n-1> accepted` gate that holds a ticket in milestone `M<n>`, or `null` when the
 * ticket has no `M<n>` milestone or the previous milestone has no open gate. Gates are enforced
 * here (by the dispatcher and `to-tickets`' own queueing) rather than as `blocked_by` edges,
 * because GitHub caps an issue at 100 blocking relations.
 */
export function openPreviousMilestoneGate(
  milestoneTitle: string | undefined,
  index: MilestoneGateIndex,
): number | null {
  const n = parseMilestoneOrdinal(milestoneTitle);
  if (n === null) return null;
  for (const gate of index.gates) {
    if (parseMilestoneOrdinal(gate.title) === n - 1 && gate.state.toUpperCase() === "OPEN") {
      return gate.number;
    }
  }
  return null;
}

/**
 * Gate state for holding tickets: `undefined` for a repo without `milestoneGates`, `"unknown"`
 * when GitHub couldn't be read (hold every ticket that has a milestone), else the gate index.
 */
export type DispatchGates = MilestoneGateIndex | "unknown" | undefined;

/** Loads `DispatchGates` once per repo per pass. */
export function loadDispatchGates(policy: {
  readonly repo: string;
  readonly milestoneGates?: boolean;
}): T3WorkflowTypes.Effect<DispatchGates> {
  return Effect.gen(function* () {
    if (!policy.milestoneGates) return undefined;
    return (yield* tryLoadMilestoneGateIndex(policy.repo)) ?? "unknown";
  });
}

/**
 * Whether an open `M<n-1> accepted` gate holds this issue back from implementation. The owner's
 * `start-early` label lifts only this hold: a `blocked_by` link, also one to a gate issue, still counts.
 */
export function isHeldByMilestoneGate(
  issue: { readonly milestone?: string; readonly labels: ReadonlyArray<string> },
  gates: DispatchGates,
): boolean {
  if (gates === undefined || issue.labels.includes(WORKFLOW_LABELS.startEarly)) return false;
  if (gates === "unknown") return parseMilestoneOrdinal(issue.milestone) !== null;
  return openPreviousMilestoneGate(issue.milestone, gates) !== null;
}

export function registerToTicketsWorkflow(registry: WorkflowRegistry) {
  const { workflow, step, ask, within, title, tags, subject, stop, skip, start, runs, store } = T3;

  const DraftTicketSchema = Schema.Struct({
    draftId: Schema.String,
    title: Schema.String,
    body: Schema.String,
    blockedBy: Schema.Array(Schema.String),
    strongTier: Schema.Boolean,
    // Optional so plans journaled before these fields still decode.
    smallTier: Schema.optional(Schema.Boolean),
    estimatedAddedLines: Schema.optional(Schema.Number),
    schemaMigration: Schema.optional(Schema.Boolean),
    plannedFiles: Schema.optional(Schema.Array(Schema.String)),
    /** `M<n>`, required when the repo policy enables `milestoneGates`. */
    milestone: Schema.optional(Schema.String),
  });

  const TicketPlanSchema = Schema.Struct({
    summary: Schema.String,
    tickets: Schema.Array(DraftTicketSchema),
    runNotes: Schema.String,
  });

  const ExistingChildSchema = Schema.Struct({ number: Schema.Number, title: Schema.String });

  const MilestoneGateIndexSchema = Schema.Struct({
    milestones: Schema.Array(Schema.String),
    gates: Schema.Array(
      Schema.Struct({ number: Schema.Number, title: Schema.String, state: Schema.String }),
    ),
  });

  // Milestone gating is re-resolved after approval, since gates can close while the ask waits.
  const loadGating = (
    policy: NonNullable<ReturnType<typeof getRepoPolicy>>,
    stepName: string,
    drafts: Parameters<typeof planMilestoneGating>[0],
    externalBlockers: ReadonlyArray<{ readonly number: number; readonly milestone?: string }>,
  ) =>
    Effect.gen(function* () {
      if (!policy.milestoneGates) return null;
      const index = yield* step(
        stepName,
        {
          returns: MilestoneGateIndexSchema,
          retry: { times: 2, schedule: Schedule.exponential("5 seconds") },
        },
        loadMilestoneGateIndex(policy.repo),
      );
      return planMilestoneGating(drafts, index, externalBlockers);
    });

  const ExternalBlockerSchema = Schema.Struct({
    number: Schema.Number,
    milestone: Schema.optional(Schema.String),
  });

  // Existing open issues the plan names as `#N` blockers. Re-read after approval, since the
  // ask can wait up to 7 days and a blocker may have closed meanwhile.
  const loadExternalBlockers = (
    policy: NonNullable<ReturnType<typeof getRepoPolicy>>,
    stepName: string,
    drafts: ReadonlyArray<{ readonly blockedBy: ReadonlyArray<string> }>,
    parentNumber: number,
  ) =>
    step(
      stepName,
      {
        returns: Schema.Array(ExternalBlockerSchema),
        retry: { times: 2, schedule: Schedule.exponential("5 seconds") },
      },
      Effect.gen(function* () {
        if (!drafts.some((d) => d.blockedBy.some((dep) => EXTERNAL_BLOCKER_REF.test(dep.trim())))) {
          return [];
        }
        const open = yield* listOpenIssues(policy.repo, undefined, 1000);
        return findOpenExternalBlockers(drafts, open, parentNumber).map((i) => ({
          number: i.number,
          ...(i.milestone ? { milestone: i.milestone } : {}),
        }));
      }),
    );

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
    "to-tickets",
    {
      version: 1,
      payload: IssueTargetPayloadSchema(),
      resumeAfter: WORKFLOW_RESUME_AFTER,
      concurrency: 32,
      asks: {
        tickets: "Approve ticket breakdown",
      },
      onEnd: (payload, end) =>
        Effect.gen(function* () {
          const policy = getRepoPolicy(payload.repo);
          if (policy) {
            const specFile = planSpecFileFor(policy.projectPath, payload.issueNumber, end.id);
            yield* Effect.sync(() => fs.rmSync(specFile, { force: true }));
          }
          yield* clearWorkingLabelOnEnd(payload, end);
        }),
    },
    Effect.fn(function* (payload: IssueTargetPayload, run) {
      const policy = getRepoPolicy(payload.repo);
      if (!policy) return yield* skip(`unmanaged repo ${payload.repo}`);

      yield* title(`To-Tickets ${policy.id}#${payload.issueNumber}`);
      yield* tags(["to-tickets", policy.id]);

      const issue = yield* step(
        "load-spec",
        { returns: IssueSnapshotSchema },
        viewIssueWithComments(policy.repo, payload.issueNumber),
      );
      yield* subject(issue.url);

      if (issue.state !== "OPEN" || !isTrustedIssueAuthor(issue, policy)) {
        return yield* skip(`spec #${issue.number} not open or not authored by trusted operator`);
      }
      if (issue.labels.includes(WORKFLOW_LABELS.specSplit)) {
        return yield* skip(`spec #${issue.number} is already split`);
      }
      if (issue.labels.includes(WORKFLOW_LABELS.agentWorking)) {
        return yield* skip(`spec #${issue.number} already has agent-working label`);
      }

      const relations = yield* step(
        "check-relations",
        {
          returns: Schema.Struct({
            openBlockers: Schema.Array(Schema.Number),
            subIssueCount: Schema.Number,
          }),
        },
        getIssueRelations(policy.repo, issue.number),
      );
      if (relations.subIssueCount > 0) {
        return yield* skip(`spec #${issue.number} already has ${relations.subIssueCount} sub-issues`);
      }
      if (relations.openBlockers.length > 0) {
        return yield* skip(
          `spec #${issue.number} is blocked by #${relations.openBlockers.join(", #")}`,
        );
      }

      yield* step(
        "mark-working",
        { returns: Schema.Void },
        claimWorkingLabel(policy.repo, issue.number, run.id),
      );

      // Slices already ticketed for this spec (open children) must not be ticketed again.
      const existingChildren = yield* step(
        "load-existing-children",
        { returns: Schema.Array(ExistingChildSchema) },
        Effect.gen(function* () {
          const open = yield* listOpenIssues(policy.repo, undefined, 200);
          return findOpenSpecChildren(open, issue.number).map((i) => ({
            number: i.number,
            title: i.title,
          }));
        }),
      );

      // Written outside a step, so a replay restores the file if it is gone.
      const specFile = planSpecFileFor(policy.projectPath, issue.number, run.id);
      const planBrief = yield* Effect.sync(() =>
        buildToTicketsPlanBrief(policy, issue, existingChildren, (document) => {
          fs.mkdirSync(path.dirname(specFile), { recursive: true });
          fs.writeFileSync(specFile, document);
          return specFile;
        }),
      );

      // Pass 1: Draft vertical-slice tickets read-only (strong model).
      const draftAttempt = yield* within(
        "agent-pool:to-tickets",
        { limit: 1 },
        runAgentWithFallback({
          name: "plan-tickets",
          tier: "strong",
          seed: `${policy.repo}#${issue.number}:to-tickets`,
          preferredProvider: payload.preferredProvider,
          project: policy.projectPath,
          issue: { project: policy.projectPath, url: issue.url },
          brief: planBrief,
          returns: TicketPlanSchema,
          workspace: {
            type: "worktree",
            baseRef: `origin/${policy.defaultBranch}`,
            startFromOrigin: true,
          },
          interactionMode: "default",
          runtimeMode: "full-access",
          title: `Plan tickets for ${policy.id}#${issue.number}`,
          timeout: "30 minutes",
        }),
      );

      if (draftAttempt.outcome === "failed") {
        yield* step(
          "mark-plan-failed",
          { returns: Schema.Void },
          Effect.gen(function* () {
            yield* editIssueLabels(policy.repo, issue.number, {
              add: [WORKFLOW_LABELS.readyForHuman],
              remove: [WORKFLOW_LABELS.agentWorking],
            });
            yield* releaseWorkingClaim(policy.repo, issue.number, run.id);
          }),
        );
        return yield* stop(`to-tickets planning failed: ${draftAttempt.reason}`);
      }

      const plan = draftAttempt.value;

      const draftExternalBlockers = yield* loadExternalBlockers(
        policy,
        "load-external-blockers",
        plan.tickets,
        issue.number,
      );
      const draftGating = yield* loadGating(
        policy,
        "load-milestone-gates",
        plan.tickets,
        draftExternalBlockers,
      );
      if (draftGating && !draftGating.ok) {
        yield* step(
          "mark-milestone-gating-failed",
          { returns: Schema.Void },
          Effect.gen(function* () {
            yield* commentOnIssue(
              policy.repo,
              issue.number,
              `### Ticket Breakdown Not Created\n\nThis repo gates tickets by milestone, and the drafted breakdown can't be gated:\n\n${draftGating.errors.map((e) => `- ${e}`).join("\n")}\n\nTag every piece of the spec with its \`M<n>\` milestone (and make sure that GitHub milestone exists), then re-run \`to-tickets\`.`,
            );
            yield* editIssueLabels(policy.repo, issue.number, {
              add: [WORKFLOW_LABELS.readyForHuman],
              remove: [WORKFLOW_LABELS.readyForAgent, WORKFLOW_LABELS.agentWorking],
            });
            yield* releaseWorkingClaim(policy.repo, issue.number, run.id);
          }),
        );
        return yield* stop(`to-tickets milestone gating failed: ${draftGating.errors.join("; ")}`);
      }

      // Drafts that repeat an open child are skipped deterministically; surface that up front.
      const duplicateDrafts = findDuplicateDrafts(plan.tickets, existingChildren);
      const newTicketCount = plan.tickets.length - duplicateDrafts.size;
      const needsHumanApproval =
        plan.tickets.length > MAX_AUTO_TICKETS ||
        issue.labels.includes(WORKFLOW_LABELS.specConfirm);

      if (needsHumanApproval) {
        const draftExternalOpen = new Set(draftExternalBlockers.map((i) => i.number));
        const preview = plan.tickets
          .map((t) => {
            const dup = duplicateDrafts.get(t.draftId);
            if (dup) {
              const tierLabel = tierLabelFor({ strong: t.strongTier, small: t.smallTier });
            return `- **${t.draftId}**: ${t.title} (skipped: duplicate of existing #${dup.number})`;
            }
            const tierLabel = tierLabelFor({ strong: t.strongTier, small: t.smallTier });
            return `- **${t.draftId}**${t.milestone ? ` \`${t.milestone}\`` : ""}: ${t.title}${tierLabel ? ` \`[${tierLabel}]\`` : ""}${t.schemaMigration ? " `[migration]`" : ""}${t.estimatedAddedLines !== undefined ? ` (~${t.estimatedAddedLines} lines)` : ""}${t.blockedBy.length > 0 ? ` (blocked by ${formatBlockedByPreview(t.blockedBy, draftExternalOpen)})` : ""}${t.plannedFiles?.length ? "" : " (no planned files: estimated when it starts)"}`;
          })
          .join("\n");

        yield* step(
          "mark-waiting-approval",
          { returns: Schema.Void },
          Effect.gen(function* () {
            yield* editIssueLabels(policy.repo, issue.number, {
              add: [WORKFLOW_LABELS.agentWaiting],
              remove: [WORKFLOW_LABELS.agentWorking],
            });
            yield* releaseWorkingClaim(policy.repo, issue.number, run.id);
          }),
        );

        const approval = yield* ask("approve-tickets", {
          kind: "tickets",
          title: `Create ${newTicketCount} sub-issues for ${policy.id}#${issue.number}${duplicateDrafts.size > 0 ? ` (${duplicateDrafts.size} duplicate drafts skipped)` : ""}?`,
          choices: [
            { value: "create", description: "Create all sub-issues, attach blockers, and queue unblocked work" },
            { value: "cancel", description: "Do not create sub-issues" },
          ],
          data: { summary: plan.summary, preview },
          links: [{ label: `${policy.repo}#${issue.number}`, url: issue.url }],
          timeout: "7 days",
        });

        if (Option.isNone(approval) || approval.value.choice !== "create") {
          yield* step(
            "clear-waiting-cancelled",
            { returns: Schema.Void },
            voided(editIssueLabels(policy.repo, issue.number, {
              remove: [WORKFLOW_LABELS.agentWaiting],
              add: [WORKFLOW_LABELS.readyForHuman],
            })),
          );
          return yield* stop("ticket breakdown not approved");
        }
      }

      // Pass 2: Re-verify live parent state/relations (after up to 7 days waiting on approval),
      // then create and link sub-issues in per-ticket durable steps so retries replay only linking.
      const parentBeforeCreate = yield* step(
        "load-parent-before-create",
        {
          returns: Schema.Struct({
            state: Schema.String,
            labels: Schema.Array(Schema.String),
            openBlockers: Schema.Array(Schema.Number),
            subIssueCount: Schema.Number,
          }),
        },
        Effect.gen(function* () {
          const liveParent = yield* viewIssue(policy.repo, issue.number);
          const rel = yield* getIssueRelations(policy.repo, issue.number);
          return {
            state: liveParent.state,
            labels: liveParent.labels,
            openBlockers: rel.openBlockers,
            subIssueCount: rel.subIssueCount,
          };
        }),
      );

      if (
        parentBeforeCreate.state !== "OPEN" ||
        parentBeforeCreate.labels.includes(WORKFLOW_LABELS.specSplit) ||
        parentBeforeCreate.subIssueCount > 0
      ) {
        if (parentBeforeCreate.labels.includes(WORKFLOW_LABELS.agentWaiting)) {
          yield* step(
            "clear-waiting-already-split",
            { returns: Schema.Void },
            voided(editIssueLabels(policy.repo, issue.number, {
              remove: [WORKFLOW_LABELS.agentWaiting],
            })),
          );
        }
        const reason =
          parentBeforeCreate.state !== "OPEN"
            ? `spec #${issue.number} is ${parentBeforeCreate.state}`
            : parentBeforeCreate.subIssueCount > 0
              ? `spec #${issue.number} already has ${parentBeforeCreate.subIssueCount} sub-issues`
              : `spec #${issue.number} is already split`;
        return yield* skip(reason);
      }

      const duplicateLines = plan.tickets
        .filter((t) => duplicateDrafts.has(t.draftId))
        .map(
          (t) =>
            `- ${t.draftId} -> existing #${duplicateDrafts.get(t.draftId)!.number} (skipped duplicate)`,
        );

      if (newTicketCount === 0) {
        // Every slice is already ticketed: splitting would record an empty breakdown.
        yield* step(
          "post-all-duplicates",
          { returns: Schema.Void },
          Effect.gen(function* () {
            yield* commentOnIssue(
              policy.repo,
              issue.number,
              `### No Sub-issues Created\n\nEvery drafted slice already has an open ticket:\n\n${duplicateLines.join("\n")}\n\nLink them to this spec or adjust the spec, then re-run \`to-tickets\`.`,
            );
            yield* editIssueLabels(policy.repo, issue.number, {
              add: [WORKFLOW_LABELS.readyForHuman],
              // ready-for-agent must go, or the dispatcher re-runs to-tickets on every poll.
              remove: [
                WORKFLOW_LABELS.readyForAgent,
                WORKFLOW_LABELS.agentWorking,
                WORKFLOW_LABELS.agentWaiting,
              ],
            });
            yield* releaseWorkingClaim(policy.repo, issue.number, run.id);
          }),
        );
        return yield* stop(`every drafted slice for spec #${issue.number} already has a ticket`);
      }

      const createExternalBlockers = yield* loadExternalBlockers(
        policy,
        "load-external-blockers-before-create",
        plan.tickets,
        issue.number,
      );
      const createExternalOpen = new Set(createExternalBlockers.map((i) => i.number));
      const createGating = yield* loadGating(
        policy,
        "load-milestone-gates-before-create",
        plan.tickets,
        createExternalBlockers,
      );
      if (createGating && !createGating.ok) {
        yield* step(
          "mark-milestone-gating-failed-before-create",
          { returns: Schema.Void },
          Effect.gen(function* () {
            yield* commentOnIssue(
              policy.repo,
              issue.number,
              `### Ticket Breakdown Not Created\n\nThe approved breakdown can no longer be gated by milestone:\n\n${createGating.errors.map((e) => `- ${e}`).join("\n")}\n\nFix the milestones, then re-run \`to-tickets\`.`,
            );
            yield* editIssueLabels(policy.repo, issue.number, {
              add: [WORKFLOW_LABELS.readyForHuman],
              remove: [WORKFLOW_LABELS.readyForAgent, WORKFLOW_LABELS.agentWaiting],
            });
          }),
        );
        return yield* stop(`to-tickets milestone gating failed: ${createGating.errors.join("; ")}`);
      }
      const gatingByDraft = createGating?.byDraft;

      const orderedTickets = serializeMigrationDrafts(orderDraftTickets(plan.tickets));
      const idMap = new Map<string, number>();
      const created: Array<{
        readonly draftId: string;
        readonly number: number;
        readonly url: string;
        readonly body: string;
        readonly labels: ReadonlyArray<string>;
        readonly unblocked: boolean;
      }> = [];

      for (let idx = 0; idx < orderedTickets.length; idx++) {
        const ticket = orderedTickets[idx]!;
        // Deterministic backstop: skip a draft that duplicates an open child, and let later
        // drafts that depend on it block on the existing ticket instead.
        const duplicate = duplicateDrafts.get(ticket.draftId);
        if (duplicate) {
          idMap.set(ticket.draftId, duplicate.number);
          continue;
        }
        const labels = buildChildTicketLabels(ticket, parentBeforeCreate.labels);
        const body = formatChildTicketBody(ticket.body, issue.number, ticket.plannedFiles);
        const gating = gatingByDraft?.get(ticket.draftId);
        const createdIssue = yield* step(
          `create-sub-issue-${idx}`,
          {
            returns: Schema.Struct({
              number: Schema.Number,
              url: Schema.String,
            }),
          },
          createIssue(policy.repo, {
            title: ticket.title,
            body,
            labels,
            milestone: gating?.milestoneTitle,
          }),
        );
        idMap.set(ticket.draftId, createdIssue.number);

        const blockerNumbers = resolveChildTicketBlockers({
          ticketBlockedBy: ticket.blockedBy,
          externalBlockers: ticket.blockedBy
            .map(parseExternalBlockerRef)
            .filter((n): n is number => n !== null && createExternalOpen.has(n)),
          idMap,
          parentNumber: issue.number,
          childNumber: createdIssue.number,
          parentOpenBlockers: parentBeforeCreate.openBlockers,
        });

        const quarantineKey = `quarantined-child/${policy.repo}#${createdIssue.number}`;
        yield* step(
          `wire-sub-issue-${idx}`,
          { returns: Schema.Void },
          Effect.gen(function* () {
            const quarantineEntry = store.entry(quarantineKey, Schema.Boolean);
            yield* addSubIssueAndBlockers(
              policy.repo,
              issue.number,
              createdIssue.number,
              blockerNumbers,
              {
                quarantineOnFailure: blockerNumbers.length > 0,
                onQuarantined:
                  blockerNumbers.length > 0 ? quarantineEntry.set(true) : undefined,
              },
            );
            const wasQuarantined = yield* quarantineEntry.get;
            if (Option.isSome(wasQuarantined) && wasQuarantined.value) {
              yield* editIssueLabels(policy.repo, createdIssue.number, {
                add: [WORKFLOW_LABELS.readyForAgent],
                remove: [WORKFLOW_LABELS.readyForHuman],
              });
              yield* quarantineEntry.delete;
            }
          }),
        );

        created.push({
          draftId: ticket.draftId,
          number: createdIssue.number,
          url: createdIssue.url,
          body,
          labels,
          // A ticket held by its previous milestone's open gate isn't queued; the dispatcher
          // starts it once the owner closes the gate.
          unblocked: blockerNumbers.length === 0 && (gating?.previousGate ?? null) === null,
        });
      }

      yield* step(
        "post-created-summary",
        { returns: Schema.Void },
        Effect.gen(function* () {
          const lines = created.map(
            (c) => `- ${c.draftId} -> #${c.number} (${c.unblocked ? "unblocked" : "blocked"})`,
          );
          yield* commentOnIssue(
            policy.repo,
            issue.number,
            `${WORKFLOW_COMMENT_PREFIXES.subIssuesCreatedHeading}\n\n${[...lines, ...duplicateLines].join("\n")}`,
          );
          yield* editIssueLabels(policy.repo, issue.number, {
            add: [WORKFLOW_LABELS.specSplit],
            remove: [
              WORKFLOW_LABELS.readyForAgent,
              WORKFLOW_LABELS.agentWorking,
              WORKFLOW_LABELS.agentWaiting,
            ],
          });
          yield* releaseWorkingClaim(policy.repo, issue.number, run.id);
        }),
      );

      // `implement` has to estimate these, so a high count says the planning stage leaves lists out.
      const unlisted = created.filter((c) => extractPlannedFiles(c.body).length === 0);
      const unlistedNote =
        unlisted.length > 0
          ? `\nTickets with no planned files, estimated when they start: ${unlisted.map((c) => `#${c.number}`).join(", ")}`
          : "";
      yield* step(
        "record-to-tickets-note",
        { returns: Schema.Void },
        recordRunNote(policy.id, {
          runId: run.id,
          repo: policy.repo,
          stage: "to-tickets",
          targetRef: `#${issue.number}`,
          outcome: `created:${created.length}${duplicateLines.length > 0 ? `,skipped-duplicate:${duplicateLines.length}` : ""}`,
          notes: `${plan.runNotes || plan.summary.slice(0, 400)}${unlistedNote}`,
          fixRounds: 0,
        }),
      );

      // Start implement for every newly unblocked sub-issue.
      if (registry.implement) {
        const implWorkflow = registry.implement;
        yield* step(
          "queue-unblocked-sub-issues",
          { returns: Schema.Void, retry: { times: 2, schedule: Schedule.exponential("2 seconds") } },
          Effect.gen(function* () {
            const isHeldByOverlap = createStartCheck(policy);
            for (const ticket of created) {
              if (!ticket.unblocked) continue;
              const activeImpl = yield* runs({
                workflow: implWorkflow,
                keyPrefix: `implement/${policy.repo}#${ticket.number}/`,
                limit: 10,
              });
              if (
                activeImpl.some(
                  (r) => r.status === "running" || r.status === "waiting" || r.status === "paused",
                )
              ) {
                continue;
              }
              if (yield* isHeldByOverlap(ticket)) continue;
              yield* start(
                implWorkflow,
                { repo: policy.repo, issueNumber: ticket.number, reason: "to-tickets" },
                {
                  key: `implement/${policy.repo}#${ticket.number}/created`,
                  subject: ticket.url,
                },
              );
            }
          }),
        );
      }

      return { parentIssue: issue.number, createdCount: created.length };
    }),
  );
}
