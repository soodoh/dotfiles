import { execFile } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
	createGitStatusStore,
	GIT_REFRESH_INTERVAL_MS,
	type GitCommandRunner,
	runGitProcess,
} from "./git-status";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "pi-statusline-git-test-"));
	tempDirs.push(dir);
	return dir;
}

async function initRepo(dir: string): Promise<void> {
	await execFileAsync("git", ["init", "-b", "main"], { cwd: dir });
	await writeFile(join(dir, "tracked.txt"), "initial\n");
	await execFileAsync("git", ["add", "tracked.txt"], { cwd: dir });
	await execFileAsync(
		"git",
		[
			"-c",
			"user.email=test@example.com",
			"-c",
			"user.name=Test",
			"commit",
			"-m",
			"initial",
		],
		{ cwd: dir },
	);
}

function createDeferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((res) => {
		resolve = res;
	});
	return { promise, resolve };
}

function waitForUpdates(count: number) {
	let seen = 0;
	let done!: () => void;
	const ready = new Promise<void>((resolve) => {
		done = resolve;
	});
	const onUpdate = vi.fn(() => {
		seen++;
		if (seen >= count) done();
	});
	return { onUpdate, ready };
}

function flushTurn(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

afterEach(async () => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	await Promise.all(
		tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
	);
});

describe("statusline git status store", () => {
	test("reports branch and leading-column porcelain counts for staged, unstaged, and untracked files", async () => {
		const calls: Array<{ cwd: string; args: readonly string[] }> = [];
		const runGit: GitCommandRunner = async (cwd, args) => {
			calls.push({ cwd, args });
			if (args[0] === "branch") return "main";
			if (args.includes("--porcelain")) {
				return [" M tracked.txt", "A  staged.txt", "?? untracked.txt"].join(
					"\n",
				);
			}
			return null;
		};
		const store = createGitStatusStore({ runGit, now: () => 1_000 });
		const { onUpdate, ready } = waitForUpdates(2);

		expect(store.getStatus("/repo", "fallback", onUpdate)).toEqual({
			branch: "fallback",
			staged: 0,
			unstaged: 0,
			untracked: 0,
		});

		await ready;
		expect(store.getStatus("/repo", "fallback", vi.fn())).toEqual({
			branch: "main",
			staged: 1,
			unstaged: 1,
			untracked: 1,
		});
		expect(calls).toEqual([
			{ cwd: "/repo", args: ["branch", "--show-current"] },
			{ cwd: "/repo", args: ["--no-optional-locks", "status", "--porcelain"] },
		]);
	});

	test("preserves leading porcelain space when the first entry is unstaged only", async () => {
		const runGit: GitCommandRunner = async (_cwd, args) => {
			if (args[0] === "branch") return "main";
			if (args.includes("--porcelain")) return " M tracked.txt";
			return null;
		};
		const store = createGitStatusStore({ runGit, now: () => 1_000 });
		const { onUpdate, ready } = waitForUpdates(2);

		store.getStatus("/repo", null, onUpdate);
		await ready;

		expect(store.getStatus("/repo", null, vi.fn())).toEqual({
			branch: "main",
			staged: 0,
			unstaged: 1,
			untracked: 0,
		});
	});

	test("formats detached HEAD with short SHA and falls back to bare detached when SHA fails", async () => {
		let sha: string | null = "abc1234";
		const runGit: GitCommandRunner = async (_cwd, args) => {
			if (args[0] === "branch") return "";
			if (args[0] === "rev-parse") return sha;
			return "";
		};
		let clock = 1_000;
		const store = createGitStatusStore({ runGit, now: () => clock });

		const first = waitForUpdates(2);
		store.getStatus("/repo", null, first.onUpdate);
		await first.ready;
		expect(store.getStatus("/repo", null, vi.fn()).branch).toBe(
			"abc1234 (detached)",
		);

		sha = null;
		clock += GIT_REFRESH_INTERVAL_MS;
		const second = waitForUpdates(2);
		store.getStatus("/repo", null, second.onUpdate);
		await second.ready;
		expect(store.getStatus("/repo", null, vi.fn()).branch).toBe("detached");
	});

	test("coalesces concurrent callers on one in-flight fetch and isolates throwing listeners", async () => {
		const branchGate = createDeferred<string | null>();
		const statusGate = createDeferred<string | null>();
		let invocations = 0;
		const runGit: GitCommandRunner = async (_cwd, args) => {
			invocations++;
			return args[0] === "branch" ? branchGate.promise : statusGate.promise;
		};
		const store = createGitStatusStore({ runGit, now: () => 1_000 });

		const failingUpdate = vi.fn(() => {
			throw new Error("boom");
		});
		const healthy = waitForUpdates(2);
		store.getStatus("/repo", null, failingUpdate);
		store.getStatus("/repo", null, healthy.onUpdate);

		branchGate.resolve("main");
		statusGate.resolve(" M tracked.txt");
		await healthy.ready;

		expect(invocations).toBe(2);
		expect(failingUpdate).toHaveBeenCalledTimes(2);
		expect(healthy.onUpdate).toHaveBeenCalledTimes(2);
		expect(store.getStatus("/repo", null, vi.fn())).toEqual({
			branch: "main",
			staged: 0,
			unstaged: 1,
			untracked: 0,
		});
	});

	test("invalidate suppresses superseded in-flight callbacks without affecting other stores", async () => {
		const branchGateA = createDeferred<string | null>();
		const statusGateA = createDeferred<string | null>();
		let phaseA = 0;
		const storeA = createGitStatusStore({
			now: () => 1_000,
			runGit: async (_cwd, args) => {
				if (phaseA === 0) {
					return args[0] === "branch"
						? branchGateA.promise
						: statusGateA.promise;
				}
				return args[0] === "branch" ? "main" : "?? after-invalidate.txt";
			},
		});
		const storeB = createGitStatusStore({
			now: () => 1_000,
			runGit: async (_cwd, args) => (args[0] === "branch" ? "main" : ""),
		});

		const readyB = waitForUpdates(2);
		storeB.getStatus("/repo", null, readyB.onUpdate);
		await readyB.ready;
		expect(storeB.getStatus("/repo", "fallback", vi.fn()).branch).toBe("main");

		const staleUpdate = vi.fn();
		storeA.getStatus("/repo", null, staleUpdate);
		await Promise.resolve();
		storeA.invalidate();

		branchGateA.resolve("stale-branch");
		statusGateA.resolve(" M stale.txt");
		await flushTurn();
		expect(staleUpdate).not.toHaveBeenCalled();

		// Invalidating storeA leaves storeB's cached branch intact.
		const cachedB = vi.fn();
		expect(storeB.getStatus("/repo", "fallback", cachedB).branch).toBe("main");
		expect(cachedB).not.toHaveBeenCalled();

		phaseA = 1;
		const fresh = waitForUpdates(2);
		storeA.getStatus("/repo", null, fresh.onUpdate);
		await fresh.ready;
		expect(storeA.getStatus("/repo", null, vi.fn())).toEqual({
			branch: "main",
			staged: 0,
			unstaged: 0,
			untracked: 1,
		});
	});

	test("honors TTL cache, refreshes after expiry, and retains prior counts when status fails", async () => {
		let clock = 100_000;
		let statusOutput: string | null = "M  staged.txt";
		let calls = 0;
		const store = createGitStatusStore({
			now: () => clock,
			runGit: async (_cwd, args) => {
				calls++;
				if (args[0] === "branch") return "main";
				return statusOutput;
			},
		});

		const first = waitForUpdates(2);
		store.getStatus("/repo", "provider-branch", first.onUpdate);
		await first.ready;
		expect(store.getStatus("/repo", "provider-branch", vi.fn())).toEqual({
			branch: "main",
			staged: 1,
			unstaged: 0,
			untracked: 0,
		});
		expect(calls).toBe(2);

		// Within TTL, no new refresh triggers.
		const cachedUpdate = vi.fn();
		clock += GIT_REFRESH_INTERVAL_MS - 1;
		store.getStatus("/repo", "provider-branch", cachedUpdate);
		await flushTurn();
		expect(cachedUpdate).not.toHaveBeenCalled();
		expect(calls).toBe(2);

		// After TTL expiry, a failed status command preserves the previous counts.
		clock += 1;
		statusOutput = null;
		const refreshed = waitForUpdates(2);
		store.getStatus("/repo", "provider-branch", refreshed.onUpdate);
		await refreshed.ready;
		expect(calls).toBe(4);
		expect(store.getStatus("/repo", "provider-branch", vi.fn())).toEqual({
			branch: "main",
			staged: 1,
			unstaged: 0,
			untracked: 0,
		});
	});

	test("live git adapter parses a real repository end-to-end without polling", async () => {
		const dir = await tempDir();
		await initRepo(dir);
		await writeFile(join(dir, "tracked.txt"), "modified\n");
		await writeFile(join(dir, "staged.txt"), "staged\n");
		await execFileAsync("git", ["add", "staged.txt"], { cwd: dir });
		await writeFile(join(dir, "untracked.txt"), "new\n");

		const store = createGitStatusStore();
		const { onUpdate, ready } = waitForUpdates(2);
		expect(store.getStatus(dir, "fallback", onUpdate)).toEqual({
			branch: "fallback",
			staged: 0,
			unstaged: 0,
			untracked: 0,
		});

		await ready;
		expect(store.getStatus(dir, "fallback", vi.fn())).toEqual({
			branch: "main",
			staged: 1,
			unstaged: 1,
			untracked: 1,
		});
	});

	test("live git adapter returns null on non-zero exit, timeout, stdout cap overflow, and synchronous spawn error", async () => {
		const dir = await tempDir();

		await expect(runGitProcess(dir, ["status"])).resolves.toBeNull();

		await expect(
			runGitProcess(dir, ["--version"], {
				maxStdoutBytes: 4,
				timeoutMs: 1_000,
			}),
		).resolves.toBeNull();

		const binDir = await tempDir();
		const fakeGit = join(binDir, "git");
		await writeFile(fakeGit, "#!/bin/sh\nexec sleep 5\n");
		await chmod(fakeGit, 0o755);
		vi.stubEnv("PATH", `${binDir}${delimiter}${process.env.PATH ?? ""}`);
		try {
			await expect(
				runGitProcess(dir, ["status"], { timeoutMs: 30 }),
			).resolves.toBeNull();
		} finally {
			vi.unstubAllEnvs();
		}

		const store = createGitStatusStore();
		const { onUpdate, ready } = waitForUpdates(2);
		expect(store.getStatus("invalid\0cwd", "fallback", onUpdate)).toEqual({
			branch: "fallback",
			staged: 0,
			unstaged: 0,
			untracked: 0,
		});
		await ready;
		expect(store.getStatus("invalid\0cwd", "fallback", vi.fn())).toEqual({
			branch: null,
			staged: 0,
			unstaged: 0,
			untracked: 0,
		});
	});
});
