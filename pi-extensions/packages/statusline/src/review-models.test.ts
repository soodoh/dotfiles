import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	ExtensionAPI,
	ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { afterEach, expect, test, vi } from "vitest";
import { registerReviewModels } from "./review-models";

const copilot = {
	provider: "github-copilot",
	id: "candidate",
	reasoning: true,
};
const codex = { provider: "openai-codex", id: "candidate", reasoning: true };
const openai = { provider: "openai", id: "candidate", reasoning: true };
const vertex = { provider: "google-vertex", id: "candidate", reasoning: true };
const other = { provider: "google-vertex", id: "outside", reasoning: true };
const PROXY = "https://proxy.example";
const proxied = {
	provider: "cliproxyapi",
	id: "gpt-sol",
	reasoning: true,
	baseUrl: `${PROXY}/backend-api/`,
};
const unknownProxied = { ...proxied, id: "not-in-catalog" };
const modelId = (model: { provider: string; id: string }) =>
	`${model.provider}/${model.id}`;

const tempDirs: string[] = [];

/** The usage service's snapshot; review gating only reads it. */
function seedSnapshot(usage?: { copilot?: number; openai?: number }): string {
	const dir = mkdtempSync(join(tmpdir(), "review-models-test-"));
	tempDirs.push(dir);
	const path = join(dir, "snapshot.json");
	const provider = (id: string, usedPercent?: number) => ({
		id,
		icon: "x",
		auth: "ok",
		brief: "",
		baseUrls: [],
		usedPercent,
	});
	writeFileSync(
		path,
		JSON.stringify({
			schema: 1,
			generatedAt: Date.now(),
			providers: [
				provider("copilot", usage?.copilot),
				provider("openai", usage?.openai),
			],
			routes: { baseUrls: [PROXY], models: { "gpt-sol": "openai" } },
		}),
	);
	return path;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

async function listModels(
	patterns: string[],
	options: {
		scoped?: { provider: string; id: string }[];
		usage?: { copilot?: number; openai?: number };
		usingOAuth?: boolean;
	} = {},
) {
	const registerTool = vi.fn<ExtensionAPI["registerTool"]>();
	registerReviewModels(
		{
			getSettings: () => ({ enabledModels: patterns }),
			registerTool,
		} as unknown as ExtensionAPI,
		seedSnapshot(options.usage),
	);
	const tool = registerTool.mock.calls[0]?.[0];
	if (!tool) throw new Error("review model tool was not registered");
	const result = await tool.execute("test", {}, undefined, undefined, {
		model: copilot,
		scopedModels: (options.scoped ?? []).map((model) => ({ model })),
		modelRegistry: {
			getAvailable: () => [
				copilot,
				codex,
				openai,
				vertex,
				other,
				proxied,
				unknownProxied,
			],
			isUsingOAuth: () => options.usingOAuth ?? true,
		},
	} as unknown as ExtensionToolContext);
	return result.details;
}

const enabled = [modelId(copilot), modelId(codex), modelId(vertex)];

test("excludes providers at or above the 95% cutoff while keeping unaffected providers", async () => {
	expect(
		await listModels(enabled, { usage: { copilot: 95, openai: 98 } }),
	).toMatchObject({
		eligible: [expect.objectContaining({ id: modelId(vertex) })],
		blockedProviders: { copilot: 95, openai: 98 },
	});
});

test("OpenAI plan usage blocks a ChatGPT sign-in but not API-key billing", async () => {
	const models = [modelId(openai)];
	const usage = { openai: 98 };
	expect(await listModels(models, { usage })).toMatchObject({
		eligible: [],
		blockedProviders: { openai: 98 },
	});
	expect(await listModels(models, { usage, usingOAuth: false })).toMatchObject({
		eligible: [expect.objectContaining({ id: modelId(openai) })],
		blockedProviders: {},
	});
});

test("keeps providers strictly below the 95% cutoff without rounding up", async () => {
	expect(await listModels(enabled, { usage: { openai: 94.99 } })).toMatchObject(
		{
			eligible: enabled.map((id) => expect.objectContaining({ id })),
			blockedProviders: {},
		},
	);
});

test("missing usage allows an enabled model without widening the configured or live scope", async () => {
	expect(
		await listModels([modelId(codex), "google-vertex/cand*:medium"], {
			scoped: [vertex, other],
		}),
	).toMatchObject({
		eligible: [
			expect.objectContaining({
				id: modelId(vertex),
				preferredThinking: "medium",
			}),
		],
		blockedProviders: {},
	});
	expect(await listModels([])).toMatchObject({
		eligible: [],
		enabledModelsConfigured: false,
	});
});

test("proxy models are gated by the upstream that serves them", async () => {
	const patterns = [
		modelId(proxied),
		modelId(unknownProxied),
		modelId(copilot),
	];
	expect(
		await listModels(patterns, { usage: { openai: 97, copilot: 10 } }),
	).toMatchObject({
		// An unknown proxy model has no recorded usage, so it is not gated.
		eligible: [
			expect.objectContaining({ id: modelId(copilot) }),
			expect.objectContaining({ id: modelId(unknownProxied) }),
		],
		blockedProviders: { openai: 97 },
	});
});
