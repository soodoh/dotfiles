import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export type SpeedMode = "fast" | "ultrafast";
export type SpeedReader = (
	provider: string,
	modelId: string,
) => SpeedMode | undefined;

export const FAST_READER_EVENT = "dotfiles:cliproxyapi-fast-reader";
export const FAST_READER_REQUEST_EVENT =
	"dotfiles:cliproxyapi-fast-reader-request";
export const FAST_CHANGED_EVENT = "dotfiles:cliproxyapi-fast-changed";

type SpeedEventBus = Pick<ExtensionAPI["events"], "on" | "emit">;

/** Publish a live speed reader and replay it for consumers that connect later. */
export function publishSpeedReader(
	events: SpeedEventBus,
	reader: SpeedReader,
): () => void {
	const unsubscribe = events.on(FAST_READER_REQUEST_EVENT, () => {
		events.emit(FAST_READER_EVENT, reader);
	});
	events.emit(FAST_READER_EVENT, reader);
	return unsubscribe;
}

/** Request the active speed reader without requiring a fixed extension load order. */
export function requestSpeedReader(events: SpeedEventBus): void {
	events.emit(FAST_READER_REQUEST_EVENT, undefined);
}

/** Subscribe to live speed reader updates regardless of load order or reload. */
export function subscribeSpeedReader(
	events: SpeedEventBus,
	handlers: {
		onReader: (reader: SpeedReader | undefined) => void;
		onChange: () => void;
	},
): () => void {
	const offReader = events.on(FAST_READER_EVENT, (value) => {
		handlers.onReader(
			typeof value === "function" ? (value as SpeedReader) : undefined,
		);
	});
	const offChanged = events.on(FAST_CHANGED_EVENT, handlers.onChange);
	requestSpeedReader(events);
	return () => {
		offReader();
		offChanged();
	};
}
