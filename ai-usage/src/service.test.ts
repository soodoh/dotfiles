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
					credential("codex", "off", { disabled: true }),
					credential("claude", "ccc"),
				],
				upstream: {
					[USAGE]: (call) => {
						calls.push(call);
						return byAccount({ aaa: 45, bbb: 100 })(call);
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
		// Disabled accounts are skipped; order is stable by account label.
		expect(calls.map((call) => call.authIndex)).toEqual(["aaa", "bbb"]);
		expect(calls[0]?.header.Authorization).toBe("Bearer $TOKEN$");
		expect(view?.compact).toEqual({
			kind: "text",
			text: "45% (2d), 100% (2d)",
			level: "ok",
		});
		expect(view?.brief).toBe("45%, 100%");
		// Requests rotate to the account with headroom; gate on that one.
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

	test("an account CLIProxyAPI signed out keeps its numbers and asks once", async () => {
		let signedOut = false;
		const h = setup({
			providers: ["openai"],
			routes: cliproxyRoutes({
				credentials: () => [
					credential("codex", "aaa"),
					credential("codex", "bbb", { requires_sign_in: signedOut }),
				],
				upstream: {
					[USAGE]: byAccount({ aaa: 10, bbb: 20 }),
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
		expect(view?.brief).toBe("10%, !");
		expect(view?.popup).toContainEqual({
			kind: "action",
			title: "Open CLIProxyAPI…",
			value: "Sign accounts in there",
			action: { type: "login", provider: "openai" },
		});
		expect(h.notifications).toEqual([
			"ChatGPT needs attention: Sign bbb@example.com in again in CLIProxyAPI.",
		]);
		h.advance(5 * 60_000);
		await h.service.refresh();
		expect(h.notifications).toHaveLength(1);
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
	const REGIONAL_QUOTA =
		"GET https://businessaicode.us.rep.googleapis.com/v1beta/projects/work-proj/locations/us:fetchQuotaStatus?entitlement.userTier=ge-tier";
	const SUMMARY = (host: string) =>
		`POST https://${host}/v1internal:retrieveUserQuotaSummary`;
	const TIER =
		"POST https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist";
	const reset = new Date(NOW + 3 * 86400_000).toISOString();
	const weekly = (id: string, remaining: number) => ({
		bucketId: id,
		displayName: "Weekly",
		window: "weekly",
		resetTime: reset,
		remainingFraction: remaining,
	});

	test("each account reads the quota its sign-in mode and own license define", async () => {
		const calls: string[] = [];
		const log =
			(name: string, respond: (call: UpstreamCall) => Response) =>
			(call: UpstreamCall) => {
				calls.push(`${call.authIndex} ${name}`);
				return respond(call);
			};
		const h = setup({
			providers: ["antigravity"],
			routes: cliproxyRoutes({
				credentials: () => [
					credential("antigravity", "work", {
						auth_mode: "business_licensed_enterprise",
						project_id: "work-proj",
					}),
					credential("antigravity", "home", {
						auth_mode: "personal_consumer",
						project_id: "home-proj",
					}),
					credential("antigravity", "odd", { auth_mode: "something_new" }),
				],
				upstream: {
					[LICENSES]: log("licenses", (call) =>
						call.header["X-Goog-User-Project"] === "work-proj"
							? json({
									// Another project's license is listed first.
									licenses: [
										{
											projectId: "other-proj",
											location: "global",
											userTier: "other-tier",
										},
										{
											projectId: "work-proj",
											location: "us",
											userTier: "ge-tier",
											tierDisplayName: "Gemini Enterprise Standard",
										},
									],
								})
							: json({}, 400),
					),
					[REGIONAL_QUOTA]: log("quota", () =>
						json({ groups: [{ buckets: [weekly("ge-weekly", 0.75)] }] }),
					),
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
		const snapshot = await h.service.refresh();
		const view = snapshot.providers[0];
		// An unrecognized sign-in mode is never read as either kind.
		expect(calls.filter((call) => call.startsWith("odd"))).toEqual([]);
		expect(calls).toContain("work quota");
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
		// none. Work: its one weekly pool.
		expect(view?.brief).toBe("60% 20%, ?, 25%");
	});

	test("an organization's denial keeps the numbers and says why; an expired sign-in asks", async () => {
		let status = 200;
		const h = setup({
			providers: ["antigravity"],
			routes: cliproxyRoutes({
				credentials: () => [
					credential("antigravity", "work", {
						auth_mode: "business_licensed_enterprise",
						project_id: "work-proj",
					}),
				],
				upstream: {
					[LICENSES]: () =>
						status === 200
							? json({
									licenses: [
										{
											projectId: "work-proj",
											location: "us",
											userTier: "ge-tier",
										},
									],
								})
							: json(
									{
										error: {
											code: status,
											status: "PERMISSION_DENIED",
											message:
												"Permission 'businessaicode.locations.queryConfiguration' denied on resource '//businessaicode.googleapis.com/projects/work-proj' due to an IAM deny policy",
										},
									},
									status,
								),
					[REGIONAL_QUOTA]: () =>
						json({ groups: [{ buckets: [weekly("ge-weekly", 0.5)] }] }),
				},
			}),
		});
		await h.service.refresh();
		status = 403;
		h.advance(5 * 60_000);
		let view = (await h.service.refresh({ force: true })).providers[0];
		expect(view?.auth).toBe("ok");
		expect(view?.brief).toBe("50%");
		expect(view?.popup).toContainEqual({
			kind: "note",
			value:
				"Last lookup failed at 12:05: Permission 'businessaicode.locations.queryConfiguration' denied on resource … due to an IAM deny policy",
		});
		expect(h.notifications).toEqual([]);
		status = 401;
		h.advance(5 * 60_000);
		view = (await h.service.refresh({ force: true })).providers[0];
		expect(view?.popup).toContainEqual(
			expect.objectContaining({
				kind: "note",
				value: expect.stringContaining("Sign in again in CLIProxyAPI"),
			}),
		);
	});

	test("a project with several licenses reads the one CLIProxyAPI bound at sign-in", async () => {
		const h = setup({
			providers: ["antigravity"],
			routes: cliproxyRoutes({
				credentials: () => [
					credential("antigravity", "work", {
						auth_mode: "business_licensed_enterprise",
						project_id: "work-proj",
					}),
				],
				files: {
					"antigravity-work.json": { license_location: "us" },
				},
				upstream: {
					[LICENSES]: () =>
						json({
							licenses: [
								{ projectId: "work-proj", location: "global", userTier: "x" },
								{ projectId: "work-proj", location: "us", userTier: "ge-tier" },
							],
						}),
					[REGIONAL_QUOTA]: () =>
						json({ groups: [{ buckets: [weekly("ge-weekly", 0.5)] }] }),
				},
			}),
		});
		expect((await h.service.refresh()).providers[0]?.brief).toBe("50%");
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
