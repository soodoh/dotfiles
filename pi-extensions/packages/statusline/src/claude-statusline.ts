import { readFileSync } from "node:fs";
import { formatContextUsage } from "./format";
import { readGitStatus } from "./git-status";
import {
	formatModelUsage,
	readUsageSnapshot,
	usageForClaudeCode,
} from "./usage-snapshot";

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
	const gitText =
		git &&
		[
			git.branch,
			git.staged && `+${git.staged}`,
			git.unstaged && `*${git.unstaged}`,
			git.untracked && `?${git.untracked}`,
		]
			.filter(Boolean)
			.join(" ");
	const modelInfo = nestedRecord(data, "model");
	const displayName = modelInfo?.display_name;
	const name =
		typeof displayName === "string" && displayName ? displayName : "Claude";
	const shortName = name.replace(/^Claude /, "");
	const model = formatModelUsage(
		data.fast_mode === true ? `${shortName} (fast)` : shortName,
		usageForClaudeCode(
			readUsageSnapshot(),
			process.env,
			typeof modelInfo?.id === "string" ? modelInfo.id : undefined,
		),
	);
	const effort = nestedRecord(data, "effort")?.level;
	const context = nestedRecord(data, "context_window");
	console.log(
		[
			model,
			typeof effort === "string" ? effort : undefined,
			gitText,
			`ctx ${formatContextUsage(context?.used_percentage, context?.context_window_size)}`,
		]
			.filter(Boolean)
			.join(" | "),
	);
}

await main();
