import argparse
import os
import re
import stat
import subprocess
import tempfile
import tomllib
from collections.abc import Iterable
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from mise_resolution import (
    CONFIG_FILES,
    LOCK_FILES,
    LOCK_PROFILES,
    PLATFORM_CONFIG_FILES,
    PLATFORM_PREFIX,
    PLATFORMS,
    PROFILES,
    LockRecords,
    ProfileResolution,
    Record,
    RunCommand,
    ToolRequest,
    expand_http_url,
    isolated_mise_env,
    platform_artifact,
    profile_config_files,
    read_tool_declarations,
    resolve_profile_declarations,
    set_tool_locking,
    staged_repository,
)

ROOT = Path(__file__).resolve().parent
UNSUPPORTED_TOOLS = {
    "work": ("http:gcloud", "http:twg"),
}
MANUAL_MERGE_TOOLS = {
    # Shared tool: bumping it under one profile updates mise.toml for both.
    "personal": ("http:agy",),
}
# Atuin no longer publishes Intel macOS binaries; its other targets remain required.
UNAVAILABLE_ARCHIVES = {"aqua:atuinsh/atuin": {"macos-x64"}}


def mise_environment(root: Path) -> dict[str, str]:
    # Keep workstation tools/profiles out of staged generation, but retain the
    # shared settings-only config so gh authentication still works without Fish.
    return isolated_mise_env(
        root,
        global_config_file=ROOT / "dotfiles/common/mise/config.toml",
        yes=True,
    )


def run_mise(
    root: Path,
    *arguments: str,
    env_overrides: dict[str, str] | None = None,
    run_command: RunCommand = subprocess.run,
) -> None:
    env = mise_environment(root)
    if env_overrides:
        env.update(env_overrides)
    try:
        run_command(
            ["mise", "--cd", str(root), *arguments],
            cwd=root,
            env=env,
            check=True,
        )
    except FileNotFoundError as error:
        if error.filename in (None, "mise"):
            raise RuntimeError("mise must be available to refresh lockfiles") from error
        raise


def generate_profile_lockfiles(
    root: Path,
    profile: str,
    *,
    tools: tuple[str, ...] = (),
    run_command: RunCommand = subprocess.run,
) -> dict[str, bytes]:
    if profile not in LOCK_PROFILES:
        raise KeyError(profile)
    profile_lock = f"mise.{profile}.lock"
    files = ("mise.toml", f"mise.{profile}.toml", "mise.lock", profile_lock)
    with staged_repository(root, files, locked=False) as generation_root:
        run_mise(
            generation_root,
            "--env",
            profile,
            "lock",
            "--quiet",
            "--platform",
            PLATFORMS,
            *tools,
            run_command=run_command,
        )
        return {
            "mise.lock": (generation_root / "mise.lock").read_bytes(),
            profile_lock: (generation_root / profile_lock).read_bytes(),
        }


def merge_profile_lockfiles(
    results: dict[str, dict[str, bytes]],
) -> dict[str, bytes]:
    personal_shared = results["personal"]["mise.lock"]
    work_shared = results["work"]["mise.lock"]
    if personal_shared != work_shared:
        raise RuntimeError(
            "personal and work generated different shared mise.lock files"
        )
    return {
        "mise.lock": personal_shared,
        "mise.personal.lock": results["personal"]["mise.personal.lock"],
        "mise.work.lock": results["work"]["mise.work.lock"],
    }


def generate_lockfiles(
    root: Path,
    *,
    tools: tuple[str, ...] = (),
    run_command: RunCommand = subprocess.run,
) -> dict[str, bytes]:
    profile_tools: dict[str, tuple[str, ...]] = {}
    if tools:
        for profile in LOCK_PROFILES:
            declared = set(configured_tools(root, profile))
            profile_tools[profile] = tuple(tool for tool in tools if tool in declared)
        matched = {tool for selected in profile_tools.values() for tool in selected}
        unknown = [tool for tool in tools if tool not in matched]
        if unknown:
            raise ValueError(f"unknown tool(s) for lock refresh: {', '.join(unknown)}")

    with ThreadPoolExecutor(max_workers=len(LOCK_PROFILES)) as executor:
        futures = {
            profile: executor.submit(
                generate_profile_lockfiles,
                root,
                profile,
                tools=profile_tools.get(profile, ()),
                run_command=run_command,
            )
            for profile in LOCK_PROFILES
            if not tools or profile_tools[profile]
        }
        results = {
            profile: (
                futures[profile].result()
                if profile in futures
                else {
                    "mise.lock": (root / "mise.lock").read_bytes(),
                    f"mise.{profile}.lock": (root / f"mise.{profile}.lock").read_bytes(),
                }
            )
            for profile in LOCK_PROFILES
        }
    candidates = merge_profile_lockfiles(results)
    validate_toml_candidates(candidates)
    return prune_superseded_records(
        root, candidates, tools=tools, run_command=run_command
    )


def _parse_table_header(line: str) -> tuple[bool, str | None]:
    """Return (is_entry_header, tool_name) for a TOML table header line."""
    parsed = tomllib.loads(line)
    tools = parsed.get("tools")
    if not isinstance(tools, dict) or len(tools) != 1:
        return False, None
    tool, value = next(iter(tools.items()))
    return isinstance(value, list), tool


def _is_stripped_archive_record(
    entry: Record, target_platforms: frozenset[str]
) -> bool:
    platforms = {
        key.removeprefix(PLATFORM_PREFIX)
        for key in entry
        if key.startswith(PLATFORM_PREFIX)
    }
    return bool(platforms) and platforms.isdisjoint(target_platforms)


def _remove_lock_records(
    name: str, content: bytes, drop_indexes: dict[str, set[int]]
) -> bytes:
    text = content.decode()
    original_tools = tomllib.loads(text).get("tools", {})
    lines = text.splitlines(keepends=True)
    blocks: list[tuple[str, int, int]] = []
    active_tool: str | None = None
    block_start = 0
    for index, line in enumerate(lines):
        if not line.lstrip().startswith("["):
            continue
        is_entry, header_tool = _parse_table_header(line)
        if active_tool is not None and (is_entry or header_tool != active_tool):
            blocks.append((active_tool, block_start, index))
            active_tool = None
        if is_entry and header_tool is not None:
            active_tool = header_tool
            block_start = index
    if active_tool is not None:
        blocks.append((active_tool, block_start, len(lines)))

    dropped_lines: set[int] = set()
    dropped_last = False
    seen_counts: dict[str, int] = {}
    for index, (tool, start, end) in enumerate(blocks):
        entry_index = seen_counts.get(tool, 0)
        seen_counts[tool] = entry_index + 1
        indexes_to_drop = drop_indexes.get(tool)
        if not indexes_to_drop or entry_index not in indexes_to_drop:
            continue
        dropped_lines.update(range(start, end))
        if index == len(blocks) - 1:
            dropped_last = True

    if not dropped_lines:
        return content

    kept_lines = [line for index, line in enumerate(lines) if index not in dropped_lines]
    if dropped_last:
        while kept_lines and not kept_lines[-1].strip():
            kept_lines.pop()

    updated_text = "".join(kept_lines)
    if original_tools and not tomllib.loads(updated_text).get("tools"):
        updated_text += "\n[tools]\n" if updated_text else "[tools]\n"
    updated = updated_text.encode()
    updated_tools = tomllib.loads(updated_text).get("tools", {})
    expected_tools = {
        tool: remaining
        for tool, entries in original_tools.items()
        if (
            remaining := [
                entry
                for entry_index, entry in enumerate(entries)
                if entry_index not in drop_indexes.get(tool, set())
            ]
        )
    }
    if updated_tools != expected_tools:
        raise RuntimeError(f"failed to prune superseded records from {name}")
    return updated


def _resolve_lock_profiles(
    root: Path,
    configs: dict[str, dict[str, Any]],
    declarations: dict[str, dict[str, list[ToolRequest]]],
    locks: dict[str, dict[str, list[Record]]],
    *,
    config_files: tuple[str, ...] = CONFIG_FILES,
    lock_files: tuple[str, ...] = LOCK_FILES,
    lock_contents: dict[str, bytes] | None = None,
    profiles: tuple[str, ...] = PROFILES,
    run_command: RunCommand = subprocess.run,
) -> list[ProfileResolution]:
    stage_files = config_files if lock_contents is not None else (*config_files, *lock_files)
    resolutions: list[ProfileResolution] = []
    with staged_repository(root, stage_files) as stage:
        if lock_contents is not None:
            for name in lock_files:
                (stage / name).write_bytes(lock_contents[name])
        for profile in (None, *profiles):
            resolution = resolve_profile_declarations(
                stage,
                configs,
                declarations,
                profile=profile,
                locks=locks,
                run_command=run_command,
            )
            if "Failed to resolve" in resolution.warnings:
                raise ValueError(
                    f"{profile or 'shared'}: mise reported resolution warnings:\n"
                    f"{resolution.warnings}"
                )
            resolutions.append(resolution)
    return resolutions


def prune_superseded_records(
    root: Path,
    candidates: dict[str, bytes],
    *,
    tools: tuple[str, ...] = (),
    run_command: RunCommand = subprocess.run,
) -> dict[str, bytes]:
    """Drop superseded version entries from generated lockfiles while preserving needed records."""
    scope = set(tools) if tools else None
    target_platforms = frozenset(PLATFORMS.split(","))
    pruned = dict(candidates)
    locks = {
        name: LockRecords(name, tomllib.loads(pruned[name].decode())).checked_tools()
        for name in LOCK_FILES
    }

    # First drop records that mise lock stripped of all repository target
    # platforms so stale entries cannot shadow newer versions under prefix pins.
    # Identify entries by array index so same-version records with changed
    # options only lose the stripped entry.
    for name, lock in locks.items():
        stripped_indexes = {
            tool: indexes
            for tool, entries in lock.items()
            if (scope is None or tool in scope)
            and (
                indexes := {
                    index
                    for index, entry in enumerate(entries)
                    if _is_stripped_archive_record(entry, target_platforms)
                }
            )
        }
        if stripped_indexes:
            pruned[name] = _remove_lock_records(name, pruned[name], stripped_indexes)
            locks[name] = LockRecords(
                name, tomllib.loads(pruned[name].decode())
            ).checked_tools()

    if not any(
        len(entries) > 1
        for lock in locks.values()
        for tool, entries in lock.items()
        if scope is None or tool in scope
    ):
        return pruned

    configs = {name: _read_validation_input(root, name) for name in CONFIG_FILES}
    declarations = {
        name: read_tool_declarations(config.get("tools", {}), name)
        for name, config in configs.items()
    }
    kept: dict[tuple[str, str], set[str]] = {}
    for resolution in _resolve_lock_profiles(
        root, configs, declarations, locks, lock_contents=pruned, run_command=run_command
    ):
        for match in resolution.matches:
            kept.setdefault((match.lock_name, match.tool), set()).add(match.version)
        for runtime in resolution.private_runtimes:
            kept.setdefault((runtime.lock_name, runtime.tool), set()).add(
                runtime.version
            )

    for name, lock in locks.items():
        drop_indexes: dict[str, set[int]] = {}
        for tool, entries in lock.items():
            if scope is not None and tool not in scope:
                continue
            if len(entries) <= 1 or (name, tool) not in kept:
                continue
            unmatched = {
                index
                for index, entry in enumerate(entries)
                if entry["version"] not in kept[(name, tool)]
            }
            if unmatched:
                drop_indexes[tool] = unmatched
        if drop_indexes:
            pruned[name] = _remove_lock_records(name, pruned[name], drop_indexes)
    return pruned


def validate_toml_candidates(candidates: dict[str, bytes]) -> None:
    for name, content in candidates.items():
        try:
            tomllib.loads(content.decode())
        except (UnicodeDecodeError, tomllib.TOMLDecodeError) as error:
            raise RuntimeError(f"generated {name} is not valid TOML") from error


def plan_changes(
    root: Path, candidates: dict[str, bytes], names: tuple[str, ...]
) -> tuple[str, ...]:
    return tuple(
        name
        for name in names
        if not (root / name).exists() or (root / name).read_bytes() != candidates[name]
    )


def atomic_replace(path: Path, content: bytes) -> None:
    mode = stat.S_IMODE(path.stat().st_mode) if path.exists() else 0o644
    temporary_name: str | None = None
    try:
        with tempfile.NamedTemporaryFile(
            dir=path.parent, prefix=f".{path.name}.", delete=False
        ) as temporary:
            temporary_name = temporary.name
            temporary.write(content)
            temporary.flush()
            os.fsync(temporary.fileno())
        os.chmod(temporary_name, mode)
        os.replace(temporary_name, path)
        temporary_name = None
    finally:
        if temporary_name is not None:
            Path(temporary_name).unlink(missing_ok=True)


def publish_candidates(
    root: Path, candidates: dict[str, bytes], names: tuple[str, ...]
) -> tuple[str, ...]:
    selected = {name: candidates[name] for name in names}
    validate_toml_candidates(selected)
    changed = plan_changes(root, candidates, names)
    for name in changed:
        atomic_replace(root / name, candidates[name])
    return changed


def refresh_lockfiles(
    root: Path,
    *,
    run_command: RunCommand = subprocess.run,
) -> None:
    candidates = generate_lockfiles(root, run_command=run_command)
    publish_candidates(root, candidates, LOCK_FILES)


def configured_tools(root: Path, profile: str) -> tuple[str, ...]:
    tools: dict[str, None] = {}
    for config_name in profile_config_files(profile):
        with (root / config_name).open("rb") as config_file:
            for tool in tomllib.load(config_file).get("tools", {}):
                tools[tool] = None
    return tuple(tools)


def finalize_staged_update(
    root: Path,
    stage: Path,
    *,
    tools: tuple[str, ...] = (),
    run_command: RunCommand = subprocess.run,
) -> None:
    set_tool_locking(stage, locked=True)
    lock_candidates = generate_lockfiles(stage, tools=tools, run_command=run_command)
    candidates = {
        **{name: (stage / name).read_bytes() for name in CONFIG_FILES},
        **lock_candidates,
    }
    publish_candidates(root, candidates, (*CONFIG_FILES, *LOCK_FILES))


def update_tools(
    root: Path,
    *,
    run_command: RunCommand = subprocess.run,
) -> None:
    with staged_repository(root, locked=False) as stage:
        for profile in LOCK_PROFILES:
            run_mise(
                stage,
                "--env",
                profile,
                "upgrade",
                "--bump",
                *configured_tools(stage, profile),
                env_overrides={"MISE_LOCKFILE": "0"},
                run_command=run_command,
            )
        finalize_staged_update(root, stage, run_command=run_command)


def update_unsupported_tools(
    root: Path,
    *,
    run_command: RunCommand = subprocess.run,
) -> None:
    with staged_repository(root, locked=False) as stage:
        for profile, tools in UNSUPPORTED_TOOLS.items():
            run_mise(
                stage,
                "--env",
                profile,
                "upgrade",
                "--bump",
                *tools,
                env_overrides={"MISE_LOCKFILE": "0"},
                run_command=run_command,
            )
        finalize_staged_update(root, stage, run_command=run_command)


def update_manual_tools(
    root: Path,
    *,
    run_command: RunCommand = subprocess.run,
) -> None:
    tools = tuple(
        dict.fromkeys(
            tool
            for profile_tools in MANUAL_MERGE_TOOLS.values()
            for tool in profile_tools
        )
    )
    if not tools:
        return
    with staged_repository(root, locked=False) as stage:
        for profile, profile_tools in MANUAL_MERGE_TOOLS.items():
            run_mise(
                stage,
                "--env",
                profile,
                "upgrade",
                "--bump",
                *profile_tools,
                env_overrides={"MISE_LOCKFILE": "0"},
                run_command=run_command,
            )
        finalize_staged_update(root, stage, tools=tools, run_command=run_command)


def _read_validation_input(root: Path, name: str) -> dict[str, Any]:
    try:
        with (root / name).open("rb") as stream:
            return tomllib.load(stream)
    except (OSError, ValueError) as error:
        raise ValueError(f"{name}: {error}") from error


def validate_http_lock_urls(
    source: str,
    tool: str,
    request: ToolRequest,
    version: str,
    entries: list[Record],
    platforms: Iterable[str],
) -> None:
    """Check that declared http: archive URLs and checksums match committed locks."""
    lock_name = source.replace(".toml", ".lock")
    declared_platforms = request.options.get("platforms", {})
    for platform in sorted(set(platforms) | declared_platforms.keys()):
        if not request.supports_os(platform.split("-", 1)[0]):
            continue
        artifact = declared_platforms.get(platform, {})
        template = artifact.get("url", request.options.get("url"))
        if template is None:
            continue
        context = f"{source}: {tool}@{version}: {platform}: url"
        if not isinstance(template, str):
            raise TypeError(f"{context} must be a string")
        # Repository HTTP URLs are literals or use only mise's version variable.
        # Fail closed on richer templates instead of silently skipping validation;
        # never evaluate arbitrary template functions during offline validation.
        try:
            expected = expand_http_url(template, version)
        except ValueError as error:
            raise ValueError(f"{context}: offline validation {error}") from error
        locked_artifacts = [
            locked
            for entry in entries
            if isinstance(locked := platform_artifact(entry, platform), dict)
        ]
        if not any(locked.get("url") == expected for locked in locked_artifacts):
            raise ValueError(
                f"{context}: {lock_name} does not match declared URL {expected!r}"
            )
        checksum = artifact.get("checksum", request.options.get("checksum"))
        if checksum is not None and not any(
            locked.get("checksum") == checksum for locked in locked_artifacts
        ):
            raise ValueError(
                f"{source}: {tool}@{version}: {platform}: {lock_name} does not match the declared checksum"
            )


def validate_archive_entries(
    name: str,
    tools: dict[str, list[dict[str, Any]]],
    declarations: dict[str, list[ToolRequest]],
    matches: dict[tuple[str, str], list[ToolRequest]],
    *,
    platforms: Iterable[str] = PLATFORMS.split(","),
    unavailable_archives: dict[str, set[str]] = UNAVAILABLE_ARCHIVES,
) -> None:
    target_platforms = tuple(platforms)
    for tool, entries in tools.items():
        for entry in entries:
            backend, version = entry["backend"], entry["version"]
            context = f"{name}: {tool}@{version}"
            # For a locked version, require the platforms of its matched requests.
            # Unreferenced entries retain tool-wide scope; private runtimes have
            # no direct declarations and must cover every repository target.
            archive_backend = backend.split(":", 1)[0] in {"aqua", "github", "http"}
            if archive_backend or backend in {
                "core:node",
                "core:python",
                "core:ruby",
                "core:go",
                "core:bun",
            }:
                requests = matches.get((tool, version), declarations.get(tool))
                for platform in target_platforms:
                    if requests is not None and not any(
                        request.supports_os(platform.split("-", 1)[0])
                        for request in requests
                    ):
                        continue
                    artifact = platform_artifact(entry, platform)
                    if artifact is None and platform in unavailable_archives.get(
                        tool, set()
                    ):
                        continue
                    if not isinstance(artifact, dict):
                        raise TypeError(f"{context}: missing {platform} archive")
                    location = f"{context}: {platform}"
                    url = artifact.get("url")
                    if (
                        not isinstance(url, str)
                        or urlsplit(url).scheme != "https"
                        or not urlsplit(url).netloc
                    ):
                        raise ValueError(
                            f"{location}: url must be an absolute HTTPS URL"
                        )
                    checksum = artifact.get("checksum")
                    if not isinstance(checksum, str) or not re.fullmatch(
                        r"sha256:[0-9a-f]{64}", checksum
                    ):
                        raise ValueError(
                            f"{location}: checksum must be a SHA-256 digest"
                        )
                    if "provenance" in artifact and (
                        not isinstance(artifact["provenance"], str)
                        or not artifact["provenance"]
                    ):
                        raise ValueError(
                            f"{location}: provenance must be a nonempty string"
                        )


def validate_lockfiles(
    root: Path,
    *,
    config_files: tuple[str, ...] = CONFIG_FILES,
    platform_files: tuple[str, ...] = PLATFORM_CONFIG_FILES,
    lock_files: tuple[str, ...] = LOCK_FILES,
    profiles: tuple[str, ...] = PROFILES,
    platforms: str = PLATFORMS,
    run_command: RunCommand = subprocess.run,
) -> None:
    """Validate all repository mise lockfiles against declared tools and URLs."""
    # Validity is independent of today's upstream metadata. Refreshing all
    # artifacts here made unrelated PRs fail when Python published another
    # standalone build for an already-pinned version.
    configs = {name: _read_validation_input(root, name) for name in config_files}
    for name in platform_files:
        if (root / name).exists() and _read_validation_input(root, name).get("tools"):
            raise ValueError(
                f"{name}: platform configs have no lockfile; declare tools in "
                "mise.toml with an os filter instead"
            )
    if configs["mise.toml"].get("tool_config", {}).get("locked") is not True:
        raise ValueError(
            "mise.toml: tool_config.locked must be true for lock validation"
        )
    declarations = {
        name: read_tool_declarations(config.get("tools", {}), name)
        for name, config in configs.items()
    }
    records = {
        name: LockRecords(name, _read_validation_input(root, name))
        for name in lock_files
    }
    locks = {name: lock.checked_tools() for name, lock in records.items()}
    matches: dict[str, dict[tuple[str, str], list[ToolRequest]]] = {
        name: {} for name in lock_files
    }
    for resolution in _resolve_lock_profiles(
        root,
        configs,
        declarations,
        locks,
        config_files=config_files,
        lock_files=lock_files,
        profiles=profiles,
        run_command=run_command,
    ):
        for match in resolution.matches:
            if match.lock_name not in matches:
                raise ValueError(
                    f"{match.source}: {match.tool}: no committed lockfile {match.lock_name}"
                )
            requests = matches[match.lock_name].setdefault(
                (match.tool, match.version), []
            )
            if match.request not in requests:
                requests.append(match.request)
    target_platforms = platforms.split(",")
    for name, tools in locks.items():
        source = name.replace(".lock", ".toml")
        validate_archive_entries(
            name, tools, declarations[source], matches[name], platforms=target_platforms
        )
        # Native resolution checks HTTP options but ignores declared URLs.
        for (tool, version), requests in matches[name].items():
            if tool.startswith("http:"):
                entries = records[name].matching(tool, version)
                for request in requests:
                    validate_http_lock_urls(
                        source, tool, request, version, entries, target_platforms
                    )


def check_lockfiles(
    root: Path,
    *,
    run_command: RunCommand = subprocess.run,
) -> None:
    try:
        validate_lockfiles(root, run_command=run_command)
    except (ValueError, TypeError, OSError, subprocess.TimeoutExpired) as error:
        raise SystemExit(
            f"mise lock validation failed:\n{error}\n"
            "After intentional tool changes, run `mise run lock` (or "
            "`/usr/bin/python3 mise.lock.py refresh`) on Linux and commit the updated locks."
        ) from error
    print("mise locks match configuration and contain required download metadata")


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Update and verify repository mise lockfiles"
    )
    parser.add_argument(
        "action",
        choices=("check", "refresh", "update", "update-unsupported", "update-manual"),
    )
    arguments = parser.parse_args()
    if arguments.action == "check":
        check_lockfiles(ROOT)
    elif arguments.action == "refresh":
        refresh_lockfiles(ROOT)
    elif arguments.action == "update-unsupported":
        update_unsupported_tools(ROOT)
    elif arguments.action == "update-manual":
        update_manual_tools(ROOT)
    else:
        update_tools(ROOT)


if __name__ == "__main__":
    main()
