# mise development environments

This repository is the canonical configuration for two explicit profiles, `personal`
and `work`, on three machines: personal macOS, personal Linux, and work macOS.

| Layer | Loaded | Owns |
| --- | --- | --- |
| `mise.toml` | Always | Pinned runtimes and every tool (OS-filtered where needed), portable dotfiles, the login shell, and lifecycle tasks |
| `mise.macos.toml` / `mise.linux.toml` | By the host OS (`auto_env`) | Homebrew/App Store or apt packages, macOS defaults, LaunchAgents, and platform-only dotfiles and settings |
| `mise.personal.toml` / `mise.work.toml` | By the selected profile | Identity, agent configuration, complete skill catalog, applications, and credential policy |

Later layers take precedence. The platform layer needs no selection: `auto_env`
(in this checkout's `.miserc.toml` and each installed profile `miserc.toml`) loads
the file for the current OS, and it never appears in `MISE_ENV`. Platform files
declare no tools because they have no lockfiles. The few profile entries that
apply to only one OS use `os` filters (packages) or `variants` (whole-file dotfiles).

Shared, locally authored skills belong in `dotfiles/common/agents/skills/` and are
linked into both profile catalogs with relative symlinks. Edit the shared source
once; profile selection still exposes a complete catalog through `~/.agents`.
These local skills do not need entries in the upstream `.skill-lock.json` files.

## Fresh Install

### Setup required credentials

- Log into Apple account in System Settings (or at least App Store). This is needed for `mas`.

- Log into Bitwarden browser extension

- Copy mise age key from Bitwarden

```bash
mkdir -p ~/.config/mise
pbpaste > ~/.config/mise/age.txt
chmod 600 ~/.config/mise/age.txt
```

- Temporarily copy SSH key from Bitwarden (remove after this repo is cloned, since we'll use Bitwarden desktop app's SSH agent going forward)

```bash
mkdir ~/.ssh
# Copy private key first
pbpaste > ~/.ssh/id_ed25519
chmod 600 ~/.ssh/id_ed25519
# Copy public key first
pbpaste > ~/.ssh/id_ed25519.pub
```

### Finish installation

- Install mise using the [official instructions](https://mise.jdx.dev/getting-started.html). The installer selects the newest stable release at least 24 hours old.

```bash
curl https://mise.run | sh
```

`min_version` in `mise.toml` is a compatibility floor, raised manually only when
required features or fixes change. It is not a CLI pin and Renovate does not
update it. The global `self_update.auto = true` setting keeps workstations current:
mise checks before eligible interactive commands, at most once every seven days
by default (not on shell activation or a background schedule). Both automatic
updates and unpinned `mise self-update` honor mise's release-age policy.
CI pins mise explicitly in `.github/workflows/`. That pin intentionally bypasses
the release cooldown and keeps validation and repository updates on the same CLI.
Workstation auto-updates still honor the release-age policy.

- Clone this repo

```bash
mkdir -p ~/Projects
git clone git@github.com:soodoh/dotfiles.git ~/Projects/dotfiles
cd ~/Projects/dotfiles
~/.local/bin/mise trust
```

- Copy the backed-up age identity file from Bitwarden, then save it with restricted permissions:

```bash
mkdir -p ~/.config/mise
pbpaste > ~/.config/mise/age.txt
chmod 600 ~/.config/mise/age.txt
```

- Apply the dotfiles with an explicit profile first, so native global credentials,
  work proxy/certificate settings, and the profile selector are available before
  bootstrap installs packages:

```bash
mise --env personal dot apply --yes
# Or on the work Mac: mise --env work dot apply --yes
mise bootstrap
```

Global `miserc.toml` now selects the profile for plain `mise bootstrap`; no Fish
profile or `MISE_ENV` export is needed. `mise --env personal bootstrap` (or `work`)
also works when you want to select the profile explicitly.

Run `mise dot apply` and `mise bootstrap` (which applies dotfiles too) from this
checkout, `~/Projects/dotfiles`, not from `~` or through `~/.local/share/dotfiles`.
mise records each `symlink-each` source by the path it was reached through, and the
same file is a different path through the global `conf.d/dotfiles` link
([jdx/mise#16614](https://github.com/jdx/mise/issues/16614)). An apply from a
different directory than the previous one deletes every `symlink-each` link (skill
catalogs and Claude agents), and the next apply from that directory restores them.
`mise run upgrade` already bootstraps from the checkout. The `min_version` floor
includes the fix for the locked-install bug (`No lockfile URL found`) that once
required bootstrapping from outside the checkout.

On macOS, the pre-packages hook installs the pinned Ruby before inspecting
third-party casks. Cask inspection needs Ruby >= 3, but the normal tools phase
runs after packages; macOS's system Ruby is too old. For a read-only status/plan
check before the first bootstrap, run `mise install ruby` from this checkout first.

The shared bootstrap links `dotfiles/common/mise/config.toml` as mise's global
config so bootstrap can use the existing host-specific `gh` login, including
tokens in the macOS Keychain. The credential command must be global: mise ignores
it in a local project config for security reasons.

Mise uses its standard `~/.config/mise` directory, without Fish-specific configuration
overrides. Shared bootstrap links this checkout as `conf.d/dotfiles`, plus the three
committed `mise*.lock` files beside global `config.toml`: folder fragments share the
enclosing global directory's lockfiles. Each explicit profile links its own
`dotfiles/{personal,work}/miserc.toml` as global `miserc.toml`, selecting
`personal` or `work` and enabling `auto_env` before config discovery. There is no default profile
in the checkout. `--env` can override the installed choice, including outside this
repository; project `.miserc.toml` files can override it too.

This makes shared/profile tools, automatic self-updates, and the host-aware GitHub
credential command available to Fish, other shells, and services alike. Task paths
use `vars.dotfiles_root`, resolved from the actual declaring file, so commands run
in the checkout whether it is discovered locally or through its global folder link.

Verify the installed global configuration with `mise settings get self_update.auto`
and `mise config ls` from outside the checkout.

### Updating an existing workstation

After pulling a change to the global mise links, install them once from this
checkout (choose your profile):

```bash
mise --env personal dot apply --yes
# Or: mise --env work dot apply --yes
```

This applies declared dotfiles only, not packages, login shells, or services.
The encrypted values are unchanged, but they load only after these links exist.
Subsequent mise invocations use them automatically. Open a fresh shell to discard
any inherited settings from the old Fish profiles.

If a machine is already rate-limited, install/authenticate `gh` first. The native
global-config link installed by `mise dot apply` lets bootstrap reuse that login;
no `MISE_GLOBAL_CONFIG_FILE` override or new GitHub token is needed. A fresh machine
without `gh` may need to wait for the unauthenticated rate limit to reset before
bootstrap can install it.

### Claude Code

Both profiles install the same mise-pinned Claude Code. On an already configured
Mac, run these from this checkout (use `work` on the work Mac):

```bash
mise --env personal install aqua:anthropics/claude-code
mise --env personal dot apply '~/.config/claude-code/common' '~/.config/claude-code/profile' \
  '~/.claude/settings.json' '~/.claude/skills' '~/.claude/agents' '~/.claude/rules/dotfiles-profile.md'
mise --env personal run configure:terminal-browser-skill
```

Open a fresh Fish shell and run `claude auth login` with the account approved
for that Mac.
Plain `claude` (abbreviated `cc` in Fish) reads everything from its merged settings:
the endpoint and models, the profile's MCP servers (from plugins), and its
permission rules, so IDE extensions, Herdr panes, and `claude -p` behave the same.
Bypass-permissions mode is each profile's default.

| Profile  | Command  | Endpoint and default model |
| -------- | -------- | -------------------------- |
| personal | `claude` | CLIProxyAPI; Opus on the Claude subscription, with curated subscription and Copilot models in `/model` |
| work     | `claude` | CLIProxyAPI; Opus on the Copilot seat, with curated Copilot and Claude subscription models in `/model` |
| work     | `ccl`    | LLM Hub (`LLM_HUB_BASE_URL`, `LLM_HUB_API_KEY`); Opus, with whatever LLM Hub serves in `/model` |

- **CLIProxyAPI** chooses the upstream by model id. `dotfiles/common/claude/settings.json`
  sets `ANTHROPIC_BASE_URL` (mise's `CLIPROXYAPI_BASE_URL`, which a test keeps in
  step) and an `apiKeyHelper` that prints `CLIPROXYAPI_API_KEY`, from the
  environment or, outside a mise shell, from `mise exec`. The helper outranks the
  claude.ai sign-in for model requests. Each profile's `settings.json` sets the
  Opus/Sonnet/Haiku aliases (used by subagents and background tasks): the
  subscription's `claude-*` ids on personal, `copilot/…` ids on work. At each turn
  the `model-router` mod repoints those aliases at the active model's provider, using
  the picker's rows, so subagents and Web Search (which runs on Haiku) follow a
  `/model` switch. An alias typed at `/model` therefore stays on the current provider;
  pick a row to change provider. Its
  `/model` picker is a curated list that replaces the built-in
  one: labels are plain model names (`Opus`, not a provider-qualified id) and each row's description names
  the upstream (`GitHub Copilot`, `Claude subscription`); Fable is subscription-only.
  Personal lists the subscription's rows first.
  Gateway discovery stays off because CLIProxyAPI's Claude Code catalog lists
  hundreds of models (every OpenRouter and ChatGPT model, image models) and `/model`
  has no search. Add rows by their plain CLIProxyAPI ids (`copilot/<model>`)
  when providers ship newer models.
  The common `modelSettings` cap Copilot picker models with `autoCompactWindow`.
  Models that bill input above a threshold at a higher rate (GPT-6.x above 272K,
  Haiku above 100K) are capped at that threshold; others are capped at Copilot's
  reported prompt limit when it is lower than the catalog window. Copilot reports
  current limits only to recent `X-GitHub-Api-Version` values. Claude Code assumes 1M for ids it doesn't recognize
  (GPT, Gemini), and those entries use the exact `copilot/…` id. Claude ids are
  recognized, and Claude Code resolves them to one canonical entry
  (`claude-haiku-5-5`) shared by the Copilot and subscription rows. So the Haiku
  and Sonnet caps also apply to the subscription's Haiku and Sonnet. Check a
  session's window with `/autocompact`.
- **`ccl`** (`dotfiles/work/claude/ccl`, linked at `~/.local/bin/ccl` and
  wrapped by `dotfiles/work/claude/launchers.fish` for Fish completions) passes
  `ccl.settings.json` with `--settings` (merging any caller `--settings`), which
  outranks the user file and a model saved by `/model`: it replaces the endpoint,
  default model, and aliases with LLM Hub's, and its own empty `modelPicker` (the
  highest file that sets one supplies the whole lineup) restores the built-in
  rows. Gateway discovery (`CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY`) then
  lists every model LLM Hub serves after them, named by their LLM Hub ids. The
  built-in Fable row is not served by LLM Hub. Its key travels in
  `ANTHROPIC_AUTH_TOKEN`, which outranks the `apiKeyHelper`. T3 Code's work
  profile exposes it as a second `claudeAgent` instance (`Claude (LLM Hub)`)
  sharing `~/.claude`, so both CLIProxyAPI and LLM Hub are available in T3 Code
  without duplicating secrets or plugins.

A `/model` choice in a plain session lasts until the next apply resets the profile's
default; in `ccl` it lasts for the session.
Settings `env` values overwrite shell exports, and `ccl` removes the model variables
it doesn't set, so the statusline always matches the account that bills the session:
it shows the same provider icon Sketchybar uses, from the
usage snapshot, even for a provider (such as LLM Hub) the bar does not show, in which
case there is no usage number.

Bypass mode runs tools without routine approval prompts; auto mode is disabled.
Deny rules still apply, so Mixpanel mutations and Glean/TWG code search stay blocked on work;
personal YNAB writes run without harness prompts and follow the shared `dotfiles/personal/agents/ynab.md` workflow. Pass `--permission-mode default`
for the same connectors with routine approvals. In Fish, `command cc` still runs the C compiler.

`~/.claude/settings.json` is a regular file that Claude Code, Herdr, Moshi, and
aidev-track all rewrite, so mise merges keys into it rather than linking it (a link
would be replaced by Claude's next save and then block `mise dot apply`). The
common `dotfiles/common/claude/settings.json` and the
profile's `dotfiles/{personal,work}/claude/settings.json` hold the keys mise
enforces on every apply, including the default `model` (objects merge; lists such as permission rules are replaced); `settings.defaults.json` seeds runtime preferences
(effort, theme, editor mode) only where they are missing, so `/config` choices
persist. Hooks are left to their installers
(`configure:claude-hooks`; on work, the final bootstrap hook re-registers the
Jamf-managed aidev-track's hooks). The common file owns the plugins every profile
loads: the marketplace LSP plugins in `enabledPlugins` and the local plugin
directories in `CLAUDE_CODE_PLUGIN_DIRS` (Moshi's, which exists only on macOS and
otherwise shows as not found in `/plugin`, the common MCP and `model-router`
plugins, and the profile plugin). That variable is one string, so a profile adds
plugins through `enabledPlugins` (work's ACM plugins) rather than redefining it. Copy a
runtime change into the tracked file to keep it. A machine whose
`settings.json` still links into the checkout converts with
`mise dot apply '~/.claude/settings.json/shared'` before a full apply. The statusline
shows the billing provider's icon and usage beside the model, then effort, Git
status, and context. Usage comes from the shared [`ai-usage`](ai-usage/README.md)
snapshot that SketchyBar keeps current; through CLIProxyAPI, the session's model
id decides which upstream account's icon and usage appear.
Update Claude through mise, not its self-updater.
Each profile’s tracked skills are linked into `~/.claude/skills` (check `/skills`),
with a profile-specific rule under `~/.claude/rules/`. `dotfiles/{personal,work}/agents/skills`
is the catalog Claude Code and agy share. A skill that depends on Claude Code's own
tools lives in the profile's Claude Code plugin (`dotfiles/{personal,work}/claude/plugin/skills`,
loaded from `~/.config/claude-code/profile/plugin` through `CLAUDE_CODE_PLUGIN_DIRS`,
so a profile switch swaps it with the profile link). Its skills keep their bare names
(`/review-and-fix`) unless another command takes one; `review-and-fix` and work's
`heimdall-loop` are the current ones. Claude's
`review-and-fix` runs its subagents through the shared `review-reader` and
`review-writer` agents in `dotfiles/common/claude/agents` (linked into `~/.claude/agents`)
and picks their models with the `model-router` mod in `dotfiles/common/claude/mods`, which
each profile loads through `CLAUDE_CODE_PLUGIN_DIRS`. The Agent tool accepts only model
aliases, so the mod runs a subagent whose prompt starts with `Model: <id>` on that exact
id; `agent-tools/packages/statusline/src/claude-review-models.ts` lists the ids the
session's picker offers, gated by ai-usage.
Back up or move conflicting local skill files rather than applying with `--force`. Profile switches change the managed
skills and rule, not Claude’s sign-in, session history, or plugin state in the
same macOS user account.

Because the `apiKeyHelper` (or `ccl`'s token) outranks the claude.ai sign-in, Claude
Code does not load claude.ai connectors or offer cloud sessions; MCP servers come
from the profile plugins. Bootstrap and
update install the native Herdr pane-state and Moshi notification hooks into
`~/.claude`.

**MCP access**

- Both profiles reuse the Context7 key from mise. Personal also uses the pinned YNAB
  server, which only reads unless `YNAB_READ_ONLY` is `false`. The macOS-only
  `dotfiles/personal/mise-credentials.toml` sets that, so agents on the Linux server
  can't change YNAB. On macOS all three harnesses share the write workflow in
  `dotfiles/personal/agents/ynab.md` without harness-level `ask` prompts.
- MCP servers ship in plugins loaded through `CLAUDE_CODE_PLUGIN_DIRS`: Context7 in
  `dotfiles/common/claude/plugin/.mcp.json`, the rest in each profile plugin's
  `.mcp.json`. Their tools are named `mcp__plugin_<plugin>_<server>__<tool>`
  (`mcp__plugin_profile-skills_ynab__…`), which permission rules must use; a test
  checks every rule names a server a loaded plugin defines.
- On work, authenticate Glean and Slack from `/mcp`. Slack uses Docusign's approved
  Slack app (client ID and callback port 3881 in the plugin's `.mcp.json`). Mixpanel
  is temporarily disabled: `deniedMcpServers` (which needs the plugin-qualified
  name `plugin:profile-skills:mixpanel`) keeps Claude from loading it, and
  agy has `disabled: true`. To re-enable it, set Claude's list to `[]`, and set agy's flag to `false`. A merge never removes keys,
  so deleting Claude's or agy's entry would leave the old value in place. Azure and
  Azure Test retain separate logins and read-only mode; Grafana dev/prod retain
  their existing bridge and write access. Azure DevOps keeps the existing PAT
  and pipeline capabilities, and Figma uses the work API key.
- Work settings use native Claude deny rules for [documented Mixpanel mutations](https://docs.mixpanel.com/docs/mcp#available-tools),
  not an allowlist. New tools can be available unless a deny rule or the
  server's own access controls block them. These rules apply to the configured
  Mixpanel connector, not shell access. Both agents use the same work routing
  guidance in `dotfiles/work/agents/work-services.md`. ACM still owns native
  1DS/Heimdall registration; check `/mcp` and `/skills` after `update:acm`.

**Google Workspace on the work Mac**

Register each service once using Claude’s native user-scope OAuth storage.
Run from a fresh work-profile shell with mise credentials loaded. The task uses
`GWS_MCP_CLIENT_SECRET` without passing its value on the command line. It does
not overwrite an existing server; if one needs replacement, inspect it and use
`claude mcp remove --scope user <name>` before rerunning.

```fish
for server in gws-calendar gws-gmail gws-docs gws-sheets gws-slides
    mise --env work run configure:claude-workspace "$server"
end
```

In a work Claude session, use `/mcp` to authorize each service separately. The OAuth app must
allow `http://localhost:8080/callback`; connect one service at a time so they don't
compete for port 8080. Gmail requests only `gmail.readonly`. The other servers
request event or document read/write scopes, plus calendar-list lookup for
Calendar. Check the consent screen before granting scopes. Claude stores the
registrations locally; personal settings deny these five server names
if you use both profiles on the same macOS account.

### Antigravity CLI (agy)

Both profiles install the same mise-pinned `agy` (`http:agy`; Renovate cannot see
its build-stamped archives, so `python3 mise.lock.py update-manual` bumps it in a
separate weekly PR that the T3 PR workflow reviews and merges).
`AGY_CLI_DISABLE_AUTO_UPDATE` keeps its self-updater from replacing the locked binary.
On an already configured Mac (use `work` on the work Mac):

```bash
mise --env personal install http:agy npm:@upstash/context7-mcp
mise --env personal dot apply '~/.gemini/antigravity-cli/settings.json' \
  '~/.gemini/config/mcp_config.json' '~/.gemini/config/skills' '~/.gemini/GEMINI.md'
mise --env personal run configure:agy-hooks
```

To remove copies of deleted or renamed skills, run a separate prune (again with
`work` on the work Mac). `--prune` cannot be combined with targets, so this
applies every dotfile, not only the agy ones:

```bash
mise --env personal dot apply --prune
```

Antigravity uses native Google OAuth directly (no CLIProxyAPI):

- **Sign-in & T3 Code.** On personal machines (and self-hosted T3 Code), sign in
  with your personal Google account (`agy login` for terminal use and/or T3
  Code's `antigravity` instance with `authMethod: "oauth-personal"`). On work,
  Antigravity is used through T3 Code with two isolated instances—`antigravity`
  (`oauth-business`, Docusign Enterprise) and `antigravity-personal`
  (`oauth-personal`)—both setting `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` so their
  OAuth tokens stay in separate files under `~/.t3/userdata/providers/antigravity/`
  rather than colliding in the macOS Keychain.
- **Models.** Native OAuth exposes your account's full model catalog (Gemini 4,
  Gemini Helium, Claude 5.5, Orchestrator, effort levels, and real context windows). `/model`
  and the saved `model` use the label (`Gemini 4 Neon (High)`); `--model` takes
  the slug `agy models` prints (`gemini-4-neon-high`). Each profile's
  `dotfiles/{personal,work}/antigravity/settings.json` owns `model`, so every
  bootstrap resets agy to the profile's default.
- **Permissions.** `toolPermission: "always-proceed"` matches Claude's bypass mode;
  `ask` and `deny` rules still apply in the TUI (not in `agy -p`). Personal YNAB
  writes run without `ask` prompts (following the shared `dotfiles/personal/agents/ynab.md`
  workflow). Work hides Glean's `code_search` and Mixpanel's mutation tools with
  `disabledTools` (which applies in both TUI and `-p` mode).
- **MCP servers** merge from `dotfiles/common/antigravity/mcp_config.json`
  (Context7, through its stdio server so the key comes from the environment),
  the Linux platform layer `dotfiles/linux/antigravity/mcp_config.json` (wired from
  `mise.linux.toml` to enforce `YNAB_READ_ONLY="true"`), and the profile's
  `mcp_config.json` into `~/.gemini/config/mcp_config.json`, which T3 Code also
  symlinks into each Antigravity instance. agy
  does not expand `${VAR}`; stdio servers inherit agy's environment, shell-wrapped
  servers expand their own env vars (Azure, Grafana, Azure DevOps), and
  `mcp-remote` bridges Krew (`--no-oauth` + `Krew-Require-Approval: false`), direct
  Slack (`mcp.slack.com` on port 3881), and all five Google Workspace servers (port
  8080, matching Claude's explicit OAuth scopes) while expanding `${VAR}`
  in-process. Because all five Google Workspace servers share callback port 8080,
  sign into them one at a time on a fresh machine (once tokens are cached under
  `~/.mcp-auth`, they start together cleanly). ACM owns the `1ds` Heimdall server
  (`ds-heimdall-1ds`) for both Claude and agy; only Freehand keeps a manual
  `heimdall` entry for the same endpoint. Azure and Azure Test
  narrow `azmcp` via `--namespace` to the same six tools across all three harnesses.
- **Skills and rules** are Claude's: the profile catalog is copied as regular files
  into `~/.gemini/config/skills` via `[dotfile_groups.agy-skills]` (agy blocks
  `read_file` on symlinks pointing outside `~/.gemini/`), and `~/.gemini/GEMINI.md`
  is copied from the profile's shared rule (`dotfiles/personal/agents/ynab.md` or
  `dotfiles/work/agents/work-services.md`, symlinked by T3 Code as well). Pass
  `--prune` to `mise dot apply` (or `--prune-dotfiles` to `mise bootstrap`, wired
  into `mise run upgrade`) to remove copies of deleted or renamed skills. ACM's
  `update:acm` also installs the `1ds` plugin
  (skills, agents, and `ds-heimdall-1ds` MCP) into `~/.gemini/config/plugins/1ds`.
  Harness-specific skills (`review-and-fix`, `heimdall-loop`) have no agy copy.
- **Hooks and statusline.** `configure:agy-hooks` (bootstrap and update) installs
  Herdr entries into `~/.gemini/config/hooks.json` beside aidev-track's,
  and writes a local Herdr `agy.toml` detection override so pending background tasks
  and subagents keep the pane marked working.
  The statusline (`agent-tools/packages/statusline/src/agy-statusline.ts`)
  reads `antigravity` usage from the `ai-usage` snapshot, strips the redundant
  effort suffix from the model name when `model.effort` is shown, and renders
  effort, Git, and context.

### Freehand

Both profiles install the same mise-pinned [Freehand](https://github.com/microsoft/FreeHand)
(`pipx:freehand-ai`, an alpha). On an already configured Mac (use `work` on the work Mac):

```bash
mise --env personal install pipx:freehand-ai
mise --env personal dot apply '~/.freehand/config.json' '~/.freehand/AGENTS.md'
```

No `freehand login` is needed: it reads `CLIPROXYAPI_API_KEY` from the mise environment.
Freehand has no sandbox and no approval prompts.

- **Settings.** Freehand rewrites `~/.freehand/config.json` (`/model`, folder trust,
  Settings), so mise merges `dotfiles/common/freehand/config.json` and the profile's
  `dotfiles/{personal,work}/freehand/config.json` into it. A `/model` choice becomes the
  default until the next apply. Servers added with `freehand mcp add` are kept.
- **Models.** Its `gateway` points at CLIProxyAPI and picks the API from the model id:
  `claude-` uses Messages, `gemini-` Chat Completions, and the rest Responses. Both
  profiles default to Opus on Copilot. The `cliproxyapi` connection's `models` list limits
  `/model` to those, but only while its `config.gateway` equals the top-level `gateway`.
  `freehand models` still lists everything CLIProxyAPI serves. `model_options` holds
  their limits: the Copilot caps for GPT-6.2 Astra, Neon, and Helium from Claude Code's
  `modelSettings`, CLIProxyAPI's catalog window for Opus 5.6, and published limits for
  the OpenRouter models, whose catalog entries are wrong.
- **Which models.** Freehand's minimal prompt helps some models and hurts others, so the
  list follows [its paper](https://arxiv.org/abs/2612.02442) (v2, 9 December 2026): models
  it improved, or their successors, chosen from Claude Code's Copilot rows and, on
  personal, the OpenRouter models Pi used to enable. Scores are Terminal-Bench 4,
  Freehand against the model's own harness:

  | Measured model | Freehand | Own harness | Offered here |
  | -------------- | -------- | ----------- | ------------ |
  | Claude Opus 5.5 | 61.9% | 54.9% | Opus 5.6 (Copilot), Opus 5.5 (OpenRouter) |
  | GPT-6 Astra | 57.1% | 54.6% | GPT-6.2 Astra (both) |
  | Gemini 4 Carbon | 57.1% | 49.5% | Gemini 4 Neon (both), Gemini Helium (Copilot) |
  | Claude Sonnet 5.5 | 34.9% | 41.6% | no Sonnet |
  | GPT-6 Sol | 29.2% | 34.9% | no Sol |
  | DeepSeek V4.1 Flash | 23.8% | 28.9% | no DeepSeek |

  Opus 5.6, GPT-6.2 Astra, Neon, and Helium are inferred, not measured; Neon and Helium
  stand in for Carbon. Freehand 0.2.0 sends no reasoning effort for Helium, so `/effort`
  does nothing there. Argon, Hydrogen, Haiku, Kimi, and Ergo have no Freehand results and
  are left out. A model's general benchmark score does not settle it: Sonnet 5.5 outscores
  GPT-6 Astra in [Vals' single-harness runs](https://www.vals.ai/benchmarks/terminal-bench-4).
- **MCP.** The model runs `freehand mcp tools|call <server>` in bash instead of loading
  tool schemas. The servers match Claude Code's, plus `heimdall`, which Claude gets from
  ACM. Freehand has no per-server disable or per-tool deny, so Mixpanel is left out and
  Glean's `code_search` is discouraged only by `work-services.md`. It does not
  expand `${NAME}` in `url`, `command`, or `args`. `persistent` keeps a stdio server
  running for five idle minutes instead of starting it on every call, but hides startup
  errors: if a server "did not start in time", run its command directly to see why.
- **MCP sign-in.** Glean opens the browser on its first call. Slack and Google Workspace
  go through `mcp-remote`, because Freehand's own OAuth redirects to `127.0.0.1` rather
  than the registered `localhost` callbacks. They share `~/.mcp-auth` with agy; on a
  fresh machine sign in to the Workspace servers one at a time, for example with
  `freehand mcp tools gws-calendar`.
- **Skills and rules.** Freehand reads the profile's skills from `~/.agents/skills`, and
  `~/.freehand/AGENTS.md` links the same profile rule as Claude Code's. Skills
  that ship in Claude Code's plugins, including ACM's, are not loaded.

### Browser automation (terminal-browser)

Both macOS profiles use the upstream `terminal-browser` skill bundled with
the mise-pinned browser. Renovate updates the browser pin and lock, so the skill
and CLI stay in sync. See [Herdr browser setup](dotfiles/common/herdr/README.md#browser-panes-macos)
for installation and usage.

### Other Manual Steps

- Authenticate with Bitwarden desktop app & enable SSH agent. Then delete the temporary SSH keys we used to clone this repo initially: `rm ~/.ssh/id_ed25519*`
- In **System Settings > Privacy & Security > Accessibility**, grant access to:
    - Aerospace
    - Borders
    - Lunar
- Sign in to Nextcloud and enable **Open on Login**.
- Configure Tailscale on either macOS profile:
    - Mise installs the Homebrew CLI. On a fresh workstation, run `mise run tailscale:deploy` locally to install the root daemon outside Homebrew.
    - Authenticate once with `tailscale up` (add `--login-server=https://headscale.example.com` when using Headscale), then enable inbound Tailscale SSH and non-root Tailscale Serve control with `sudo tailscale set --ssh --operator="$USER"` (`configure:tailscale-operator` also checks this during `bootstrap`/`update` and skips `sudo` once set).
    - See [Tailscale deployment](dotfiles/macos/tailscale/README.md) for details.
- Configure T3 Code desktop access on either macOS profile:
    - Add **T3 Code (Beta)** to **System Settings > General > Login Items** (login items are user-owned, so mise does not manage them) so the Mac stays online in the T3 Code iOS app whenever awake.
    - Both macOS profiles merge `serverExposureMode: "local-only"` and `tailscaleServeEnabled: true` into `~/.t3/userdata/desktop-settings.json`, keeping the local server on loopback behind Tailscale Serve HTTPS. Pair each Mac's Tailscale HTTPS QR code from **Settings > Sharing & access** in the iOS app.
- Open Amphetamine:
    - Launch Amphetamine at Login
    - Hide Amphetamine in the Dock
    - Allow display sleep
    - End session if battery is below 10%
- Authenticate with `gh` CLI: `gh auth login`
    - Where do you use GitHub? `GitHub.com`
    - What is your preferred protocol for Git operations on this host? `SSH`
    - Generate a new SSH key to add to your GitHub account? `No`
    - How would you like to authenticate GitHub CLI? `Login with a web browser`
- Sign in to upstream accounts at CLIProxyAPI's dashboard (`<base>/management.html`).

### Manual steps for Work macOS

- In Zen/Firefox, open **Settings > Network Settings > Settings**, select **Manual proxy configuration**, set **HTTP Proxy** to `127.0.0.1` port `1056`, enable **Also use this proxy for HTTPS**, and save.
- Authenticate TWG: `twg login`
- Create isolated Azure CLI profiles. Bare `az` and the read-only `azure-test` MCP use the development profile; the read-only `azure` MCP uses the production profile. Run these after bootstrap from a fresh work-profile shell so mise has decrypted `AZURE_DEV_TENANT_ID`, `AZURE_PROD_TENANT_ID`, and `AZURE_SUBSCRIPTION_ID`:

  ```bash
  mkdir -p ~/.azure/dev/.azure ~/.azure/prod/.azure

  AZURE_CONFIG_DIR="$HOME/.azure/dev/.azure" \
    az login --tenant "$AZURE_DEV_TENANT_ID"
  AZURE_CONFIG_DIR="$HOME/.azure/dev/.azure" \
    az account set --subscription "GitHub Billing - Builders and Partners"

  AZURE_CONFIG_DIR="$HOME/.azure/prod/.azure" \
    az login --tenant "$AZURE_PROD_TENANT_ID"
  AZURE_CONFIG_DIR="$HOME/.azure/prod/.azure" \
    az account set --subscription "$AZURE_SUBSCRIPTION_ID"
  ```

  Sign-in frequency policy expires these logins, and only an interactive sign-in renews them. The `azure-auth` launch agent checks both profiles at login, on wake, and every 15 minutes, and shows a dialog when one has expired. **Sign in** opens the browser and keeps each profile's default subscription; **Later** waits an hour. Network failures and idle sessions never prompt. Check or sign in by hand with `mise run azure:status` and `mise run azure:login [dev|prod]`; logs are in `~/Library/Logs/azure-auth*.log`.

- Install ACM ([Agent Capability Manager CLI](https://github.docusignhq.com/FrontEndShared/agent-capabilities#installation)) on the work Mac, then explicitly install or refresh the 1DS plugin:

```bash
mise --env work run update:acm
```

- The work profile includes Google Cloud CLI for MSF GKE authentication. Install the
  self-updating internal `msf-cli` if it is not already present, then authenticate it as needed:

  ```bash
  curl -sSL https://artifactory.docusigntest.com/artifactory/github-releases-local/msf-cli/install.sh | zsh
  # Packages come from mise; ask MSF only to configure cluster access.
  msf-cli setup-workstation --step kubeconfig
  msf-cli login --resource keyvault --system-name ipg-engagements
  ```

## Validation

Run fast syntax, policy, and unit checks during normal iteration, or the full suite before merging:

```bash
mise run validate:fast
mise run validate:integration
mise run validate
```

## Workstation cleanup

`mise bootstrap` installs and reconciles; it does not prune. Once the desired
versions are installed, select your workstation profile and run:

```bash
mise run cleanup:plan  # read-only: preview removals, blockers, and service changes
mise run cleanup       # pause blockers, prune, verify, then refresh stale services
```

On macOS, run apply **locally at the Mac, not over SSH or with sudo**. From Fish
or Herdr it opens a separate Ghostty maintenance window that does not start the
login shell. Save open work and stop important Docker workloads before
confirming there. Apply closes blocking Homebrew Fish shells (`SIGHUP`),
terminates other same-user blocking processes (`SIGTERM`, excluding cleanup
itself and its ancestors) after listing them and confirming, and restarts stale
Herdr servers; restored layouts do not preserve live pane jobs. A current Herdr
server stays running. Opening the maintenance window does **not** mean cleanup
succeeded. The window reports the result and waits for Enter before closing, so
there is time to read warnings and errors.

Apply pauses running managed services only when they hold a planned removal
open. Other services with stale executables restart after verified pruning;
current services that do not block a removal stay running. This covers
AeroSpace, SketchyBar, Borders, Colima/Lima, and the work-only GOST
proxy. The root Tailscale daemon is outside Homebrew and is not restarted
by cleanup. Colima is shut down gracefully. Cleanup attempts to restore
stopped services even if pruning fails, and reports any removals still pending.
It does not start unloaded services, signal root/other-user processes or its own
ancestors, or kill unrelated processes. Avoid starting apps or installs during
cleanup.

Cleanup forgets stale mise config records, prunes unused tool versions and cache
files, and, on macOS, removes undeclared Homebrew formulae, unchanged mise-owned
casks, and native `brew cleanup` candidates. Declare any formula you intend to
keep. Packages are not pruned if an unhandled process remains or a retained pipx
environment still needs an old Python. Linux retains the preflight-only behavior:
cleanup does not stop processes or restart services there.

## Updates

For routine workstation upgrades, run locally on a Mac. The installed `miserc.toml`
selects the profile, so no `--env` is needed:

```bash
mise run upgrade
```

This runs `mise --raw bootstrap --upgrade --prune-dotfiles --yes`, offers to refresh the managed Tailscale
daemon if its source binary changed, and runs `brew update` when Homebrew is
installed so cleanup sees current tap metadata. Plain `mise bootstrap --upgrade`
does not refresh the daemon or Homebrew's local taps. `mise run cleanup` also
leaves both alone.

The separate `mise run update` task refreshes repository dependencies, locks,
skills, plugins, and packages. It isn't needed for routine workstation upgrades.
The weekly repository-updates job refreshes TWG's committed work skills after
updating its CLI pin and locks. It installs only the pinned binary, runs
`twg skills install --local --yes --no-prune` in a disposable directory with an
isolated HOME and no credentials, and copies only the TWG skills into the work
catalog. Machine-specific install metadata is discarded. The CLI bump and skills
land in the same PR; bootstrap only deploys those committed files.

The work profile deliberately carries only what that signed-out export provides;
TWG installs its other skills only with saved Atlassian credentials. As of TWG
1.6.2 the export holds `twg`, `twg-confluence`, `twg-jira`, and `twg-setup`, and
drops `twg-agentic-search`, `twg-artifacts`, `twg-code-review`,
`twg-context-discovery`, `twg-engineering-work`, `twg-jira-resolve-merged-work`,
`twg-operational-health`, `twg-responsibility-routing`, `twg-space-creation`,
and `twg-status-rollups`. The vendored skills still refer to them (and to
`twg-loom`). Those references are expected, and the missing skills are not a
defect in an update PR: leave the vendored files exactly as exported. The `twg`
skill tells agents to load only listed companions and otherwise use `twg help`.

`dotfiles/work/agents/twg-skills.json` records the exporting CLI version and a
content digest. Validation detects version/content drift; unchanged snapshots
are a no-op. Explicit work-profile grouped updates also reconcile this snapshot.
To refresh it separately after changing the pin:

```bash
mise --env work install --locked http:twg
mise --env work run update:twg-skills
```

After intentional tool changes, refresh the committed lockfiles on Linux:

```bash
mise run lock
```

Until then, mise refuses to start other tasks because a declared tool has no lock
entry. `mise run lock` and `mise run validate:locks` load no config tools, so
both still run.

The weekly repository-updates job also refreshes all mise locks. These explicit
refreshes may select newer archive builds for an unchanged tool version (for
example, a new Python standalone build date).

`mise run validate:locks` is read-only and works on Linux and macOS. It checks
committed requests, backends and backend options with mise's offline resolver,
plus required platform URLs and SHA-256 metadata, including private Python
runtimes. Explicit HTTP archive URLs must match their declarations; offline
validation supports literal URLs and `{{ version }}` templates, using the locked
version. Atuin's unavailable Intel macOS archive is exempt. Validation does not
re-resolve upstream artifacts: an older pinned build is not an invalid lock just
because a newer build exists. CI still installs with `--locked` and provenance
verification enabled; offline structural checks do not verify archive signatures.

## Changing encrypted environment variables

Ensure `~/.config/mise/age.txt` was setup, per the fresh install instructions.

Encrypted environment values are workstation-only native global configuration:

| Source in this checkout | Installed global path |
| --- | --- |
| `dotfiles/common/mise/credentials.toml` | `~/.config/mise/conf.d/credentials.toml` |
| `dotfiles/personal/mise-credentials.toml` | `~/.config/mise/config.personal.toml` |
| `dotfiles/work/mise-credentials.toml` | `~/.config/mise/config.work.toml` |

Each macOS profile links only the shared credential file (from `mise.macos.toml`)
and its own profile overlay (an `os = "macos"` variant). Linux links none, so
containers and headless Linux hosts need no `age.txt`. The work file also owns its proxy and certificate
environment. `age.strict = true` remains enabled: macOS workstations fail closed
on missing or invalid identities, inside and outside the checkout, without Fish
exports. The separate global `config.toml` remains settings-only and supplies
the host-aware GitHub credential command.

A fresh dependency checkout does not load these workstation files. Renovate (trusted
or safe mode) and CI can generate locks without an age identity, decryption overrides,
or changes to Mend's runner. The repository lock helper also isolates staged generation
from workstation-global tools, profiles, and credential files. Never provide the age
identity to Renovate or CI.

Edit encrypted values in their source file, not the dependency manifests:

```bash
mise set --file dotfiles/personal/mise-credentials.toml --age-encrypt --prompt SOME_API_KEY
# For shared or work values, use the corresponding source path above.
```
