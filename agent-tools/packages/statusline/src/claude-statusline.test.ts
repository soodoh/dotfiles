import { type ChildProcess, execFileSync, spawn } from "node:child_process";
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
// Each profile links its own Claude settings, so each configures the command.
const commands: Record<string, string> = Object.fromEntries(
	await Promise.all(
		["personal", "work"].map(async (profile) => [
			profile,
			JSON.parse(
				await readFile(
					join(checkout, `dotfiles/${profile}/claude/settings.json`),
					"utf8",
				),
			).statusLine.command,
		]),
	),
);
const command = commands.work;
let home: string;

beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), "claude-statusline-"));
	await mkdir(join(home, ".local/share"), { recursive: true });
	await symlink(checkout, join(home, ".local/share/dotfiles"));
});

const children: ChildProcess[] = [];

afterEach(async () => {
	for (const child of children.splice(0)) child.kill();
	await rm(home, { recursive: true, force: true });
});

// The separator and section icons; colors are compared separately.
const SEP = " \uE0B1 ";
const CTX = "\uE70F";

function run(
	input: string,
	extra: Record<string, string> = {},
	shell = command,
): string {
	const env: Record<string, string | undefined> = {
		...process.env,
		HOME: home,
		XDG_CACHE_HOME: join(home, ".cache"),
		GIT_CONFIG_NOSYSTEM: "1",
		...extra,
	};
	for (const key of [
		"AI_USAGE_SNAPSHOT",
		"COLUMNS",
		"CLAUDE_CODE_USE_BEDROCK",
		"CLAUDE_CODE_USE_VERTEX",
		"CLAUDE_CODE_USE_FOUNDRY",
		// A session running these tests must not lend its own settings.
		"CLAUDE_PID",
		"CLAUDE_CONFIG_DIR",
		"CLAUDE_CODE_AUTO_COMPACT_WINDOW",
	]) {
		if (!(key in extra)) delete env[key];
	}
	if (!("ANTHROPIC_BASE_URL" in extra)) delete env.ANTHROPIC_BASE_URL;
	return execFileSync("sh", ["-c", shell], {
		cwd: home,
		env,
		encoding: "utf8",
		input,
		timeout: 5000,
	}).trim();
}

test.each(Object.entries(commands))(
	"the %s profile's configured command renders",
	(_, shell) => {
		const input = JSON.stringify({ model: { display_name: "Opus" } });
		expect(stripVTControlCharacters(run(input, {}, shell))).toContain("Opus");
	},
);

test("the configured command renders Claude input and reads the current workspace, not its launch cwd", async () => {
	const cwd = join(home, "repo with spaces");
	await mkdir(cwd);
	execFileSync("git", ["init", "-b", "fixture"], { cwd, stdio: "ignore" });
	await writeFile(join(cwd, "both"), "stage me\n");
	execFileSync("git", ["add", "both"], { cwd });
	await writeFile(join(cwd, "both"), "unstaged edit\n");
	await writeFile(join(cwd, "untracked"), "");
	const output = run(
		JSON.stringify({
			workspace: { current_dir: cwd },
			model: { display_name: "Opus" },
			effort: { level: "high" },
			fast_mode: true,
			context_window: { used_percentage: 72.4, context_window_size: 200000 },
		}),
	);
	// Without a usage snapshot the model keeps the generic chip and no number.
	expect(stripVTControlCharacters(output).split("\n")).toEqual([
		`\uEC19 Opus \uF0E7${SEP}\uF0EB high${SEP}\uF126 fixture *1 +1${SEP}${CTX} 72.4%/200k`,
	]);
	// Dirty branch and >70% context warn; effort uses its level color.
	const warning = "\x1b[38;2;205;154;34m";
	expect(output).toContain(`${warning}\uF126 fixture`);
	expect(output).toContain(`${warning}72.4%/200k`);
	expect(output).toContain("\x1b[38;2;151;118;229m\uF0EB high");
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
				provider("copilot", "\uF09B", "31%", [], { name: "Copilot" }),
			],
			routes: {
				baseUrls: ["https://proxy.example"],
				models: {
					"claude-opus-5-5": "anthropic",
					"copilot/claude-opus-5.5": "copilot",
					"copilot/gpt-6.2-sol": "copilot",
				},
			},
		}),
	);
	const input =
		'{"model":{"display_name":"Claude Opus 5.5"},"context_window":null}';
	// 5-hour, then the weekly % faint in the same color.
	expect(run(input)).toContain("\uEC82 Opus 5.5 (27% \x1b[2m61%\x1b[22m)");
	expect(
		stripVTControlCharacters(
			run(input, { ANTHROPIC_BASE_URL: "https://hub.example/v1" }),
		),
	).toBe(`\u{F01D7} Opus 5.5 ($4.50 spent)${SEP}${CTX} ?`);
	// Through the proxy, the requested model picks the upstream that bills it.
	const proxy = { ANTHROPIC_BASE_URL: "https://proxy.example" };
	const model = (id: string) =>
		JSON.stringify({
			model: { id, display_name: "Claude Opus 5.5" },
			context_window: null,
		});
	expect(
		stripVTControlCharacters(run(model("copilot/claude-opus-5.5"), proxy)),
	).toBe(`\uF09B Opus 5.5 (31%)${SEP}${CTX} ?`);
	expect(
		stripVTControlCharacters(run(model("claude-opus-5-5[1m]"), proxy)),
	).toBe(`\uEC82 Opus 5.5 (27% 61%)${SEP}${CTX} ?`);
	// Picker labels carry no provider; a provider suffix the icon repeats goes,
	// even before a trailing context suffix or while Copilot is disabled in /v1/models.
	expect(
		stripVTControlCharacters(
			run(
				JSON.stringify({
					model: {
						id: "copilot/gpt-6.2-sol",
						display_name: "GPT-6.2 Sol (Copilot)",
					},
					context_window: null,
				}),
				proxy,
			),
		),
	).toBe(`\uF09B GPT-6.2 Sol (31%)${SEP}${CTX} ?`);
	expect(
		stripVTControlCharacters(
			run(
				JSON.stringify({
					model: {
						id: "copilot/claude-sonnet-5.5",
						display_name: "Sonnet 5.5 (Copilot) (1M context)",
					},
					context_window: null,
				}),
				proxy,
			),
		),
	).toBe(`\uF09B Sonnet 5.5 (1M context) (31%)${SEP}${CTX} ?`);
	// A model the proxy catalog doesn't list is never guessed.
	expect(stripVTControlCharacters(run(model("unknown"), proxy))).toBe(
		`\uEC19 Opus 5.5${SEP}${CTX} ?`,
	);
	// Gateways the snapshot doesn't know bill elsewhere: no subscription number.
	const gateways: Record<string, string>[] = [
		{ ANTHROPIC_BASE_URL: "https://other.example" },
		{ CLAUDE_CODE_USE_BEDROCK: "1" },
	];
	for (const extra of gateways) {
		expect(stripVTControlCharacters(run(input, extra))).toBe(
			`\uEC19 Opus 5.5${SEP}${CTX} ?`,
		);
	}
});

test("a gateway Sketchybar does not show draws its usage when ai-usage tracks it, else its icon", async () => {
	await mkdir(join(home, ".cache/ai-usage"), { recursive: true });
	const writeSnapshot = (hidden: Record<string, unknown>[]) =>
		writeFile(
			join(home, ".cache/ai-usage/snapshot.json"),
			JSON.stringify({
				schema: 1,
				generatedAt: Date.now(),
				providers: [
					{
						id: "copilot",
						icon: "\uF09B",
						auth: "ok",
						brief: "31%",
						baseUrls: [],
					},
				],
				hidden,
				identities: [
					{ id: "copilot", icon: "\uF09B", baseUrls: [] },
					{
						id: "llm-hub",
						icon: "\u{F01D7}",
						baseUrls: ["https://hub.example"],
					},
				],
			}),
		);
	const input = JSON.stringify({
		model: { id: "claude-opus-5-5", display_name: "Opus 5.5" },
		context_window: null,
	});
	const render = () =>
		stripVTControlCharacters(
			run(input, { ANTHROPIC_BASE_URL: "https://hub.example" }),
		);
	await writeSnapshot([]);
	expect(render()).toBe(`\u{F01D7} Opus 5.5${SEP}${CTX} ?`);
	await writeSnapshot([
		{
			id: "llm-hub",
			icon: "\u{F01D7}",
			auth: "ok",
			brief: "42%",
			baseUrls: ["https://hub.example"],
		},
	]);
	expect(render()).toBe(`\u{F01D7} Opus 5.5 (42%)${SEP}${CTX} ?`);
});

test("ignores a stale snapshot or one with an unknown schema", async () => {
	await mkdir(join(home, ".cache/ai-usage"), { recursive: true });
	const render = async (snapshot: Record<string, unknown>) => {
		await writeFile(
			join(home, ".cache/ai-usage/snapshot.json"),
			JSON.stringify({
				schema: 1,
				generatedAt: Date.now(),
				providers: [
					{ id: "anthropic", icon: "\uEC82", auth: "ok", brief: "27%" },
				],
				...snapshot,
			}),
		);
		return stripVTControlCharacters(run('{"model":{"display_name":"Opus"}}'));
	};
	expect(await render({})).toContain("\uEC82 Opus (27%)");
	for (const unusable of [
		{ generatedAt: Date.now() - 2 * 60 * 60_000 },
		{ schema: 2 },
	]) {
		expect(await render(unusable)).toBe(`\uEC19 Opus${SEP}${CTX} ?`);
	}
});

test("a section wider than the row wraps within it and keeps its color on every row", () => {
	const name = "A-model-name-longer-than-the-terminal-is-wide";
	const columns = 20;
	const rows = run(JSON.stringify({ model: { display_name: name } }), {
		COLUMNS: String(columns),
	}).split("\n");
	const text = rows.map((row) => stripVTControlCharacters(row));
	for (const row of text) expect([...row].length).toBeLessThan(columns);
	expect(text.join("")).toContain(name);
	const modelRows = rows.slice(0, -1);
	expect(modelRows.length).toBeGreaterThan(2);
	for (const row of modelRows) expect(row).toContain("\x1b[38;2;215;135;175m");
});

test("missing context is not treated as zero; invalid JSON is quiet", () => {
	expect(stripVTControlCharacters(run('{"context_window":null}'))).toBe(
		`\uEC19 Claude${SEP}${CTX} ?`,
	);
	expect(run("{")).toBe("");
});

test("vim modes render as distinct chips leading the model, and only when vim is on", () => {
	const render = (vim?: { mode: string }) =>
		stripVTControlCharacters(
			run(JSON.stringify({ model: { display_name: "Opus" }, vim })),
		);
	const plain = render();
	const chips = ["NORMAL", "INSERT", "VISUAL", "VISUAL LINE"].map((mode) => {
		const line = render({ mode });
		// Two spaces, not a separator, between the chip and the model.
		expect(line.endsWith(`  ${plain}`)).toBe(true);
		const chip = line.slice(0, -`  ${plain}`.length);
		expect(chip).not.toContain(SEP.trim());
		return chip;
	});
	expect(new Set(chips).size).toBe(chips.length);
	// A mode Claude adds later still shows, by name.
	expect(render({ mode: "REPLACE" })).toContain("replace");
});

test("rows wrap between sections to fit COLUMNS, since Claude truncates them", () => {
	const input = JSON.stringify({
		model: { display_name: "Opus" },
		effort: { level: "high" },
		vim: { mode: "NORMAL" },
		context_window: { used_percentage: 12.3, context_window_size: 200000 },
	});
	const oneRow = stripVTControlCharacters(run(input));
	const sections = oneRow.split(SEP);
	for (const columns of [20, 26, 32]) {
		const rows = stripVTControlCharacters(
			run(input, { COLUMNS: String(columns) }),
		).split("\n");
		expect(rows.length).toBeGreaterThan(1);
		for (const row of rows) expect([...row].length).toBeLessThan(columns);
		// Every section survives whole and in order.
		expect(rows.flatMap((row) => row.split(SEP))).toEqual(sections);
	}
	expect(
		stripVTControlCharacters(run(input, { COLUMNS: "500" })).split("\n"),
	).toEqual([oneRow]);
});

test("context is measured against the auto-compact window the session's settings resolve", async () => {
	// A stand-in for the Claude process: its argv carries `--settings` the way
	// the launchers pass it, inline JSON (work) or a path (personal).
	const claude = (settings: string, ...extra: string[]) => {
		const child = spawn(
			process.execPath,
			[
				"-e",
				"setInterval(() => {}, 1000)",
				"--",
				...extra,
				"--settings",
				settings,
			],
			{ stdio: "ignore" },
		);
		children.push(child);
		return String(child.pid);
	};
	const status = (id: string, extra: Record<string, string>) =>
		stripVTControlCharacters(
			run(
				JSON.stringify({
					model: { id, display_name: "M" },
					workspace: { current_dir: home, project_dir: home },
					context_window: {
						used_percentage: 13.6,
						context_window_size: 1000000,
						current_usage: {
							input_tokens: 6000,
							cache_creation_input_tokens: 0,
							cache_read_input_tokens: 130000,
						},
					},
				}),
				extra,
			),
		).split(SEP)[1];
	const user = (settings: object) =>
		writeFile(join(home, ".claude/settings.json"), JSON.stringify(settings));
	await mkdir(join(home, ".claude"), { recursive: true });
	await user({ modelSettings: { "claude-opus-5-5": { effortLevel: "high" } } });

	// Work `cc`: inline JSON whose strings hold spaces and option-like text.
	const work = claude(
		JSON.stringify({
			modelPicker: {
				options: [{ model: "x", description: "Not --settings {" }],
			},
			modelSettings: {
				"copilot/gpt-6.2-sol": { autoCompactWindow: 272000 },
				"claude-haiku-5-5": { autoCompactWindow: 100000 },
			},
		}),
	);
	expect(status("copilot/gpt-6.2-sol", { CLAUDE_PID: work })).toBe(
		`${CTX} 50.0%/272k`,
	);
	// A gateway's dotted Claude id resolves to the canonical entry.
	expect(status("copilot/claude-haiku-5.5", { CLAUDE_PID: work })).toBe(
		`${CTX} 136.0%/100k`,
	);
	// No entry for the model: the reported window stands.
	expect(status("copilot/claude-opus-5.5", { CLAUDE_PID: work })).toBe(
		`${CTX} 13.6%/1.0M`,
	);
	// The environment variable outranks every settings file.
	expect(
		status("copilot/gpt-6.2-sol", {
			CLAUDE_PID: work,
			CLAUDE_CODE_AUTO_COMPACT_WINDOW: "200k",
		}),
	).toBe(`${CTX} 68.0%/200k`);

	// Personal `cc`: a settings path; a higher file's top-level window beats a
	// lower file's per-model entry, and values under 100k are ignored.
	const session = join(home, "session-settings.json");
	await writeFile(session, JSON.stringify({ autoCompactWindow: 400000 }));
	await user({
		modelSettings: { "claude-opus-5-5": { autoCompactWindow: 300000 } },
	});
	const personal = claude(session);
	expect(status("claude-opus-5-5", { CLAUDE_PID: personal })).toBe(
		`${CTX} 34.0%/400k`,
	);
	expect(status("claude-opus-5-5", {})).toBe(`${CTX} 45.3%/300k`);
	await user({ autoCompactWindow: 50000 });
	expect(status("claude-opus-5-5", {})).toBe(`${CTX} 13.6%/1.0M`);
});
