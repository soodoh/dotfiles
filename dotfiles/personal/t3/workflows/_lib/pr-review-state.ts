/**
 * Per-PR review state that outlives a single pr-lifecycle run: the review ledger (findings across
 * review rounds, so later rounds verify earlier findings instead of starting fresh) and the agent
 * fix budget (so a new head SHA, and with it a new run, never resets the rounds a PR has spent).
 * Pure functions only; pr-lifecycle persists the values in the workflow store.
 */

export type FindingSeverity = "blocking" | "advisory";

export interface ReviewFinding {
  readonly id: string;
  readonly severity: FindingSeverity;
  readonly file?: string;
  readonly line?: number;
  /** The concrete inputs or state that trigger the defect, and the wrong result. */
  readonly scenario: string;
  readonly fix: string;
}

/** Review output as journaled: plain strings before severities existed, finding objects since. */
export type RawReviewFindings = ReadonlyArray<string | ReviewFinding>;

/** `incomplete` means part of the diff went unreviewed; the workflow re-runs the review. */
export type ReportedReviewVerdict = "pass" | "changes" | "human" | "incomplete";
export type ReviewVerdict = Exclude<ReportedReviewVerdict, "incomplete">;

export type FixDispositionStatus = "fixed" | "disputed" | "out_of_scope";

export interface FixDisposition {
  readonly id: string;
  readonly status: FixDispositionStatus;
  readonly evidence: string;
}

export interface LedgerFinding extends ReviewFinding {
  /**
   * Once a later review omits it, a blocking finding is `resolved`. An advisory one is only
   * `not_reported`: advisory findings are capped and optional, so omission does not prove a fix.
   */
  readonly status: "open" | "resolved" | "not_reported";
  /** Review number (1-based, per PR) that first reported it. */
  readonly firstReview: number;
  /** Review-fix rounds that ran while it was an open blocking finding. */
  readonly fixAttempts: number;
  /** The fix agent's claim from the latest review-fix round, if it gave one. */
  readonly disposition?: { readonly status: FixDispositionStatus; readonly evidence: string };
}

export interface ReviewRiskRecord {
  readonly level: "low" | "medium" | "high";
  readonly rationale: string;
}

/**
 * A completed review of one head, reused when the run comes back to that unchanged head with the
 * same review context, or (for `changes` reviews with matching `baseRefName` and `contextKey`)
 * across clean base merges.
 */
export interface CachedReview {
  readonly headSha: string;
  /**
   * `reviewContextKey` of the spec context the review graded against; absent in reviews cached
   * before it existed, which match on the head alone.
   */
  readonly contextKey?: string;
  /** Target base branch when the review ran; absent in reviews cached before it existed. */
  readonly baseRefName?: string;
  readonly verdict: ReviewVerdict;
  readonly summary: string;
  readonly findings: ReadonlyArray<ReviewFinding>;
  readonly risk?: ReviewRiskRecord;
}

export interface ReviewLedger {
  /** Completed reviews of this PR so far. */
  readonly reviews: number;
  /** Head SHA of the latest completed review. */
  readonly reviewedSha: string;
  /** Provider of the first review; later rounds prefer it so the bar does not move between models. */
  readonly reviewerProvider?: string;
  readonly findings: ReadonlyArray<LedgerFinding>;
  /** Cleared whenever a review-fix round runs, so dispositions always reach a new review. */
  readonly lastReview?: CachedReview;
}

export interface NormalizedFindings {
  readonly findings: ReadonlyArray<ReviewFinding>;
  /** True when the review was journaled before severities existed (string findings). */
  readonly legacy: boolean;
}

/**
 * Normalizes review findings. Legacy string findings become blocking (the old reviewer only
 * listed what it wanted fixed). Missing or repeated ids get `R<review>-<n>` so the ledger can
 * track each finding.
 */
export function normalizeFindings(raw: RawReviewFindings, reviewNumber: number): NormalizedFindings {
  const legacy = raw.some((f) => typeof f === "string");
  const seen = new Set<string>();
  let next = 1;
  const freshId = () => {
    let id = `R${reviewNumber}-${next++}`;
    while (seen.has(id)) id = `R${reviewNumber}-${next++}`;
    return id;
  };
  const findings = raw.map((f): ReviewFinding => {
    const base: ReviewFinding =
      typeof f === "string" ? { id: "", severity: "blocking", scenario: f, fix: "" } : f;
    const requested = base.id.trim();
    const id = requested && !seen.has(requested) ? requested : freshId();
    seen.add(id);
    return { ...base, id };
  });
  return { findings, legacy };
}

/**
 * The verdict the workflow acts on. Blocking findings always mean `changes`, and `changes` whose
 * findings are all advisory becomes `pass`; `human` and `incomplete` pass through. A review with
 * no findings keeps its reported verdict: a `changes` that put its objection only in the summary
 * must not fail open into a merge. A legacy (string findings) review keeps its journaled verdict
 * so a replayed run takes the path it took before.
 */
export function deriveReviewVerdict(
  reported: ReportedReviewVerdict,
  normalized: NormalizedFindings,
): ReportedReviewVerdict {
  if (reported === "human" || reported === "incomplete" || normalized.legacy) return reported;
  if (normalized.findings.length === 0) return reported;
  return normalized.findings.some((f) => f.severity === "blocking") ? "changes" : "pass";
}

export const blockingFindings = (findings: ReadonlyArray<ReviewFinding>) =>
  findings.filter((f) => f.severity === "blocking");

export const advisoryFindings = (findings: ReadonlyArray<ReviewFinding>) =>
  findings.filter((f) => f.severity === "advisory");

/**
 * Folds a completed review into the ledger. A finding reported again keeps its fix history;
 * open findings the review no longer reports become `resolved` (blocking) or `not_reported`
 * (advisory).
 */
export function recordReview(
  previous: ReviewLedger | undefined,
  review: {
    readonly headSha: string;
    readonly provider?: string;
    readonly verdict: ReviewVerdict;
    readonly summary: string;
    readonly findings: ReadonlyArray<ReviewFinding>;
    readonly risk?: ReviewRiskRecord;
    /** `reviewContextKey` of the context the review saw. */
    readonly contextKey?: string;
    /** Target base branch when the review ran. */
    readonly baseRefName?: string;
    /** False for legacy reviews, which are never reused. */
    readonly cacheable: boolean;
  },
): ReviewLedger {
  const reviews = (previous?.reviews ?? 0) + 1;
  const reported = new Map(review.findings.map((f) => [f.id, f]));
  const findings: LedgerFinding[] = [];
  for (const prior of previous?.findings ?? []) {
    const again = reported.get(prior.id);
    if (again) {
      // A closed finding that comes back starts without the fixer's claim from back then.
      const { disposition, ...priorRest } = prior;
      const kept = prior.status === "open" && disposition ? { disposition } : {};
      findings.push({ ...priorRest, ...kept, ...again, status: "open" });
      reported.delete(prior.id);
    } else if (prior.status === "open") {
      findings.push({ ...prior, status: prior.severity === "blocking" ? "resolved" : "not_reported" });
    } else {
      findings.push(prior);
    }
  }
  for (const fresh of reported.values()) {
    findings.push({ ...fresh, status: "open", firstReview: reviews, fixAttempts: 0 });
  }
  const reviewerProvider = previous?.reviewerProvider ?? review.provider;
  return {
    reviews,
    reviewedSha: review.headSha,
    ...(reviewerProvider ? { reviewerProvider } : {}),
    findings,
    ...(review.cacheable
      ? {
          lastReview: {
            headSha: review.headSha,
            ...(review.contextKey ? { contextKey: review.contextKey } : {}),
            ...(review.baseRefName ? { baseRefName: review.baseRefName } : {}),
            verdict: review.verdict,
            summary: review.summary,
            findings: review.findings,
            ...(review.risk ? { risk: review.risk } : {}),
          },
        }
      : {}),
  };
}

/**
 * Records a review-fix round: every open blocking finding has now had one more fix attempt and
 * carries the fixer's latest disposition (or none). Drops the cached review so the next review
 * sees the dispositions even when the fixer committed nothing.
 */
export function recordFixRound(
  ledger: ReviewLedger,
  dispositions: ReadonlyArray<FixDisposition> | undefined,
): ReviewLedger {
  const byId = new Map((dispositions ?? []).map((d) => [d.id, d]));
  const { lastReview: _dropped, ...rest } = ledger;
  return {
    ...rest,
    findings: ledger.findings.map((f) => {
      if (f.status !== "open" || f.severity !== "blocking") return f;
      const disposition = byId.get(f.id);
      const { disposition: _old, ...withoutDisposition } = f;
      return {
        ...withoutDisposition,
        fixAttempts: f.fixAttempts + 1,
        ...(disposition ? { disposition: { status: disposition.status, evidence: disposition.evidence } } : {}),
      };
    }),
  };
}

/**
 * Stable key for the spec context a review grades against (linked issues and their comments),
 * so an owner's answer on the issue gets a fresh review even when the head did not move.
 */
export function reviewContextKey(linkedIssueContext: string): string {
  // FNV-1a, 32-bit: a cache key, not a security boundary.
  let hash = 0x811c9dc5;
  for (let i = 0; i < linkedIssueContext.length; i++) {
    hash ^= linkedIssueContext.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `${linkedIssueContext.length.toString(36)}-${hash.toString(36)}`;
}

/**
 * The cached review for this head, if the last completed review saw exactly this head and the
 * same linked-issue context.
 */
export function cachedReviewFor(
  ledger: ReviewLedger | undefined,
  headSha: string,
  contextKey?: string,
): CachedReview | undefined {
  const last = ledger?.lastReview;
  if (!last || last.headSha !== headSha) return undefined;
  if (last.contextKey !== undefined && contextKey !== undefined && last.contextKey !== contextKey) {
    return undefined;
  }
  return last;
}

/**
 * The cached `changes` review when the caller has only to verify a clean base merge onto
 * `last.headSha`. Unlike `cachedReviewFor`, head changes fail closed unless `baseRefName` and
 * `contextKey` are both recorded and match.
 */
export function cachedChangesReviewForBaseMerge(
  ledger: ReviewLedger | undefined,
  headSha: string,
  baseRefName: string,
  contextKey: string,
): CachedReview | undefined {
  const last = ledger?.lastReview;
  if (!last || last.verdict !== "changes" || last.headSha === headSha) return undefined;
  if (!last.baseRefName || last.baseRefName !== baseRefName) return undefined;
  if (!last.contextKey || last.contextKey !== contextKey) return undefined;
  return last;
}

export type ReviewBudgetDecision =
  | { readonly action: "fix" }
  | { readonly action: "auto_grant"; readonly reason: string }
  | { readonly action: "escalate"; readonly reason: string };

/**
 * What to do with a `changes` review, given the ledger that already includes it:
 * - a blocking finding the fixer disputed (or called out of scope) and the reviewer re-asserted
 *   escalates at once: another round would only repeat the disagreement;
 * - within budget, fix;
 * - over budget, grant another round automatically while the review converges: no blocking
 *   finding has survived two fixes, at most 2 blocking findings are new, and the PR is under
 *   `hardCap` review-fix rounds;
 * - otherwise escalate.
 */
export function decideReviewBudget(input: {
  readonly ledger: ReviewLedger;
  readonly reviewFixesUsed: number;
  readonly maxReviewFixes: number;
  readonly hardCap: number;
}): ReviewBudgetDecision {
  const open = input.ledger.findings.filter((f) => f.status === "open" && f.severity === "blocking");
  const ids = (fs: ReadonlyArray<LedgerFinding>) => fs.map((f) => f.id).join(", ");

  const reasserted = open.filter(
    (f) => f.disposition?.status === "disputed" || f.disposition?.status === "out_of_scope",
  );
  if (reasserted.length > 0) {
    return { action: "escalate", reason: `reviewer re-asserted findings the fixer disputed: ${ids(reasserted)}` };
  }
  if (input.reviewFixesUsed < input.maxReviewFixes) return { action: "fix" };
  if (input.reviewFixesUsed >= input.hardCap) {
    return { action: "escalate", reason: `hard cap of ${input.hardCap} review-fix rounds reached` };
  }
  const survivors = open.filter((f) => f.fixAttempts >= 2);
  if (survivors.length > 0) {
    return { action: "escalate", reason: `findings survived two fixes: ${ids(survivors)}` };
  }
  const unattempted = open.filter((f) => f.fixAttempts === 0);
  if (unattempted.length > 2) {
    return {
      action: "escalate",
      reason: `${unattempted.length} new blocking findings; the review is not converging`,
    };
  }
  return {
    action: "auto_grant",
    reason:
      unattempted.length === open.length
        ? `every earlier blocking finding is fixed; ${unattempted.length} new`
        : `converging: no finding survived two fixes; ${unattempted.length} new`,
  };
}

function findingLocation(f: Pick<ReviewFinding, "file" | "line">): string {
  if (!f.file) return "";
  return `\`${f.file}${f.line !== undefined ? `:${f.line}` : ""}\` `;
}

/** One-line Markdown rendering of a finding for PR comments, asks, and briefs. */
export function formatFinding(f: ReviewFinding): string {
  const fix = f.fix.trim() ? ` Fix: ${f.fix.trim()}` : "";
  return `[${f.id}] ${findingLocation(f)}${f.scenario.trim()}${fix}`;
}

/** The advisory findings as a fix brief lists them, or "" when there are none. `note` goes above the list. */
export function formatAdvisorySection(findings: ReadonlyArray<ReviewFinding>, note = ""): string {
  const advisory = advisoryFindings(findings);
  if (advisory.length === 0) return "";
  const list = advisory.map((f) => `- ${formatFinding(f)}`).join("\n");
  return ["#### Advisory findings (optional)", note, list].filter(Boolean).join("\n");
}

/** PR comment body for a completed review. */
export function formatReviewComment(input: {
  readonly verdict: ReviewVerdict;
  readonly summary: string;
  readonly riskLine: string;
  readonly findings: ReadonlyArray<ReviewFinding>;
  readonly resolvedIds?: ReadonlyArray<string>;
  readonly notReportedIds?: ReadonlyArray<string>;
}): string {
  const sections = [`### Agent Review (${input.verdict})`, input.summary];
  if (input.riskLine) sections.push(input.riskLine);
  const blocking = blockingFindings(input.findings);
  const advisory = advisoryFindings(input.findings);
  if (blocking.length > 0) {
    sections.push(`**Blocking findings:**\n${blocking.map((f) => `- ${formatFinding(f)}`).join("\n")}`);
  }
  if (advisory.length > 0) {
    sections.push(
      `**Advisory (non-blocking):**\n${advisory.map((f) => `- ${formatFinding(f)}`).join("\n")}`,
    );
  }
  if (input.resolvedIds && input.resolvedIds.length > 0) {
    sections.push(`**Resolved since the last review:** ${input.resolvedIds.join(", ")}`);
  }
  if (input.notReportedIds && input.notReportedIds.length > 0) {
    sections.push(`**No longer reported:** ${input.notReportedIds.join(", ")}`);
  }
  return sections.join("\n\n");
}

/** Ids that were open before this review and that it closed, by how it closed them. */
export function newlyClosedIds(previous: ReviewLedger | undefined, next: ReviewLedger) {
  const wasOpen = new Set((previous?.findings ?? []).filter((f) => f.status === "open").map((f) => f.id));
  const closedAs = (status: LedgerFinding["status"]) =>
    next.findings.filter((f) => f.status === status && wasOpen.has(f.id)).map((f) => f.id);
  return { resolvedIds: closedAs("resolved"), notReportedIds: closedAs("not_reported") };
}

/** Ledger rendering for review and fix briefs: open findings first, with the fixer's claims. */
export function formatLedger(ledger: ReviewLedger): string {
  const describe = (f: LedgerFinding) => {
    const facts = [
      f.severity,
      f.status,
      `first reported in review ${f.firstReview}`,
      ...(f.fixAttempts > 0 ? [`fix attempts: ${f.fixAttempts}`] : []),
    ];
    const claim = f.disposition
      ? `\n  Fixer's claim (${f.disposition.status}; verify it, do not trust it): ${f.disposition.evidence.trim() || "(no evidence given)"}`
      : "";
    return `- ${formatFinding(f)} (${facts.join(", ")})${claim}`;
  };
  const open = ledger.findings.filter((f) => f.status === "open");
  const notReported = ledger.findings.filter((f) => f.status === "not_reported");
  const resolved = ledger.findings.filter((f) => f.status === "resolved");
  const lines = [
    open.length > 0 ? open.map(describe).join("\n") : "- (no open findings)",
    ...(notReported.length > 0
      ? [`No longer reported (advisory, not confirmed fixed):\n${notReported.map(describe).join("\n")}`]
      : []),
    ...(resolved.length > 0 ? [`Resolved earlier: ${resolved.map((f) => f.id).join(", ")}`] : []),
  ];
  return lines.join("\n");
}

/** Agent fix rounds a PR has spent and been granted, across every lifecycle run for it. */
export interface PrFixBudget {
  readonly ciFixesUsed: number;
  readonly reviewFixesUsed: number;
  readonly conflictFixesUsed: number;
  /** Extra rounds from operator `grant_round` answers and automatic review grants. */
  readonly ciGranted: number;
  readonly reviewGranted: number;
  readonly conflictGranted: number;
}

export const EMPTY_FIX_BUDGET: PrFixBudget = {
  ciFixesUsed: 0,
  reviewFixesUsed: 0,
  conflictFixesUsed: 0,
  ciGranted: 0,
  reviewGranted: 0,
  conflictGranted: 0,
};

/**
 * Extra rounds one grant adds so that exactly one more fix can run: an escalation raised while
 * budget remained (a re-asserted dispute) needs none.
 */
export function roundsToGrant(used: number, max: number): number {
  return Math.max(0, used + 1 - max);
}
