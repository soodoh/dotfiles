import { readFileSync } from "node:fs";
import { hexToAnsi, type Theme } from "./render";

/**
 * Pi's built-in dark theme as Pi resolves it. Harnesses that run a statusline
 * command (Claude Code, agy) expose no theme to it, so the tokens the shared
 * renderers use are fixed here.
 */
const PI_DARK: Record<string, string> = {
	success: "#68b78d",
	warning: "#cd9a22",
	error: "#ea7f81",
	dim: "#7e888e",
	thinkingOff: "#6c767b",
	thinkingMinimal: "#68808d",
	thinkingLow: "#5489a4",
	thinkingMedium: "#6185cc",
	thinkingHigh: "#9776e5",
	thinkingXhigh: "#de54c1",
	thinkingMax: "#fe5462",
};

export const theme: Theme = {
	fg(color, text) {
		const hex = PI_DARK[color];
		return hex ? `${hexToAnsi(hex)}${text}\x1b[39m` : text;
	},
};

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function nestedRecord(
	value: Record<string, unknown>,
	key: string,
): Record<string, unknown> | undefined {
	const child = value[key];
	return isRecord(child) ? child : undefined;
}

/** The session state the harness pipes in; undefined when it is not an object. */
export function readStdinJson(): Record<string, unknown> | undefined {
	try {
		const data: unknown = JSON.parse(readFileSync(0, "utf8"));
		return isRecord(data) ? data : undefined;
	} catch {
		return undefined;
	}
}
