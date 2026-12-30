import contextlib
import importlib.util
import io
import json
import os
import shutil
import subprocess
import tempfile
import tomllib
import unittest
from pathlib import Path
from types import ModuleType
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent
VALID_LOCK = b"[tools]\n"


def load_module() -> ModuleType:
    spec = importlib.util.spec_from_file_location(
        "mise_lock_tested", ROOT / "mise.lock.py"
    )
    if spec is None or spec.loader is None:
        raise RuntimeError("could not load mise.lock.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def write_minimal_repository(root: Path) -> None:
    (root / "mise.toml").write_text("[tool_config]\nlocked = true\n")
    for profile in ("personal", "work"):
        (root / f"mise.{profile}.toml").write_text("[tools]\n")
    for name in ("mise.lock", "mise.personal.lock", "mise.work.lock"):
        (root / name).write_bytes(VALID_LOCK)


def format_archive_entry(
    tool: str,
    version: str,
    platforms: tuple[str, ...],
    *,
    backend: str | None = None,
    url_prefix: str | None = None,
    checksum_char: str = "a",
    provenance: str | None = None,
) -> str:
    quoted = f'"{tool}"' if any(char in tool for char in ":@/.") else tool
    prefix = url_prefix or f"https://example.invalid/{tool}/{version}"
    lines = [
        f"[[tools.{quoted}]]",
        f'version = "{version}"',
        f'backend = "{backend or tool}"',
    ]
    for platform in platforms:
        lines.extend(
            [
                f'[tools.{quoted}."platforms.{platform}"]',
                f'url = "{prefix}-{platform}.tar.gz"',
                f'checksum = "sha256:{checksum_char * 64}"',
            ]
        )
        if provenance is not None:
            lines.append(f'provenance = "{provenance}"')
    return "\n".join(lines) + "\n"


def write_validation_repository(root: Path) -> None:
    write_minimal_repository(root)
    (root / "mise.toml").write_text(
        '[settings]\nlockfile = true\n[tool_config]\nlocked = true\n'
        '[tools]\npython = "3.15.2"\n'
        'rust = { version = "1.99.1", components = ["rustfmt", "clippy"] }\n'
    )
    # Archive dates can advance independently of the requested Python version.
    archive = '\n'.join(
        f'[tools.python."platforms.{platform}"]\n'
        f'url = "https://example.invalid/20261026/python-{platform}.tar.gz"\n'
        f'checksum = "sha256:{"a" * 64}"\n'
        'provenance = "github-attestations"\n'
        for platform in ("linux-x64", "linux-arm64", "macos-x64", "macos-arm64")
    )
    (root / "mise.lock").write_text(
        '[[tools.python]]\nversion = "3.15.2"\nbackend = "core:python"\n'
        + archive
        + '\n[[tools.rust]]\nversion = "1.99.1"\nbackend = "core:rust"\n'
        '[tools.rust.options]\ncomponents = "clippy,rustfmt"\n'
    )
    (root / "mise.work.toml").write_text(
        '[tools]\n"npm:example" = "1.2.3"\n'
        '"pipx:example" = { version = "1.0.0", python = "3.13" }\n'
    )
    (root / "mise.work.lock").write_text(
        '[[tools."npm:example"]]\nversion = "1.2.3"\nbackend = "npm:example"\n'
        '[[tools."pipx:example"]]\nversion = "1.0.0"\nbackend = "pipx:example"\n'
        '[tools."pipx:example".options]\npython = "3.13"\n'
        '[[tools.python]]\nversion = "3.13.18"\nbackend = "core:python"\n'
        + archive
    )


def add_http_tool(root: Path, config_name: str, *, literal: bool = False, scope: str | None = None) -> None:
    declarations = ['[tools."http:example"]', 'version = "1.2"']
    if scope is not None:
        declarations.append(f'os = ["{scope}"]')
    archives = ['[[tools."http:example"]]', 'version = "1.2.3"', 'backend = "http:example"']
    for platform in ("linux-x64", "linux-arm64", "macos-x64", "macos-arm64"):
        if scope and not platform.startswith(scope + "-"):
            continue
        url = f"https://example.invalid/{platform}/1.2.3.tar.gz"
        template = url if literal else url.replace("1.2.3", "{{ version }}")
        declarations.extend([
            f'[tools."http:example".platforms.{platform}]', f'url = "{template}"',
        ])
        archives.extend([
            f'[tools."http:example"."platforms.{platform}"]', f'url = "{url}"',
            f'checksum = "sha256:{"a" * 64}"',
        ])
    for name, lines in (
        (config_name, declarations),
        (config_name.replace(".toml", ".lock"), archives),
    ):
        with (root / name).open("a") as stream:
            stream.write("\n" + "\n".join(lines) + "\n")


class MiseLockTests(unittest.TestCase):
    def setUp(self) -> None:
        self.module = load_module()
        self.output = io.StringIO()
        self.enterContext(contextlib.redirect_stdout(self.output))

    def test_mise_environment_cannot_be_redirected_from_generation_root(self) -> None:
        root = Path("/tmp/isolated-mise-root")
        redirect_vars = (
            "MISE_CONFIG_DIR",
            "MISE_CONFIG_FILE",
            "MISE_DEFAULT_CONFIG_FILENAME",
            "MISE_ENV",
            "MISE_GLOBAL_CONFIG_FILE",
            "MISE_OVERRIDE_CONFIG_FILENAMES",
            "MISE_SYSTEM_CONFIG_FILE",
            "MISE_TRUSTED_CONFIG_PATHS",
            "MISE_PYTHON_VERSION",
            "MISE_TOOL_CONFIG__LOCKED",
        )
        with patch.dict(os.environ, {}, clear=True):
            for name in redirect_vars:
                os.environ[name] = "unexpected"
            environment = self.module.mise_environment(root)
        self.assertEqual(environment["MISE_TRUSTED_CONFIG_PATHS"], str(root))
        self.assertEqual(environment["MISE_SAFE"], "1")
        self.assertEqual(environment["MISE_YES"], "1")
        self.assertEqual(environment["MISE_CONFIG_DIR"], str(root / ".mise-global"))
        self.assertEqual(environment["MISE_ENV"], "")
        self.assertEqual(
            environment["MISE_GLOBAL_CONFIG_FILE"],
            str(ROOT / "dotfiles/common/mise/config.toml"),
        )
        self.assertEqual(
            environment["MISE_SYSTEM_CONFIG_FILE"],
            str(root / ".empty.toml"),
        )
        for name in (
            "MISE_CONFIG_FILE",
            "MISE_DEFAULT_CONFIG_FILENAME",
            "MISE_OVERRIDE_CONFIG_FILENAMES",
            "MISE_PYTHON_VERSION",
            "MISE_TOOL_CONFIG__LOCKED",
        ):
            with self.subTest(name=name):
                self.assertNotIn(name, environment)

    def test_staged_commands_ignore_workstation_global_tools_and_profile(self) -> None:
        mise = shutil.which("mise")
        self.assertIsNotNone(mise)
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory).resolve()
            global_config = home / ".config/mise"
            global_config.mkdir(parents=True)
            (global_config / "config.toml").write_text('[tools]\npython = "1.2.3"\n')
            (global_config / "miserc.toml").write_text('env = ["work"]\n')
            root = home / "stage"
            root.mkdir()
            (root / "mise.toml").write_text('[tools]\nnode = "24.22.0"\n')
            (root / "mise.work.toml").write_text('[tools]\ngo = "1.27.2"\n')
            with patch.dict(os.environ, {"HOME": str(home), "PATH": os.defpath}, clear=True):
                environment = self.module.mise_environment(root)
            shared_settings = ROOT / "dotfiles/common/mise/config.toml"
            for flags, expected in (
                ([], {root / "mise.toml"}),
                (["--env", "work"], {root / "mise.toml", root / "mise.work.toml"}),
            ):
                result = subprocess.run(
                    [mise, *flags, "config", "ls", "--json"],
                    cwd=root, env=environment, capture_output=True, text=True,
                    timeout=10, check=False,
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(
                    {Path(entry["path"]).resolve() for entry in json.loads(result.stdout)},
                    expected | {shared_settings},
                )
            result = subprocess.run(
                [mise, "settings", "get", "github.credential_command"],
                cwd=root, env=environment, capture_output=True, text=True,
                timeout=10, check=False,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            declared = tomllib.loads(shared_settings.read_text())["settings"]["github"]
            self.assertEqual(result.stdout.strip(), declared["credential_command"].strip())

    def test_check_accepts_pinned_artifacts_offline_without_refreshing(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            write_validation_repository(root)
            before = {path.name: path.read_bytes() for path in root.iterdir()}
            real_run = subprocess.run
            calls = 0

            def offline_run(command, **kwargs):
                nonlocal calls
                calls += 1
                self.assertIn("--offline", command)
                self.assertNotIn("lock", command)
                self.assertNotIn("upgrade", command)
                return real_run(command, **kwargs)

            self.module.check_lockfiles(root, run_command=offline_run)
            self.assertGreater(calls, 0)
            self.assertEqual(
                {path.name: path.read_bytes() for path in root.iterdir()}, before
            )

    def test_check_rejects_version_backend_and_option_drift_with_context(self) -> None:
        for file, old, new, tool in (
            ("mise.toml", 'python = "3.15.2"', 'python = "3.15.3"', "python"),
            ("mise.lock", 'backend = "core:python"', 'backend = "core:node"', "python"),
            ("mise.toml", '["rustfmt", "clippy"]', '["rustfmt"]', "rust"),
            ("mise.work.lock", 'version = "1.2.3"', 'version = "1.2.4"', "npm:example"),
        ):
            with self.subTest(file=file, new=new), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                write_validation_repository(root)
                path = root / file
                path.write_text(path.read_text().replace(old, new))
                with self.assertRaises(SystemExit) as error:
                    self.module.check_lockfiles(root)
                message = str(error.exception)
                self.assertIn(tool, message)
                self.assertIn("mise", message)
                self.assertIn("refresh", message)

    def test_check_accepts_http_urls_using_the_resolved_version_or_literal_urls(self) -> None:
        for config in ("mise.toml", "mise.work.toml"):
            for literal in (False, True):
                with self.subTest(config=config, literal=literal), tempfile.TemporaryDirectory() as directory:
                    root = Path(directory)
                    write_validation_repository(root)
                    add_http_tool(root, config, literal=literal)
                    before = {path.name: path.read_bytes() for path in root.iterdir()}
                    self.module.check_lockfiles(root)
                    self.assertEqual(
                        {path.name: path.read_bytes() for path in root.iterdir()}, before
                    )

    def test_check_requires_scoped_archives_even_on_the_other_os(self) -> None:
        scope = "linux" if os.uname().sysname == "Darwin" else "macos"
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            write_validation_repository(root)
            add_http_tool(root, "mise.toml", scope=scope)
            self.module.check_lockfiles(root)
            lock = root / "mise.lock"
            lock.write_text(lock.read_text().replace(
                f'[tools."http:example"."platforms.{scope}-arm64"]',
                f'[tools."http:example"."platforms.{scope}-unknown"]',
            ))
            with self.assertRaisesRegex(SystemExit, f"http:example.*missing {scope}-arm64 archive"):
                self.module.check_lockfiles(root)

    def test_check_resolves_other_os_requests_through_mise_for_versions_and_options(self) -> None:
        scope = "linux" if os.uname().sysname == "Darwin" else "macos"
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            write_validation_repository(root)
            config = root / "mise.toml"
            config.write_text(
                config.read_text().replace(
                    'rust = { version = "1.99.1", components = ["rustfmt", "clippy"] }',
                    f'rust = {{ version = "1.99.1", components = ["rustfmt", "clippy"], os = ["{scope}"] }}',
                )
                + '\n[tools."github:example/tool"]\n'
                + 'version = "v0.16.2"\n'
                + f'os = ["{scope}"]\n'
                + 'strip_components = 1\n'
                + 'bin_path = "bin"\n'
            )
            lock = root / "mise.lock"
            archives = "\n".join(
                f'[tools."github:example/tool"."platforms.{scope}-{arch}"]\n'
                f'url = "https://example.invalid/v0.16.2/tool-{scope}-{arch}.tar.gz"\n'
                f'checksum = "sha256:{"a" * 64}"\n'
                for arch in ("x64", "arm64")
            )
            lock.write_text(
                lock.read_text()
                + '\n[[tools."github:example/tool"]]\n'
                + 'version = "0.16.2"\n'
                + 'backend = "github:example/tool"\n'
                + archives
            )
            self.module.check_lockfiles(root)

            original = config.read_text()
            for old, new, tool in (
                ('version = "v0.16.2"', 'version = "v0.16.3"', "github:example/tool"),
                ('components = ["rustfmt", "clippy"]', 'components = ["rustfmt"]', "rust"),
            ):
                with self.subTest(tool=tool):
                    config.write_text(original.replace(old, new))
                    with self.assertRaisesRegex(SystemExit, tool):
                        self.module.check_lockfiles(root)
                    config.write_text(original)

    def test_check_rejects_http_url_drift_in_declarations_or_locks(self) -> None:
        for config in ("mise.toml", "mise.work.toml"):
            lock = config.replace(".toml", ".lock")
            for name in (config, lock):
                for platform in ("linux-arm64", "macos-x64"):
                    with self.subTest(name=name, platform=platform), tempfile.TemporaryDirectory() as directory:
                        root = Path(directory)
                        write_validation_repository(root)
                        add_http_tool(root, config)
                        path = root / name
                        path.write_text(path.read_text().replace(
                            f"https://example.invalid/{platform}/",
                            f"https://changed.invalid/{platform}/",
                        ))
                        with self.assertRaises(SystemExit) as error:
                            self.module.check_lockfiles(root)
                        for context in (config, lock, "http:example", platform, "url", "refresh"):
                            self.assertIn(context, str(error.exception))

    def test_check_validates_http_default_url_with_platform_overrides(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            write_validation_repository(root)
            add_http_tool(root, "mise.toml")
            config = root / "mise.toml"
            content = config.read_text().replace(
                'version = "1.2"',
                'version = "1.2"\nurl = "https://example.invalid/all/{{version}}.tar.gz"',
            )
            content = content.split('[tools."http:example".platforms.macos-arm64]')[0]
            config.write_text(content)
            lock = root / "mise.lock"
            lock.write_text(lock.read_text().replace(
                "https://example.invalid/macos-arm64/1.2.3.tar.gz",
                "https://example.invalid/all/1.2.3.tar.gz",
            ))
            self.module.check_lockfiles(root)
            config.write_text(content.replace("example.invalid/all/", "changed.invalid/all/"))
            with self.assertRaisesRegex(SystemExit, "macos-arm64: url"):
                self.module.check_lockfiles(root)

    def test_check_fails_closed_on_unsupported_http_url_templates(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            write_validation_repository(root)
            add_http_tool(root, "mise.toml")
            config = root / "mise.toml"
            config.write_text(config.read_text().replace("{{ version }}", "{{ version | upper }}"))
            with self.assertRaisesRegex(SystemExit, "http:example.*supports only literal URLs"):
                self.module.check_lockfiles(root)

    def test_check_requires_the_private_python_runtime_in_profile_locks(self) -> None:
        for array_form in (False, True):
            with self.subTest(array_form=array_form), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                write_validation_repository(root)
                if array_form:
                    config = root / "mise.work.toml"
                    specification = '{ version = "1.0.0", python = "3.13" }'
                    config.write_text(config.read_text().replace(
                        specification, f"[{specification}]",
                    ))
                self.module.check_lockfiles(root)
                path = root / "mise.work.lock"
                path.write_text(path.read_text().split('[[tools.python]]')[0])
                with self.assertRaises(SystemExit) as error:
                    self.module.check_lockfiles(root)
                self.assertIn("python", str(error.exception))
                self.assertIn("3.13", str(error.exception))

    def test_check_requires_all_supported_archive_platforms_and_checksums(self) -> None:
        for platform in ("linux-x64", "linux-arm64", "macos-x64", "macos-arm64"):
            for field in ("platform", "url", "checksum"):
                with self.subTest(platform=platform, field=field), tempfile.TemporaryDirectory() as directory:
                    root = Path(directory)
                    write_validation_repository(root)
                    path = root / "mise.lock"
                    content = path.read_text()
                    header = f'[tools.python."platforms.{platform}"]'
                    if field == "platform":
                        content = content.replace(header, header.replace(platform, "unsupported"))
                    else:
                        start = content.index(header)
                        prefix, rest = content[:start], content[start:]
                        rest = rest.replace(f'{field} = "', f'ignored_{field} = "', 1)
                        content = prefix + rest
                    path.write_text(content)
                    with self.assertRaises(SystemExit) as error:
                        self.module.check_lockfiles(root)
                    self.assertIn("mise.lock", str(error.exception))
                    self.assertIn(platform, str(error.exception))

    def test_check_rejects_invalid_archive_integrity_metadata(self) -> None:
        for old, new, field in (
            ("sha256:" + "a" * 64, "sha256:invalid", "checksum"),
            ("https://example.invalid", "http://example.invalid", "url"),
            ('provenance = "github-attestations"', 'provenance = false', "provenance"),
        ):
            with self.subTest(field=field), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                write_validation_repository(root)
                path = root / "mise.lock"
                path.write_text(path.read_text().replace(old, new))
                with self.assertRaises(SystemExit) as error:
                    self.module.check_lockfiles(root)
                self.assertIn(field, str(error.exception))

    def test_unavailable_archive_exemption_does_not_allow_invalid_present_metadata(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            write_validation_repository(root)
            atuin_archives = "\n".join(
                f'[tools."aqua:atuinsh/atuin"."platforms.{platform}"]\n'
                f'url = "https://example.invalid/atuin-{platform}.tar.gz"\n'
                f'checksum = "sha256:{"a" * 64}"\n'
                for platform in ("linux-x64", "linux-arm64", "macos-arm64")
            )
            with (root / "mise.toml").open("a") as stream:
                stream.write('\n"aqua:atuinsh/atuin" = "18.10.0"\n')
            with (root / "mise.lock").open("a") as stream:
                stream.write(
                    '\n[[tools."aqua:atuinsh/atuin"]]\n'
                    'version = "18.10.0"\nbackend = "aqua:atuinsh/atuin"\n'
                    + atuin_archives
                )
            self.module.check_lockfiles(root)
            with (root / "mise.lock").open("a") as stream:
                stream.write(
                    '\n[tools."aqua:atuinsh/atuin"."platforms.macos-x64"]\n'
                    'url = "https://example.invalid/atuin-macos-x64.tar.gz"\n'
                    'checksum = "invalid"\n'
                )
            with self.assertRaises(SystemExit) as error:
                self.module.check_lockfiles(root)
            self.assertIn("checksum", str(error.exception))

    def test_check_reports_missing_or_malformed_input_file(self) -> None:
        for name in ("mise.work.lock", "mise.personal.toml", "mise.work.toml"):
            for content in (None, 'tools = ['):
                with self.subTest(name=name, content=content), tempfile.TemporaryDirectory() as directory:
                    root = Path(directory)
                    write_validation_repository(root)
                    path = root / name
                    if content is None:
                        path.unlink()
                    else:
                        path.write_text(content)
                    with self.assertRaises(SystemExit) as error:
                        self.module.check_lockfiles(root)
                    self.assertIn(name, str(error.exception))

    def test_check_rejects_tools_in_unlocked_platform_configs(self) -> None:
        # auto_env loads these per host OS, but no lockfile pins their tools.
        for name in self.module.PLATFORM_CONFIG_FILES:
            with self.subTest(name=name), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                write_validation_repository(root)
                (root / name).write_text('[bootstrap.packages]\n"brew:fish" = "latest"\n')
                self.module.check_lockfiles(root)
                (root / name).write_text('[tools]\n"npm:example" = "1.2.3"\n')
                with self.assertRaises(SystemExit) as error:
                    self.module.check_lockfiles(root)
                self.assertIn(name, str(error.exception))

    def test_check_ignores_workstation_tool_and_locking_overrides(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            write_validation_repository(root)
            with patch.dict(os.environ, {
                "MISE_PYTHON_VERSION": "1.2.3",
                "MISE_ENV": "work",
                "MISE_TOOL_CONFIG__LOCKED": "false",
                "MISE_GLOBAL_CONFIG_FILE": str(root / "missing-global.toml"),
            }):
                self.module.check_lockfiles(root)

    def test_refresh_explicitly_publishes_new_archive_builds(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            write_validation_repository(root)
            expected_shared = (root / "mise.lock").read_bytes().replace(
                b"20261026", b"20261110"
            )

            def fake_run(command, **kwargs) -> subprocess.CompletedProcess[str]:
                stage = Path(kwargs["cwd"])
                for name in self.module.LOCK_FILES:
                    path = stage / name
                    if path.exists():
                        path.write_bytes(
                            path.read_bytes().replace(b"20261026", b"20261110")
                        )
                return subprocess.CompletedProcess(command, 0, stdout="", stderr="")

            self.module.refresh_lockfiles(root, run_command=fake_run)
            self.assertEqual((root / "mise.lock").read_bytes(), expected_shared)
            self.module.check_lockfiles(root)

    def test_refresh_drops_superseded_record_with_unrequested_platforms(self) -> None:
        target_platforms = ("linux-x64", "linux-arm64", "macos-x64", "macos-arm64")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            write_validation_repository(root)
            config = root / "mise.toml"
            config.write_text(config.read_text() + '"aqua:jqlang/jq" = "1.8.1"\n')
            lock = root / "mise.lock"
            prefix = lock.read_text()
            lock.write_text(
                prefix
                + "\n"
                + format_archive_entry(
                    "aqua:jqlang/jq", "1.8.2", (*target_platforms, "linux-x64-musl")
                )
            )
            real_run = subprocess.run

            def fake_run(command, **kwargs) -> subprocess.CompletedProcess[str]:
                if "lock" not in command:
                    return real_run(command, **kwargs)
                stage_lock = Path(kwargs["cwd"]) / "mise.lock"
                # Mirror mise lock: drop targeted platforms from the old record,
                # leave unrequested platforms behind, and append the new record.
                stage_lock.write_text(
                    prefix
                    + "\n"
                    + format_archive_entry(
                        "aqua:jqlang/jq", "1.8.2", ("linux-x64-musl",), checksum_char="b"
                    )
                    + "\n"
                    + format_archive_entry("aqua:jqlang/jq", "1.8.1", target_platforms)
                )
                return subprocess.CompletedProcess(command, 0, stdout="", stderr="")

            self.module.refresh_lockfiles(root, run_command=fake_run)
            jq_entries = tomllib.loads(lock.read_text())["tools"]["aqua:jqlang/jq"]
            self.assertEqual([entry["version"] for entry in jq_entries], ["1.8.1"])
            self.module.check_lockfiles(root)

    def test_refresh_preserves_private_python_runtime_when_shared_python_changes(self) -> None:
        target_platforms = ("linux-x64", "linux-arm64", "macos-x64", "macos-arm64")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            write_validation_repository(root)
            config = root / "mise.toml"
            config.write_text(
                config.read_text().replace('python = "3.15.2"', 'python = "3.15.1"')
                + '"pipx:shared-example" = { version = "1.0.0", python = "3.13" }\n'
            )
            shared_tail = (
                '\n[[tools."pipx:shared-example"]]\n'
                'version = "1.0.0"\nbackend = "pipx:shared-example"\n'
                '[tools."pipx:shared-example".options]\npython = "3.13"\n'
                '\n[[tools.rust]]\nversion = "1.99.1"\nbackend = "core:rust"\n'
                '[tools.rust.options]\ncomponents = "clippy,rustfmt"\n'
            )
            private_entry = format_archive_entry(
                "python", "3.13.18", target_platforms,
                backend="core:python", provenance="github-attestations",
            )
            lock = root / "mise.lock"
            lock.write_text(
                format_archive_entry(
                    "python", "3.15.2", (*target_platforms, "linux-x64-musl"),
                    backend="core:python", provenance="github-attestations",
                )
                + "\n"
                + private_entry
                + shared_tail
            )
            real_run = subprocess.run

            def fake_run(command, **kwargs) -> subprocess.CompletedProcess[str]:
                if "lock" not in command:
                    return real_run(command, **kwargs)
                stage_lock = Path(kwargs["cwd"]) / "mise.lock"
                stage_lock.write_text(
                    format_archive_entry(
                        "python", "3.15.2", ("linux-x64-musl",),
                        backend="core:python", provenance="github-attestations",
                    )
                    + "\n"
                    + format_archive_entry(
                        "python", "3.15.1", target_platforms,
                        backend="core:python", provenance="github-attestations",
                    )
                    + "\n"
                    + private_entry
                    + shared_tail
                )
                return subprocess.CompletedProcess(command, 0, stdout="", stderr="")

            self.module.refresh_lockfiles(root, run_command=fake_run)
            shared_versions = [
                entry["version"]
                for entry in tomllib.loads(lock.read_text())["tools"]["python"]
            ]
            work_versions = [
                entry["version"]
                for entry in tomllib.loads((root / "mise.work.lock").read_text())["tools"]["python"]
            ]
            self.assertEqual(shared_versions, ["3.15.1", "3.13.18"])
            self.assertEqual(work_versions, ["3.13.18"])
            self.module.check_lockfiles(root)

    def test_refresh_drops_superseded_private_python_runtime_in_profile_lock(self) -> None:
        target_platforms = ("linux-x64", "linux-arm64", "macos-x64", "macos-arm64")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            write_validation_repository(root)
            work_config = root / "mise.work.toml"
            work_config.write_text(
                work_config.read_text().replace('python = "3.13"', 'python = "3.14"')
            )
            work_lock = root / "mise.work.lock"
            prefix = work_lock.read_text().split("[[tools.python]]")[0]
            work_lock.write_text(
                prefix
                + format_archive_entry(
                    "python", "3.13.18", (*target_platforms, "linux-x64-musl"),
                    backend="core:python", provenance="github-attestations",
                )
            )
            real_run = subprocess.run

            def fake_run(command, **kwargs) -> subprocess.CompletedProcess[str]:
                if "lock" not in command:
                    return real_run(command, **kwargs)
                stage_lock = Path(kwargs["cwd"]) / "mise.work.lock"
                if stage_lock.exists():
                    stage_lock.write_text(
                        prefix.replace('python = "3.13"', 'python = "3.14"')
                        + format_archive_entry(
                            "python", "3.13.18", ("linux-x64-musl",),
                            backend="core:python", provenance="github-attestations",
                        )
                        + "\n"
                        + format_archive_entry(
                            "python", "3.14.5", target_platforms,
                            backend="core:python", provenance="github-attestations",
                        )
                    )
                return subprocess.CompletedProcess(command, 0, stdout="", stderr="")

            self.module.refresh_lockfiles(root, run_command=fake_run)
            work_versions = [
                entry["version"]
                for entry in tomllib.loads(work_lock.read_text())["tools"]["python"]
            ]
            self.assertEqual(work_versions, ["3.14.5"])
            self.module.check_lockfiles(root)

    def test_refresh_drops_stripped_old_version_before_new_version_for_same_request(self) -> None:
        target_platforms = ("linux-x64", "linux-arm64", "macos-x64", "macos-arm64")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            write_validation_repository(root)
            config = root / "mise.toml"
            config.write_text(
                config.read_text().replace('python = "3.15.2"', 'python = "3.15"')
            )
            shared_lock = root / "mise.lock"
            rust_tail = "\n[[tools.rust]]" + shared_lock.read_text().split("[[tools.rust]]")[1]
            shared_lock.write_text(
                format_archive_entry(
                    "python", "3.15.3", (*target_platforms, "linux-x64-musl"),
                    backend="core:python", provenance="github-attestations",
                )
                + rust_tail
            )
            work_lock = root / "mise.work.lock"
            work_prefix = work_lock.read_text().split("[[tools.python]]")[0]
            work_lock.write_text(
                work_prefix
                + format_archive_entry(
                    "python", "3.13.18", (*target_platforms, "linux-x64-musl"),
                    backend="core:python", provenance="github-attestations",
                )
            )
            real_run = subprocess.run

            def fake_run(command, **kwargs) -> subprocess.CompletedProcess[str]:
                if "lock" not in command:
                    return real_run(command, **kwargs)
                stage = Path(kwargs["cwd"])
                (stage / "mise.lock").write_text(
                    format_archive_entry(
                        "python", "3.15.3", ("linux-x64-musl",),
                        backend="core:python", provenance="github-attestations",
                    )
                    + "\n"
                    + format_archive_entry(
                        "python", "3.15.2", target_platforms,
                        backend="core:python", provenance="github-attestations",
                    )
                    + rust_tail
                )
                stage_work = stage / "mise.work.lock"
                if stage_work.exists():
                    stage_work.write_text(
                        work_prefix
                        + format_archive_entry(
                            "python", "3.13.18", ("linux-x64-musl",),
                            backend="core:python", provenance="github-attestations",
                        )
                        + "\n"
                        + format_archive_entry(
                            "python", "3.13.19", target_platforms,
                            backend="core:python", provenance="github-attestations",
                        )
                    )
                return subprocess.CompletedProcess(command, 0, stdout="", stderr="")

            self.module.refresh_lockfiles(root, run_command=fake_run)
            self.assertEqual(
                [e["version"] for e in tomllib.loads(shared_lock.read_text())["tools"]["python"]],
                ["3.15.2"],
            )
            self.assertEqual(
                [e["version"] for e in tomllib.loads(work_lock.read_text())["tools"]["python"]],
                ["3.13.19"],
            )
            self.module.check_lockfiles(root)

    def test_refresh_drops_stale_work_private_python_from_shared_lock(self) -> None:
        target_platforms = ("linux-x64", "linux-arm64", "macos-x64", "macos-arm64")
        for shared_platforms in (("linux-x64-musl",), target_platforms):
            with self.subTest(shared_platforms=shared_platforms), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                write_validation_repository(root)
                shared_lock = root / "mise.lock"
                original_shared = shared_lock.read_text()
                stale_entry = format_archive_entry(
                    "python", "3.13.18", shared_platforms,
                    backend="core:python", provenance="github-attestations",
                )
                rust_tail = "\n[[tools.rust]]" + original_shared.split("[[tools.rust]]")[1]
                shared_with_stale = (
                    original_shared.split("[[tools.rust]]")[0]
                    + "\n"
                    + stale_entry
                    + rust_tail
                )
                shared_lock.write_text(shared_with_stale)
                real_run = subprocess.run

                def fake_run(command, **kwargs) -> subprocess.CompletedProcess[str]:
                    if "lock" not in command:
                        return real_run(command, **kwargs)
                    return subprocess.CompletedProcess(command, 0, stdout="", stderr="")

                self.module.refresh_lockfiles(root, run_command=fake_run)
                self.assertEqual(
                    [e["version"] for e in tomllib.loads(shared_lock.read_text())["tools"]["python"]],
                    ["3.15.2"],
                )
                self.assertEqual(
                    [e["version"] for e in tomllib.loads((root / "mise.work.lock").read_text())["tools"]["python"]],
                    ["3.13.18"],
                )
                self.module.check_lockfiles(root)

    def test_refresh_drops_sole_stripped_entry_from_profile_lock(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            write_validation_repository(root)
            work_config = root / "mise.work.toml"
            work_config.write_text(
                work_config.read_text().replace('python = "3.13"', 'python = "3.15"')
            )
            work_lock = root / "mise.work.lock"
            prefix = work_lock.read_text().split("[[tools.python]]")[0]
            work_lock.write_text(
                prefix.replace('python = "3.13"', 'python = "3.15"')
                + format_archive_entry(
                    "python", "3.13.18", ("linux-x64-musl",),
                    backend="core:python", provenance="github-attestations",
                )
            )
            real_run = subprocess.run

            def fake_run(command, **kwargs) -> subprocess.CompletedProcess[str]:
                if "lock" not in command:
                    return real_run(command, **kwargs)
                return subprocess.CompletedProcess(command, 0, stdout="", stderr="")

            self.module.refresh_lockfiles(root, run_command=fake_run)
            self.assertNotIn(
                "python", tomllib.loads(work_lock.read_text()).get("tools", {})
            )
            self.module.check_lockfiles(root)

    def test_refresh_drops_superseded_non_archive_record_when_both_entries_remain(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            write_validation_repository(root)
            work_config = root / "mise.work.toml"
            work_config.write_text(
                work_config.read_text().replace('"npm:example" = "1.2.3"', '"npm:example" = "1.2.4"')
            )
            work_lock = root / "mise.work.lock"
            original_work = work_lock.read_text()
            real_run = subprocess.run

            def fake_run(command, **kwargs) -> subprocess.CompletedProcess[str]:
                if "lock" not in command:
                    return real_run(command, **kwargs)
                stage_work = Path(kwargs["cwd"]) / "mise.work.lock"
                if stage_work.exists():
                    stage_work.write_text(
                        '[[tools."npm:example"]]\nversion = "1.2.3"\nbackend = "npm:example"\n\n'
                        '[[tools."npm:example"]]\nversion = "1.2.4"\nbackend = "npm:example"\n'
                        + '\n[[tools."pipx:example"]]'
                        + original_work.split('[[tools."pipx:example"]]')[1]
                    )
                return subprocess.CompletedProcess(command, 0, stdout="", stderr="")

            self.module.refresh_lockfiles(root, run_command=fake_run)
            entries = tomllib.loads(work_lock.read_text())["tools"]["npm:example"]
            self.assertEqual([entry["version"] for entry in entries], ["1.2.4"])
            self.module.check_lockfiles(root)

    def test_refresh_keeps_cross_os_and_undeclared_entries_and_trims_trailing_drop(self) -> None:
        host_os = "macos" if os.uname().sysname == "Darwin" else "linux"
        other_os = "linux" if host_os == "macos" else "macos"
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            write_validation_repository(root)
            config = root / "mise.toml"
            config.write_text(
                config.read_text()
                + '"aqua:jqlang/jq" = [\n'
                + f'  {{ version = "1.8.0", os = ["{host_os}"] }},\n'
                + f'  {{ version = "1.8.1", os = ["{other_os}"] }},\n'
                + ']\n'
            )
            host_targets = (f"{host_os}-x64", f"{host_os}-arm64")
            other_targets = (f"{other_os}-x64", f"{other_os}-arm64")
            lock = root / "mise.lock"
            base_lock = (
                lock.read_text()
                + "\n"
                + format_archive_entry(
                    "aqua:private/runtime", "0.5.0", (*host_targets, *other_targets),
                    checksum_char="c",
                )
            )
            lock.write_text(
                base_lock
                + "\n"
                + format_archive_entry(
                    "aqua:jqlang/jq", "1.8.2", (*host_targets, f"{host_os}-x64-musl")
                )
                + "\n"
                + format_archive_entry("aqua:jqlang/jq", "1.8.1", other_targets)
            )
            real_run = subprocess.run

            def fake_run(command, **kwargs) -> subprocess.CompletedProcess[str]:
                if "lock" not in command:
                    return real_run(command, **kwargs)
                # Place the superseded record last to cover trailing-block trimming.
                (Path(kwargs["cwd"]) / "mise.lock").write_text(
                    base_lock
                    + "\n"
                    + format_archive_entry("aqua:jqlang/jq", "1.8.0", host_targets)
                    + "\n"
                    + format_archive_entry("aqua:jqlang/jq", "1.8.1", other_targets)
                    + "\n"
                    + format_archive_entry("aqua:jqlang/jq", "1.8.2", (f"{host_os}-x64-musl",))
                )
                return subprocess.CompletedProcess(command, 0, stdout="", stderr="")

            self.module.refresh_lockfiles(root, run_command=fake_run)
            text = lock.read_text()
            self.assertTrue(text.endswith("\n"))
            self.assertFalse(text.endswith("\n\n"))
            parsed = tomllib.loads(text)["tools"]
            self.assertEqual(
                [entry["version"] for entry in parsed["aqua:jqlang/jq"]],
                ["1.8.0", "1.8.1"],
            )
            self.assertEqual(
                [entry["version"] for entry in parsed["aqua:private/runtime"]],
                ["0.5.0"],
            )
            self.module.check_lockfiles(root)

    def test_refresh_without_version_change_preserves_extra_platforms_and_multi_versions(self) -> None:
        host_os = "macos" if os.uname().sysname == "Darwin" else "linux"
        other_os = "linux" if host_os == "macos" else "macos"
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            write_validation_repository(root)
            config = root / "mise.toml"
            config.write_text(
                config.read_text()
                + '"aqua:jqlang/jq" = [\n'
                + f'  {{ version = "1.8.2", os = ["{host_os}"] }},\n'
                + f'  {{ version = "1.8.1", os = ["{other_os}"] }},\n'
                + ']\n'
            )
            lock = root / "mise.lock"
            lock.write_text(
                lock.read_text()
                + "\n"
                + format_archive_entry(
                    "aqua:jqlang/jq", "1.8.2",
                    (f"{host_os}-x64", f"{host_os}-arm64", f"{host_os}-x64-musl"),
                )
                + "\n"
                + format_archive_entry(
                    "aqua:jqlang/jq", "1.8.1", (f"{other_os}-x64", f"{other_os}-arm64")
                )
            )
            before = {name: (root / name).read_bytes() for name in self.module.LOCK_FILES}
            real_run = subprocess.run

            def fake_run(command, **kwargs) -> subprocess.CompletedProcess[str]:
                if "lock" in command:
                    return subprocess.CompletedProcess(command, 0, stdout="", stderr="")
                return real_run(command, **kwargs)

            self.module.refresh_lockfiles(root, run_command=fake_run)
            after = {name: (root / name).read_bytes() for name in self.module.LOCK_FILES}
            self.assertEqual(after, before)

    def test_update_actions_drop_superseded_records_from_shared_and_profile_locks(self) -> None:
        target_platforms = ("linux-x64", "linux-arm64", "macos-x64", "macos-arm64")
        for action_name, lock_name, tool, old_ver, new_ver in (
            ("update_tools", "mise.lock", "aqua:jqlang/jq", "1.8.1", "1.8.2"),
            ("update_unsupported_tools", "mise.work.lock", "http:twg", "1.6.1", "1.6.2"),
            ("update_manual_tools", "mise.lock", "http:agy", "1.0.0", "1.0.1"),
        ):
            with (
                self.subTest(action=action_name),
                tempfile.TemporaryDirectory() as directory,
                contextlib.ExitStack() as stack,
            ):
                root = Path(directory)
                write_validation_repository(root)
                config_name = lock_name.replace(".lock", ".toml")
                config_path = root / config_name
                if tool.startswith("http:"):
                    config_path.write_text(
                        config_path.read_text()
                        + f'\n[tools."{tool}"]\nversion = "{old_ver}"\n'
                        + "\n".join(
                            f'[tools."{tool}".platforms.{platform}]\n'
                            f'url = "https://example.invalid/{tool}/{{{{ version }}}}-{platform}.tar.gz"\n'
                            for platform in target_platforms
                        )
                        + "\n"
                    )
                else:
                    config_path.write_text(
                        config_path.read_text() + f'"{tool}" = "{old_ver}"\n'
                    )
                lock_path = root / lock_name
                base_lock = lock_path.read_text()
                lock_path.write_text(
                    base_lock
                    + "\n"
                    + format_archive_entry(tool, old_ver, (*target_platforms, "linux-x64-musl"))
                )
                if action_name == "update_unsupported_tools":
                    stack.enter_context(
                        patch.object(self.module, "UNSUPPORTED_TOOLS", {"work": (tool,)})
                    )
                elif action_name == "update_manual_tools":
                    stack.enter_context(
                        patch.object(self.module, "MANUAL_MERGE_TOOLS", {"personal": (tool,)})
                    )
                real_run = subprocess.run

                def fake_run(command, **kwargs) -> subprocess.CompletedProcess[str]:
                    if "upgrade" in command:
                        stage_cfg = Path(kwargs["cwd"]) / config_name
                        stage_cfg.write_text(stage_cfg.read_text().replace(old_ver, new_ver))
                        return subprocess.CompletedProcess(command, 0, stdout="", stderr="")
                    if "lock" in command:
                        stage_lock = Path(kwargs["cwd"]) / lock_name
                        if stage_lock.exists():
                            stage_lock.write_text(
                                base_lock
                                + "\n"
                                + format_archive_entry(tool, old_ver, ("linux-x64-musl",))
                                + "\n"
                                + format_archive_entry(tool, new_ver, target_platforms)
                            )
                        return subprocess.CompletedProcess(command, 0, stdout="", stderr="")
                    return real_run(command, **kwargs)

                getattr(self.module, action_name)(root, run_command=fake_run)
                entries = tomllib.loads(lock_path.read_text())["tools"][tool]
                self.assertEqual([entry["version"] for entry in entries], [new_ver])
                self.module.check_lockfiles(root)

    def test_plan_changes_is_deterministic_and_handles_missing_files(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "mise.lock").write_bytes(b"same")
            (root / "mise.personal.lock").write_bytes(b"old")
            candidates = {
                "mise.lock": b"same",
                "mise.personal.lock": b"new",
                "mise.work.lock": b"new",
            }
            self.assertEqual(
                self.module.plan_changes(root, candidates, self.module.LOCK_FILES),
                ("mise.personal.lock", "mise.work.lock"),
            )

    def test_profile_results_must_agree_on_shared_lock(self) -> None:
        agreeing = {
            "personal": {
                "mise.lock": VALID_LOCK,
                "mise.personal.lock": b"[tools.personal]\n",
            },
            "work": {
                "mise.lock": VALID_LOCK,
                "mise.work.lock": b"[tools.work]\n",
            },
        }
        merged = self.module.merge_profile_lockfiles(agreeing)
        self.assertEqual(tuple(merged), self.module.LOCK_FILES)

        disagreeing = {
            **agreeing,
            "work": {
                **agreeing["work"],
                "mise.lock": b"[tools.different]\n",
            },
        }
        with self.assertRaisesRegex(RuntimeError, "personal and work"):
            self.module.merge_profile_lockfiles(disagreeing)

    def test_profile_generation_uses_an_isolated_unlocked_copy(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            write_minimal_repository(root)
            source_before = (root / "mise.toml").read_bytes()
            observed_roots: list[Path] = []

            def fake_run(command, **kwargs) -> subprocess.CompletedProcess[str]:
                generation_root = Path(kwargs["cwd"])
                observed_roots.append(generation_root)
                self.assertNotEqual(generation_root, root)
                self.assertFalse(
                    tomllib.loads((generation_root / "mise.toml").read_text())[
                        "tool_config"
                    ]["locked"]
                )
                self.assertEqual(
                    tuple(command[3:]),
                    (
                        "--env",
                        "personal",
                        "lock",
                        "--quiet",
                        "--platform",
                        self.module.PLATFORMS,
                    ),
                )
                return subprocess.CompletedProcess(command, 0, stdout="", stderr="")

            generated = self.module.generate_profile_lockfiles(
                root, "personal", run_command=fake_run
            )
            self.assertEqual(generated["mise.lock"], VALID_LOCK)
            self.assertEqual(len(observed_roots), 1)
            self.assertFalse(observed_roots[0].exists())
            self.assertEqual((root / "mise.toml").read_bytes(), source_before)

    def test_refresh_validates_all_candidates_before_publication(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            write_minimal_repository(root)
            before = {
                name: (root / name).read_bytes()
                for name in (*self.module.CONFIG_FILES, *self.module.LOCK_FILES)
            }

            def invalid_toml_run(command, **kwargs) -> subprocess.CompletedProcess[str]:
                stage = Path(kwargs["cwd"])
                personal_lock = stage / "mise.personal.lock"
                if personal_lock.exists():
                    personal_lock.write_bytes(b"not toml = [")
                return subprocess.CompletedProcess(command, 0, stdout="", stderr="")

            with self.assertRaisesRegex(RuntimeError, "not valid TOML"):
                self.module.refresh_lockfiles(root, run_command=invalid_toml_run)
            after = {name: (root / name).read_bytes() for name in before}
            self.assertEqual(after, before)

    def test_publication_replaces_only_changed_complete_files(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            write_minimal_repository(root)
            changed_content = b"[tools.changed]\n"
            candidates = {
                "mise.lock": VALID_LOCK,
                "mise.personal.lock": changed_content,
                "mise.work.lock": VALID_LOCK,
            }
            replacements: list[str] = []

            def record_replace(path: Path, content: bytes) -> None:
                replacements.append(path.name)
                path.write_bytes(content)

            self.module.atomic_replace = record_replace
            changed = self.module.publish_candidates(
                root, candidates, self.module.LOCK_FILES
            )
            self.assertEqual(changed, ("mise.personal.lock",))
            self.assertEqual(replacements, ["mise.personal.lock"])
            self.assertEqual(
                (root / "mise.personal.lock").read_bytes(), changed_content
            )

    def test_failed_update_never_unlocks_the_tracked_configuration(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            write_minimal_repository(root)
            before = {
                name: (root / name).read_bytes() for name in self.module.CONFIG_FILES
            }

            def fail_run(_command, **_kwargs) -> subprocess.CompletedProcess[str]:
                raise RuntimeError("simulated interruption")

            with self.assertRaisesRegex(RuntimeError, "simulated interruption"):
                self.module.update_unsupported_tools(root, run_command=fail_run)
            after = {
                name: (root / name).read_bytes() for name in self.module.CONFIG_FILES
            }
            self.assertEqual(after, before)
            self.assertTrue(
                tomllib.loads((root / "mise.toml").read_text())["tool_config"][
                    "locked"
                ]
            )

    def test_check_lockfiles_rejects_mise_resolution_warnings(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            write_minimal_repository(root)

            def warn_run(command, **_kwargs) -> subprocess.CompletedProcess[str]:
                return subprocess.CompletedProcess(
                    command,
                    0,
                    stdout="{}",
                    stderr="WARN Failed to resolve aqua:example@1.0.0\n",
                )

            with self.assertRaisesRegex(SystemExit, "Failed to resolve"):
                self.module.check_lockfiles(root, run_command=warn_run)

    def test_manual_and_auto_unsupported_tools_do_not_overlap(self) -> None:
        auto_tools = {
            tool for tools in self.module.UNSUPPORTED_TOOLS.values() for tool in tools
        }
        manual_tools = {
            tool for tools in self.module.MANUAL_MERGE_TOOLS.values() for tool in tools
        }
        self.assertEqual(auto_tools & manual_tools, set())

    def test_update_manual_tools_scopes_lock_refresh_to_manual_tools(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            write_minimal_repository(root)
            (root / "mise.toml").write_text(
                '[tool_config]\nlocked = true\n[tools]\n'
                '"http:shared" = "1.0.0"\n'
                '"http:other" = "2.0.0"\n'
            )
            (root / "mise.work.toml").write_text(
                '[tools]\n"http:work-only" = "3.0.0"\n'
            )
            self.module.MANUAL_MERGE_TOOLS = {
                "personal": ("http:shared",),
                "work": ("http:work-only",),
            }
            upgrade_calls: list[tuple[str, ...]] = []
            lock_calls: list[tuple[str, ...]] = []

            def fake_run(command, **kwargs) -> subprocess.CompletedProcess[str]:
                args = tuple(command[3:])
                if args[2] == "upgrade":
                    self.assertEqual(kwargs["env"].get("MISE_LOCKFILE"), "0")
                    upgrade_calls.append(args)
                elif args[2] == "lock":
                    self.assertNotEqual(kwargs["env"].get("MISE_LOCKFILE"), "0")
                    lock_calls.append(args)
                else:
                    raise AssertionError(f"unexpected mise command: {args}")
                return subprocess.CompletedProcess(command, 0, stdout="", stderr="")

            self.module.update_manual_tools(root, run_command=fake_run)
            self.assertEqual(
                upgrade_calls,
                [
                    ("--env", "personal", "upgrade", "--bump", "http:shared"),
                    ("--env", "work", "upgrade", "--bump", "http:work-only"),
                ],
            )
            self.assertEqual(
                sorted(lock_calls),
                [
                    (
                        "--env",
                        "personal",
                        "lock",
                        "--quiet",
                        "--platform",
                        self.module.PLATFORMS,
                        "http:shared",
                    ),
                    (
                        "--env",
                        "work",
                        "lock",
                        "--quiet",
                        "--platform",
                        self.module.PLATFORMS,
                        "http:shared",
                        "http:work-only",
                    ),
                ],
            )
            self.assertTrue(
                tomllib.loads((root / "mise.toml").read_text())["tool_config"][
                    "locked"
                ]
            )

    def test_set_tool_locking_stops_at_array_of_tables_headers(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "mise.toml").write_text(
                "[tool_config]\n"
                "locked = true  # enforce locks\n"
                "\n"
                "[[hooks]]\n"
                "locked = true\n"
            )
            self.module.set_tool_locking(root, locked=False)
            parsed = tomllib.loads((root / "mise.toml").read_text())
            self.assertFalse(parsed["tool_config"]["locked"])
            self.assertEqual(parsed["hooks"], [{"locked": True}])
            self.module.set_tool_locking(root, locked=True)
            parsed = tomllib.loads((root / "mise.toml").read_text())
            self.assertTrue(parsed["tool_config"]["locked"])
            self.assertEqual(parsed["hooks"], [{"locked": True}])


if __name__ == "__main__":
    unittest.main()
