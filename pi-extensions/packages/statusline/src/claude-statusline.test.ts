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

function run(input: string, extra: Record<string, string> = {}): string {
	const env: Record<string, string | undefined> = {
		...process.env,
		HOME: home,
		XDG_CACHE_HOME: join(home, ".cache"),
		GIT_CONFIG_NOSYSTEM: "1",
		...extra,
	};
	for (const key of [
		"AI_USAGE_SNAPSHOT",
		"CLAUDE_CODE_USE_BEDROCK",
		"CLAUDE_CODE_USE_VERTEX",
		"CLAUDE_CODE_USE_FOUNDRY",
	]) {
		if (!(key in extra)) delete env[key];
	}
	if (!("ANTHROPIC_BASE_URL" in extra)) delete env.ANTHROPIC_BASE_URL;
	return execFileSync("sh", ["-c", command], {
		cwd: home,
		env,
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
		}),
	).split("\n");
	// Without a usage snapshot the model keeps the generic chip and no number.
	expect(lines).toEqual([
		"\uEC19 Opus (fast) | high | fixture +1 *1 ?1 | ctx 72.4%/200k",
	]);
});

test("shows the billing provider's usage from the shared snapshot", async () => {
	await mkdir(join(home, ".cache/ai-usage"), { recursive: true });
	const provider = (
		id: string,
		icon: string,
		brief: string,
		baseUrls: string[] = [],
		extra: Record<string, unknown> = {},
	) => ({
		id,
		icon,
		auth: "ok",
		brief,
		baseUrls,
		...extra,
	});
	await writeFile(
		join(home, ".cache/ai-usage/snapshot.json"),
		JSON.stringify({
			schema: 1,
			generatedAt: Date.now(),
			providers: [
				provider("anthropic", "\uEC82", "27% 61%", [], {
					briefParts: [{ text: "27%" }, { text: "61%", dim: true }],
				}),
				provider("llm-hub", "\u{F01D7}", "$4.50 spent", [
					"https://hub.example",
				]),
				provider("copilot", "\uF09B", "31%"),
			],
			routes: {
				baseUrls: ["https://proxy.example"],
				models: {
					"claude-opus-5-5": "anthropic",
					"copilot/claude-opus-5.5": "copilot",
				},
			},
		}),
	);
	const input =
		'{"model":{"display_name":"Claude Opus 5.5"},"context_window":null}';
	// 5-hour, then the weekly % faint in the same color.
	expect(run(input)).toBe("\uEC82 Opus 5.5 (27% \x1b[2m61%\x1b[22m) | ctx ?");
	expect(run(input, { ANTHROPIC_BASE_URL: "https://hub.example/v1" })).toBe(
		"\u{F01D7} Opus 5.5 ($4.50 spent) | ctx ?",
	);
	// Through the proxy, the requested model picks the upstream that bills it.
	const proxy = { ANTHROPIC_BASE_URL: "https://proxy.example" };
	const model = (id: string) =>
		JSON.stringify({
			model: { id, display_name: "Claude Opus 5.5" },
			context_window: null,
		});
	expect(run(model("copilot/claude-opus-5.5"), proxy)).toBe(
		"\uF09B Opus 5.5 (31%) | ctx ?",
	);
	expect(run(model("claude-opus-5-5[1m]"), proxy)).toBe(
		"\uEC82 Opus 5.5 (27% \x1b[2m61%\x1b[22m) | ctx ?",
	);
	// A model the proxy catalog doesn't list is never guessed.
	expect(run(model("unknown"), proxy)).toBe("\uEC19 Opus 5.5 | ctx ?");
	// Gateways the snapshot doesn't know bill elsewhere: no subscription number.
	const gateways: Record<string, string>[] = [
		{ ANTHROPIC_BASE_URL: "https://other.example" },
		{ CLAUDE_CODE_USE_BEDROCK: "1" },
	];
	for (const extra of gateways) {
		expect(run(input, extra)).toBe("\uEC19 Opus 5.5 | ctx ?");
	}
});

test("missing context is not treated as zero; invalid JSON is quiet", () => {
	expect(run('{"context_window":null}')).toBe("\uEC19 Claude | ctx ?");
	expect(run("{")).toBe("");
});
