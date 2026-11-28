import { describe, expect, test, vi } from "vitest";
import {
	type AutoTitleState,
	createTitleOwnershipState,
} from "./title-ownership";

const INITIAL_STATE: AutoTitleState = {
	title: "Fix login redirect",
	originalRequest: "Fix the OAuth redirect loop",
	phase: "initial",
	refinementAttempted: false,
	initialFallback: false,
};

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

describe("createTitleOwnershipState", () => {
	test("releases ownership and aborts in-flight refinement when session name is cleared to undefined", async () => {
		const persistedStates: AutoTitleState[] = [];
		const persistedTitles: AutoTitleState[] = [];
		const state = createTitleOwnershipState({
			maxRecentRawRequests: 4,
			timeoutMs: 5_000,
			persistState: (next) => persistedStates.push(next),
			persistTitle: (next) => {
				persistedTitles.push(next);
				state.handleSessionInfoChanged(next.title);
			},
		});

		const committedInitial = await state.runInitial({
			currentSessionName: undefined,
			readTitleInfo: () => ({ name: undefined, released: false }),
			parentSignal: undefined,
			prepare: async () => "ready",
			generate: async () => INITIAL_STATE,
		});
		expect(committedInitial).toBe(true);
		expect(persistedTitles).toEqual([INITIAL_STATE]);

		const gate = deferred<string | undefined>();
		let capturedSignal: AbortSignal | undefined;
		const refinementPromise = state.runRefinement({
			candidate: INITIAL_STATE,
			readTitleInfo: () => ({ name: INITIAL_STATE.title, released: false }),
			parentSignal: undefined,
			prepare: async () => "ready",
			generate: async (_prepared, _recent, signal) => {
				capturedSignal = signal;
				return gate.promise;
			},
		});

		await vi.waitFor(() => expect(capturedSignal).toBeDefined());

		// Clearing the title fires session_info_changed with name === undefined.
		state.handleSessionInfoChanged(undefined);

		expect(capturedSignal?.aborted).toBe(true);
		expect(state.refinementCandidate()).toBeUndefined();
		expect(persistedStates).toEqual([
			{ ...INITIAL_STATE, refinementAttempted: true },
			{ ...INITIAL_STATE, refinementAttempted: true, ownershipReleased: true },
		]);

		gate.resolve("Refined title");
		expect(await refinementPromise).toBe(false);
		expect(persistedTitles).toEqual([INITIAL_STATE]);
	});

	test("branch restore supersedes an in-flight run without clobbering the newer epoch abort controller", async () => {
		const persistedTitles: AutoTitleState[] = [];
		const state = createTitleOwnershipState({
			maxRecentRawRequests: 4,
			timeoutMs: 5_000,
			persistState: vi.fn(),
			persistTitle: (next) => persistedTitles.push(next),
		});

		const stalePrepare = deferred<string | undefined>();
		let staleGenerateCalled = false;
		const staleRun = state.runInitial({
			currentSessionName: undefined,
			readTitleInfo: () => ({ name: undefined, released: false }),
			parentSignal: undefined,
			prepare: () => stalePrepare.promise,
			generate: async () => {
				staleGenerateCalled = true;
				return INITIAL_STATE;
			},
		});

		// Branch restore advances the epoch and supersedes staleRun.
		state.restore({
			branchState: undefined,
			titleInfo: { name: undefined, released: false },
			hasExistingRequests: false,
		});

		const activeGate = deferred<AutoTitleState | undefined>();
		let activeSignal: AbortSignal | undefined;
		const activeRun = state.runInitial({
			currentSessionName: undefined,
			readTitleInfo: () => ({ name: undefined, released: false }),
			parentSignal: undefined,
			prepare: async () => "ready",
			generate: async (_prepared, signal) => {
				activeSignal = signal;
				return activeGate.promise;
			},
		});

		await vi.waitFor(() => expect(activeSignal).toBeDefined());

		// Resolving the stale run's prepare must not invoke generate or touch activeSignal.
		stalePrepare.resolve("ready");
		expect(await staleRun).toBe(false);
		expect(staleGenerateCalled).toBe(false);
		expect(activeSignal?.aborted).toBe(false);

		// Manual rename must still abort the active run's controller.
		state.handleSessionInfoChanged("Manual Title");
		expect(activeSignal?.aborted).toBe(true);

		activeGate.resolve(INITIAL_STATE);
		expect(await activeRun).toBe(false);
		expect(persistedTitles).toEqual([]);
	});

	test("rejects stale epoch commits and prevents concurrent runs until finished", async () => {
		const persistState = vi.fn();
		const persistTitle = vi.fn();
		const state = createTitleOwnershipState({
			maxRecentRawRequests: 4,
			timeoutMs: 5_000,
			persistState,
			persistTitle,
		});

		// Resumed untitled sessions with existing requests are ineligible for initial naming.
		state.restore({
			branchState: undefined,
			titleInfo: { name: undefined, released: false },
			hasExistingRequests: true,
		});
		expect(state.shouldRunInitial()).toBe(false);

		state.restore({
			branchState: undefined,
			titleInfo: { name: undefined, released: false },
			hasExistingRequests: false,
		});
		expect(state.shouldRunInitial()).toBe(true);

		const gate = deferred<AutoTitleState | undefined>();
		const firstRun = state.runInitial({
			currentSessionName: undefined,
			readTitleInfo: () => ({ name: undefined, released: false }),
			parentSignal: undefined,
			prepare: async () => "ready",
			generate: () => gate.promise,
		});
		expect(state.shouldRunInitial()).toBe(false);

		// Concurrent initial run is rejected while the first run holds the lease.
		expect(
			await state.runInitial({
				currentSessionName: undefined,
				readTitleInfo: () => ({ name: undefined, released: false }),
				parentSignal: undefined,
				prepare: async () => "ready",
				generate: async () => INITIAL_STATE,
			}),
		).toBe(false);

		// Advancing epoch before firstRun resolves blocks its commit.
		state.restore({
			branchState: INITIAL_STATE,
			titleInfo: { name: INITIAL_STATE.title, released: false },
			hasExistingRequests: true,
		});
		gate.resolve(INITIAL_STATE);
		expect(await firstRun).toBe(false);
		expect(persistTitle).not.toHaveBeenCalled();

		// Refinement in the restored epoch persists refinementAttempted and commits the refined title.
		const refined = await state.runRefinement({
			candidate: INITIAL_STATE,
			readTitleInfo: () => ({ name: INITIAL_STATE.title, released: false }),
			parentSignal: undefined,
			prepare: async () => "ready",
			generate: async () => "Clarified OAuth redirect fix",
		});
		expect(refined).toBe(true);
		expect(persistState).toHaveBeenCalledWith({
			...INITIAL_STATE,
			refinementAttempted: true,
		});
		expect(persistTitle).toHaveBeenCalledWith({
			...INITIAL_STATE,
			title: "Clarified OAuth redirect fix",
			phase: "refinement",
			refinementAttempted: true,
		});
	});

	test("rejects stale-epoch refinement during prepare or generate and prevents duplicate refinement", async () => {
		const persistState = vi.fn();
		const persistTitle = vi.fn();
		const state = createTitleOwnershipState({
			maxRecentRawRequests: 4,
			timeoutMs: 5_000,
			persistState,
			persistTitle,
		});

		state.restore({
			branchState: INITIAL_STATE,
			titleInfo: { name: INITIAL_STATE.title, released: false },
			hasExistingRequests: true,
		});

		// Advancing epoch during prepare skips persistState and generate.
		const prepareGate = deferred<string | undefined>();
		const stalePrepareGenerate = vi.fn(async () => "Stale prepare refinement");
		const stalePrepareRun = state.runRefinement({
			candidate: INITIAL_STATE,
			readTitleInfo: () => ({ name: INITIAL_STATE.title, released: false }),
			parentSignal: undefined,
			prepare: () => prepareGate.promise,
			generate: stalePrepareGenerate,
		});
		state.restore({
			branchState: INITIAL_STATE,
			titleInfo: { name: INITIAL_STATE.title, released: false },
			hasExistingRequests: true,
		});
		prepareGate.resolve("ready");
		expect(await stalePrepareRun).toBe(false);
		expect(persistState).not.toHaveBeenCalled();
		expect(stalePrepareGenerate).not.toHaveBeenCalled();

		// Advancing epoch during generate blocks commit even when the restored epoch keeps the same title.
		const generateGate = deferred<string | undefined>();
		let generateStarted = false;
		const staleGenerateRun = state.runRefinement({
			candidate: INITIAL_STATE,
			readTitleInfo: () => ({ name: INITIAL_STATE.title, released: false }),
			parentSignal: undefined,
			prepare: async () => "ready",
			generate: () => {
				generateStarted = true;
				return generateGate.promise;
			},
		});
		await vi.waitFor(() => expect(generateStarted).toBe(true));
		state.restore({
			branchState: { ...INITIAL_STATE, refinementAttempted: true },
			titleInfo: { name: INITIAL_STATE.title, released: false },
			hasExistingRequests: true,
		});
		generateGate.resolve("Stale generate refinement");
		expect(await staleGenerateRun).toBe(false);
		expect(persistTitle).not.toHaveBeenCalled();

		// Already-attempted state rejects a second refinement without invoking prepare or generate.
		const duplicatePrepare = vi.fn(async () => "ready");
		const duplicateGenerate = vi.fn(async () => "Duplicate refinement");
		expect(
			await state.runRefinement({
				candidate: INITIAL_STATE,
				readTitleInfo: () => ({ name: INITIAL_STATE.title, released: false }),
				parentSignal: undefined,
				prepare: duplicatePrepare,
				generate: duplicateGenerate,
			}),
		).toBe(false);
		expect(duplicatePrepare).not.toHaveBeenCalled();
		expect(duplicateGenerate).not.toHaveBeenCalled();
	});

	test("handles pre-aborted parent signals without timers and skips readTitleInfo after shutdown", async () => {
		const persistState = vi.fn();
		const state = createTitleOwnershipState({
			maxRecentRawRequests: 4,
			timeoutMs: 5_000,
			persistState,
			persistTitle: vi.fn(),
		});

		const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
		const preAborted = new AbortController();
		preAborted.abort();

		let observedAborted = false;
		await state.runInitial({
			currentSessionName: undefined,
			readTitleInfo: () => ({ name: undefined, released: false }),
			parentSignal: preAborted.signal,
			prepare: async () => "ready",
			generate: async (_prepared, signal) => {
				observedAborted = signal.aborted;
				return undefined;
			},
		});
		expect(observedAborted).toBe(true);
		expect(setTimeoutSpy).not.toHaveBeenCalled();
		setTimeoutSpy.mockRestore();

		// Pre-aborted refinement does not burn refinementAttempted or call generate.
		state.restore({
			branchState: INITIAL_STATE,
			titleInfo: { name: INITIAL_STATE.title, released: false },
			hasExistingRequests: true,
		});
		const refinementGenerate = vi.fn(async () => "Unused");
		expect(
			await state.runRefinement({
				candidate: INITIAL_STATE,
				readTitleInfo: () => ({ name: INITIAL_STATE.title, released: false }),
				parentSignal: preAborted.signal,
				prepare: async () => "ready",
				generate: refinementGenerate,
			}),
		).toBe(false);
		expect(persistState).not.toHaveBeenCalled();
		expect(refinementGenerate).not.toHaveBeenCalled();
		expect(state.refinementCandidate()?.refinementAttempted).toBe(false);

		state.shutdown();
		const readTitleInfo = vi.fn(() => ({ name: undefined, released: false }));
		expect(
			await state.runInitial({
				currentSessionName: undefined,
				readTitleInfo,
				parentSignal: undefined,
				prepare: async () => "ready",
				generate: async () => INITIAL_STATE,
			}),
		).toBe(false);
		expect(readTitleInfo).not.toHaveBeenCalled();
	});
});
