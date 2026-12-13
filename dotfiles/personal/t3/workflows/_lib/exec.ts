import { execFile } from "node:child_process";

export interface ExecResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export interface ExecOptions {
  readonly cwd?: string;
  readonly env?: Record<string, string | undefined>;
  readonly timeoutMs?: number;
  readonly allowFailure?: boolean;
}

export function runCommandAsync(
  command: string,
  args: ReadonlyArray<string>,
  options: ExecOptions = {},
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const mergedEnv = options.env
      ? Object.fromEntries(
          Object.entries({ ...process.env, ...options.env }).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        )
      : process.env;
    execFile(
      command,
      [...args],
      {
        cwd: options.cwd,
        env: mergedEnv,
        timeout: options.timeoutMs ?? 60_000,
        maxBuffer: 16 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        const out = String(stdout ?? "");
        const err = String(stderr ?? "");
        if (!error) {
          resolve({ stdout: out, stderr: err, exitCode: 0 });
          return;
        }
        const exitCode = typeof error.code === "number" ? error.code : 1;
        if (options.allowFailure) {
          resolve({ stdout: out, stderr: err, exitCode });
          return;
        }
        reject(
          new Error(
            `${command} ${args.join(" ")} failed (exit ${exitCode}): ${err.trim() || error.message}`,
          ),
        );
      },
    );
  });
}

export function runCommand(
  command: string,
  args: ReadonlyArray<string>,
  options: ExecOptions = {},
): T3WorkflowTypes.Effect<ExecResult> {
  return Effect.tryPromise({
    try: () => runCommandAsync(command, args, options),
    catch: (error) => (error instanceof Error ? error : new Error(String(error))),
  });
}

export function runGit(
  cwd: string,
  args: ReadonlyArray<string>,
  options: Omit<ExecOptions, "cwd"> = {},
): T3WorkflowTypes.Effect<ExecResult> {
  return runCommand("git", args, { ...options, cwd });
}

export function runGh(
  args: ReadonlyArray<string>,
  options: ExecOptions = {},
): T3WorkflowTypes.Effect<ExecResult> {
  return runCommand("gh", args, options);
}

export function runGhJson<T>(
  args: ReadonlyArray<string>,
  options: ExecOptions = {},
): T3WorkflowTypes.Effect<T> {
  return Effect.gen(function* () {
    const result = yield* runGh(args, options);
    const trimmed = result.stdout.trim();
    if (trimmed.length === 0) {
      return yield* Effect.fail(new Error(`gh ${args.join(" ")} returned empty JSON output`));
    }
    return yield* Effect.try(() => JSON.parse(trimmed) as T);
  });
}
