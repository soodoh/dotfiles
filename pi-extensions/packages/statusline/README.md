# statusline

`statusline` is a lean, compact, powerline-style statusline for Pi.

This package was created to provide similar statusline-focused functionality to [`pi-powerline-footer`](https://github.com/nicobailon/pi-powerline-footer), while removing features unrelated to the statusline itself. It keeps the pieces I needed—model, thinking mode, git, subscription usage, and context visibility—and intentionally leaves out broader UI features such as welcome overlays, vibes, stash flows, bash mode, presets, and slash-command controls.

## Highlights

- Replaces Pi's footer with a compact statusline below the editor, preserving status text published by other extensions.
- Shows the active model name, shortened for Claude, with one bolt for Fast or two for Ultra Fast.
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

The custom footer replaces Pi's default cwd, token/cost totals, and model-routing display. Status text published through `ctx.ui.setStatus()` is preserved on a separate, width-bounded row, except when the active OpenAI speed is shown beside the model instead. Native Pi's MCP connection status is available through `/mcp`, not the footer.

The statusline itself has no slash commands and is always-on once loaded.

## Statusline segments

The rendered line is width-aware: overflow wraps onto additional lines without truncating sections.

| Segment  | Description                                                                                                                                                                                                                              |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Model    | Billing provider icon, current Pi model name (shortened for Claude), and one usage number in parentheses; the chip icon and no number when no usage applies.                                                                             |
| Thinking | Current Pi thinking level (`off` through `max`), using Pi's matching level color.                                                                                                                                                        |
| Git      | Branch name, staged `+n`, and unstaged `*n` markers. Untracked files still make the branch appear dirty.                                                                                                                                 |
| Context  | Pi's current context percentage and effective context window, colored normally below 70%, warning above 70%, and error above 90%. Unknown usage (including immediately after compaction) renders as `?` until Pi reports a new estimate. |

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

## Speed tiers

Both profiles load [`@router-for-me/pi-cliproxyapi-provider`](https://github.com/router-for-me/pi-cliproxyapi-provider). Run `/fast` or `/ultrafast` to request a faster service tier, and repeat the active command to return to Standard. The selection is global and saved in `$PI_CODING_AGENT_DIR/cliproxyapi.json` (default agent directory: `~/.pi/agent`), but it applies only to models whose CLIProxyAPI catalog entry lists service tiers (ChatGPT's `gpt-*` models, not `copilot/*`).

The model row shows one bolt for Fast and two for Ultra Fast while the selected tier applies to the current model, read live from the provider rather than the saved file. The provider publishes that state only through its patch to Pi's built-in footer, which this statusline replaces; a provider upgrade that changes the patch shows no bolts instead of breaking the footer. The bolts indicate the requested speed, not the tier the upstream delivered or billed.

## Subscription usage

The statusline never fetches usage, resolves credentials, or coordinates with other sessions. The [`ai-usage`](../../../ai-usage/README.md) service (driven by Sketchybar) writes `${XDG_CACHE_HOME:-~/.cache}/ai-usage/snapshot.json`; the footer reads it, re-parsing only when the file changes and checking every 15 seconds while idle. Snapshots over an hour old, or with an unknown schema, are ignored.

The number belongs to whoever bills the request, not the model's maker:

| Pi provider                                                                      | Usage shown                                                                                 |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `cliproxyapi`, or any provider pointed at CLIProxyAPI                            | The upstream account serving the model id (ChatGPT for `gpt-*`, Copilot for `copilot/*`, …) |
| `anthropic` (OAuth)                                                              | Claude subscription: 5-hour % used, then weekly % used faint, `(73% 26%)`                   |
| `openai` (Sign in with ChatGPT) or `openai-codex` (OAuth)                        | ChatGPT plan allowance: 5-hour then faint weekly, else the tightest window's %              |
| `github-copilot`                                                                 | Copilot premium quota: % used, `(73%)`                                                      |
| `openrouter`                                                                     | Credits left                                                                                |
| `llm-hub`, or any provider whose base URL matches a snapshot provider's endpoint | LLM Hub budget: % used, `(0%)`; `$X spent` without a budget                                 |
| Anthropic or OpenAI API key, Vertex, unknown CLIProxyAPI models, others          | Nothing (chip icon)                                                                         |

The subscription rows read the accounts CLIProxyAPI holds. CLIProxyAPI chooses the upstream by model id, and the snapshot's `routes` map each catalog model id to its provider, so a proxied model shows that account's icon. For direct `openai` ChatGPT sign-in, use the same ChatGPT account and workspace that CLIProxyAPI holds. A plan without a 5-hour limit shows only its weekly %. Several accounts of one provider appear comma-separated, as `(45%, 100%)`.

A billing provider that Sketchybar does not show still has its usage when `ai-usage` reads it (the snapshot's `hidden` list); one it does not read keeps its icon, from the snapshot's `identities`, without a number. A name suffix that repeats the provider the icon shows, such as CLIProxyAPI's ` (Copilot)`, is dropped.

When usage isn't available (a sign-in is needed, or the service has no data yet), the model keeps the provider icon and omits the parentheses; Sketchybar's popover has the reason and the **Open CLIProxyAPI…** or **Retry** action. A stale number (no successful refresh for three intervals, at least 15 minutes) keeps a trailing `!`, as in `(42% !)`. Times to reset, resets, and other detail stay in Sketchybar.

The `review_loop_models` tool reads the same snapshot and gates each model by the account that bills it: when that provider's least-used account has a window at or above 95% used, the model is excluded and `blockedProviders` names the billing provider (for example `openai`). Missing values, unknown proxy models, and providers the snapshot does not track (such as Vertex) are never excluded.

`src/claude-review-models.ts` is Claude Code's counterpart for its `review-and-fix` skill (`bun src/claude-review-models.ts` prints JSON). It lists the session's picker: the curated `modelPicker` from the highest settings file that sets one (including a launcher's `--settings`, read through `CLAUDE_PID` as for the auto-compact window), which, as in Claude Code, supplies the whole lineup; when that lineup has no rows and keeps the built-in ones, or no file sets one, it lists the gateway's `/v1/models` when gateway discovery is on, else the `fable`/`opus`/`sonnet`/`haiku` aliases. It tags each model's family and gates it by the account that bills it, using the same 95% cutoff.

## Notes

- Rendering reads cached git state and the usage snapshot; it does not spawn git processes, discover providers, resolve credentials, or start network requests.
- Git branch and change counts are normally read together, asynchronously, with a five-second cache and idle refresh. If the status scan fails, a lighter branch lookup still runs. Branch notifications and the `bash`, `write`, and `edit` tools invalidate git state immediately. Claude’s one-shot `src/claude-statusline.ts` command renders through the same section renderers (`src/render.ts`), Git reader, and snapshot reader, fed by Claude’s stdin payload: effort uses the thinking section, and fast mode shows one bolt. Claude Code gives statusline commands no theme or auto-compact state, so it uses Pi’s `dark` palette as fixed colors and omits the auto-compact icon. Claude reports the model’s full context window, so `src/claude-context.ts` resolves the auto-compact window the way Claude Code does and measures context against it when it is smaller. It follows `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, then `--autocompact`, then the highest settings file (managed, `--settings`, project local, project, user) that sets the model’s `modelSettings` entry or a top-level `autoCompactWindow`. Recognized Claude ids use their canonical entry. It reads `--settings` (inline JSON or a path) from the Claude process’s command line via `CLAUDE_PID`, so each launcher’s settings apply without extra wiring. Claude truncates statusline rows rather than wrapping them, so the command wraps between sections to the `COLUMNS` Claude passes, less a small inset for the prompt's padding. With `hideVimModeIndicator`, Claude's `vim.mode` replaces the built-in `-- INSERT --` row with a leading glyph chip: the vim logo for NORMAL, a pencil for INSERT, and selection glyphs for VISUAL and VISUAL LINE. Claude's permission-mode badge has no statusline field or hide setting, so it stays in Claude's own footer. Claude Code bills one provider per process: no `ANTHROPIC_BASE_URL` means the Claude subscription; CLIProxyAPI's base URL means the upstream serving the session's `model.id` (including CLIProxyAPI's disguised `claude-…` ids for other providers; a `[1m]` suffix is ignored); a base URL matching a snapshot provider (LLM Hub, OpenRouter) means that provider; and Bedrock/Vertex/Foundry or unknown gateways show no number.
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
