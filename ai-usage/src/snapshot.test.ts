import { describe, expect, test } from "bun:test";
import { Formatter } from "./format";
import { briefFor, buildSnapshot, compactFor } from "./snapshot";
import { NOW } from "./test-support";
import type { ProviderData } from "./types";

const f = new Formatter(NOW, "UTC");
const hour = 3_600_000;

const anthropicData = (session: number, weekly: number): ProviderData => ({
	windows: [
		{
			id: "five_hour",
			label: "5-hour",
			kind: "session",
			usedPercent: session,
			resetAt: NOW + 2 * hour,
		},
		{
			id: "seven_day",
			label: "Weekly",
			kind: "weekly",
			usedPercent: weekly,
			resetAt: NOW + 72 * hour,
		},
		{
			id: "seven_day_opus",
			label: "Weekly Opus",
			kind: "weekly",
			usedPercent: 99,
			scoped: true,
		},
	],
	resets: {
		observedAt: NOW,
		items: [
			{
				id: "a",
				count: 2,
				kind: "session",
				expiresAt: NOW + hour,
				usable: true,
			},
			{ id: "b", count: 1, kind: "full", expiresAt: NOW - 1, usable: true },
		],
	},
});

describe("compact display", () => {
	test("5-hour over weekly fraction with per-line levels and live resets", () => {
		expect(compactFor(anthropicData(73, 26), "ok", false, f)).toEqual({
			kind: "fraction",
			top: "73%",
			topLevel: "warn",
			bottom: "26%",
			bottomLevel: "ok",
			suffix: "↻2",
		});
	});

	test("a used-up window shows when it recovers", () => {
		const compact = compactFor(anthropicData(100, 95), "ok", true, f);
		expect(compact).toMatchObject({
			top: "2h",
			topLevel: "warn",
			bottom: "95%",
			bottomLevel: "error",
			suffix: "↻2 !",
		});
	});

	test("single windows, monthly countdown, balances, and sign-in problems", () => {
		const weekly: ProviderData = {
			windows: [
				{ id: "weekly", label: "Weekly", kind: "weekly", usedPercent: 39 },
			],
			resets: { observedAt: NOW, items: [{ id: "x", count: 1, usable: true }] },
		};
		expect(compactFor(weekly, "ok", false, f)).toEqual({
			kind: "text",
			text: "39% (↻1)",
			level: "ok",
		});
		const monthly: ProviderData = {
			windows: [
				{
					id: "monthly",
					label: "Monthly",
					kind: "monthly",
					usedPercent: 73,
					resetAt: NOW + 20 * 24 * hour,
				},
			],
		};
		expect(compactFor(monthly, "ok", false, f)).toEqual({
			kind: "text",
			text: "73% (20d)",
			level: "warn",
		});
		expect(briefFor(monthly, "ok", f)).toBe("73% · 20d");
		expect(
			compactFor(
				{ windows: [], balance: { kind: "spent", usd: 42 } },
				"ok",
				false,
				f,
			),
		).toMatchObject({ text: "$42.00 spent" });
		expect(compactFor(weekly, "reauth_required", false, f)).toMatchObject({
			text: "\u{F033E}",
			level: "dim",
		});
		expect(briefFor(weekly, "signed_out", f)).toBe("!");
	});

	test("budgets show % used and days until they reset", () => {
		const budget: ProviderData = {
			windows: [
				{
					id: "budget",
					label: "Your budget",
					kind: "other",
					usedPercent: 0.4,
					resetAt: NOW + 26 * 24 * hour,
					countdown: true,
				},
			],
			balance: { kind: "left", usd: 19.92, limitUsd: 20, spentUsd: 0.08 },
		};
		expect(compactFor(budget, "ok", false, f)).toEqual({
			kind: "text",
			text: "0% (26d)",
			level: "ok",
		});
		expect(briefFor(budget, "ok", f)).toBe("0% · 26d");
		// Windows without a countdown (e.g. ChatGPT weekly) show the number alone.
		const weekly: ProviderData = {
			windows: budget.windows.map((window) => ({
				...window,
				countdown: undefined,
			})),
		};
		expect(briefFor(weekly, "ok", f)).toBe("0%");
	});

	test("statusline brief uses the tightest unscoped window", () => {
		expect(briefFor(anthropicData(10, 80), "ok", f)).toBe("80%");
		// Stale numbers stay visible but marked, as in the bar.
		expect(briefFor(anthropicData(10, 80), "ok", f, true)).toBe("80% !");
		expect(
			briefFor({ windows: [], balance: { kind: "left", usd: 12.4 } }, "ok", f),
		).toBe("$12.40");
		expect(briefFor(undefined, "ok", f)).toBe("?");
	});

	test("a window whose reset passed counts as unused", () => {
		const rolled: ProviderData = {
			windows: [
				{
					id: "weekly",
					label: "Weekly",
					kind: "weekly",
					usedPercent: 100,
					resetAt: NOW - 1,
				},
			],
		};
		expect(briefFor(rolled, "ok", f)).toBe("0%");
		// Rounding to 100% is not the same as used up: no countdown yet.
		const almost: ProviderData = {
			windows: [
				...rolled.windows.map((window) => ({
					...window,
					usedPercent: 99.6,
					resetAt: NOW + hour,
				})),
			],
		};
		expect(compactFor(almost, "ok", false, f)).toMatchObject({
			text: "100%",
			level: "error",
		});
	});
});

describe("snapshot", () => {
	test("popovers offer usable resets and sign-in only as actions", () => {
		const snapshot = buildSnapshot({
			config: {
				providers: ["anthropic", "openai"],
				refreshMinutes: 5,
				settings: {},
				warnings: [],
			},
			state: {
				version: 1,
				providers: {
					anthropic: { data: anthropicData(73, 26), fetchedAt: NOW - 60_000 },
					openai: {
						data: { windows: [] },
						fetchedAt: NOW - hour,
						auth: { reason: "Sign-in expired", since: NOW - 30 * 60_000 },
					},
				},
			},
			availability: () => ({ ready: true }),
			now: NOW,
			timeZone: "UTC",
		});
		const [anthropic, openai] = snapshot.providers;
		expect(anthropic?.stale).toBe(false);
		expect(anthropic?.usedPercent).toBe(73);
		const actions = anthropic?.popup.filter((row) => row.kind === "action");
		expect(actions).toEqual([
			{
				kind: "action",
				title: "Use reset",
				value: "Session reset ×2 · expires Dec 06, 13:00",
				action: { type: "reset", provider: "anthropic", id: "a" },
			},
		]);
		expect(anthropic?.popup).toContainEqual({
			kind: "detail",
			title: "Limit resets",
			value: "2 available",
		});
		expect(openai?.auth).toBe("reauth_required");
		expect(openai?.stale).toBe(true);
		expect(openai?.popup).toContainEqual({
			kind: "status",
			title: "Sign-in expired · since 11:30",
		});
		expect(openai?.popup.find((row) => row.kind === "action")?.action).toEqual({
			type: "login",
			provider: "openai",
		});
	});

	test("only the soonest-expiring reset is offered, even if stored out of order", () => {
		const data: ProviderData = {
			windows: [],
			resets: {
				observedAt: NOW,
				items: [
					{ id: "never", count: 1, kind: "full", usable: true },
					{
						id: "later",
						count: 1,
						kind: "full",
						expiresAt: NOW + 48 * hour,
						usable: true,
					},
					{
						id: "soon",
						count: 1,
						kind: "full",
						expiresAt: NOW + hour,
						usable: true,
					},
				],
			},
		};
		const snapshot = buildSnapshot({
			config: {
				providers: ["openai"],
				refreshMinutes: 5,
				settings: {},
				warnings: [],
			},
			state: {
				version: 1,
				providers: { openai: { data, fetchedAt: NOW - 60_000 } },
			},
			availability: () => ({ ready: true }),
			now: NOW,
			timeZone: "UTC",
		});
		const popup = snapshot.providers[0]?.popup ?? [];
		expect(
			popup.flatMap((row) =>
				row.action?.type === "reset" ? [row.action.id] : [],
			),
		).toEqual(["soon"]);
		expect(popup).toContainEqual({
			kind: "detail",
			title: "Limit resets",
			value: "3 available",
		});
	});

	test("missing API keys explain the fix instead of offering sign-in", () => {
		const snapshot = buildSnapshot({
			config: {
				providers: ["llm-hub"],
				refreshMinutes: 5,
				settings: { "llm-hub": { baseUrl: "https://hub.example" } },
				warnings: [],
			},
			state: { version: 1, providers: {} },
			availability: () => ({
				ready: false,
				reason: "API key missing",
				fix: "Add LLM_HUB_API_KEY to mise secrets",
				signIn: false,
			}),
			now: NOW,
		});
		const view = snapshot.providers[0];
		expect(view?.auth).toBe("signed_out");
		expect(view?.baseUrls).toEqual(["https://hub.example"]);
		expect(view?.popup).toContainEqual({
			kind: "note",
			value: "Add LLM_HUB_API_KEY to mise secrets",
		});
		expect(view?.popup.find((row) => row.kind === "action")?.action).toEqual({
			type: "retry",
			provider: "llm-hub",
		});
	});
});
