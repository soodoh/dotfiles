"""Build CI cache keys from mise inputs that affect installed tools."""

import argparse
import copy
import hashlib
import json
import os
import re
import subprocess
import sys
import tomllib
from dataclasses import dataclass
from pathlib import Path
from typing import Any

# Executing this helper by path puts .github/workflows, not the root, on sys.path.
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from mise_resolution import (
    PLATFORM_PREFIX,
    LockRecords,
    Record,
    RunCommand,
    ToolRequest,
    expand_http_url,
    read_tool_declarations,
    resolve_projected_configs,
)

# v4 hashes ordered requests per tool instead of one request per tool.
SCHEMA = "mise-tools-v4"
# Default to invalidating on new settings; these only govern workstation state.
NON_INSTALL_SETTINGS = {"age", "dotfiles"}


@dataclass(frozen=True)
class ResolvedCacheEntry:
    request: ToolRequest
    version: str
    lock_entries: list[Record]

    def backend_metadata(self) -> list[Record]:
        return [
            {
                key: lock_entry[key]
                for key in ("backend", "options")
                if key in lock_entry
            }
            for lock_entry in self.lock_entries
        ]


def _project_record(record: Record, platform: str) -> Record:
    """Keep the record's metadata and only the requested platform's artifact."""
    platform_key = f"{PLATFORM_PREFIX}{platform}"
    return {
        key: value
        for key, value in record.items()
        if not key.startswith(PLATFORM_PREFIX) or key == platform_key
    }


def _check_cache_template_inputs(source: str, tool: str, request: ToolRequest) -> None:
    """Reject templated inputs except {{ version }} inside http: archive URLs."""
    error_message = f"{tool}: templated tool inputs require a cache-key policy review"
    reviewed = copy.deepcopy(request.options)
    if tool.startswith("http:"):
        for options in (reviewed, *reviewed.get("platforms", {}).values()):
            if isinstance(url := options.get("url"), str):
                try:
                    options["url"] = expand_http_url(url, version="")
                except ValueError as error:
                    raise ValueError(error_message) from error
    encoded = json.dumps([source, tool, request.version, reviewed])
    if any(marker in encoded for marker in ("{{", "{%", "{#")):
        raise ValueError(error_message)


def resolve_cache_declarations(
    root: Path,
    config: dict[str, Any],
    lock: dict[str, Any],
    *,
    platform: str,
    run_command: RunCommand = subprocess.run,
) -> dict[str, dict[str, list[ResolvedCacheEntry]]]:
    """Resolve active root and task tool declarations for one target platform."""
    operating_system = platform.split("-", 1)[0]
    locks = LockRecords("mise.lock", lock)

    def active(tools: object, source: str) -> dict[str, list[ToolRequest]]:
        return {
            tool: selected
            for tool, requests in read_tool_declarations(tools, source).items()
            if (selected := [r for r in requests if r.supports_os(operating_system)])
        }

    declarations: dict[str, dict[str, list[ToolRequest]]] = {
        "root": active(config.get("tools", {}), "mise.toml")
    }
    for task_name, task in config.get("tasks", {}).items():
        if (
            isinstance(task, dict)
            and "tools" in task
            and (tools := active(task["tools"], f"mise.toml: task {task_name}"))
        ):
            declarations[f"task:{task_name}"] = tools

    for source, tools in declarations.items():
        for tool, requests in tools.items():
            for request in requests:
                _check_cache_template_inputs(source, tool, request)

    # `mise ls` does not include task tools. Project every distinct declaration
    # into [tools] so root and task requests use the same native resolver, even
    # when they request different versions of one tool. Never modify the checkout.
    projected_tools: dict[str, list[ToolRequest]] = {}
    for source_tools in declarations.values():
        for tool, requests in source_tools.items():
            versions = projected_tools.setdefault(tool, [])
            for request in requests:
                if request not in versions:
                    versions.append(request)

    records, diagnostics = resolve_projected_configs(
        root,
        {"mise.toml": config},
        {"mise.toml": projected_tools},
        root_config_only=True,
        unlocked=True,
        run_command=run_command,
    )
    if diagnostics:
        print(diagnostics, file=sys.stderr)

    versions: dict[tuple[str, str], str] = {}
    for tool, resolved_versions in records.items():
        for request_version, version in resolved_versions:
            key = (tool, request_version)
            if key in versions and versions[key] != version:
                raise ValueError(
                    f"mise returned ambiguous versions for {tool}@{request_version}"
                )
            versions[key] = version

    result: dict[str, dict[str, list[ResolvedCacheEntry]]] = {}
    for source, tools in declarations.items():
        result[source] = {}
        for tool, requests in tools.items():
            resolved_entries: list[ResolvedCacheEntry] = []
            for request in requests:
                version = versions.get((tool, request.version))
                if version is None:
                    raise ValueError(
                        f"mise did not resolve {tool}@{request.version}"
                    )
                entries = [
                    _project_record(record, platform)
                    for record in locks.matching(tool, version)
                ]
                if source == "root" and not entries:
                    raise ValueError(
                        f"{tool}@{version} has no matching mise.lock entry"
                    )
                resolved_entries.append(
                    ResolvedCacheEntry(
                        request=request,
                        version=version,
                        lock_entries=entries,
                    )
                )
            result[source][tool] = resolved_entries
    return result


def canonical_hash(value: Any) -> str:
    encoded = json.dumps(
        value, ensure_ascii=True, separators=(",", ":"), sort_keys=True
    ).encode()
    return hashlib.sha256(encoded).hexdigest()


def load_toml(path: Path) -> dict[str, Any]:
    with path.open("rb") as stream:
        return tomllib.load(stream)


def installed_mise_version(*, run_command: RunCommand = subprocess.run) -> str:
    result = run_command(
        ["mise", "--version"], capture_output=True, text=True, check=True
    )
    output = result.stdout.strip()
    match = re.match(r"^(\d+\.\d+\.\d+)(?:\s|$)", output)
    if match is None:
        raise ValueError(f"mise reported an invalid version: {output!r}")
    return match[1]


def platform_name(os_name: str, architecture: str) -> str:
    operating_system = {"linux": "linux", "macos": "macos"}.get(os_name.lower())
    machine = {"x64": "x64", "arm64": "arm64"}.get(architecture.lower())
    if operating_system is None or machine is None:
        raise ValueError(f"unsupported cache platform: {os_name}/{architecture}")
    return f"{operating_system}-{machine}"


def cache_inputs(
    root: Path,
    os_name: str,
    architecture: str,
    *,
    run_command: RunCommand = subprocess.run,
) -> tuple[dict[str, Any], dict[str, Any]]:
    config = load_toml(root / "mise.toml")
    lock = load_toml(root / "mise.lock")
    platform = platform_name(os_name, architecture)
    resolved = resolve_cache_declarations(
        root, config, lock, platform=platform, run_command=run_command
    )

    policy_tools: dict[str, Any] = {}
    identity_tools: dict[str, Any] = {}
    # A pipx environment links to the Python it was created with, so it needs a
    # reinstall when that Python is replaced.
    python = [entry.version for entry in resolved["root"].get("python", [])]
    for source, tools in resolved.items():
        policy_tools[source] = {}
        identity_tools[source] = {}
        for tool, resolved_entries in tools.items():
            policy_tools[source][tool] = [
                {
                    "options": entry.request.options,
                    "backend": (
                        entry.backend_metadata() if source == "root" else []
                    ),
                }
                for entry in resolved_entries
            ]
            identity_tools[source][tool] = [
                {
                    "version": entry.version,
                    "lock": entry.lock_entries,
                    **({"python": python} if tool.startswith("pipx:") else {}),
                }
                for entry in resolved_entries
            ]

    settings = config.get("settings", {})
    policy = {
        "schema": SCHEMA,
        "settings": {
            key: value
            for key, value in settings.items()
            if key not in NON_INSTALL_SETTINGS
        },
        "tool_config": config.get("tool_config", {}),
        "aliases": config.get("alias", {}),
        "plugins": config.get("plugins", {}),
        "hooks": config.get("hooks", {}),
        "declarations": policy_tools,
        # Ordinary runtime env is irrelevant; installer/compiler overrides aren't.
        "install_env": {
            key: value for key, value in config.get("env", {}).items()
            if re.match(r"^(CARGO_|RUST|NPM_CONFIG_|npm_config_|PIP_|PYTHON_CONFIGURE_|NODE_OPTIONS$|CC$|CXX$|CFLAGS$|CXXFLAGS$|LDFLAGS$|MISE_(?!AGE_|GITHUB_TOKEN$))", key)
        },
    }
    identity = {
        "schema": SCHEMA,
        "platform": platform,
        "declarations": identity_tools,
    }
    return policy, identity


def safe_component(value: str) -> str:
    if not re.fullmatch(r"[A-Za-z0-9_.-]+", value):
        raise ValueError(f"invalid or missing compatibility boundary: {value!r}")
    return value.lower()


def build_keys(
    root: Path,
    os_name: str,
    architecture: str,
    image: str,
    mise_version: str,
    *,
    run_command: RunCommand = subprocess.run,
) -> dict[str, str]:
    policy, identity = cache_inputs(
        root, os_name, architecture, run_command=run_command
    )
    boundary = "-".join(
        (
            SCHEMA,
            safe_component(os_name),
            safe_component(architecture),
            safe_component(image),
            f"policy-{canonical_hash(policy)}",
        )
    )
    # GitHub matches restore keys by prefix. The mise version comes after the
    # boundary so a CLI update reuses the installed tools, as it does on a workstation.
    version = f"mise-{safe_component(mise_version)}"
    return {
        "primary-key": f"{boundary}-{version}-tools-{canonical_hash(identity)}",
        "restore-key": f"{boundary}-",
        "policy-hash": canonical_hash(policy),
        "tools-hash": canonical_hash(identity),
    }


def snapshot(
    root: Path,
    os_name: str,
    architecture: str,
    *,
    run_command: RunCommand = subprocess.run,
) -> dict[str, Any]:
    policy, identity = cache_inputs(
        root, os_name, architecture, run_command=run_command
    )
    return {
        "policy": canonical_hash(policy),
        "tools": {
            f"{tool}@{entry['version']}": canonical_hash(entry)
            for tools in identity["declarations"].values()
            for tool, requests in tools.items()
            for entry in requests
        },
    }


def reinstall_tools(previous: dict, current: dict) -> list[str]:
    # --locked does not re-check cached binaries when the same version's lock
    # artifact changes. Unknown/replaced fingerprints must be installed afresh.
    old = previous.get("tools", {}) if previous.get("policy") == current["policy"] else {}
    return sorted(tool for tool, fingerprint in current["tools"].items() if old.get(tool) != fingerprint)


def reconcile_or_record(
    arguments: argparse.Namespace,
    *,
    run_command: RunCommand = subprocess.run,
) -> None:
    data = arguments.data_dir
    manifest = data / ".dotfiles-ci-cache-inputs.json"
    current = snapshot(
        arguments.root, arguments.os, arguments.arch, run_command=run_command
    )
    try:
        previous = json.loads(manifest.read_text())
    except (FileNotFoundError, ValueError):
        previous = {}
    if arguments.mode == "reconcile":
        if (data / "installs").exists():
            tools = reinstall_tools(previous, current)
            if tools:
                print("Reinstalling new or changed cached lock artifacts:", ", ".join(tools), flush=True)
                run_command(["mise", "install", "--locked", "--force", *tools], check=True)
    else:
        # Preserve fingerprints for older versions retained by compatible restores.
        if previous.get("policy") == current["policy"]:
            current["tools"] = {**previous.get("tools", {}), **current["tools"]}
        data.mkdir(parents=True, exist_ok=True)
        manifest.write_text(json.dumps(current, sort_keys=True) + "\n")


def emit_outputs(outputs: dict[str, str]) -> None:
    for name, value in outputs.items():
        print(f"{name}={value}")
    github_output = os.environ.get("GITHUB_OUTPUT")
    if github_output:
        with Path(github_output).open("a") as stream:
            for name, value in outputs.items():
                stream.write(f"{name}={value}\n")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, default=Path.cwd())
    parser.add_argument("--os", default=os.environ.get("RUNNER_OS"))
    parser.add_argument("--arch", default=os.environ.get("RUNNER_ARCH"))
    parser.add_argument("--image", default=os.environ.get("ImageOS"))
    parser.add_argument(
        "--mode", choices=("key", "reconcile", "record"), default="key"
    )
    parser.add_argument("--data-dir", type=Path, default=Path.home() / ".local/share/mise")
    arguments = parser.parse_args()
    if arguments.mode in ("reconcile", "record"):
        reconcile_or_record(arguments)
        return

    emit_outputs(
        build_keys(
            arguments.root,
            arguments.os,
            arguments.arch,
            arguments.image,
            installed_mise_version(),
        )
    )


if __name__ == "__main__":
    main()
