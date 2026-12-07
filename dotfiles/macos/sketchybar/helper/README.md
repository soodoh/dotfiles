# Sketchybar helper

The macOS-only Swift executable owns bar defaults, AeroSpace workspace items,
front-app and system-metric items, right-side sections, display/notch layout,
click guards, AI-usage items, and cached account/statistics popups—with no
shell plugins.

## Responsibilities

- `Workspaces.swift`: owns AeroSpace workspace items, focus highlights,
  differential app-icon refreshes, and in-process `NSWorkspace` PNG icon caching
  behind `AeroSpaceClient` and `BarClient`.
- `Metrics.swift`: owns `front_app` updates and system-metric sampling and
  formatting (`clock`, `battery`, `volume`, `cpu`, `ram`) behind
  `SystemMetrics` and `BarClient`.
- `Usage.swift`: decodes and validates the `ai-usage` snapshot, styles popup
  rows, computes stacked-number geometry, and invokes the CLI through the
  installed native mise profile. It never parses credentials or contacts
  providers itself.
- `UsageBar.swift`: provider items, stacked 5-hour/weekly overlays, hover and
  click-to-pin popovers, two-click reset confirmation, detached sign-in/reset
  actions, and the notch fit (stacked, then one line, then shrink/scroll).
- `Controller.swift`: bar appearance and `--default` styling, `front_app`
  registration, the single right-section declaration, and native item
  lifecycle. Updates existing objects without closing hovered popups; removes
  obsolete children before parents. Maps stable display IDs to arrangement IDs.
- `Native.swift`: AppKit safe areas and CoreText glyph sizing. Chooses the largest
  fitting font, then proportionally bounded scrolling for combined usage.
- `Runtime.swift`: typed Sketchybar queries, argv-based subprocesses, and bounded
  diagnostics. `BarClient` is the process seam used by both native and fake tests.
- `Entry.swift`: event dispatch. `popup` toggles existing popovers (an exit may
  query item geometry); it never invokes mise/Bun or compiles anything.
  `action` handles popover rows; `run-action` is the detached worker.

Fetching, caching, resets, and all usage text (compact values, statusline
numbers, popover rows) belong to [`ai-usage`](../../../../ai-usage/README.md);
account sign-ins belong to CLIProxyAPI.
The helper draws what the snapshot says:

- **Compact items:** one item per provider, with its glyph and middot
  separators. Providers reporting both a 5-hour and a weekly window show a
  stacked fraction (5-hour % used over weekly % used, each with its time to
  reset, as `73% (2h)` over `26% (3d)`, and colored by level, then `↻n` resets). Zero-width overlays draw the numbers: on the regular
  right side they anchor to the item's right edge, in the left-to-right notch
  area to its left edge; the item reserves label space for them. Others show
  one line, such as `73% (20d)` or `$12.40`. Several accounts of one provider
  share its item, comma-separated. A lock means a sign-in or key is needed.
- **Notch fit:** stacked numbers when everything fits at 12pt; otherwise those
  providers switch to `73% (2h)/26% (3d) ↻2` and the existing shrink/scroll applies.
  Refreshes keep the layout's choice.
- **Popovers:** hover shows a provider's popover. It stays open while the
  pointer is over the item, the popover, or the gap between (checked after a
  short settle), so action rows are reachable. Clicking the item pins it until
  clicked again. Rows come from the snapshot.
- **Actions:** **Use reset** needs a second click within eight seconds and
  names the CLIProxyAPI account it spends from. **Open CLIProxyAPI…** and
  **Retry** start immediately. All run `sketchybar-helper run-action` in its own
  session (a reset can outlast Sketchybar's 60-second script limit), which calls
  `ai-usage reset|login|refresh`, redraws whenever the snapshot changes while it
  runs, and redraws again when done. Actions come from a closed vocabulary with
  validated reset and account ids; no snapshot row can open a URL.
- **Refresh:** `ai_usage.refresh` runs `ai-usage refresh` every minute and on
  wake. A concurrent refresh returns current data immediately. Failed CLI/JSON
  reads keep current items and log under `~/.cache/sketchybar/ai-usage.log`.
  Items from earlier helper versions are removed on render.

## Build and run

Requires macOS Command Line Tools (`xcrun swiftc`), not full Xcode, SwiftPM,
third-party Swift packages, Python, or jq. Build/cache logic lives in one small
shell launcher; runtime and tests are Swift.

```sh
# Build only if sources changed; prints the executable path.
bash dotfiles/macos/sketchybar/helper/build.sh

# Setup is invoked by sketchybarrc, not during repository validation.
# Subsequent events run the cached executable directly:
"${XDG_CACHE_HOME:-$HOME/.cache}/sketchybar/sketchybar-helper" refresh
"${XDG_CACHE_HOME:-$HOME/.cache}/sketchybar/sketchybar-helper" layout
```

`sketchybarrc` builds once at startup/reload. Compilation uses a temporary file
and atomic replacement, so a failed build leaves the previous binary intact.
After source edits, rebuild and refresh (or reload Sketchybar). Scripts capture
only the binary/config paths, theme colors, and validated action ids, never
credentials.

`refresh` resolves Bun through its configured path or mise, then runs
`~/.local/share/dotfiles/ai-usage/src/cli.ts` (override with `AI_USAGE_CLI`)
with native `mise exec` profile discovery when `miserc.toml` exists. It does not infer a user
or default profile, run Fish, or install tools. Only the child receives mise's
secrets/proxy environment. Failed CLI/JSON reads preserve current items and
record bounded diagnostics under `~/.cache/sketchybar/ai-usage.log`.

## Tests

```sh
# Fast, isolated checks. No live bar access, pointer events, or network calls.
bash dotfiles/macos/sketchybar/helper/build.sh test

# Opt in against an already-running, refreshed bar.
SKETCHYBAR_LIVE_TESTS=1 bash dotfiles/macos/sketchybar/helper/build.sh test
```

Tests compile the production source with a small throwing-assertion runner;
no separately installed test framework or XCTest/Xcode is required. Fixtures
exercise meaningful behavior through the real renderer and process seam:
snapshot validation, item order and overlay anchoring per layout direction,
removal of obsolete and legacy items, hover containment and pinning, reset
arming and detached launches, notch stacking with one-line fallback, native
mise invocation, failure preservation, and a TypeScript → Swift contract that
runs the real `ai-usage` CLI against a temporary state directory.

Live checks use the same native APIs directly, with no embedded Swift/Python
probes. They verify actual glyph containment, event delivery, popup geometry,
refresh/reflow while hovering, and notch overflow/recovery. Input checks require
existing permission (never request it), restore the pointer and timers on exit,
and skip notch checks without a notched display. CI runs only the fast checks;
the mise macOS validation task gates the Swift checks on Darwin.
