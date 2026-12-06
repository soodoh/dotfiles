export function formatPercent(value: unknown, decimals = 0): string {
	if (typeof value !== "number" || !Number.isFinite(value)) return "?";
	return `${decimals === 0 ? Math.round(value) : value.toFixed(decimals)}%`;
}

function formatTokens(n: number): string {
	if (n < 1000) return n.toString();
	if (n < 10000) return `${(n / 1000).toFixed(1)}k`;
	if (n < 1000000) return `${Math.round(n / 1000)}k`;
	if (n < 10000000) return `${(n / 1000000).toFixed(1)}M`;
	return `${Math.round(n / 1000000)}M`;
}

export function formatContextUsage(percent: unknown, window: unknown): string {
	const used = formatPercent(percent, 1);
	return typeof window === "number" && Number.isFinite(window) && window > 0
		? `${used}/${formatTokens(window)}`
		: used;
}
