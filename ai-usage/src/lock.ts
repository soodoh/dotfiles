import { dlopen, FFIType } from "bun:ffi";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";

const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;

type Flock = (fd: number, operation: number) => number;
let flockImpl: Flock | undefined;

function flock(): Flock {
	if (flockImpl) return flockImpl;
	const library =
		process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6";
	const lib = dlopen(library, {
		flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
	});
	flockImpl = (fd, operation) => lib.symbols.flock(fd, operation);
	return flockImpl;
}

export type Lock = { release(): void };

/**
 * Kernel advisory lock: released automatically if the process dies, so there
 * is no stale-lease recovery. Only one ai-usage process renews tokens or
 * writes state at a time.
 */
export function tryLock(path: string): Lock | undefined {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const fd = openSync(path, "a", 0o600);
	if (flock()(fd, LOCK_EX | LOCK_NB) !== 0) {
		closeSync(fd);
		return undefined;
	}
	let released = false;
	return {
		release() {
			if (released) return;
			released = true;
			flock()(fd, LOCK_UN);
			closeSync(fd);
		},
	};
}

export async function waitForLock(
	path: string,
	timeoutMs: number,
): Promise<Lock> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const lock = tryLock(path);
		if (lock) return lock;
		if (Date.now() >= deadline) {
			throw new Error("Another ai-usage refresh is still running");
		}
		await Bun.sleep(100);
	}
}
