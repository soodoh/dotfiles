"""POSIX-safe command runner, base host, and maintenance seam for workstation cleanup."""

import contextlib
import os
import subprocess
import sys
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol


def cleanup_env(environ: Mapping[str, str] | None = None) -> dict[str, str]:
    base = dict(os.environ if environ is None else environ)
    base.update(
        NO_COLOR="1",
        MISE_QUIET="0",
        MISE_LOG_LEVEL="info",
        HOMEBREW_NO_AUTO_UPDATE="1",
        # Mise's formula plan owns orphan removal. Don't let native cleanup add
        # an independent uninstall pass on top of that plan.
        HOMEBREW_NO_AUTOREMOVE="1",
    )
    return base


def run(
    *command: str,
    show: bool = False,
    stdout_only: bool = False,
    runner: Callable[..., subprocess.CompletedProcess[str]] = subprocess.run,
    environ: Mapping[str, str] | None = None,
) -> str:
    result = runner(
        command,
        env=cleanup_env(environ),
        capture_output=True,
        text=True,
        check=False,
    )
    if show or result.returncode:
        print(result.stdout, end="", flush=True)
        print(result.stderr, end="", file=sys.stderr, flush=True)
    result.check_returncode()
    return result.stdout if stdout_only else result.stdout + result.stderr


def report(heading: str, issues: Sequence[str]) -> None:
    if issues:
        print(heading, file=sys.stderr)
        print("\n".join(dict.fromkeys(issues)), file=sys.stderr)


@dataclass(frozen=True)
class ProcessHost:
    run: Callable[..., subprocess.CompletedProcess[str]] = subprocess.run
    environ: Mapping[str, str] | None = None

    def env_get(self, key: str) -> str | None:
        source = os.environ if self.environ is None else self.environ
        return source.get(key)

    def probe(self, *args: str) -> subprocess.CompletedProcess[str]:
        kwargs: dict[str, object] = {
            "check": False,
            "capture_output": True,
            "text": True,
            "timeout": 15,
        }
        if self.environ is not None:
            kwargs["env"] = dict(self.environ)
        return self.run(args, **kwargs)

    def command(
        self,
        *args: str,
        show: bool = False,
        stdout_only: bool = False,
    ) -> str:
        return run(
            *args,
            show=show,
            stdout_only=stdout_only,
            runner=self.run,
            environ=self.environ,
        )


@dataclass(frozen=True)
class Blocker:
    message: str
    pids: tuple[int, ...] = ()
    reason: str | None = None
    mise_tool: tuple[str, str] | None = None
    more_count: int = 0

    @property
    def truncated(self) -> bool:
        return self.more_count > 0


DEFAULT_PROCESS_HOST = ProcessHost()


@dataclass
class Plan:
    steps: list[tuple[str, ...]]
    targets: list[Path]
    references: list[str]
    processes: list[Blocker]


@dataclass(frozen=True)
class PlatformAdditions:
    steps: tuple[tuple[str, ...], ...] = ()
    targets: tuple[Path, ...] = ()
    blockers: tuple[Blocker, ...] = ()


class PlatformMaintenance(Protocol):
    @property
    def host(self) -> ProcessHost: ...

    def interrupt_guard(self) -> contextlib.AbstractContextManager[None]: ...

    def validate_profile(self, profile: str | None) -> str | None: ...

    def augment_plan(
        self, targets: Sequence[Path], *, show: bool
    ) -> PlatformAdditions: ...

    def report_plan(self, plan: Plan, *, profile: str | None) -> list[str]: ...

    def apply(
        self,
        *,
        profile: str | None,
        worker: bool,
        preflight_fn: Callable[[bool], Plan],
        prune_fn: Callable[[Plan], int],
        worker_command: tuple[str, ...],
    ) -> int: ...
