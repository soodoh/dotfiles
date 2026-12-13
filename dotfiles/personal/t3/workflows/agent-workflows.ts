// Single top-level T3 Code Workflows entrypoint.
//
// T3 Code loads every top-level `*.ts` file in `~/.t3/workflows/` and ignores
// subfolders (`_lib/`). Registering all cooperating workflows from this single
// file gives `dispatcher`, `triage`, `to-tickets`, `implement`, `pr-lifecycle`,
// `sweep`, and `retro` direct typed handles to each other for `start()`/`invoke()`
// without duplicate `(name, version)` registrations.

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
registry.sweep = registerSweepWorkflow(registry);
registry.retro = registerRetroWorkflow(registry);
registry.dispatcher = registerDispatcherWorkflow(registry);
registry.smoke = registerSmokeWorkflow();

// Passive trigger-less aliases so in-flight `aw-*` runs finish cleanly after the rename.
// Safe to delete once all `aw-*` runs reach a terminal state.
const legacyAliases = [
  registerTriageWorkflow(registry, "aw-triage"),
  registerToTicketsWorkflow(registry, "aw-to-tickets"),
  registerImplementWorkflow(registry, "aw-implement"),
  registerPrLifecycleWorkflow(registry, "aw-pr-lifecycle"),
];

export default [
  registry.triage,
  registry.toTickets,
  registry.implement,
  registry.prLifecycle,
  registry.sweep,
  registry.retro,
  registry.dispatcher,
  registry.smoke,
  ...legacyAliases,
];
