import { spawn } from "node:child_process";

export type GitStatus = {
	branch: string | null;
	staged: number;
	unstaged: number;
	untracked: number;
};

export type GitStatusStore = {
	getStatus(
		cwd: string,
		providerBranch: string | null,
		onUpdate: () => void,
	): GitStatus;
	invalidate(): void;
};

export type GitCommandRunner = (
	cwd: string,
	args: readonly string[],
	timeoutMs: number,
) => Promise<string | null>;

export type GitStatusStoreOptions = {
	runGit?: GitCommandRunner;
	now?: () => number;
};

export type GitProcessOptions = {
	timeoutMs?: number;
	maxStdoutBytes?: number;
};

type GitStatusCounts = Omit<GitStatus, "branch">;
type CacheEntry<T> = { value: T; timestamp: number };

export const GIT_REFRESH_INTERVAL_MS = 5000;
const STATUS_TTL_MS = GIT_REFRESH_INTERVAL_MS;
const BRANCH_TTL_MS = GIT_REFRESH_INTERVAL_MS;
const MAX_GIT_STDOUT_BYTES = 64 * 1024;

export function runGitProcess(
	cwd: string,
	args: readonly string[],
	options: GitProcessOptions = {},
): Promise<string | null> {
	const timeoutMs = options.timeoutMs ?? 200;
	const maxStdoutBytes = options.maxStdoutBytes ?? MAX_GIT_STDOUT_BYTES;
	return new Promise((resolve) => {
		let proc: ReturnType<typeof spawn>;
		try {
			proc = spawn("git", args, {
				cwd,
				stdio: ["ignore", "pipe", "ignore"],
			});
		} catch {
			resolve(null);
			return;
		}
		const chunks: Buffer[] = [];
		let stdoutBytes = 0;
		let resolved = false;

		const timeout = setTimeout(() => {
			proc.stdout?.destroy();
			proc.kill();
			finish(null);
		}, timeoutMs);
		timeout.unref();

		function finish(result: string | null): void {
			if (resolved) return;
			resolved = true;
			clearTimeout(timeout);
			resolve(result);
		}

		proc.stdout?.on("error", () => {
			proc.kill();
			finish(null);
		});
		proc.stdout?.on("data", (data: Buffer | string) => {
			if (resolved) return;
			const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
			stdoutBytes += chunk.byteLength;
			if (stdoutBytes > maxStdoutBytes) {
				proc.stdout?.destroy();
				proc.kill();
				finish(null);
				return;
			}
			chunks.push(chunk);
		});
		proc.on("close", (code) =>
			finish(
				code === 0 ? Buffer.concat(chunks).toString("utf8").trimEnd() : null,
			),
		);
		proc.on("error", () => finish(null));
	});
}

function defaultRunGit(
	cwd: string,
	args: readonly string[],
	timeoutMs: number,
): Promise<string | null> {
	return runGitProcess(cwd, args, { timeoutMs });
}

function parseGitStatus(output: string): Omit<GitStatus, "branch"> {
	let staged = 0;
	let unstaged = 0;
	let untracked = 0;

	for (const line of output.split("\n")) {
		if (!line) continue;
		const x = line[0];
		const y = line[1];

		if (x === "?" && y === "?") {
			untracked++;
			continue;
		}
		if (x && x !== " " && x !== "?") staged++;
		if (y && y !== " ") unstaged++;
	}

	return { staged, unstaged, untracked };
}

async function fetchGitBranch(
	cwd: string,
	runGit: GitCommandRunner,
): Promise<string | null> {
	const branch = await runGit(cwd, ["branch", "--show-current"], 200);
	if (branch === null) return null;
	if (branch) return branch;

	const sha = await runGit(cwd, ["rev-parse", "--short", "HEAD"], 200);
	return sha ? `${sha} (detached)` : "detached";
}

const EMPTY_COUNTS: GitStatusCounts = {
	staged: 0,
	unstaged: 0,
	untracked: 0,
};

function notifyListeners(listeners: Iterable<() => void>): void {
	for (const listener of listeners) {
		try {
			listener();
		} catch {
			// Isolate throwing listeners so remaining callers still receive updates.
		}
	}
}

function createCoalescedCache<T>(ttlMs: number, now: () => number) {
	const cachedByKey = new Map<string, CacheEntry<T>>();
	const pendingByKey = new Map<string, Set<() => void>>();
	let invalidation = 0;

	return {
		read(
			key: string,
			fallback: T,
			onUpdate: () => void,
			load: (previous: T | undefined) => Promise<T>,
		): T {
			const cached = cachedByKey.get(key);
			if (cached && now() - cached.timestamp < ttlMs) {
				return cached.value;
			}

			const existing = pendingByKey.get(key);
			if (existing) {
				existing.add(onUpdate);
			} else {
				const fetchId = invalidation;
				const listeners = new Set<() => void>([onUpdate]);
				pendingByKey.set(key, listeners);
				void Promise.resolve().then(async () => {
					if (fetchId !== invalidation) {
						if (pendingByKey.get(key) === listeners) {
							pendingByKey.delete(key);
						}
						return;
					}
					let value: T;
					try {
						value = await load(cached?.value);
					} catch {
						value = cached ? cached.value : fallback;
					} finally {
						if (pendingByKey.get(key) === listeners) {
							pendingByKey.delete(key);
						}
					}
					if (fetchId !== invalidation) return;
					cachedByKey.set(key, { value, timestamp: now() });
					notifyListeners(listeners);
				});
			}

			return cached ? cached.value : fallback;
		},
		invalidate(): void {
			cachedByKey.clear();
			pendingByKey.clear();
			invalidation++;
		},
	};
}

export function createGitStatusStore(
	options: GitStatusStoreOptions = {},
): GitStatusStore {
	const runGit = options.runGit ?? defaultRunGit;
	const now = options.now ?? Date.now;
	const branchCache = createCoalescedCache<string | null>(BRANCH_TTL_MS, now);
	const statusCache = createCoalescedCache<GitStatusCounts>(STATUS_TTL_MS, now);

	return {
		getStatus(cwd, providerBranch, onUpdate) {
			const branch = branchCache.read(cwd, providerBranch, onUpdate, () =>
				fetchGitBranch(cwd, runGit),
			);
			const counts = statusCache.read(cwd, EMPTY_COUNTS, onUpdate, (previous) =>
				runGit(cwd, ["--no-optional-locks", "status", "--porcelain"], 500).then(
					(output) =>
						output !== null
							? parseGitStatus(output)
							: (previous ?? EMPTY_COUNTS),
				),
			);

			return {
				branch,
				staged: counts.staged,
				unstaged: counts.unstaged,
				untracked: counts.untracked,
			};
		},
		invalidate() {
			statusCache.invalidate();
			branchCache.invalidate();
		},
	};
}

export const defaultGitStatusStore = createGitStatusStore();
