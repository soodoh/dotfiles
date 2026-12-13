import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UsageConfig } from "./config";
import type { Effects } from "./effects";
import type { FetchLike } from "./http";
import { resolvePaths } from "./paths";
import type { RunCommand } from "./providers/types";
import { UsageService } from "./service";

export const NOW = Date.UTC(2026, 11, 6, 12, 0, 0);

export type Route = (request: Request) => Response | Promise<Response>;

export function json(
	body: unknown,
	status = 200,
	headers: Record<string, string> = {},
) {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});
}

/** Routes keyed by "METHOD url-without-query-or-with"; records every request. */
export function fakeFetch(routes: Record<string, Route>) {
	const calls: Request[] = [];
	const fetch: FetchLike = async (input, init) => {
		const request = new Request(input, init);
		calls.push(request.clone());
		const key = `${request.method} ${request.url}`;
		const route = routes[key];
		if (!route) return json({ error: `unrouted ${key}` }, 599);
		return route(request);
	};
	return { fetch, calls };
}

export function recordingEffects() {
	const notifications: string[] = [];
	const opened: string[] = [];
	const effects: Effects = {
		openUrl(url) {
			opened.push(url);
		},
		notify(title, message) {
			notifications.push(`${title}: ${message}`);
		},
	};
	return { effects, notifications, opened };
}

export const CPA = "https://cpa.example";
export const MANAGEMENT_KEY = "management-key";
export const CPA_ENV = {
	CLIPROXYAPI_BASE_URL: `${CPA}/`,
	CLIPROXYAPI_MANAGEMENT_KEY: MANAGEMENT_KEY,
	CLIPROXYAPI_API_KEY: "client-key",
};

export type UpstreamCall = {
	authIndex: string;
	header: Record<string, string>;
	data?: string;
};
export type Upstream = (call: UpstreamCall) => Response | Promise<Response>;

/** A CLIProxyAPI management API whose `api-call` forwards to fake upstreams. */
export function cliproxyRoutes(options: {
	credentials?: () => unknown[];
	upstream?: Record<string, Upstream>;
	compatibility?: unknown;
	files?: Record<string, unknown>;
	credentialModels?: Record<string, unknown[]>;
	models?: unknown[];
	/** The catalog CLIProxyAPI serves Claude Code, with disguised ids. */
	claudeModels?: unknown[];
	cooldownResets?: string[];
}): Record<string, Route> {
	const management =
		(route: Route): Route =>
		(request) =>
			request.headers.get("authorization") === `Bearer ${MANAGEMENT_KEY}`
				? route(request)
				: json({ error: "unauthorized" }, 401);
	const routes: Record<string, Route> = {
		[`GET ${CPA}/v8/management/credentials`]: management(() =>
			json({ files: options.credentials?.() ?? [] }),
		),
		[`GET ${CPA}/v0/management/openai-compatibility`]: management(() =>
			json(options.compatibility ?? {}),
		),
		[`POST ${CPA}/v8/management/routing/cooldown/reset`]: management(
			async (request) => {
				const body = (await request.json()) as { auth_index: string };
				options.cooldownResets?.push(body.auth_index);
				return json({ status: "ok", auth_index: body.auth_index });
			},
		),
		[`POST ${CPA}/v8/management/requests/api-call`]: management(
			async (request) => {
				const call = (await request.json()) as {
					auth_index: string;
					method: string;
					url: string;
					header: Record<string, string>;
					data?: string;
				};
				const upstream = options.upstream?.[`${call.method} ${call.url}`];
				if (!upstream) return json({ status_code: 0, body: "" });
				const response = await upstream({
					authIndex: call.auth_index,
					header: call.header,
					data: call.data,
				});
				return json({
					status_code: response.status,
					header: Object.fromEntries(
						[...response.headers].map(([name, value]) => [name, [value]]),
					),
					body: await response.text(),
				});
			},
		),
		[`GET ${CPA}/v1/models`]: (request) =>
			json({
				data: request.headers.get("user-agent")?.startsWith("claude-cli/")
					? (options.claudeModels ?? [])
					: (options.models ?? []),
			}),
	};
	for (const [name, file] of Object.entries(options.files ?? {})) {
		routes[
			`GET ${CPA}/v8/management/credentials/download?name=${encodeURIComponent(name)}`
		] = management(() => json(file));
	}
	for (const [name, models] of Object.entries(options.credentialModels ?? {})) {
		routes[
			`GET ${CPA}/v0/management/auth-files/models?name=${encodeURIComponent(name)}`
		] = management(() => json({ models }));
	}
	return routes;
}

export function credential(
	provider: string,
	authIndex: string,
	extra: Record<string, unknown> = {},
) {
	return {
		auth_index: authIndex,
		name: `${provider}-${authIndex}.json`,
		provider,
		email: `${authIndex}@example.com`,
		disabled: false,
		requires_sign_in: false,
		...extra,
	};
}

export function tempService(options: {
	providers: UsageConfig["providers"];
	routes: Record<string, Route>;
	env?: Record<string, string>;
	settings?: UsageConfig["settings"];
	runCommand?: RunCommand;
	now?: () => number;
}) {
	const root = mkdtempSync(join(tmpdir(), "ai-usage-test-"));
	const paths = resolvePaths({
		HOME: root,
		XDG_STATE_HOME: join(root, "state"),
		XDG_CACHE_HOME: join(root, "cache"),
		XDG_CONFIG_HOME: join(root, "config"),
	});
	const { fetch, calls } = fakeFetch(options.routes);
	const { effects, notifications, opened } = recordingEffects();
	let clock = NOW;
	const env: Record<string, string> = options.env ?? { ...CPA_ENV };
	if (!("HOME" in env)) env.HOME = root;
	const service = new UsageService({
		paths,
		config: {
			providers: options.providers,
			refreshMinutes: 5,
			settings: options.settings ?? {},
			warnings: [],
		},
		env,
		fetch,
		runCommand:
			options.runCommand ??
			(async () => ({ exitCode: 1, stdout: "", stderr: "no command mocked" })),
		effects,
		now: options.now ?? (() => clock),
		timeZone: "UTC",
	});
	return {
		root,
		service,
		paths,
		calls,
		notifications,
		opened,
		advance(ms: number) {
			clock += ms;
		},
		mode(path: string) {
			return statSync(path).mode & 0o777;
		},
		cleanup() {
			rmSync(root, { recursive: true, force: true });
		},
	};
}
