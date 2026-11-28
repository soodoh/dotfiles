import { describe, expect, test, vi } from "vitest";
import {
	AUTO_TITLE_STATE_ENTRY_TYPE,
	type AutoTitleState,
	createTitleOwnershipState,
	type SessionTitleSnapshot,
	type TitleLogEntry,
	type TitleSessionLog,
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

function createMemorySession(initial?: {
	name?: string;
	branch?: TitleLogEntry[];
	entries?: TitleLogEntry[];
	disk?: SessionTitleSnapshot;
}) {
	let name = initial?.name;
	let branch: TitleLogEntry[] = [...(initial?.branch ?? [])];
	let entries: TitleLogEntry[] = [...(initial?.entries ?? branch)];
	let disk = initial?.disk;
	const appendedStates: AutoTitleState[] = [];
	const committedTitles: string[] = [];

	const sessionLog: TitleSessionLog = {
		getBranch: () => branch,
		getEntries: () => entries,
		readDiskSnapshot: () => disk,
	};

	return {
		sessionLog,
		appendedStates,
		committedTitles,
		setBranch(next: TitleLogEntry[], nextEntries: TitleLogEntry[] = next) {
			branch = [...next];
			entries = [...nextEntries];
		},
		setDisk(next: SessionTitleSnapshot | undefined) {
			disk = next;
		},
		setName(next: string | undefined) {
			name = next;
		},
		createState(options?: { fireSessionInfoOnSet?: boolean }) {
			const state = createTitleOwnershipState({
				maxRecentRawRequests: 4,
				timeoutMs: 5_000,
				getSessionName: () => name,
				setSessionName: (next) => {
					name = next;
					committedTitles.push(next);
					const entry: TitleLogEntry = { type: "session_info", name: next };
					branch.push(entry);
					entries.push(entry);
					if (options?.fireSessionInfoOnSet) {
						state.handleSessionInfoChanged(next);
					}
				},
				appendState: (entryType, nextState) => {
					appendedStates.push(nextState);
					const entry: TitleLogEntry = {
						type: "custom",
						customType: entryType,
						data: nextState,
					};
					branch.push(entry);
					entries.push(entry);
				},
			});
			return state;
		},
	};
}

function stateEntry(state: AutoTitleState): TitleLogEntry {
	return {
		type: "custom",
		customType: AUTO_TITLE_STATE_ENTRY_TYPE,
		data: state,
	};
}

describe("createTitleOwnershipState", () => {
	test("releases ownership and aborts in-flight refinement when session name is cleared to undefined", async () => {
		const session = createMemorySession();
		const state = session.createState({ fireSessionInfoOnSet: true });

		const committedInitial = await state.runInitial({
			sessionLog: session.sessionLog,
			parentSignal: undefined,
			prepare: async () => "ready",
			generate: async () => INITIAL_STATE,
		});
		expect(committedInitial).toBe(true);
		expect(session.committedTitles).toEqual([INITIAL_STATE.title]);
		expect(session.appendedStates).toEqual([INITIAL_STATE]);

		const gate = deferred<string | undefined>();
		let capturedSignal: AbortSignal | undefined;
		const refinementPromise = state.runRefinement({
			candidate: INITIAL_STATE,
			sessionLog: session.sessionLog,
			parentSignal: undefined,
			prepare: async () => "ready",
			generate: async (_prepared, _recent, signal) => {
				capturedSignal = signal;
				return gate.promise;
			},
		});

		await vi.waitFor(() => expect(capturedSignal).toBeDefined());

		// Clearing the title fires session_info_changed with name === undefined.
		session.setName(undefined);
		state.handleSessionInfoChanged(undefined);

		expect(capturedSignal?.aborted).toBe(true);
		expect(state.refinementCandidate()).toBeUndefined();
		expect(session.appendedStates).toEqual([
			INITIAL_STATE,
			{ ...INITIAL_STATE, refinementAttempted: true },
			{ ...INITIAL_STATE, refinementAttempted: true, ownershipReleased: true },
		]);

		gate.resolve("Refined title");
		expect(await refinementPromise).toBe(false);
		expect(session.committedTitles).toEqual([INITIAL_STATE.title]);
	});

	test("branch restore supersedes an in-flight run without clobbering the newer epoch abort controller", async () => {
		const session = createMemorySession();
		const state = session.createState();

		const stalePrepare = deferred<string | undefined>();
		let staleGenerateCalled = false;
		const staleRun = state.runInitial({
			sessionLog: session.sessionLog,
			parentSignal: undefined,
			prepare: () => stalePrepare.promise,
			generate: async () => {
				staleGenerateCalled = true;
				return INITIAL_STATE;
			},
		});

		// Branch restore advances the epoch and supersedes staleRun.
		state.restore({
			sessionLog: session.sessionLog,
			hasExistingRequests: false,
		});

		const activeGate = deferred<AutoTitleState | undefined>();
		let activeSignal: AbortSignal | undefined;
		const activeRun = state.runInitial({
			sessionLog: session.sessionLog,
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
		session.setName("Manual Title");
		state.handleSessionInfoChanged("Manual Title");
		expect(activeSignal?.aborted).toBe(true);

		activeGate.resolve(INITIAL_STATE);
		expect(await activeRun).toBe(false);
		expect(session.committedTitles).toEqual([]);
	});

	test("rejects stale epoch commits and prevents concurrent runs until finished", async () => {
		const session = createMemorySession();
		const state = session.createState();

		// Resumed untitled sessions with existing requests are ineligible for initial naming.
		state.restore({
			sessionLog: session.sessionLog,
			hasExistingRequests: true,
		});
		expect(state.shouldRunInitial()).toBe(false);

		state.restore({
			sessionLog: session.sessionLog,
			hasExistingRequests: false,
		});
		expect(state.shouldRunInitial()).toBe(true);

		const gate = deferred<AutoTitleState | undefined>();
		const firstRun = state.runInitial({
			sessionLog: session.sessionLog,
			parentSignal: undefined,
			prepare: async () => "ready",
			generate: () => gate.promise,
		});
		expect(state.shouldRunInitial()).toBe(false);

		// Concurrent initial run is rejected while the first run holds the lease.
		expect(
			await state.runInitial({
				sessionLog: session.sessionLog,
				parentSignal: undefined,
				prepare: async () => "ready",
				generate: async () => INITIAL_STATE,
			}),
		).toBe(false);

		// Advancing epoch before firstRun resolves blocks its commit.
		session.setName(INITIAL_STATE.title);
		session.setBranch([
			{ type: "session_info", name: INITIAL_STATE.title },
			stateEntry(INITIAL_STATE),
		]);
		state.restore({
			sessionLog: session.sessionLog,
			hasExistingRequests: true,
		});
		gate.resolve(INITIAL_STATE);
		expect(await firstRun).toBe(false);
		expect(session.committedTitles).toEqual([]);

		// Refinement in the restored epoch persists refinementAttempted and commits the refined title.
		const refined = await state.runRefinement({
			candidate: INITIAL_STATE,
			sessionLog: session.sessionLog,
			parentSignal: undefined,
			prepare: async () => "ready",
			generate: async () => "Clarified OAuth redirect fix",
		});
		expect(refined).toBe(true);
		expect(session.appendedStates).toEqual([
			{ ...INITIAL_STATE, refinementAttempted: true },
			{
				...INITIAL_STATE,
				title: "Clarified OAuth redirect fix",
				phase: "refinement",
				refinementAttempted: true,
			},
		]);
		expect(session.committedTitles).toEqual(["Clarified OAuth redirect fix"]);
	});

	test("reconstructs release markers and cross-process disk renames from the session log", async () => {
		// Unpaired session_info rename releases ownership even if the user restores the old title.
		const releasedEntries: TitleLogEntry[] = [
			{ type: "session_info", name: INITIAL_STATE.title },
			stateEntry(INITIAL_STATE),
			{ type: "session_info", name: "Manual name" },
			{ type: "session_info", name: INITIAL_STATE.title },
		];
		const session = createMemorySession({
			name: INITIAL_STATE.title,
			branch: [stateEntry(INITIAL_STATE)],
			entries: releasedEntries,
		});
		const state = session.createState();
		state.restore({
			sessionLog: session.sessionLog,
			hasExistingRequests: true,
		});
		expect(state.refinementCandidate()).toBeUndefined();

		// Authoritative disk snapshot from another process blocks an in-flight initial commit.
		const concurrentSession = createMemorySession();
		const concurrentState = concurrentSession.createState();
		const committed = await concurrentState.runInitial({
			sessionLog: concurrentSession.sessionLog,
			parentSignal: undefined,
			prepare: async () => "ready",
			generate: async () => {
				concurrentSession.setDisk({
					name: "Renamed on disk",
					entries: [{ type: "session_info", name: "Renamed on disk" }],
				});
				return INITIAL_STATE;
			},
		});
		expect(committed).toBe(false);
		expect(concurrentSession.committedTitles).toEqual([]);
	});

	test("rejects stale-epoch refinement during prepare or generate and prevents duplicate refinement", async () => {
		const session = createMemorySession({
			name: INITIAL_STATE.title,
			branch: [
				{ type: "session_info", name: INITIAL_STATE.title },
				stateEntry(INITIAL_STATE),
			],
		});
		const state = session.createState();

		state.restore({
			sessionLog: session.sessionLog,
			hasExistingRequests: true,
		});

		// Advancing epoch during prepare skips persistState and generate.
		const prepareGate = deferred<string | undefined>();
		const stalePrepareGenerate = vi.fn(async () => "Stale prepare refinement");
		const stalePrepareRun = state.runRefinement({
			candidate: INITIAL_STATE,
			sessionLog: session.sessionLog,
			parentSignal: undefined,
			prepare: () => prepareGate.promise,
			generate: stalePrepareGenerate,
		});
		state.restore({
			sessionLog: session.sessionLog,
			hasExistingRequests: true,
		});
		prepareGate.resolve("ready");
		expect(await stalePrepareRun).toBe(false);
		expect(session.appendedStates).toEqual([]);
		expect(stalePrepareGenerate).not.toHaveBeenCalled();

		// Advancing epoch during generate blocks commit even when the restored epoch keeps the same title.
		const generateGate = deferred<string | undefined>();
		let generateStarted = false;
		const staleGenerateRun = state.runRefinement({
			candidate: INITIAL_STATE,
			sessionLog: session.sessionLog,
			parentSignal: undefined,
			prepare: async () => "ready",
			generate: () => {
				generateStarted = true;
				return generateGate.promise;
			},
		});
		await vi.waitFor(() => expect(generateStarted).toBe(true));
		session.setBranch([
			{ type: "session_info", name: INITIAL_STATE.title },
			stateEntry({ ...INITIAL_STATE, refinementAttempted: true }),
		]);
		state.restore({
			sessionLog: session.sessionLog,
			hasExistingRequests: true,
		});
		generateGate.resolve("Stale generate refinement");
		expect(await staleGenerateRun).toBe(false);
		expect(session.committedTitles).toEqual([]);

		// Already-attempted state rejects a second refinement without invoking prepare or generate.
		const duplicatePrepare = vi.fn(async () => "ready");
		const duplicateGenerate = vi.fn(async () => "Duplicate refinement");
		expect(
			await state.runRefinement({
				candidate: INITIAL_STATE,
				sessionLog: session.sessionLog,
				parentSignal: undefined,
				prepare: duplicatePrepare,
				generate: duplicateGenerate,
			}),
		).toBe(false);
		expect(duplicatePrepare).not.toHaveBeenCalled();
		expect(duplicateGenerate).not.toHaveBeenCalled();
	});

	test("handles pre-aborted parent signals without timers and skips sessionLog reads after shutdown", async () => {
		const session = createMemorySession();
		const state = session.createState();

		const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
		const preAborted = new AbortController();
		preAborted.abort();

		let observedAborted = false;
		await state.runInitial({
			sessionLog: session.sessionLog,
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
		session.setName(INITIAL_STATE.title);
		session.setBranch([
			{ type: "session_info", name: INITIAL_STATE.title },
			stateEntry(INITIAL_STATE),
		]);
		state.restore({
			sessionLog: session.sessionLog,
			hasExistingRequests: true,
		});
		const refinementGenerate = vi.fn(async () => "Unused");
		expect(
			await state.runRefinement({
				candidate: INITIAL_STATE,
				sessionLog: session.sessionLog,
				parentSignal: preAborted.signal,
				prepare: async () => "ready",
				generate: refinementGenerate,
			}),
		).toBe(false);
		expect(session.appendedStates).toEqual([]);
		expect(refinementGenerate).not.toHaveBeenCalled();
		expect(state.refinementCandidate()?.refinementAttempted).toBe(false);

		state.shutdown();
		const getEntries = vi.fn(() => []);
		expect(
			await state.runInitial({
				sessionLog: {
					getBranch: () => [],
					getEntries,
				},
				parentSignal: undefined,
				prepare: async () => "ready",
				generate: async () => INITIAL_STATE,
			}),
		).toBe(false);
		expect(getEntries).not.toHaveBeenCalled();
	});
});
