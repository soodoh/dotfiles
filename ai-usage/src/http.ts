export type FetchLike = (
	input: string | URL,
	init?: RequestInit,
) => Promise<Response>;

/** The provider rejected the credential: stop calling it until the user signs in again. */
export class AuthError extends Error {
	constructor(readonly reason: string) {
		super(reason);
		this.name = "AuthError";
	}
}

export class RateLimitError extends Error {
	constructor(readonly retryAfterMs?: number) {
		super("Rate limited");
		this.name = "RateLimitError";
	}
}

export class HttpError extends Error {
	constructor(
		readonly status: number,
		message = `HTTP ${status}`,
	) {
		super(message);
		this.name = "HttpError";
	}
}

const REQUEST_TIMEOUT_MS = 10_000;
const TRANSIENT_STATUSES = new Set([500, 502, 503, 504]);

export function retryAfterMs(
	response: Pick<Response, "headers">,
	now = Date.now(),
): number | undefined {
	const value = response.headers.get("retry-after")?.trim();
	if (!value) return undefined;
	const seconds = Number(value);
	if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
	const date = Date.parse(value);
	return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

/**
 * One bounded retry for network failures and transient 5xx; never for 4xx/429.
 * Pass `retry: false` for requests that consume a single-use input (OAuth
 * codes, rotating refresh tokens): a timed-out first attempt may already have
 * spent it.
 */
export async function send(
	fetchImpl: FetchLike,
	url: string,
	init: RequestInit = {},
	options: { timeoutMs?: number; retry?: boolean } = {},
): Promise<Response> {
	const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
	const attempts = options.retry === false ? 1 : 2;
	for (let attempt = 0; ; attempt++) {
		const last = attempt + 1 >= attempts;
		try {
			const response = await fetchImpl(url, {
				...init,
				signal: AbortSignal.timeout(timeoutMs),
			});
			if (!last && TRANSIENT_STATUSES.has(response.status)) {
				await response.body?.cancel().catch(() => undefined);
				await Bun.sleep(250);
				continue;
			}
			return response;
		} catch (error) {
			if (last) throw error;
			await Bun.sleep(250);
		}
	}
}

/** Map non-success statuses to the refresh loop's error taxonomy. */
export async function expectJson(
	response: Response,
	options: { authStatuses?: number[]; authReason?: string } = {},
): Promise<unknown> {
	if (response.ok) {
		try {
			return await response.json();
		} catch {
			throw new HttpError(response.status, "Invalid JSON response");
		}
	}
	await response.body?.cancel().catch(() => undefined);
	if ((options.authStatuses ?? [401]).includes(response.status)) {
		throw new AuthError(options.authReason ?? "Sign-in expired");
	}
	if (response.status === 429) {
		throw new RateLimitError(retryAfterMs(response));
	}
	throw new HttpError(response.status);
}

/** Bounded, credential-free description for state/popovers. */
export function describeError(error: unknown): string {
	if (error instanceof HttpError) return error.message;
	if (error instanceof Error) {
		if (error.name === "TimeoutError") return "Request timed out";
		if (error.name === "AbortError") return "Request aborted";
		return error.message.replace(/\s+/g, " ").slice(0, 120);
	}
	return "Lookup failed";
}
