import { homedir } from "node:os";
import { join } from "node:path";

export type Paths = {
	config: string;
	stateDir: string;
	/** Tokens from before CLIProxyAPI owned sign-ins; removed on refresh. */
	legacyCredentials: string;
	state: string;
	lock: string;
	snapshot: string;
};

type Env = Record<string, string | undefined>;

/** Snapshot location shared with every reader (Sketchybar and harness adapters). */
export function snapshotPath(env: Env = process.env): string {
	if (env.AI_USAGE_SNAPSHOT) return env.AI_USAGE_SNAPSHOT;
	const home = env.HOME || homedir();
	return join(
		env.XDG_CACHE_HOME || join(home, ".cache"),
		"ai-usage",
		"snapshot.json",
	);
}

export function resolvePaths(env: Env = process.env): Paths {
	const home = env.HOME || homedir();
	const stateDir =
		env.AI_USAGE_STATE_DIR ||
		join(env.XDG_STATE_HOME || join(home, ".local", "state"), "ai-usage");
	return {
		config:
			env.AI_USAGE_CONFIG ||
			join(
				env.XDG_CONFIG_HOME || join(home, ".config"),
				"ai-usage",
				"config.toml",
			),
		stateDir,
		legacyCredentials: join(stateDir, "credentials.json"),
		state: join(stateDir, "state.json"),
		lock: join(stateDir, "refresh.lock"),
		snapshot: snapshotPath(env),
	};
}
