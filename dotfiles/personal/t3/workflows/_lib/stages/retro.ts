import {
  getDotfilesRepoPolicy,
  getRetroRepos,
  resolveLiveCheckoutPath,
  RETRO_THRESHOLDS,
  WORKFLOW_LABELS,
} from "../config.ts";
import { runCommand } from "../exec.ts";
import { createIssue, listOpenIssues, listRecentClosedIssues } from "../github.ts";
import { buildRetroBrief } from "../prompts.ts";
import {
  DismissedFindingSchema,
  dismissedPrefix,
  findingFingerprint,
  isDismissedActive,
  isRetroDue,
  loadUnreviewedRunNotes,
  retroWatermarkKey,
  RetroWatermarkSchema,
  RunNoteSchema,
  sliceRetroBatch,
} from "../run-notes.ts";
import { runAgentWithFallback, WORKFLOW_RESUME_AFTER, type WorkflowRegistry } from "./shared.ts";

/** Merged workflow and skill commits the live checkout does not have yet, or null if the lookup fails. */
function listUndeployedCommits() {
  return Effect.gen(function* () {
    // `-C` rather than `cwd`, so a missing checkout is a failed exit and not a failed step.
    const git = (...args: string[]) =>
      runCommand("git", ["-C", resolveLiveCheckoutPath(), ...args], { allowFailure: true });
    const fetched = yield* git("fetch", "-q", "origin");
    if (fetched.exitCode !== 0) return null;
    const log = yield* git(
      "log",
      "HEAD..origin/main",
      "--format=%h %cI %s",
      "--",
      "dotfiles/personal/t3/workflows",
      "dotfiles/personal/agents/skills",
    );
    if (log.exitCode !== 0) return null;
    return log.stdout.split("\n").filter(Boolean);
  });
}

export function registerRetroWorkflow(registry: WorkflowRegistry) {
  const { workflow, step, title, tags, daily, skip, store, start, Tick } = T3;

  const RetroFindingSchema = Schema.Struct({
    destination: Schema.Literals(["project_issue", "dotfiles_improvement"]),
    title: Schema.String,
    body: Schema.String,
    evidenceRunIds: Schema.Array(Schema.String),
  });

  const RetroOutputSchema = Schema.Struct({
    summary: Schema.String,
    findings: Schema.Array(RetroFindingSchema),
  });

  const DueSnapshotSchema = Schema.Struct({
    due: Schema.Boolean,
    notes: Schema.Array(RunNoteSchema()),
    lastRunNoteKey: Schema.String,
    openRetroTitles: Schema.Array(Schema.String),
    dismissedTitles: Schema.Array(Schema.String),
    hasMoreDue: Schema.Boolean,
    // Optional so a journaled snapshot from before the lookup still decodes.
    undeployedCommits: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
  });

  return workflow(
    "retro",
    {
      version: 1,
      payload: Tick,
      triggers: [daily("08:41")],
      resumeAfter: WORKFLOW_RESUME_AFTER,
      concurrency: 1,
      asks: {
        retro: "Retro improvement for dotfiles",
      },
    },
    Effect.fn(function* (tick) {
      yield* title(`Retro check ${tick.scheduledAt.slice(0, 10)}`);
      yield* tags(["retro"]);

      const retroRepos = getRetroRepos();
      const dotfilesPolicy = getDotfilesRepoPolicy();
      const processed: Array<{ readonly repo: string; readonly routed: number }> = [];
      let needsCatchupKey: string | null = null;

      for (const policy of retroRepos) {
        const snapshot = yield* step(
          `check-due-${policy.id}`,
          { returns: DueSnapshotSchema },
          Effect.gen(function* () {
            const { notes, watermark } = yield* loadUnreviewedRunNotes(policy.id);
            const nowMs = Date.now();
            const due = isRetroDue(
              notes.map((n) => n.value),
              watermark?.lastRetroAt ?? null,
              nowMs,
            );
            if (!due) {
              return {
                due: false,
                notes: [],
                lastRunNoteKey: watermark?.lastRunNoteKey ?? "",
                openRetroTitles: [],
                dismissedTitles: [],
                hasMoreDue: false,
              };
            }

            const { batch, remaining } = sliceRetroBatch(
              notes,
              RETRO_THRESHOLDS.maxBatchCompletedPrs,
            );
            const hasMoreDue = isRetroDue(
              remaining.map((n) => n.value),
              new Date(nowMs).toISOString(),
              nowMs,
            );

            const openProjectRetro = yield* listOpenIssues(policy.repo, WORKFLOW_LABELS.retro, 50);
            const openDotfilesRetro = yield* listOpenIssues(
              dotfilesPolicy.repo,
              WORKFLOW_LABELS.retro,
              50,
            );
            const closedProjectRetro = yield* listRecentClosedIssues(
              policy.repo,
              WORKFLOW_LABELS.retro,
              50,
            );
            const closedDotfilesRetro = yield* listRecentClosedIssues(
              dotfilesPolicy.repo,
              WORKFLOW_LABELS.retro,
              50,
            );
            const dismissedRows = yield* store.entries(dismissedPrefix(), DismissedFindingSchema());
            const activeDismissed = [
              ...dismissedRows
                .filter((row) => isDismissedActive(row.value.dismissedAt, nowMs))
                .map((row) => row.value.title),
              ...[...closedProjectRetro, ...closedDotfilesRetro]
                .filter((i) => isDismissedActive(i.updatedAt, nowMs))
                .map((i) => i.title),
            ];

            return {
              due: true,
              notes: batch.map((n) => n.value),
              lastRunNoteKey: batch[batch.length - 1]?.key ?? watermark?.lastRunNoteKey ?? "",
              openRetroTitles: [
                ...openProjectRetro.map((i) => i.title),
                ...openDotfilesRetro.map((i) => i.title),
              ],
              dismissedTitles: activeDismissed,
              hasMoreDue,
              // In this step: a new one would break the replay of in-flight runs.
              undeployedCommits: yield* listUndeployedCommits(),
            };
          }),
        );

        if (!snapshot.due || snapshot.notes.length === 0) {
          continue;
        }

        const retroAttempt = yield* runAgentWithFallback({
          name: `retro-agent-${policy.id}`,
          tier: "strong",
          seed: `${policy.repo}:retro:${tick.scheduledAt.slice(0, 10)}`,
          project: policy.projectPath,
          brief: buildRetroBrief(
            policy,
            snapshot.notes,
            snapshot.openRetroTitles,
            snapshot.dismissedTitles,
            snapshot.undeployedCommits,
          ),
          returns: RetroOutputSchema,
          workspace: {
            type: "worktree",
            baseRef: `origin/${policy.defaultBranch}`,
            startFromOrigin: true,
          },
          interactionMode: "default",
          runtimeMode: "full-access",
          title: `Retro ${policy.id} (${snapshot.notes.length} run notes)`,
          timeout: "30 minutes",
        });

        if (retroAttempt.outcome === "failed") {
          continue;
        }

        const validRunIds = new Set(snapshot.notes.map((n) => n.runId));
        const suppressedTitleSet = new Set(
          [...snapshot.openRetroTitles, ...snapshot.dismissedTitles].map((t) =>
            findingFingerprint(t),
          ),
        );

        // Deterministic contract enforcement: cap at 5 findings, require concrete evidence, deduplicate.
        const vetted = retroAttempt.value.findings
          .filter((f) => f.evidenceRunIds.some((id) => validRunIds.has(id)))
          .filter((f) => !suppressedTitleSet.has(findingFingerprint(f.title)))
          .slice(0, RETRO_THRESHOLDS.maxFindings);

        let routedCount = 0;

        for (let i = 0; i < vetted.length; i++) {
          const finding = vetted[i];
          const evidenceFooter = `\n\n---\nSource repo: \`${policy.repo}\`\nEvidence runs: ${finding.evidenceRunIds.map((id) => `\`${id}\``).join(", ")}`;

          if (finding.destination === "project_issue") {
            yield* step(
              `file-project-issue-${policy.id}-${i}`,
              { returns: Schema.Void },
              Effect.gen(function* () {
                yield* createIssue(policy.repo, {
                  title: finding.title,
                  body: `${finding.body}${evidenceFooter}`,
                  labels: [WORKFLOW_LABELS.retro, WORKFLOW_LABELS.needsTriage],
                });
              }),
            );
            routedCount++;
            continue;
          }

          // `dotfiles_improvement`: file a `needs-triage` retro issue on soodoh/dotfiles and start
          // triage, never implement directly. Triage checks the finding's premise (every file or
          // runtime artifact it relies on must exist in dotfiles) and its size before any PR work;
          // this run starts it without waiting for the dispatcher. A resulting PR touches
          // Elevated-Review Paths (`extraElevatedPaths` in config.ts) that the reviewer must
          // risk-assess, and the deterministic hard floor (CODEOWNERS, privileged CI) always asks a human.
          const createdDotfilesIssue = yield* step(
            `file-dotfiles-issue-${policy.id}-${i}`,
            { returns: Schema.Struct({ number: Schema.Number, url: Schema.String }) },
            createIssue(dotfilesPolicy.repo, {
              title: finding.title,
              body: `${finding.body}${evidenceFooter}`,
              labels: [WORKFLOW_LABELS.retro, WORKFLOW_LABELS.needsTriage],
            }),
          );
          routedCount++;

          if (registry.triage) {
            const triageWorkflow = registry.triage;
            yield* step(
              `start-dotfiles-triage-${policy.id}-${i}`,
              { returns: Schema.Void },
              Effect.gen(function* () {
                yield* start(
                  triageWorkflow,
                  {
                    repo: dotfilesPolicy.repo,
                    issueNumber: createdDotfilesIssue.number,
                    reason: `retro-from-${policy.id}`,
                  },
                  {
                    key: `triage/${dotfilesPolicy.repo}#${createdDotfilesIssue.number}/retro`,
                    subject: createdDotfilesIssue.url,
                  },
                );
              }),
            );
          }
        }

        // Advance watermark atomically only after routing completes.
        yield* step(
          `advance-watermark-${policy.id}`,
          { returns: Schema.Void },
          store.entry(retroWatermarkKey(policy.id), RetroWatermarkSchema()).set({
            lastRetroAt: new Date().toISOString(),
            lastRunNoteKey: snapshot.lastRunNoteKey,
          }),
        );

        processed.push({ repo: policy.repo, routed: routedCount });
        if (snapshot.hasMoreDue) {
          needsCatchupKey = `${policy.id}/${snapshot.lastRunNoteKey}`;
        }
      }

      if (processed.length === 0) {
        return yield* skip("no repo due for retro");
      }

      // If a high-volume burst (e.g. 30 PRs in a day) left another full >=10-PR batch
      // after advancing the watermark, immediately chain the next sequential batch.
      if (needsCatchupKey && registry.retro) {
        const retroWorkflow = registry.retro;
        const catchupKey = needsCatchupKey;
        yield* step(
          "chain-catchup-retro",
          { returns: Schema.Void },
          Effect.gen(function* () {
            yield* start(
              retroWorkflow,
              { scheduledAt: new Date().toISOString() },
              { key: `retro/catchup/${catchupKey}` },
            );
          }),
        );
      }

      return { processed };
    }),
  );
}
