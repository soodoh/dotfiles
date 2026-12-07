import { rmSync } from "node:fs";
import { join } from "node:path";
import type { UsageConfig } from "./config";
import { desktopEffects, type Effects } from "./effects";
import {
	AuthError,
	describeError,
	type FetchLike,
	RateLimitError,
} from "./http";
import { type Lock, tryLock, waitForLock } from "./lock";
import type { Paths } from "./paths";
import { PROVIDERS } from "./providers";
import type {
	Availability,
	CredentialStore,
	Env,
	PendingSignIn,
	ProviderContext,
	ResetOutcome,
} from "./providers/types";
import { buildSnapshot, type Snapshot } from "./snapshot";
import { isRecord, readJson, writeJsonAtomic } from "./store";
import {
	type Credential,
	type Credentials,
	isProviderId,
	type ProviderId,
	type ProviderState,
	type UsageState,
} from "./types";

const MAX_BACKOFF_MS = 30 * 60_000;
const RATE_LIMIT_MAX_MS = 60 * 60_000;
const LOCK_WAIT_MS = 120_000;

export type ServiceOptions = {
	paths: Paths;
	config: UsageConfig;
	env?: Env;
	fetch?: FetchLike;
	effects?: Effects;
	now?: () => number;
	timeZone?: string;
};

function backoff(failures: number): number {
	return Math.min(MAX_BACKOFF_MS, 60_000 * 2 ** Math.max(0, failures - 1));
}

export class UsageService {
	readonly paths: Paths;
	readonly config: UsageConfig;
	readonly env: Env;
	readonly fetch: FetchLike;
	readonly effects: Effects;
	readonly now: () => number;
	readonly timeZone?: string;

	constructor(options: ServiceOptions) {
		this.paths = options.paths;
		this.config = options.config;
		this.env = options.env ?? process.env;
		this.fetch = options.fetch ?? ((input, init) => fetch(input, init));
		this.effects = options.effects ?? desktopEffects;
		this.now = options.now ?? Date.now;
		this.timeZone = options.timeZone;
	}

	loadState(): UsageState {
		const raw = readJson(this.paths.state);
		const providers: UsageState["providers"] = {};
		if (isRecord(raw) && isRecord(raw.providers)) {
			for (const [id, value] of Object.entries(raw.providers)) {
				if (isProviderId(id) && isRecord(value)) {
					providers[id] = value as ProviderState;
				}
			}
		}
		return { version: 1, providers };
	}

	loadCredentials(): Credentials {
		const raw = readJson(this.paths.credentials);
		const credentials: Credentials = {};
		if (!isRecord(raw)) return credentials;
		for (const [id, value] of Object.entries(raw)) {
			if (!isProviderId(id) || !isRecord(value)) continue;
			if (
				(value.type === "oauth" &&
					typeof value.access === "string" &&
					typeof value.refresh === "string") ||
				(value.type === "token" && typeof value.token === "string")
			) {
				credentials[id] = value as Credential;
			}
		}
		return credentials;
	}

	private store(credentials: Credentials): CredentialStore {
		return {
			get: (id) => credentials[id],
			set: (id, credential) => {
				credentials[id] = credential;
				writeJsonAtomic(this.paths.credentials, credentials, 0o600);
			},
		};
	}

	context(
		id: ProviderId,
		credentials: Credentials,
		state: UsageState,
		force = false,
	): ProviderContext {
		return {
			now: this.now(),
			env: this.env,
			settings: this.config.settings[id] ?? {},
			fetch: this.fetch,
			credentials: this.store(credentials),
			previous: state.providers[id],
			force,
		};
	}

	availability(id: ProviderId, credentials: Credentials): Availability {
		return PROVIDERS[id].availability(
			this.context(id, credentials, { version: 1, providers: {} }),
		);
	}

	private pendingPath(id: ProviderId): string {
		return join(this.paths.stateDir, `pending-${id}.json`);
	}

	snapshot(
		state = this.loadState(),
		credentials = this.loadCredentials(),
	): Snapshot {
		return buildSnapshot({
			config: this.config,
			state,
			availability: (id) => this.availability(id, credentials),
			pending: (id) =>
				readJson(this.pendingPath(id)) as PendingSignIn | undefined,
			now: this.now(),
			timeZone: this.timeZone,
		});
	}

	private persist(state: UsageState, credentials: Credentials): Snapshot {
		writeJsonAtomic(this.paths.state, state, 0o600);
		const snapshot = this.snapshot(state, credentials);
		writeJsonAtomic(this.paths.snapshot, snapshot, 0o600);
		return snapshot;
	}

	private reportAuthProblem(id: ProviderId, state: ProviderState): void {
		if (!state.auth || state.auth.notified) return;
		state.auth.notified = true;
		const provider = PROVIDERS[id];
		const key = this.config.settings[id]?.apiKeyEnv;
		this.effects.notify(
			`${provider.name} needs attention`,
			provider.auth === "api-key"
				? `The API key was rejected. Update ${key ?? "it"} in mise secrets.`
				: "Sign-in expired. Click its bar item to sign in again.",
		);
	}

	private async refreshOne(
		id: ProviderId,
		state: UsageState,
		credentials: Credentials,
		force: boolean,
	): Promise<void> {
		const provider = PROVIDERS[id];
		const current: ProviderState = state.providers[id] ?? {};
		state.providers[id] = current;
		const ctx = this.context(id, credentials, state, force);
		const availability = provider.availability(ctx);
		const now = ctx.now;
		if (!availability.ready) {
			delete current.auth;
			return;
		}
		const previousAuth = current.auth;
		if (current.auth) {
			const keyChanged =
				availability.fingerprint !== undefined &&
				availability.fingerprint !== current.auth.fingerprint;
			if (!keyChanged && !force) return;
			delete current.auth;
		}
		const interval = this.config.refreshMinutes * 60_000;
		const due =
			force ||
			current.lastAttemptAt === undefined ||
			now - current.lastAttemptAt >= interval;
		const waiting =
			current.retryAt !== undefined &&
			now < current.retryAt &&
			// Explicit refreshes skip failure backoff but never a provider's rate-limit window.
			(!force || current.lastError === "Rate limited");
		if (!due || waiting) return;
		current.lastAttemptAt = now;
		try {
			current.data = await provider.fetch(ctx);
			current.fetchedAt = now;
			current.failures = 0;
			delete current.retryAt;
			delete current.lastError;
		} catch (error) {
			if (error instanceof AuthError) {
				// Forced retries keep the original failure time and notification.
				current.auth = {
					reason: error.reason,
					since: previousAuth?.since ?? now,
					fingerprint: availability.fingerprint,
					notified: previousAuth?.notified,
				};
				delete current.retryAt;
				delete current.lastError;
				this.reportAuthProblem(id, current);
				return;
			}
			current.failures = (current.failures ?? 0) + 1;
			if (error instanceof RateLimitError) {
				current.lastError = "Rate limited";
				current.retryAt =
					now +
					Math.min(
						RATE_LIMIT_MAX_MS,
						Math.max(error.retryAfterMs ?? 0, backoff(current.failures)),
					);
			} else {
				current.lastError = describeError(error);
				current.retryAt = now + backoff(current.failures);
			}
		}
	}

	/** Caller must hold the refresh lock. */
	async refreshLocked(
		options: { force?: boolean; only?: ProviderId[] } = {},
	): Promise<Snapshot> {
		const state = this.loadState();
		const credentials = this.loadCredentials();
		const ids = this.config.providers.filter(
			(id) => !options.only || options.only.includes(id),
		);
		await Promise.all(
			ids.map((id) =>
				this.refreshOne(id, state, credentials, options.force ?? false),
			),
		);
		return this.persist(state, credentials);
	}

	/**
	 * Timer entry point. A concurrent refresh means another process already
	 * owns the network work: return current data instead of waiting.
	 */
	async refresh(
		options: { force?: boolean; only?: ProviderId[]; wait?: boolean } = {},
	) {
		const lock: Lock | undefined = options.wait
			? await waitForLock(this.paths.lock, LOCK_WAIT_MS)
			: tryLock(this.paths.lock);
		if (!lock) return this.snapshot();
		try {
			return await this.refreshLocked(options);
		} finally {
			lock.release();
		}
	}

	async login(id: ProviderId): Promise<Snapshot> {
		const provider = PROVIDERS[id];
		if (!provider.login) {
			throw new Error(
				`${provider.name} uses ${this.config.settings[id]?.apiKeyEnv ?? "an API key"} from mise secrets; no sign-in needed`,
			);
		}
		// The browser step can take minutes; only the credential write is locked.
		// A pending device code lives in its own file so writing it never races
		// a refresh's state update; every snapshot build includes it.
		const pending = this.pendingPath(id);
		let credential: Credential;
		try {
			credential = await provider.login({
				effects: this.effects,
				fetch: this.fetch,
				env: this.env,
				showDeviceCode: (code) => {
					writeJsonAtomic(pending, code, 0o600);
					writeJsonAtomic(this.paths.snapshot, this.snapshot(), 0o600);
				},
			});
		} catch (error) {
			rmSync(pending, { force: true });
			writeJsonAtomic(this.paths.snapshot, this.snapshot(), 0o600);
			this.effects.notify(
				`${provider.name} sign-in failed`,
				describeError(error),
			);
			throw error;
		}
		rmSync(pending, { force: true });
		const lock = await waitForLock(this.paths.lock, LOCK_WAIT_MS);
		try {
			const credentials = this.loadCredentials();
			this.store(credentials).set(id, credential);
			const state = this.loadState();
			state.providers[id] = { ...state.providers[id], failures: 0 };
			delete state.providers[id]?.auth;
			delete state.providers[id]?.retryAt;
			writeJsonAtomic(this.paths.state, state, 0o600);
			const snapshot = await this.refreshLocked({ force: true, only: [id] });
			this.effects.notify(
				`${provider.name} connected`,
				"Usage is now updating.",
			);
			return snapshot;
		} finally {
			lock.release();
		}
	}

	async logout(id: ProviderId): Promise<Snapshot> {
		const lock = await waitForLock(this.paths.lock, LOCK_WAIT_MS);
		try {
			const credentials = this.loadCredentials();
			delete credentials[id];
			writeJsonAtomic(this.paths.credentials, credentials, 0o600);
			const state = this.loadState();
			delete state.providers[id];
			return this.persist(state, credentials);
		} finally {
			lock.release();
		}
	}

	async reset(
		id: ProviderId,
		resetId: string,
	): Promise<{ outcome: ResetOutcome; snapshot: Snapshot }> {
		const provider = PROVIDERS[id];
		if (!provider.reset)
			throw new Error(`${provider.name} has no limit resets`);
		if (!/^[A-Za-z0-9_][A-Za-z0-9_-]{0,79}$/.test(resetId))
			throw new Error("Invalid reset id");
		const lock = await waitForLock(this.paths.lock, LOCK_WAIT_MS);
		try {
			const state = this.loadState();
			const credentials = this.loadCredentials();
			const ctx = this.context(id, credentials, state, true);
			let outcome: ResetOutcome;
			try {
				outcome = await provider.reset(ctx, resetId);
			} catch (error) {
				if (error instanceof AuthError) {
					const current: ProviderState = state.providers[id] ?? {};
					current.auth = { reason: error.reason, since: ctx.now };
					state.providers[id] = current;
					this.reportAuthProblem(id, current);
				}
				outcome = { ok: false, message: describeError(error) };
			}
			// Drop the spent reset now, so a failed re-read never offers it again.
			const resets = state.providers[id]?.data?.resets;
			if (outcome.ok && resets) {
				resets.items = resets.items.flatMap((item) =>
					item.id !== resetId
						? [item]
						: item.count > 1
							? [{ ...item, count: item.count - 1 }]
							: [],
				);
			}
			writeJsonAtomic(this.paths.state, state, 0o600);
			const snapshot = await this.refreshLocked({ force: true, only: [id] });
			this.effects.notify(provider.name, outcome.message);
			return { outcome, snapshot };
		} finally {
			lock.release();
		}
	}
}
