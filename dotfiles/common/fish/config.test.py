"""Exercise the real config with no user config, secrets, or real multiplexer."""

import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

CONFIG = Path(__file__).with_name("config.fish").resolve()
FISH = shutil.which("fish")


class AutostartTests(unittest.TestCase):
    def startup(self, *, interactive=True, available=True, markers=None, exit_code=0, remote_attach=False):
        self.assertIsNotNone(FISH, "fish must be installed")
        with tempfile.TemporaryDirectory(prefix="fish-herdr-test-") as directory:
            home = Path(directory)
            bin_dir = home / ".local/bin"
            bin_dir.mkdir(parents=True)
            log = home / "calls"
            # PATH contains only fakes. Even system/package-manager installs cannot leak in.
            for name in ("mise", "fnm", "starship", "zoxide", "atuin", "fzf", "tty"):
                executable = bin_dir / name
                executable.write_text(
                    f'#!/bin/sh\nprintf "%s\\n" "{name} $*" >> "$CALLS"\n'
                )
                executable.chmod(0o755)
            if available:
                executable = bin_dir / "herdr"
                executable.write_text(
                    '#!/bin/sh\nprintf "herdr argc=%s%s\\n" "$#" "${HERDR_IMAGE_SCALE:+ compressed}" >> "$CALLS"\n'
                    f"exit {exit_code}\n"
                )
                executable.chmod(0o755)
            secrets = home / ".config/fish/conf.d/00-secrets.fish"
            if remote_attach:
                attach = home / ".local/share/dotfiles/dotfiles/macos/herdr/attach-over-ssh"
                attach.parent.mkdir(parents=True)
                attach.symlink_to(CONFIG.parents[2] / "macos/herdr/attach-over-ssh")
                attach.parent.joinpath("kitty-compress").symlink_to(CONFIG.parents[2] / "macos/herdr/kitty-compress")
                (bin_dir / "python3").symlink_to(shutil.which("python3"))
            secrets.parent.mkdir(parents=True)
            secrets.write_text("echo SECRET_WAS_SOURCED; exit 99\n")
            env = {
                "HOME": str(home),
                "XDG_CONFIG_HOME": str(home / ".config"),
                "XDG_DATA_HOME": str(home / ".local/share"),
                "XDG_CACHE_HOME": str(home / ".cache"),
                "PATH": str(bin_dir),
                "TERM": "xterm-256color",
                "CALLS": str(log),
                "CONFIG_UNDER_TEST": str(CONFIG),
                **(markers or {}),
            }
            result = subprocess.run(
                [
                    FISH,
                    "--no-config",
                    *(["--interactive"] if interactive else []),
                    "--command",
                    'source "$CONFIG_UNDER_TEST"; echo OUTER_SHELL_USABLE',
                ],
                env=env,
                cwd=home,
                capture_output=True,
                text=True,
                timeout=10,
                check=False,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout.strip(), "OUTER_SHELL_USABLE")
            return log.read_text().splitlines() if log.exists() else []

    def test_eligible_once_and_detach_returns(self):
        calls = self.startup(markers={"TERM_PROGRAM": "ghostty"})
        self.assertEqual([c for c in calls if c.startswith("herdr")], ["herdr argc=0"])

    def test_unset_term_program(self):
        self.assertEqual(self.startup().count("herdr argc=0"), 1)

    def test_ssh_uses_compressed_attach_when_available(self):
        ssh = {"SSH_CONNECTION": "192.0.2.1 50000 192.0.2.2 22"}
        calls = self.startup(markers=ssh, remote_attach=True)
        self.assertEqual([c for c in calls if c.startswith("herdr")], ["herdr argc=0 compressed"])
        # Without the macOS attach helper, SSH keeps the portable direct attach.
        calls = self.startup(markers=ssh)
        self.assertEqual([c for c in calls if c.startswith("herdr")], ["herdr argc=0"])
        # Local shells keep the direct attach even when the helper exists.
        calls = self.startup(remote_attach=True)
        self.assertEqual([c for c in calls if c.startswith("herdr")], ["herdr argc=0"])

    def test_failed_launch_does_not_loop_or_replace_shell(self):
        self.assertEqual(self.startup(exit_code=1).count("herdr argc=0"), 1)

    def test_noninteractive(self):
        self.assertFalse(any(c.startswith("herdr") for c in self.startup(interactive=False)))

    def test_missing_executable(self):
        self.assertFalse(
            any(c.startswith("herdr") for c in self.startup(available=False))
        )

    def test_nested_and_editor_exclusions(self):
        for markers in (
            {"HERDR_ENV": "1", "HERDR_PANE_ID": "pane-1"},
            {"HERDR_ENV": "1"},  # Popup shells deliberately have no pane ID.
            {"HERDR_PANE_ID": "pane-1"},
            {"HERDR_ENV": ""},
            {"TMUX": "/tmp/existing,123,0"},
            {"VSCODE_RESOLVING_ENVIRONMENT": "1"},
            {"TERM_PROGRAM": "vscode"},
            {"TERM_PROGRAM": "zed"},
        ):
            with self.subTest(markers=markers):
                self.assertFalse(
                    any(c.startswith("herdr") for c in self.startup(markers=markers))
                )


class ClaudeShortcutTests(unittest.TestCase):
    def test_claude_alias_uses_installed_profile_and_preserves_arguments(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            bin_dir = home / "bin"
            bin_dir.mkdir()
            claude = bin_dir / "claude"
            claude.write_text('#!/bin/sh\nprintf "%s\\n" "$@"\n')
            claude.chmod(0o755)
            config = home / ".config/claude-code"
            (config / "common").mkdir(parents=True)
            (config / "common/mcp.json").touch()
            aliases = CONFIG.parent / "custom/conf.d/abbreviations.fish"

            def run():
                return subprocess.run(
                    [FISH, "--no-config", "--command",
                     'source "$ABBREVIATIONS"; functions -q cc; and cc --resume "a session"'],
                    env={"HOME": str(home), "PATH": str(bin_dir), "ABBREVIATIONS": str(aliases)},
                    capture_output=True, text=True, check=False, timeout=5,
                )

            self.assertNotEqual(run().returncode, 0)  # Leave the compiler alone without a profile.
            link = config / "profile"
            for name in ("personal", "work"):
                with self.subTest(profile=name):
                    profile = home / f"{name} checkout"
                    profile.mkdir()
                    (profile / "mcp.json").touch()
                    (profile / "session-settings.json").touch()
                    link.unlink(missing_ok=True)
                    link.symlink_to(profile, target_is_directory=True)
                    launched = run()
                    self.assertEqual(launched.returncode, 0, launched.stderr)
                    args = launched.stdout.splitlines()
                    self.assertTrue(Path(args[2]).samefile(profile / "mcp.json"))
                    self.assertTrue(Path(args[4]).samefile(profile / "session-settings.json"))
                    self.assertEqual(args, [
                        "--mcp-config", str(config / "common/mcp.json"), str(link / "mcp.json"),
                        "--settings", str(link / "session-settings.json"),
                        "--permission-mode", "bypassPermissions", "--resume", "a session",
                    ])


if __name__ == "__main__":
    unittest.main()
