import { AuthError, expectJson } from "../http";
import { finite, isRecord, nonEmptyString } from "../store";
import type { Balance } from "../types";
import {
	type AccountRef,
	cliproxy,
	cliproxyAvailability,
	type Provider,
	type ProviderContext,
	readAccounts,
} from "./types";

const OPENROUTER_HOST = "openrouter.ai";

/**
 * OpenRouter keys configured in CLIProxyAPI as an OpenAI-compatible provider
 * (the v0 list, or a v8 `api-keys` layout that carries auth indexes). Each
 * key's auth index lets `api-call` substitute the key server-side.
 */
export function openRouterKeys(config: unknown): AccountRef[] {
	const root = isRecord(config) ? config : {};
	const apiKeys = isRecord(root["api-keys"]) ? root["api-keys"] : {};
	const groups = [
		apiKeys["openai-compatibility"],
		root["openai-compatibility"],
	].flatMap((value) => (Array.isArray(value) ? value : []));
	const refs: AccountRef[] = [];
	for (const group of groups) {
		// CLIProxyAPI skips disabled openai-compatibility groups when registering auths.
		if (!isRecord(group) || group.disabled === true) continue;
		let host: string | undefined;
		try {
			host = new URL(String(group["base-url"] ?? "")).hostname;
		} catch {
			continue;
		}
		if (host !== OPENROUTER_HOST && !host.endsWith(`.${OPENROUTER_HOST}`))
			continue;
		const keys = [group.keys, group["api-key-entries"]].flatMap((value) =>
			Array.isArray(value) ? value : [],
		);
		const name = nonEmptyString(group.name) ?? "OpenRouter";
		for (const [index, key] of keys.entries()) {
			const id = isRecord(key) ? nonEmptyString(key["auth-index"]) : undefined;
			if (!id || !/^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/.test(id)) continue;
			if (refs.some((ref) => ref.id === id)) continue;
			refs.push({
				id,
				label: keys.length > 1 ? `${name} #${index + 1}` : name,
			});
		}
	}
	return refs;
}

async function openRouterJson(
	ctx: ProviderContext,
	authIndex: string,
	path: "key" | "credits",
): Promise<unknown> {
	return expectJson(
		await cliproxy(ctx).call(authIndex, {
			method: "GET",
			url: `https://openrouter.ai/api/v1/${path}`,
			header: { Authorization: "Bearer $TOKEN$", Accept: "application/json" },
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
	source: "cliproxyapi",
	availability: cliproxyAvailability,
	baseUrls: () => ["https://openrouter.ai/api"],
	async fetch(ctx) {
		const keys = openRouterKeys(await cliproxy(ctx).openaiCompatibility());
		return readAccounts(ctx, keys, async (key) => {
			// A key without its own limit reports no remaining amount; fall back to account credits.
			let balance = parseOpenRouterKey(
				await openRouterJson(ctx, key.id, "key"),
			);
			if (!balance) {
				try {
					balance = parseOpenRouterCredits(
						await openRouterJson(ctx, key.id, "credits"),
					);
				} catch (error) {
					// Only management-capable keys can read account credits.
					if (!(error instanceof AuthError)) throw error;
				}
			}
			return { windows: [], balance };
		});
	},
};
