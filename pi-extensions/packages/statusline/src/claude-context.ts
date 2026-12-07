import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

/**
 * Claude Code reports a model's full context window to statuslines, not the
 * auto-compact window it compacts at. This resolves that window the way Claude
 * Code does (checked against 2.1.332):
 *  - `CLAUDE_CODE_AUTO_COMPACT_WINDOW` beats `--autocompact`, which beats settings.
 *  - Among settings files, the highest-precedence file that sets either a
 *    `modelSettings` entry for the model or a top-level `autoCompactWindow`
 *    decides; within a file the model's entry wins.
 *  - A recognized Claude id, including a gateway's dotted or dated form, uses
 *    its canonical entry (`claude-haiku-5-5`); other ids use their exact key.
 *  - Values under 100k are ignored.
 */

const MINIMUM = 100_000;

type Settings = Record<string, unknown>;

function isRecord(value: unknown): value is Settings {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A token count: a number, or a string like `272000`, `272k`, or `1M`. */
export function parseTokens(value: unknown): number | undefined {
	let tokens: number | undefined;
	if (typeof value === "number") tokens = value;
	else if (typeof value === "string") {
		const match = /^\s*(\d+(?:\.\d+)?)\s*([km]?)\s*$/i.exec(value);
		if (match) {
			const scale = { "": 1, k: 1e3, m: 1e6 }[match[2].toLowerCase()] ?? 1;
			tokens = Number(match[1]) * scale;
		}
	}
	return tokens !== undefined && Number.isFinite(tokens) && tokens >= MINIMUM
		? Math.round(tokens)
		: undefined;
}

/** The canonical id Claude Code files a recognized Claude model's settings under. */
export function canonicalClaudeId(model: string): string | undefined {
	const match = /claude-(opus|sonnet|haiku|fable)-(\d+)[.-](\d+)/i.exec(model);
	return match
		? `claude-${match[1].toLowerCase()}-${match[2]}-${match[3]}`
		: undefined;
}

function settingsWindow(settings: Settings, model: string | undefined) {
	const entries = isRecord(settings.modelSettings)
		? settings.modelSettings
		: {};
	const keys = model ? [canonicalClaudeId(model), model] : [];
	for (const key of keys) {
		const entry = key ? entries[key] : undefined;
		const tokens = isRecord(entry)
			? parseTokens(entry.autoCompactWindow)
			: undefined;
		if (tokens) return tokens;
	}
	return parseTokens(settings.autoCompactWindow);
}

/**
 * The last value of each option in a command line. Inline JSON values are
 * skipped whole, so text inside them is never read as an option. `ps` joins
 * argv with spaces, so a path value ends at the first space.
 */
export function commandOptions(
	cmdline: string,
	names: readonly string[],
): Record<string, string> {
	const found: Record<string, string> = {};
	const option = new RegExp(`(?:^|\\s)--(${names.join("|")})(?:=|\\s+)`, "g");
	for (let match = option.exec(cmdline); match; match = option.exec(cmdline)) {
		const start = match.index + match[0].length;
		const end =
			cmdline[start] === "{"
				? jsonObjectEnd(cmdline, start)
				: cmdline.slice(start).search(/\s|$/) + start;
		if (end <= start) break;
		found[match[1]] = cmdline.slice(start, end);
		option.lastIndex = end;
	}
	return found;
}

function jsonObjectEnd(text: string, start: number): number {
	let depth = 0;
	let inString = false;
	for (let i = start; i < text.length; i++) {
		const char = text[i];
		if (inString) {
			if (char === "\\") i++;
			else if (char === '"') inString = false;
		} else if (char === '"') inString = true;
		else if (char === "{") depth++;
		else if (char === "}" && --depth === 0) return i + 1;
	}
	return -1;
}

/** The Claude Code process's command line, which holds `--settings`. */
function claudeCommandLine(pid: string | undefined): string {
	if (!pid || !/^\d+$/.test(pid)) return "";
	try {
		return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ");
	} catch {
		try {
			return execFileSync("ps", ["-ww", "-o", "args=", "-p", pid], {
				encoding: "utf8",
				timeout: 1000,
				stdio: ["ignore", "pipe", "ignore"],
			});
		} catch {
			return "";
		}
	}
}

function readSettings(path: string): Settings | undefined {
	try {
		const value = JSON.parse(readFileSync(path, "utf8"));
		return isRecord(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

function flagSettings(value: string | undefined, projectDir: string) {
	if (!value) return undefined;
	if (value.startsWith("{")) {
		try {
			const parsed = JSON.parse(value);
			return isRecord(parsed) ? parsed : undefined;
		} catch {
			return undefined;
		}
	}
	return readSettings(isAbsolute(value) ? value : resolve(projectDir, value));
}

const MANAGED_SETTINGS =
	process.platform === "darwin"
		? "/Library/Application Support/ClaudeCode/managed-settings.json"
		: "/etc/claude-code/managed-settings.json";

/**
 * The session's settings files, highest precedence first (managed, the
 * launcher's `--settings`, project local, project, user), each read lazily.
 * `--settings` comes from the Claude process's command line, so each
 * launcher's settings apply without extra wiring.
 */
export function claudeSettingsLayers(
	projectDir: string,
	env: NodeJS.ProcessEnv = process.env,
	options = commandOptions(claudeCommandLine(env.CLAUDE_PID), ["settings"]),
): (() => Settings | undefined)[] {
	const userDir = env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
	return [
		() => readSettings(MANAGED_SETTINGS),
		() => flagSettings(options.settings, projectDir),
		() => readSettings(join(projectDir, ".claude/settings.local.json")),
		() => readSettings(join(projectDir, ".claude/settings.json")),
		() => readSettings(join(userDir, "settings.json")),
	];
}

/** The session's auto-compact window, if anything sets one. */
export function claudeAutoCompactWindow(
	model: string | undefined,
	projectDir: string,
	env: NodeJS.ProcessEnv = process.env,
): number | undefined {
	const fromEnv = parseTokens(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW);
	if (fromEnv) return fromEnv;
	const options = commandOptions(claudeCommandLine(env.CLAUDE_PID), [
		"settings",
		"autocompact",
	]);
	const fromFlag = parseTokens(options.autocompact);
	if (fromFlag) return fromFlag;
	for (const layer of claudeSettingsLayers(projectDir, env, options)) {
		const settings = layer();
		const tokens = settings ? settingsWindow(settings, model) : undefined;
		if (tokens) return tokens;
	}
	return undefined;
}

/**
 * Context usage against the window Claude Code compacts at: the reported
 * window, or a smaller auto-compact window.
 */
export function effectiveContext(
	context: Settings | undefined,
	autoCompactWindow: number | undefined,
): { percent: number | undefined; window: number | undefined } {
	const reported = context?.context_window_size;
	const window =
		typeof reported === "number" && reported > 0 ? reported : undefined;
	const percent =
		typeof context?.used_percentage === "number"
			? context.used_percentage
			: undefined;
	if (!window || !autoCompactWindow || autoCompactWindow >= window) {
		return { percent, window };
	}
	const usage = isRecord(context?.current_usage)
		? context.current_usage
		: undefined;
	const counted = usage
		? ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"]
				.map((key) => usage[key])
				.filter((value): value is number => typeof value === "number")
		: [];
	const tokens =
		counted.length > 0
			? counted.reduce((sum, value) => sum + value, 0)
			: percent !== undefined
				? (percent / 100) * window
				: undefined;
	return {
		percent:
			tokens !== undefined ? (tokens / autoCompactWindow) * 100 : undefined,
		window: autoCompactWindow,
	};
}
