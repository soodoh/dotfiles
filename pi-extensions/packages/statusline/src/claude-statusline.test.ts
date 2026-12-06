import { execFileSync } from "node:child_process";
import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, test } from "vitest";

const checkout = fileURLToPath(new URL("../../../../", import.meta.url));
const command = JSON.parse(
	await readFile(
		join(checkout, "dotfiles/common/claude/settings.json"),
		"utf8",
	),
).statusLine.command;
let home: string;

beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), "claude-statusline-"));
	await mkdir(join(home, ".local/share"), { recursive: true });
	await symlink(checkout, join(home, ".local/share/dotfiles"));
});

afterEach(async () => {
	await rm(home, { recursive: true, force: true });
});

function run(input: string): string {
	return execFileSync("sh", ["-c", command], {
		cwd: home,
		env: { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: "1" },
		encoding: "utf8",
		input,
		timeout: 5000,
	}).trim();
}

test("the configured command renders Claude input and reads the current workspace, not its launch cwd", async () => {
	const cwd = join(home, "repo with spaces");
	await mkdir(cwd);
	execFileSync("git", ["init", "-b", "fixture"], { cwd, stdio: "ignore" });
	await writeFile(join(cwd, "both"), "stage me\n");
	execFileSync("git", ["add", "both"], { cwd });
	await writeFile(join(cwd, "both"), "unstaged edit\n");
	await writeFile(join(cwd, "untracked"), "");
	const lines = run(
		JSON.stringify({
			workspace: { current_dir: cwd },
			model: { display_name: "Opus" },
			effort: { level: "high" },
			fast_mode: true,
			context_window: { used_percentage: 72.4, context_window_size: 200000 },
			rate_limits: {
				five_hour: { used_percentage: 0 },
				seven_day: { used_percentage: 99, resets_at: 1 },
				spend_limit: { used_percentage: 125 },
			},
		}),
	).split("\n");
	expect(lines).toEqual([
		"Opus (fast) | high | fixture +1 *1 ?1 | ctx 72.4%/200k",
		"Claude usage: 5h 0% | spend 125%",
	]);
});

test("missing context and quota are not treated as zero; invalid JSON is quiet", () => {
	expect(run('{"context_window":null,"rate_limits":null}')).toBe(
		"Claude | ctx ?",
	);
	expect(run("{")).toBe("");
});
