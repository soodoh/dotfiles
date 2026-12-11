import type { CliproxyCredential } from "../cliproxy";
import { AuthError, expectJson } from "../http";
import { finite, isRecord, nonEmptyString } from "../store";
import type { CopilotQuota, ProviderData } from "../types";
import {
	cliproxy,
	cliproxyAvailability,
	credentialsOf,
	type Provider,
	type ProviderContext,
	readAccounts,
} from "./types";

const USER_AGENT = "GitHubCopilotChat/0.35.0";

const PLANS: Record<string, string> = {
	free: "Free",
	individual: "Pro",
	pro: "Pro",
	individual_pro: "Pro+",
	pro_plus: "Pro+",
	"pro+": "Pro+",
	business: "Business",
	enterprise: "Enterprise",
	student: "Student",
	max: "Max",
};

function nonNegative(value: unknown): number | undefined {
	const parsed = finite(value);
	return parsed !== undefined && parsed >= 0 ? parsed : undefined;
}

function percent(value: unknown): number | undefined {
	const parsed = nonNegative(value);
	return parsed !== undefined && parsed <= 100 ? parsed : undefined;
}

function bool(value: unknown): boolean | undefined {
	return typeof value === "boolean" ? value : undefined;
}

function utcDate(value: unknown): number | undefined {
	if (typeof value !== "string") return undefined;
	// Date-only resets mean midnight UTC; never interpret a zone-less time locally.
	if (!/^\d{4}-\d{2}-\d{2}(?:T.*(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)) {
		return undefined;
	}
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/** Parse copilot_internal/user in either casing; counts come from the entitlement, never plan tables. */
export function parseCopilotUsage(value: unknown): ProviderData {
	const root = isRecord(value) ? value : {};
	const plan = nonEmptyString(root.copilot_plan ?? root.copilotPlan);
	const snapshots = root.quota_snapshots ?? root.quotaSnapshots;
	const premium = isRecord(snapshots)
		? (snapshots.premium_interactions ?? snapshots.premiumInteractions)
		: undefined;
	const data: ProviderData = {
		plan: plan ? (PLANS[plan.toLowerCase()] ?? undefined) : undefined,
		account: nonEmptyString(root.login),
		windows: [],
	};
	if (!isRecord(premium)) return data;
	const billing =
		bool(premium.token_based_billing ?? premium.tokenBasedBilling) ??
		bool(root.token_based_billing ?? root.tokenBasedBilling);
	const unlimited =
		bool(premium.unlimited) ??
		(Number(premium.entitlement) === -1 ? true : undefined);
	const allowance = unlimited ? undefined : nonNegative(premium.entitlement);
	// quota_remaining shares the entitlement's basis and is more precise than remaining.
	const remaining = unlimited
		? undefined
		: nonNegative(
				premium.quota_remaining ?? premium.quotaRemaining ?? premium.remaining,
			);
	// Paid overage can take use past the allowance, so % used is not capped.
	const reportedUsed = nonNegative(
		premium.percent_used ?? premium.used_percent ?? premium.usedPercentage,
	);
	const reportedRemaining = percent(
		premium.percent_remaining ??
			premium.remaining_percent ??
			premium.remainingPercentage,
	);
	const overageUsed = nonNegative(
		premium.overage_count ?? premium.overageCount,
	);
	const reportedPercent =
		reportedUsed ??
		(reportedRemaining !== undefined ? 100 - reportedRemaining : undefined);
	// The remaining count stops at zero; overage beyond it is counted separately.
	const percentUsed = unlimited
		? undefined
		: allowance && overageUsed
			? Math.max(reportedPercent ?? 100, 100 + (overageUsed / allowance) * 100)
			: reportedPercent;
	const seconds = nonNegative(premium.quota_reset_at ?? premium.quotaResetAt);
	const resetAt = seconds
		? seconds * 1000
		: (utcDate(root.quota_reset_date_utc ?? root.quotaResetDateUtc) ??
			utcDate(root.quota_reset_date ?? root.quotaResetDate));
	const quota: CopilotQuota = {
		unit:
			billing === true ? "credits" : billing === false ? "requests" : "unknown",
		unlimited,
		allowance,
		remaining,
		used:
			allowance !== undefined &&
			remaining !== undefined &&
			remaining <= allowance
				? allowance - remaining
				: undefined,
		percentUsed,
		// credits_used is an aggregate with no denominator.
		creditsUsed: nonNegative(premium.credits_used ?? premium.creditsUsed),
		overagePermitted: bool(
			premium.overage_permitted ?? premium.overagePermitted,
		),
		overageUsed,
		resetAt,
	};
	data.copilot = quota;
	if (percentUsed !== undefined) {
		data.windows.push({
			id: "monthly",
			label: "Monthly",
			kind: "monthly",
			usedPercent: percentUsed,
			resetAt,
		});
	}
	return data;
}

const GITHUB_TOKEN = /^[A-Za-z0-9._~-]{20,255}$/;

/**
 * CLIProxyAPI's `$TOKEN$` is the short-lived Copilot API token, which GitHub's
 * quota endpoint rejects. Like CLIProxyAPI's own dashboard, read the GitHub
 * token from the credential file and pass it explicitly; it stays in memory.
 */
async function githubToken(
	ctx: ProviderContext,
	credential: CliproxyCredential,
): Promise<string> {
	const file = await cliproxy(ctx).download(credential.name);
	const token = isRecord(file) ? nonEmptyString(file.refresh_token) : undefined;
	if (!token || !GITHUB_TOKEN.test(token))
		throw new AuthError("No GitHub token in the CLIProxyAPI credential");
	return token;
}

export const copilot: Provider = {
	id: "copilot",
	name: "Copilot",
	icon: "\uF09B",
	source: "cliproxyapi",
	availability: cliproxyAvailability,
	async fetch(ctx) {
		const credentials = await credentialsOf(ctx, ["copilot", "github-copilot"]);
		return readAccounts(
			ctx,
			credentials.map((credential) => ({
				...credential,
				id: credential.authIndex,
			})),
			async (credential) =>
				parseCopilotUsage(
					await expectJson(
						await cliproxy(ctx).call(credential.authIndex, {
							method: "GET",
							url: "https://api.github.com/copilot_internal/user",
							header: {
								Authorization: `Bearer ${await githubToken(ctx, credential)}`,
								Accept: "application/json",
								"Editor-Version": "vscode/1.107.0",
								"Editor-Plugin-Version": "copilot-chat/0.35.0",
								"User-Agent": USER_AGENT,
								"X-GitHub-Api-Version": "2025-04-01",
							},
						}),
					),
				),
		);
	},
};
