import { expectJson, HttpError, send } from "../http";
import { finite, isRecord, timestamp } from "../store";
import type { ProviderData } from "../types";
import type { Availability, Provider, ProviderContext } from "./types";

function llmHubAvailability(ctx: ProviderContext): Availability {
	const name = ctx.settings.apiKeyEnv ?? "";
	const key = name ? ctx.env[name]?.trim() : undefined;
	if (!key) {
		return {
			ready: false,
			reason: "API key missing",
			fix: `Add ${name || "an API key"} to mise secrets`,
		};
	}
	if (!ctx.settings.baseUrl) {
		const missing = "Set base_url in ai-usage config";
		return { ready: false, reason: missing, fix: missing };
	}
	return {
		ready: true,
		fingerprint: new Bun.CryptoHasher("sha256")
			.update(`${key}\0${ctx.settings.baseUrl}`)
			.digest("hex")
			.slice(0, 16),
	};
}

function apiKey(ctx: ProviderContext): string {
	const key = ctx.settings.apiKeyEnv
		? ctx.env[ctx.settings.apiKeyEnv]?.trim()
		: undefined;
	if (!key) throw new Error("API key missing");
	return key;
}

type Budget = {
	scope: "key" | "member";
	spend: number;
	limit: number;
	resetAt?: number;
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
	source: "api-key",
	availability: llmHubAvailability,
	baseUrls: (settings) => (settings.baseUrl ? [settings.baseUrl] : []),
	async fetch(ctx) {
		const data = await fetchLiteLlm(ctx);
		return { accounts: [{ ...data, id: "key", observedAt: ctx.now }] };
	},
};

async function fetchLiteLlm(ctx: ProviderContext): Promise<ProviderData> {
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
}
