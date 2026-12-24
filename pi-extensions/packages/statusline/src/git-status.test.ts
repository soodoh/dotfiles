import { execFile, execFileSync } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
	createGitStatusStore,
	GIT_REFRESH_INTERVAL_MS,
	type GitCommandRunner,
	readGitStatus,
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

// The statusline gives up on a slow Git and shows no counts. A busy CI runner can
// exceed those limits, so tests of Git's real output leave the deadline to Vitest.
const unhurriedGit: GitCommandRunner = (cwd, args) =>
	runGitProcess(cwd, args, { timeoutMs: 60_000 });

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((res) => {
		resolve = res;
	});
	return { promise, resolve };
}

function waitForUpdate() {
	const ready = deferred<void>();
	return { onUpdate: vi.fn(() => ready.resolve()), ready: ready.promise };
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

describe("one-shot Git status", () => {
	test("reads tracked, staged, and untracked counts in a real repository, including detached HEAD", async () => {
		const cwd = await tempDir();
		await initRepo(cwd);
		await execFileAsync("git", ["branch", "upstream"], { cwd });
		await execFileAsync("git", ["branch", "--set-upstream-to=upstream"], {
			cwd,
		});
		await writeFile(join(cwd, "tracked.txt"), "modified\n");
		await writeFile(join(cwd, "staged.txt"), "staged\n");
		await execFileAsync("git", ["add", "staged.txt"], { cwd });
		await writeFile(join(cwd, "untracked.txt"), "new\n");

		const counts = { staged: 1, unstaged: 1, untracked: 1 };
		await expect(readGitStatus(cwd, unhurriedGit)).resolves.toEqual({
			branch: "main",
			...counts,
		});

		await execFileAsync("git", ["switch", "--detach"], { cwd });
		const { stdout: oid } = await execFileAsync("git", ["rev-parse", "HEAD"], {
			cwd,
		});
		await expect(readGitStatus(cwd, unhurriedGit)).resolves.toEqual({
			branch: `${oid.slice(0, 7)} (detached)`,
			...counts,
		});
	});

	test("keeps counts for a large staged change set", async () => {
		const cwd = await tempDir();
		await initRepo(cwd);
		const { stdout: oid } = await execFileAsync(
			"git",
			["rev-parse", "HEAD:tracked.txt"],
			{ cwd },
		);
		const count = 5_000;
		const hash = oid.trim();
		// Populate the real index in one operation. The files are not yet in the
		// worktree, so each is both staged as added and unstaged as deleted.
		const entries = Array.from(
			{ length: count },
			(_, i) => `100644 ${hash}\tfile-${i}\n`,
		).join("");
		execFileSync("git", ["update-index", "--index-info"], {
			cwd,
			input: entries,
		});

		await expect(readGitStatus(cwd, unhurriedGit)).resolves.toEqual({
			branch: "main",
			staged: count,
			unstaged: count,
			untracked: 0,
		});
	});

	test("shows the branch even if the worktree status command fails", async () => {
		const cwd = await tempDir();
		await initRepo(cwd);
		const { stdout: git } = await execFileAsync("sh", ["-c", "command -v git"]);
		const binDir = await tempDir();
		const fakeGit = join(binDir, "git");
		await writeFile(
			fakeGit,
			'#!/bin/sh\nfor arg; do [ "$arg" != status ] || exit 1; done\nexec "$TEST_GIT" "$@"\n',
		);
		await chmod(fakeGit, 0o755);
		vi.stubEnv("TEST_GIT", git.trim());
		vi.stubEnv("PATH", `${binDir}${delimiter}${process.env.PATH ?? ""}`);

		await expect(readGitStatus(cwd, unhurriedGit)).resolves.toEqual({
			branch: "main",
			staged: 0,
			unstaged: 0,
			untracked: 0,
		});
	});

	test("returns no result outside a repository or for an invalid directory", async () => {
		await expect(readGitStatus(await tempDir())).resolves.toBeNull();
		await expect(readGitStatus("invalid\0cwd")).resolves.toBeNull();
	});

	test("bounds Git subprocess duration and stdout size", async () => {
		const cwd = await tempDir();
		await expect(
			runGitProcess(cwd, ["--version"], {
				maxStdoutBytes: 4,
				timeoutMs: 1_000,
			}),
		).resolves.toBeNull();

		const binDir = await tempDir();
		const fakeGit = join(binDir, "git");
		await writeFile(fakeGit, "#!/bin/sh\nexec sleep 5\n");
		await chmod(fakeGit, 0o755);
		vi.stubEnv("PATH", `${binDir}${delimiter}${process.env.PATH ?? ""}`);
		await expect(
			runGitProcess(cwd, ["status"], { timeoutMs: 30 }),
		).resolves.toBeNull();
	});
});

describe("Pi Git status cache", () => {
	test("uses the footer branch immediately and coalesces concurrent callers", async () => {
		const gate = deferred<string>();
		const runGit = vi.fn(() => gate.promise);
		const store = createGitStatusStore({ runGit, now: () => 1_000 });
		const failingUpdate = vi.fn(() => {
			throw new Error("boom");
		});
		const healthy = waitForUpdate();
		expect(store.getStatus("/repo", "fallback", failingUpdate)).toEqual({
			branch: "fallback",
			staged: 0,
			unstaged: 0,
			untracked: 0,
		});
		store.getStatus("/repo", null, healthy.onUpdate);
		gate.resolve("## main\n?? untracked.txt");
		await healthy.ready;

		expect(runGit).toHaveBeenCalledOnce();
		expect(failingUpdate).toHaveBeenCalledOnce();
		expect(healthy.onUpdate).toHaveBeenCalledOnce();
		expect(store.getStatus("/repo", null, vi.fn())).toEqual({
			branch: "main",
			staged: 0,
			unstaged: 0,
			untracked: 1,
		});
	});

	test("invalidation ignores stale in-flight results and leaves other stores alone", async () => {
		const gate = deferred<string>();
		const store = createGitStatusStore({
			now: () => 1_000,
			runGit: vi
				.fn()
				.mockReturnValueOnce(gate.promise)
				.mockResolvedValue("## fresh"),
		});
		const other = createGitStatusStore({
			runGit: async () => "## other",
		});
		const otherUpdate = waitForUpdate();
		other.getStatus("/repo", null, otherUpdate.onUpdate);
		await otherUpdate.ready;

		const staleUpdate = vi.fn();
		store.getStatus("/repo", null, staleUpdate);
		await Promise.resolve();
		store.invalidate();
		gate.resolve("## stale");
		await flushTurn();
		expect(staleUpdate).not.toHaveBeenCalled();
		expect(other.getStatus("/repo", null, vi.fn()).branch).toBe("other");

		const fresh = waitForUpdate();
		expect(store.getStatus("/repo", null, fresh.onUpdate).branch).toBeNull();
		await fresh.ready;
		expect(store.getStatus("/repo", null, vi.fn()).branch).toBe("fresh");
	});

	test("keeps the last counts on status failure, but not after a branch change", async () => {
		let clock = 100_000;
		const runGit = vi
			.fn()
			.mockResolvedValueOnce("## main\n?? untracked.txt")
			.mockResolvedValueOnce(null)
			.mockResolvedValueOnce("main")
			.mockResolvedValueOnce(null)
			.mockResolvedValueOnce("changed-branch");
		const store = createGitStatusStore({ runGit, now: () => clock });
		const first = waitForUpdate();
		store.getStatus("/repo", null, first.onUpdate);
		await first.ready;
		const snapshot = { branch: "main", staged: 0, unstaged: 0, untracked: 1 };
		expect(store.getStatus("/repo", null, vi.fn())).toEqual(snapshot);

		clock += GIT_REFRESH_INTERVAL_MS - 1;
		const cacheHit = vi.fn();
		store.getStatus("/repo", null, cacheHit);
		await flushTurn();
		expect(cacheHit).not.toHaveBeenCalled();
		expect(runGit).toHaveBeenCalledOnce();

		clock += 1;
		const refreshed = waitForUpdate();
		store.getStatus("/repo", null, refreshed.onUpdate);
		await refreshed.ready;
		expect(store.getStatus("/repo", null, vi.fn())).toEqual(snapshot);

		clock += GIT_REFRESH_INTERVAL_MS;
		const changed = waitForUpdate();
		store.getStatus("/repo", null, changed.onUpdate);
		await changed.ready;
		expect(store.getStatus("/repo", null, vi.fn())).toEqual({
			...snapshot,
			branch: "changed-branch",
			untracked: 0,
		});
	});
});
