#!/usr/bin/env python3
"""Herdr terminal-browser launcher and Pi skill configuration."""

from __future__ import annotations

import errno
import json
import os
import secrets
import shutil
import subprocess
import sys
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import NoReturn, TextIO

SCRIPT = Path(__file__).resolve()
REPO = SCRIPT.parents[3]
VALID_MODES = frozenset({"configure-skill", "tab", "split", "open", "open-link"})


class BrowserError(RuntimeError):
    """Expected user-facing launcher failure."""


@dataclass(frozen=True)
class Host:
    run: Callable[..., subprocess.CompletedProcess[str]] = subprocess.run
    execve: Callable[[str, Sequence[str], Mapping[str, str]], NoReturn] = os.execve
    which: Callable[..., str | None] = shutil.which
    environ: Mapping[str, str] | None = None
    cwd: Callable[[], str] = os.getcwd
    home: Callable[[], Path] = Path.home
    script: Path = SCRIPT
    repo: Path = REPO
    stdout: TextIO | None = None
    stderr: TextIO | None = None

    def env(self) -> dict[str, str]:
        return dict(os.environ if self.environ is None else self.environ)


DEFAULT_HOST = Host()


def quote_for_sh_and_fish(value: str) -> str:
    """Quote a single argument so both POSIX sh and Fish parse it identically."""
    parts = ["'"]
    for char in value:
        if char == "'":
            parts.append("'\\''")
        elif char == "\\":
            parts.append("'\\\\'")
        else:
            parts.append(char)
    parts.append("'")
    return "".join(parts)


def _state_dir(env: Mapping[str, str], home: Path) -> Path:
    xdg = env.get("XDG_STATE_HOME", "")
    return Path(xdg) if xdg.startswith("/") else home / ".local/state"


def _mise_bin(env: Mapping[str, str], host: Host) -> str:
    if env.get("MISE_BIN"):
        return env["MISE_BIN"]
    found = host.which("mise", path=env.get("PATH"))
    return found if found else str(host.home() / ".local/bin/mise")


def _mise_which(tool: str, env: Mapping[str, str], host: Host) -> str:
    try:
        result = host.run(
            [_mise_bin(env, host), "-C", str(host.repo), "--no-env", "--no-hooks", "which", tool],
            capture_output=True,
            text=True,
            check=False,
            env=env,
        )
    except OSError as error:
        raise BrowserError(f"Install {tool} with mise first.") from error
    path = result.stdout.strip()
    if result.returncode or not path:
        raise BrowserError(f"Install {tool} with mise first.")
    return path


def _has_declined_skills(choice: Path) -> bool:
    try:
        return "no" in choice.read_text().splitlines()
    except OSError:
        return False


def _validate_web_url(url: str) -> str:
    if (url.startswith("http://") and len(url) > len("http://")) or (
        url.startswith("https://") and len(url) > len("https://")
    ):
        return url
    raise BrowserError("Expected an HTTP(S) link.")


def _clipboard_url(env: Mapping[str, str], host: Host) -> str | None:
    """Return the clipboard contents when they are exactly one HTTP(S) URL."""
    try:
        result = host.run(
            ["/usr/bin/pbpaste"], capture_output=True, text=True, check=False, env=env
        )
    except OSError:
        return None
    text = result.stdout.strip() if result.returncode == 0 else ""
    if not text or any(char.isspace() for char in text):
        return None
    try:
        return _validate_web_url(text)
    except BrowserError:
        return None


def _require_env(env: Mapping[str, str], key: str, description: str) -> str:
    value = env.get(key, "")
    if not value:
        raise BrowserError(f"missing {description}")
    return value


def _notify_failure(message: str, mode: str, env: Mapping[str, str], host: Host) -> None:
    if mode in {"open", "configure-skill"}:
        return
    herdr = env.get("HERDR_BIN_PATH", "")
    if not herdr:
        return
    try:
        host.run(
            [herdr, "notification", "show", "Herdr browser", "--body", message],
            capture_output=True,
            text=True,
            check=False,
            env=env,
        )
    except OSError:
        pass


def _configure_skill(env: Mapping[str, str], choice: Path, host: Host) -> int:
    browser = _mise_which("terminal-browser", env, host)
    browser_path = Path(browser)
    if browser_path.parent.name == "bin" and browser_path.name == "terminal-browser":
        skill = browser_path.parents[1] / "skills/default/terminal-browser"
    else:
        skill = browser_path / "skills/default/terminal-browser"
    home = host.home()
    targets = [
        home / ".pi/agent/skills/terminal-browser",
        home / ".claude/skills/terminal-browser",
    ]
    if not (skill / "SKILL.md").is_file():
        raise BrowserError(f"Missing bundled skill: {skill}")
    for target in targets:
        if target.exists() and not target.is_symlink():
            raise BrowserError(f"Refusing to replace {target}")
    # The CLI otherwise installs into ~/.agents/skills on first use.
    if not choice.exists() and not choice.is_symlink():
        created = False
        try:
            choice.parent.mkdir(parents=True, exist_ok=True)
            try:
                fd = os.open(choice, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
            except OSError as error:
                if error.errno != errno.EEXIST:
                    raise
            else:
                created = True
                with os.fdopen(fd, "w") as handle:
                    handle.write("no\n")
        except OSError as error:
            if created:
                try:
                    choice.unlink()
                except OSError:
                    pass
            raise BrowserError(f"Could not write {choice}.") from error
    if not _has_declined_skills(choice):
        raise BrowserError(
            "Run terminal-browser setup and decline agent skill installation."
        )
    for target in targets:
        _atomic_symlink(target, skill)
    return 0


def _atomic_symlink(target: Path, destination: Path) -> None:
    temp = target.parent / f".{target.name}.{os.getpid()}.{secrets.token_hex(4)}.tmp"
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        temp.symlink_to(destination)
        os.replace(temp, target)
    except OSError as error:
        try:
            temp.unlink()
        except OSError:
            pass
        raise BrowserError(f"Could not link {target}.") from error


def _run_herdr(
    herdr: str,
    args: Sequence[str],
    env: Mapping[str, str],
    host: Host,
    error_message: str,
) -> str:
    try:
        result = host.run(
            [herdr, *args],
            capture_output=True,
            text=True,
            check=False,
            env=env,
        )
    except OSError as error:
        raise BrowserError(error_message) from error
    if result.returncode:
        raise BrowserError(error_message)
    return result.stdout


def _extract_pane_id(raw_json: str, container_key: str, error_message: str) -> str:
    try:
        payload = json.loads(raw_json)
        pane_id = payload["result"][container_key]["pane_id"]
    except (ValueError, KeyError, TypeError) as error:
        raise BrowserError(error_message) from error
    if not isinstance(pane_id, str) or not pane_id:
        raise BrowserError(error_message)
    return pane_id


def run_mode(mode: str, *, host: Host = DEFAULT_HOST) -> int:
    if mode not in VALID_MODES:
        raise BrowserError(
            "Expected configure-skill, tab, split, open, or open-link."
        )
    env = host.env()
    choice = _state_dir(env, host.home()) / "terminal-browser/skills-choice"

    if mode == "configure-skill":
        return _configure_skill(env, choice, host)

    # Upstream otherwise installs agent skills automatically on first launch.
    if not _has_declined_skills(choice):
        raise BrowserError("Run mise run configure:terminal-browser-skill first.")

    browser = _mise_which("terminal-browser", env, host)

    if mode in {"open", "open-link"}:
        url = "about:blank"
        if mode == "open-link":
            url = _validate_web_url(env.get("DOTFILES_HERDR_BROWSER_URL", ""))
            env.pop("DOTFILES_HERDR_BROWSER_URL", None)
        env["TERMINAL_BROWSER_NO_TELEMETRY"] = "1"
        try:
            host.execve(browser, [browser, "open", "--no-merge", url], env)
        except OSError as error:
            raise BrowserError("Could not launch terminal-browser.") from error
        return 0

    herdr = _require_env(env, "HERDR_BIN_PATH", "Herdr binary")
    _require_env(env, "HERDR_SOCKET_PATH", "Herdr socket")

    if mode == "tab":
        workspace = _require_env(env, "HERDR_ACTIVE_WORKSPACE_ID", "workspace")
        url = _clipboard_url(env, host)
        if url:
            # A plugin pane runs argv directly in a fresh PTY; the URL is never shell input.
            _run_herdr(
                herdr,
                [
                    "plugin",
                    "pane",
                    "open",
                    "--plugin",
                    "dotfiles.browser-links",
                    "--entrypoint",
                    "browser",
                    "--workspace",
                    workspace,
                    "--focus",
                    "--env",
                    f"DOTFILES_HERDR_BROWSER_URL={url}",
                ],
                env,
                host,
                "Could not open the link in a browser tab.",
            )
            return 0
        output = _run_herdr(
            herdr,
            [
                "tab",
                "create",
                "--workspace",
                workspace,
                "--cwd",
                host.cwd(),
                "--label",
                "Browser",
                "--focus",
            ],
            env,
            host,
            "Could not create a browser tab.",
        )
        pane = _extract_pane_id(
            output, "root_pane", "Could not identify the new tab pane."
        )
    else:
        active_pane = _require_env(env, "HERDR_ACTIVE_PANE_ID", "pane")
        output = _run_herdr(
            herdr,
            ["pane", "split", active_pane, "--direction", "right", "--focus"],
            env,
            host,
            "Could not create a browser split.",
        )
        pane = _extract_pane_id(output, "pane", "Could not identify the new split pane.")

    pane_cmd = f"python3 {quote_for_sh_and_fish(str(host.script))} open"
    _run_herdr(
        herdr,
        ["pane", "run", pane, pane_cmd],
        env,
        host,
        "Could not start the browser in the new pane.",
    )
    print(pane, file=host.stdout or sys.stdout)
    return 0


def main(argv: Sequence[str] | None = None, *, host: Host = DEFAULT_HOST) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    mode = args[0] if args else ""
    try:
        return run_mode(mode, host=host)
    except BrowserError as error:
        message = str(error)
        print(f"Herdr browser: {message}", file=host.stderr or sys.stderr)
        _notify_failure(message, mode, host.env(), host)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
