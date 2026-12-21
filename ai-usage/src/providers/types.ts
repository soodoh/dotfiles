import type { Cliproxy, CliproxyCredential } from "../cliproxy";
import { ManagementAuthError } from "../cliproxy";
import type { ProviderSettings } from "../config";
import { AuthError, describeError, type FetchLike } from "../http";
import type {
	AccountData,
	ProviderData,
	ProviderId,
	ProviderResult,
	ProviderState,
} from "../types";

export type Env = Record<string, string | undefined>;

export type CommandResult = {
	exitCode: number;
	stdout: string;
	stderr: string;
};

export type RunCommand = (
	cmd: string[],
	options: { env: Env; cwd?: string; timeoutMs?: number },
) => Promise<CommandResult>;

export type ProviderContext = {
	now: number;
	env: Env;
	settings: ProviderSettings;
	/** True when the provider is listed in `providers` or configured explicitly. */
	configured: boolean;
	fetch: FetchLike;
	runCommand: RunCommand;
	/** Shared by every provider in one refresh; undefined when not configured. */
	cliproxy?: Cliproxy;
	previous?: ProviderState;
	force: boolean;
	/** The workstation's IANA time zone, which local logs are written in. */
	timeZone?: string;
};

export type Availability =
	| { ready: true; fingerprint?: string }
	| { ready: false; reason: string; fix: string };

export type ResetOutcome = { ok: boolean; message: string };

export type Provider = {
	id: ProviderId;
	name: string;
	icon: string;
	/** Where its accounts and their sign-ins live. */
	source: "cliproxyapi" | "api-key" | "local";
	availability(ctx: ProviderContext): Availability;
	fetch(ctx: ProviderContext): Promise<ProviderResult>;
	reset?(
		ctx: ProviderContext,
		account: string,
		id: string,
	): Promise<ResetOutcome>;
	/** Hosts a harness may point at to bill through this provider. */
	baseUrls?(settings: ProviderSettings): string[];
};

export function cliproxyAvailability(ctx: ProviderContext): Availability {
	return ctx.cliproxy
		? { ready: true, fingerprint: ctx.cliproxy.fingerprint }
		: {
				ready: false,
				reason: "CLIProxyAPI not configured",
				fix: "Set CLIPROXYAPI_BASE_URL and CLIPROXYAPI_MANAGEMENT_KEY in mise",
			};
}

export function cliproxy(ctx: ProviderContext): Cliproxy {
	if (!ctx.cliproxy) throw new Error("CLIProxyAPI not configured");
	return ctx.cliproxy;
}

/** CLIProxyAPI credentials of one upstream type (including disabled), in a stable order. */
export async function credentialsOf(
	ctx: ProviderContext,
	types: string[],
): Promise<CliproxyCredential[]> {
	return (await cliproxy(ctx).credentials())
		.filter((item) => types.includes(item.provider))
		.sort(
			(a, b) =>
				(a.label ?? "").localeCompare(b.label ?? "") ||
				a.authIndex.localeCompare(b.authIndex),
		);
}

export type AccountRef = {
	id: string;
	label?: string;
	disabled?: boolean;
	signIn?: boolean;
	unavailable?: boolean;
};

/**
 * Read every account. A failing account keeps its last observation and
 * reports why; the provider fails as a whole only when no account could be
 * read, so its backoff and stale marking apply.
 */
export async function readAccounts<T extends AccountRef>(
	ctx: ProviderContext,
	refs: T[],
	read: (ref: T, previous?: AccountData) => Promise<ProviderData>,
): Promise<ProviderResult> {
	const previous = new Map(
		(ctx.previous?.data?.accounts ?? []).map((account) => [
			account.id,
			account,
		]),
	);
	const errors: unknown[] = [];
	const accounts = await Promise.all(
		refs.map(async (ref): Promise<AccountData> => {
			const last = previous.get(ref.id);
			const flags = {
				...(ref.disabled ? { disabled: true as const } : {}),
				...(ref.unavailable ? { unavailable: true as const } : {}),
			};
			const kept: AccountData = {
				...(last ?? { windows: [] }),
				id: ref.id,
				account: last?.account ?? ref.label,
			};
			delete kept.disabled;
			delete kept.unavailable;
			delete kept.problem;
			delete kept.signIn;
			if (ref.signIn) return { ...kept, ...flags, signIn: true };
			try {
				const data = await read(ref, last);
				return {
					...data,
					...flags,
					id: ref.id,
					account: data.account ?? ref.label,
					observedAt: ctx.now,
				};
			} catch (error) {
				if (error instanceof ManagementAuthError) throw error;
				if (error instanceof AuthError)
					return { ...kept, ...flags, signIn: true };
				errors.push(error);
				return { ...kept, ...flags, problem: describeError(error) };
			}
		}),
	);
	if (errors.length > 0 && errors.length === refs.length) throw errors[0];
	return { accounts };
}
