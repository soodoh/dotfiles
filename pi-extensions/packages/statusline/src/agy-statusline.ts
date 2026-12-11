import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	isRecord,
	nestedRecord,
	readStdinJson,
	theme,
} from "./command-statusline";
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
 * agy reports no window for custom models (`context_window_size` is 0), and
 * every Gemini model it can reach accepts 1M input tokens.
 */
const GEMINI_INPUT_WINDOW = 1_048_576;
const MODEL_URL = "gemini-api://";
/** agy's own models name their effort: "Gemini 4 Neon (High)" requests `gemini-4-neon`. */
const EFFORT_SUFFIX = / \((?:Low|Medium|High|XHigh|Max)\)$/;

type AgySettings = {
	usesApiKey: boolean;
	/** Custom model label → the id requested from the endpoint. */
	customModels: Map<string, string>;
};

function readSettings(env: NodeJS.ProcessEnv): AgySettings {
	let raw: unknown;
	try {
		raw = JSON.parse(
			readFileSync(
				join(env.HOME || homedir(), ".gemini/antigravity-cli/settings.json"),
				"utf8",
			),
		);
	} catch {
		raw = undefined;
	}
	const settings = isRecord(raw) ? raw : {};
	const entries = nestedRecord(
		nestedRecord(settings, "customModelsConfig") ?? {},
		"customModels",
	);
	const customModels = new Map<string, string>();
	for (const entry of Object.values(entries ?? {})) {
		if (!isRecord(entry)) continue;
		const { label, modelName } = entry;
		if (
			typeof label === "string" &&
			typeof modelName === "string" &&
			modelName.startsWith(MODEL_URL)
		)
			customModels.set(label, modelName.slice(MODEL_URL.length));
	}
	return {
		// agy reads custom models and the key only with both set.
		usesApiKey: settings.modelProvider === "gemini" && !!env.GEMINI_API_KEY,
		customModels,
	};
}

/**
 * The id agy requests for a /model label: a custom model's from its URL, a
 * built-in one's from its name. The usage snapshot's routes confirm either.
 */
function requestedId(
	label: string | undefined,
	settings: AgySettings,
): string | undefined {
	if (!label) return undefined;
	const custom = settings.customModels.get(label);
	if (custom) return custom;
	return EFFORT_SUFFIX.test(label)
		? label.replace(EFFORT_SUFFIX, "").toLowerCase().replaceAll(" ", "-")
		: undefined;
}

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
	// agy identifies the model by its /model label, not the id it requests.
	const label =
		typeof modelInfo?.id === "string" && modelInfo.id
			? modelInfo.id
			: undefined;
	const displayName = modelInfo?.display_name;
	const name =
		typeof displayName === "string" && displayName
			? displayName
			: (label ?? "Gemini");
	const settings = readSettings(process.env);
	const usage = usageForAgy(
		readUsageSnapshot(),
		process.env,
		settings.usesApiKey,
		requestedId(label, settings),
	);
	const model = renderModel(
		theme,
		formatModelUsage(modelLabel(name, usage), usage),
		0,
	);
	const effort = modelInfo?.effort;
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
			typeof effort === "string" && effort
				? renderThinking(theme, effort)
				: undefined,
			git ? renderGit(theme, git) : undefined,
			renderContext(theme, percent, window, false),
		],
		width,
	);
	console.log(lines.map((line) => line.trim()).join("\n"));
}

await main();
