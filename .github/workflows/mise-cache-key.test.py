import contextlib
import glob
import importlib.util
import io
import itertools
import json
import os
import re
import runpy
import shlex
import shutil
import subprocess
import sys
import tarfile
import tempfile
import tomllib
import unittest
from argparse import Namespace
from pathlib import Path
from types import ModuleType
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[2]
HELPER = Path(__file__).with_name("mise-cache-key.py")


def load_helper() -> ModuleType:
    spec = importlib.util.spec_from_file_location("mise_cache_key", HELPER)
    if spec is None or spec.loader is None:
        raise RuntimeError("could not load mise-cache-key.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def write_fixture(root: Path) -> None:
    (root / "mise.toml").write_text(
        """min_version = "2026.8.6"
[settings]
experimental = true
lockfile = true
age.strict = false
[tool_config]
locked = true
[env]
EDITOR = "nvim"
[tools]
node = "24.0.0"
rust = { version = "1.90.0", components = ["rustfmt"] }
[tasks.validate]
description = "First wording"
run = "true"
"""
    )
    (root / "mise.lock").write_text(
        """[[tools.node]]
version = "24.0.0"
backend = "core:node"
"platforms.linux-x64" = { url = "https://example.test/node-linux" }
"platforms.macos-arm64" = { url = "https://example.test/node-macos" }
[[tools.rust]]
version = "1.90.0"
backend = "core:rust"
"platforms.linux-x64" = { url = "https://example.test/rust-linux" }
"platforms.macos-arm64" = { url = "https://example.test/rust-macos" }
"""
    )


class MiseCacheKeyTests(unittest.TestCase):
    def setUp(self) -> None:
        self.helper = load_helper()
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        write_fixture(self.root)

    def tearDown(self) -> None:
        self.temporary.cleanup()

    def keys(
        self,
        *,
        os_name: str = "Linux",
        architecture: str = "X64",
        image: str = "ubuntu24",
        mise_version: str = "2026.9.1",
    ) -> dict[str, str]:
        return self.helper.build_keys(
            self.root, os_name, architecture, image, mise_version
        )

    def test_cli_keys_follow_the_installed_version_not_the_compatibility_floor(
        self,
    ) -> None:
        binaries = self.root / "bin"
        binaries.mkdir()
        mise = binaries / "mise"
        mise.write_text(
            '#!/bin/sh\nif [ "$*" = --version ]; then\n'
            'printf "%s\\n" "$TEST_MISE_VERSION"\nelse\n'
            f'exec "{shutil.which("mise")}" "$@"\nfi\n'
        )
        mise.chmod(0o755)

        def keys(version: str) -> dict[str, str]:
            output = subprocess.check_output(
                [
                    sys.executable, str(HELPER), "--root", str(self.root),
                    "--os", "Linux", "--arch", "X64", "--image", "ubuntu24",
                ],
                env={
                    "PATH": f"{binaries}:{os.defpath}",
                    "TEST_MISE_VERSION": version,
                },
                text=True,
            )
            return dict(line.split("=", 1) for line in output.splitlines())

        before = keys("2026.9.1 linux-x64 (2026-09-01)")
        self.assertEqual(before, self.keys(mise_version="2026.9.1"))
        path = self.root / "mise.toml"
        path.write_text(path.read_text().replace("2026.8.6", "2026.8.7"))
        self.assertEqual(keys("2026.9.1"), before)
        after = keys("2026.9.2 linux-x64 (2026-09-02)")
        self.assertNotEqual(after["primary-key"], before["primary-key"])
        # Otherwise every CLI update rebuilds all tools, some of them from source.
        self.assertTrue(before["primary-key"].startswith(after["restore-key"]))

    def test_invalid_or_failed_cli_version_cannot_produce_a_cache_key(self) -> None:
        for output in ("", "unknown", "2026.9.1-beta linux-x64"):
            with (
                self.subTest(output=output),
                self.assertRaisesRegex(ValueError, "invalid version"),
            ):
                self.helper.installed_mise_version(
                    run_command=lambda command, _out=output, **_: subprocess.CompletedProcess(
                        command, 0, stdout=_out, stderr=""
                    )
                )

        def fail_version(command, **_kwargs):
            raise subprocess.CalledProcessError(1, command)

        with self.assertRaises(subprocess.CalledProcessError):
            self.helper.installed_mise_version(run_command=fail_version)

    def test_unchanged_inputs_are_stable(self) -> None:
        self.assertEqual(self.keys(), self.keys())

    def test_environment_and_task_description_do_not_change_keys(self) -> None:
        before = self.keys()
        config = (self.root / "mise.toml").read_text()
        config = config.replace('EDITOR = "nvim"', 'EDITOR = "vim"')
        config = config.replace("First wording", "Different wording")
        (self.root / "mise.toml").write_text(config)
        self.assertEqual(self.keys(), before)

    def test_version_and_lock_change_primary_but_keep_compatible_fallback(self) -> None:
        before = self.keys()
        config = (
            (self.root / "mise.toml")
            .read_text()
            .replace('node = "24.0.0"', 'node = "24.1.0"')
        )
        lock = (
            (self.root / "mise.lock")
            .read_text()
            .replace('version = "24.0.0"', 'version = "24.1.0"', 1)
        )
        (self.root / "mise.toml").write_text(config)
        (self.root / "mise.lock").write_text(lock)
        after = self.keys()
        self.assertNotEqual(after["primary-key"], before["primary-key"])
        self.assertEqual(after["restore-key"], before["restore-key"])

    def test_native_version_spelling_does_not_change_keys_or_reconciliation(self) -> None:
        # Exercise the real resolver: these backends accept upstream v-prefixed
        # requests but store numeric versions in mise.lock. Start with no tools
        # installed, as CI computes the key before restoring its tool cache.
        home = self.root / "empty-home"
        home.mkdir()
        environment = patch.dict(os.environ, {"HOME": str(home)})
        environment.start()
        self.addCleanup(environment.stop)
        config = self.root / "mise.toml"
        lock = self.root / "mise.lock"
        config.write_text(
            '[settings]\nlockfile = true\n[tools]\n'
            '"go:golang.org/x/tools/gopls" = "0.23.0"\n'
            '"github:grafana/mcp-grafana" = "2.0.2"\n'
            '"github:docker/docker-language-server" = "0.20.1"\n'
            '[tasks.check.tools]\nnode = "24.22.0"\n'
        )
        lock.write_text(
            '[[tools."go:golang.org/x/tools/gopls"]]\n'
            'version = "0.23.0"\nbackend = "go:golang.org/x/tools/gopls"\n'
            '[[tools."github:grafana/mcp-grafana"]]\n'
            'version = "2.0.2"\nbackend = "github:grafana/mcp-grafana"\n'
            '"platforms.linux-x64" = { url = "https://example.test/grafana", '
            'checksum = "sha256:original", provenance = "github-attestations" }\n'
            '[[tools."github:docker/docker-language-server"]]\n'
            'version = "0.20.1"\nbackend = "github:docker/docker-language-server"\n'
            '[[tools.node]]\nversion = "24.22.0"\nbackend = "core:node"\n'
        )
        platforms = (("Linux", "X64", "ubuntu26"), ("macOS", "ARM64", "macos26"))
        before = {
            os_name: (
                self.keys(os_name=os_name, architecture=arch, image=image),
                self.helper.snapshot(self.root, os_name, arch),
            )
            for os_name, arch, image in platforms
        }
        original = config.read_text()
        config.write_text(re.sub(r'= "(?=\d)', '= "v', original))
        for os_name, arch, image in platforms:
            with self.subTest(platform=os_name):
                keys, old = before[os_name]
                self.assertEqual(
                    self.keys(os_name=os_name, architecture=arch, image=image), keys
                )
                current = self.helper.snapshot(self.root, os_name, arch)
                self.assertEqual(self.helper.reinstall_tools(old, current), [])
                self.assertIn("go:golang.org/x/tools/gopls@0.23.0", current["tools"])
                self.assertIn("node@24.22.0", current["tools"])

        # Prefix equivalence must not hide changes to trusted lock artifacts.
        for field, replacement in (
            ("https://example.test/grafana", "https://example.test/replaced"),
            ("sha256:original", "sha256:replacement"),
            (', provenance = "github-attestations"', ""),
        ):
            original_lock = lock.read_text()
            lock.write_text(original_lock.replace(field, replacement))
            with self.subTest(artifact=field):
                self.assertEqual(
                    self.helper.reinstall_tools(
                        before["Linux"][1],
                        self.helper.snapshot(self.root, "Linux", "X64"),
                    ),
                    ["github:grafana/mcp-grafana@2.0.2"],
                )
            lock.write_text(original_lock)
        self.assertEqual(list(home.glob(".local/share/mise/installs/*")), [])

    def test_python_update_reinstalls_only_pipx_tools_beside_it(self) -> None:
        config = self.root / "mise.toml"
        lock = self.root / "mise.lock"

        def snapshot(python: str) -> dict:
            config.write_text(
                f'[tools]\nnode = "24.0.0"\npython = "{python}"\n"pipx:yamllint" = "1.38.0"\n'
            )
            lock.write_text("".join(
                f'[[tools."{tool}"]]\nversion = "{version}"\nbackend = "{backend}"\n'
                for tool, version, backend in (
                    ("node", "24.0.0", "core:node"),
                    ("python", python, "core:python"),
                    ("pipx:yamllint", "1.38.0", "pipx:yamllint"),
                )
            ))
            return self.helper.snapshot(self.root, "Linux", "X64")

        before = snapshot("3.15.3")
        self.assertEqual(
            self.helper.reinstall_tools(before, snapshot("3.16.0")),
            ["pipx:yamllint@1.38.0", "python@3.16.0"],
        )

    def test_native_resolution_keeps_distinct_root_and_task_versions(self) -> None:
        config = self.root / "mise.toml"
        lock = self.root / "mise.lock"
        config.write_text(
            '[tools]\nnode = "v24.0.0"\n'
            '[tasks.check.tools]\nnode = ["v24.1.0", "v24.2.0"]\n'
        )
        lock.write_text(''.join(
            f'[[tools.node]]\nversion = "{version}"\nbackend = "core:node"\n'
            f'"platforms.linux-x64" = {{ url = "https://example.test/{version}" }}\n'
            for version in ("24.0.0", "24.1.0", "24.2.0")
        ))
        before = self.helper.snapshot(self.root, "Linux", "X64")
        self.assertEqual(set(before["tools"]), {"node@24.0.0", "node@24.1.0", "node@24.2.0"})
        lock.write_text(lock.read_text().replace("example.test/24.1.0", "mirror.test/24.1.0"))
        self.assertEqual(
            self.helper.reinstall_tools(before, self.helper.snapshot(self.root, "Linux", "X64")),
            ["node@24.1.0"],
        )

    def test_version_lists_agree_with_lock_validation_and_scope_cache_inputs(self) -> None:
        host, other = ("macos", "linux") if sys.platform == "darwin" else ("linux", "macos")
        check = runpy.run_path(str(ROOT / "mise.lock.py"))["check_lockfiles"]
        for profile in ("personal", "work"):
            (self.root / f"mise.{profile}.toml").write_text("[tools]\n")
            (self.root / f"mise.{profile}.lock").write_text("[tools]\n")

        def write_versions(active, inactive):
            (self.root / "mise.toml").write_text(
                '[settings]\nlockfile = true\n[tool_config]\nlocked = true\n[tools]\n'
                f'node = ["24.0.0", {{version = "{active}", os = ["{host}"]}}, '
                f'{{version = "{inactive}", os = "{other}"}}]\n'
            )
            entries = []
            for version, systems in (("24.0.0", (host, other)), (active, (host,)), (inactive, (other,))):
                entries.append(f'[[tools.node]]\nversion = "{version}"\nbackend = "core:node"\n')
                for os_name, arch in itertools.product(systems, ("x64", "arm64")):
                    entries.append(
                        f'"platforms.{os_name}-{arch}" = {{ url = "https://example.test/{version}", '
                        f'checksum = "sha256:{"a" * 64}" }}\n'
                    )
            (self.root / "mise.lock").write_text(''.join(entries))
            with contextlib.redirect_stdout(io.StringIO()):
                check(self.root)
            return self.keys(os_name=host)

        before = write_versions("24.1.0", "24.2.0")
        snapshot = self.helper.snapshot(self.root, host, "x64")
        self.assertEqual(set(snapshot["tools"]), {"node@24.0.0", "node@24.1.0"})
        self.assertEqual(write_versions("24.1.0", "24.3.0"), before)
        after = write_versions("24.4.0", "24.3.0")
        self.assertNotEqual(after["primary-key"], before["primary-key"])
        self.assertEqual(after["restore-key"], before["restore-key"])
        self.assertEqual(
            self.helper.reinstall_tools(snapshot, self.helper.snapshot(self.root, host, "x64")),
            ["node@24.4.0"],
        )

    def test_native_resolution_ignores_workstation_configs_and_overrides(self) -> None:
        before = self.keys()
        original = {
            name: (self.root / name).read_bytes() for name in ("mise.toml", "mise.lock")
        }
        foreign = self.root / "foreign.toml"
        foreign.write_text('[tools]\nnode = "99.0.0"\n')
        (self.root / "mise.work.toml").write_bytes(foreign.read_bytes())
        with patch.dict(os.environ, {
            "MISE_ENV": "work",
            "MISE_CONFIG_DIR": str(self.root),
            "MISE_CONFIG_FILE": str(foreign),
            "MISE_GLOBAL_CONFIG_FILE": str(foreign),
            "MISE_SYSTEM_CONFIG_FILE": str(foreign),
            "MISE_OVERRIDE_CONFIG_FILENAMES": str(foreign),
            "MISE_NODE_VERSION": "99.0.0",
            "MISE_LOCKED": "true",
        }):
            self.assertEqual(self.keys(), before)
        self.assertEqual(
            {name: (self.root / name).read_bytes() for name in original}, original
        )

    def test_native_literal_versions_are_not_stripped_by_the_helper(self) -> None:
        config = self.root / "mise.toml"
        lock = self.root / "mise.lock"
        config.write_text('[tools]\n"asdf:example" = "v1.2.3"\n')
        lock.write_text(
            '[[tools."asdf:example"]]\nversion = "1.2.3"\nbackend = "asdf:example"\n'
            '[[tools."asdf:example"]]\nversion = "v1.2.3"\nbackend = "asdf:example"\n'
        )
        # A plugin may distinguish literal v-prefixed versions. The adapter must
        # trust native identities verbatim, not apply its own semver rules.
        output = json.dumps({"asdf:example": [{
            "requested_version": "v1.2.3", "version": "v1.2.3",
        }]})
        result = subprocess.CompletedProcess([], 0, stdout=output, stderr="")
        snapshot = self.helper.snapshot(
            self.root, "Linux", "X64", run_command=lambda *_, **__: result
        )
        self.assertEqual(set(snapshot["tools"]), {"asdf:example@v1.2.3"})

    def test_genuinely_stale_lock_fails_closed_with_a_prefixed_request(self) -> None:
        config = self.root / "mise.toml"
        config.write_text(config.read_text().replace('node = "24.0.0"', 'node = "v24.1.0"'))
        with self.assertRaisesRegex(ValueError, "no matching mise.lock entry"):
            self.keys()

    def test_cache_key_rejects_matching_lock_with_invalid_backend(self) -> None:
        path = self.root / "mise.lock"
        original = path.read_text()
        for replacement in ('backend = "core:ruby"', 'backend = 42', ''):
            with self.subTest(replacement=replacement):
                path.write_text(original.replace('backend = "core:node"', replacement))
                with contextlib.redirect_stderr(io.StringIO()), self.assertRaisesRegex(
                    (TypeError, ValueError), r"mise\.lock: node@24\.0\.0:.*backend",
                ):
                    self.keys()

    def test_install_option_change_invalidates_fallback(self) -> None:
        before = self.keys()
        config = (
            (self.root / "mise.toml")
            .read_text()
            .replace('components = ["rustfmt"]', 'components = ["rustfmt", "clippy"]')
        )
        (self.root / "mise.toml").write_text(config)
        after = self.keys()
        self.assertNotEqual(after["primary-key"], before["primary-key"])
        self.assertNotEqual(after["restore-key"], before["restore-key"])

    def test_platform_and_runner_boundaries_do_not_share_fallbacks(self) -> None:
        baseline = self.keys()["restore-key"]
        alternatives = (
            self.keys(os_name="macOS", architecture="ARM64", image="macos26"),
            self.keys(architecture="ARM64"),
            self.keys(image="ubuntu26"),
        )
        for keys in alternatives:
            with self.subTest(key=keys["restore-key"]):
                self.assertNotEqual(keys["restore-key"], baseline)

    def test_only_the_current_platform_lock_data_affects_identity(self) -> None:
        linux_before = self.keys()
        macos_before = self.keys(os_name="macOS", architecture="ARM64", image="macos26")
        lock = (
            (self.root / "mise.lock")
            .read_text()
            .replace("node-macos", "node-macos-changed")
        )
        (self.root / "mise.lock").write_text(lock)
        self.assertEqual(self.keys(), linux_before)
        self.assertNotEqual(
            self.keys(os_name="macOS", architecture="ARM64", image="macos26")[
                "primary-key"
            ],
            macos_before["primary-key"],
        )

    def test_new_settings_and_dependencies_invalidate_fallback(self) -> None:
        before = self.keys()
        for old, new in (
            ("lockfile = true", "lockfile = true\nnew_install_setting = true"),
            (
                'components = ["rustfmt"]',
                'components = ["rustfmt"], depends = ["node"]',
            ),
        ):
            with self.subTest(new=new):
                write_fixture(self.root)
                path = self.root / "mise.toml"
                path.write_text(path.read_text().replace(old, new))
                self.assertNotEqual(self.keys()["restore-key"], before["restore-key"])

    def test_repository_tools_have_cacheable_inputs(self) -> None:
        # Exercise the real CI entry point. Mise resolves OS-scoped tools on
        # their native runner; fixture tests exercise cross-platform key boundaries.
        os_name, arch, image = (
            ("macOS", "ARM64", "macos26") if sys.platform == "darwin"
            else ("Linux", "X64", "ubuntu26")
        )
        keys = self.helper.build_keys(ROOT, os_name, arch, image, "2026.10.20")
        self.assertTrue(keys["primary-key"].startswith(keys["restore-key"]))

    def test_http_version_urls_are_cacheable_but_other_templates_are_not(self) -> None:
        config = self.root / "mise.toml"
        lock = self.root / "mise.lock"
        original = (
            '[tools."http:fixture"]\nversion = "1.0.0"\n'
            'url = "https://example.test/tool-{{version}}.tar.gz"\n'
            '[tools."http:fixture".platforms.linux-x64]\n'
            'url = "https://example.test/linux/tool-{{  version  }}.tar.gz"\n'
        )
        config.write_text(original)
        lock.write_text(
            '[[tools."http:fixture"]]\nversion = "1.0.0"\nbackend = "http:fixture"\n'
            '"platforms.linux-x64" = { url = "https://example.test/linux/tool-1.0.0.tar.gz" }\n'
        )
        before = self.keys()
        config.write_text(original.replace("example.test", "mirror.test"))
        self.assertNotEqual(self.keys()["restore-key"], before["restore-key"])
        for version, unsupported in (
            ("{{version}}", "{{ env.VERSION }}"),
            ("{{  version  }}", "{% if env.VERSION %}x{% endif %}"),
        ):
            with self.subTest(unsupported=unsupported):
                config.write_text(original.replace(version, unsupported))
                with self.assertRaisesRegex(ValueError, "policy review"):
                    self.keys()

    def test_templates_fail_closed(self) -> None:
        path = self.root / "mise.toml"
        original = path.read_text()
        for declaration in (
            'node = ["24.0.0", "{{ env.VERSION }}"]',
            '"{{ env.TOOL }}" = "24.0.0"',
        ):
            with self.subTest(declaration=declaration):
                path.write_text(original.replace('node = "24.0.0"', declaration))
                with self.assertRaisesRegex(ValueError, "policy review"):
                    self.keys()

    def test_task_tools_are_part_of_the_identity_and_policy(self) -> None:
        path = self.root / "mise.toml"
        path.write_text(
            path.read_text() + '\n[tasks.validate.tools]\nnode = "24.0.0"\n'
        )
        before = self.keys()
        path.write_text(
            path.read_text().replace(
                '[tasks.validate.tools]\nnode = "24.0.0"',
                '[tasks.validate.tools]\nnode = "24.1.0"',
            )
        )
        self.assertNotEqual(self.keys()["primary-key"], before["primary-key"])
        self.assertEqual(self.keys()["restore-key"], before["restore-key"])

    def test_os_scoped_tool_only_affects_caches_where_it_is_installed(self) -> None:
        linux = self.keys()
        on_macos = sys.platform == "darwin"
        macos = self.keys(os_name="macOS", architecture="ARM64") if on_macos else None
        config = self.root / "mise.toml"
        config.write_text(config.read_text().replace(
            "[tasks.validate]",
            '[tools."http:mac-only"]\n'
            'version = "1.0.0"\nos = ["macos"]\n'
            '[tools."http:mac-only".platforms.macos-arm64]\n'
            'url = "https://example.test/mac-only-{{ version }}.tar.gz"\n'
            '[tasks.validate]',
        ) + '\n[tasks.mac-check.tools]\nnode = { version = "24.1.0", os = ["macos"] }\n')
        lock = self.root / "mise.lock"
        lock.write_text(lock.read_text() + (
            '[[tools."http:mac-only"]]\nversion = "1.0.0"\nbackend = "http:mac-only"\n'
            '"platforms.macos-arm64" = { url = "https://example.test/mac-only-1.0.0.tar.gz" }\n'
        ))
        self.assertEqual(self.keys(), linux)
        scoped = {"http:mac-only@1.0.0", "node@24.1.0"}
        linux_tools = self.helper.snapshot(self.root, "Linux", "X64")["tools"]
        self.assertTrue(scoped.isdisjoint(linux_tools))
        if on_macos:
            self.assertNotEqual(self.keys(os_name="macOS", architecture="ARM64"), macos)
            macos_tools = self.helper.snapshot(self.root, "macOS", "ARM64")["tools"]
            self.assertTrue(scoped.issubset(macos_tools))
        # Cache validation only checks the records the runner would use.
        lock.write_text(lock.read_text().replace('backend = "http:mac-only"', 'backend = "http:other"'))
        self.assertEqual(self.keys(), linux)
        if on_macos:
            with self.assertRaisesRegex(ValueError, "http:mac-only@1.0.0: expected backend"):
                self.keys(os_name="macOS", architecture="ARM64")

    def test_reconcile_reuses_unchanged_tools_and_replaces_changed_artifacts(
        self,
    ) -> None:
        old = self.helper.snapshot(self.root, "Linux", "X64")
        self.assertEqual(self.helper.reinstall_tools(old, old), [])
        path = self.root / "mise.lock"
        path.write_text(path.read_text().replace("node-linux", "node-linux-replaced"))
        new = self.helper.snapshot(self.root, "Linux", "X64")
        self.assertEqual(self.helper.reinstall_tools(old, new), ["node@24.0.0"])
        self.assertEqual(
            self.helper.reinstall_tools({}, new), ["node@24.0.0", "rust@1.90.0"]
        )
        old["policy"] = "incompatible"
        self.assertEqual(
            self.helper.reinstall_tools(old, new), ["node@24.0.0", "rust@1.90.0"]
        )

    def test_installer_environment_invalidates_fallback(self) -> None:
        before = self.keys()
        path = self.root / "mise.toml"
        path.write_text(
            path.read_text().replace("[env]", '[env]\nCFLAGS = "-march=native"')
        )
        self.assertNotEqual(self.keys()["restore-key"], before["restore-key"])

    def test_reconcile_and_record_only_use_isolated_data(self) -> None:
        data = self.root / "cache-data"
        args = Namespace(
            root=self.root, os="Linux", arch="X64", data_dir=data, mode="reconcile"
        )
        real_run = subprocess.run
        install = Mock()

        def fake_run(command, **kwargs):
            if command[:2] == ["mise", "install"]:
                return install(command, **kwargs)
            return real_run(command, **kwargs)

        self.helper.reconcile_or_record(args, run_command=fake_run)
        install.assert_not_called()
        args.mode = "record"
        self.helper.reconcile_or_record(args, run_command=fake_run)
        (data / "installs").mkdir()
        args.mode = "reconcile"
        self.helper.reconcile_or_record(args, run_command=fake_run)
        install.assert_not_called()
        lock = self.root / "mise.lock"
        lock.write_text(lock.read_text().replace("node-linux", "replacement"))
        self.helper.reconcile_or_record(args, run_command=fake_run)
        install.assert_called_once_with(
            ["mise", "install", "--locked", "--force", "node@24.0.0"], check=True
        )
        install.reset_mock()
        args.mode = "record"
        self.helper.reconcile_or_record(args, run_command=fake_run)
        args.mode = "reconcile"
        self.helper.reconcile_or_record(args, run_command=fake_run)
        install.assert_not_called()


class NeovimCacheKeyTests(unittest.TestCase):
    def test_actual_namespace_inputs_and_print_mode_isolation(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            nvim = root / "dotfiles/common/nvim"
            (nvim / "tests").mkdir(parents=True)
            (nvim / "lua").mkdir()
            shutil.copy2(
                ROOT / "dotfiles/common/nvim/tests/validate.sh",
                nvim / "tests/validate.sh",
            )
            plugin_lock = nvim / "lazy-lock.json"
            parsers = nvim / "lua/treesitter-parsers.lua"
            plugin_lock.write_text("{}")
            parsers.write_text('return {"lua"}')
            binaries = root / "bin"
            binaries.mkdir()
            fake = binaries / "nvim"
            fake.write_text(
                '#!/bin/sh\n[ "$1" = --version ] || exit 99\nprintf "%s\\n" "$TEST_VERSION"\n'
            )
            fake.chmod(0o755)
            uname = binaries / "uname"
            uname.write_text(
                '#!/bin/sh\ncase "$1" in -s) echo "$TEST_OS";; -m) echo "$TEST_ARCH";; *) exit 99;; esac\n'
            )
            uname.chmod(0o755)
            environment = {
                **os.environ,
                "HOME": str(root / "home"),
                "PATH": f"{binaries}:{os.defpath}",
                "TEST_VERSION": "NVIM v0.12.5",
                "TEST_OS": "Linux",
                "TEST_ARCH": "x86_64",
                "NVIM_VALIDATE_CACHE_DIR": str(root / "cache"),
            }

            def namespace() -> str:
                return subprocess.check_output(
                    [
                        "bash",
                        str(nvim / "tests/validate.sh"),
                        "--print-cache-namespace",
                    ],
                    env=environment,
                    text=True,
                ).strip()

            baseline = namespace()
            self.assertRegex(baseline, r"^[a-f0-9]{64}$")
            self.assertEqual(namespace(), baseline)
            (root / "mise.toml").write_text(
                '[env]\nEDITOR = "vim"\n[tools]\nnode = "99.0.0"\n'
            )
            self.assertEqual(namespace(), baseline)
            for name, value in (
                ("TEST_VERSION", "NVIM v0.12.6"),
                ("TEST_OS", "Darwin"),
                ("TEST_ARCH", "arm64"),
            ):
                old = environment[name]
                environment[name] = value
                self.assertNotEqual(namespace(), baseline)
                environment[name] = old
            plugin_lock.write_text('{"changed": true}')
            self.assertNotEqual(namespace(), baseline)
            plugin_lock.write_text("{}")
            parsers.write_text('return {"lua", "python"}')
            self.assertNotEqual(namespace(), baseline)
            self.assertFalse((root / "home").exists())
            self.assertFalse((root / "cache").exists())


class WorkflowSecurityPolicyTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        # Bun's built-in YAML parser preserves GitHub's `on` key without adding
        # a Python dependency or falling back to YAML 1.1 boolean coercion.
        cls.workflows = {}
        for name in ("mise.yml", "repository-updates.yml"):
            result = subprocess.run(
                [
                    "bun",
                    "-e",
                    "console.log(JSON.stringify(Bun.YAML.parse(await Bun.stdin.text())))",
                ],
                input=(ROOT / ".github/workflows" / name).read_text(),
                capture_output=True,
                text=True,
                timeout=10,
                check=True,
            )
            cls.workflows[name] = json.loads(result.stdout)
        cls.workflow = cls.workflows["mise.yml"]
        cls.update_workflow = cls.workflows["repository-updates.yml"]

    def test_mise_commands_have_authenticated_github_access(self) -> None:
        for name, workflow in self.workflows.items():
            for job_name, job in workflow["jobs"].items():
                for step in job["steps"]:
                    if not re.search(
                        r"(?m)^\s*(?:mise\s|python3\s+mise\.lock\.py\b)|\$\(\s*mise\s",
                        step.get("run", ""),
                    ):
                        continue
                    environment = (
                        workflow.get("env", {})
                        | job.get("env", {})
                        | step.get("env", {})
                    )
                    with self.subTest(workflow=name, job=job_name, step=step.get("name")):
                        self.assertRegex(
                            environment.get("MISE_GITHUB_TOKEN", ""),
                            r"^\$\{\{\s*github\.token\s*\}\}$",
                            "mise-action's private token does not authenticate later commands",
                        )

    def test_untrusted_pull_requests_cannot_receive_privileged_credentials(
        self,
    ) -> None:
        for workflow in self.workflows.values():
            self.assertNotIn("pull_request_target", workflow["on"])
        for job in self.workflow["jobs"].values():
            permissions = job.get("permissions", self.workflow["permissions"])
            if permissions != "read-all":
                self.assertIsInstance(permissions, dict)
                self.assertLessEqual(set(permissions.values()), {"read", "none"})
            self.assertNotRegex(json.dumps(job), r"\$\{\{[^}]*\bsecrets(?:\.|\[)")

        self.assertLessEqual(
            set(self.update_workflow["on"]), {"schedule", "workflow_dispatch"}
        )
        publishing_steps = [
            (job, step)
            for job in self.update_workflow["jobs"].values()
            for step in job["steps"]
            if re.search(
                r"\b(?:git\s+push|gh\s+pr\s+(?:create|merge))\b", step.get("run", "")
            )
        ]
        self.assertTrue(publishing_steps)
        for job, step in publishing_steps:
            environment = (
                self.update_workflow.get("env", {})
                | job.get("env", {})
                | step.get("env", {})
            )
            self.assertRegex(
                environment.get("GH_TOKEN", ""),
                r"^\$\{\{\s*secrets\.[A-Za-z_][A-Za-z_0-9]*\s*\}\}$",
                "a trusted user token must publish updates so PR validation can run",
            )

    def test_refreshed_skill_catalogs_are_indexed_before_validation(self) -> None:
        # mise deploys these catalogs from Git's index (manifest = "git"), while validation
        # expects every skill on disk, so a refresh that adds or drops one must update it.
        catalogs = [
            tomllib.loads((ROOT / f"mise.{profile}.toml").read_text())["dotfiles"][
                "~/.claude/skills"
            ]["source"]
            for profile in ("personal", "work")
        ]
        steps = self.update_workflow["jobs"]["update"]["steps"]
        names = [step.get("name") for step in steps]
        validation = names.index("Validate repository updates")
        with tempfile.TemporaryDirectory() as directory:
            clone = Path(directory) / "clone"
            output = Path(directory) / "output"
            # A caller's Git variables or config must not redirect or filter the clone's index.
            environment = {
                key: value for key, value in os.environ.items() if not key.startswith("GIT_")
            } | {
                "GIT_CONFIG_GLOBAL": os.devnull,
                "GIT_CONFIG_NOSYSTEM": "1",
                "GITHUB_OUTPUT": str(output),
            }
            subprocess.run(
                ["git", "clone", "--quiet", "--shared", str(ROOT), str(clone)],
                env=environment,
                check=True,
                timeout=60,
            )

            def run(*command: str) -> str:
                return subprocess.run(
                    command,
                    cwd=clone,
                    env=environment,
                    capture_output=True,
                    text=True,
                    timeout=30,
                    check=True,
                ).stdout

            added = []
            for catalog in catalogs:
                shutil.rmtree(next((clone / catalog).glob("*/SKILL.md")).parent)
                skill = clone / catalog / "added-by-refresh/SKILL.md"
                skill.parent.mkdir()
                skill.write_text("---\nname: added-by-refresh\n---\n")
                added.append(skill.relative_to(clone).as_posix())

            for step in steps[:validation]:
                if re.search(r"(?m)^\s*git add\b", step.get("run", "")):
                    run("bash", "-eo", "pipefail", "-c", step["run"])
            for catalog in catalogs:
                with self.subTest(catalog=catalog):
                    self.assertEqual(
                        set(run("git", "ls-files", "-z", "--", catalog).split("\0")[:-1]),
                        {
                            path.relative_to(clone).as_posix()
                            for path in (clone / catalog).rglob("*")
                            if path.is_symlink() or path.is_file()
                        },
                    )

            # The later stage step must still commit the new skills and report a change.
            stage = next(step for step in steps if step.get("id") == "changes")
            run("bash", "-eo", "pipefail", "-c", stage["run"])
            staged = run("git", "diff", "--cached", "--name-only").splitlines()
            self.assertLessEqual(set(added), set(staged))
            self.assertEqual(output.read_text(), "changed=true\n")

    def test_update_jobs_leave_merging_to_the_review_workflow(self) -> None:
        # The T3 PR workflow reviews update PRs (skill catalogs need its risk assessment) and
        # merges them; a job that merged or enabled auto-merge itself would race past that review.
        self.assertTrue(self.update_workflow["jobs"])
        for job_name, job in self.update_workflow["jobs"].items():
            with self.subTest(job=job_name):
                for step in job["steps"]:
                    self.assertNotRegex(
                        step.get("run", ""),
                        r"\bgh\s+pr\s+merge\b",
                        "update jobs must leave merging to the T3 PR workflow",
                    )

    def test_tool_cache_round_trip_preserves_the_selected_cli(self) -> None:
        # Cache's glob resolver selects paths without implicit descendants, then
        # tar recursively archives each match. Excluding bin is insufficient if
        # the parent data directory is still one of those matches.
        for job_name, job in self.workflow["jobs"].items():
            steps = job["steps"]
            if not any(step.get("id") == "mise-cache" for step in steps):
                continue
            setup_index = next(
                i for i, step in enumerate(steps)
                if step.get("uses", "").startswith("jdx/mise-action@")
            )
            key_index = next(
                i for i, step in enumerate(steps) if step.get("id") == "mise-cache-key"
            )
            restore_index = next(
                i for i, step in enumerate(steps) if step.get("id") == "mise-cache"
            )
            save = next(
                step for step in steps if step.get("name") == "Save mise tool cache"
            )
            self.assertLess(setup_index, key_index)
            self.assertLess(key_index, restore_index)
            patterns = save["with"]["path"]
            self.assertEqual(patterns, steps[restore_index]["with"]["path"])

            with self.subTest(job=job_name), tempfile.TemporaryDirectory() as directory:
                home = Path(directory)
                data = home / ".local/share/mise"
                binary = data / "bin/mise"
                tool = data / "installs/node/24.0.0/bin/node"
                manifest = data / ".dotfiles-ci-cache-inputs.json"
                rust = data / "ci-rustup/toolchains/fixture/bin/rustc"
                proxy = home / ".cache/dotfiles-ci-cargo/bin/rustc"
                for path in (binary, tool, manifest, rust, proxy):
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_text("cached")

                paths: set[str] = set()
                for pattern in patterns.splitlines():
                    exclude = pattern.startswith("!")
                    expanded = pattern.lstrip("!").replace("~/", f"{home}/", 1)
                    matches = set(glob.glob(expanded, include_hidden=True))
                    if exclude:
                        paths.difference_update(matches)
                    else:
                        paths.update(matches)
                archive = io.BytesIO()
                with tarfile.open(fileobj=archive, mode="w") as tar:
                    for path in sorted(paths):
                        tar.add(path, arcname=str(Path(path).relative_to(home)))
                binary.write_text("selected CLI")
                for path in (tool, manifest, rust, proxy):
                    path.unlink()
                archive.seek(0)
                with tarfile.open(fileobj=archive) as tar:
                    tar.extractall(home, filter="data")
                self.assertEqual(binary.read_text(), "selected CLI")
                for path in (tool, manifest, rust, proxy):
                    self.assertEqual(path.read_text(), "cached")

    def test_macos_is_skipped_only_without_mac_specific_changes(self) -> None:
        # GitHub accepts skipped required jobs as passing, so a wrong skip lets an
        # unvalidated macOS change merge. ubuntu, the other required check, never skips.
        jobs = self.workflow["jobs"]
        self.assertFalse({"needs", "if"} & set(jobs["ubuntu"]))
        self.assertEqual(jobs["macos"]["needs"], "changes")
        # !cancelled(): a failed `changes` job must run macOS rather than skip it,
        # while a superseded run must not hold a scarce macOS runner.
        self.assertEqual(
            jobs["macos"]["if"],
            "${{ !cancelled() && needs.changes.outputs.macos != 'false' }}",
        )
        scope = next(s for s in jobs["changes"]["steps"] if s.get("id") == "scope")
        # Retargeting to main keeps earlier check results, so a pull request into
        # another branch must not skip.
        self.assertEqual(scope["if"], "github.base_ref == 'main'")

        # A listed path that has moved would silently stop triggering macOS.
        listed = re.search(r"macos_paths=\(\n(.*?)\n\)", scope["run"], re.DOTALL)
        for path in shlex.split(listed[1], comments=True):
            with self.subTest(path=path):
                self.assertTrue(
                    subprocess.check_output(
                        ("git", "ls-files", "--", path), cwd=ROOT, text=True, timeout=10
                    )
                )

        workflow = "dotfiles/personal/t3/workflows/_lib/github.ts"
        helper = "dotfiles/macos/helper.swift"
        for name, changes, skipped in (
            ("T3 workflow", {workflow: "new"}, True),
            ("shared tool update", {"mise.toml": "new", "mise.lock": "new"}, True),
            ("macOS file", {helper: "new"}, False),
            ("T3 workflow and macOS file", {workflow: "new", helper: "new"}, False),
            ("CI cache script", {".github/workflows/mise-cache-key.py": "new"}, False),
            # Reported as a rename, only the workflow path would show.
            ("macOS file moved", {helper: None, f"{workflow}.moved": "base\n" * 9}, False),
        ):
            with self.subTest(name), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                repo = root / "repo"
                output = root / "output"
                output.touch()
                environment = {
                    "PATH": os.environ["PATH"],
                    "HOME": directory,
                    "GIT_CONFIG_NOSYSTEM": "1",
                    "GITHUB_OUTPUT": str(output),
                    **{
                        f"GIT_{role}_{field}": value
                        for role in ("AUTHOR", "COMMITTER")
                        for field, value in (("NAME", "t"), ("EMAIL", "t@example.test"))
                    },
                }

                def run(*command: str) -> None:
                    subprocess.run(
                        command, cwd=repo, env=environment, check=True,
                        capture_output=True, timeout=10,
                    )

                repo.mkdir()
                run("git", "init", "-q", "-b", "main")
                for path in (workflow, helper):
                    (repo / path).parent.mkdir(parents=True, exist_ok=True)
                    (repo / path).write_text("base\n" * 9)
                run("git", "add", "-A")
                run("git", "commit", "-qm", "base")
                run("git", "switch", "-qc", "pr")
                for path, content in changes.items():
                    if content is None:
                        (repo / path).unlink()
                    else:
                        (repo / path).parent.mkdir(parents=True, exist_ok=True)
                        (repo / path).write_text(content)
                run("git", "add", "-A")
                run("git", "commit", "-qm", "pr")
                run("git", "switch", "-q", "main")
                run("git", "merge", "-q", "--no-ff", "-m", "merge", "pr")
                run("bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", scope["run"])
                self.assertEqual("macos=false" in output.read_text(), skipped)

    def test_cache_publication_happens_after_successful_validation(self) -> None:
        for job_name, job in self.workflow["jobs"].items():
            validation_indices = [
                index
                for index, step in enumerate(job["steps"])
                if re.search(r"(?m)^\s*mise\s+run\s+validate\s*$", step.get("run", ""))
            ]
            for index, step in enumerate(job["steps"]):
                if step.get("uses", "").startswith("actions/cache/save@"):
                    with self.subTest(job=job_name, cache=step.get("id", index)):
                        predecessors = [
                            validation
                            for validation in validation_indices
                            if validation < index
                        ]
                        self.assertTrue(predecessors)
                        for validation in predecessors:
                            validation_step = job["steps"][validation]
                            self.assertIn(
                                validation_step.get("if"),
                                (None, "success()", "${{ success() }}"),
                            )
                            self.assertFalse(
                                validation_step.get("continue-on-error", False)
                            )
                        self.assertIn("success()", step.get("if", "success()"))
                        self.assertNotRegex(
                            step.get("if", ""), r"\b(?:always|failure|cancelled)\s*\("
                        )


if __name__ == "__main__":
    unittest.main()
