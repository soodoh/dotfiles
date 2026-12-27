/** Presentation helpers shared by every snapshot renderer. Time is always explicit. */
export class Formatter {
	constructor(
		readonly now: number,
		readonly timeZone?: string,
	) {}

	private part(ms: number, options: Intl.DateTimeFormatOptions): string {
		return new Intl.DateTimeFormat("en-US", {
			timeZone: this.timeZone,
			hourCycle: "h23",
			...options,
		}).format(ms);
	}

	private day(ms: number): string {
		return this.part(ms, { year: "numeric", month: "2-digit", day: "2-digit" });
	}

	time(ms: number): string {
		return this.part(ms, { hour: "2-digit", minute: "2-digit" });
	}

	date(ms: number): string {
		return `${this.part(ms, { month: "short", day: "2-digit" })}, ${this.time(ms)}`;
	}

	/** Today's times omit the date. */
	clock(ms: number): string {
		return this.day(ms) === this.day(this.now) ? this.time(ms) : this.date(ms);
	}

	/** Rounded up; under a week, days carry their leftover hours (`4d21h`). */
	countdown(ms: number): string {
		const minutes = Math.max(0, Math.ceil((ms - this.now) / 60_000));
		if (minutes < 60) return `${minutes}m`;
		const hours = Math.ceil(minutes / 60);
		if (hours < 24) return `${hours}h`;
		const days = Math.floor(hours / 24);
		if (days >= 7) return `${Math.ceil(minutes / 1440)}d`;
		return hours % 24 ? `${days}d${hours % 24}h` : `${days}d`;
	}

	resetDate(ms: number): string {
		return `${this.date(ms)} · ${this.countdown(ms)}`;
	}

	ago(ms: number): string {
		const minutes = Math.max(0, Math.floor((this.now - ms) / 60_000));
		if (minutes === 0) return "just now";
		if (minutes < 60) return `${minutes}m ago`;
		if (minutes < 1440) return `${Math.floor(minutes / 60)}h ago`;
		return `${Math.floor(minutes / 1440)}d ago`;
	}
}

export function money(usd: number): string {
	const sign = usd < 0 ? "-" : "";
	return `${sign}$${Math.abs(usd).toLocaleString("en-US", {
		minimumFractionDigits: 2,
		maximumFractionDigits: 2,
	})}`;
}

export function quantity(value: number): string {
	return value.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

export type Level = "ok" | "warn" | "error" | "dim";

/** Warning above 70% used and error above 90%; the statuslines' context thresholds match. */
export function levelForUsed(used: number): Level {
	if (used > 90) return "error";
	if (used > 70) return "warn";
	return "ok";
}
