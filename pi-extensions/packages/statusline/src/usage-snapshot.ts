import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Read-only adapter for the ai-usage snapshot written by the single usage
 * service (driven by Sketchybar). Harnesses never fetch, sign in, or lock.
 */
export type UsageView = {
	id: string;
	name?: string;
	icon: string;
	/** ai-usage's auth status, or `untracked` for a provider without usage. */
	auth: string;
	brief: string;
	/** `brief` in parts; `dim` parts (weekly beside 5-hour) render faint. */
	briefParts?: { text: string; dim?: boolean }[];
	usedPercent?: number;
	baseUrls: string[];
};

/** Who a provider is, whether or not Sketchybar shows its usage. */
export type ProviderIdentity = {
	id: string;
	name?: string;
	icon: string;
	baseUrls: string[];
};

/** A proxy that serves several providers: who bills each requested model. */
export type UsageRoutes = {
	baseUrls: string[];
	models: Record<string, string>;
};

export type UsageSnapshotView = {
	generatedAt: number;
	/** Shown providers, with usage. */
	providers: UsageView[];
	/** Providers Sketchybar hides, with usage, for the sessions they bill. */
	hidden: UsageView[];
	/** Every provider a session may bill, shown or not. */
	identities: ProviderIdentity[];
	routes?: UsageRoutes;
};

/** Older snapshots mean the usage service is not running; show nothing. */
export const USAGE_SNAPSHOT_MAX_AGE_MS = 60 * 60_000;
export const MODEL_ICON = "\uEC19";

/** Pi provider ids → ai-usage provider ids (who bills the request). */
const PI_PROVIDERS: Record<string, string> = {
	openai: "openai",
	"openai-codex": "openai",
	anthropic: "anthropic",
	"github-copilot": "copilot",
	openrouter: "openrouter",
	"llm-hub": "llm-hub",
};

type Env = Record<string, string | undefined>;

export function usageSnapshotPath(env: Env = process.env): string {
	if (env.AI_USAGE_SNAPSHOT) return env.AI_USAGE_SNAPSHOT;
	return join(
		env.XDG_CACHE_HOME || join(env.HOME || homedir(), ".cache"),
		"ai-usage",
		"snapshot.json",
	);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseBriefParts(value: unknown): UsageView["briefParts"] {
	if (!Array.isArray(value)) return undefined;
	const parts = value.flatMap((part) =>
		isRecord(part) && typeof part.text === "string" && part.text
			? [{ text: part.text, dim: part.dim === true }]
			: [],
	);
	return parts.length ? parts : undefined;
}

function parseViews(value: unknown): UsageView[] {
	return (Array.isArray(value) ? value : []).flatMap((item): UsageView[] => {
		if (
			!isRecord(item) ||
			typeof item.id !== "string" ||
			typeof item.icon !== "string" ||
			typeof item.auth !== "string" ||
			typeof item.brief !== "string"
		) {
			return [];
		}
		return [
			{
				id: item.id,
				name: typeof item.name === "string" ? item.name : undefined,
				icon: item.icon,
				auth: item.auth,
				brief: item.brief,
				briefParts: parseBriefParts(item.briefParts),
				usedPercent:
					typeof item.usedPercent === "number" ? item.usedPercent : undefined,
				baseUrls: strings(item.baseUrls),
			},
		];
	});
}

export function parseUsageSnapshot(
	value: unknown,
	now = Date.now(),
): UsageSnapshotView | undefined {
	if (!isRecord(value) || value.schema !== 1) return undefined;
	const generatedAt = value.generatedAt;
	if (
		typeof generatedAt !== "number" ||
		now - generatedAt > USAGE_SNAPSHOT_MAX_AGE_MS
	) {
		return undefined;
	}
	const providers = parseViews(value.providers);
	const hidden = parseViews(value.hidden);
	const identities = (
		Array.isArray(value.identities) ? value.identities : []
	).flatMap((item): ProviderIdentity[] =>
		isRecord(item) &&
		typeof item.id === "string" &&
		typeof item.icon === "string"
			? [
					{
						id: item.id,
						name: typeof item.name === "string" ? item.name : undefined,
						icon: item.icon,
						baseUrls: strings(item.baseUrls),
					},
				]
			: [],
	);
	// Snapshots before `identities` only describe the shown providers.
	for (const view of [...providers, ...hidden]) {
		if (!identities.some((identity) => identity.id === view.id))
			identities.push({
				id: view.id,
				name: view.name,
				icon: view.icon,
				baseUrls: view.baseUrls,
			});
	}
	return {
		generatedAt,
		providers,
		hidden,
		identities,
		routes: parseRoutes(value.routes),
	};
}

function strings(value: unknown): string[] {
	return Array.isArray(value)
		? value.filter((item): item is string => typeof item === "string")
		: [];
}

function parseRoutes(value: unknown): UsageRoutes | undefined {
	if (!isRecord(value) || !Array.isArray(value.baseUrls)) return undefined;
	const models: Record<string, string> = {};
	if (isRecord(value.models)) {
		for (const [model, provider] of Object.entries(value.models)) {
			if (typeof provider === "string") models[model] = provider;
		}
	}
	return { baseUrls: strings(value.baseUrls), models };
}

export function readUsageSnapshot(
	path = usageSnapshotPath(),
	now = Date.now(),
): UsageSnapshotView | undefined {
	try {
		return parseUsageSnapshot(JSON.parse(readFileSync(path, "utf8")), now);
	} catch {
		return undefined;
	}
}

/** Cheap repeated reads: re-parse only when the file changes, stat at most once a second. */
export function createUsageSnapshotReader(path = usageSnapshotPath()) {
	let checkedAt = 0;
	let mtime = -1;
	let raw: unknown;
	return {
		/** Returns true when the snapshot file changed since the last check. */
		poll(now = Date.now()): boolean {
			if (now - checkedAt < 1000) return false;
			checkedAt = now;
			let next = -1;
			try {
				next = statSync(path).mtimeMs;
			} catch {
				// Missing snapshot: the usage service has not run.
			}
			if (next === mtime) return false;
			mtime = next;
			try {
				raw = next < 0 ? undefined : JSON.parse(readFileSync(path, "utf8"));
			} catch {
				raw = undefined;
			}
			return true;
		},
		get(now = Date.now()): UsageSnapshotView | undefined {
			this.poll(now);
			return parseUsageSnapshot(raw, now);
		},
	};
}

function host(url: string | undefined): string | undefined {
	if (!url) return undefined;
	try {
		return new URL(url).host.toLowerCase();
	} catch {
		return undefined;
	}
}

/**
 * Explicit provider prefixes CLIProxyAPI routes by namespace, used when an
 * upstream is disabled or temporarily absent from `/v1/models`.
 */
const PROXY_PREFIXES: Record<string, string> = {
	copilot: "copilot",
	"github-copilot": "copilot",
	openrouter: "openrouter",
};

/**
 * A harness pointed at the proxy is billed by the upstream that serves its
 * model id (e.g. `copilot/claude-opus-5.5` → Copilot, `claude-opus-5-5` →
 * the Claude subscription). Undefined when the endpoint is not the proxy;
 * null when it is, but the model is unknown.
 */
function routedProvider(
	snapshot: UsageSnapshotView,
	baseUrl: string | undefined,
	modelId: string | undefined,
): string | null | undefined {
	const routes = snapshot.routes;
	const target = host(baseUrl);
	if (
		!routes ||
		!target ||
		!routes.baseUrls.some((url) => host(url) === target)
	)
		return undefined;
	// Claude Code marks extended context as `model[1m]`.
	const id = modelId?.trim().replace(/\[[^\]]*\]$/, "");
	if (!id) return null;
	if (routes.models[id]) return routes.models[id];
	const slash = id.indexOf("/");
	if (slash > 0) {
		const prefix = PROXY_PREFIXES[id.slice(0, slash).toLowerCase()];
		if (prefix) return prefix;
	}
	return null;
}

/** The provider whose endpoint a harness points at (LLM Hub, OpenRouter). */
function endpointProvider(
	snapshot: UsageSnapshotView,
	baseUrl: string | undefined,
): string | undefined {
	const target = host(baseUrl);
	if (!target) return undefined;
	return snapshot.identities.find((identity) =>
		identity.baseUrls.some((url) => host(url) === target),
	)?.id;
}

/**
 * The billing provider's usage when ai-usage tracks it, shown in Sketchybar or
 * not; otherwise its icon alone, so every surface draws the same icon.
 */
function viewFor(
	snapshot: UsageSnapshotView,
	id: string | null | undefined,
): UsageView | undefined {
	if (!id) return undefined;
	const tracked = [...snapshot.providers, ...snapshot.hidden].find(
		(view) => view.id === id,
	);
	if (tracked) return tracked;
	const identity = snapshot.identities.find((item) => item.id === id);
	return identity
		? {
				id,
				name: identity.name,
				icon: identity.icon,
				auth: "untracked",
				brief: "",
				baseUrls: identity.baseUrls,
			}
		: undefined;
}

/** Match a harness endpoint to the provider that bills it. */
export function usageForBaseUrl(
	snapshot: UsageSnapshotView | undefined,
	baseUrl: string | undefined,
): UsageView | undefined {
	return snapshot && viewFor(snapshot, endpointProvider(snapshot, baseUrl));
}

export function usageForPiModel(
	snapshot: UsageSnapshotView | undefined,
	model: { provider?: string; id?: string; baseUrl?: string } | undefined,
	usingSubscription = true,
): UsageView | undefined {
	if (!snapshot || !model?.provider) return undefined;
	const routed = routedProvider(snapshot, model.baseUrl, model.id);
	if (routed !== undefined) return viewFor(snapshot, routed);
	const id = PI_PROVIDERS[model.provider];
	// An Anthropic/OpenAI API key bills per token, not the subscription.
	if ((id === "anthropic" || id === "openai") && !usingSubscription)
		return undefined;
	return (
		viewFor(snapshot, id) ??
		viewFor(snapshot, endpointProvider(snapshot, model.baseUrl))
	);
}

/** Claude Code bills one provider per process, chosen by its environment. */
export function usageForClaudeCode(
	snapshot: UsageSnapshotView | undefined,
	env: Env,
	modelId?: string,
): UsageView | undefined {
	if (!snapshot) return undefined;
	if (
		env.CLAUDE_CODE_USE_BEDROCK ||
		env.CLAUDE_CODE_USE_VERTEX ||
		env.CLAUDE_CODE_USE_FOUNDRY
	) {
		return undefined;
	}
	const baseUrl = env.ANTHROPIC_BASE_URL?.trim();
	if (!baseUrl) return viewFor(snapshot, "anthropic");
	return usageThroughEndpoint(snapshot, baseUrl, modelId);
}

/** agy signs in natively and bills the Antigravity provider. */
export function usageForAgy(
	snapshot: UsageSnapshotView | undefined,
): UsageView | undefined {
	return snapshot ? viewFor(snapshot, "antigravity") : undefined;
}

/** The proxy's upstream for this model, else the gateway the endpoint names. */
function usageThroughEndpoint(
	snapshot: UsageSnapshotView,
	baseUrl: string,
	modelId: string | undefined,
): UsageView | undefined {
	const routed = routedProvider(snapshot, baseUrl, modelId);
	return viewFor(
		snapshot,
		routed === undefined ? endpointProvider(snapshot, baseUrl) : routed,
	);
}

/**
 * The model's name as a statusline shows it: without the `Claude ` family
 * prefix, or a ` (Copilot)`-style suffix naming the provider its icon shows.
 */
export function modelLabel(name: string, view: UsageView | undefined): string {
	const label = name.replace(/^Claude /, "");
	if (!view?.name) return label;
	const tag = ` (${view.name})`;
	if (label.endsWith(tag)) return label.slice(0, -tag.length);
	// Claude Code can append another parenthetical (e.g. `(1M context)`) after a picker label.
	const index = label.indexOf(`${tag} (`);
	return index >= 0
		? label.slice(0, index) + label.slice(index + tag.length)
		: label;
}

/** Faint on, then off (SGR 22), leaving the surrounding color intact. */
const DIM = (text: string) => `\x1b[2m${text}\x1b[22m`;

/**
 * `<icon> <model> (<usage>)`, with secondary usage (Claude's weekly %) faint.
 * Without usable data (signed out, sign-in expired, or not yet fetched) only
 * the provider icon and model remain; Sketchybar carries the reason.
 */
export function formatModelUsage(
	model: string,
	view: UsageView | undefined,
): string {
	if (!view) return `${MODEL_ICON} ${model}`;
	const available = view.auth === "ok" && view.brief && view.brief !== "?";
	if (!available) return `${view.icon} ${model}`;
	const usage = view.briefParts
		? view.briefParts
				.map((part) => (part.dim ? DIM(part.text) : part.text))
				.join(" ")
		: view.brief;
	return `${view.icon} ${model} (${usage})`;
}
