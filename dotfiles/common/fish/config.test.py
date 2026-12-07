"""Exercise the real config with no user config, secrets, or real multiplexer."""

import shutil
import json
import subprocess
import tempfile
import unittest
from pathlib import Path

CONFIG = Path(__file__).with_name("config.fish").resolve()
ABBREVIATIONS = CONFIG.parent / "custom/conf.d/abbreviations.fish"
PROFILES = CONFIG.parents[2]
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


class ClaudeLauncherTests(unittest.TestCase):
    MODEL_VARIABLES = (
        "ANTHROPIC_MODEL",
        "ANTHROPIC_SMALL_FAST_MODEL",
        "ANTHROPIC_DEFAULT_OPUS_MODEL",
        "ANTHROPIC_DEFAULT_SONNET_MODEL",
        "ANTHROPIC_DEFAULT_HAIKU_MODEL",
        "ANTHROPIC_DEFAULT_FABLE_MODEL",
        "CLAUDE_CODE_SUBAGENT_MODEL",
    )
    DISCOVERY = "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY"
    PROVIDER_VARIABLES = (
        "ANTHROPIC_BASE_URL",
        "ANTHROPIC_AUTH_TOKEN",
        "ANTHROPIC_API_KEY",
        DISCOVERY,
        *MODEL_VARIABLES,
    )
    # A shell that previously targeted another provider must not leak into a launch.
    STALE = {
        "ANTHROPIC_BASE_URL": "https://stale.example",
        "ANTHROPIC_AUTH_TOKEN": "stale-token",
        "ANTHROPIC_API_KEY": "stale-api-key",
        "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY": "1",
        **{name: "copilot/stale-model" for name in MODEL_VARIABLES},
    }
    HUB = {"LLM_HUB_BASE_URL": "https://hub.example", "LLM_HUB_API_KEY": "hub-key"}
    PROXY = {"CLIPROXYAPI_BASE_URL": "https://proxy.example/", "CLIPROXYAPI_API_KEY": "proxy-key"}
    SESSION = {"permissions": {"deny": ["mcp__example__delete"]}}

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.home = Path(directory.name).resolve()
        bin_dir = self.home / "bin"
        bin_dir.mkdir()
        claude = bin_dir / "claude"
        names = " ".join(self.PROVIDER_VARIABLES)
        claude.write_text(
            '#!/bin/sh\nprintf "%s\\n" "$@"\nprintf "%s\\n" --env\n'
            f"for name in {names}; do\n"
            '  eval "value=\\${$name-<unset>}"; printf "%s=%s\\n" "$name" "$value"\n'
            "done\n"
        )
        claude.chmod(0o755)
        self.path = f"{bin_dir}:/usr/bin:/bin"
        self.config = self.home / ".config/claude-code"
        (self.config / "common").mkdir(parents=True)
        (self.config / "common/mcp.json").touch()

    def install_profile(self, name):
        # A path with spaces proves launcher arguments stay intact.
        profile = self.home / f"{name} checkout"
        profile.mkdir()
        (profile / "mcp.json").touch()
        (profile / "session-settings.json").write_text(json.dumps(self.SESSION))
        source = PROFILES / name / "claude"
        for file in [source / "launchers.fish", *source.glob("*.settings.json")]:
            (profile / file.name).symlink_to(file)
        link = self.config / "profile"
        link.unlink(missing_ok=True)
        link.symlink_to(profile, target_is_directory=True)

    def run_fish(self, command, extra=None):
        return subprocess.run(
            [FISH, "--no-config", "--command", f'source "$ABBREVIATIONS"; {command}'],
            env={"HOME": str(self.home), "PATH": self.path,
                 "ABBREVIATIONS": str(ABBREVIATIONS), **(extra or {})},
            capture_output=True, text=True, check=False, timeout=5,
        )

    def launch(self, launcher, extra=None):
        result = self.run_fish(f'{launcher} --resume "a session"', extra)
        self.assertEqual(result.returncode, 0, result.stderr)
        output = result.stdout.splitlines()
        split = output.index("--env")
        environment = dict(line.split("=", 1) for line in output[split + 1:])
        return output[:split], {k: v for k, v in environment.items() if v != "<unset>"}

    def defined(self):
        result = self.run_fish("for f in cc ccp ccl ccc; functions -q $f; and echo $f; end")
        return result.stdout.split()

    def test_no_launchers_without_an_installed_profile(self):
        self.assertEqual(self.defined(), [])  # Leave the C compiler alone.

    def settings(self, args):
        """The --settings value: the profile's file, or launcher settings merged in."""
        value = args[args.index("--settings") + 1]
        if value.startswith("{"):
            return json.loads(value)
        self.assertTrue(Path(value).samefile(self.config / "profile/session-settings.json"))
        return json.loads(Path(value).read_text())

    def test_launchers_use_installed_profile_and_preserve_arguments(self):
        link = self.config / "profile"
        for profile, launchers in (("personal", ["cc"]), ("work", ["cc", "ccl"])):
            self.install_profile(profile)
            with self.subTest(profile=profile):
                self.assertEqual(self.defined(), launchers)
            for launcher in launchers:
                with self.subTest(profile=profile, launcher=launcher):
                    args, _ = self.launch(launcher, {**self.HUB, **self.PROXY})
                    self.assertTrue(Path(args[2]).samefile(link / "mcp.json"))
                    settings_at = args.index("--settings") + 1
                    self.assertEqual(args[:settings_at] + args[settings_at + 1:], [
                        "--mcp-config", str(self.config / "common/mcp.json"), str(link / "mcp.json"),
                        "--settings",
                        "--resume", "a session",
                    ])
                    # Launcher settings never drop the profile's own (MCP permissions).
                    self.assertEqual(self.settings(args)["permissions"], self.SESSION["permissions"])

    def test_personal_launcher_never_uses_a_gateway(self):
        self.install_profile("personal")
        _, environment = self.launch("cc", {**self.STALE, **self.PROXY})
        self.assertEqual(environment, {})

    def test_work_launchers_pin_their_endpoint_and_default_models(self):
        self.install_profile("work")
        args, environment = self.launch("cc", {**self.STALE, **self.PROXY})
        self.assertEqual(environment, {
            "ANTHROPIC_BASE_URL": "https://proxy.example",
            "ANTHROPIC_AUTH_TOKEN": "proxy-key",
        })
        # cc bills Copilot unless a picker row names a subscription model: the
        # default and every alias Claude Code resolves (subagents, background
        # tasks) are Copilot models.
        settings = self.settings(args)
        aliases = {k: v for k, v in settings.get("env", {}).items() if k in self.MODEL_VARIABLES}
        self.assertEqual(
            set(aliases),
            {"ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL",
             "ANTHROPIC_DEFAULT_HAIKU_MODEL"},
        )
        for model in [settings["model"], *aliases.values()]:
            with self.subTest(model=model):
                self.assertTrue(model.startswith("copilot/"), model)

        args, environment = self.launch("ccl", {**self.STALE, **self.HUB})
        self.assertEqual(environment, {
            "ANTHROPIC_BASE_URL": "https://hub.example",
            "ANTHROPIC_AUTH_TOKEN": "hub-key",
        })
        # LLM Hub serves Anthropic ids only; a CLIProxyAPI id would fail there.
        settings = self.settings(args)
        self.assertFalse(settings["model"].startswith("copilot/"), settings["model"])
        # ccl lists what LLM Hub serves through gateway discovery, which a
        # picker that replaces the built-in rows would hide.
        self.assertEqual(settings.get("env", {}).get(self.DISCOVERY), "1")
        self.assertFalse(settings.get("modelPicker", {}).get("replaceBuiltInOptions"))

    def test_launchers_require_their_endpoint_and_key(self):
        self.install_profile("work")
        for launcher, required in (("ccl", self.HUB), ("cc", self.PROXY)):
            for missing in required:
                with self.subTest(launcher=launcher, missing=missing):
                    result = self.run_fish(launcher, {**self.STALE, **required, missing: ""})
                    self.assertNotEqual(result.returncode, 0)
                    self.assertNotIn("--env", result.stdout)  # Claude never started.
                    self.assertIn(missing, result.stderr)

if __name__ == "__main__":
    unittest.main()
