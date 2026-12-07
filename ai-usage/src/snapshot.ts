import type { UsageConfig } from "./config";
import { Formatter, type Level, levelForUsed, money, quantity } from "./format";
import { PROVIDERS } from "./providers";
import type { Availability, PendingSignIn } from "./providers/types";
import type {
	ProviderData,
	ProviderId,
	ProviderState,
	ResetItem,
	UsageState,
	UsageWindow,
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
	| { type: "reset"; provider: ProviderId; id: string }
	| { type: "login"; provider: ProviderId }
	| { type: "retry"; provider: ProviderId }
	| { type: "open"; provider: ProviderId; url: string }
	| { type: "copy"; provider: ProviderId; text: string };

export type Row = {
	kind:
		| "header"
		| "status"
		| "detail"
		| "divider"
		| "spacer"
		| "note"
		| "action";
	title?: string;
	value?: string;
	action?: RowAction;
};

export type AuthStatus = "ok" | "signed_out" | "reauth_required";

/** Credential-free contract read by Sketchybar and every harness adapter. */
export type ProviderView = {
	id: ProviderId;
	name: string;
	icon: string;
	auth: AuthStatus;
	stale: boolean;
	fetchedAt?: number;
	/** Hosts a harness can point at to bill through this provider. */
	baseUrls: string[];
	/** Highest used % across unscoped windows (for quota gating). */
	usedPercent?: number;
	/** Statusline text: one number only. */
	brief: string;
	compact: Compact;
	popup: Row[];
};

export type Snapshot = {
	schema: typeof SNAPSHOT_SCHEMA;
	generatedAt: number;
	providers: ProviderView[];
};

/** Rounded % used; a passed reset means the window rolled over since this observation. */
function usedPercent(window: UsageWindow, now: number): number {
	if (window.resetAt !== undefined && window.resetAt <= now) return 0;
	return Math.max(0, Math.min(100, Math.round(window.usedPercent)));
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

/** Long billing periods and budgets show when they reset. */
function showsCountdown(window: UsageWindow): boolean {
	return window.countdown === true || window.kind === "monthly";
}

function cell(
	window: UsageWindow,
	f: Formatter,
): { text: string; level: Level } {
	const used = usedPercent(window, f.now);
	if (
		used === 100 &&
		window.usedPercent >= 100 &&
		window.resetAt !== undefined
	) {
		return { text: f.countdown(window.resetAt), level: "warn" };
	}
	return { text: `${used}%`, level: levelForUsed(used) };
}

export function compactFor(
	data: ProviderData | undefined,
	auth: AuthStatus,
	stale: boolean,
	f: Formatter,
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
		const top = cell(session, f);
		const bottom = cell(weekly, f);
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
		const value = cell(tightest, f);
		const details = [
			showsCountdown(tightest) && tightest.resetAt && value.text.endsWith("%")
				? f.countdown(tightest.resetAt)
				: "",
			resets > 0 ? `↻${resets}` : "",
		].filter(Boolean);
		const text = details.length
			? `${value.text} (${details.join(" ")})`
			: value.text;
		return { kind: "text", text: `${text}${staleMark}`, level: value.level };
	}
	if (data.balance) {
		const text =
			data.balance.kind === "spent"
				? `${money(data.balance.usd)} spent`
				: money(data.balance.usd);
		return { kind: "text", text: `${text}${staleMark}`, level: "ok" };
	}
	return { kind: "text", text: `?${staleMark}`, level: "dim" };
}

/** Statusline text: one number, `!` for sign-in problems, ` !` when stale. */
export function briefFor(
	data: ProviderData | undefined,
	auth: AuthStatus,
	f: Formatter,
	stale = false,
): string {
	if (auth !== "ok") return "!";
	const mark = stale ? " !" : "";
	const windows = primaryWindows(data);
	if (windows.length > 0) {
		const tightest = windows.reduce((a, b) =>
			usedPercent(b, f.now) > usedPercent(a, f.now) ? b : a,
		);
		const used = `${usedPercent(tightest, f.now)}%`;
		return showsCountdown(tightest) &&
			tightest.resetAt &&
			tightest.resetAt > f.now
			? `${used} · ${f.countdown(tightest.resetAt)}${mark}`
			: `${used}${mark}`;
	}
	if (data?.balance) {
		return data.balance.kind === "spent"
			? `${money(data.balance.usd)} spent${mark}`
			: `${money(data.balance.usd)}${mark}`;
	}
	return "?";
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
						? `${Math.min(100, Math.round(quota.percentUsed))}%`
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
				kind: "detail",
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
	if (rows.length === 0)
		rows.push({ kind: "detail", title: "Usage", value: "Not reported" });
	return rows;
}

function resetRows(
	id: ProviderId,
	data: ProviderData,
	auth: AuthStatus,
	f: Formatter,
): Row[] {
	if (!data.resets) return [];
	const items = availableResets(data, f.now);
	const count = resetCount(items);
	const rows: Row[] = [
		{ kind: "spacer" },
		{
			kind: "detail",
			title: "Limit resets",
			value: `${count > 0 ? `${count} available` : "None available"}${
				data.resets.lookupFailed ? " · last observed" : ""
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
		if (index === 0 && item.usable && auth === "ok") {
			rows.push({
				kind: "action",
				title: "Use reset",
				value: `${label}${multiple} · ${expires}`,
				action: { type: "reset", provider: id, id: item.id },
			});
		} else {
			rows.push({
				kind: "detail",
				title: "",
				value: `${label}${multiple} · ${item.usable ? expires : "not usable now"}`,
			});
		}
	}
	if (data.resets.observedAt < f.now - 2 * 60_000) {
		rows.push({
			kind: "note",
			value: `Resets checked at ${f.clock(data.resets.observedAt)} (${f.ago(data.resets.observedAt)})`,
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
	const data = state?.data;
	const rows: Row[] = [
		{
			kind: "header",
			title: `${provider.name}${data?.plan ? ` · ${data.plan}` : ""}`,
			value:
				state?.fetchedAt !== undefined
					? `Updated at ${f.clock(state.fetchedAt)}`
					: "Not yet updated",
		},
	];
	let status: string;
	if (!availability.ready) status = availability.reason;
	else if (state?.auth)
		status = `${state.auth.reason} · since ${f.clock(state.auth.since)}`;
	else if (!data)
		status = state?.lastError ? "Lookup failed" : "Waiting for first update";
	else if (stale) status = "Stale data";
	else status = "Current";
	rows.push({ kind: "status", title: status }, { kind: "divider" });
	if (data?.account)
		rows.push({ kind: "detail", title: "Account", value: data.account });
	if (auth !== "ok") {
		const signIn = availability.ready
			? provider.auth === "login"
			: availability.signIn;
		if (signIn) {
			rows.push({
				kind: "action",
				title: availability.ready ? "Sign in again…" : "Sign in…",
				value: "Opens your browser",
				action: { type: "login", provider: id },
			});
		} else {
			rows.push({
				kind: "note",
				value: availability.ready
					? `Update ${PROVIDERS[id].auth === "api-key" ? "the API key in mise secrets" : "credentials"}; it retries automatically.`
					: availability.fix,
			});
			rows.push({
				kind: "action",
				title: "Retry",
				value: "Check again now",
				action: { type: "retry", provider: id },
			});
		}
	}
	if (data) {
		if (auth !== "ok" && state?.fetchedAt !== undefined) {
			rows.push({ kind: "spacer" });
			rows.push({
				kind: "note",
				value: `Last data from ${f.clock(state.fetchedAt)} (${f.ago(state.fetchedAt)})`,
			});
		}
		rows.push(...dataRows(id, data, f), ...resetRows(id, data, auth, f));
	}
	if (state?.lastError && state.lastAttemptAt !== undefined && !state.auth) {
		rows.push({
			kind: "note",
			value: `Last lookup failed at ${f.clock(state.lastAttemptAt)}: ${state.lastError}`,
		});
	} else if (data && stale && state?.fetchedAt !== undefined && auth === "ok") {
		rows.push({
			kind: "note",
			value: `Last observed at ${f.clock(state.fetchedAt)} (${f.ago(state.fetchedAt)})`,
		});
	}
	return rows;
}

/** Device codes the bar may display, from the providers' own sign-in pages. */
const DEVICE_CODE = /^[A-Z0-9-]{4,20}$/;
const DEVICE_PAGES = [
	"https://github.com/login/device",
	"https://auth.openai.com/codex/device",
];

export function validPendingSignIn(
	value: unknown,
	now: number,
): PendingSignIn | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const { code, url, expiresAt } = value as Record<string, unknown>;
	return typeof code === "string" &&
		DEVICE_CODE.test(code) &&
		typeof url === "string" &&
		DEVICE_PAGES.includes(url) &&
		typeof expiresAt === "number" &&
		expiresAt > now
		? { code, url, expiresAt }
		: undefined;
}

function pendingRows(
	id: ProviderId,
	pending: PendingSignIn,
	f: Formatter,
): Row[] {
	const provider = PROVIDERS[id];
	const site = new URL(pending.url).host;
	return [
		{
			kind: "header",
			title: provider.name,
			value: `Code expires ${f.clock(pending.expiresAt)}`,
		},
		{ kind: "status", title: `Enter this code at ${site}` },
		{ kind: "divider" },
		{ kind: "detail", title: "Code", value: pending.code },
		{
			kind: "action",
			title: "Copy code",
			value: "Already copied once",
			action: { type: "copy", provider: id, text: pending.code },
		},
		{
			kind: "action",
			title: `Open ${site}`,
			value: "Paste the code there",
			action: { type: "open", provider: id, url: pending.url },
		},
	];
}

export function buildSnapshot(options: {
	config: UsageConfig;
	state: UsageState;
	availability: (id: ProviderId) => Availability;
	pending?: (id: ProviderId) => PendingSignIn | undefined;
	now: number;
	timeZone?: string;
}): Snapshot {
	const f = new Formatter(options.now, options.timeZone);
	const staleAfter = Math.max(
		STALE_MIN_MS,
		3 * options.config.refreshMinutes * 60_000,
	);
	return {
		schema: SNAPSHOT_SCHEMA,
		generatedAt: options.now,
		providers: options.config.providers.map((id) => {
			const provider = PROVIDERS[id];
			const state = options.state.providers[id];
			const availability = options.availability(id);
			const pending = validPendingSignIn(options.pending?.(id), options.now);
			const auth: AuthStatus = !availability.ready
				? "signed_out"
				: state?.auth
					? "reauth_required"
					: "ok";
			const data = state?.data;
			const stale =
				data !== undefined &&
				state?.fetchedAt !== undefined &&
				options.now - state.fetchedAt > staleAfter;
			// Unrounded, so quota gates never round 94.99% up to 95%.
			const used = primaryWindows(data).map((window) =>
				window.resetAt !== undefined && window.resetAt <= options.now
					? 0
					: window.usedPercent,
			);
			return {
				id,
				name: provider.name,
				icon: provider.icon,
				auth,
				stale,
				fetchedAt: state?.fetchedAt,
				baseUrls: provider.baseUrls?.(options.config.settings[id] ?? {}) ?? [],
				usedPercent: used.length ? Math.max(...used) : undefined,
				brief: briefFor(data, auth, f, stale),
				// While a device sign-in is pending, the bar shows its code.
				compact: pending
					? { kind: "text", text: pending.code, level: "warn" }
					: compactFor(data, auth, stale, f),
				popup: pending
					? pendingRows(id, pending, f)
					: popupFor(id, state, availability, auth, stale, f),
			};
		}),
	};
}
