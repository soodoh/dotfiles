import type { ProviderSettings } from "../config";
import type { Effects } from "../effects";
import type { FetchLike } from "../http";
import type {
	Credential,
	OAuthCredential,
	ProviderData,
	ProviderId,
	ProviderState,
} from "../types";

export type Env = Record<string, string | undefined>;

export type CredentialStore = {
	get(id: ProviderId): Credential | undefined;
	/** Persist immediately; rotating refresh tokens must never be lost. */
	set(id: ProviderId, credential: Credential): void;
};

export type ProviderContext = {
	now: number;
	env: Env;
	settings: ProviderSettings;
	fetch: FetchLike;
	credentials: CredentialStore;
	previous?: ProviderState;
	force: boolean;
};

export type Availability =
	| { ready: true; fingerprint?: string }
	| { ready: false; reason: string; fix: string; signIn: boolean };

export type ResetOutcome = { ok: boolean; message: string };

export type PendingSignIn = { code: string; url: string; expiresAt: number };

export type LoginContext = {
	effects: Effects;
	fetch: FetchLike;
	env: Env;
	/** Publish a device code so the bar can display it while sign-in is pending. */
	showDeviceCode?: (pending: PendingSignIn) => void;
};

/** Device codes are shown in the bar, copied, logged, and notified; then the page opens. */
export function presentDeviceCode(
	ctx: LoginContext,
	provider: string,
	code: string,
	url: string,
	expiresInSeconds: number,
): void {
	ctx.effects.copy(code);
	ctx.effects.log(`Enter code ${code} at ${url}`);
	ctx.showDeviceCode?.({
		code,
		url,
		expiresAt: Date.now() + expiresInSeconds * 1000,
	});
	ctx.effects.notify(
		`${provider} sign-in`,
		`Enter ${code} in the browser (copied).`,
	);
	ctx.effects.openUrl(url);
}

export type Provider = {
	id: ProviderId;
	name: string;
	icon: string;
	/** "login" providers use `ai-usage login`; key providers read mise secrets. */
	auth: "login" | "api-key";
	availability(ctx: ProviderContext): Availability;
	fetch(ctx: ProviderContext): Promise<ProviderData>;
	login?(ctx: LoginContext): Promise<Credential>;
	reset?(ctx: ProviderContext, id: string): Promise<ResetOutcome>;
	/** Hosts a harness may point at to bill through this provider. */
	baseUrls?(settings: ProviderSettings): string[];
};

export const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;

export function oauthCredential(
	ctx: ProviderContext,
	id: ProviderId,
): OAuthCredential | undefined {
	const credential = ctx.credentials.get(id);
	return credential?.type === "oauth" ? credential : undefined;
}

/** Renew before expiry and persist the rotated token before any other request uses it. */
export async function freshOAuth(
	ctx: ProviderContext,
	id: ProviderId,
	renew: (credential: OAuthCredential) => Promise<OAuthCredential>,
	force = false,
): Promise<OAuthCredential> {
	const credential = oauthCredential(ctx, id);
	if (!credential) throw new Error("Not signed in");
	if (!force && credential.expires - ctx.now > TOKEN_REFRESH_MARGIN_MS) {
		return credential;
	}
	const renewed = await renew(credential);
	ctx.credentials.set(id, renewed);
	return renewed;
}

export function signedIn(ctx: ProviderContext, id: ProviderId): Availability {
	return ctx.credentials.get(id)
		? { ready: true }
		: {
				ready: false,
				reason: "Not signed in",
				fix: "Sign in…",
				signIn: true,
			};
}

export function apiKeyAvailability(
	ctx: ProviderContext,
	extra?: () => string | undefined,
): Availability {
	const name = ctx.settings.apiKeyEnv ?? "";
	const key = name ? ctx.env[name]?.trim() : undefined;
	if (!key) {
		return {
			ready: false,
			reason: "API key missing",
			fix: `Add ${name || "an API key"} to mise secrets`,
			signIn: false,
		};
	}
	const missing = extra?.();
	if (missing)
		return { ready: false, reason: missing, fix: missing, signIn: false };
	return {
		ready: true,
		fingerprint: new Bun.CryptoHasher("sha256")
			.update(`${key}\0${ctx.settings.baseUrl ?? ""}`)
			.digest("hex")
			.slice(0, 16),
	};
}

export function apiKey(ctx: ProviderContext): string {
	const key = ctx.settings.apiKeyEnv
		? ctx.env[ctx.settings.apiKeyEnv]?.trim()
		: undefined;
	if (!key) throw new Error("API key missing");
	return key;
}
