import type { CliproxyCredential } from "../cliproxy";
import { expectJson } from "../http";
import { finite, isRecord, nonEmptyString, timestamp } from "../store";
import type {
	ProviderData,
	ResetItem,
	UsageWindow,
	WindowKind,
} from "../types";
import {
	cliproxy,
	cliproxyAvailability,
	credentialsOf,
	type Provider,
	type ProviderContext,
	readAccounts,
} from "./types";

const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const RESET_CREDITS_URL =
	"https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";
const CONSUME_URL = `${RESET_CREDITS_URL}/consume`;

const PLANS: Record<string, string> = {
	free: "Free",
	go: "Go",
	plus: "Plus",
	pro: "Pro",
	prolite: "Pro Lite",
	team: "Team",
	business: "Business",
	enterprise: "Enterprise",
	edu: "Edu",
};

function planName(value: unknown): string | undefined {
	const raw = nonEmptyString(value)?.toLowerCase();
	return raw ? (PLANS[raw] ?? raw) : undefined;
}

/** CLIProxyAPI substitutes the account's token for `$TOKEN$`. */
function headers(credential: CliproxyCredential): Record<string, string> {
	const result: Record<string, string> = {
		Authorization: "Bearer $TOKEN$",
		Accept: "application/json",
		"Content-Type": "application/json",
		// The usage and reset-credit endpoints expect the Codex desktop client.
		"OpenAI-Beta": "codex-1",
		originator: "Codex Desktop",
	};
	if (credential.chatgptAccountId)
		result["ChatGPT-Account-Id"] = credential.chatgptAccountId;
	return result;
}

function windowKind(
	seconds: number | undefined,
	fallback: WindowKind,
): WindowKind {
	if (seconds === undefined) return fallback;
	if (seconds === 5 * 3600) return "session";
	if (seconds === 7 * 86400) return "weekly";
	const days = seconds / 86400;
	return Number.isInteger(days) && days >= 28 && days <= 31
		? "monthly"
		: "other";
}

const LABELS: Record<WindowKind, string> = {
	session: "5-hour",
	weekly: "Weekly",
	monthly: "Monthly",
	other: "Quota",
};

function durationLabel(seconds: number | undefined): string {
	if (!seconds) return LABELS.other;
	for (const [unit, size] of [
		["d", 86400],
		["h", 3600],
		["m", 60],
	] as const) {
		if (seconds % size === 0) return `${seconds / size}${unit}`;
	}
	return `${seconds}s`;
}

export function parseOpenAiUsage(body: unknown): Omit<ProviderData, "resets"> {
	const root = isRecord(body) ? body : {};
	const rateLimit = isRecord(root.rate_limit) ? root.rate_limit : {};
	const windows: UsageWindow[] = [];
	for (const [key, fallback] of [
		["primary_window", "session"],
		["secondary_window", "weekly"],
	] as const) {
		const window = rateLimit[key];
		if (!isRecord(window)) continue;
		const used = finite(window.used_percent ?? window.used_percentage);
		if (used === undefined) continue;
		const seconds = finite(window.limit_window_seconds);
		const kind = windowKind(seconds, fallback);
		windows.push({
			id: kind === "other" ? key : kind,
			label: kind === "other" ? durationLabel(seconds) : LABELS[kind],
			kind,
			usedPercent: Math.max(0, Math.min(100, used)),
			resetAt: timestamp(window.reset_at ?? window.resets_at),
			windowSeconds: seconds,
		});
	}
	const credits = isRecord(root.credits) ? root.credits : undefined;
	let creditBalance: ProviderData["credits"];
	if (credits?.unlimited === true) creditBalance = "unlimited";
	else if (credits?.has_credits === true)
		creditBalance = finite(credits.balance);
	return {
		plan: planName(root.plan_type),
		account: nonEmptyString(root.email),
		windows,
		credits: creditBalance,
	};
}

export function parseOpenAiResetCredits(
	body: unknown,
	now: number,
): ResetItem[] {
	if (!isRecord(body) || !Array.isArray(body.credits)) return [];
	return body.credits
		.flatMap((credit): ResetItem[] => {
			if (!isRecord(credit)) return [];
			const id = nonEmptyString(credit.id);
			if (!id || !/^[A-Za-z0-9_][A-Za-z0-9_-]{0,79}$/.test(id)) return [];
			if (credit.status !== undefined && credit.status !== "available")
				return [];
			if (credit.is_supported_by_plan === false) return [];
			const expiresAt = timestamp(credit.expires_at);
			if (expiresAt !== undefined && expiresAt <= now) return [];
			return [{ id, count: 1, kind: "full", expiresAt, usable: true }];
		})
		.sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity));
}

async function get(
	ctx: ProviderContext,
	credential: CliproxyCredential,
	url: string,
): Promise<unknown> {
	return expectJson(
		await cliproxy(ctx).call(credential.authIndex, {
			method: "GET",
			url,
			header: headers(credential),
		}),
	);
}

async function fetchResetCredits(
	ctx: ProviderContext,
	credential: CliproxyCredential,
): Promise<ResetItem[]> {
	return parseOpenAiResetCredits(
		await get(ctx, credential, RESET_CREDITS_URL),
		ctx.now,
	);
}

async function codexCredential(
	ctx: ProviderContext,
	account: string,
): Promise<CliproxyCredential | undefined> {
	return (await credentialsOf(ctx, ["codex"])).find(
		(item) => item.authIndex === account,
	);
}

export const openai: Provider = {
	id: "openai",
	name: "ChatGPT",
	icon: "\uEC81",
	source: "cliproxyapi",
	availability: cliproxyAvailability,
	async fetch(ctx) {
		const credentials = await credentialsOf(ctx, ["codex"]);
		return readAccounts(
			ctx,
			credentials.map((credential) => ({
				...credential,
				id: credential.authIndex,
			})),
			async (credential, previous) => {
				const usage = parseOpenAiUsage(await get(ctx, credential, USAGE_URL));
				let resets: ProviderData["resets"];
				try {
					resets = {
						items: await fetchResetCredits(ctx, credential),
						observedAt: ctx.now,
					};
				} catch {
					// Optional: keep usage and the last known credits.
					resets = previous?.resets
						? { ...previous.resets, lookupFailed: true }
						: undefined;
				}
				return {
					...usage,
					plan: usage.plan ?? planName(credential.plan),
					resets,
				};
			},
		);
	},
	async reset(ctx, account, id) {
		const credential = await codexCredential(ctx, account);
		if (!credential) {
			return { ok: false, message: "That account is no longer in CLIProxyAPI" };
		}
		// Re-list first: never spend a credit the server no longer offers, nor one
		// while another expires sooner.
		const available = await fetchResetCredits(ctx, credential);
		const credit = available.find((item) => item.id === id);
		if (!credit) {
			return { ok: false, message: "That reset is no longer available" };
		}
		const expiry = (item: ResetItem) => item.expiresAt ?? Infinity;
		if (available.some((item) => expiry(item) < expiry(credit))) {
			return { ok: false, message: "Use your earlier-expiring reset first" };
		}
		const response = await cliproxy(ctx).call(
			credential.authIndex,
			{
				method: "POST",
				url: CONSUME_URL,
				header: headers(credential),
				data: JSON.stringify({
					redeem_request_id: crypto.randomUUID(),
					credit_id: id,
				}),
			},
			// Spending is not idempotent across a timed-out first attempt.
			{ retry: false },
		);
		const body = await expectJson(response);
		const code = isRecord(body) ? body.code : undefined;
		switch (code) {
			case "reset":
			case "already_redeemed":
				// CLIProxyAPI may still be cooling the account down after a 429.
				await cliproxy(ctx)
					.resetCooldown(credential.authIndex)
					.catch(() => undefined);
				return { ok: true, message: "ChatGPT limits reset" };
			case "nothing_to_reset":
				return {
					ok: false,
					message: "Nothing to reset: you are not rate limited",
				};
			case "no_credit":
				return { ok: false, message: "No reset credit available" };
			default:
				return { ok: false, message: "ChatGPT refused the reset" };
		}
	},
};
