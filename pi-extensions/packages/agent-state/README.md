# Pi session state: Herdr

One locally maintained state owner with a Herdr socket adapter.
This replaces `herdr-agent-state` (which already incorporated `herdr-ui-prompts`).
It does not change the Herdr daemon or notification preferences.

## Semantics

1. Native Pi UI prompt in the parent → `blocked`.
2. Parent activity, live subagent work, undelivered completion, queued core
   continuation, or unavailable activity evidence → `working`.
3. Otherwise → `idle`.

Herdr receives these states. Its plugin-facing `done` means idle and unseen, not
successful completion. `herdr-focus-notify` keeps its explicit `blocked`/`done`
filter. This is not an attention-only notification-policy switch.

Native `ui_prompt_start/end` spans supply human-input state. Instrumented
continuations keep the original Pi session identity and retain working state
while core queues or authoritative producers report more work or pending
delivery. No time-based completion cooldown is used.

Only root `ctx.mode === "tui"` instances report. Child runtimes
(`PI_SUBAGENT_CHILD=1`), RPC, JSON and print modes are silent. A root interactive
fork remains eligible; transcript lineage alone does not identify a subagent.
Herdr requires `HERDR_ENV=1`, socket and pane identity; a popup lacking pane
identity cannot write Herdr state.

Native custom UI loaders/inspectors count as waiting spans too. Plain prose,
uninstrumented built-in UI and arbitrary browser/shell input are not interpreted
as requests for human input.

## Upstream liveness compatibility

`liveness.ts` implements the host side of pi-subagents' existing versioned
[session-liveness protocol](https://github.com/nicobailon/pi-subagents/blob/main/docs/extension-api.md):

```ts
// Symbol.for("@agegr/pi-web/session-liveness/v1")
interface Registry {
	version: 1;
	register(provider: {
		name: string;
		sessionId: string;
		sessionFile?: string;
		isActive(): boolean;
	}): () => void;
}
```

The upstream `pi-subagents` provider owns the authoritative calculation: queued/
running jobs, foreground scheduling owners/children, retained nested work and
pending completion delivery. Successful registration enables upstream's retained
nested-route tracker. We query its `isActive()` for the exact current Pi UUID;
we do not import private upstream modules, read run files, scrape fleet/status
DTOs, reconstruct run state, or modify dependencies. Tests may import installed
upstream implementations to exercise this contract on upgrades.

The dormant registry is advertised during extension factory loading, before any
`session_start` handler, so extension order does not matter. It starts no timers
or I/O. Non-TUI runtimes release their lease immediately at `session_start`;
child runtimes never acquire one. Our ownership marker survives module reloads,
and readers/provider registrations have independent, idempotent disposers.
An old runtime cannot unregister a replacement. The last reader removes only
our registry. An existing foreign registry—even a compatible v1 host—is **not**
wrapped, queried or overwritten: v1 has registration, not a public lookup API.
A later registry replacement also makes evidence unavailable.

Initial idle waits until all `session_start` restoration handlers finish
(`resources_discover`). Lifecycle events trigger immediate in-memory reads;
optional subagent events are only hints. Because v1 has no change subscription,
one unreferenced timer also reads every 250 ms during background activity/pending
continuations or unknown evidence, and every second otherwise. This discovers
scheduled work without depending on event names. It is not filesystem polling
or a notification cooldown; no timeout declares work finished. Pi's `isIdle()`
and `hasPendingMessages()` cover ordinary core-queued delivery-to-parent handoffs.

**Deferred-settled boundary:** Pi 0.99.2 defers turns requested inside
`agent_settled` until all sibling handlers finish. During a slow sibling,
`ctx.isIdle()` can be true while `ctx.hasPendingMessages()` is false even though
that turn is scheduled. A producer must retain v1 activity or a balanced
`herdr:busy` contribution until the next `agent_start`, not merely until
`sendMessage()` accepts delivery. The pinned upstream notifier's
`hasPendingDelivery()` ends at acceptance, so this particular deferred interval
is not guaranteed by its current provider. A general fix needs upstream pending
handoff visibility or producer ownership; private-core inspection, timer guesses,
and dependency patches are intentionally not introduced here.

The credential-free native session regression covers a deferred wake with
retained authoritative activity and a slow sibling lasting longer than a polling
interval. It also records the native API visibility limitation so upgrades must
revisit the requirement. It does not claim the upstream notifier retains that
extra ownership.

Missing providers, wrong identities, malformed/throwing activity and ownership
conflicts retain working state and suppress completion. One local warning asks
to check registry ownership and run `mise run validate:agents:integration`, then `/reload`.
Do not overwrite another host's registry or add a guessed completion timeout.

This is a pi-web-named **versioned host protocol**, not a general Pi extension
subscription API or a promise of compatibility with every future upstream release.
The dependency remains pinned in `package.json`/`bun.lock`. On upgrades, run the
behavioral and native-host tests below; adapt this one module if the protocol
changes. A general-purpose upstream liveness interface would be preferable when
available. There is no local pi-subagents patch to rebase.

Anonymous `herdr:blocked` events are deliberately ignored, regardless of sender.
A child's supervisor request goes to the parent orchestrator; the parent resolves
it or opens a native prompt for the human. Neither supervisor warnings nor third-
party legacy blockers directly generate input alerts. This intentionally drops
legacy blocker compatibility; producers needing human input must use Pi's native
prompt UI. We never infer audience from labels or prose.

Balanced `{ active: boolean }` contributions on `herdr:busy` remain supported for
external work, even outside Herdr. Counts support overlapping producers; malformed
contributions cannot release counts and synchronous label replacements coalesce
at the next event-loop turn. External jobs not owned by pi-subagents need those
contributions; simply appearing in FleetView does not register liveness.

## Transport, identity and privacy

- `index.ts` owns all lifecycle decisions and wires `herdr.ts` and `liveness.ts`.
- Herdr retains its Apache-derived ordered transport inside `herdr.ts`: immutable
  identity snapshots, monotonic sequences, one pending request per method and
  bounded 500/1500-ms attempts with obsolete-retry suppression. The transport is
  best-effort, cancels queued work on teardown and never starts daemons.
- Herdr prefers an absolute transcript path with Pi UUID fallback. It does not
  send prompt/response excerpts, UI titles, sibling labels or error details. No
  credentials are read here.

## Deployment and maintenance

Both profiles load `packages/agent-state/index.ts` through the checkout symlink.
They exclude `extensions/herdr-agent-state.ts`; keep the exclusion even when
that file is absent or regenerated by installers. Do not load the old package
alongside this one. `herdr integration status` checks the excluded standalone
asset, not our package.

On another checkout/workstation, reconcile dependencies to remove the previous
patch before reloading Pi (no bootstrap or integration install required):

```sh
bun install --cwd pi-extensions --frozen-lockfile
```

Then use `/reload` or start a new Pi session. Validate compatibility on dependency
upgrades; never edit `node_modules` to repair the protocol.

## Validation

```sh
bun run --cwd pi-extensions test packages/agent-state
node pi-extensions/packages/agent-state/integration-suite.test.mjs "$(mise which pi)"
mise run validate:agents:integration
```

Unit tests cover full report sequences, overlap, restoration, mode guards,
unavailable evidence, registry ownership/reload, unmodified upstream providers,
transport failure, coalescing and shutdown. Isolated host tests load each
distinct profile selection beside a legacy hook, exercise Pi's actual native
prompt wrappers and the installed completion notifier. A separate full-entrypoint
test checks upstream registration and disposal across reloads in both extension
orders. Core activity, run records, dialog outcomes and socket transport are
fixtures; no LLM/child runs or live desktop notifications are claimed.

Manual acceptance: in a new root Pi session inside Herdr, launch multiple async
children, let the parent yield, and verify no completion until the parent's
final continuation. Open/answer a native question, reload during active work,
and check the actual desktop UI and notification preferences.

## Provenance

The Herdr adapter and transport derive from Herdr **0.8.2**, Pi integration
revision **8**, commit `9eb521456ac0d19d3ab3d9d7cea3cca10baa8a4c`:
[original source](https://github.com/herdrdev/herdr/blob/9eb521456ac0d19d3ab3d9d7cea3cca10baa8a4c/src/integration/assets/pi/herdr-agent-state.ts).
Original SHA-256: `9b1c41cd72520fc2abe5f2a2aec995c12a926cce844df472c7fd5fcae4f4dbfa`.
The Apache-2.0 [license](LICENSE) is retained. These are locally maintained files,
not an upstream-byte-parity copy.
