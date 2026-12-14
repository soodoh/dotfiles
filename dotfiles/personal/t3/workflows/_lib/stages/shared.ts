import {
  checkRouteForStage,
  formatSleepDuration,
  isQuotaOrRateLimitError,
  MAX_QUOTA_WAIT_ROUNDS,
  PROVIDER_ROUTE_IDS,
  type ModelTier,
  type ProviderRouteId,
  QUOTA_RATE_LIMIT_COOLDOWN_MS,
  QUOTA_UNKNOWN_RESET_WAIT_MS,
  RouteCheckSchema,
  type RouteDecision,
} from "../routing.ts";
import {
  type ProvisionedWorktree,
  ProvisionedWorktreeSchema,
  provisionWritableWorktree,
  removeWritableWorktree,
  type WritableWorktreeSpec,
} from "../worktree.ts";

/**
 * Extended auto-resume schedule for paused workflow runs.
 * Covers > 7 hours (well beyond a 5-hour quota window or transient outage, unlike T3's
 * 105-minute default) and automatically wakes already-paused runs that hit the 3-pause cap.
 */
export const WORKFLOW_RESUME_AFTER: ReadonlyArray<string> = [
  "5 minutes",
  "15 minutes",
  "30 minutes",
  "30 minutes",
  "1 hour",
  "1 hour",
  "1 hour",
  "1 hour",
  "1 hour",
  "1 hour",
];

const MAX_RATE_LIMIT_AGENT_RETRIES = 2;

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
    preferredProvider: Schema.optional(Schema.Literals(PROVIDER_ROUTE_IDS)),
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

function waitForAvailableRoute(input: {
  readonly stepPrefix: string;
  readonly tier: ModelTier;
  readonly seed: string;
  readonly preferredProvider?: ProviderRouteId;
  readonly minInitialSleepMs?: number;
}): T3WorkflowTypes.Effect<RouteDecision> {
  return Effect.gen(function* () {
    const { step, sleep } = T3;
    let cooledDown = false;

    for (let attempt = 1; attempt <= MAX_QUOTA_WAIT_ROUNDS; attempt++) {
      const stepName = attempt === 1 ? `${input.stepPrefix}-route` : `${input.stepPrefix}-route-${attempt}`;
      const check = yield* step(
        stepName,
        { returns: RouteCheckSchema() },
        checkRouteForStage(input.tier, input.seed, input.preferredProvider),
      );

      if (check.primary !== null) {
        if (input.minInitialSleepMs && !cooledDown) {
          cooledDown = true;
          yield* sleep(
            `${input.stepPrefix}-quota-wait-${attempt}`,
            formatSleepDuration(input.minInitialSleepMs),
          );
          continue;
        }
        return {
          primary: check.primary,
          fallback: check.fallback,
          readings: check.readings,
        };
      }

      if (attempt >= MAX_QUOTA_WAIT_ROUNDS) {
        return yield* Effect.fail(
          new Error(check.waitReason ?? "Timed out waiting for available model quota"),
        );
      }

      cooledDown = true;
      yield* sleep(
        `${input.stepPrefix}-quota-wait-${attempt}`,
        formatSleepDuration(check.waitMs ?? QUOTA_UNKNOWN_RESET_WAIT_MS),
      );
    }

    return yield* Effect.fail(new Error("Timed out waiting for available model quota"));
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
  readonly writableWorktree?: WritableWorktreeSpec;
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
    const { agent } = T3;

    // Continued threads keep their original model/project/modes; don't pass new-thread options.
    if (input.thread) {
      let attempt = yield* agent.try(input.name, {
        thread: input.thread,
        brief: input.brief,
        returns: input.returns,
        timeout: input.timeout ?? "45 minutes",
      });

      for (let retry = 1; retry <= MAX_RATE_LIMIT_AGENT_RETRIES; retry++) {
        if (attempt.outcome === "done" || !isQuotaOrRateLimitError(attempt.reason)) {
          return attempt;
        }
        yield* waitForAvailableRoute({
          stepPrefix: `${input.name}-retry-${retry}`,
          tier: input.tier,
          seed: `${input.seed}:retry:${retry}`,
          preferredProvider: input.preferredProvider,
          minInitialSleepMs: QUOTA_RATE_LIMIT_COOLDOWN_MS,
        });
        attempt = yield* agent.try(`${input.name}-retry-${retry}`, {
          thread: input.thread,
          brief: input.brief,
          returns: input.returns,
          timeout: input.timeout ?? "45 minutes",
        });
      }
      return attempt;
    }

    type FreshLaunchAttempt =
      | {
          readonly outcome: "done";
          readonly value: A;
          readonly thread: T3WorkflowTypes.AgentThread;
        }
      | {
          readonly outcome: "failed";
          readonly reason: string;
          readonly thread?: T3WorkflowTypes.AgentThread;
          readonly provisioningFailed?: boolean;
        };

    const launchFreshAgent = (
      agentStepName: string,
      model: T3WorkflowTypes.AgentModel,
      title: string | undefined,
    ): T3WorkflowTypes.Effect<FreshLaunchAttempt> =>
      Effect.gen(function* () {
        let workspace = input.workspace;
        let provisioned: ProvisionedWorktree | undefined;
        if (input.writableWorktree && input.project) {
          const provisionAttempt = yield* T3.step.try(
            `${agentStepName}-worktree`,
            {
              returns: ProvisionedWorktreeSchema(),
              retry: { times: 2, schedule: Schedule.exponential("3 seconds") },
            },
            provisionWritableWorktree({
              projectPath: input.project,
              stage: input.writableWorktree.stage,
              baseBranch: input.writableWorktree.baseBranch,
              branchSlug: input.writableWorktree.branchSlug,
            }),
          );
          if (provisionAttempt.outcome === "failed") {
            return {
              outcome: "failed" as const,
              reason: `worktree provisioning failed: ${provisionAttempt.reason}`,
              provisioningFailed: true,
            };
          }
          provisioned = provisionAttempt.value;
          workspace = {
            type: "existing_worktree" as const,
            worktreePath: provisioned.worktreePath,
            branch: provisioned.branch,
          };
        }

        const agentAttempt = yield* agent.try(agentStepName, {
          project: input.project,
          brief: input.brief,
          returns: input.returns,
          model,
          workspace,
          runtimeMode: input.runtimeMode,
          interactionMode: input.interactionMode,
          title,
          issue: input.issue,
          timeout: input.timeout ?? "45 minutes",
        });

        // Clean up immediately when an attempt fails so rate-limit sleeps or quota timeouts never leak worktrees.
        if (agentAttempt.outcome !== "done" && provisioned && input.project) {
          yield* T3.step.try(
            `${agentStepName}-worktree-cleanup`,
            { returns: Schema.Void },
            removeWritableWorktree(input.project, provisioned),
          );
        }
        return agentAttempt;
      });

    const runFreshAttempt = (stepPrefix: string, seed: string, minInitialSleepMs?: number) =>
      Effect.gen(function* () {
        const route = yield* waitForAvailableRoute({
          stepPrefix,
          tier: input.tier,
          seed,
          preferredProvider: input.preferredProvider,
          minInitialSleepMs,
        });

        const primaryAttempt = yield* launchFreshAgent(stepPrefix, route.primary, input.title);
        if (
          primaryAttempt.outcome === "done" ||
          primaryAttempt.provisioningFailed ||
          !route.fallback
        ) {
          return primaryAttempt;
        }

        return yield* launchFreshAgent(
          `${stepPrefix}-fallback`,
          route.fallback,
          input.title ? `${input.title} (fallback)` : undefined,
        );
      });

    let attempt = yield* runFreshAttempt(input.name, input.seed);
    for (let retry = 1; retry <= MAX_RATE_LIMIT_AGENT_RETRIES; retry++) {
      if (
        attempt.outcome === "done" ||
        attempt.provisioningFailed ||
        !isQuotaOrRateLimitError(attempt.reason)
      ) {
        break;
      }
      attempt = yield* runFreshAttempt(
        `${input.name}-retry-${retry}`,
        `${input.seed}:retry:${retry}`,
        QUOTA_RATE_LIMIT_COOLDOWN_MS,
      );
    }
    if (attempt.outcome === "failed") {
      return {
        outcome: "failed" as const,
        reason: attempt.reason,
        ...(attempt.thread ? { thread: attempt.thread } : {}),
      };
    }
    return attempt;
  });
}
