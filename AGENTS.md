# Repository guidance

## Overview

Personal dotfiles managed by mise for two explicit profiles, `personal` and `work`, on three machines: personal macOS, personal Linux, and work macOS. `mise.toml`, the platform and profile configs, committed locks, and `dotfiles/` are canonical.

Layers, lowest to highest precedence: `mise.toml` is shared by every machine; `mise.macos.toml` or `mise.linux.toml` loads automatically from the host OS (`auto_env` in miserc, never part of `MISE_ENV`); `mise.personal.toml` or `mise.work.toml` is the selected profile. Platform files declare no tools (they have no lockfiles): keep every tool in `mise.toml`, with an `os` filter when platform-specific. Scope a profile's single-OS entries with `os` on packages or `variants` on whole-file dotfiles; merge entries cannot be scoped, so they belong in a platform file.

Do not introduce a default profile, username inference, a pre-mise installer, Stow, Ansible, Make, another orchestration layer, or a top-level `scripts/` directory. Prefer native mise declarations and concise TOML tasks; keep genuine tests beside the code or configuration they verify.

The common tool and dotfile layer must remain Linux-compatible. macOS packages, settings, applications, and services stay platform-scoped.

## Layout

- `mise.toml`, `mise.{macos,linux}.toml`, `mise.{personal,work}.toml`, `mise*.lock` — tools, platforms, profiles, bootstrap, tasks, and locks
- `dotfiles/common/` — portable Fish, Neovim, Herdr, and CLI configuration
- `dotfiles/macos/`, `dotfiles/linux/` — platform-only configuration (AeroSpace, SketchyBar, Colima, T3 platform settings)
- `dotfiles/personal/`, `dotfiles/work/` — profile identity, complete agent catalogs, and work-only apps
- `agent-tools/` — Claude Code and agy statuslines, the review model lister, and the work Grafana MCP bridge; runtime code needs no installed dependencies
- `ai-usage/` — single-owner subscription usage service (usage and resets of CLIProxyAPI-held accounts, local Antigravity OAuth/transcripts, plus LLM Hub) that Sketchybar drives and agent statuslines only read
- `docs/migration-parity.md` — parity ledger and accepted tradeoffs
- `docs/cutover.md` — later manual workstation cutover

## Commands

```bash
mise --env personal run status
MISE_ENV=personal mise bootstrap
mise --env work run status
MISE_ENV=work mise bootstrap
mise run validate
mise --env personal run update
```

Never run a workstation bootstrap during repository-only implementation or CI. CI may install bounded dependencies on ephemeral runners but must not alter a login shell, Dock, login items, services, or App Store applications.

Normal bootstrap installs/reconciles without pruning undeclared state or broadly upgrading existing apps. The grouped update task upgrades declared packages explicitly. Dock order and login items are user-owned.

## Testing

Tests should protect meaningful behavior or independently defined contracts, not mirror the implementation.

- Before adding a test, identify the plausible failure it catches and why that failure matters. A test that merely restates the edited code or configuration does not provide independent assurance.
- For declarative configuration, prefer parsing, schema validation, cross-field invariants, and observable effects. Do not duplicate configured values in assertions unless those values implement an independent requirement.
- Negative assertions are appropriate when supported inputs, conditions, or execution paths in the current implementation could produce the forbidden behavior. Do not add “tombstone” tests that only assert deleted code, keys, dependencies, or files remain absent.
- When removing functionality, remove or simplify its obsolete tests. Add or retain coverage only for meaningful behavior that remains, including cleanup or compatibility behavior exercised by the removal.
- A change does not require a new test merely because it changes a file. Running existing tests or validators can be sufficient.

## Neovim and Fish

lazy.nvim is the sole Neovim plugin manager; `lazy-lock.json` is committed. Tree-sitter manages parsers, while mise owns LSP servers, formatters, and linters. Do not add Mason or another plugin manager.

Fish configuration and vendored plugins are symlinked from `dotfiles/common`. Keep secrets only in local `~/.config/fish/conf.d/00-secrets.fish`.

## Agents

Profile-specific complete skill catalogs point directly into the checkout. Claude Code, agy, and Freehand settings are merged, not linked: tracked `settings.json` (Freehand: `config.json`) layers hold enforced keys (including each harness's default model), `settings.defaults.json` seeds preferences only where missing, and runtime state stays untracked. Preserve local Bun locks.

## Commit standards

Commits use `type(scope): message` with scopes `root`, `mise`, `agents`, `nvim`, `mac`, `shell`, or `herdr`.
