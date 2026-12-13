import {
  getDotfilesRepoPolicy,
  getEnabledRepos,
  RETRO_THRESHOLDS,
  WORKFLOW_LABELS,
} from "../config.ts";
import { createIssue, listOpenIssues } from "../github.ts";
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
} from "../run-notes.ts";
import { runAgentWithFallback, type WorkflowRegistry } from "./shared.ts";

export function registerRetroWorkflow(registry: WorkflowRegistry) {
  const { workflow, step, ask, title, tags, daily, store, start, Tick } = T3;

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
  });

  return workflow(
    "aw-retro",
    {
      version: 1,
      payload: Tick,
      triggers: [daily("08:41")],
      concurrency: 1,
      asks: {
        retro: "Retro improvement for dotfiles",
      },
    },
    Effect.fn(function* (tick) {
      yield* title(`Retro check ${tick.scheduledAt.slice(0, 10)}`);
      yield* tags(["retro"]);

      const enabledRepos = getEnabledRepos();
      const dotfilesPolicy = getDotfilesRepoPolicy();
      const processed: Array<{ readonly repo: string; readonly routed: number }> = [];

      for (const policy of enabledRepos) {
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
              };
            }

            const openProjectRetro = yield* listOpenIssues(policy.repo, WORKFLOW_LABELS.retro, 50);
            const openDotfilesRetro = yield* listOpenIssues(
              dotfilesPolicy.repo,
              WORKFLOW_LABELS.retro,
              50,
            );
            const dismissedRows = yield* store.entries(dismissedPrefix(), DismissedFindingSchema());
            const activeDismissed = dismissedRows
              .filter((row) => isDismissedActive(row.value.dismissedAt, nowMs))
              .map((row) => row.value.title);

            return {
              due: true,
              notes: notes.map((n) => n.value),
              lastRunNoteKey: notes[notes.length - 1]?.key ?? watermark?.lastRunNoteKey ?? "",
              openRetroTitles: [
                ...openProjectRetro.map((i) => i.title),
                ...openDotfilesRetro.map((i) => i.title),
              ],
              dismissedTitles: activeDismissed,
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
        const openTitleSet = new Set(snapshot.openRetroTitles.map((t) => findingFingerprint(t)));

        // Deterministic contract enforcement: cap at 5 findings, require concrete evidence, deduplicate.
        const vetted = retroAttempt.value.findings
          .filter((f) => f.evidenceRunIds.some((id) => validRunIds.has(id)))
          .filter((f) => !openTitleSet.has(findingFingerprint(f.title)))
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

          // `dotfiles_improvement`: ask operator in Needs You before opening a dotfiles PR or issue.
          const decision = yield* ask(`retro-dotfiles-${policy.id}-${i}`, {
            kind: "retro",
            title: `[${policy.id} retro -> dotfiles] ${finding.title}`,
            choices: [
              {
                value: "pr",
                description: "Create a soodoh/dotfiles issue & start an implement PR (manual merge)",
              },
              {
                value: "issue",
                description: "File a retro issue on soodoh/dotfiles for later",
              },
              {
                value: "dismiss",
                description: `Dismiss for ${RETRO_THRESHOLDS.dismissCooldownDays} days`,
              },
            ],
            data: { body: finding.body, evidenceRunIds: finding.evidenceRunIds },
            timeout: "7 days",
          });

          if (Option.isNone(decision)) continue;

          if (decision.value.choice === "dismiss") {
            yield* step(
              `dismiss-retro-${policy.id}-${i}`,
              { returns: Schema.Void },
              store
                .entry(`${dismissedPrefix()}${findingFingerprint(finding.title)}`, DismissedFindingSchema())
                .set({
                  fingerprint: findingFingerprint(finding.title),
                  title: finding.title,
                  dismissedAt: new Date().toISOString(),
                }),
            );
            continue;
          }

          const createdDotfilesIssue = yield* step(
            `file-dotfiles-issue-${policy.id}-${i}`,
            { returns: Schema.Struct({ number: Schema.Number, url: Schema.String }) },
            createIssue(dotfilesPolicy.repo, {
              title: finding.title,
              body: `${finding.body}${evidenceFooter}`,
              labels:
                decision.value.choice === "pr"
                  ? [WORKFLOW_LABELS.retro, WORKFLOW_LABELS.readyForAgent]
                  : [WORKFLOW_LABELS.retro],
            }),
          );
          routedCount++;

          if (decision.value.choice === "pr" && registry.implement) {
            const implWorkflow = registry.implement;
            yield* step(
              `start-dotfiles-pr-${policy.id}-${i}`,
              { returns: Schema.Void },
              Effect.gen(function* () {
                yield* start(
                  implWorkflow,
                  {
                    repo: dotfilesPolicy.repo,
                    issueNumber: createdDotfilesIssue.number,
                    reason: `retro-from-${policy.id}`,
                  },
                  {
                    key: `implement/${dotfilesPolicy.repo}#${createdDotfilesIssue.number}/retro`,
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
      }

      return { processed };
    }),
  );
}
