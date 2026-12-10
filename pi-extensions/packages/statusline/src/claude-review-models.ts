import { claudeSettingsLayers } from "./claude-context";
import {
	readUsageSnapshot,
	type UsageSnapshotView,
	usageForClaudeCode,
	usageSnapshotPath,
} from "./usage-snapshot";

/**
 * The models a Claude Code session can route review-and-fix subagents to, with
 * cached quota exclusions: Claude Code's counterpart of Pi's
 * `review_loop_models`. It lists what the session's model picker offers and
 * never refreshes quota or launches a model.
 */

const USAGE_CUTOFF = 95;
const ALIASES = ["fable", "opus", "sonnet", "haiku"];
const GATEWAY_PAGE_LIMIT = 20;

type Env = Record<string, string | undefined>;

export type ReviewModel = {
	id: string;
	label?: string;
	description?: string;
	family: string;
	/** The ai-usage provider that bills it, when the snapshot knows. */
	billedBy?: string;
	usedPercent?: number;
};

export type ReviewModels = {
	/** Where the list came from, in the order Claude Code's picker uses. */
	source: "picker" | "gateway" | "aliases";
	eligible: ReviewModel[];
	blockedProviders: Record<string, number>;
};

type Candidate = Pick<ReviewModel, "id" | "label" | "description">;

export type Sources = {
	/** The session's settings files, highest precedence first. */
	settingsLayers(): (() => unknown)[];
	fetchJson(url: string, headers: Record<string, string>): Promise<unknown>;
	snapshot(): UsageSnapshotView | undefined;
};

/** Model family by id, so a review can pair reviewers across families. */
export function modelFamily(id: string): string {
	const name = id.toLowerCase().split("/").pop() ?? "";
	if (ALIASES.includes(name) || name.startsWith("claude")) return "claude";
	if (/^(gpt|o\d|codex)/.test(name)) return "openai";
	if (/^(gemini|gemma)/.test(name)) return "google";
	if (/^(mistral|magistral|devstral|codestral)/.test(name)) return "mistral";
	if (name.startsWith("nvidia") || name.includes("nemotron")) return "nvidia";
	return "unknown";
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The curated picker. Like Claude Code, the highest-precedence settings file
 * that sets `modelPicker` (a launcher's `--settings` included) supplies the
 * whole lineup. Undefined when none does, or when that lineup lists no rows
 * and keeps the built-in ones (and gateway discovery).
 */
function pickerModels(sources: Sources): Candidate[] | undefined {
	for (const layer of sources.settingsLayers()) {
		const settings = layer();
		const picker = isRecord(settings) ? settings.modelPicker : undefined;
		if (!isRecord(picker)) continue;
		const options = Array.isArray(picker.options) ? picker.options : [];
		const models = options.flatMap((option): Candidate[] =>
			isRecord(option) && typeof option.model === "string"
				? [
						{
							id: option.model,
							label:
								typeof option.label === "string" ? option.label : undefined,
							description:
								typeof option.description === "string"
									? option.description
									: undefined,
						},
					]
				: [],
		);
		const builtIns = picker.replaceBuiltInOptions === true ? [] : ALIASES;
		if (!models.length && builtIns.length) return undefined;
		return [
			...models,
			...builtIns
				.filter((alias) => !models.some((model) => model.id === alias))
				.map((id) => ({ id })),
		];
	}
	return undefined;
}

/** What the gateway serves, as Claude Code's gateway model discovery lists it. */
async function gatewayModels(
	env: Env,
	sources: Sources,
): Promise<Candidate[] | undefined> {
	const base = env.ANTHROPIC_BASE_URL?.trim().replace(/\/+$/, "");
	if (
		!base ||
		!/^(1|true)$/i.test(env.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY ?? "")
	)
		return undefined;
	const headers: Record<string, string> = { "anthropic-version": "2023-06-01" };
	if (env.ANTHROPIC_AUTH_TOKEN)
		headers.authorization = `Bearer ${env.ANTHROPIC_AUTH_TOKEN}`;
	if (env.ANTHROPIC_API_KEY) headers["x-api-key"] = env.ANTHROPIC_API_KEY;
	const models: Candidate[] = [];
	let after: string | undefined;
	for (let page = 0; page < GATEWAY_PAGE_LIMIT; page++) {
		const query = new URLSearchParams({ limit: "1000" });
		if (after) query.set("after_id", after);
		const body = await sources.fetchJson(`${base}/v1/models?${query}`, headers);
		const data = isRecord(body) && Array.isArray(body.data) ? body.data : [];
		for (const item of data) {
			if (!isRecord(item) || typeof item.id !== "string") continue;
			const label =
				typeof item.display_name === "string" && item.display_name !== item.id
					? item.display_name
					: undefined;
			models.push({ id: item.id, label });
		}
		if (!isRecord(body) || body.has_more !== true) break;
		after = typeof body.last_id === "string" ? body.last_id : undefined;
		if (!after) break;
	}
	return models;
}

export async function listReviewModels(
	env: Env,
	sources: Sources,
): Promise<ReviewModels> {
	const picker = pickerModels(sources);
	const gateway = picker ? undefined : await gatewayModels(env, sources);
	const source = picker ? "picker" : gateway ? "gateway" : "aliases";
	const candidates = picker ?? gateway ?? ALIASES.map((id) => ({ id }));

	// Recorded usage only: each model is gated by the account that bills it, so
	// one proxy can mix blocked and eligible models. Untracked providers and
	// missing values never block.
	const snapshot = sources.snapshot();
	const blockedProviders: Record<string, number> = {};
	const eligible: ReviewModel[] = [];
	for (const candidate of candidates) {
		const view = usageForClaudeCode(snapshot, env, candidate.id);
		const model: ReviewModel = {
			...candidate,
			family: modelFamily(candidate.id),
			billedBy: view?.id,
			usedPercent: view?.usedPercent,
		};
		if (view?.usedPercent !== undefined && view.usedPercent >= USAGE_CUTOFF) {
			blockedProviders[view.id] = view.usedPercent;
			continue;
		}
		eligible.push(model);
	}
	return { source, eligible, blockedProviders };
}

if (import.meta.main) {
	const env = process.env;
	const result = await listReviewModels(env, {
		settingsLayers: () => claudeSettingsLayers(process.cwd(), env),
		fetchJson: async (url, headers) => {
			const response = await fetch(url, {
				headers,
				signal: AbortSignal.timeout(10_000),
			});
			if (!response.ok)
				throw new Error(`model discovery failed: HTTP ${response.status}`);
			return response.json();
		},
		snapshot: () => readUsageSnapshot(usageSnapshotPath(env)),
	});
	console.log(JSON.stringify(result));
}
