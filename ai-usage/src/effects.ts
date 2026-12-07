/** Desktop side effects, replaceable in tests. Never receives secrets. */
export type Effects = {
	openUrl(url: string): void;
	notify(title: string, message: string): void;
};

function run(command: string[]): void {
	try {
		const child = Bun.spawn(command, {
			stdin: "ignore",
			stdout: "ignore",
			stderr: "ignore",
		});
		child.unref();
	} catch {
		// Optional desktop integration; the terminal output carries the same data.
	}
}

function appleScriptString(value: string): string {
	return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export const desktopEffects: Effects = {
	openUrl(url) {
		if (process.platform === "darwin") run(["/usr/bin/open", url]);
		else if (Bun.which("xdg-open")) run(["xdg-open", url]);
	},
	notify(title, message) {
		if (process.env.AI_USAGE_NO_NOTIFY === "1") return;
		if (process.platform === "darwin") {
			run([
				"/usr/bin/osascript",
				"-e",
				`display notification ${appleScriptString(message)} with title ${appleScriptString(title)}`,
			]);
		} else if (Bun.which("notify-send")) {
			run(["notify-send", title, message]);
		}
	},
};
