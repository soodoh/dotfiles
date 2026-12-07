import { AuthError, expectJson, HttpError, send } from "../http";
import {
	browserAuthorize,
	decodeJwt,
	pkce,
	pollDeviceFlow,
	randomState,
} from "../oauth";
import { finite, isRecord, nonEmptyString, timestamp } from "../store";
import type {
	OAuthCredential,
	ProviderData,
	ResetItem,
	UsageWindow,
	WindowKind,
} from "../types";
import {
	freshOAuth,
	type LoginContext,
	type Provider,
	type ProviderContext,
	presentDeviceCode,
	signedIn,
} from "./types";

// Same public client and endpoints as the Codex CLI and Pi's ChatGPT login.
const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const AUTH_BASE = "https://auth.openai.com";
const TOKEN_URL = `${AUTH_BASE}/oauth/token`;
const SCOPE = "openid profile email offline_access";
const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const RESET_CREDITS_URL =
	"https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";
const CONSUME_URL = `${RESET_CREDITS_URL}/consume`;
const AUTH_CLAIM = "https://api.openai.com/auth";
const PROFILE_CLAIM = "https://api.openai.com/profile";
const REAUTH_ERRORS = new Set([
	"invalid_grant",
	"refresh_token_reused",
	"refresh_token_expired",
	"refresh_token_invalidated",
]);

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

function claims(token: string) {
	const payload = decodeJwt(token) ?? {};
	const auth = isRecord(payload[AUTH_CLAIM]) ? payload[AUTH_CLAIM] : {};
	const profile = isRecord(payload[PROFILE_CLAIM])
		? payload[PROFILE_CLAIM]
		: {};
	return {
		accountId: nonEmptyString(auth.chatgpt_account_id),
		plan: planName(auth.chatgpt_plan_type),
		email: nonEmptyString(profile.email) ?? nonEmptyString(payload.email),
	};
}

async function tokenRequest(
	ctx: { fetch: ProviderContext["fetch"] },
	body: Record<string, string>,
	previous?: OAuthCredential,
): Promise<OAuthCredential> {
	const response = await send(
		ctx.fetch,
		TOKEN_URL,
		{
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams(body),
		},
		// Codes and rotating refresh tokens are single-use.
		{ retry: false },
	);
	const json: unknown = await response.json().catch(() => undefined);
	if (!response.ok) {
		const error = isRecord(json)
			? (nonEmptyString(json.error) ??
				(isRecord(json.error) ? nonEmptyString(json.error.code) : undefined))
			: undefined;
		if (
			body.grant_type === "refresh_token" &&
			(response.status === 401 || (error && REAUTH_ERRORS.has(error)))
		) {
			throw new AuthError("Sign-in expired");
		}
		throw new HttpError(
			response.status,
			`Token request failed (HTTP ${response.status})`,
		);
	}
	if (!isRecord(json))
		throw new HttpError(response.status, "Invalid token response");
	const access = nonEmptyString(json.access_token);
	const refresh = nonEmptyString(json.refresh_token) ?? previous?.refresh;
	const expiresIn = finite(json.expires_in);
	if (!access || !refresh || expiresIn === undefined) {
		throw new HttpError(response.status, "Incomplete token response");
	}
	const accessClaims = claims(access);
	const idClaims = claims(nonEmptyString(json.id_token) ?? "");
	return {
		type: "oauth",
		access,
		refresh,
		expires: Date.now() + expiresIn * 1000,
		accountId: accessClaims.accountId ?? previous?.accountId,
		account: idClaims.email ?? accessClaims.email ?? previous?.account,
		plan: accessClaims.plan ?? idClaims.plan ?? previous?.plan,
	};
}

function renew(ctx: ProviderContext) {
	return (credential: OAuthCredential) =>
		tokenRequest(
			ctx,
			{
				grant_type: "refresh_token",
				refresh_token: credential.refresh,
				client_id: CLIENT_ID,
			},
			credential,
		);
}

function headers(credential: OAuthCredential, resetCredits = false) {
	const result: Record<string, string> = {
		Authorization: `Bearer ${credential.access}`,
		Accept: "application/json",
		"User-Agent": "ai-usage",
	};
	if (credential.accountId) result["ChatGPT-Account-Id"] = credential.accountId;
	if (resetCredits) {
		// The reset-credit endpoints expect the Codex desktop client's headers.
		result["OpenAI-Beta"] = "codex-1";
		result.originator = "Codex Desktop";
	}
	return result;
}

/** Retry once with a renewed token when the access token was revoked early. */
async function authorized(
	ctx: ProviderContext,
	request: (credential: OAuthCredential) => Promise<Response>,
): Promise<{ response: Response; credential: OAuthCredential }> {
	let credential = await freshOAuth(ctx, "openai", renew(ctx));
	let response = await request(credential);
	if (response.status === 401) {
		await response.body?.cancel().catch(() => undefined);
		credential = await freshOAuth(ctx, "openai", renew(ctx), true);
		response = await request(credential);
	}
	return { response, credential };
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

async function fetchResetCredits(ctx: ProviderContext): Promise<ResetItem[]> {
	const { response } = await authorized(ctx, (credential) =>
		send(ctx.fetch, RESET_CREDITS_URL, { headers: headers(credential, true) }),
	);
	return parseOpenAiResetCredits(await expectJson(response), ctx.now);
}

async function loginBrowser(ctx: LoginContext): Promise<OAuthCredential> {
	const { verifier, challenge } = pkce();
	const state = randomState();
	const { code, redirectUri } = await browserAuthorize(ctx.effects, {
		provider: "OpenAI",
		port: 1455,
		path: "/auth/callback",
		state,
		authorizeUrl: (redirect) => {
			const url = new URL(`${AUTH_BASE}/oauth/authorize`);
			url.search = new URLSearchParams({
				response_type: "code",
				client_id: CLIENT_ID,
				redirect_uri: redirect,
				scope: SCOPE,
				code_challenge: challenge,
				code_challenge_method: "S256",
				state,
				id_token_add_organizations: "true",
				codex_cli_simplified_flow: "true",
				originator: "codex_cli_rs",
			}).toString();
			return url.toString();
		},
	});
	return tokenRequest(ctx, {
		grant_type: "authorization_code",
		client_id: CLIENT_ID,
		code,
		code_verifier: verifier,
		redirect_uri: redirectUri,
	});
}

/** Headless fallback when port 1455 is taken (for example by a Codex login). */
async function loginDevice(ctx: LoginContext): Promise<OAuthCredential> {
	const start = await send(
		ctx.fetch,
		`${AUTH_BASE}/api/accounts/deviceauth/usercode`,
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ client_id: CLIENT_ID }),
		},
	);
	const device = await expectJson(start);
	if (!isRecord(device)) throw new Error("Invalid device code response");
	const deviceAuthId = nonEmptyString(device.device_auth_id);
	const userCode = nonEmptyString(device.user_code);
	if (!deviceAuthId || !userCode)
		throw new Error("Invalid device code response");
	const verification = `${AUTH_BASE}/codex/device`;
	presentDeviceCode(ctx, "OpenAI", userCode, verification, 15 * 60);
	const grant = await pollDeviceFlow<{ code: string; verifier: string }>({
		intervalSeconds: finite(device.interval) ?? 5,
		expiresInSeconds: 15 * 60,
		poll: async () => {
			const response = await send(
				ctx.fetch,
				`${AUTH_BASE}/api/accounts/deviceauth/token`,
				{
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						device_auth_id: deviceAuthId,
						user_code: userCode,
					}),
				},
			);
			if (response.status === 403 || response.status === 404) {
				await response.body?.cancel();
				return { status: "pending" };
			}
			const json: unknown = await response.json().catch(() => undefined);
			if (response.ok && isRecord(json)) {
				const code = nonEmptyString(json.authorization_code);
				const verifier = nonEmptyString(json.code_verifier);
				if (code && verifier) {
					return { status: "complete", value: { code, verifier } };
				}
			}
			return { status: "failed", message: "OpenAI device sign-in failed" };
		},
	});
	return tokenRequest(ctx, {
		grant_type: "authorization_code",
		client_id: CLIENT_ID,
		code: grant.code,
		code_verifier: grant.verifier,
		redirect_uri: `${AUTH_BASE}/deviceauth/callback`,
	});
}

export const openai: Provider = {
	id: "openai",
	name: "ChatGPT",
	icon: "\uEC81",
	auth: "login",
	availability: (ctx) => signedIn(ctx, "openai"),
	async fetch(ctx) {
		const { response, credential } = await authorized(ctx, (fresh) =>
			send(ctx.fetch, USAGE_URL, { headers: headers(fresh) }),
		);
		const usage = parseOpenAiUsage(
			await expectJson(response, { authStatuses: [401, 403] }),
		);
		const previous = ctx.previous?.data?.resets;
		let resets: ProviderData["resets"];
		try {
			resets = { items: await fetchResetCredits(ctx), observedAt: ctx.now };
		} catch (error) {
			if (error instanceof AuthError) throw error;
			resets = previous ? { ...previous, lookupFailed: true } : undefined;
		}
		return {
			...usage,
			plan: usage.plan ?? credential.plan,
			account: usage.account ?? credential.account,
			resets,
		};
	},
	login: async (ctx) => {
		try {
			return await loginBrowser(ctx);
		} catch (error) {
			if ((error as { code?: string }).code !== "EADDRINUSE") throw error;
			return loginDevice(ctx);
		}
	},
	async reset(ctx, id) {
		// Re-list first: never spend a credit the server no longer offers, nor one
		// while another expires sooner.
		const available = await fetchResetCredits(ctx);
		const credit = available.find((item) => item.id === id);
		if (!credit) {
			return { ok: false, message: "That reset is no longer available" };
		}
		const expiry = (item: ResetItem) => item.expiresAt ?? Infinity;
		if (available.some((item) => expiry(item) < expiry(credit))) {
			return { ok: false, message: "Use your earlier-expiring reset first" };
		}
		const { response } = await authorized(ctx, (credential) =>
			send(ctx.fetch, CONSUME_URL, {
				method: "POST",
				headers: {
					...headers(credential, true),
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					redeem_request_id: crypto.randomUUID(),
					credit_id: id,
				}),
			}),
		);
		const body = await expectJson(response);
		const code = isRecord(body) ? body.code : undefined;
		switch (code) {
			case "reset":
			case "already_redeemed":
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
