import { readFileSync } from "node:fs";
import { formatContextUsage } from "./format";
import { readGitStatus } from "./git-status";
import {
	formatProviderScope,
	isRecord,
	nestedRecord,
	numericField,
} from "./usage-quota";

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
	const displayName = nestedRecord(data, "model")?.display_name;
	const model =
		typeof displayName === "string" && displayName ? displayName : "Claude";
	const effort = nestedRecord(data, "effort")?.level;
	const context = nestedRecord(data, "context_window");
	console.log(
		[
			data.fast_mode === true ? `${model} (fast)` : model,
			typeof effort === "string" ? effort : undefined,
			gitText,
			`ctx ${formatContextUsage(context?.used_percentage, context?.context_window_size)}`,
		]
			.filter(Boolean)
			.join(" | "),
	);

	const limits = nestedRecord(data, "rate_limits") ?? {};
	const usage = Object.entries({
		five_hour: "5h",
		seven_day: "7d",
		spend_limit: "spend",
	}).flatMap(([key, label]) => {
		const window = nestedRecord(limits, key);
		const resetsAt = numericField(window?.resets_at);
		const summary = formatProviderScope({
			percentUsed: numericField(window?.used_percentage),
			resetAt: resetsAt === undefined ? undefined : resetsAt * 1000,
		});
		return summary ? [`${label} ${summary}`] : [];
	});
	if (usage.length) console.log(`Claude usage: ${usage.join(" | ")}`);
}

await main();
