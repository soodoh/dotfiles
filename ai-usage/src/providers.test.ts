import { describe, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	claudePlan,
	parseAnthropicGrants,
	parseAnthropicUsage,
} from "./providers/anthropic";
import {
	budgetWeek,
	normalizeAntigravityModel,
	parseAntigravityQuota,
	readTurns,
	sumTurns,
} from "./providers/antigravity";
import {
	type AgySession,
	attributeTurn,
	parseAgyLog,
	updateAgyLedger,
} from "./providers/antigravity-logs";
import { parseCopilotUsage } from "./providers/copilot";
import {
	parseLiteLlmBudgetExceeded,
	parseLiteLlmUsage,
} from "./providers/llm-hub";
import { parseOpenAiResetCredits, parseOpenAiUsage } from "./providers/openai";
import { openRouterKeys, parseOpenRouterKey } from "./providers/openrouter";
import { NOW } from "./test-support";

const hour = 3_600_000;

describe("OpenAI usage", () => {
	test("classifies windows by reported duration, not position", () => {
		const usage = parseOpenAiUsage({
			plan_type: "plus",
			rate_limit: {
				primary_window: {
					used_percent: 39,
					limit_window_seconds: 7 * 86400,
					reset_at: NOW / 1000 + 86400,
				},
				secondary_window: {
					used_percent: 12,
					limit_window_seconds: 14 * 86400,
				},
			},
			credits: { has_credits: true, balance: "125.5" },
		});
		expect(usage.plan).toBe("Plus");
		expect(usage.windows.map((window) => [window.kind, window.label])).toEqual([
			["weekly", "Weekly"],
			["other", "14d"],
		]);
		expect(usage.windows[0]?.resetAt).toBe(NOW + 86400_000);
		expect(usage.credits).toBe(125.5);
		expect(parseOpenAiUsage({ credits: { unlimited: true } }).credits).toBe(
			"unlimited",
		);
		expect(
			parseOpenAiUsage({ credits: { has_credits: false, balance: 0 } }).credits,
		).toBeUndefined();
	});

	test("lists only spendable, unexpired credits with safe ids", () => {
		const items = parseOpenAiResetCredits(
			{
				credits: [
					{
						id: "later",
						status: "available",
						expires_at: (NOW + 2 * hour) / 1000,
					},
					{
						id: "sooner",
						status: "available",
						expires_at: (NOW + hour) / 1000,
					},
					{ id: "used", status: "redeemed" },
					{ id: "expired", status: "available", expires_at: (NOW - 1) / 1000 },
					{
						id: "unsupported",
						status: "available",
						is_supported_by_plan: false,
					},
					{ id: "bad id; rm", status: "available" },
				],
			},
			NOW,
		);
		expect(items.map((item) => item.id)).toEqual(["sooner", "later"]);
	});
});

describe("Anthropic usage", () => {
	test("plan names come from CLIProxyAPI's organization fields", () => {
		// Legacy Max tiers carry Anthropic's current plan names.
		expect(claudePlan("claude_max", "default_claude_max_20x")).toBe("Ultra");
		expect(claudePlan("claude_max", "default_claude_max_5x")).toBe("Max");
		expect(claudePlan("claude_pro", undefined)).toBe("Pro");
		expect(claudePlan(undefined, "default_claude_max_5x")).toBeUndefined();
	});

	test("keeps model-scoped weekly limits out of the primary windows", () => {
		const windows = parseAnthropicUsage({
			five_hour: {
				utilization: 73,
				resets_at: new Date(NOW + hour).toISOString(),
			},
			seven_day: { utilization: 26 },
			seven_day_sonnet: null,
			limits: [
				{ kind: "session", group: "session", percent: 73 },
				{
					kind: "weekly_scoped",
					percent: 40,
					scope: { model: { display_name: "Fable" } },
				},
			],
		});
		expect(windows.map((window) => [window.label, window.scoped])).toEqual([
			["5-hour", false],
			["Weekly", false],
			["Weekly Fable", true],
		]);
	});

	test("a 5-hour limit shows only while the plan reports one", () => {
		const usage = (limits?: unknown[]) =>
			parseAnthropicUsage({
				five_hour: { utilization: 0, resets_at: null },
				seven_day: { utilization: 26 },
				limits,
			}).map((window) => window.label);
		// Older responses have no `limits` list: trust the legacy blocks.
		expect(usage()).toEqual(["5-hour", "Weekly"]);
		expect(
			usage([
				{ kind: "session", group: "session", percent: 0 },
				{ kind: "weekly_all", group: "weekly", percent: 26 },
			]),
		).toEqual(["5-hour", "Weekly"]);
		expect(
			usage([{ kind: "weekly_all", group: "weekly", percent: 26 }]),
		).toEqual(["Weekly"]);
	});

	test("reset grants: ineligible is empty, malformed is unknown", () => {
		const grants = {
			cedar_ember: {
				eligible: true,
				grants: [
					{
						id: "g_1",
						resets_left: 2,
						ends_at: new Date(NOW + hour).toISOString(),
						clears: ["five_hour"],
						usable_now: true,
					},
					{ id: "g_2", resets_left: 0 },
					{
						id: "g_3",
						resets_left: 1,
						ends_at: new Date(NOW - 1).toISOString(),
					},
					{
						id: "g_4",
						resets_left: 1,
						type: "weekly",
						paused: true,
						usable_now: true,
					},
				],
			},
		};
		expect(parseAnthropicGrants(grants, NOW)).toEqual([
			{
				id: "g_1",
				count: 2,
				kind: "session",
				expiresAt: NOW + hour,
				usable: true,
			},
			{
				id: "g_4",
				count: 1,
				kind: "weekly",
				expiresAt: undefined,
				usable: false,
			},
		]);
		expect(
			parseAnthropicGrants(
				{ cedar_ember: { eligible: false, grants: [] } },
				NOW,
			),
		).toEqual([]);
		expect(parseAnthropicGrants({ cedar_ember: null }, NOW)).toEqual([]);
		expect(
			parseAnthropicGrants(
				{ cedar_ember: { eligible: true, grants: [{}] } },
				NOW,
			),
		).toBeUndefined();
	});
});

describe("Copilot usage", () => {
	test("derives counts from the entitlement and keeps unknowns unknown", () => {
		const data = parseCopilotUsage({
			copilot_plan: "business",
			quota_reset_date_utc: "2027-01-01",
			quota_snapshots: {
				premium_interactions: {
					entitlement: 300,
					quota_remaining: 225.5,
					percent_remaining: 75,
					token_based_billing: false,
					overage_permitted: false,
				},
			},
		});
		expect(data.plan).toBe("Business");
		expect(data.copilot).toMatchObject({
			unit: "requests",
			allowance: 300,
			remaining: 225.5,
			used: 74.5,
			percentUsed: 25,
			resetAt: Date.UTC(2027, 0, 1),
		});
		expect(data.windows).toEqual([
			{
				id: "monthly",
				label: "Monthly",
				kind: "monthly",
				usedPercent: 25,
				resetAt: Date.UTC(2027, 0, 1),
			},
		]);
		const unlimited = parseCopilotUsage({
			quota_snapshots: {
				premium_interactions: { entitlement: -1, credits_used: 12 },
			},
		});
		expect(unlimited.copilot?.unlimited).toBe(true);
		expect(unlimited.windows).toEqual([]);
		// Paid overage takes use past the allowance; the remaining count stops at zero.
		const over = parseCopilotUsage({
			quota_snapshots: {
				premium_interactions: {
					entitlement: 300,
					quota_remaining: 0,
					percent_remaining: 0,
					overage_permitted: true,
					overage_count: 45,
				},
			},
		});
		expect(over.copilot?.percentUsed).toBe(115);
		expect(over.windows[0]?.usedPercent).toBe(115);
		expect(
			parseCopilotUsage({
				quota_snapshots: { premium_interactions: { percent_used: 130 } },
			}).copilot?.percentUsed,
		).toBe(130);
		// A zone-less timestamp is ambiguous and ignored rather than read as local time.
		expect(
			parseCopilotUsage({
				quota_reset_date: "2027-01-01T00:00:00",
				quota_snapshots: { premium_interactions: { percent_used: 1 } },
			}).copilot?.resetAt,
		).toBeUndefined();
	});
});

describe("LLM Hub usage", () => {
	test("LiteLLM uses the key budget, else the team-member budget LiteLLM enforces", () => {
		const reset = "2027-01-01T00:00:00Z";
		const key = (max_budget: number | null) => ({
			info: {
				spend: 2,
				max_budget,
				user_id: "me",
				team_id: "t",
				budget_reset_at: reset,
			},
		});
		const team = {
			team_info: { spend: 15936.14, max_budget: 99000 },
			team_memberships: [
				{
					user_id: "someone",
					spend: 19,
					litellm_budget_table: { max_budget: 20 },
				},
				{
					user_id: "me",
					spend: 5,
					litellm_budget_table: {
						max_budget: 20,
						budget_duration: "30d",
						budget_reset_at: reset,
					},
				},
			],
		};
		const member = parseLiteLlmUsage(key(null), team);
		expect(member.windows).toEqual([
			{
				id: "budget",
				label: "Your budget",
				kind: "other",
				usedPercent: 25,
				resetAt: Date.UTC(2027, 0, 1),
				countdown: true,
			},
		]);
		expect(member.balance).toMatchObject({
			kind: "left",
			usd: 15,
			limitUsd: 20,
			spentUsd: 5,
			teamSpentUsd: 15936.14,
			teamLimitUsd: 99000,
		});
		// A key's own budget wins over the membership.
		expect(parseLiteLlmUsage(key(8), team).windows[0]).toMatchObject({
			label: "Key budget",
			usedPercent: 25,
		});
		// No budget anywhere: report spend only.
		expect(parseLiteLlmUsage(key(null))).toEqual({
			windows: [],
			balance: { kind: "spent", usd: 2, resetAt: Date.UTC(2027, 0, 1) },
		});
		// A team default budget without your membership has no known spend.
		expect(
			parseLiteLlmUsage(key(null), {
				team_info: { team_member_budget_table: { max_budget: 20 } },
				team_memberships: [{ user_id: "someone", spend: 19 }],
			}),
		).toMatchObject({ windows: [], balance: { kind: "spent", usd: 2 } });
		expect(
			parseLiteLlmBudgetExceeded({
				error: {
					type: "budget_exceeded",
					message:
						"Budget has been exceeded! Current cost: 21.5, Max budget: 20.0",
				},
			})?.windows[0]?.usedPercent,
		).toBe(100);
	});
});

describe("OpenRouter usage", () => {
	test("OpenRouter key limits", () => {
		expect(
			parseOpenRouterKey({ data: { limit_remaining: 12.4, limit: 20 } }),
		).toEqual({
			kind: "left",
			usd: 12.4,
			limitUsd: 20,
		});
		expect(
			parseOpenRouterKey({ data: { limit: null, usage: 3 } }),
		).toBeUndefined();
	});

	test("OpenRouter keys are found in either CLIProxyAPI config layout", () => {
		const group = (name: string, baseUrl: string, extra = {}) => ({
			name,
			"base-url": baseUrl,
			...extra,
		});
		expect(
			openRouterKeys({
				"api-keys": {
					"openai-compatibility": [
						group("openrouter", "https://openrouter.ai/api/v1", {
							keys: [
								{ "api-key": "k1", "auth-index": "or1" },
								{ "api-key": "k2", "auth-index": "or2" },
								{ "api-key": "k3" },
							],
						}),
						group("elsewhere", "https://example.com/v1", {
							keys: [{ "auth-index": "x1" }],
						}),
						group("off", "https://openrouter.ai/api/v1", {
							disabled: true,
							keys: [{ "auth-index": "x2" }],
						}),
					],
				},
				"openai-compatibility": [
					group("legacy", "https://openrouter.ai/api/v1", {
						"api-key-entries": [{ "auth-index": "or3" }],
					}),
				],
			}),
		).toEqual([
			{ id: "or1", label: "openrouter #1" },
			{ id: "or2", label: "openrouter #2" },
			{ id: "or3", label: "legacy" },
		]);
		expect(openRouterKeys(undefined)).toEqual([]);
	});
});

describe("Antigravity quota", () => {
	test("classifies buckets by their stated window and skips ones without a fraction", () => {
		const windows = parseAntigravityQuota({
			groups: [
				{
					buckets: [
						{ bucketId: "day", window: "24h", remainingFraction: 0.5 },
						{ bucketId: "count", window: "weekly", remainingAmount: "1250" },
						{
							bucketId: "off",
							window: "1h",
							remainingFraction: 0,
							disabled: true,
						},
						{ bucketId: "week", window: "7d", remainingFraction: 0 },
						{
							bucketId: "five",
							window: "five_hour",
							remainingFraction: "0.25",
						},
					],
				},
			],
		});
		expect(
			windows.map(({ id, kind, usedPercent }) => [id, kind, usedPercent]),
		).toEqual([
			["five", "session", 75],
			["week", "weekly", 100],
			["day", "other", 50],
		]);
	});

	test("shortens verbose model-family labels and classifies consumer 5h + weekly windows", () => {
		const windows = parseAntigravityQuota({
			groups: [
				{
					displayName: "Gemini Models",
					buckets: [
						{
							bucketId: "gemini-5h",
							displayName: "Five Hour Limit Remaining",
							window: "QUOTA_WINDOW_FIVE_HOUR",
							remainingFraction: 0.7,
						},
						{
							bucketId: "gemini-weekly",
							displayName: "Weekly Limit Remaining",
							remainingFraction: 0.6,
						},
					],
				},
				{
					displayName: "Claude and GPT models",
					buckets: [
						{
							bucketId: "cg-5h",
							displayName: "Five Hour Limit Remaining",
							remainingFraction: 0.9,
						},
						{
							bucketId: "cg-weekly",
							displayName: "Weekly Limit Remaining",
							window: "QUOTA_WINDOW_WEEKLY",
							remainingFraction: 0.85,
						},
					],
				},
			],
		});
		expect(
			windows.map(({ label, kind, scoped }) => [label, kind, scoped ?? false]),
		).toEqual([
			["Gemini 5-hour", "session", false],
			["Gemini Weekly", "weekly", false],
			["Claude/GPT 5-hour", "session", true],
			["Claude/GPT Weekly", "weekly", true],
		]);
	});

	test("keeps Gemini first when the Claude/GPT pool is nearer its limit", () => {
		const group = (name: string, remainingFraction: number) => ({
			name,
			buckets: [{ id: name, window: "weekly", remainingFraction }],
		});
		const windows = parseAntigravityQuota({
			groups: [
				group("Claude and GPT models", 0.25),
				group("Gemini Models", 0.75),
			],
		});
		expect(
			windows.map(({ pool, usedPercent, scoped }) => [
				pool,
				usedPercent,
				scoped ?? false,
			]),
		).toEqual([
			["Gemini", 25, true],
			["Claude/GPT", 75, false],
		]);
	});

	test("parses `agy usage --json` output and omits Unix-epoch untouched reset times", () => {
		const windows = parseAntigravityQuota({
			status: "SUCCESS",
			command: {
				name: "usage",
				data: {
					groups: [
						{
							name: "Gemini Models",
							buckets: [
								{
									id: "g-5h",
									name: "5-hour",
									window: "5h",
									remaining_fraction: 0.65,
									reset_time: new Date(NOW + 2 * hour).toISOString(),
								},
								{
									id: "g-wk",
									name: "Weekly",
									window: "weekly",
									remaining_fraction: 1,
									reset_time: "1970-01-01T00:00:00Z",
								},
							],
						},
					],
				},
			},
		});
		expect(windows).toEqual([
			{
				id: "g-5h",
				label: "5-hour",
				kind: "session",
				usedPercent: expect.closeTo(35, 6),
				resetAt: NOW + 2 * hour,
			},
			{
				id: "g-wk",
				label: "Weekly",
				kind: "weekly",
				usedPercent: 0,
				resetAt: undefined,
			},
		]);
	});
});

describe("Antigravity local transcript spend", () => {
	test("normalizes effort and orchestrator variants to base priced ids", () => {
		expect(normalizeAntigravityModel("gemini-4-neon-high")).toBe(
			"gemini-4-neon",
		);
		expect(normalizeAntigravityModel("gemini-4-hydrogen-xhigh")).toBe(
			"gemini-4-hydrogen",
		);
		expect(normalizeAntigravityModel("claude-opus-5.5-max")).toBe(
			"claude-opus-5-5",
		);
		expect(normalizeAntigravityModel("gemini-pro-orchestrator")).toBe(
			"gemini-4-carbon",
		);
	});

	test("prices uncached, cached, and output tokens within the budget week only", () => {
		const root = mkdtempSync(join(tmpdir(), "agy-spend-"));
		try {
			const logs = join(root, "brain", "conv-1", ".system_generated", "logs");
			mkdirSync(logs, { recursive: true });
			const start = Date.parse("2026-12-01T08:00:00Z");
			const end = Date.parse("2026-12-08T08:00:00Z");
			writeFileSync(
				join(logs, "transcript.jsonl"),
				[
					// Before budget week: ignored.
					JSON.stringify({
						created_at: "2026-12-01T07:59:59Z",
						model: "gemini-4-neon-high",
						input_tokens: 1_000_000,
						output_tokens: 1_000_000,
						cache_read_tokens: 0,
					}),
					// Inside week: 1M input ($3) + 2M cache read ($0.30) + 0.5M output ($7.50) = $10.80.
					JSON.stringify({
						created_at: "2026-12-02T12:00:00Z",
						model: "gemini-4-neon-high",
						input_tokens: 1_000_000,
						output_tokens: 500_000,
						cache_read_tokens: 2_000_000,
					}),
					// Unknown model: counted as unpriced, not zeroed silently.
					JSON.stringify({
						created_at: "2026-12-03T12:00:00Z",
						model: "mystery-model-high",
						input_tokens: 1000,
						output_tokens: 100,
						cache_read_tokens: 0,
					}),
					// Errored turns carry no tokens and are not a format change.
					JSON.stringify({
						created_at: "2026-12-03T13:00:00Z",
						model: "gemini-4-neon-high",
						status: "ERROR",
					}),
					// Malformed trailing line: skipped.
					"{partial",
				].join("\n"),
			);
			const { turns, malformed } = readTurns(root, start, end);
			expect(turns.map((turn) => turn.conversation)).toEqual([
				"conv-1",
				"conv-1",
			]);
			expect(malformed).toBe(0);
			const spend = sumTurns(turns);
			expect(spend.requests).toBe(2);
			expect(spend.unpricedRequests).toBe(1);
			expect(spend.usd).toBeCloseTo(10.8, 6);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("a completed turn without token counts signals a transcript format change", () => {
		const root = mkdtempSync(join(tmpdir(), "agy-spend-"));
		try {
			const logs = join(root, "brain", "conv-1", ".system_generated", "logs");
			mkdirSync(logs, { recursive: true });
			writeFileSync(
				join(logs, "transcript.jsonl"),
				JSON.stringify({
					created_at: "2026-12-02T12:00:00Z",
					model: "gemini-4-neon-high",
					status: "DONE",
					usage: { input: 1000, output: 100 },
				}),
			);
			const week = budgetWeek(Date.parse("2026-12-03T00:00:00Z"), {
				weekStartsOn: 2,
				timeZone: "America/Los_Angeles",
			});
			expect(readTurns(root, week.start, week.end)).toEqual({
				turns: [],
				malformed: 1,
			});
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("Antigravity process logs", () => {
	const A = "11111111-1111-4111-8111-111111111111";
	const B = "22222222-2222-4222-8222-222222222222";
	const file = (name: string, mtime: string) => ({
		dir: "/agy",
		path: `/agy/log/${name}`,
		size: 1,
		mtimeMs: Date.parse(mtime),
	});
	const signIn = (method: string, project = "") =>
		`server_oauth.go:322] applyAuthResult: email=me@example.com, authMethod=${method}, quotaProject=${project}`;

	test("reads the sign-in, version, and conversations from local-time glog lines", () => {
		const session = parseAgyLog(
			[
				"I1218 12:27:08.101765      27 server.go:3502] Starting language server process with pid 42137",
				"I1218 12:27:08.102773      27 server.go:3578] Language server version: 1.5.31",
				`I1218 12:27:08.421479     428 ${signIn("gcp", "gemini-enterprise-poc")}`,
				`I1218 12:27:33.421990    2112 server.go:1456] Created conversation ${A} (backend=BACKEND_TYPE_UNSPECIFIED)`,
				// Subagents only ever appear through their update stream.
				`I1218 12:30:00.000000    2112 server.go:1486] Starting conversation update stream for ${B}`,
				"I1218 12:27:34.193364    2210 http_helpers.go:844] URL: https://businessaicode.googleapis.com/v1beta/projects/p/locations/global:streamGenerateContent?alt=sse ResponseID: x",
			].join("\n"),
			file("cli-20261218_122708.log", "2026-12-18T21:00:00Z"),
			"America/Los_Angeles",
		);
		expect(session.version).toBe("1.5.31");
		// 12:27:08 Pacific is 20:27:08 UTC.
		expect(new Date(session.start).toISOString()).toBe(
			"2026-12-18T20:27:08.000Z",
		);
		expect(session.identities).toEqual([
			{
				method: "gcp",
				project: "gemini-enterprise-poc",
				at: Date.parse("2026-12-18T20:27:08Z"),
			},
		]);
		expect(session.conversations).toEqual([A, B]);
		expect(session.requests).toBe(1);
		expect(session.problems).toEqual([]);
	});

	test("a log that runs past New Year dates its January lines in the next year", () => {
		const session = parseAgyLog(
			[
				`I1231 23:59:00.000000 1 ${signIn("consumer")}`,
				`I0101 00:01:00.000000 1 server.go:1] Created conversation ${A}`,
			].join("\n"),
			file("cli-20261231_235900.log", "2027-01-01T00:01:00Z"),
			"UTC",
		);
		expect(new Date(session.end).toISOString()).toBe(
			"2027-01-01T00:01:00.000Z",
		);
	});

	test("a short command without model requests needs no sign-in line", () => {
		const session = parseAgyLog(
			"I1217 11:09:45.304646 222 server.go:6692] Auth succeeded, refreshing features and managers",
			file("cli-20261217_110945.log", "2026-12-17T11:10:00Z"),
			"UTC",
		);
		expect(session.problems).toEqual([]);
	});

	test("reports each sign that the log format changed", () => {
		const checks = (lines: string[]) =>
			parseAgyLog(
				lines.join("\n"),
				file("cli-20261218_122708.log", "2026-12-18T13:00:00Z"),
				"UTC",
			).problems.map((problem) => problem.check);
		const request =
			"I1218 12:27:34.193364 1 http.go:1] URL: https://x.example/v1:streamGenerateContent";
		const created = `I1218 12:27:33.421990 1 server.go:1] Created conversation ${A}`;
		// Renamed sign-in fields.
		expect(
			checks([
				"I1218 12:27:08.421479 1 server_oauth.go:1] applyAuthResult: principal=me, authMethod=gcp",
				created,
				request,
			]),
		).toEqual(["sign-in"]);
		// Sign-in line gone entirely.
		expect(checks([created, request])).toEqual(["sign-in"]);
		// A sign-in method the parser does not know.
		expect(
			checks([`I1218 12:27:08.421479 1 ${signIn("workforce")}`, created]),
		).toEqual(["auth-method"]);
		// Model requests but no recognizable conversation line.
		expect(
			checks([
				`I1218 12:27:08.421479 1 ${signIn("gcp", "p")}`,
				`I1218 12:27:33.421990 1 server.go:1] Opened cascade ${A}`,
				request,
			]),
		).toEqual(["conversations"]);
		// Timestamps in a new layout.
		expect(
			checks([
				`2026-12-18T12:27:08Z INFO ${signIn("gcp", "p")}`,
				`2026-12-18T12:27:33Z INFO Created conversation ${A}`,
			]),
		).toEqual(["timestamps"]);
	});

	const session = (
		overrides: Partial<AgySession> & Pick<AgySession, "start" | "end">,
	): AgySession => ({
		dir: "/agy",
		file: `/agy/log/cli-${overrides.start}.log`,
		size: 1,
		mtimeMs: overrides.end,
		identities: [],
		conversations: [],
		requests: 1,
		problems: [],
		...overrides,
	});

	test("a conversation resumed under another sign-in bills each turn to its own process", () => {
		const at = (iso: string) => Date.parse(iso);
		const enterprise = session({
			start: at("2026-12-18T13:37:00Z"),
			end: at("2026-12-18T13:50:00Z"),
			identities: [
				{ method: "gcp", project: "p", at: at("2026-12-18T13:37:01Z") },
			],
			conversations: [A],
		});
		const personal = session({
			start: at("2026-12-18T14:02:00Z"),
			end: at("2026-12-18T14:30:00Z"),
			identities: [{ method: "consumer", at: at("2026-12-18T14:02:01Z") }],
			conversations: [A],
		});
		const identity = (iso: string) => {
			const found = attributeTurn([enterprise, personal], A, at(iso), 0);
			return found.kind === "logged" ? found.identity?.method : found.kind;
		};
		expect(identity("2026-12-18T13:40:00Z")).toBe("gcp");
		expect(identity("2026-12-18T14:10:00Z")).toBe("consumer");
		// Between processes: no log covers the turn.
		expect(identity("2026-12-18T13:55:00Z")).toBe("unlogged");
	});

	test("an unnamed conversation is a format signal only in processes that began after the ledger", () => {
		const running = session({
			start: Date.parse("2026-12-18T12:00:00Z"),
			end: Date.parse("2026-12-18T13:00:00Z"),
			identities: [{ method: "gcp", at: Date.parse("2026-12-18T12:00:01Z") }],
			conversations: [A],
		});
		const turn = Date.parse("2026-12-18T12:30:00Z");
		expect(attributeTurn([running], B, turn, running.start).kind).toBe(
			"unclaimed",
		);
		// Its own process may have been pruned before the ledger began.
		expect(attributeTurn([running], B, turn, running.start + 1).kind).toBe(
			"unlogged",
		);
	});

	test("the ledger keeps a session after agy deletes its log", () => {
		const root = mkdtempSync(join(tmpdir(), "agy-ledger-"));
		try {
			const logDir = join(root, "log");
			mkdirSync(logDir, { recursive: true });
			const log = join(logDir, "cli-20261204_100000.log");
			writeFileSync(
				log,
				[
					`I1204 10:00:00.000000 1 ${signIn("gcp", "p")}`,
					`I1204 10:00:05.000000 1 server.go:1] Created conversation ${A}`,
				].join("\n"),
			);
			const written = new Date("2026-12-04T10:00:05Z");
			utimesSync(log, written, written);
			const now = Date.parse("2026-12-06T12:00:00Z");
			const first = updateAgyLedger([root], undefined, now, "UTC");
			expect(first.sessions.map((item) => item.conversations)).toEqual([[A]]);
			rmSync(log);
			const later = updateAgyLedger([root], first, now + 60_000, "UTC");
			expect(later.since).toBe(now);
			expect(later.sessions).toEqual(first.sessions);
			// Sessions older than any budget week needs are dropped.
			expect(
				updateAgyLedger([root], later, now + 30 * 86_400_000, "UTC").sessions,
			).toEqual([]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("Antigravity budget week", () => {
	const pacificTuesday = { weekStartsOn: 2, timeZone: "America/Los_Angeles" };
	const at = (iso: string) => {
		const week = budgetWeek(Date.parse(iso), pacificTuesday);
		return [
			new Date(week.start).toISOString(),
			new Date(week.end).toISOString(),
		];
	};

	test("starts at local midnight of its weekday, following daylight saving", () => {
		// Winter: midnight Pacific is 08:00 UTC.
		expect(at("2026-12-10T12:00:00Z")).toEqual([
			"2026-12-08T08:00:00.000Z",
			"2026-12-15T08:00:00.000Z",
		]);
		// Summer: 07:00 UTC.
		expect(at("2026-07-09T12:00:00Z")).toEqual([
			"2026-07-07T07:00:00.000Z",
			"2026-07-14T07:00:00.000Z",
		]);
		// The week daylight saving ends in is an hour longer.
		expect(at("2026-10-30T12:00:00Z")).toEqual([
			"2026-10-27T07:00:00.000Z",
			"2026-11-03T08:00:00.000Z",
		]);
	});

	test("the reset instant belongs to the new week", () => {
		expect(at("2026-12-08T08:00:00Z")[0]).toBe("2026-12-08T08:00:00.000Z");
		expect(at("2026-12-08T07:59:59Z")[0]).toBe("2026-12-01T08:00:00.000Z");
		// Monday evening Pacific is already Tuesday in UTC, but still the old week.
		expect(at("2026-12-08T06:00:00Z")[0]).toBe("2026-12-01T08:00:00.000Z");
	});
});
