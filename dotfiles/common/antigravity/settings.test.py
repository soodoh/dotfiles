#!/usr/bin/env python3
"""Invariants across agy's merged settings and MCP servers that agy itself does not check."""
import json
import re
import tomllib
import unittest
from pathlib import Path

COMMON = Path(__file__).resolve().parent
ROOT = COMMON.parents[2]
PROFILES = ("personal", "work")
MODEL_URL = "gemini-api://"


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


def catalog(profile):
    """Custom models: accounts CLIProxyAPI serves under a prefix agy doesn't know."""
    return settings(profile).get("customModelsConfig", {}).get("customModels", {}).values()


class AgySettingsTests(unittest.TestCase):
    def test_default_model_is_one_agy_and_the_statusline_can_resolve(self):
        # agy selects and saves models by label, and the statusline maps the label
        # back to the requested id: a custom model's from its URL, a built-in
        # one's from its "<Name> (<Effort>)" form. Anything else bills unseen.
        for profile in PROFILES:
            labels = [entry["label"] for entry in catalog(profile)]
            default = settings(profile)["model"]
            with self.subTest(profile=profile):
                self.assertEqual(len(labels), len(set(labels)))
                if default not in labels:
                    self.assertRegex(default, r"^Gemini [^()]+ \((Low|Medium|High|XHigh|Max)\)$")

    def test_model_urls_carry_only_the_requested_id(self):
        # agy sends everything after the scheme as the model id to
        # GOOGLE_GEMINI_BASE_URL, so an endpoint here becomes part of the id.
        for profile in PROFILES:
            for entry in catalog(profile):
                with self.subTest(profile=profile, label=entry["label"]):
                    self.assertTrue(entry["modelName"].startswith(MODEL_URL))
                    model = entry["modelName"].removeprefix(MODEL_URL)
                    self.assertRegex(model, r"^[a-z0-9-]+/[a-z0-9.-]+$")

    def test_gemini_key_only_travels_with_the_cliproxyapi_endpoint(self):
        # The CLIProxyAPI key is exported as GEMINI_API_KEY to every process;
        # pairing it with the proxy's base URL keeps it from reaching Google.
        env = tomllib.loads((ROOT / "mise.toml").read_text())["env"]
        credentials = tomllib.loads(
            (ROOT / "dotfiles/common/mise/credentials.toml").read_text())["env"]
        self.assertIn("env.CLIPROXYAPI_BASE_URL", env["GOOGLE_GEMINI_BASE_URL"])
        self.assertIn("env.CLIPROXYAPI_API_KEY", credentials["GEMINI_API_KEY"])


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
