export type AutoTitleState = {
	title: string;
	originalRequest: string;
	phase: "initial" | "refinement";
	refinementAttempted: boolean;
	initialFallback: boolean;
	/** Explicit user ownership survives reload, even if the old title is restored. */
	ownershipReleased?: boolean;
};

export type AuthoritativeTitleInfo = {
	name: string | undefined;
	released: boolean;
};

export type TitleOwnershipStateOptions = {
	maxRecentRawRequests: number;
	timeoutMs: number;
	persistState: (nextState: AutoTitleState) => void;
	persistTitle: (nextState: AutoTitleState) => void;
};

export type RestoreBranchOptions = {
	branchState: AutoTitleState | undefined;
	titleInfo: AuthoritativeTitleInfo;
	hasExistingRequests: boolean;
	allowExistingRequests?: boolean;
	activate?: boolean;
};

export type RunInitialOptions<TPrepared> = {
	currentSessionName: string | undefined;
	readTitleInfo: () => AuthoritativeTitleInfo;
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
	readTitleInfo: () => AuthoritativeTitleInfo;
	parentSignal: AbortSignal | undefined;
	prepare: () => Promise<TPrepared | undefined>;
	generate: (
		prepared: TPrepared,
		recentRequests: readonly string[],
		signal: AbortSignal,
	) => Promise<string | undefined>;
};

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

	const abortRequest = () => {
		requestController?.abort();
		requestController = undefined;
	};

	const isLeaseCurrent = (lease: symbol, epoch: number): boolean =>
		active && sessionEpoch === epoch && activeLease === lease;

	const canCommitInitial = (
		lease: symbol,
		epoch: number,
		readTitleInfo: () => AuthoritativeTitleInfo,
	): boolean => {
		if (!isLeaseCurrent(lease, epoch) || manualOverride || autoTitleState) {
			return false;
		}
		const info = readTitleInfo();
		return !info.name && !info.released;
	};

	const canCommitRefinement = (
		currentTitle: string,
		readTitleInfo: () => AuthoritativeTitleInfo,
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
		const info = readTitleInfo();
		return info.name === currentTitle && !info.released;
	};

	const commitAutomaticTitle = (nextState: AutoTitleState) => {
		autoTitleState = nextState;
		ownsTitle = true;
		manualOverride = false;
		if (nextState.phase === "initial") initialEligible = false;
		applyingTitle = nextState.title;
		try {
			options.persistTitle(nextState);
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
			branchState,
			titleInfo,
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
			currentSessionName,
			readTitleInfo,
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
				currentSessionName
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
					!canCommitInitial(lease, epoch, readTitleInfo)
				) {
					return false;
				}
				const nextState = await withController(
					lease,
					epoch,
					parentSignal,
					(signal) => generate(prepared, signal),
				);
				if (!nextState || !canCommitInitial(lease, epoch, readTitleInfo)) {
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
			readTitleInfo,
			parentSignal,
			prepare,
			generate,
		}: RunRefinementOptions<TPrepared>): Promise<boolean> {
			const currentTitle = candidate.title;
			if (
				activeLease ||
				parentSignal?.aborted ||
				autoTitleState?.refinementAttempted ||
				!canCommitRefinement(currentTitle, readTitleInfo)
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
					!canCommitRefinement(currentTitle, readTitleInfo, { lease, epoch })
				) {
					return false;
				}
				const consumedState: AutoTitleState = {
					...autoTitleState,
					refinementAttempted: true,
				};
				autoTitleState = consumedState;
				options.persistState(consumedState);

				const refinedTitle = await withController(
					lease,
					epoch,
					parentSignal,
					(signal) => generate(prepared, recentRawRequests, signal),
				);
				if (
					!refinedTitle ||
					refinedTitle === currentTitle ||
					!canCommitRefinement(currentTitle, readTitleInfo, { lease, epoch })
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
					options.persistState(releasedState);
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
