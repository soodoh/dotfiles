import { afterEach, describe, expect, test } from "bun:test";
import {
	mkdirSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tryLock } from "./lock";
import { defaultRunCommand } from "./service";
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
					// CLIProxyAPI can report a stale owner for Claude models; active credential models recover it.
					{ id: "claude-opus-5-5", owned_by: "antigravity" },
					{ id: "mystery", owned_by: "someone" },
				],
				credentialModels: {
					"claude-ccc.json": [
						{ id: "claude-opus-5-5", owned_by: "anthropic", type: "claude" },
					],
				},
				// Claude Code reports the disguised id as its session model.
				claudeModels: [
					{ id: "claude-opus-5-5", owned_by: "antigravity" },
					{ id: "claude-x-dd-5.5-supo-edualc/tolipoc", owned_by: "copilot" },
				],
			}),
		});
		const snapshot = await h.service.refresh();
		const view = snapshot.providers[0];
		// Disabled accounts are still read; order is stable by account label.
		expect(calls.map((call) => call.authIndex)).toEqual(["aaa", "bbb", "off"]);
		expect(calls[0]?.header.Authorization).toBe("Bearer $TOKEN$");
		expect(view?.accounts.map((a) => [a.id, a.compact])).toEqual([
			["aaa", { kind: "text", text: "45% (2d)", level: "ok" }],
			["bbb", { kind: "text", text: "100% (2d)", level: "error" }],
			["off", { kind: "text", text: "10% (2d)", level: "dim" }],
		]);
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
		expect(view?.accounts.find((a) => a.id === "bbb")?.popup).toContainEqual({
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
		expect(view?.accounts.find((a) => a.id === "bbb")?.popup).toContainEqual(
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

	test("sign-in opens CLIProxyAPI's dashboard", () => {
		const h = setup({ providers: ["anthropic"], routes: {} });
		h.service.signIn("anthropic");
		expect(h.opened).toEqual([`${CPA}/management.html`]);
	});
});

describe("Antigravity", () => {
	const budget = {
		antigravity: {
			weeklyBudget: {
				usd: 100,
				weekStartsOn: 2,
				timeZone: "America/Los_Angeles",
			},
		},
	};

	const agyUsageJson = (remaining5h: number, remainingWeekly: number) =>
		JSON.stringify({
			status: "SUCCESS",
			command: {
				name: "usage",
				data: {
					groups: [
						{
							name: "Gemini Models",
							buckets: [
								{
									id: "gemini-5h",
									name: "5-hour",
									window: "5h",
									remaining_fraction: remaining5h,
									reset_time: new Date(NOW + 2 * 3_600_000).toISOString(),
								},
								{
									id: "gemini-weekly",
									name: "Weekly",
									window: "weekly",
									remaining_fraction: remainingWeekly,
									reset_time: new Date(NOW + 3 * 86_400_000).toISOString(),
								},
							],
						},
					],
				},
			},
		});

	const profileDir = (root: string, instanceId: string) => {
		const hash = new Bun.CryptoHasher("sha256")
			.update(instanceId)
			.digest("hex");
		return join(
			root,
			".t3",
			"userdata",
			"providers",
			"antigravity",
			hash,
			"antigravity-acp",
		);
	};

	function writeT3Settings(root: string, instances: Record<string, unknown>) {
		const userdata = join(root, ".t3", "userdata");
		mkdirSync(userdata, { recursive: true });
		writeFileSync(
			join(userdata, "settings.json"),
			JSON.stringify({ providerInstances: instances }),
		);
	}

	function writeToken(dir: string, email: string) {
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "antigravity-oauth-token"),
			JSON.stringify({ id_token_email: email, access_token: "secret-tok" }),
		);
	}

	function writeTranscript(
		dir: string,
		conversationId: string,
		lines: Record<string, unknown>[],
	) {
		const logs = join(
			dir,
			"brain",
			conversationId,
			".system_generated",
			"logs",
		);
		mkdirSync(logs, { recursive: true });
		writeFileSync(
			join(logs, "transcript.jsonl"),
			lines.map((line) => JSON.stringify(line)).join("\n"),
		);
	}

	test("work profile reads both T3 Enterprise weekly transcript spend and Personal `agy usage` without CLIProxyAPI", async () => {
		const invoked: {
			cmd: string[];
			env: Record<string, string | undefined>;
			tokenPresent: boolean;
		}[] = [];
		const h = setup({
			providers: ["antigravity"],
			env: {
				GEMINI_API_KEY: "should-strip",
				GOOGLE_GEMINI_BASE_URL: "https://strip.example",
			},
			settings: budget,
			routes: {},
			runCommand: async (cmd, options) => {
				const stagedToken = options.env.HOME
					? join(
							options.env.HOME,
							".gemini",
							"antigravity-cli",
							"antigravity-oauth-token",
						)
					: "";
				let tokenPresent = false;
				try {
					tokenPresent = readFileSync(stagedToken, "utf8").includes(
						"secret-tok",
					);
				} catch {
					tokenPresent = false;
				}
				invoked.push({ cmd, env: options.env, tokenPresent });
				return { exitCode: 0, stdout: agyUsageJson(0.4, 0.8), stderr: "" };
			},
		});
		writeT3Settings(h.root, {
			antigravity: {
				driver: "antigravity",
				displayName: "Antigravity (Work)",
				enabled: true,
				config: { authMethod: "oauth-business" },
			},
			"antigravity-personal": {
				driver: "antigravity",
				displayName: "Antigravity (Personal)",
				enabled: true,
				config: { authMethod: "oauth-personal" },
			},
		});
		const workDir = profileDir(h.root, "antigravity");
		const personalDir = profileDir(h.root, "antigravity-personal");
		writeToken(workDir, "work@docusign.example");
		writeToken(personalDir, "me@gmail.example");
		// NOW is Sunday, Dec 6: week began Tuesday Dec 1 08:00Z.
		// 10M input ($30) + 0.5M output ($7.50) + 10M cache read ($1.50) = $39.00 on gemini-4-neon.
		writeTranscript(workDir, "c1", [
			{
				created_at: "2026-12-03T18:00:00Z",
				model: "gemini-4-neon-high",
				input_tokens: 10_000_000,
				output_tokens: 500_000,
				cache_read_tokens: 10_000_000,
			},
		]);
		// Personal transcript must never count toward the enterprise budget.
		writeTranscript(personalDir, "c2", [
			{
				created_at: "2026-12-04T18:00:00Z",
				model: "gemini-4-carbon-high",
				input_tokens: 20_000_000,
				output_tokens: 1_000_000,
				cache_read_tokens: 0,
			},
		]);

		const view = (await h.service.refresh()).providers[0];
		expect(h.calls).toHaveLength(0);
		expect(invoked).toHaveLength(1);
		expect(invoked[0]?.cmd).toEqual(["agy", "usage", "--json"]);
		expect(invoked[0]?.tokenPresent).toBe(true);
		expect(invoked[0]?.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("1");
		expect(invoked[0]?.env.GEMINI_API_KEY).toBeUndefined();
		expect(invoked[0]?.env.GOOGLE_GEMINI_BASE_URL).toBeUndefined();

		const workAccount = view?.accounts.find((a) => a.id === "antigravity");
		const personalAccount = view?.accounts.find(
			(a) => a.id === "antigravity-personal",
		);
		expect(workAccount?.compact).toEqual({
			kind: "text",
			text: "39% (1d20h)",
			level: "ok",
		});
		expect(workAccount?.popup).toContainEqual({
			kind: "detail",
			title: "Spent",
			value: "$39.00 of $100.00",
		});
		expect(personalAccount?.compact).toEqual({
			kind: "fraction",
			top: "60% (2h)",
			topLevel: "ok",
			bottom: "20% (3d)",
			bottomLevel: "ok",
			suffix: "",
		});
		expect(view?.brief).toBe("39%, 60% 20%");
		expect(readFileSync(h.paths.snapshot, "utf8")).not.toContain("secret-tok");
	});

	test("enterprise weekly spend can pass the cap and reports unpriced requests or missing budget", async () => {
		const h = setup({
			providers: ["antigravity"],
			env: {},
			settings: budget,
			routes: {},
		});
		writeT3Settings(h.root, {
			antigravity: {
				driver: "antigravity",
				enabled: true,
				config: { authMethod: "oauth-business" },
			},
		});
		const workDir = profileDir(h.root, "antigravity");
		writeToken(workDir, "work@docusign.example");
		// 5M output on gemini-4-carbon ($20/M) + 2M input ($8) + 1M output ($20) = $128.00 + 1 unpriced.
		writeTranscript(workDir, "c1", [
			{
				created_at: "2026-12-03T18:00:00Z",
				model: "gemini-4-carbon-high",
				input_tokens: 2_000_000,
				output_tokens: 6_000_000,
				cache_read_tokens: 0,
			},
			{
				created_at: "2026-12-04T18:00:00Z",
				model: "future-unpriced-model",
				input_tokens: 1000,
				output_tokens: 500,
				cache_read_tokens: 0,
			},
		]);
		const view = (await h.service.refresh()).providers[0];
		expect(view?.compact).toEqual({
			kind: "text",
			text: "128% (1d20h)",
			level: "error",
		});
		expect(view?.usedPercent).toBeCloseTo(128, 6);
		for (const row of [
			{ kind: "detail", title: "Weekly budget", value: "128% used" },
			{ kind: "detail", title: "Spent", value: "$128.00 of $100.00" },
			{ kind: "detail", title: "Left", value: "$0.00" },
			{ kind: "detail", title: "Requests", value: "2" },
			{ kind: "detail", title: "Not priced", value: "1 requests" },
		] as const) {
			expect(view?.popup).toContainEqual(row);
		}

		const noBudget = setup({
			providers: ["antigravity"],
			env: {},
			routes: {},
		});
		writeT3Settings(noBudget.root, {
			antigravity: {
				driver: "antigravity",
				enabled: true,
				config: { authMethod: "oauth-business" },
			},
		});
		writeToken(
			profileDir(noBudget.root, "antigravity"),
			"work@docusign.example",
		);
		expect(
			(await noBudget.service.refresh()).providers[0]?.popup,
		).toContainEqual(
			expect.objectContaining({
				kind: "note",
				value: expect.stringContaining("Set [antigravity.weekly_budget]"),
			}),
		);
	});

	function writeCliAuth(
		root: string,
		settings: Record<string, unknown>,
		onboarding?: Record<string, unknown>,
	) {
		const cliDir = join(root, ".gemini", "antigravity-cli");
		mkdirSync(cliDir, { recursive: true });
		writeFileSync(join(cliDir, "settings.json"), JSON.stringify(settings));
		if (onboarding) {
			const cacheDir = join(cliDir, "cache");
			mkdirSync(cacheDir, { recursive: true });
			writeFileSync(
				join(cacheDir, "onboarding.json"),
				JSON.stringify(onboarding),
			);
		}
		return cliDir;
	}

	const CONV = {
		work: "11111111-1111-4111-8111-111111111111",
		personal: "22222222-2222-4222-8222-222222222222",
		subagent: "33333333-3333-4333-8333-333333333333",
	};

	/** An agy process log; times are UTC, the test service's zone. */
	function writeAgyLog(
		dataDir: string,
		name: string,
		lines: [iso: string, text: string][],
	) {
		const logDir = join(dataDir, "log");
		mkdirSync(logDir, { recursive: true });
		const path = join(logDir, name);
		const glog = (iso: string) => {
			const d = new Date(iso);
			const two = (n: number) => String(n).padStart(2, "0");
			return `I${two(d.getUTCMonth() + 1)}${two(d.getUTCDate())} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())}.000000      42 server.go:1]`;
		};
		writeFileSync(
			path,
			lines.map(([iso, text]) => `${glog(iso)} ${text}`).join("\n"),
		);
		const last = new Date(lines.at(-1)?.[0] ?? NOW);
		utimesSync(path, last, last);
		return path;
	}
	const version = "Language server version: 1.5.31";
	const signedIn = (method: string, project = "") =>
		`applyAuthResult: email=me@example.com, authMethod=${method}, quotaProject=${project}`;
	const turn = (iso: string, outputTokens: number) => ({
		created_at: iso,
		model: "gemini-4-neon-high",
		input_tokens: 0,
		output_tokens: outputTokens,
		cache_read_tokens: 0,
	});

	test("enterprise spend counts each agy CLI turn under the account its process was signed into", async () => {
		const h = setup({
			providers: ["antigravity"],
			env: {},
			settings: budget,
			routes: {},
		});
		writeT3Settings(h.root, {
			antigravity: {
				driver: "antigravity",
				displayName: "Antigravity (Work)",
				enabled: true,
				config: {
					authMethod: "oauth-business",
					gcpProject: "gemini-enterprise-poc",
				},
			},
		});
		const workDir = profileDir(h.root, "antigravity");
		writeToken(workDir, "work@docusign.example");
		// $9.00 in T3 Code (2M input = $6, 0.2M output = $3), with no log of its own.
		writeTranscript(workDir, "t3-conv", [
			{
				created_at: "2026-12-03T18:00:00Z",
				model: "gemini-4-neon-high",
				input_tokens: 2_000_000,
				output_tokens: 200_000,
				cache_read_tokens: 0,
			},
		]);
		// The CLI's settings still name the Enterprise project after switching
		// to a personal sign-in; only its logs say which account ran each turn.
		const cliDir = writeCliAuth(h.root, {
			gcp: { project: "gemini-enterprise-poc", location: "global" },
		});
		const enterpriseLog = writeAgyLog(cliDir, "cli-20261204_170000.log", [
			["2026-12-04T17:00:00Z", version],
			["2026-12-04T17:00:01Z", signedIn("gcp", "gemini-enterprise-poc")],
			["2026-12-04T17:00:05Z", `Created conversation ${CONV.work}`],
			[
				"2026-12-04T17:10:00Z",
				`Starting conversation update stream for ${CONV.subagent}`,
			],
			["2026-12-04T18:30:00Z", "Shutting down"],
		]);
		writeAgyLog(cliDir, "cli-20261205_090000.log", [
			["2026-12-05T09:00:00Z", version],
			["2026-12-05T09:00:01Z", signedIn("consumer")],
			["2026-12-05T09:00:05Z", `Created conversation ${CONV.personal}`],
			// The Enterprise conversation resumed under the personal sign-in.
			["2026-12-05T09:30:00Z", `Streaming conversation ${CONV.work}`],
			["2026-12-05T10:00:00Z", "Shutting down"],
		]);
		// Enterprise: 1M output ($15) + subagent 0.2M ($3). Personal: the rest.
		writeTranscript(cliDir, CONV.work, [
			turn("2026-12-04T18:00:00Z", 1_000_000),
			turn("2026-12-05T09:31:00Z", 4_000_000),
		]);
		writeTranscript(cliDir, CONV.subagent, [
			turn("2026-12-04T17:11:00Z", 200_000),
		]);
		writeTranscript(cliDir, CONV.personal, [
			turn("2026-12-05T09:01:00Z", 2_000_000),
		]);

		const spent = async () =>
			(await h.service.refresh({ force: true })).providers[0]?.popup;
		expect(await spent()).toContainEqual({
			kind: "detail",
			title: "Spent",
			value: "$27.00 of $100.00",
		});

		// agy prunes old logs; the ledger still knows which account ran them.
		rmSync(enterpriseLog);
		h.advance(5 * 60_000);
		const afterPrune = await spent();
		expect(afterPrune).toContainEqual({
			kind: "detail",
			title: "Spent",
			value: "$27.00 of $100.00",
		});
		expect(h.notifications).toEqual([]);

		// Without T3 Code settings, a standalone enterprise agy CLI still tracks
		// its weekly budget instead of falling back to personal `agy usage`.
		const standalone = setup({
			providers: ["antigravity"],
			env: {},
			settings: budget,
			routes: {},
		});
		const standaloneCli = writeCliAuth(
			standalone.root,
			{ gcp: { project: "gemini-enterprise-poc", location: "global" } },
			{ previousAuthMethod: "gcp" },
		);
		writeTranscript(standaloneCli, "cli-only", [
			{
				created_at: "2026-12-04T18:00:00Z",
				model: "gemini-4-neon-high",
				input_tokens: 1_000_000,
				output_tokens: 0,
				cache_read_tokens: 0,
			},
		]);
		const standaloneView = (await standalone.service.refresh()).providers[0];
		expect(standaloneView?.auth).toBe("ok");
		expect(standaloneView?.usedPercent).toBeCloseTo(3, 6);
		expect(standaloneView?.popup).toContainEqual({
			kind: "detail",
			title: "Spent",
			value: "$3.00 of $100.00",
		});
	});

	test("a changed agy log format keeps the spend it can place, marks it, and notifies once", async () => {
		const h = setup({
			providers: ["antigravity"],
			env: {},
			settings: budget,
			routes: {},
		});
		writeT3Settings(h.root, {
			antigravity: {
				driver: "antigravity",
				enabled: true,
				config: { authMethod: "oauth-business" },
			},
		});
		const workDir = profileDir(h.root, "antigravity");
		writeToken(workDir, "work@docusign.example");
		writeTranscript(workDir, "t3-conv", [
			turn("2026-12-03T18:00:00Z", 600_000),
		]);
		const cliDir = join(h.root, ".gemini", "antigravity-cli");
		// A future agy renamed the sign-in fields.
		writeAgyLog(cliDir, "cli-20261204_170000.log", [
			["2026-12-04T17:00:00Z", version],
			["2026-12-04T17:00:01Z", "applyAuthResult: principal=me, mode=gcp"],
			["2026-12-04T17:00:05Z", `Created conversation ${CONV.work}`],
			["2026-12-04T18:30:00Z", "Shutting down"],
		]);
		writeTranscript(cliDir, CONV.work, [
			turn("2026-12-04T18:00:00Z", 1_000_000),
		]);

		const view = (await h.service.refresh()).providers[0];
		// Only T3 Code's $9.00 can be placed; it stays visible, marked.
		expect(view?.compact).toEqual({
			kind: "text",
			text: "9% (1d20h) !",
			level: "ok",
		});
		expect(view?.brief).toBe("9% !");
		for (const row of [
			{ kind: "status", title: "Partial data" },
			{ kind: "detail", title: "Spent", value: "$9.00 of $100.00" },
			{ kind: "detail", title: "Not attributed", value: "$15.00 · 1 requests" },
		] as const) {
			expect(view?.popup).toContainEqual(row);
		}
		const message =
			'agy 1.5.31 format changed: cli-20261204_170000.log unrecognized sign-in line "applyAuthResult: principal=me, mode=gcp". Spend may be undercounted until ai-usage\'s agy parser is updated.';
		expect(view?.popup).toContainEqual({ kind: "note", value: message });
		expect(h.notifications).toEqual([
			`Antigravity needs attention: ${message}`,
		]);

		h.advance(5 * 60_000);
		await h.service.refresh({ force: true });
		expect(h.notifications).toHaveLength(1);
	});

	test("personal profile falls back to default-home `agy usage` and reports local sign-in prompts", async () => {
		let signedIn = false;
		const seenEnvs: Record<string, string | undefined>[] = [];
		const h = setup({
			providers: ["antigravity"],
			env: {},
			routes: {},
			runCommand: async (_cmd, options) => {
				seenEnvs.push(options.env);
				if (!signedIn) {
					return {
						exitCode: 1,
						stdout: "",
						stderr:
							"Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.",
					};
				}
				return { exitCode: 0, stdout: agyUsageJson(0.75, 0.9), stderr: "" };
			},
		});
		const signedOut = (await h.service.refresh()).providers[0];
		expect(seenEnvs[0]?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined();
		expect(signedOut?.auth).toBe("reauth_required");
		expect(signedOut?.accounts[0]?.popup).toContainEqual(
			expect.objectContaining({
				kind: "note",
				value: expect.stringContaining(
					"Sign in again in T3 Code or with 'agy login'",
				),
			}),
		);
		expect(signedOut?.accounts[0]?.popup).toContainEqual(
			expect.objectContaining({
				kind: "action",
				action: { type: "retry", provider: "antigravity" },
			}),
		);
		expect(() => h.service.signIn("antigravity")).toThrow(
			"Sign in to Antigravity in T3 Code or with 'agy login'",
		);

		signedIn = true;
		h.advance(5 * 60_000);
		const recovered = (await h.service.refresh({ force: true })).providers[0];
		expect(recovered?.auth).toBe("ok");
		expect(recovered?.brief).toBe("25% 10%");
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
		const offered = (await h.service.snapshot()).providers[0]?.accounts
			.find((a) => a.id === "aaa")
			?.popup.find((row) => row.action?.type === "reset");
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

	test("notifies once before a banked reset expires, even while reads fail", async () => {
		let failing = false;
		const h = setup({
			providers: ["openai"],
			routes: cliproxyRoutes({
				credentials: () => [credential("codex", "aaa")],
				upstream: {
					[USAGE]: () => (failing ? json({}, 503) : json(usage(20))),
					[CREDITS]: () =>
						json({ credits: [credit("soon", 1), credit("later", 9)] }),
				},
			}),
		});
		const expiring = () =>
			h.notifications.filter((text) => text.includes("still unused"));
		await h.service.refresh();
		h.advance(21 * 60 * 60_000);
		await h.service.refresh();
		expect(expiring()).toEqual([]);
		failing = true;
		for (let i = 0; i < 3; i++) {
			h.advance(30 * 60_000);
			await h.service.refresh();
		}
		h.advance(10 * 60_000);
		await h.service.refresh();
		expect(expiring()).toHaveLength(1);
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

describe("defaultRunCommand", () => {
	test("kills a command that ignores SIGTERM instead of waiting on it", async () => {
		const started = Date.now();
		// The shell ignores SIGTERM and its `sleep` child keeps the pipes open.
		await expect(
			defaultRunCommand(["sh", "-c", "trap '' TERM; sleep 8"], {
				env: { PATH: process.env.PATH },
				timeoutMs: 100,
			}),
		).rejects.toThrow("sh timed out");
		expect(Date.now() - started).toBeLessThan(4_000);
	});
});
