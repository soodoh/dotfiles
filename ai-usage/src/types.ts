export const PROVIDER_IDS = [
	"copilot",
	"openai",
	"anthropic",
	"openrouter",
	"llm-hub",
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
	windowSeconds?: number;
	/** Model-scoped windows appear in the popover only, never in compact text. */
	scoped?: boolean;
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

/** Normalized, credential-free provider observation persisted between refreshes. */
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
};

export type AuthProblem = {
	reason: string;
	since: number;
	/** API-key providers retry by themselves once the configured key changes. */
	fingerprint?: string;
	notified?: boolean;
};

export type ProviderState = {
	data?: ProviderData;
	fetchedAt?: number;
	lastAttemptAt?: number;
	failures?: number;
	retryAt?: number;
	lastError?: string;
	auth?: AuthProblem;
};

export type UsageState = {
	version: 1;
	providers: Partial<Record<ProviderId, ProviderState>>;
};

export type OAuthCredential = {
	type: "oauth";
	access: string;
	refresh: string;
	expires: number;
	accountId?: string;
	account?: string;
	organizationId?: string;
	plan?: string;
	scopes?: string;
};

export type TokenCredential = {
	type: "token";
	token: string;
	account?: string;
};

export type Credential = OAuthCredential | TokenCredential;
export type Credentials = Partial<Record<ProviderId, Credential>>;
