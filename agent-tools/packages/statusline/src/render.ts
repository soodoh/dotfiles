import { formatContextUsage } from "./format";
import type { GitStatus } from "./git-status";

/** Maps the renderers' color tokens to terminal colors. */
export type Theme = {
	fg(color: string, text: string): string;
};

const ANSI_RESET = "\x1b[0m";
// biome-ignore lint/suspicious/noControlCharactersInRegex: SGR sequences start with ESC.
const ANSI_STYLE = /\x1b\[[\d;]*m/g;
const SEPARATOR_COLOR = "\x1b[38;5;244m";
const POWERLINE_THIN_LEFT = "";
const ICONS = {
	bolt: "",
	thinking: "",
	branch: "",
	context: "",
	vim: "\uE62B",
};

type SemanticColor =
	| "model"
	| "gitDirty"
	| "gitClean"
	| "context"
	| "contextWarn"
	| "contextError"
	| "vimNormal"
	| "vimInsert"
	| "vimVisual";
type ColorValue = string;

const COLORS: Record<SemanticColor, ColorValue> = {
	model: "#d787af",
	gitDirty: "warning",
	gitClean: "success",
	context: "dim",
	contextWarn: "warning",
	contextError: "error",
	vimNormal: "success",
	vimInsert: "dim",
	vimVisual: "#9776e5",
};

/** Claude Code's `vim.mode` values; each is a lone glyph, as in an editor's mode chip. */
const VIM_MODES: Record<string, { icon: string; color: SemanticColor }> = {
	NORMAL: { icon: ICONS.vim, color: "vimNormal" },
	INSERT: { icon: "\u{F03EB}", color: "vimInsert" },
	VISUAL: { icon: "\u{F0489}", color: "vimVisual" },
	"VISUAL LINE": { icon: "\u{F0486}", color: "vimVisual" },
};

function withIcon(icon: string, text: string): string {
	return `${icon} ${text}`;
}

export function hexToAnsi(hex: string): string {
	const h = hex.replace("#", "");
	const r = Number.parseInt(h.slice(0, 2), 16);
	const g = Number.parseInt(h.slice(2, 4), 16);
	const b = Number.parseInt(h.slice(4, 6), 16);
	return `\x1b[38;2;${r};${g};${b}m`;
}

function isHexColor(color: ColorValue): boolean {
	return /^#[0-9a-fA-F]{6}$/.test(color);
}

function color(theme: Theme, semantic: SemanticColor, text: string): string {
	const value = COLORS[semantic];
	if (isHexColor(value)) return `${hexToAnsi(value)}${text}${ANSI_RESET}`;
	return theme.fg(value, text);
}

/** `text` is the already formatted `<icon> <model> (<usage>)`. */
export function renderModel(
	theme: Theme,
	text: string,
	boltCount: number,
): string {
	const model = color(theme, "model", text);
	return boltCount > 0
		? `${model} ${theme.fg("warning", ICONS.bolt.repeat(boltCount))}`
		: model;
}

/** Each level (`off` … `max`) has its own `thinking<Level>` color. */
export function renderThinking(theme: Theme, level: string): string {
	const token = `thinking${level.charAt(0).toUpperCase()}${level.slice(1)}`;
	return theme.fg(token, withIcon(ICONS.thinking, level));
}

/** Unknown modes keep the vim glyph and show their name rather than disappearing. */
export function renderVimMode(theme: Theme, mode: string): string {
	const known = VIM_MODES[mode];
	return known
		? color(theme, known.color, known.icon)
		: theme.fg("dim", withIcon(ICONS.vim, mode.toLowerCase()));
}

export function renderGit(theme: Theme, git: GitStatus): string | undefined {
	const { branch, staged, unstaged, untracked } = git;
	const isDirty = staged > 0 || unstaged > 0 || untracked > 0;
	if (!branch && !isDirty) return undefined;

	let content = "";
	if (branch) {
		content = color(
			theme,
			isDirty ? "gitDirty" : "gitClean",
			withIcon(ICONS.branch, branch),
		);
	}

	const indicators: string[] = [];
	if (unstaged > 0) indicators.push(theme.fg("warning", `*${unstaged}`));
	if (staged > 0) indicators.push(theme.fg("success", `+${staged}`));
	if (indicators.length > 0)
		content += content ? ` ${indicators.join(" ")}` : indicators.join(" ");

	return content || undefined;
}

/** An undefined `percent` means unknown. */
export function renderContext(
	theme: Theme,
	percent: number | undefined,
	window: number | undefined,
): string {
	const text = formatContextUsage(percent, window);
	const semantic =
		percent !== undefined && percent > 90
			? "contextError"
			: percent !== undefined && percent > 70
				? "contextWarn"
				: "context";
	return withIcon(ICONS.context, color(theme, semantic, text));
}

export function formatLine(parts: (string | undefined)[]): string {
	const visibleParts = parts.filter((part): part is string => Boolean(part));
	if (visibleParts.length === 0) return "";
	return ` ${visibleParts.join(` ${SEPARATOR_COLOR}${POWERLINE_THIN_LEFT}${ANSI_RESET} `)}${ANSI_RESET} `;
}

/**
 * Wraps one section, reopening its styles on every row: Bun leaves them open
 * across the break, but harnesses may style each row on its own.
 */
function wrapStyled(text: string, width: number): string[] {
	let open = "";
	return Bun.wrapAnsi(text, width, { hard: true })
		.split("\n")
		.map((row) => {
			const styled = open + row;
			for (const [code] of row.matchAll(ANSI_STYLE)) {
				if (code === ANSI_RESET || code === "\x1b[39m") open = "";
				else if (code === "\x1b[22m") open = open.replaceAll("\x1b[2m", "");
				else open += code;
			}
			return styled;
		});
}

/**
 * Packs sections onto as few rows of `width` columns as possible, breaking only
 * between sections; a section wider than a row is wrapped by itself. A `width`
 * of 0 means unknown and yields one row.
 */
export function wrapLineParts(
	parts: (string | undefined)[],
	width: number,
): string[] {
	const visibleParts = parts.filter((part): part is string => Boolean(part));
	if (visibleParts.length === 0) return [];
	if (!width) return [formatLine(visibleParts)];

	const lines: string[] = [];
	let currentParts: string[] = [];

	for (const part of visibleParts) {
		const candidateParts = [...currentParts, part];
		if (Bun.stringWidth(formatLine(candidateParts)) <= width) {
			currentParts = candidateParts;
			continue;
		}

		if (currentParts.length > 0) {
			lines.push(formatLine(currentParts));
			currentParts = [];
		}

		const standaloneLine = formatLine([part]);
		if (Bun.stringWidth(standaloneLine) > width) {
			lines.push(...wrapStyled(standaloneLine, width));
		} else {
			currentParts = [part];
		}
	}

	if (currentParts.length > 0) {
		lines.push(formatLine(currentParts));
	}

	return lines;
}
