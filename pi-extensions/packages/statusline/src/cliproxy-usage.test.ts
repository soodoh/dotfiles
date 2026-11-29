import { createHash } from "node:crypto";
import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
	createProxyUsageStore,
	type ProxyRequest,
	type ProxyResponse,
	ProxyTransportError,
} from "./cliproxy-usage";
import {
	type AuthCredentialLike,
	createProviderUsageStore,
	type ProviderUsageContext,
	type ProviderUsageStore,
	type ProviderUsageTarget,
} from "./provider-usage";
import {
	createSharedSnapshotCache,
	defaultSharedCacheLock,
	type SharedCacheLockFn,
} from "./usage-cache";

type MockEndpointResponse =
	| { management_status?: number; status_code?: number; body?: string }
	| Array<{ management_status?: number; status_code?: number; body?: string }>;

const plainTheme = { fg: (_color: string, text: string) => text };
const directory = mkdtempSync(join(tmpdir(), "cliproxy-usage-test-"));
const path = join(directory, "usage.json");
const directCachePath = join(directory, "direct.json");

let env: NodeJS.ProcessEnv = {};
let lockOverride: SharedCacheLockFn | undefined;
let proxyState = createProxyMockState();
let store: ProviderUsageStore = createStore();

function createProxyMockState() {
	return {
		credentials: { files: [] } as unknown,
		credentialsStatus: 200,
		credentialsSequence: undefined as number[] | undefined,
		credentialsError: undefined as (() => Error) | undefined,
		usage: {} as Record<string, MockEndpointResponse>,
		resets: {} as Record<string, MockEndpointResponse>,
		apps: {} as Record<string, MockEndpointResponse>,
		requests: [] as ProxyRequest[],
	};
}

function nextResponse(
	table: Record<string, MockEndpointResponse>,
	authIndex: string | undefined,
): ProxyResponse {
	if (!authIndex || !(authIndex in table)) {
		return { status: 200, body: { status_code: 404, body: "{}" } };
	}
	const entry = table[authIndex];
	const chosen = Array.isArray(entry)
		? entry.length > 1
			? entry.shift()
			: entry[0]
		: entry;
	return {
		status: chosen?.management_status ?? 200,
		body: chosen ?? { status_code: 404, body: "{}" },
	};
}

async function requestProxy(request: ProxyRequest): Promise<ProxyResponse> {
	proxyState.requests.push(request);
	if (request.endpoint.endsWith("/credentials")) {
		if (proxyState.credentialsError) throw proxyState.credentialsError();
		let status = proxyState.credentialsStatus;
		if (proxyState.credentialsSequence) {
			status =
				proxyState.credentialsSequence.length > 1
					? (proxyState.credentialsSequence.shift() ?? 200)
					: (proxyState.credentialsSequence[0] ?? 200);
		}
		return {
			status,
			body: status === 200 ? proxyState.credentials : undefined,
		};
	}
	const data = request.data as
		| { auth_index?: string; url?: string }
		| undefined;
	const targetUrl = data?.url ?? "";
	const table = targetUrl.endsWith("/chatpass/apps")
		? proxyState.apps
		: targetUrl.endsWith("/usage")
			? proxyState.usage
			: proxyState.resets;
	return nextResponse(table, data?.auth_index);
}

function createStore(): ProviderUsageStore {
	return createProviderUsageStore({
		requestProxy,
		env,
		lock: (file, options) =>
			(lockOverride ?? defaultSharedCacheLock)(file, options),
	});
}

function configureProxyEnv(
	overrides: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
	for (const key of Object.keys(env)) delete env[key];
	Object.assign(env, {
		CLIPROXYAPI_MANAGEMENT_KEY: "test-key",
		CLIPROXYAPI_BASE_URL: "https://proxy.example.test/",
		PI_CLIPROXY_USAGE_CACHE_PATH: path,
		PI_PROVIDER_USAGE_CACHE_PATH: directCachePath,
		...overrides,
	});
	return env;
}

const discoverProviderUsageTargetsAsync = (ctx: ProviderUsageContext) =>
	store.discoverTargetsAsync(ctx);
const refreshProviderUsage: ProviderUsageStore["refresh"] = (...args) =>
	store.refresh(...args);
const renderProviderUsage: ProviderUsageStore["render"] = (...args) =>
	store.render(...args);
const formatDirectProviderUsage = (targets: ProviderUsageTarget[]): string =>
	store.cliSnapshot(targets).directText;
const providerUsageProxyAccounts = (targets: ProviderUsageTarget[]) =>
	store.cliSnapshot(targets).proxyAccounts;
const formatProviderUsage = (
	targets: ProviderUsageTarget[],
	activeOnly = false,
	compact = false,
): string | undefined =>
	compact
		? store.cliSnapshot(targets).text || undefined
		: store.render(targets, { theme: plainTheme, activeOnly });

const refreshProxySnapshot = (onUpdate: () => void): Promise<void> =>
	store.refresh({}, [], onUpdate);
const proxyUsageAccounts = () => store.cliSnapshot([]).proxyAccounts;
const proxyUsageBadges = (compact = false): string[] => {
	const text = formatProviderUsage([], false, compact);
	return text ? [text] : [];
};

function resetStores(): void {
	store = createStore();
	rmSync(directCachePath, { force: true });
}

function account(id: string, used: number, observedAt = Date.now()) {
	return {
		provider: "codex",
		auth_index: id,
		email: `${id}@example.test`,
		id_token: `secret-${id}`,
		quota: {
			observed_at: new Date(observedAt).toISOString(),
			signals: {
				"X-Codex-Primary-Used-Percent": String(used),
				"X-Codex-Primary-Window-Minutes": "10080",
				"X-Codex-Primary-Reset-At": String(
					Math.floor((observedAt + 2 * 86_400_000) / 1000),
				),
				"X-Codex-Secondary-Used-Percent": "20",
				"X-Codex-Secondary-Window-Minutes": "300",
				"X-Codex-Secondary-Reset-After-Seconds": "7200",
			},
		},
	};
}

beforeEach(() => {
	env = { PI_PROVIDER_USAGE_CACHE_PATH: directCachePath };
	lockOverride = undefined;
	proxyState = createProxyMockState();
	resetStores();
});

afterEach(() => {
	lockOverride = undefined;
	resetStores();
	vi.restoreAllMocks();
	vi.useRealTimers();
	rmSync(path, { force: true });
	rmSync(`${path}.refresh.lock`, { recursive: true, force: true });
});

test.each([false, true])(
	"shows monthly-only Free usage without quota headers or reset credits (disabled: %s)",
	async (disabled) => {
		configureProxyEnv();
		proxyState.credentials = {
			files: [
				{
					provider: "codex",
					auth_index: "free",
					disabled,
					id_token: { plan_type: "free" },
					quota: { signals: {} },
				},
			],
		};
		const resetAt = Math.floor(Date.now() / 1000) + 30 * 86400;
		proxyState.usage = {
			free: {
				status_code: 200,
				body: JSON.stringify({
					plan_type: "free",
					rate_limit: {
						primary_window: {
							used_percent: 0,
							limit_window_seconds: 2592000,
							reset_at: resetAt,
						},
						secondary_window: null,
					},
				}),
			},
		};
		await refreshProxySnapshot(() => {});
		const views = proxyUsageAccounts();
		expect(views).toHaveLength(1);
		expect(views[0]).toMatchObject({
			disabled,
			summary: "0% (30d)",
			quotaLookupFailed: false,
			scope: { monthlyPercentUsed: 0, monthlyResetAt: resetAt * 1000 },
		});
		resetStores();
		expect(proxyUsageAccounts()).toEqual(views);

		// A failed refresh must keep the observation's age, not the new snapshot's age.
		const cached = JSON.parse(readFileSync(path, "utf8"));
		cached.fetchedAt = Date.now() - 6 * 60_000;
		cached.accounts[0].observedAt = Date.now() - 7 * 60_000;
		writeFileSync(path, JSON.stringify(cached));
		proxyState.usage = {};
		resetStores();
		await refreshProxySnapshot(() => {});
		expect(proxyUsageAccounts()[0]).toMatchObject({
			summary: "0% (30d)",
			quotaLookupFailed: true,
			stale: true,
			observedAt: cached.accounts[0].observedAt,
		});
		const failed = JSON.parse(readFileSync(path, "utf8"));
		failed.fetchedAt = Date.now() - 6 * 60_000;
		failed.accounts[0].observedAt = Date.now() - 16 * 60_000;
		writeFileSync(path, JSON.stringify(failed));
		resetStores();
		await refreshProxySnapshot(() => {});
		if (disabled) expect(proxyUsageAccounts()[0].summary).toBe("?");
		else expect(proxyUsageAccounts()).toEqual([]);
	},
);

test.each([30, 14])(
	"normalizes %s-day management headers without calling them weekly",
	async (days) => {
		const now = Date.now();
		let clock = now;
		vi.spyOn(Date, "now").mockImplementation(() => clock);
		configureProxyEnv();
		const file = account("free", 0, now);
		file.quota.signals = {
			"X-Codex-Primary-Used-Percent": "0",
			"X-Codex-Primary-Window-Minutes": String(days * 1440),
			"X-Codex-Primary-Reset-At": String(Math.floor(now / 1000) + days * 86400),
		} as typeof file.quota.signals;
		proxyState.credentials = { files: [file] };
		await refreshProxySnapshot(() => {});
		const parsed = proxyUsageAccounts();
		expect(parsed).toHaveLength(1);
		expect(parsed[0].scope).toMatchObject(
			days === 30
				? { monthlyPercentUsed: 0 }
				: { percentUsed: 0, windowSeconds: days * 86400 },
		);
		clock = now + (days + 1) * 86400000;
		expect(proxyUsageAccounts()).toEqual([]);
	},
);

test("keeps deterministic account identities, independent of response order or quota", async () => {
	configureProxyEnv();
	proxyState.credentials = { files: [account("b", 100), account("a", 47)] };
	await refreshProxySnapshot(() => {});
	const first = proxyUsageAccounts();

	rmSync(path);
	resetStores();
	proxyState.credentials = { files: [account("a", 100), account("b", 47)] };
	await refreshProxySnapshot(() => {});
	const second = proxyUsageAccounts();

	expect(first.map(({ key }) => key)).toEqual(second.map(({ key }) => key));
	expect(first.every(({ key }) => key.length === 64)).toBe(true);
	expect(
		first
			.map(({ scope }) => scope.weeklyPercentUsed)
			.sort((a, b) => (a ?? 0) - (b ?? 0)),
	).toEqual([47, 100]);
});

test.each(["", "/", "/v1", "/v1/", "/backend-api", "/backend-api/"])(
	"normalizes supported base URL suffix %s for management requests",
	async (suffix) => {
		configureProxyEnv({
			CLIPROXYAPI_MANAGEMENT_KEY: "fixture-key",
			CLIPROXYAPI_BASE_URL: `https://proxy.example.test/proxy${suffix}`,
		});
		proxyState.credentials = { files: [account("a", 12)] };
		await refreshProxySnapshot(() => {});
		expect(proxyState.requests[0]?.endpoint).toBe(
			"https://proxy.example.test/proxy/v8/management/credentials",
		);
		expect(proxyUsageBadges()).toHaveLength(1);
	},
);

test("gives each proxy account an icon and provider separator without caching credentials", async () => {
	configureProxyEnv({ CLIPROXYAPI_MANAGEMENT_KEY: "private-management-key" });
	proxyState.credentials = {
		files: [account("c", 90), account("a", 47), account("b", 100)],
	};
	await refreshProxySnapshot(() => {});
	const labels = proxyUsageBadges(true);
	expect(labels).toEqual([
		expect.stringMatching(
			/^\uF120 S20% \(2h\)\/W\d+% \(2d\) · \uF120 S20% \(2h\)\/W\d+% \(2d\) · \+1$/,
		),
	]);
	expect(proxyUsageBadges()).toEqual([
		expect.stringMatching(
			/^\uF120 S20% \(2h\)\/W\d+% \(2d\) · \uF120 S20% \(2h\)\/W\d+% \(2d\) · \uF120 S20% \(2h\)\/W\d+% \(2d\)$/,
		),
	]);
	expect(formatProviderUsage([], false, true)).toBe(labels[0]);
	expect(
		renderProviderUsage([], {
			theme: { fg: (_color, text) => text },
			activeOnly: true,
			activeProxy: true,
		}),
	).toContain(proxyUsageBadges(false)[0]);
	const cached = readFileSync(path, "utf8");
	expect(cached).not.toContain("private-management-key");
	expect(cached).not.toContain("id_token");
	expect(cached).not.toContain("@example.test");
	expect(cached).not.toContain("secret-");
});

test("fetches manual reset counts per account through the proxy", async () => {
	configureProxyEnv({
		CLIPROXYAPI_MANAGEMENT_KEY: "private-management-key",
		CLIPROXYAPI_BASE_URL: "https://proxy.example.test/proxy/v1",
	});
	proxyState.credentials = {
		files: [
			{
				...account("a", 47),
				id_token: {
					chatgpt_account_id: "private-account-a",
					plan_type: "pro",
				},
				status: "active",
			},
			{
				...account("b", 88),
				id_token: {
					chatgpt_account_id: "private-account-b",
					plan_type: "plus",
				},
				cooldowns: [{ private: "private-cooldown-details" }],
			},
			{ ...account("claude", 50), provider: "claude" },
		],
	};
	proxyState.resets = {
		a: {
			status_code: 200,
			body: JSON.stringify({
				available_count: 2,
				credits: [
					{
						id: "private-credit-a",
						status: "available",
						expires_at: "2035-02-01T00:00:00Z",
						granted_at: "2035-01-01T00:00:00Z",
						profile_user_id: "private-user",
					},
					{
						id: "private-credit-b",
						status: "available",
						expires_at: "2035-01-15T00:00:00Z",
					},
					{ status: "redeemed", expires_at: "2035-01-10T00:00:00Z" },
					{ status: "available", expires_at: "2020-01-01T00:00:00Z" },
					{ status: "available", expires_at: "1970-01-01T00:00:00Z" },
					{
						status: "available",
						is_supported_by_plan: false,
						expires_at: "2035-01-10T00:00:00Z",
					},
				],
			}),
		},
		b: {
			status_code: 200,
			body: JSON.stringify({
				availableCount: "3",
				credits: ["private-credit-b"],
			}),
		},
	};
	await refreshProxySnapshot(() => {});
	const badges = proxyUsageBadges();
	expect(badges[0]).toContain("W47% (2d ↻2)");
	expect(badges[0]).toContain("W88% (2d ↻3)");
	expect(formatProviderUsage([], false, true)).toBe(badges[0]);
	expect(
		renderProviderUsage([], {
			theme: { fg: (_color, text) => text },
			activeOnly: false,
		}),
	).toBe(badges[0]);
	const calls = proxyState.requests.filter(
		({ data }) =>
			typeof data?.url === "string" &&
			data.url.endsWith("/rate-limit-reset-credits"),
	);
	expect(calls).toHaveLength(2);
	for (const id of ["a", "b"]) {
		const call = calls.find(({ data }) => data?.auth_index === id);
		expect(call?.endpoint).toBe(
			"https://proxy.example.test/proxy/v8/management/requests/api-call",
		);
		expect(call?.key).toBe("private-management-key");
		expect(call?.data).toEqual({
			auth_index: id,
			method: "GET",
			url: "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits",
			header: {
				Authorization: "Bearer $TOKEN$",
				Accept: "application/json",
				"OpenAI-Beta": "codex-1",
				originator: "Codex Desktop",
				"chatgpt-account-id": `private-account-${id}`,
			},
		});
	}
	const views = proxyUsageAccounts();
	const first = views.find(
		({ key }) => key === createHash("sha256").update("a").digest("hex"),
	);
	expect(first).toMatchObject({
		plan: "pro",
		health: "active",
		summary: "S20% (2h)/W47% (2d ↻2)",
		stale: false,
		resetCredits: [
			{ expiresAt: Date.parse("2035-01-15T00:00:00Z") },
			{
				expiresAt: Date.parse("2035-02-01T00:00:00Z"),
				grantedAt: Date.parse("2035-01-01T00:00:00Z"),
			},
		],
	});
	expect(views.find(({ plan }) => plan === "plus")?.health).toBe(
		"cooling-down",
	);
	const cached = readFileSync(path, "utf8");
	expect(cached).not.toContain("private-");
	expect(cached).not.toContain("auth_index");
	const totalRequests = proxyState.requests.length;
	resetStores();
	expect(proxyUsageBadges()).toEqual(badges);
	expect(proxyUsageAccounts()).toEqual(views);
	await refreshProxySnapshot(() => {});
	expect(proxyState.requests).toHaveLength(totalRequests);
});

test.each([
	{ status_code: 200, body: '{"available_count":0}' },
	{ status_code: 200, body: '{"available_count":-2}' },
	{ status_code: 200, body: '{"available_count":"invalid"}' },
	{ status_code: 200, body: '{"credits":[]}' },
	{ status_code: 200, body: "invalid JSON" },
	{ status_code: 401, body: '{"available_count":9}' },
	{ management_status: 404 },
	{ management_status: 500 },
])(
	"preserves quota without advertising unavailable reset credits: %j",
	async (response) => {
		configureProxyEnv();
		proxyState.credentials = { files: [account("a", 47)] };
		proxyState.resets = { a: response };
		await refreshProxySnapshot(() => {});
		expect(proxyUsageBadges()).toEqual(["\uF120 S20% (2h)/W47% (2d)"]);
	},
);

test.each([
	{ status_code: 200, body: '{"available_count":0}' },
	{ status_code: 401, body: "{}" },
])(
	"replaces old reset counts without hiding another account's credits: %j",
	async (response) => {
		configureProxyEnv();
		proxyState.credentials = { files: [account("a", 47), account("b", 88)] };
		proxyState.resets = {
			a: { status_code: 200, body: '{"available_count":2}' },
		};
		await refreshProxySnapshot(() => {});
		expect(proxyUsageBadges()[0]).toContain("W47% (2d ↻2)");
		const cached = JSON.parse(readFileSync(path, "utf8"));
		cached.fetchedAt = Date.now() - 6 * 60_000;
		writeFileSync(path, JSON.stringify(cached));
		resetStores();
		proxyState.resets = {
			a: response,
			b: { status_code: 200, body: '{"available_count":3}' },
		};
		await refreshProxySnapshot(() => {});
		expect(proxyUsageBadges()[0]).toContain("W47% (2d)");
		expect(proxyUsageBadges()[0]).toContain("W88% (2d ↻3)");
	},
);

test.each([0, 6])(
	"refreshes cached quota with missing optional reset counts only when its TTL expires (age: %s minutes)",
	async (ageMinutes) => {
		configureProxyEnv();
		proxyState.credentials = { files: [account("a", 47)] };
		await refreshProxySnapshot(() => {});
		const cached = JSON.parse(readFileSync(path, "utf8"));
		cached.fetchedAt = Date.now() - ageMinutes * 60_000;
		writeFileSync(path, JSON.stringify(cached));
		resetStores();
		proxyState.resets = {
			a: { status_code: 200, body: '{"available_count":2}' },
		};
		await refreshProxySnapshot(() => {});
		expect(proxyUsageBadges()[0]).toContain(
			ageMinutes === 0 ? "W47% (2d)" : "W47% (2d ↻2)",
		);
	},
);

test.each(["{", "null", '{"accounts":{}}'])(
	"refetches proxy usage when the disk cache is malformed: %s",
	async (cache) => {
		configureProxyEnv();
		writeFileSync(path, cache);
		proxyState.credentials = { files: [account("a", 47)] };
		proxyState.resets = {
			a: { status_code: 200, body: '{"available_count":2}' },
		};
		await refreshProxySnapshot(() => {});
		expect(proxyUsageBadges()).toEqual(["\uF120 S20% (2h)/W47% (2d ↻2)"]);
		resetStores();
		expect(proxyUsageBadges()).toEqual(["\uF120 S20% (2h)/W47% (2d ↻2)"]);
	},
);

test.each([404, 500])(
	"keeps usable cached quota when credential discovery fails with HTTP %s",
	async (status) => {
		configureProxyEnv();
		proxyState.credentials = { files: [account("a", 47)] };
		await refreshProxySnapshot(() => {});
		const cached = JSON.parse(readFileSync(path, "utf8"));
		cached.fetchedAt = Date.now() - 7 * 60_000;
		const cachedText = JSON.stringify(cached);
		writeFileSync(path, cachedText);
		resetStores();
		proxyState.credentialsStatus = status;
		await refreshProxySnapshot(() => {});
		expect(readFileSync(path, "utf8")).toBe(cachedText);
		expect(proxyUsageBadges()).toEqual(["\uF120 S20% (2h)/W47% (2d) !"]);
	},
);

test("shows reset credits even without a current quota observation", async () => {
	configureProxyEnv();
	proxyState.credentials = { files: [{ provider: "codex", auth_index: "a" }] };
	proxyState.resets = {
		a: { status_code: 200, body: '{"available_count":2}' },
	};
	await refreshProxySnapshot(() => {});
	expect(proxyUsageBadges()).toEqual(["\uF120 (↻2) !"]);
	expect(proxyUsageAccounts()[0]).toMatchObject({
		quotaLookupFailed: true,
		stale: true,
	});
});

test("retains old observations only until their reset, skipping unsupported providers", async () => {
	configureProxyEnv();
	const old = Date.now() - 16 * 60_000;
	const expired = Date.now() - 3 * 86_400_000;
	proxyState.credentials = {
		files: [
			account("old", 45, old),
			account("expired", 80, expired),
			{ ...account("claude", 50), provider: "claude" },
		],
	};
	await refreshProxySnapshot(() => {});
	expect(proxyUsageAccounts()).toHaveLength(1);
});

test("retains bounded observations only after disabled account lookups fail, then restores active styling on re-enable", async () => {
	configureProxyEnv();
	const key = createHash("sha256").update("a").digest("hex");
	const setFiles = (disabled: boolean, old = false, omitQuota = false) => {
		const first = {
			...account("a", 47, old ? Date.now() - 3 * 86_400_000 : Date.now()),
			disabled,
			status: "active",
		} as Record<string, unknown>;
		if (omitQuota) delete first.quota;
		proxyState.credentials = { files: [first, account("b", 88)] };
	};
	const makeDue = (expireObservations = false) => {
		const data = JSON.parse(readFileSync(path, "utf8"));
		data.fetchedAt = Date.now() - 6 * 60_000;
		if (expireObservations) {
			const a = data.accounts.find(
				(entry: { identity: string }) => entry.identity === key,
			);
			a.observedAt = a.resetCreditsObservedAt = Date.now() - 16 * 60_000;
		}
		writeFileSync(path, JSON.stringify(data));
		resetStores();
	};
	setFiles(false);
	proxyState.resets = {
		a: {
			status_code: 200,
			body: JSON.stringify({
				available_count: 2,
				credits: [{ status: "available", expires_at: "2035-01-01T00:00:00Z" }],
			}),
		},
		b: { status_code: 200, body: '{"available_count":3}' },
	};
	await refreshProxySnapshot(() => {});
	const original = proxyUsageAccounts();
	const resetObservedAt = original.find(
		(a) => a.key === key,
	)?.resetCreditsObservedAt;
	expect(resetObservedAt).toEqual(expect.any(Number));
	makeDue();
	setFiles(true, false, true);
	proxyState.resets = {
		a: { status_code: 401, body: "{}" },
		b: { status_code: 200, body: '{"available_count":3}' },
	};
	await refreshProxySnapshot(() => {});
	let views = proxyUsageAccounts();
	expect(views.map((a) => a.key)).toEqual(original.map((a) => a.key));
	expect(views.find((a) => a.key === key)).toMatchObject({
		disabled: true,
		health: "disabled",
		quotaLookupFailed: true,
		resetLookupFailed: true,
		stale: true,
		summary: "S20% (2h)/W47% (2d ↻2)",
		resetCreditsObservedAt: resetObservedAt,
		resetCredits: [{ expiresAt: Date.parse("2035-01-01T00:00:00Z") }],
	});
	const rendered = renderProviderUsage([], {
		theme: { fg: (color, text) => `<${color}>${text}</${color}>` },
		activeOnly: false,
		renderActive: (text) => `<active>${text}</active>`,
		activeProxy: true,
	});
	expect(rendered).toContain("<dim>\uF120 S20% (2h)/W47% (2d ↻2)</dim>");
	expect(rendered).toContain("<active>\uF120 S20% (2h)/W88% (2d ↻3)</active>");
	makeDue(true);
	setFiles(true, true);
	await refreshProxySnapshot(() => {});
	views = proxyUsageAccounts();
	expect(views.find((a) => a.key === key)).toMatchObject({
		disabled: true,
		summary: "?",
		scope: {},
	});
	expect(views.find((a) => a.key === key)?.resetCredits).toBeUndefined();
	const calls = () =>
		proxyState.requests.filter(({ data }) => data?.auth_index === "a");
	expect(calls()).toHaveLength(6);
	for (const call of calls()) {
		expect(call.data?.method).toBe("GET");
		expect(call.data?.url).toMatch(/\/wham\/(usage|rate-limit-reset-credits)$/);
	}
	makeDue();
	setFiles(false);
	proxyState.resets = {
		a: { status_code: 200, body: '{"available_count":0}' },
	};
	await refreshProxySnapshot(() => {});
	expect(proxyUsageAccounts().find((a) => a.key === key)).toMatchObject({
		disabled: false,
		health: "active",
		summary: "S20% (2h)/W47% (2d)",
	});
	expect(calls()).toHaveLength(8);
});

test.each([0, 3])(
	"refreshes disabled quota and reset credits through read-only management calls (new count: %s)",
	async (count) => {
		configureProxyEnv();
		proxyState.credentials = {
			files: [{ provider: "codex", auth_index: "a", disabled: true }],
		};
		const setUsage = (used: number, resets: number) => {
			proxyState.usage = {
				a: {
					status_code: 200,
					body: JSON.stringify({
						user_id: "private-user",
						email: "private-email@example.test",
						rate_limit: {
							primary_window: {
								used_percent: used,
								limit_window_seconds: 7 * 86400,
								reset_at: Math.floor(Date.now() / 1000) + 2 * 86400,
							},
						},
					}),
				},
			};
			proxyState.resets = {
				a: {
					status_code: 200,
					body: JSON.stringify({ available_count: resets }),
				},
			};
		};
		setUsage(47, 2);
		await refreshProxySnapshot(() => {});
		expect(proxyUsageAccounts()[0]).toMatchObject({
			disabled: true,
			summary: "47% (2d ↻2)",
			stale: false,
		});
		const data = JSON.parse(readFileSync(path, "utf8"));
		data.fetchedAt = Date.now() - 6 * 60_000;
		data.accounts[0].observedAt = data.accounts[0].resetCreditsObservedAt =
			Date.now() - 16 * 60_000;
		writeFileSync(path, JSON.stringify(data));
		resetStores();
		setUsage(52, count);
		await refreshProxySnapshot(() => {});
		const refreshed = proxyUsageAccounts()[0];
		expect(refreshed).toMatchObject({
			disabled: true,
			health: "disabled",
			quotaLookupFailed: false,
			resetLookupFailed: false,
			stale: false,
			scope: { weeklyPercentUsed: 52, availableResets: count },
		});
		expect(refreshed.observedAt).toBeGreaterThan(data.accounts[0].observedAt);
		expect(refreshed.resetCreditsObservedAt).toBeGreaterThan(
			data.accounts[0].resetCreditsObservedAt,
		);
		expect(refreshed.summary).toBe(count > 0 ? "52% (2d ↻3)" : "52% (2d)");
		const forwarded = proxyState.requests.filter(({ data }) => data);
		expect(forwarded).toHaveLength(4);
		for (const { data } of forwarded) {
			expect(data?.method).toBe("GET");
			expect((data?.header as Record<string, string>)?.Authorization).toBe(
				"Bearer $TOKEN$",
			);
			expect(data?.url).toMatch(/\/wham\/(usage|rate-limit-reset-credits)$/);
		}
		expect(readFileSync(path, "utf8")).not.toContain("private-");
	},
);

test.each(["quota", "reset"])(
	"keeps the latest observation for a failed disabled %s lookup while refreshing the other",
	async (failed) => {
		configureProxyEnv();
		proxyState.credentials = {
			files: [{ ...account("a", 1, Date.now() - 9 * 60_000), disabled: true }],
		};
		const usage = (used: number) => ({
			status_code: 200,
			body: JSON.stringify({
				rate_limit: {
					primary_window: {
						used_percent: used,
						limit_window_seconds: 7 * 86400,
						reset_at: Math.floor(Date.now() / 1000) + 2 * 86400,
					},
				},
			}),
		});
		const resets = (count: number) => ({
			status_code: 200,
			body: JSON.stringify({ available_count: count }),
		});
		proxyState.usage = { a: usage(47) };
		proxyState.resets = { a: resets(2) };
		await refreshProxySnapshot(() => {});
		const original = proxyUsageAccounts()[0];
		const cache = JSON.parse(readFileSync(path, "utf8"));
		cache.fetchedAt = Date.now() - 6 * 60_000;
		writeFileSync(path, JSON.stringify(cache));
		resetStores();
		const error = { status_code: 401, body: "{}" };
		proxyState.usage = { a: failed === "quota" ? error : usage(52) };
		proxyState.resets = { a: failed === "reset" ? error : resets(3) };
		await refreshProxySnapshot(() => {});
		const view = proxyUsageAccounts()[0];
		expect(view).toMatchObject({
			disabled: true,
			stale: true,
			quotaLookupFailed: failed === "quota",
			resetLookupFailed: failed === "reset",
		});
		if (failed === "quota") {
			expect(view.scope).toMatchObject({
				weeklyPercentUsed: 47,
				availableResets: 3,
			});
			expect(view.observedAt).toBe(original.observedAt);
		} else {
			expect(view.scope).toMatchObject({
				weeklyPercentUsed: 52,
				availableResets: 2,
			});
			expect(view.resetCreditsObservedAt).toBe(original.resetCreditsObservedAt);
		}
	},
);

test.each([
	[{ has_credits: true, balance: "125.50" }, 125.5],
	[{ has_credits: false, balance: "0.00" }, 0],
	[{ has_credits: false, balance: null }, 0],
	[{ has_credits: true, unlimited: true, balance: null }, "unlimited"],
	[{ has_credits: true }, undefined],
	[{ has_credits: true, balance: "invalid" }, undefined],
	[{ has_credits: true, balance: "-1" }, undefined],
	[undefined, undefined],
])(
	"reads Codex credit balance independently of quota and reset credits: %j",
	async (credits, expected) => {
		configureProxyEnv();
		proxyState.credentials = {
			files: [account("a", 47), { ...account("b", 88), disabled: true }],
		};
		const body = JSON.stringify({
			credits,
			user_id: "private-user",
			email: "private@example.test",
			rate_limit: {
				primary_window: {
					used_percent: 52,
					limit_window_seconds: 7 * 86400,
					reset_at: Math.floor(Date.now() / 1000) + 2 * 86400,
				},
			},
		});
		proxyState.usage = {
			a: { status_code: 200, body },
			b: { status_code: 200, body },
		};
		await refreshProxySnapshot(() => {});
		const views = proxyUsageAccounts();
		expect(views).toHaveLength(2);
		for (const view of views) {
			expect(view.creditBalance).toBe(expected);
			// Balance never replaces quota or gets rendered as dollars in Pi.
			// A successful upstream snapshot supersedes older headers for both accounts.
			expect(view.summary).toBe("52% (2d)");
			expect(view.scope.balanceUsd).toBeUndefined();
		}
		const calls = proxyState.requests.filter(({ data }) => data);
		expect(calls).toHaveLength(4);
		for (const id of ["a", "b"]) {
			const usage = calls.filter(
				({ data }) =>
					data?.auth_index === id &&
					typeof data?.url === "string" &&
					data.url.endsWith("/usage"),
			);
			expect(usage).toHaveLength(1);
			expect(usage[0].data?.method).toBe("GET");
			expect(
				(usage[0].data?.header as Record<string, string>)?.Authorization,
			).toBe("Bearer $TOKEN$");
		}
		expect(readFileSync(path, "utf8")).not.toContain("private");
		resetStores();
		expect(proxyUsageAccounts()).toEqual(views);
		// A failed subsequent read must not relabel the previous balance as fresh.
		const cached = JSON.parse(readFileSync(path, "utf8"));
		cached.fetchedAt = Date.now() - 6 * 60_000;
		writeFileSync(path, JSON.stringify(cached));
		proxyState.usage = {};
		resetStores();
		await refreshProxySnapshot(() => {});
		for (const view of proxyUsageAccounts())
			expect(view.creditBalance).toBeUndefined();
	},
);

test("shows a disabled account with no quota or cached reset data as unknown", async () => {
	configureProxyEnv();
	proxyState.credentials = {
		files: [{ provider: "codex", auth_index: "a", disabled: true }],
	};
	await refreshProxySnapshot(() => {});
	expect(proxyUsageBadges()).toEqual(["\uF120 ? !"]);
	resetStores();
	expect(proxyUsageAccounts()[0]).toMatchObject({
		disabled: true,
		summary: "?",
	});
});

test("retries an empty account snapshot after one minute instead of five", async () => {
	configureProxyEnv();
	const source = createHash("sha256")
		.update("https://proxy.example.test\0test-key")
		.digest("hex");
	writeFileSync(
		path,
		JSON.stringify({
			source,
			fetchedAt: Date.now() - 30_000,
			accounts: [],
		}),
	);
	proxyState.credentials = { files: [account("a", 47)] };

	await refreshProxySnapshot(() => {});
	expect(JSON.parse(readFileSync(path, "utf8")).accounts).toHaveLength(0);
	writeFileSync(
		path,
		JSON.stringify({
			source,
			fetchedAt: Date.now() - 2 * 60_000,
			accounts: [],
		}),
	);
	resetStores();
	await refreshProxySnapshot(() => {});
	expect(proxyUsageBadges()).toEqual([
		expect.stringMatching(/^\uF120 S20% \(2h\)\/W47% \(2d\)$/),
	]);
	expect(JSON.parse(readFileSync(path, "utf8")).accounts).toHaveLength(1);
});

test("a fresh management snapshot does not mark an older, unexpired quota stale", () => {
	configureProxyEnv();
	const now = Date.now();
	const source = createHash("sha256")
		.update("https://proxy.example.test\0test-key")
		.digest("hex");
	writeFileSync(
		path,
		JSON.stringify({
			source,
			fetchedAt: now,
			accounts: [
				{
					provider: "codex",
					identity: createHash("sha256").update("id").digest("hex"),
					observedAt: now - 35 * 60_000,
					scope: {
						weeklyPercentUsed: 100,
						weeklyResetAt: now + 12 * 60 * 60_000,
					},
				},
			],
		}),
	);
	expect(proxyUsageBadges()).toEqual([
		expect.stringMatching(/^\uF120 100% \(12h\)$/),
	]);
});

test.each([
	[7.5, false],
	[9, true],
] as const)(
	"warns after the grace period for a %s-minute proxy snapshot, then hides expired cache",
	(ageMinutes, stale) => {
		configureProxyEnv();
		const source = createHash("sha256")
			.update("https://proxy.example.test\0test-key")
			.digest("hex");
		const now = Date.now();
		const identity = createHash("sha256").update("id").digest("hex");
		writeFileSync(
			path,
			JSON.stringify({
				source,
				fetchedAt: now - ageMinutes * 60_000,
				accounts: [
					{
						provider: "codex",
						identity,
						observedAt: now - ageMinutes * 60_000,
						scope: { weeklyPercentUsed: 90 },
					},
				],
			}),
		);
		expect(proxyUsageBadges()[0]).toMatch(stale ? /90% !$/ : /90%$/);
		writeFileSync(
			path,
			JSON.stringify({
				source,
				fetchedAt: now - 16 * 60_000,
				accounts: [
					{
						provider: "codex",
						identity,
						observedAt: now - 16 * 60_000,
						scope: { weeklyPercentUsed: 90 },
					},
				],
			}),
		);
		resetStores();
		expect(proxyUsageBadges()).toEqual([]);
		delete env.CLIPROXYAPI_MANAGEMENT_KEY;
		expect(proxyUsageBadges()).toEqual([]);
	},
);

function nativeProxyFixture() {
	configureProxyEnv({ CLIPROXYAPI_MANAGEMENT_KEY: "test-management-key" });
	proxyState.credentials = { files: [account("a", 47), account("b", 83)] };
	let credential: AuthCredentialLike = {
		type: "oauth",
		access: "native-access-secret",
		refresh: "native-refresh-secret",
		clientId: "oaiapp_native-registration",
		scopes: ["chatgpt.tokens.use.direct"],
	};
	const ctx: ProviderUsageContext = {
		model: { provider: "openai" },
		readStoredCredential: (provider) =>
			provider === "openai" ? credential : undefined,
		modelRegistry: {
			isUsingOAuth: () => credential.type === "oauth",
			getProviderAuthStatus: (provider) => ({
				configured: provider === "openai",
				source: credential.type === "oauth" ? "OAuth" : "API key",
			}),
			getProviderAuth: async () => ({
				auth: {
					apiKey: credential.type === "oauth" ? credential.access : "api-key",
				},
			}),
		},
	};
	const apps = (a: unknown, b: unknown) => {
		proxyState.apps = Object.fromEntries(
			[
				["a", a],
				["b", b],
			].map(([key, body]) => [
				key,
				{
					status_code: body === undefined ? 403 : 200,
					body: JSON.stringify(body ?? {}),
				},
			]),
		);
	};
	apps({ items: [{ id: "oaiapp_native-registration" }] }, { items: [] });
	const requests = () => proxyState.requests;
	return {
		ctx,
		apps,
		requests,
		setCredential: (value: AuthCredentialLike) => {
			credential = value;
		},
	};
}

test("native OpenAI reuses matched proxy plan quota without sending native credentials or caching raw registrations", async () => {
	const { ctx, requests } = nativeProxyFixture();
	const fetchSpy = vi
		.spyOn(globalThis, "fetch")
		.mockRejectedValue(new Error("Unexpected direct request"));
	const targets = await discoverProviderUsageTargetsAsync(ctx);
	expect(targets).toEqual([
		{ providerId: "openai", authKind: "oauth", active: true },
	]);
	await refreshProviderUsage(ctx, targets, () => {});
	expect(formatProviderUsage(targets, true)).toContain("W47%");
	const matched = proxyUsageAccounts().find(
		({ key }) => key === createHash("sha256").update("a").digest("hex"),
	);
	expect(formatDirectProviderUsage(targets)).toBe("");
	expect(formatProviderUsage(targets, true)).toBe(
		`\u{F0004} \uF120 ${matched?.summary}`,
	);
	expect(formatDirectProviderUsage(targets)).not.toContain("83%");
	expect(proxyUsageAccounts()).toHaveLength(2);
	expect(fetchSpy).not.toHaveBeenCalled();
	const calls = [...requests()];
	expect(
		calls.filter(
			(r) =>
				typeof r.data?.url === "string" &&
				r.data.url.endsWith("/chatpass/apps"),
		),
	).toHaveLength(2);
	expect(
		calls.filter(
			(r) => typeof r.data?.url === "string" && r.data.url.endsWith("/usage"),
		),
	).toHaveLength(2);
	for (const call of calls.filter((r) => r.data)) {
		expect(call.data?.method).toBe("GET");
		expect((call.data?.header as Record<string, string>)?.Authorization).toBe(
			"Bearer $TOKEN$",
		);
	}
	for (const text of [JSON.stringify(calls), readFileSync(path, "utf8")]) {
		expect(text).not.toContain("native-access-secret");
		expect(text).not.toContain("native-refresh-secret");
		expect(text).not.toContain("oaiapp_native-registration");
	}
	await refreshProviderUsage(ctx, targets, () => {});
	expect(requests()).toHaveLength(calls.length);
	// Another process (including the standalone CLI) can use the same mapping.
	resetStores();
	const standalone = await discoverProviderUsageTargetsAsync({
		...ctx,
		model: undefined,
	});
	await refreshProviderUsage(
		{ ...ctx, model: undefined },
		standalone,
		() => {},
	);
	expect(formatDirectProviderUsage(standalone)).toBe("");
	expect(formatProviderUsage(standalone)).toContain("W47%");
	expect(requests()).toHaveLength(calls.length);
});

test.each([
	["missing", { items: [] }, { items: [] }],
	[
		"duplicate across accounts",
		{ items: [{ id: "oaiapp_native-registration" }] },
		{ items: [{ id: "oaiapp_native-registration" }] },
	],
	[
		"duplicate within account",
		{
			items: [
				{ id: "oaiapp_native-registration" },
				{ id: "oaiapp_native-registration" },
			],
		},
		{ items: [] },
	],
	[
		"failed other account",
		{ items: [{ id: "oaiapp_native-registration" }] },
		undefined,
	],
	[
		"paginated",
		{ items: [{ id: "oaiapp_native-registration" }], has_more: true },
		{ items: [] },
	],
	[
		"unknown pagination",
		{ items: [{ id: "oaiapp_native-registration" }], next_page: "page2" },
		{ items: [] },
	],
	[
		"malformed",
		{ items: [{ name: "not-an-id" }, { id: "oaiapp_native-registration" }] },
		{ items: [] },
	],
])(
	"native association fails closed on %s registration data, preserving proxy badges",
	async (_reason, a, b) => {
		const { ctx, apps } = nativeProxyFixture();
		apps(a, b);
		const targets = await discoverProviderUsageTargetsAsync(ctx);
		await refreshProviderUsage(ctx, targets, () => {});
		expect(formatDirectProviderUsage(targets)).toBe("\u{F0004} ?");
		expect(proxyUsageAccounts()).toHaveLength(2);
	},
);

test("native auth changes cannot reuse another registration's quota or fall back to stored OAuth after runtime overrides", async () => {
	const { ctx, setCredential } = nativeProxyFixture();
	const targets = await discoverProviderUsageTargetsAsync(ctx);
	await refreshProviderUsage(ctx, targets, () => {});
	expect(formatProviderUsage(targets, true)).toContain("W47%");
	// Logging out prunes the process-local proxy binding so re-enabling does not
	// reuse the previous verified binding before async auth verification finishes.
	const loggedOutCtx: ProviderUsageContext = {
		...ctx,
		model: undefined,
		readStoredCredential: () => undefined,
		modelRegistry: {
			...ctx.modelRegistry,
			getAvailable: async () => [],
			getProviderAuthStatus: () => ({ configured: false }),
		},
	};
	expect(await discoverProviderUsageTargetsAsync(loggedOutCtx)).toEqual([]);
	expect(formatDirectProviderUsage(targets)).toBe("\u{F0004} ?");
	await refreshProviderUsage(ctx, targets, () => {});
	expect(formatProviderUsage(targets, true)).toContain("W47%");
	// An older slow discovery settling out of order must not prune bindings established by a newer discovery.
	let resolveStaleDiscovery!: (models: { provider: string }[]) => void;
	const staleDiscoveryCtx: ProviderUsageContext = {
		...loggedOutCtx,
		modelRegistry: {
			...loggedOutCtx.modelRegistry,
			getAvailable: () =>
				new Promise((resolve) => {
					resolveStaleDiscovery = resolve;
				}),
		},
	};
	const staleDiscovery = discoverProviderUsageTargetsAsync(staleDiscoveryCtx);
	await discoverProviderUsageTargetsAsync(ctx);
	await refreshProviderUsage(ctx, targets, () => {});
	resolveStaleDiscovery([]);
	await staleDiscovery;
	expect(formatProviderUsage(targets, true)).toContain("W47%");
	setCredential({
		type: "oauth",
		access: "different-access",
		clientId: "oaiapp_other",
		scopes: ["chatgpt.tokens.use.direct"],
	});
	await refreshProviderUsage(ctx, targets, () => {});
	expect(formatDirectProviderUsage(targets)).toBe("\u{F0004} ?");
	setCredential({
		type: "oauth",
		access: "stored-access",
		clientId: "oaiapp_native-registration",
		scopes: ["chatgpt.tokens.use.direct"],
	});
	if (ctx.modelRegistry)
		ctx.modelRegistry.getProviderAuth = async () => ({
			auth: { apiKey: "runtime-api-key" },
		});
	await refreshProviderUsage(ctx, targets, () => {});
	expect(formatDirectProviderUsage(targets)).toBe("\u{F0004} ?");
});

test("native discovery upgrades a fresh proxy snapshot without registration data only once", async () => {
	const { ctx, requests } = nativeProxyFixture();
	await refreshProxySnapshot(() => {});
	expect(
		requests().some(
			(r) =>
				typeof r.data?.url === "string" &&
				r.data.url.endsWith("/chatpass/apps"),
		),
	).toBe(false);
	const targets = await discoverProviderUsageTargetsAsync(ctx);
	await Promise.all([
		refreshProviderUsage(ctx, targets, () => {}),
		refreshProviderUsage(ctx, targets, () => {}),
	]);
	expect(formatProviderUsage(targets, true)).toContain("W47%");
	expect(
		requests().filter(
			(r) =>
				typeof r.data?.url === "string" &&
				r.data.url.endsWith("/chatpass/apps"),
		),
	).toHaveLength(2);
});

test.each([
	{ type: "api_key" },
	{ type: "oauth", access: "legacy-token" },
	{
		type: "oauth",
		access: "native-token",
		clientId: "oaiapp_native-registration",
		scopes: ["openid"],
	},
] satisfies AuthCredentialLike[])(
	"does not request app lists for unverified native grants: %j",
	async (credential) => {
		const { ctx, setCredential, requests } = nativeProxyFixture();
		setCredential(credential);
		const targets = await discoverProviderUsageTargetsAsync(ctx);
		await refreshProviderUsage(ctx, targets, () => {});
		expect(
			requests().some(
				(r) =>
					typeof r.data?.url === "string" &&
					r.data.url.endsWith("/chatpass/apps"),
			),
		).toBe(false);
		expect(formatDirectProviderUsage(targets)).not.toContain("47%");
		expect(proxyUsageAccounts()).toHaveLength(2);
	},
);

test("waits across multi-second lock contention and does not mark contended refreshes as stale errors", async () => {
	configureProxyEnv();
	proxyState.credentials = { files: [account("a", 47)] };
	await refreshProxySnapshot(() => {});
	const cached = JSON.parse(readFileSync(path, "utf8"));
	cached.fetchedAt = Date.now() - 6 * 60_000;
	writeFileSync(path, JSON.stringify(cached));
	resetStores();

	// Hold the real refresh lock across multiple retry intervals, then publish a fresh snapshot.
	let releasePeer!: () => void;
	let peerAcquired!: () => void;
	const peerReady = new Promise<void>((resolve) => {
		peerAcquired = resolve;
	});
	const peerCache = createSharedSnapshotCache<unknown>({
		filename: "cliproxy-usage.json",
		envOverride: "PI_CLIPROXY_USAGE_CACHE_PATH",
		env: { PI_CLIPROXY_USAGE_CACHE_PATH: path },
		parse: (raw) => raw,
	});
	const peerRefresh = peerCache.runLeasedRefresh(() => {
		peerAcquired();
		return new Promise<void>((resolve) => {
			releasePeer = resolve;
		});
	});
	await peerReady;
	const updates = vi.fn();
	const waiting = refreshProxySnapshot(updates);
	await new Promise((resolve) => setTimeout(resolve, 250));
	writeFileSync(
		path,
		JSON.stringify({
			...cached,
			fetchedAt: Date.now(),
		}),
	);
	releasePeer();
	await Promise.all([peerRefresh, waiting]);
	expect(updates).toHaveBeenCalledOnce();
	expect(proxyUsageAccounts()[0]?.stale).toBe(false);

	// Even if lock acquisition exhausts ELOCKED retries, keep grace-window data
	// non-stale, avoid cascading queued waiters, and leave the next call unthrottled.
	const graceCached = JSON.parse(readFileSync(path, "utf8"));
	graceCached.fetchedAt = Date.now() - 6 * 60_000;
	writeFileSync(path, JSON.stringify(graceCached));
	resetStores();
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	lockOverride = vi
		.fn<SharedCacheLockFn>()
		.mockRejectedValue(Object.assign(new Error("locked"), { code: "ELOCKED" }));
	const firstContended = refreshProxySnapshot(() => {});
	const joinedContended = refreshProxySnapshot(() => {});
	await vi.advanceTimersByTimeAsync(60_000);
	await Promise.all([firstContended, joinedContended]);
	expect(proxyState.requests.length).toBe(3); // No extra network calls while contended.
	expect(proxyUsageAccounts()[0]?.stale).toBe(false);

	// Because contention clears the throttle, the next call can immediately refresh.
	vi.useRealTimers();
	lockOverride = undefined;
	const refreshed = vi.fn();
	await refreshProxySnapshot(refreshed);
	expect(refreshed).toHaveBeenCalledOnce();
	expect(proxyUsageAccounts()[0]?.stale).toBe(false);

	// Non-contention lock errors (e.g. EACCES) must fail, notify both leader and
	// joined waiters, and throttle subsequent retries.
	const errorCached = JSON.parse(readFileSync(path, "utf8"));
	errorCached.fetchedAt = Date.now() - 6 * 60_000;
	writeFileSync(path, JSON.stringify(errorCached));
	resetStores();
	let rejectLock!: (error: Error) => void;
	let lockEntered!: () => void;
	const lockReady = new Promise<void>((resolve) => {
		lockEntered = resolve;
	});
	const eaccesLock = vi.fn<SharedCacheLockFn>().mockImplementationOnce(
		() =>
			new Promise((_resolve, reject) => {
				rejectLock = reject;
				lockEntered();
			}),
	);
	lockOverride = eaccesLock;
	const failedUpdates = vi.fn();
	const joinedFailedUpdates = vi.fn();
	const failedLeader = refreshProxySnapshot(failedUpdates);
	const failedWaiter = refreshProxySnapshot(joinedFailedUpdates);
	await lockReady;
	rejectLock(Object.assign(new Error("permission denied"), { code: "EACCES" }));
	await Promise.all([failedLeader, failedWaiter]);
	expect(failedUpdates).toHaveBeenCalledOnce();
	expect(joinedFailedUpdates).toHaveBeenCalledOnce();
	expect(proxyUsageAccounts()[0]?.stale).toBe(true);
	await refreshProxySnapshot(() => {});
	expect(eaccesLock).toHaveBeenCalledTimes(1);

	// Contention after a failed refresh's cooldown must keep the failure warning visible
	// while still allowing an immediate subsequent retry.
	const now = Date.now();
	vi.spyOn(Date, "now").mockReturnValue(now + 65_000);
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	lockOverride = vi
		.fn<SharedCacheLockFn>()
		.mockRejectedValue(Object.assign(new Error("locked"), { code: "ELOCKED" }));
	const pendingContended = refreshProxySnapshot(() => {});
	await vi.advanceTimersByTimeAsync(60_000);
	await pendingContended;
	expect(proxyUsageAccounts()[0]?.stale).toBe(true);
	vi.useRealTimers();
	lockOverride = undefined;
	const recovered = vi.fn();
	await refreshProxySnapshot(recovered);
	expect(recovered).toHaveBeenCalledOnce();
	expect(proxyUsageAccounts()[0]?.stale).toBe(false);
});

test("notifies a stricter waiter when a peer publishes a fresh snapshot during a weaker in-flight refresh", async () => {
	const { ctx } = nativeProxyFixture();
	const targets = await discoverProviderUsageTargetsAsync(ctx);
	await refreshProxySnapshot(() => {});
	const cached = JSON.parse(readFileSync(path, "utf8"));
	cached.fetchedAt = Date.now() - 6 * 60_000;
	delete cached.openaiRegistrations;
	writeFileSync(path, JSON.stringify(cached));
	resetStores();

	// Hold the real refresh lock while both a weaker and stricter native refresh wait.
	let releasePeer!: () => void;
	let peerAcquired!: () => void;
	const peerReady = new Promise<void>((resolve) => {
		peerAcquired = resolve;
	});
	const peerCache = createSharedSnapshotCache<unknown>({
		filename: "cliproxy-usage.json",
		envOverride: "PI_CLIPROXY_USAGE_CACHE_PATH",
		env: { PI_CLIPROXY_USAGE_CACHE_PATH: path },
		parse: (raw) => raw,
	});
	const peerRefresh = peerCache.runLeasedRefresh(() => {
		peerAcquired();
		return new Promise<void>((resolve) => {
			releasePeer = resolve;
		});
	});
	await peerReady;

	const weakerUpdates = vi.fn();
	const nativeUpdates = vi.fn();
	const first = refreshProxySnapshot(weakerUpdates);
	const second = refreshProviderUsage(ctx, targets, nativeUpdates);
	await new Promise((resolve) => setTimeout(resolve, 150));
	writeFileSync(
		path,
		JSON.stringify({
			...cached,
			fetchedAt: Date.now(),
			openaiRegistrations: {},
		}),
	);
	releasePeer();
	await Promise.all([peerRefresh, first, second]);
	expect(weakerUpdates).toHaveBeenCalledOnce();
	expect(nativeUpdates).toHaveBeenCalled();
});

test("aborts cache write without throwing or falsely marking fresh peer data stale if the refresh lease is compromised", async () => {
	configureProxyEnv();
	proxyState.credentials = { files: [account("a", 47)] };
	await refreshProxySnapshot(() => {});
	const cached = JSON.parse(readFileSync(path, "utf8"));
	cached.fetchedAt = Date.now() - 6 * 60_000;
	writeFileSync(path, JSON.stringify(cached));
	resetStores();

	const newerSnapshot = {
		...cached,
		fetchedAt: Date.now() - 10,
	};
	lockOverride = async (_p, options) => {
		lockOverride = undefined;
		writeFileSync(path, JSON.stringify(newerSnapshot));
		options.onCompromised(
			Object.assign(new Error("lock compromised"), { code: "ECOMPROMISED" }),
		);
		return async () => {};
	};
	const updates = vi.fn();
	await refreshProxySnapshot(updates);
	expect(updates).toHaveBeenCalledOnce();
	expect(proxyUsageAccounts()[0]?.stale).toBe(false);
	expect(JSON.parse(readFileSync(path, "utf8")).fetchedAt).toBe(
		newerSnapshot.fetchedAt,
	);
});

test("failed proxy refreshes enforce cooldown across stricter lookup modes", async () => {
	const { ctx } = nativeProxyFixture();
	const targets = await discoverProviderUsageTargetsAsync(ctx);
	proxyState.credentialsStatus = 401;

	await Promise.all([
		refreshProxySnapshot(() => {}),
		refreshProviderUsage(ctx, targets, () => {}),
	]);
	await refreshProviderUsage(ctx, targets, () => {});
	expect(proxyState.requests).toHaveLength(1);
});

test("retries transient management, upstream, and transport errors within a single attempt budget and fails fast on non-retryable errors", async () => {
	configureProxyEnv();
	proxyState.credentials = { files: [account("a", 47)] };
	proxyState.credentialsSequence = [503, 200];
	proxyState.usage = {
		a: [
			{ management_status: 503 },
			{ status_code: 503, body: "{}" },
			{
				status_code: 200,
				body: JSON.stringify({
					rate_limit: {
						primary_window: {
							used_percent: 61,
							limit_window_seconds: 604800,
							reset_at: Math.floor(Date.now() / 1000) + 3600,
						},
					},
				}),
			},
		],
	};
	await refreshProxySnapshot(() => {});
	expect(proxyUsageAccounts()).toHaveLength(1);
	expect(proxyUsageAccounts()[0]?.stale).toBe(false);
	expect(proxyUsageAccounts()[0]?.scope.weeklyPercentUsed).toBe(61);
	const usageRequests = proxyState.requests.filter(
		(entry) =>
			typeof entry.data?.url === "string" && entry.data.url.endsWith("/usage"),
	);
	expect(usageRequests).toHaveLength(3);

	// Non-retryable transport errors fail fast without retrying.
	resetStores();
	rmSync(path, { force: true });
	proxyState.requests = [];
	proxyState.credentialsSequence = undefined;
	proxyState.credentialsError = () =>
		new Error("CLIProxyAPI response exceeded size limit");
	await refreshProxySnapshot(() => {});
	expect(proxyState.requests).toHaveLength(1);
	expect(proxyUsageAccounts()).toEqual([]);

	// Retryable ProxyTransportError retries up to max attempts.
	resetStores();
	proxyState.requests = [];
	proxyState.credentialsError = () =>
		new ProxyTransportError("CLIProxyAPI request failed");
	await refreshProxySnapshot(() => {});
	expect(proxyState.requests).toHaveLength(3);

	// Exhausting the shared refresh budget aborts further retries immediately.
	resetStores();
	proxyState.requests = [];
	const perfTimes = [1_000, 2_000, 50_000];
	vi.spyOn(performance, "now").mockImplementation(
		() => perfTimes.shift() ?? 50_000,
	);
	await refreshProxySnapshot(() => {});
	expect(proxyState.requests).toHaveLength(1);
});

test("production curl adapter passes key on stdin, validates responses, and classifies exit codes through the store seam", async () => {
	const curlDir = mkdtempSync(join(tmpdir(), "cliproxy-curl-adapter-"));
	const originalPath = process.env.PATH;
	const capturePath = join(curlDir, "captured.json");
	const cachePath = join(curlDir, "cliproxy-usage.json");
	const fakeCurl = join(curlDir, "curl");
	writeFileSync(
		fakeCurl,
		`#!${process.execPath}
const fs = require("node:fs");
const config = fs.readFileSync(0, "utf8");
const argv = process.argv.slice(2);
const entries = fs.existsSync(${JSON.stringify(capturePath)})
  ? JSON.parse(fs.readFileSync(${JSON.stringify(capturePath)}, "utf8"))
  : [];
entries.push({ config, argv });
fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(entries));
const mode = process.env.CURL_ADAPTER_TEST_MODE || "ok";
if (mode === "oversized") {
  process.stdout.write("x".repeat(2 * 1024 * 1024 + 1024) + "\\n200");
  process.exit(0);
}
if (mode === "exit60") process.exit(60);
if (mode === "exit28") process.exit(28);
if (mode === "bad-status") {
  process.stdout.write("not-a-status");
  process.exit(0);
}
if (mode === "bad-json") {
  process.stdout.write("{invalid\\n200");
  process.exit(0);
}
const endpoint = argv[argv.length - 1] || "";
if (endpoint.endsWith("/v8/management/credentials")) {
  process.stdout.write(JSON.stringify({
    files: [{
      provider: "codex",
      auth_index: "idx-1",
      email: "user@example.test",
      account_id: "acct-1",
      status: "active",
      disabled: false,
    }],
  }) + "\\n200");
  process.exit(0);
}
const usageBody = JSON.stringify({
  plan_type: "plus",
  rate_limit: {
    primary_window: { used_percent: 25 },
    secondary_window: { used_percent: 40 },
  },
});
process.stdout.write(JSON.stringify({ status_code: 200, body: usageBody }) + "\\n200");
`,
	);
	chmodSync(fakeCurl, 0o755);
	process.env.PATH = `${curlDir}:${originalPath ?? ""}`;
	const curlEnv: NodeJS.ProcessEnv = {
		CLIPROXYAPI_BASE_URL: "https://proxy.example.test/v1",
		CLIPROXYAPI_MANAGEMENT_KEY: "private-stdin-key",
		PI_CLIPROXY_USAGE_CACHE_PATH: cachePath,
	};
	const runRefresh = async (mode: string) => {
		rmSync(capturePath, { force: true });
		rmSync(cachePath, { force: true });
		process.env.CURL_ADAPTER_TEST_MODE = mode;
		const curlStore = createProxyUsageStore({ env: curlEnv });
		await curlStore.refresh(() => {});
		const calls = JSON.parse(readFileSync(capturePath, "utf8")) as Array<{
			config: string;
			argv: string[];
		}>;
		return { calls, entries: curlStore.resolveRenderEntries().entries };
	};
	try {
		const ok = await runRefresh("ok");
		expect(ok.entries).toHaveLength(1);
		expect(ok.entries[0]?.account.scope.weeklyPercentUsed).toBe(40);
		expect(ok.calls.length).toBeGreaterThanOrEqual(2);
		for (const call of ok.calls) {
			expect(call.config).toContain(
				'header = "Authorization: Bearer private-stdin-key"',
			);
			expect(JSON.stringify(call.argv)).not.toContain("private-stdin-key");
		}
		expect(
			ok.calls.some((call) => call.config.includes('request = "POST"')),
		).toBe(true);

		// Oversized, permanent TLS error (exit 60), bad status, and bad JSON fail fast (1 attempt).
		for (const mode of ["oversized", "exit60", "bad-status", "bad-json"]) {
			const res = await runRefresh(mode);
			expect(res.calls).toHaveLength(1);
			expect(res.entries).toHaveLength(0);
		}

		// Transient curl timeout (exit 28) is classified as retryable and retried 3 times.
		const retried = await runRefresh("exit28");
		expect(retried.calls).toHaveLength(3);
		expect(retried.entries).toHaveLength(0);
	} finally {
		delete process.env.CURL_ADAPTER_TEST_MODE;
		if (originalPath === undefined) delete process.env.PATH;
		else process.env.PATH = originalPath;
		rmSync(curlDir, { recursive: true, force: true });
	}
});

test("associations stay grouped across grace and stale windows until expiry or base path change", async () => {
	const start = Date.now();
	let clock = start;
	vi.spyOn(Date, "now").mockImplementation(() => clock);
	const { ctx } = nativeProxyFixture();
	const targets = await discoverProviderUsageTargetsAsync(ctx);
	await refreshProviderUsage(ctx, targets, () => {});
	expect(formatProviderUsage(targets, true)).toContain("W47%");
	env.CLIPROXYAPI_BASE_URL = "https://proxy.example.test/another-installation";
	expect(formatDirectProviderUsage(targets)).toBe("\u{F0004} ?");
	env.CLIPROXYAPI_BASE_URL = "https://proxy.example.test/";

	// Within grace window (6m): grouped and fresh.
	clock = start + 6 * 60_000;
	expect(formatDirectProviderUsage(targets)).toBe("");
	expect(formatProviderUsage(targets, true)).toMatch(
		/^\u{F0004} \uF120 .*W47%[^!]*$/u,
	);

	// Past grace window but before expiry (9m): still grouped, marked stale.
	clock = start + 9 * 60_000;
	expect(formatDirectProviderUsage(targets)).toBe("");
	expect(formatProviderUsage(targets, true)).toMatch(
		/^\u{F0004} \uF120 .*W47%.* !$/u,
	);
	expect(proxyUsageAccounts()).toHaveLength(2);

	// Past expiry (16m): ungrouped and hidden.
	clock = start + 16 * 60_000;
	expect(formatDirectProviderUsage(targets)).toBe("\u{F0004} ?");
	expect(proxyUsageAccounts()).toEqual([]);
});

test("a failed registration refresh invalidates association without hiding existing proxy quota", async () => {
	const { ctx, apps } = nativeProxyFixture();
	const targets = await discoverProviderUsageTargetsAsync(ctx);
	await refreshProviderUsage(ctx, targets, () => {});
	expect(formatProviderUsage(targets, true)).toContain("W47%");
	const cached = JSON.parse(readFileSync(path, "utf8"));
	cached.fetchedAt = Date.now() - 6 * 60_000;
	writeFileSync(path, JSON.stringify(cached));
	resetStores();
	apps(undefined, { items: [] });
	await refreshProviderUsage(ctx, targets, () => {});
	expect(formatDirectProviderUsage(targets)).toBe("\u{F0004} ?");
	expect(proxyUsageAccounts()).toHaveLength(2);
});

function legacyProxyFixture() {
	const fixture = nativeProxyFixture();
	let accountId = "private-account-a";
	const token = () =>
		`header.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } })).toString("base64url")}.signature`;
	const ctx: ProviderUsageContext = {
		model: { provider: "openai-codex" },
		readStoredCredential: (provider) =>
			provider === "openai-codex"
				? { type: "oauth", access: token() }
				: undefined,
		modelRegistry: {
			getProviderAuth: async () => ({ auth: { apiKey: token() } }),
		},
	};
	const files = (
		secondAccount = "private-account-b",
		disabled = false,
		withQuota = true,
	) => {
		proxyState.credentials = {
			files: [
				{
					...account("a", 47),
					disabled,
					...(withQuota ? {} : { quota: undefined }),
					id_token: { chatgpt_account_id: "private-account-a" },
				},
				{
					...account("b", 83),
					id_token: { chatgpt_account_id: secondAccount },
				},
			],
		};
	};
	files();
	const direct = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) =>
		Response.json(
			String(url).endsWith("/rate-limit-reset-credits")
				? { available_count: 4 }
				: {
						rate_limit: {
							primary_window: {
								used_percent: 91,
								limit_window_seconds: 604800,
								reset_at: Math.floor(Date.now() / 1000) + 86400,
							},
						},
					},
		),
	);
	return {
		...fixture,
		ctx,
		files,
		direct,
		setAccount: (value: string) => {
			accountId = value;
		},
	};
}

test("legacy Codex prefers matching proxy quota from a cold cache and does not fetch it again", async () => {
	const { ctx, direct, requests } = legacyProxyFixture();
	const targets = await discoverProviderUsageTargetsAsync(ctx);
	await refreshProviderUsage(ctx, targets, () => {});
	expect(direct).not.toHaveBeenCalled();
	expect(formatDirectProviderUsage(targets)).toBe("");
	const matched = proxyUsageAccounts().find(
		(a) => a.key === createHash("sha256").update("a").digest("hex"),
	);
	expect(formatProviderUsage(targets, true)).toBe(
		`\u{F0004} \uF120 ${matched?.summary}`,
	);
	expect(providerUsageProxyAccounts(targets)).toHaveLength(2);
	expect(
		requests().filter(
			(r) => typeof r.data?.url === "string" && r.data.url.endsWith("/usage"),
		),
	).toHaveLength(2);
	expect(
		requests().some(
			(r) =>
				typeof r.data?.url === "string" &&
				r.data.url.endsWith("/chatpass/apps"),
		),
	).toBe(false);
	const count = requests().length;
	await refreshProviderUsage(ctx, targets, () => {});
	expect(direct).not.toHaveBeenCalled();
	expect(requests()).toHaveLength(count);
	expect(readFileSync(path, "utf8")).not.toContain("private-account-");
});

test.each(["missing", "ambiguous", "unconfigured", "expired"])(
	"legacy Codex falls back to direct reads when proxy association is %s",
	async (reason) => {
		const { ctx, direct, files, setAccount } = legacyProxyFixture();
		if (reason === "missing") setAccount("not-enrolled");
		if (reason === "ambiguous") files("private-account-a");
		if (reason === "unconfigured") delete env.CLIPROXYAPI_MANAGEMENT_KEY;
		const targets = await discoverProviderUsageTargetsAsync(ctx);
		if (reason === "expired") {
			await refreshProviderUsage(ctx, targets, () => {});
			expect(direct).not.toHaveBeenCalled();
			const cached = JSON.parse(readFileSync(path, "utf8"));
			cached.fetchedAt = Date.now() - 16 * 60_000;
			writeFileSync(path, JSON.stringify(cached));
			resetStores();
			proxyState.credentialsStatus = 503;
		}
		await refreshProviderUsage(ctx, targets, () => {});
		expect(direct).toHaveBeenCalledTimes(2);
		expect(formatDirectProviderUsage(targets)).toBe("\u{F0004} 91% (1d ↻4)");
	},
);

test("legacy Codex falls back to fresher direct quota in the same grouped entry when proxy refresh fails", async () => {
	const { ctx, direct } = legacyProxyFixture();
	const targets = await discoverProviderUsageTargetsAsync(ctx);
	await refreshProviderUsage(ctx, targets, () => {});
	expect(direct).not.toHaveBeenCalled();

	// Mark the cached proxy snapshot due for refresh and fail the management endpoint.
	const cached = JSON.parse(readFileSync(path, "utf8"));
	const old = Date.now() - 6 * 60_000;
	cached.fetchedAt = old;
	for (const entry of cached.accounts) entry.observedAt = old;
	writeFileSync(path, JSON.stringify(cached));
	resetStores();
	proxyState.credentialsStatus = 503;

	await refreshProviderUsage(ctx, targets, () => {});
	expect(direct).toHaveBeenCalledTimes(2);
	expect(formatDirectProviderUsage(targets)).toBe("");
	expect(formatProviderUsage(targets, true)).toBe(
		"\u{F0004} \uF120 91% (1d ↻4)",
	);
	expect(providerUsageProxyAccounts(targets)).toHaveLength(2);
});

test("a matched disabled account with missing proxy quota uses direct fallback in the same single account entry", async () => {
	const { ctx, direct, files } = legacyProxyFixture();
	files("private-account-b", true, false);
	const targets = await discoverProviderUsageTargetsAsync(ctx);
	await refreshProviderUsage(ctx, targets, () => {});
	expect(direct).toHaveBeenCalledTimes(2);
	expect(formatDirectProviderUsage(targets)).toBe("");
	const accounts = providerUsageProxyAccounts(targets);
	expect(accounts).toHaveLength(2);
	const matched = accounts.find((a) => a.disabled);
	expect(matched?.summary).toBe("91% (1d ↻4)");
	expect(matched?.scope.availableResets).toBe(4);
	expect(matched?.quotaLookupFailed).toBe(false);
	expect(formatProviderUsage(targets, true)).toBe(
		"\u{F0004} \uF120 91% (1d ↻4)",
	);
});

test("legacy account switches cannot keep the previous proxy association", async () => {
	const { ctx, direct, setAccount } = legacyProxyFixture();
	const targets = await discoverProviderUsageTargetsAsync(ctx);
	await refreshProviderUsage(ctx, targets, () => {});
	expect(formatProviderUsage(targets, true)).toContain("W47%");
	setAccount("private-account-b");
	await refreshProviderUsage(ctx, targets, () => {});
	expect(formatProviderUsage(targets, true)).toContain("W83%");
	expect(formatProviderUsage(targets, true)).not.toContain("47%");
	expect(direct).not.toHaveBeenCalled();
	setAccount("not-enrolled");
	await refreshProviderUsage(ctx, targets, () => {});
	expect(direct).toHaveBeenCalledTimes(2);
	expect(formatDirectProviderUsage(targets)).toContain("91%");
});

test.each(["native", "legacy"])(
	"merged %s account styles each route icon independently and keeps active-only usage",
	async (provider) => {
		const { ctx } =
			provider === "native" ? nativeProxyFixture() : legacyProxyFixture();
		const targets = await discoverProviderUsageTargetsAsync(ctx);
		await refreshProviderUsage(ctx, targets, () => {});
		const summary = proxyUsageAccounts().find(
			(a) => a.key === createHash("sha256").update("a").digest("hex"),
		)?.summary;
		const theme = {
			fg: (_color: string, text: string) => `<dim>${text}</dim>`,
		};
		const active = (text: string) => `<active>${text}</active>`;
		const render = (proxy: boolean, activeOnly = false) =>
			renderProviderUsage(targets, {
				theme,
				activeOnly,
				renderActive: active,
				activeProxy: proxy,
			});
		expect(render(false)).toContain(
			`<active>\u{F0004}</active> <dim>\uF120</dim> <active>${summary}</active>`,
		);
		expect(render(false, true)).not.toContain("83%");
		targets[0].active = false;
		expect(render(true)).toContain(
			`<dim>\u{F0004}</dim> <active>\uF120</active> <active>${summary}</active>`,
		);
		expect(render(true)).toContain(
			"<active>\uF120 S20% (2h)/W83% (2d)</active>",
		);
		expect(render(false)).toContain(
			`<dim>\u{F0004}</dim> <dim>\uF120</dim> <dim>${summary}</dim>`,
		);
		expect(render(false, true)).toBeUndefined();
		expect(formatDirectProviderUsage(targets)).toBe("");
	},
);

test("a disabled proxy route does not dim an active direct OpenAI route", async () => {
	const { ctx, files } = legacyProxyFixture();
	files("private-account-b", true);
	const targets = await discoverProviderUsageTargetsAsync(ctx);
	await refreshProviderUsage(ctx, targets, () => {});
	const render = (proxy: boolean) =>
		renderProviderUsage(targets, {
			theme: { fg: (_color, text) => `<dim>${text}</dim>` },
			activeOnly: false,
			renderActive: (text) => `<active>${text}</active>`,
			activeProxy: proxy,
		});
	expect(render(false)).toContain(
		"<active>\u{F0004}</active> <dim>\uF120</dim> <active>S20%",
	);
	targets[0].active = false;
	expect(render(true)).toContain(
		"<dim>\u{F0004}</dim> <dim>\uF120</dim> <dim>S20%",
	);
});

test("legacy association upgrades an older fresh proxy cache before considering direct fallback", async () => {
	const { ctx, direct, requests } = legacyProxyFixture();
	await refreshProxySnapshot(() => {});
	const cached = JSON.parse(readFileSync(path, "utf8"));
	delete cached.codexAccounts;
	writeFileSync(path, JSON.stringify(cached));
	resetStores();
	const before = requests().length;
	const targets = await discoverProviderUsageTargetsAsync(ctx);
	await refreshProviderUsage(ctx, targets, () => {});
	expect(direct).not.toHaveBeenCalled();
	expect(formatDirectProviderUsage(targets)).toBe("");
	expect(requests().length).toBeGreaterThan(before);
	const after = requests().length;
	await refreshProviderUsage(ctx, targets, () => {});
	expect(requests()).toHaveLength(after);
	expect(direct).not.toHaveBeenCalled();
});

test("cold leased refresh does not fall back to reading a different cache path when env changes", async () => {
	configureProxyEnv();
	proxyState.credentials = { files: [account("fresh", 15)] };
	await refreshProxySnapshot(() => {});
	const otherPath = join(directory, "other-usage.json");
	writeFileSync(otherPath, readFileSync(path, "utf8"));
	rmSync(path);
	resetStores();
	proxyState.credentials = { files: [account("reloaded", 42)] };

	let releasePeer!: () => void;
	let peerAcquired!: () => void;
	const peerReady = new Promise<void>((resolve) => {
		peerAcquired = resolve;
	});
	const peerCache = createSharedSnapshotCache<unknown>({
		filename: "cliproxy-usage.json",
		envOverride: "PI_CLIPROXY_USAGE_CACHE_PATH",
		env: { PI_CLIPROXY_USAGE_CACHE_PATH: path },
		parse: (raw) => raw,
	});
	const peerRefresh = peerCache.runLeasedRefresh(() => {
		peerAcquired();
		return new Promise<void>((resolve) => {
			releasePeer = resolve;
		});
	});
	await peerReady;

	const waiting = refreshProxySnapshot(() => {});
	await new Promise((resolve) => setTimeout(resolve, 30));
	env.PI_CLIPROXY_USAGE_CACHE_PATH = otherPath;
	releasePeer();
	await Promise.all([peerRefresh, waiting]);

	const written = JSON.parse(readFileSync(path, "utf8"));
	expect(written.accounts[0]?.scope?.weeklyPercentUsed).toBe(42);
	expect(
		JSON.parse(readFileSync(otherPath, "utf8")).accounts[0]?.scope
			?.weeklyPercentUsed,
	).toBe(15);
});

test("codex target reconciliation preserves existing links on undefined and clears on explicit cleared or error", async () => {
	const targetKey = "openai-codex:oauth";
	const codexAccountId = "acct-codex-1";
	configureProxyEnv();
	proxyState.credentials = {
		files: [
			{
				...account("codex", 22),
				id_token: { chatgpt_account_id: codexAccountId },
			},
		],
	};
	const proxyStore = createProxyUsageStore({
		env,
		requestProxy,
	});
	const target = { targetKey, family: "openai-codex", active: true };

	await proxyStore.refresh(() => {}, {
		codexTargets: [
			{
				targetKey,
				resolve: async () => ({
					kind: "resolved",
					codexAccountId,
					refreshDirect: async () => {},
				}),
			},
		],
	});
	expect(
		proxyStore.resolveRenderEntries([target]).linkedTargetKeys.has(targetKey),
	).toBe(true);

	const onSupersededUpdate = vi.fn();
	await proxyStore.refresh(onSupersededUpdate, {
		codexTargets: [
			{
				targetKey,
				resolve: async () => undefined,
			},
		],
	});
	expect(onSupersededUpdate).not.toHaveBeenCalled();
	expect(
		proxyStore.resolveRenderEntries([target]).linkedTargetKeys.has(targetKey),
	).toBe(true);

	const onClearedUpdate = vi.fn();
	await proxyStore.refresh(onClearedUpdate, {
		codexTargets: [
			{
				targetKey,
				resolve: async () => {
					throw new Error("boom");
				},
			},
		],
	});
	expect(onClearedUpdate).toHaveBeenCalledTimes(1);
	expect(
		proxyStore.resolveRenderEntries([target]).linkedTargetKeys.has(targetKey),
	).toBe(false);
});

test("refresh still notifies native consumers when a codex direct fallback rejects", async () => {
	configureProxyEnv();
	const proxyStore = createProxyUsageStore({
		env,
		requestProxy,
	});
	const nativeTarget = {
		targetKey: "openai:oauth",
		expectedId: "native-client-1",
		resolveId: async () => "native-client-1",
	};

	// Warm the native binding and fresh snapshot so only the trailing native notification fires.
	await proxyStore.refresh(() => {}, {
		nativeTargets: [nativeTarget],
	});

	const onUpdate = vi.fn(() => {
		throw new Error("disposed footer listener");
	});
	await expect(
		proxyStore.refresh(onUpdate, {
			nativeTargets: [nativeTarget],
			codexTargets: [
				{
					targetKey: "openai-codex:oauth",
					resolve: async () => ({
						kind: "resolved",
						codexAccountId: "acct-unmatched",
						refreshDirect: async () => {
							throw new Error("direct fallback failed");
						},
					}),
				},
			],
		}),
	).rejects.toThrow("direct fallback failed");

	expect(onUpdate).toHaveBeenCalledTimes(1);
});

test("throwing onUpdate during native reconciliation does not abort proxy refresh or codex direct fallback", async () => {
	configureProxyEnv();
	proxyState.credentials = {
		files: [account("codex", 35)],
	};
	const proxyStore = createProxyUsageStore({
		env,
		requestProxy,
	});
	const refreshDirect = vi.fn(async (_bindingChanged, notify) => {
		notify();
	});
	const onUpdate = vi.fn(() => {
		throw new Error("disposed footer listener");
	});

	await expect(
		proxyStore.refresh(onUpdate, {
			nativeTargets: [
				{
					targetKey: "openai:oauth",
					expectedId: "native-client-1",
					resolveId: async () => "native-client-1",
				},
			],
			codexTargets: [
				{
					targetKey: "openai-codex:oauth",
					resolve: async () => ({
						kind: "resolved",
						codexAccountId: "acct-unmatched",
						refreshDirect,
					}),
				},
			],
		}),
	).resolves.toBeUndefined();

	expect(refreshDirect).toHaveBeenCalledTimes(1);
	expect(proxyStore.resolveRenderEntries().entries).toHaveLength(1);
	expect(onUpdate.mock.calls.length).toBeGreaterThanOrEqual(3);
});
