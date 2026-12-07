import {
	AuthError,
	expectJson,
	HttpError,
	RateLimitError,
	send,
} from "../http";
import { browserAuthorize, pkce } from "../oauth";
import { finite, isRecord, nonEmptyString, timestamp } from "../store";
import type {
	OAuthCredential,
	ProviderData,
	ResetItem,
	UsageWindow,
} from "../types";
import {
	freshOAuth,
	type LoginContext,
	type Provider,
	type ProviderContext,
	signedIn,
} from "./types";

// Claude Code's public client, as also used by Pi and OpenUsage (MIT).
const CLIENT_ID = atob("OWQxYzI1MGEtZTYxYi00NGQ5LTg4ZWQtNTk0NGQxOTYyZjVl");
const AUTHORIZE_URL = "https://claude.ai/oauth/authorize";
const TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
const API = "https://api.anthropic.com/api";
const USAGE_URL = `${API}/oauth/usage`;
const GRANTS_URL = `${USAGE_URL}?cedar_ember=1&skip_spend=1`;
const PROFILE_URL = `${API}/oauth/profile`;
// Reading usage needs user:profile; spending a reset also needs user:inference.
const SCOPES = "user:profile user:inference";
const PROFILE_ONLY_SCOPES = "user:profile";
// Anthropic hard-limits the reset-grant read; ask at most hourly.
export const GRANTS_INTERVAL_MS = 60 * 60_000;
// Grant eligibility is decided per client surface and version.
const FALLBACK_CLAUDE_CODE_VERSION = "2.1.332";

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

function headers(env: Record<string, string | undefined>, access: string) {
	return {
		Authorization: `Bearer ${access}`,
		Accept: "application/json",
		"Content-Type": "application/json",
		"anthropic-beta": "oauth-2025-04-20",
		"User-Agent": `claude-cli/${claudeCodeVersion(env)} (external, cli)`,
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
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json",
			},
			body: JSON.stringify(body),
		},
		// Codes and rotating refresh tokens are single-use.
		{ retry: false },
	);
	const json: unknown = await response.json().catch(() => undefined);
	if (!response.ok) {
		const error = isRecord(json) ? nonEmptyString(json.error) : undefined;
		if (body.grant_type === "refresh_token") {
			if (error === "invalid_scope") throw new ScopeError();
			if (response.status === 401 || error === "invalid_grant") {
				throw new AuthError("Sign-in expired");
			}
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
	return {
		...previous,
		type: "oauth",
		access,
		refresh,
		expires: Date.now() + expiresIn * 1000,
		scopes: nonEmptyString(json.scope) ?? body.scope ?? previous?.scopes,
	};
}

class ScopeError extends Error {}

function renew(ctx: ProviderContext) {
	return async (credential: OAuthCredential) => {
		const request = (scope: string) =>
			tokenRequest(
				ctx,
				{
					grant_type: "refresh_token",
					refresh_token: credential.refresh,
					client_id: CLIENT_ID,
					scope,
				},
				credential,
			);
		try {
			return await request(SCOPES);
		} catch (error) {
			// Older sign-ins cannot widen their scopes on renewal.
			if (error instanceof ScopeError) return request(PROFILE_ONLY_SCOPES);
			throw error;
		}
	};
}

async function authorizedGet(
	ctx: ProviderContext,
	url: string,
): Promise<unknown> {
	let credential = await freshOAuth(ctx, "anthropic", renew(ctx));
	let response = await send(ctx.fetch, url, {
		headers: headers(ctx.env, credential.access),
	});
	if (response.status === 401) {
		await response.body?.cancel().catch(() => undefined);
		credential = await freshOAuth(ctx, "anthropic", renew(ctx), true);
		response = await send(ctx.fetch, url, {
			headers: headers(ctx.env, credential.access),
		});
	}
	return expectJson(response);
}

function planFromProfile(profile: Record<string, unknown>): string | undefined {
	const organization = isRecord(profile.organization)
		? profile.organization
		: {};
	const type = nonEmptyString(organization.organization_type)?.replace(
		/^claude_/,
		"",
	);
	if (!type) return undefined;
	const base = type.charAt(0).toUpperCase() + type.slice(1).toLowerCase();
	const tier = nonEmptyString(organization.rate_limit_tier) ?? "";
	const multiplier = tier.match(/\d+x/)?.[0];
	return multiplier && base !== "Ultra" ? `${base} ${multiplier}` : base;
}

function profileFields(profile: unknown) {
	if (!isRecord(profile)) return {};
	const account = isRecord(profile.account) ? profile.account : {};
	const organization = isRecord(profile.organization)
		? profile.organization
		: {};
	return {
		account: nonEmptyString(account.email) ?? nonEmptyString(profile.email),
		organizationId: nonEmptyString(organization.uuid),
		plan: planFromProfile(profile),
	};
}

const WINDOW_LABELS: Record<string, [string, UsageWindow["kind"], boolean]> = {
	five_hour: ["5-hour", "session", false],
	seven_day: ["Weekly", "weekly", false],
	seven_day_sonnet: ["Weekly Sonnet", "weekly", true],
	seven_day_opus: ["Weekly Opus", "weekly", true],
};

export function parseAnthropicUsage(body: unknown): UsageWindow[] {
	if (!isRecord(body)) return [];
	const windows: UsageWindow[] = [];
	for (const [id, [label, kind, scoped]] of Object.entries(WINDOW_LABELS)) {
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

async function readGrants(ctx: ProviderContext): Promise<ResetItem[]> {
	const items = parseAnthropicGrants(
		await authorizedGet(ctx, GRANTS_URL),
		ctx.now,
	);
	if (!items) throw new HttpError(200, "Unexpected reset-grant response");
	return items;
}

async function ensureProfile(ctx: ProviderContext): Promise<OAuthCredential> {
	const credential = await freshOAuth(ctx, "anthropic", renew(ctx));
	if (credential.organizationId && credential.plan) return credential;
	const fields = profileFields(await authorizedGet(ctx, PROFILE_URL));
	const current = ctx.credentials.get("anthropic");
	const updated = {
		...(current?.type === "oauth" ? current : credential),
		...Object.fromEntries(Object.entries(fields).filter(([, value]) => value)),
	} as OAuthCredential;
	ctx.credentials.set("anthropic", updated);
	return updated;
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
	auth: "login",
	availability: (ctx) => signedIn(ctx, "anthropic"),
	async fetch(ctx) {
		let credential = await freshOAuth(ctx, "anthropic", renew(ctx));
		if (!credential.plan || !credential.organizationId) {
			credential = await ensureProfile(ctx).catch((error) => {
				if (error instanceof AuthError || error instanceof RateLimitError)
					throw error;
				return credential;
			});
		}
		const windows = parseAnthropicUsage(await authorizedGet(ctx, USAGE_URL));
		const previous = ctx.previous?.data?.resets;
		let resets: ProviderData["resets"] = previous;
		const due =
			ctx.force ||
			!previous ||
			ctx.now - (previous.attemptedAt ?? previous.observedAt) >=
				GRANTS_INTERVAL_MS;
		if (due) {
			try {
				resets = {
					items: await readGrants(ctx),
					observedAt: ctx.now,
					attemptedAt: ctx.now,
				};
			} catch (error) {
				if (error instanceof AuthError) throw error;
				// A failed read waits a full interval too; the endpoint penalizes polling.
				resets = previous
					? { ...previous, lookupFailed: true, attemptedAt: ctx.now }
					: undefined;
			}
		}
		return {
			plan: credential.plan,
			account: credential.account,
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
	async login(ctx: LoginContext) {
		const { verifier, challenge } = pkce();
		const { code, redirectUri } = await browserAuthorize(ctx.effects, {
			provider: "Claude",
			port: 53692,
			fallbackPort: 0,
			path: "/callback",
			state: verifier,
			authorizeUrl: (redirect) =>
				`${AUTHORIZE_URL}?${new URLSearchParams({
					code: "true",
					client_id: CLIENT_ID,
					response_type: "code",
					redirect_uri: redirect,
					scope: SCOPES,
					code_challenge: challenge,
					code_challenge_method: "S256",
					state: verifier,
				})}`,
		});
		const credential = await tokenRequest(ctx, {
			grant_type: "authorization_code",
			client_id: CLIENT_ID,
			code,
			state: verifier,
			redirect_uri: redirectUri,
			code_verifier: verifier,
		});
		try {
			const response = await send(ctx.fetch, PROFILE_URL, {
				headers: headers(ctx.env, credential.access),
			});
			return { ...credential, ...profileFields(await expectJson(response)) };
		} catch {
			return credential;
		}
	},
	async reset(ctx, id) {
		// No grant re-read first: that endpoint is read at most hourly, and the
		// claim itself rejects unknown or out-of-order grants.
		const credential = await ensureProfile(ctx);
		if (!credential.organizationId) {
			return { ok: false, message: "Claude did not report your organization" };
		}
		const response = await send(
			ctx.fetch,
			`${API}/organizations/${encodeURIComponent(credential.organizationId)}/reset_rate_limits`,
			{
				method: "POST",
				headers: headers(ctx.env, credential.access),
				body: JSON.stringify({
					program: "cedar_ember",
					grant_id: id,
					request_id: crypto.randomUUID(),
				}),
			},
			{ timeoutMs: 25_000 },
		);
		if (response.status === 403) {
			const text = await response.text().catch(() => "");
			if (text.includes("scope requirement")) {
				return {
					ok: false,
					message: "Sign in to Claude again to allow resets",
				};
			}
			throw new HttpError(403);
		}
		const body = await expectJson(response);
		const result = isRecord(body) ? nonEmptyString(body.result) : undefined;
		const reason = isRecord(body) ? nonEmptyString(body.reason) : undefined;
		const outcome =
			CLAIM_RESULTS[result === "unavailable" ? (reason ?? "") : (result ?? "")];
		return outcome
			? { ok: outcome[0], message: outcome[1] }
			: { ok: false, message: "Claude refused the reset" };
	},
};
