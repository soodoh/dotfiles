# statusline

Compact, powerline-style statusline commands for the agent harnesses:

- `src/claude-statusline.ts` for Claude Code (each profile's `dotfiles/{personal,work}/claude/settings.json`)
- `src/agy-statusline.ts` for the Antigravity CLI (`dotfiles/common/antigravity/settings.json`)

Each reads the harness's JSON from stdin, prints its rows, and exits. They share the section renderers (`src/render.ts`), Git reader, and usage snapshot reader. They run under Bun with no installed dependencies, so a fresh checkout renders before `bun ci`. A Nerd Font 3.5+ (for the `nf-cod-claude` and `nf-cod-openai` provider glyphs) is required in the terminal client.

## Sections

| Section  | Description                                                                                                                                                                          |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Vim mode | With vim mode on, a leading glyph chip: the vim logo for NORMAL, a pencil for INSERT, and selection glyphs for VISUAL and VISUAL LINE.                                               |
| Model    | Billing provider icon, model name (shortened for Claude), and one usage number in parentheses; the chip icon and no number when no usage applies. One bolt marks Claude's fast mode. |
| Thinking | Effort level, in its own color.                                                                                                                                                      |
| Git      | Branch name, staged `+n`, and unstaged `*n` markers. Untracked files still make the branch appear dirty.                                                                             |
| Context  | Percentage used and context window: warning above 70%, error above 90%, `?` when unknown.                                                                                            |

Overflow wraps between sections onto more rows, since the harnesses truncate long rows instead of wrapping them. Harnesses give statusline commands no theme, so the colors are fixed for dark terminals.

## Claude Code

- **Context.** Claude reports the model's full context window, so `src/claude-context.ts` resolves the auto-compact window the way Claude Code does and measures context against it when it is smaller. It follows `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, then `--autocompact`, then the highest settings file (managed, `--settings`, project local, project, user) that sets the model's `modelSettings` entry or a top-level `autoCompactWindow`. Recognized Claude ids use their canonical entry. It reads `--settings` (inline JSON or a path) from the Claude process's command line via `CLAUDE_PID`, so each launcher's settings apply without extra wiring.
- **Width.** Rows wrap to the `COLUMNS` Claude passes, less a small inset for the prompt's padding.
- **Vim.** With `hideVimModeIndicator`, the chip replaces the built-in `-- INSERT --` row. Claude's permission-mode badge has no statusline field or hide setting, so it stays in Claude's own footer.
- **Billing.** Claude Code bills one provider per process: no `ANTHROPIC_BASE_URL` means the Claude subscription; CLIProxyAPI's base URL means the upstream serving the session's `model.id` (including CLIProxyAPI's disguised `claude-…` ids for other providers; a `[1m]` suffix is ignored); a base URL matching a snapshot provider (LLM Hub, OpenRouter) means that provider; and Bedrock/Vertex/Foundry or unknown gateways show no number.

agy always bills the `antigravity` provider.

## Subscription usage

The commands never fetch usage, resolve credentials, or coordinate with other sessions. The [`ai-usage`](../../../ai-usage/README.md) service (driven by Sketchybar) writes `${XDG_CACHE_HOME:-~/.cache}/ai-usage/snapshot.json`. Snapshots over an hour old, or with an unknown schema, are ignored.

The number belongs to whoever bills the request, not the model's maker. The Claude subscription shows 5-hour % used, then weekly % used faint, `(73% 26%)`. Several accounts of one provider appear comma-separated, as `(45%, 100%)`.

A billing provider that Sketchybar does not show still has its usage when `ai-usage` reads it (the snapshot's `hidden` list); one it does not read keeps its icon, from the snapshot's `identities`, without a number. A name suffix that repeats the provider the icon shows, such as ` (Copilot)`, is dropped.

When usage isn't available (a sign-in is needed, or the service has no data yet), the model keeps the provider icon and omits the parentheses; Sketchybar's popover has the reason and the **Open CLIProxyAPI…** or **Retry** action. A stale number (no successful refresh for three intervals, at least 15 minutes) keeps a trailing `!`, as in `(42% !)`. Times to reset, resets, and other detail stay in Sketchybar.

## Review models

`src/claude-review-models.ts` serves Claude Code's `review-and-fix` skill (`bun src/claude-review-models.ts` prints JSON). It lists the session's picker: the curated `modelPicker` from the highest settings file that sets one (including a launcher's `--settings`, read through `CLAUDE_PID` as for the auto-compact window), which, as in Claude Code, supplies the whole lineup; when that lineup has no rows and keeps the built-in ones, or no file sets one, it lists the gateway's `/v1/models` when gateway discovery is on, else the `fable`/`opus`/`sonnet`/`haiku` aliases. It tags each model's family and gates it by the account that bills it, excluding a model when that provider's least-used account has a window at or above 95% used; `blockedProviders` names the provider. Missing values, unknown proxy models, and untracked providers are never excluded.

## Development

From the repository root:

```bash
bun run --cwd agent-tools typecheck
bun run --cwd agent-tools test -- packages/statusline
```
