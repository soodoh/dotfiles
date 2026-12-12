#!/usr/bin/env bun
import { loadConfig } from "./config";
import { resolvePaths } from "./paths";
import { PROVIDERS } from "./providers";
import { UsageService } from "./service";
import type { Snapshot } from "./snapshot";
import { isProviderId, type ProviderId } from "./types";

const USAGE = `Usage: ai-usage <command>

  refresh [--force] [--provider <id>] [--wait] [--quiet]
                          Fetch due providers, write and print the snapshot
  snapshot                Print the snapshot from stored data (no network)
  status                  Human-readable summary
  login <provider>        Open CLIProxyAPI's dashboard, where accounts sign in
  reset <provider> <id> [--account <auth-index>]
                          Spend one limit reset of a CLIProxyAPI account`;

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

async function main(argv: string[]): Promise<void> {
	const [command, ...args] = argv;
	const paths = resolvePaths();
	const config = loadConfig(paths.config);
	for (const warning of config.warnings) {
		process.stderr.write(`ai-usage: ${warning}\n`);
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
		case "status": {
			const snapshot = service.snapshot();
			if (snapshot.providers.length === 0) {
				process.stdout.write(`No providers enabled (${paths.config})\n`);
			}
			for (const view of [...snapshot.providers, ...snapshot.hidden]) {
				const status =
					view.popup.find((row) => row.kind === "status")?.title ?? "";
				const hidden = snapshot.hidden.includes(view) ? " (hidden)" : "";
				process.stdout.write(
					`${view.icon} ${view.name.padEnd(10)} ${view.brief.padEnd(14)} ${status}${hidden}\n`,
				);
			}
			return;
		}
		case "login": {
			service.signIn(providerArg(args[0], config.providers));
			return;
		}
		case "reset": {
			const id = providerArg(args[0], config.providers);
			if (!args[1] || args[1].startsWith("--")) fail("Missing reset id", 2);
			const { outcome, snapshot } = await service.reset(
				id,
				args[1],
				option(args, "--account"),
			);
			process.stderr.write(`${outcome.message}\n`);
			print(snapshot);
			if (!outcome.ok) process.exitCode = 1;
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
