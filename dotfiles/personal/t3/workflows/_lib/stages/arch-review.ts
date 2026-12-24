import {
  evaluateArchReviewDue,
  filterExistingRepoFiles,
  hasActiveRepoWork,
  hasHighFileOverlap,
  isArchDismissedActive,
  loadArchReviewWatermark,
  parseProductGitDiff,
  saveArchReviewWatermark,
} from "../arch-review-state.ts";
import { ARCH_REVIEW_THRESHOLDS, getArchReviewRepos, WORKFLOW_LABELS } from "../config.ts";
import {
  addSubIssueAndBlockers,
  createIssue,
  editIssueLabels,
  findTicketWithSameTitle,
  getOriginBranchHeadSha,
  listOpenIssues,
  listOpenIssuesByLabelViaRest,
  listRecentClosedIssues,
  readGitLogNumstatAndAdded,
} from "../github.ts";
import { extractPlannedFiles, formatPlannedFiles } from "../planned-files.ts";
import { buildArchScanBrief, buildArchSpecBrief } from "../prompts.ts";
import { findingFingerprint } from "../run-notes.ts";
import { createStartCheck } from "../start-check.ts";
import { runAgentWithFallback, WORKFLOW_RESUME_AFTER, type WorkflowRegistry } from "./shared.ts";

export function registerArchReviewWorkflow(registry: WorkflowRegistry) {
  const { workflow, step, title, tags, daily, skip, start, runs, Tick } = T3;

  const ArchScanCandidateSchema = Schema.Struct({
    draftId: Schema.String,
    title: Schema.String,
    strength: Schema.Literals(["strong", "worth_exploring", "speculative"]),
    files: Schema.Array(Schema.String),
    problem: Schema.String,
    proposedDeepening: Schema.String,
    adrConflict: Schema.optional(Schema.String),
    blockedBy: Schema.Array(Schema.String),
  });

  const ArchScanOutputSchema = Schema.Struct({
    summary: Schema.String,
    candidates: Schema.Array(ArchScanCandidateSchema),
  });

  const ArchSpecOutputSchema = Schema.Struct({
    shouldFile: Schema.Boolean,
    title: Schema.String,
    route: Schema.Literals(["implement", "spec", "human"]),
    hasAdrConflict: Schema.Boolean,
    touchesOneWayDoor: Schema.Boolean,
    isAmbiguous: Schema.Boolean,
    affectedFiles: Schema.Array(Schema.String),
    body: Schema.String,
    summary: Schema.String,
  });

  const DueSnapshotSchema = Schema.Struct({
    due: Schema.Boolean,
    reason: Schema.String,
    fromSha: Schema.String,
    headSha: Schema.String,
    diff: Schema.Struct({
      changedFiles: Schema.Array(Schema.String),
      addedFiles: Schema.Array(Schema.String),
      changedLines: Schema.Number,
      productCommitCount: Schema.Number,
      topHotspots: Schema.Array(
        Schema.Struct({
          file: Schema.String,
          linesChanged: Schema.Number,
          added: Schema.Boolean,
        }),
      ),
      recentSubjects: Schema.Array(Schema.String),
    }),
    completedSpecs: Schema.Array(
      Schema.Struct({
        number: Schema.Number,
        title: Schema.String,
        completedAt: Schema.String,
      }),
    ),
    suppressedIssues: Schema.Array(
      Schema.Struct({
        title: Schema.String,
        files: Schema.Array(Schema.String),
      }),
    ),
  });

  const emptyDiff = {
    changedFiles: [],
    addedFiles: [],
    changedLines: 0,
    productCommitCount: 0,
    topHotspots: [],
    recentSubjects: [],
  };

  return workflow(
    "arch-review",
    {
      version: 1,
      payload: Tick,
      triggers: [daily("09:11")],
      resumeAfter: WORKFLOW_RESUME_AFTER,
      concurrency: 1,
    },
    Effect.fn(function* (tick) {
      yield* title(`Arch review check ${tick.scheduledAt.slice(0, 10)}`);
      yield* tags(["arch-review"]);

      const repos = getArchReviewRepos();
      const processed: Array<{
        readonly repo: string;
        readonly filed: number;
        readonly autonomous: number;
        readonly escalated: number;
      }> = [];

      for (const policy of repos) {
        const snapshot = yield* step(
          `check-due-${policy.id}`,
          { returns: DueSnapshotSchema },
          Effect.gen(function* () {
            const headSha = yield* getOriginBranchHeadSha(policy.projectPath, policy.defaultBranch);
            if (!headSha) {
              return {
                due: false,
                reason: "could not resolve origin default branch HEAD",
                fromSha: "",
                headSha: "",
                diff: emptyDiff,
                completedSpecs: [],
                suppressedIssues: [],
              };
            }

            const watermark = yield* loadArchReviewWatermark(policy.id);
            if (!watermark) {
              // Seed initial baseline without blasting existing history on day 1.
              yield* saveArchReviewWatermark(policy.id, {
                lastReviewedAt: new Date().toISOString(),
                lastReviewedSha: headSha,
                completedSpecs: [],
                excludedShas: [],
              });
              return {
                due: false,
                reason: "seeded initial arch-review watermark",
                fromSha: headSha,
                headSha,
                diff: emptyDiff,
                completedSpecs: [],
                suppressedIssues: [],
              };
            }

            const activeWork = yield* hasActiveRepoWork(policy.repo, registry);
            const openArchIssues = yield* listOpenIssues(policy.repo, WORKFLOW_LABELS.archReview, 30);
            const gitLog = yield* readGitLogNumstatAndAdded(
              policy.projectPath,
              watermark.lastReviewedSha,
              headSha,
            );
            if (!gitLog.ok) {
              yield* saveArchReviewWatermark(policy.id, {
                lastReviewedAt: new Date().toISOString(),
                lastReviewedSha: headSha,
                completedSpecs: [],
                excludedShas: [],
              });
              return {
                due: false,
                reason: "re-anchored watermark after non-ancestor git history",
                fromSha: headSha,
                headSha,
                diff: emptyDiff,
                completedSpecs: [],
                suppressedIssues: [],
              };
            }

            const diff = parseProductGitDiff(gitLog.numstat, gitLog.added, watermark.excludedShas);
            const decision = evaluateArchReviewDue({
              diff,
              completedSpecCount: watermark.completedSpecs.length,
              openArchIssueCount: openArchIssues.length,
              hasActiveWork: activeWork,
            });
            if (!decision.due) {
              return {
                due: false,
                reason: decision.reason,
                fromSha: watermark.lastReviewedSha,
                headSha,
                diff,
                completedSpecs: watermark.completedSpecs,
                suppressedIssues: [],
              };
            }

            const nowMs = Date.now();
            const closedArchIssues = yield* listRecentClosedIssues(
              policy.repo,
              WORKFLOW_LABELS.archReview,
              50,
            );
            const suppressedIssues = [
              ...openArchIssues,
              ...closedArchIssues.filter((i) => isArchDismissedActive(i.updatedAt, nowMs)),
            ].map((i) => ({
              title: i.title,
              files: extractPlannedFiles(i.body),
            }));

            return {
              due: true,
              reason: decision.reason,
              fromSha: watermark.lastReviewedSha,
              headSha,
              diff,
              completedSpecs: watermark.completedSpecs,
              suppressedIssues,
            };
          }),
        );

        if (!snapshot.due) {
          continue;
        }

        // Pass 1: Scan hot spots read-only and select up to 3 Strong deepening candidates.
        const scanAttempt = yield* runAgentWithFallback({
          // Later step names count the specs that succeeded, so a replayed failure must stay a failure.
          retryInterrupted: false,
          name: `arch-scan-${policy.id}`,
          tier: "strong",
          seed: `${policy.repo}:arch-scan:${snapshot.headSha.slice(0, 12)}`,
          project: policy.projectPath,
          brief: buildArchScanBrief(policy, {
            triggerReason: snapshot.reason,
            fromSha: snapshot.fromSha,
            toSha: snapshot.headSha,
            diff: snapshot.diff,
            completedSpecs: snapshot.completedSpecs,
            suppressedIssues: snapshot.suppressedIssues,
          }),
          returns: ArchScanOutputSchema,
          workspace: {
            type: "worktree",
            baseRef: `origin/${policy.defaultBranch}`,
            startFromOrigin: true,
          },
          interactionMode: "default",
          runtimeMode: "full-access",
          title: `Arch scan ${policy.id} (${snapshot.diff.changedFiles.length} files)`,
          timeout: "30 minutes",
        });

        if (scanAttempt.outcome === "failed") {
          continue;
        }

        const suppressedTitleSet = new Set(
          snapshot.suppressedIssues.map((i) => findingFingerprint(i.title)),
        );
        const suppressedFileSets = snapshot.suppressedIssues
          .map((i) => i.files)
          .filter((files) => files.length > 0);

        // Deterministic contract enforcement: Strong only, existing repo files, dedupe title + file overlap, cap at 3.
        const vettedCandidates: Array<{
          readonly draftId: string;
          readonly title: string;
          readonly files: ReadonlyArray<string>;
          readonly problem: string;
          readonly proposedDeepening: string;
          readonly adrConflict?: string;
          readonly blockedBy: ReadonlyArray<string>;
        }> = [];

        for (const candidate of scanAttempt.value.candidates) {
          if (vettedCandidates.length >= ARCH_REVIEW_THRESHOLDS.maxCandidates) break;
          if (candidate.strength !== "strong") continue;
          const existingFiles = filterExistingRepoFiles(policy.projectPath, candidate.files);
          if (existingFiles.length === 0) continue;
          const fp = findingFingerprint(candidate.title);
          if (suppressedTitleSet.has(fp)) continue;
          if (suppressedFileSets.some((files) => hasHighFileOverlap(existingFiles, files))) {
            continue;
          }
          suppressedTitleSet.add(fp);
          vettedCandidates.push({
            draftId: candidate.draftId || `A${vettedCandidates.length + 1}`,
            title: candidate.title,
            files: existingFiles,
            problem: candidate.problem,
            proposedDeepening: candidate.proposedDeepening,
            adrConflict: candidate.adrConflict,
            blockedBy: candidate.blockedBy,
          });
        }

        // Pass 2: Deep-research & fully spec each vetted candidate (Design It Twice + routing).
        const specced: Array<{
          readonly draftId: string;
          readonly title: string;
          readonly route: "implement" | "spec" | "human";
          readonly files: ReadonlyArray<string>;
          readonly blockedBy: ReadonlyArray<string>;
          readonly body: string;
          readonly isMultiPr: boolean;
        }> = [];
        let specFailures = 0;

        for (let i = 0; i < vettedCandidates.length; i++) {
          const candidate = vettedCandidates[i];
          const specAttempt = yield* runAgentWithFallback({
            // Later step names count the specs that succeeded, so a replayed failure must stay a failure.
            retryInterrupted: false,
            name: `arch-spec-${policy.id}-${i}`,
            tier: "strong",
            seed: `${policy.repo}:arch-spec:${snapshot.headSha.slice(0, 12)}:${candidate.draftId}`,
            project: policy.projectPath,
            brief: buildArchSpecBrief(policy, candidate),
            returns: ArchSpecOutputSchema,
            workspace: {
              type: "worktree",
              baseRef: `origin/${policy.defaultBranch}`,
              startFromOrigin: true,
            },
            interactionMode: "default",
            runtimeMode: "full-access",
            title: `Arch spec ${policy.id} ${candidate.draftId}: ${candidate.title}`,
            timeout: "30 minutes",
          });

          if (specAttempt.outcome === "failed") {
            specFailures++;
            continue;
          }

          const spec = specAttempt.value;
          if (!spec.shouldFile) {
            continue;
          }

          const verifiedAffected = filterExistingRepoFiles(policy.projectPath, spec.affectedFiles);
          const effectiveFiles = verifiedAffected.length > 0 ? verifiedAffected : candidate.files;

          // Deterministically enforce human escalation for ADR conflicts, one-way doors, or genuine ambiguity.
          const needsHuman =
            spec.route === "human" ||
            spec.hasAdrConflict ||
            spec.touchesOneWayDoor ||
            spec.isAmbiguous;
          const effectiveRoute: "implement" | "spec" | "human" = needsHuman ? "human" : spec.route;

          // Filing reuses an open issue by title, so two specs must never share one.
          const specTitle = spec.title.trim() || candidate.title;
          const title = findTicketWithSameTitle(specTitle, specced)
            ? `${specTitle} (${i + 1})`
            : specTitle;

          specced.push({
            draftId: candidate.draftId,
            title,
            route: effectiveRoute,
            files: effectiveFiles,
            blockedBy: candidate.blockedBy,
            body: spec.body,
            isMultiPr: spec.route === "spec",
          });
        }

        // If every Pass 2 spec call errored out due to transient failures, retry on the next trigger.
        if (vettedCandidates.length > 0 && specFailures === vettedCandidates.length) {
          continue;
        }

        const idMap = new Map<string, number>();
        const created: Array<{
          readonly draftId: string;
          readonly number: number;
          readonly url: string;
          readonly files: ReadonlyArray<string>;
          readonly route: "implement" | "spec" | "human";
          readonly unblocked: boolean;
        }> = [];

        for (let i = 0; i < specced.length; i++) {
          const item = specced[i];
          const createdIssue = yield* step(
            `create-arch-issue-${policy.id}-${i}`,
            { returns: Schema.Struct({ number: Schema.Number, url: Schema.String }) },
            Effect.gen(function* () {
              // A run interrupted before this step was journaled has already filed the issue.
              const openArchIssues = yield* listOpenIssuesByLabelViaRest(
                policy.repo,
                WORKFLOW_LABELS.archReview,
              );
              const filed = findTicketWithSameTitle(item.title, openArchIssues);
              if (filed) {
                return { number: filed.number, url: filed.url };
              }

              const baseLabels: string[] = [WORKFLOW_LABELS.archReview, WORKFLOW_LABELS.tierStrong];
              if (item.route === "spec" || (item.route === "human" && item.isMultiPr)) {
                baseLabels.push(WORKFLOW_LABELS.spec);
              }
              if (item.route === "human") {
                baseLabels.push(WORKFLOW_LABELS.readyForHuman);
              }

              const footer = [
                "",
                "---",
                `Source: \`arch-review\` (${snapshot.reason}, \`${snapshot.fromSha.slice(0, 12)}..${snapshot.headSha.slice(0, 12)}\`)`,
                item.route === "human"
                  ? "Escalated to `ready-for-human` due to an ADR conflict, one-way door, or genuine design ambiguity. Swap to `ready-for-agent` once resolved, or close as not planned (60-day suppression; add an ADR in `docs/adr/` for permanent decisions)."
                  : "Autonomously researched and specced by `arch-review`. Closing as not planned suppresses re-suggestion for 60 days (add an ADR in `docs/adr/` for permanent decisions).",
                formatPlannedFiles(item.files),
              ].join("\n");

              return yield* createIssue(policy.repo, {
                title: item.title,
                body: `${item.body.trim()}${footer}`,
                labels: baseLabels,
              });
            }),
          );
          idMap.set(item.draftId, createdIssue.number);

          // Only issues filed before this one are in `idMap`, so no cycle can form. Overlapping files
          // need no blocker: the start check holds the later ticket.
          const blockerNumbers = [...new Set(item.blockedBy.map((dep) => idMap.get(dep)))].filter(
            (n): n is number => typeof n === "number" && n > 0 && n !== createdIssue.number,
          );

          yield* step(
            `wire-arch-issue-${policy.id}-${i}`,
            { returns: Schema.Void },
            Effect.gen(function* () {
              if (blockerNumbers.length > 0) {
                yield* addSubIssueAndBlockers(policy.repo, 0, createdIssue.number, blockerNumbers);
              }

              // Attach `ready-for-agent` ONLY after blocking edges are wired so dispatcher never races.
              if (item.route === "implement" || item.route === "spec") {
                yield* editIssueLabels(policy.repo, createdIssue.number, {
                  add: [WORKFLOW_LABELS.readyForAgent],
                });
              }
            }),
          );

          created.push({
            draftId: item.draftId,
            number: createdIssue.number,
            url: createdIssue.url,
            files: item.files,
            route: item.route,
            unblocked: blockerNumbers.length === 0,
          });
        }

        // Immediately kick off newly created unblocked autonomous tickets/specs.
        yield* step(
          `queue-arch-issues-${policy.id}`,
          { returns: Schema.Void, retry: { times: 2, schedule: Schedule.exponential("2 seconds") } },
          Effect.gen(function* () {
            const isHeldByOverlap = createStartCheck(policy);
            for (const ticket of created) {
              if (!ticket.unblocked) continue;
              if (ticket.route === "implement" && registry.implement) {
                const activeImpl = yield* runs({
                  workflow: registry.implement,
                  keyPrefix: `implement/${policy.repo}#${ticket.number}/`,
                  limit: 10,
                });
                if (
                  activeImpl.some(
                    (r) =>
                      r.status === "running" || r.status === "waiting" || r.status === "paused",
                  )
                ) {
                  continue;
                }
                const candidate = { number: ticket.number, body: formatPlannedFiles(ticket.files), labels: [] };
                if (yield* isHeldByOverlap(candidate)) continue;
                yield* start(
                  registry.implement,
                  { repo: policy.repo, issueNumber: ticket.number, reason: "arch-review" },
                  {
                    key: `implement/${policy.repo}#${ticket.number}/arch-review`,
                    subject: ticket.url,
                  },
                );
              } else if (ticket.route === "spec" && registry.toTickets) {
                const activeSpec = yield* runs({
                  workflow: registry.toTickets,
                  keyPrefix: `to-tickets/${policy.repo}#${ticket.number}/`,
                  limit: 10,
                });
                if (
                  activeSpec.some(
                    (r) =>
                      r.status === "running" || r.status === "waiting" || r.status === "paused",
                  )
                ) {
                  continue;
                }
                yield* start(
                  registry.toTickets,
                  { repo: policy.repo, issueNumber: ticket.number, reason: "arch-review" },
                  {
                    key: `to-tickets/${policy.repo}#${ticket.number}/arch-review`,
                    subject: ticket.url,
                  },
                );
              }
            }
          }),
        );

        // Advance watermark atomically only after issue creation succeeds.
        yield* step(
          `advance-arch-watermark-${policy.id}`,
          { returns: Schema.Void },
          saveArchReviewWatermark(policy.id, {
            lastReviewedAt: new Date().toISOString(),
            lastReviewedSha: snapshot.headSha,
            completedSpecs: [],
            excludedShas: [],
          }),
        );

        processed.push({
          repo: policy.repo,
          filed: created.length,
          autonomous: created.filter((c) => c.route !== "human").length,
          escalated: created.filter((c) => c.route === "human").length,
        });
      }

      if (processed.length === 0) {
        return yield* skip("no repo due for arch-review");
      }

      return { processed };
    }),
  );
}
