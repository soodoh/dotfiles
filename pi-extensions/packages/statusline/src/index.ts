import { resolve } from "node:path";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";

type ThinkingLevel = ReturnType<ExtensionAPI["getThinkingLevel"]>;

import {
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
	defaultGitStatusStore,
	GIT_REFRESH_INTERVAL_MS,
	type GitStatus,
	type GitStatusStore,
} from "./git-status";
import {
	formatLine,
	renderContext as renderContextSection,
	renderGit,
	renderModel as renderModelSection,
	renderThinking,
	type Theme,
} from "./render";
import { registerReviewModels } from "./review-models";
import {
	createUsageSnapshotReader,
	formatModelUsage,
	type UsageSnapshotView,
	usageForPiModel,
} from "./usage-snapshot";

type TuiLike = {
	requestRender?: () => void;
};

// Live status from @nothumanwork/pi-fast, not the saved preference.
const OPENAI_SPEED_STATUS = "openai-service-tier";

type StatuslineSection = "model" | "thinking" | "git" | "context";
type StatuslineLayout = StatuslineSection[][];

const DEFAULT_STATUSLINE_LAYOUT: StatuslineLayout = [
	["model", "thinking", "git", "context"],
];
/** How often an idle footer checks whether the usage snapshot changed. */
const USAGE_SNAPSHOT_POLL_MS = 15_000;
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function configuredSectionsFromSettings(settings: unknown): unknown {
	if (!isRecord(settings) || !isRecord(settings.statusline)) return undefined;
	return settings.statusline.sections;
}

function isStatuslineSection(value: string): value is StatuslineSection {
	return (
		value === "model" ||
		value === "thinking" ||
		value === "git" ||
		value === "context"
	);
}

function parseSectionLine(
	value: unknown[],
	seen: Set<StatuslineSection>,
): StatuslineSection[] {
	const sections: StatuslineSection[] = [];
	for (const item of value) {
		if (typeof item !== "string" || !isStatuslineSection(item)) continue;
		if (seen.has(item)) continue;
		seen.add(item);
		sections.push(item);
	}
	return sections;
}

function parseStatuslineLayout(value: unknown): StatuslineLayout | undefined {
	if (!Array.isArray(value)) return undefined;

	const seen = new Set<StatuslineSection>();

	// Detect nested array format: [["model", "git"], ["context"]]
	const isNested =
		value.length > 0 && value.every((item) => Array.isArray(item));
	if (isNested) {
		const lines: StatuslineLayout = [];
		for (const row of value) {
			const parsed = parseSectionLine(row, seen);
			if (parsed.length > 0) lines.push(parsed);
		}
		return lines.length > 0 ? lines : undefined;
	}

	// Flat array format: ["model", "git", "context"] → single line
	const flat = parseSectionLine(value, seen);
	return flat.length > 0 ? [flat] : undefined;
}

function getStatuslineLayout(pi: ExtensionAPI): StatuslineLayout {
	const setting = configuredSectionsFromSettings(pi.getSettings());
	return parseStatuslineLayout(setting) ?? DEFAULT_STATUSLINE_LAYOUT;
}

/** Subscription quota applies only when Pi uses the provider's OAuth sign-in. */
function usingSubscription(ctx: ExtensionContext): boolean {
	const registry = ctx.modelRegistry as
		| {
				isUsingOAuth?: (
					model: NonNullable<ExtensionContext["model"]>,
				) => boolean;
		  }
		| undefined;
	return ctx.model && registry?.isUsingOAuth
		? registry.isUsingOAuth(ctx.model)
		: true;
}

function displayLength(text: string): number {
	return visibleWidth(text);
}

function renderModel(
	ctx: ExtensionContext,
	theme: Theme,
	usage: UsageSnapshotView | undefined,
	boltCount: number,
): string {
	let modelName = ctx.model?.name || ctx.model?.id || "no-model";
	if (modelName.startsWith("Claude ")) modelName = modelName.slice(7);

	const view = usageForPiModel(usage, ctx.model, usingSubscription(ctx));
	// CLIProxyAPI suffixes Copilot names; the Copilot icon already says so.
	if (view?.id === "copilot")
		modelName = modelName.replace(/ \(Copilot\)$/, "");
	return renderModelSection(
		theme,
		formatModelUsage(modelName, view),
		boltCount,
	);
}

function renderContext(
	ctx: ExtensionContext,
	theme: Theme,
	autoCompactEnabled: boolean,
): string | undefined {
	const contextUsage = ctx.getContextUsage?.();
	const contextWindow =
		contextUsage?.contextWindow ?? ctx.model?.contextWindow ?? 0;
	if (!contextWindow) return undefined;

	// null is intentional after compaction: pre-compaction usage is not valid.
	return renderContextSection(
		theme,
		contextUsage?.percent,
		contextWindow,
		autoCompactEnabled,
	);
}

function wrapLineParts(parts: (string | undefined)[], width: number): string[] {
	const visibleParts = parts.filter((part): part is string => Boolean(part));
	if (visibleParts.length === 0) return [];
	if (!width) return [formatLine(visibleParts)];

	const lines: string[] = [];
	let currentParts: string[] = [];

	for (const part of visibleParts) {
		const candidateParts = [...currentParts, part];
		if (displayLength(formatLine(candidateParts)) <= width) {
			currentParts = candidateParts;
			continue;
		}

		if (currentParts.length > 0) {
			lines.push(formatLine(currentParts));
			currentParts = [];
		}

		const standaloneLine = formatLine([part]);
		if (displayLength(standaloneLine) > width) {
			lines.push(...wrapTextWithAnsi(standaloneLine, width));
		} else {
			currentParts = [part];
		}
	}

	if (currentParts.length > 0) {
		lines.push(formatLine(currentParts));
	}

	return lines;
}

function sessionCwd(ctx: ExtensionContext): string {
	return resolve(ctx.sessionManager?.getCwd?.() ?? process.cwd());
}

function buildStatusLines(
	ctx: ExtensionContext,
	theme: Theme,
	layout: StatuslineLayout,
	git: GitStatus | undefined,
	usage: UsageSnapshotView | undefined,
	width: number,
	thinkingLevel: ThinkingLevel,
	autoCompactEnabled: boolean,
	boltCount: number,
): string[] {
	// Width fallback may render sections twice; query Pi's context estimate once.
	const context = layout.some((row) => row.includes("context"))
		? renderContext(ctx, theme, autoCompactEnabled)
		: undefined;
	const renderSectionParts = (
		sections: StatuslineSection[],
	): (string | undefined)[] =>
		sections.map((section) => {
			switch (section) {
				case "model":
					return renderModel(ctx, theme, usage, boltCount);
				case "thinking":
					return renderThinking(theme, thinkingLevel);
				case "git":
					return git ? renderGit(theme, git) : undefined;
				case "context":
					return context;
				default:
					return undefined;
			}
		});

	const lines: string[] = [];
	for (const lineSections of layout) {
		const parts = renderSectionParts(lineSections);
		const fullLine = formatLine(parts);
		const rowLines =
			displayLength(fullLine) <= width
				? fullLine
					? [fullLine]
					: []
				: wrapLineParts(parts, width);
		lines.push(...rowLines);
	}

	return lines;
}

function sanitizeStatus(text: string): string {
	return text
		.replace(/[\r\n\t]/g, " ")
		.replace(/ +/g, " ")
		.trim();
}

export default function statusline(
	pi: ExtensionAPI,
	options?: {
		gitStatusStore?: GitStatusStore;
		usageSnapshotPath?: string;
	},
): void {
	const gitStatusStore = options?.gitStatusStore ?? defaultGitStatusStore;
	const usageReader = createUsageSnapshotReader(options?.usageSnapshotPath);
	registerReviewModels(pi, options?.usageSnapshotPath);
	let currentCtx: ExtensionContext | null = null;
	let tuiRef: TuiLike | null = null;
	let thinkingLevel: ThinkingLevel = "off";
	let disposeFooter: (() => void) | undefined;
	let refreshGit: (() => void) | undefined;
	const requestRender = () => tuiRef?.requestRender?.();

	function install(ctx: ExtensionContext): void {
		disposeFooter?.();
		currentCtx = null;
		if (!ctx.hasUI || (ctx.mode !== undefined && ctx.mode !== "tui")) return;
		thinkingLevel = pi.getThinkingLevel?.() ?? thinkingLevel;

		ctx.ui.setFooter((tui, theme, data) => {
			currentCtx = ctx;
			tuiRef = tui;
			const layout = getStatuslineLayout(pi);
			const sections = layout.flat();
			let git: GitStatus | undefined;
			let disposed = false;
			const onUpdate = () => {
				if (!disposed) requestRender();
			};
			const updateGit = () => {
				if (disposed || !currentCtx || !sections.includes("git")) return;
				git = gitStatusStore.getStatus(
					sessionCwd(currentCtx),
					data.getGitBranch(),
					() => {
						if (disposed) return;
						updateGit();
						onUpdate();
					},
				);
			};
			refreshGit = updateGit;
			const unsubscribe = data.onBranchChange(() => {
				if (disposed) return;
				gitStatusStore.invalidate();
				updateGit();
				onUpdate();
			});
			updateGit();
			const gitTimer = sections.includes("git")
				? setInterval(updateGit, GIT_REFRESH_INTERVAL_MS)
				: undefined;
			// The usage service rewrites its snapshot; only re-render when it changed.
			const usageTimer = sections.includes("model")
				? setInterval(() => {
						if (usageReader.poll()) onUpdate();
					}, USAGE_SNAPSHOT_POLL_MS)
				: undefined;
			gitTimer?.unref();
			usageTimer?.unref();
			const dispose = () => {
				if (disposed) return;
				disposed = true;
				if (gitTimer) clearInterval(gitTimer);
				if (usageTimer) clearInterval(usageTimer);
				unsubscribe();
				if (disposeFooter === dispose) {
					disposeFooter = undefined;
					refreshGit = undefined;
					tuiRef = null;
					currentCtx = null;
				}
			};
			disposeFooter = dispose;
			return {
				dispose,
				// No cached themed strings; Pi owns scheduling after invalidation.
				invalidate() {},
				render(width: number): string[] {
					if (disposed || !currentCtx || width <= 0) return [];
					const extensionStatuses = data.getExtensionStatuses();
					const showModel = sections.includes("model");
					const speed = showModel
						? extensionStatuses.get(OPENAI_SPEED_STATUS)
						: undefined;
					const boltCount =
						speed === "ultrafast" ? 2 : speed === "fast" ? 1 : 0;
					const lines = buildStatusLines(
						currentCtx,
						theme,
						layout,
						git,
						showModel ? usageReader.get() : undefined,
						width,
						thinkingLevel,
						pi.getSettings().compaction?.enabled ?? true,
						boltCount,
					);
					const statuses = [...extensionStatuses.entries()]
						.filter(([key]) => boltCount === 0 || key !== OPENAI_SPEED_STATUS)
						.sort(([a], [b]) => a.localeCompare(b))
						.map(([, text]) => sanitizeStatus(text))
						.filter(Boolean);
					if (statuses.length > 0) {
						lines.push(
							truncateToWidth(theme.fg("dim", statuses.join(" ")), width),
						);
					}
					return lines;
				},
			};
		});
	}

	pi.on("session_start", (_event, ctx) => install(ctx));
	pi.on("session_shutdown", () => {
		disposeFooter?.();
		currentCtx = null;
	});
	const updateContext = (_event: unknown, ctx: ExtensionContext) => {
		if (!disposeFooter) return;
		currentCtx = ctx;
		requestRender();
	};
	pi.on("agent_start", updateContext);
	pi.on("input", updateContext);
	pi.on("session_compact", updateContext);
	pi.on("session_tree", updateContext);
	pi.on("message_end", updateContext);
	pi.on("agent_end", updateContext);
	pi.on("model_select", updateContext);
	pi.on("thinking_level_select", (event, ctx) => {
		thinkingLevel = event.level ?? pi.getThinkingLevel?.() ?? thinkingLevel;
		updateContext(event, ctx);
	});
	pi.on("tool_result", (event, ctx) => {
		updateContext(event, ctx);
		if (
			event.toolName === "bash" ||
			event.toolName === "write" ||
			event.toolName === "edit"
		) {
			gitStatusStore.invalidate();
			refreshGit?.();
		}
	});
}
