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
    def startup(self, *, interactive=True, available=True, markers=None, exit_code=0, remote_attach=False, os_name="Darwin", expect_osc=False):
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
            uname = bin_dir / "uname"
            uname.write_text(f'#!/bin/sh\nprintf "%s\\n" "{os_name}"\n')
            uname.chmod(0o755)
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
            if expect_osc:
                self.assertTrue(result.stdout.endswith("OUTER_SHELL_USABLE\n"))
                return result.stdout.removesuffix("OUTER_SHELL_USABLE\n")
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

    def test_non_macos_skips_herdr_autostart(self):
        self.assertFalse(
            any(c.startswith("herdr") for c in self.startup(os_name="Linux"))
        )

    def test_t3code_emits_only_ansi_osc4_palette_when_interactive(self):
        output = self.startup(
            markers={"TERM_PROGRAM": "t3code"},
            os_name="Linux",
            expect_osc=True,
        )
        self.assertIn("\x1b]4;0;#15161e\x07", output)
        self.assertIn("\x1b]4;5;#bb9af7\x07", output)
        self.assertIn("\x1b]4;15;#c0caf5\x07", output)
        for index in range(16):
            self.assertIn(f"\x1b]4;{index};#", output)
        for osc in ("10", "11", "12"):
            self.assertNotIn(f"\x1b]{osc};", output)
        # Non-interactive shells must not pollute stdout with escape sequences.
        self.startup(interactive=False, markers={"TERM_PROGRAM": "t3code"}, os_name="Linux")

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
        "ANTHROPIC_AUTH_TOKEN": "stale-token",
        "ANTHROPIC_API_KEY": "stale-api-key",
        **{name: "copilot/stale-model" for name in MODEL_VARIABLES},
    }
    HUB = {"LLM_HUB_BASE_URL": "https://hub.example", "LLM_HUB_API_KEY": "hub-key"}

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
        jq = shutil.which("jq")
        self.assertIsNotNone(jq)
        (bin_dir / "jq").symlink_to(jq)
        self.path = f"{bin_dir}:/usr/bin:/bin"
        self.config = self.home / ".config/claude-code"
        self.config.mkdir(parents=True)

    def install_profile(self, name):
        # A path with spaces proves launcher arguments stay intact.
        profile = self.home / f"{name} checkout"
        profile.mkdir()
        source = PROFILES / name / "claude"
        for file in [source / "launchers.fish", source / "ccl", *source.glob("*.settings.json")]:
            if file.exists():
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

    def launchers(self):
        result = self.run_fish("for f in cc ccp ccl ccc; functions -q $f; and echo $f; end")
        return result.stdout.split()

    def abbreviation(self, name):
        result = self.run_fish(f"abbr --query {name}; and abbr --show | string match -r -- '-- {name} .*'")
        return result.stdout.strip() or None

    def test_nothing_shadows_cc_without_an_installed_profile(self):
        self.assertEqual(self.launchers(), [])  # Leave the C compiler alone.
        self.assertIsNone(self.abbreviation("cc"))

    def test_profiles_add_only_launchers_for_other_endpoints(self):
        # Plain claude is each profile's default; cc stays a shorthand for it.
        for profile, launchers in (("personal", []), ("work", ["ccl"])):
            self.install_profile(profile)
            with self.subTest(profile=profile):
                self.assertEqual(self.launchers(), launchers)
                self.assertEqual(self.abbreviation("cc"), "-- cc claude")

    def test_ccl_replaces_the_default_endpoint_models_and_picker(self):
        self.install_profile("work")
        args, environment = self.launch("ccl", {**self.STALE, **self.HUB})
        self.assertEqual(args[-2:], ["--resume", "a session"])
        settings = json.loads(args[args.index("--settings") + 1])
        # The key is exported, never an argument, and outranks the user apiKeyHelper.
        self.assertNotIn("hub-key", args)
        self.assertEqual(environment["ANTHROPIC_AUTH_TOKEN"], "hub-key")
        # User settings env overwrites shell exports, so the endpoint must come
        # from ccl's settings, which outrank them.
        session_env = settings["env"]
        self.assertEqual(session_env["ANTHROPIC_BASE_URL"], "https://hub.example")
        # Every model variable the session sees is either removed or ccl's own:
        # LLM Hub serves Anthropic ids only, so a CLIProxyAPI id would fail there.
        for name in [*self.MODEL_VARIABLES, "ANTHROPIC_API_KEY"]:
            with self.subTest(variable=name):
                self.assertTrue(name in session_env or name not in environment, name)
        for model in [settings["model"], *(session_env[name] for name in self.MODEL_VARIABLES if name in session_env)]:
            with self.subTest(model=model):
                self.assertFalse(model.startswith("copilot/"), model)
        # ccl lists what LLM Hub serves through gateway discovery. It must define
        # its own picker (the highest file that does supplies the whole lineup)
        # so the user's curated, built-in-replacing picker does not hide it.
        self.assertEqual(session_env[self.DISCOVERY], "1")
        self.assertIn("modelPicker", settings)
        self.assertFalse(settings["modelPicker"].get("replaceBuiltInOptions"))

    def test_ccl_requires_its_endpoint_and_key(self):
        self.install_profile("work")
        for missing in self.HUB:
            with self.subTest(missing=missing):
                result = self.run_fish("ccl", {**self.STALE, **self.HUB, missing: ""})
                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn("--env", result.stdout)  # Claude never started.
                self.assertIn(missing, result.stderr)

    def test_ccl_merges_caller_settings_and_passes_version_probes_through(self):
        self.install_profile("work")
        # T3 Code probes `ccl --version` without credentials loaded.
        probe = self.run_fish("ccl --version", {**self.STALE})
        self.assertEqual(probe.returncode, 0, probe.stderr)
        self.assertEqual(probe.stdout.splitlines()[0], "--version")

        # T3 Code passes ccl.settings.json via launchArgs plus its own runtime
        # --settings; ccl must merge both and keep LLM Hub's ANTHROPIC_BASE_URL.
        result = self.run_fish(
            'ccl --settings ~/.config/claude-code/profile/ccl.settings.json '
            '--settings \'{"hooks":{"Stop":[]},"env":{"EXTRA":"1"}}\' --print hi',
            {**self.STALE, **self.HUB},
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        output = result.stdout.splitlines()
        split = output.index("--env")
        args = output[:split]
        self.assertEqual(args.count("--settings"), 1)
        self.assertEqual(args[-2:], ["--print", "hi"])
        settings = json.loads(args[args.index("--settings") + 1])
        self.assertEqual(settings["hooks"], {"Stop": []})
        self.assertEqual(settings["env"]["EXTRA"], "1")
        self.assertEqual(settings["env"]["ANTHROPIC_BASE_URL"], "https://hub.example")
        self.assertEqual(settings["env"][self.DISCOVERY], "1")


if __name__ == "__main__":
    unittest.main()
