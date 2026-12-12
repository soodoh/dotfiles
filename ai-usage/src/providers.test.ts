import { describe, expect, test } from "bun:test";
import {
	claudePlan,
	parseAnthropicGrants,
	parseAnthropicUsage,
} from "./providers/anthropic";
import { budgetWeek, parseAntigravityQuota } from "./providers/antigravity";
import {
	liteLlmDuration,
	openRouterKeys,
	parseLiteLlmBudgetExceeded,
	parseLiteLlmUsage,
	parseOpenRouterKey,
} from "./providers/api-key";
import { parseCopilotUsage } from "./providers/copilot";
import { parseOpenAiResetCredits, parseOpenAiUsage } from "./providers/openai";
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

describe("API-key balances", () => {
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
				windowSeconds: 30 * 86400,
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
		expect([
			liteLlmDuration("1mo"),
			liteLlmDuration("24h"),
			liteLlmDuration("soon"),
		]).toEqual([30 * 86400, 86400, undefined]);
	});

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
			windows.map(({ id, kind, usedPercent, windowSeconds }) => [
				id,
				kind,
				usedPercent,
				windowSeconds,
			]),
		).toEqual([
			["five", "session", 75, 18000],
			["week", "weekly", 100, 604800],
			["day", "other", 50, 86400],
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
			windows.map(({ label, kind, scoped, windowSeconds }) => [
				label,
				kind,
				scoped ?? false,
				windowSeconds,
			]),
		).toEqual([
			["Gemini 5-hour", "session", false, 18000],
			["Gemini Weekly", "weekly", false, 604800],
			["Claude/GPT 5-hour", "session", true, 18000],
			["Claude/GPT Weekly", "weekly", true, 604800],
		]);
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
