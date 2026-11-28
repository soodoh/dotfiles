export const AUTO_TITLE_STATE_ENTRY_TYPE = "auto-session-name-state";

export type AutoTitleState = {
	title: string;
	originalRequest: string;
	phase: "initial" | "refinement";
	refinementAttempted: boolean;
	initialFallback: boolean;
	/** Explicit user ownership survives reload, even if the old title is restored. */
	ownershipReleased?: boolean;
};

export type TitleLogEntry =
	| { type: "custom"; customType: string; data?: unknown }
	| { type: "session_info"; name?: string }
	| { type: string };

export type SessionTitleSnapshot = {
	name: string | undefined;
	entries: readonly TitleLogEntry[];
};

export type TitleSessionLog = {
	getBranch(): readonly TitleLogEntry[];
	getEntries(): readonly TitleLogEntry[];
	readDiskSnapshot?(): SessionTitleSnapshot | undefined;
};

type AuthoritativeTitleInfo = {
	name: string | undefined;
	released: boolean;
};

export type TitleOwnershipStateOptions = {
	maxRecentRawRequests: number;
	timeoutMs: number;
	getSessionName: () => string | undefined;
	setSessionName: (name: string) => void;
	appendState: (entryType: string, nextState: AutoTitleState) => void;
};

export type RestoreBranchOptions = {
	sessionLog: TitleSessionLog;
	hasExistingRequests: boolean;
	allowExistingRequests?: boolean;
	activate?: boolean;
};

export type RunInitialOptions<TPrepared> = {
	sessionLog: TitleSessionLog;
	parentSignal: AbortSignal | undefined;
	prepare: (helpers: {
		firstRequest: (fallback: string | undefined) => string | undefined;
	}) => Promise<TPrepared | undefined>;
	generate: (
		prepared: TPrepared,
		signal: AbortSignal,
	) => Promise<AutoTitleState | undefined>;
};

export type RunRefinementOptions<TPrepared> = {
	candidate: AutoTitleState;
	sessionLog: TitleSessionLog;
	parentSignal: AbortSignal | undefined;
	prepare: () => Promise<TPrepared | undefined>;
	generate: (
		prepared: TPrepared,
		recentRequests: readonly string[],
		signal: AbortSignal,
	) => Promise<string | undefined>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function normalizeName(name: string | undefined): string | undefined {
	return name?.trim() || undefined;
}

function isAutoTitleState(value: unknown): value is AutoTitleState {
	return (
		isRecord(value) &&
		typeof value.title === "string" &&
		typeof value.originalRequest === "string" &&
		(value.phase === "initial" || value.phase === "refinement") &&
		typeof value.refinementAttempted === "boolean" &&
		typeof value.initialFallback === "boolean" &&
		(value.ownershipReleased === undefined ||
			typeof value.ownershipReleased === "boolean")
	);
}

function isCustomStateEntry(
	entry: TitleLogEntry | undefined,
): entry is { type: "custom"; customType: string; data: AutoTitleState } {
	return (
		entry?.type === "custom" &&
		"customType" in entry &&
		entry.customType === AUTO_TITLE_STATE_ENTRY_TYPE &&
		"data" in entry &&
		isAutoTitleState(entry.data)
	);
}

function isSessionInfoEntry(
	entry: TitleLogEntry | undefined,
): entry is { type: "session_info"; name?: string } {
	return entry?.type === "session_info";
}

function reconstructAutoTitleState(
	entries: readonly TitleLogEntry[],
): AutoTitleState | undefined {
	let state: AutoTitleState | undefined;
	for (const entry of entries) {
		if (isCustomStateEntry(entry)) {
			state = { ...entry.data };
		} else if (
			isSessionInfoEntry(entry) &&
			state &&
			entry.name !== state.title
		) {
			// Also recover explicit choices recorded before ownership markers existed
			// or made by another process while this runtime was not observing events.
			state.ownershipReleased = true;
		}
	}
	return state;
}

// Names are session-wide, unlike title-generation state on the active branch.
function ownershipReleased(entries: readonly TitleLogEntry[]): boolean {
	let automaticTitle: string | undefined;
	for (const [index, entry] of entries.entries()) {
		if (isCustomStateEntry(entry)) {
			if (entry.data.ownershipReleased) return true;
			automaticTitle = entry.data.title;
		} else if (
			isSessionInfoEntry(entry) &&
			automaticTitle &&
			entry.name !== automaticTitle
		) {
			const next = entries[index + 1];
			// An automatic rename is immediately paired with its persisted title state.
			if (
				!(
					isCustomStateEntry(next) &&
					next.data.title === entry.name &&
					!next.data.ownershipReleased
				)
			) {
				return true;
			}
		}
	}
	return false;
}

export function createTitleOwnershipState(options: TitleOwnershipStateOptions) {
	let active = true;
	let sessionEpoch = 0;
	let initialEligible = true;
	let firstRawRequest: string | undefined;
	let recentRawRequests: string[] = [];
	let autoTitleState: AutoTitleState | undefined;
	let ownsTitle = false;
	let manualOverride = false;
	let activeLease: symbol | undefined;
	let requestController: AbortController | undefined;
	let applyingTitle: string | undefined;

	const currentSessionName = (): string | undefined =>
		normalizeName(options.getSessionName());

	const readTitleInfo = (
		sessionLog: TitleSessionLog,
	): AuthoritativeTitleInfo => {
		const memoryEntries = sessionLog.getEntries();
		const disk = sessionLog.readDiskSnapshot?.();
		const name = disk ? normalizeName(disk.name) : currentSessionName();
		return {
			name,
			released:
				ownershipReleased(memoryEntries) ||
				(disk ? ownershipReleased(disk.entries) : false),
		};
	};

	const abortRequest = () => {
		requestController?.abort();
		requestController = undefined;
	};

	const isLeaseCurrent = (lease: symbol, epoch: number): boolean =>
		active && sessionEpoch === epoch && activeLease === lease;

	const canCommitInitial = (
		lease: symbol,
		epoch: number,
		sessionLog: TitleSessionLog,
	): boolean => {
		if (!isLeaseCurrent(lease, epoch) || manualOverride || autoTitleState) {
			return false;
		}
		const info = readTitleInfo(sessionLog);
		return !info.name && !info.released;
	};

	const canCommitRefinement = (
		currentTitle: string,
		sessionLog: TitleSessionLog,
		lease?: { lease: symbol; epoch: number },
	): boolean => {
		if (lease && !isLeaseCurrent(lease.lease, lease.epoch)) {
			return false;
		}
		if (
			!active ||
			!ownsTitle ||
			manualOverride ||
			autoTitleState?.title !== currentTitle
		) {
			return false;
		}
		const info = readTitleInfo(sessionLog);
		return info.name === currentTitle && !info.released;
	};

	const commitAutomaticTitle = (nextState: AutoTitleState) => {
		autoTitleState = nextState;
		ownsTitle = true;
		manualOverride = false;
		if (nextState.phase === "initial") initialEligible = false;
		applyingTitle = nextState.title;
		try {
			options.setSessionName(nextState.title);
			options.appendState(AUTO_TITLE_STATE_ENTRY_TYPE, nextState);
		} finally {
			applyingTitle = undefined;
		}
	};

	const withController = async <T>(
		lease: symbol,
		epoch: number,
		parentSignal: AbortSignal | undefined,
		run: (signal: AbortSignal) => Promise<T>,
	): Promise<T> => {
		const controller = new AbortController();
		if (
			!isLeaseCurrent(lease, epoch) ||
			manualOverride ||
			parentSignal?.aborted
		) {
			controller.abort();
			return run(controller.signal);
		}
		const abortFromParent = () => controller.abort();
		parentSignal?.addEventListener("abort", abortFromParent, { once: true });
		requestController = controller;
		const timeout = setTimeout(() => controller.abort(), options.timeoutMs);
		try {
			return await run(controller.signal);
		} finally {
			clearTimeout(timeout);
			parentSignal?.removeEventListener("abort", abortFromParent);
			if (requestController === controller) requestController = undefined;
		}
	};

	return {
		restore({
			sessionLog,
			hasExistingRequests,
			allowExistingRequests = false,
			activate = false,
		}: RestoreBranchOptions) {
			if (activate) active = true;
			abortRequest();
			sessionEpoch += 1;
			firstRawRequest = undefined;
			recentRawRequests = [];
			activeLease = undefined;
			const branchState = reconstructAutoTitleState(sessionLog.getBranch());
			const titleInfo = readTitleInfo(sessionLog);
			autoTitleState = branchState;
			ownsTitle = Boolean(
				autoTitleState &&
					!titleInfo.released &&
					!autoTitleState.ownershipReleased &&
					titleInfo.name === autoTitleState.title,
			);
			manualOverride = Boolean(
				titleInfo.released ||
					autoTitleState?.ownershipReleased ||
					(autoTitleState && titleInfo.name !== autoTitleState.title) ||
					(!autoTitleState && titleInfo.name),
			);
			initialEligible =
				!autoTitleState &&
				!manualOverride &&
				(allowExistingRequests || !hasExistingRequests);
		},

		recordInput(request: string) {
			firstRawRequest ??= request;
			recentRawRequests = [...recentRawRequests, request].slice(
				-options.maxRecentRawRequests,
			);
		},

		shouldRunInitial(): boolean {
			return (
				active &&
				initialEligible &&
				!activeLease &&
				!manualOverride &&
				!autoTitleState
			);
		},

		async runInitial<TPrepared>({
			sessionLog,
			parentSignal,
			prepare,
			generate,
		}: RunInitialOptions<TPrepared>): Promise<boolean> {
			if (
				!active ||
				activeLease ||
				!initialEligible ||
				manualOverride ||
				autoTitleState ||
				currentSessionName()
			) {
				return false;
			}
			const lease = Symbol("initial-title-lease");
			const epoch = sessionEpoch;
			activeLease = lease;
			try {
				const prepared = await prepare({
					firstRequest: (fallback) => firstRawRequest ?? fallback,
				});
				if (
					prepared === undefined ||
					!canCommitInitial(lease, epoch, sessionLog)
				) {
					return false;
				}
				const nextState = await withController(
					lease,
					epoch,
					parentSignal,
					(signal) => generate(prepared, signal),
				);
				if (!nextState || !canCommitInitial(lease, epoch, sessionLog)) {
					return false;
				}
				commitAutomaticTitle(nextState);
				return true;
			} finally {
				if (activeLease === lease) activeLease = undefined;
			}
		},

		refinementCandidate(): AutoTitleState | undefined {
			if (!active || manualOverride || !autoTitleState || !ownsTitle) {
				return undefined;
			}
			return autoTitleState;
		},

		async runRefinement<TPrepared>({
			candidate,
			sessionLog,
			parentSignal,
			prepare,
			generate,
		}: RunRefinementOptions<TPrepared>): Promise<boolean> {
			const currentTitle = candidate.title;
			if (
				activeLease ||
				parentSignal?.aborted ||
				autoTitleState?.refinementAttempted ||
				!canCommitRefinement(currentTitle, sessionLog)
			) {
				return false;
			}
			const lease = Symbol("refinement-title-lease");
			const epoch = sessionEpoch;
			activeLease = lease;
			try {
				const prepared = await prepare();
				if (
					prepared === undefined ||
					parentSignal?.aborted ||
					!autoTitleState ||
					autoTitleState.refinementAttempted ||
					!canCommitRefinement(currentTitle, sessionLog, { lease, epoch })
				) {
					return false;
				}
				const consumedState: AutoTitleState = {
					...autoTitleState,
					refinementAttempted: true,
				};
				autoTitleState = consumedState;
				options.appendState(AUTO_TITLE_STATE_ENTRY_TYPE, consumedState);

				const refinedTitle = await withController(
					lease,
					epoch,
					parentSignal,
					(signal) => generate(prepared, recentRawRequests, signal),
				);
				if (
					!refinedTitle ||
					refinedTitle === currentTitle ||
					!canCommitRefinement(currentTitle, sessionLog, { lease, epoch })
				) {
					return false;
				}
				commitAutomaticTitle({
					...consumedState,
					title: refinedTitle,
					phase: "refinement",
				});
				return true;
			} finally {
				if (activeLease === lease) activeLease = undefined;
			}
		},

		handleSessionInfoChanged(name: string | undefined) {
			if (applyingTitle !== undefined && applyingTitle === name) return;
			if (autoTitleState && name !== autoTitleState.title) {
				ownsTitle = false;
				manualOverride = true;
				abortRequest();
				if (!autoTitleState.ownershipReleased) {
					const releasedState: AutoTitleState = {
						...autoTitleState,
						ownershipReleased: true,
					};
					autoTitleState = releasedState;
					options.appendState(AUTO_TITLE_STATE_ENTRY_TYPE, releasedState);
				}
				return;
			}
			if (!autoTitleState && name?.trim()) {
				manualOverride = true;
				abortRequest();
			}
		},

		shutdown() {
			active = false;
			sessionEpoch += 1;
			abortRequest();
			activeLease = undefined;
		},
	};
}
