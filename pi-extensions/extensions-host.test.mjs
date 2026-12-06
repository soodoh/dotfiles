// Run with: mise exec -- node pi-extensions/extensions-host.test.mjs "$(mise which pi)"
// Registration/import and prompt-hook coverage, not session_start, tools,
// services, UI, or native background execution. Keep subagents-host.test.mjs and manual native completion.
// Node permissions guard accidental startup effects, not malicious dependencies.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	copyFileSync,
	globSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import {
	dirname,
	isAbsolute,
	join,
	matchesGlob,
	relative,
	resolve,
} from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	hideDeniedExistenceChecks,
	resolvePiHost,
	runExtensionProbe,
} from "./test-support/pi-host.mjs";

// The package manifest is the only extension catalog. No package-specific skips.
function manifestResources(packageRoot) {
	const manifest = JSON.parse(
		readFileSync(resolve(packageRoot, "package.json"), "utf8"),
	);
	assert.ok(
		manifest.pi && typeof manifest.pi === "object",
		"Missing pi resource manifest",
	);
	const resources = {};
	for (const kind of ["extensions", "skills", "prompts", "themes"]) {
		const declarations = manifest.pi[kind] ?? [];
		assert.ok(Array.isArray(declarations), `pi.${kind} must be an array`);
		for (const declaration of declarations) {
			assert.ok(
				typeof declaration === "string" && declaration.length,
				`Invalid pi.${kind} path`,
			);
			const pattern = declaration.replace(/^!/, "");
			assert.ok(
				pattern &&
					!isAbsolute(pattern) &&
					!pattern.split(/[\\/]/).includes(".."),
				`pi.${kind} paths must stay package-relative: ${declaration}`,
			);
		}
		const excluded = declarations
			.filter((path) => path.startsWith("!"))
			.map((path) => path.slice(1).replace(/^\.\//, ""));
		const paths = new Map();
		for (const declaration of declarations.filter(
			(path) => !path.startsWith("!"),
		)) {
			const matches = globSync(declaration, { cwd: packageRoot }).sort();
			assert.ok(
				matches.length,
				`pi.${kind}: missing or unmatched resource ${declaration}`,
			);
			for (const match of matches) {
				if (
					excluded.some((pattern) =>
						matchesGlob(match.replace(/^\.\//, ""), pattern),
					)
				)
					continue;
				const path = resolve(packageRoot, match);
				const stat = statSync(path);
				assert.ok(
					stat.isFile() || stat.isDirectory(),
					`Not a file/directory: ${path}`,
				);
				if (kind !== "extensions") {
					const pattern =
						kind === "skills"
							? "**/SKILL.md"
							: kind === "prompts"
								? "**/*.md"
								: "**/*.json";
					assert.ok(
						stat.isDirectory()
							? globSync(pattern, { cwd: path }).length > 0
							: path.endsWith(kind === "themes" ? ".json" : ".md"),
						`pi.${kind}: no usable resources at ${match}`,
					);
				}
				paths.set(realpathSync(path), path);
			}
		}
		resources[kind] = [...paths.values()];
	}
	return resources;
}

function assertLoaded(report, label) {
	assert.deepEqual(
		report.errors,
		[],
		`${label}: Pi extension-load diagnostics`,
	);
	assert.deepEqual(
		report.resourceDiagnostics,
		[],
		`${label}: Pi resource diagnostics`,
	);
	assert.ok(
		report.extensions.length > 0,
		`${label}: Pi silently loaded no extensions`,
	);
}

function resourceLabel(packageRoot, path) {
	return relative(packageRoot, path);
}

const packageRoot = realpathSync(fileURLToPath(new URL(".", import.meta.url)));
const host = resolvePiHost(process.argv[2]);
assert.ok(
	!host.root.startsWith(`${join(packageRoot, "node_modules")}/`),
	"Must use the mise host, not development Pi",
);

function fixture(t) {
	const root = realpathSync(
		mkdtempSync(join(tmpdir(), "pi-extension-fixture-")),
	);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

function manifest(root, pi) {
	writeFileSync(
		join(root, "package.json"),
		JSON.stringify({ name: "smoke-fixture", type: "module", pi }),
	);
}

await test("host discovery handles npm symlinks and mise wrappers without fallback", (t) => {
	const root = fixture(t);
	const modules = join(root, "node_modules");
	const packageDir = join(modules, "@earendil-works/pi-coding-agent");
	mkdirSync(join(packageDir, "dist"), { recursive: true });
	mkdirSync(join(modules, ".bin"));
	writeFileSync(
		join(packageDir, "package.json"),
		JSON.stringify({
			name: "@earendil-works/pi-coding-agent",
			version: "fixture",
		}),
	);
	const entry = join(packageDir, "dist/cli.js");
	writeFileSync(entry, "// fixture: must never execute\n");
	const launcher = join(modules, ".bin/pi");
	symlinkSync(entry, launcher);
	assert.deepEqual(resolvePiHost(launcher), {
		root: packageDir,
		entry,
		version: "fixture",
		modules,
	});
	rmSync(launcher);
	writeFileSync(
		launcher,
		"#!/bin/sh\n# aube-bin-shim v2 target=../@earendil-works/pi-coding-agent/dist/cli.js\nexit 99\n",
	);
	assert.equal(resolvePiHost(launcher).root, packageDir);
	const unrelated = join(root, "unrelated");
	writeFileSync(unrelated, "not Pi");
	assert.throws(
		() => resolvePiHost(unrelated),
		/no development-package fallback/,
	);
	assert.throws(() => resolvePiHost(), /actual launcher/);
});

await test("actual host: profile catalogs load once and honor skill invocation metadata", async (t) => {
	const root = fixture(t);
	const { loadSkills, formatSkillsForPrompt } = await import(
		pathToFileURL(join(host.root, "dist/core/skills.js")).href
	);
	for (const profile of ["personal", "work"]) {
		const profileRoot = join(packageRoot, "..", "dotfiles", profile);
		const settings = JSON.parse(
			readFileSync(join(profileRoot, "pi/agent/settings.json"), "utf8"),
		);
		const declaredPaths = (settings.skills ?? []).filter((path) =>
			path.startsWith("~/.agents/"),
		);
		const catalog = join(profileRoot, "agents/skills");
		const lock = JSON.parse(
			readFileSync(join(profileRoot, "agents/.skill-lock.json"), "utf8"),
		);
		const configuredPaths = declaredPaths.map((path) =>
			join(profileRoot, "agents", path.slice("~/.agents/".length)),
		);
		const paths = [
			...Object.keys(lock.skills).map((name) =>
				join(catalog, name, "SKILL.md"),
			),
			...configuredPaths,
		];
		const result = loadSkills({
			cwd: root,
			agentDir: join(root, ".pi/agent"),
			skillPaths: [catalog, ...configuredPaths],
			includeDefaults: true,
		});
		assert.deepEqual(result.diagnostics, [], `${profile}: catalog diagnostics`);
		for (const path of paths) {
			assert.deepEqual(
				result.diagnostics.filter((diagnostic) => diagnostic.path === path),
				[],
			);
			const skills = result.skills.filter(
				(skill) => realpathSync(skill.filePath) === realpathSync(path),
			);
			assert.equal(skills.length, 1, `${profile}: skill missing or duplicated`);
			assert.equal(
				formatSkillsForPrompt(result.skills).includes(
					`<name>${skills[0].name}</name>`,
				),
				!skills[0].disableModelInvocation,
			);
		}
	}
});

await test("actual host: both macOS profiles discover the bundled browser skill", {
	skip: process.platform !== "darwin",
}, async (t) => {
	const root = fixture(t);
	const repo = join(packageRoot, "..");
	const browser = execFileSync(
		"mise",
		["--no-env", "which", "terminal-browser"],
		{
			cwd: repo,
			encoding: "utf8",
		},
	).trim();
	const install = dirname(dirname(browser));
	const config = join(root, "project");
	mkdirSync(config);
	for (const file of [
		"mise.toml",
		"mise.lock",
		"dotfiles/macos/herdr/browser.py",
	]) {
		const destination = join(config, file);
		mkdirSync(dirname(destination), { recursive: true });
		copyFileSync(join(repo, file), destination);
	}
	const emptyConfig = join(root, "empty.toml");
	writeFileSync(emptyConfig, "");
	const upstream = realpathSync(
		join(install, "skills/default/terminal-browser/SKILL.md"),
	);
	const pi = await import(pathToFileURL(join(host.root, "dist/index.js")).href);
	const { formatSkillsForPrompt } = await import(
		pathToFileURL(join(host.root, "dist/core/skills.js")).href
	);
	const previousHome = process.env.HOME;
	try {
		for (const profile of ["personal", "work"]) {
			const home = join(root, profile);
			mkdirSync(home);
			const profileRoot = join(repo, "dotfiles", profile);
			symlinkSync(join(profileRoot, "agents"), join(home, ".agents"));
			if (profile === "work") {
				// A tool upgrade may already have removed the old install.
				const skillsDir = join(home, ".pi/agent/skills");
				mkdirSync(skillsDir, { recursive: true });
				symlinkSync(
					join(root, "old-release"),
					join(skillsDir, "terminal-browser"),
				);
			}
			execFileSync(
				"mise",
				["--no-env", "--no-hooks", "run", "configure:terminal-browser-skill"],
				{
					cwd: config,
					env: {
						...process.env,
						HOME: home,
						XDG_STATE_HOME: join(home, "state"),
						MISE_DATA_DIR: join(install, "../../.."),
						MISE_CONFIG_DIR: join(home, ".config/mise"),
						MISE_GLOBAL_CONFIG_FILE: emptyConfig,
						MISE_SYSTEM_CONFIG_FILE: emptyConfig,
						MISE_TRUSTED_CONFIG_PATHS: config,
					},
				},
			);
			process.env.HOME = home;
			const settings = JSON.parse(
				readFileSync(join(profileRoot, "pi/agent/settings.json"), "utf8"),
			);
			const entry = settings.packages.find(
				(pkg) => pkg.source === "./pi-extensions",
			);
			const loader = new pi.DefaultResourceLoader({
				cwd: home,
				agentDir: join(home, ".pi/agent"),
				settingsManager: pi.SettingsManager.inMemory({
					packages: [
						{ ...entry, source: packageRoot, extensions: [], prompts: [] },
					],
				}),
				noExtensions: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
			});
			await loader.reload();
			const { skills, diagnostics } = loader.getSkills();
			assert.deepEqual(
				diagnostics,
				[],
				`${profile}: skill discovery diagnostics`,
			);
			const browserSkills = skills.filter(
				(skill) => skill.name === "terminal-browser",
			);
			assert.deepEqual(
				browserSkills.map((skill) => realpathSync(skill.filePath)),
				[upstream],
			);
			assert.ok(
				formatSkillsForPrompt(skills).includes("<name>terminal-browser</name>"),
			);
		}
	} finally {
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
	}
});

await test("resource discovery follows manifest edits and rejects missing resources", (t) => {
	const root = fixture(t);
	for (const name of ["a.ts", "b.ts"])
		writeFileSync(join(root, name), "export default () => {};\n");
	manifest(root, { extensions: ["./a.ts"] });
	assert.deepEqual(manifestResources(root).extensions, [join(root, "a.ts")]);
	manifest(root, { extensions: ["./b.ts"] });
	assert.deepEqual(manifestResources(root).extensions, [join(root, "b.ts")]);
	manifest(root, { extensions: ["*.ts", "!a.ts"] });
	assert.deepEqual(manifestResources(root).extensions, [join(root, "b.ts")]);
	manifest(root, { extensions: ["absent.ts"] });
	assert.throws(() => manifestResources(root), /missing or unmatched/);
	manifest(root, { skills: ["absent-skills"] });
	assert.throws(() => manifestResources(root), /missing or unmatched/);
	mkdirSync(join(root, "empty-skills"));
	manifest(root, { skills: ["empty-skills"] });
	assert.throws(() => manifestResources(root), /no usable resources/);
});

await test("existence checks hide only permission denials", () => {
	for (const error of [new Error("unexpected"), { code: "EIO" }]) {
		const existsSync = hideDeniedExistenceChecks(() => {
			throw error;
		});
		assert.throws(
			() => existsSync("fixture"),
			(caught) => caught === error,
		);
	}
});

await test("actual host: alias identity and permission/credential isolation", (t) => {
	const root = fixture(t);
	const extensions = join(root, "extensions");
	mkdirSync(extensions);
	const privateFile = join(root, "private");
	writeFileSync(privateFile, "unchanged");
	const path = join(extensions, "isolation.ts");
	writeFileSync(
		path,
		`
		import assert from "node:assert/strict";
		import fs, { existsSync, readFileSync, writeFileSync } from "node:fs";
		import { spawnSync } from "node:child_process";
		import { Worker } from "node:worker_threads";
		import { getPackageDir } from "@earendil-works/pi-coding-agent";
		export default function () {
			assert.equal(getPackageDir(), ${JSON.stringify(host.root)});
			assert.equal(process.env.PI_SMOKE_TEST_SECRET, undefined);
			for (const exists of [existsSync, fs.existsSync]) {
				assert.equal(exists(${JSON.stringify(path)}), true);
				assert.equal(exists(${JSON.stringify(join(extensions, "absent"))}), false);
				assert.equal(exists(${JSON.stringify(privateFile)}), false);
			}
			assert.throws(() => process.dlopen({}, ${JSON.stringify(privateFile)}), { code: "ERR_DLOPEN_DISABLED" });
			assert.throws(() => readFileSync(${JSON.stringify(privateFile)}), { code: "ERR_ACCESS_DENIED" });
			assert.throws(() => writeFileSync(${JSON.stringify(privateFile)}, "changed"), { code: "ERR_ACCESS_DENIED" });
			assert.throws(() => spawnSync(process.execPath, ["-e", "process.exit(0)"]), { code: "ERR_ACCESS_DENIED" });
			assert.throws(() => new Worker("", { eval: true }), { code: "ERR_ACCESS_DENIED" });
		}
	`,
	);
	const previous = process.env.PI_SMOKE_TEST_SECRET;
	process.env.PI_SMOKE_TEST_SECRET = "must-not-reach-child";
	try {
		assertLoaded(
			runExtensionProbe(host, extensions, [path]),
			"isolation fixture",
		);
	} finally {
		if (previous === undefined) delete process.env.PI_SMOKE_TEST_SECRET;
		else process.env.PI_SMOKE_TEST_SECRET = previous;
	}
	assert.equal(readFileSync(privateFile, "utf8"), "unchanged");
});

await test("actual host: invalid exports, unresolved imports, and factory errors fail", (t) => {
	const root = fixture(t);
	const paths = [
		["invalid.ts", "export default 42;"],
		["unresolved.ts", 'import "./absent.ts"; export default () => {};'],
		[
			"throwing.ts",
			'export default () => { throw new Error("factory fixture"); };',
		],
	].map(([name, source]) => {
		const path = join(root, name);
		writeFileSync(path, source);
		return path;
	});
	const report = runExtensionProbe(host, root, paths);
	assert.equal(report.extensions.length, 0);
	assert.deepEqual(
		report.errors.map((error) => error.path).sort(),
		paths.sort(),
	);
	assert.throws(() => assertLoaded(report, "bad fixtures"), /load diagnostics/);
	assert.throws(
		() =>
			assertLoaded(
				{ errors: [], resourceDiagnostics: [], extensions: [] },
				"empty",
			),
		/silently loaded no extensions/,
	);
});

await test("actual host: combined loader detects conflicting registrations", (t) => {
	const root = fixture(t);
	const paths = ["a.ts", "b.ts"].map((name) => {
		const path = join(root, name);
		writeFileSync(
			path,
			'export default (pi) => pi.registerFlag("smoke-conflict", { type: "boolean" });',
		);
		return path;
	});
	const report = runExtensionProbe(host, root, paths);
	assert.equal(report.extensions.length, 2);
	assert.ok(
		report.errors.some((error) =>
			/smoke-conflict.*conflicts/.test(error.error),
		),
	);
});

await test("actual host reports malformed declared resources", (t) => {
	const root = fixture(t);
	writeFileSync(join(root, "index.ts"), "export default () => {};\n");
	writeFileSync(join(root, "broken.json"), "not JSON");
	manifest(root, { extensions: ["./index.ts"], themes: ["./broken.json"] });
	const report = runExtensionProbe(host, root, [root]);
	assert.equal(report.extensions.length, 1);
	assert.equal(report.resourceDiagnostics.length, 1);
	assert.throws(
		() => assertLoaded(report, "broken theme"),
		/resource diagnostics/,
	);
});

await test("extension probe timeouts preserve loader output and context", (t) => {
	const root = fixture(t);
	const path = join(root, "slow-extension.mjs");
	manifest(root, {});
	mkdirSync(join(root, "dist"));
	writeFileSync(
		join(root, "dist/index.js"),
		`export const SettingsManager = { inMemory: (settings) => settings };
		export class DefaultResourceLoader {
			async reload() {
				console.log("fixture loader stdout");
				console.error("fixture loader stderr");
				setInterval(() => {}, 1000);
				await new Promise(() => {});
			}
		}`,
	);
	assert.throws(
		() =>
			runExtensionProbe(
				{ root, modules: root, version: "fixture-host" },
				root,
				[path],
				{ timeout: 1000 },
			),
		(error) => {
			assert.equal(error.cause?.code, "ETIMEDOUT");
			assert.ok(error.message.includes("Pi fixture-host"));
			assert.ok(error.message.includes(root));
			assert.ok(error.message.includes(path));
			assert.match(error.message, /after \d+ms \(timeout 1000ms\)/);
			assert.ok(error.message.includes("fixture loader stdout"));
			assert.ok(error.message.includes("fixture loader stderr"));
			return true;
		},
	);
});

await test("unexpected persistent startup work is terminated, not reported as a pass", (t) => {
	const root = fixture(t);
	const path = join(root, "persistent.ts");
	writeFileSync(
		path,
		"export default () => { setInterval(() => {}, 1000); };\n",
	);
	assert.throws(
		() => runExtensionProbe(host, root, [path], { timeout: 3000 }),
		/ETIMEDOUT/,
	);
});

await test("actual host publishes a Fast reader from the provider adapter regardless of load order", () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-fast-host-")));
	const earlyListener = join(root, "early-listener.mjs");
	const lateListener = join(root, "late-listener.mjs");
	const checker = join(root, "checker.mjs");
	writeFileSync(
		earlyListener,
		`export default (pi) => {
		pi.events.on("dotfiles:cliproxyapi-fast-reader", (value) => {
			if (typeof value !== "function") throw new Error("No live Fast reader");
			globalThis.__fastReaderCaptured = true;
		});
	};`,
	);
	writeFileSync(
		lateListener,
		`export default (pi) => {
		pi.events.on("dotfiles:cliproxyapi-fast-reader", (value) => {
			if (typeof value !== "function") throw new Error("No live Fast reader");
			globalThis.__fastReaderCaptured = true;
		});
		pi.events.emit("dotfiles:cliproxyapi-fast-reader-request", undefined);
	};`,
	);
	writeFileSync(
		checker,
		`export default () => {
		if (!globalThis.__fastReaderCaptured) throw new Error("Provider did not publish its Fast reader");
	};`,
	);
	try {
		for (const extensions of [
			[
				earlyListener,
				join(packageRoot, "packages/cliproxyapi/index.ts"),
				checker,
			],
			[
				join(packageRoot, "packages/cliproxyapi/index.ts"),
				lateListener,
				checker,
			],
		]) {
			const report = runExtensionProbe(host, packageRoot, extensions, {
				extraReadPaths: [root],
			});
			assert.deepEqual(report.errors, []);
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

await test("local package declares host-provided dependencies as peers", () => {
	const report = runExtensionProbe(host, packageRoot, [packageRoot], {
		asPackage: true,
	});
	assert.ok(report.extensions.length > 0);
	assert.deepEqual(report.errors, []);
	assert.deepEqual(
		report.warnings.filter(({ warning }) =>
			warning.includes("Host-provided extension packages must be declared"),
		),
		[],
	);
	const { peerDependencies } = JSON.parse(
		readFileSync(join(packageRoot, "package.json"), "utf8"),
	);
	for (const [name, range] of Object.entries(peerDependencies)) {
		assert.equal(range, "*", `${name} must use the host-provided version`);
	}
});

await test("actual host: profile filters load their declared extensions", async (t) => {
	for (const profile of ["personal", "work"]) {
		await t.test(profile, () => {
			const settings = JSON.parse(
				readFileSync(
					join(
						packageRoot,
						"..",
						"dotfiles",
						profile,
						"pi/agent/settings.json",
					),
					"utf8",
				),
			);
			const entry = settings.packages.find(
				(pkg) => pkg.source === "./pi-extensions",
			);
			assert.ok(entry, `${profile}: missing local package declaration`);
			const report = runExtensionProbe(host, packageRoot, [packageRoot], {
				asPackage: true,
				packageFilters: { extensions: entry.extensions },
			});
			assertLoaded(report, profile);
			assert.deepEqual(
				new Set(report.extensions.map(({ path }) => realpathSync(path))),
				new Set(
					entry.extensions.map((path) => realpathSync(join(packageRoot, path))),
				),
				`${profile}: loaded extensions differ from the profile selection`,
			);
		});
	}
});

await test("manifest resources load with the actual mise Pi", async (t) => {
	t.diagnostic(`Node ${process.version}; Pi ${host.version}: ${host.root}`);
	const resources = manifestResources(packageRoot);
	const expected = new Set();
	for (const path of resources.extensions) {
		await t.test(resourceLabel(packageRoot, path), () => {
			const report = runExtensionProbe(host, packageRoot, [path]);
			assertLoaded(report, path);
			for (const extension of report.extensions)
				expected.add(realpathSync(extension.path));
		});
	}
	await t.test(
		"combined manifest: no missing extensions or registration conflicts",
		() => {
			const report = runExtensionProbe(host, packageRoot, [packageRoot]);
			assert.deepEqual(
				report.errors,
				[],
				"combined manifest: Pi extension-load diagnostics",
			);
			assert.deepEqual(
				report.resourceDiagnostics,
				[],
				"combined manifest: Pi resource diagnostics",
			);
			assert.deepEqual(
				new Set(
					report.extensions.map((extension) => realpathSync(extension.path)),
				),
				expected,
			);
			// Regression: importing a web extension is not enough; the builtin
			// researcher requires these exact registered tools in background runs.
			const tools = report.extensions.flatMap((extension) => extension.tools);
			for (const name of [
				"web_search",
				"fetch_content",
				"get_search_content",
				"source_check",
			]) {
				assert.equal(
					tools.filter((tool) => tool === name).length,
					1,
					`researcher requires exactly one registration of ${name}`,
				);
			}
		},
	);
	t.diagnostic(
		`Resources: ${Object.entries(resources)
			.map(([kind, paths]) => `${paths.length} ${kind}`)
			.join(", ")}`,
	);
});
