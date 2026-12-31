import type { OperatorDecisionRecord } from "./prompts.ts";

/** Cap on stored ask question context so long agent errors never crowd out decision notes. */
export const MAX_OPERATOR_DECISION_QUESTION_CHARS = 500;

export function operatorDecisionsKey(policyId: string, prNumber: number): string {
  return `pr-operator-decisions/${policyId}/${prNumber}`;
}

export function OperatorDecisionSchema() {
  return Schema.Struct({
    stage: Schema.String,
    choice: Schema.String,
    note: Schema.String,
    question: Schema.optional(Schema.String),
    answeredAt: Schema.optional(Schema.String),
    answeredBy: Schema.optional(Schema.String),
  });
}

/** Builds a persisted decision record from a workflow `ask(...)` answer, or null when the note is blank. */
export function buildOperatorDecisionRecord(
  stage: string,
  answer: T3WorkflowTypes.AskAnswer,
  question: string,
): OperatorDecisionRecord | null {
  const note = answer.reason?.trim() ?? "";
  if (!note) return null;
  const normalizedQuestion = question.replace(/\s+/g, " ").trim();
  const boundedQuestion =
    normalizedQuestion.length > MAX_OPERATOR_DECISION_QUESTION_CHARS
      ? `${normalizedQuestion.slice(0, MAX_OPERATOR_DECISION_QUESTION_CHARS - 3)}...`
      : normalizedQuestion;
  return {
    stage,
    choice: answer.choice,
    note,
    ...(boundedQuestion ? { question: boundedQuestion } : {}),
    ...(answer.answeredAt ? { answeredAt: answer.answeredAt } : {}),
    ...(answer.answeredBy ? { answeredBy: answer.answeredBy } : {}),
  };
}

function isSameOperatorDecision(a: OperatorDecisionRecord, b: OperatorDecisionRecord): boolean {
  return (
    a.stage === b.stage &&
    a.choice === b.choice &&
    a.note === b.note &&
    a.question === b.question &&
    a.answeredAt === b.answeredAt &&
    a.answeredBy === b.answeredBy
  );
}

/**
 * Appends `entry` under `pr-operator-decisions/<policyId>/<prNumber>` inside a store transaction,
 * skipping an identical record so a retry after `set` (before journaling) never stores it twice.
 */
export function appendOperatorDecision(
  policyId: string,
  prNumber: number,
  entry: OperatorDecisionRecord,
): T3WorkflowTypes.Effect<void> {
  return T3.store.transaction(
    Effect.gen(function* () {
      const storeEntry = T3.store.entry(
        operatorDecisionsKey(policyId, prNumber),
        Schema.Array(OperatorDecisionSchema()),
      );
      const saved = yield* storeEntry.get;
      const existing = Option.isSome(saved) ? saved.value : [];
      if (existing.some((item) => isSameOperatorDecision(item, entry))) return;
      yield* storeEntry.set([...existing, entry]);
    }),
  );
}
