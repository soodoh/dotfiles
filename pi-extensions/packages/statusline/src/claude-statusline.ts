import { claudeAutoCompactWindow, effectiveContext } from "./claude-context";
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
	usageForClaudeCode,
} from "./usage-snapshot";

/**
 * Claude Code truncates each statusline row instead of wrapping it, so rows are
 * packed to the terminal width it passes as `COLUMNS`, less the prompt's inset.
 */
const ROW_INSET = 2;

function rowWidth(columns: string | undefined): number {
	const width = Number(columns) - ROW_INSET;
	return Number.isFinite(width) && width > 0 ? width : 0;
}

async function main(): Promise<void> {
	const data = readStdinJson();
	if (!data) return;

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
