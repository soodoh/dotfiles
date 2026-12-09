import { FooterComponent } from "@earendil-works/pi-coding-agent";

/**
 * The CLIProxyAPI provider publishes its live `/fast` and `/ultrafast` state
 * only through the patch it installs on Pi's built-in footer, which this
 * statusline replaces. Its controllers answer for one model, honoring the
 * session's selection and the catalog's service tiers.
 */
const CLIPROXYAPI_FAST_PATCH = Symbol.for(
	"@router-for-me/pi-cliproxyapi-provider/fast-footer-patch",
);

type SpeedModel = { id: string; provider: string };
type SpeedController = {
	getServiceTierFor?: (model: SpeedModel) => unknown;
};

function controllers(): Iterable<SpeedController> {
	const patch = (
		FooterComponent.prototype as unknown as Record<symbol, unknown>
	)[CLIPROXYAPI_FAST_PATCH] as { controllers?: unknown } | undefined;
	return patch?.controllers instanceof Set ? patch.controllers : [];
}

/** Bolts for the tier requests to `model` use: 1 for Fast, 2 for Ultra Fast. */
export function speedBolts(
	model: { id?: string; provider?: string } | undefined,
): number {
	if (!model?.id || !model.provider) return 0;
	const target = { id: model.id, provider: model.provider };
	try {
		for (const controller of controllers()) {
			const tier = controller.getServiceTierFor?.(target);
			if (tier === "ultrafast") return 2;
			if (tier === "priority") return 1;
		}
	} catch {
		// A changed provider must not break the footer; show no bolts.
	}
	return 0;
}
