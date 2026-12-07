# ai-usage

The one service that signs in to AI subscription providers, reads their
usage, spends limit resets, and writes a credential-free snapshot. Sketchybar
drives it and draws the bar and popovers; agent statuslines (Pi, Claude Code,
or anything that can run a command) only read the snapshot. No harness fetches,
signs in, or coordinates with another session.

Dependency-free at runtime: Bun built-ins only. The common code is portable;
only Sketchybar and desktop notifications are macOS-specific.

## Providers

| Provider     | Sign-in                                                    | Shows                                                                                                   | Resets         |
| ------------ | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | -------------- |
| `copilot`    | GitHub device code, shown in Sketchybar                    | Premium quota % used, days to monthly reset                                                             | —              |
| `openai`     | ChatGPT browser sign-in (device code if port 1455 is busy) | Reported windows (5-hour, weekly…) % used, days to weekly reset, credits                                | List and spend |
| `anthropic`  | claude.ai browser sign-in (`user:profile user:inference`)  | 5-hour over weekly % used with time to each reset, model-scoped weeklies in the popover                 | List and spend |
| `openrouter` | `OPENROUTER_API_KEY` from mise secrets                     | Credits left                                                                                            | —              |
| `llm-hub`    | `LLM_HUB_API_KEY` from mise secrets + `base_url`           | % of budget used and days to reset (key budget, else your team-member budget); spend if neither applies | —              |

Each sign-in is this service's own session. OpenAI and Anthropic rotate
renewal tokens, so sharing Pi's, Codex's, or Claude Code's login would sign one
of them out. Only one ai-usage process renews tokens at a time (a kernel
`flock`), a rotated token is saved before it is used, and token requests are
never retried (a timed-out attempt may already have spent the old token).
Usage and reset endpoints for ChatGPT and Claude are unofficial (as used by the
Codex desktop app and Claude Code); the Claude client is Claude Code's public
client, as Pi already uses.

## Configuration

Each profile links its own `~/.config/ai-usage/config.toml` (see
`dotfiles/{personal,work}/ai-usage/config.toml`):

```toml
providers = ["copilot", "llm-hub", "openai", "anthropic"]   # display order
refresh_minutes = 5                                          # optional

[copilot]
base_url = "http://127.0.0.1:4141"                           # optional local gateway

[llm-hub]
base_url = "https://llm-hub.docusignhq.com"
api_key_env = "LLM_HUB_API_KEY"                              # default
```

Statuslines attribute a harness to the provider whose `base_url` host matches
its endpoint. Copilot's `base_url` is only for attribution: name the local
gateway (such as `copilot-api`) that a harness uses to bill the Copilot seat.

Unlisted providers are never contacted. Listed providers without a sign-in or
key show as signed out, which is the remaining setup.

## Setup and re-authentication

- **First run:** each listed provider shows a lock in Sketchybar. Click the
  item to pin its popover, then **Sign in…**. OpenAI and Claude open the
  browser. Copilot (and ChatGPT when port 1455 is busy) shows its device code in
  the bar and popover until sign-in completes, with **Copy code** and **Open
  github.com** rows; the code is also copied and sent as a notification. API-key
  providers name the missing mise variable instead; they need no sign-in.
- **Normal use:** tokens renew silently during refreshes.
- **Sign-in rejected** (renewal refused, key revoked): one notification, a lock
  in the bar, no number in statuslines (provider icon only), and a **Sign in
  again…** popover row. The
  provider is not contacted again until you sign in, or, for API keys, until the
  mise secret changes (detected automatically) or you click **Retry**.
- **Outages and rate limits** keep the last data (marked stale after three
  refresh intervals) and back off: doubling from one minute to 30, and never
  sooner than a provider's `Retry-After`. Claude's reset grants are read at
  most hourly.

## Commands

Sketchybar runs the CLI through mise; it is not installed on `PATH`. Sign in
from the Sketchybar popover. To inspect or debug, invoke it the same way:

```sh
mise -C ~/.local/share/dotfiles exec -- bun ~/.local/share/dotfiles/ai-usage/src/cli.ts status
```

```text
refresh [--force] [--provider <id>] [--wait] [--quiet]
snapshot | status | line [--active <id>]
setup | login <id> | logout <id>
reset <id> <reset-id>
```

`refresh` without `--wait` returns current data immediately when another
refresh holds the lock. `reset` spends one reset, always the soonest-expiring
one: the popover offers only that one, ChatGPT re-lists its credits first and
refuses a later one, and Claude's claim rejects unknown or out-of-order grants
itself, sparing the hourly grant read. It then drops the spent reset from stored
data and refreshes that provider. `line` prints
statusline text from the cached snapshot for harnesses without a richer
adapter, and prints nothing once the snapshot is over an hour old (the usage
service is not running), like the Pi and Claude Code statuslines.

## Files

| Path                                              | Contents                                                             |
| ------------------------------------------------- | -------------------------------------------------------------------- |
| `~/.local/state/ai-usage/credentials.json` (0600) | Sign-ins (tokens). Only this service reads it.                       |
| `~/.local/state/ai-usage/state.json`              | Last observations, backoff, sign-in problems                         |
| `~/.cache/ai-usage/snapshot.json`                 | Versioned (`schema: 1`), credential-free contract for every renderer |

Overrides for tests and experiments: `AI_USAGE_CONFIG`, `AI_USAGE_STATE_DIR`,
`AI_USAGE_SNAPSHOT`, `AI_USAGE_NO_NOTIFY=1`.

## Snapshot contract

Per provider: `id`, `name`, `icon`, `auth` (`ok`, `signed_out`,
`reauth_required`), `stale`, `fetchedAt`, `baseUrls` (endpoints a harness may
point at), `usedPercent` (highest unscoped window, unrounded), `brief`
(statusline text without reset times: 5-hour then weekly, `73% 26%`, else one
number; `!` for sign-in problems, a trailing ` !` when stale), `briefParts`
(the same text in parts; `dim` marks the weekly % for statuslines to draw
faint), `compact` (Sketchybar: one-line text, or a
5-hour/weekly `fraction` with per-line levels, each line with its time to
reset as `73% (2h)` over `26% (3d)`, and a `↻n` suffix), and `popup` rows. Action rows carry `reset`, `login`, or `retry` with
validated ids. In one-line Sketchybar text, weekly and monthly limits and
dollar budgets add time to reset, as `73% (3d)` (5-hour windows show the number
alone). LLM Hub's budget is
the key's own `max_budget`, else the user's team-member budget from
`/team/info` (what LiteLLM enforces on team keys by default); the team pool is
popover context only. Percentages are % used (warning above 70%, error above
90%). A window whose reset time has passed counts as unused; a used-up window
always shows when it recovers, as `100% (2h)`.

## Development

```sh
bun ci --cwd ai-usage
bun run --cwd ai-usage ci   # biome, tsc, bun test
```

Tests use a fake `fetch`, temporary state directories, and recorded
notifications; they never contact providers or the desktop.
