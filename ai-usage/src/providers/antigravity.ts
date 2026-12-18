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
import { join } from "node:path";
import type { WeeklyBudget } from "../config";
import { AuthError, HttpError } from "../http";
import { finite, isRecord, nonEmptyString, timestamp } from "../store";
import type { ProviderData, UsageWindow, WindowKind } from "../types";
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
 * Each group is a separate pool (for example, Gemini vs Claude/GPT). The pool
 * nearest its limit is primary, since it will stop requests first; the others
 * appear in the popover.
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
	const tightest = (windows: UsageWindow[]) =>
		Math.max(...windows.map((window) => window.usedPercent));
	pools.sort((a, b) => tightest(b.windows) - tightest(a.windows));
	return pools.flatMap(({ name, windows }, index) => {
		const prefix = pools.length > 1 && name ? shortGroupName(name) : undefined;
		return windows.map((window) => ({
			...window,
			label: prefix ? `${prefix} ${window.label}` : window.label,
			...(index > 0 ? { scoped: true } : {}),
		}));
	});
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

/** USD per 1M tokens for models available in Gemini Enterprise. */
export type ModelRate = {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite?: number;
};

const MODEL_RATES: Record<string, ModelRate> = {
	"gemini-4-neon": { input: 3.0, output: 15.0, cacheRead: 0.15 },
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

/**
 * Sum local spend from Antigravity `transcript.jsonl` files inside each brain
 * directory for model steps within `[sinceMs, untilMs)`.
 *
 * Each `PLANNER_RESPONSE` line logs `input_tokens` (uncached), `cache_read_tokens`,
 * `output_tokens`, and `created_at`. Conversations whose transcript has not
 * changed since `sinceMs` are skipped without reading.
 */
export function scanTranscriptSpend(
	brainDirs: string[],
	sinceMs: number,
	untilMs: number,
): LocalSpend {
	let usd = 0;
	let requests = 0;
	let unpricedRequests = 0;
	for (const brainDir of brainDirs) {
		if (!existsSync(brainDir)) continue;
		let entries: string[];
		try {
			entries = readdirSync(brainDir);
		} catch {
			continue;
		}
		for (const entry of entries) {
			const transcript = join(
				brainDir,
				entry,
				".system_generated",
				"logs",
				"transcript.jsonl",
			);
			let mtimeMs: number;
			try {
				mtimeMs = statSync(transcript).mtimeMs;
			} catch {
				continue;
			}
			if (mtimeMs < sinceMs) continue;
			let content: string;
			try {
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
				const createdAt = timestamp(record.created_at);
				if (
					createdAt === undefined ||
					createdAt < sinceMs ||
					createdAt >= untilMs
				)
					continue;
				const input = nonNegInt(record.input_tokens);
				const output = nonNegInt(record.output_tokens);
				const cacheRead = nonNegInt(record.cache_read_tokens);
				const cacheWrite = nonNegInt(record.cache_creation_tokens);
				if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0)
					continue;
				requests += 1;
				const rate = MODEL_RATES[normalizeAntigravityModel(model)];
				if (!rate) {
					unpricedRequests += 1;
					continue;
				}
				usd +=
					(input * rate.input +
						output * rate.output +
						cacheRead * rate.cacheRead +
						cacheWrite * (rate.cacheWrite ?? rate.input)) /
					1_000_000;
			}
		}
	}
	return { usd, requests, unpricedRequests };
}

type LocalAntigravityAccount = {
	id: string;
	kind: "enterprise" | "personal";
	label?: string;
	acpDir?: string;
	gcpProject?: string;
	/** Brain directories whose transcripts count toward an enterprise budget. */
	brainDirs: string[];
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

function defaultCliDir(env: Env): string {
	return join(env.HOME || homedir(), ".gemini", "antigravity-cli");
}

function defaultCliAuth(cliDir: string): {
	kind?: "enterprise" | "personal" | "other";
	gcpProject?: string;
} {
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
	if (authType === "oauth-business" || previousAuth === "gcp") {
		return { kind: "enterprise", gcpProject };
	}
	if (authType === "oauth-personal" || previousAuth === "consumer") {
		return { kind: "personal", gcpProject };
	}
	if (previousAuth) {
		return { kind: "other", gcpProject };
	}
	if (gcpProject) {
		return { kind: "enterprise", gcpProject };
	}
	return {};
}

function profileHash(instanceId: string): string {
	return new Bun.CryptoHasher("sha256").update(instanceId).digest("hex");
}

/**
 * Discover local Antigravity accounts from T3 Code's `settings.json` provider
 * instances and the default `agy` CLI home (`~/.gemini/antigravity-cli`),
 * falling back to a single default-home `agy` sign-in when T3 Code has no
 * configured Antigravity instances.
 */
export function discoverAntigravityAccounts(
	env: Env,
): LocalAntigravityAccount[] {
	const userdata = t3UserDataDir(env);
	const settings = readJsonFile(join(userdata, "settings.json"));
	const instances =
		isRecord(settings) && isRecord(settings.providerInstances)
			? settings.providerInstances
			: undefined;
	const accounts: LocalAntigravityAccount[] = [];
	if (instances) {
		for (const [id, value] of Object.entries(instances)) {
			if (!isRecord(value) || value.driver !== "antigravity") continue;
			if (value.enabled === false) continue;
			const acpDir = join(
				userdata,
				"providers",
				"antigravity",
				profileHash(id),
				"antigravity-acp",
			);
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
			if (authMethod !== "oauth-personal" && authMethod !== "oauth-business")
				continue;
			const kind = authMethod === "oauth-business" ? "enterprise" : "personal";
			const gcpProject = nonEmptyString(config.gcpProject) ?? profileGcp;
			const tokenPath = join(acpDir, "antigravity-oauth-token");
			const hasToken = existsSync(tokenPath);
			const label =
				(hasToken ? tokenEmail(tokenPath) : undefined) ??
				nonEmptyString(value.displayName) ??
				id;
			accounts.push({
				id,
				kind,
				label,
				acpDir,
				gcpProject,
				brainDirs: kind === "enterprise" ? [join(acpDir, "brain")] : [],
				tokenPath,
				hasToken,
				fallbackDefaultHome: false,
			});
		}
	}
	const cliDir = defaultCliDir(env);
	const cli = defaultCliAuth(cliDir);
	if (cli.kind === "enterprise") {
		const cliBrain = join(cliDir, "brain");
		const enterprise = accounts.filter(
			(account) => account.kind === "enterprise",
		);
		const matched =
			(cli.gcpProject
				? enterprise.find((account) => account.gcpProject === cli.gcpProject)
				: undefined) ??
			(enterprise.length === 1 &&
			(!enterprise[0]?.gcpProject || !cli.gcpProject)
				? enterprise[0]
				: undefined);
		if (matched) {
			matched.brainDirs.push(cliBrain);
			matched.hasToken = true;
		} else if (enterprise.length === 0) {
			const cliTokenPath = join(cliDir, "antigravity-oauth-token");
			accounts.push({
				id: "antigravity-cli",
				kind: "enterprise",
				label:
					tokenEmail(cliTokenPath) ??
					(accounts.length > 0 ? "agy CLI" : undefined),
				gcpProject: cli.gcpProject,
				brainDirs: [cliBrain],
				hasToken: true,
				fallbackDefaultHome: false,
			});
		}
	}
	if (accounts.length === 0) {
		return [
			{
				id: "personal",
				kind: "personal",
				brainDirs: [],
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
	ctx: ProviderContext,
	account: LocalAntigravityAccount,
): Promise<ProviderData> {
	const budget = ctx.settings.weeklyBudget;
	if (!budget)
		throw new HttpError(
			422,
			"Set [antigravity.weekly_budget] to track licensed spend",
		);
	const week = budgetWeek(ctx.now, budget);
	const used = scanTranscriptSpend(account.brainDirs, week.start, week.end);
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
		const accounts = discoverAntigravityAccounts(ctx.env);
		return readAccounts(ctx, accounts, (account) =>
			account.kind === "enterprise"
				? readEnterprise(ctx, account)
				: readPersonal(ctx, account),
		);
	},
};
