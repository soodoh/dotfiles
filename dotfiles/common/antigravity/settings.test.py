#!/usr/bin/env python3
"""Invariants across agy's merged settings and MCP servers that agy itself does not check."""
import json
import re
import unittest
from pathlib import Path

COMMON = Path(__file__).resolve().parent
ROOT = COMMON.parents[2]
PROFILES = ("personal", "work")


def load(path):
    return json.loads(Path(path).read_text())


def profile_file(profile, name):
    return ROOT / f"dotfiles/{profile}/antigravity/{name}"


def settings(profile):
    return {**load(COMMON / "settings.json"), **load(profile_file(profile, "settings.json"))}


def servers(profile):
    """Every MCP server agy loads for the profile: common ones plus the profile's."""
    return {**load(COMMON / "mcp_config.json")["mcpServers"],
            **load(profile_file(profile, "mcp_config.json"))["mcpServers"]}


class AgySettingsTests(unittest.TestCase):
    def test_default_model_uses_agy_label_format(self):
        # agy selects and saves models by their "<Name> (<Effort>)" label.
        for profile in PROFILES:
            default = settings(profile)["model"]
            with self.subTest(profile=profile):
                self.assertRegex(default, r"^Gemini [^()]+ \((Low|Medium|High|XHigh|Max)\)$")


class AgyMcpTests(unittest.TestCase):
    def test_values_need_no_expansion(self):
        # agy passes env, headers, and args literally ("${HOME}" stays as typed);
        # only a shell command can expand variables, from the inherited environment.
        for profile in PROFILES:
            for name, server in servers(profile).items():
                literal = [*server.get("env", {}).values(), *server.get("headers", {}).values()]
                if server.get("command") != "sh":
                    literal += server.get("args", [])
                with self.subTest(profile=profile, server=name):
                    self.assertFalse([value for value in literal if "$" in value])

    def test_permission_rules_name_one_tool_of_a_loaded_server(self):
        # agy matches MCP rules by exact tool name: `create_*` or a misspelled
        # server silently matches nothing, so writes would skip the prompt.
        for profile in PROFILES:
            rules = [rule for rules in settings(profile).get("permissions", {}).values()
                     for rule in rules if rule.startswith("mcp(")]
            for rule in rules:
                with self.subTest(profile=profile, rule=rule):
                    match = re.fullmatch(r"mcp\(([^/()]+)/([A-Za-z0-9_-]+)\)", rule)
                    if match is None:
                        self.fail(f"{rule} names no single MCP tool")
                    self.assertIn(match.group(1), servers(profile))


if __name__ == "__main__":
    unittest.main()
