import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { WeeklyBudget } from "../config";
import { money } from "../format";
import { AuthError, HttpError } from "../http";
import { finite, isRecord, nonEmptyString, timestamp } from "../store";
import type { ProviderData, UsageWindow, WindowKind } from "../types";
import {
	type AgyCheck,
	type AgyIdentity,
	type AgyLedger,
	type AgyProblem,
	type AgySession,
	attributeTurn,
	currentIdentity,
	identitiesOf,
	sameIdentity,
	updateAgyLedger,
	zonedInstant,
	zonedParts,
} from "./antigravity-logs";
import {
	type Env,
	type Provider,
	type ProviderContext,
	readAccounts,
} from "./types";

/** Single-line, URL-free, and short enough for a popover row. */
function bounded(text: string): string {
	const line = text
		.replace(/\S*\/\/\S+/g, "…")
		.replace(/\s+/g, " ")
		.trim();
	return line.length > 160 ? `${line.slice(0, 159)}…` : line;
}

const NAMED_WINDOWS: Record<string, number> = {
	hour: 3600,
	hourly: 3600,
	five_hour: 5 * 3600,
	"5_hour": 5 * 3600,
	"5_hours": 5 * 3600,
	daily: 86400,
	day: 86400,
	weekly: 7 * 86400,
	week: 7 * 86400,
	"1_week": 7 * 86400,
};
const UNIT_SECONDS: Record<string, number> = {
	m: 60,
	h: 3600,
	d: 86400,
	w: 7 * 86400,
};

function normalizeWindowToken(window: string): string {
	return window
		.trim()
		.toLowerCase()
		.replace(/^(?:quota_)?window[\s_-]+/, "")
		.replace(/^rolling[\s_-]+/, "")
		.replace(/[\s-]+/g, "_");
}

/** A bucket's stated `window` ("5h", "weekly", "QUOTA_WINDOW_FIVE_HOUR", …) in seconds. */
function windowSeconds(window: string | undefined): number | undefined {
	if (!window) return undefined;
	const token = normalizeWindowToken(window);
	const named = NAMED_WINDOWS[token];
	if (named) return named;
	const match =
		/^(\d+)_?(m(?:in(?:ute)?s?)?|h(?:(?:ou)?rs?)?|d(?:ays?)?|w(?:eeks?)?)$/.exec(
			token,
		);
	const unit = match?.[2]?.[0] ?? "";
	return match
		? Number(match[1]) * (UNIT_SECONDS[unit] ?? 0) || undefined
		: undefined;
}

function classifyWindow(
	window: string | undefined,
	...fallbacks: (string | undefined)[]
): { kind: WindowKind; seconds: number | undefined } {
	const token = window ? normalizeWindowToken(window) : "";
	const seconds = windowSeconds(window);
	if (token === "monthly" || token === "month")
		return { kind: "monthly", seconds };
	if (seconds === 5 * 3600) return { kind: "session", seconds };
	if (seconds === 7 * 86400) return { kind: "weekly", seconds };
	if (seconds !== undefined) return { kind: "other", seconds };
	for (const hint of fallbacks) {
		if (!hint) continue;
		if (/\b(?:five[\s_-]?hour|5[\s_-]?h(?:ou)?r?s?)\b/i.test(hint)) {
			return { kind: "session", seconds: 5 * 3600 };
		}
		if (/\b(?:weekly|7[\s_-]?d(?:ay)?s?|1[\s_-]?w(?:eek)?)\b/i.test(hint)) {
			return { kind: "weekly", seconds: 7 * 86400 };
		}
		if (/\bmonthly\b/i.test(hint)) {
			return { kind: "monthly", seconds: undefined };
		}
	}
	return { kind: "other", seconds: undefined };
}

function shortGroupName(name: string): string {
	return name
		.trim()
		.replace(/\s+models?$/i, "")
		.replace(/\s+and\s+/gi, "/");
}

function shortWindowLabel(
	kind: WindowKind,
	seconds: number | undefined,
	displayName: string | undefined,
	window: string | undefined,
): string {
	if (kind === "session") return "5-hour";
	if (kind === "weekly") return "Weekly";
	if (kind === "monthly") return "Monthly";
	if (seconds === 86400) return "Daily";
	if (seconds === 3600) return "Hourly";
	const cleaned = displayName
		?.trim()
		.replace(/\s+(?:limit\s+)?remaining$/i, "")
		.replace(/\s+limit$/i, "");
	return cleaned || window || "Quota";
}

const KIND_ORDER: Record<WindowKind, number> = {
	session: 0,
	weekly: 1,
	monthly: 2,
	other: 3,
};

/**
 * Quota groups from `agy usage --json` (or a bare `{ groups }` payload).
 * Each group is a separate pool (for example, Gemini vs Claude/GPT) with its
 * own bar entry, Gemini first. The pool nearest its limit is primary (unscoped)
 * for the single-number statusline and quota gate, since it will stop requests
 * first.
 */
export function parseAntigravityQuota(body: unknown): UsageWindow[] {
	const data =
		isRecord(body) &&
		isRecord(body.command) &&
		isRecord(body.command.data) &&
		body.command.name === "usage"
			? body.command.data
			: body;
	const groups =
		isRecord(data) && Array.isArray(data.groups) ? data.groups : [];
	const pools = groups.flatMap((group, groupIndex) => {
		if (!isRecord(group) || !Array.isArray(group.buckets)) return [];
		const name = nonEmptyString(
			group.name ?? group.displayName ?? group.display_name,
		);
		const windows = group.buckets.flatMap(
			(bucket, bucketIndex): UsageWindow[] => {
				if (!isRecord(bucket) || bucket.disabled === true) return [];
				const remaining = finite(
					bucket.remaining_fraction ?? bucket.remainingFraction,
				);
				if (remaining === undefined) return [];
				const window = nonEmptyString(bucket.window);
				const id =
					nonEmptyString(bucket.id ?? bucket.bucketId ?? bucket.bucket_id) ??
					`group-${groupIndex}-bucket-${bucketIndex}`;
				const displayName = nonEmptyString(
					bucket.name ?? bucket.displayName ?? bucket.display_name,
				);
				const { kind, seconds } = classifyWindow(window, displayName, id);
				const rawReset = timestamp(bucket.reset_time ?? bucket.resetTime);
				// An untouched bucket reports the Unix epoch: its window has not started.
				const resetAt =
					rawReset !== undefined && rawReset > 0 ? rawReset : undefined;
				return [
					{
						id,
						label: shortWindowLabel(kind, seconds, displayName, window),
						kind,
						usedPercent: Math.max(0, Math.min(100, (1 - remaining) * 100)),
						resetAt,
					},
				];
			},
		);
		windows.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind]);
		return windows.length ? [{ name, windows }] : [];
	});
	const isGemini = (name: string | undefined) => /gemini/i.test(name ?? "");
	pools.sort((a, b) => Number(isGemini(b.name)) - Number(isGemini(a.name)));
	const tightest = pools.map(({ windows }) =>
		Math.max(...windows.map((window) => window.usedPercent)),
	);
	const primary = tightest.indexOf(Math.max(...tightest));
	return pools.flatMap(({ name, windows }, index) => {
		const several = pools.length > 1;
		const prefix = several && name ? shortGroupName(name) : undefined;
		return windows.map((window) => ({
			...window,
			label: prefix ? `${prefix} ${window.label}` : window.label,
			...(several ? { pool: prefix ?? `Pool ${index + 1}` } : {}),
			...(index !== primary ? { scoped: true } : {}),
		}));
	});
}

const DAY_MS = 86_400_000;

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
		start: zonedInstant(first, budget.timeZone),
		end: zonedInstant(first + 7 * DAY_MS, budget.timeZone),
	};
}

/** USD per 1M tokens for models available in Gemini Enterprise. */
export type ModelRate = {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite?: number;
};

const MODEL_RATES: Record<string, ModelRate> = {
	"gemini-4-neon": { input: 3.0, output: 15.0, cacheRead: 0.15 },
	"gemini-helium": { input: 1.5, output: 7.5, cacheRead: 0.075 },
	"gemini-4-carbon": { input: 4.0, output: 20.0, cacheRead: 0.2 },
	"gemini-4-argon": { input: 4.0, output: 20.0, cacheRead: 0.2 },
	"gemini-4-hydrogen": { input: 1.5, output: 7.5, cacheRead: 0.075 },
	"gemini-3.8-flash": { input: 0.825, output: 4.125, cacheRead: 0.0825 },
	"gemini-3.7-flash": { input: 0.75, output: 3.75, cacheRead: 0.075 },
	"gemini-3.6-flash": { input: 0.75, output: 3.75, cacheRead: 0.075 },
	"gemini-3.5-flash": { input: 0.75, output: 3.75, cacheRead: 0.075 },
	"gemini-3.1-pro": { input: 2.0, output: 12.0, cacheRead: 0.2 },
	"gemini-3.1-pro-preview": { input: 2.0, output: 12.0, cacheRead: 0.2 },
	"gemini-3.1-flash-lite": { input: 0.25, output: 1.5, cacheRead: 0.025 },
	"claude-opus-5-5": {
		input: 4.0,
		output: 20.0,
		cacheRead: 0.2,
		cacheWrite: 5.0,
	},
	"claude-sonnet-5-5": {
		input: 2.0,
		output: 10.0,
		cacheRead: 0.1,
		cacheWrite: 2.5,
	},
	"claude-haiku-5-5": {
		input: 1.0,
		output: 5.0,
		cacheRead: 0.1,
		cacheWrite: 1.25,
	},
};

/** Normalize effort/routing suffixes to the priced base model id. */
export function normalizeAntigravityModel(model: string): string {
	let normalized = model
		.trim()
		.toLowerCase()
		.replace(/\s*\(([^)]*)\)\s*$/, "-$1")
		.replace(/\s+/g, "-");
	if (normalized.startsWith("claude-")) {
		normalized = normalized.replaceAll(".", "-");
	}
	if (normalized === "gemini-pro-orchestrator-neon") return "gemini-4-neon";
	if (normalized === "gemini-pro-orchestrator-argon") return "gemini-4-argon";
	if (normalized === "gemini-pro-orchestrator") return "gemini-4-carbon";
	return normalized.replace(
		/-(?:extra-low|xhigh|low|medium|high|max|tiered|thinking|orchestrator)$/,
		"",
	);
}

export type LocalSpend = {
	usd: number;
	requests: number;
	unpricedRequests: number;
};

function nonNegInt(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? value
		: 0;
}

const TOKEN_FIELDS = [
	"input_tokens",
	"output_tokens",
	"cache_read_tokens",
	"cache_creation_tokens",
] as const;

/** One model turn; `usd` is undefined when its model has no rate. */
export type Turn = { conversation: string; at: number; usd?: number };

/**
 * Model turns within `[sinceMs, untilMs)` from each conversation's
 * `<data dir>/brain/<id>/.system_generated/logs/transcript.jsonl`.
 *
 * Each `PLANNER_RESPONSE` line logs `input_tokens` (uncached),
 * `cache_read_tokens`, `output_tokens`, and `created_at`. Errored and
 * cancelled turns carry no tokens; a completed one without tokens or a time
 * counts as `malformed`, a sign the transcript format changed. Conversations
 * whose transcript has not changed since `sinceMs` are skipped without reading.
 */
export function readTurns(
	dataDir: string,
	sinceMs: number,
	untilMs: number,
): { turns: Turn[]; malformed: number } {
	const turns: Turn[] = [];
	let malformed = 0;
	const brainDir = join(dataDir, "brain");
	let entries: string[];
	try {
		entries = readdirSync(brainDir);
	} catch {
		return { turns, malformed };
	}
	for (const entry of entries) {
		const transcript = join(
			brainDir,
			entry,
			".system_generated",
			"logs",
			"transcript.jsonl",
		);
		let content: string;
		try {
			if (statSync(transcript).mtimeMs < sinceMs) continue;
			content = readFileSync(transcript, "utf8");
		} catch {
			continue;
		}
		for (const line of content.split("\n")) {
			if (!line.trim()) continue;
			let record: unknown;
			try {
				record = JSON.parse(line);
			} catch {
				continue;
			}
			if (!isRecord(record)) continue;
			const model = nonEmptyString(record.model);
			if (!model) continue;
			const completed = record.status === undefined || record.status === "DONE";
			const createdAt = timestamp(record.created_at);
			if (createdAt === undefined) {
				if (completed) malformed += 1;
				continue;
			}
			if (createdAt < sinceMs || createdAt >= untilMs) continue;
			if (!TOKEN_FIELDS.some((field) => typeof record[field] === "number")) {
				if (completed) malformed += 1;
				continue;
			}
			const input = nonNegInt(record.input_tokens);
			const output = nonNegInt(record.output_tokens);
			const cacheRead = nonNegInt(record.cache_read_tokens);
			const cacheWrite = nonNegInt(record.cache_creation_tokens);
			if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0)
				continue;
			const rate = MODEL_RATES[normalizeAntigravityModel(model)];
			turns.push({
				conversation: entry,
				at: createdAt,
				...(rate
					? {
							usd:
								(input * rate.input +
									output * rate.output +
									cacheRead * rate.cacheRead +
									cacheWrite * (rate.cacheWrite ?? rate.input)) /
								1_000_000,
						}
					: {}),
			});
		}
	}
	return { turns, malformed };
}

export function sumTurns(turns: Turn[]): LocalSpend {
	let usd = 0;
	let unpricedRequests = 0;
	for (const turn of turns) {
		if (turn.usd === undefined) unpricedRequests += 1;
		else usd += turn.usd;
	}
	return { usd, requests: turns.length, unpricedRequests };
}

type LocalAntigravityAccount = {
	id: string;
	kind: "enterprise" | "personal";
	label?: string;
	acpDir?: string;
	gcpProject?: string;
	tokenPath?: string;
	hasToken: boolean;
	/** Fall back to default `$HOME` (macOS Keychain) when no T3 token file exists. */
	fallbackDefaultHome: boolean;
};

function readJsonFile(path: string): unknown {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return undefined;
	}
}

function tokenEmail(tokenPath: string): string | undefined {
	const raw = readJsonFile(tokenPath);
	return isRecord(raw) ? nonEmptyString(raw.id_token_email) : undefined;
}

function t3UserDataDir(env: Env): string {
	const home = env.HOME || homedir();
	return join(env.T3CODE_HOME || join(home, ".t3"), "userdata");
}

function t3ProfilesDir(env: Env): string {
	return join(t3UserDataDir(env), "providers", "antigravity");
}

function defaultCliDir(env: Env): string {
	return join(env.HOME || homedir(), ".gemini", "antigravity-cli");
}

function identityOf(
	kind: "enterprise" | "personal",
	gcpProject?: string,
): AgyIdentity {
	return kind === "enterprise"
		? { method: "gcp", ...(gcpProject ? { project: gcpProject } : {}) }
		: { method: "consumer" };
}

/**
 * The CLI's sign-in according to its settings: only a fallback before any
 * of its logs exist, since `gcp.project` stays set after switching to a
 * personal sign-in.
 */
function cliSettingsIdentity(cliDir: string): AgyIdentity | undefined {
	const settings = readJsonFile(join(cliDir, "settings.json"));
	const onboarding = readJsonFile(join(cliDir, "cache", "onboarding.json"));
	const gcpProject =
		isRecord(settings) && isRecord(settings.gcp)
			? nonEmptyString(settings.gcp.project)
			: undefined;
	const authType =
		isRecord(settings) && isRecord(settings.auth)
			? nonEmptyString(settings.auth.type)
			: undefined;
	const previousAuth = isRecord(onboarding)
		? nonEmptyString(onboarding.previousAuthMethod)
		: undefined;
	if (authType === "oauth-business" || previousAuth === "gcp")
		return identityOf("enterprise", gcpProject);
	if (authType === "oauth-personal" || previousAuth === "consumer")
		return identityOf("personal");
	if (previousAuth) return undefined;
	return gcpProject ? identityOf("enterprise", gcpProject) : undefined;
}

function profileHash(instanceId: string): string {
	return new Bun.CryptoHasher("sha256").update(instanceId).digest("hex");
}

type T3Instance = {
	id: string;
	enabled: boolean;
	displayName?: string;
	acpDir: string;
	kind?: "enterprise" | "personal";
	gcpProject?: string;
};

/** T3 Code's Antigravity provider instances, enabled or not. */
function t3Instances(env: Env): T3Instance[] {
	const settings = readJsonFile(join(t3UserDataDir(env), "settings.json"));
	const instances =
		isRecord(settings) && isRecord(settings.providerInstances)
			? settings.providerInstances
			: {};
	return Object.entries(instances).flatMap(([id, value]): T3Instance[] => {
		if (!isRecord(value) || value.driver !== "antigravity") return [];
		const acpDir = join(t3ProfilesDir(env), profileHash(id), "antigravity-acp");
		const config = isRecord(value.config) ? value.config : {};
		const profileSettings = readJsonFile(join(acpDir, "settings.json"));
		const profileAuth =
			isRecord(profileSettings) && isRecord(profileSettings.auth)
				? nonEmptyString(profileSettings.auth.type)
				: undefined;
		const profileGcp =
			isRecord(profileSettings) && isRecord(profileSettings.gcp)
				? nonEmptyString(profileSettings.gcp.project)
				: undefined;
		const authMethod =
			nonEmptyString(config.authMethod) ?? profileAuth ?? "oauth-personal";
		return [
			{
				id,
				enabled: value.enabled !== false,
				displayName: nonEmptyString(value.displayName),
				acpDir,
				kind:
					authMethod === "oauth-business"
						? "enterprise"
						: authMethod === "oauth-personal"
							? "personal"
							: undefined,
				gcpProject: nonEmptyString(config.gcpProject) ?? profileGcp,
			},
		];
	});
}

type DataDir = {
	dir: string;
	/** The sign-in its turns run under when no log says otherwise. */
	configured?: AgyIdentity;
	cli: boolean;
};

/**
 * Every agy data directory with turns or logs: the CLI's, and each T3 Code
 * profile's, including disabled or removed instances, whose past turns still
 * count this week.
 */
function agyDataDirs(env: Env, instances: T3Instance[]): DataDir[] {
	const dirs: DataDir[] = [{ dir: defaultCliDir(env), cli: true }];
	const byDir = new Map(instances.map((item) => [item.acpDir, item]));
	let hashes: string[] = [];
	try {
		hashes = readdirSync(t3ProfilesDir(env));
	} catch {
		// No T3 Code profiles.
	}
	for (const hash of hashes) {
		const dir = join(t3ProfilesDir(env), hash, "antigravity-acp");
		if (!existsSync(dir)) continue;
		const instance = byDir.get(dir);
		dirs.push({
			dir,
			cli: false,
			...(instance?.kind
				? { configured: identityOf(instance.kind, instance.gcpProject) }
				: {}),
		});
	}
	return dirs;
}

/** The enterprise account an Enterprise sign-in bills: same project, else the only one. */
function enterpriseAccountFor(
	identity: AgyIdentity,
	accounts: LocalAntigravityAccount[],
): LocalAntigravityAccount | undefined {
	if (identity.method !== "gcp") return undefined;
	const enterprise = accounts.filter(
		(account) => account.kind === "enterprise",
	);
	const exact = identity.project
		? enterprise.find((account) => account.gcpProject === identity.project)
		: undefined;
	if (exact) return exact;
	const only = enterprise.length === 1 ? enterprise[0] : undefined;
	return only && (!only.gcpProject || !identity.project) ? only : undefined;
}

/**
 * Discover local Antigravity accounts from T3 Code's `settings.json` provider
 * instances and the `agy` CLI's sign-ins (from its logs this week and its
 * current one), falling back to a single default-home `agy` sign-in when
 * neither has an account.
 */
export function discoverAntigravityAccounts(
	env: Env,
	ledger?: AgyLedger,
	since = 0,
): LocalAntigravityAccount[] {
	const accounts: LocalAntigravityAccount[] = [];
	for (const instance of t3Instances(env)) {
		if (!instance.enabled || !instance.kind) continue;
		const tokenPath = join(instance.acpDir, "antigravity-oauth-token");
		const hasToken = existsSync(tokenPath);
		accounts.push({
			id: instance.id,
			kind: instance.kind,
			label:
				(hasToken ? tokenEmail(tokenPath) : undefined) ??
				instance.displayName ??
				instance.id,
			acpDir: instance.acpDir,
			gcpProject: instance.gcpProject,
			tokenPath,
			hasToken,
			fallbackDefaultHome: false,
		});
	}
	// The CLI bills whichever account it is signed into, so each Enterprise
	// sign-in it used this week (or holds now) needs an account to count toward.
	const cliDir = defaultCliDir(env);
	const cliSessions = (ledger?.sessions ?? []).filter(
		(session) => session.dir === cliDir,
	);
	const current = currentIdentity(cliSessions) ?? cliSettingsIdentity(cliDir);
	const cliEnterprise = identitiesOf(
		cliSessions.filter((session) => session.end >= since),
	);
	if (current && !cliEnterprise.some((item) => sameIdentity(item, current)))
		cliEnterprise.push(current);
	for (const identity of cliEnterprise) {
		if (identity.method !== "gcp") continue;
		const signedIn = current !== undefined && sameIdentity(current, identity);
		const matched = enterpriseAccountFor(identity, accounts);
		if (matched) {
			if (signedIn) matched.hasToken = true;
			continue;
		}
		const id = accounts.some((account) => account.id === "antigravity-cli")
			? `antigravity-cli-${(identity.project ?? "default").replace(/[^A-Za-z0-9_-]/g, "-")}`.slice(
					0,
					64,
				)
			: "antigravity-cli";
		accounts.push({
			id,
			kind: "enterprise",
			label:
				tokenEmail(join(cliDir, "antigravity-oauth-token")) ??
				(accounts.length > 0 ? "agy CLI" : undefined),
			gcpProject: identity.project,
			hasToken: signedIn,
			fallbackDefaultHome: false,
		});
	}
	if (accounts.length === 0) {
		return [
			{
				id: "personal",
				kind: "personal",
				hasToken: false,
				fallbackDefaultHome: true,
			},
		];
	}
	// On a single-account personal workstation, fall back to the default `agy`
	// sign-in (macOS Keychain) until T3 Code has its own isolated token file.
	if (
		accounts.length === 1 &&
		accounts[0]?.kind === "personal" &&
		!accounts[0].hasToken
	) {
		accounts[0].fallbackDefaultHome = true;
	}
	return accounts;
}

type EnterpriseSpend = {
	byAccount: Map<string, LocalSpend>;
	/** Turns no log or configuration ties to an account. */
	unattributed: LocalSpend;
	problems: AgyProblem[];
};

/** The one sign-in a data directory's logs have ever shown, if only one. */
function soleIdentity(sessions: AgySession[]): AgyIdentity | undefined {
	const identities = identitiesOf(sessions);
	return identities.length === 1 ? identities[0] : undefined;
}

/**
 * This week's Enterprise spend per account, turn by turn: a turn bills the
 * sign-in of the agy process that ran it, whichever client (CLI or T3 Code)
 * that was. A turn no log covers takes its directory's configured sign-in
 * (T3 Code profiles), else the only one its logs ever showed.
 */
function enterpriseSpend(
	dirs: DataDir[],
	accounts: LocalAntigravityAccount[],
	ledger: AgyLedger,
	week: { start: number; end: number },
): EnterpriseSpend {
	const turnsByAccount = new Map<string, Turn[]>();
	const unattributed: Turn[] = [];
	const problems: AgyProblem[] = [];
	for (const { dir, configured, cli } of dirs) {
		const sessions = ledger.sessions.filter((session) => session.dir === dir);
		for (const session of sessions) {
			if (session.end >= week.start && session.start < week.end)
				problems.push(...session.problems);
		}
		const version = [...sessions]
			.reverse()
			.find((session) => session.version)?.version;
		const fallback =
			configured ??
			soleIdentity(sessions) ??
			(cli && sessions.length === 0 ? cliSettingsIdentity(dir) : undefined);
		const { turns, malformed } = readTurns(dir, week.start, week.end);
		if (malformed > 0) {
			problems.push({
				check: "transcript",
				detail: `${malformed} completed model turns have no token counts or time`,
				...(version ? { version } : {}),
			});
		}
		let unclaimed = 0;
		let unclaimedIn: AgySession | undefined;
		for (const turn of turns) {
			const found = attributeTurn(
				sessions,
				turn.conversation,
				turn.at,
				ledger.since,
			);
			if (found.kind === "unclaimed") {
				unclaimed += 1;
				unclaimedIn ??= found.session;
			}
			const identity =
				(found.kind === "logged" ? found.identity : undefined) ?? fallback;
			if (!identity) {
				unattributed.push(turn);
				continue;
			}
			const account = enterpriseAccountFor(identity, accounts);
			if (!account) continue;
			const list = turnsByAccount.get(account.id) ?? [];
			list.push(turn);
			turnsByAccount.set(account.id, list);
		}
		if (unclaimed > 0 && unclaimedIn) {
			problems.push({
				check: "conversations",
				detail: `${unclaimed} model turns ran while it was running, but no log names their conversation`,
				file: basename(unclaimedIn.file),
				...(unclaimedIn.version ? { version: unclaimedIn.version } : {}),
			});
		}
	}
	return {
		byAccount: new Map(
			[...turnsByAccount].map(([id, turns]) => [id, sumTurns(turns)]),
		),
		unattributed: sumTurns(unattributed),
		problems,
	};
}

const CHECK_ORDER: AgyCheck[] = [
	"sign-in",
	"auth-method",
	"timestamps",
	"conversations",
	"transcript",
];

/** One warning for every sign the agy format changed, worst first. */
export function formatWarning(problems: AgyProblem[]): ProviderData["warning"] {
	const sorted = [...problems].sort(
		(a, b) => CHECK_ORDER.indexOf(a.check) - CHECK_ORDER.indexOf(b.check),
	);
	const top = sorted[0];
	if (!top) return undefined;
	const agy = top.version ? `agy ${top.version}` : "agy";
	const where = top.file ? `${top.file} ` : "";
	const more = problems.length > 1 ? ` (+${problems.length - 1} more)` : "";
	return {
		id: `${top.check}@${top.version ?? "unknown"}`,
		message: `${agy} format changed: ${where}${top.detail}${more}. Spend may be undercounted until ai-usage's agy parser is updated.`,
	};
}

const STRIPPED_AGY_ENV = new Set([
	"GEMINI_API_KEY",
	"GOOGLE_API_KEY",
	"GOOGLE_GEMINI_BASE_URL",
	"AGY_ADC_AUTH",
]);

function agyUsageEnv(baseEnv: Env, isolatedHome?: string): Env {
	const env: Env = {};
	for (const [key, value] of Object.entries(baseEnv)) {
		if (!STRIPPED_AGY_ENV.has(key.toUpperCase())) env[key] = value;
	}
	env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
	if (isolatedHome) {
		env.HOME = isolatedHome;
		env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "1";
	}
	return env;
}

async function readEnterprise(
	account: LocalAntigravityAccount,
	budget: WeeklyBudget | undefined,
	week: { start: number; end: number } | undefined,
	spend: EnterpriseSpend | undefined,
): Promise<ProviderData> {
	if (!budget || !week || !spend)
		throw new HttpError(
			422,
			"Set [antigravity.weekly_budget] to track licensed spend",
		);
	const used = spend.byAccount.get(account.id) ?? {
		usd: 0,
		requests: 0,
		unpricedRequests: 0,
	};
	if (!account.hasToken && used.requests === 0) {
		throw new AuthError("Sign in to Antigravity in T3 Code");
	}
	if (used.requests > 0 && used.unpricedRequests === used.requests) {
		throw new HttpError(422, "None of this week's requests could be priced");
	}
	const details: ProviderData["details"] = [
		{ title: "Requests", value: used.requests.toLocaleString("en-US") },
	];
	if (used.unpricedRequests > 0) {
		details.push({
			title: "Not priced",
			value: `${used.unpricedRequests.toLocaleString("en-US")} requests`,
		});
	}
	const { unattributed } = spend;
	if (unattributed.requests > 0) {
		details.push({
			title: "Not attributed",
			value: `${money(unattributed.usd)} · ${unattributed.requests.toLocaleString("en-US")} requests`,
		});
	}
	const warning = formatWarning(spend.problems);
	return {
		plan: "Gemini Enterprise",
		windows: [
			{
				id: "weekly-budget",
				label: "Weekly budget",
				kind: "weekly",
				// Spend can pass the cap before it is enforced; show it.
				usedPercent: Math.max(0, (used.usd / budget.usd) * 100),
				resetAt: week.end,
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
		...(warning ? { warning } : {}),
	};
}

async function readPersonal(
	ctx: ProviderContext,
	account: LocalAntigravityAccount,
): Promise<ProviderData> {
	if (!account.hasToken && !account.fallbackDefaultHome) {
		throw new AuthError("Sign in to Antigravity in T3 Code");
	}
	let isolatedHome: string | undefined;
	try {
		if (account.hasToken && account.tokenPath) {
			isolatedHome = mkdtempSync(join(tmpdir(), "ai-usage-agy-"));
			chmodSync(isolatedHome, 0o700);
			const cliDir = join(isolatedHome, ".gemini", "antigravity-cli");
			mkdirSync(cliDir, { recursive: true, mode: 0o700 });
			const stagedToken = join(cliDir, "antigravity-oauth-token");
			copyFileSync(account.tokenPath, stagedToken);
			chmodSync(stagedToken, 0o600);
		}
		const result = await ctx.runCommand(["agy", "usage", "--json"], {
			env: agyUsageEnv(ctx.env, isolatedHome),
			cwd: isolatedHome,
			timeoutMs: 30_000,
		});
		if (result.exitCode !== 0) {
			const detail = result.stderr || result.stdout;
			if (/please sign in|not logged in/i.test(detail)) {
				throw new AuthError("Sign-in required");
			}
			throw new HttpError(
				500,
				bounded(detail || `agy usage exited with code ${result.exitCode}`),
			);
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(result.stdout.trim());
		} catch {
			throw new HttpError(500, "Invalid JSON from agy usage");
		}
		if (
			isRecord(parsed) &&
			typeof parsed.status === "string" &&
			parsed.status !== "SUCCESS"
		) {
			throw new HttpError(500, `agy usage returned ${bounded(parsed.status)}`);
		}
		return { windows: parseAntigravityQuota(parsed) };
	} finally {
		if (isolatedHome) {
			rmSync(isolatedHome, { recursive: true, force: true });
		}
	}
}

export const antigravity: Provider = {
	id: "antigravity",
	name: "Antigravity",
	icon: "",
	source: "local",
	availability(ctx) {
		if (ctx.configured) return { ready: true };
		const home = ctx.env.HOME || homedir();
		const t3Settings = join(t3UserDataDir(ctx.env), "settings.json");
		if (
			existsSync(t3Settings) ||
			existsSync(join(home, ".gemini", "antigravity-cli"))
		) {
			return { ready: true };
		}
		return {
			ready: false,
			reason: "Antigravity not configured",
			fix: "Sign in to Antigravity in T3 Code or with 'agy login'",
		};
	},
	async fetch(ctx) {
		const timeZone =
			ctx.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
		const instances = t3Instances(ctx.env);
		const dirs = agyDataDirs(ctx.env, instances);
		const ledger = updateAgyLedger(
			dirs.map((item) => item.dir),
			ctx.previous?.data?.cache,
			ctx.now,
			timeZone,
		);
		const budget = ctx.settings.weeklyBudget;
		const week = budget ? budgetWeek(ctx.now, budget) : undefined;
		const accounts = discoverAntigravityAccounts(
			ctx.env,
			ledger,
			week?.start ?? ctx.now - 7 * DAY_MS,
		);
		const spend =
			week && accounts.some((account) => account.kind === "enterprise")
				? enterpriseSpend(dirs, accounts, ledger, week)
				: undefined;
		const result = await readAccounts(ctx, accounts, (account) =>
			account.kind === "enterprise"
				? readEnterprise(account, budget, week, spend)
				: readPersonal(ctx, account),
		);
		return { ...result, cache: ledger };
	},
};
