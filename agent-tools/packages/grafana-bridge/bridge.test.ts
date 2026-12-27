import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, test, vi } from "vitest";
import {
	type AzureEnvironment,
	type BridgeBackend,
	type BridgeHttpRequest,
	type BridgeHttpResponse,
	createTokenProvider,
	type RpcReply,
	runBridge,
	type TokenCommandRunner,
} from "./bridge.ts";
import { connect, initialize, sandbox, work } from "./test-support/client.ts";
import { grafanaEnvironment } from "./test-support/fixture.ts";

const baseEnv: AzureEnvironment & { GRAFANA_URL: string } = {
	AZURE_CONFIG_DIR: "/tmp/test-azure/.azure",
	GRAFANA_URL: "https://grafana.example.test",
	GRAFANA_AZURE_TENANT: "fixture-tenant",
	GRAFANA_AZURE_RESOURCE: "fixture-resource",
};

function byteChunks(payload: string): AsyncIterable<Buffer> {
	const bytes = Buffer.from(payload, "utf8");
	return {
		async *[Symbol.asyncIterator]() {
			for (let index = 0; index < bytes.length; index++) {
				yield bytes.subarray(index, index + 1);
			}
		},
	};
}

function createInMemoryBridgeHarness(options: {
	env?: NodeJS.ProcessEnv;
	onRequest: (
		path: "/healthz" | "/mcp",
		init?: BridgeHttpRequest,
	) => Promise<BridgeHttpResponse> | BridgeHttpResponse;
	runTokenCommand?: TokenCommandRunner;
	healthMaxAttempts?: number;
}) {
	const input = new PassThrough();
	const replies: RpcReply[] = [];
	const stderr: string[] = [];
	let outputBuffer = "";
	const waiters: Array<() => void> = [];
	const stderrWaiters: Array<() => void> = [];
	const output = {
		write(chunk: string) {
			outputBuffer += chunk;
			for (;;) {
				const newline = outputBuffer.indexOf("\n");
				if (newline === -1) break;
				const line = outputBuffer.slice(0, newline);
				outputBuffer = outputBuffer.slice(newline + 1);
				if (line) replies.push(JSON.parse(line));
			}
			while (waiters.length) waiters.shift()?.();
		},
	};
	let failureHandler: ((error: Error) => void) | undefined;
	let stopped = 0;
	let startedEnv: NodeJS.ProcessEnv | undefined;

	const backend: BridgeBackend = {
		async request(path, init) {
			return await options.onRequest(path, init);
		},
		onFailure(handler) {
			failureHandler = handler;
		},
		async stop() {
			stopped++;
		},
	};

	const done = runBridge(options.env ?? baseEnv, {
		runTokenCommand:
			options.runTokenCommand ??
			(async () => ({
				stdout: JSON.stringify({
					accessToken: "fixture-token",
					expires_on: Math.floor(Date.now() / 1000) + 600,
				}),
			})),
		startBackend: async ({ env }) => {
			startedEnv = env;
			return backend;
		},
		input,
		output,
		stderr: {
			write(chunk: string) {
				stderr.push(chunk);
				while (stderrWaiters.length) stderrWaiters.shift()?.();
			},
		},
		healthPollDelayMs: 0,
		healthMaxAttempts: options.healthMaxAttempts ?? 3,
		registerSignalHandlers: false,
	});

	async function send(line: string, expectedReplyCount?: number) {
		input.write(`${line}\n`);
		if (expectedReplyCount === undefined) return;
		while (replies.length < expectedReplyCount) {
			await new Promise<void>((resolve) => waiters.push(resolve));
		}
	}

	async function waitForStderr(expectedCount = 1) {
		while (stderr.length < expectedCount) {
			await new Promise<void>((resolve) => stderrWaiters.push(resolve));
		}
	}

	return {
		done,
		input,
		replies,
		stderr,
		send,
		waitForStderr,
		failBackend(error: Error) {
			failureHandler?.(error);
		},
		get stopped() {
			return stopped;
		},
		get startedEnv() {
			return startedEnv;
		},
	};
}

// Exercises the token cache seam in-process: skew refresh, parallel coalescing,
// credential redaction on failure, and late-invalidation safety.
test("Azure token cache refreshes before expiry, coalesces calls, redacts errors, and recovers", async () => {
	let now = 1_700_000_000_000;
	let token = "fixture-before";
	let expiresOn = Math.floor(now / 1000) + 600;
	let fail = false;
	const calls: Array<{ file: string; args: readonly string[] }> = [];
	const runTokenCommand: TokenCommandRunner = async (file, args) => {
		calls.push({ file, args });
		if (fail) throw new Error("az failed with fixture-secret-token");
		return {
			stdout: JSON.stringify({ accessToken: token, expires_on: expiresOn }),
		};
	};

	const provider = createTokenProvider({
		env: baseEnv,
		now: () => now,
		runTokenCommand,
	});

	expect(
		await Promise.all([provider.get(), provider.get(), provider.get()]),
	).toEqual(Array(3).fill("fixture-before"));
	expect(calls).toHaveLength(1);
	expect(calls[0]).toMatchObject({
		file: "az",
		args: expect.arrayContaining([
			"account",
			"get-access-token",
			"--tenant",
			"fixture-tenant",
			"--resource",
			"fixture-resource",
		]),
	});

	await provider.get();
	expect(calls).toHaveLength(1);

	now += 500_000;
	token = "fixture-after";
	expiresOn = Math.floor(now / 1000) + 600;
	expect(await provider.get()).toBe("fixture-after");
	expect(calls).toHaveLength(2);

	provider.invalidate("fixture-before");
	expect(await provider.get()).toBe("fixture-after");
	expect(calls).toHaveLength(2);

	provider.invalidate("fixture-after");
	fail = true;
	await expect(provider.get()).rejects.toThrow("az login");
	await expect(provider.get()).rejects.not.toThrow("fixture-secret-token");

	fail = false;
	token = "fixture-login";
	expect(await provider.get()).toBe("fixture-login");
});

// HTTP chunks may split any multibyte UTF-8 character in JSON or SSE tool results.
test.each(["café", "漢字", "😀"])(
	"preserves byte-fragmented UTF-8 response text in JSON and SSE: %s",
	async (text) => {
		const jsonPayload = JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			result: { content: [{ type: "text", text }], isError: false },
		});
		const ssePayload = `data: ${JSON.stringify({
			jsonrpc: "2.0",
			id: 2,
			result: { content: [{ type: "text", text }], isError: false },
		})}\n\n`;
		let callCount = 0;

		const harness = createInMemoryBridgeHarness({
			onRequest(path) {
				if (path === "/healthz") {
					return { statusCode: 200, headers: {}, body: byteChunks("") };
				}
				callCount++;
				if (callCount === 1) {
					return {
						statusCode: 200,
						headers: { "content-type": "application/json" },
						body: byteChunks(jsonPayload),
					};
				}
				return {
					statusCode: 200,
					headers:
						text === "漢字"
							? { "Content-Type": "Text/Event-Stream; charset=utf-8" }
							: {
									"content-type":
										text === "😀" ? ["text/event-stream"] : "text/event-stream",
								},
					body: byteChunks(ssePayload),
				};
			},
		});

		await harness.send(
			JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call" }),
			1,
		);
		await harness.send(
			JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call" }),
			2,
		);
		harness.input.end();
		await harness.done;

		expect(harness.replies).toMatchObject([
			{ id: 1, result: { content: [{ type: "text", text }], isError: false } },
			{ id: 2, result: { content: [{ type: "text", text }], isError: false } },
		]);
		expect(harness.stopped).toBe(1);
	},
);

test("sanitizes backend env, forwards session and protocol headers, and handles invalid input and crashes", async () => {
	const receivedHeaders: Array<Record<string, unknown> | undefined> = [];
	let tokenIndex = 0;
	const tokens = ["tok-1", "tok-2"];

	const harness = createInMemoryBridgeHarness({
		env: {
			...baseEnv,
			GRAFANA_SERVICE_ACCOUNT_TOKEN: "forbidden-inline",
			GRAFANA_SERVICE_ACCOUNT_TOKEN_FILE: "/forbidden",
			GRAFANA_API_KEY: "forbidden-key",
			GRAFANA_USERNAME: "forbidden-user",
			GRAFANA_PASSWORD: "forbidden-password",
			GRAFANA_EXTRA_HEADERS: "X-Leak: 1",
			GRAFANA_FORWARD_HEADERS: "Authorization",
		},
		runTokenCommand: async () => ({
			stdout: JSON.stringify({
				accessToken: tokens[Math.min(tokenIndex++, tokens.length - 1)],
				expires_on: Math.floor(Date.now() / 1000) + 600,
			}),
		}),
		onRequest(path, init) {
			if (path === "/healthz") {
				return { statusCode: 200, headers: {}, body: byteChunks("") };
			}
			receivedHeaders.push(init?.headers as Record<string, unknown>);
			const req = JSON.parse(init?.body ?? "{}") as {
				id?: number;
				method: string;
			};
			if (req.method === "initialize") {
				return {
					statusCode: 200,
					headers: {
						"content-type": "application/json",
						"Mcp-Session-Id": "sess-42",
					},
					body: byteChunks(
						JSON.stringify({
							jsonrpc: "2.0",
							id: req.id,
							result: { protocolVersion: "2025-06-18" },
						}),
					),
				};
			}
			if (req.method === "tools/fail") {
				return {
					statusCode: 200,
					headers: { "content-type": "application/json" },
					body: byteChunks(
						JSON.stringify({
							jsonrpc: "2.0",
							id: req.id,
							result: { isError: true },
						}),
					),
				};
			}
			if (req.method === "notifications/fail") {
				return { statusCode: 502, headers: {}, body: byteChunks("") };
			}
			return {
				statusCode: 200,
				headers: { "content-type": "application/json" },
				body: byteChunks(
					JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { ok: true } }),
				),
			};
		},
	});

	await harness.send(
		JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
		1,
	);
	await harness.send("not json", 2);
	await harness.send(
		JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/fail" }),
		3,
	);
	await harness.send(
		JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call" }),
		4,
	);
	// Notification error writes to stderr instead of stdout.
	await harness.send(
		JSON.stringify({ jsonrpc: "2.0", method: "notifications/fail" }),
	);
	await harness.waitForStderr(1);

	harness.failBackend(new Error("mcp-grafana exited unexpectedly"));
	await expect(harness.done).rejects.toThrow("mcp-grafana exited unexpectedly");

	const localToken = harness.startedEnv?.MCP_GRAFANA_SERVER_TOKEN;
	expect(localToken).toMatch(/^[0-9a-f]{64}$/);
	expect(harness.startedEnv).toMatchObject({
		GRAFANA_ALLOW_URL_OVERRIDE: "false",
		GRAFANA_ALLOW_CROSS_ORIGIN_REDIRECTS: "false",
	});
	for (const key of [
		"GRAFANA_SERVICE_ACCOUNT_TOKEN",
		"GRAFANA_SERVICE_ACCOUNT_TOKEN_FILE",
		"GRAFANA_API_KEY",
		"GRAFANA_USERNAME",
		"GRAFANA_PASSWORD",
		"GRAFANA_EXTRA_HEADERS",
		"GRAFANA_FORWARD_HEADERS",
	]) {
		expect(harness.startedEnv?.[key]).toBeUndefined();
	}

	expect(receivedHeaders[1]).toMatchObject({
		Authorization: `Bearer ${localToken}`,
		"X-Grafana-Service-Account-Token": "tok-1",
		"Mcp-Session-Id": "sess-42",
		"MCP-Protocol-Version": "2025-06-18",
	});
	// Tool error invalidated tok-1 so the next request refreshed to tok-2.
	expect(receivedHeaders[2]).toMatchObject({
		"X-Grafana-Service-Account-Token": "tok-2",
	});
	expect(harness.replies[1]).toEqual({
		jsonrpc: "2.0",
		id: null,
		error: { code: -32700, message: "Invalid JSON-RPC input" },
	});
	expect(harness.stderr.join("")).toContain("Grafana MCP HTTP 502");
	expect(harness.stopped).toBe(1);
});

test("still stops backend when onFailure registration throws", async () => {
	const input = new PassThrough();
	let stopped = 0;

	await expect(
		runBridge(baseEnv, {
			startBackend: async () => ({
				async request() {
					return { statusCode: 200, headers: {}, body: byteChunks("") };
				},
				onFailure() {
					throw new Error("watcher registration failed");
				},
				async stop() {
					stopped++;
				},
			}),
			input,
			output: { write() {} },
			stderr: { write() {} },
			healthPollDelayMs: 0,
			healthMaxAttempts: 1,
			registerSignalHandlers: false,
		}),
	).rejects.toThrow("watcher registration failed");
	expect(stopped).toBe(1);
});

test("rejects when backend never passes readiness check and still stops backend", async () => {
	const harness = createInMemoryBridgeHarness({
		healthMaxAttempts: 2,
		onRequest() {
			throw new Error("ECONNREFUSED");
		},
	});
	await expect(harness.done).rejects.toThrow(
		"mcp-grafana did not become ready",
	);
	expect(harness.stopped).toBe(1);
});

test("rejects instead of hanging if backend fails while /healthz returns 200", async () => {
	let failDuringHealthz: ((error: Error) => void) | undefined;
	const input = new PassThrough();
	let stopped = 0;

	const done = runBridge(baseEnv, {
		runTokenCommand: async () => ({
			stdout: JSON.stringify({
				accessToken: "fixture-token",
				expires_on: Math.floor(Date.now() / 1000) + 600,
			}),
		}),
		startBackend: async () => ({
			async request() {
				failDuringHealthz?.(new Error("mcp-grafana exited unexpectedly"));
				return { statusCode: 200, headers: {}, body: byteChunks("") };
			},
			onFailure(handler) {
				failDuringHealthz = handler;
			},
			async stop() {
				stopped++;
			},
		}),
		input,
		output: { write() {} },
		stderr: { write() {} },
		healthPollDelayMs: 0,
		healthMaxAttempts: 2,
		registerSignalHandlers: false,
	});

	await expect(done).rejects.toThrow("mcp-grafana exited unexpectedly");
	expect(stopped).toBe(1);
});

test("rejects cleanly without hanging when default loopback backend cannot launch", async () => {
	const input = new PassThrough();
	await expect(
		runBridge(
			{ ...baseEnv, PATH: "" },
			{
				input,
				output: { write() {} },
				stderr: { write() {} },
				healthPollDelayMs: 0,
				healthMaxAttempts: 2,
				registerSignalHandlers: false,
			},
		),
	).rejects.toThrow("Could not launch mcp-grafana");
});

test("ignores backend exit reported after SIGTERM starts clean shutdown", async () => {
	let failBackend: ((error: Error) => void) | undefined;
	let sigtermListener: (() => void) | undefined;
	let readyResolve!: () => void;
	const ready = new Promise<void>((resolve) => {
		readyResolve = resolve;
	});
	const input = new PassThrough();
	let stopped = 0;

	const originalOnce = process.once.bind(process);
	const onceSpy = vi.spyOn(process, "once").mockImplementation(((
		event: string | symbol,
		listener: (...args: unknown[]) => void,
	) => {
		if (event === "SIGTERM") {
			sigtermListener = () => listener();
			return process;
		}
		return originalOnce(event as never, listener as never);
	}) as typeof process.once);

	try {
		const done = runBridge(baseEnv, {
			runTokenCommand: async () => ({
				stdout: JSON.stringify({
					accessToken: "fixture-token",
					expires_on: Math.floor(Date.now() / 1000) + 600,
				}),
			}),
			startBackend: async () => ({
				async request(path) {
					if (path === "/healthz") {
						readyResolve();
						return { statusCode: 200, headers: {}, body: byteChunks("") };
					}
					return { statusCode: 200, headers: {}, body: byteChunks("") };
				},
				onFailure(handler) {
					failBackend = handler;
				},
				async stop() {
					stopped++;
				},
			}),
			input,
			output: { write() {} },
			stderr: { write() {} },
			healthPollDelayMs: 0,
			healthMaxAttempts: 2,
			registerSignalHandlers: true,
		});

		await ready;
		// Let runBridge attach readline before triggering process-group shutdown.
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(sigtermListener).toBeDefined();
		sigtermListener?.();
		// Simulate the child exiting from the same SIGTERM before finally calls backend.stop().
		failBackend?.(new Error("mcp-grafana exited unexpectedly"));

		await expect(done).resolves.toBeUndefined();
		expect(stopped).toBe(1);
	} finally {
		onceSpy.mockRestore();
	}
});

// Cross-profile routing is an independent requirement, not merely a snapshot of
// mcp.json. Each test launches its actual configured command with synthetic az.
describe.each([
	{
		name: "grafana-prod",
		profile: "prod",
	},
	{
		name: "grafana-dev",
		profile: "dev",
	},
])("$name", ({ name, profile }) => {
	const tenant = grafanaEnvironment[`AZURE_${profile.toUpperCase()}_TENANT_ID`];
	const resource =
		grafanaEnvironment[`GRAFANA_${profile.toUpperCase()}_AZURE_RESOURCE`];
	const url = grafanaEnvironment[`GRAFANA_${profile.toUpperCase()}_URL`];
	test("configured launch routes credentials, recovers in-session, never replays, cleans up", async () => {
		const box = sandbox();
		let closed = false;
		const client = connect(work[name], {
			...box.env,
			HTTP_PROXY: "http://127.0.0.1:1",
			HTTPS_PROXY: "http://127.0.0.1:1",
			GRAFANA_SERVICE_ACCOUNT_TOKEN: "fixture-unwanted",
			GRAFANA_SERVICE_ACCOUNT_TOKEN_FILE: "/nonexistent",
			GRAFANA_API_KEY: "fixture-unwanted",
		});
		try {
			await initialize(client);
			expect(await client.call("tools/list")).toMatchObject({
				result: { tools: [{ name: "probe" }] },
			});
			expect(await client.call("resources/list")).toMatchObject({
				result: { resources: [] },
			});
			expect(await client.call("tools/call", { name: "probe" })).toMatchObject({
				result: { isError: false },
			});
			const before = box
				.events()
				.filter((event) => event.kind === "request").length;
			box.update({ token: "fixture-after" });
			expect(await client.call("tools/call", { name: "probe" })).toMatchObject({
				result: { isError: true },
			});
			expect(
				box.events().filter((event) => event.kind === "request"),
				"failed call must not be replayed",
			).toHaveLength(before + 1);
			const refreshed = await Promise.all([
				client.call("tools/call", { name: "probe" }),
				client.call("tools/call", { name: "probe" }),
			]);
			expect(refreshed).toMatchObject([
				{ result: { isError: false } },
				{ result: { isError: false } },
			]);
			expect(box.events().filter((event) => event.kind === "az")).toHaveLength(
				2,
			);
			box.update({ httpFailure: true });
			expect(
				(await client.call("tools/call", { name: "probe" })).error?.message,
			).toMatch(/HTTP 401/);
			box.update({ httpFailure: false, fail: true });
			const failedLogin = await client.call("tools/call", { name: "probe" });
			expect(failedLogin.error?.message).toMatch(/az login/);
			expect(JSON.stringify(failedLogin)).not.toMatch(/fixture-secret/);
			box.update({ fail: false, token: "fixture-login" });
			expect(await client.call("tools/call", { name: "probe" })).toMatchObject({
				result: { isError: false },
			});
			const events = box.events();
			for (const cli of events.filter((event) => event.kind === "az")) {
				expect(cli.home).toBe(join(box.root, `.azure/${profile}`));
				expect(cli.config).toBe(join(box.root, `.azure/${profile}/.azure`));
				expect(cli.args[cli.args.indexOf("--tenant") + 1]).toBe(tenant);
				expect(cli.args[cli.args.indexOf("--resource") + 1]).toBe(resource);
			}
			expect(
				events.filter((event) => event.kind === "backend-start"),
			).toHaveLength(1);
			const backend = events.find((event) => event.kind === "backend-start");
			expect(backend).toMatchObject({
				host: "127.0.0.1",
				localAuth: true,
				url,
			});
			expect(backend?.inlineToken).toBeUndefined();
			expect(backend?.tokenFile).toBeUndefined();
			expect(backend?.apiKey).toBeUndefined();
			for (const event of events.filter((event) => event.kind === "request")) {
				if (event.method === "tools/call")
					expect(event.session).toBe("fixture-session");
			}
			await client.close(profile === "prod" ? undefined : "SIGTERM");
			closed = true;
			expect(box.events()).toContainEqual({ kind: "backend-stop" });
			if (!backend) throw new Error("Missing backend process");
			expect(() => process.kill(backend.pid, 0)).toThrow(
				expect.objectContaining({ code: "ESRCH" }),
			);
		} finally {
			try {
				if (!closed) await client.close();
			} finally {
				box.remove();
			}
		}
	}, 15_000);
});
