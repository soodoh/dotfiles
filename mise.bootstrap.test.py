import base64
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import tomllib
import unittest
from contextlib import contextmanager
from pathlib import Path
from types import ModuleType
from urllib.parse import urlsplit

from mise_resolution import (
    CONFIG_FILES,
    LOCK_FILES,
    PLATFORM_CONFIG_FILES,
    PROFILES,
    read_tool_declarations,
)

ROOT = Path(__file__).resolve().parent
HOST_OS = "macos" if sys.platform == "darwin" else "linux"
# Each workstation is a profile on one platform; auto_env adds the platform layer.
MACHINES = (("personal", "macos"), ("personal", "linux"), ("work", "macos"))
HOST_PROFILES = tuple(profile for profile, system in MACHINES if system == HOST_OS)
# A disposable HOME demotes the developer's real ~/.config/mise to an ancestor
# project config of a checkout under that home; stop discovery at the checkout.
MISE_CEILING_PATHS = str(ROOT.parent)


def load_toml(name: str) -> dict:
    with (ROOT / name).open("rb") as config_file:
        return tomllib.load(config_file)


def load_mise_lock_module() -> ModuleType:
    spec = importlib.util.spec_from_file_location("mise_lock", ROOT / "mise.lock.py")
    if spec is None or spec.loader is None:
        raise RuntimeError("could not load mise.lock.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def tool_version(specification: object) -> str:
    requests = read_tool_declarations({"tool": specification}, "mise.toml")["tool"]
    if len(requests) != 1:
        raise ValueError(f"expected single tool request, got {len(requests)}")
    return requests[0].version


def host_tool_versions(tools: dict) -> dict[str, list[str]]:
    return {
        tool: selected
        for tool, requests in read_tool_declarations(tools, "mise.toml").items()
        if (selected := [r.version for r in requests if r.supports_os(HOST_OS)])
    }


def dotfile_applies(specification: object, system: str) -> bool:
    """Whether a [dotfiles] entry deploys on a machine running `system`."""
    if not isinstance(specification, dict) or "variants" not in specification:
        return True
    return any(variant.get("os", system) == system for variant in specification["variants"])


class MisePolicyTests(unittest.TestCase):
    def test_renovate_owns_supported_mise_updates(self) -> None:
        renovate = json.loads((ROOT / "renovate.json").read_text())
        self.assertIn(":maintainLockFilesWeekly", renovate["extends"])
        disabled_mise_rules = [
            rule
            for rule in renovate["packageRules"]
            if rule.get("enabled") is False and "mise" in rule.get("matchManagers", [])
        ]
        self.assertEqual(disabled_mise_rules, [])

    def test_repository_updates_only_explicitly_unsupported_tools(self) -> None:
        mise_lock = load_mise_lock_module()
        mise_lock.UNSUPPORTED_TOOLS = {"work": ("http:fixture",)}
        upgrade_calls: list[tuple[str, ...]] = []
        lock_profiles: set[str] = set()
        calls_lock = threading.Lock()

        with tempfile.TemporaryDirectory() as directory:
            repo_copy = Path(directory)
            for name in (*mise_lock.CONFIG_FILES, *mise_lock.LOCK_FILES):
                source = ROOT / name
                if source.exists():
                    shutil.copy2(source, repo_copy / name)

            def fake_run(command, **kwargs) -> subprocess.CompletedProcess[str]:
                stage = Path(kwargs["cwd"])
                args = tuple(command[3:])
                self.assertFalse(
                    tomllib.loads((stage / "mise.toml").read_text())["tool_config"][
                        "locked"
                    ]
                )
                with calls_lock:
                    if args[2] == "upgrade":
                        upgrade_calls.append(args)
                    elif args[2] == "lock":
                        lock_profiles.add(args[1])
                    else:
                        raise AssertionError(f"unexpected mise command: {args}")
                return subprocess.CompletedProcess(command, 0, stdout="", stderr="")

            mise_lock.update_unsupported_tools(repo_copy, run_command=fake_run)
            self.assertTrue(
                tomllib.loads((repo_copy / "mise.toml").read_text())["tool_config"][
                    "locked"
                ]
            )

        self.assertEqual(
            upgrade_calls,
            [("--env", "work", "upgrade", "--bump", "http:fixture")],
        )
        self.assertEqual(lock_profiles, set(mise_lock.LOCK_PROFILES))

    def test_manual_merge_tools_disable_automerge_in_renovate(self) -> None:
        mise_lock = load_mise_lock_module()
        renovate = json.loads((ROOT / "renovate.json").read_text())
        rules = renovate["packageRules"]
        automerge_indices = [
            index for index, rule in enumerate(rules) if rule.get("automerge") is True
        ]
        last_automerge_index = max(automerge_indices, default=-1)
        manual_tools = {
            tool for tools in mise_lock.MANUAL_MERGE_TOOLS.values() for tool in tools
        }
        self.assertTrue(manual_tools)
        for tool in sorted(manual_tools):
            matching = [
                (index, rule)
                for index, rule in enumerate(rules)
                if "mise" in rule.get("matchManagers", [])
                and tool in rule.get("matchDepNames", [])
                and rule.get("automerge") is False
                and rule.get("platformAutomerge") is False
                and bool(rule.get("groupName"))
            ]
            with self.subTest(tool=tool):
                self.assertTrue(
                    any(index > last_automerge_index for index, _ in matching),
                    f"{tool} must override earlier automerge rules and isolate from group:allNonMajor",
                )


class MiseConfigurationTests(unittest.TestCase):
    def test_agent_validation_has_a_dependency_install_prerequisite(self) -> None:
        tasks = load_toml("mise.toml")["tasks"]
        installers = {
            name for name, task in tasks.items()
            if "bun ci --cwd pi-extensions" in (
                task["run"] if isinstance(task.get("run"), list)
                else [task.get("run")]
            )
        }

        def prerequisites(name: str, seen: set[str]) -> set[str]:
            self.assertNotIn(name, seen, "task dependencies must be acyclic")
            result = set(tasks[name].get("depends", []))
            for dependency in tuple(result):
                result.update(prerequisites(dependency, seen | {name}))
            return result

        for name in (
            "validate:agents:fast",
            "validate:agents:integration",
            "validate:macos:fast",
        ):
            with self.subTest(task=name):
                self.assertTrue(
                    prerequisites(name, set()) & installers,
                    "runtime consumers must wait for installation, including standalone invocation",
                )

    def test_profile_bootstrap_plans_only_run_on_macos(self) -> None:
        tasks = load_toml("mise.toml")["tasks"]
        self.assertIn("validate:bootstrap-plans", tasks["validate:fast"]["depends"])
        script = tasks["validate:bootstrap-plans"]["run"]
        with tempfile.TemporaryDirectory() as directory:
            tools = Path(directory)
            (tools / "uname").write_text('#!/bin/sh\nprintf "%s\\n" "$FAKE_UNAME"\n')
            (tools / "mise").write_text(
                '#!/bin/sh\nprintf "%s\\n" "$*" >> "$MISE_CALLS"\n'
            )
            for name in ("uname", "mise"):
                (tools / name).chmod(0o755)
            calls = tools / "calls"
            for platform, expected in (
                ("Linux", []),
                (
                    "Darwin",
                    [
                        "--env personal bootstrap plan",
                        "--env work bootstrap plan",
                    ],
                ),
            ):
                with self.subTest(platform=platform):
                    calls.write_text("")
                    environment = os.environ | {
                        "PATH": f"{tools}:{os.environ['PATH']}",
                        "FAKE_UNAME": platform,
                        "MISE_CALLS": str(calls),
                    }
                    subprocess.run(
                        ["bash", "-c", script],
                        cwd=ROOT,
                        env=environment,
                        check=True,
                    )
                    self.assertEqual(calls.read_text().splitlines(), expected)

    @classmethod
    def setUpClass(cls) -> None:
        cls.base = load_toml("mise.toml")
        cls.macos = load_toml("mise.macos.toml")
        cls.linux = load_toml("mise.linux.toml")
        cls.personal = load_toml("mise.personal.toml")
        cls.work = load_toml("mise.work.toml")
        cls.shared_environment = cls.base["env"] | load_toml(
            "dotfiles/common/mise/credentials.toml"
        )["env"]
        cls.personal_environment = cls.personal.get("env", {}) | load_toml(
            "dotfiles/personal/mise-credentials.toml"
        )["env"]
        cls.work_environment = cls.work["env"] | load_toml(
            "dotfiles/work/mise-credentials.toml"
        )["env"]

    @classmethod
    def profile_configs(cls, profile: str, system: str = HOST_OS) -> tuple[dict, ...]:
        # Lowest to highest precedence: shared, auto_env platform, selected profile.
        platform = {"macos": cls.macos, "linux": cls.linux}[system]
        return (cls.base, platform, {"personal": cls.personal, "work": cls.work}[profile])

    @classmethod
    def profile_dotfiles(cls, profile: str, system: str = HOST_OS) -> dict:
        merged: dict = {}
        for config in cls.profile_configs(profile, system):
            merged |= {
                destination: specification
                for destination, specification in config.get("dotfiles", {}).items()
                if dotfile_applies(specification, system)
            }
        return merged

    @classmethod
    def profile_tools(cls, profile: str) -> dict:
        merged: dict = {}
        for config in cls.profile_configs(profile):
            merged |= config.get("tools", {})
        return merged

    def test_platform_packages_are_scoped_outside_their_platform_layer(self) -> None:
        # Only mise.<os>.toml loads exclusively on its platform; anywhere else a
        # package manager's packages need an explicit os filter.
        managers = {"brew": "macos", "brew-cask": "macos", "mas": "macos", "apt": "linux"}
        for config_name, config, platform in (
            ("mise.toml", self.base, None),
            ("mise.macos.toml", self.macos, "macos"),
            ("mise.linux.toml", self.linux, "linux"),
            ("mise.personal.toml", self.personal, None),
            ("mise.work.toml", self.work, None),
        ):
            packages = config.get("bootstrap", {}).get("packages", {})
            for package, specification in packages.items():
                system = managers.get(package.split(":", 1)[0])
                if system is None or system == platform:
                    continue
                with self.subTest(config=config_name, package=package):
                    self.assertIsNone(platform, "package belongs to the other platform layer")
                    self.assertIsInstance(specification, dict)
                    self.assertEqual(specification.get("os"), system)

    def test_linux_machine_links_no_encrypted_credentials(self) -> None:
        # Strict age decryption has no key on the Linux server, so any linked
        # credential layer would break every mise invocation there.
        for destination, specification in self.profile_dotfiles("personal", "linux").items():
            source = specification["source"] if isinstance(specification, dict) else specification
            path = ROOT / source
            if path.is_file() and path.suffix == ".toml":
                with self.subTest(destination=destination):
                    self.assertNotIn("age", json.dumps(tomllib.loads(path.read_text()).get("env", {})))

    def test_work_tailscale_control_proxy_is_profile_scoped(self) -> None:
        self.assertIn("brew:gost", self.work["bootstrap"]["packages"])
        for config in (self.base, self.macos, self.linux, self.personal):
            self.assertNotIn(
                "brew:gost", config.get("bootstrap", {}).get("packages", {})
            )

        managed_directory = self.work["bootstrap"]["directories"]["/etc/tailscale"]
        self.assertEqual(managed_directory["owner"], "root")
        self.assertEqual(int(managed_directory["mode"], 8) & 0o022, 0)

        managed_file = self.work["bootstrap"]["files"][
            "/etc/tailscale/tailscaled-env.txt"
        ]
        self.assertTrue((ROOT / managed_file["source"]).is_file())
        self.assertEqual(managed_file["owner"], "root")
        self.assertEqual(int(managed_file["mode"], 8) & 0o022, 0)

        agent = self.work["bootstrap"]["macos"]["launchd"]["agents"][
            "tailscale-control-proxy"
        ]
        self.assertEqual(agent["args"][agent["args"].index("--env") + 1], "work")
        self.assertNotIn("GOST_AUTH_PASSWORD", json.dumps(agent))
        self.assertEqual(agent["environment"]["MISE_EXEC_AUTO_INSTALL"], "false")

    def test_work_azure_auth_agent_runs_its_script_with_work_credentials(self) -> None:
        agent = self.work["bootstrap"]["macos"]["launchd"]["agents"]["azure-auth"]
        # The script needs the decrypted tenant IDs, so the agent must select the
        # work profile; without it every run fails before checking anything.
        self.assertEqual(agent["args"][agent["args"].index("--env") + 1], "work")
        self.assertEqual(agent["environment"]["MISE_EXEC_AUTO_INSTALL"], "false")
        scripts = [arg for arg in agent["args"] if arg.endswith(".sh")]
        self.assertEqual(len(scripts), 1)
        self.assertTrue((ROOT / scripts[0]).is_file())

    def test_work_http_proxy_uses_local_first_hop_for_the_entire_profile(self) -> None:
        environment = self.work_environment
        self.assertEqual(environment["HTTP_PROXY"], environment["HTTPS_PROXY"])
        proxy = urlsplit(environment["HTTP_PROXY"])
        self.assertEqual(proxy.scheme, "http")
        self.assertIn(proxy.hostname, {"localhost", "127.0.0.1", "::1"})
        self.assertIsNotNone(proxy.port)
        bypasses = {item.strip() for item in environment["NO_PROXY"].split(",")}
        self.assertLessEqual({"localhost", "127.0.0.1", "::1"}, bypasses)
        for host in (
            "controlplane.tailscale.com",
            urlsplit(self.base["env"]["CLIPROXYAPI_BASE_URL"]).hostname,
        ):
            self.assertIsNotNone(host)
            for bypass in bypasses:
                domain = bypass.lstrip(".")
                self.assertFalse(
                    bypass == "*" or host == domain or host.endswith("." + domain),
                    f"{host} must use the local proxy, not NO_PROXY={bypass}",
                )
        managed_file = self.work["bootstrap"]["files"][
            "/etc/tailscale/tailscaled-env.txt"
        ]
        daemon_environment = dict(
            line.split("=", 1)
            for line in (ROOT / managed_file["source"]).read_text().splitlines()
            if line and not line.startswith("#")
        )
        for variable in ("HTTP_PROXY", "HTTPS_PROXY"):
            self.assertEqual(daemon_environment[variable], environment[variable])

    def test_sketchybar_launch_waits_for_aerospace_and_hands_off_process(self) -> None:
        agent = self.macos["bootstrap"]["macos"]["launchd"]["agents"]["sketchybar"]
        # Prevent an incomplete workspace setup, and ensure launchd supervises
        # the bar itself once AeroSpace is ready rather than a background shell.
        for readiness, bar_status in ((1, 0), (0, 0), (0, 7)):
            with self.subTest(readiness=readiness, bar_status=bar_status):
                with tempfile.TemporaryDirectory() as directory:
                    stage = Path(directory)
                    calls = stage / "calls"
                    aerospace = stage / "aerospace"
                    aerospace.write_text(
                        '#!/bin/sh\nprintf "aerospace %s\\n" "$*" >> "$CALLS"\n'
                        'exit "$READINESS"\n'
                    )
                    aerospace.chmod(0o755)
                    sketchybar = stage / "sketchybar"
                    sketchybar.write_text(
                        '#!/bin/sh\nprintf "sketchybar %s\\n" "$$" >> "$CALLS"\n'
                        'exit "$BAR_STATUS"\n'
                    )
                    sketchybar.chmod(0o755)
                    with subprocess.Popen(
                        [agent["program"], *agent["args"]],
                        cwd=stage,
                        env={
                            **agent["environment"],
                            "PATH": f"{stage}:{agent['environment']['PATH']}",
                            "CALLS": str(calls),
                            "READINESS": str(readiness),
                            "BAR_STATUS": str(bar_status),
                        },
                        stdout=subprocess.PIPE,
                        stderr=subprocess.PIPE,
                        text=True,
                    ) as process:
                        _, stderr = process.communicate(timeout=5)
                        self.assertEqual(
                            process.returncode, 1 if readiness else bar_status, stderr
                        )
                        expected = ["aerospace list-workspaces --all"]
                        if readiness == 0:
                            expected.append(f"sketchybar {process.pid}")
                        self.assertEqual(calls.read_text().splitlines(), expected)
        # Failed readiness checks and later bar exits must both be retried,
        # with throttling instead of a busy restart loop.
        self.assertTrue(agent.get("run_at_load"))
        self.assertTrue(agent.get("keep_alive"))
        self.assertGreaterEqual(agent.get("throttle_interval", 0), 10)

    def test_colima_failed_start_is_cleaned_up_before_launchd_retries(self) -> None:
        mise = shutil.which("mise")
        self.assertIsNotNone(mise)
        agent = self.macos["bootstrap"]["macos"]["launchd"]["agents"][
            "colima-default"
        ]
        # Colima can leave Lima alive after startup fails. A subsequent start
        # then reports "already running" without ever making Docker available.
        for startup_status, cleanup_status in ((0, 0), (1, 0), (7, 1)):
            with self.subTest(start=startup_status, cleanup=cleanup_status):
                with tempfile.TemporaryDirectory() as directory:
                    stage = Path(directory)
                    probe = stage / "colima"
                    calls = stage / "calls"
                    probe.write_text(
                        '#!/bin/sh\nprintf "%s\\n" "$*" >> "$CALLS"\n'
                        'case "$1" in\n'
                        'start) exit "$STARTUP_STATUS" ;;\n'
                        'stop) exit "$CLEANUP_STATUS" ;;\n'
                        '*) exit 64 ;;\nesac\n'
                    )
                    probe.chmod(0o755)
                    (stage / "mise.toml").write_text("")
                    arguments = [
                        arg.replace("/opt/homebrew/bin/colima", str(probe))
                        for arg in agent["args"]
                    ]
                    result = subprocess.run(
                        [mise, *arguments],
                        cwd=stage,
                        env={
                            "HOME": directory,
                            "PATH": os.defpath,
                            "MISE_TRUSTED_CONFIG_PATHS": directory,
                            "CALLS": str(calls),
                            "STARTUP_STATUS": str(startup_status),
                            "CLEANUP_STATUS": str(cleanup_status),
                        },
                        capture_output=True,
                        text=True,
                        timeout=10,
                        check=False,
                    )
                    self.assertEqual(result.returncode, startup_status, result.stderr)
                    commands = [
                        line.split() for line in calls.read_text().splitlines()
                    ]
                    self.assertEqual(commands[0][0], "start")
                    self.assertIn("--foreground", commands[0])
                    self.assertEqual(len(commands), 1 if startup_status == 0 else 2)
                    if startup_status:
                        self.assertEqual(commands[1][0], "stop")
                        self.assertIn("--force", commands[1])
                        for command in commands:
                            self.assertEqual(
                                command[command.index("--profile") + 1], "default"
                            )
        # The native policy must retry failures, not successful no-op starts.
        self.assertTrue(agent.get("keep_alive_on_failure"))
        self.assertFalse(agent.get("keep_alive", False))
        self.assertGreaterEqual(agent.get("throttle_interval", 0), 10)

    def test_node_version_matches_nvmrc(self) -> None:
        self.assertEqual(
            tool_version(self.base["tools"]["node"]),
            (ROOT / ".nvmrc").read_text().strip(),
            "Keep mise and fnm on the same Node LTS version",
        )

    def test_pi_development_sdk_matches_the_installed_host_pin(self) -> None:
        manifest = json.loads((ROOT / "pi-extensions/package.json").read_text())
        host_version = tool_version(
            self.base["tools"]["npm:@earendil-works/pi-coding-agent"]
        )
        for package in manifest["peerDependencies"]:
            if package.startswith("@earendil-works/pi-"):
                with self.subTest(package=package):
                    self.assertEqual(
                        manifest["devDependencies"][package],
                        host_version,
                        "Test extensions against the same Pi SDK as the mise host",
                    )

    def test_azure_devops_mcp_allows_only_required_package_builds(self) -> None:
        tool = self.work["tools"]["npm:@azure-devops/mcp"]
        self.assertEqual(tool["allow_builds"], ["keytar"])

    def test_work_grafana_mcps_use_secure_azure_profiles(self) -> None:
        servers = json.loads(
            (ROOT / "dotfiles/work/pi/agent/mcp.json").read_text()
        )["mcpServers"]
        for profile, azure_name in (("prod", "azure"), ("dev", "azure-test")):
            with self.subTest(profile=profile):
                grafana = servers[f"grafana-{profile}"]
                for variable in ("HOME", "AZURE_CONFIG_DIR"):
                    self.assertEqual(
                        grafana["env"][variable], servers[azure_name]["env"][variable]
                    )
                for target, source in (
                    ("GRAFANA_AZURE_TENANT", f"AZURE_{profile.upper()}_TENANT_ID"),
                    ("GRAFANA_AZURE_RESOURCE", f"GRAFANA_{profile.upper()}_AZURE_RESOURCE"),
                    ("GRAFANA_URL", f"GRAFANA_{profile.upper()}_URL"),
                ):
                    self.assertEqual(grafana["env"][target], "${" + source + "}")
                    encrypted = self.work_environment[source]
                    self.assertEqual(set(encrypted), {"age"})
                    ciphertext = encrypted["age"]
                    self.assertTrue(
                        base64.b64decode(ciphertext + "=" * (-len(ciphertext) % 4), validate=True)
                        .startswith(b"age-encryption.org/v1\n")
                    )
                    self.assertNotIn(source, self.shared_environment)
                    self.assertNotIn(source, self.personal_environment)

    def test_workspace_mcp_credentials_are_encrypted_and_work_only(self) -> None:
        servers = json.loads(
            (ROOT / "dotfiles/work/pi/agent/mcp.json").read_text()
        )["mcpServers"]
        personal_servers = json.loads(
            (ROOT / "dotfiles/personal/pi/agent/mcp.json").read_text()
        )["mcpServers"]
        workspace = {
            name: server for name, server in servers.items() if name.startswith("gws-")
        }
        self.assertTrue(workspace)
        self.assertTrue(workspace.keys().isdisjoint(personal_servers))
        for name, server in workspace.items():
            with self.subTest(server=name):
                url = urlsplit(server["url"])
                self.assertEqual(url.scheme, "https")
                self.assertTrue(url.hostname.endswith(".googleapis.com"))
                self.assertRegex(
                    server["oauth"]["clientId"],
                    r"^\d+-[a-z0-9]+\.apps\.googleusercontent\.com$",
                )
                reference = re.fullmatch(
                    r"\$\{([A-Z_]+)\}", server["oauth"]["clientSecret"]
                )
                self.assertIsNotNone(reference)
                variable = reference[1]
                self.assertEqual(set(self.work_environment[variable]), {"age"})
                self.assertNotIn(variable, self.shared_environment)
                self.assertNotIn(variable, self.personal_environment)
                self.assertTrue(server["oauth"].get("scope"))
        self.assertEqual(
            servers["gws-gmail"]["oauth"]["scope"].split(),
            ["https://www.googleapis.com/auth/gmail.readonly"],
        )

    def test_work_azure_profiles_are_isolated(self) -> None:
        mcp = json.loads(
            (ROOT / "dotfiles/work/pi/agent/mcp.json").read_text()
        )["mcpServers"]
        azure = mcp["azure"]
        for variable in (
            "AZURE_DEV_TENANT_ID",
            "AZURE_PROD_TENANT_ID",
            "AZURE_SUBSCRIPTION_ID",
        ):
            with self.subTest(variable=variable):
                self.assertEqual(set(self.work_environment[variable]), {"age"})
        self.assertEqual(
            azure["env"]["AZURE_TOKEN_CREDENTIALS"],
            "AzureCliCredential",
        )

        azure_test = mcp["azure-test"]
        shell_directory = self.work_environment["AZURE_CONFIG_DIR"].replace(
            "{{ env.HOME }}", "${HOME}"
        )
        self.assertEqual(azure_test["env"]["AZURE_CONFIG_DIR"], shell_directory)
        self.assertNotEqual(azure["env"]["HOME"], azure_test["env"]["HOME"])
        self.assertNotEqual(
            azure["env"]["AZURE_CONFIG_DIR"], azure_test["env"]["AZURE_CONFIG_DIR"]
        )
        for server in (azure, azure_test):
            self.assertTrue(
                server["env"]["AZURE_CONFIG_DIR"].startswith(
                    server["env"]["HOME"] + "/"
                )
            )
        self.assertEqual(
            azure_test["env"]["AZURE_TOKEN_CREDENTIALS"],
            "AzureCliCredential",
        )
        for server in (azure, azure_test):
            self.assertIn("--read-only", server["args"])

    def test_automation_can_generate_locks_without_age_keys(self) -> None:
        mise = shutil.which("mise")
        self.assertIsNotNone(mise)
        tool = "npm:@earendil-works/pi-coding-agent"
        # An exactly pinned npm tool exercises real lock generation without downloads.
        # Neither trusted nor safe Renovate may need runner-specific overrides.
        for profile in (None, *PROFILES):
            for mode in ("trusted", "safe"):
                with self.subTest(profile=profile, mode=mode):  # noqa: SIM117
                    with tempfile.TemporaryDirectory() as directory:
                        stage = Path(directory)
                        home = stage / "home"
                        home.mkdir()
                        # Include the checkout miserc so the host's platform layer loads too.
                        for name in (*CONFIG_FILES, *PLATFORM_CONFIG_FILES, ".miserc.toml"):
                            shutil.copy2(ROOT / name, stage / name)
                        environment = {
                            "HOME": str(home),
                            "PATH": os.defpath,
                            "MISE_TRUSTED_CONFIG_PATHS": str(stage),
                            "MISE_YES": "1",
                        }
                        if mode == "safe":
                            # Renovate's default path never evaluates project env.
                            environment["MISE_SAFE"] = "1"
                        arguments = [mise]
                        if profile:
                            arguments.extend(["--env", profile])
                        result = subprocess.run(
                            [*arguments, "lock", tool],
                            cwd=stage,
                            env=environment,
                            capture_output=True,
                            text=True,
                            timeout=60,
                            check=False,
                        )
                        self.assertEqual(result.returncode, 0, result.stderr)
                        with (stage / "mise.lock").open("rb") as lock_file:
                            locked = tomllib.load(lock_file)
                        self.assertEqual(
                            locked["tools"][tool][0]["version"],
                            tool_version(self.base["tools"][tool]),
                        )

    def test_bootstrap_hook_uses_selected_profile_without_shell_exports(self) -> None:
        mise = shutil.which("mise")
        self.assertIsNotNone(mise)
        # Run the real hook, but no actual packages, tools, services or dotfiles.
        # The nested mise and uname stubs make this safe on every CI platform.
        miserc_sources = {
            profile: ROOT / f"dotfiles/{profile}/miserc.toml" for profile in PROFILES
        }
        # Installed profiles enable auto_env; its platform environment must never
        # reach the hook's profile check.
        cases = (
            (None, [], {}, None),
            (None, ["--env", "personal"], {}, "personal"),
            (None, [], {"MISE_ENV": "work"}, "work"),
            ("personal", [], {}, "personal"),
            ("work", [], {}, "work"),
            ("personal", ["--env", "work"], {}, "work"),
            ("work", [], {"MISE_ENV": "personal"}, "personal"),
            ("work", ["--env", "personal"], {"MISE_ENV": "work"}, "personal"),
            ("personal", ["--env", "unknown"], {}, None),
            ("personal", ["--env", HOST_OS], {}, None),
            ("personal", ["--env", "personal,work"], {}, None),
        )
        for installed, flags, overrides, expected in cases:
            with self.subTest(installed=installed, flags=flags, overrides=overrides):
                with tempfile.TemporaryDirectory() as directory:
                    home = Path(directory).resolve()
                    config = home / ".config/mise"
                    config.mkdir(parents=True)
                    if installed:
                        shutil.copy2(
                            miserc_sources[installed],
                            config / "miserc.toml",
                        )
                    stage = home / "checkout"
                    stage.mkdir()
                    (stage / "mise.toml").write_text(
                        "[bootstrap.hooks]\npre-packages = "
                        + json.dumps(self.base["bootstrap"]["hooks"]["pre-packages"])
                        + "\n"
                    )
                    if installed:
                        (config / "conf.d").mkdir()
                        (config / "conf.d/dotfiles").symlink_to(stage, target_is_directory=True)
                    tools = home / "bin"
                    tools.mkdir()
                    calls = home / "calls"
                    (tools / "uname").write_text('#!/bin/sh\nprintf "Darwin\\n"\n')
                    (tools / "mise").write_text(
                        '#!/bin/sh\nprintf "%s|%s\\n" "${MISE_ENV:-}" "$*" >> "$CALLS"\n'
                    )
                    for path in tools.iterdir():
                        path.chmod(0o755)
                    environment = {
                        "HOME": str(home), "PATH": f"{tools}:{os.defpath}",
                        "MISE_TRUSTED_CONFIG_PATHS": str(stage),
                        "MISE_DATA_DIR": str(home / "data"),
                        "MISE_CACHE_DIR": str(home / "cache"),
                        "MISE_STATE_DIR": str(home / "state"),
                        # Keep bootstrap from elevating via sudo -n to write system last-applied state.
                        "MISE_SYSTEM_PACKAGES_SUDO": "false",
                        "CALLS": str(calls),
                        **overrides,
                    }
                    for cwd in ((stage, home) if installed else (stage,)):
                        with self.subTest(cwd=cwd):
                            calls.unlink(missing_ok=True)
                            result = subprocess.run(
                                [mise, *flags, "bootstrap", "--only", "packages"],
                                cwd=cwd, env=environment, capture_output=True, text=True,
                                timeout=20, check=False,
                            )
                            if expected:
                                self.assertEqual(result.returncode, 0, result.stderr)
                                self.assertEqual(
                                    calls.read_text().splitlines(),
                                    [
                                        f"{expected}|install ruby",
                                        f"{expected}|bootstrap packages apply brew:mas --yes",
                                    ],
                                )
                            else:
                                self.assertNotEqual(result.returncode, 0, result.stderr)
                                self.assertIn("choose an explicit profile", result.stderr)
                                self.assertFalse(
                                    calls.exists(), "invalid profiles must not apply packages"
                                )

    @contextmanager
    def workstation_home(self, profile: str):
        # Reproduce only the declared mise links, never workstation bootstrap.
        # Isolate all state and start without inherited shell configuration.
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory).resolve()
            for destination, source in self.profile_dotfiles(profile).items():
                if not destination.startswith("~/.config/mise/"):
                    continue
                target = home / destination.removeprefix("~/")
                target.parent.mkdir(parents=True, exist_ok=True)
                target.symlink_to(ROOT / (source["source"] if isinstance(source, dict) else source))
            yield home, {
                "HOME": str(home),
                "PATH": os.defpath,
                "MISE_DATA_DIR": str(home / "data"),
                "MISE_CACHE_DIR": str(home / "cache"),
                "MISE_STATE_DIR": str(home / "state"),
                "MISE_TRUSTED_CONFIG_PATHS": f"{ROOT}:{home}",
                "MISE_CEILING_PATHS": MISE_CEILING_PATHS,
                "MISE_YES": "1",
            }

    def test_native_dotfiles_apply_installs_mise_layout_and_reapplies_from_both_discovery_paths(self) -> None:
        mise = shutil.which("mise")
        self.assertIsNotNone(mise)
        for profile in HOST_PROFILES:
            expected_miserc = ROOT / f"dotfiles/{profile}/miserc.toml"
            has_credentials = HOST_OS == "macos"
            with tempfile.TemporaryDirectory() as directory:
                home = Path(directory).resolve()
                environment = {
                    "HOME": str(home), "PATH": os.defpath,
                    "MISE_DATA_DIR": str(home / "data"),
                    "MISE_CACHE_DIR": str(home / "cache"),
                    "MISE_STATE_DIR": str(home / "state"),
                    "MISE_TRUSTED_CONFIG_PATHS": f"{ROOT}:{home}",
                    "MISE_CEILING_PATHS": MISE_CEILING_PATHS,
                }
                if has_credentials:
                    # dot apply reloads config after installing the global links.
                    # This keyless fixture tests links, not decryption policy.
                    environment["MISE_AGE_STRICT"] = "false"
                with self.subTest(profile=profile):
                    # Dotfiles only, in a disposable home: no bootstrap, packages,
                    # shell changes, macOS defaults, services, or application tasks.
                    result = subprocess.run(
                        [mise, "--env", profile, "dot", "apply", "--yes"],
                        cwd=ROOT, env=environment, capture_output=True, text=True,
                        timeout=30, check=False,
                    )
                    self.assertEqual(result.returncode, 0, result.stderr)
                    config = home / ".config/mise"
                    self.assertEqual((config / "miserc.toml").resolve(), expected_miserc)
                    self.assertEqual((config / "conf.d/dotfiles").resolve(), ROOT)
                    for name in LOCK_FILES:
                        self.assertEqual((config / name).resolve(), ROOT / name)
                    # Repeat from both discovery paths without --env: installed
                    # miserc must select the same profile, with stable source paths.
                    expected_dotfiles = self.profile_dotfiles(profile)
                    # Entries scoped to the other platform or profile must not deploy.
                    other_platform = {"macos": self.linux, "linux": self.macos}[HOST_OS]
                    other_profile = self.work if profile == "personal" else self.personal
                    excluded = {
                        destination
                        for layer in (other_platform, other_profile, *self.profile_configs(profile))
                        for destination, source in layer.get("dotfiles", {}).items()
                        if not (isinstance(source, dict) and source.get("merge"))
                    } - expected_dotfiles.keys()
                    self.assertTrue(excluded)
                    for cwd in (ROOT, home):
                        result = subprocess.run(
                            [mise, "dot", "apply", "--yes"],
                            cwd=cwd, env=environment, capture_output=True, text=True,
                            timeout=30, check=False,
                        )
                        self.assertEqual(result.returncode, 0, result.stderr)
                        for destination, source in expected_dotfiles.items():
                            if destination.startswith("~/.claude/") or destination == "~/.pi/agent/skills":
                                continue  # Skill catalogs are tested separately against an existing home.
                            if destination == "~/.t3/workflows":
                                continue  # T3 workflow symlink-each entries are tested separately against an existing home.
                            if isinstance(source, dict) and source.get("merge"):
                                continue  # Merged settings are tested against runtime files separately.
                            if isinstance(source, dict) and "block" in source:
                                # Edit targets end with "/<id>"; reapplying must not duplicate the block.
                                file_path, block_id = destination.rsplit("/", 1)
                                text = (home / file_path.removeprefix("~/")).read_text()
                                self.assertEqual(text.count(f">>> mise:{block_id} >>>"), 1, destination)
                                self.assertIn(source["block"], text)
                                continue
                            target = home / destination.removeprefix("~/")
                            if isinstance(source, dict) and source.get("mode", "symlink") != "symlink":
                                if source["mode"] == "copy":
                                    self.assertTrue(target.is_file())
                                    self.assertFalse(target.is_symlink())
                                    self.assertEqual(
                                        target.read_bytes(),
                                        (ROOT / source["source"]).read_bytes(),
                                    )
                                else:
                                    self.assertEqual(source["mode"], "template")
                                    self.assertTrue(target.is_file())
                                    self.assertFalse(target.is_symlink())
                                    rendered = tomllib.loads(target.read_text())
                                    common = tomllib.loads((ROOT / "dotfiles/common/herdr/config.toml").read_text())
                                    # Both profile discovery paths must compose the same
                                    # overlay without losing the shared Herdr commands.
                                    self.assertEqual(rendered["keys"]["toggle_sidebar"], common["keys"]["toggle_sidebar"])
                                    commands = rendered["keys"]["command"]
                                    self.assertEqual(commands[:len(common["keys"]["command"])], common["keys"]["command"])
                                    self.assertEqual({command["key"] for command in commands} & {"prefix+b", "prefix+shift+b"}, {"prefix+b", "prefix+shift+b"})
                            else:
                                path = source["source"] if isinstance(source, dict) else source
                                self.assertEqual(target.resolve(), (ROOT / path).resolve())
                        agy_skills = home / ".gemini/config/skills"
                        profile_skills = ROOT / f"dotfiles/{profile}/agents/skills"
                        for skill in profile_skills.glob("*/SKILL.md"):
                            deployed = agy_skills / skill.parent.name / skill.name
                            self.assertTrue(deployed.is_file(), deployed)
                            self.assertFalse(deployed.is_symlink(), deployed)
                            self.assertEqual(deployed.read_bytes(), skill.read_bytes())
                        for destination in excluded:
                            if destination.startswith("~/"):
                                self.assertFalse(
                                    (home / destination.removeprefix("~/")).exists(), destination
                                )

    @unittest.skipUnless(HOST_OS == "linux", "the personal Linux machine runs only on Linux")
    def test_personal_linux_loads_without_age_keys_and_resolves_shared_personal_layer(self) -> None:
        mise = shutil.which("mise")
        self.assertIsNotNone(mise)
        profile = "personal"
        with self.workstation_home(profile) as (home, environment):
            # Strict age decryption stays enabled with no age.txt: the Linux machine
            # must link zero encrypted files and resolve mise.toml + mise.personal.toml.
            self.assertFalse((home / ".config/mise/age.txt").exists())
            for credential_file in (
                ".config/mise/conf.d/credentials.toml",
                ".config/mise/config.personal.toml",
                ".config/mise/config.work.toml",
            ):
                self.assertFalse((home / credential_file).exists(), credential_file)
            for cwd in (home, ROOT):
                with self.subTest(cwd=cwd):
                    env_result = subprocess.run(
                        [mise, "env", "--json"],
                        cwd=cwd, env=environment, capture_output=True, text=True,
                        timeout=30, check=False,
                    )
                    self.assertEqual(env_result.returncode, 0, env_result.stderr)
                    tools_result = subprocess.run(
                        [mise, "ls", "--current", "--json"],
                        cwd=cwd, env=environment, capture_output=True, text=True,
                        timeout=30, check=False,
                    )
                    self.assertEqual(tools_result.returncode, 0, tools_result.stderr)
                    self.assertNotIn("Failed to resolve", tools_result.stderr)
                    selected = {
                        tool: [record["requested_version"] for record in records]
                        for tool, records in json.loads(tools_result.stdout).items()
                    }
                    self.assertEqual(
                        selected,
                        host_tool_versions(self.profile_tools(profile)),
                    )

    def test_claude_profile_switch_reconciles_skills_without_overwriting_local_skills(self) -> None:
        mise = shutil.which("mise")
        self.assertIsNotNone(mise)
        with self.workstation_home("personal") as (home, environment):
            claude = home / ".claude"
            skills = claude / "skills"
            local_skill = skills / "local-only/SKILL.md"
            local_skill.parent.mkdir(parents=True)
            local_skill.write_text("local instructions\n")
            # Claude Code, Pi, and hook installers rewrite settings.json as a regular
            # file; applying a profile must neither refuse it nor drop their keys,
            # but it resets the default model to the profile's.
            settings = claude / "settings.json"
            runtime = {"effortLevel": "runtime-choice", "hooks": {"Stop": [{"hooks": [{"type": "command", "command": "installer"}]}]}}
            settings.write_text(json.dumps(runtime | {"model": "runtime-choice"}))
            pi_settings = home / ".pi/agent/settings.json"
            pi_settings.parent.mkdir(parents=True, exist_ok=True)
            pi_runtime = {"lastChangelogVersion": "0.0.1", "deviceId": "device", "defaultThinkingLevel": "runtime-choice"}
            pi_settings.write_text(json.dumps(pi_runtime | {"defaultModel": "runtime-choice"}))
            for profile, mise_env, config in (
                ("work", "work", self.work),
                ("personal", "personal", self.personal),
            ):
                with self.subTest(profile=profile):
                    result = subprocess.run(
                        [mise, "--env", mise_env, "dot", "apply", "--yes",
                         "~/.claude/settings.json", "~/.claude/skills", "~/.claude/agents",
                         "~/.claude/rules/dotfiles-profile.md", "~/.config/claude-code/profile", "~/.agents",
                         "~/.pi/agent/skills", "~/.pi/agent/settings.json"],
                        cwd=home,
                        env=environment | {"MISE_AGE_STRICT": "false"},
                        capture_output=True, text=True, timeout=30, check=False,
                    )
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(local_skill.read_text(), "local instructions\n")
                    applied = json.loads(settings.read_text())
                    self.assertFalse(settings.is_symlink())
                    self.assertEqual({key: applied[key] for key in runtime}, runtime)
                    profile_claude = json.loads((ROOT / config["dotfiles"]["~/.claude/settings.json/shared"]["source"]).read_text())
                    self.assertEqual(applied["model"], profile_claude["model"])
                    self.assertTrue(applied["statusLine"]["command"])
                    pi_applied = json.loads(pi_settings.read_text())
                    self.assertEqual({key: pi_applied[key] for key in pi_runtime}, pi_runtime)
                    profile_pi = json.loads((ROOT / config["dotfiles"]["~/.pi/agent/settings.json/shared"]["source"]).read_text())
                    self.assertEqual(pi_applied["defaultModel"], profile_pi["defaultModel"])
                    # Pi resolves the common layer's package paths from ~/.pi/agent.
                    self.assertTrue(pi_applied["packages"])
                    self.assertTrue(pi_applied["enabledModels"])
                    # The common layer (endpoint, key helper) and the profile's
                    # keys merge into one file without dropping each other's.
                    self.assertTrue(applied["apiKeyHelper"])
                    self.assertTrue(applied["env"]["ANTHROPIC_BASE_URL"])
                    self.assertTrue(applied["env"]["CLAUDE_CODE_PLUGIN_DIRS"])
                    self.assertTrue(applied["modelPicker"]["options"])
                    catalog = ROOT / config["dotfiles"]["~/.agents"] / "skills"
                    expected = {path.parent.name: path.resolve() for path in catalog.glob("*/SKILL.md")}
                    self.assertTrue(expected)
                    # The profile plugin's Claude-only skills are invoked by bare name,
                    # which a shared skill of the same name would take over.
                    plugin_skills = ROOT / config["dotfiles"]["~/.config/claude-code/profile"] / "plugin/skills"
                    self.assertFalse({path.parent.name for path in plugin_skills.glob("*/SKILL.md")} & expected.keys())
                    actual = {
                        path.parent.name: path.resolve()
                        for path in skills.glob("*/SKILL.md") if path != local_skill
                    }
                    self.assertEqual(actual, expected)
                    pi_only = ROOT / config["dotfiles"]["~/.pi/agent/skills"]["source"]
                    self.assertEqual(
                        {path.parent.name: path.resolve() for path in (home / ".pi/agent/skills").glob("*/SKILL.md")},
                        {path.parent.name: path.resolve() for path in pi_only.glob("*/SKILL.md")},
                    )
                    agents = ROOT / self.base["dotfiles"]["~/.claude/agents"]["source"]
                    for agent in agents.glob("*.md"):
                        self.assertEqual((claude / "agents" / agent.name).resolve(), agent.resolve())
                    profile_dir = home / ".config/claude-code/profile"
                    self.assertEqual(profile_dir.resolve().relative_to(ROOT).parts[:2], ("dotfiles", profile))
                    rule = claude / "rules/dotfiles-profile.md"
                    self.assertEqual(rule.resolve(), ROOT / config["dotfiles"]["~/.claude/rules/dotfiles-profile.md"])
                    self.assertTrue(rule.read_text().strip())
                    if profile == "work":
                        self.assertTrue(rule.samefile(home / ".agents/work-services.md"))
                    else:
                        workspace = json.loads((ROOT / "dotfiles/work/claude/workspace-mcp.json").read_text())
                        denied = {entry["serverName"] for entry in applied["deniedMcpServers"]}
                        self.assertTrue(workspace["mcpServers"].keys() <= denied)

    def test_t3_settings_merge_preserves_runtime_state_and_redacted_secrets(self) -> None:
        mise = shutil.which("mise")
        self.assertIsNotNone(mise)
        with self.workstation_home("personal") as (home, environment):
            userdata = home / ".t3/userdata"
            userdata.mkdir(parents=True)
            settings = userdata / "settings.json"
            client_settings = userdata / "client-settings.json"
            desktop_settings = userdata / "desktop-settings.json"
            # T3 Code moves inline provider secrets to ~/.t3/userdata/secrets/ and leaves
            # a redacted placeholder in settings.json; merging must preserve both that
            # nested placeholder and runtime migration/onboarding markers.
            settings.write_text(json.dumps({
                "projectSettingsFolded": True,
                "providerDisplayNamesMigrated": True,
                "providerInstances": {
                    "codex": {"driver": "codex", "enabled": True},
                    "antigravity": {
                        "driver": "antigravity",
                        "config": {"authMethod": "oauth", "apiKey": "\u2022\u2022\u2022\u2022\u2022\u2022"},
                    },
                },
            }))
            client_settings.write_text(json.dumps({
                "onboardingCompletedAt": "2026-12-12T23:03:05.553Z",
                "confirmQuit": "hold",
                "favorites": ["local-favorite"],
            }))
            desktop_settings.write_text(json.dumps({
                "mainWindowBounds": {"x": 10, "y": 37, "width": 1462, "height": 934},
                "serverExposureMode": "network-accessible",
            }))
            common_settings = json.loads((ROOT / "dotfiles/common/t3/settings.json").read_text())
            common_client = json.loads((ROOT / "dotfiles/common/t3/client-settings.json").read_text())
            profile_settings = {
                profile: json.loads((ROOT / f"dotfiles/{profile}/t3/settings.json").read_text())
                for profile in PROFILES
            }
            # Both profiles merge over this host's platform layer; work on Linux is
            # not a real machine, but it still exercises the profile overlay on CI.
            for mise_env in PROFILES:
                with self.subTest(profile=mise_env):
                    result = subprocess.run(
                        [mise, "--env", mise_env, "dot", "apply", "--yes",
                         "~/.t3/userdata/settings.json", "~/.t3/userdata/client-settings.json"],
                        cwd=home,
                        env=environment | {"MISE_AGE_STRICT": "false"},
                        capture_output=True, text=True, timeout=30, check=False,
                    )
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertFalse(settings.is_symlink())
                    self.assertFalse(client_settings.is_symlink())
                    applied = json.loads(settings.read_text())
                    self.assertTrue(applied["projectSettingsFolded"])
                    self.assertTrue(applied["providerDisplayNamesMigrated"])
                    self.assertEqual(applied["addProjectBaseDirectory"], "~/Projects")
                    # Workflows run on the always-on Linux server, never on laptops.
                    self.assertIs(applied["workflowsEnabled"], HOST_OS == "linux")
                    self.assertEqual(
                        applied["providerInstances"]["codex"]["enabled"],
                        common_settings["providerInstances"]["codex"]["enabled"],
                    )
                    expected_antigravity = (
                        profile_settings[mise_env]["providerInstances"]["antigravity"]["config"]["authMethod"]
                    )
                    antigravity = applied["providerInstances"]["antigravity"]["config"]
                    self.assertEqual(antigravity["authMethod"], expected_antigravity)
                    self.assertEqual(antigravity["apiKey"], "\u2022\u2022\u2022\u2022\u2022\u2022")
                    # T3 Code blocks Gemini Enterprise (oauth-business) setup unless both
                    # gcpProject and gcpLocation are configured.
                    if antigravity["authMethod"] == "oauth-business":
                        self.assertTrue(antigravity.get("gcpProject"))
                        self.assertTrue(antigravity.get("gcpLocation"))
                    self.assertEqual(
                        applied["providerInstances"]["antigravity"]["environment"],
                        common_settings["providerInstances"]["antigravity"]["environment"],
                    )
                    if mise_env == "work":
                        self.assertEqual(
                            applied["providerInstances"]["antigravity-personal"]["config"]["authMethod"],
                            "oauth-personal",
                        )
                        llm_hub = applied["providerInstances"]["claudeAgent-llm-hub"]["config"]
                        self.assertEqual(llm_hub["binaryPath"], "ccl")
                        self.assertIn("ccl.settings.json", llm_hub["launchArgs"])
                    applied_client = json.loads(client_settings.read_text())
                    self.assertEqual(applied_client["onboardingCompletedAt"], "2026-12-12T23:03:05.553Z")
                    self.assertEqual(applied_client["favorites"], ["local-favorite"])
                    self.assertEqual(applied_client["confirmQuit"], common_client["confirmQuit"])
                    if HOST_OS == "linux":
                        self.assertNotIn(
                            "~/.t3/userdata/desktop-settings.json/macos",
                            self.profile_dotfiles(mise_env),
                        )
                    if HOST_OS == "linux" and mise_env == "personal":
                        workflows_dir = home / ".t3/workflows"
                        # T3 Code creates an empty ~/.t3/workflows directory on boot;
                        # symlink-each must link entries inside it without failing.
                        workflows_dir.mkdir(parents=True, exist_ok=True)
                        workflows_result = subprocess.run(
                            [mise, "--env", mise_env, "dot", "apply", "--yes", "~/.t3/workflows"],
                            cwd=home,
                            env=environment | {"MISE_AGE_STRICT": "false"},
                            capture_output=True, text=True, timeout=30, check=False,
                        )
                        self.assertEqual(workflows_result.returncode, 0, workflows_result.stderr)
                        self.assertTrue((workflows_dir / "agent-workflows.ts").is_symlink())
                        self.assertTrue((workflows_dir / "_lib/config.ts").is_file())
                    elif HOST_OS == "macos":
                        desktop_result = subprocess.run(
                            [mise, "--env", mise_env, "dot", "apply", "--yes", "~/.t3/userdata/desktop-settings.json"],
                            cwd=home,
                            env=environment | {"MISE_AGE_STRICT": "false"},
                            capture_output=True, text=True, timeout=30, check=False,
                        )
                        self.assertEqual(desktop_result.returncode, 0, desktop_result.stderr)
                        self.assertFalse(desktop_settings.is_symlink())
                        applied_desktop = json.loads(desktop_settings.read_text())
                        self.assertEqual(
                            applied_desktop["mainWindowBounds"],
                            {"x": 10, "y": 37, "width": 1462, "height": 934},
                        )
                        self.assertEqual(applied_desktop["serverExposureMode"], "local-only")
                        self.assertIs(applied_desktop["tailscaleServeEnabled"], True)
                    claude_prefs = applied_client["providerModelPreferences"]["claudeAgent"]
                    self.assertEqual(
                        claude_prefs["hiddenModels"],
                        common_client["providerModelPreferences"]["claudeAgent"]["hiddenModels"],
                    )
                    if mise_env == "work":
                        self.assertTrue(claude_prefs["modelOrder"][0].startswith("copilot/"))
                        self.assertIn(
                            "claude-fable-5-2",
                            applied_client["providerModelPreferences"]["claudeAgent-llm-hub"]["hiddenModels"],
                        )
                    else:
                        self.assertTrue(claude_prefs["modelOrder"][0].startswith("claude-"))

    def test_configure_tailscale_operator_uses_sudo_only_when_needed(self) -> None:
        script = self.base["tasks"]["configure:tailscale-operator"]["run"]
        jq_bin = shutil.which("jq")
        self.assertIsNotNone(jq_bin)
        cases = [
            ("already-set", "Running", '"testuser"', True, False),
            ("not-running", "NeedsLogin", "null", True, False),
            ("missing-operator-with-sudo", "Running", "null", True, True),
            ("missing-operator-noninteractive", "Running", "null", False, False),
        ]
        for label, backend_state, operator_json, sudo_noninteractive, expect_set in cases:
            with self.subTest(case=label), tempfile.TemporaryDirectory() as directory:
                stage = Path(directory)
                fake_bin = stage / "bin"
                fake_bin.mkdir()
                sudo_log = stage / "sudo.log"
                (fake_bin / "uname").write_text("#!/bin/sh\necho Darwin\n")
                (fake_bin / "uname").chmod(0o755)
                (fake_bin / "jq").symlink_to(jq_bin)
                tailscale = fake_bin / "tailscale"
                tailscale.write_text(
                    "#!/bin/sh\n"
                    'case "$1" in\n'
                    f'  status) printf \'{{"BackendState":"{backend_state}"}}\\n\' ;;\n'
                    f'  debug) printf \'{{"OperatorUser":{operator_json}}}\\n\' ;;\n'
                    '  *) exit 1 ;;\n'
                    "esac\n"
                )
                tailscale.chmod(0o755)
                sudo = fake_bin / "sudo"
                sudo.write_text(
                    "#!/bin/sh\n"
                    'if [ "$1" = "-n" ] && [ "$2" = "true" ]; then\n'
                    f'  exit {0 if sudo_noninteractive else 1}\n'
                    "fi\n"
                    f'printf "%s\\n" "$*" >> "{sudo_log}"\n'
                )
                sudo.chmod(0o755)
                result = subprocess.run(
                    ["/bin/sh", "-c", script],
                    env={
                        "PATH": f"{fake_bin}:/usr/bin:/bin",
                        "USER": "testuser",
                    },
                    stdin=subprocess.DEVNULL,
                    capture_output=True,
                    text=True,
                    timeout=15,
                    check=False,
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                recorded = sudo_log.read_text().splitlines() if sudo_log.exists() else []
                if expect_set:
                    self.assertEqual(recorded, [f"{tailscale} set --operator=testuser"])
                else:
                    self.assertEqual(recorded, [])
                    if label == "missing-operator-noninteractive":
                        self.assertIn("sudo tailscale set --operator=testuser", result.stderr)

    @unittest.skipUnless(HOST_OS == "macos", "only macOS machines link credentials")
    def test_workstation_profiles_require_age_keys(self) -> None:
        mise = shutil.which("mise")
        self.assertIsNotNone(mise)
        for profile in HOST_PROFILES:
            with self.workstation_home(profile) as (home, environment):
                for cwd in (home, ROOT):
                    with self.subTest(profile=profile, cwd=cwd):
                        result = subprocess.run(
                            [mise, "env", "--json"],
                            cwd=cwd,
                            env=environment,
                            capture_output=True,
                            text=True,
                            timeout=30,
                            check=False,
                        )
                        self.assertNotEqual(result.returncode, 0)
                        self.assertIn("Failed to decrypt", result.stderr)
                        self.assertIn("No age identities found", result.stderr)

    @unittest.skipUnless(HOST_OS == "macos", "only macOS machines link credentials")
    def test_workstation_credentials_decrypt_only_the_selected_profile(self) -> None:
        mise = shutil.which("mise")
        age = shutil.which("age")
        keygen = shutil.which("age-keygen")
        self.assertIsNotNone(mise)
        self.assertIsNotNone(age)
        self.assertIsNotNone(keygen)
        # Use disposable keys and public fixture values, never workstation identities.
        profile_overlays = {
            "personal": (
                "personal",
                ".config/mise/config.personal.toml",
                ".config/mise/config.work.toml",
                "work",
            ),
            "work": (
                "work",
                ".config/mise/config.work.toml",
                ".config/mise/config.personal.toml",
                "personal",
            ),
        }
        for profile, (scope, own_file, other_file, other_profile) in profile_overlays.items():
            with self.workstation_home(profile) as (home, environment):
                # Each macOS profile links only shared credentials and its own overlay.
                self.assertTrue((home / own_file).exists())
                self.assertFalse((home / other_file).exists())

                identity = home / ".config/mise/age.txt"
                # mise's Rust age 0.12 crate only reads classic X25519 identities;
                # age 1.4.0+ defaults age-keygen to post-quantum hybrid keys.
                subprocess.run(
                    [keygen, "-pq=false", "-o", str(identity)],
                    capture_output=True,
                    check=True,
                )
                recipient = subprocess.check_output(
                    [keygen, "-y", str(identity)], text=True,
                ).strip()
                wrong_identity = subprocess.run(
                    [mise, "env", "--json"], cwd=home, env=environment,
                    capture_output=True, text=True, timeout=30, check=False,
                )
                self.assertNotEqual(wrong_identity.returncode, 0)
                self.assertIn("Failed to decrypt", wrong_identity.stderr)
                self.assertNotIn("No age identities found", wrong_identity.stderr)

                expected = {}
                for layer, destination in (
                    ("shared", ".config/mise/conf.d/credentials.toml"),
                    (scope, own_file),
                ):
                    target = home / destination
                    original = target.read_text()
                    declarations = tomllib.loads(original)["env"]
                    # Paths are also valid fixture values for the work CA setting.
                    value = str(home / f"{layer}-fixture.pem")
                    Path(value).touch()
                    encrypted = subprocess.run(
                        [age, "-r", recipient],
                        input=value.encode(),
                        capture_output=True,
                        check=True,
                    ).stdout
                    ciphertext = base64.b64encode(encrypted).decode().rstrip("=")
                    expected[layer] = {}
                    for name, specification in declarations.items():
                        if isinstance(specification, dict) and "age" in specification:
                            original = original.replace(specification["age"], ciphertext)
                            expected[layer][name] = value
                    # Replace only this temporary home's symlink, never its source.
                    target.unlink()
                    target.write_text(original)

                for flags, include_own in (([], True), (["--env", other_profile], False)):
                    for cwd in (home, ROOT):
                        with self.subTest(profile=profile, flags=flags, cwd=cwd):
                            result = subprocess.run(
                                [mise, *flags, "env", "--json"], cwd=cwd, env=environment,
                                capture_output=True, text=True, timeout=30, check=False,
                            )
                            self.assertEqual(result.returncode, 0, result.stderr)
                            resolved = json.loads(result.stdout)
                            active = (
                                expected["shared"] | expected[scope]
                                if include_own
                                else expected["shared"]
                            )
                            self.assertTrue(active)
                            for name, value in active.items():
                                self.assertEqual(resolved.get(name), value, name)
                            if not include_own:
                                self.assertTrue(expected[scope].keys().isdisjoint(resolved))

    def test_dependency_configs_load_without_credentials_or_decryption_overrides(self) -> None:
        mise = shutil.which("mise")
        self.assertIsNotNone(mise, "mise must be available to validate profile loading")
        with tempfile.TemporaryDirectory() as home:
            environment = {
                "CI": "1",
                "HOME": home,
                "MISE_TRUSTED_CONFIG_PATHS": str(ROOT),
                "MISE_CEILING_PATHS": MISE_CEILING_PATHS,
                "MISE_YES": "1",
                "PATH": os.defpath,
            }
            for arguments in (
                ("config",),
                ("ls",),
                ("--env", "personal", "env", "--json"),
                ("--env", "work", "env", "--json"),
            ):
                with self.subTest(arguments=arguments):
                    result = subprocess.run(
                        [mise, *arguments],
                        cwd=ROOT,
                        env=environment,
                        capture_output=True,
                        text=True,
                        check=False,
                    )
                    self.assertEqual(
                        result.returncode,
                        0,
                        "Dependency config loading must not need workstation credentials:\n"
                        + result.stderr,
                    )

    @unittest.skipUnless(HOST_OS == "macos", "the work machine runs only on macOS")
    def test_certificate_variables_resolve_with_or_without_ssl_cert_file(self) -> None:
        certificate_variables = (
            "REQUESTS_CA_BUNDLE",
            "NODE_EXTRA_CA_CERTS",
            "AWS_CA_BUNDLE",
            "CURL_CA_BUNDLE",
            "HTTPLIB2_CA_CERTS",
        )
        mise = shutil.which("mise")
        self.assertIsNotNone(mise)
        with self.workstation_home("work") as (home, workstation_environment):
            certificate = home / "certificate.pem"
            certificate.touch()
            for ssl_cert_file in (None, str(certificate)):
                with self.subTest(ssl_cert_file=ssl_cert_file):
                    environment = workstation_environment | {"MISE_AGE_STRICT": "false"}
                    if ssl_cert_file:
                        environment["SSL_CERT_FILE"] = ssl_cert_file
                    result = subprocess.run(
                        [mise, "--env", "work", "env", "--json"],
                        cwd=ROOT,
                        env=environment,
                        capture_output=True,
                        text=True,
                        timeout=30,
                        check=False,
                    )
                    self.assertEqual(result.returncode, 0, result.stderr)
                    resolved = json.loads(result.stdout)
                    for variable in certificate_variables:
                        if ssl_cert_file:
                            self.assertEqual(resolved.get(variable), ssl_cert_file)
                        else:
                            self.assertIn(resolved.get(variable), (None, ""))

    def test_yarn_lock_covers_every_supported_platform(self) -> None:
        yarn_tool = "aqua:yarnpkg/berry"
        yarn_version = tool_version(self.base["tools"][yarn_tool])
        yarn_lock = next(
            entry
            for entry in load_toml("mise.lock")["tools"][yarn_tool]
            if entry["version"] == yarn_version
        )
        for platform in ("linux-arm64", "linux-x64", "macos-arm64", "macos-x64"):
            with self.subTest(platform=platform):
                self.assertTrue(yarn_lock[f"platforms.{platform}"]["url"])

    def test_shared_skill_catalogs_and_locks_are_synchronized(self) -> None:
        profile_roots = [
            ROOT / "dotfiles" / profile / "agents" for profile in ("personal", "work")
        ]
        locks = [
            json.loads((profile_root / ".skill-lock.json").read_text())
            for profile_root in profile_roots
        ]
        shared_skills = locks[0]["skills"].keys() & locks[1]["skills"].keys()
        for skill in shared_skills:
            entries = [lock["skills"][skill] for lock in locks]
            if entries[0]["source"] != entries[1]["source"]:
                continue
            skill_files = [
                profile_root / "skills" / skill / "SKILL.md"
                for profile_root in profile_roots
            ]
            with self.subTest(skill=skill):
                self.assertTrue(all(path.is_file() for path in skill_files))
                self.assertEqual(len({path.read_bytes() for path in skill_files}), 1)
                self.assertEqual(
                    len({entry["skillFolderHash"] for entry in entries}), 1
                )

    def test_shared_local_skills_resolve_through_each_profile_catalog(self) -> None:
        shared = ROOT / "dotfiles/common/agents/skills"
        skill_files = list(shared.glob("*/SKILL.md"))
        if not skill_files:
            self.skipTest("No shared local skills")
        for profile, config in (("personal", self.personal), ("work", self.work)):
            with self.subTest(profile=profile), tempfile.TemporaryDirectory() as home:
                # Exercise the workstation layout without changing the real HOME.
                agents = Path(home) / ".agents"
                agents.symlink_to(
                    ROOT / config["dotfiles"]["~/.agents"],
                    target_is_directory=True,
                )
                for source in skill_files:
                    with self.subTest(skill=source.parent.name):
                        exposed = agents / "skills" / source.parent.name / source.name
                        self.assertTrue(exposed.is_file(), f"Unreachable skill: {exposed}")
                        self.assertTrue(
                            exposed.samefile(source),
                            f"{profile}: edit one shared source, not a profile copy",
                        )

    def test_bootstrap_loads_global_github_credentials_without_fish(self) -> None:
        mise = shutil.which("mise")
        self.assertIsNotNone(mise)
        config = ROOT / self.base["dotfiles"]["~/.config/mise/config.toml"]
        for mode in ("linked", "explicit"):
            with self.subTest(mode=mode):  # noqa: SIM117
                with tempfile.TemporaryDirectory() as home:
                    environment = {
                        "HOME": home,
                        "PATH": os.defpath,
                        "MISE_ENV": "work",
                        "MISE_TRUSTED_CONFIG_PATHS": str(ROOT),
                    }
                    if mode == "linked":
                        target = Path(home) / ".config/mise/config.toml"
                        target.parent.mkdir(parents=True)
                        target.symlink_to(config)
                    else:
                        environment["MISE_GLOBAL_CONFIG_FILE"] = str(config)
                    # Read the setting at bootstrap scope; never apply bootstrap
                    # or execute gh against the user's credentials.
                    result = subprocess.run(
                        [mise, "settings", "get", "github.credential_command"],
                        cwd=ROOT,
                        env=environment,
                        capture_output=True,
                        text=True,
                        timeout=10,
                        check=False,
                    )
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(
                        result.stdout.strip(),
                        load_toml(str(config))["settings"]["github"][
                            "credential_command"
                        ],
                    )

    def test_workstation_profiles_select_locked_tools_and_allow_project_overrides(self) -> None:
        mise = shutil.which("mise")
        self.assertIsNotNone(mise)
        for profile in HOST_PROFILES:
            with self.workstation_home(profile) as (home, environment):
                project = home / "other-project"
                project.mkdir()
                # Selection needs no secrets; strict decryption is tested separately.
                if HOST_OS == "macos":
                    environment["MISE_AGE_STRICT"] = "false"
                for cwd in (home, ROOT, project):
                    with self.subTest(profile=profile, cwd=cwd):
                        expected = self.profile_tools(profile)
                        if cwd == project:
                            (project / "mise.toml").write_text(
                                '[tools]\n"aqua:starship/starship" = "1.0.0"\n'
                            )
                            (project / "mise.lock").write_text(
                                '[[tools."aqua:starship/starship"]]\n'
                                'version = "1.0.0"\n'
                                'backend = "aqua:starship/starship"\n'
                            )
                            expected = expected | {"aqua:starship/starship": "1.0.0"}
                        result = subprocess.run(
                            [mise, "ls", "--current", "--json"],
                            cwd=cwd,
                            env=environment,
                            capture_output=True,
                            text=True,
                            timeout=30,
                            check=False,
                        )
                        self.assertEqual(result.returncode, 0, result.stderr)
                        self.assertNotIn("Failed to resolve", result.stderr)
                        selected = {
                            tool: [record["requested_version"] for record in records]
                            for tool, records in json.loads(result.stdout).items()
                        }
                        self.assertEqual(selected, host_tool_versions(expected))

    def test_workstation_profile_can_be_overridden_explicitly(self) -> None:
        mise = shutil.which("mise")
        self.assertIsNotNone(mise)
        for profile, other in (
            (profile, other) for profile in HOST_PROFILES for other in PROFILES if other != profile
        ):
            with self.workstation_home(profile) as (home, environment):
                if HOST_OS == "macos":
                    environment["MISE_AGE_STRICT"] = "false"
                result = subprocess.run(
                    [mise, "--env", other, "ls", "--current", "--json"],
                    cwd=home, env=environment, capture_output=True, text=True,
                    timeout=30, check=False,
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertNotIn("Failed to resolve", result.stderr)
                selected = {
                    tool: [record["requested_version"] for record in records]
                    for tool, records in json.loads(result.stdout).items()
                }
                self.assertEqual(
                    selected,
                    host_tool_versions(self.profile_tools(other)),
                )

    def test_workstation_global_settings_work_without_shell_exports(self) -> None:
        mise = shutil.which("mise")
        self.assertIsNotNone(mise)
        credential_command = load_toml(
            str(ROOT / self.base["dotfiles"]["~/.config/mise/config.toml"])
        )["settings"]["github"]["credential_command"]
        for profile in HOST_PROFILES:
            with self.workstation_home(profile) as (home, environment):
                for cwd in (home, ROOT):
                    for setting, expected in (
                        ("self_update.auto", "true"),
                        ("age.strict", "true"),
                        ("github.credential_command", credential_command),
                    ):
                        with self.subTest(profile=profile, cwd=cwd, setting=setting):
                            result = subprocess.run(
                                [mise, "settings", "get", setting],
                                cwd=cwd,
                                env=environment,
                                capture_output=True,
                                text=True,
                                timeout=10,
                                check=False,
                            )
                            self.assertEqual(result.returncode, 0, result.stderr)
                            self.assertEqual(result.stdout.strip(), expected)

    def test_workstation_global_tasks_run_in_the_checkout_with_selected_profile(self) -> None:
        mise = shutil.which("mise")
        self.assertIsNotNone(mise)
        for profile in HOST_PROFILES:
            with self.workstation_home(profile) as (home, environment):
                # Exercise native task loading with a harmless task beside the real
                # config, without editing the checkout or executing a setup task.
                fragment = home / ".config/mise/conf.d/task-probe"
                fragment.mkdir(parents=True)
                (fragment / "mise.toml").write_text(
                    '[task_config]\ndir = "' + str(ROOT) + '"\n'
                    '[tasks.profile-probe]\n'
                    'run = \'printf "%s\\n%s\\n" "$PWD" "$MISE_ENV"\'\n'
                )
                if HOST_OS == "macos":
                    environment["MISE_AGE_STRICT"] = "false"
                # Metadata validates the real tasks' directory; executing the probe
                # additionally checks native profile propagation to child processes,
                # which is how `mise run upgrade` works without --env. The auto_env
                # platform environment must not appear in it.
                for cwd in (home, ROOT):
                    with self.subTest(profile=profile, cwd=cwd):
                        result = subprocess.run(
                            [mise, "tasks", "info", "validate:repository", "--json"],
                            cwd=cwd, env=environment, capture_output=True, text=True,
                            timeout=20, check=False,
                        )
                        self.assertEqual(result.returncode, 0, result.stderr)
                        task = json.loads(result.stdout)
                        self.assertEqual(Path(task["dir"]).resolve(), ROOT)
                result = subprocess.run(
                    [mise, "run", "profile-probe"],
                    cwd=home, env=environment, capture_output=True, text=True,
                    timeout=20, check=False,
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout.splitlines(), [str(ROOT), profile])

    def test_work_gcloud_archives_are_verified_on_each_supported_platform(self) -> None:
        # MSF's Google Cloud CLI needs a Python runtime and verified downloads.
        tool = "http:gcloud"
        self.assertIn("python", self.work["tools"][tool]["depends"])
        entry, = load_toml("mise.work.lock")["tools"][tool]
        self.assertEqual(entry["version"], tool_version(self.work["tools"][tool]))
        for platform in ("linux-x64", "linux-arm64", "macos-x64", "macos-arm64"):
            with self.subTest(platform=platform):
                artifact = entry[f"platforms.{platform}"]
                url = urlsplit(artifact["url"])
                self.assertEqual(url.scheme, "https")
                self.assertEqual(url.hostname, "storage.googleapis.com")
                self.assertRegex(artifact["checksum"], r"^sha256:[0-9a-f]{64}$")

    def test_mas_is_installed_before_the_main_package_pass(self) -> None:
        packages = self.macos["bootstrap"]["packages"]
        pre_packages = self.base["bootstrap"]["hooks"]["pre-packages"]
        self.assertIn("brew:mas", packages)
        self.assertRegex(
            pre_packages,
            r"(?m)^\s*mise\s+bootstrap\s+packages\s+apply\s+brew:mas\s+--yes\s*$",
        )

    def test_aerospace_launch_agent_matches_each_profile_cask_appdir(self) -> None:
        shared_agent = self.macos["bootstrap"]["macos"]["launchd"]["agents"]["aerospace"]
        work_agent = self.work["bootstrap"]["macos"]["launchd"]["agents"]["aerospace"]
        personal_agents = (
            self.personal.get("bootstrap", {})
            .get("macos", {})
            .get("launchd", {})
            .get("agents", {})
        )

        for profile, agent in (
            (self.personal, personal_agents.get("aerospace", shared_agent)),
            (self.work, work_agent),
        ):
            environment = self.base["env"] | profile.get("env", {})
            appdir = environment.get("MISE_BREW_CASK_OPT_APPDIR", "/Applications")
            appdir = appdir.replace("{{ env.HOME }}", "~")
            self.assertEqual(
                Path(agent["program"]),
                Path(appdir) / "AeroSpace.app/Contents/MacOS/AeroSpace",
            )
        self.assertEqual(
            {key: value for key, value in work_agent.items() if key != "program"},
            {key: value for key, value in shared_agent.items() if key != "program"},
            "profile overrides replace the entire agent; retain its startup settings",
        )

    def test_mise_supports_aerospace_third_party_cask_installation(self) -> None:
        self.assertGreaterEqual(
            tuple(map(int, self.base["min_version"].split("."))),
            (2026, 9, 12),
            "AeroSpace requires staged_path support for third-party casks",
        )

    def test_t3_deploy_is_personal_linux_only_and_touches_workflow_symlink(self) -> None:
        self.assertNotIn("t3:deploy", self.base.get("tasks", {}) | self.work.get("tasks", {}))
        script = self.personal["tasks"]["t3:deploy"]["run"]
        git_env = {
            "GIT_AUTHOR_NAME": "Test",
            "GIT_AUTHOR_EMAIL": "test@example.com",
            "GIT_COMMITTER_NAME": "Test",
            "GIT_COMMITTER_EMAIL": "test@example.com",
        }
        with tempfile.TemporaryDirectory() as directory:
            stage = Path(directory)
            fake_bin = stage / "bin"
            fake_bin.mkdir()
            (fake_bin / "uname").write_text('#!/bin/sh\nprintf "%s\\n" "$FAKE_UNAME"\n')
            (fake_bin / "t3").write_text("#!/bin/sh\nexit 0\n")
            # The host's own T3 server and tool versions must not reach the task.
            (fake_bin / "pgrep").write_text('#!/bin/sh\n[ -n "$FAKE_SERVER_PID" ] && echo "$FAKE_SERVER_PID"\n')
            (fake_bin / "mise").write_text('#!/bin/sh\nprintf "%s\\n" "$FAKE_MISE_LS"\n')
            for tool in ("uname", "t3", "pgrep", "mise"):
                (fake_bin / tool).chmod(0o755)

            origin = stage / "origin.git"
            seed = stage / "seed"
            home = stage / "home"
            live = home / ".local/share/dotfiles-repo"
            subprocess.run(["git", "init", "--bare", "-b", "main", str(origin)], check=True, capture_output=True)
            subprocess.run(["git", "clone", str(origin), str(seed)], check=True, capture_output=True)

            workflows_rel = Path("dotfiles/personal/t3/workflows")
            (seed / workflows_rel / "_lib").mkdir(parents=True)
            (seed / workflows_rel / "agent-workflows.ts").write_text("export {};\n")
            (seed / workflows_rel / "_lib/helper.ts").write_text("export const v = 1;\n")
            subprocess.run(["git", "-C", str(seed), "add", "."], check=True)
            subprocess.run(["git", "-C", str(seed), "commit", "-m", "initial"], env=os.environ | git_env, check=True, capture_output=True)
            subprocess.run(["git", "-C", str(seed), "push", "-u", "origin", "main"], check=True, capture_output=True)
            initial_sha = subprocess.run(["git", "-C", str(seed), "rev-parse", "HEAD"], check=True, capture_output=True, text=True).stdout.strip()

            live.parent.mkdir(parents=True)
            subprocess.run(["git", "clone", str(origin), str(live)], check=True, capture_output=True)
            target = live / workflows_rel / "agent-workflows.ts"
            link = home / ".t3/workflows/agent-workflows.ts"
            link.parent.mkdir(parents=True)
            link.symlink_to(target)

            (seed / workflows_rel / "_lib/helper.ts").write_text("export const v = 2;\n")
            subprocess.run(["git", "-C", str(seed), "commit", "-am", "lib-only"], env=os.environ | git_env, check=True, capture_output=True)
            subprocess.run(["git", "-C", str(seed), "push", "origin", "main"], check=True, capture_output=True)
            updated_sha = subprocess.run(["git", "-C", str(seed), "rev-parse", "HEAD"], check=True, capture_output=True, text=True).stdout.strip()

            def reset_times() -> None:
                os.utime(target, (2000, 2000))
                os.utime(link, (1000, 1000), follow_symlinks=False)

            def run_deploy(system: str, **fakes: str) -> subprocess.CompletedProcess[str]:
                return subprocess.run(
                    ["/bin/sh", "-c", script],
                    env={
                        "HOME": str(home),
                        "PATH": f"{fake_bin}:{os.environ['PATH']}",
                        "FAKE_UNAME": system,
                        **fakes,
                    },
                    capture_output=True,
                    text=True,
                    timeout=15,
                    check=False,
                )

            def live_head() -> str:
                return subprocess.run(["git", "-C", str(live), "rev-parse", "HEAD"], check=True, capture_output=True, text=True).stdout.strip()

            reset_times()
            darwin = run_deploy("Darwin")
            self.assertEqual(darwin.returncode, 64)
            self.assertEqual(live_head(), initial_sha)
            self.assertEqual(int(link.lstat().st_mtime), 1000)

            subprocess.run(["git", "-C", str(live), "checkout", "-b", "other"], check=True, capture_output=True)
            reset_times()
            wrong_branch = run_deploy("Linux")
            self.assertNotEqual(wrong_branch.returncode, 0)
            self.assertEqual(live_head(), initial_sha)
            self.assertEqual(int(link.lstat().st_mtime), 1000)
            subprocess.run(["git", "-C", str(live), "checkout", "main"], check=True, capture_output=True)

            reset_times()
            ok = run_deploy("Linux")
            self.assertEqual(ok.returncode, 0, ok.stderr)
            self.assertEqual(live_head(), updated_sha)
            self.assertGreater(int(link.lstat().st_mtime), 1000)
            self.assertEqual(int(target.stat().st_mtime), 2000)

            # A server PATH naming a replaced version is reported; reading it needs Linux /proc.
            if sys.platform == "linux":
                installs = home / ".local/share/mise/installs"
                current = installs / "node/26.15.1"
                selected = json.dumps({
                    "bun": [{"install_path": str(installs / "bun/1.5.0")}],
                    "node": [{"install_path": str(current)}],
                })
                server = subprocess.Popen(
                    ["sleep", "60"],
                    env={"PATH": f"{current}/bin:{installs}/bun/1.4.5/bin:/usr/bin:/bin"},
                )
                try:
                    stale = run_deploy("Linux", FAKE_SERVER_PID=str(server.pid), FAKE_MISE_LS=selected)
                finally:
                    server.kill()
                    server.wait()
                self.assertEqual(stale.returncode, 0, stale.stderr)
                self.assertIn("restart the server", stale.stderr)
                self.assertIn(str(installs / "bun/1.4.5"), stale.stderr)
                self.assertNotIn(str(current), stale.stderr)

            (live / workflows_rel / "_lib/helper.ts").write_text("export const v = 3;\n")
            subprocess.run(["git", "-C", str(live), "commit", "-am", "local-ahead"], env=os.environ | git_env, check=True, capture_output=True)
            reset_times()
            ahead = run_deploy("Linux")
            self.assertNotEqual(ahead.returncode, 0)
            self.assertEqual(int(link.lstat().st_mtime), 1000)


if __name__ == "__main__":
    unittest.main()
