import type { CliproxyCredential } from "../cliproxy";
import type { WeeklyBudget } from "../config";
import {
	AuthError,
	describeError,
	HttpError,
	RateLimitError,
	retryAfterMs,
} from "../http";
import { finite, isRecord, nonEmptyString, timestamp } from "../store";
import type { ProviderData, UsageWindow, WindowKind } from "../types";
import {
	cliproxy,
	cliproxyAvailability,
	credentialsOf,
	type Provider,
	type ProviderContext,
	readAccounts,
} from "./types";

/**
 * CLIProxyAPI records how each Antigravity account signed in. The mode decides
 * which Google API holds its quota; an unrecognized mode is reported, never
 * guessed.
 */
const CONSUMER_MODES = new Set(["", "personal_consumer"]);
const ENTERPRISE_MODE = "business_licensed_enterprise";
/** Billed to the Cloud project as used; Google keeps no quota for it. */
const PAYGO_MODE = "business_agent_platform_paygo";

const BUSINESS = "https://businessaicode.googleapis.com";
/** Consumer quota hosts, in the order CLIProxyAPI's dashboard reads them. */
const CONSUMER_QUOTA_URLS = [
	"https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
	"https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:retrieveUserQuotaSummary",
	"https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
];
const CONSUMER_TIER_URL =
	"https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist";
const USER_AGENT = "antigravity/hub/2.23.0 darwin/arm64";

function headers(project?: string): Record<string, string> {
	return {
		Authorization: "Bearer $TOKEN$",
		Accept: "application/json",
		"Content-Type": "application/json",
		"User-Agent": USER_AGENT,
		...(project ? { "X-Goog-User-Project": project } : {}),
	};
}

/**
 * Google explains refusals in `error.message` (an organization's deny policy,
 * a missing license), which is more useful than a bare status. Only 401 means
 * the sign-in itself is no longer valid.
 */
async function googleJson(response: Response): Promise<unknown> {
	if (response.ok) {
		try {
			return await response.json();
		} catch {
			throw new HttpError(response.status, "Invalid JSON response");
		}
	}
	if (response.status === 401) {
		await response.body?.cancel().catch(() => undefined);
		throw new AuthError("Sign-in expired");
	}
	if (response.status === 429) {
		await response.body?.cancel().catch(() => undefined);
		throw new RateLimitError(retryAfterMs(response));
	}
	let reason: string | undefined;
	try {
		const body: unknown = await response.json();
		const error = isRecord(body) && isRecord(body.error) ? body.error : {};
		reason = nonEmptyString(error.message) ?? nonEmptyString(error.status);
	} catch {
		// A non-JSON refusal leaves only the status.
	}
	throw new HttpError(
		response.status,
		reason ? bounded(reason) : `HTTP ${response.status}`,
	);
}

/** Single-line, URL-free, and short enough for a popover row. */
function bounded(text: string): string {
	const line = text
		.replace(/\S*\/\/\S+/g, "…")
		.replace(/\s+/g, " ")
		.trim();
	return line.length > 160 ? `${line.slice(0, 159)}…` : line;
}

const NAMED_WINDOWS: Record<string, number> = {
	hourly: 3600,
	"five-hour": 5 * 3600,
	five_hour: 5 * 3600,
	daily: 86400,
	day: 86400,
	weekly: 7 * 86400,
	week: 7 * 86400,
};
const UNIT_SECONDS: Record<string, number> = {
	m: 60,
	h: 3600,
	d: 86400,
	w: 7 * 86400,
};

/** A bucket's stated `window` ("5h", "weekly", "24h", …) in seconds. */
function windowSeconds(window: string | undefined): number | undefined {
	const value = window?.trim().toLowerCase() ?? "";
	const named = NAMED_WINDOWS[value];
	if (named) return named;
	const match = /^(\d+)\s*([mhdw])$/.exec(value);
	return match
		? Number(match[1]) * (UNIT_SECONDS[match[2] ?? ""] ?? 0) || undefined
		: undefined;
}

function windowKind(window: string | undefined): WindowKind {
	const value = window?.trim().toLowerCase();
	if (value === "monthly" || value === "month") return "monthly";
	const seconds = windowSeconds(window);
	if (seconds === 5 * 3600) return "session";
	if (seconds === 7 * 86400) return "weekly";
	return "other";
}

const KIND_ORDER: Record<WindowKind, number> = {
	session: 0,
	weekly: 1,
	monthly: 2,
	other: 3,
};

/**
 * Quota groups from either Antigravity API. Both report
 * `groups[].buckets[]` with a remaining fraction and a stated window. Buckets
 * that report only an amount have no denominator and are left out.
 *
 * Each group is a separate pool (for example, one per model family). The
 * pool nearest its limit is primary, since it is the one that will stop
 * requests first; the others appear only in the popover.
 */
export function parseAntigravityQuota(body: unknown): UsageWindow[] {
	const groups =
		isRecord(body) && Array.isArray(body.groups) ? body.groups : [];
	const pools = groups.flatMap((group, groupIndex) => {
		if (!isRecord(group) || !Array.isArray(group.buckets)) return [];
		const name = nonEmptyString(group.displayName ?? group.display_name);
		const windows = group.buckets.flatMap(
			(bucket, bucketIndex): UsageWindow[] => {
				if (!isRecord(bucket) || bucket.disabled === true) return [];
				const remaining = finite(
					bucket.remainingFraction ?? bucket.remaining_fraction,
				);
				if (remaining === undefined) return [];
				const window = nonEmptyString(bucket.window);
				return [
					{
						id:
							nonEmptyString(bucket.bucketId ?? bucket.bucket_id) ??
							`group-${groupIndex}-bucket-${bucketIndex}`,
						label:
							nonEmptyString(bucket.displayName ?? bucket.display_name) ??
							window ??
							"Quota",
						kind: windowKind(window),
						usedPercent: Math.max(0, Math.min(100, (1 - remaining) * 100)),
						resetAt: timestamp(bucket.resetTime ?? bucket.reset_time),
						windowSeconds: windowSeconds(window),
					},
				];
			},
		);
		windows.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind]);
		return windows.length ? [{ name, windows }] : [];
	});
	const tightest = (windows: UsageWindow[]) =>
		Math.max(...windows.map((window) => window.usedPercent));
	pools.sort((a, b) => tightest(b.windows) - tightest(a.windows));
	return pools.flatMap(({ name, windows }, index) =>
		windows.map((window) => ({
			...window,
			label:
				pools.length > 1 && name ? `${name} ${window.label}` : window.label,
			...(index > 0 ? { scoped: true } : {}),
		})),
	);
}

/** Merge consumer summaries: hosts can each return part of the account's groups. */
function mergeGroups(bodies: unknown[]): { groups: unknown[] } {
	const groups = new Map<
		string,
		{ displayName?: string; buckets: unknown[] }
	>();
	const seen = new Set<string>();
	for (const body of bodies) {
		if (!isRecord(body) || !Array.isArray(body.groups)) continue;
		for (const [index, group] of body.groups.entries()) {
			if (!isRecord(group) || !Array.isArray(group.buckets)) continue;
			const name = nonEmptyString(group.displayName ?? group.display_name);
			const key = name ?? `#${index}`;
			const merged = groups.get(key) ?? { displayName: name, buckets: [] };
			groups.set(key, merged);
			for (const bucket of group.buckets) {
				const id = isRecord(bucket)
					? nonEmptyString(bucket.bucketId ?? bucket.bucket_id)
					: undefined;
				if (id && seen.has(id)) continue;
				if (id) seen.add(id);
				merged.buckets.push(bucket);
			}
		}
	}
	return { groups: [...groups.values()] };
}

/** The display name of the license this account's own project holds. */
async function licenseName(
	ctx: ProviderContext,
	credential: CliproxyCredential,
	project: string,
): Promise<string | undefined> {
	const body = await googleJson(
		await cliproxy(ctx).call(credential.authIndex, {
			method: "GET",
			url: `${BUSINESS}/v1beta:fetchLicenses`,
			header: headers(project),
		}),
	);
	const licenses =
		isRecord(body) && Array.isArray(body.licenses) ? body.licenses : [];
	for (const item of licenses) {
		if (!isRecord(item)) continue;
		if (nonEmptyString(item.projectId ?? item.project_id) !== project) continue;
		const name = nonEmptyString(item.tierDisplayName ?? item.tier_display_name);
		if (name) return name;
	}
	return undefined;
}

const DAY_MS = 86_400_000;

function zonedParts(ms: number, timeZone: string) {
	const parts = Object.fromEntries(
		new Intl.DateTimeFormat("en-US", {
			timeZone,
			hourCycle: "h23",
			weekday: "short",
			year: "numeric",
			month: "numeric",
			day: "numeric",
			hour: "numeric",
			minute: "numeric",
			second: "numeric",
		})
			.formatToParts(ms)
			.map((part) => [part.type, part.value]),
	);
	return {
		weekday: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(
			parts.weekday ?? "",
		),
		wall: Date.UTC(
			Number(parts.year),
			Number(parts.month) - 1,
			Number(parts.day),
			Number(parts.hour),
			Number(parts.minute),
			Number(parts.second),
		),
	};
}

/** The instant a zone's wall clock shows midnight of a calendar day. */
function zonedMidnight(day: number, timeZone: string): number {
	const offset = (ms: number) =>
		zonedParts(ms, timeZone).wall - Math.floor(ms / 1000) * 1000;
	const guess = day - offset(day);
	return day - offset(guess);
}

/**
 * The budget week containing `now`: from midnight of its first weekday in the
 * configured zone (daylight saving included) to the next one.
 */
export function budgetWeek(
	now: number,
	budget: Pick<WeeklyBudget, "weekStartsOn" | "timeZone">,
): { start: number; end: number } {
	const local = zonedParts(now, budget.timeZone);
	const today = Math.floor(local.wall / DAY_MS) * DAY_MS;
	const first =
		today - ((local.weekday - budget.weekStartsOn + 7) % 7) * DAY_MS;
	return {
		start: zonedMidnight(first, budget.timeZone),
		end: zonedMidnight(first + 7 * DAY_MS, budget.timeZone),
	};
}

/**
 * A licensed enterprise account is capped by its organization in dollars per
 * week, which Google does not report. Spend comes from CLIProxyAPI's
 * server-side cost ledger, so every machine sees the same total; requests
 * made outside CLIProxyAPI are not in it.
 */
async function readEnterprise(
	ctx: ProviderContext,
	credential: CliproxyCredential,
): Promise<ProviderData> {
	const budget = ctx.settings.weeklyBudget;
	if (!budget)
		throw new HttpError(
			422,
			"Set [antigravity.weekly_budget] to track licensed spend",
		);
	const project = credential.projectId;
	const week = budgetWeek(ctx.now, budget);
	const [spend, plan] = await Promise.all([
		cliproxy(ctx).spend(week.start),
		// The plan is a label, but Google's refusal (a deny policy) is worth showing.
		project
			? licenseName(ctx, credential, project).then(
					(name) => ({ name }),
					(error: unknown) => {
						if (error instanceof AuthError) throw error;
						return { error: describeError(error) };
					},
				)
			: { name: undefined },
	]);
	const used = spend.get(credential.authIndex) ?? {
		usd: 0,
		requests: 0,
		unpricedRequests: 0,
	};
	if (used.usd === undefined)
		throw new HttpError(422, "None of this week's requests could be priced");
	const details: ProviderData["details"] = [
		{ title: "Requests", value: used.requests.toLocaleString("en-US") },
	];
	if (used.unpricedRequests > 0)
		details.push({
			title: "Not priced",
			value: `${used.unpricedRequests.toLocaleString("en-US")} requests`,
		});
	if ("error" in plan) details.push({ title: "Google", value: plan.error });
	return {
		plan: "name" in plan ? plan.name : undefined,
		windows: [
			{
				id: "weekly-budget",
				label: "Weekly budget",
				kind: "weekly",
				// Spend can pass the cap before it is enforced; show it.
				usedPercent: Math.max(0, (used.usd / budget.usd) * 100),
				resetAt: week.end,
				windowSeconds: Math.round((week.end - week.start) / 1000),
			},
		],
		balance: {
			kind: "left",
			usd: Math.max(0, budget.usd - used.usd),
			limitUsd: budget.usd,
			spentUsd: used.usd,
			resetAt: week.end,
		},
		details,
	};
}

/** A field CLIProxyAPI keeps only in the credential file; read in memory. */
async function storedField(
	ctx: ProviderContext,
	credential: CliproxyCredential,
	field: string,
): Promise<string | undefined> {
	const file = await cliproxy(ctx).download(credential.name);
	return isRecord(file) ? nonEmptyString(file[field]) : undefined;
}

async function consumerPlan(
	ctx: ProviderContext,
	credential: CliproxyCredential,
): Promise<string | undefined> {
	try {
		const body = await googleJson(
			await cliproxy(ctx).call(credential.authIndex, {
				method: "POST",
				url: CONSUMER_TIER_URL,
				header: headers(),
				data: JSON.stringify({ metadata: { ideType: "ANTIGRAVITY" } }),
			}),
		);
		if (!isRecord(body)) return undefined;
		const tierName = (tier: unknown) =>
			isRecord(tier) ? nonEmptyString(tier.name) : undefined;
		return (
			tierName(body.paidTier ?? body.paid_tier) ??
			tierName(body.currentTier ?? body.current_tier)
		);
	} catch {
		// The plan is a label; usage stands without it.
		return undefined;
	}
}

async function readConsumer(
	ctx: ProviderContext,
	credential: CliproxyCredential,
): Promise<ProviderData> {
	const project =
		credential.projectId ?? (await storedField(ctx, credential, "project_id"));
	if (!project) throw new HttpError(422, "CLIProxyAPI reports no project");
	const data = JSON.stringify({ project });
	const [plan, ...results] = await Promise.all([
		consumerPlan(ctx, credential),
		...CONSUMER_QUOTA_URLS.map((url) =>
			cliproxy(ctx)
				.call(credential.authIndex, {
					method: "POST",
					url,
					header: headers(),
					data,
				})
				.then(googleJson)
				.then(
					(body) => ({ ok: true as const, body }),
					(error: unknown) => ({ ok: false as const, error }),
				),
		),
	]);
	const bodies = results.flatMap((result) => (result.ok ? [result.body] : []));
	if (bodies.length === 0) {
		const errors = results.flatMap((result) =>
			result.ok ? [] : [result.error],
		);
		// An expired sign-in fails everywhere; otherwise the production host speaks last.
		throw errors.find((error) => error instanceof AuthError) ?? errors.at(-1);
	}
	return { plan, windows: parseAntigravityQuota(mergeGroups(bodies)) };
}

export const antigravity: Provider = {
	id: "antigravity",
	name: "Antigravity",
	icon: "",
	source: "cliproxyapi",
	availability: cliproxyAvailability,
	async fetch(ctx) {
		const credentials = await credentialsOf(ctx, ["antigravity"]);
		return readAccounts(
			ctx,
			credentials.map((credential) => ({
				...credential,
				id: credential.authIndex,
			})),
			async (credential) => {
				const mode = credential.authMode ?? "";
				if (mode === ENTERPRISE_MODE) return readEnterprise(ctx, credential);
				if (CONSUMER_MODES.has(mode)) return readConsumer(ctx, credential);
				if (mode === PAYGO_MODE) return { plan: "Pay as you go", windows: [] };
				throw new HttpError(
					422,
					`Unsupported Antigravity sign-in: ${bounded(mode)}`,
				);
			},
		);
	},
};
