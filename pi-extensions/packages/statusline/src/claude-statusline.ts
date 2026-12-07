import { readFileSync } from "node:fs";
import { claudeAutoCompactWindow, effectiveContext } from "./claude-context";
import { readGitStatus } from "./git-status";
import {
	hexToAnsi,
	renderContext,
	renderGit,
	renderModel,
	renderThinking,
	renderVimMode,
	type Theme,
	wrapLineParts,
} from "./render";
import {
	formatModelUsage,
	modelLabel,
	readUsageSnapshot,
	usageForClaudeCode,
} from "./usage-snapshot";

/**
 * Pi's built-in dark theme as Pi resolves it. Claude Code exposes no theme to
 * statusline commands, so the tokens the shared renderers use are fixed here.
 */
const PI_DARK: Record<string, string> = {
	success: "#68b78d",
	warning: "#cd9a22",
	error: "#ea7f81",
	dim: "#7e888e",
	thinkingOff: "#6c767b",
	thinkingMinimal: "#68808d",
	thinkingLow: "#5489a4",
	thinkingMedium: "#6185cc",
	thinkingHigh: "#9776e5",
	thinkingXhigh: "#de54c1",
	thinkingMax: "#fe5462",
};

const theme: Theme = {
	fg(color, text) {
		const hex = PI_DARK[color];
		return hex ? `${hexToAnsi(hex)}${text}\x1b[39m` : text;
	},
};

/**
 * Claude Code truncates each statusline row instead of wrapping it, so rows are
 * packed to the terminal width it passes as `COLUMNS`, less the prompt's inset.
 */
const ROW_INSET = 2;

function rowWidth(columns: string | undefined): number {
	const width = Number(columns) - ROW_INSET;
	return Number.isFinite(width) && width > 0 ? width : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nestedRecord(
	value: Record<string, unknown>,
	key: string,
): Record<string, unknown> | undefined {
	const child = value[key];
	return isRecord(child) ? child : undefined;
}

async function main(): Promise<void> {
	let data: unknown;
	try {
		data = JSON.parse(readFileSync(0, "utf8"));
	} catch {
		return;
	}
	if (!isRecord(data)) return;

	const cwd = nestedRecord(data, "workspace")?.current_dir ?? data.cwd;
	const git = typeof cwd === "string" && cwd ? await readGitStatus(cwd) : null;
	const modelInfo = nestedRecord(data, "model");
	const displayName = modelInfo?.display_name;
	const name =
		typeof displayName === "string" && displayName ? displayName : "Claude";
	const usage = usageForClaudeCode(
		readUsageSnapshot(),
		process.env,
		typeof modelInfo?.id === "string" ? modelInfo.id : undefined,
	);
	const model = renderModel(
		theme,
		formatModelUsage(modelLabel(name, usage), usage),
		data.fast_mode === true ? 1 : 0,
	);
	const effort = nestedRecord(data, "effort")?.level;
	const projectDir =
		nestedRecord(data, "workspace")?.project_dir ?? cwd ?? process.cwd();
	const { percent, window } = effectiveContext(
		nestedRecord(data, "context_window"),
		claudeAutoCompactWindow(
			typeof modelInfo?.id === "string" ? modelInfo.id : undefined,
			typeof projectDir === "string" ? projectDir : process.cwd(),
		),
	);
	const vimMode = nestedRecord(data, "vim")?.mode;
	const lines = wrapLineParts(
		[
			// The vim chip leads the model section without a separator.
			typeof vimMode === "string" && vimMode
				? `${renderVimMode(theme, vimMode)}  ${model}`
				: model,
			typeof effort === "string" && effort
				? renderThinking(theme, effort)
				: undefined,
			git ? renderGit(theme, git) : undefined,
			renderContext(theme, percent, window, false),
		],
		rowWidth(process.env.COLUMNS),
	);
	console.log(lines.map((line) => line.trim()).join("\n"));
}

await main();
