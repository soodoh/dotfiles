"""Guard Herdr-owned plugin state, link repository plugins, and refresh pins without running plugin code."""

import argparse
import hashlib
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import tomllib
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from pathlib import Path

CONFIG = Path(__file__).resolve().parents[3] / "mise.toml"
BRANCH = "refs/heads/main"
SHA = re.compile(r"[0-9a-f]{40}")
RELEASE = re.compile(r"v[0-9]+\.[0-9]+\.[0-9]+")


@dataclass(frozen=True)
class Plugin:
    id: str
    repo: str
    pin_key: str
    binary: str
    prerequisites: tuple[str, ...]
    systems: tuple[str, ...]

    @property
    def managed_name(self):
        # Herdr: readable plugin ID plus the first six SHA-256 bytes.
        return f"{self.id}-{hashlib.sha256(self.id.encode()).hexdigest()[:12]}"

    @property
    def url(self):
        return f"https://github.com/{self.repo}.git"


NOTIFIER = Plugin(
    "herdr-focus-notify",
    "yankewei/herdr-focus-notify",
    "herdr_focus_notify_ref",
    "target/release/herdr-focus-notify",
    ("cargo", "alerter", "xcrun"),
    ("Darwin",),
)
SESH = Plugin(
    "fullerzz.sesh",
    "fullerzz/herdr-plugin-sesh",
    "herdr_sesh_ref",
    "bin/herdr-sesh",
    ("go",),
    ("Darwin",),
)
PLUGINS = (SESH, NOTIFIER)
# Repository-owned plugins linked in place; their code is reviewed with this checkout.
LOCAL_PLUGINS = (
    ("dotfiles.process-icons", Path(__file__).resolve().parent / "process-icons"),
)


@dataclass(frozen=True)
class Host:
    run: Callable[..., subprocess.CompletedProcess] = subprocess.run
    environ: Mapping[str, str] | None = None
    system: Callable[[], str] = platform.system
    which: Callable[[str], str | None] | None = None
    home: Callable[[], Path] | None = None

    def env_get(self, key: str, default: str | None = None) -> str | None:
        source = os.environ if self.environ is None else self.environ
        return source.get(key, default)

    def find_executable(self, command: str) -> str | None:
        if self.which is not None:
            return self.which(command)
        if self.environ is not None:
            return shutil.which(command, path=self.environ.get("PATH", ""))
        return shutil.which(command)

    def home_dir(self) -> Path:
        if self.home is not None:
            return self.home()
        if self.environ is not None:
            raw_home = self.environ.get("HOME")
            require(
                bool(raw_home) and Path(raw_home).is_absolute(),
                "injected host environ requires an absolute HOME or home callback",
            )
            return Path(raw_home)
        return Path.home()

    def herdr_config_dir(self) -> Path:
        raw = self.env_get("XDG_CONFIG_HOME")
        base = (
            Path(raw)
            if raw and Path(raw).is_absolute()
            else self.home_dir() / ".config"
        )
        return (base / "herdr").resolve()

    def exec(self, args: list[str], **kwargs):
        if self.environ is not None and "env" not in kwargs:
            kwargs["env"] = dict(self.environ)
        return self.run(args, **kwargs)


DEFAULT_HOST = Host()


def require(condition, message):
    if not condition:
        raise ValueError(message)


def git(*args, host: Host = DEFAULT_HOST):
    return host.exec(
        ["git", *map(str, args)],
        check=True,
        capture_output=True,
        text=True,
        timeout=60,
    ).stdout.strip()


def registry_entries(config_dir):
    registry = config_dir / "plugins.json"
    # CLI plugin.list treats corrupt registries as empty; read strictly instead.
    entries = json.loads(registry.read_text()) if registry.exists() else []
    require(not registry.is_symlink(), f"symlinked registry: {registry}")
    require(isinstance(entries, list), f"malformed registry: {registry}")
    require(
        all(
            isinstance(e, dict) and isinstance(e.get("plugin_id"), str) for e in entries
        ),
        f"malformed registry entries: {registry}",
    )
    ids = [e["plugin_id"] for e in entries]
    require(len(ids) == len(set(ids)), f"duplicate plugin IDs: {registry}")
    return entries


def managed_checkout(config_dir, spec, managed_path):
    """Resolve a registered checkout, accepting only the layouts Herdr itself accepts."""
    require(
        isinstance(managed_path, str) and Path(managed_path).is_absolute(),
        "plugin paths do not match Herdr's managed checkout",
    )
    checkout = Path(managed_path).resolve()
    # Herdr 0.9.4+ builds each install in a new generation directory and reclaims
    # unused ones; plugins installed by older versions keep their fixed path.
    installations = config_dir / "plugins/github-installations" / spec.managed_name
    require(
        checkout == config_dir / "plugins/github" / spec.managed_name
        or (checkout.name == "checkout" and checkout.parent.parent == installations),
        "plugin paths do not match Herdr's managed checkout",
    )
    return checkout


def installed_pin(config_dir, spec, *, host: Host = DEFAULT_HOST):
    """Return a healthy, owned pin or None; ambiguity is never permission to replace."""
    matches = [e for e in registry_entries(config_dir) if e["plugin_id"] == spec.id]
    if not matches:
        # Uninstalling can leave files behind; installs never reuse or replace them.
        return None

    entry = matches[0]
    source = entry.get("source", {})
    require(
        isinstance(source, dict)
        and source.get("kind") == "github"
        and source.get("owner") == spec.repo.split("/")[0]
        and source.get("repo") == spec.repo.split("/")[1]
        and source.get("subdir") in (None, ""),
        "linked or foreign plugin; refusing replacement",
    )
    require(
        entry.get("enabled") is True, "plugin is disabled; enable manually if desired"
    )
    require(
        not entry.get("warnings"), "plugin registry reports warnings; inspect manually"
    )
    requested = source.get("requested_ref", "")
    pin = source.get("resolved_commit", "")
    require(
        isinstance(pin, str)
        and SHA.fullmatch(pin)
        and isinstance(requested, str)
        and (requested == pin or RELEASE.fullmatch(requested)),
        "plugin is not pinned consistently; inspect manually",
    )
    checkout = managed_checkout(config_dir, spec, source.get("managed_path"))
    for value, expected in (
        (entry.get("plugin_root"), checkout),
        (entry.get("manifest_path"), checkout / "herdr-plugin.toml"),
    ):
        require(
            isinstance(value, str)
            and Path(value).is_absolute()
            and Path(value).resolve() == expected,
            "plugin paths do not match Herdr's managed checkout",
        )
    require(
        (checkout / ".git").is_dir() and not (checkout / ".git").is_symlink(),
        "missing, linked or symlinked checkout",
    )
    require(
        Path(git("-C", checkout, "rev-parse", "--show-toplevel", host=host))
        == checkout,
        "checkout is not its own Git repository",
    )
    require(
        git("-C", checkout, "rev-parse", "HEAD", host=host) == pin,
        "checkout HEAD differs from registry",
    )
    require(
        not git(
            "-C", checkout, "status", "--porcelain", "--untracked-files=all", host=host
        ),
        "dirty plugin checkout; preserve local changes and inspect manually",
    )
    manifest = tomllib.loads((checkout / "herdr-plugin.toml").read_text())
    require(manifest.get("id") == spec.id, "unexpected plugin manifest ID")
    if requested != pin:
        # Herdr fetches a detached commit without retaining local tag refs.
        # Adoption still requires HEAD == registry commit == desired SHA in reconcile.
        require(
            requested == f"v{manifest.get('version')}",
            "requested release differs from manifest version",
        )
    binary = checkout / spec.binary
    require(
        binary.is_file() and not binary.is_symlink() and os.access(binary, os.X_OK),
        "missing/unusable plugin executable; repair manually",
    )
    return pin


def install(pin, spec, *, host: Host = DEFAULT_HOST):
    for command in ("herdr", "git", *spec.prerequisites):
        require(
            host.find_executable(command),
            f"missing {command}; provision declared tools/platform dependencies first",
        )
    host.exec(
        ["herdr", "plugin", "install", spec.repo, "--ref", pin, "--yes"], check=True
    )


def reconcile(action, pin, spec, *, host: Host = DEFAULT_HOST):
    """Bootstrap and update both apply the committed pin to healthy owned state."""
    require(action in ("bootstrap", "update"), "unsupported reconciliation action")
    if host.system() not in spec.systems:
        return
    if host.system() == "Darwin":
        require(
            host.env_get("MISE_ENV") in ("personal", "work"),
            "choose --env personal or --env work",
        )
    require(
        isinstance(pin, str) and SHA.fullmatch(pin),
        "desired plugin pin must be a full commit SHA",
    )
    config_dir = host.herdr_config_dir()
    current = installed_pin(config_dir, spec, host=host)
    if current == pin:
        print(f"{spec.id}: already at {pin}")
        return
    print(
        f"{spec.id}: applying committed pin {current or 'absent'} -> {pin}", flush=True
    )
    install(pin, spec, host=host)
    require(
        installed_pin(config_dir, spec, host=host) == pin,
        "installer did not produce the desired healthy plugin state",
    )


def link_local(plugin_id, root, *, host: Host = DEFAULT_HOST):
    """(Re)link a repository plugin; Herdr caches its manifest until the next link."""
    config_dir = host.herdr_config_dir()
    matches = [e for e in registry_entries(config_dir) if e["plugin_id"] == plugin_id]
    if matches:
        entry = matches[0]
        source = entry.get("source") or {}
        require(
            source.get("kind", "local") == "local"
            and isinstance(entry.get("plugin_root"), str)
            and Path(entry["plugin_root"]).resolve() == root,
            f"{plugin_id} is registered from another source; refusing replacement",
        )
        if entry.get("enabled") is not True:
            # Linking would silently re-enable it.
            print(f"{plugin_id}: disabled; leaving it unchanged")
            return
    require(
        host.find_executable("herdr"), "missing herdr; install declared tools first"
    )
    host.exec(
        ["herdr", "plugin", "link", str(root)], check=True, stdout=subprocess.DEVNULL
    )
    print(f"{plugin_id}: linked {root}")


def refresh_pin(config, spec, *, host: Host = DEFAULT_HOST):
    """Resolve main to a SHA; edit only the pin, without checkout/build/installation."""
    text = config.read_text()
    old = tomllib.loads(text)["vars"][spec.pin_key]
    require(
        isinstance(old, str) and SHA.fullmatch(old),
        "existing plugin pin must be a full commit SHA",
    )
    fields = git("ls-remote", "--exit-code", spec.url, BRANCH, host=host).split()
    require(
        len(fields) == 2 and SHA.fullmatch(fields[0]) and fields[1] == BRANCH,
        "expected exactly one full commit SHA for the tracked upstream branch",
    )
    new = fields[0]
    if old == new:
        print(f"{spec.id}: pin unchanged")
        return
    updated, count = re.subn(
        rf'(?m)^({spec.pin_key}\s*=\s*)"{old}"', lambda m: f'{m[1]}"{new}"', text
    )
    require(count == 1, "expected exactly one plugin pin declaration")
    config.write_text(updated)
    print(f"{spec.id}: https://github.com/{spec.repo}/compare/{old}...{new}")


def run_action(action, *, config=CONFIG, host: Host = DEFAULT_HOST):
    pins = tomllib.loads(config.read_text())["vars"]
    if action == "refresh-pin":
        for spec in PLUGINS:
            refresh_pin(config, spec, host=host)
        return
    if host.system() != "Darwin":
        return
    for spec in PLUGINS:
        reconcile(action, pins[spec.pin_key], spec, host=host)
    for plugin_id, root in LOCAL_PLUGINS:
        link_local(plugin_id, root, host=host)
    root = Path(__file__).resolve().parents[2] / "macos/herdr/browser-links"
    link_local("dotfiles.browser-links", root, host=host)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("bootstrap", "update", "refresh-pin"))
    args = parser.parse_args()
    run_action(args.action)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, OSError, subprocess.SubprocessError) as error:
        sys.exit(f"Herdr plugin: {error}")
