import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { isRecord, nonEmptyString } from "../store";

/**
 * Which account ran each Antigravity model turn, read from agy's own process
 * logs. Transcripts record no account, and one agy data directory (the CLI's
 * `~/.gemini/antigravity-cli`) serves whichever account is signed in, so the
 * directory alone cannot say. Each agy process (`agy` CLI or T3 Code's
 * `agy acp`) writes one log under `<data dir>/log/` with its sign-in
 * (`applyAuthResult: … authMethod=…, quotaProject=…`) and the conversations it
 * ran. agy keeps only its newest logs, so each one is summarized into a ledger
 * that outlives it.
 *
 * The log format is undocumented. Anything that suggests it changed is
 * reported as a problem, so the parser is updated instead of silently
 * undercounting.
 */

/** Who a process was signed in as. */
export type AgyIdentity = { method: string; project?: string };

export type AgyCheck =
	"sign-in" | "auth-method" | "timestamps" | "conversations" | "transcript";

export type AgyProblem = {
	check: AgyCheck;
	detail: string;
	file?: string;
	version?: string;
};

/** One agy process, summarized from its log. */
export type AgySession = {
	/** agy data directory (`…/antigravity-cli` or a T3 profile's `…/antigravity-acp`). */
	dir: string;
	file: string;
	size: number;
	mtimeMs: number;
	start: number;
	end: number;
	version?: string;
	/** Sign-ins in order; signing in again mid-process adds one. */
	identities: (AgyIdentity & { at: number })[];
	conversations: string[];
	/** Model requests the process logged. */
	requests: number;
	problems: AgyProblem[];
};

export type AgyLedger = {
	version: 1;
	/** When the ledger began: earlier logs may already have been pruned. */
	since: number;
	sessions: AgySession[];
};

/** `gcp` is a licensed (business) sign-in; `consumer` a personal one. */
export const KNOWN_AUTH_METHODS = new Set([
	"gcp",
	"consumer",
	"gemini_api_key",
]);

/** Longer than a budget week, so a week's sessions survive agy pruning their logs. */
const RETAIN_MS = 15 * 86_400_000;
/** Transcript and log clocks differ slightly at a process's edges. */
const SLACK_MS = 2 * 60_000;

const GLOG = /^[IWEF](\d{2})(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.\d+)?\s/;
const SIGN_IN =
	/applyAuthResult: email=[^,\s]*, authMethod=([A-Za-z0-9_-]*), quotaProject=([A-Za-z0-9_.:-]*)/;
const SIGN_IN_HINT = /applyAuthResult|authMethod=/;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const CONVERSATION = new RegExp(
	`(?:Created conversation|Streaming conversation|Sending user message to conversation|Starting conversation update stream for|auto-approving:) (${UUID})`,
);
const MODEL_REQUEST = /:streamGenerateContent\b/;
const VERSION = /Language server version: (\S+)/;
const FILE_STAMP = /(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})/;

export function zonedParts(ms: number, timeZone: string) {
	const parts = Object.fromEntries(
		new Intl.DateTimeFormat("en-US", {
			timeZone,
			hourCycle: "h23",
			weekday: "short",
			year: "numeric",
			month: "numeric",
			day: "numeric",
			hour: "numeric",
			minute: "numeric",
			second: "numeric",
		})
			.formatToParts(ms)
			.map((part) => [part.type, part.value]),
	);
	return {
		weekday: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(
			parts.weekday ?? "",
		),
		wall: Date.UTC(
			Number(parts.year),
			Number(parts.month) - 1,
			Number(parts.day),
			Number(parts.hour),
			Number(parts.minute),
			Number(parts.second),
		),
	};
}

/** The instant a zone's wall clock shows `wall` (wall-clock time encoded as UTC ms). */
export function zonedInstant(wall: number, timeZone: string): number {
	const offset = (ms: number) =>
		zonedParts(ms, timeZone).wall - Math.floor(ms / 1000) * 1000;
	const guess = wall - offset(wall);
	return wall - offset(guess);
}

/**
 * Summarize one agy log. Its lines carry month, day, and local time but no
 * year, which comes from the file name (`cli-20261218_122708.log`,
 * `acp-server-20261212_182850-42356.log`), else its modification time.
 */
export function parseAgyLog(
	content: string,
	file: { dir: string; path: string; size: number; mtimeMs: number },
	timeZone: string,
): AgySession {
	const stamp = FILE_STAMP.exec(basename(file.path));
	const base = stamp
		? { year: Number(stamp[1]), month: Number(stamp[2]) }
		: (() => {
				const wall = new Date(zonedParts(file.mtimeMs, timeZone).wall);
				return { year: wall.getUTCFullYear(), month: wall.getUTCMonth() + 1 };
			})();
	const timeOf = (line: string): number | undefined => {
		const match = GLOG.exec(line);
		if (!match) return undefined;
		const [month, day, hour, minute, second] = match.slice(1).map(Number) as [
			number,
			number,
			number,
			number,
			number,
		];
		// A log that runs past New Year continues into the next year; one
		// dated by its modification time began in the previous one.
		const year = stamp
			? base.year + (month < base.month ? 1 : 0)
			: base.year - (month > base.month ? 1 : 0);
		return zonedInstant(
			Date.UTC(year, month - 1, day, hour, minute, second),
			timeZone,
		);
	};

	let first: number | undefined;
	let last: number | undefined;
	let lines = 0;
	let untimed = 0;
	let unrecognizedSignIn: string | undefined;
	let version: string | undefined;
	let requests = 0;
	const identities: AgySession["identities"] = [];
	const conversations = new Set<string>();
	for (const line of content.split("\n")) {
		if (!line.trim()) continue;
		lines += 1;
		const at = timeOf(line);
		if (at !== undefined) {
			first ??= at;
			last = at;
		}
		version ??= VERSION.exec(line)?.[1];
		if (MODEL_REQUEST.test(line)) requests += 1;
		const signIn = SIGN_IN.exec(line);
		if (signIn) {
			if (at === undefined) untimed += 1;
			const method = signIn[1] ?? "";
			identities.push({
				method,
				...(signIn[2] ? { project: signIn[2] } : {}),
				at: at ?? last ?? file.mtimeMs,
			});
			continue;
		}
		if (SIGN_IN_HINT.test(line)) {
			// Quoted in the warning: from the sign-in text on, without addresses.
			unrecognizedSignIn ??= line
				.slice(line.search(SIGN_IN_HINT))
				.replace(/\S+@\S+/g, "…")
				.slice(0, 80);
			continue;
		}
		const conversation = CONVERSATION.exec(line)?.[1];
		if (conversation) {
			if (at === undefined) untimed += 1;
			conversations.add(conversation);
		}
	}

	const start = first ?? file.mtimeMs;
	const session: AgySession = {
		dir: file.dir,
		file: file.path,
		size: file.size,
		mtimeMs: file.mtimeMs,
		start,
		end: Math.max(last ?? start, file.mtimeMs),
		...(version ? { version } : {}),
		identities,
		conversations: [...conversations],
		requests,
		problems: [],
	};
	const problem = (check: AgyCheck, detail: string) =>
		session.problems.push({
			check,
			detail,
			file: basename(file.path),
			...(version ? { version } : {}),
		});
	const active = requests > 0 || conversations.size > 0;
	if (lines > 0 && first === undefined) {
		problem("timestamps", "no line starts with a recognized timestamp");
	} else if (untimed > 0) {
		problem(
			"timestamps",
			`${untimed} sign-in or conversation lines have no recognized timestamp`,
		);
	}
	if (unrecognizedSignIn !== undefined) {
		problem("sign-in", `unrecognized sign-in line "${unrecognizedSignIn}"`);
	} else if (active && identities.length === 0) {
		problem("sign-in", "it ran model requests but has no sign-in line");
	}
	for (const method of new Set(identities.map((item) => item.method))) {
		if (!KNOWN_AUTH_METHODS.has(method))
			problem("auth-method", `unrecognized sign-in method "${method}"`);
	}
	if (requests > 0 && conversations.size === 0) {
		problem("conversations", "it ran model requests but names no conversation");
	}
	return session;
}

function validSession(value: unknown): AgySession | undefined {
	if (!isRecord(value)) return undefined;
	const { dir, file, size, mtimeMs, start, end, requests } = value;
	if (
		typeof dir !== "string" ||
		typeof file !== "string" ||
		![size, mtimeMs, start, end, requests].every(
			(n) => typeof n === "number" && Number.isFinite(n),
		) ||
		!Array.isArray(value.identities) ||
		!Array.isArray(value.conversations) ||
		!Array.isArray(value.problems)
	)
		return undefined;
	const identities = value.identities.flatMap((item) =>
		isRecord(item) &&
		typeof item.method === "string" &&
		typeof item.at === "number"
			? [
					{
						method: item.method,
						...(nonEmptyString(item.project)
							? { project: item.project as string }
							: {}),
						at: item.at,
					},
				]
			: [],
	);
	const problems = value.problems.flatMap((item): AgyProblem[] =>
		isRecord(item) &&
		typeof item.check === "string" &&
		typeof item.detail === "string"
			? [
					{
						check: item.check as AgyCheck,
						detail: item.detail,
						...(typeof item.file === "string" ? { file: item.file } : {}),
						...(typeof item.version === "string"
							? { version: item.version }
							: {}),
					},
				]
			: [],
	);
	return {
		dir,
		file,
		size: size as number,
		mtimeMs: mtimeMs as number,
		start: start as number,
		end: end as number,
		...(typeof value.version === "string" ? { version: value.version } : {}),
		identities,
		conversations: value.conversations.filter(
			(item): item is string => typeof item === "string",
		),
		requests: requests as number,
		problems,
	};
}

/**
 * Bring the ledger up to date with each data directory's `log/*.log`: new or
 * changed logs are read again, unchanged ones reuse their summary, and a
 * deleted log keeps its summary until it is older than any budget week needs.
 */
export function updateAgyLedger(
	dirs: string[],
	previous: unknown,
	now: number,
	timeZone: string,
): AgyLedger {
	const known = new Map<string, AgySession>();
	if (
		isRecord(previous) &&
		previous.version === 1 &&
		Array.isArray(previous.sessions)
	) {
		for (const item of previous.sessions) {
			const session = validSession(item);
			if (session) known.set(session.file, session);
		}
	}
	const since =
		isRecord(previous) &&
		previous.version === 1 &&
		typeof previous.since === "number"
			? previous.since
			: now;
	const cutoff = now - RETAIN_MS;
	const sessions = new Map<string, AgySession>();
	for (const dir of dirs) {
		const logDir = join(dir, "log");
		let names: string[];
		try {
			names = readdirSync(logDir);
		} catch {
			continue;
		}
		for (const name of names) {
			if (!name.endsWith(".log")) continue;
			const path = join(logDir, name);
			let stat: ReturnType<typeof statSync>;
			try {
				stat = statSync(path);
			} catch {
				continue;
			}
			if (!stat.isFile() || stat.mtimeMs < cutoff) continue;
			const cached = known.get(path);
			if (
				cached &&
				cached.dir === dir &&
				cached.size === stat.size &&
				cached.mtimeMs === stat.mtimeMs
			) {
				sessions.set(path, cached);
				continue;
			}
			let content: string;
			try {
				content = readFileSync(path, "utf8");
			} catch {
				if (cached) sessions.set(path, cached);
				continue;
			}
			sessions.set(
				path,
				parseAgyLog(
					content,
					{ dir, path, size: stat.size, mtimeMs: stat.mtimeMs },
					timeZone,
				),
			);
		}
	}
	for (const [path, session] of known) {
		if (
			!sessions.has(path) &&
			session.end >= cutoff &&
			dirs.includes(session.dir)
		)
			sessions.set(path, session);
	}
	return {
		version: 1,
		since,
		sessions: [...sessions.values()].sort(
			(a, b) => a.start - b.start || a.file.localeCompare(b.file),
		),
	};
}

export function sameIdentity(a: AgyIdentity, b: AgyIdentity): boolean {
	return a.method === b.method && (a.project ?? "") === (b.project ?? "");
}

/** The latest sign-in a session had made by `at` (its first, for earlier turns). */
function identityAt(session: AgySession, at: number): AgyIdentity | undefined {
	let found = session.identities[0];
	for (const identity of session.identities) {
		if (identity.at <= at) found = identity;
	}
	return found ? { method: found.method, project: found.project } : undefined;
}

export type Attribution =
	/** A logged process named the conversation and was running at the time. */
	| { kind: "logged"; identity?: AgyIdentity; session: AgySession }
	/**
	 * A process that began after the ledger did was running then, yet no log
	 * named the conversation: a sign the conversation lines changed.
	 */
	| { kind: "unclaimed"; session: AgySession }
	/** No log covers that time (pruned before the ledger saw it, or logged elsewhere). */
	| { kind: "unlogged" };

/**
 * Which process (and so which sign-in) ran one turn of a conversation.
 * Processes that began before the ledger are never evidence of a format
 * change: the turn's own process may have had its log pruned before then.
 */
export function attributeTurn(
	sessions: AgySession[],
	conversation: string,
	at: number,
	since: number,
): Attribution {
	let best: AgySession | undefined;
	let covering: AgySession | undefined;
	for (const session of sessions) {
		if (session.start - SLACK_MS > at || at > session.end + SLACK_MS) continue;
		if (session.start >= since) covering ??= session;
		if (
			session.conversations.includes(conversation) &&
			(!best || session.start > best.start)
		)
			best = session;
	}
	if (best)
		return { kind: "logged", identity: identityAt(best, at), session: best };
	if (covering) return { kind: "unclaimed", session: covering };
	return { kind: "unlogged" };
}

/** The current sign-in of a data directory: its newest process's last sign-in. */
export function currentIdentity(
	sessions: AgySession[],
): AgyIdentity | undefined {
	let latest: AgySession | undefined;
	for (const session of sessions) {
		if (session.identities.length === 0) continue;
		if (!latest || session.start >= latest.start) latest = session;
	}
	const last = latest?.identities.at(-1);
	return last ? { method: last.method, project: last.project } : undefined;
}

/** Distinct sign-ins across sessions. */
export function identitiesOf(sessions: AgySession[]): AgyIdentity[] {
	const found: AgyIdentity[] = [];
	for (const session of sessions) {
		for (const { method, project } of session.identities) {
			const identity = { method, project };
			if (!found.some((item) => sameIdentity(item, identity)))
				found.push(identity);
		}
	}
	return found;
}
