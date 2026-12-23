import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		// Leave CPU for other checks on hosted runners, and for other agents on a shared host.
		maxWorkers: process.env.CI
			? 2
			: Math.max(1, Math.min(availableParallelism() - 1, 6)),
		coverage: {
			exclude: [
				"**/*.test.*",
				"**/*.spec.*",
				"**/test-support/**",
				"**/dist/**",
				"**/node_modules/**",
				"**/.pi-lens/**",
				"coverage/**",
				"packages/statusline/index.ts",
			],
			include: ["packages/**/*.{ts,tsx}"],
			provider: "v8",
			reporter: ["text", "lcov"],
			reportsDirectory: "coverage",
			thresholds: {
				branches: 50,
				functions: 68,
				lines: 68,
				statements: 66,
			},
		},
		exclude: ["**/node_modules/**", "**/dist/**"],
		include: ["packages/**/*.{test,spec}.{ts,js}"],
	},
});
