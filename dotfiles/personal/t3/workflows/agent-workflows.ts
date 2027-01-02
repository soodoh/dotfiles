// Single top-level T3 Code Workflows entrypoint.
//
// T3 Code loads every top-level `*.ts` file in `~/.t3/workflows/` and ignores
// subfolders (`_lib/`). Registering all cooperating workflows from this single
// file gives `dispatcher`, `triage`, `to-tickets`, `implement`, `pr-lifecycle`,
// `sweep`, `retro`, and `arch-review` direct typed handles to each other for `start()`/`invoke()`
// without duplicate `(name, version)` registrations.

import { registerArchReviewWorkflow } from "./_lib/stages/arch-review.ts";
import { registerCleanupWorkflow } from "./_lib/stages/cleanup.ts";
import { registerDispatcherWorkflow } from "./_lib/stages/dispatcher.ts";
import { registerImplementWorkflow } from "./_lib/stages/implement.ts";
import { registerPrLifecycleWorkflow } from "./_lib/stages/pr-lifecycle.ts";
import { registerRetroWorkflow } from "./_lib/stages/retro.ts";
import type { WorkflowRegistry } from "./_lib/stages/shared.ts";
import { registerSmokeWorkflow } from "./_lib/stages/smoke.ts";
import { registerSweepWorkflow } from "./_lib/stages/sweep.ts";
import { registerToTicketsWorkflow } from "./_lib/stages/to-tickets.ts";
import { registerTriageWorkflow } from "./_lib/stages/triage.ts";

const registry: WorkflowRegistry = {};

registry.triage = registerTriageWorkflow(registry);
registry.toTickets = registerToTicketsWorkflow(registry);
registry.implement = registerImplementWorkflow(registry);
registry.prLifecycle = registerPrLifecycleWorkflow(registry);
// Runs journaled on an earlier version replay on it; new runs start on the latest.
const toTicketsV1 = registerToTicketsWorkflow(registry, 1);
const implementV1 = registerImplementWorkflow(registry, 1);
const implementV2 = registerImplementWorkflow(registry, 2);
const implementV3 = registerImplementWorkflow(registry, 3);
const implementV4 = registerImplementWorkflow(registry, 4);
const implementV5 = registerImplementWorkflow(registry, 5);
const implementV6 = registerImplementWorkflow(registry, 6);
const prLifecycleV1 = registerPrLifecycleWorkflow(registry, 1);
const prLifecycleV2 = registerPrLifecycleWorkflow(registry, 2);
const prLifecycleV3 = registerPrLifecycleWorkflow(registry, 3);
const prLifecycleV4 = registerPrLifecycleWorkflow(registry, 4);
const prLifecycleV5 = registerPrLifecycleWorkflow(registry, 5);
const prLifecycleV6 = registerPrLifecycleWorkflow(registry, 6);
const prLifecycleV7 = registerPrLifecycleWorkflow(registry, 7);
const prLifecycleV8 = registerPrLifecycleWorkflow(registry, 8);
const prLifecycleV9 = registerPrLifecycleWorkflow(registry, 9);
const prLifecycleV10 = registerPrLifecycleWorkflow(registry, 10);
const prLifecycleV11 = registerPrLifecycleWorkflow(registry, 11);
const prLifecycleV12 = registerPrLifecycleWorkflow(registry, 12);
const prLifecycleV13 = registerPrLifecycleWorkflow(registry, 13);
const prLifecycleV14 = registerPrLifecycleWorkflow(registry, 14);
const prLifecycleV15 = registerPrLifecycleWorkflow(registry, 15);
const prLifecycleV16 = registerPrLifecycleWorkflow(registry, 16);
const prLifecycleV17 = registerPrLifecycleWorkflow(registry, 17);
const prLifecycleV18 = registerPrLifecycleWorkflow(registry, 18);
const prLifecycleV19 = registerPrLifecycleWorkflow(registry, 19);
const prLifecycleV20 = registerPrLifecycleWorkflow(registry, 20);
const prLifecycleV21 = registerPrLifecycleWorkflow(registry, 21);
const prLifecycleV22 = registerPrLifecycleWorkflow(registry, 22);
const prLifecycleV23 = registerPrLifecycleWorkflow(registry, 23);
registry.sweep = registerSweepWorkflow(registry);
registry.retro = registerRetroWorkflow(registry);
registry.archReview = registerArchReviewWorkflow(registry);
registry.dispatcher = registerDispatcherWorkflow(registry);
registry.smoke = registerSmokeWorkflow();
registry.cleanup = registerCleanupWorkflow();

export default [
  registry.triage,
  registry.toTickets,
  toTicketsV1,
  registry.implement,
  implementV1,
  implementV2,
  implementV3,
  implementV4,
  implementV5,
  implementV6,
  registry.prLifecycle,
  prLifecycleV1,
  prLifecycleV2,
  prLifecycleV3,
  prLifecycleV4,
  prLifecycleV5,
  prLifecycleV6,
  prLifecycleV7,
  prLifecycleV8,
  prLifecycleV9,
  prLifecycleV10,
  prLifecycleV11,
  prLifecycleV12,
  prLifecycleV13,
  prLifecycleV14,
  prLifecycleV15,
  prLifecycleV16,
  prLifecycleV17,
  prLifecycleV18,
  prLifecycleV19,
  prLifecycleV20,
  prLifecycleV21,
  prLifecycleV22,
  prLifecycleV23,
  registry.sweep,
  registry.retro,
  registry.archReview,
  registry.dispatcher,
  registry.smoke,
  registry.cleanup,
];
