import { Cliproxy } from "./cliproxy";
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
	CommandResult,
	Env,
	ProviderContext,
	ResetOutcome,
	RunCommand,
} from "./providers/types";
import { availableResets, buildSnapshot, type Snapshot } from "./snapshot";
import { isRecord, readJson, writeJsonAtomic } from "./store";
import {
	isProviderId,
	PROVIDER_IDS,
	type ProviderId,
	type ProviderState,
	type UsageState,
} from "./types";

const MAX_BACKOFF_MS = 30 * 60_000;
const RATE_LIMIT_MAX_MS = 60 * 60_000;
const LOCK_WAIT_MS = 120_000;
const ACCOUNT_ID = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/;

export type ServiceOptions = {
	paths: Paths;
	config: UsageConfig;
	env?: Env;
	fetch?: FetchLike;
	runCommand?: RunCommand;
	effects?: Effects;
	now?: () => number;
	timeZone?: string;
};

const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
/** How long a timed-out command may ignore SIGTERM before SIGKILL. */
const KILL_GRACE_MS = 2_000;

/**
 * Runs a provider CLI under a hard deadline. A command that ignores SIGTERM
 * (as `agy` can) is killed, and once it exits its output is abandoned, so a
 * stuck command can never hold the refresh lock.
 */
export async function defaultRunCommand(
	cmd: string[],
	options: { env: Env; cwd?: string; timeoutMs?: number },
): Promise<CommandResult> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(options.env)) {
		if (value !== undefined) env[key] = value;
	}
	const timeoutMs = options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
	const proc = Bun.spawn(cmd, {
		env,
		cwd: options.cwd,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const kill = (signal?: NodeJS.Signals) => {
		try {
			proc.kill(signal);
		} catch {
			// Already exited.
		}
	};
	let timedOut = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let killTimer: ReturnType<typeof setTimeout> | undefined;
	const output = Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	// Inherited pipes can outlive a killed command; the race stops waiting on them.
	const deadline = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			timedOut = true;
			kill();
			killTimer = setTimeout(() => kill("SIGKILL"), KILL_GRACE_MS);
			void proc.exited.then(() => reject(new Error(`${cmd[0]} timed out`)));
		}, timeoutMs);
	});
	output.catch(() => {});
	try {
		const [stdout, stderr, exitCode] = await Promise.race([output, deadline]);
		if (timedOut) throw new Error(`${cmd[0]} timed out`);
		return { exitCode, stdout, stderr };
	} finally {
		clearTimeout(timer);
		clearTimeout(killTimer);
	}
}

/** Leaves time to spend a reset by hand when nothing else did. */
const RESET_EXPIRY_NOTICE_MS = 2 * 60 * 60_000;

function backoff(failures: number): number {
	return Math.min(MAX_BACKOFF_MS, 60_000 * 2 ** Math.max(0, failures - 1));
}

/** Discard malformed provider data so it is refetched. */
function validState(value: unknown): ProviderState | undefined {
	if (!isRecord(value)) return undefined;
	const state = { ...value } as ProviderState;
	if (!isRecord(state.data) || !Array.isArray(state.data.accounts))
		delete state.data;
	return state;
}

export class UsageService {
	readonly paths: Paths;
	readonly config: UsageConfig;
	readonly env: Env;
	readonly fetch: FetchLike;
	readonly runCommand: RunCommand;
	readonly effects: Effects;
	readonly now: () => number;
	readonly timeZone?: string;

	constructor(options: ServiceOptions) {
		this.paths = options.paths;
		this.config = options.config;
		this.env = options.env ?? process.env;
		this.fetch = options.fetch ?? ((input, init) => fetch(input, init));
		this.runCommand = options.runCommand ?? defaultRunCommand;
		this.effects = options.effects ?? desktopEffects;
		this.now = options.now ?? Date.now;
		this.timeZone = options.timeZone;
	}

	loadState(): UsageState {
		const raw = readJson(this.paths.state);
		const providers: UsageState["providers"] = {};
		if (isRecord(raw) && isRecord(raw.providers)) {
			for (const [id, value] of Object.entries(raw.providers)) {
				const state = validState(value);
				if (isProviderId(id) && state) providers[id] = state;
			}
		}
		const routes =
			isRecord(raw) &&
			isRecord(raw.routes) &&
			typeof raw.routes.fetchedAt === "number" &&
			isRecord(raw.routes.models)
				? (raw.routes as UsageState["routes"])
				: undefined;
		return { version: 1, providers, routes };
	}

	/** One client per refresh, so providers share its credential list. */
	cliproxy(): Cliproxy | undefined {
		return Cliproxy.fromEnv(this.env, this.fetch);
	}

	context(
		id: ProviderId,
		state: UsageState,
		cliproxy = this.cliproxy(),
		force = false,
	): ProviderContext {
		return {
			now: this.now(),
			env: this.env,
			settings: this.config.settings[id] ?? {},
			configured: this.shown(id) || id in this.config.settings,
			fetch: this.fetch,
			runCommand: this.runCommand,
			cliproxy,
			previous: state.providers[id],
			force,
			timeZone: this.timeZone,
		};
	}

	availability(id: ProviderId, cliproxy = this.cliproxy()): Availability {
		return PROVIDERS[id].availability(
			this.context(id, { version: 1, providers: {} }, cliproxy),
		);
	}

	snapshot(state = this.loadState()): Snapshot {
		const cliproxy = this.cliproxy();
		return buildSnapshot({
			config: this.config,
			state,
			availability: (id) => this.availability(id, cliproxy),
			routes: cliproxy
				? {
						baseUrls: [cliproxy.root],
						models: state.routes?.models ?? {},
					}
				: undefined,
			now: this.now(),
			timeZone: this.timeZone,
		});
	}

	private persist(state: UsageState): Snapshot {
		writeJsonAtomic(this.paths.state, state, 0o600);
		const snapshot = this.snapshot(state);
		writeJsonAtomic(this.paths.snapshot, snapshot, 0o600);
		return snapshot;
	}

	private notify(id: ProviderId, message: string): void {
		this.effects.notify(`${PROVIDERS[id].name} needs attention`, message);
	}

	/** Sketchybar shows it; hidden providers only feed statuslines, silently. */
	private shown(id: ProviderId): boolean {
		return this.config.providers.includes(id);
	}

	private reportAuthProblem(id: ProviderId, state: ProviderState): void {
		if (!state.auth || state.auth.notified || !this.shown(id)) return;
		state.auth.notified = true;
		const provider = PROVIDERS[id];
		const key = this.config.settings[id]?.apiKeyEnv;
		this.notify(
			id,
			provider.source === "api-key"
				? `The API key was rejected. Update ${key ?? "it"} in mise secrets.`
				: provider.source === "local"
					? `${state.auth.reason}.`
					: `${state.auth.reason}. Update CLIPROXYAPI_MANAGEMENT_KEY in mise secrets.`,
		);
	}

	/** Once per enabled account, when a provider first reports it signed out. */
	private reportSignIns(
		id: ProviderId,
		before: ProviderState["data"],
		after: ProviderState["data"],
	): void {
		if (!this.shown(id)) return;
		const provider = PROVIDERS[id];
		const was = new Set(
			(before?.accounts ?? [])
				.filter((a) => a.signIn && !a.disabled)
				.map((a) => a.id),
		);
		for (const account of after?.accounts ?? []) {
			if (account.signIn && !account.disabled && !was.has(account.id)) {
				this.notify(
					id,
					provider.source === "local"
						? `Sign ${account.account ?? "your account"} in again in T3 Code or with 'agy login'.`
						: `Sign ${account.account ?? "an account"} in again in CLIProxyAPI.`,
				);
			}
		}
	}

	/** Once per account and distinct warning, while numbers are still shown. */
	private reportWarnings(
		id: ProviderId,
		before: ProviderState["data"],
		after: ProviderState["data"],
	): void {
		if (!this.shown(id)) return;
		const was = new Map(
			(before?.accounts ?? []).map((a) => [a.id, a.warning?.id]),
		);
		const sent = new Set<string>();
		for (const account of after?.accounts ?? []) {
			const warning = account.warning;
			if (
				warning &&
				!account.disabled &&
				was.get(account.id) !== warning.id &&
				!sent.has(warning.message)
			) {
				sent.add(warning.message);
				this.notify(id, warning.message);
			}
		}
	}

	/** Once per reset that is about to expire unspent, even while usage reads fail. */
	private reportExpiringResets(
		id: ProviderId,
		state: ProviderState,
		now: number,
	): void {
		if (!this.shown(id)) return;
		const reported = new Set(state.expiringResets);
		const expiring: string[] = [];
		for (const account of state.data?.accounts ?? []) {
			if (account.disabled) continue;
			for (const { id: reset, expiresAt } of availableResets(account, now)) {
				if (expiresAt === undefined || expiresAt - now > RESET_EXPIRY_NOTICE_MS)
					continue;
				const key = `${account.id}/${reset}/${expiresAt}`;
				expiring.push(key);
				if (reported.has(key)) continue;
				const minutes = Math.ceil((expiresAt - now) / 60_000);
				this.notify(
					id,
					`A banked limit reset expires in ${minutes} minutes and is still unused.`,
				);
			}
		}
		if (expiring.length > 0) state.expiringResets = expiring;
		else delete state.expiringResets;
	}

	private async refreshOne(
		id: ProviderId,
		state: UsageState,
		cliproxy: Cliproxy | undefined,
		force: boolean,
	): Promise<void> {
		const provider = PROVIDERS[id];
		const current: ProviderState = state.providers[id] ?? {};
		state.providers[id] = current;
		const ctx = this.context(id, state, cliproxy, force);
		const availability = provider.availability(ctx);
		const now = ctx.now;
		this.reportExpiringResets(id, current, now);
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
			const data = await provider.fetch(ctx);
			this.reportSignIns(id, current.data, data);
			this.reportWarnings(id, current.data, data);
			current.data = data;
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

	/** The model catalog changes rarely; read it once per refresh interval. */
	private async refreshRoutes(
		state: UsageState,
		cliproxy: Cliproxy | undefined,
		force: boolean,
	): Promise<void> {
		if (!cliproxy) return;
		const now = this.now();
		const age = now - (state.routes?.fetchedAt ?? 0);
		if (!force && age < this.config.refreshMinutes * 60_000) return;
		const managementBlocked = PROVIDER_IDS.some(
			(id) =>
				PROVIDERS[id].source === "cliproxyapi" &&
				state.providers[id]?.auth !== undefined,
		);
		try {
			state.routes = {
				fetchedAt: now,
				models: await cliproxy.models({ allowManagement: !managementBlocked }),
			};
		} catch {
			// Keep the last catalog; attribution is best effort.
		}
	}

	/** Caller must hold the refresh lock. */
	async refreshLocked(
		options: { force?: boolean; only?: ProviderId[] } = {},
	): Promise<Snapshot> {
		const state = this.loadState();
		const cliproxy = this.cliproxy();
		// Hidden providers too, so a statusline has usage for whichever bills its
		// session; one that is not configured here (no key) is never contacted.
		const ids = [
			...this.config.providers,
			...PROVIDER_IDS.filter(
				(id) => !this.shown(id) && this.availability(id, cliproxy).ready,
			),
		].filter((id) => !options.only || options.only.includes(id));
		await Promise.all([
			...ids.map((id) =>
				this.refreshOne(id, state, cliproxy, options.force ?? false),
			),
			options.only
				? Promise.resolve()
				: this.refreshRoutes(state, cliproxy, options.force ?? false),
		]);
		return this.persist(state);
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

	/** Accounts are signed in at CLIProxyAPI's dashboard, not here. */
	signIn(id: ProviderId): void {
		const provider = PROVIDERS[id];
		if (provider.source === "local") {
			throw new Error(
				`Sign in to ${provider.name} in T3 Code or with 'agy login'`,
			);
		}
		if (provider.source !== "cliproxyapi") {
			throw new Error(
				`${provider.name} uses ${this.config.settings[id]?.apiKeyEnv ?? "an API key"} from mise secrets; no sign-in needed`,
			);
		}
		const cliproxy = this.cliproxy();
		if (!cliproxy) throw new Error("CLIProxyAPI is not configured");
		this.effects.openUrl(cliproxy.dashboardUrl);
	}

	async reset(
		id: ProviderId,
		resetId: string,
		account?: string,
	): Promise<{ outcome: ResetOutcome; snapshot: Snapshot }> {
		const provider = PROVIDERS[id];
		if (!provider.reset)
			throw new Error(`${provider.name} has no limit resets`);
		if (!/^[A-Za-z0-9_][A-Za-z0-9_-]{0,79}$/.test(resetId))
			throw new Error("Invalid reset id");
		const lock = await waitForLock(this.paths.lock, LOCK_WAIT_MS);
		try {
			const state = this.loadState();
			const accounts = state.providers[id]?.data?.accounts ?? [];
			// Without an explicit account, only an unambiguous one is spent from.
			const target =
				account ?? (accounts.length === 1 ? accounts[0]?.id : undefined);
			if (!target || !ACCOUNT_ID.test(target))
				throw new Error("Name the account with --account");
			const ctx = this.context(id, state, this.cliproxy(), true);
			let outcome: ResetOutcome;
			try {
				outcome = await provider.reset(ctx, target, resetId);
			} catch (error) {
				outcome = {
					ok: false,
					message:
						error instanceof AuthError
							? `${error.reason}; sign it in again in CLIProxyAPI`
							: describeError(error),
				};
			}
			// Drop the spent reset now, so a failed re-read never offers it again.
			const resets = accounts.find((item) => item.id === target)?.resets;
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
