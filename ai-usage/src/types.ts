export const PROVIDER_IDS = [
	"copilot",
	"openai",
	"anthropic",
	"openrouter",
	"llm-hub",
	"antigravity",
] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

export function isProviderId(value: unknown): value is ProviderId {
	return (
		typeof value === "string" &&
		(PROVIDER_IDS as readonly string[]).includes(value)
	);
}

export type WindowKind = "session" | "weekly" | "monthly" | "other";

/** One reported quota window. Percentages are as reported; never inferred from plans. */
export type UsageWindow = {
	id: string;
	label: string;
	kind: WindowKind;
	usedPercent: number;
	resetAt?: number;
	/** Model-scoped windows appear in the popover only, never in compact text. */
	scoped?: boolean;
	/**
	 * Separate quota pool this window belongs to, when the account has several;
	 * each pool gets its own bar entry, scoped or not.
	 */
	pool?: string;
	/** Show time until reset beside the number (long billing periods and budgets). */
	countdown?: boolean;
};

export type ResetItem = {
	id: string;
	count: number;
	kind?: string;
	expiresAt?: number;
	usable: boolean;
};

export type Balance = {
	kind: "left" | "spent";
	usd: number;
	limitUsd?: number;
	/** Spend counted against `limitUsd` this period. */
	spentUsd?: number;
	purchasedUsd?: number;
	resetAt?: number;
	/** Shared team pool, shown for context only. */
	teamSpentUsd?: number;
	teamLimitUsd?: number;
};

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

/** Normalized, credential-free usage of one account. */
export type ProviderData = {
	plan?: string;
	account?: string;
	windows: UsageWindow[];
	balance?: Balance;
	credits?: number | "unlimited";
	resets?: {
		items: ResetItem[];
		observedAt: number;
		attemptedAt?: number;
		lookupFailed?: boolean;
	};
	copilot?: CopilotQuota;
	/** Extra popover rows a provider reports beyond its windows and balance. */
	details?: { title: string; value: string }[];
	/**
	 * The numbers are shown but may be incomplete (for example, a local log
	 * format changed). Notifies once per distinct `id`.
	 */
	warning?: { id: string; message: string };
};

/** One upstream account, e.g. a CLIProxyAPI credential or an API key. */
export type AccountData = ProviderData & {
	/** CLIProxyAPI auth index (stable, not a secret), or "key" for API keys. */
	id: string;
	/** When its numbers were observed; kept from earlier refreshes on failure. */
	observedAt?: number;
	/** Disabled in CLIProxyAPI: out of routing, usage still read and shown dimmed. */
	disabled?: boolean;
	/** CLIProxyAPI must sign this account in again; numbers are last observed. */
	signIn?: boolean;
	/** Unavailable or quota-blocked in CLIProxyAPI: temporarily out of routing. */
	unavailable?: boolean;
	/** This account's lookup failed; numbers are last observed. */
	problem?: string;
};

export type ProviderResult = {
	accounts: AccountData[];
	/** Provider-private data carried to its next refresh; never rendered. */
	cache?: unknown;
};

export type AuthProblem = {
	reason: string;
	since: number;
	/** Key-based access retries by itself once the configured key changes. */
	fingerprint?: string;
	notified?: boolean;
};

export type ProviderState = {
	data?: ProviderResult;
	fetchedAt?: number;
	lastAttemptAt?: number;
	failures?: number;
	retryAt?: number;
	lastError?: string;
	auth?: AuthProblem;
	/** Resets already reported as about to expire. */
	expiringResets?: string[];
};

/** CLIProxyAPI model ids → the provider whose account serves them. */
export type Routes = { fetchedAt: number; models: Record<string, ProviderId> };

export type UsageState = {
	version: 1;
	providers: Partial<Record<ProviderId, ProviderState>>;
	routes?: Routes;
};
