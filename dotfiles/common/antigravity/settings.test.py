#!/usr/bin/env python3
"""Invariants across agy's merged settings and MCP servers that agy itself does not check."""
import json
import re
import unittest
from pathlib import Path

COMMON = Path(__file__).resolve().parent
ROOT = COMMON.parents[2]
PROFILES = ("personal", "work")
LINUX_MCP = ROOT / "dotfiles/linux/antigravity/mcp_config.json"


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


MCP_REMOTE_EXPANDING_FLAGS = {"--header", "--static-oauth-client-info"}


def non_expanding_args(server):
    """Args passed literally without shell or mcp-remote ${VAR} expansion."""
    command = server.get("command")
    args = server.get("args", [])
    if command == "sh":
        return []
    if command == "mcp-remote":
        literal = []
        skip_next = False
        for arg in args:
            if skip_next:
                skip_next = False
                continue
            if arg in MCP_REMOTE_EXPANDING_FLAGS:
                skip_next = True
                continue
            literal.append(arg)
        return literal
    return args


class AgyMcpTests(unittest.TestCase):
    def test_values_need_no_expansion(self):
        # agy passes env, headers, and args literally ("${HOME}" stays as typed);
        # only a shell command or mcp-remote's --header / --static-oauth-client-info
        # flags can expand variables from the inherited environment.
        layers = [
            *((profile, servers(profile)) for profile in PROFILES),
            ("linux", load(LINUX_MCP)["mcpServers"]),
        ]
        for layer, layer_servers in layers:
            for name, server in layer_servers.items():
                literal = [
                    *server.get("env", {}).values(),
                    *server.get("headers", {}).values(),
                    *non_expanding_args(server),
                ]
                with self.subTest(layer=layer, server=name):
                    self.assertFalse([value for value in literal if "$" in value])

    def test_work_workspace_servers_match_claude_and_pi(self):
        # All three harnesses share the same Google OAuth client, callback port,
        # endpoints, and scopes for the five Workspace servers.
        claude = load(ROOT / "dotfiles/work/claude/workspace-mcp.json")["mcpServers"]
        pi = {
            name: server
            for name, server in load(ROOT / "dotfiles/work/pi/agent/mcp.json")["mcpServers"].items()
            if name.startswith("gws-")
        }
        agy = {name: server for name, server in servers("work").items() if name.startswith("gws-")}
        self.assertEqual(set(agy), set(claude))
        self.assertEqual(set(pi), set(claude))
        for name, expected in claude.items():
            with self.subTest(server=name):
                self.assertEqual(pi[name]["url"], expected["url"])
                self.assertEqual(pi[name]["oauth"]["clientId"], expected["oauth"]["clientId"])
                self.assertEqual(pi[name]["oauth"]["callbackPort"], expected["oauth"]["callbackPort"])
                self.assertEqual(pi[name]["oauth"]["scope"], expected["oauth"]["scopes"])

                args = agy[name]["args"]
                self.assertEqual(agy[name]["command"], "mcp-remote")
                self.assertEqual(args[0], expected["url"])
                self.assertEqual(args[1], str(expected["oauth"]["callbackPort"]))
                client_info = json.loads(args[args.index("--static-oauth-client-info") + 1])
                client_meta = json.loads(args[args.index("--static-oauth-client-metadata") + 1])
                self.assertEqual(client_info["client_id"], expected["oauth"]["clientId"])
                self.assertEqual(client_info["client_secret"], "${GWS_MCP_CLIENT_SECRET}")
                self.assertEqual(client_meta["scope"], expected["oauth"]["scopes"])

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
