import { AuthError, expectJson, HttpError, send } from "../http";
import { finite, isRecord, timestamp } from "../store";
import type { Balance, ProviderData } from "../types";
import {
	apiKey,
	apiKeyAvailability,
	type Provider,
	type ProviderContext,
} from "./types";

async function getJson(ctx: ProviderContext, url: string): Promise<unknown> {
	return expectJson(
		await send(ctx.fetch, url, {
			headers: {
				Authorization: `Bearer ${apiKey(ctx)}`,
				Accept: "application/json",
			},
		}),
		{ authStatuses: [401, 403], authReason: "API key rejected" },
	);
}

export function parseOpenRouterKey(body: unknown): Balance | undefined {
	const data = isRecord(body) && isRecord(body.data) ? body.data : undefined;
	if (!data) return undefined;
	const remaining = finite(data.limit_remaining);
	const limit = finite(data.limit);
	if (remaining !== undefined)
		return { kind: "left", usd: remaining, limitUsd: limit };
	const usage = finite(data.usage);
	return limit !== undefined && usage !== undefined
		? { kind: "left", usd: limit - usage, limitUsd: limit }
		: undefined;
}

export function parseOpenRouterCredits(body: unknown): Balance | undefined {
	const data = isRecord(body) && isRecord(body.data) ? body.data : undefined;
	const total = finite(data?.total_credits);
	const used = finite(data?.total_usage);
	return total !== undefined && used !== undefined
		? { kind: "left", usd: total - used, purchasedUsd: total }
		: undefined;
}

export const openrouter: Provider = {
	id: "openrouter",
	name: "OpenRouter",
	icon: "\u{F0469}",
	auth: "api-key",
	availability: (ctx) => apiKeyAvailability(ctx),
	baseUrls: () => ["https://openrouter.ai/api"],
	async fetch(ctx) {
		// A key without its own limit reports no remaining amount; fall back to account credits.
		let balance = parseOpenRouterKey(
			await getJson(ctx, "https://openrouter.ai/api/v1/key"),
		);
		if (!balance) {
			try {
				balance = parseOpenRouterCredits(
					await getJson(ctx, "https://openrouter.ai/api/v1/credits"),
				);
			} catch (error) {
				// Only management-capable keys can read account credits.
				if (!(error instanceof AuthError)) throw error;
			}
		}
		return { windows: [], balance };
	},
};

const DURATION_UNITS: Record<string, number> = {
	s: 1,
	m: 60,
	h: 3600,
	d: 86400,
	w: 7 * 86400,
	mo: 30 * 86400,
};

/** LiteLLM budget durations such as "30d", "1mo", or "24h". */
export function liteLlmDuration(value: unknown): number | undefined {
	const match =
		typeof value === "string"
			? value.trim().match(/^(\d+)(mo|[smhdw])$/)
			: null;
	return match?.[1] && match[2]
		? Number(match[1]) * (DURATION_UNITS[match[2]] ?? 0)
		: undefined;
}

type Budget = {
	scope: "key" | "member";
	spend: number;
	limit: number;
	resetAt?: number;
	seconds?: number;
};

/**
 * The budget that applies to the key: its own, else the user's team-member
 * budget (what LiteLLM enforces on team keys by default), else none.
 */
export function parseLiteLlmUsage(
	keyBody: unknown,
	teamBody?: unknown,
): ProviderData {
	const info = isRecord(keyBody) && isRecord(keyBody.info) ? keyBody.info : {};
	const keySpend = finite(info.spend) ?? 0;
	const keyLimit = finite(info.max_budget);
	const team = isRecord(teamBody) ? teamBody : {};
	const teamInfo = isRecord(team.team_info) ? team.team_info : {};
	const membership = (
		Array.isArray(team.team_memberships) ? team.team_memberships : []
	).find(
		(entry): entry is Record<string, unknown> =>
			isRecord(entry) &&
			entry.user_id !== undefined &&
			entry.user_id === info.user_id,
	);
	// Only a matched membership reports your spend; without it a member budget
	// would show a confident 0%.
	const memberSpend = finite(membership?.spend);
	const memberTable =
		memberSpend === undefined
			? undefined
			: isRecord(membership?.litellm_budget_table)
				? membership.litellm_budget_table
				: isRecord(teamInfo.team_member_budget_table)
					? teamInfo.team_member_budget_table
					: undefined;
	const memberLimit = finite(memberTable?.max_budget);
	let budget: Budget | undefined;
	if (keyLimit !== undefined && keyLimit > 0) {
		budget = {
			scope: "key",
			spend: keySpend,
			limit: keyLimit,
			resetAt: timestamp(info.budget_reset_at),
			seconds: liteLlmDuration(info.budget_duration),
		};
	} else if (
		memberSpend !== undefined &&
		memberLimit !== undefined &&
		memberLimit > 0
	) {
		budget = {
			scope: "member",
			spend: memberSpend,
			limit: memberLimit,
			resetAt: timestamp(memberTable?.budget_reset_at),
			seconds: liteLlmDuration(memberTable?.budget_duration),
		};
	}
	const teamLimit = finite(teamInfo.max_budget);
	const pool =
		teamLimit !== undefined && teamLimit > 0
			? { teamSpentUsd: finite(teamInfo.spend) ?? 0, teamLimitUsd: teamLimit }
			: {};
	if (!budget) {
		return {
			windows: [],
			balance: {
				kind: "spent",
				usd: keySpend,
				resetAt: timestamp(info.budget_reset_at),
				...pool,
			},
		};
	}
	return {
		windows: [
			{
				id: "budget",
				label: budget.scope === "member" ? "Your budget" : "Key budget",
				kind: "other",
				usedPercent: Math.max(
					0,
					Math.min(100, (budget.spend / budget.limit) * 100),
				),
				resetAt: budget.resetAt,
				windowSeconds: budget.seconds,
				countdown: true,
			},
		],
		balance: {
			kind: "left",
			usd: Math.max(0, budget.limit - budget.spend),
			limitUsd: budget.limit,
			spentUsd: budget.spend,
			resetAt: budget.resetAt,
			...pool,
		},
	};
}

/** LiteLLM answers an exceeded budget with an error body that still carries the spend. */
export function parseLiteLlmBudgetExceeded(
	body: unknown,
): ProviderData | undefined {
	const error = isRecord(body) && isRecord(body.error) ? body.error : undefined;
	if (error?.type !== "budget_exceeded" || typeof error.message !== "string") {
		return undefined;
	}
	const spend = finite(error.message.match(/Current cost:\s*([0-9.]+)/i)?.[1]);
	const limit = finite(error.message.match(/Max budget:\s*([0-9.]+)/i)?.[1]);
	if (spend === undefined) return undefined;
	if (limit === undefined || limit <= 0) {
		return { windows: [], balance: { kind: "spent", usd: spend } };
	}
	return {
		windows: [
			{ id: "budget", label: "Budget", kind: "other", usedPercent: 100 },
		],
		balance: { kind: "left", usd: 0, limitUsd: limit, spentUsd: spend },
	};
}

export const llmHub: Provider = {
	id: "llm-hub",
	name: "LLM Hub",
	icon: "\u{F01D7}",
	auth: "api-key",
	availability: (ctx) =>
		apiKeyAvailability(ctx, () =>
			ctx.settings.baseUrl ? undefined : "Set base_url in ai-usage config",
		),
	baseUrls: (settings) => (settings.baseUrl ? [settings.baseUrl] : []),
	async fetch(ctx) {
		const headers = {
			Authorization: `Bearer ${apiKey(ctx)}`,
			Accept: "application/json",
		};
		const response = await send(ctx.fetch, `${ctx.settings.baseUrl}/key/info`, {
			headers,
		});
		if (response.status === 400) {
			const exceeded = parseLiteLlmBudgetExceeded(
				await response.json().catch(() => undefined),
			);
			if (exceeded) return exceeded;
			throw new HttpError(400);
		}
		const key = await expectJson(response, {
			authStatuses: [401, 403],
			authReason: "API key rejected",
		});
		const info = isRecord(key) && isRecord(key.info) ? key.info : {};
		let team: unknown;
		if (typeof info.team_id === "string" && info.team_id) {
			try {
				team = await expectJson(
					await send(
						ctx.fetch,
						`${ctx.settings.baseUrl}/team/info?team_id=${encodeURIComponent(info.team_id)}`,
						{ headers },
					),
				);
			} catch {
				// Team details are optional; deployments may deny team reads to keys.
			}
		}
		return parseLiteLlmUsage(key, team);
	},
};
