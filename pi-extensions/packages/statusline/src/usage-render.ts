import type { ProxyUsageAccount } from "./cliproxy-usage";
import { PROVIDER_BADGE_SEPARATOR } from "./usage-quota";

/** Sanitized account data only: never retain identity, organizations, SKU or tokens. */
export type CopilotQuota = {
	unit: "credits" | "requests" | "unknown";
	unlimited?: boolean;
	percentUsed?: number;
	allowance?: number;
	remaining?: number;
	used?: number;
	creditsUsed?: number;
	overagePermitted?: boolean;
	overageUsed?: number;
	resetAt?: number;
};

export type CopilotUsageDetails = {
	plan?: string;
	premium?: CopilotQuota;
};

export type ThemeLike = {
	fg(color: string, text: string): string;
};

export type ProviderUsageRenderOptions = {
	theme: ThemeLike;
	activeOnly: boolean;
	renderActive?: (text: string) => string;
	activeFamilyOverride?: string;
	activeProxy?: boolean;
};

export type ProviderUsageState = "ready" | "unknown" | "error" | "unsupported";

export type ResolvedDirectUsageEntry = {
	providerId: string;
	family: string;
	active: boolean;
	summary?: string;
	stale: boolean;
	alwaysShow?: boolean;
};

export type ResolvedProxyUsageEntry = {
	account: ProxyUsageAccount;
	linkedDirect?: {
		active: boolean;
		families: string[];
	};
};

export type ProviderUsageRenderSnapshot = {
	directEntries: ResolvedDirectUsageEntry[];
	proxyEntries: ResolvedProxyUsageEntry[];
	copilot?: CopilotUsageAccount;
};

export type CopilotUsageAccount = {
	summary: string;
	details?: CopilotUsageDetails;
	state: ProviderUsageState;
	fetchedAt?: number;
	lastAttemptAt?: number;
	stale: boolean;
};

export type ProviderUsageCliSnapshot = {
	text: string;
	directText: string;
	copilot?: CopilotUsageAccount;
	proxyAccounts: ProxyUsageAccount[];
};

export const LLMHUB_USAGE_PROVIDER_ID = "llm-hub";

export const PROVIDER_FAMILY_ORDER = [
	LLMHUB_USAGE_PROVIDER_ID,
	"github-copilot",
	"openai",
	"openrouter",
];

const OPENAI_LOGO = "\u{F0004}";
const CODEX_PROXY_LOGO = "\uF120"; // nf-fa-terminal
const OPENROUTER_LOGO = "\u{F0469}";
const GITHUB_LOGO = "\uF09B";

export function compareProviderFamilies(
	aFamily: string,
	bFamily: string,
): number {
	const aIndex = PROVIDER_FAMILY_ORDER.indexOf(aFamily);
	const bIndex = PROVIDER_FAMILY_ORDER.indexOf(bFamily);
	const aOrder = aIndex === -1 ? PROVIDER_FAMILY_ORDER.length : aIndex;
	const bOrder = bIndex === -1 ? PROVIDER_FAMILY_ORDER.length : bIndex;
	return aOrder - bOrder || aFamily.localeCompare(bFamily);
}

function providerDisplayLabel(family: string, providerId: string): string {
	switch (family) {
		case LLMHUB_USAGE_PROVIDER_ID:
			return "LLMHub";
		case "anthropic":
			return "Anthropic";
		case "openai":
			return OPENAI_LOGO;
		case "openrouter":
			return OPENROUTER_LOGO;
		case "github-copilot":
			return GITHUB_LOGO;
		default:
			return providerId;
	}
}

function formatDirectEntry(
	entry: ResolvedDirectUsageEntry,
	active: boolean,
): string | undefined {
	const label = providerDisplayLabel(entry.family, entry.providerId);
	if (!entry.summary && !active && !entry.alwaysShow) return undefined;
	return `${label} ${entry.summary ? `${entry.summary}${entry.stale ? " !" : ""}` : "?"}`;
}

function directUsageBadges(
	entries: ResolvedDirectUsageEntry[],
	activeOnly: boolean,
	activeFamilyOverride: string | undefined,
): { active: boolean; text: string }[] {
	return entries
		.map((entry) => ({
			entry,
			active:
				entry.active ||
				(activeFamilyOverride !== undefined &&
					entry.family === activeFamilyOverride),
		}))
		.filter(({ active }) => !activeOnly || active)
		.sort((a, b) => compareProviderFamilies(a.entry.family, b.entry.family))
		.flatMap(({ entry, active }) => {
			const text = formatDirectEntry(entry, active);
			return text ? [{ active, text }] : [];
		});
}

function isLinkedDirectActive(
	entry: ResolvedProxyUsageEntry,
	activeFamilyOverride: string | undefined,
): boolean {
	if (!entry.linkedDirect) return false;
	return (
		entry.linkedDirect.active ||
		(activeFamilyOverride !== undefined &&
			entry.linkedDirect.families.includes(activeFamilyOverride))
	);
}

function renderProxyUsageBadges(
	entries: ResolvedProxyUsageEntry[],
	options: {
		compact: boolean;
		activeOnly: boolean;
		activeFamilyOverride?: string;
		activeProxy: boolean;
	},
	renderPart: (text: string, active: boolean) => string,
): string[] {
	if (entries.length === 0) return [];
	const valid = entries
		.map((entry) => ({
			entry,
			directActive: isLinkedDirectActive(entry, options.activeFamilyOverride),
		}))
		.filter(
			({ directActive }) =>
				!options.activeOnly || options.activeProxy || directActive,
		);
	const visible = options.compact ? valid.slice(0, 2) : valid;
	const scopes = visible.map(({ entry, directActive }) => {
		const proxyActive = options.activeProxy && !entry.account.disabled;
		if (entry.linkedDirect) {
			return `${renderPart(OPENAI_LOGO, directActive)} ${renderPart(CODEX_PROXY_LOGO, proxyActive)} ${renderPart(entry.account.summary, directActive || proxyActive)}`;
		}
		return renderPart(
			`${CODEX_PROXY_LOGO} ${entry.account.summary}`,
			proxyActive,
		);
	});
	if (scopes.length === 0) return [];
	if (options.compact && valid.length > visible.length) {
		scopes.push(renderPart(`+${valid.length - visible.length}`, false));
	}
	return [
		`${scopes.join(renderPart(PROVIDER_BADGE_SEPARATOR, false))}${valid.some(({ entry }) => entry.account.stale) ? renderPart(" !", false) : ""}`,
	];
}

function renderUsageLine(
	snapshot: ProviderUsageRenderSnapshot,
	options: {
		activeOnly: boolean;
		activeFamilyOverride?: string;
		compact: boolean;
		activeProxy: boolean;
	},
	renderPart: (text: string, active: boolean) => string,
): string | undefined {
	const directBadges = directUsageBadges(
		snapshot.directEntries,
		options.activeOnly,
		options.activeFamilyOverride,
	).map(({ active, text }) => renderPart(text, active));
	const proxyBadges = renderProxyUsageBadges(
		snapshot.proxyEntries,
		options,
		renderPart,
	);
	const parts = [...directBadges, ...proxyBadges];
	return parts.length > 0
		? parts.join(renderPart(PROVIDER_BADGE_SEPARATOR, false))
		: undefined;
}

export function renderProviderUsageLine(
	snapshot: ProviderUsageRenderSnapshot,
	options: ProviderUsageRenderOptions,
): string | undefined {
	const renderActive =
		options.renderActive ?? ((text: string) => options.theme.fg("dim", text));
	return renderUsageLine(
		snapshot,
		{
			activeOnly: options.activeOnly,
			activeFamilyOverride: options.activeFamilyOverride,
			compact: false,
			activeProxy: options.activeProxy ?? false,
		},
		(text, active) =>
			active ? renderActive(text) : options.theme.fg("dim", text),
	);
}

export function buildProviderUsageCliSnapshot(
	snapshot: ProviderUsageRenderSnapshot,
): ProviderUsageCliSnapshot {
	const nonCopilotEntries = snapshot.directEntries.filter(
		(entry) => entry.providerId !== "github-copilot",
	);
	return {
		text:
			renderUsageLine(
				snapshot,
				{
					activeOnly: false,
					compact: true,
					activeProxy: false,
				},
				(text) => text,
			) ?? "",
		directText: directUsageBadges(nonCopilotEntries, false, undefined)
			.map(({ text }) => text)
			.join(PROVIDER_BADGE_SEPARATOR),
		copilot: snapshot.copilot,
		proxyAccounts: snapshot.proxyEntries.map((entry) => entry.account),
	};
}
