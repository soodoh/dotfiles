import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const directories: string[] = [];
afterEach(() => {
	for (const directory of directories.splice(0))
		rmSync(directory, { recursive: true, force: true });
});

function line(generatedAt: number): string {
	const directory = mkdtempSync(join(tmpdir(), "ai-usage-cli-"));
	directories.push(directory);
	const snapshot = join(directory, "snapshot.json");
	writeFileSync(
		snapshot,
		JSON.stringify({
			schema: 1,
			generatedAt,
			providers: [{ id: "openai", icon: "O", brief: "73% 26%" }],
		}),
	);
	const result = Bun.spawnSync(
		[process.execPath, join(import.meta.dir, "cli.ts"), "line"],
		{
			env: {
				...process.env,
				AI_USAGE_SNAPSHOT: snapshot,
				AI_USAGE_CONFIG: join(directory, "config.toml"),
				AI_USAGE_STATE_DIR: directory,
			},
		},
	);
	return result.stdout.toString();
}

test("line prints a current snapshot but nothing once the service stopped", () => {
	expect(line(Date.now())).toBe("O 73% 26%\n");
	expect(line(Date.now() - 2 * 60 * 60_000)).toBe("");
});
