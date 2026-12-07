#!/usr/bin/env bun
import { loadConfig } from "./config";
import { resolvePaths } from "./paths";
import { PROVIDERS } from "./providers";
import { UsageService } from "./service";
import type { Snapshot } from "./snapshot";
import { isRecord, readJson } from "./store";
import { isProviderId, type ProviderId } from "./types";

const USAGE = `Usage: ai-usage <command>

  refresh [--force] [--provider <id>] [--wait] [--quiet]
                          Fetch due providers, write and print the snapshot
  snapshot                Print the snapshot from stored data (no network)
  status                  Human-readable summary
  line [--active <id>]    Statusline text from the cached snapshot
  setup                   Sign in to every enabled provider that needs it
  login <provider>        Sign in (browser or device code)
  logout <provider>       Forget a provider's credentials and data
  reset <provider> <id>   Spend one limit reset`;

function fail(message: string, code = 1): never {
	process.stderr.write(`${message}\n`);
	process.exit(code);
}

function option(args: string[], name: string): string | undefined {
	const index = args.indexOf(name);
	return index >= 0 ? args[index + 1] : undefined;
}

function providerArg(
	value: string | undefined,
	enabled: ProviderId[],
): ProviderId {
	if (!isProviderId(value)) {
		fail(
			`Unknown provider ${JSON.stringify(value)}. Known: ${Object.keys(PROVIDERS).join(", ")}`,
			2,
		);
	}
	if (!enabled.includes(value)) {
		fail(`${value} is not enabled in the ai-usage config for this profile`, 2);
	}
	return value;
}

function print(snapshot: Snapshot, quiet = false): void {
	if (!quiet) process.stdout.write(`${JSON.stringify(snapshot)}\n`);
}

/** Older snapshots mean the usage service is not running, as statusline adapters assume. */
const LINE_MAX_AGE_MS = 60 * 60_000;

function line(snapshotPath: string, active?: string, now = Date.now()): string {
	const snapshot = readJson(snapshotPath);
	if (
		!isRecord(snapshot) ||
		!Array.isArray(snapshot.providers) ||
		typeof snapshot.generatedAt !== "number" ||
		now - snapshot.generatedAt > LINE_MAX_AGE_MS
	) {
		return "";
	}
	const views = snapshot.providers.filter(
		(view): view is { id: string; icon: string; brief: string } =>
			isRecord(view) &&
			typeof view.id === "string" &&
			typeof view.icon === "string" &&
			typeof view.brief === "string",
	);
	return views
		.filter((view) => !active || view.id === active)
		.map((view) => `${view.icon} ${view.brief}`)
		.join("  ");
}

async function main(argv: string[]): Promise<void> {
	const [command, ...args] = argv;
	const paths = resolvePaths();
	const config = loadConfig(paths.config);
	for (const warning of config.warnings) {
		if (command !== "line") process.stderr.write(`ai-usage: ${warning}\n`);
	}
	const service = new UsageService({ paths, config });
	switch (command) {
		case "refresh": {
			const provider = option(args, "--provider");
			const snapshot = await service.refresh({
				force: args.includes("--force"),
				wait: args.includes("--wait"),
				only: provider ? [providerArg(provider, config.providers)] : undefined,
			});
			print(snapshot, args.includes("--quiet"));
			return;
		}
		case "snapshot":
			print(service.snapshot());
			return;
		case "line": {
			const text = line(paths.snapshot, option(args, "--active"));
			if (text) process.stdout.write(`${text}\n`);
			return;
		}
		case "status": {
			const snapshot = service.snapshot();
			if (snapshot.providers.length === 0) {
				process.stdout.write(`No providers enabled (${paths.config})\n`);
			}
			for (const view of snapshot.providers) {
				const status =
					view.popup.find((row) => row.kind === "status")?.title ?? "";
				process.stdout.write(
					`${view.icon} ${view.name.padEnd(10)} ${view.brief.padEnd(14)} ${status}\n`,
				);
			}
			return;
		}
		case "login": {
			const id = providerArg(args[0], config.providers);
			print(await service.login(id));
			return;
		}
		case "logout": {
			const id = providerArg(args[0], config.providers);
			print(await service.logout(id));
			return;
		}
		case "reset": {
			const id = providerArg(args[0], config.providers);
			if (!args[1]) fail("Missing reset id", 2);
			const { outcome, snapshot } = await service.reset(id, args[1]);
			process.stderr.write(`${outcome.message}\n`);
			print(snapshot);
			if (!outcome.ok) process.exitCode = 1;
			return;
		}
		case "setup": {
			const credentials = service.loadCredentials();
			const state = service.loadState();
			for (const id of config.providers) {
				const provider = PROVIDERS[id];
				const availability = service.availability(id, credentials);
				const needsLogin = availability.ready
					? Boolean(state.providers[id]?.auth) && provider.auth === "login"
					: availability.signIn;
				if (needsLogin) {
					process.stderr.write(`\n${provider.name}: signing in…\n`);
					try {
						await service.login(id);
						process.stderr.write(`${provider.name}: connected\n`);
					} catch (error) {
						process.stderr.write(
							`${provider.name}: ${(error as Error).message}\n`,
						);
					}
				} else if (!availability.ready) {
					process.stderr.write(`${provider.name}: ${availability.fix}\n`);
				} else {
					process.stderr.write(`${provider.name}: ready\n`);
				}
			}
			await service.refresh({ wait: true });
			return;
		}
		case undefined:
		case "help":
		case "--help":
			process.stdout.write(`${USAGE}\n`);
			return;
		default:
			fail(USAGE, 2);
	}
}

try {
	await main(process.argv.slice(2));
} catch (error) {
	fail(`ai-usage: ${(error as Error).message}`);
}
