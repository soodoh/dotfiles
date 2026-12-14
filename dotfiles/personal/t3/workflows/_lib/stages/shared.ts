import { type ModelTier, type ProviderRouteId, RouteDecisionSchema, selectModelForStage } from "../routing.ts";

export interface IssueTargetPayload {
  readonly repo: string;
  readonly issueNumber: number;
  readonly reason?: string;
  readonly preferredProvider?: ProviderRouteId;
}

export interface PrTargetPayload {
  readonly repo: string;
  readonly prNumber: number;
  readonly headSha?: string;
  readonly implementThreadId?: string;
  readonly reason?: string;
}

export interface WorkflowRegistry {
  triage?: T3WorkflowTypes.WorkflowDefinition<IssueTargetPayload, unknown>;
  toTickets?: T3WorkflowTypes.WorkflowDefinition<IssueTargetPayload, unknown>;
  implement?: T3WorkflowTypes.WorkflowDefinition<IssueTargetPayload, unknown>;
  prLifecycle?: T3WorkflowTypes.WorkflowDefinition<PrTargetPayload, unknown>;
  sweep?: T3WorkflowTypes.WorkflowDefinition<T3WorkflowTypes.TickPayload, unknown>;
  retro?: T3WorkflowTypes.WorkflowDefinition<T3WorkflowTypes.TickPayload, unknown>;
  archReview?: T3WorkflowTypes.WorkflowDefinition<T3WorkflowTypes.TickPayload, unknown>;
  dispatcher?: T3WorkflowTypes.WorkflowDefinition<T3WorkflowTypes.TickPayload, unknown>;
  smoke?: T3WorkflowTypes.WorkflowDefinition<
    { readonly provider?: ProviderRouteId; readonly repo?: string },
    unknown
  >;
}

export function IssueTargetPayloadSchema() {
  return Schema.Struct({
    repo: Schema.String,
    issueNumber: Schema.Number,
    reason: Schema.optional(Schema.String),
    preferredProvider: Schema.optional(Schema.Literals(["claudeAgent", "antigravity"])),
  });
}

export function PrTargetPayloadSchema() {
  return Schema.Struct({
    repo: Schema.String,
    prNumber: Schema.Number,
    headSha: Schema.optional(Schema.String),
    implementThreadId: Schema.optional(Schema.String),
    reason: Schema.optional(Schema.String),
  });
}

export function runAgentWithFallback<A>(input: {
  readonly name: string;
  readonly tier: ModelTier;
  readonly seed: string;
  readonly preferredProvider?: ProviderRouteId;
  readonly project?: string;
  readonly thread?: T3WorkflowTypes.AgentThread;
  readonly brief: string;
  readonly returns: T3WorkflowTypes.SchemaCodec<A>;
  readonly workspace?: T3WorkflowTypes.WorkspaceStrategy;
  readonly runtimeMode?: T3WorkflowTypes.RuntimeMode;
  readonly interactionMode?: T3WorkflowTypes.InteractionMode;
  readonly title?: string;
  readonly issue?: T3WorkflowTypes.IssueAddressByUrl;
  readonly timeout?: string;
}): T3WorkflowTypes.Effect<
  | { readonly outcome: "done"; readonly value: A; readonly thread: T3WorkflowTypes.AgentThread }
  | { readonly outcome: "failed"; readonly reason: string; readonly thread?: T3WorkflowTypes.AgentThread }
> {
  return Effect.gen(function* () {
    const { step, agent } = T3;

    // Continued threads keep their original model/project/modes; don't pass new-thread options.
    if (input.thread) {
      return yield* agent.try(input.name, {
        thread: input.thread,
        brief: input.brief,
        returns: input.returns,
        timeout: input.timeout ?? "45 minutes",
      });
    }

    const route = yield* step(
      `${input.name}-route`,
      { returns: RouteDecisionSchema() },
      selectModelForStage(input.tier, input.seed, input.preferredProvider),
    );

    const primaryAttempt = yield* agent.try(input.name, {
      project: input.project,
      brief: input.brief,
      returns: input.returns,
      model: route.primary,
      workspace: input.workspace,
      runtimeMode: input.runtimeMode,
      interactionMode: input.interactionMode,
      title: input.title,
      issue: input.issue,
      timeout: input.timeout ?? "45 minutes",
    });

    if (primaryAttempt.outcome === "done" || !route.fallback) {
      return primaryAttempt;
    }

    return yield* agent.try(`${input.name}-fallback`, {
      project: input.project,
      brief: input.brief,
      returns: input.returns,
      model: route.fallback,
      workspace: input.workspace,
      runtimeMode: input.runtimeMode,
      interactionMode: input.interactionMode,
      title: input.title ? `${input.title} (fallback)` : undefined,
      issue: input.issue,
      timeout: input.timeout ?? "45 minutes",
    });
  });
}
