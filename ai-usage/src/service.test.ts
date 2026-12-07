import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tryLock } from "./lock";
import { json, NOW, tempService } from "./test-support";
import type { Credentials } from "./types";

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

function jwt(payload: Record<string, unknown>): string {
	return `e30.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.sig`;
}

const USAGE = "GET https://chatgpt.com/backend-api/wham/usage";
const CREDITS =
	"GET https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";
const CONSUME =
	"POST https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume";
const TOKEN = "POST https://auth.openai.com/oauth/token";

const openaiCredentials = (expires: number): Credentials => ({
	openai: {
		type: "oauth",
		access: jwt({
			"https://api.openai.com/auth": { chatgpt_account_id: "acct" },
		}),
		refresh: "refresh-1",
		expires,
		accountId: "acct",
	},
});

const usageBody = {
	plan_type: "plus",
	rate_limit: {
		primary_window: { used_percent: 40, limit_window_seconds: 604800 },
	},
};

function setup(options: Parameters<typeof tempService>[0]) {
	const harness = tempService(options);
	cleanups.push(harness.cleanup);
	return harness;
}

describe("refresh", () => {
	test("persists a rotated refresh token before using it, privately", async () => {
		const h = setup({
			providers: ["openai"],
			credentials: openaiCredentials(NOW + 60_000),
			routes: {
				[TOKEN]: async (request) => {
					const body = new URLSearchParams(await request.text());
					expect(body.get("refresh_token")).toBe("refresh-1");
					return json({
						access_token: jwt({
							"https://api.openai.com/auth": { chatgpt_account_id: "acct" },
						}),
						refresh_token: "refresh-2",
						expires_in: 3600,
					});
				},
				[USAGE]: () => json(usageBody),
				[CREDITS]: () => json({ credits: [] }),
			},
		});
		const snapshot = await h.service.refresh();
		expect(snapshot.providers[0]?.brief).toBe("40%");
		const stored = JSON.parse(readFileSync(h.paths.credentials, "utf8"));
		expect(stored.openai.refresh).toBe("refresh-2");
		expect(h.mode(h.paths.credentials)).toBe(0o600);
		expect(JSON.stringify(snapshot)).not.toContain("refresh-2");
		// Not due again within the refresh interval.
		const calls = h.calls.length;
		await h.service.refresh();
		expect(h.calls.length).toBe(calls);
	});

	test("a rejected renewal requires sign-in once and stops further calls", async () => {
		const h = setup({
			providers: ["openai"],
			credentials: openaiCredentials(NOW - 1),
			routes: { [TOKEN]: () => json({ error: "refresh_token_reused" }, 400) },
		});
		const first = await h.service.refresh();
		expect(first.providers[0]?.auth).toBe("reauth_required");
		expect(first.providers[0]?.brief).toBe("!");
		expect(h.notifications).toEqual([
			"ChatGPT needs attention: Sign-in expired. Click its bar item to sign in again.",
		]);
		h.advance(60 * 60_000);
		const calls = h.calls.length;
		await h.service.refresh();
		expect(h.calls.length).toBe(calls);
		expect(h.notifications).toHaveLength(1);
	});

	test("transient failures keep last data and back off; rate limits survive force", async () => {
		let status = 200;
		const h = setup({
			providers: ["openai"],
			credentials: openaiCredentials(NOW + 3_600_000),
			routes: {
				[USAGE]: () =>
					status === 200
						? json(usageBody)
						: json({}, status, { "retry-after": "600" }),
				[CREDITS]: () => json({ credits: [] }),
			},
		});
		await h.service.refresh();
		status = 429;
		h.advance(5 * 60_000);
		const limited = await h.service.refresh();
		expect(limited.providers[0]?.brief).toBe("40%");
		const note = limited.providers[0]?.popup.find((row) =>
			row.value?.includes("Rate limited"),
		);
		expect(note?.kind).toBe("note");
		const calls = h.calls.length;
		h.advance(5 * 60_000);
		await h.service.refresh({ force: true });
		expect(h.calls.length).toBe(calls);
	});

	test("a busy lock returns current data without network work", async () => {
		const h = setup({
			providers: ["openai"],
			credentials: openaiCredentials(NOW + 3_600_000),
			routes: {
				[USAGE]: () => json(usageBody),
				[CREDITS]: () => json({ credits: [] }),
			},
		});
		const held = tryLock(h.paths.lock);
		try {
			const snapshot = await h.service.refresh();
			expect(snapshot.providers[0]?.auth).toBe("ok");
			expect(h.calls).toHaveLength(0);
		} finally {
			held?.release();
		}
	});

	test("an API key provider retries by itself once the key changes", async () => {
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

	test("a missing key is signed-out without any request", async () => {
		const h = setup({
			providers: ["openrouter"],
			settings: { openrouter: { apiKeyEnv: "OPENROUTER_API_KEY" } },
			routes: {},
		});
		const snapshot = await h.service.refresh();
		expect(snapshot.providers[0]?.auth).toBe("signed_out");
		expect(h.calls).toHaveLength(0);
		expect(h.mode(h.paths.snapshot)).toBe(0o600);
	});
	test("a failed token refresh is not retried with the same refresh token", async () => {
		const h = setup({
			providers: ["openai"],
			credentials: openaiCredentials(NOW + 60_000),
			routes: {
				// The server may have rotated the token before the response failed.
				[TOKEN]: () => json({ error: "upstream" }, 502),
			},
		});
		await h.service.refresh();
		expect(
			h.calls.filter((call) => `${call.method} ${call.url}` === TOKEN),
		).toHaveLength(1);
		const state = JSON.parse(readFileSync(h.paths.state, "utf8"));
		expect(state.providers.openai.lastError).toBe(
			"Token request failed (HTTP 502)",
		);
	});
});

describe("login", () => {
	test("a device sign-in shows its code in the bar until it completes", async () => {
		let during:
			| { providers: { compact: unknown; popup: unknown[] }[] }
			| undefined;
		const h = setup({
			providers: ["copilot"],
			routes: {
				"POST https://github.com/login/device/code": () =>
					json({
						device_code: "device",
						user_code: "ABCD-1234",
						verification_uri: "https://github.com/login/device",
						interval: 1,
						expires_in: 900,
					}),
				"POST https://github.com/login/oauth/access_token": () => {
					during = JSON.parse(readFileSync(h.paths.snapshot, "utf8"));
					return json({ access_token: "gho_token" });
				},
				"GET https://api.github.com/user": () => json({ login: "me" }),
				"GET https://api.github.com/copilot_internal/user": () =>
					json({
						quota_snapshots: { premium_interactions: { percent_used: 25 } },
					}),
			},
		});
		const snapshot = await h.service.login("copilot");
		expect(during?.providers[0]?.compact).toEqual({
			kind: "text",
			text: "ABCD-1234",
			level: "warn",
		});
		expect(during?.providers[0]?.popup).toContainEqual(
			expect.objectContaining({
				action: {
					type: "open",
					provider: "copilot",
					url: "https://github.com/login/device",
				},
			}),
		);
		expect(snapshot.providers[0]?.brief).toBe("25%");
		expect(existsSync(join(h.paths.stateDir, "pending-copilot.json"))).toBe(
			false,
		);
		expect(JSON.stringify(snapshot)).not.toContain("ABCD-1234");
	});
});

describe("reset", () => {
	test("spends only a credit the server still lists, then refreshes", async () => {
		const consumed: unknown[] = [];
		const h = setup({
			providers: ["openai"],
			credentials: openaiCredentials(NOW + 3_600_000),
			routes: {
				[USAGE]: () => json(usageBody),
				[CREDITS]: () =>
					json({
						credits: consumed.length
							? []
							: [
									{
										id: "credit_1",
										status: "available",
										expires_at: NOW / 1000 + 86400,
									},
								],
					}),
				[CONSUME]: async (request) => {
					consumed.push(await request.json());
					return json({ code: "reset" });
				},
			},
		});
		const missing = await h.service.reset("openai", "credit_9");
		expect(missing.outcome).toEqual({
			ok: false,
			message: "That reset is no longer available",
		});
		expect(consumed).toHaveLength(0);
		const spent = await h.service.reset("openai", "credit_1");
		expect(spent.outcome.ok).toBe(true);
		expect(consumed).toEqual([
			{ credit_id: "credit_1", redeem_request_id: expect.any(String) },
		]);
		expect(spent.snapshot.providers[0]?.popup).toContainEqual({
			kind: "detail",
			title: "Limit resets",
			value: "None available",
		});
		expect(h.notifications).toContain("ChatGPT: ChatGPT limits reset");
	});

	test("refuses a credit while another expires sooner", async () => {
		const consumed: unknown[] = [];
		const h = setup({
			providers: ["openai"],
			credentials: openaiCredentials(NOW + 3_600_000),
			routes: {
				[USAGE]: () => json(usageBody),
				[CREDITS]: () =>
					json({
						credits: [
							{
								id: "later",
								status: "available",
								expires_at: NOW / 1000 + 2 * 86400,
							},
							{
								id: "sooner",
								status: "available",
								expires_at: NOW / 1000 + 86400,
							},
						],
					}),
				[CONSUME]: async (request) => {
					consumed.push(await request.json());
					return json({ code: "reset" });
				},
			},
		});
		const { outcome } = await h.service.reset("openai", "later");
		expect(outcome).toEqual({
			ok: false,
			message: "Use your earlier-expiring reset first",
		});
		expect(consumed).toHaveLength(0);
	});

	test("a spent reset is not offered again when the follow-up read fails", async () => {
		let consumed = false;
		const credit = (id: string) => ({
			id,
			status: "available",
			expires_at: NOW / 1000 + 86400,
		});
		const h = setup({
			providers: ["openai"],
			credentials: openaiCredentials(NOW + 3_600_000),
			routes: {
				[USAGE]: () => json(usageBody),
				[CREDITS]: () =>
					consumed
						? json({ error: "unavailable" }, 503)
						: json({ credits: [credit("credit_1"), credit("credit_2")] }),
				[CONSUME]: () => {
					consumed = true;
					return json({ code: "reset" });
				},
			},
		});
		await h.service.refresh();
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
