import type { UsageConfig } from "./config";
import { Formatter, type Level, levelForUsed, money, quantity } from "./format";
import { PROVIDERS } from "./providers";
import type { Availability } from "./providers/types";
import {
	type AccountData,
	PROVIDER_IDS,
	type ProviderData,
	type ProviderId,
	type ProviderState,
	type ResetItem,
	type UsageState,
	type UsageWindow,
} from "./types";

export const SNAPSHOT_SCHEMA = 1;
const STALE_MIN_MS = 15 * 60_000;

export type Compact =
	| { kind: "text"; text: string; level: Level }
	| {
			kind: "fraction";
			top: string;
			topLevel: Level;
			bottom: string;
			bottomLevel: Level;
			suffix: string;
	  };

export type RowAction =
	| { type: "reset"; provider: ProviderId; id: string; account?: string }
	| { type: "login"; provider: ProviderId }
	| { type: "retry"; provider: ProviderId };

export type Row = {
	kind:
		| "header"
		| "subtitle"
		| "status"
		| "detail"
		| "subdetail"
		| "divider"
		| "spacer"
		| "note"
		| "action";
	title?: string;
	value?: string;
	action?: RowAction;
};

/** One bar entry and popover for a single upstream account. */
export type AccountView = {
	/** Stable identifier within the provider (CLIProxyAPI auth index or "key"). */
	id: string;
	compact: Compact;
	popup: Row[];
};

export type AuthStatus = "ok" | "signed_out" | "reauth_required";

/**
 * Who a provider is, whether or not it is shown: enough for a statusline to
 * draw the icon of whichever provider bills a session.
 */
export type ProviderIdentity = {
	id: ProviderId;
	name: string;
	icon: string;
	/** Hosts a harness can point at to bill through this provider. */
	baseUrls: string[];
};

/** Credential-free contract read by Sketchybar and every harness adapter. */
export type ProviderView = ProviderIdentity & {
	auth: AuthStatus;
	stale: boolean;
	fetchedAt?: number;
	/** Highest used % across unscoped windows (for quota gating). */
	usedPercent?: number;
	/** Statusline text: `briefParts` joined by spaces. */
	brief: string;
	/** Statusline text in parts; `dim` parts are secondary (weekly beside 5-hour). */
	briefParts: BriefPart[];
	compact: Compact;
	popup: Row[];
	/** Per-account bar entries and popovers when the provider has live accounts. */
	accounts: AccountView[];
};

/** Where a harness pointed at CLIProxyAPI is billed, by requested model id. */
export type SnapshotRoutes = {
	baseUrls: string[];
	models: Record<string, ProviderId>;
};

export type Snapshot = {
	schema: typeof SNAPSHOT_SCHEMA;
	generatedAt: number;
	/** Enabled providers, in display order, with their usage. */
	providers: ProviderView[];
	/**
	 * Providers fetched but not shown, so a statusline still has usage for a
	 * session they bill: only those with accounts or a key problem.
	 */
	hidden: ProviderView[];
	/** Every known provider, shown or not. */
	identities: ProviderIdentity[];
	routes?: SnapshotRoutes;
};

/**
 * Rounded % used; a passed reset means the window rolled over since this
 * observation. Not capped: a limit enforced after the fact (a spending cap)
 * can be exceeded, and that should show.
 */
function usedPercent(window: UsageWindow, now: number): number {
	if (window.resetAt !== undefined && window.resetAt <= now) return 0;
	return Math.max(0, Math.round(window.usedPercent));
}

function primaryWindows(data: ProviderData | undefined): UsageWindow[] {
	return (data?.windows ?? []).filter((window) => !window.scoped);
}

/** Unspent, unexpired resets, soonest expiry first (no expiry last). */
function availableResets(
	data: ProviderData | undefined,
	now: number,
): ResetItem[] {
	return (data?.resets?.items ?? [])
		.filter(
			(item) =>
				item.count > 0 &&
				(item.expiresAt === undefined || item.expiresAt > now),
		)
		.sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity));
}

function resetCount(items: ResetItem[]): number {
	return items.reduce((sum, item) => sum + item.count, 0);
}

/** Weekly and longer limits, and budgets, show when they reset. */
function showsCountdown(window: UsageWindow): boolean {
	return (
		window.countdown === true ||
		window.kind === "weekly" ||
		window.kind === "monthly"
	);
}

/** Time to reset for a window that has not rolled over yet. */
function timeToReset(window: UsageWindow, f: Formatter): string | undefined {
	return window.resetAt !== undefined && window.resetAt > f.now
		? f.countdown(window.resetAt)
		: undefined;
}

export function compactFor(
	data: ProviderData | undefined,
	auth: AuthStatus,
	stale: boolean,
	f: Formatter,
	dim = false,
): Compact {
	if (auth !== "ok") return { kind: "text", text: "\u{F033E}", level: "dim" };
	if (!data) return { kind: "text", text: "?", level: "dim" };
	const windows = primaryWindows(data);
	const resets = resetCount(availableResets(data, f.now));
	const flags = [resets > 0 ? `↻${resets}` : "", stale ? "!" : ""].filter(
		Boolean,
	);
	const session = windows.find((window) => window.kind === "session");
	const weekly = windows.find((window) => window.kind === "weekly");
	if (session && weekly) {
		// Each line: % used, then its time to reset in parentheses.
		const line = (window: UsageWindow) => {
			const used = usedPercent(window, f.now);
			const time = timeToReset(window, f);
			return {
				text: time ? `${used}% (${time})` : `${used}%`,
				level: dim ? ("dim" as const) : levelForUsed(used),
			};
		};
		const top = line(session);
		const bottom = line(weekly);
		return {
			kind: "fraction",
			top: top.text,
			topLevel: top.level,
			bottom: bottom.text,
			bottomLevel: bottom.level,
			suffix: flags.join(" "),
		};
	}
	const staleMark = stale ? " !" : "";
	if (windows.length > 0) {
		const tightest = windows.reduce((a, b) =>
			usedPercent(b, f.now) > usedPercent(a, f.now) ? b : a,
		);
		const used = usedPercent(tightest, f.now);
		// A used-up window always shows when it recovers.
		const time =
			showsCountdown(tightest) || tightest.usedPercent >= 100
				? timeToReset(tightest, f)
				: undefined;
		const details = [time, resets > 0 ? `↻${resets}` : ""].filter(Boolean);
		const text = details.length
			? `${used}% (${details.join(" ")})`
			: `${used}%`;
		return {
			kind: "text",
			text: `${text}${staleMark}`,
			level: dim ? "dim" : levelForUsed(used),
		};
	}
	if (data.balance) {
		const text =
			data.balance.kind === "spent"
				? `${money(data.balance.usd)} spent`
				: money(data.balance.usd);
		return {
			kind: "text",
			text: `${text}${staleMark}`,
			level: dim ? "dim" : "ok",
		};
	}
	return { kind: "text", text: `?${staleMark}`, level: "dim" };
}

export type BriefPart = { text: string; dim?: boolean };

/**
 * Statusline parts, without reset times: 5-hour then a dimmed weekly %
 * (`73% 26%`), else the tightest window's %; `!` for sign-in problems, a
 * trailing `!` when stale.
 */
export function briefPartsFor(
	data: ProviderData | undefined,
	auth: AuthStatus,
	f: Formatter,
	stale = false,
	dim = false,
): BriefPart[] {
	if (auth !== "ok") return [{ text: "!" }];
	const finish = (parts: BriefPart[]): BriefPart[] =>
		dim ? parts.map((part) => ({ ...part, dim: true })) : parts;
	const mark = stale ? [{ text: "!" }] : [];
	const windows = primaryWindows(data);
	const session = windows.find((window) => window.kind === "session");
	const weekly = windows.find((window) => window.kind === "weekly");
	if (session && weekly) {
		return finish([
			{ text: `${usedPercent(session, f.now)}%` },
			{ text: `${usedPercent(weekly, f.now)}%`, dim: true },
			...mark,
		]);
	}
	if (windows.length > 0) {
		const tightest = windows.reduce((a, b) =>
			usedPercent(b, f.now) > usedPercent(a, f.now) ? b : a,
		);
		return finish([{ text: `${usedPercent(tightest, f.now)}%` }, ...mark]);
	}
	if (data?.balance) {
		const text =
			data.balance.kind === "spent"
				? `${money(data.balance.usd)} spent`
				: money(data.balance.usd);
		return finish([{ text }, ...mark]);
	}
	return finish([{ text: "?" }]);
}

/** Plain statusline text: the parts joined by spaces. */
export function briefFor(
	data: ProviderData | undefined,
	auth: AuthStatus,
	f: Formatter,
	stale = false,
): string {
	return briefPartsFor(data, auth, f, stale)
		.map((part) => part.text)
		.join(" ");
}

const RESET_KINDS: Record<string, string> = {
	session: "Session reset",
	weekly: "Weekly reset",
	full: "Full reset",
};

function copilotRows(data: ProviderData, f: Formatter): Row[] {
	const quota = data.copilot;
	const rows: Row[] = [];
	const expired = quota?.resetAt !== undefined && quota.resetAt <= f.now;
	const unit =
		quota?.unit === "credits"
			? "AI credits"
			: quota?.unit === "requests"
				? "requests"
				: "units";
	rows.push({
		kind: "detail",
		title: "Billing",
		value:
			quota?.unit === "credits"
				? "AI credits"
				: quota?.unit === "requests"
					? "Premium requests"
					: "Not reported",
	});
	if (!quota || expired) {
		rows.push({
			kind: "detail",
			title: "Quota",
			value: expired ? "Expired · awaiting refresh" : "Unavailable",
		});
	} else {
		if (quota.unlimited) {
			rows.push({ kind: "detail", title: "Allowance", value: "Unlimited" });
			if (quota.creditsUsed !== undefined) {
				rows.push({
					kind: "detail",
					title: "Credits used",
					value: `${quantity(quota.creditsUsed)} AI credits`,
				});
			}
		} else {
			rows.push({
				kind: "detail",
				title: "Used",
				value:
					quota.percentUsed !== undefined
						? `${Math.round(quota.percentUsed)}%`
						: "Unavailable",
			});
			if (quota.used !== undefined && quota.allowance !== undefined) {
				rows.push({
					kind: "detail",
					title: "Used / allowance",
					value: `${quantity(quota.used)} / ${quantity(quota.allowance)} ${unit}`,
				});
			} else if (quota.allowance !== undefined) {
				rows.push({
					kind: "detail",
					title: "Allowance",
					value: `${quantity(quota.allowance)} ${unit}`,
				});
			}
			rows.push({
				kind: "detail",
				title: "Remaining",
				value:
					quota.remaining !== undefined
						? `${quantity(quota.remaining)} ${unit}`
						: "Unavailable",
			});
		}
		rows.push({
			kind: "detail",
			title: "Resets",
			value:
				quota.resetAt !== undefined
					? f.resetDate(quota.resetAt)
					: "Not reported",
		});
		rows.push({
			kind: "detail",
			title: "Paid overage",
			value:
				quota.overagePermitted === undefined
					? "Not reported"
					: quota.overagePermitted
						? "Allowed"
						: "Not allowed",
		});
		if (quota.overageUsed !== undefined) {
			rows.push({
				kind: "detail",
				title: "Overage used",
				value: `${quantity(quota.overageUsed)} ${unit}`,
			});
		}
	}
	if (data.plan === "Business" || data.plan === "Enterprise") {
		rows.push({
			kind: "note",
			value: "Reported account quota, not organization pool.",
		});
	}
	return rows;
}

function dataRows(id: ProviderId, data: ProviderData, f: Formatter): Row[] {
	if (id === "copilot") return copilotRows(data, f);
	const rows: Row[] = [];
	for (const window of data.windows) {
		rows.push({
			kind: "detail",
			title: window.label,
			value: `${usedPercent(window, f.now)}% used`,
		});
		if (window.resetAt !== undefined && window.resetAt > f.now) {
			rows.push({
				kind: "subdetail",
				title: "Resets",
				value: f.resetDate(window.resetAt),
			});
		}
	}
	if (data.credits !== undefined) {
		rows.push({
			kind: "detail",
			title: "Credit balance",
			value:
				data.credits === "unlimited"
					? "Unlimited"
					: `${quantity(data.credits)} credits`,
		});
	}
	const balance = data.balance;
	if (balance) {
		if (balance.spentUsd !== undefined && balance.limitUsd !== undefined) {
			rows.push(
				{
					kind: "detail",
					title: "Spent",
					value: `${money(balance.spentUsd)} of ${money(balance.limitUsd)}`,
				},
				{ kind: "detail", title: "Left", value: money(balance.usd) },
			);
		} else if (balance.kind === "spent") {
			rows.push(
				{ kind: "detail", title: "Spent", value: money(balance.usd) },
				{ kind: "detail", title: "Budget", value: "None set" },
			);
		} else {
			rows.push({
				kind: "detail",
				title: "Balance",
				value: money(balance.usd),
			});
			if (balance.limitUsd !== undefined) {
				rows.push({
					kind: "detail",
					title: "Limit",
					value: money(balance.limitUsd),
				});
			}
		}
		if (balance.purchasedUsd !== undefined) {
			rows.push({
				kind: "detail",
				title: "Purchased",
				value: money(balance.purchasedUsd),
			});
		}
		const windowReset = data.windows.some(
			(window) => window.resetAt !== undefined,
		);
		if (
			!windowReset &&
			balance.resetAt !== undefined &&
			balance.resetAt > f.now
		) {
			rows.push({
				kind: "detail",
				title: "Period resets",
				value: f.resetDate(balance.resetAt),
			});
		}
		if (balance.teamLimitUsd !== undefined) {
			rows.push({
				kind: "note",
				value: `Team pool: ${money(balance.teamSpentUsd ?? 0)} of ${money(balance.teamLimitUsd)} used`,
			});
		}
	}
	for (const detail of data.details ?? []) {
		rows.push({ kind: "detail", ...detail });
	}
	if (rows.length === 0)
		rows.push({ kind: "detail", title: "Usage", value: "Not reported" });
	return rows;
}

function resetRows(
	id: ProviderId,
	account: AccountData,
	spendable: boolean,
	f: Formatter,
): Row[] {
	if (!account.resets) return [];
	const items = availableResets(account, f.now);
	const count = resetCount(items);
	const rows: Row[] = [
		{ kind: "spacer" },
		{
			kind: "detail",
			title: "Limit resets",
			value: `${count > 0 ? `${count} available` : "None available"}${
				account.resets.lookupFailed ? " · last observed" : ""
			}`,
		},
	];
	for (const [index, item] of items.entries()) {
		const label = RESET_KINDS[item.kind ?? "full"] ?? "Reset";
		const expires =
			item.expiresAt !== undefined
				? `expires ${f.date(item.expiresAt)}`
				: "no expiry";
		const multiple = item.count > 1 ? ` ×${item.count}` : "";
		// Only the soonest-expiring reset is spendable; later ones would waste it.
		if (index === 0 && item.usable && spendable) {
			rows.push({
				kind: "action",
				title: "Use reset",
				value: `${label}${multiple} · ${expires}`,
				action: {
					type: "reset",
					provider: id,
					id: item.id,
					account: account.id,
				},
			});
		} else {
			rows.push({
				kind: "detail",
				title: "",
				value: `${label}${multiple} · ${item.usable ? expires : "not usable now"}`,
			});
		}
	}
	if (account.resets.observedAt < f.now - 2 * 60_000) {
		rows.push({
			kind: "note",
			value: `Resets checked at ${f.clock(account.resets.observedAt)} (${f.ago(account.resets.observedAt)})`,
		});
	}
	return rows;
}

const LOCK = "\u{F033E}";
const LEVELS: Level[] = ["ok", "warn", "error"];

/** Requests rotate across accounts, so the one with the most headroom sets the color. */
function bestLevel(levels: Level[]): Level {
	const live = levels.filter((level) => level !== "dim");
	if (live.length === 0) return "dim";
	return (
		LEVELS[Math.min(...live.map((level) => LEVELS.indexOf(level)))] ?? "ok"
	);
}

/** Who can be billed: accounts CLIProxyAPI has not signed out. */
function liveAccounts(data: ProviderState["data"]): AccountData[] {
	return (data?.accounts ?? []).filter((account) => !account.signIn);
}

export function providerAuth(
	availability: Availability,
	state: ProviderState | undefined,
): AuthStatus {
	if (!availability.ready) return "signed_out";
	if (state?.auth) return "reauth_required";
	const accounts = state?.data?.accounts;
	if (accounts && accounts.length === 0) return "signed_out";
	if (accounts && liveAccounts(state.data).length === 0)
		return "reauth_required";
	return "ok";
}

/** One account as before; several side by side, separated by commas. */
export function providerCompact(
	accounts: AccountData[] | undefined,
	auth: AuthStatus,
	stale: boolean,
	f: Formatter,
): Compact {
	if (auth !== "ok" || !accounts || accounts.length <= 1)
		return compactFor(accounts?.[0], auth, stale, f, accounts?.[0]?.disabled);
	const parts = accounts.map(
		(account): Compact =>
			account.signIn
				? { kind: "text", text: LOCK, level: "dim" }
				: compactFor(account, "ok", false, f, account.disabled),
	);
	const resets = accounts.reduce(
		(sum, account) =>
			account.signIn ? sum : sum + resetCount(availableResets(account, f.now)),
		0,
	);
	const fractions = parts.filter(
		(part): part is Extract<Compact, { kind: "fraction" }> =>
			part.kind === "fraction",
	);
	if (fractions.length === parts.length) {
		return {
			kind: "fraction",
			top: fractions.map((part) => part.top).join(", "),
			topLevel: bestLevel(fractions.map((part) => part.topLevel)),
			bottom: fractions.map((part) => part.bottom).join(", "),
			bottomLevel: bestLevel(fractions.map((part) => part.bottomLevel)),
			suffix: [resets > 0 ? `↻${resets}` : "", stale ? "!" : ""]
				.filter(Boolean)
				.join(" "),
		};
	}
	return {
		kind: "text",
		text: `${parts
			.map((part) =>
				part.kind === "text" ? part.text : `${part.top} · ${part.bottom}`,
			)
			.join(", ")}${stale ? " !" : ""}`,
		level: bestLevel(
			parts.map((part) =>
				part.kind === "text"
					? part.level
					: bestLevel([part.topLevel, part.bottomLevel]),
			),
		),
	};
}

/** Accounts CLIProxyAPI will currently route requests to. */
function routableAccounts(accounts: AccountData[]): AccountData[] {
	return accounts.filter(
		(account) => !account.disabled && !account.signIn && !account.unavailable,
	);
}

/**
 * Statusline parts for the accounts CLIProxyAPI is routing to: routable
 * accounts first, falling back to enabled live accounts (e.g. when every active
 * account is cooling down), then all accounts when everything is disabled.
 * Comma-separated when more than one account remains.
 */
export function providerBriefParts(
	accounts: AccountData[] | undefined,
	auth: AuthStatus,
	f: Formatter,
	stale = false,
): BriefPart[] {
	if (auth !== "ok" || !accounts || accounts.length === 0)
		return briefPartsFor(
			accounts?.[0],
			auth,
			f,
			stale,
			accounts?.[0]?.disabled,
		);
	const routable = routableAccounts(accounts);
	const enabled =
		routable.length > 0
			? routable
			: accounts.filter((account) => !account.disabled && !account.signIn);
	const shown = enabled.length > 0 ? enabled : accounts;
	if (shown.length === 1) {
		return briefPartsFor(shown[0], "ok", f, stale, shown[0]?.disabled);
	}
	const groups = shown.map((account) =>
		account.signIn
			? [{ text: "!", ...(account.disabled ? { dim: true } : {}) }]
			: briefPartsFor(account, "ok", f, false, account.disabled),
	);
	const parts = groups.flatMap((group, index) =>
		index < groups.length - 1
			? group.map((part, i) =>
					i === group.length - 1 ? { ...part, text: `${part.text},` } : part,
				)
			: group,
	);
	return stale ? [...parts, { text: "!" }] : parts;
}

/** The most headroom any billable account has; quota gates block only when all are spent. */
export function providerUsedPercent(
	accounts: AccountData[] | undefined,
	now: number,
): number | undefined {
	const used = (accounts ?? []).flatMap((account) => {
		if (account.signIn || account.disabled) return [];
		// Unrounded, so quota gates never round 94.99% up to 95%.
		const windows = primaryWindows(account).map((window) =>
			window.resetAt !== undefined && window.resetAt <= now
				? 0
				: window.usedPercent,
		);
		return windows.length ? [Math.max(...windows)] : [];
	});
	return used.length ? Math.min(...used) : undefined;
}

function accountRows(
	id: ProviderId,
	account: AccountData,
	several: boolean,
	auth: AuthStatus,
	f: Formatter,
): Row[] {
	const rows: Row[] = [];
	const label = account.account ?? "Unnamed account";
	if (several || account.account) {
		rows.push({
			kind: "detail",
			title: "Account",
			value: several && account.plan ? `${label} · ${account.plan}` : label,
		});
	}
	const last =
		account.observedAt !== undefined
			? ` · last observed ${f.clock(account.observedAt)} (${f.ago(account.observedAt)})`
			: "";
	const disabledPrefix =
		several && account.disabled ? "Disabled in CLIProxyAPI · " : "";
	if (account.signIn) {
		rows.push({
			kind: "note",
			value: `${disabledPrefix}Sign in again in CLIProxyAPI${last}`,
		});
	} else if (account.problem) {
		rows.push({
			kind: "note",
			value: `${disabledPrefix}Lookup failed: ${account.problem}${last}`,
		});
	} else if (several && account.disabled) {
		rows.push({ kind: "note", value: "Disabled in CLIProxyAPI" });
	}
	const empty =
		account.windows.length === 0 &&
		!account.balance &&
		!account.copilot &&
		account.credits === undefined;
	if (account.signIn && empty) return rows;
	return [
		...rows,
		...dataRows(id, account, f),
		...resetRows(id, account, auth === "ok" && !account.signIn, f),
	];
}

function statusFor(
	availability: Availability,
	state: ProviderState | undefined,
	stale: boolean,
	f: Formatter,
): string {
	if (!availability.ready) return availability.reason;
	if (state?.auth)
		return `${state.auth.reason} · since ${f.clock(state.auth.since)}`;
	const accounts = state?.data?.accounts;
	if (!accounts)
		return state?.lastError ? "Lookup failed" : "Waiting for first update";
	if (accounts.length === 0) return "No account in CLIProxyAPI";
	if (liveAccounts(state.data).length === 0)
		return "Sign-in needed in CLIProxyAPI";
	if (accounts.every((account) => account.disabled))
		return stale
			? "Disabled in CLIProxyAPI · Stale data"
			: "Disabled in CLIProxyAPI";
	if (accounts.some((account) => account.signIn || account.problem))
		return "Some accounts need attention";
	if (accounts.some((account) => account.disabled))
		return stale
			? "Stale data · some accounts disabled"
			: "Current · some accounts disabled";
	return stale ? "Stale data" : "Current";
}

const NO_ACCOUNT: Partial<Record<ProviderId, string>> = {
	openrouter:
		"Add an OpenRouter key to CLIProxyAPI's openai-compatibility keys",
	antigravity: "Sign an Antigravity account in to CLIProxyAPI",
};

function headerRows(
	name: string,
	plan: string | undefined,
	updatedAt: number | undefined,
	f: Formatter,
): Row[] {
	const rows: Row[] = [
		{
			kind: "header",
			title: name,
			value:
				updatedAt !== undefined
					? `Updated at ${f.clock(updatedAt)}`
					: "Not yet updated",
		},
	];
	if (plan) rows.push({ kind: "subtitle", title: plan });
	return rows;
}

function accountStatusFor(account: AccountData, stale: boolean): string {
	if (account.disabled) {
		if (account.signIn) return "Disabled in CLIProxyAPI · Sign-in needed";
		if (account.problem) return "Disabled in CLIProxyAPI · Lookup failed";
		return stale
			? "Disabled in CLIProxyAPI · Stale data"
			: "Disabled in CLIProxyAPI";
	}
	if (account.signIn) return "Sign-in needed in CLIProxyAPI";
	if (account.problem) return "Lookup failed";
	return stale ? "Stale data" : "Current";
}

function accountPopupFor(
	id: ProviderId,
	account: AccountData,
	state: ProviderState | undefined,
	stale: boolean,
	f: Formatter,
): Row[] {
	const provider = PROVIDERS[id];
	const updatedAt = account.observedAt ?? state?.fetchedAt;
	const rows: Row[] = [
		...headerRows(provider.name, account.plan, updatedAt, f),
		{ kind: "status", title: accountStatusFor(account, stale) },
		{ kind: "divider" },
	];
	const retry: Row = {
		kind: "action",
		title: "Retry",
		value: "Check again now",
		action: { type: "retry", provider: id },
	};
	const openDashboard: Row = {
		kind: "action",
		title: "Open CLIProxyAPI…",
		value: account.signIn ? "Sign accounts in there" : "Enable account there",
		action: { type: "login", provider: id },
	};
	rows.push(
		...accountRows(
			id,
			account,
			false,
			account.signIn ? "reauth_required" : "ok",
			f,
		),
	);
	if (provider.source === "cliproxyapi" && account.signIn) {
		rows.push({ kind: "spacer" }, openDashboard);
	} else if (account.problem) {
		rows.push({ kind: "spacer" }, retry);
	} else if (provider.source === "cliproxyapi" && account.disabled) {
		rows.push({ kind: "spacer" }, openDashboard);
	}
	if (
		state?.lastError &&
		state.lastAttemptAt !== undefined &&
		!state.auth &&
		!account.problem
	) {
		rows.push({
			kind: "note",
			value: `Last lookup failed at ${f.clock(state.lastAttemptAt)}: ${state.lastError}`,
		});
	} else if (stale && updatedAt !== undefined && !account.signIn) {
		rows.push({
			kind: "note",
			value: `Last observed at ${f.clock(updatedAt)} (${f.ago(updatedAt)})`,
		});
	}
	return rows;
}

export function popupFor(
	id: ProviderId,
	state: ProviderState | undefined,
	availability: Availability,
	auth: AuthStatus,
	stale: boolean,
	f: Formatter,
): Row[] {
	const provider = PROVIDERS[id];
	const accounts = state?.data?.accounts;
	const single = accounts?.length === 1 ? accounts[0] : undefined;
	if (single && availability.ready && !state?.auth) {
		return accountPopupFor(id, single, state, stale, f);
	}
	const rows: Row[] = [
		...headerRows(provider.name, single?.plan, state?.fetchedAt, f),
		{ kind: "status", title: statusFor(availability, state, stale, f) },
		{ kind: "divider" },
	];
	const retry: Row = {
		kind: "action",
		title: "Retry",
		value: "Check again now",
		action: { type: "retry", provider: id },
	};
	const openDashboard: Row = {
		kind: "action",
		title: "Open CLIProxyAPI…",
		value: "Sign accounts in there",
		action: { type: "login", provider: id },
	};
	if (!availability.ready) {
		rows.push({ kind: "note", value: availability.fix }, retry);
	} else if (state?.auth) {
		rows.push(
			{
				kind: "note",
				value:
					provider.source === "cliproxyapi"
						? "Update CLIPROXYAPI_MANAGEMENT_KEY in mise secrets; it retries automatically."
						: "Update the API key in mise secrets; it retries automatically.",
			},
			retry,
		);
	}
	if (accounts) {
		if (auth !== "ok" && state?.fetchedAt !== undefined && accounts.length) {
			rows.push({
				kind: "note",
				value: `Last data from ${f.clock(state.fetchedAt)} (${f.ago(state.fetchedAt)})`,
			});
		}
		if (accounts.length === 0 && availability.ready && !state?.auth) {
			rows.push(
				{
					kind: "note",
					value:
						NO_ACCOUNT[id] ??
						`Sign a ${provider.name} account in to CLIProxyAPI`,
				},
				openDashboard,
				retry,
			);
		}
		for (const [index, account] of accounts.entries()) {
			if (index > 0) rows.push({ kind: "spacer" });
			rows.push(...accountRows(id, account, accounts.length > 1, auth, f));
		}
		if (
			provider.source === "cliproxyapi" &&
			!state?.auth &&
			accounts.some((account) => account.signIn || account.disabled)
		) {
			rows.push({ kind: "spacer" }, openDashboard);
		}
	}
	if (state?.lastError && state.lastAttemptAt !== undefined && !state.auth) {
		rows.push({
			kind: "note",
			value: `Last lookup failed at ${f.clock(state.lastAttemptAt)}: ${state.lastError}`,
		});
	} else if (
		accounts?.length &&
		stale &&
		state?.fetchedAt !== undefined &&
		auth === "ok"
	) {
		rows.push({
			kind: "note",
			value: `Last observed at ${f.clock(state.fetchedAt)} (${f.ago(state.fetchedAt)})`,
		});
	}
	return rows;
}

export function buildSnapshot(options: {
	config: UsageConfig;
	state: UsageState;
	availability: (id: ProviderId) => Availability;
	routes?: SnapshotRoutes;
	now: number;
	timeZone?: string;
}): Snapshot {
	const identity = (id: ProviderId): ProviderIdentity => ({
		id,
		name: PROVIDERS[id].name,
		icon: PROVIDERS[id].icon,
		baseUrls: PROVIDERS[id].baseUrls?.(options.config.settings[id] ?? {}) ?? [],
	});
	const f = new Formatter(options.now, options.timeZone);
	const staleAfter = Math.max(
		STALE_MIN_MS,
		3 * options.config.refreshMinutes * 60_000,
	);
	const view = (id: ProviderId): ProviderView => {
		const state = options.state.providers[id];
		const availability = options.availability(id);
		const auth = providerAuth(availability, state);
		const accounts = state?.data?.accounts;
		const stale =
			accounts !== undefined &&
			state?.fetchedAt !== undefined &&
			options.now - state.fetchedAt > staleAfter;
		const briefParts = providerBriefParts(accounts, auth, f, stale);
		const accountViews: AccountView[] =
			availability.ready && !state?.auth && accounts?.length
				? accounts.map((account) => {
						const observedAt = account.observedAt ?? state?.fetchedAt;
						const accountStale =
							observedAt !== undefined && options.now - observedAt > staleAfter;
						return {
							id: account.id,
							compact: account.signIn
								? { kind: "text", text: LOCK, level: "dim" }
								: compactFor(account, "ok", accountStale, f, account.disabled),
							popup: accountPopupFor(id, account, state, accountStale, f),
						};
					})
				: [];
		return {
			...identity(id),
			auth,
			stale,
			fetchedAt: state?.fetchedAt,
			usedPercent: providerUsedPercent(accounts, options.now),
			brief: briefParts.map((part) => part.text).join(" "),
			briefParts,
			compact: providerCompact(accounts, auth, stale, f),
			popup: popupFor(id, state, availability, auth, stale, f),
			accounts: accountViews,
		};
	};
	// A hidden provider without accounts bills no session; listing it would only add a lock.
	const hidden = PROVIDER_IDS.filter((id) => {
		if (options.config.providers.includes(id)) return false;
		const state = options.state.providers[id];
		return (
			options.availability(id).ready &&
			(state?.auth !== undefined || (state?.data?.accounts.length ?? 0) > 0)
		);
	});
	return {
		schema: SNAPSHOT_SCHEMA,
		generatedAt: options.now,
		providers: options.config.providers.map(view),
		hidden: hidden.map(view),
		identities: PROVIDER_IDS.map(identity),
		...(options.routes ? { routes: options.routes } : {}),
	};
}
