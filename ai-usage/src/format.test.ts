import { describe, expect, test } from "bun:test";
import { Formatter } from "./format";
import { NOW } from "./test-support";

const f = new Formatter(NOW, "UTC");
const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

describe("countdown", () => {
	test("under a week shows days and hours; a week or more shows days", () => {
		expect(f.countdown(NOW + 4 * day + 20 * hour + 30 * minute)).toBe("4d21h");
		expect(f.countdown(NOW + 3 * day)).toBe("3d");
		expect(f.countdown(NOW + 20 * day + hour)).toBe("21d");
		// Rounding up never shows 24h or 7d0h.
		expect(f.countdown(NOW + 2 * day + 23 * hour + minute)).toBe("3d");
		expect(f.countdown(NOW + 6 * day + 23 * hour + minute)).toBe("7d");
		expect(f.countdown(NOW + 23 * hour + minute)).toBe("1d");
		expect(f.countdown(NOW + 5 * hour)).toBe("5h");
		expect(f.countdown(NOW + 30 * minute)).toBe("30m");
	});
});
