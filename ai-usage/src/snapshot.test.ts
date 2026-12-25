import { describe, expect, test } from "bun:test";
import { parseConfig } from "./config";
import { Formatter } from "./format";
import {
	type AuthStatus,
	briefPartsFor,
	buildSnapshot,
	compactFor,
	providerBriefParts,
	providerUsedPercent,
} from "./snapshot";
import { NOW } from "./test-support";
import { type AccountData, PROVIDER_IDS, type ProviderData } from "./types";

const f = new Formatter(NOW, "UTC");
const hour = 3_600_000;
const brief = (
	data: ProviderData | undefined,
	auth: AuthStatus,
	stale = false,
) =>
	briefPartsFor(data, auth, f, stale)
		.map((part) => part.text)
		.join(" ");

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
			top: "73% (2h)",
			topLevel: "warn",
			bottom: "26% (3d)",
			bottomLevel: "ok",
			suffix: "↻2",
		});
	});

	test("a used-up window shows when it recovers", () => {
		const compact = compactFor(anthropicData(100, 95), "ok", true, f);
		expect(compact).toMatchObject({
			top: "100% (2h)",
			topLevel: "error",
			bottom: "95% (3d)",
			bottomLevel: "error",
			suffix: "↻2 !",
		});
		// One line: a used-up 5-hour window shows its recovery time too.
		const session = anthropicData(100, 0).windows.slice(0, 1);
		expect(compactFor({ windows: session }, "ok", false, f)).toEqual({
			kind: "text",
			text: "100% (2h)",
			level: "error",
		});
		expect(
			compactFor(
				{ windows: [{ ...session[0], usedPercent: 99.6 }] } as ProviderData,
				"ok",
				false,
				f,
			),
		).toMatchObject({ text: "100%" });
	});

	test("single windows, monthly countdown, balances, and sign-in problems", () => {
		const weekly: ProviderData = {
			windows: [
				{
					id: "weekly",
					label: "Weekly",
					kind: "weekly",
					usedPercent: 39,
					resetAt: NOW + 3 * 24 * hour,
				},
			],
			resets: { observedAt: NOW, items: [{ id: "x", count: 1, usable: true }] },
		};
		expect(compactFor(weekly, "ok", false, f)).toEqual({
			kind: "text",
			text: "39% (3d ↻1)",
			level: "ok",
		});
		// Statuslines show the number alone, without time to reset.
		expect(brief(weekly, "ok")).toBe("39%");
		// Short windows (5-hour) show the number alone.
		const session: ProviderData = {
			windows: [
				{
					id: "session",
					label: "5-hour",
					kind: "session",
					usedPercent: 39,
					resetAt: NOW + 2 * hour,
				},
			],
		};
		expect(compactFor(session, "ok", false, f)).toMatchObject({
			text: "39%",
		});
		expect(brief(session, "ok")).toBe("39%");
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
		expect(brief(monthly, "ok")).toBe("73%");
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
		expect(brief(weekly, "signed_out")).toBe("!");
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
		expect(brief(budget, "ok")).toBe("0%");
		// Other windows without a countdown flag show the number alone.
		const unflagged: ProviderData = {
			windows: budget.windows.map((window) => ({
				...window,
				countdown: undefined,
			})),
		};
		expect(compactFor(unflagged, "ok", false, f)).toMatchObject({ text: "0%" });
	});

	test("statusline brief: 5-hour then dimmed weekly, else the tightest window", () => {
		// Model-scoped weeklies (99% here) stay out of the statusline.
		expect(briefPartsFor(anthropicData(10, 80), "ok", f)).toEqual([
			{ text: "10%" },
			{ text: "80%", dim: true },
		]);
		expect(brief(anthropicData(10, 80), "ok")).toBe("10% 80%");
		// Stale numbers stay visible but marked, as in the bar.
		expect(brief(anthropicData(10, 80), "ok", true)).toBe("10% 80% !");
		const weeklyAndBudget: ProviderData = {
			windows: [
				{ id: "weekly", label: "Weekly", kind: "weekly", usedPercent: 30 },
				{ id: "budget", label: "Budget", kind: "other", usedPercent: 60 },
			],
		};
		expect(brief(weeklyAndBudget, "ok")).toBe("60%");
		expect(
			brief({ windows: [], balance: { kind: "left", usd: 12.4 } }, "ok"),
		).toBe("$12.40");
		expect(brief(undefined, "ok")).toBe("?");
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
		expect(brief(rolled, "ok")).toBe("0%");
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
			text: "100% (1h)",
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
					anthropic: {
						data: { accounts: [{ ...anthropicData(73, 26), id: "acct" }] },
						fetchedAt: NOW - 60_000,
					},
					openai: {
						data: { accounts: [{ windows: [], id: "o" }] },
						fetchedAt: NOW - hour,
						auth: {
							reason: "CLIProxyAPI rejected the management key",
							since: NOW - 30 * 60_000,
						},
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
				action: {
					type: "reset",
					provider: "anthropic",
					id: "a",
					account: "acct",
				},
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
			title: "CLIProxyAPI rejected the management key · since 11:30",
		});
		expect(openai?.popup.find((row) => row.kind === "action")?.action).toEqual({
			type: "retry",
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
				providers: {
					openai: {
						data: { accounts: [{ ...data, id: "acct" }] },
						fetchedAt: NOW - 60_000,
					},
				},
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

	test("a provider that is not shown still has an identity, so a session it bills gets its icon", () => {
		const config = parseConfig(
			'providers = ["copilot"]\n[llm-hub]\nbase_url = "https://hub.example/"\n',
		);
		const snapshot = buildSnapshot({
			config,
			state: { version: 1, providers: {} },
			availability: () => ({ ready: true }),
			now: NOW,
		});
		expect(snapshot.providers.map((view) => view.id)).toEqual(["copilot"]);
		expect(snapshot.identities.map((identity) => identity.id).sort()).toEqual(
			[...PROVIDER_IDS].sort(),
		);
		// An unlisted provider's endpoint still attributes a harness pointed at it.
		expect(
			snapshot.identities.find((identity) => identity.id === "llm-hub")
				?.baseUrls,
		).toEqual(["https://hub.example"]);
		const shown = snapshot.providers[0];
		expect(
			snapshot.identities.find((identity) => identity.id === shown?.id)?.icon,
		).toBe(shown?.icon);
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

describe("several accounts of one provider", () => {
	const claude = (
		id: string,
		session: number,
		weekly: number,
	): AccountData => ({
		...anthropicData(session, weekly),
		id,
	});

	test("headroom follows the least-used billable account; statusline lists routable accounts", () => {
		const accounts = [claude("a", 100, 95), claude("b", 10, 20)];
		expect(
			providerBriefParts(accounts, "ok", f).map((part) => part.text),
		).toEqual(["100%", "95%,", "10%", "20%"]);
		// Gating only blocks once every billable account is spent.
		expect(providerUsedPercent(accounts, NOW)).toBe(20);
	});

	test("an account to sign in again is never counted as headroom or shown while another is active", () => {
		const accounts = [
			{ ...claude("a", 5, 5), signIn: true },
			claude("b", 80, 90),
		];
		expect(
			providerBriefParts(accounts, "ok", f).map((part) => part.text),
		).toEqual(["80%", "90%"]);
		expect(providerUsedPercent(accounts, NOW)).toBe(90);
	});

	test("statusline brief shows only routable accounts, falling back when none are routable", () => {
		const accounts: AccountData[] = [
			{ ...claude("off", 48, 48), disabled: true },
			{ ...claude("cooling", 100, 95), unavailable: true },
			claude("active", 12, 34),
		];
		expect(providerBriefParts(accounts, "ok", f, true)).toEqual([
			{ text: "12%" },
			{ text: "34%", dim: true },
			{ text: "!" },
		]);
		// When every enabled account is cooling down, keep showing those rather than disabled siblings.
		const allCooling: AccountData[] = [
			{ ...claude("off", 48, 48), disabled: true },
			{ ...claude("cooling", 100, 95), unavailable: true },
		];
		expect(providerBriefParts(allCooling, "ok", f)).toEqual([
			{ text: "100%" },
			{ text: "95%", dim: true },
		]);
		// When every account is disabled, fall back to showing them dimmed.
		const allDisabled: AccountData[] = [
			{ ...claude("off1", 48, 50), disabled: true },
			{ ...claude("off2", 10, 20), disabled: true },
		];
		expect(providerBriefParts(allDisabled, "ok", f)).toEqual([
			{ text: "48%", dim: true },
			{ text: "50%,", dim: true },
			{ text: "10%", dim: true },
			{ text: "20%", dim: true },
		]);
	});

	test("each account keeps its own stacked or single-line layout and isolated popup", () => {
		const snapshot = buildSnapshot({
			config: {
				providers: ["antigravity"],
				refreshMinutes: 5,
				settings: {},
				warnings: [],
			},
			state: {
				version: 1,
				providers: {
					antigravity: {
						fetchedAt: NOW - 60_000,
						data: {
							accounts: [
								{
									id: "ent_1",
									account: "work@company.example",
									plan: "Gemini Enterprise Standard",
									observedAt: NOW - 60_000,
									windows: [
										{
											id: "weekly-budget",
											label: "Weekly budget",
											kind: "weekly",
											usedPercent: 48,
											resetAt: NOW + 77 * hour,
										},
									],
								},
								{
									id: "pers_1",
									account: "me@gmail.example",
									plan: "Google AI Pro",
									observedAt: NOW - 60_000,
									windows: [
										{
											id: "g-5h",
											label: "Gemini 5-hour",
											kind: "session",
											usedPercent: 15,
											resetAt: NOW + 2 * hour,
										},
										{
											id: "g-wk",
											label: "Gemini Weekly",
											kind: "weekly",
											usedPercent: 30,
											resetAt: NOW + 72 * hour,
										},
									],
								},
							],
						},
					},
				},
			},
			availability: () => ({ ready: true }),
			now: NOW,
			timeZone: "UTC",
		});
		const ag = snapshot.providers[0];
		expect(ag?.accounts).toHaveLength(2);
		const [enterprise, personal] = ag?.accounts ?? [];
		expect(enterprise?.compact).toEqual({
			kind: "text",
			text: "48% (3d5h)",
			level: "ok",
		});
		expect(personal?.compact).toEqual({
			kind: "fraction",
			top: "15% (2h)",
			topLevel: "ok",
			bottom: "30% (3d)",
			bottomLevel: "ok",
			suffix: "",
		});
		// Plan sits in its own subtitle row below the provider header, never truncated into the title.
		expect(enterprise?.popup.slice(0, 3)).toEqual([
			{ kind: "header", title: "Antigravity", value: "Updated at 11:59" },
			{ kind: "subtitle", title: "Gemini Enterprise Standard" },
			{ kind: "status", title: "Current" },
		]);
		expect(personal?.popup.slice(0, 3)).toEqual([
			{ kind: "header", title: "Antigravity", value: "Updated at 11:59" },
			{ kind: "subtitle", title: "Google AI Pro" },
			{ kind: "status", title: "Current" },
		]);
		// Each popup shows only its own account and indents window reset rows as subdetails.
		expect(JSON.stringify(enterprise?.popup)).not.toContain("me@gmail.example");
		expect(JSON.stringify(personal?.popup)).not.toContain(
			"work@company.example",
		);
		expect(personal?.popup).toContainEqual({
			kind: "subdetail",
			title: "Resets",
			value: "Dec 06, 14:00 · 2h",
		});
	});

	test("quota pools of one account get their own bar entries and share its popover", () => {
		const pool = (
			name: string,
			session: number,
			weekly: number,
			hours: number,
			scoped: boolean,
		): AccountData["windows"] => [
			{
				id: `${name}-5h`,
				label: `${name} 5-hour`,
				kind: "session",
				usedPercent: session,
				resetAt: NOW + hours * hour,
				pool: name,
				scoped,
			},
			{
				id: `${name}-wk`,
				label: `${name} Weekly`,
				kind: "weekly",
				usedPercent: weekly,
				resetAt: NOW + 10 * hours * hour,
				pool: name,
				scoped,
			},
		];
		const account: AccountData = {
			id: "antigravity",
			windows: [
				...pool("Gemini", 10, 2, 1, true),
				...pool("Claude/GPT", 0, 95, 2, false),
			],
		};
		const build = (data: AccountData) =>
			buildSnapshot({
				config: {
					providers: ["antigravity"],
					refreshMinutes: 5,
					settings: {},
					warnings: [],
				},
				state: {
					version: 1,
					providers: {
						antigravity: { fetchedAt: NOW, data: { accounts: [data] } },
					},
				},
				availability: () => ({ ready: true }),
				now: NOW,
				timeZone: "UTC",
			}).providers[0];
		const view = build(account);
		expect(view?.accounts.map(({ id, compact }) => [id, compact])).toEqual([
			[
				"antigravity-gemini",
				{
					kind: "fraction",
					top: "10% (1h)",
					topLevel: "ok",
					bottom: "2% (10h)",
					bottomLevel: "ok",
					suffix: "",
				},
			],
			[
				"antigravity-claude-gpt",
				{
					kind: "fraction",
					top: "0% (2h)",
					topLevel: "ok",
					bottom: "95% (20h)",
					bottomLevel: "error",
					suffix: "",
				},
			],
		]);
		expect(view?.accounts.map((entry) => entry.continuesAccount)).toEqual([
			undefined,
			true,
		]);
		expect(view?.accounts[0]?.popup).toEqual(view?.accounts[1]?.popup ?? []);
		// The statusline and quota gate still follow the pool nearest its limit.
		expect(view?.brief).toBe("0% 95%");
		expect(view?.usedPercent).toBe(95);
		// Signing in is per account, so it shows one lock rather than one per pool.
		expect(build({ ...account, signIn: true })?.accounts).toHaveLength(1);
	});

	test("synthesized quota pool ids stay unique, trimmed, and within 64 chars", () => {
		const win = (id: string, pool: string): AccountData["windows"][number] => ({
			id,
			label: id,
			kind: "weekly",
			usedPercent: 10,
			pool,
		});
		const prefix = "a".repeat(24);
		const longAccountId = "x".repeat(64);
		const view = buildSnapshot({
			config: {
				providers: ["antigravity"],
				refreshMinutes: 5,
				settings: {},
				warnings: [],
			},
			state: {
				version: 1,
				providers: {
					antigravity: {
						fetchedAt: NOW,
						data: {
							accounts: [
								{
									id: "antigravity",
									windows: [
										win("g", "Gemini"),
										win("p1", "Foo/Bar!"),
										win("p2", "!Foo Bar"),
										win("empty", "---"),
									],
								},
								{
									id: "antigravity-gemini",
									windows: [win("solo", "Only")],
								},
								{
									id: longAccountId,
									windows: [win("l1", `${prefix} 1`), win("l2", `${prefix} 2`)],
								},
							],
						},
					},
				},
			},
			availability: () => ({ ready: true }),
			now: NOW,
			timeZone: "UTC",
		}).providers[0];
		const ids = view?.accounts.map((entry) => entry.id) ?? [];
		expect(ids).toEqual([
			"antigravity-gemini-2",
			"antigravity-foo-bar",
			"antigravity-foo-bar-2",
			"antigravity-pool-4",
			"antigravity-gemini",
			`${"x".repeat(39)}-${prefix}`,
			`${"x".repeat(39)}-${"a".repeat(22)}-2`,
		]);
		expect(new Set(ids).size).toBe(ids.length);
		for (const id of ids) {
			expect(id).toMatch(/^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/);
		}
	});

	test("disabled accounts render dimmed, annotate their popover, and never count as headroom", () => {
		const snapshot = buildSnapshot({
			config: {
				providers: ["anthropic"],
				refreshMinutes: 5,
				settings: {},
				warnings: [],
			},
			state: {
				version: 1,
				providers: {
					anthropic: {
						fetchedAt: NOW - 60_000,
						data: {
							accounts: [
								{
									...claude("off", 95, 26),
									account: "paused@example.com",
									disabled: true,
									observedAt: NOW - 60_000,
								},
							],
						},
					},
				},
			},
			availability: () => ({ ready: true }),
			now: NOW,
			timeZone: "UTC",
		});
		const view = snapshot.providers[0];
		expect(view?.auth).toBe("ok");
		expect(view?.usedPercent).toBeUndefined();
		expect(view?.compact).toEqual({
			kind: "fraction",
			top: "95% (2h)",
			topLevel: "dim",
			bottom: "26% (3d)",
			bottomLevel: "dim",
			suffix: "↻2",
		});
		expect(view?.accounts[0]?.compact).toEqual(view?.compact);
		expect(view?.briefParts).toEqual([
			{ text: "95%", dim: true },
			{ text: "26%", dim: true },
		]);
		expect(view?.accounts[0]?.popup).toContainEqual({
			kind: "status",
			title: "Disabled in CLIProxyAPI",
		});
		expect(view?.accounts[0]?.popup).toContainEqual({
			kind: "action",
			title: "Open CLIProxyAPI…",
			value: "Enable account there",
			action: { type: "login", provider: "anthropic" },
		});
	});
});
