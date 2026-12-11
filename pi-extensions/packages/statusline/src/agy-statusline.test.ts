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
const profiles = Object.fromEntries(
	await Promise.all(
		["personal", "work"].map(async (profile) => [
			profile,
			await readJson(`dotfiles/${profile}/antigravity/settings.json`),
		]),
	),
);
const command: string = common.statusLine.command;
let home: string;

beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), "agy-statusline-"));
	await mkdir(join(home, ".local/share"), { recursive: true });
	await symlink(checkout, join(home, ".local/share/dotfiles"));
	await useProfile("work");
});

afterEach(async () => {
	await rm(home, { recursive: true, force: true });
});

/** agy's settings as mise applies them: the profile's keys over the common ones. */
async function useProfile(profile: string) {
	await mkdir(join(home, ".gemini/antigravity-cli"), { recursive: true });
	await writeFile(
		join(home, ".gemini/antigravity-cli/settings.json"),
		JSON.stringify({ ...common, ...profiles[profile] }),
	);
}

const SEP = "  ";
const CTX = "";
const ANTIGRAVITY = "\u{F02AD}";
const PROXY = "https://proxy.example";
const API_KEY = { GOOGLE_GEMINI_BASE_URL: PROXY, GEMINI_API_KEY: "key" };

function run(input: unknown, extra: Record<string, string> = {}): string {
	const env: Record<string, string | undefined> = {
		...process.env,
		HOME: home,
		XDG_CACHE_HOME: join(home, ".cache"),
		GIT_CONFIG_NOSYSTEM: "1",
		...extra,
	};
	for (const key of [
		"AI_USAGE_SNAPSHOT",
		"GOOGLE_GEMINI_BASE_URL",
		"GEMINI_API_KEY",
	]) {
		if (!(key in extra)) delete env[key];
	}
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

const OTHER = "\uF0AC";

async function writeSnapshot() {
	await mkdir(join(home, ".cache/ai-usage"), { recursive: true });
	await writeFile(
		join(home, ".cache/ai-usage/snapshot.json"),
		JSON.stringify({
			schema: 1,
			generatedAt: Date.now(),
			providers: [
				{ id: "antigravity", icon: ANTIGRAVITY, auth: "ok", brief: "12%" },
				{ id: "other", icon: OTHER, auth: "ok", brief: "34%" },
			],
			routes: {
				baseUrls: [PROXY],
				models: {
					"gemini-4-neon": "antigravity",
					"second/gemini-4-neon": "other",
				},
			},
		}),
	);
}

const model = (label: string, context: unknown = null) => ({
	workspace: { current_dir: "/" },
	model: { id: label, display_name: label, effort: "high" },
	context_window: context,
});
const neon = (context?: unknown) => model("Gemini 4 Neon (High)", context);

test.each(Object.keys(profiles))(
	"the %s profile's default model bills the account CLIProxyAPI routes it to",
	async (profile) => {
		await useProfile(profile);
		await writeSnapshot();
		// agy names its own models by label and effort; the request is the bare id.
		expect(run(model(profiles[profile].model), API_KEY)).toContain(
			`${ANTIGRAVITY} ${profiles[profile].model} (12%)`,
		);
	},
);

test("a custom model bills the account its URL names; unknown labels are never guessed", async () => {
	await writeSnapshot();
	await writeFile(
		join(home, ".gemini/antigravity-cli/settings.json"),
		JSON.stringify({
			...common,
			customModelsConfig: {
				customModels: {
					"second/gemini-4-neon": {
						modelName: "gemini-api://second/gemini-4-neon",
						label: "Gemini 4 Neon (Second)",
					},
				},
			},
		}),
	);
	expect(run(model("Gemini 4 Neon (Second)"), API_KEY)).toBe(
		`${OTHER} Gemini 4 Neon (Second) (34%)${SEP}\uF0EB high${SEP}${CTX} ?/1.0M`,
	);
	const unknown = model("Gemini 9 (Elsewhere)");
	expect(run(unknown, API_KEY)).not.toMatch(/\d%\)/);
	// Signed in with Google (no key), agy bills that Antigravity account itself.
	expect(run(unknown)).toContain(`${ANTIGRAVITY} Gemini 9 (Elsewhere) (12%)`);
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
