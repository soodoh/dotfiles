import { AuthError, expectJson, send } from "../http";
import { pollDeviceFlow } from "../oauth";
import { finite, isRecord, nonEmptyString } from "../store";
import type { CopilotQuota, ProviderData, TokenCredential } from "../types";
import type { LoginContext, Provider } from "./types";
import { presentDeviceCode, signedIn } from "./types";

// The VS Code Copilot client used by Pi; GitHub OAuth tokens do not rotate.
const CLIENT_ID = atob("SXYxLmI1MDdhMDhjODdlY2ZlOTg=");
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
	const reportedUsed = percent(
		premium.percent_used ?? premium.used_percent ?? premium.usedPercentage,
	);
	const reportedRemaining = percent(
		premium.percent_remaining ??
			premium.remaining_percent ??
			premium.remainingPercentage,
	);
	const percentUsed = unlimited
		? undefined
		: (reportedUsed ??
			(reportedRemaining !== undefined ? 100 - reportedRemaining : undefined));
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
		overageUsed: nonNegative(premium.overage_count ?? premium.overageCount),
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

function token(ctx: Parameters<Provider["fetch"]>[0]): string {
	const credential = ctx.credentials.get("copilot");
	if (credential?.type !== "token") throw new AuthError("Not signed in");
	return credential.token;
}

export const copilot: Provider = {
	id: "copilot",
	name: "Copilot",
	icon: "\uF09B",
	auth: "login",
	availability: (ctx) => signedIn(ctx, "copilot"),
	// Optional local gateway (copilot-api) that bills harness requests here.
	baseUrls: (settings) => (settings.baseUrl ? [settings.baseUrl] : []),
	async fetch(ctx) {
		const response = await send(
			ctx.fetch,
			"https://api.github.com/copilot_internal/user",
			{
				headers: {
					Authorization: `token ${token(ctx)}`,
					Accept: "application/json",
					"Editor-Version": "vscode/1.107.0",
					"Editor-Plugin-Version": "copilot-chat/0.35.0",
					"User-Agent": USER_AGENT,
					"X-GitHub-Api-Version": "2025-04-01",
				},
			},
		);
		const data = parseCopilotUsage(await expectJson(response));
		const credential = ctx.credentials.get("copilot");
		return { ...data, account: data.account ?? credential?.account };
	},
	async login(ctx: LoginContext): Promise<TokenCredential> {
		const form = (body: Record<string, string>) => ({
			method: "POST",
			headers: {
				Accept: "application/json",
				"Content-Type": "application/x-www-form-urlencoded",
				"User-Agent": USER_AGENT,
			},
			body: new URLSearchParams(body),
		});
		const device = await expectJson(
			await send(
				ctx.fetch,
				"https://github.com/login/device/code",
				form({ client_id: CLIENT_ID, scope: "read:user" }),
			),
		);
		if (!isRecord(device)) throw new Error("Invalid device code response");
		const deviceCode = nonEmptyString(device.device_code);
		const userCode = nonEmptyString(device.user_code);
		const verification = nonEmptyString(device.verification_uri);
		if (
			!deviceCode ||
			!userCode ||
			!verification?.startsWith("https://github.com/")
		) {
			throw new Error("Invalid device code response");
		}
		presentDeviceCode(
			ctx,
			"GitHub Copilot",
			userCode,
			verification,
			finite(device.expires_in) ?? 900,
		);
		const access = await pollDeviceFlow<string>({
			intervalSeconds: finite(device.interval),
			expiresInSeconds: finite(device.expires_in) ?? 900,
			poll: async () => {
				const json = await expectJson(
					await send(
						ctx.fetch,
						"https://github.com/login/oauth/access_token",
						form({
							client_id: CLIENT_ID,
							device_code: deviceCode,
							grant_type: "urn:ietf:params:oauth:grant-type:device_code",
						}),
					),
				);
				if (!isRecord(json))
					return { status: "failed", message: "Invalid response" };
				const accessToken = nonEmptyString(json.access_token);
				if (accessToken) return { status: "complete", value: accessToken };
				if (json.error === "authorization_pending")
					return { status: "pending" };
				if (json.error === "slow_down") {
					return {
						status: "slow_down",
						intervalSeconds: finite(json.interval),
					};
				}
				return {
					status: "failed",
					message: `GitHub sign-in failed: ${String(json.error)}`,
				};
			},
		});
		let account: string | undefined;
		try {
			const user = await expectJson(
				await send(ctx.fetch, "https://api.github.com/user", {
					headers: {
						Authorization: `token ${access}`,
						Accept: "application/json",
						"User-Agent": USER_AGENT,
					},
				}),
			);
			account = isRecord(user) ? nonEmptyString(user.login) : undefined;
		} catch {
			// The login label is optional.
		}
		return { type: "token", token: access, account };
	},
};
