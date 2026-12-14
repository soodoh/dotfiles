"""Invariants across the Linux container base image Dockerfile that PR validation does not build."""

import json
import shlex
import tomllib
import unittest
from pathlib import Path

DOCKER_DIR = Path(__file__).resolve().parent
ROOT = DOCKER_DIR.parent
DOCKERFILE = DOCKER_DIR / "Dockerfile"

BINARY_PACKAGES = {
    "/usr/bin/fish": "fish",
    "/usr/bin/tini": "tini",
}


def parse_final_stage(path: Path) -> list[tuple[str, str]]:
    """Return (INSTRUCTION, arguments) pairs from the final FROM stage."""
    logical_lines: list[str] = []
    continuation: list[str] = []
    for raw_line in path.read_text().splitlines():
        stripped = raw_line.strip()
        if not continuation and (not stripped or stripped.startswith("#")):
            continue
        if stripped.startswith("#"):
            # Dockerfile comments inside line continuations are ignored without breaking continuation.
            continue
        if stripped.endswith("\\"):
            continuation.append(stripped[:-1].strip())
        else:
            continuation.append(stripped)
            logical_lines.append(" ".join(part for part in continuation if part))
            continuation = []
    if continuation:
        raise ValueError("unterminated line continuation in Dockerfile")

    stages: list[list[tuple[str, str]]] = []
    for line in logical_lines:
        instruction, _, rest = line.partition(" ")
        upper = instruction.upper()
        arg = rest.strip()
        if upper == "FROM":
            stages.append([(upper, arg)])
        else:
            if not stages:
                continue
            stages[-1].append((upper, arg))
    if not stages:
        raise ValueError("Dockerfile defines no FROM stage")
    return stages[-1]


def parse_exec_form(raw: str) -> list[str]:
    """Parse an exec-form JSON string array; reject shell-form instructions."""
    if not (raw.startswith("[") and raw.endswith("]")):
        raise ValueError(f"expected JSON exec form, got shell form: {raw!r}")
    parsed = json.loads(raw)
    if (
        not isinstance(parsed, list)
        or not parsed
        or not all(isinstance(item, str) and item for item in parsed)
    ):
        raise ValueError(f"expected non-empty string list, got: {parsed!r}")
    return parsed


def installed_apt_packages(instructions: list[tuple[str, str]]) -> set[str]:
    packages: set[str] = set()
    for name, arg in instructions:
        if name != "RUN" or "apt-get" not in arg:
            continue
        for command in arg.split("&&"):
            tokens = shlex.split(command)
            if len(tokens) >= 3 and tokens[0] == "apt-get" and "install" in tokens[1:]:
                install_index = tokens.index("install")
                packages.update(
                    token
                    for token in tokens[install_index + 1 :]
                    if not token.startswith("-")
                )
    return packages


def parse_env_assignments(instructions: list[tuple[str, str]]) -> dict[str, str]:
    env: dict[str, str] = {}
    for name, arg in instructions:
        if name != "ENV":
            continue
        for token in shlex.split(arg):
            if "=" in token:
                key, value = token.split("=", 1)
                env[key] = value
    return env


def parse_useradd_shell(instructions: list[tuple[str, str]]) -> str | None:
    for name, arg in instructions:
        if name != "RUN" or "useradd" not in arg:
            continue
        for command in arg.split("&&"):
            tokens = shlex.split(command)
            if tokens and tokens[0] == "useradd" and "--shell" in tokens:
                return tokens[tokens.index("--shell") + 1]
    return None


class DockerfileTests(unittest.TestCase):
    def test_init_entrypoint_reaps_children_and_terminates_flag_parsing(self) -> None:
        # Compose overrides CMD (`command: t3 ...`) when running T3 Code. Without an
        # exec-form tini ENTRYPOINT ending in `--`, node runs as PID 1 (accumulating
        # orphaned <defunct> grandchildren) or tini consumes child CLI flags.
        stage = parse_final_stage(DOCKERFILE)
        entrypoints = [
            (index, arg)
            for index, (name, arg) in enumerate(stage)
            if name == "ENTRYPOINT"
        ]
        cmds = [
            (index, arg) for index, (name, arg) in enumerate(stage) if name == "CMD"
        ]
        self.assertEqual(
            len(entrypoints), 1, "expected exactly one ENTRYPOINT in final stage"
        )
        self.assertEqual(len(cmds), 1, "expected exactly one CMD in final stage")
        entrypoint_index, entrypoint_raw = entrypoints[0]
        cmd_index, cmd_raw = cmds[0]
        self.assertLess(
            entrypoint_index, cmd_index, "ENTRYPOINT must precede default CMD"
        )

        entrypoint = parse_exec_form(entrypoint_raw)
        parse_exec_form(cmd_raw)
        self.assertEqual(entrypoint[0], "/usr/bin/tini")
        # `-s` registers tini as a subreaper so it also works without warnings under `docker run --init`.
        self.assertIn("-s", entrypoint[1:-1])
        self.assertEqual(entrypoint[-1], "--")

    def test_declared_entrypoint_and_login_shell_packages_are_installed(self) -> None:
        # container.yml builds only on push to main, so PR checks verify that every
        # binary referenced by ENTRYPOINT, CMD, ENV SHELL, and Linux profile bootstrap is installed.
        stage = parse_final_stage(DOCKERFILE)
        packages = installed_apt_packages(stage)
        entrypoint_raw = next(
            (arg for name, arg in stage if name == "ENTRYPOINT"), None
        )
        cmd_raw = next((arg for name, arg in stage if name == "CMD"), None)
        self.assertIsNotNone(entrypoint_raw, "expected ENTRYPOINT in final stage")
        self.assertIsNotNone(cmd_raw, "expected CMD in final stage")
        assert entrypoint_raw is not None
        assert cmd_raw is not None
        entrypoint = parse_exec_form(entrypoint_raw)
        cmd = parse_exec_form(cmd_raw)
        for binary in (entrypoint[0], cmd[0]):
            self.assertIn(binary, BINARY_PACKAGES)
            self.assertIn(BINARY_PACKAGES[binary], packages)

        linux_profile = tomllib.loads((ROOT / "mise.personal-linux.toml").read_text())
        expected_shell = linux_profile["bootstrap"]["user"]["login_shell"]
        self.assertEqual(cmd, [expected_shell])
        self.assertEqual(parse_env_assignments(stage).get("SHELL"), expected_shell)
        self.assertEqual(parse_useradd_shell(stage), expected_shell)


if __name__ == "__main__":
    unittest.main()
