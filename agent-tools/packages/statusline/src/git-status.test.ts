import { execFile, execFileSync } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
	type GitCommandRunner,
	readGitStatus,
	runGitProcess,
} from "./git-status";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "statusline-git-test-"));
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
