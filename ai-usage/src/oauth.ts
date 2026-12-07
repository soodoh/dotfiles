import { createHash, randomBytes } from "node:crypto";
import type { Effects } from "./effects";

export type Pkce = { verifier: string; challenge: string };

export function pkce(): Pkce {
	const verifier = randomBytes(32).toString("base64url");
	const challenge = createHash("sha256").update(verifier).digest("base64url");
	return { verifier, challenge };
}

export function randomState(): string {
	return randomBytes(16).toString("hex");
}

export function decodeJwt(token: string): Record<string, unknown> | undefined {
	const [, payload] = token.split(".");
	if (!payload) return undefined;
	try {
		const value = JSON.parse(Buffer.from(payload, "base64url").toString());
		return typeof value === "object" && value !== null ? value : undefined;
	} catch {
		return undefined;
	}
}

const PAGE = (message: string) =>
	`<!doctype html><meta charset="utf-8"><title>ai-usage</title><body style="font:16px system-ui;margin:4rem"><p>${message}</p></body>`;

export type CallbackServer = {
	redirectUri: string;
	wait(): Promise<string>;
	close(): void;
};

/**
 * Loopback redirect receiver. Binds 127.0.0.1 only; the redirect host is
 * `localhost`, which is what the providers' public clients register.
 */
export function startCallbackServer(options: {
	port: number;
	path: string;
	state: string;
	provider: string;
	timeoutMs?: number;
}): CallbackServer {
	let resolve!: (code: string) => void;
	let reject!: (error: Error) => void;
	const result = new Promise<string>((ok, fail) => {
		resolve = ok;
		reject = fail;
	});
	result.catch(() => undefined);
	let settled = false;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: options.port,
		fetch(request) {
			const url = new URL(request.url);
			const html = (status: number, message: string) =>
				new Response(PAGE(message), {
					status,
					headers: { "content-type": "text/html; charset=utf-8" },
				});
			if (url.pathname !== options.path) return html(404, "Not found.");
			if (url.searchParams.get("state") !== options.state) {
				return html(400, "Sign-in state mismatch. Start again from ai-usage.");
			}
			if (settled) return html(409, "This sign-in was already handled.");
			const error = url.searchParams.get("error");
			const code = url.searchParams.get("code");
			settled = true;
			if (error || !code) {
				reject(new Error(`${options.provider} sign-in was not completed`));
				return html(400, `${options.provider} sign-in was not completed.`);
			}
			resolve(code);
			return html(
				200,
				`Signed in to ${options.provider}. You can close this tab.`,
			);
		},
	});
	const timer = setTimeout(
		() => {
			if (settled) return;
			settled = true;
			reject(new Error(`${options.provider} sign-in timed out`));
		},
		options.timeoutMs ?? 10 * 60_000,
	);
	return {
		redirectUri: `http://localhost:${server.port}${options.path}`,
		wait: () => result,
		close() {
			clearTimeout(timer);
			server.stop(true);
		},
	};
}

/** Run a browser authorization-code flow against a loopback server. */
export async function browserAuthorize(
	effects: Effects,
	options: {
		provider: string;
		port: number;
		fallbackPort?: number;
		path: string;
		state: string;
		authorizeUrl: (redirectUri: string) => string;
	},
): Promise<{ code: string; redirectUri: string }> {
	let server: CallbackServer;
	try {
		server = startCallbackServer({ ...options, port: options.port });
	} catch (error) {
		if (options.fallbackPort === undefined) throw error;
		server = startCallbackServer({ ...options, port: options.fallbackPort });
	}
	try {
		const url = options.authorizeUrl(server.redirectUri);
		effects.log(`Opening ${options.provider} sign-in in your browser:\n${url}`);
		effects.openUrl(url);
		const code = await server.wait();
		return { code, redirectUri: server.redirectUri };
	} finally {
		server.close();
	}
}

export async function pollDeviceFlow<T>(options: {
	intervalSeconds?: number;
	expiresInSeconds: number;
	poll: () => Promise<
		| { status: "complete"; value: T }
		| { status: "pending" }
		| { status: "slow_down"; intervalSeconds?: number }
		| { status: "failed"; message: string }
	>;
}): Promise<T> {
	const deadline = Date.now() + options.expiresInSeconds * 1000;
	let interval = Math.max(1000, (options.intervalSeconds ?? 5) * 1000);
	while (Date.now() < deadline) {
		await Bun.sleep(interval);
		const result = await options.poll();
		if (result.status === "complete") return result.value;
		if (result.status === "failed") throw new Error(result.message);
		if (result.status === "slow_down") {
			interval =
				result.intervalSeconds && result.intervalSeconds > 0
					? result.intervalSeconds * 1000
					: interval + 5000;
		}
	}
	throw new Error("Device sign-in timed out");
}
