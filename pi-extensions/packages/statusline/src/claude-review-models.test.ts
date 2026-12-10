import { expect, test } from "vitest";
import { listReviewModels, type Sources } from "./claude-review-models";
import { parseUsageSnapshot } from "./usage-snapshot";

const PROXY = "https://proxy.example";
const GATEWAY = "https://gateway.example";
const LAUNCHER = "launcher --settings";

function sources(options: {
	settings?: Record<string, unknown>;
	pages?: unknown[];
	usage?: Record<string, number>;
}): Sources & { requests: string[] } {
	const requests: string[] = [];
	const pages = [...(options.pages ?? [])];
	return {
		requests,
		settingsLayers: () => [
			() => undefined,
			...Object.values(options.settings ?? {}).map(
				(settings) => () => settings,
			),
		],
		fetchJson: async (url) => {
			requests.push(url);
			return pages.shift() ?? { data: [] };
		},
		snapshot: () =>
			parseUsageSnapshot({
				schema: 1,
				generatedAt: Date.now(),
				providers: Object.entries(options.usage ?? {}).map(
					([id, usedPercent]) => ({
						id,
						icon: "x",
						auth: "ok",
						brief: "",
						baseUrls: [],
						usedPercent,
					}),
				),
				identities: [{ id: "llm-hub", icon: "x", baseUrls: [GATEWAY] }],
				routes: {
					baseUrls: [PROXY],
					models: {
						"copilot/gpt-sol": "copilot",
						"claude-opus-5-5": "anthropic",
					},
				},
			}),
	};
}

const picker = {
	modelPicker: {
		replaceBuiltInOptions: true,
		options: [
			{ model: "copilot/gpt-sol", label: "GPT Sol" },
			{ model: "claude-opus-5-5", label: "Opus" },
		],
	},
};
const gatewayEnv = {
	HOME: "/home",
	ANTHROPIC_BASE_URL: GATEWAY,
	CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1",
};

test("the launcher's curated picker outranks gateway discovery", async () => {
	const fake = sources({ settings: { [LAUNCHER]: picker } });
	const result = await listReviewModels(gatewayEnv, fake);
	expect(result.source).toBe("picker");
	expect(result.eligible.map((model) => [model.id, model.family])).toEqual([
		["copilot/gpt-sol", "openai"],
		["claude-opus-5-5", "claude"],
	]);
	expect(fake.requests).toEqual([]);
});

test("a launcher's empty lineup outranks the user's picker for gateway discovery", async () => {
	const fake = sources({
		settings: {
			[LAUNCHER]: { modelPicker: { options: [] } },
			user: picker,
		},
		pages: [{ data: [{ id: "claude-hub" }], has_more: false }],
	});
	const result = await listReviewModels(gatewayEnv, fake);
	expect(result.source).toBe("gateway");
	expect(result.eligible.map((model) => model.id)).toEqual(["claude-hub"]);
});

test("without a picker, lists every gateway page Claude Code would discover", async () => {
	const fake = sources({
		pages: [
			{
				data: [{ id: "azure/gpt-sol" }],
				has_more: true,
				last_id: "azure/gpt-sol",
			},
			{ data: [{ id: "bedrock/gemma" }], has_more: false },
		],
	});
	const result = await listReviewModels(gatewayEnv, fake);
	expect(result.source).toBe("gateway");
	expect(result.eligible.map((model) => model.id)).toEqual([
		"azure/gpt-sol",
		"bedrock/gemma",
	]);
	expect(fake.requests[1]).toContain("after_id=azure%2Fgpt-sol");
});

test("a direct subscription session falls back to the built-in aliases", async () => {
	const result = await listReviewModels({ HOME: "/home" }, sources({}));
	expect(result.source).toBe("aliases");
	expect(result.eligible.map((model) => model.id)).toEqual([
		"fable",
		"opus",
		"sonnet",
		"haiku",
	]);
});

test("excludes models billed by an account at the 95% cutoff, keeping the rest", async () => {
	const result = await listReviewModels(
		{
			HOME: "/home",
			ANTHROPIC_BASE_URL: PROXY,
		},
		sources({
			settings: { [LAUNCHER]: picker },
			usage: { copilot: 95, anthropic: 94.99 },
		}),
	);
	expect(result.eligible.map((model) => model.id)).toEqual(["claude-opus-5-5"]);
	expect(result.blockedProviders).toEqual({ copilot: 95 });
});
