"""Local macOS maintenance for the explicit cleanup task."""

import contextlib
import json
import os
import re
import shlex
import shutil
import signal
import subprocess
import sys
import tomllib
from collections.abc import Callable, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass, field
from functools import partial
from pathlib import Path
from typing import Protocol

import macos_host as host
from cleanup_host import Blocker, Plan, PlatformAdditions, report

LSOF = "/usr/sbin/lsof"
MISE_PACKAGES = ("mise", "bootstrap", "packages", "prune", "--manager")
BREW_CLEANUP = ("brew", "cleanup")
BREW_PREFIX = Path(os.environ.get("MISE_SYSTEM_BREW_PREFIX") or "/opt/homebrew")
MACOS_PROFILES = frozenset({"personal-macos", "work-macos"})

# Wait even if mise itself fails before starting the Python worker, and leave
# successful runs with nonfatal warnings readable without trying to parse them.
HANDOFF_SCRIPT = (
    '"$@"; status=$?; '
    'if [ "$status" -eq 0 ]; then printf "\\nCleanup finished. Review any warnings above.\\n"; '
    'else printf "\\nCleanup incomplete (exit %s). Review the output above.\\n" "$status"; fi; '
    'printf "Press Enter to close this window. "; IFS= read -r reply; exit "$status"'
)


def _confirm(prompt: str) -> bool:
    return input(prompt).strip().lower() in {"y", "yes"}


@dataclass(frozen=True)
class Host(host.MacOSHost):
    brew_prefix: Path = BREW_PREFIX
    popen: Callable[..., subprocess.Popen] = subprocess.Popen
    which: Callable[[str], str | None] = shutil.which
    kill: Callable[[int, int], None] = os.kill
    confirm: Callable[[str], bool] = _confirm
    pid: Callable[[], int] = os.getpid
    ppid: Callable[[], int] = os.getppid
    uid: Callable[[], int] = os.getuid
    home: Callable[[], Path] = Path.home


DEFAULT_HOST = Host()


class _ProbeHost(Protocol):
    """Inspection-only host seam used during planning and blocker checks.

    Excludes side-effecting host primitives (`run`, `popen`, `kill`, `confirm`,
    `maintenance_lock`, `wait_for`); callers must only pass dry-run/read-only
    commands to `command()` and `probe()`.
    """

    @property
    def brew_prefix(self) -> Path: ...

    @property
    def which(self) -> Callable[[str], str | None]: ...

    @property
    def pid(self) -> Callable[[], int]: ...

    @property
    def ppid(self) -> Callable[[], int]: ...

    @property
    def uid(self) -> Callable[[], int]: ...

    @property
    def home(self) -> Callable[[], Path]: ...

    def env_get(self, key: str) -> str | None: ...

    def probe(self, *args: str) -> subprocess.CompletedProcess[str]: ...

    def command(
        self,
        *args: str,
        show: bool = False,
        stdout_only: bool = False,
    ) -> str: ...


@dataclass(frozen=True)
class _OpenFileEntry:
    pid: int
    command: str
    fd: str | None
    inode: str | None
    name: str


@dataclass(frozen=True)
class _OpenFileBlocker:
    message: str
    pid: int | None
    target: str


@dataclass(frozen=True)
class UserAgentJob(host.LaunchdJob):
    programs: tuple[Path, ...] = ()

    def __post_init__(self):
        if not self.domain.startswith("gui/"):
            raise ValueError(
                f"workstation cleanup only manages user LaunchAgents, not {self.target}"
            )


@dataclass(frozen=True)
class _Change:
    job: UserAgentJob
    pids: set[int]
    blocking: bool
    reason: str


@dataclass(frozen=True)
class _Herdr:
    binary: Path
    name: str
    socket: str

    @property
    def command(self) -> tuple[str, ...]:
        # In a pane, the inherited socket would otherwise override the session.
        base = (
            "/usr/bin/env",
            "-u",
            "HERDR_SOCKET_PATH",
            "-u",
            "HERDR_ENV",
            str(self.binary),
        )
        return base if self.name == "default" else (*base, "--session", self.name)


@dataclass(frozen=True)
class _BlockingProcess:
    pid: int
    identity: str
    name: str
    parent: str | None
    reasons: tuple[str, ...]


def _parse_lsof(output: str) -> list[_OpenFileEntry]:
    """Parse null-delimited `lsof -F0...` records into structured entries."""
    entries: list[_OpenFileEntry] = []
    pid: int | None = None
    command = "?"
    fd: str | None = None
    inode: str | None = None
    for item in output.split("\0"):
        field = item.lstrip("\n")
        if not field:
            continue
        tag, value = field[0], field[1:]
        if tag == "p":
            pid, command, fd, inode = int(value), "?", None, None
        elif tag == "c":
            command = value
        elif tag == "f":
            fd, inode = value, None
        elif tag == "i":
            inode = value
        elif tag == "n" and pid is not None:
            entries.append(_OpenFileEntry(pid, command, fd, inode, value))
    return entries


def _package_targets(manager: str, output: str, prefix: Path) -> list[Path]:
    root = prefix / ("Cellar" if manager == "brew" else "Caskroom")
    marker = f"remove {manager}:"
    targets = []
    for line in output.splitlines():
        if not line.startswith(marker):
            continue
        name, version = line[len(marker) :].rsplit("@", 1)
        directory = root / name.rsplit("/", 1)[-1] / version
        if not directory.is_dir():
            raise ValueError(f"can't locate the planned removal: {directory}")
        targets.append(directory)
        if manager == "brew-cask":
            with (directory / ".mise-cask.toml").open("rb") as receipt:
                for record in tomllib.load(receipt)["targets"]:
                    targets.append(Path(record["path"]))
    if not targets and f"{manager}: nothing to prune" not in output:
        raise ValueError(f"can't read mise's {manager} prune plan")
    return targets


def _brew_cleanup_targets(output: str) -> list[Path]:
    targets = []
    for line in output.splitlines():
        if line.startswith("Would remove: "):
            path, _ = line.removeprefix("Would remove: ").rsplit(" (", 1)
        elif line.startswith(
            ("Would remove (broken link): ", "Would remove (empty directory): ")
        ):
            path = line.split(": ", 1)[1]
        elif line.startswith("Would remove"):
            raise ValueError(f"can't read Brew's cleanup candidate: {line}")
        else:
            continue
        targets.append(Path(path))
    return targets


def _open_file_blockers(
    targets: Sequence[Path], open_files: str
) -> list[_OpenFileBlocker]:
    roots = {path for target in targets for path in (target, target.resolve())}
    matches: set[tuple[Path, int, str]] = set()
    for entry in _parse_lsof(open_files):
        if not entry.name.startswith("/"):
            continue
        path = Path(entry.name)
        matches.update(
            (root, entry.pid, entry.command)
            for root in roots.intersection((path, *path.parents))
        )
    return [
        _OpenFileBlocker(
            f"{root} is open in {name} (PID {pid})", pid or None, str(root)
        )
        for root, pid, name in sorted(matches)
    ]


def _descendants(
    pids: Sequence[int] | set[int], tree: Mapping[int, tuple[int, str]]
) -> set[int]:
    found = set(pids)
    while (
        children := {pid for pid, (parent, _) in tree.items() if parent in found}
        - found
    ):
        found.update(children)
    return found


def _check_replacements(programs: Sequence[Path], targets: Sequence[Path]) -> None:
    roots = {path for target in targets for path in (target, target.resolve())}
    for program in programs:
        binary = program.resolve()
        if not binary.is_file() or not os.access(binary, os.X_OK):
            raise ValueError(
                f"no retained replacement for {program}: no executable file at {binary}; "
                "install or relink the selected version first"
            )
        if removal := next(
            (path for path in (binary, *binary.parents) if path in roots), None
        ):
            raise ValueError(
                f"no retained replacement for {program}: {binary} is covered by planned "
                f"removal: {removal}; correct the removal plan or link a retained version first"
            )


def _pids_matching_command(paths: Sequence[Path], ps_commands: str) -> set[int]:
    roots = {str(p) for path in paths for p in (path, path.resolve())}
    if not roots:
        return set()
    pattern = re.compile(
        r"(?:^|[\s=:\"'\\])(?:"
        + "|".join(re.escape(root) for root in sorted(roots, key=len, reverse=True))
        + r")(?=$|/|[\s:\"'\\])"
    )
    matches: set[int] = set()
    for line in ps_commands.splitlines():
        parts = line.strip().split(maxsplit=1)
        if len(parts) < 2:
            continue
        pid_text, command = parts
        if pid_text.isdigit() and pattern.search(command):
            matches.add(int(pid_text))
    return matches


@dataclass(frozen=True)
class _MaintenancePlan:
    changes: tuple[_Change, ...]
    before: tuple[_Herdr, ...]
    after: tuple[_Herdr, ...]
    fish: dict[int, str]
    processes: tuple[_BlockingProcess, ...]
    unknown: tuple[str, ...]
    brew_prefix: Path

    @property
    def has_actions(self) -> bool:
        return bool(
            self.changes or self.before or self.after or self.fish or self.processes
        )

    @property
    def programs(self) -> list[Path]:
        programs = [
            program for change in self.changes for program in change.job.programs
        ]
        programs.extend(session.binary for session in (*self.before, *self.after))
        if self.fish:
            programs.append(self.brew_prefix / "bin/fish")
        return programs

    def summary_lines(self) -> list[str]:
        lines = []
        for change in self.changes:
            action = "Pause for prune" if change.blocking else "Refresh after prune"
            lines.append(f"{action}: {change.job.target} — {change.reason}")
        for action, sessions in (
            ("Pause for prune", self.before),
            ("Refresh after prune", self.after),
        ):
            for session in sessions:
                lines.append(f"{action}: Herdr session {session.name}")
        for pid, identity in self.fish.items():
            lines.append(
                f"Close blocking Fish shell on {identity.split()[1]} (PID {pid})"
            )
        for proc in self.processes:
            parent = f", child of {proc.parent}" if proc.parent else ""
            reasons = ", ".join(proc.reasons)
            detail = f" — holds {reasons}" if reasons else ""
            lines.append(
                f"Terminate blocking process: {proc.name} (PID {proc.pid}{parent}){detail}"
            )
        if not lines:
            lines.append(
                "No managed services, sessions, or processes need to be stopped or restarted."
            )
        return lines

    def check_replacements(self, targets: Sequence[Path]) -> None:
        _check_replacements(self.programs, targets)


@dataclass(frozen=True)
class _HomebrewInspector:
    """Read-only Homebrew and mise package-prune dry-run inspection."""

    env: _ProbeHost

    def _brew_plan(self, show: bool) -> tuple[list[tuple[str, ...]], list[Path]]:
        steps, paths = [], []
        # Check native cleanup first, before mise changes the set of installed kegs.
        if self.env.which("brew"):
            native = _brew_cleanup_targets(
                self.env.command(*BREW_CLEANUP, "--dry-run", show=show)
            )
            if native:
                paths.extend(native)
                steps.append(BREW_CLEANUP)
        for manager in ("brew-cask", "brew"):
            command = (*MISE_PACKAGES, manager)
            output = self.env.command(*command, "--dry-run", show=show)
            targets = _package_targets(manager, output, self.env.brew_prefix)
            if targets:
                paths.extend(targets)
                steps.append((*command, "--yes"))
            if not show:
                for line in output.splitlines():
                    if "skipped:" in line:
                        print(line, file=sys.stderr)
        if any(not path.is_absolute() for path in paths):
            raise ValueError("Homebrew cleanup preview contained a non-absolute path")
        return steps, paths

    def plan_additions(
        self, existing_targets: Sequence[Path], *, show: bool
    ) -> PlatformAdditions:
        steps, paths = self._brew_plan(show)
        all_targets = [*existing_targets, *paths]
        open_blockers = (
            _open_file_blockers(all_targets, self.env.command(LSOF, "-w", "-nP", "-F0pcn"))
            if all_targets
            else []
        )
        blockers = tuple(
            Blocker(
                message=item.message,
                pids=(item.pid,) if item.pid else (),
                reason=item.target,
            )
            for item in open_blockers
        )
        return PlatformAdditions(tuple(steps), tuple(paths), blockers)


@dataclass(frozen=True)
class _ServiceInspector:
    """Read-only LaunchAgent, Colima/Lima, and stale-executable inspection."""

    env: _ProbeHost

    def jobs(self, profile: str) -> list[UserAgentJob]:
        home = self.env.home()
        prefix = self.env.brew_prefix
        bin_dir = prefix / "bin"
        applications = (
            home / "Applications" if profile == "work-macos" else Path("/Applications")
        )
        agents = (
            ("aerospace", (applications / "AeroSpace.app/Contents/MacOS/AeroSpace",)),
            ("sketchybar", (bin_dir / "sketchybar",)),
            ("borders", (bin_dir / "borders",)),
            ("colima-default", (bin_dir / "colima", bin_dir / "limactl")),
            ("moshi-hook", (prefix / "opt/moshi-hook/bin/moshi-hook",)),
        )
        if profile == "work-macos":
            agents += (("tailscale-control-proxy", (bin_dir / "gost",)),)
        gui = f"gui/{self.env.uid()}"
        return [
            UserAgentJob(
                gui,
                f"dev.mise.{name}",
                home / f"Library/LaunchAgents/dev.mise.{name}.plist",
                programs,
            )
            for name, programs in agents
        ]

    def lima_instances(self) -> list[dict]:
        lima_home = self.env.home() / ".colima/_lima"
        listing = host.checked(
            self.env.probe(
                "/usr/bin/env",
                f"LIMA_HOME={lima_home}",
                str(self.env.brew_prefix / "bin/limactl"),
                "list",
                "--json",
            )
        )
        return [json.loads(line) for line in listing.splitlines()]

    def _colima_pids(self, tree: Mapping[int, tuple[int, str]]) -> set[int]:
        # Lima and Colima can reparent helpers to launchd, outside the wrapper's tree.
        vm_dir = self.env.home() / ".colima/_lima"
        running = {
            vm["name"] for vm in self.lima_instances() if vm["status"] != "Stopped"
        }
        if "colima" not in running:
            return set()
        candidates = [
            pid for pid, (_, name) in tree.items() if name in {"colima", "limactl"}
        ]
        if not candidates:
            return set()
        output = self.env.probe(
            "/bin/ps", "-p", ",".join(map(str, candidates)), "-o", "pid=,command="
        )
        pids = set()
        for line in output.stdout.splitlines():
            parts = line.split(maxsplit=1)
            if len(parts) < 2 or not parts[0].isdigit():
                continue
            pid, command = parts
            if (
                f"{vm_dir}/colima/" in command
                or (running == {"colima"} and f"{vm_dir}/_networks/" in command)
                or re.search(r"\bcolima daemon start default(?:\s|$)", command)
            ):
                pids.add(int(pid))
        return pids

    def _stale_programs(self, pids: set[int], programs: Sequence[Path]) -> list[str]:
        if not pids or not programs:
            return []
        result = self.env.probe(
            LSOF,
            "-w",
            "-nP",
            "-a",
            "-d",
            "txt",
            "-p",
            ",".join(map(str, sorted(pids))),
            "-F0pfin",
        )
        if result.returncode and result.stderr:
            host.checked(result)
        running = {
            (Path(entry.name), entry.inode)
            for entry in _parse_lsof(result.stdout)
            if entry.name.startswith("/")
        }
        outdated = []
        for program in programs:
            current = program.resolve()
            if not current.is_file():
                continue
            ino = str(current.stat().st_ino)
            if any(
                path.name == current.name
                and (path != current or (node and node != ino))
                for path, node in running
            ):
                outdated.append(current.name)
        return outdated

    def changes(
        self,
        profile: str,
        blockers: set[int],
        tree: Mapping[int, tuple[int, str]],
    ) -> list[_Change]:
        result = []
        for job in self.jobs(profile):
            pid = job.pid(env=self.env)
            if pid is None:
                continue  # Do not start stopped or unloaded jobs.
            pids = _descendants({pid}, tree)
            if job.label == "dev.mise.colima-default":
                pids.update(_descendants(self._colima_pids(tree), tree))
            if pids & blockers:
                result.append(
                    _Change(job, pids, True, "holds a planned removal target")
                )
            elif stale := self._stale_programs(pids, job.programs):
                result.append(
                    _Change(job, pids, False, "stale executable: " + ", ".join(stale))
                )
        return result


@dataclass(frozen=True)
class _HerdrInspector:
    """Read-only Herdr session status and socket ownership inspection."""

    env: _ProbeHost

    def status(self, session: _Herdr) -> dict:
        return json.loads(
            host.checked(self.env.probe(*session.command, "status", "--json"))
        )["server"]

    def pids(
        self, session: _Herdr, tree: Mapping[int, tuple[int, str]]
    ) -> set[int]:
        candidates = [pid for pid, (_, name) in tree.items() if name == "herdr"]
        if not candidates:
            return set()
        result = self.env.probe(
            LSOF,
            "-w",
            "-nP",
            "-a",
            "-U",
            "-p",
            ",".join(map(str, candidates)),
            "-F0pn",
        )
        owners = {
            entry.pid
            for entry in _parse_lsof(result.stdout)
            if entry.name == session.socket
        }
        return _descendants(owners, tree)

    def stale_sessions(self) -> list[_Herdr]:
        binary = Path(host.checked(self.env.probe("mise", "which", "herdr")).strip())
        sessions = json.loads(
            host.checked(self.env.probe(str(binary), "session", "list", "--json"))
        )["sessions"]
        result = []
        for row in sessions:
            if row["running"]:
                session = _Herdr(binary, row["name"], row["socket_path"])
                status = self.status(session)
                if status.get("server_binary_stale") or status.get("restart_needed"):
                    result.append(session)
        return result


@dataclass(frozen=True)
class _ProcessInspector:
    """Read-only process tree, Fish shell, and mise blocker inspection."""

    env: _ProbeHost

    def needs_handoff(self) -> bool:
        if any(self.env.env_get(var) for var in ("HERDR_ENV", "HERDR_SOCKET_PATH")):
            return True
        pid = self.env.ppid()
        seen: set[int] = set()
        while pid > 1 and pid not in seen:
            seen.add(pid)
            result = self.env.probe("/bin/ps", "-p", str(pid), "-o", "ppid=,comm=")
            if result.returncode == 1 and not result.stderr:
                break  # Parent process exited while walking the tree.
            info = host.checked(result).split(maxsplit=1)
            if len(info) < 2:
                break
            parent, name = info
            if Path(name.strip()).name.lstrip("-") in {"fish", "herdr"}:
                return True
            pid = int(parent)
        return False

    def process_tree(self) -> dict[int, tuple[int, str]]:
        result = host.checked(self.env.probe("/bin/ps", "-axo", "pid=,ppid=,comm="))
        tree: dict[int, tuple[int, str]] = {}
        for line in result.splitlines():
            parts = line.split(maxsplit=2)
            if len(parts) < 3 or not (parts[0].isdigit() and parts[1].isdigit()):
                continue
            pid, parent, name = parts
            tree[int(pid)] = (int(parent), Path(name).name.lstrip("-"))
        return tree

    def fish_identity(self, pid: int) -> str | None:
        if pid <= 1:
            return None
        result = self.env.probe(
            "/bin/ps", "-p", str(pid), "-o", "uid=,tty=,lstart=,comm="
        )
        if result.returncode == 1 and not result.stderr:
            return None  # Process exited.
        identity = host.checked(result).strip()
        if not identity:
            return None
        parts = identity.split(maxsplit=7)
        if len(parts) < 8:
            return None
        uid, tty, *_, name = parts
        if (
            uid == str(self.env.uid())
            and tty != "??"
            and Path(name).name.lstrip("-") == "fish"
        ):
            return identity
        return None

    def blocking_fish(self, pids: set[int]) -> dict[int, str]:
        fish = {}
        for pid in sorted(pids):
            if not (identity := self.fish_identity(pid)):
                continue
            result = self.env.probe(
                LSOF, "-w", "-nP", "-a", "-d", "txt", "-p", str(pid), "-F0pn"
            )
            if any(
                entry.name.endswith("/bin/fish")
                and entry.name.startswith(f"{self.env.brew_prefix}/Cellar/fish/")
                for entry in _parse_lsof(result.stdout)
            ):
                fish[pid] = identity
        return fish

    def _mise_install_path(self, tool: str, version: str) -> Path | None:
        result = self.env.probe("mise", "ls", "--json", "--", tool)
        if result.returncode:
            return None
        try:
            data = json.loads(result.stdout)
        except ValueError:
            return None
        if isinstance(data, dict):
            rows = data.get(tool, [])
        elif isinstance(data, list):
            rows = data
        else:
            return None
        for row in rows:
            if (
                isinstance(row, dict)
                and row.get("version") == version
                and row.get("install_path")
            ):
                return Path(row["install_path"])
        return None

    def resolve_blockers(
        self, processes: Sequence[Blocker]
    ) -> tuple[list[tuple[Blocker, set[int] | None]], set[int], dict[int, list[str]]]:
        resolved: list[tuple[Blocker, set[int] | None]] = []
        blockers: set[int] = set()
        reasons_by_pid: dict[int, list[str]] = {}
        ps_commands: str | None = None
        open_files: str | None = None

        for item in processes:
            pids: set[int] | None
            if not item.truncated:
                pids = set(item.pids) if item.pids else None
            elif item.mise_tool is None:
                pids = None
            else:
                tool, version = item.mise_tool
                install_path = self._mise_install_path(tool, version)
                if install_path is None:
                    pids = None
                else:
                    if ps_commands is None:
                        ps_commands = host.checked(
                            self.env.probe("/bin/ps", "-axo", "pid=,command=")
                        )
                    if open_files is None:
                        lsof_result = self.env.probe(LSOF, "-w", "-nP", "-F0pcn")
                        if lsof_result.returncode and lsof_result.stderr:
                            host.checked(lsof_result)
                        open_files = lsof_result.stdout
                    discovered = set(item.pids)
                    discovered.update(
                        _pids_matching_command([install_path], ps_commands)
                    )
                    discovered.update(
                        entry.pid
                        for entry in _open_file_blockers([install_path], open_files)
                        if entry.pid
                    )
                    expected = len(item.pids) + item.more_count
                    pids = discovered if len(discovered) >= expected else None

            resolved.append((item, pids))
            if pids:
                blockers.update(pids)
                if item.reason:
                    for pid in pids:
                        reasons_by_pid.setdefault(pid, []).append(item.reason)

        return resolved, blockers, reasons_by_pid

    def protected_pids(self, tree: Mapping[int, tuple[int, str]]) -> set[int]:
        protected: set[int] = set()
        pid = self.env.pid()
        while pid > 1 and pid not in protected:
            protected.add(pid)
            if pid in tree:
                pid = tree[pid][0]
            elif pid == self.env.pid():
                pid = self.env.ppid()
            else:
                break
        return protected

    def process_identity(self, pid: int) -> tuple[str, str] | None:
        if pid <= 1:
            return None
        result = self.env.probe("/bin/ps", "-p", str(pid), "-o", "uid=,lstart=,comm=")
        if result.returncode == 1 and not result.stderr:
            return None  # Process exited.
        identity = host.checked(result).strip()
        if not identity:
            return None
        parts = identity.split(maxsplit=6)
        if len(parts) < 7:
            return None
        uid, *_, comm = parts
        if uid != str(self.env.uid()):
            return None
        return identity, Path(comm.strip()).name.lstrip("-")

    def blocking_processes(
        self,
        pids: set[int],
        tree: Mapping[int, tuple[int, str]],
        reasons_by_pid: Mapping[int, Sequence[str]],
        *,
        protected: set[int],
    ) -> list[_BlockingProcess]:
        matched: list[_BlockingProcess] = []
        for pid in sorted(pids):
            if pid <= 1 or pid in protected:
                continue
            info = self.process_identity(pid)
            if info is None:
                continue
            identity, name = info
            parent: str | None = None
            if pid in tree:
                ppid = tree[pid][0]
                if ppid > 1 and ppid in tree:
                    parent = tree[ppid][1]
            reasons = tuple(dict.fromkeys(reasons_by_pid.get(pid, ())))
            matched.append(_BlockingProcess(pid, identity, name, parent, reasons))
        return matched


@dataclass(frozen=True)
class _BlockerInspector:
    """Read-only maintenance planner composed from focused domain inspectors."""

    env: _ProbeHost
    homebrew: _HomebrewInspector = field(init=False, repr=False)
    services: _ServiceInspector = field(init=False, repr=False)
    herdr: _HerdrInspector = field(init=False, repr=False)
    processes: _ProcessInspector = field(init=False, repr=False)

    def __post_init__(self) -> None:
        object.__setattr__(self, "homebrew", _HomebrewInspector(self.env))
        object.__setattr__(self, "services", _ServiceInspector(self.env))
        object.__setattr__(self, "herdr", _HerdrInspector(self.env))
        object.__setattr__(self, "processes", _ProcessInspector(self.env))

    def plan_additions(
        self, existing_targets: Sequence[Path], *, show: bool
    ) -> PlatformAdditions:
        return self.homebrew.plan_additions(existing_targets, show=show)

    def plan_maintenance(
        self, processes: Sequence[Blocker], profile: str
    ) -> _MaintenancePlan:
        resolved, blockers, reasons_by_pid = self.processes.resolve_blockers(processes)
        tree = self.processes.process_tree()
        changes = tuple(self.services.changes(profile, blockers, tree))
        fish = self.processes.blocking_fish(blockers)
        before, after = [], []
        covered = set(fish)
        for change in changes:
            if change.blocking:
                covered.update(change.pids)
        for session in self.herdr.stale_sessions():
            pids = self.herdr.pids(session, tree) if blockers else set()
            if pids & blockers:
                before.append(session)
                covered.update(pids)
            else:
                after.append(session)
        to_terminate = tuple(
            self.processes.blocking_processes(
                blockers - covered,
                tree,
                reasons_by_pid,
                protected=self.processes.protected_pids(tree),
            )
        )
        covered.update(proc.pid for proc in to_terminate)
        unknown = tuple(
            item.message
            for item, pids in resolved
            if not pids or not pids.issubset(covered)
        )
        return _MaintenancePlan(
            changes,
            tuple(before),
            tuple(after),
            fish,
            to_terminate,
            unknown,
            self.env.brew_prefix,
        )


@dataclass(frozen=True)
class _MutationController:
    """Side-effecting pause, restore, termination, and handoff operations."""

    env: Host
    inspector: _BlockerInspector

    def _run(
        self, command: Sequence[str], *, check: bool = True, timeout: float | None = None
    ) -> subprocess.CompletedProcess[str]:
        kwargs: dict[str, object] = {"check": check}
        if timeout is not None:
            kwargs["timeout"] = timeout
        if self.env.environ is not None:
            kwargs["env"] = dict(self.env.environ)
        return self.env.run(tuple(command), **kwargs)

    def _popen(self, command: Sequence[str], **kwargs: object) -> subprocess.Popen:
        if self.env.environ is not None and "env" not in kwargs:
            kwargs["env"] = dict(self.env.environ)
        return self.env.popen(tuple(command), **kwargs)

    def _open_handoff(self, profile: str, worker_command: Sequence[str]) -> None:
        # Do not start the normal login shell: Fish would attach to Herdr again.
        # A separate Ghostty instance also lets the original window close safely.
        prefix = self.env.brew_prefix
        path = f"{self.env.home() / '.local/bin'}:{prefix / 'bin'}:{prefix / 'sbin'}:/usr/bin:/bin:/usr/sbin:/sbin"
        command = shlex.join(
            (
                "/usr/bin/env",
                "-u",
                "HERDR_ENV",
                "-u",
                "HERDR_SOCKET_PATH",
                "-u",
                "HERDR_PANE_ID",
                "-u",
                "HERDR_BIN_PATH",
                f"PATH={path}",
                f"MISE_SYSTEM_BREW_PREFIX={prefix}",
                "MISE_EXEC_AUTO_INSTALL=false",
                "/bin/sh",
                "-c",
                HANDOFF_SCRIPT,
                "cleanup-handoff",
                "mise",
                "--cd",
                str(host.REPO),
                "--env",
                profile,
                "exec",
                "--",
                *worker_command,
            )
        )
        self._run(
            (
                "/usr/bin/open",
                "-n",
                "-b",
                "com.mitchellh.ghostty",
                "--args",
                "--initial-window=true",
                "--window-save-state=never",
                "--shell-integration=none",
                "--fullscreen=false",
                "--maximize=false",
                "--wait-after-command=false",
                "--quit-after-last-window-closed=true",
                f"--initial-command=shell:{command}",
            ),
            check=True,
        )
        print(
            "Cleanup handed off to Ghostty; it has not finished. Read the result in that window."
        )

    def handoff_if_needed(
        self,
        profile: str,
        *,
        worker: bool,
        worker_command: Sequence[str],
    ) -> bool:
        self.env.check_local_terminal()
        if self.inspector.processes.needs_handoff():
            if worker:
                raise ValueError(
                    "maintenance terminal is not independent of Fish or Herdr"
                )
            self._open_handoff(profile, worker_command)
            return True
        return False

    def _launchctl(self, action: str, *args: str) -> None:
        self._run((host.LAUNCHCTL, action, *args), check=True, timeout=90)

    def _stop_colima(self, *, on_stop: Callable[[], None] = lambda: None) -> None:
        # Do not cut power to the VM by unloading the job first, and never force stop.
        for vm in self.inspector.services.lima_instances():
            if vm["name"] == "colima" and vm["status"] != "Stopped":
                on_stop()
                self._run(
                    (
                        "mise",
                        "exec",
                        "--",
                        str(self.env.brew_prefix / "bin/colima"),
                        "stop",
                        "--profile",
                        "default",
                    ),
                    timeout=180,
                    check=True,
                )
                break

    def _stop_job(self, job: UserAgentJob) -> None:
        self._launchctl(*job.bootout_args)

    def _restore_job(self, job: UserAgentJob) -> None:
        if not job.details(env=self.env):
            self._launchctl(*job.bootstrap_args)
        elif job.label == "dev.mise.colima-default":
            # A failed bootout can leave the wrapper up even after the VM stopped.
            self._launchctl("kickstart", "-k", job.target)
        self.env.wait_for(
            lambda: job.pid(env=self.env) is not None, job.target, timeout=20
        )

    def _stop_herdr(self, session: _Herdr) -> None:
        host.checked(self.env.probe(*session.command, "server", "stop"))
        self.env.wait_for(
            lambda: not self.inspector.herdr.status(session)["running"],
            f"Herdr {session.name} to exit",
        )

    def _restore_herdr(self, session: _Herdr) -> None:
        if self.inspector.herdr.status(session)["running"]:
            return
        server = self._popen(
            (*session.command, "server"),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        self.env.wait_for(
            lambda: (
                self.inspector.herdr.status(session)["running"]
                or server.poll() is not None
            ),
            f"Herdr {session.name} to start",
        )
        if not self.inspector.herdr.status(session)["running"]:
            raise ValueError(
                f"Herdr {session.name} failed to start; see the Herdr logs"
            )

    def _close_fish(self, fish: Mapping[int, str]) -> None:
        # Only signal the same confirmed, same-user processes that blocked the plan.
        for pid, identity in fish.items():
            if self.inspector.processes.fish_identity(pid) == identity:
                try:
                    self.env.kill(pid, signal.SIGHUP)
                except ProcessLookupError:
                    pass
        self.env.wait_for(
            lambda: all(
                self.inspector.processes.fish_identity(pid) != ident
                for pid, ident in fish.items()
            ),
            "old Fish shells to exit",
        )

    def _terminate_processes(self, processes: Sequence[_BlockingProcess]) -> None:
        if not processes:
            return
        # Only signal the same confirmed, same-user processes that blocked the plan.
        pending: list[_BlockingProcess] = []
        for proc in processes:
            current = self.inspector.processes.process_identity(proc.pid)
            if current is not None and current[0] == proc.identity:
                print(f"Terminating {proc.name} (PID {proc.pid})", flush=True)
                try:
                    self.env.kill(proc.pid, signal.SIGTERM)
                except ProcessLookupError:
                    continue
                pending.append(proc)
        if not pending:
            return

        def exited() -> bool:
            pending[:] = [
                proc
                for proc in pending
                if (current := self.inspector.processes.process_identity(proc.pid))
                is not None
                and current[0] == proc.identity
            ]
            return not pending

        try:
            self.env.wait_for(exited, "blocking processes to exit")
        except ValueError as exc:
            if pending and "timed out" in str(exc):
                remaining = ", ".join(
                    f"{proc.name} (PID {proc.pid})" for proc in pending
                )
                raise ValueError(
                    f"timed out waiting for blocking processes to exit: {remaining}"
                ) from exc
            raise

    @contextmanager
    def _paused(
        self,
        jobs_to_pause: Sequence[UserAgentJob],
        sessions: Sequence[_Herdr],
        fish: Mapping[int, str],
        processes: Sequence[_BlockingProcess] = (),
    ):
        # Record intent before the operation: an interrupted command can still have
        # stopped a job. Restore every attempted job, even if another restore fails.
        attempted_jobs: list[UserAgentJob] = []
        attempted_sessions: list[_Herdr] = []
        failures: list[str] = []
        def record_job(current: UserAgentJob) -> None:
            if current not in attempted_jobs:
                attempted_jobs.append(current)

        try:
            for session in sessions:
                attempted_sessions.append(session)
                self._stop_herdr(session)
            self._close_fish(fish)
            self._terminate_processes(processes)
            for job in reversed(jobs_to_pause):
                print(f"Stopping {job.label}", flush=True)
                if job.label == "dev.mise.colima-default":
                    self._stop_colima(on_stop=partial(record_job, job))
                record_job(job)
                self._stop_job(job)
            yield
        finally:
            original = sys.exception()
            restorers: list[tuple[str, Callable[[], None]]] = [
                *(
                    (job.label, partial(self._restore_job, job))
                    for job in reversed(attempted_jobs)
                ),
                *(
                    (f"Herdr {session.name}", partial(self._restore_herdr, session))
                    for session in attempted_sessions
                ),
            ]
            for name, restore in restorers:
                try:
                    print(f"Restoring {name}", flush=True)
                    restore()
                except (
                    OSError,
                    ValueError,
                    KeyError,
                    subprocess.SubprocessError,
                ) as exc:
                    failures.append(f"{name}: {exc}")
            if failures:
                context = f"\nEarlier failure: {original}" if original else ""
                raise ValueError(
                    "could not restore all services:\n" + "\n".join(failures) + context
                )

    @contextmanager
    def paused_for_prune(self, plan: _MaintenancePlan):
        blocking_jobs = [change.job for change in plan.changes if change.blocking]
        with self._paused(blocking_jobs, plan.before, plan.fish, plan.processes):
            yield

    def refresh_deferred(self, plan: _MaintenancePlan) -> None:
        refresh_jobs = [change.job for change in plan.changes if not change.blocking]
        if refresh_jobs or plan.after:
            # These processes did not need to be offline while packages were pruned.
            with self._paused(refresh_jobs, plan.after, {}, ()):
                pass


@dataclass(frozen=True)
class MacOSMaintenance:
    host: Host = DEFAULT_HOST
    _inspector: _BlockerInspector = field(init=False, repr=False)
    _controller: _MutationController = field(init=False, repr=False)

    def __post_init__(self) -> None:
        inspector = _BlockerInspector(self.host)
        object.__setattr__(self, "_inspector", inspector)
        object.__setattr__(
            self, "_controller", _MutationController(self.host, inspector)
        )

    def interrupt_guard(self) -> contextlib.AbstractContextManager[None]:
        return host.interrupt_on_hangup()

    def validate_profile(self, profile: str | None) -> str:
        if profile not in MACOS_PROFILES:
            raise ValueError(
                "select personal-macos or work-macos before reviewing or pruning Homebrew"
            )
        return profile

    def augment_plan(self, targets: Sequence[Path], *, show: bool) -> PlatformAdditions:
        return self._inspector.plan_additions(targets, show=show)

    def report_plan(self, plan: Plan, *, profile: str | None) -> list[str]:
        selected = self.validate_profile(profile)
        maintenance = self._inspector.plan_maintenance(plan.processes, selected)
        for line in maintenance.summary_lines():
            print(line)
        try:
            maintenance.check_replacements(plan.targets)
        except ValueError as exc:
            report("Service replacements blocking cleanup:", [str(exc)])
        return list(maintenance.unknown)

    def apply(
        self,
        *,
        profile: str | None,
        worker: bool,
        preflight_fn: Callable[[bool], Plan],
        prune_fn: Callable[[Plan], int],
        worker_command: tuple[str, ...],
    ) -> int:
        selected = self.validate_profile(profile)
        inspector = self._inspector
        controller = self._controller
        if controller.handoff_if_needed(
            selected, worker=worker, worker_command=worker_command
        ):
            return 0
        with self.host.maintenance_lock():
            plan = preflight_fn(False)
            if plan.references:
                report("Cleanup blocked by retained environments:", plan.references)
                return 1
            maintenance = inspector.plan_maintenance(plan.processes, selected)
            for line in maintenance.summary_lines():
                print(line)
            if maintenance.unknown:
                report(
                    "Cleanup blocked before stopping anything; close these processes first:",
                    maintenance.unknown,
                )
                return 1
            maintenance.check_replacements(plan.targets)

            if maintenance.has_actions:
                print(
                    "Save open work and stop important Docker workloads first. "
                    "Terminated processes and live pane jobs can be lost."
                )
                if not self.host.confirm(
                    "Interrupt these processes/sessions/services and prune? [y/N] "
                ):
                    print("Cleanup cancelled.")
                    return 1

            with controller.paused_for_prune(maintenance):
                final = preflight_fn(False)
                maintenance.check_replacements(final.targets)
                if prune_fn(final):
                    return 1
                if final.targets:
                    remaining = preflight_fn(False)
                    if remaining.targets or remaining.references or remaining.processes:
                        report(
                            "Cleanup incomplete; the following removals or blockers remain:",
                            [
                                *map(str, remaining.targets),
                                *remaining.references,
                                *(item.message for item in remaining.processes),
                            ],
                        )
                        return 1
            controller.refresh_deferred(maintenance)
            print("Pruning verified; requested service restarts finished.")
            return 0
