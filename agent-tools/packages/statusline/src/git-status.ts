import { spawn } from "node:child_process";

export type GitStatus = {
	branch: string | null;
	staged: number;
	unstaged: number;
	untracked: number;
};

export type GitCommandRunner = (
	cwd: string,
	args: readonly string[],
	timeoutMs: number,
) => Promise<string | null>;

export type GitProcessOptions = {
	timeoutMs?: number;
	maxStdoutBytes?: number;
};

const MAX_GIT_STDOUT_BYTES = 512 * 1024;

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

const EMPTY_STATUS: GitStatus = {
	branch: null,
	staged: 0,
	unstaged: 0,
	untracked: 0,
};

async function readDetachedHead(
	cwd: string,
	runGit: GitCommandRunner,
): Promise<string> {
	const oid = await runGit(cwd, ["rev-parse", "HEAD"], 200);
	return oid ? `${oid.slice(0, 7)} (detached)` : "detached";
}

// A branch-only result means the counts could not be read, not that they are zero.
async function readGitSnapshot(
	cwd: string,
	runGit: GitCommandRunner,
): Promise<GitStatus | { branch: string } | null> {
	const output = await runGit(
		cwd,
		[
			"--no-optional-locks",
			"status",
			"--porcelain=v1",
			"--branch",
			"--no-ahead-behind",
		],
		500,
	);
	if (output === null) {
		// The branch lookup does not scan the worktree or emit per-file records.
		const branch = await runGit(cwd, ["branch", "--show-current"], 200);
		if (branch === null) return null;
		return { branch: branch || (await readDetachedHead(cwd, runGit)) };
	}

	const status = { ...EMPTY_STATUS };
	// Porcelain v1 quotes paths containing newlines, so each entry is one line.
	for (const line of output.split("\n")) {
		if (line.startsWith("## ")) {
			// Git ref names cannot contain `..`; `...` introduces the upstream.
			const branch = line.slice(3).replace(/^No commits yet on /, "");
			status.branch = branch.split("...", 1)[0] ?? null;
		} else if (line.startsWith("?? ")) {
			status.untracked++;
		} else if (line) {
			if (line[0] !== " ") status.staged++;
			if (line[1] !== " ") status.unstaged++;
		}
	}
	if (status.branch === "HEAD (no branch)") {
		status.branch = await readDetachedHead(cwd, runGit);
	}
	return status;
}

/** Read the current worktree without retaining any state. */
export async function readGitStatus(
	cwd: string,
	runGit: GitCommandRunner = defaultRunGit,
): Promise<GitStatus | null> {
	const snapshot = await readGitSnapshot(cwd, runGit);
	return snapshot && { ...EMPTY_STATUS, ...snapshot };
}
