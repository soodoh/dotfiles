import type { CliproxyCredential } from "../cliproxy";
import { expectJson, HttpError } from "../http";
import { finite, isRecord, nonEmptyString, timestamp } from "../store";
import type { ProviderData, ResetItem, UsageWindow } from "../types";
import {
	cliproxy,
	cliproxyAvailability,
	credentialsOf,
	type Provider,
	type ProviderContext,
	readAccounts,
} from "./types";

const API = "https://api.anthropic.com/api";
const USAGE_URL = `${API}/oauth/usage`;
const GRANTS_URL = `${USAGE_URL}?cedar_ember=1&skip_spend=1`;
const PROFILE_URL = `${API}/oauth/profile`;
// Anthropic hard-limits the reset-grant read; ask at most hourly per account.
export const GRANTS_INTERVAL_MS = 60 * 60_000;
// Grant eligibility is decided per client surface and version.
const FALLBACK_CLAUDE_CODE_VERSION = "2.1.332";
const ORGANIZATION =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let claudeVersion: string | undefined;
function claudeCodeVersion(env: Record<string, string | undefined>): string {
	if (env.AI_USAGE_CLAUDE_CODE_VERSION) return env.AI_USAGE_CLAUDE_CODE_VERSION;
	if (claudeVersion) return claudeVersion;
	claudeVersion = FALLBACK_CLAUDE_CODE_VERSION;
	try {
		const claude = Bun.which("claude");
		if (claude) {
			const result = Bun.spawnSync([claude, "--version"], {
				stdout: "pipe",
				stderr: "ignore",
				timeout: 3000,
			});
			const match = result.stdout.toString().match(/^(\d+\.\d+\.\d+)/);
			if (match?.[1]) claudeVersion = match[1];
		}
	} catch {
		// Keep the fallback version.
	}
	return claudeVersion;
}

/** CLIProxyAPI substitutes the account's token for `$TOKEN$`. */
function headers(env: Record<string, string | undefined>) {
	return {
		Authorization: "Bearer $TOKEN$",
		Accept: "application/json",
		"Content-Type": "application/json",
		"anthropic-beta": "oauth-2025-04-20",
		"User-Agent": `claude-cli/${claudeCodeVersion(env)} (external, cli)`,
	};
}

async function get(
	ctx: ProviderContext,
	authIndex: string,
	url: string,
): Promise<unknown> {
	return expectJson(
		await cliproxy(ctx).call(authIndex, {
			method: "GET",
			url,
			header: headers(ctx.env),
		}),
	);
}

// Anthropic renamed Max 5x to Max and Max 20x to Ultra; credentials keep the old tiers.
const RENAMED_MAX_TIERS: Record<string, string> = {
	"5x": "Max",
	"20x": "Ultra",
};

/** "claude_max" + "default_claude_max_20x" → "Ultra". */
export function claudePlan(
	organizationType: string | undefined,
	rateLimitTier: string | undefined,
): string | undefined {
	const type = organizationType?.replace(/^claude_/, "");
	if (!type) return undefined;
	const base = type.charAt(0).toUpperCase() + type.slice(1).toLowerCase();
	const multiplier = rateLimitTier?.match(/\d+x/)?.[0];
	if (!multiplier || base === "Ultra") return base;
	return (
		(base === "Max" && RENAMED_MAX_TIERS[multiplier]) || `${base} ${multiplier}`
	);
}

const WINDOW_LABELS: Record<string, [string, UsageWindow["kind"], boolean]> = {
	five_hour: ["5-hour", "session", false],
	seven_day: ["Weekly", "weekly", false],
	seven_day_sonnet: ["Weekly Sonnet", "weekly", true],
	seven_day_opus: ["Weekly Opus", "weekly", true],
};

/**
 * Plans without a 5-hour limit omit it; the newer `limits` list is the
 * authority when present, even if the legacy `five_hour` block remains.
 */
function sessionApplies(body: Record<string, unknown>): boolean {
	if (!Array.isArray(body.limits)) return true;
	return body.limits.some(
		(entry) =>
			isRecord(entry) &&
			(entry.kind === "session" || entry.group === "session"),
	);
}

export function parseAnthropicUsage(body: unknown): UsageWindow[] {
	if (!isRecord(body)) return [];
	const windows: UsageWindow[] = [];
	const session = sessionApplies(body);
	for (const [id, [label, kind, scoped]] of Object.entries(WINDOW_LABELS)) {
		if (kind === "session" && !session) continue;
		const window = body[id];
		if (!isRecord(window)) continue;
		const used = finite(window.utilization);
		if (used === undefined) continue;
		windows.push({
			id,
			label,
			kind,
			scoped,
			usedPercent: Math.max(0, Math.min(100, used)),
			resetAt: timestamp(window.resets_at),
			windowSeconds: kind === "session" ? 5 * 3600 : 7 * 86400,
		});
	}
	// Newer per-model weekly limits moved into `limits`.
	for (const entry of Array.isArray(body.limits) ? body.limits : []) {
		if (!isRecord(entry) || entry.kind !== "weekly_scoped") continue;
		const scope = isRecord(entry.scope) ? entry.scope : {};
		const model = isRecord(scope.model) ? scope.model : {};
		const name = nonEmptyString(model.display_name);
		const used = finite(entry.percent);
		if (!name || used === undefined) continue;
		if (windows.some((window) => window.label === `Weekly ${name}`)) continue;
		windows.push({
			id: `weekly_${name.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`,
			label: `Weekly ${name}`,
			kind: "weekly",
			scoped: true,
			usedPercent: Math.max(0, Math.min(100, used)),
			resetAt: timestamp(entry.resets_at),
			windowSeconds: 7 * 86400,
		});
	}
	return windows;
}

function grantKind(grant: Record<string, unknown>): string {
	if (grant.gives_back_weekly === true) return "weekly";
	if (typeof grant.type === "string") return grant.type;
	const clears = Array.isArray(grant.clears) ? grant.clears : [];
	const session = clears.includes("five_hour");
	const other = clears.some((value) => value !== "five_hour");
	if (session && !other) return "session";
	if (other && !session) return "weekly";
	return "full";
}

/** Parse `cedar_ember` reset grants; undefined means the block was malformed. */
export function parseAnthropicGrants(
	body: unknown,
	now: number,
): ResetItem[] | undefined {
	const block = isRecord(body) ? body.cedar_ember : undefined;
	if (block === null || block === undefined) return [];
	if (!isRecord(block)) return undefined;
	if (block.eligible !== true) return [];
	const items: ResetItem[] = [];
	for (const grant of Array.isArray(block.grants) ? block.grants : []) {
		if (!isRecord(grant)) return undefined;
		const id = nonEmptyString(grant.id);
		const left = finite(grant.resets_left);
		if (!id || !/^[a-z0-9_][a-z0-9_-]{0,39}$/.test(id) || left === undefined)
			return undefined;
		const expiresAt = timestamp(grant.ends_at);
		if (left < 1 || (expiresAt !== undefined && expiresAt <= now)) continue;
		items.push({
			id,
			count: Math.floor(left),
			kind: grantKind(grant),
			expiresAt,
			usable: grant.usable_now === true && grant.paused !== true,
		});
	}
	return items.sort(
		(a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity),
	);
}

async function readGrants(
	ctx: ProviderContext,
	authIndex: string,
): Promise<ResetItem[]> {
	const items = parseAnthropicGrants(
		await get(ctx, authIndex, GRANTS_URL),
		ctx.now,
	);
	if (!items) throw new HttpError(200, "Unexpected reset-grant response");
	return items;
}

const CLAIM_RESULTS: Record<string, [boolean, string]> = {
	reset: [true, "Claude limits reset"],
	already_used: [true, "Claude limits reset"],
	not_limited: [false, "Nothing to reset: you are not rate limited"],
	ineligible: [false, "No reset available"],
	no_grant: [false, "No reset available"],
	unknown_grant: [false, "That reset is no longer available"],
	not_next_grant: [false, "Use your earlier-expiring reset first"],
	reset_unconfirmed: [false, "Claude did not confirm the reset yet"],
	stamp_indeterminate: [false, "Claude did not confirm the reset yet"],
	cooldown: [false, "Resets are cooling down; try again later"],
	paused: [false, "Resets are paused right now"],
	low_priority_active: [false, "Resets are unavailable right now"],
};

export const anthropic: Provider = {
	id: "anthropic",
	name: "Claude",
	icon: "\uEC82",
	source: "cliproxyapi",
	availability: cliproxyAvailability,
	async fetch(ctx) {
		const credentials = await credentialsOf(ctx, ["claude"]);
		return readAccounts(
			ctx,
			credentials.map((credential: CliproxyCredential) => ({
				...credential,
				id: credential.authIndex,
			})),
			async (credential, previous) => {
				const windows = parseAnthropicUsage(
					await get(ctx, credential.authIndex, USAGE_URL),
				);
				const last = previous?.resets;
				let resets: ProviderData["resets"] = last;
				const due =
					ctx.force ||
					!last ||
					ctx.now - (last.attemptedAt ?? last.observedAt) >= GRANTS_INTERVAL_MS;
				if (due) {
					try {
						resets = {
							items: await readGrants(ctx, credential.authIndex),
							observedAt: ctx.now,
							attemptedAt: ctx.now,
						};
					} catch {
						// A failed read waits a full interval too; the endpoint penalizes polling.
						resets = last
							? { ...last, lookupFailed: true, attemptedAt: ctx.now }
							: undefined;
					}
				}
				return {
					plan: claudePlan(
						credential.organizationType,
						credential.rateLimitTier,
					),
					windows,
					resets: resets?.items
						? {
								...resets,
								items: resets.items.filter(
									(item) =>
										item.expiresAt === undefined || item.expiresAt > ctx.now,
								),
							}
						: resets,
				};
			},
		);
	},
	async reset(ctx, account, id) {
		if (
			!(await credentialsOf(ctx, ["claude"])).some(
				(item) => item.authIndex === account,
			)
		) {
			return { ok: false, message: "That account is no longer in CLIProxyAPI" };
		}
		// No grant re-read first: that endpoint is read at most hourly, and the
		// claim itself rejects unknown or out-of-order grants.
		const profile = await get(ctx, account, PROFILE_URL);
		const organization =
			isRecord(profile) && isRecord(profile.organization)
				? nonEmptyString(profile.organization.uuid)
				: undefined;
		if (!organization || !ORGANIZATION.test(organization)) {
			return { ok: false, message: "Claude did not report your organization" };
		}
		const response = await cliproxy(ctx).call(
			account,
			{
				method: "POST",
				url: `${API}/organizations/${organization.toLowerCase()}/reset_rate_limits`,
				header: headers(ctx.env),
				data: JSON.stringify({
					program: "cedar_ember",
					grant_id: id,
					request_id: crypto.randomUUID(),
				}),
			},
			// Spending is not idempotent across a timed-out first attempt.
			{ retry: false, timeoutMs: 30_000 },
		);
		if (response.status === 403) {
			const text = await response.text().catch(() => "");
			if (text.includes("scope requirement")) {
				return {
					ok: false,
					message: "CLIProxyAPI's Claude sign-in cannot spend resets",
				};
			}
			throw new HttpError(403);
		}
		const body = await expectJson(response);
		const result = isRecord(body) ? nonEmptyString(body.result) : undefined;
		const reason = isRecord(body) ? nonEmptyString(body.reason) : undefined;
		const outcome =
			CLAIM_RESULTS[result === "unavailable" ? (reason ?? "") : (result ?? "")];
		if (outcome?.[0]) {
			// CLIProxyAPI may still be cooling the account down after a 429.
			await cliproxy(ctx)
				.resetCooldown(account)
				.catch(() => undefined);
		}
		return outcome
			? { ok: outcome[0], message: outcome[1] }
			: { ok: false, message: "Claude refused the reset" };
	},
};
