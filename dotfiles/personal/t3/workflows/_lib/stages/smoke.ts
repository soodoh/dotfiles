import { getEnabledRepos, getRepoPolicy } from "../config.ts";
import { runGh } from "../exec.ts";
import {
  modelForRoute,
  PROVIDER_ROUTE_IDS,
  type ProviderRouteId,
  ACTIVE_ROUTES,
  ROUTE_CATALOG,
  RouteDecisionSchema,
  selectModelForStage,
} from "../routing.ts";
import { resolveAgentQuiet } from "./shared.ts";

export function registerSmokeWorkflow() {
  const { workflow, step, agent, title, tags, stop } = T3;

  const SmokePayloadSchema = Schema.Struct({
    provider: Schema.optional(Schema.Literals(PROVIDER_ROUTE_IDS)),
    repo: Schema.optional(Schema.String),
  });

  const SmokeReplySchema = Schema.Struct({
    ok: Schema.Boolean,
    echo: Schema.String,
  });

  return workflow(
    "smoke",
    {
      version: 1,
      payload: SmokePayloadSchema,
      concurrency: 1,
    },
    Effect.fn(function* (payload: { readonly provider?: ProviderRouteId; readonly repo?: string }) {
      const targetPolicy =
        (payload.repo ? getRepoPolicy(payload.repo) : getEnabledRepos()[0]) ?? getEnabledRepos()[0];
      if (!targetPolicy) {
        return yield* stop("No target repository available for smoke check");
      }

      yield* title(`Smoke ${payload.provider ?? "all"} (${targetPolicy.id})`);
      yield* tags(["smoke", targetPolicy.id]);

      const ghStatus = yield* step(
        "check-gh-auth",
        { returns: Schema.String },
        Effect.gen(function* () {
          const res = yield* runGh(["auth", "status"]);
          return (res.stdout || res.stderr).trim().slice(0, 500);
        }),
      );

      const routingCheck = yield* step(
        "check-routing",
        { returns: RouteDecisionSchema() },
        selectModelForStage("standard", "smoke", payload.provider),
      );

      const routesToTest = payload.provider
        ? ROUTE_CATALOG.filter((r) => r.id === payload.provider)
        : ACTIVE_ROUTES;

      const results: Array<{
        readonly provider: string;
        readonly model: string;
        readonly outcome: string;
        readonly detail: string;
      }> = [];

      for (const route of routesToTest) {
        const model = modelForRoute(route, "standard");
        const timeout = "5 minutes";
        const quiet = resolveAgentQuiet({ timeout, model });
        const attempt = yield* agent.try(`smoke-${route.id}`, {
          project: targetPolicy.projectPath,
          model,
          brief: `Smoke check: do NOT edit any files. Return { "ok": true, "echo": "${route.id}" }.`,
          returns: SmokeReplySchema,
          workspace: {
            type: "worktree",
            baseRef: `origin/${targetPolicy.defaultBranch}`,
            startFromOrigin: true,
          },
          interactionMode: "default",
          runtimeMode: "full-access",
          title: `Smoke ${route.id}`,
          timeout,
          ...(quiet !== undefined ? { quiet } : {}),
        });
        results.push({
          provider: route.id,
          model: model.model,
          outcome: attempt.outcome,
          detail: attempt.outcome === "done" ? attempt.value.echo : attempt.reason,
        });
      }

      return {
        repo: targetPolicy.repo,
        ghStatus,
        usageReadings: routingCheck.readings,
        results,
      };
    }),
  );
}
