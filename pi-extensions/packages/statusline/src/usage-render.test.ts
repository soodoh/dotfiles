import { describe, expect, test } from "vitest";
import type { ProxyUsageAccount } from "./cliproxy-usage";
import {
	buildProviderUsageCliSnapshot,
	type ProviderUsageRenderSnapshot,
	renderProviderUsageLine,
} from "./usage-render";

const styledTheme = {
	fg: (color: string, text: string) => `<${color}>${text}</${color}>`,
};

const FIXED_NOW = 1_700_000_000_000;

describe("usage-render", () => {
	test("orders direct badges by provider family, marks stale entries, and highlights active family overrides", () => {
		const snapshot: ProviderUsageRenderSnapshot = {
			directEntries: [
				{
					providerId: "anthropic",
					family: "anthropic",
					active: false,
					summary: "12%",
					stale: false,
				},
				{
					providerId: "llm-hub",
					family: "llm-hub",
					active: false,
					summary: "$4.50",
					stale: true,
				},
			],
			proxyEntries: [],
		};

		expect(
			renderProviderUsageLine(snapshot, {
				theme: styledTheme,
				activeOnly: false,
				renderActive: (text) => `<active>${text}</active>`,
				activeFamilyOverride: "anthropic",
			}),
		).toBe(
			"<dim>LLMHub $4.50 !</dim><dim> · </dim><active>Anthropic 12%</active>",
		);

		expect(
			renderProviderUsageLine(snapshot, {
				theme: styledTheme,
				activeOnly: true,
				renderActive: (text) => `<active>${text}</active>`,
				activeFamilyOverride: "anthropic",
			}),
		).toBe("<active>Anthropic 12%</active>");
	});

	test("renders alwaysShow entries with their summary when present and ? when missing", () => {
		const snapshot: ProviderUsageRenderSnapshot = {
			directEntries: [
				{
					providerId: "openai",
					family: "openai",
					active: false,
					stale: false,
					alwaysShow: true,
				},
				{
					providerId: "anthropic",
					family: "anthropic",
					active: false,
					summary: "33%",
					stale: true,
					alwaysShow: true,
				},
			],
			proxyEntries: [],
		};

		expect(
			renderProviderUsageLine(snapshot, {
				theme: styledTheme,
				activeOnly: false,
			}),
		).toBe("<dim>󰀄 ?</dim><dim> · </dim><dim>Anthropic 33% !</dim>");
	});

	test("builds CLI snapshot with compact +N proxy overflow and separates Copilot from directText", () => {
		const accounts: ProxyUsageAccount[] = [
			{
				key: "k1",
				summary: "10%",
				scope: { percentUsed: 10 },
				disabled: false,
				stale: false,
				quotaLookupFailed: false,
				resetLookupFailed: false,
				fetchedAt: FIXED_NOW,
				observedAt: FIXED_NOW,
			},
			{
				key: "k2",
				summary: "20%",
				scope: { percentUsed: 20 },
				disabled: false,
				stale: true,
				quotaLookupFailed: false,
				resetLookupFailed: false,
				fetchedAt: FIXED_NOW,
				observedAt: FIXED_NOW,
			},
			{
				key: "k3",
				summary: "30%",
				scope: { percentUsed: 30 },
				disabled: false,
				stale: false,
				quotaLookupFailed: false,
				resetLookupFailed: false,
				fetchedAt: FIXED_NOW,
				observedAt: FIXED_NOW,
			},
		];
		const snapshot: ProviderUsageRenderSnapshot = {
			directEntries: [
				{
					providerId: "github-copilot",
					family: "github-copilot",
					active: false,
					summary: "40%",
					stale: false,
				},
				{
					providerId: "anthropic",
					family: "anthropic",
					active: false,
					summary: "15%",
					stale: false,
				},
			],
			proxyEntries: accounts.map((account) => ({ account })),
			copilot: {
				summary: "40%",
				details: { plan: "pro", premium: { unit: "requests", used: 40 } },
				state: "ready",
				fetchedAt: FIXED_NOW,
				stale: false,
			},
		};

		const cli = buildProviderUsageCliSnapshot(snapshot);
		expect(cli.directText).toBe("Anthropic 15%");
		expect(cli.copilot).toMatchObject({
			summary: "40%",
			state: "ready",
			stale: false,
			details: { plan: "pro" },
		});
		expect(cli.proxyAccounts).toHaveLength(3);
		expect(cli.text).toContain("+1 !");
	});
});
