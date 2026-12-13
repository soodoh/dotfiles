import { nestedRecord, readStdinJson, theme } from "./command-statusline";
import { readGitStatus } from "./git-status";
import {
	renderContext,
	renderGit,
	renderModel,
	renderThinking,
	renderVimMode,
	wrapLineParts,
} from "./render";
import {
	formatModelUsage,
	modelLabel,
	readUsageSnapshot,
	usageForAgy,
} from "./usage-snapshot";

/**
 * Fallback window when agy reports `context_window_size: 0` (before the first
 * turn or for models without a reported window).
 */
const GEMINI_INPUT_WINDOW = 1_048_576;
/** agy embeds effort in built-in labels ("Gemini 4 Neon (High)") while also reporting `model.effort`. */
const EFFORT_SUFFIX = / \((?:Low|Medium|High|XHigh|Max)\)$/;

function tokens(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? value
		: 0;
}

/**
 * agy's own percentage when it knows the window; otherwise the prompt's tokens
 * (the last request's, before the first response its running total) against
 * Gemini's input window. Unknown until agy reports tokens.
 */
function contextUsage(context: Record<string, unknown> | undefined): {
	percent: number | undefined;
	window: number;
} {
	const reported = tokens(context?.context_window_size);
	if (reported > 0) {
		const used = context?.used_percentage;
		return {
			percent: typeof used === "number" ? used : undefined,
			window: reported,
		};
	}
	const current = nestedRecord(context ?? {}, "current_usage");
	const prompt = current
		? ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"]
				.map((key) => tokens(current[key]))
				.reduce((sum, value) => sum + value, 0)
		: 0;
	const used = prompt || tokens(context?.total_input_tokens);
	return {
		percent: used ? (used / GEMINI_INPUT_WINDOW) * 100 : undefined,
		window: GEMINI_INPUT_WINDOW,
	};
}

async function main(): Promise<void> {
	const data = readStdinJson();
	if (!data) return;

	const cwd = nestedRecord(data, "workspace")?.current_dir ?? data.cwd;
	const git = typeof cwd === "string" && cwd ? await readGitStatus(cwd) : null;
	const modelInfo = nestedRecord(data, "model");
	const label =
		typeof modelInfo?.id === "string" && modelInfo.id
			? modelInfo.id
			: undefined;
	const displayName = modelInfo?.display_name;
	const rawName =
		typeof displayName === "string" && displayName
			? displayName
			: (label ?? "Gemini");
	const effort =
		typeof modelInfo?.effort === "string" && modelInfo.effort
			? modelInfo.effort
			: undefined;
	const name = effort ? rawName.replace(EFFORT_SUFFIX, "") : rawName;
	const usage = usageForAgy(readUsageSnapshot());
	const model = renderModel(
		theme,
		formatModelUsage(modelLabel(name, usage), usage),
		0,
	);
	const { percent, window } = contextUsage(
		nestedRecord(data, "context_window"),
	);
	const vimMode = nestedRecord(data, "vim")?.mode;
	const width = tokens(data.terminal_width);
	const lines = wrapLineParts(
		[
			typeof vimMode === "string" && vimMode
				? `${renderVimMode(theme, vimMode)}  ${model}`
				: model,
			effort ? renderThinking(theme, effort) : undefined,
			git ? renderGit(theme, git) : undefined,
			renderContext(theme, percent, window, false),
		],
		width,
	);
	console.log(lines.map((line) => line.trim()).join("\n"));
}

await main();
