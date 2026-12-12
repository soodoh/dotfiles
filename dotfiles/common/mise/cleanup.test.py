import contextlib
import io
import json
import signal
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import cleanup
import cleanup_macos as macos
from cleanup import PosixMaintenance
from cleanup_host import ProcessHost


class FakeCleanupHost:
    """In-memory + tempdir Host adapter for testing cleanup through its public interface."""

    def __init__(
        self,
        root: Path,
        *,
        confirm: bool = True,
        herdr_env: bool = False,
        environ: dict[str, str] | None = None,
        commands: dict[
            tuple[str, ...],
            str | subprocess.CompletedProcess[str] | list | Exception,
        ]
        | None = None,
        uid: int = 501,
        pid: int = 99999,
        ppid: int = 1,
    ):
        self.root = root
        self.home = root / "home"
        self.home.mkdir(exist_ok=True)
        self.confirm_answer = confirm
        self.confirm_calls: list[str] = []
        self.commands = dict(commands or {})
        self.uid = uid
        self.pid = pid
        self.ppid = ppid
        self.environ = dict(environ or {})
        if herdr_env:
            self.environ["HERDR_ENV"] = "1"
        self.calls: list[tuple[str, ...]] = []
        self.call_envs: dict[tuple[str, ...], dict[str, str] | None] = {}
        self.launchctl_calls: list[tuple[str, ...]] = []
        self.handoff_launches: list[tuple[str, ...]] = []
        self.kills: list[tuple[int, int]] = []
        self.jobs_loaded: dict[str, dict] = {}
        self.events: list[str] = []

    def add_loaded_job(
        self,
        name: str,
        *,
        pid: int,
        executable: Path | None = None,
        open_txt: str | None = None,
    ) -> Path:
        label = f"dev.mise.{name}"
        plist = self.home / f"Library/LaunchAgents/{label}.plist"
        plist.parent.mkdir(parents=True, exist_ok=True)
        plist.write_text(f"<plist>{label}</plist>\n")
        self.jobs_loaded[f"gui/{self.uid}/{label}"] = {
            "label": label,
            "plist": plist,
            "pid": pid,
            "running": True,
            "open_txt": open_txt or (str(executable) if executable else ""),
        }
        return plist

    def _next(self, table: dict, key: tuple[str, ...]):
        value = table[key]
        if isinstance(value, list):
            return value.pop(0) if len(value) > 1 else value[0]
        return value

    def _result(
        self,
        cmd: tuple[str, ...],
        response: str | subprocess.CompletedProcess[str] | Exception,
    ) -> subprocess.CompletedProcess[str]:
        if isinstance(response, Exception):
            raise response
        if isinstance(response, subprocess.CompletedProcess):
            return response
        return subprocess.CompletedProcess(cmd, 0, stdout=response, stderr="")

    def run(self, args, **kwargs) -> subprocess.CompletedProcess[str]:
        cmd = tuple(args)
        self.calls.append(cmd)
        self.call_envs[cmd] = kwargs.get("env")
        if cmd[:1] == ("/usr/bin/open",):
            self.handoff_launches.append(cmd)
            return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")
        if cmd[:2] == ("/bin/launchctl", "print"):
            if cmd in self.commands:
                return self._result(cmd, self._next(self.commands, cmd))
            target = cmd[2]
            info = self.jobs_loaded.get(target)
            if info and info["running"]:
                return subprocess.CompletedProcess(
                    cmd,
                    0,
                    stdout=f"path = {info['plist']}\npid = {info['pid']}\n",
                    stderr="",
                )
            return subprocess.CompletedProcess(
                cmd, 113, stdout="", stderr="Could not find service"
            )
        if cmd[:1] == ("/bin/launchctl",):
            self.launchctl_calls.append(cmd)
            if cmd in self.commands:
                return self._result(cmd, self._next(self.commands, cmd))
            action = cmd[1]
            target = cmd[-1]
            if action == "bootout":
                self.events.append(f"stop {target.rsplit('/', 1)[-1]}")
                if target in self.jobs_loaded:
                    self.jobs_loaded[target]["running"] = False
            elif action in {"bootstrap", "kickstart"}:
                if action == "bootstrap":
                    plist = Path(cmd[3])
                    label = plist.stem
                    target = f"{cmd[2]}/{label}"
                self.events.append(f"restore {target.rsplit('/', 1)[-1]}")
                if target in self.jobs_loaded:
                    self.jobs_loaded[target]["running"] = True
            return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")
        if cmd in self.commands:
            return self._result(cmd, self._next(self.commands, cmd))
        if cmd == ("mise", "prune", "--yes"):
            self.events.append("prune")
            return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")
        if cmd == ("mise", "cache", "prune") or cmd == ("mise", "cache", "prune", "--dry-run"):
            return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")
        if cmd == ("mise", "prune", "--dry-run"):
            return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")
        if cmd == ("mise", "ls", "--prunable", "--json"):
            return subprocess.CompletedProcess(cmd, 0, stdout="{}", stderr="")
        if cmd == ("brew", "cleanup", "--dry-run"):
            return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")
        if cmd[:5] == ("mise", "bootstrap", "packages", "prune", "--manager") and cmd[-1] == "--dry-run":
            return subprocess.CompletedProcess(cmd, 0, stdout=f"{cmd[5]}: nothing to prune\n", stderr="")
        if cmd == (macos.LSOF, "-w", "-nP", "-F0pcn"):
            return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")
        if cmd == ("/bin/ps", "-axo", "pid=,ppid=,comm="):
            lines = [
                f"{info['pid']} 1 {info['label']}"
                for info in self.jobs_loaded.values()
                if info["running"]
            ]
            return subprocess.CompletedProcess(
                cmd, 0, stdout="\n".join(lines) + ("\n" if lines else ""), stderr=""
            )
        if cmd == ("/bin/ps", "-p", "1", "-o", "ppid=,comm="):
            return subprocess.CompletedProcess(cmd, 0, stdout="0 /sbin/launchd\n", stderr="")
        if cmd[:2] == ("/bin/ps", "-p"):
            return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="")
        if cmd == ("mise", "which", "herdr"):
            return subprocess.CompletedProcess(cmd, 0, stdout=f"{self.root}/bin/herdr\n", stderr="")
        if len(cmd) == 4 and cmd[1:] == ("session", "list", "--json"):
            return subprocess.CompletedProcess(
                cmd, 0, stdout=json.dumps({"sessions": []}), stderr=""
            )
        if cmd[:6] == (macos.LSOF, "-w", "-nP", "-a", "-d", "txt"):
            pids = {int(part) for part in cmd[7].split(",")}
            entries = []
            for info in self.jobs_loaded.values():
                if info["pid"] in pids and info["open_txt"]:
                    entries.append(f"p{info['pid']}\0\nftxt\0n{info['open_txt']}\0")
            return subprocess.CompletedProcess(cmd, 0, stdout="".join(entries), stderr="")
        raise AssertionError(f"Unexpected command: {cmd}")

    def confirm(self, prompt: str) -> bool:
        self.confirm_calls.append(prompt)
        return self.confirm_answer

    def kill(self, pid: int, sig: int) -> None:
        self.kills.append((pid, sig))

    @contextlib.contextmanager
    def maintenance_lock(self):
        yield

    @property
    def host(self) -> macos.Host:
        return macos.Host(
            brew_prefix=self.root,
            run=self.run,
            which=lambda name: f"{self.root}/bin/{name}" if name == "brew" else None,
            kill=self.kill,
            local_terminal_check=lambda **_: None,
            maintenance_lock=self.maintenance_lock,
            wait_for=lambda done, desc, **_: None if done() else (_ for _ in ()).throw(ValueError(f"timed out: {desc}")),
            confirm=self.confirm,
            pid=lambda: self.pid,
            ppid=lambda: self.ppid,
            uid=lambda: self.uid,
            home=lambda: self.home,
            environ=self.environ,
        )


    @property
    def platform(self) -> macos.MacOSMaintenance:
        return macos.MacOSMaintenance(self.host)


class CleanupTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()

    def test_mise_running_version_blocks_before_any_mutation(self):
        preview = "mise npm:pi@1.0.0 is kept: still running as pid 123 (node)"
        fake = FakeCleanupHost(
            self.root,
            commands={
                ("mise", "prune", "--dry-run"): preview,
                ("mise", "ls", "--prunable", "--json"): "{}",
            },
        )
        with contextlib.redirect_stderr(io.StringIO()) as err:
            self.assertEqual(
                cleanup.cleanup(
                    apply=True,
                    platform=PosixMaintenance(
                        ProcessHost(run=fake.run, environ=fake.environ)
                    ),
                ),
                1,
            )
        self.assertEqual(len(fake.calls), 2)  # An apply would have called run again.
        self.assertIn("pid 123", err.getvalue())

    def test_kept_virtualenv_blocks_interpreter_removal_but_not_if_removing_both(self):
        old_python = self.root / "python/3.14.8"
        executable = old_python / "bin/python"
        executable.parent.mkdir(parents=True)
        executable.touch()
        alias = self.root / "python/3.14"
        alias.symlink_to(old_python, target_is_directory=True)
        install = self.root / "pipx-yamllint/1.38.0"
        venv = install / "yamllint"
        (venv / "bin").mkdir(parents=True)
        (venv / "bin/python").symlink_to(alias / "bin/python")
        (venv / "pyvenv.cfg").write_text("version_info = 3.14.8\n")
        (install.parent / "latest").symlink_to(install, target_is_directory=True)

        self.assertTrue(cleanup.pipx_blockers([old_python]))
        self.assertEqual(cleanup.pipx_blockers([old_python, install]), [])
        (venv / "bin/python").unlink()
        (venv / "bin/python").touch()
        (venv / "pyvenv.cfg").write_text(f"home = {old_python / 'bin'}\n")
        self.assertTrue(cleanup.pipx_blockers([old_python]))

    def test_macos_cleanup_blocks_all_removals_for_an_open_brew_target(self):
        bundle = self.root / "My Old App.app"
        cask = self.root / "Caskroom/old-app/2.0"
        cask.mkdir(parents=True)
        (cask / ".mise-cask.toml").write_text(f'[[targets]]\npath = "{bundle}"\n')
        formula = self.root / "Cellar/demo@2/2.1"
        formula.mkdir(parents=True)
        old_ruby = self.root / "vendor/portable ruby/3.0"
        packages = ("mise", "bootstrap", "packages", "prune", "--manager")
        previews = {
            ("mise", "prune", "--dry-run"): "mise pruned configuration links [dryrun]",
            ("mise", "ls", "--prunable", "--json"): "{}",
            ("brew", "cleanup", "--dry-run"): f"Would remove: {old_ruby} (40MB)",
            (*packages, "brew-cask", "--dry-run"): "remove brew-cask:old-app@2.0",
            (*packages, "brew", "--dry-run"): "remove brew:demo@2@2.1",
        }
        mutations = {
            ("mise", "prune", "--yes"),
            ("mise", "cache", "prune"),
            ("brew", "cleanup"),
            (*packages, "brew-cask", "--yes"),
            (*packages, "brew", "--yes"),
        }
        process_scan = (macos.LSOF, "-w", "-nP", "-F0pcn")
        for open_path in (
            bundle / "Contents/MacOS/Helper",
            formula / "bin/demo",
            old_ruby / "bin/ruby",
            None,
        ):
            with self.subTest(open_path=open_path):
                commands = dict(previews)
                commands[process_scan] = (
                    f"p42\0cRunner\0\nftxt\0n{open_path or '/usr/bin/sh'}\0\n"
                )
                if open_path is None:
                    commands.update(dict.fromkeys(mutations, ""))
                fake = FakeCleanupHost(
                    self.root,
                    environ={"CUSTOM_CLEANUP_SENTINEL": "from-host"},
                    commands=commands,
                )
                with contextlib.redirect_stderr(io.StringIO()) as err:
                    plan = cleanup.preflight(
                        show=False,
                        platform=fake.platform,
                    )
                    self.assertEqual(
                        cleanup.prune(plan, host=fake.host),
                        int(open_path is not None),
                    )
                self.assertEqual(
                    fake.call_envs[("mise", "prune", "--dry-run")]["CUSTOM_CLEANUP_SENTINEL"],
                    "from-host",
                )
                self.assertEqual(
                    fake.call_envs[("mise", "prune", "--dry-run")]["HOMEBREW_NO_AUTOREMOVE"],
                    "1",
                )
                self.assertFalse(
                    mutations.intersection(fake.calls[: fake.calls.index(process_scan)])
                )
                self.assertEqual(
                    mutations.intersection(fake.calls),
                    mutations if open_path is None else set(),
                )
                if open_path:
                    self.assertIn("PID 42", err.getvalue())

    def test_fish_or_herdr_invocation_only_opens_the_maintenance_window(self):
        fake = FakeCleanupHost(
            self.root, herdr_env=True, environ={"MISE_ENV": "work-macos"}
        )
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(
                cleanup.cleanup(
                    apply=True,
                    platform=fake.platform,
                ),
                0,
            )
        self.assertEqual(len(fake.handoff_launches), 1)
        self.assertEqual(fake.calls, fake.handoff_launches)

    def test_declining_confirmation_does_not_stop_services_or_prune(self):
        keg = self.root / "Cellar/sketchybar/1.0"
        keg.mkdir(parents=True)
        replacement = self.root / "Cellar/sketchybar/2.0/bin/sketchybar"
        replacement.parent.mkdir(parents=True)
        replacement.touch(mode=0o755)
        link = self.root / "bin/sketchybar"
        link.parent.mkdir(parents=True)
        link.symlink_to(replacement)

        fake = FakeCleanupHost(
            self.root,
            confirm=False,
            commands={
                ("mise", "bootstrap", "packages", "prune", "--manager", "brew", "--dry-run"): "remove brew:sketchybar@1.0",
                (macos.LSOF, "-w", "-nP", "-F0pcn"): f"p42\0csketchybar\0\nftxt\0n{keg}/bin/sketchybar\0\n",
            },
        )
        fake.add_loaded_job("sketchybar", pid=42, executable=keg / "bin/sketchybar")
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(
                cleanup.cleanup(
                    apply=True,
                    profile="work-macos",
                    platform=fake.platform,
                ),
                1,
            )
        self.assertEqual(len(fake.confirm_calls), 1)
        self.assertEqual(fake.launchctl_calls, [])
        self.assertNotIn(("mise", "prune", "--yes"), fake.calls)

    def test_preview_reports_the_replacement_blocker_that_prevents_apply(self):
        keg = self.root / "Cellar/borders/1.9.0"
        binary = keg / "bin/borders"
        binary.parent.mkdir(parents=True)
        binary.touch(mode=0o755)
        link = self.root / "bin/borders"
        link.parent.mkdir(parents=True)
        link.symlink_to(binary)

        for missing in (False, True):
            with self.subTest(missing=missing):
                if missing:
                    binary.unlink()
                fake = FakeCleanupHost(
                    self.root,
                    commands={
                        ("mise", "bootstrap", "packages", "prune", "--manager", "brew", "--dry-run"): "remove brew:borders@1.9.0",
                        (macos.LSOF, "-w", "-nP", "-F0pcn"): f"p42\0cborders\0\nftxt\0n{keg}/bin/borders\0\n",
                    },
                )
                fake.add_loaded_job("borders", pid=42, executable=binary)
                with (
                    contextlib.redirect_stdout(io.StringIO()),
                    contextlib.redirect_stderr(io.StringIO()) as err,
                ):
                    self.assertEqual(
                        cleanup.cleanup(
                            apply=False,
                            profile="personal,personal-macos",
                            platform=fake.platform,
                        ),
                        0,
                    )
                    with self.assertRaisesRegex(
                        ValueError, "no retained replacement"
                    ) as refusal:
                        cleanup.cleanup(
                            apply=True,
                            profile="personal,personal-macos",
                            platform=fake.platform,
                        )
                self.assertIn(str(refusal.exception), err.getvalue())
                self.assertIn(str(link), str(refusal.exception))
                if missing:
                    self.assertIn("no executable file", str(refusal.exception))
                else:
                    self.assertIn(f"planned removal: {keg}", str(refusal.exception))
                self.assertEqual(fake.confirm_calls, [])
                self.assertEqual(fake.launchctl_calls, [])

    def test_cleanup_rechecks_while_stopped_and_restores_after_refusal_or_failure(self):
        keg = self.root / "Cellar/sketchybar/1.0"
        keg.mkdir(parents=True)
        replacement_sb = self.root / "Cellar/sketchybar/2.0/bin/sketchybar"
        replacement_sb.parent.mkdir(parents=True)
        replacement_sb.touch(mode=0o755)
        (self.root / "bin").mkdir(exist_ok=True)
        (self.root / "bin/sketchybar").symlink_to(replacement_sb)

        for blocker_on_recheck in (True, False):
            with self.subTest(blocker=blocker_on_recheck):
                fake = FakeCleanupHost(
                    self.root,
                    confirm=True,
                    commands={
                        ("mise", "bootstrap", "packages", "prune", "--manager", "brew", "--dry-run"): "remove brew:sketchybar@1.0",
                        (macos.LSOF, "-w", "-nP", "-F0pcn"): [
                            f"p42\0cAeroSpace\0\nftxt\0n{keg}/a\0\np43\0csketchybar\0\nftxt\0n{keg}/b\0\n",
                            f"p99\0cother\0\nftxt\0n{keg}/c\0\n"
                            if blocker_on_recheck
                            else "",
                        ],
                        ("mise", "prune", "--yes"): subprocess.CalledProcessError(
                            1, ("mise", "prune", "--yes")
                        ),
                    },
                )
                aerospace = fake.home / "Applications/AeroSpace.app/Contents/MacOS/AeroSpace"
                aerospace.parent.mkdir(parents=True, exist_ok=True)
                aerospace.touch(mode=0o755)
                fake.add_loaded_job("aerospace", pid=42, executable=aerospace)
                fake.add_loaded_job("sketchybar", pid=43, executable=replacement_sb)
                with (
                    contextlib.redirect_stdout(io.StringIO()),
                    contextlib.redirect_stderr(io.StringIO()),
                ):
                    if blocker_on_recheck:
                        self.assertEqual(
                            cleanup.cleanup(
                                apply=True,
                                profile="work-macos",
                                platform=fake.platform,
                            ),
                            1,
                        )
                    else:
                        with self.assertRaises(subprocess.CalledProcessError):
                            cleanup.cleanup(
                                apply=True,
                                profile="work-macos",
                                platform=fake.platform,
                            )
                self.assertEqual(
                    fake.events,
                    [
                        "stop dev.mise.sketchybar",
                        "stop dev.mise.aerospace",
                        "restore dev.mise.aerospace",
                        "restore dev.mise.sketchybar",
                    ],
                )
                if blocker_on_recheck:
                    self.assertNotIn(("mise", "prune", "--yes"), fake.calls)
                else:
                    self.assertIn(("mise", "prune", "--yes"), fake.calls)

    def test_only_blockers_are_paused_refresh_happens_after_verified_prune(self):
        old_sb = self.root / "Cellar/sketchybar/1.0"
        old_sb.mkdir(parents=True)
        new_sb = self.root / "Cellar/sketchybar/2.0/bin/sketchybar"
        new_sb.parent.mkdir(parents=True)
        new_sb.touch(mode=0o755)
        new_borders = self.root / "Cellar/borders/2.0/bin/borders"
        new_borders.parent.mkdir(parents=True)
        new_borders.touch(mode=0o755)
        (self.root / "bin").mkdir(exist_ok=True)
        (self.root / "bin/sketchybar").symlink_to(new_sb)
        (self.root / "bin/borders").symlink_to(new_borders)

        fake = FakeCleanupHost(
            self.root,
            confirm=True,
            commands={
                ("mise", "bootstrap", "packages", "prune", "--manager", "brew", "--dry-run"): [
                    "remove brew:sketchybar@1.0",
                    "remove brew:sketchybar@1.0",
                    "brew: nothing to prune\n",
                ],
                ("mise", "bootstrap", "packages", "prune", "--manager", "brew", "--yes"): "",
                (macos.LSOF, "-w", "-nP", "-F0pcn"): [
                    f"p42\0csketchybar\0\nftxt\0n{old_sb}/bin/sketchybar\0\n",
                    "",
                ],
            },
        )
        fake.add_loaded_job("sketchybar", pid=42, open_txt=str(old_sb / "bin/sketchybar"))
        fake.add_loaded_job("borders", pid=43, open_txt="/old/borders")
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(
                cleanup.cleanup(
                    apply=True,
                    profile="work-macos",
                    platform=fake.platform,
                ),
                0,
            )
        self.assertEqual(
            fake.events,
            [
                "stop dev.mise.sketchybar",
                "prune",
                "restore dev.mise.sketchybar",
                "stop dev.mise.borders",
                "restore dev.mise.borders",
            ],
        )

    def test_manager_success_with_leftover_targets_is_incomplete(self):
        keg = self.root / "Cellar/demo/1.0"
        keg.mkdir(parents=True)
        fake = FakeCleanupHost(
            self.root,
            commands={
                ("mise", "bootstrap", "packages", "prune", "--manager", "brew", "--dry-run"): "remove brew:demo@1.0",
                ("mise", "bootstrap", "packages", "prune", "--manager", "brew", "--yes"): "",
            },
        )
        with (
            contextlib.redirect_stdout(io.StringIO()),
            contextlib.redirect_stderr(io.StringIO()) as err,
        ):
            self.assertEqual(
                cleanup.cleanup(
                    apply=True,
                    profile="work-macos",
                    platform=fake.platform,
                ),
                1,
            )
        self.assertIn(str(keg), err.getvalue())
        self.assertIn("incomplete", err.getvalue())

    def test_handoff_holds_both_warnings_and_startup_failures_until_enter(self):
        fake_host = FakeCleanupHost(self.root, herdr_env=True)
        fake_mise = fake_host.home / ".local/bin/mise"
        fake_mise.parent.mkdir(parents=True)
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(
                cleanup.cleanup(
                    apply=True,
                    profile="work-macos",
                    platform=fake_host.platform,
                ),
                0,
            )
        command = fake_host.handoff_launches[0][-1].removeprefix(
            "--initial-command=shell:"
        )
        for exit_code, result in (
            (0, "Cleanup finished"),
            (42, "Cleanup incomplete (exit 42)"),
        ):
            with self.subTest(exit_code=exit_code):
                fake_mise.write_text(
                    f"#!/bin/sh\nprintf 'Diagnostic from mise\\n' >&2\nexit {exit_code}\n"
                )
                fake_mise.chmod(0o755)
                with subprocess.Popen(
                    ("/bin/sh", "-c", command),
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    text=True,
                ) as process:
                    try:
                        with self.assertRaises(subprocess.TimeoutExpired):
                            process.wait(timeout=0.2)
                        output, _ = process.communicate("\n", timeout=3)
                    finally:
                        if process.poll() is None:
                            process.kill()
                    self.assertEqual(process.returncode, exit_code)
                    self.assertIn("Diagnostic from mise", output)
                    self.assertIn(result, output)
                    self.assertIn("Press Enter", output)

    def test_current_binary_is_not_selected_but_its_blocking_child_and_stale_binary_are(self):
        old_keg = self.root / "Cellar/sketchybar/1.0"
        old_keg.mkdir(parents=True)
        installed = self.root / "Cellar/sketchybar/2.0/bin/sketchybar"
        installed.parent.mkdir(parents=True)
        installed.touch(mode=0o755)
        (self.root / "bin").mkdir(exist_ok=True)
        (self.root / "bin/sketchybar").symlink_to(installed)

        for label, open_files, running_txt, expected in (
            (
                "current-unblocked",
                "",
                f"p42\0\nftxt\0i{installed.stat().st_ino}\0n{installed}\0",
                None,
            ),
            (
                "blocking-child",
                f"p43\0chelper\0\nftxt\0n{old_keg}/lib/helper\0\n",
                f"p42\0\nftxt\0i{installed.stat().st_ino}\0n{installed}\0",
                "Pause for prune: gui/501/dev.mise.sketchybar",
            ),
            (
                "stale-executable",
                "",
                "p42\0\nftxt\0n/old/sketchybar\0",
                "Refresh after prune: gui/501/dev.mise.sketchybar",
            ),
        ):
            with self.subTest(case=label):
                fake = FakeCleanupHost(
                    self.root,
                    commands={
                        ("mise", "bootstrap", "packages", "prune", "--manager", "brew", "--dry-run"): "remove brew:sketchybar@1.0",
                        (macos.LSOF, "-w", "-nP", "-F0pcn"): open_files,
                        ("/bin/ps", "-axo", "pid=,ppid=,comm="): "42 1 sketchybar\n43 42 helper\n",
                        (macos.LSOF, "-w", "-nP", "-a", "-d", "txt", "-p", "42,43", "-F0pfin"): running_txt,
                    },
                )
                fake.add_loaded_job("sketchybar", pid=42, executable=installed)
                with (
                    contextlib.redirect_stdout(io.StringIO()) as out,
                    contextlib.redirect_stderr(io.StringIO()),
                ):
                    self.assertEqual(
                        cleanup.cleanup(
                            apply=False,
                            profile="work-macos",
                            platform=fake.platform,
                        ),
                        0,
                    )
                if expected is None:
                    self.assertNotIn("dev.mise.sketchybar", out.getvalue())
                else:
                    self.assertIn(expected, out.getvalue())

    def test_failure_to_restore_one_job_does_not_skip_other_jobs(self):
        keg = self.root / "Cellar/sketchybar/1.0"
        keg.mkdir(parents=True)
        replacement_sb = self.root / "Cellar/sketchybar/2.0/bin/sketchybar"
        replacement_sb.parent.mkdir(parents=True)
        replacement_sb.touch(mode=0o755)
        (self.root / "bin").mkdir(exist_ok=True)
        (self.root / "bin/sketchybar").symlink_to(replacement_sb)

        fake = FakeCleanupHost(
            self.root,
            confirm=True,
            commands={
                ("mise", "bootstrap", "packages", "prune", "--manager", "brew", "--dry-run"): [
                    "remove brew:sketchybar@1.0",
                    "remove brew:sketchybar@1.0",
                    "brew: nothing to prune\n",
                ],
                ("mise", "bootstrap", "packages", "prune", "--manager", "brew", "--yes"): "",
                (macos.LSOF, "-w", "-nP", "-F0pcn"): [
                    f"p42\0cAeroSpace\0\nftxt\0n{keg}/a\0\np43\0csketchybar\0\nftxt\0n{keg}/b\0\n",
                    "",
                ],
            },
        )
        aerospace = fake.home / "Applications/AeroSpace.app/Contents/MacOS/AeroSpace"
        aerospace.parent.mkdir(parents=True, exist_ok=True)
        aerospace.touch(mode=0o755)
        aerospace_plist = fake.add_loaded_job("aerospace", pid=42, executable=aerospace)
        fake.add_loaded_job("sketchybar", pid=43, executable=replacement_sb)
        fake.commands[
            ("/bin/launchctl", "bootstrap", f"gui/{fake.uid}", str(aerospace_plist))
        ] = ValueError("failed to start")

        with (
            contextlib.redirect_stdout(io.StringIO()),
            self.assertRaisesRegex(ValueError, "dev.mise.aerospace: failed to start"),
        ):
            cleanup.cleanup(
                apply=True,
                profile="work-macos",
                platform=fake.platform,
            )
        self.assertIn("restore dev.mise.sketchybar", fake.events)

    def test_user_agent_job_refuses_system_domain(self):
        with self.assertRaisesRegex(ValueError, "user LaunchAgents"):
            macos.UserAgentJob(
                "system",
                "dev.dotfiles.tailscaled",
                self.root / "tailscaled.plist",
                (),
            )

    def test_fish_pid_reuse_does_not_signal_the_replacement(self):
        keg = self.root / "Cellar/fish/1.0"
        keg.mkdir(parents=True)
        replacement = self.root / "Cellar/fish/2.0/bin/fish"
        replacement.parent.mkdir(parents=True)
        replacement.touch(mode=0o755)
        (self.root / "bin").mkdir(exist_ok=True)
        (self.root / "bin/fish").symlink_to(replacement)
        fake = FakeCleanupHost(
            self.root,
            confirm=True,
            commands={
                ("mise", "bootstrap", "packages", "prune", "--manager", "brew", "--dry-run"): [
                    "remove brew:fish@1.0",
                    "remove brew:fish@1.0",
                    "brew: nothing to prune\n",
                ],
                ("mise", "bootstrap", "packages", "prune", "--manager", "brew", "--yes"): "",
                (macos.LSOF, "-w", "-nP", "-F0pcn"): [
                    f"p42\0cfish\0\nftxt\0n{keg}/bin/fish\0\n",
                    "",
                ],
                (macos.LSOF, "-w", "-nP", "-a", "-d", "txt", "-p", "42", "-F0pn"): (
                    f"p42\0\nftxt\0n{keg}/bin/fish\0"
                ),
                ("/bin/ps", "-p", "42", "-o", "uid=,tty=,lstart=,comm="): [
                    "501 ttys001 Sun Nov 25 23:00:00 2026 -fish\n",
                    "501 ttys001 Mon Nov 26 00:00:00 2026 -fish\n",
                ],
            },
        )
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(
                cleanup.cleanup(
                    apply=True,
                    profile="work-macos",
                    platform=fake.platform,
                ),
                0,
            )
        self.assertEqual(fake.kills, [])

    def test_cleanup_host_probe_forwards_explicit_environ(self) -> None:
        captured: list[tuple[tuple[str, ...], dict[str, object]]] = []

        def fake_run(args, **kwargs):
            captured.append((tuple(args), kwargs))
            return subprocess.CompletedProcess(args, 0, stdout="", stderr="")

        host = ProcessHost(run=fake_run, environ={"CUSTOM": "1"})
        host.probe("/bin/echo", "ok")
        self.assertEqual(captured[0][0], ("/bin/echo", "ok"))
        self.assertEqual(captured[0][1].get("env"), {"CUSTOM": "1"})

        default_host = ProcessHost(run=fake_run)
        default_host.probe("/bin/echo", "default")
        self.assertNotIn("env", captured[1][1])

    def test_main_restores_signal_handlers_on_darwin(self) -> None:
        previous_hup = signal.getsignal(signal.SIGHUP)
        previous_term = signal.getsignal(signal.SIGTERM)
        active_handlers: dict[signal.Signals, object] = {}

        def fake_cleanup(**_kwargs):
            active_handlers[signal.SIGHUP] = signal.getsignal(signal.SIGHUP)
            active_handlers[signal.SIGTERM] = signal.getsignal(signal.SIGTERM)
            handler = active_handlers[signal.SIGHUP]
            assert callable(handler)
            handler(signal.SIGHUP, None)

        with (
            patch.object(sys, "argv", ["cleanup.py", "apply"]),
            patch.object(sys, "platform", "darwin"),
            patch.object(cleanup, "cleanup", side_effect=fake_cleanup),
            contextlib.redirect_stderr(io.StringIO()),
        ):
            code = cleanup.main()
        self.assertEqual(code, 1)
        self.assertNotEqual(active_handlers.get(signal.SIGHUP), previous_hup)
        self.assertNotEqual(active_handlers.get(signal.SIGTERM), previous_term)
        self.assertEqual(signal.getsignal(signal.SIGHUP), previous_hup)
        self.assertEqual(signal.getsignal(signal.SIGTERM), previous_term)

    def test_truncated_mise_blocker_expands_and_terminates_all_same_user_pids(self):
        old_install = self.root / "mise/installs/npm-azure-devops-mcp/2.11.0"
        new_install = self.root / "mise/installs/npm-azure-devops-mcp/2.11.1"
        old_install.mkdir(parents=True)
        new_install.mkdir(parents=True)
        kept_line = (
            "mise npm:@azure-devops/mcp@2.11.0 is kept: still running as "
            "pid 101 (node), pid 102 (node), pid 103 (node) and 1 more"
        )
        ls_tool = json.dumps(
            [
                {
                    "version": "2.11.0",
                    "install_path": str(old_install),
                    "installed": True,
                    "active": False,
                },
                {
                    "version": "2.11.1",
                    "install_path": str(new_install),
                    "installed": True,
                    "active": True,
                },
            ]
        )
        prunable_after_kill = json.dumps(
            {"npm:@azure-devops/mcp": [{"version": "2.11.0", "install_path": str(old_install)}]}
        )
        ps_tree = (
            "50 1 pi\n"
            "101 50 node\n"
            "102 50 node\n"
            "103 50 node\n"
            "104 50 node\n"
            "200 50 node\n"
        )
        ps_commands = "\n".join(
            [
                f"101 node {old_install}/dist/index.js",
                f"102 node {old_install}/dist/index.js",
                f"103 node {old_install}/dist/index.js",
                f"104 node {old_install}/dist/index.js",
                f"200 node {new_install}/dist/index.js",
            ]
        )

        def base_commands():
            cmds = {
                ("mise", "prune", "--dry-run"): [kept_line, "", ""],
                ("mise", "ls", "--prunable", "--json"): ["{}", prunable_after_kill, "{}"],
                ("mise", "ls", "--json", "--", "npm:@azure-devops/mcp"): ls_tool,
                ("/bin/ps", "-axo", "pid=,ppid=,comm="): ps_tree,
                ("/bin/ps", "-axo", "pid=,command="): ps_commands,
            }
            for pid in (101, 102, 103, 104):
                cmds[("/bin/ps", "-p", str(pid), "-o", "uid=,lstart=,comm=")] = [
                    "501 Fri Nov 27 11:31:07 2026 node\n",
                    "501 Fri Nov 27 11:31:07 2026 node\n",
                    subprocess.CompletedProcess((), 1, stdout="", stderr=""),
                ]
            return cmds

        declined = FakeCleanupHost(self.root, confirm=False, commands=base_commands())
        with contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(
                cleanup.cleanup(
                    apply=True, profile="work-macos", platform=declined.platform
                ),
                1,
            )
        self.assertEqual(declined.kills, [])
        self.assertNotIn(("mise", "prune", "--yes"), declined.calls)
        for pid in (101, 102, 103, 104):
            self.assertIn(
                f"Terminate blocking process: node (PID {pid}, child of pi) — holds npm:@azure-devops/mcp@2.11.0",
                out.getvalue(),
            )
        self.assertNotIn("PID 200", out.getvalue())

        confirmed = FakeCleanupHost(self.root, confirm=True, commands=base_commands())
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(
                cleanup.cleanup(
                    apply=True, profile="work-macos", platform=confirmed.platform
                ),
                0,
            )
        self.assertEqual(
            confirmed.kills,
            [(pid, signal.SIGTERM) for pid in (101, 102, 103, 104)],
        )
        self.assertIn(("mise", "prune", "--yes"), confirmed.calls)

    def test_same_user_brew_blocker_terminates_and_skips_reused_pid(self):
        keg = self.root / "Cellar/demo/1.0"
        keg.mkdir(parents=True)
        for reused in (False, True):
            with self.subTest(reused=reused):
                ps_sequence = (
                    [
                        "501 Fri Nov 27 11:00:00 2026 demo\n",
                        "501 Fri Nov 27 12:00:00 2026 other\n",
                    ]
                    if reused
                    else [
                        "501 Fri Nov 27 11:00:00 2026 demo\n",
                        "501 Fri Nov 27 11:00:00 2026 demo\n",
                        subprocess.CompletedProcess((), 1, stdout="", stderr=""),
                    ]
                )
                fake = FakeCleanupHost(
                    self.root,
                    confirm=True,
                    commands={
                        ("mise", "bootstrap", "packages", "prune", "--manager", "brew", "--dry-run"): [
                            "remove brew:demo@1.0",
                            "remove brew:demo@1.0",
                            "brew: nothing to prune\n",
                        ],
                        ("mise", "bootstrap", "packages", "prune", "--manager", "brew", "--yes"): "",
                        (macos.LSOF, "-w", "-nP", "-F0pcn"): [
                            f"p42\0cdemo\0\nftxt\0n{keg}/bin/demo\0\n",
                            "",
                        ],
                        ("/bin/ps", "-axo", "pid=,ppid=,comm="): "42 1 demo\n",
                        ("/bin/ps", "-p", "42", "-o", "uid=,lstart=,comm="): ps_sequence,
                    },
                )
                with contextlib.redirect_stdout(io.StringIO()):
                    self.assertEqual(
                        cleanup.cleanup(
                            apply=True, profile="work-macos", platform=fake.platform
                        ),
                        0,
                    )
                self.assertEqual(
                    fake.kills, [] if reused else [(42, signal.SIGTERM)]
                )

    def test_cleanup_refuses_root_ancestor_and_unresolvable_truncated_blockers(self):
        keg = self.root / "Cellar/demo/1.0"
        keg.mkdir(parents=True)
        old_install = self.root / "mise/installs/npm-azure-devops-mcp/2.11.0"
        old_install.mkdir(parents=True)
        ls_tool = json.dumps(
            [
                {
                    "version": "2.11.0",
                    "install_path": str(old_install),
                    "installed": True,
                    "active": False,
                }
            ]
        )
        cases = (
            (
                "root-process",
                {
                    ("mise", "bootstrap", "packages", "prune", "--manager", "brew", "--dry-run"): "remove brew:demo@1.0",
                    (macos.LSOF, "-w", "-nP", "-F0pcn"): f"p42\0cdaemon\0\nftxt\0n{keg}/bin/daemon\0\n",
                    ("/bin/ps", "-axo", "pid=,ppid=,comm="): "42 1 daemon\n",
                    ("/bin/ps", "-p", "42", "-o", "uid=,lstart=,comm="): "0 Fri Nov 27 11:00:00 2026 daemon\n",
                },
                500,
                1,
                "PID 42",
            ),
            (
                "ancestor-process",
                {
                    ("mise", "bootstrap", "packages", "prune", "--manager", "brew", "--dry-run"): "remove brew:demo@1.0",
                    (macos.LSOF, "-w", "-nP", "-F0pcn"): f"p300\0cGhostty\0\nftxt\0n{keg}/Ghostty\0\n",
                    ("/bin/ps", "-axo", "pid=,ppid=,comm="): "300 1 Ghostty\n400 300 mise\n500 400 python3\n",
                    ("/bin/ps", "-p", "400", "-o", "ppid=,comm="): "300 mise\n",
                    ("/bin/ps", "-p", "300", "-o", "ppid=,comm="): "1 Ghostty\n",
                    ("/bin/ps", "-p", "300", "-o", "uid=,lstart=,comm="): "501 Fri Nov 27 11:00:00 2026 Ghostty\n",
                },
                500,
                400,
                "PID 300",
            ),
            (
                "mixed-user-and-root-mise-blocker",
                {
                    ("mise", "prune", "--dry-run"): (
                        "mise npm:demo@1.0.0 is kept: still running as pid 101 (node), pid 102 (daemon)"
                    ),
                    ("/bin/ps", "-axo", "pid=,ppid=,comm="): "101 1 node\n102 1 daemon\n",
                    ("/bin/ps", "-p", "101", "-o", "uid=,lstart=,comm="): "501 Fri Nov 27 11:00:00 2026 node\n",
                    ("/bin/ps", "-p", "102", "-o", "uid=,lstart=,comm="): "0 Fri Nov 27 11:00:00 2026 daemon\n",
                },
                500,
                1,
                "pid 102",
            ),
            (
                "unresolvable-truncated",
                {
                    ("mise", "prune", "--dry-run"): (
                        "mise npm:@azure-devops/mcp@2.11.0 is kept: still running as "
                        "pid 101 (node), pid 102 (node), pid 103 (node) and 1 more"
                    ),
                    ("mise", "ls", "--json", "--", "npm:@azure-devops/mcp"): "[]",
                },
                500,
                1,
                "and 1 more",
            ),
            (
                "under-resolved-truncated",
                {
                    ("mise", "prune", "--dry-run"): (
                        "mise npm:@azure-devops/mcp@2.11.0 is kept: still running as "
                        "pid 101 (node), pid 102 (node), pid 103 (node) and 1 more"
                    ),
                    ("mise", "ls", "--json", "--", "npm:@azure-devops/mcp"): ls_tool,
                    ("/bin/ps", "-axo", "pid=,ppid=,comm="): "101 1 node\n102 1 node\n103 1 node\n",
                    ("/bin/ps", "-axo", "pid=,command="): "\n".join(
                        f"{pid} node {old_install}/dist/index.js" for pid in (101, 102, 103)
                    ),
                    ("/bin/ps", "-p", "101", "-o", "uid=,lstart=,comm="): "501 Fri Nov 27 11:00:00 2026 node\n",
                    ("/bin/ps", "-p", "102", "-o", "uid=,lstart=,comm="): "501 Fri Nov 27 11:00:00 2026 node\n",
                    ("/bin/ps", "-p", "103", "-o", "uid=,lstart=,comm="): "501 Fri Nov 27 11:00:00 2026 node\n",
                },
                500,
                1,
                "and 1 more",
            ),
        )
        for label, commands, host_pid, host_ppid, expected_err in cases:
            with self.subTest(case=label):
                fake = FakeCleanupHost(
                    self.root,
                    confirm=True,
                    commands=commands,
                    pid=host_pid,
                    ppid=host_ppid,
                )
                with (
                    contextlib.redirect_stdout(io.StringIO()),
                    contextlib.redirect_stderr(io.StringIO()) as err,
                ):
                    self.assertEqual(
                        cleanup.cleanup(
                            apply=True, profile="work-macos", platform=fake.platform
                        ),
                        1,
                    )
                self.assertIn(expected_err, err.getvalue())
                self.assertEqual(fake.confirm_calls, [])
                self.assertEqual(fake.kills, [])
                self.assertNotIn(("mise", "prune", "--yes"), fake.calls)

    def test_truncated_mise_blocker_expands_hidden_pid_via_lsof(self):
        old_install = self.root / "mise/installs/npm-demo/1.0.0"
        old_install.mkdir(parents=True)
        kept_line = (
            "mise npm:demo@1.0.0 is kept: still running as "
            "pid 101 (node), pid 102 (node), pid 103 (node) and 1 more"
        )
        ls_tool = json.dumps(
            [
                {
                    "version": "1.0.0",
                    "install_path": str(old_install),
                    "installed": True,
                    "active": False,
                }
            ]
        )
        prunable_after_kill = json.dumps(
            {"npm:demo": [{"version": "1.0.0", "install_path": str(old_install)}]}
        )
        cmds = {
            ("mise", "prune", "--dry-run"): [kept_line, "", ""],
            ("mise", "ls", "--prunable", "--json"): ["{}", prunable_after_kill, "{}"],
            ("mise", "ls", "--json", "--", "npm:demo"): ls_tool,
            ("/bin/ps", "-axo", "pid=,ppid=,comm="): "101 1 node\n102 1 node\n103 1 node\n104 1 worker\n",
            ("/bin/ps", "-axo", "pid=,command="): "104 worker --custom-title\n",
            (macos.LSOF, "-w", "-nP", "-F0pcn"): [
                f"p104\0cworker\0\nfcwd\0n{old_install}\0\n",
                "",
            ],
        }
        for pid, name in ((101, "node"), (102, "node"), (103, "node"), (104, "worker")):
            cmds[("/bin/ps", "-p", str(pid), "-o", "uid=,lstart=,comm=")] = [
                f"501 Fri Nov 27 11:31:07 2026 {name}\n",
                f"501 Fri Nov 27 11:31:07 2026 {name}\n",
                subprocess.CompletedProcess((), 1, stdout="", stderr=""),
            ]
        fake = FakeCleanupHost(self.root, confirm=True, commands=cmds)
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(
                cleanup.cleanup(
                    apply=True, profile="work-macos", platform=fake.platform
                ),
                0,
            )
        self.assertEqual(
            fake.kills,
            [(pid, signal.SIGTERM) for pid in (101, 102, 103, 104)],
        )

    def test_blocking_process_timeout_aborts_without_pruning(self):
        fake = FakeCleanupHost(
            self.root,
            confirm=True,
            commands={
                ("mise", "prune", "--dry-run"): "mise npm:demo@1.0.0 is kept: still running as pid 42 (node)",
                ("/bin/ps", "-axo", "pid=,ppid=,comm="): "42 1 node\n",
                ("/bin/ps", "-p", "42", "-o", "uid=,lstart=,comm="): "501 Fri Nov 27 11:00:00 2026 node\n",
            },
        )
        with (
            contextlib.redirect_stdout(io.StringIO()),
            self.assertRaisesRegex(
                ValueError, r"blocking processes to exit: node \(PID 42\)"
            ),
        ):
            cleanup.cleanup(
                apply=True, profile="work-macos", platform=fake.platform
            )
        self.assertEqual(fake.kills, [(42, signal.SIGTERM)])
        self.assertNotIn(("mise", "prune", "--yes"), fake.calls)

    def test_colima_stop_failure_still_restores_colima_job(self):
        keg = self.root / "Cellar/colima/0.8.0"
        keg.mkdir(parents=True)
        for name in ("colima", "limactl"):
            binary = self.root / "bin" / name
            binary.parent.mkdir(parents=True, exist_ok=True)
            binary.write_text("#!/bin/sh\n")
            binary.chmod(0o755)
        lima_home = self.root / "home/.colima/_lima"
        lima_cmd = (
            "/usr/bin/env",
            f"LIMA_HOME={lima_home}",
            str(self.root / "bin/limactl"),
            "list",
            "--json",
        )
        colima_stop = (
            "mise",
            "exec",
            "--",
            str(self.root / "bin/colima"),
            "stop",
            "--profile",
            "default",
        )
        fake = FakeCleanupHost(
            self.root,
            confirm=True,
            commands={
                ("mise", "bootstrap", "packages", "prune", "--manager", "brew", "--dry-run"): "remove brew:colima@0.8.0",
                (macos.LSOF, "-w", "-nP", "-F0pcn"): f"p200\0ccolima\0\nftxt\0n{keg}/bin/colima\0\n",
                lima_cmd: json.dumps({"name": "colima", "status": "Running"}) + "\n",
                colima_stop: subprocess.TimeoutExpired(colima_stop, 180),
            },
        )
        fake.add_loaded_job("colima-default", pid=200)
        with (
            contextlib.redirect_stdout(io.StringIO()),
            self.assertRaises(subprocess.TimeoutExpired),
        ):
            cleanup.cleanup(
                apply=True, profile="personal,personal-macos", platform=fake.platform
            )
        self.assertIn(
            ("/bin/launchctl", "kickstart", "-k", f"gui/{fake.uid}/dev.mise.colima-default"),
            fake.launchctl_calls,
        )

    def test_needs_handoff_ignores_vanished_parent_process(self):
        fake = FakeCleanupHost(
            self.root,
            confirm=True,
            ppid=777,
            commands={
                ("/bin/ps", "-p", "777", "-o", "ppid=,comm="): subprocess.CompletedProcess(
                    (), 1, stdout="", stderr=""
                ),
            },
        )
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(
                cleanup.cleanup(
                    apply=True, profile="personal,personal-macos", platform=fake.platform
                ),
                0,
            )
        self.assertEqual(fake.handoff_launches, [])


if __name__ == "__main__":
    unittest.main()
