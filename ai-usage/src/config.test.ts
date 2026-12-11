import { describe, expect, test } from "bun:test";
import { parseConfig } from "./config";

describe("weekly budget settings", () => {
	test("a complete budget is read; an incomplete one warns instead of guessing", () => {
		const valid = parseConfig(`
providers = ["antigravity"]
[antigravity.weekly_budget]
usd_per_week = 100
week_starts = "Tuesday"
time_zone = "America/Los_Angeles"
`);
		expect(valid.settings.antigravity?.weeklyBudget).toEqual({
			usd: 100,
			weekStartsOn: 2,
			timeZone: "America/Los_Angeles",
		});
		expect(valid.warnings).toEqual([]);
		for (const section of [
			'usd_per_week = 100\nweek_starts = "tuesday"\ntime_zone = "Pacific"',
			'usd_per_week = 0\nweek_starts = "tuesday"\ntime_zone = "UTC"',
			'usd_per_week = 100\nweek_starts = "tues"\ntime_zone = "UTC"',
		]) {
			const config = parseConfig(
				`providers = ["antigravity"]\n[antigravity.weekly_budget]\n${section}`,
			);
			expect(config.settings.antigravity?.weeklyBudget).toBeUndefined();
			expect(config.warnings).toHaveLength(1);
		}
	});
});
