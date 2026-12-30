"""Read, project, stage, and resolve repository mise tool declarations and lock records."""

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import tomllib
from collections.abc import Callable, Iterable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

Record = dict[str, Any]
RunCommand = Callable[..., subprocess.CompletedProcess[str]]

CONFIG_FILES = (
    "mise.toml",
    "mise.personal.toml",
    "mise.work.toml",
)
# Selected by auto_env from the host OS; they have no lockfiles, so no tools.
PLATFORM_CONFIG_FILES = (
    "mise.macos.toml",
    "mise.linux.toml",
)
LOCK_FILES = (
    "mise.lock",
    "mise.personal.lock",
    "mise.work.lock",
)
PROFILES = ("personal", "work")
LOCK_PROFILES = PROFILES
PLATFORMS = "linux-x64,linux-arm64,macos-x64,macos-arm64"
PLATFORM_PREFIX = "platforms."


def profile_config_files(profile: str | None) -> tuple[str, ...]:
    if not profile:
        return ("mise.toml",)
    return ("mise.toml", *(f"mise.{env}.toml" for env in profile.split(",")))

_PROJECTION_SECTIONS = ("settings", "tool_config", "alias", "plugins")
_VERSION_PLACEHOLDER = re.compile(r"{{\s*version\s*}}")
_TABLE_HEADER = re.compile(r"^\s*(\[\[?)([^\]]+)(\]\]?)\s*(?:#.*)?$")
_LOCKED_ASSIGNMENT = re.compile(r"^(\s*locked\s*=\s*)(true|false)(\s*(?:#.*)?)$")


def isolated_mise_env(
    stage: Path,
    *,
    global_config_file: Path | None = None,
    yes: bool = False,
    root_config_only: bool = False,
    python_request: str | None = None,
) -> dict[str, str]:
    """Build a clean environment that isolates mise to the staged root."""
    environment = {
        key: value for key, value in os.environ.items() if not key.startswith("MISE_")
    }
    environment.update(
        {
            "MISE_CONFIG_DIR": str(stage / ".mise-global"),
            "MISE_GLOBAL_CONFIG_FILE": str(
                global_config_file or (stage / ".empty.toml")
            ),
            "MISE_SYSTEM_CONFIG_FILE": str(stage / ".empty.toml"),
            # Keep staged configs out of the real tracked-configs, which prune reads.
            "MISE_STATE_DIR": str(stage / ".mise-state"),
            "MISE_ENV": "",
            "MISE_SAFE": "1",
            "MISE_TRUSTED_CONFIG_PATHS": str(stage),
            "MISE_SELF_UPDATE_AUTO": "false",
        }
    )
    if yes:
        environment["MISE_YES"] = "1"
    if root_config_only:
        environment["MISE_OVERRIDE_CONFIG_FILENAMES"] = "mise.toml"
    if python_request is not None:
        environment["MISE_PYTHON_VERSION"] = python_request
    return environment


def set_tool_locking(root: Path, *, locked: bool) -> None:
    """Toggle `[tool_config].locked` in a staged `mise.toml` while preserving formatting."""
    config_path = root / "mise.toml"
    original = config_path.read_text()
    current = tomllib.loads(original).get("tool_config", {}).get("locked")
    expected_current = not locked
    state = "unlocked" if locked else "locked"
    if current is not expected_current:
        raise RuntimeError(
            f"mise.toml must contain exactly one {state} tool configuration"
        )
    lines = original.splitlines(keepends=True)
    in_tool_config = False
    replaced = 0
    desired = "true" if locked else "false"
    for index, line in enumerate(lines):
        header = _TABLE_HEADER.match(line)
        if header:
            in_tool_config = (
                header.group(1) == "["
                and header.group(3) == "]"
                and header.group(2).strip() == "tool_config"
            )
            continue
        if in_tool_config:
            match = _LOCKED_ASSIGNMENT.match(line)
            if match:
                ending = line[len(line.rstrip("\r\n")) :]
                suffix = match.group(3).rstrip("\r\n")
                lines[index] = f"{match.group(1)}{desired}{suffix}{ending}"
                replaced += 1
    if replaced != 1:
        raise RuntimeError(
            f"mise.toml must contain exactly one {state} tool configuration"
        )
    updated = "".join(lines)
    if tomllib.loads(updated).get("tool_config", {}).get("locked") is not locked:
        raise RuntimeError("failed to update tool_config.locked in mise.toml")
    config_path.write_text(updated)


@contextmanager
def staged_repository(
    root: Path,
    files: Iterable[str] = (*CONFIG_FILES, *LOCK_FILES),
    *,
    locked: bool | None = None,
) -> Iterator[Path]:
    with tempfile.TemporaryDirectory(prefix="mise-lock-stage-") as directory:
        stage = Path(directory)
        for name in files:
            source = root / name
            if source.exists():
                shutil.copy2(source, stage / name)
        if locked is not None:
            set_tool_locking(stage, locked=locked)
        yield stage


def expand_http_url(template: str, version: str) -> str:
    """Substitute a version without evaluating any other Tera syntax."""
    expanded = _VERSION_PLACEHOLDER.sub(lambda _: version, template)
    if any(marker in expanded for marker in ("{{", "{%", "{#")):
        raise ValueError("supports only literal URLs and {{ version }}")
    return expanded


def _toml_value(value: Any) -> str:
    """Serialize JSON-compatible TOML configuration values for projected stages."""
    if isinstance(value, dict):
        return (
            "{ "
            + ", ".join(
                f"{_toml_value(key)} = {_toml_value(item)}"
                for key, item in value.items()
            )
            + " }"
        )
    if isinstance(value, list):
        return "[" + ", ".join(_toml_value(item) for item in value) + "]"
    return json.dumps(value, ensure_ascii=False, allow_nan=False)


def _write_projected_config(path: Path, data: dict[str, Any]) -> None:
    """Write a projected mise TOML config preserving backend options."""
    path.write_text(
        "".join(
            f"{_toml_value(key)} = {_toml_value(value)}\n"
            for key, value in data.items()
        )
    )


def platform_artifact(record: Record, platform: str) -> Any:
    return record.get(f"{PLATFORM_PREFIX}{platform}")


@dataclass(frozen=True)
class ToolRequest:
    version: str
    options: dict[str, Any]

    def supports_os(self, os_name: str) -> bool:
        scope = self.options.get("os")
        if isinstance(scope, str):
            return os_name == scope
        return scope is None or os_name in scope

    def _without_os(self) -> "ToolRequest":
        if "os" not in self.options:
            return self
        return ToolRequest(
            self.version,
            {key: value for key, value in self.options.items() if key != "os"},
        )

    def _to_toml_value(self) -> str | dict[str, Any]:
        return {"version": self.version, **self.options} if self.options else self.version


@dataclass(frozen=True)
class ResolvedDeclaration:
    lock_name: str
    source: str
    tool: str
    version: str
    request: ToolRequest


@dataclass(frozen=True)
class ResolvedRuntime:
    lock_name: str
    tool: str
    version: str


@dataclass(frozen=True)
class ProfileResolution:
    matches: list[ResolvedDeclaration]
    warnings: str
    private_runtimes: list[ResolvedRuntime] = field(default_factory=list)


def read_tool_declarations(tools: object, source: str) -> dict[str, list[ToolRequest]]:
    """Read scalar, table, or ordered list declarations without resolving versions."""
    if not isinstance(tools, dict):
        raise ValueError(f"{source}: expected a tools table")
    declarations = {}
    for name, value in tools.items():
        requests = []
        specs = value if isinstance(value, list) else [value]
        for spec in specs:
            if isinstance(spec, str):
                request = ToolRequest(spec, {})
            elif isinstance(spec, dict) and isinstance(spec.get("version"), str):
                options = {key: val for key, val in spec.items() if key != "version"}
                request = ToolRequest(spec["version"], options)
                scope = options.get("os")
                if scope is not None and not (
                    isinstance(scope, str)
                    or isinstance(scope, list)
                    and all(isinstance(os_item, str) for os_item in scope)
                ):
                    raise ValueError(
                        f"{source}: {name}: os must be a string or list of strings"
                    )
            else:
                raise ValueError(
                    f"{source}: {name}: tool request must declare a string version"
                )
            if request not in requests:
                requests.append(request)
        declarations[name] = requests
    return declarations


class LockRecords:
    def __init__(self, name: str, lock: dict[str, Any]) -> None:
        self._name = name
        self._lock = lock

    def _tools(self, *, required: bool) -> dict[str, Any]:
        tools = self._lock.get("tools", None if required else {})
        if not isinstance(tools, dict):
            raise TypeError(f"{self._name}: expected a tools table")
        return tools

    def _read(self, tool: str, entries: object, version: str | None) -> Iterator[Record]:
        if not isinstance(entries, list) or not entries:
            raise ValueError(
                f"{self._name}: {tool}: expected locked version entries"
            )
        # This repository uses core short names and qualified non-core tools.
        expected_backend = tool if ":" in tool else f"core:{tool}"
        for entry in entries:
            if not isinstance(entry, dict):
                raise TypeError(
                    f"{self._name}: {tool}: expected locked version tables"
                )
            locked = entry.get("version")
            if not isinstance(locked, str) or not locked:
                raise TypeError(f"{self._name}: {tool}: missing or invalid version")
            if version is not None and locked != version:
                continue
            context = f"{self._name}: {tool}@{locked}"
            backend = entry.get("backend")
            if not isinstance(backend, str):
                raise TypeError(f"{context}: missing or invalid backend")
            if backend != expected_backend:
                raise ValueError(
                    f"{context}: expected backend {expected_backend!r}, found {backend!r}"
                )
            yield entry

    def checked_tools(self) -> dict[str, list[Record]]:
        """Validate and return all records, including ones not currently installed."""
        return {
            tool: list(self._read(tool, entries, version=None))
            for tool, entries in self._tools(required=True).items()
        }

    def matching(self, tool: str, version: str) -> list[Record]:
        """Select records for a native-resolved version, checking their identities."""
        tools = self._tools(required=False)
        return list(self._read(tool, tools[tool], version)) if tool in tools else []


def _read_mise_resolution(
    stage: Path,
    *,
    profile: str | None = None,
    root_config_only: bool = False,
    python_request: str | None = None,
    run_command: RunCommand = subprocess.run,
) -> tuple[dict[str, list[tuple[str, str]]], str]:
    """Read (requested, resolved) version pairs and diagnostics, without installing."""
    environment = isolated_mise_env(
        stage,
        root_config_only=root_config_only,
        python_request=python_request,
    )
    arguments = ["mise", "--cd", str(stage), "--no-env", "--no-hooks"]
    if profile is not None:
        arguments.extend(["--env", profile])
    result = run_command(
        [*arguments, "ls", "--current", "--offline", "--json"],
        cwd=stage,
        env=environment,
        capture_output=True,
        text=True,
        check=False,
        timeout=30,
    )
    diagnostics = result.stderr.strip()
    if result.returncode:
        raise ValueError(
            f"{profile or 'shared'}: mise resolution failed:\n{diagnostics}"
        )

    payload = json.loads(result.stdout)
    if not isinstance(payload, dict):
        raise TypeError("mise returned no tool resolution table")
    resolved = {}
    for tool, records in payload.items():
        if not isinstance(records, list):
            raise TypeError(f"mise returned no resolution records for {tool}")
        requests = []
        for record in records:
            if not isinstance(record, dict):
                raise TypeError(
                    f"mise returned an invalid resolution record for {tool}"
                )
            request, version = record.get("requested_version"), record.get("version")
            if not isinstance(request, str) or not isinstance(version, str):
                raise TypeError(f"mise returned no version identity for {tool}")
            requests.append((request, version))
        resolved[tool] = requests
    return resolved, diagnostics


def resolve_projected_configs(
    lock_root: Path,
    configs: dict[str, dict[str, Any]],
    tools_by_source: dict[str, dict[str, list[ToolRequest]]],
    *,
    profile: str | None = None,
    root_config_only: bool = False,
    strip_os: bool = False,
    unlocked: bool = False,
    run_command: RunCommand = subprocess.run,
) -> tuple[dict[str, list[tuple[str, str]]], str]:
    """Project selected tool declarations into an isolated stage and resolve offline."""
    if not any(tools_by_source.values()):
        return {}, ""
    sources = (
        ("mise.toml",)
        if root_config_only or profile is None
        else profile_config_files(profile)
    )
    with tempfile.TemporaryDirectory(prefix="mise-resolve-projected-") as directory:
        stage = Path(directory)
        for source in sources:
            projection = {
                key: configs[source][key]
                for key in _PROJECTION_SECTIONS
                if key in configs[source]
            }
            if unlocked and source == "mise.toml":
                projection["settings"] = {
                    **projection.get("settings", {}),
                    "lockfile": True,
                    "locked": False,
                }
                projection["tool_config"] = {
                    **projection.get("tool_config", {}),
                    "locked": False,
                }
            if tools := tools_by_source.get(source):
                projected_tools: dict[str, list[Any]] = {}
                for tool, requests in tools.items():
                    values: list[Any] = []
                    for request in requests:
                        item = (
                            request._without_os() if strip_os else request
                        )._to_toml_value()
                        if item not in values:
                            values.append(item)
                    projected_tools[tool] = values
                projection["tools"] = projected_tools
            _write_projected_config(stage / source, projection)
            lock_name = source.replace(".toml", ".lock")
            lock_source = lock_root / lock_name
            if lock_source.exists():
                shutil.copy2(lock_source, stage / lock_name)
        return _read_mise_resolution(
            stage,
            profile=profile,
            root_config_only=root_config_only,
            run_command=run_command,
        )


def resolve_profile_declarations(
    stage: Path,
    configs: dict[str, dict[str, Any]],
    declarations: dict[str, dict[str, list[ToolRequest]]],
    *,
    profile: str | None = None,
    locks: dict[str, dict[str, list[Record]]] | None = None,
    run_command: RunCommand = subprocess.run,
) -> ProfileResolution:
    """Resolve host-active, cross-OS projected, and pipx Python requests offline."""
    sources = profile_config_files(profile)
    tools = {
        tool: (source, requests)
        for source in sources
        for tool, requests in declarations[source].items()
    }

    host_os = "macos" if sys.platform == "darwin" else sys.platform
    split_requests: dict[str, tuple[str, list[ToolRequest], list[ToolRequest]]] = {}
    inactive_by_source: dict[str, dict[str, list[ToolRequest]]] = {}
    for tool, (source, requests) in tools.items():
        active, inactive = [], []
        for request in requests:
            (active if request.supports_os(host_os) else inactive).append(request)
        split_requests[tool] = (source, active, inactive)
        if inactive:
            inactive_by_source.setdefault(source, {})[tool] = inactive

    resolved, warnings = _read_mise_resolution(
        stage, profile=profile, run_command=run_command
    )
    # Mise skips tools whose os filter does not match this host. Project only
    # those requests without their os filter so mise itself still validates
    # versions, backends, and normalized options against the committed locks.
    inactive_resolved, inactive_warnings = resolve_projected_configs(
        stage,
        configs,
        inactive_by_source,
        profile=profile,
        strip_os=True,
        run_command=run_command,
    )

    problems: list[str] = []
    matches: list[ResolvedDeclaration] = []
    for tool, (source, active, inactive) in split_requests.items():
        lock_name = source.replace(".toml", ".lock")
        native_active = resolved.get(tool, [])
        native_inactive = inactive_resolved.get(tool, [])
        if sorted(r.version for r in active) != sorted(
            request for request, _ in native_active
        ) or sorted(r.version for r in inactive) != sorted(
            request for request, _ in native_inactive
        ):
            requested_versions = [r.version for r in tools[tool][1]]
            problems.append(
                f"{source}: {tool}: requests {requested_versions!r} have no matching lock "
                "(check version, backend and options)"
            )
            continue
        active_versions = dict(native_active)
        inactive_versions = dict(native_inactive)
        matches.extend(
            ResolvedDeclaration(lock_name, source, tool, active_versions[r.version], r)
            for r in active
        )
        matches.extend(
            ResolvedDeclaration(lock_name, source, tool, inactive_versions[r.version], r)
            for r in inactive
        )

    private_runtimes: list[ResolvedRuntime] = []
    if locks is not None:
        # `ls --current` omits pipx's private Python runtime. Resolve each
        # requested runtime explicitly using mise's version matching.
        python_requests = {
            python
            for tool, (_, requests) in tools.items()
            if tool.startswith("pipx:")
            for item in requests
            if isinstance(python := item.options.get("python"), str)
        }
        lock_names = [
            lock_name
            for source in sources
            if (lock_name := source.replace(".toml", ".lock")) in locks
        ]
        python_versions = {
            entry["version"]
            for name in lock_names
            for entry in locks[name].get("python", [])
        }
        for request in sorted(python_requests):
            runtimes, _ = _read_mise_resolution(
                stage,
                profile=profile,
                python_request=request,
                run_command=run_command,
            )
            records = runtimes.get("python", [])
            if not records or any(
                requested != request or version not in python_versions
                for requested, version in records
            ):
                problems.append(
                    f"{profile or 'shared'}: private python@{request} has no matching lock"
                )
            else:
                for _, version in records:
                    # Prefer the most specific lock in scope so a profile-owned
                    # runtime does not pin a stale duplicate in mise.lock.
                    for name in reversed(lock_names):
                        if any(
                            entry["version"] == version
                            for entry in locks[name].get("python", [])
                        ):
                            runtime = ResolvedRuntime(name, "python", version)
                            if runtime not in private_runtimes:
                                private_runtimes.append(runtime)
                            break

    combined_warnings = "\n".join(
        text for text in (warnings, inactive_warnings) if text
    )
    if problems:
        details = "\n".join(problems)
        if combined_warnings:
            details += "\n" + combined_warnings
        raise ValueError(details)
    return ProfileResolution(
        matches=matches, warnings=combined_warnings, private_runtimes=private_runtimes
    )
