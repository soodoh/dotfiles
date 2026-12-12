import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tryLock } from "./lock";
import {
	CPA,
	CPA_ENV,
	cliproxyRoutes,
	credential,
	json,
	NOW,
	tempService,
	type UpstreamCall,
} from "./test-support";

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

const USAGE = "GET https://chatgpt.com/backend-api/wham/usage";
const CREDITS =
	"GET https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";
const CONSUME =
	"POST https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume";
const COPILOT = "GET https://api.github.com/copilot_internal/user";

const usage = (used: number) => ({
	plan_type: "pro",
	rate_limit: {
		primary_window: {
			used_percent: used,
			limit_window_seconds: 604800,
			reset_at: NOW / 1000 + 2 * 86400,
		},
	},
});
const byAccount =
	(values: Record<string, number>) =>
	({ authIndex }: UpstreamCall) =>
		json(usage(values[authIndex] ?? 0));

function setup(options: Parameters<typeof tempService>[0]) {
	const harness = tempService(options);
	cleanups.push(harness.cleanup);
	return harness;
}

describe("refresh through CLIProxyAPI", () => {
	test("reads every account with its stored token server-side, never locally", async () => {
		const calls: UpstreamCall[] = [];
		const h = setup({
			providers: ["openai"],
			routes: cliproxyRoutes({
				credentials: () => [
					credential("codex", "bbb", { email: "b@example.com" }),
					credential("codex", "aaa", { email: "a@example.com" }),
					credential("codex", "off", {
						email: "c@example.com",
						disabled: true,
					}),
					credential("claude", "ccc"),
				],
				upstream: {
					[USAGE]: (call) => {
						calls.push(call);
						return byAccount({ aaa: 45, bbb: 100, off: 10 })(call);
					},
					[CREDITS]: () => json({ credits: [] }),
				},
				models: [
					{ id: "gpt-6.2-sol", owned_by: "openai" },
					{ id: "copilot/gpt-6.2-sol", owned_by: "copilot" },
					{ id: "claude-opus-5-5", owned_by: "anthropic" },
					{ id: "mystery", owned_by: "someone" },
				],
				// Claude Code reports the disguised id as its session model.
				claudeModels: [
					{ id: "claude-opus-5-5", owned_by: "anthropic" },
					{ id: "claude-x-dd-5.5-supo-edualc/tolipoc", owned_by: "copilot" },
				],
			}),
		});
		const snapshot = await h.service.refresh();
		const view = snapshot.providers[0];
		// Disabled accounts are still read; order is stable by account label.
		expect(calls.map((call) => call.authIndex)).toEqual(["aaa", "bbb", "off"]);
		expect(calls[0]?.header.Authorization).toBe("Bearer $TOKEN$");
		expect(view?.compact).toEqual({
			kind: "text",
			text: "45% (2d), 100% (2d), 10% (2d)",
			level: "ok",
		});
		expect(view?.accounts.find((a) => a.id === "off")?.compact).toEqual({
			kind: "text",
			text: "10% (2d)",
			level: "dim",
		});
		expect(view?.accounts.find((a) => a.id === "off")?.popup).toContainEqual({
			kind: "status",
			title: "Disabled in CLIProxyAPI",
		});
		expect(view?.brief).toBe("45%, 100%");
		expect(view?.briefParts).toEqual([{ text: "45%," }, { text: "100%" }]);
		// Requests rotate only across enabled accounts; the disabled 10% is not headroom.
		expect(view?.usedPercent).toBe(45);
		expect(snapshot.routes).toEqual({
			baseUrls: [CPA],
			models: {
				"gpt-6.2-sol": "openai",
				"copilot/gpt-6.2-sol": "copilot",
				"claude-opus-5-5": "anthropic",
				"claude-x-dd-5.5-supo-edualc/tolipoc": "copilot",
			},
		});
		expect(readFileSync(h.paths.snapshot, "utf8")).not.toContain(
			CPA_ENV.CLIPROXYAPI_MANAGEMENT_KEY,
		);
	});

	test("unavailable or quota-blocked accounts stay out of statusline brief until they recover", async () => {
		let blocked = true;
		const h = setup({
			providers: ["openai"],
			routes: cliproxyRoutes({
				credentials: () => [
					credential("codex", "aaa", {
						email: "a@example.com",
						quota_blocked: blocked,
					}),
					credential("codex", "bbb", { email: "b@example.com" }),
					credential("codex", "ccc", {
						email: "c@example.com",
						unavailable: blocked,
					}),
				],
				upstream: {
					[USAGE]: byAccount({ aaa: 100, bbb: 25, ccc: 90 }),
					[CREDITS]: () => json({ credits: [] }),
				},
			}),
		});
		const duringCooldown = (await h.service.refresh()).providers[0];
		expect(duringCooldown?.brief).toBe("25%");
		// Sketchybar still shows all three accounts individually.
		expect(duringCooldown?.accounts).toHaveLength(3);

		blocked = false;
		h.advance(5 * 60_000);
		const recovered = (await h.service.refresh()).providers[0];
		expect(recovered?.brief).toBe("100%, 25%, 90%");
	});

	test("an account CLIProxyAPI signed out keeps its numbers and asks once", async () => {
		let signedOut = false;
		const h = setup({
			providers: ["openai"],
			routes: cliproxyRoutes({
				credentials: () => [
					credential("codex", "aaa"),
					credential("codex", "bbb", { requires_sign_in: signedOut }),
					credential("codex", "ccc", {
						disabled: true,
						requires_sign_in: signedOut,
					}),
				],
				upstream: {
					[USAGE]: byAccount({ aaa: 10, bbb: 20, ccc: 30 }),
					[CREDITS]: () => json({ credits: [] }),
				},
			}),
		});
		await h.service.refresh();
		signedOut = true;
		h.advance(5 * 60_000);
		const snapshot = await h.service.refresh();
		const view = snapshot.providers[0];
		expect(view?.auth).toBe("ok");
		expect(view?.brief).toBe("10%");
		expect(view?.popup).toContainEqual({
			kind: "action",
			title: "Open CLIProxyAPI…",
			value: "Sign accounts in there",
			action: { type: "login", provider: "openai" },
		});
		// Disabled accounts do not fire sign-in notifications.
		expect(h.notifications).toEqual([
			"ChatGPT needs attention: Sign bbb@example.com in again in CLIProxyAPI.",
		]);
		h.advance(5 * 60_000);
		await h.service.refresh();
		expect(h.notifications).toHaveLength(1);
	});

	test("providers Sketchybar hides are still read for statuslines, silently", async () => {
		const h = setup({
			providers: ["anthropic"],
			// LLM Hub is configured but unreachable (off VPN): no route answers it.
			env: { ...CPA_ENV, LLM_HUB_API_KEY: "hub-key" },
			settings: {
				"llm-hub": {
					apiKeyEnv: "LLM_HUB_API_KEY",
					baseUrl: "https://hub.example",
				},
			},
			routes: cliproxyRoutes({
				credentials: () => [
					credential("codex", "aaa"),
					credential("codex", "bbb", { requires_sign_in: true }),
				],
				upstream: {
					[USAGE]: byAccount({ aaa: 10 }),
					[CREDITS]: () => json({ credits: [] }),
				},
			}),
		});
		const snapshot = await h.service.refresh();
		expect(snapshot.providers.map((view) => view.id)).toEqual(["anthropic"]);
		// Providers without accounts, or never read, bill no session: not listed.
		expect(snapshot.hidden.map((view) => [view.id, view.brief])).toEqual([
			["openai", "10%"],
		]);
		expect(
			h.calls.some((call) => call.url.startsWith("https://hub.example/")),
		).toBe(true);
		// Only Sketchybar's providers ask for attention.
		expect(h.notifications).toEqual([]);
	});

	test("Copilot quota uses the credential's GitHub token only in memory", async () => {
		const token = "ghu_0123456789abcdefghijklmnop";
		const h = setup({
			providers: ["copilot"],
			routes: cliproxyRoutes({
				credentials: () => [credential("copilot", "gh1")],
				files: {
					"copilot-gh1.json": {
						type: "copilot",
						access_token: "tid=short-lived",
						refresh_token: token,
					},
				},
				upstream: {
					[COPILOT]: ({ header }) =>
						header.Authorization === `Bearer ${token}`
							? json({
									login: "me",
									quota_snapshots: {
										premium_interactions: { percent_remaining: 75 },
									},
								})
							: json({ message: "Bad credentials" }, 401),
				},
			}),
		});
		const snapshot = await h.service.refresh();
		expect(snapshot.providers[0]?.brief).toBe("25%");
		expect(readFileSync(h.paths.snapshot, "utf8")).not.toContain(token);
		expect(readFileSync(h.paths.state, "utf8")).not.toContain(token);
	});

	test("OpenRouter reads keys CLIProxyAPI holds; none configured explains how", async () => {
		let configured = false;
		const h = setup({
			providers: ["openrouter"],
			routes: cliproxyRoutes({
				get compatibility() {
					return configured
						? {
								"openai-compatibility": [
									{
										name: "OpenRouter",
										"base-url": "https://openrouter.ai/api/v1",
										"api-key-entries": [
											{ "api-key": "sk-or", "auth-index": "or1" },
										],
									},
								],
							}
						: { "openai-compatibility": [] };
				},
				upstream: {
					"GET https://openrouter.ai/api/v1/key": () =>
						json({ data: { limit_remaining: 12.4, limit: 20 } }),
				},
			}),
		});
		const missing = (await h.service.refresh()).providers[0];
		expect(missing?.auth).toBe("signed_out");
		expect(missing?.popup).toContainEqual({
			kind: "note",
			value: "Add an OpenRouter key to CLIProxyAPI's openai-compatibility keys",
		});
		configured = true;
		const snapshot = await h.service.refresh({ force: true });
		expect(snapshot.providers[0]?.brief).toBe("$12.40");
		expect(readFileSync(h.paths.snapshot, "utf8")).not.toContain("sk-or");
	});

	test("a rejected management key requires attention once and retries when it changes", async () => {
		const env = { ...CPA_ENV, CLIPROXYAPI_MANAGEMENT_KEY: "stale" };
		const h = setup({
			providers: ["openai", "anthropic"],
			env,
			routes: cliproxyRoutes({
				credentials: () => [credential("codex", "aaa")],
				upstream: {
					[USAGE]: byAccount({ aaa: 40 }),
					[CREDITS]: () => json({ credits: [] }),
				},
			}),
		});
		const rejected = await h.service.refresh();
		expect(rejected.providers.map((view) => [view.auth, view.brief])).toEqual([
			["reauth_required", "!"],
			["reauth_required", "!"],
		]);
		expect(h.notifications).toContain(
			"ChatGPT needs attention: CLIProxyAPI rejected the management key. Update CLIPROXYAPI_MANAGEMENT_KEY in mise secrets.",
		);
		h.advance(10 * 60_000);
		const calls = h.calls.length;
		const notified = h.notifications.length;
		await h.service.refresh();
		// Only the model catalog (client key) is read; never the rejected key.
		expect(
			h.calls.slice(calls).filter((call) => call.url.includes("/management/")),
		).toHaveLength(0);
		expect(h.notifications).toHaveLength(notified);
		env.CLIPROXYAPI_MANAGEMENT_KEY = CPA_ENV.CLIPROXYAPI_MANAGEMENT_KEY;
		const recovered = await h.service.refresh();
		expect(recovered.providers[0]?.brief).toBe("40%");
		// No Claude account: signed out, with the way to add one.
		expect(recovered.providers[1]?.auth).toBe("signed_out");
	});

	test("one failing account keeps its last numbers while others update", async () => {
		let failing = false;
		const h = setup({
			providers: ["openai"],
			routes: cliproxyRoutes({
				credentials: () => [
					credential("codex", "aaa"),
					credential("codex", "bbb"),
				],
				upstream: {
					[USAGE]: (call) =>
						failing && call.authIndex === "bbb"
							? json({}, 503)
							: byAccount(
									failing ? { aaa: 60, bbb: 99 } : { aaa: 10, bbb: 20 },
								)(call),
					[CREDITS]: () => json({ credits: [] }),
				},
			}),
		});
		await h.service.refresh();
		failing = true;
		h.advance(5 * 60_000);
		const view = (await h.service.refresh()).providers[0];
		expect(view?.brief).toBe("60%, 20%");
		expect(view?.popup).toContainEqual(
			expect.objectContaining({
				kind: "note",
				value: expect.stringContaining("Lookup failed: HTTP 503"),
			}),
		);
	});

	test("transient failures keep last data and back off; rate limits survive force", async () => {
		let status = 200;
		const h = setup({
			providers: ["openai"],
			routes: cliproxyRoutes({
				credentials: () => [credential("codex", "aaa")],
				upstream: {
					[USAGE]: () =>
						status === 200
							? json(usage(40))
							: json({}, status, { "retry-after": "600" }),
					[CREDITS]: () => json({ credits: [] }),
				},
			}),
		});
		await h.service.refresh();
		status = 429;
		h.advance(5 * 60_000);
		const limited = await h.service.refresh();
		expect(limited.providers[0]?.brief).toBe("40%");
		expect(
			limited.providers[0]?.popup.find((row) =>
				row.value?.includes("Rate limited"),
			)?.kind,
		).toBe("note");
		const calls = h.calls.length;
		h.advance(5 * 60_000);
		await h.service.refresh({ force: true, only: ["openai"] });
		expect(h.calls.length).toBe(calls);
	});

	test("a busy lock returns current data without network work", async () => {
		const h = setup({ providers: ["openai"], routes: cliproxyRoutes({}) });
		const held = tryLock(h.paths.lock);
		try {
			await h.service.refresh();
			expect(h.calls).toHaveLength(0);
		} finally {
			held?.release();
		}
	});

	test("without CLIProxyAPI settings nothing is contacted", async () => {
		const h = setup({ providers: ["openai"], env: {}, routes: {} });
		const view = (await h.service.refresh()).providers[0];
		expect(view?.auth).toBe("signed_out");
		expect(view?.popup).toContainEqual({
			kind: "note",
			value: "Set CLIPROXYAPI_BASE_URL and CLIPROXYAPI_MANAGEMENT_KEY in mise",
		});
		expect(h.calls).toHaveLength(0);
		expect(h.mode(h.paths.snapshot)).toBe(0o600);
	});

	test("old sign-in tokens are deleted", async () => {
		const h = setup({ providers: [], routes: cliproxyRoutes({}) });
		mkdirSync(h.paths.stateDir, { recursive: true });
		writeFileSync(h.paths.legacyCredentials, '{"openai":{"refresh":"x"}}');
		await h.service.refresh();
		expect(existsSync(h.paths.legacyCredentials)).toBe(false);
	});

	test("sign-in opens CLIProxyAPI's dashboard", () => {
		const h = setup({ providers: ["anthropic"], routes: {} });
		h.service.signIn("anthropic");
		expect(h.opened).toEqual([`${CPA}/management.html`]);
	});
});

describe("Antigravity", () => {
	const LICENSES =
		"GET https://businessaicode.googleapis.com/v1beta:fetchLicenses";
	const SUMMARY = (host: string) =>
		`POST https://${host}/v1internal:retrieveUserQuotaSummary`;
	const TIER =
		"POST https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist";
	// NOW is Sunday, Dec 6: Docusign's week began Tuesday, Dec 1, at midnight Pacific.
	const WEEK = "2026-12-01T08:00:00.000Z";
	const budget = {
		antigravity: {
			weeklyBudget: {
				usd: 100,
				weekStartsOn: 2,
				timeZone: "America/Los_Angeles",
			},
		},
	};
	const enterprise = credential("antigravity", "work", {
		auth_mode: "business_licensed_enterprise",
		project_id: "work-proj",
	});
	const licenses = () =>
		json({
			licenses: [
				// Another project's license is listed first.
				{ projectId: "other-proj", tierDisplayName: "Other" },
				{
					projectId: "work-proj",
					tierDisplayName: "Gemini Enterprise Standard",
				},
			],
		});
	const weekly = (id: string, remaining: number) => ({
		bucketId: id,
		displayName: "Weekly",
		window: "weekly",
		resetTime: new Date(NOW + 3 * 86400_000).toISOString(),
		remainingFraction: remaining,
	});

	test("each account reads the usage its sign-in mode defines", async () => {
		const calls: string[] = [];
		const log =
			(name: string, respond: (call: UpstreamCall) => Response) =>
			(call: UpstreamCall) => {
				calls.push(`${call.authIndex} ${name}`);
				return respond(call);
			};
		const h = setup({
			providers: ["antigravity"],
			settings: budget,
			routes: cliproxyRoutes({
				credentials: () => [
					enterprise,
					credential("antigravity", "home", {
						auth_mode: "personal_consumer",
						project_id: "home-proj",
					}),
					credential("antigravity", "odd", { auth_mode: "something_new" }),
				],
				// Spend since the week began, from CLIProxyAPI's ledger.
				spend: {
					[WEEK]: [
						{ key: "work", cost_usd: 42.5, requests: 7 },
						{ key: "home", cost_usd: 9 },
					],
				},
				upstream: {
					[LICENSES]: log("licenses", licenses),
					// One host returns part of the account's pools; together they are complete.
					[SUMMARY("daily-cloudcode-pa.googleapis.com")]: log(
						"summary",
						(call) =>
							JSON.parse(call.data ?? "{}").project === "home-proj"
								? json({
										groups: [
											{
												displayName: "Claude",
												buckets: [weekly("claude-weekly", 0.9)],
											},
										],
									})
								: json({}, 400),
					),
					[SUMMARY("daily-cloudcode-pa.sandbox.googleapis.com")]: () =>
						json({ error: { message: "not here" } }, 404),
					[SUMMARY("cloudcode-pa.googleapis.com")]: () =>
						json({
							groups: [
								{
									displayName: "Gemini",
									buckets: [
										{
											bucketId: "gemini-5h",
											displayName: "5-hour",
											window: "5h",
											remainingFraction: 0.4,
										},
										weekly("gemini-weekly", 0.8),
									],
								},
								{
									displayName: "Claude",
									buckets: [weekly("claude-weekly", 0.1)],
								},
							],
						}),
					[TIER]: () => json({ paidTier: { name: "Google AI Pro" } }),
				},
			}),
		});
		const view = (await h.service.refresh()).providers[0];
		// An unrecognized sign-in mode is never read as either kind.
		expect(calls.filter((call) => call.startsWith("odd"))).toEqual([]);
		// Personal accounts keep Google's own quota, never a dollar budget.
		expect(calls.filter((call) => call.startsWith("home"))).toContain(
			"home summary",
		);
		expect(view?.popup).toContainEqual({
			kind: "detail",
			title: "Account",
			value: "work@example.com · Gemini Enterprise Standard",
		});
		expect(view?.popup).toContainEqual({
			kind: "detail",
			title: "Account",
			value: "home@example.com · Google AI Pro",
		});
		expect(view?.popup).toContainEqual(
			expect.objectContaining({
				kind: "note",
				value: expect.stringContaining(
					"Lookup failed: Unsupported Antigravity sign-in: something_new",
				),
			}),
		);
		// Personal: the Gemini pool is nearest its limit, so it leads; the first
		// host's Claude numbers win over a later host's; the unsupported account has
		// none. Work: $42.50 of the $100 weekly budget.
		expect(view?.brief).toBe("60% 20%, ?, 43%");
	});

	test("licensed spend counts against the weekly budget and can pass it", async () => {
		let licenseStatus = 200;
		const h = setup({
			providers: ["antigravity"],
			settings: budget,
			routes: cliproxyRoutes({
				credentials: () => [enterprise],
				spend: {
					[WEEK]: [
						{
							key: "work",
							cost_usd: 112.5,
							requests: 1250,
							unpriced_requests: 3,
						},
					],
				},
				upstream: {
					[LICENSES]: () =>
						licenseStatus === 200
							? licenses()
							: json(
									{
										error: {
											code: licenseStatus,
											status: "PERMISSION_DENIED",
											message:
												"Permission 'businessaicode.locations.queryConfiguration' denied on resource '//businessaicode.googleapis.com/projects/work-proj' due to an IAM deny policy",
										},
									},
									licenseStatus,
								),
				},
			}),
		});
		let view = (await h.service.refresh()).providers[0];
		expect(view?.compact).toEqual({
			kind: "text",
			text: "113% (1d20h)",
			level: "error",
		});
		expect(view?.usedPercent).toBe(112.5);
		for (const row of [
			{ kind: "detail", title: "Weekly budget", value: "113% used" },
			{ kind: "detail", title: "Spent", value: "$112.50 of $100.00" },
			{ kind: "detail", title: "Left", value: "$0.00" },
			{ kind: "detail", title: "Requests", value: "1,250" },
			{ kind: "detail", title: "Not priced", value: "3 requests" },
		] as const) {
			expect(view?.popup).toContainEqual(row);
		}
		// An organization's denial is shown beside the spend, not as a sign-in.
		licenseStatus = 403;
		h.advance(5 * 60_000);
		view = (await h.service.refresh({ force: true })).providers[0];
		expect(view?.brief).toBe("113%");
		expect(view?.popup).toContainEqual({
			kind: "detail",
			title: "Google",
			value:
				"Permission 'businessaicode.locations.queryConfiguration' denied on resource … due to an IAM deny policy",
		});
		licenseStatus = 401;
		h.advance(5 * 60_000);
		view = (await h.service.refresh({ force: true })).providers[0];
		expect(view?.popup).toContainEqual(
			expect.objectContaining({
				kind: "note",
				value: expect.stringContaining("Sign in again in CLIProxyAPI"),
			}),
		);
	});

	test("licensed spend needs the cost ledger and a budget; neither is guessed", async () => {
		const missingPlugin = setup({
			providers: ["antigravity"],
			settings: budget,
			routes: {
				...cliproxyRoutes({
					credentials: () => [enterprise],
					upstream: { [LICENSES]: licenses },
				}),
				// CLIProxyAPI answers a route no plugin registered with a bare 404.
				[`GET ${CPA}/v0/management/cliproxy-costs/v1/summary?group=credential&since=${encodeURIComponent(WEEK)}`]:
					() => new Response("", { status: 404 }),
			},
		});
		expect(
			(await missingPlugin.service.refresh()).providers[0]?.popup,
		).toContainEqual(
			expect.objectContaining({
				kind: "note",
				value: expect.stringContaining(
					"Install CLIProxyAPI's cliproxy-costs plugin to track spend",
				),
			}),
		);
		const noBudget = setup({
			providers: ["antigravity"],
			routes: cliproxyRoutes({
				credentials: () => [enterprise],
				spend: { [WEEK]: [] },
				upstream: { [LICENSES]: licenses },
			}),
		});
		expect(
			(await noBudget.service.refresh()).providers[0]?.popup,
		).toContainEqual(
			expect.objectContaining({
				kind: "note",
				value: expect.stringContaining("Set [antigravity.weekly_budget]"),
			}),
		);
	});

	test("Antigravity model ids are billed to the Antigravity provider", async () => {
		const h = setup({
			providers: ["antigravity"],
			routes: cliproxyRoutes({
				models: [{ id: "docusign/gemini-4-neon", owned_by: "antigravity" }],
			}),
		});
		const snapshot = await h.service.refresh();
		expect(snapshot.routes?.models).toEqual({
			"docusign/gemini-4-neon": "antigravity",
		});
	});
});

describe("API-key providers", () => {
	test("LLM Hub retries by itself once the key changes", async () => {
		const env: Record<string, string> = { LLM_HUB_API_KEY: "old" };
		const h = setup({
			providers: ["llm-hub"],
			env,
			settings: {
				"llm-hub": {
					apiKeyEnv: "LLM_HUB_API_KEY",
					baseUrl: "https://hub.example",
				},
			},
			routes: {
				"GET https://hub.example/key/info": (request) =>
					request.headers.get("authorization") === "Bearer new"
						? json({ info: { spend: 3.25, max_budget: null } })
						: json({ error: { message: "invalid" } }, 401),
			},
		});
		const rejected = await h.service.refresh();
		expect(rejected.providers[0]?.auth).toBe("reauth_required");
		expect(h.notifications[0]).toContain(
			"Update LLM_HUB_API_KEY in mise secrets",
		);
		h.advance(10 * 60_000);
		await h.service.refresh();
		expect(h.calls).toHaveLength(1);
		env.LLM_HUB_API_KEY = "new";
		const recovered = await h.service.refresh();
		expect(recovered.providers[0]?.auth).toBe("ok");
		expect(recovered.providers[0]?.brief).toBe("$3.25 spent");
	});
});

describe("reset", () => {
	const credit = (id: string, days: number) => ({
		id,
		status: "available",
		expires_at: NOW / 1000 + days * 86400,
	});

	function resetHarness(credits: () => unknown[]) {
		const consumed: { authIndex: string; body: unknown }[] = [];
		const cooldowns: string[] = [];
		const h = setup({
			providers: ["openai"],
			routes: cliproxyRoutes({
				credentials: () => [
					credential("codex", "aaa"),
					credential("codex", "bbb"),
				],
				upstream: {
					[USAGE]: byAccount({ aaa: 100, bbb: 50 }),
					[CREDITS]: ({ authIndex }) =>
						json({ credits: authIndex === "aaa" ? credits() : [] }),
					[CONSUME]: ({ authIndex, data }) => {
						consumed.push({ authIndex, body: JSON.parse(data ?? "{}") });
						return json({ code: "reset" });
					},
				},
				cooldownResets: cooldowns,
			}),
		});
		return { h, consumed, cooldowns };
	}

	test("spends a listed credit on the named account, then resumes its routing", async () => {
		const { h, consumed, cooldowns } = resetHarness(() => [
			credit("credit_1", 1),
		]);
		await h.service.refresh();
		const offered = (await h.service.snapshot()).providers[0]?.popup.find(
			(row) => row.action?.type === "reset",
		);
		expect(offered?.action).toEqual({
			type: "reset",
			provider: "openai",
			id: "credit_1",
			account: "aaa",
		});
		await expect(h.service.reset("openai", "credit_1")).rejects.toThrow(
			"Name the account with --account",
		);
		const missing = await h.service.reset("openai", "credit_9", "aaa");
		expect(missing.outcome.message).toBe("That reset is no longer available");
		const result = await h.service.reset("openai", "credit_1", "aaa");
		expect(result.outcome.ok).toBe(true);
		expect(consumed).toEqual([
			{
				authIndex: "aaa",
				body: { credit_id: "credit_1", redeem_request_id: expect.any(String) },
			},
		]);
		expect(cooldowns).toEqual(["aaa"]);
		expect(h.notifications).toContain("ChatGPT: ChatGPT limits reset");
	});

	test("refuses a credit while another expires sooner", async () => {
		const { h, consumed } = resetHarness(() => [
			credit("later", 2),
			credit("sooner", 1),
		]);
		const { outcome } = await h.service.reset("openai", "later", "aaa");
		expect(outcome.message).toBe("Use your earlier-expiring reset first");
		expect(consumed).toHaveLength(0);
	});

	test("a spent reset is not offered again when the follow-up read fails", async () => {
		let consumed = false;
		const h = setup({
			providers: ["openai"],
			routes: cliproxyRoutes({
				credentials: () => [credential("codex", "aaa")],
				upstream: {
					[USAGE]: () => json(usage(100)),
					[CREDITS]: () =>
						consumed
							? json({ error: "unavailable" }, 503)
							: json({
									credits: [credit("credit_1", 1), credit("credit_2", 2)],
								}),
					[CONSUME]: () => {
						consumed = true;
						return json({ code: "reset" });
					},
				},
			}),
		});
		await h.service.refresh();
		// One account: no need to name it.
		const { outcome, snapshot } = await h.service.reset("openai", "credit_1");
		expect(outcome.ok).toBe(true);
		const popup = snapshot.providers[0]?.popup ?? [];
		expect(popup).toContainEqual({
			kind: "detail",
			title: "Limit resets",
			value: "1 available · last observed",
		});
		expect(
			popup.flatMap((row) =>
				row.action?.type === "reset" ? [row.action.id] : [],
			),
		).toEqual(["credit_2"]);
	});
});
