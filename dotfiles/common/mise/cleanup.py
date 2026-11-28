"""Preflight an explicit workstation cleanup, then let the native managers apply it."""

import contextlib
import json
import re
import shlex
import subprocess
import sys
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path

from cleanup_host import (
    DEFAULT_PROCESS_HOST,
    Blocker,
    Plan,
    PlatformAdditions,
    PlatformMaintenance,
    ProcessHost,
    report,
)

MISE_PRUNE = ("mise", "prune")
MISE_CACHE_PRUNE = ("mise", "cache", "prune")


@dataclass(frozen=True)
class PosixMaintenance:
    host: ProcessHost = DEFAULT_PROCESS_HOST

    def interrupt_guard(self) -> contextlib.AbstractContextManager[None]:
        return contextlib.nullcontext()

    def validate_profile(self, profile: str | None) -> str | None:
        return profile

    def augment_plan(
        self, targets: Sequence[Path], *, show: bool
    ) -> PlatformAdditions:
        del targets, show
        return PlatformAdditions()

    def report_plan(self, plan: Plan, *, profile: str | None) -> list[str]:
        del profile
        return [item.message for item in plan.processes]

    def apply(
        self,
        *,
        profile: str | None,
        worker: bool,
        preflight_fn: Callable[[bool], Plan],
        prune_fn: Callable[[Plan], int],
        worker_command: tuple[str, ...],
    ) -> int:
        del profile, worker, worker_command
        return prune_fn(preflight_fn(False))


def _default_platform(darwin: bool) -> PlatformMaintenance:
    if not darwin:
        return PosixMaintenance()
    import cleanup_macos as macos

    return macos.MacOSMaintenance()


def pipx_blockers(installs: list[Path]) -> list[str]:
    python_versions = [path for path in installs if path.parent.name == "python"]
    if not python_versions:
        return []
    versions = {path.resolve() for path in python_versions}
    removing = {path.resolve() for path in installs}
    configs = {
        cfg.resolve()
        for root in {path.parent.parent for path in python_versions}
        for cfg in root.glob("pipx-*/*/*/pyvenv.cfg")
    }
    blockers = []
    for cfg in sorted(configs):
        if cfg.parent.parent in removing:
            continue  # This environment is being removed too, including any aliases.
        # Resolve aliases for symlinked interpreters, and check the base
        # interpreter recorded by virtualenvs that copy the executable.
        references = [(cfg.parent / "bin/python").resolve()]
        for line in cfg.read_text().splitlines():
            key, _, value = line.partition("=")
            if key.strip() == "home":
                references.append(Path(value.strip()).resolve())
        for reference in references:
            if versions.intersection((reference, *reference.parents)):
                blockers.append(f"{cfg.parent.parent} still uses {reference}")
                break
    return blockers


def parse_mise_blocker(line: str) -> Blocker:
    _, marker, detail = line.partition("is kept: still running")
    scope = detail if marker else line
    pids = tuple(dict.fromkeys(int(pid) for pid in re.findall(r"\bpid (\d+)\b", scope)))
    more_match = re.search(r"\band (\d+) more\b", scope)
    more_count = int(more_match[1]) if more_match else 0
    mise_tool: tuple[str, str] | None = None
    reason: str | None = None
    match = re.match(r"^\s*mise\s+(\S+)\s+is kept: still running\b", line)
    if match:
        spec = match[1]
        if "@" in spec:
            tool, version = spec.rsplit("@", 1)
            if tool and version:
                mise_tool = (tool, version)
                reason = spec
    return Blocker(
        message=line,
        pids=pids,
        reason=reason,
        mise_tool=mise_tool,
        more_count=more_count,
    )


def preflight(
    *,
    show: bool,
    platform: PlatformMaintenance | None = None,
) -> Plan:
    active = (
        platform
        if platform is not None
        else _default_platform(sys.platform == "darwin")
    )
    preview = active.host.command(*MISE_PRUNE, "--dry-run", show=show)
    processes = [
        parse_mise_blocker(line)
        for line in preview.splitlines()
        if " is kept: still running" in line
    ]
    catalog = json.loads(
        active.host.command(
            "mise",
            "ls",
            "--prunable",
            "--json",
            stdout_only=True,
        )
    )
    installs = [
        Path(item["install_path"]) for rows in catalog.values() for item in rows
    ]
    targets = list(installs)
    additions = active.augment_plan(targets, show=show)
    steps = list(additions.steps)
    targets.extend(additions.targets)
    processes.extend(additions.blockers)
    return Plan(steps, targets, pipx_blockers(installs), processes)


def prune(plan: Plan, *, host: ProcessHost | None = None) -> int:
    if plan.references or plan.processes:
        report(
            "Cleanup blocked; no packages were pruned:",
            [*plan.references, *(item.message for item in plan.processes)],
        )
        return 1
    effective_host = DEFAULT_PROCESS_HOST if host is None else host
    effective_host.command(*MISE_PRUNE, "--yes", show=True)
    effective_host.command(*MISE_CACHE_PRUNE, show=True)
    for step in plan.steps:
        effective_host.command(*step, show=True)
    return 0


def worker_command() -> tuple[str, ...]:
    return (sys.executable, str(Path(__file__).resolve()), "worker")


def cleanup(
    *,
    apply: bool,
    worker: bool = False,
    profile: str | None = None,
    platform: PlatformMaintenance | None = None,
) -> int:
    active = (
        platform
        if platform is not None
        else _default_platform(sys.platform == "darwin")
    )
    selected_profile = active.validate_profile(
        active.host.env_get("MISE_ENV") if profile is None else profile
    )
    if apply:
        return active.apply(
            profile=selected_profile,
            worker=worker,
            preflight_fn=lambda show: preflight(show=show, platform=active),
            prune_fn=lambda plan: prune(plan, host=active.host),
            worker_command=worker_command(),
        )

    plan = preflight(show=True, platform=active)
    active.host.command(*MISE_CACHE_PRUNE, "--dry-run", show=True)
    unknown = active.report_plan(plan, profile=selected_profile)
    report("Retained environments blocking cleanup:", plan.references)
    report("Running processes that need manual attention:", unknown)
    return 0


def main() -> int:
    args = sys.argv[1:]
    if args not in (["apply"], ["plan"], ["worker"]):
        print("usage: cleanup.py apply|plan", file=sys.stderr)
        return 2
    mode = args[0]
    platform = _default_platform(sys.platform == "darwin")
    guard: contextlib.AbstractContextManager[None] = (
        platform.interrupt_guard() if mode != "plan" else contextlib.nullcontext()
    )
    try:
        with guard:
            return cleanup(
                apply=mode != "plan",
                worker=mode == "worker",
                platform=platform,
            )
    except (KeyboardInterrupt, EOFError):
        print("Cleanup interrupted.", file=sys.stderr)
    except subprocess.CalledProcessError as exc:
        print(
            f"Cleanup stopped: {shlex.join(exc.cmd)} exited {exc.returncode}",
            file=sys.stderr,
        )
    except (KeyError, OSError, ValueError, subprocess.TimeoutExpired) as exc:
        print(f"Cleanup stopped: {exc}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
