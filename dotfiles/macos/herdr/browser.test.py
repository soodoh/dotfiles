"""Tests for the Herdr terminal-browser launcher."""

from __future__ import annotations

import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import browser


class FakeExec(BaseException):
    def __init__(self, executable: str, argv: list[str], env: dict[str, str]):
        self.executable = executable
        self.argv = argv
        self.env = env


class FakeHost:
    def __init__(
        self,
        root: Path,
        *,
        env: dict[str, str] | None = None,
        browser_bin: Path | None = None,
        mise_ok: bool = True,
        herdr_outputs: dict[tuple[str, ...], str] | None = None,
        clipboard: str = "",
    ):
        self.root = root
        self.repo = root / "relocated\\'s repo"
        self.script = self.repo / "dotfiles/macos/herdr/browser.py"
        self.home_dir = root / "home"
        self.state_dir = root / "state"
        self.home_dir.mkdir(parents=True, exist_ok=True)
        self.state_dir.mkdir(parents=True, exist_ok=True)
        self.browser_bin = browser_bin or (root / "install/bin/terminal-browser")
        self.mise_ok = mise_ok
        self.herdr_outputs = herdr_outputs or {}
        self.clipboard = clipboard
        self.calls: list[list[str]] = []
        self.stdout = io.StringIO()
        self.stderr = io.StringIO()
        self.environ = {
            "HOME": str(self.home_dir),
            "XDG_STATE_HOME": str(self.state_dir),
            "MISE_BIN": "/fake/mise",
            "HERDR_BIN_PATH": "/fake/herdr",
            "HERDR_SOCKET_PATH": str(root / "herdr.sock"),
            **(env or {}),
        }

    def decline_skills(self) -> Path:
        choice = self.state_dir / "terminal-browser/skills-choice"
        choice.parent.mkdir(parents=True, exist_ok=True)
        choice.write_text("no\n")
        return choice

    def run(self, cmd, *, capture_output=False, text=False, check=False, env=None):
        args = [str(part) for part in cmd]
        self.calls.append(args)
        if args[0] == "/fake/mise":
            expected = [
                "/fake/mise",
                "-C",
                str(self.repo),
                "--no-env",
                "--no-hooks",
                "which",
                "terminal-browser",
            ]
            if self.mise_ok and args == expected:
                return subprocess.CompletedProcess(args, 0, f"{self.browser_bin}\n", "")
            return subprocess.CompletedProcess(args, 1, "", "not found")
        if args == ["/usr/bin/pbpaste"]:
            return subprocess.CompletedProcess(args, 0, self.clipboard, "")
        if args[0] == "/fake/herdr":
            key = tuple(args[1:3])
            stdout = self.herdr_outputs.get(key, "")
            return subprocess.CompletedProcess(args, 0, stdout, "")
        raise AssertionError(f"unexpected command: {args}")

    def execve(self, executable, argv, env):
        raise FakeExec(executable, list(argv), dict(env))

    def host(self) -> browser.Host:
        return browser.Host(
            run=self.run,
            execve=self.execve,
            which=lambda name, path=None: "/fake/mise" if name == "mise" else None,
            environ=self.environ,
            cwd=lambda: str(self.root / "work"),
            home=lambda: self.home_dir,
            script=self.script,
            repo=self.repo,
            stdout=self.stdout,
            stderr=self.stderr,
        )


class BrowserTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name).resolve()

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_missing_skills_choice_fails_and_notifies_herdr(self) -> None:
        fake = FakeHost(self.root, env={"HERDR_ACTIVE_WORKSPACE_ID": "ws-1"})
        code = browser.main(["tab"], host=fake.host())
        self.assertEqual(code, 1)
        self.assertIn("configure:terminal-browser-skill", fake.stderr.getvalue())
        self.assertIn(
            [
                "/fake/herdr",
                "notification",
                "show",
                "Herdr browser",
                "--body",
                "Run mise run configure:terminal-browser-skill first.",
            ],
            fake.calls,
        )

    def test_open_and_open_link_validate_url_and_sanitize_env(self) -> None:
        fake = FakeHost(self.root)
        fake.decline_skills()

        with self.assertRaises(FakeExec) as opened:
            browser.main(["open"], host=fake.host())
        self.assertEqual(
            opened.exception.argv,
            [str(fake.browser_bin), "open", "--no-merge", "about:blank"],
        )
        self.assertEqual(opened.exception.env["TERMINAL_BROWSER_NO_TELEMETRY"], "1")
        self.assertNotIn("DOTFILES_HERDR_BROWSER_URL", opened.exception.env)

        fake_link = FakeHost(
            self.root,
            env={"DOTFILES_HERDR_BROWSER_URL": "https://example.com/a?b=1"},
        )
        fake_link.decline_skills()
        with self.assertRaises(FakeExec) as linked:
            browser.main(["open-link"], host=fake_link.host())
        self.assertEqual(
            linked.exception.argv,
            [str(fake_link.browser_bin), "open", "--no-merge", "https://example.com/a?b=1"],
        )
        self.assertNotIn("DOTFILES_HERDR_BROWSER_URL", linked.exception.env)

        bad = FakeHost(
            self.root,
            env={"DOTFILES_HERDR_BROWSER_URL": "javascript:alert(1)"},
        )
        bad.decline_skills()
        self.assertEqual(browser.main(["open-link"], host=bad.host()), 1)
        self.assertIn("Expected an HTTP(S) link.", bad.stderr.getvalue())

    def test_tab_opens_single_clipboard_url_in_plugin_pane(self) -> None:
        fake = FakeHost(
            self.root,
            env={"HERDR_ACTIVE_WORKSPACE_ID": "ws-9"},
            clipboard="  https://example.com/a?b=1\n",
        )
        fake.decline_skills()
        self.assertEqual(browser.main(["tab"], host=fake.host()), 0)
        self.assertIn(
            [
                "/fake/herdr",
                "plugin",
                "pane",
                "open",
                "--plugin",
                "dotfiles.browser-links",
                "--entrypoint",
                "browser",
                "--workspace",
                "ws-9",
                "--focus",
                "--env",
                "DOTFILES_HERDR_BROWSER_URL=https://example.com/a?b=1",
            ],
            fake.calls,
        )
        self.assertFalse(any(c[1:3] == ["tab", "create"] for c in fake.calls))

    def test_tab_ignores_clipboard_that_is_not_one_web_url(self) -> None:
        for clipboard in ("javascript:alert(1)", "https://a.example https://b.example", "notes"):
            with self.subTest(clipboard=clipboard):
                fake = FakeHost(
                    self.root,
                    env={"HERDR_ACTIVE_WORKSPACE_ID": "ws-3"},
                    clipboard=clipboard,
                    herdr_outputs={
                        ("tab", "create"): json.dumps(
                            {"result": {"root_pane": {"pane_id": "pane-tab-1"}}}
                        ),
                    },
                )
                fake.decline_skills()
                self.assertEqual(browser.main(["tab"], host=fake.host()), 0)
                self.assertFalse(any(c[1:3] == ["plugin", "pane"] for c in fake.calls))
                self.assertTrue(any(c[1:3] == ["tab", "create"] for c in fake.calls))

    def test_tab_and_split_parse_json_and_quote_relocated_path(self) -> None:
        fake = FakeHost(
            self.root,
            env={"HERDR_ACTIVE_WORKSPACE_ID": "ws-3", "HERDR_ACTIVE_PANE_ID": "pane-7"},
            herdr_outputs={
                ("tab", "create"): json.dumps(
                    {"result": {"root_pane": {"pane_id": "pane-tab-1"}}}
                ),
                ("pane", "split"): json.dumps(
                    {"result": {"pane": {"pane_id": "pane-split-2"}}}
                ),
            },
        )
        fake.decline_skills()

        self.assertEqual(browser.main(["tab"], host=fake.host()), 0)
        self.assertEqual(fake.stdout.getvalue().strip(), "pane-tab-1")
        pane_run_call = [c for c in fake.calls if c[1:3] == ["pane", "run"]][-1]
        self.assertEqual(pane_run_call[3], "pane-tab-1")
        pane_cmd = pane_run_call[4]

        # Verify both POSIX sh and Fish parse the quoted relocated path cleanly.
        quoted = browser.quote_for_sh_and_fish(str(fake.script))
        self.assertIn(quoted, pane_cmd)
        sh_out = subprocess.run(
            ["/bin/sh", "-c", f"printf '%s' {quoted}"],
            capture_output=True,
            text=True,
            check=True,
        ).stdout
        self.assertEqual(sh_out, str(fake.script))
        if shutil.which("fish"):
            fish_out = subprocess.run(
                ["fish", "-c", f"printf '%s' {quoted}"],
                capture_output=True,
                text=True,
                check=True,
            ).stdout
            self.assertEqual(fish_out, str(fake.script))

        fake.stdout.truncate(0)
        fake.stdout.seek(0)
        self.assertEqual(browser.main(["split"], host=fake.host()), 0)
        self.assertEqual(fake.stdout.getvalue().strip(), "pane-split-2")
        self.assertIn(
            ["/fake/herdr", "pane", "split", "pane-7", "--direction", "right", "--focus"],
            fake.calls,
        )

    def test_configure_skill_creates_choice_links_skill_and_enforces_guards(self) -> None:
        install = self.root / "install/terminal-browser"
        browser_bin = install / "bin/terminal-browser"
        bundle_skill = install / "skills/default/terminal-browser"
        browser_bin.parent.mkdir(parents=True)
        browser_bin.write_text("#!/bin/sh\n")

        # Missing SKILL.md fails without notifying Herdr or writing skills-choice.
        missing = FakeHost(self.root, browser_bin=browser_bin)
        self.assertEqual(browser.main(["configure-skill"], host=missing.host()), 1)
        self.assertIn("Missing bundled skill:", missing.stderr.getvalue())
        self.assertFalse(any(c[1:3] == ["notification", "show"] for c in missing.calls))
        self.assertFalse((missing.state_dir / "terminal-browser/skills-choice").exists())

        # With SKILL.md present, creates skills-choice=no and symlinks the skill idempotently.
        bundle_skill.mkdir(parents=True)
        (bundle_skill / "SKILL.md").write_text("# terminal-browser\n")
        ok = FakeHost(self.root, browser_bin=browser_bin)
        self.assertEqual(browser.main(["configure-skill"], host=ok.host()), 0)
        choice = ok.state_dir / "terminal-browser/skills-choice"
        self.assertEqual(choice.read_text(), "no\n")
        for target in (
            ok.home_dir / ".pi/agent/skills/terminal-browser",
            ok.home_dir / ".claude/skills/terminal-browser",
        ):
            self.assertTrue(target.is_symlink())
            self.assertEqual(Path(os.readlink(target)), bundle_skill)
        # Idempotent repeat run succeeds.
        self.assertEqual(browser.main(["configure-skill"], host=ok.host()), 0)

        # Pre-existing non-no skills-choice is rejected without overwriting it.
        optin_root = self.root / "optin"
        optin = FakeHost(optin_root, browser_bin=browser_bin)
        optin_choice = optin.state_dir / "terminal-browser/skills-choice"
        optin_choice.parent.mkdir(parents=True)
        optin_choice.write_text("yes\n")
        self.assertEqual(browser.main(["configure-skill"], host=optin.host()), 1)
        self.assertIn("decline agent skill installation", optin.stderr.getvalue())
        self.assertEqual(optin_choice.read_text(), "yes\n")
        self.assertFalse((optin.home_dir / ".pi/agent/skills/terminal-browser").exists())

        # Refuses to replace a non-symlink skill directory.
        dir_root = self.root / "non-symlink"
        non_sym = FakeHost(
            dir_root,
            browser_bin=browser_bin,
            env={"XDG_STATE_HOME": "relative/ignored"},
        )
        real_dir = non_sym.home_dir / ".claude/skills/terminal-browser"
        real_dir.mkdir(parents=True)
        (real_dir / "local.txt").write_text("local\n")
        self.assertEqual(browser.main(["configure-skill"], host=non_sym.host()), 1)
        self.assertIn("Refusing to replace", non_sym.stderr.getvalue())
        self.assertTrue((real_dir / "local.txt").is_file())
        self.assertFalse((non_sym.home_dir / ".pi/agent/skills/terminal-browser").exists())
        self.assertFalse(
            (non_sym.home_dir / ".local/state/terminal-browser/skills-choice").exists()
        )

        # Relative XDG_STATE_HOME falls back to $HOME/.local/state.
        rel_root = self.root / "rel-xdg"
        rel = FakeHost(
            rel_root,
            browser_bin=browser_bin,
            env={"XDG_STATE_HOME": "relative/ignored"},
        )
        self.assertEqual(browser.main(["configure-skill"], host=rel.host()), 0)
        self.assertEqual(
            (rel.home_dir / ".local/state/terminal-browser/skills-choice").read_text(),
            "no\n",
        )
        self.assertEqual(
            Path(os.readlink(rel.home_dir / ".pi/agent/skills/terminal-browser")),
            bundle_skill,
        )

    def test_relocated_symlink_invocation_derives_repo_from_script(self) -> None:
        checkout = self.root / "relocated\\'s repo"
        script_dir = checkout / "dotfiles/macos/herdr"
        script_dir.mkdir(parents=True)
        relocated = script_dir / "browser.py"
        shutil.copy2(Path(__file__).with_name("browser.py"), relocated)

        sym_parent = self.root / "phys/nested"
        sym_parent.mkdir(parents=True)
        link = sym_parent / "rel-browser"
        link.symlink_to("../../relocated\\'s repo/dotfiles/macos/herdr/browser.py")

        state = self.root / "cli-state"
        choice = state / "terminal-browser/skills-choice"
        choice.parent.mkdir(parents=True)
        choice.write_text("no\n")

        fake_bin = self.root / "cli-bin"
        fake_bin.mkdir()
        mise = fake_bin / "mise"
        mise.write_text(
            "#!/bin/sh\n"
            f'if [ "$2" != "{checkout}" ]; then echo "bad repo: $2" >&2; exit 1; fi\n'
            f'printf "%s\\n" "{fake_bin}/terminal-browser"\n'
        )
        mise.chmod(0o755)
        tb = fake_bin / "terminal-browser"
        tb.write_text("#!/bin/sh\nprintf 'ran:%s\\n' \"$*\"\n")
        tb.chmod(0o755)

        result = subprocess.run(
            [sys.executable, str(link), "open"],
            cwd=self.root,
            env={
                **os.environ,
                "MISE_BIN": str(mise),
                "XDG_STATE_HOME": str(state),
            },
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertEqual(result.stdout.strip(), "ran:open --no-merge about:blank")

    def test_os_errors_on_process_launch_report_clean_browser_errors(self) -> None:
        # Missing mise executable turns into BrowserError and notifies Herdr.
        missing_mise = FakeHost(self.root, env={"HERDR_ACTIVE_WORKSPACE_ID": "ws-1"})
        missing_mise.decline_skills()

        def fail_mise(cmd, **kwargs):
            if str(cmd[0]) == "/fake/mise":
                raise FileNotFoundError("no such file: /fake/mise")
            return missing_mise.run(cmd, **kwargs)

        host_missing_mise = browser.Host(**{**missing_mise.host().__dict__, "run": fail_mise})
        self.assertEqual(browser.main(["tab"], host=host_missing_mise), 1)
        self.assertIn("Install terminal-browser with mise first.", missing_mise.stderr.getvalue())
        self.assertIn(
            [
                "/fake/herdr",
                "notification",
                "show",
                "Herdr browser",
                "--body",
                "Install terminal-browser with mise first.",
            ],
            missing_mise.calls,
        )

        # Missing herdr executable turns into BrowserError without crashing.
        missing_herdr = FakeHost(self.root, env={"HERDR_ACTIVE_WORKSPACE_ID": "ws-1"})
        missing_herdr.decline_skills()

        def fail_herdr(cmd, **kwargs):
            if str(cmd[0]) == "/fake/herdr":
                raise FileNotFoundError("no such file: /fake/herdr")
            return missing_herdr.run(cmd, **kwargs)

        host_missing_herdr = browser.Host(**{**missing_herdr.host().__dict__, "run": fail_herdr})
        self.assertEqual(browser.main(["tab"], host=host_missing_herdr), 1)
        self.assertIn("Could not create a browser tab.", missing_herdr.stderr.getvalue())

        # execve OSError reports a clean BrowserError.
        bad_exec = FakeHost(self.root)
        bad_exec.decline_skills()

        def fail_exec(_exe, _argv, _env):
            raise PermissionError("permission denied")

        host_bad_exec = browser.Host(**{**bad_exec.host().__dict__, "execve": fail_exec})
        self.assertEqual(browser.main(["open"], host=host_bad_exec), 1)
        self.assertIn("Could not launch terminal-browser.", bad_exec.stderr.getvalue())

    def test_unknown_or_missing_mode_fails_before_state_or_env_checks(self) -> None:
        for argv in ([], ["unknown"]):
            fake = FakeHost(self.root, env={"HERDR_BIN_PATH": ""})
            self.assertEqual(browser.main(argv, host=fake.host()), 1)
            self.assertIn(
                "Expected configure-skill, tab, split, open, or open-link.",
                fake.stderr.getvalue(),
            )
            self.assertEqual(fake.calls, [])

    def test_configure_skill_wraps_filesystem_os_errors_as_browser_errors(self) -> None:
        install = self.root / "install/terminal-browser"
        browser_bin = install / "bin/terminal-browser"
        bundle_skill = install / "skills/default/terminal-browser"
        browser_bin.parent.mkdir(parents=True)
        browser_bin.write_text("#!/bin/sh\n")
        bundle_skill.mkdir(parents=True)
        (bundle_skill / "SKILL.md").write_text("# terminal-browser\n")

        # Parent path for skills-choice is a file -> mkdir fails cleanly with BrowserError.
        blocked_state = self.root / "state-file"
        blocked_state.write_text("not a directory\n")
        bad_choice = FakeHost(
            self.root / "bad-choice",
            browser_bin=browser_bin,
            env={"XDG_STATE_HOME": str(blocked_state)},
        )
        self.assertEqual(browser.main(["configure-skill"], host=bad_choice.host()), 1)
        self.assertIn("Could not write", bad_choice.stderr.getvalue())

        # Parent path for ~/.pi/agent/skills is a file -> _atomic_symlink mkdir fails cleanly.
        bad_link = FakeHost(self.root / "bad-link", browser_bin=browser_bin)
        (bad_link.home_dir / ".pi").write_text("not a directory\n")
        self.assertEqual(browser.main(["configure-skill"], host=bad_link.host()), 1)
        self.assertIn("Could not link", bad_link.stderr.getvalue())

    def test_mise_bin_forwards_env_path_to_which(self) -> None:
        seen_paths: list[str | None] = []
        fake = FakeHost(
            self.root,
            env={"MISE_BIN": "", "PATH": "/custom/bin:/usr/bin"},
        )
        fake.decline_skills()

        def capture_which(name: str, path: str | None = None) -> str | None:
            seen_paths.append(path)
            return "/fake/mise" if name == "mise" else None

        host = browser.Host(**{**fake.host().__dict__, "which": capture_which})
        with self.assertRaises(FakeExec):
            browser.main(["open"], host=host)
        self.assertEqual(seen_paths, ["/custom/bin:/usr/bin"])


if __name__ == "__main__":
    unittest.main()
