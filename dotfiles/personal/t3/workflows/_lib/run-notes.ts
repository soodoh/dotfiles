import { RETRO_THRESHOLDS } from "./config.ts";

export interface RunNoteRecord {
  readonly runId: string;
  readonly repo: string;
  readonly stage: "triage" | "to-tickets" | "implement" | "review" | "fix";
  readonly targetRef: string;
  readonly outcome: string;
  readonly notes: string;
  readonly fixRounds: number;
  readonly createdAt: string;
}

export interface RetroWatermark {
  readonly lastRetroAt: string;
  readonly lastRunNoteKey: string;
}

export interface DismissedFinding {
  readonly fingerprint: string;
  readonly title: string;
  readonly dismissedAt: string;
}

export function RunNoteSchema() {
  return Schema.Struct({
    runId: Schema.String,
    repo: Schema.String,
    stage: Schema.Literals(["triage", "to-tickets", "implement", "review", "fix"]),
    targetRef: Schema.String,
    outcome: Schema.String,
    notes: Schema.String,
    fixRounds: Schema.Number,
    createdAt: Schema.String,
  });
}

export function RetroWatermarkSchema() {
  return Schema.Struct({
    lastRetroAt: Schema.String,
    lastRunNoteKey: Schema.String,
  });
}

export function DismissedFindingSchema() {
  return Schema.Struct({
    fingerprint: Schema.String,
    title: Schema.String,
    dismissedAt: Schema.String,
  });
}

export function runNotePrefix(repoId: string): string {
  return `run-notes/${repoId}/`;
}

export function retroWatermarkKey(repoId: string): string {
  return `retro/watermark/${repoId}`;
}

export function dismissedPrefix(): string {
  return "retro/dismissed/";
}

export function findingFingerprint(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

/**
 * Pure predicate matching per-repo retro cadence:
 * due when >= 10 unreviewed `implement` runs OR (>= 1 unreviewed Run Note and
 * >= 7 days since the last retro, or since the oldest unreviewed Run Note on a fresh repo).
 */
export function isRetroDue(
  notes: ReadonlyArray<Pick<RunNoteRecord, "stage" | "createdAt">>,
  lastRetroAt: string | null,
  nowMs: number,
): boolean {
  if (notes.length === 0) return false;
  const implementCount = notes.filter((note) => note.stage === "implement").length;
  if (implementCount >= RETRO_THRESHOLDS.minImplementRuns) return true;

  const referenceIso = lastRetroAt ?? notes[0]?.createdAt ?? null;
  if (!referenceIso) return false;
  const refMs = Date.parse(referenceIso);
  if (!Number.isFinite(refMs)) return false;
  const ageDays = (nowMs - refMs) / (24 * 60 * 60 * 1000);
  return ageDays >= RETRO_THRESHOLDS.maxAgeDays;
}

export function isDismissedActive(dismissedAt: string, nowMs: number): boolean {
  const dismissedMs = Date.parse(dismissedAt);
  if (!Number.isFinite(dismissedMs)) return false;
  const ageDays = (nowMs - dismissedMs) / (24 * 60 * 60 * 1000);
  return ageDays < RETRO_THRESHOLDS.dismissCooldownDays;
}

/**
 * Must be called inside a `step` or `onEnd`.
 */
export function recordRunNote(
  repoId: string,
  note: Omit<RunNoteRecord, "createdAt">,
): T3WorkflowTypes.Effect<void> {
  return Effect.gen(function* () {
    const createdAt = new Date().toISOString();
    const key = `${runNotePrefix(repoId)}${createdAt}_${note.runId}`;
    const entry = T3.store.entry(key, RunNoteSchema());
    yield* entry.set({ ...note, createdAt });
  });
}

/**
 * Must be called inside a `step`.
 */
export function loadUnreviewedRunNotes(repoId: string): T3WorkflowTypes.Effect<{
  readonly notes: ReadonlyArray<{ readonly key: string; readonly value: RunNoteRecord }>;
  readonly watermark: RetroWatermark | null;
}> {
  return Effect.gen(function* () {
    const watermarkEntry = T3.store.entry(retroWatermarkKey(repoId), RetroWatermarkSchema());
    const watermarkOpt = yield* watermarkEntry.get;
    const watermark = Option.isSome(watermarkOpt) ? watermarkOpt.value : null;
    const all = yield* T3.store.entries(runNotePrefix(repoId), RunNoteSchema());
    const notes = watermark
      ? all.filter((item) => item.key > watermark.lastRunNoteKey)
      : all;
    return { notes, watermark };
  });
}
