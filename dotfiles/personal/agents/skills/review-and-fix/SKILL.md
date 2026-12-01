---
name: review-and-fix
description: Review a Git diff range with cross-family subagents, fix and locally commit verified blocking findings, and verify fix deltas cleanly.
disable-model-invocation: true
compatibility: Requires Git, Pi with pi-subagents, and the review_loop_models tool.
---

# Review and fix

`/skill:review-and-fix origin/main...HEAD`

The parent owns coverage, finding dispositions, validation, and operator decisions. Invocation authorizes minimal in-scope fixes and their local commits on the requested branch in a trusted checkout.

The workflow has two phases:
- **Phase 1 (Discovery & Triage — once):** Fan out fresh read-only reviewers across the full net diff (`original base → initial tip`), verify candidates against a strict blocking-only rubric, and lock the accepted worklist. If no blocking findings exist, stop cleanly.
- **Phase 2 (Fix & Delta Verification — bounded circuit breaker):** Batch minimal fixes and verify each fix delta (`pre-fix tip → current target`) plus direct callers/blast radius until all accepted findings are verified resolved with no regressions. Allow up to 2 fix/verify cycles per batch, with a hard ceiling of 3 Phase 2 verification passes per run (including any staged gate). If unresolved blockers remain at the breaker, stop and escalate to the operator to reconsider the approach.

Use one writer at a time. Never amend, push, modify PRs, merge, or rewrite history.

## Pin the range

1. Require an explicit `A..B` or `A...B` with both endpoints. Resolve each endpoint to a commit (`git rev-parse --verify --end-of-options "${ref}^{commit}"`, each ref as one argument). For `A..B`, pin `A` as baseline. For `A...B`, pin the unique `git merge-base --all "$left" "$right"` result. Ask for a corrected range if resolution fails or there is no unique merge base. Keep the original baseline throughout.
2. Record the repository root, attached target branch, baseline SHA, and expected tip (initially `B`). Require the target branch at the expected tip, no Git operation in progress, and an empty `git status --porcelain=v1 --untracked-files=all --ignore-submodules=none` before Phase 1 and every subsequent review or write handoff except an inspected [staged candidate](#gate-high-impact-fixes) or recovery handoff. Use [recovery](#recover-the-affected-step) for a mismatched or dirty checkout. Check the net diff with `git diff --quiet --no-ext-diff --no-textconv --ignore-submodules=none "$base" "$tip" --`: status 0 means nothing to review, 1 means continue, and any other status requires diagnosis. After a fix that makes the cumulative diff empty, still verify the fix delta if Phase 2 budget permits.
3. Follow [Pinned review inputs](review-inputs.md) to freeze trusted guidance (including repo `REVIEW.md` when present at the trusted revision), select a neutral launch directory, and supply Git-object evidence to read-only children. Resolve trusted `pi-subagents` launch guidance. If a required capability is absent, report it; never silently substitute another executor.
4. Write a short intent brief: intended behavior, its source (operator request, requirement, test, or documented contract), and contracts that must remain unchanged. Assign consequential contracts explicitly to a review lane and record newly discovered ones in the coverage ledger. Distinguish inferred intent from known requirements and mark unknowns. Give the relevant brief to each reviewer and the writer. If competing interpretations would lead to different fixes, ask the operator before changing that behavior; continue independent work where safe.

## Select and launch children

- Call `review_loop_models` before each launch or parallel wave. It filters the live registry using Pi's effective `enabledModels` and session scope, reading recorded Copilot premium usage and the highest recorded relevant window among enabled CLIProxyAPI Codex accounts without refreshing the cache. Stale or expired values count; missing values do not block; recorded usage at or above 95% excludes that provider. Google Vertex has no quota gate. This is a preflight, not a reservation. Use only returned eligible models that meet project/provider restrictions.
- Select models dynamically by **role × complexity**, using family/tier policies rather than hardcoded IDs:
  - **True cross-family pairing:** Pair distinct model families (e.g., OpenAI + Claude, or Gemini when a family is quota-excluded), never two providers serving the same family. Make the Phase 2 delta verifier a different family from the Phase 2 writer.
  - **Phase 1 — Precision reviewer (OpenAI family):** Workhorse tier at `medium` for routine diffs; frontier or workhorse tier at `high` for complex or high-risk diffs.
  - **Phase 1 — Recall / multi-file reviewer (Claude family):** Mid/Sonnet tier at `low` (or `medium` if logic is subtle) for routine diffs; top/Opus tier at `medium` for complex multi-file logic.
  - **Phase 1 — Concise / large-context reviewer (Gemini family):** Capable/pro tier at `high` (Gemini benefits from `high` while staying concise).
  - **Phase 1 — Conditional security lane:** Strongest eligible reviewer at `high`.
  - **Phase 1 — Targeted skeptic:** Cross-family from the reviewer that raised the finding; high-precision model at `medium` (or Claude mid-tier at `low`/`medium`).
  - **Phase 2 — Writer (`worker`):** Capable coding model at `medium` for routine fixes; strongest coding model at `high` for hard fixes or shared-contract changes.
  - **Phase 2 — Delta verifier:** Cross-family from the writer; high-precision model at `medium` (or Claude mid-tier at `low`/`medium`) for routine deltas; frontier model at `medium`/`high` for complex deltas. Use 2 cross-family verifiers only for gated high-impact fixes.
  - **Guardrails:** Avoid `xhigh`/`max` for review and verification passes (it lowers precision and increases speculative noise). Avoid small/low-precision tiers (e.g., Haiku/mini/Luna-class models) as review or verification gates unless no stronger model is eligible. Respect explicit operator role preferences, supported thinking levels, and configured limits. Pin exact `provider/id:level` and record the effective model and effort from each run when available.
- Launch native async workflows: one fenced `js workflow` block with `subagent({ workflow: true, async: true, cwd, args, worktree: false, options: { context: "fresh", agentScope: "user" } })`, where `cwd` is the neutral launch directory. Use awaited `runs.run` or `runs.all` with stable, distinct keys and the [pinned launch boundary](review-inputs.md#pin-the-rules-once). Give each child the repo identity, exact refs, pinned inputs, authority, completion criteria, and output shape. Return per-child results and run IDs. Native completion wakes the parent; do not poll. If only the reply block is missing and nothing launched, retry with the same boundary and `options.script: source`, omitting `workflow`.

## Review rubric (blocking-only)

Give every reviewer this exact classification bar (plus pinned repo `REVIEW.md` and path guidance, which take precedence over general heuristics):

- **Blocking (eligible for automatic fix):** Concrete correctness bugs, security vulnerabilities, data loss, race/concurrency bugs, broken contracts or regressions, severe performance cliffs, or violations of explicit must-enforce repo rules **introduced or made reachable by this diff range**. Group repeated instances of the same bug class into one finding listing all affected locations.
- **Advisory (informational only; never auto-fixed):** Refactors, SOLID/abstraction ideas, naming, helper extraction, minor diff hygiene, or speculative edge cases. Cap at 3 concise bullets; omit if none.
- **Out of scope (do not report):** Pre-existing defects on untouched paths and mechanical checks (formatting, lint, type errors) already enforced by repository tooling.
- **Evidence bar:** Verify every behavioral claim against pinned source, callers, and tests—never infer from symbol names. Every blocking finding must include exact `file:line`, verified evidence, a concrete triggering scenario and broken outcome, severity, and the smallest in-scope fix. Drop speculative *"consider…"*, *"might want to…"*, or *"could theoretically…"* claims from Blocking.
- **Clean pass is expected:** Explicitly instruct reviewers that reporting `No blocking findings` is the preferred outcome when no verified blocker exists.

## Phase 1: Discovery and triage

1. **Size the fan-out to the diff (cap at 4 parallel reviewers total, including any conditional security lane):**
   - **Tiny / low-risk diffs** (`< ~40` changed lines, single low-risk concern such as docs, copy, or simple config): Launch **1 cross-family reviewer** (different family from the current session/author when eligible).
   - **Standard diffs** (up to ~500 changed lines, single concern): Launch **2 cross-family generalist reviewers in parallel** on the full cumulative diff (`original base → initial tip`). Both check correctness, contracts/regressions, boundary conditions, concurrency, and obvious security flaws under the blocking-only rubric.
   - **Conditional security lane:** Add **1 focused security reviewer** *only* when the diff touches a security-sensitive surface (authN/authZ, tenancy, secrets/crypto, untrusted input/parsing, SQL/shell/deserialization, CI/workflows, trust boundaries, billing, or destructive deletion). Do not duplicate it across families.
   - **Large or mixed diffs** (`> ~500` changed lines or multiple distinct concerns): Map changed files into **2–3 vertical behavior/risk lanes** and explicitly list shared contracts crossing lanes. Give high-risk lanes (auth, data loss, shared contracts, complex core logic) 2 cross-family reviewers—or 1 lane reviewer plus a cross-family integration/contracts lane covering the full patch and shared contracts; give routine lanes 1 reviewer, alternating families. Give every lane access to the full patch for reference plus [pinned source](review-inputs.md#serve-evidence-by-git-object) for its assigned files and callers. Page through truncated reads or split unread scope rather than dropping it.
   - Do not add a separate "code quality" or SOLID refactoring lane.
2. **Collect coverage and findings:** Require every reviewer to return target SHA, complete or partial coverage of assigned behavior and contracts, Blocking findings (or explicit `No blocking findings`), at most 3 Advisory notes, and validation limits/gaps. Gaps name the missing scope and evidence needed; an unrun check is a gap only if required for a material assessment. Recheck the checkout, preserve usable sibling results, and clarify once or run a narrower repair pass for accessible evidence.
3. **Deduplicate, verify, and lock the worklist:**
   - Maintain a findings ledger with stable IDs based on cause and behavior, not line numbers. Record disposition, evidence, and target tree.
   - **Drop or demote immediately:** Reject findings lacking verified `file:line` evidence or a concrete failure path, pre-existing defects, and style/refactor suggestions (keep at most 3 useful advisory notes for the final summary; never assign them to a writer).
   - **Consensus fast-path vs. targeted skeptic:** Findings flagged independently by 2 cross-family reviewers with verified evidence proceed straight to the 4 triage checks. For a single-reviewer finding that is subtle, disputed, or requires a non-trivial fix, spawn **1 cross-family skeptic** tasked with trying to disprove the claim from pinned source/callers before any code edits.
   - **Four triage checks required before accepting a fix:**
     1. **Reachability:** What concrete condition reaches the problem at the current tip?
     2. **Violation:** What contract or explicit repo rule does it violate?
     3. **Attribution:** What change in this range introduced it or made it reachable?
     4. **Proportionality:** Can this be fixed minimally within the PR's stated intent without introducing new abstractions, indirection, or speculative fallbacks? If a real bug requires a broader architectural change, stop and ask the operator (or defer) rather than expanding PR scope.
   - Unverified findings stay open with the evidence needed to resolve them; they are never writer tasks. If no accepted blocking work remains, apply [stopping criteria](#decide-when-to-stop).

## Phase 2: Fix and delta verification

1. **Batch narrow fixes:** Default to a single batch of independently verified blocking findings when they can be safely validated together. Launch a fresh `worker` with the accepted IDs and evidence, minimal scope, expected branch/tip, and validation plan. Mark a batch for the [pre-commit gate](#gate-high-impact-fixes) if it fixes a high-impact issue (e.g., data loss or an authorization boundary) or changes a shared contract; split out independently eligible narrow fixes only when gating would otherwise block them. The writer rechecks checkout state and confirms each finding's premise before editing. If hands-on inspection shows an accepted finding is false, already handled, or disproportionate to fix minimally—or if a product/behavior decision is needed—the writer pauses before editing that item and reports the disproving evidence via `contact_supervisor` (`need_decision`) so the parent can decline, defer, or ask the operator instead of forcing a workaround. If the channel is unavailable, return the evidence and preserve partial work.
2. **Validate before committing:** Choose a focused check exercising the violated contract. When practical, require the same check to fail for the expected reason on the **pre-fix tip** and pass on the candidate (use an isolated checkout for the pre-fix run if needed). For declarative changes, prefer an independent schema or invariant check when it gives stronger evidence than a new test. If a before/after check is impractical, record why and what source evidence distinguishes the fix from the bug. Never weaken assertions or substitute a check that never exercised the failure.
3. **Diff-hygiene check & stage:** The writer stages only approved changes, inspects the staged diff with `--ignore-submodules=none`, verifies minimal scope (no unrelated cleanup, speculative guards, or extra abstractions), and requires no unstaged/untracked changes or dirty submodules. Pin the candidate with `git write-tree`, run the planned validation, then recheck the index tree and checkout. If the batch needs the gate (including risk discovered while fixing), return without committing: branch, pre-fix tip, tested tree SHA, addressed IDs, staged files, and check commands and results. Otherwise proceed to [commit and verify](#commit-and-verify).
4. **Delta verification (cross-family from the writer):**
   - Review `pre-fix tip → current target` plus direct callers/blast radius against the accepted IDs and focused check results.
   - Pass a concise list of **already-triaged / declined** cause IDs so the verifier does not re-raise rejected items unless new fix code invalidates the decline reason.
   - Verify that every accepted finding is resolved and that the fix delta introduced no regressions. Expand back to broader cumulative discovery *only* if the fix altered a shared contract or invalidated Phase 1 coverage.
   - Use **1 cross-family verifier** for routine deltas; use **2 cross-family verifiers** for gated high-impact fixes when eligible.
   - If verification finds an unresolved accepted item or a regression introduced by the fix, triage it through the same 4 checks and run at most one additional fix/verify cycle for that batch (within the hard ceiling of 3 Phase 2 verification passes per run).

## Gate high-impact fixes

1. The parent inspects the staged scope and confirms the writer has stopped, the branch and tip are unchanged, no Git operation is in progress, the staged tree matches the tested SHA, and there are no unstaged or untracked changes or dirty submodules. Repeat these checks before accepting the gate result or handing the candidate to a writer. A mismatch goes to [recovery](#recover-the-affected-step), not commit.
2. Spend a Phase 2 verification cycle on independent read-only delta verification (plus any invalidated shared-contract scope) against the staged tree. Prefer 2 cross-family verifiers when eligible. Supply [pinned source artifacts](review-inputs.md#serve-evidence-by-git-object); reviewers do not run Git. Require the exact tree SHA and evidence that the accepted fixes resolve the findings, introduce no observed blocking regressions, and leave no material gap in that assessment.
3. If the gate cannot pass within the Phase 2 circuit breaker, leave the candidate uncommitted and report its staged state, validation, and blocker. A changed candidate needs fresh validation and verification before commitment. If the gate passes, resume the eligible writer or appoint a replacement for a commit-only handoff pinned to the approved tree. Reuse gate coverage only for the exact tree assessed.

## Commit and verify

1. Before committing, the writer rechecks passing checks, index tree, status, branch, and tip. If gated, the index tree must match the independently reviewed SHA. Commit a nonempty change using normal hooks and project conventions. Return the commit SHA, tested tree SHA, addressed IDs, files, and check commands and results, or the exact blocker and checkout state.
2. The parent checks that the resulting tip is on the expected branch, the commit's only parent is the expected pre-write tip, the diff contains only approved fixes/tests, and the checkout is clean. For a bounded fix-forward recovery, verify each new commit's parent and permitted scope in order. Compare `git rev-parse --verify "${commit}^{tree}"` to the tested tree. If they differ (e.g., an in-scope hook edit), rerun affected checks on the actual clean committed tree and re-verify the changed tree if gated within remaining Phase 2 budget. If the committed tree lacks required evidence, report the commit as unverified and stop without advancing the expected tip.
3. Once verified, record the fix and advance the expected tip. Reuse gate verification only for scopes completed on the exact committed tree. Run Phase 2 delta verification on the committed tree if not already verified at the gate and Phase 2 budget permits.

## Decide when to stop

1. **Clean stop:** Require completed Phase 1 cumulative coverage, completed Phase 2 delta verification for every committed fix on the exact final tree (plus re-verified shared-contract scope if any fix altered a shared contract), and zero unresolved blocking findings or material coverage gaps.
2. **Circuit breaker / partial stop:** If the Phase 2 circuit breaker (2 cycles per batch / 3 Phase 2 verification passes total), an explicit budget, or missing evidence prevents finishing verification or resolving remaining blockers, stop and report what was verified, what was not independently reviewed, and the exact blocker so the operator can decide the next step. In a partial review, qualify any clean result as **in the assessed scope**.
3. Never repeat a completed review of an unchanged tree. Confirmed coverage and passing checks are evidence, not merge approval.

## Recover the affected step

- **Dirty checkout or moved tip:** Inspect status, refs, and ownership. Keep others' changes untouched. Continue pinned review or validation in an isolated clean checkout when safe; this does not authorize moving the target branch or integrating from the isolated checkout while the target is blocked. Resume known run-owned partial writes only after inspecting the staged/unstaged diff against accepted IDs. Ask before including or removing unrelated changes, using a different target tip, or proceeding with external state that could affect the result. Never silently switch branches, stash, reset, or bypass a Git operation in progress.
- **Failed checks, hooks, or Git verification:** Diagnose the failure; fix an in-scope defect and rerun affected checks. Compare with the pinned baseline where needed to distinguish a regression from an existing failure. Retry a plausible transient failure once; never waive required checks or bypass hooks. If an in-scope defect is already committed, fix forward with a verified local commit on the expected tip, not a rewrite. Ask before expanding scope, changing intended behavior, or waiving a requirement. Treat unexplained ancestry/content as external until verified.
- **Launch or runtime failure:** Stop the failed attempt, report the exact error and run/checkout state, and ensure no competing writer is active. Verify a clean checkout or capture and inspect the partial diff before another attempt. Correct a recoverable setup error or retry a transient failure once through the same Pi protocol. On a model/provider-specific failure, refresh the **eligible candidate list only** (no usage refresh) and explicitly launch the next eligible model that fits; never silently retry the same failed model indefinitely, bypass a permission boundary, or switch executors. Keep valid completed lanes and retry only missing work. Resume an existing writer only if its resolved model is still eligible for the retry; a replacement writer needs the inspected checkpoint and the same edit boundary.
- **Bound recovery per step:** Keep failure signatures and attempted candidates. Give each transient signature one retry and each model one fallback attempt (plus its transient retry if justified). Allow up to two corrective attempts for in-scope validation failures in a cycle; an unchanged failure with no new evidence ends recovery sooner. Recovery, clarification, skeptic checks, and repairing incomplete coverage at the same target do not count against the Phase 2 circuit breaker. Escalate only decisions or access that need the operator; otherwise stop when no safe, in-scope path remains. Preserve and report any partial work or unverified commit.

## Final summary

- **Fixed:** Net fixes, short verified commit SHAs, and checks that passed. Say if no fixes were committed and verified.
- **Stopped:** Phase 1 fan-out and Phase 2 verification count plus stop reason (clean stop vs. circuit breaker / missing evidence). If the final commit was validated but its fix delta on the exact final tree was not independently verified, say **Final commit validated; not independently re-reviewed.**
- **Advisory (max 3, informational):** Omit if none.
- **Manual follow-up:** Unresolved or deferred blocking findings, architectural/disproportionate items needing operator direction, coverage gaps (with what closes each), and any uncommitted work or unverified commit SHA with its specific blocker. Never infer merge approval from the breaker or missing coverage.
