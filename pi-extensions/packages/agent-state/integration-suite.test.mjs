// Verify custom reporter loading and lifecycle behavior in disposable homes.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import {
	profilePiSettings,
	resolvePiHost,
	runIsolatedWorker,
	runSessionWorker,
} from "../../test-support/pi-host.mjs";

const packageDir = import.meta.dirname;
const repoRoot = resolve(packageDir, "../../..");
const launcher = process.argv[2];
assert.ok(launcher, 'Pass "$(mise which pi)" for actual-host tests');
resolvePiHost(launcher);

function runHost(mode, profile = "personal", { legacy = false } = {}) {
	const program = mode.startsWith("producer-")
		? "subagents-liveness-host.test.mjs"
		: "integration-host.test.mjs";
	const sentinel =
		'throw new Error("legacy notification hook must not load");\n';
	const legacyNames = ["herdr-agent-state"];

	runIsolatedWorker([join(packageDir, program), launcher, mode, profile], {
		prefix: "agent-state-pi-test-",
		cwd: ({ home }) => home,
		agentDir: ({ home }) => join(home, ".pi/agent"),
		env: { PATH: "/usr/bin:/bin" },
		setup({ agent }) {
			symlinkSync(
				join(repoRoot, "pi-extensions"),
				join(agent, "pi-extensions"),
			);
			const extensionsDir = join(agent, "extensions");
			mkdirSync(extensionsDir, { recursive: true });
			writeFileSync(
				join(extensionsDir, "unrelated.ts"),
				"export default function () {}\n",
			);
			if (legacy) {
				for (const name of legacyNames) {
					writeFileSync(join(extensionsDir, `${name}.ts`), sentinel);
				}
			}
		},
		verify({ agent }) {
			if (legacy) {
				for (const name of legacyNames) {
					assert.equal(
						readFileSync(join(agent, "extensions", `${name}.ts`), "utf8"),
						sentinel,
					);
				}
			}
		},
	});
}

await test("each package selection loads once beside a legacy copy", async (t) => {
	// Profiles usually share these settings; load each distinct set once.
	const selections = new Map();
	for (const profile of ["personal", "work"]) {
		const { packages, extensions } = profilePiSettings(repoRoot, profile);
		const key = JSON.stringify({ packages, extensions });
		if (!selections.has(key)) selections.set(key, profile);
	}
	for (const profile of selections.values()) {
		await t.test(`profile=${profile}`, () => {
			runHost("load", profile, { legacy: true });
		});
	}
});

await test("lifecycle and prompt behavior", async (t) => {
	// Only the TUI reports. index.test.ts covers every other gate; rpc shows that
	// one reaches the real host.
	for (const mode of ["rpc", "tui"]) {
		await t.test(`mode=${mode}`, () => {
			runHost(mode);
		});
	}
});

await test("native deferred wake waits for slow sibling without false completion", () => {
	runSessionWorker(
		launcher,
		new URL("./settled-handoff-host.test.mjs", import.meta.url),
	);
});

await test("full upstream registers and disposes in either extension order", async (t) => {
	for (const mode of ["producer-first", "producer-last"]) {
		await t.test(`mode=${mode}`, () => {
			runHost(mode);
		});
	}
});
