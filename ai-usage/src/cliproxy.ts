import { AuthError, expectJson, type FetchLike, HttpError, send } from "./http";
import { isRecord, nonEmptyString } from "./store";
import type { ProviderId } from "./types";

type Env = Record<string, string | undefined>;

/**
 * CLIProxyAPI signs in to the subscription providers and keeps their tokens.
 * ai-usage reads usage through its management API (`api-call` substitutes the
 * stored token server-side), so no provider token is stored on this Mac.
 */
export const CLIPROXYAPI_ENV = {
	baseUrl: "CLIPROXYAPI_BASE_URL",
	managementKey: "CLIPROXYAPI_MANAGEMENT_KEY",
	apiKey: "CLIPROXYAPI_API_KEY",
} as const;

/** The management key was rejected: nothing CLIProxyAPI-backed can be read. */
export class ManagementAuthError extends AuthError {
	constructor() {
		super("CLIProxyAPI rejected the management key");
		this.name = "ManagementAuthError";
	}
}

/** A credential CLIProxyAPI holds for an upstream provider. */
export type CliproxyCredential = {
	authIndex: string;
	/** File name, used only to download a credential's own fields. */
	name: string;
	/** CLIProxyAPI provider type: codex, claude, copilot, … */
	provider: string;
	label?: string;
	disabled: boolean;
	/** CLIProxyAPI reports that this account must be signed in again. */
	signIn: boolean;
	/** CLIProxyAPI reports this account as unavailable or quota-blocked for routing. */
	unavailable: boolean;
	plan?: string;
	organizationType?: string;
	rateLimitTier?: string;
	chatgptAccountId?: string;
	/** How an Antigravity account was signed in (consumer, licensed enterprise, …). */
	authMode?: string;
	/** Google Cloud project an Antigravity account is bound to. */
	projectId?: string;
};

/** One credential's priced usage, from the cliproxy-costs plugin's ledger. */
export type CredentialSpend = {
	/** Undefined when nothing it served could be priced. */
	usd?: number;
	requests: number;
	unpricedRequests: number;
};

/** The cost plugin is not installed or not enabled. */
export class CostLedgerMissingError extends HttpError {
	constructor() {
		super(404, "Install CLIProxyAPI's cliproxy-costs plugin to track spend");
		this.name = "CostLedgerMissingError";
	}
}

export type ApiCall = {
	method: "GET" | "POST";
	url: string;
	header: Record<string, string>;
	data?: string;
};

/** CLIProxyAPI catalog owners → ai-usage providers. */
const OWNERS: Record<string, ProviderId> = {
	anthropic: "anthropic",
	claude: "anthropic",
	openai: "openai",
	codex: "openai",
	copilot: "copilot",
	"github-copilot": "copilot",
	openrouter: "openrouter",
	antigravity: "antigravity",
};

const AUTH_INDEX = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/;
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

function root(baseUrl: string): string {
	return baseUrl.replace(/\/+$/, "").replace(/\/(?:v1|backend-api)$/, "");
}

function parseCredential(value: unknown): CliproxyCredential | undefined {
	if (!isRecord(value)) return undefined;
	const authIndex = nonEmptyString(value.auth_index);
	const name = nonEmptyString(value.name) ?? nonEmptyString(value.id);
	const provider =
		nonEmptyString(value.provider) ?? nonEmptyString(value.type) ?? "";
	if (!authIndex || !AUTH_INDEX.test(authIndex) || !name || !provider)
		return undefined;
	const idToken = isRecord(value.id_token) ? value.id_token : {};
	return {
		authIndex,
		name,
		provider: provider.toLowerCase(),
		label:
			nonEmptyString(value.email) ??
			nonEmptyString(value.account) ??
			nonEmptyString(value.label),
		disabled: value.disabled === true,
		signIn: value.requires_sign_in === true,
		unavailable:
			value.unavailable === true ||
			value.quota_blocked === true ||
			nonEmptyString(value.recovery_stage) === "quota_blocked",
		plan: nonEmptyString(idToken.plan_type),
		organizationType: nonEmptyString(value.organization_type),
		rateLimitTier: nonEmptyString(value.rate_limit_tier),
		chatgptAccountId: nonEmptyString(idToken.chatgpt_account_id),
		authMode: nonEmptyString(value.auth_mode)?.toLowerCase(),
		projectId: nonEmptyString(value.project_id),
	};
}

function count(value: unknown): number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0
		? value
		: 0;
}

function parseSpend(body: unknown): Map<string, CredentialSpend> {
	if (!isRecord(body) || !Array.isArray(body.groups))
		throw new HttpError(200, "Invalid cliproxy-costs summary");
	const spend = new Map<string, CredentialSpend>();
	for (const group of body.groups) {
		if (!isRecord(group)) continue;
		const key = nonEmptyString(group.key);
		if (!key) continue;
		const usd = group.cost_usd;
		spend.set(key, {
			usd: typeof usd === "number" && Number.isFinite(usd) ? usd : undefined,
			requests: count(group.requests),
			unpricedRequests: count(group.unpriced_requests),
		});
	}
	return spend;
}

export class Cliproxy {
	readonly root: string;
	private credentialList?: Promise<CliproxyCredential[]>;
	private compatibility?: Promise<unknown>;
	private spendSince = new Map<number, Promise<Map<string, CredentialSpend>>>();

	constructor(
		private readonly fetchImpl: FetchLike,
		baseUrl: string,
		private readonly managementKey: string,
		private readonly apiKey?: string,
	) {
		this.root = root(baseUrl);
	}

	/** Configured from mise environment; undefined when either value is missing. */
	static fromEnv(env: Env, fetchImpl: FetchLike): Cliproxy | undefined {
		const baseUrl = env[CLIPROXYAPI_ENV.baseUrl]?.trim();
		const key = env[CLIPROXYAPI_ENV.managementKey]?.trim();
		if (!baseUrl || !key) return undefined;
		try {
			new URL(baseUrl);
		} catch {
			return undefined;
		}
		return new Cliproxy(
			fetchImpl,
			baseUrl,
			key,
			env[CLIPROXYAPI_ENV.apiKey]?.trim() || undefined,
		);
	}

	/** Changes when the endpoint or key changes, so a rejected key retries itself. */
	get fingerprint(): string {
		return new Bun.CryptoHasher("sha256")
			.update(`${this.managementKey}\0${this.root}`)
			.digest("hex")
			.slice(0, 16);
	}

	/** Where accounts are signed in. */
	get dashboardUrl(): string {
		return `${this.root}/management.html`;
	}

	private async management(
		path: string,
		init: RequestInit = {},
		options: { retry?: boolean; timeoutMs?: number } = {},
	): Promise<Response> {
		const response = await send(
			this.fetchImpl,
			// Absolute paths name an API version; others use the current one.
			`${this.root}${path.startsWith("/") ? path : `/v8/management/${path}`}`,
			{
				...init,
				headers: {
					Authorization: `Bearer ${this.managementKey}`,
					Accept: "application/json",
					...(init.body ? { "Content-Type": "application/json" } : {}),
				},
			},
			options,
		);
		if (response.status === 401 || response.status === 403) {
			await response.body?.cancel().catch(() => undefined);
			throw new ManagementAuthError();
		}
		return response;
	}

	/** Every credential, listed once per refresh. */
	credentials(): Promise<CliproxyCredential[]> {
		this.credentialList ??= this.management("credentials")
			.then((response) => expectJson(response))
			.then((body) => {
				if (!isRecord(body) || !Array.isArray(body.files))
					throw new HttpError(200, "Invalid CLIProxyAPI credential list");
				return body.files.flatMap((file) => parseCredential(file) ?? []);
			});
		return this.credentialList;
	}

	/**
	 * OpenAI-compatible providers with each key's auth index. Only the v0 API
	 * reports the indexes; the response also holds keys, so it is never stored.
	 */
	openaiCompatibility(): Promise<unknown> {
		this.compatibility ??= this.management(
			"/v0/management/openai-compatibility",
		).then((response) => expectJson(response));
		return this.compatibility;
	}

	/** A credential file's own fields, held only in memory. */
	async download(name: string): Promise<unknown> {
		return expectJson(
			await this.management(
				`credentials/download?name=${encodeURIComponent(name)}`,
			),
		);
	}

	/**
	 * One upstream request with a stored credential. `$TOKEN$` in a header is
	 * replaced server-side. Returns the upstream status and body as a Response.
	 */
	async call(
		authIndex: string,
		request: ApiCall,
		options: { retry?: boolean; timeoutMs?: number } = {},
	): Promise<Response> {
		const response = await this.management(
			"requests/api-call",
			{
				method: "POST",
				body: JSON.stringify({ auth_index: authIndex, ...request }),
			},
			// The proxy keeps waiting for the upstream; allow it more time.
			{ timeoutMs: 20_000, ...options },
		);
		const body = await expectJson(response);
		if (!isRecord(body)) throw new HttpError(502, "Invalid api-call response");
		const status = body.status_code;
		if (typeof status !== "number" || status < 200 || status > 599) {
			throw new HttpError(502, "CLIProxyAPI could not reach the provider");
		}
		const headers = new Headers();
		if (isRecord(body.header)) {
			for (const [name, values] of Object.entries(body.header)) {
				for (const value of Array.isArray(values) ? values : [values]) {
					if (typeof value === "string") headers.append(name, value);
				}
			}
		}
		const text = typeof body.body === "string" ? body.body : "";
		return new Response(NULL_BODY_STATUSES.has(status) ? null : text, {
			status,
			headers,
		});
	}

	/**
	 * Spend per credential (auth index) since a time, from the cliproxy-costs
	 * plugin's server-side ledger; read once per refresh and start time.
	 */
	spend(since: number): Promise<Map<string, CredentialSpend>> {
		let read = this.spendSince.get(since);
		if (!read) {
			const query = new URLSearchParams({
				group: "credential",
				since: new Date(since).toISOString(),
			});
			read = this.management(
				`/v0/management/cliproxy-costs/v1/summary?${query}`,
			)
				.then((response) => {
					if (response.status === 404) {
						void response.body?.cancel().catch(() => undefined);
						throw new CostLedgerMissingError();
					}
					return expectJson(response);
				})
				.then(parseSpend);
			this.spendSince.set(since, read);
		}
		return read;
	}

	/** Resume routing to an account whose limits were just reset. */
	async resetCooldown(authIndex: string): Promise<void> {
		const response = await this.management(
			"routing/cooldown/reset",
			{ method: "POST", body: JSON.stringify({ auth_index: authIndex }) },
			{ retry: false },
		);
		await response.body?.cancel().catch(() => undefined);
	}

	/**
	 * Which provider serves each model id clients can request. Claude Code
	 * receives a different catalog: CLIProxyAPI disguises non-Anthropic ids as
	 * `claude-…` ids it decodes on request, and Claude Code reports those as the
	 * session model. Both catalogs map to the same owners.
	 */
	async models(): Promise<Record<string, ProviderId>> {
		if (!this.apiKey) return {};
		const catalogs = await Promise.all([
			this.catalog({}),
			this.catalog({
				"anthropic-version": "2023-06-01",
				"User-Agent": "claude-cli/2.1.332 (external, cli)",
			}),
		]);
		return Object.assign({}, ...catalogs);
	}

	private async catalog(
		headers: Record<string, string>,
	): Promise<Record<string, ProviderId>> {
		const body = await expectJson(
			await send(this.fetchImpl, `${this.root}/v1/models`, {
				headers: {
					Authorization: `Bearer ${this.apiKey}`,
					Accept: "application/json",
					...headers,
				},
			}),
			{ authStatuses: [401, 403], authReason: "CLIProxyAPI API key rejected" },
		);
		const models: Record<string, ProviderId> = {};
		for (const model of isRecord(body) && Array.isArray(body.data)
			? body.data
			: []) {
			if (!isRecord(model)) continue;
			const id = nonEmptyString(model.id);
			const owner = OWNERS[nonEmptyString(model.owned_by)?.toLowerCase() ?? ""];
			if (id && owner) models[id] = owner;
		}
		return models;
	}
}
