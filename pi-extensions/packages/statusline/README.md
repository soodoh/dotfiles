# statusline

`statusline` is a lean, compact, powerline-style statusline for Pi.

This package was created to provide similar statusline-focused functionality to [`pi-powerline-footer`](https://github.com/nicobailon/pi-powerline-footer), while removing features unrelated to the statusline itself. It keeps the pieces I needed—model, thinking mode, git, subscription usage, and context visibility—and intentionally leaves out broader UI features such as welcome overlays, vibes, stash flows, bash mode, presets, and slash-command controls.

## Highlights

- Replaces Pi's footer with a compact statusline below the editor, preserving status text published by other extensions.
- Shows the active model name, shortened for Claude, with one bolt for CLIProxyAPI Fast or two adjacent bolts for Ultrafast.
- Shows the current thinking level as a separately configurable, level-colored section.
- Shows the current git branch plus staged and unstaged change counts.
- Shows the billing provider's icon and one usage number beside the model (for example ` Opus 5.5 (27%)`), read from the shared [`ai-usage`](../../../ai-usage/README.md) snapshot.
- Shows context usage as percentage plus context window, with warning colors above 70% and 90%.
- Indicates auto-compaction when Pi reports it as enabled.
- Adapts to terminal width by wrapping overflow onto additional lines.
- Uses Nerd Font icons throughout; a Nerd Font 3.5+ (for the `nf-cod-claude` and `nf-cod-openai` provider glyphs) is required in the terminal client.

## Install

This extension is part of the local `pi-extensions` package. From the dotfiles repository root, install dependencies and link the package once:

```bash
bun install --cwd pi-extensions
ln -sfn "$PWD/pi-extensions" "$HOME/.pi/agent/pi-extensions"
```

To load only `statusline`, add a filtered package entry to `~/.pi/agent/settings.json` for a global install, or `.pi/settings.json` for a project-local install:

```json
{
	"packages": [
		{
			"source": "./pi-extensions",
			"extensions": ["packages/statusline/index.ts"],
			"skills": [],
			"prompts": [],
			"themes": []
		}
	]
}
```

Restart Pi or run `/reload` after installing.

## Usage

The extension activates automatically in terminal UI sessions, including regular and fullscreen modes. It renders directly through `ctx.ui.setFooter()` and keeps it refreshed as Pi emits session, agent, model, thinking-level, input, tool, and compaction events. RPC, JSON, and print modes do not install the footer or start git refreshes.

The custom footer replaces Pi's default cwd, token/cost totals, and model-routing display. Status text published through `ctx.ui.setStatus()` is preserved on a separate, width-bounded row. Native Pi's MCP connection status is available through `/mcp`, not the footer.

There are no slash commands. The statusline is intentionally always-on once the extension is loaded.

## Statusline segments

The rendered line is width-aware: overflow wraps onto additional lines without truncating sections.

| Segment  | Description                                                                                                                                                                                                                                         |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Model    | Billing provider icon, current Pi model name (shortened for Claude), and one usage number in parentheses; the chip icon and no number when no usage applies. One bolt for Fast or two for Ultrafast when CLIProxyAPI would request that speed tier. |
| Thinking | Current Pi thinking level (`off` through `max`), using Pi's matching level color.                                                                                                                                                                   |
| Git      | Branch name, staged `+n`, and unstaged `*n` markers. Untracked files still make the branch appear dirty.                                                                                                                                            |
| Context  | Pi's current context percentage and effective context window, colored normally below 70%, warning above 70%, and error above 90%. Unknown usage (including immediately after compaction) renders as `?` until Pi reports a new estimate.            |

## Configuration

The statusline layout is configured with a `statusline.sections` array in Pi settings. It supports two formats:

### Single-line layout (default)

Use a flat array to render everything on one line:

```json
{
	"statusline": {
		"sections": ["model", "thinking", "git", "context"]
	}
}
```

This is the default.

### Multi-line layout

Use a nested array where each inner array defines one line:

```json
{
	"statusline": {
		"sections": [["model", "thinking"], ["git", "context"]]
	}
}
```

Supported sections are `model`, `thinking`, `git`, and `context`. The statusline renders only the configured sections and preserves their order.

For example, to show only context then model on a single line:

```json
{
	"statusline": {
		"sections": ["context", "model"]
	}
}
```

Or to put git on a separate line from the model:

```json
{
	"statusline": {
		"sections": [["model", "context"], ["git"]]
	}
}
```

## Subscription usage

The statusline never fetches usage, resolves credentials, or coordinates with other sessions. The [`ai-usage`](../../../ai-usage/README.md) service (driven by Sketchybar) writes `${XDG_CACHE_HOME:-~/.cache}/ai-usage/snapshot.json`; the footer reads it, re-parsing only when the file changes and checking every 15 seconds while idle. Snapshots over an hour old, or with an unknown schema, are ignored.

The number belongs to whoever bills the request, not the model's maker:

| Pi provider                                                                      | Usage shown                                                                    |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `anthropic` (OAuth)                                                              | Claude subscription: 5-hour % used, then weekly % used faint, `(73% 26%)`      |
| `openai` (Sign in with ChatGPT) or `openai-codex` (OAuth)                        | ChatGPT plan allowance: 5-hour then faint weekly, else the tightest window's % |
| `github-copilot`                                                                 | Copilot premium quota: % used, `(73%)`                                         |
| `openrouter`                                                                     | Credits left                                                                   |
| `llm-hub`, or any provider whose base URL matches a snapshot provider's endpoint | LLM Hub budget: % used, `(0%)`; `$X spent` without a budget                    |
| Anthropic or OpenAI API key, CLIProxyAPI, Vertex, others                         | Nothing (chip icon)                                                            |

The OpenAI number is the plan allowance for the account signed into SketchyBar's usage service, not a Pi-specific app limit. Use the same ChatGPT account and workspace in both.

When usage isn't available (a sign-in is needed, or the service has no data yet), the model keeps the provider icon and omits the parentheses; Sketchybar's popover has the reason and the **Sign in…** action. A stale number (no successful refresh for three intervals, at least 15 minutes) keeps a trailing `!`, as in `(42% !)`. Times to reset, resets, and other detail stay in Sketchybar.

The `review_loop_models` tool reads the same snapshot: a provider whose highest recorded window is at or above 95% used is excluded; missing values do not exclude a model. Providers the snapshot does not track, such as CLIProxyAPI or Vertex, are never excluded.

## Notes

- CLIProxyAPI is loaded from the local `pi-extensions` package in both macOS profiles. Supply `CLIPROXYAPI_BASE_URL` in the environment before launching Pi; mise provides the encrypted `CLIPROXYAPI_API_KEY`. Existing default models remain unchanged. Use `/model` to select a CLIProxyAPI model and `/fast` or `/ultrafast` to choose a speed. Repeat the active command to return to Standard.
- The local `packages/cliproxyapi/index.ts` adapter loads the installed provider unchanged and publishes a read-only speed reader over the shared `packages/shared/cliproxyapi-speed.ts` event seam. The bolts reflect the tier this Pi instance would request for the selected model, not upstream entitlement or the shared `cliproxyapi.json` preference. No bolts appear until the provider reports speed support for the model. Successful toggles save the last-used preference without changing requests or icons in other running instances. New instances use the saved preference unless `CLIPROXYAPI_FAST` overrides it at startup (`true` for Fast, `false` for Standard). Extension load order and reloads do not drop speed bolts because the adapter replays the live reader on request.
- Rendering reads cached git state and the usage snapshot; it does not spawn git processes, discover providers, resolve credentials, or start network requests.
- Git branch and change counts are normally read together, asynchronously, with a five-second cache and idle refresh. If the status scan fails, a lighter branch lookup still runs. Branch notifications and the `bash`, `write`, and `edit` tools invalidate git state immediately. Claude’s one-shot `src/claude-statusline.ts` command uses the same Git reader and context formatter with Claude’s stdin payload, and the same snapshot reader for usage. Claude Code bills one provider per process: no `ANTHROPIC_BASE_URL` means the Claude subscription, a base URL matching a snapshot provider (LLM Hub, OpenRouter) means that provider, and Bedrock/Vertex/Foundry or unknown gateways show no number.
- The package intentionally does not persist presets or expose UI controls.

## Development

From the repository root:

```bash
bun run --cwd pi-extensions typecheck
bun run --cwd pi-extensions test -- packages/statusline
node pi-extensions/packages/statusline/integration-host.test.mjs "$(mise which pi)"
bash dotfiles/macos/sketchybar/helper/build.sh test
bun run --cwd ai-usage ci
```

For an opt-in native hover/geometry check against a running, refreshed bar:

```bash
SKETCHYBAR_LIVE_TESTS=1 bash dotfiles/macos/sketchybar/helper/build.sh test
bun run --cwd ai-usage ci
```

The native checks require existing input-monitoring permission for hover, move/restore the pointer, and pause/restore the usage and layout timers. Notch-specific live checks skip unless a notched display is connected. The Swift implementation and development commands are documented in `dotfiles/macos/sketchybar/helper/README.md`. It never prompts for permission or starts services.
