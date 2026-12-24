import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { FastModeController } from "@router-for-me/pi-cliproxyapi-provider/extensions/fast.ts";
import { FastFooterController } from "@router-for-me/pi-cliproxyapi-provider/extensions/fast-footer.ts";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import statusline from "./index";
import {
	createGitStatusStore,
	type GitStatusStore,
	runGitProcess,
} from "./src/git-status";

type ModelLike = {
	name?: string;
	id?: string;
	provider?: string;
	baseUrl?: string;
	contextWindow?: number;
};
type ModelRegistryLike = {
	getAvailable: () => unknown;
	getApiKeyForProvider?: (provider: string) => Promise<string | undefined>;
	isUsingOAuth?: (model: ModelLike) => boolean;
};

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];
const disposers: (() => void)[] = [];
type Settings = ReturnType<ExtensionAPI["getSettings"]> & {
	statusline?: { sections: unknown };
};
type Event = { toolName?: string; level?: "off" | "high" | "xhigh" };
type Handler = (event: Event, ctx: ExtensionContext) => unknown;
type Context = {
	hasUI: boolean;
	mode?: string;
	ui: Pick<ExtensionContext["ui"], "setFooter">;
	model?: ModelLike;
	modelRegistry?: ModelRegistryLike;
	sessionManager?: { getBranch?(): unknown[]; getCwd?(): string };
	getContextUsage?: ExtensionContext["getContextUsage"];
	settings?: Settings;
};
type FooterFactory = Exclude<
	Parameters<Context["ui"]["setFooter"]>[0],
	undefined
>;
type Footer = ReturnType<FooterFactory>;

async function tempDir(name: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), `${name}-`));
	tempDirs.push(dir);
	return dir;
}

function createPi(
	thinkingLevel: "off" | "high" = "off",
	effectiveSettings: Settings = {},
) {
	const handlers = new Map<string, Handler>();
	return {
		handlers,
		getSettings: vi.fn(() => effectiveSettings),
		getThinkingLevel: vi.fn(() => thinkingLevel),
		registerTool: vi.fn(),
		on(eventName: string, handler: Handler) {
			handlers.set(eventName, handler);
		},
	};
}

function fakeGitStatusStore(
	getStatusImpl: GitStatusStore["getStatus"] = () => ({
		branch: "main",
		staged: 0,
		unstaged: 0,
		untracked: 0,
	}),
): GitStatusStore & {
	getStatus: ReturnType<typeof vi.fn<GitStatusStore["getStatus"]>>;
	invalidate: ReturnType<typeof vi.fn<GitStatusStore["invalidate"]>>;
} {
	return {
		getStatus: vi.fn<GitStatusStore["getStatus"]>(getStatusImpl),
		invalidate: vi.fn<GitStatusStore["invalidate"]>(),
	};
}

function harness(
	overrides: Partial<Context> & {
		gitStatusStore?: GitStatusStore;
	} = {},
	thinking: "off" | "high" = "off",
) {
	let footer: Footer | undefined;
	let branchChange: (() => void) | undefined;
	const statuses = new Map<string, string>();
	const unsubscribe = vi.fn();
	const requestRender = vi.fn();
	const theme = { fg: (_color: string, text: string) => text };
	const pi = createPi(
		thinking,
		overrides.settings ?? {
			statusline: { sections: ["model", "thinking", "context"] },
			compaction: { enabled: true },
		},
	);
	const gitStatusStore = overrides.gitStatusStore ?? createGitStatusStore();
	statusline(pi as unknown as ExtensionAPI, {
		gitStatusStore,
		usageSnapshotPath: snapshotPath,
	});
	const data = {
		getGitBranch: () => "main",
		getAvailableProviderCount: () => 0,
		getExtensionStatuses: () => statuses,
		onBranchChange(cb: () => void) {
			branchChange = cb;
			return unsubscribe;
		},
	};
	const setWidget = vi.fn();
	const setFooter = vi.fn((factory: FooterFactory | undefined) => {
		footer?.dispose?.();
		footer = factory?.(
			{ requestRender } as unknown as Parameters<FooterFactory>[0],
			theme as Parameters<FooterFactory>[1],
			data,
		);
		if (footer?.dispose) disposers.push(footer.dispose);
	});
	const ui = { setFooter, setWidget };
	const ctx: Context = {
		hasUI: true,
		mode: "tui",
		ui,
		model: {
			name: "Claude Sonnet Test",
			id: "sonnet-test",
			provider: "test-provider",
			contextWindow: 1000,
		},
		modelRegistry: {
			getAvailable: () => [],
			getApiKeyForProvider: async () => undefined,
		},
		sessionManager: { getBranch: () => [] },
		getContextUsage: () => ({ tokens: 250, contextWindow: 1000, percent: 25 }),
		...overrides,
	};
	function emit(name: string, event: Event = {}, context = ctx) {
		return pi.handlers.get(name)?.(
			event,
			context as unknown as ExtensionContext,
		);
	}
	emit("session_start");
	return {
		pi,
		ctx,
		emit,
		setFooter,
		setWidget,
		requestRender,
		theme,
		statuses,
		unsubscribe,
		branchChange: () => branchChange?.(),
		footer: () => {
			if (!footer) throw new Error("expected statusline footer");
			return footer;
		},
		render: (width = 120) => footer?.render(width).join("\n") ?? "",
	};
}

function settings(sections: unknown): Settings {
	return { compaction: { enabled: true }, statusline: { sections } };
}

let snapshotPath = "";

/** What the usage service writes; the statusline only reads it. */
async function writeSnapshot(
	providers: Record<string, unknown>[],
	generatedAt = Date.now(),
	routes?: Record<string, unknown>,
	identities?: Record<string, unknown>[],
) {
	await writeFile(
		snapshotPath,
		JSON.stringify({ schema: 1, generatedAt, providers, identities, routes }),
	);
}

function usageView(
	id: string,
	icon: string,
	brief: string,
	extra: Record<string, unknown> = {},
) {
	return { id, icon, auth: "ok", brief, baseUrls: [], ...extra };
}

beforeEach(async () => {
	snapshotPath = join(await tempDir("pi-statusline-usage"), "snapshot.json");
});

afterEach(async () => {
	for (const dispose of disposers.splice(0)) dispose();
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	await Promise.all(
		tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
	);
});

describe("statusline extension", () => {
	test("does not call runtime action methods while loading", () => {
		const pi = createPi("high");
		statusline(pi as unknown as ExtensionAPI);
		expect(pi.getThinkingLevel).not.toHaveBeenCalled();
	});

	test("renders directly in the footer without registering a widget", () => {
		const h = harness();
		expect(h.setFooter).toHaveBeenCalledOnce();
		expect(h.setWidget).not.toHaveBeenCalled();
		expect(h.render()).toContain("Sonnet Test");
		expect(h.render()).toContain("off");
		expect(h.render()).toContain("25.0%/1.0k");
		expect(h.render().indexOf("Sonnet Test")).toBeLessThan(
			h.render().indexOf("off"),
		);
	});

	test("preserves sorted, sanitized, width-bounded extension status text", () => {
		const h = harness();
		h.statuses.set("z", "later\nstatus\ttext");
		h.statuses.set("a", "first status");
		const lines = h.footer().render(120);
		expect(lines.at(-1)).toBe("first status later status text");
		expect(
			h
				.footer()
				.render(15)
				.every((line) => visibleWidth(line) <= 15),
		).toBe(true);
		h.statuses.clear();
		expect(h.render()).not.toContain("first status");
	});

	test("shows the CLIProxyAPI speed tier as one or two bolts", () => {
		const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
		const speed = new FastModeController(false);
		speed.setSupportedModelIds(["gpt-6.2-sol"]);
		new FastFooterController("cliproxyapi", speed).register({
			on: (name: string, handler: (event: unknown, ctx: unknown) => void) =>
				handlers.set(name, handler),
		} as unknown as ExtensionAPI);
		handlers.get("session_start")?.({}, { mode: "tui", ui: {} });
		disposers.push(() => handlers.get("session_shutdown")?.({}, {}));
		const h = harness({
			model: {
				name: "GPT-6.2 Sol",
				id: "gpt-6.2-sol",
				provider: "cliproxyapi",
			},
		});
		h.statuses.set("other", "unrelated status");
		const bolts = () =>
			h
				.render()
				.split("\n", 1)[0]
				?.match(/\uF0E7+/g);

		expect(bolts()).toBeNull();
		speed.setPreference(true);
		expect(bolts()).toEqual(["\uF0E7"]);
		expect(h.footer().render(120).at(-1)).toBe("unrelated status");

		speed.setPreference("ultrafast");
		expect(bolts()).toEqual(["\uF0E7\uF0E7"]);

		// The selection is global, but only models with service tiers use it.
		h.ctx.model = {
			name: "GPT-6.2 Sol (Copilot)",
			id: "copilot/gpt-6.2-sol",
			provider: "cliproxyapi",
		};
		expect(bolts()).toBeNull();
		h.ctx.model = {
			name: "GPT-6.2 Sol",
			id: "gpt-6.2-sol",
			provider: "openai",
		};
		expect(bolts()).toBeNull();
	});

	test("renders unknown context after compaction instead of old assistant usage", () => {
		const getBranch = vi.fn(() => [
			{
				type: "message",
				message: {
					role: "assistant",
					usage: { input: 900, output: 50, cacheRead: 0, cacheWrite: 0 },
				},
			},
		]);
		const h = harness({ sessionManager: { getBranch } });
		h.ctx.getContextUsage = () => ({
			tokens: null,
			contextWindow: 1000,
			percent: null,
		});
		h.emit("session_compact");
		expect(h.render()).toContain("?/1.0k");
		expect(h.render()).not.toContain("95.0%");
		expect(getBranch).not.toHaveBeenCalled();
		h.ctx.getContextUsage = () => ({
			tokens: 100,
			contextWindow: 1000,
			percent: 10,
		});
		h.emit("message_end");
		expect(h.render()).toContain("10.0%/1.0k");
	});

	test("reads context usage once per render and respects Pi's effective context window", () => {
		const getContextUsage = vi.fn(() => ({
			tokens: 100,
			contextWindow: 2000,
			percent: 5,
		}));
		const h = harness({
			getContextUsage,
			settings: settings(["context"]),
		});
		expect(h.render()).toContain("5.0%/2.0k");
		expect(getContextUsage).toHaveBeenCalledOnce();
		getContextUsage.mockClear();
		h.render(5);
		expect(getContextUsage).toHaveBeenCalledOnce();
		h.ctx.getContextUsage = () => undefined;
		expect(h.render()).toContain("?/1.0k");
	});

	test("renders and immediately updates thinking colors", () => {
		const h = harness({}, "high");
		h.theme.fg = (color, text) => `<${color}>${text}</${color}>`;
		expect(h.render()).toContain("<thinkingHigh>\uF0EB high</thinkingHigh>");
		h.emit("thinking_level_select", { level: "xhigh" });
		expect(h.requestRender).toHaveBeenCalled();
		expect(h.render()).toContain("<thinkingXhigh>\uF0EB xhigh</thinkingXhigh>");
	});

	test("reads native effective compaction settings without a context settings manager", () => {
		const h = harness({
			settings: {
				statusline: { sections: ["context"] },
				compaction: { enabled: false },
			},
		});
		expect(h.render()).toContain("25.0%/1.0k");
		expect(h.render()).not.toContain("Sonnet Test");
		expect(h.render()).not.toContain("\u{F0068}");
		h.pi.getSettings.mockReturnValue({ compaction: { enabled: true } });
		expect(h.render()).toContain("\u{F0068}");
	});

	test("preserves configured section order and nested rows", () => {
		const h = harness({
			settings: settings([["context"], ["model", "thinking"]]),
		});
		const lines = h.footer().render(120);
		expect(lines).toHaveLength(2);
		expect(lines[0]).toContain("25.0%/1.0k");
		expect(lines[0]).not.toContain("Sonnet Test");
		expect(lines[1]).toContain("Sonnet Test");
		expect(lines[1]).toContain("off");
	});

	test("invalid effective sections fall back to defaults", () => {
		const h = harness({
			gitStatusStore: fakeGitStatusStore(),
			settings: {
				...settings(["unknown"]),
			},
		});
		expect(h.render()).toContain("Sonnet Test");
		expect(h.render()).toContain("main");
		expect(h.render()).toContain("25.0%/1.0k");
	});

	test("wraps overflow within viewport width without dropping sections", () => {
		const h = harness({
			gitStatusStore: fakeGitStatusStore(() => ({
				branch: "paul/autobranding",
				staged: 0,
				unstaged: 0,
				untracked: 0,
			})),
			model: { name: "GPT-5.5", contextWindow: 272000 },
			settings: settings(["model", "git", "context"]),
			getContextUsage: () => ({
				tokens: 21488,
				contextWindow: 272000,
				percent: 7.9,
			}),
		});
		const lines = h.footer().render(43);
		expect(lines.length).toBeGreaterThan(1);
		expect(lines.every((line) => visibleWidth(line) <= 43)).toBe(true);
		expect(lines.join("\n")).toContain("GPT-5.5");
		expect(lines.join("\n")).toContain("paul/autobranding");
		expect(lines.join("\n")).toContain("7.9%/272k");
		expect(h.footer().render(0)).toEqual([]);
	});

	test("a proxy model shows the upstream account that serves it", async () => {
		await writeSnapshot(
			[
				usageView("openai", "\uEC81", "12%"),
				usageView("copilot", "\uF09B", "31%", { name: "Copilot" }),
			],
			Date.now(),
			{
				baseUrls: ["https://proxy.example"],
				models: { "gpt-6.2-sol": "openai", "copilot/gpt-6.2-sol": "copilot" },
			},
		);
		const h = harness({
			settings: settings(["model"]),
			model: {
				name: "GPT-6.2 Sol",
				id: "gpt-6.2-sol",
				provider: "cliproxyapi",
				baseUrl: "https://proxy.example/backend-api/",
			},
		});
		expect(h.render()).toContain("\uEC81 GPT-6.2 Sol (12%)");
		h.ctx.model = {
			name: "GPT-6.2 Sol (Copilot)",
			id: "copilot/gpt-6.2-sol",
			provider: "proxy-anthropic",
			baseUrl: "https://proxy.example",
		};
		h.emit("model_select");
		expect(h.render()).toContain("\uF09B GPT-6.2 Sol (31%)");
	});

	test("model shows the billing provider's icon and one number from the snapshot", async () => {
		await writeSnapshot([
			usageView("anthropic", "\uEC82", "27%"),
			usageView("copilot", "\uF09B", "27% · 20d"),
			usageView("openai", "\uEC81", "!", { auth: "reauth_required" }),
			usageView("llm-hub", "\u{F01D7}", "$4.50 spent", {
				baseUrls: ["https://hub.example"],
			}),
		]);
		const isUsingOAuth = vi.fn(() => true);
		const h = harness({
			settings: settings(["model"]),
			model: { name: "Claude Opus 5.5", id: "opus", provider: "anthropic" },
			modelRegistry: { getAvailable: () => [], isUsingOAuth },
		});
		expect(h.render()).toContain("\uEC82 Opus 5.5 (27%)");
		expect(h.render()).not.toContain("\uEC19");
		for (const [model, expected] of [
			[
				{ name: "GPT-6.2", provider: "github-copilot" },
				"\uF09B GPT-6.2 (27% · 20d)",
			],
			// A custom Pi provider pointed at a known gateway bills through it.
			[
				{ name: "Sonnet", provider: "work", baseUrl: "https://hub.example/v1" },
				"\u{F01D7} Sonnet ($4.50 spent)",
			],
			[{ name: "Gemini", provider: "google-vertex" }, "\uEC19 Gemini"],
		] as const) {
			h.ctx.model = model;
			h.emit("model_select");
			expect(h.render()).toContain(expected);
		}
		// Unavailable usage keeps the provider icon and drops the parentheses.
		h.ctx.model = { name: "GPT-6", provider: "openai-codex" };
		h.emit("model_select");
		expect(h.render()).toContain("\uEC81 GPT-6");
		expect(h.render()).not.toContain("(");
		// An Anthropic API key bills per token, not the subscription.
		h.ctx.model = { name: "Claude Opus 5.5", provider: "anthropic" };
		isUsingOAuth.mockReturnValue(false);
		expect(h.render()).toContain("\uEC19 Opus 5.5");
		expect(h.render()).not.toContain("27%");
	});

	test("a provider Sketchybar does not show still gets its icon, without a number", async () => {
		await writeSnapshot(
			[usageView("anthropic", "\uEC82", "27%")],
			Date.now(),
			{
				baseUrls: ["https://proxy.example"],
				models: { "z-ai/glm-5.4": "openrouter" },
			},
			[
				{ id: "anthropic", icon: "\uEC82", baseUrls: [] },
				{
					id: "openrouter",
					icon: "\u{F0469}",
					baseUrls: ["https://openrouter.ai/api"],
				},
			],
		);
		const h = harness({
			settings: settings(["model"]),
			model: { name: "GLM 5.4", id: "z-ai/glm-5.4", provider: "openrouter" },
		});
		expect(h.render()).toContain("\u{F0469} GLM 5.4");
		expect(h.render()).not.toContain("(");
		// Routed through the proxy, the catalog names the same provider.
		h.ctx.model = {
			name: "GLM 5.4",
			id: "z-ai/glm-5.4",
			provider: "cliproxyapi",
			baseUrl: "https://proxy.example/v1",
		};
		h.emit("model_select");
		expect(h.render()).toContain("\u{F0469} GLM 5.4");
	});

	test("shows OpenAI plan usage for ChatGPT sign-in, not API-key billing", async () => {
		await writeSnapshot([usageView("openai", "\uEC81", "83%")]);
		const isUsingOAuth = vi.fn(() => true);
		const h = harness({
			settings: settings(["model"]),
			model: {
				name: "GPT-6.2 Sol",
				provider: "openai",
				baseUrl: "https://api.openai.com/v1",
			},
			modelRegistry: { getAvailable: () => [], isUsingOAuth },
		});
		expect(h.render()).toContain("\uEC81 GPT-6.2 Sol (83%)");

		isUsingOAuth.mockReturnValue(false);
		h.emit("model_select");
		expect(h.render()).toContain("\uEC19 GPT-6.2 Sol");
		expect(h.render()).not.toContain("83%");
	});

	test("ignores missing, foreign, or abandoned snapshots", async () => {
		const h = harness({
			settings: settings(["model"]),
			model: { name: "Opus", provider: "anthropic" },
		});
		expect(h.render()).toContain("\uEC19 Opus");
		await writeSnapshot(
			[usageView("anthropic", "\uEC82", "27%")],
			Date.now() - 2 * 60 * 60_000,
		);
		expect(h.render()).not.toContain("27%");
		await writeFile(snapshotPath, '{"schema":2,"providers":[]}');
		expect(h.render()).toContain("\uEC19 Opus");
	});

	test("an idle footer re-renders only when the snapshot changes", async () => {
		vi.useFakeTimers();
		const h = harness({
			settings: settings(["model"]),
			model: { name: "Opus", provider: "anthropic" },
		});
		h.render();
		h.requestRender.mockClear();
		await vi.advanceTimersByTimeAsync(30_000);
		expect(h.requestRender).not.toHaveBeenCalled();
		await writeSnapshot([usageView("anthropic", "\uEC82", "42%")]);
		await vi.advanceTimersByTimeAsync(15_000);
		expect(h.requestRender).toHaveBeenCalled();
		expect(h.render()).toContain("(42%)");
	});

	test("render and invalidation perform no git, provider discovery, or auth work", () => {
		const gitStatusStore = fakeGitStatusStore();
		const getGitStatus = gitStatusStore.getStatus;
		const getAvailable = vi.fn(() => []);
		const getApiKeyForProvider = vi.fn(async () => undefined);
		const h = harness({
			gitStatusStore,
			settings: settings(["model", "git"]),
			modelRegistry: { getAvailable, getApiKeyForProvider },
		});
		getGitStatus.mockClear();
		h.requestRender.mockClear();
		for (let i = 0; i < 30; i++) h.render(40 + i);
		h.footer().invalidate?.();
		h.emit("agent_end");
		h.emit("model_select");
		for (const spy of [getGitStatus, getAvailable, getApiKeyForProvider])
			expect(spy).not.toHaveBeenCalled();
	});

	test("does not install UI or start refreshes outside TUI mode", () => {
		const gitStatusStore = fakeGitStatusStore();
		const git = gitStatusStore.getStatus;
		for (const mode of ["rpc", "print", "json"]) {
			const h = harness({
				gitStatusStore,
				mode,
				hasUI: mode === "rpc",
				settings: settings(["git"]),
			});
			h.emit("agent_end");
			h.emit("model_select");
			expect(h.setFooter).not.toHaveBeenCalled();
		}
		expect(git).not.toHaveBeenCalled();
	});

	test("polls only configured sources, refreshes on tool/branch changes, and disposes idempotently", async () => {
		vi.useFakeTimers();
		const gitStatusStore = fakeGitStatusStore();
		const git = gitStatusStore.getStatus;
		const h = harness({ gitStatusStore, settings: settings(["git"]) });
		await vi.advanceTimersByTimeAsync(60_000);
		expect(git.mock.calls.length).toBeLessThanOrEqual(13);
		for (const toolName of ["bash", "write", "edit"]) {
			git.mockClear();
			h.emit("tool_result", { toolName });
			expect(git).toHaveBeenCalledOnce();
		}
		git.mockClear();
		h.branchChange();
		expect(git).toHaveBeenCalledOnce();
		h.footer().dispose?.();
		h.footer().dispose?.();
		expect(h.unsubscribe).toHaveBeenCalledOnce();
		git.mockClear();
		h.requestRender.mockClear();
		await vi.advanceTimersByTimeAsync(120_000);
		h.branchChange();
		h.emit("agent_end");
		expect(git).not.toHaveBeenCalled();
		expect(h.requestRender).not.toHaveBeenCalled();
		expect(h.render()).toBe("");
	});

	test("ignores late git callbacks after footer disposal", () => {
		let update: (() => void) | undefined;
		const gitStatusStore = fakeGitStatusStore((_cwd, _branch, onUpdate) => {
			update = onUpdate;
			return { branch: "main", staged: 0, unstaged: 0, untracked: 0 };
		});
		const git = gitStatusStore.getStatus;
		const h = harness({ gitStatusStore, settings: settings(["git"]) });
		h.footer().dispose?.();
		git.mockClear();
		h.requestRender.mockClear();
		update?.();
		expect(git).not.toHaveBeenCalled();
		expect(h.requestRender).not.toHaveBeenCalled();
	});

	test("scopes git status by session cwd and replaces the old footer on session start", async () => {
		const repoOne = await tempDir("pi-statusline-repo-one");
		const repoTwo = await tempDir("pi-statusline-repo-two");
		for (const repo of [repoOne, repoTwo]) {
			await execFileAsync("git", ["init"], { cwd: repo });
			await execFileAsync("git", ["config", "user.email", "test@example.com"], {
				cwd: repo,
			});
			await execFileAsync("git", ["config", "user.name", "Test User"], {
				cwd: repo,
			});
			await writeFile(join(repo, "tracked.txt"), "initial\n");
			await execFileAsync("git", ["add", "tracked.txt"], { cwd: repo });
			await execFileAsync("git", ["commit", "-m", "initial"], { cwd: repo });
		}
		await writeFile(join(repoOne, "tracked.txt"), "modified\n");
		const h = harness({
			// A busy CI runner can exceed the statusline's own Git limits.
			gitStatusStore: createGitStatusStore({
				runGit: (cwd, args) => runGitProcess(cwd, args, { timeoutMs: 60_000 }),
			}),
			settings: settings(["model", "git"]),
			sessionManager: { getCwd: () => repoOne },
		});
		await vi.waitFor(() => expect(h.render()).toContain("*1"), {
			timeout: 5_000,
		});
		const oldFooter = h.footer();
		h.emit(
			"session_start",
			{},
			{ ...h.ctx, sessionManager: { getCwd: () => repoTwo } },
		);
		await vi.waitFor(() => expect(h.render()).not.toMatch(/[+*]1/), {
			timeout: 5_000,
		});
		expect(oldFooter.render(120)).toEqual([]);
		expect(h.setFooter).toHaveBeenCalledTimes(2);
	});
});
