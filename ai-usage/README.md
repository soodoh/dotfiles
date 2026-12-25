# ai-usage

The one service that reads AI subscription usage, spends limit resets, and
writes a credential-free snapshot. Sketchybar drives it and draws the bar and
popovers; agent statuslines (Pi, Claude Code, or anything that can run a
command) only read the snapshot. No harness fetches, signs in, or coordinates
with another session.

Dependency-free at runtime: Bun built-ins only. The common code is portable;
only Sketchybar and desktop notifications are macOS-specific.

## Providers

[CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) owns the
subscription sign-ins. ai-usage reads each account through CLIProxyAPI's
management API: `requests/api-call` sends the provider request with the stored
credential, substituting its token server-side, so no provider token is stored
on this Mac. Every CLIProxyAPI account of a provider appears, including
disabled ones (shown dimmed and annotated in their popover).

| Provider      | Accounts                                                   | Shows                                                                                                                                                         | Resets         |
| ------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| `copilot`     | CLIProxyAPI `copilot` credentials                          | Premium quota % used, days to monthly reset                                                                                                                   | —              |
| `openai`      | CLIProxyAPI `codex` credentials                            | Reported windows (5-hour, weekly…) % used, days to weekly reset, credits                                                                                      | List and spend |
| `anthropic`   | CLIProxyAPI `claude` credentials                           | 5-hour over weekly % used with time to each reset, model-scoped weeklies in the popover                                                                       | List and spend |
| `openrouter`  | OpenRouter keys in CLIProxyAPI's `openai-compatibility`    | Credits left                                                                                                                                                  | —              |
| `llm-hub`     | `LLM_HUB_API_KEY` from mise secrets + `base_url`           | % of budget used and days to reset (key budget, else your team-member budget); spend if neither applies                                                       | —              |
| `antigravity` | Local T3 Code Antigravity instances and `agy` CLI sign-ins | Enterprise: % of a weekly dollar budget (local T3 Code and `agy` CLI turns, attributed by agy's logs); personal: Google's quota pools from `agy usage --json` | —              |

Copilot is the exception to server-side substitution: CLIProxyAPI's `$TOKEN$`
for Copilot is the short-lived Copilot API token, which GitHub's quota endpoint
rejects. Like CLIProxyAPI's own dashboard, ai-usage downloads the credential and
sends its GitHub token explicitly; the token is held only in memory. OpenRouter
keys are found through the v0 `openai-compatibility` list, the only one that
reports each key's auth index; that response also holds the keys, so it is
never stored.

Usage and reset endpoints for ChatGPT and Claude are unofficial (as used by the
Codex desktop app and Claude Code).

Antigravity accounts are read locally without CLIProxyAPI, using the enabled
`driver: "antigravity"` instances in T3 Code's `~/.t3/userdata/settings.json`
(with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` isolating each instance's token file
from the macOS Keychain):

- **Licensed enterprise** (`oauth-business`): the organization caps each person
  in dollars per week, which Google does not report (its quota is the project's
  shared pool). Spend is computed locally within `[antigravity.weekly_budget]`
  from every agy data directory's
  `brain/*/.system_generated/logs/transcript.jsonl` files (the CLI's
  `~/.gemini/antigravity-cli` and each T3 Code profile's `antigravity-acp`),
  pricing each turn's uncached input, cached input, and output tokens. The bar
  shows % of the weekly cap (uncapped, since spend can pass the limit before it
  is enforced), and the popover adds spent, left, request count, unpriced
  requests, and spend no log ties to an account.

  Transcripts record no account, and the CLI's directory serves whichever
  account is signed in, so each turn is attributed through agy's own process
  logs (`<data dir>/log/*.log`): each `agy` or T3 Code `agy acp` process logs its
  sign-in (`applyAuthResult: … authMethod=gcp|consumer, quotaProject=…`) and the
  conversations it ran, subagents included. A turn bills the sign-in of the
  process that named its conversation and was running at the time, so a
  conversation resumed under another account splits by turn, and the client
  (CLI or T3 Code) does not matter. agy keeps only its newest logs, so each is
  summarized once into a ledger in `state.json` (kept 15 days) that outlives
  it. A turn no log covers takes its T3 Code profile's configured sign-in, else
  the only one its directory's logs ever showed, else counts as not attributed.

  The log format is undocumented. Signs that it changed—a process that ran
  model requests without a recognizable sign-in or conversation line, an
  unknown sign-in method, unrecognized timestamps, a turn a running process
  never named, or a completed transcript turn without token counts—mark the
  Enterprise account with `!` while it keeps showing the spend it could place,
  add the reason (with the agy version and log file) to its popover, and notify
  once per problem and agy version.
- **Personal** (`oauth-personal`): stages a private copy of the instance's
  `antigravity-oauth-token` (or falls back to the default `agy` Keychain login
  when no T3 Code token exists on a single-account personal workstation) and
  runs `agy usage --json`. Each quota group is a separate pool with its own
  limits and reset times, so each gets its own bar entry: Gemini on the left,
  then Claude/GPT. Both open the account's popover, which lists every pool. The
  statusline and quota gate follow the pool nearest its limit.

## Configuration

CLIProxyAPI comes from the mise environment shared with Pi and the work Claude
launchers: `CLIPROXYAPI_BASE_URL`, `CLIPROXYAPI_MANAGEMENT_KEY`, and (for the
model catalog) `CLIPROXYAPI_API_KEY`. Each profile links its own
`~/.config/ai-usage/config.toml` (see `dotfiles/{personal,work}/ai-usage/config.toml`):

```toml
providers = ["copilot", "llm-hub", "openai", "anthropic"]   # display order
refresh_minutes = 5                                          # optional

[llm-hub]
base_url = "https://llm-hub.docusignhq.com"
api_key_env = "LLM_HUB_API_KEY"                              # default

[antigravity.weekly_budget]                                  # licensed accounts only
usd_per_week = 100
week_starts = "tuesday"                                      # at local midnight
time_zone = "America/Los_Angeles"
```

`providers` chooses what Sketchybar shows. Every other provider is read too
when it is configured here (CLIProxyAPI for its accounts, an API key and
`base_url` for LLM Hub), so a statusline still has usage for a session it
bills; one that is not configured is never contacted. Hidden providers never
notify: an unreachable one (LLM Hub off VPN) simply backs off, and a signed-out
account shows only as `!` in a statusline. Every provider's icon reaches
statuslines through the snapshot's `identities`.

## Which provider bills a harness

A harness bills the provider whose `baseUrls` host matches its endpoint (LLM
Hub, OpenRouter) or, for known Pi providers, the matching provider id. Pointed
at CLIProxyAPI, the requested **model id** chooses the upstream account:
CLIProxyAPI lists Copilot models only with a `copilot/` prefix, while Claude
subscription models use Anthropic ids and ChatGPT models `gpt-*` ids. The
snapshot's `routes` map every catalog model id to its provider (from
`/v1/models` `owned_by`), so statuslines show that account's icon and usage.
Claude Code is served a second catalog in which CLIProxyAPI disguises
non-Anthropic ids as `claude-…` ids (decoded on each request), and Claude Code
reports that id as its model; ai-usage reads both catalogs into the same map.
Unknown model ids show no usage rather than a guess.

On the server, `routing.force-model-prefix: true` guarantees an unprefixed id
never reaches a prefixed credential, which keeps the model id an explicit choice
as more providers share model names.

## Setup and re-authentication

- **Accounts:** sign them in at CLIProxyAPI's dashboard (`<base>/management.html`).
  A provider without an account shows a lock; its popover's **Open CLIProxyAPI…**
  row opens the dashboard.
- **Disabled account:** still polled and shown dimmed in Sketchybar (with a
  **Disabled in CLIProxyAPI** status and **Open CLIProxyAPI…** action in its
  popover), but excluded from statuslines (while another account is routable),
  `usedPercent` quota gating, and sign-in notifications.
- **Signed-out account:** CLIProxyAPI reports `requires_sign_in`, or the provider
  rejects its token. That account shows a lock in Sketchybar beside the others,
  keeps its last numbers, is omitted from statuslines while another account is
  routable, and notifies once (enabled accounts only).
- **Management key rejected:** every CLIProxyAPI-backed provider shows a lock and
  notifies once; it retries by itself once `CLIPROXYAPI_MANAGEMENT_KEY` changes,
  or on **Retry**. A rejected LLM Hub key behaves the same with its own secret.
- **Outages and rate limits** keep the last data (marked stale after three
  refresh intervals) and back off: doubling from one minute to 30, and never
  sooner than a provider's `Retry-After`. One failing account keeps its last
  numbers while the others update. Claude's reset grants are read at most hourly
  per account.
- **A banked limit reset about to expire** notifies once, 2 hours before.

## Several accounts

Each account of a provider gets its own Sketchybar item (`accounts[]` in the
snapshot) with its own compact layout—so a 5-hour + weekly account keeps its
stacked numbers beside a weekly-only or signed-out account—and clicking an
account opens a popover showing only that account's details and **Use reset**
row. An account with several quota pools (personal Antigravity) gets one item per
pool, sharing that popover and separated by a plain gap rather than the `│`
between accounts. CLIProxyAPI rotates requests across accounts, so the provider-level statusline
summary and quota gate (`usedPercent`) still follow the account with the most
headroom.

## Commands

Sketchybar runs the CLI through mise; it is not installed on `PATH`. To inspect
or debug, invoke it the same way:

```sh
mise -C ~/.local/share/dotfiles exec -- bun ~/.local/share/dotfiles/ai-usage/src/cli.ts status
```

```text
refresh [--force] [--provider <id>] [--wait] [--quiet]
snapshot | status
login <id>
reset <id> <reset-id> [--account <auth-index>]
```

`refresh` without `--wait` returns current data immediately when another
refresh holds the lock. `login` opens CLIProxyAPI's dashboard. `reset` spends
one reset of one account (`--account` is required when the provider has several),
always the soonest-expiring one: the popover offers only that one, ChatGPT
re-lists its credits first and refuses a later one, and Claude's claim rejects
unknown or out-of-order grants itself, sparing the hourly grant read. It then
asks CLIProxyAPI to end that account's cooldown, drops the spent reset from
stored data, and refreshes that provider.

## Files

| Path                                 | Contents                                                             |
| ------------------------------------ | -------------------------------------------------------------------- |
| `~/.local/state/ai-usage/state.json` | Last observations per account, backoff, model routes, key problems   |
| `~/.cache/ai-usage/snapshot.json`    | Versioned (`schema: 1`), credential-free contract for every renderer |

Overrides for tests and experiments: `AI_USAGE_CONFIG`, `AI_USAGE_STATE_DIR`,
`AI_USAGE_SNAPSHOT`, `AI_USAGE_NO_NOTIFY=1`.

## Snapshot contract

Top level: `schema`, `generatedAt`, `providers` (the enabled ones, in display
order), `hidden` (the same views for providers read but not shown, only those
with accounts or a key problem), `identities`, and `routes` (`baseUrls` of CLIProxyAPI and `models`, model
id → provider id) when CLIProxyAPI is configured.

`identities` lists every known provider, enabled or not, as `id`, `name`, `icon`,
and `baseUrls`, so a statusline draws the same icon as Sketchybar for whichever
provider bills a session. A provider that is not enabled still gets the
`base_url` of its config section (LLM Hub).

Per provider: `id`, `name`, `icon`, `auth` (`ok`, `signed_out` for missing
configuration or no account, `reauth_required` for a rejected key or when every
account must sign in again), `stale`, `fetchedAt`, `baseUrls` (endpoints a harness
may point at), `usedPercent` (the least-used account's highest unscoped window,
unrounded), `brief` (statusline text for routable accounts—excluding disabled,
signed-out, and unavailable/quota-blocked accounts while another can take
traffic—without reset times: 5-hour then weekly, `73% 26%`, else one number;
multiple routable accounts comma-separated; `!` when no account can be billed,
a trailing ` !` when stale), `briefParts` (the same text in parts; `dim` marks the
weekly % for statuslines to draw faint), `compact` and `popup` (provider-level
fallback for setup/error/empty-account states and `status`, or the single
account's view), and `accounts` (`{ id, compact, popup }` entries, one per account or per quota pool,
with `continuesAccount` on an account's later pools,
rendered individually by Sketchybar; compact text is one-line or a
5-hour/weekly `fraction` with per-line levels, each line with its time to reset
as `73% (2h)` over `26% (3d)`, and a `↻n` suffix; popup rows include optional
`subtitle` plan rows underneath `header` and indented `subdetail` reset rows
underneath window rows). Action rows
carry `reset` (with the reset `id` and the CLIProxyAPI `account`), `login`, or
`retry`, with validated ids. In one-line Sketchybar text, weekly and monthly
limits and dollar budgets add time to reset, as `73% (3d)` (5-hour windows show
the number alone). Times to reset round up; under a week they keep leftover
hours, as `4d21h`, and from a week on they show days alone, as `21d`. LLM Hub's budget is the key's own `max_budget`, else the
user's team-member budget from `/team/info` (what LiteLLM enforces on team keys
by default); the team pool is popover context only. Percentages are % used
(warning above 70%, error above 90%), and can pass 100% where use continues
past a limit (Copilot's paid overage, a spending cap enforced after the fact). A window whose reset time has passed counts
as unused; a used-up window always shows when it recovers, as `100% (2h)`.

## Development

```sh
bun ci --cwd ai-usage
bun run --cwd ai-usage ci   # biome, tsc, bun test
```

Tests use a fake `fetch` (including a fake CLIProxyAPI), temporary state
directories, and recorded notifications; they never contact providers or the
desktop.
