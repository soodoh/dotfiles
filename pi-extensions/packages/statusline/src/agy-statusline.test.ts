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
import { stripVTControlCharacters } from "node:util";
import { afterEach, beforeEach, expect, test } from "vitest";

const checkout = fileURLToPath(new URL("../../../../", import.meta.url));
const readJson = async (path: string) =>
	JSON.parse(await readFile(join(checkout, path), "utf8"));
const common = await readJson("dotfiles/common/antigravity/settings.json");
const command: string = common.statusLine.command;
let home: string;

beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), "agy-statusline-"));
	await mkdir(join(home, ".local/share"), { recursive: true });
	await symlink(checkout, join(home, ".local/share/dotfiles"));
});

afterEach(async () => {
	await rm(home, { recursive: true, force: true });
});

const SEP = "  ";
const CTX = "";
const ANTIGRAVITY = "\u{F02AD}";

function run(input: unknown, extra: Record<string, string> = {}): string {
	const env: Record<string, string | undefined> = {
		...process.env,
		HOME: home,
		XDG_CACHE_HOME: join(home, ".cache"),
		GIT_CONFIG_NOSYSTEM: "1",
		...extra,
	};
	if (!("AI_USAGE_SNAPSHOT" in extra)) delete env.AI_USAGE_SNAPSHOT;
	return stripVTControlCharacters(
		execFileSync("sh", ["-c", command], {
			cwd: home,
			env,
			encoding: "utf8",
			input: typeof input === "string" ? input : JSON.stringify(input),
			timeout: 5000,
		}).trim(),
	);
}

async function writeSnapshot() {
	await mkdir(join(home, ".cache/ai-usage"), { recursive: true });
	await writeFile(
		join(home, ".cache/ai-usage/snapshot.json"),
		JSON.stringify({
			schema: 1,
			generatedAt: Date.now(),
			providers: [
				{ id: "antigravity", icon: ANTIGRAVITY, auth: "ok", brief: "12%" },
			],
		}),
	);
}

const model = (
	label: string,
	context: unknown = null,
	effort: string | null = "high",
) => ({
	workspace: { current_dir: "/" },
	model: { id: label, display_name: label, ...(effort ? { effort } : {}) },
	context_window: context,
});
const neon = (context?: unknown) => model("Gemini 4 Neon (High)", context);

test("renders native Antigravity usage and strips redundant effort suffix from model name", async () => {
	await writeSnapshot();
	expect(run(neon())).toBe(
		`${ANTIGRAVITY} Gemini 4 Neon (12%)${SEP}\uF0EB high${SEP}${CTX} ?/1.0M`,
	);
	// Without a separate effort indicator, keep the full display name intact.
	expect(run(model("Gemini 4 Neon (High)", null, null))).toBe(
		`${ANTIGRAVITY} Gemini 4 Neon (High) (12%)${SEP}${CTX} ?/1.0M`,
	);
});

test("context uses agy's window, else counts the current prompt against Gemini's", () => {
	const context = (value: Record<string, unknown>) =>
		run(neon({ context_window_size: 0, ...value }))
			.split(SEP)
			.at(-1);
	// The current prompt wins over the session's running total.
	expect(
		context({
			total_input_tokens: 999_999,
			current_usage: { input_tokens: 52_429, cache_read_input_tokens: 52_429 },
		}),
	).toBe(`${CTX} 10.0%/1.0M`);
	// Before the first response only the running total exists.
	expect(context({ total_input_tokens: 104_858, current_usage: null })).toBe(
		`${CTX} 10.0%/1.0M`,
	);
	// A window agy does report is used as reported.
	expect(context({ context_window_size: 200_000, used_percentage: 50 })).toBe(
		`${CTX} 50.0%/200k`,
	);
});

test("invalid input is quiet", () => {
	expect(run("not json")).toBe("");
});
