import { existsSync, readFileSync } from "node:fs";
import { isRecord, nonEmptyString } from "./store";
import { isProviderId, PROVIDER_IDS, type ProviderId } from "./types";

/** A spending cap an organization enforces per person and week (in USD). */
export type WeeklyBudget = {
	usd: number;
	/** Day the week starts, 0 = Sunday. */
	weekStartsOn: number;
	/** IANA zone whose midnight starts the week. */
	timeZone: string;
};

export type ProviderSettings = {
	apiKeyEnv?: string;
	baseUrl?: string;
	weeklyBudget?: WeeklyBudget;
};

export type UsageConfig = {
	/** Enabled providers, in display order. */
	providers: ProviderId[];
	refreshMinutes: number;
	/**
	 * Enabled providers' settings, and any other provider's that has a section:
	 * a harness may still bill a provider that is not shown (by its endpoint).
	 */
	settings: Partial<Record<ProviderId, ProviderSettings>>;
	warnings: string[];
};

const DEFAULT_REFRESH_MINUTES = 5;
const WEEKDAYS = [
	"sunday",
	"monday",
	"tuesday",
	"wednesday",
	"thursday",
	"friday",
	"saturday",
];

function validTimeZone(zone: string): boolean {
	try {
		new Intl.DateTimeFormat("en-US", { timeZone: zone });
		return true;
	} catch {
		return false;
	}
}

function parseWeeklyBudget(
	id: ProviderId,
	value: unknown,
	warnings: string[],
): WeeklyBudget | undefined {
	if (value === undefined) return undefined;
	const section = isRecord(value) ? value : {};
	const usd = section.usd_per_week;
	const day = WEEKDAYS.indexOf(
		nonEmptyString(section.week_starts)?.toLowerCase() ?? "",
	);
	const timeZone = nonEmptyString(section.time_zone) ?? "";
	if (
		typeof usd !== "number" ||
		!Number.isFinite(usd) ||
		usd <= 0 ||
		day < 0 ||
		!validTimeZone(timeZone)
	) {
		warnings.push(
			`[${id}.weekly_budget] needs usd_per_week > 0, a week_starts weekday, and an IANA time_zone; ignored`,
		);
		return undefined;
	}
	return { usd, weekStartsOn: day, timeZone };
}
const DEFAULT_KEY_ENV: Partial<Record<ProviderId, string>> = {
	"llm-hub": "LLM_HUB_API_KEY",
};

export function parseConfig(text: string): UsageConfig {
	const warnings: string[] = [];
	let raw: unknown;
	try {
		raw = Bun.TOML.parse(text);
	} catch (error) {
		return {
			providers: [],
			refreshMinutes: DEFAULT_REFRESH_MINUTES,
			settings: {},
			warnings: [`Invalid config TOML: ${(error as Error).message}`],
		};
	}
	const root = isRecord(raw) ? raw : {};
	const providers: ProviderId[] = [];
	for (const value of Array.isArray(root.providers) ? root.providers : []) {
		if (!isProviderId(value)) {
			warnings.push(`Unsupported provider ${JSON.stringify(value)} ignored`);
		} else if (!providers.includes(value)) {
			providers.push(value);
		}
	}
	const minutes = root.refresh_minutes;
	const refreshMinutes =
		typeof minutes === "number" && Number.isFinite(minutes) && minutes >= 1
			? minutes
			: DEFAULT_REFRESH_MINUTES;
	const settings: UsageConfig["settings"] = {};
	for (const id of PROVIDER_IDS) {
		if (!providers.includes(id) && !isRecord(root[id])) continue;
		const section = isRecord(root[id]) ? root[id] : {};
		settings[id] = {
			apiKeyEnv: nonEmptyString(section.api_key_env) ?? DEFAULT_KEY_ENV[id],
			baseUrl: nonEmptyString(section.base_url)?.replace(/\/+$/, ""),
			weeklyBudget: parseWeeklyBudget(id, section.weekly_budget, warnings),
		};
	}
	return { providers, refreshMinutes, settings, warnings };
}

export function loadConfig(path: string): UsageConfig {
	if (!existsSync(path)) {
		return {
			providers: [],
			refreshMinutes: DEFAULT_REFRESH_MINUTES,
			settings: {},
			warnings: [`No config at ${path}`],
		};
	}
	return parseConfig(readFileSync(path, "utf8"));
}
