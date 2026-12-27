#!/usr/bin/env python3
"""Invariants across Freehand's merged config and the harnesses it mirrors."""
import json
import tomllib
import unittest
from pathlib import Path

COMMON = Path(__file__).resolve().parent
ROOT = COMMON.parents[2]
PROFILES = ("personal", "work")
# mcp-remote expands ${VAR} in the values of these flags itself.
MCP_REMOTE_EXPANDING_FLAGS = {"--header", "--static-oauth-client-info"}


def load(path):
    return json.loads((ROOT / path).read_text())


def merge(base, overlay):
    """mise's `merge = true`: objects merge recursively, anything else replaces."""
    if not (isinstance(base, dict) and isinstance(overlay, dict)):
        return overlay
    return {**base, **{key: merge(base.get(key), value) for key, value in overlay.items()}}


def config(profile):
    return merge(load("dotfiles/common/freehand/config.json"),
                 load(f"dotfiles/{profile}/freehand/config.json"))


def connection(profile):
    current = config(profile)
    return current["connections"][current["active_connection"]]


def claude_servers(profile):
    """Names of the MCP servers Claude Code is configured to load."""
    names = set()
    for source in ("common", profile):
        names |= set(load(f"dotfiles/{source}/claude/plugin/.mcp.json")["mcpServers"])
    workspace = ROOT / f"dotfiles/{profile}/claude/workspace-mcp.json"
    if workspace.exists():
        names |= set(load(workspace)["mcpServers"])
    denied = load(f"dotfiles/{profile}/claude/settings.json").get("deniedMcpServers", [])
    return names - {rule["serverName"].rpartition(":")[2] for rule in denied}


class FreehandConfigTests(unittest.TestCase):
    def test_gateway_is_the_cliproxyapi_mise_exports(self):
        # Freehand cannot expand variables in api_base.
        base = tomllib.loads((ROOT / "mise.toml").read_text())["env"]["CLIPROXYAPI_BASE_URL"]
        for profile in PROFILES:
            with self.subTest(profile=profile):
                self.assertEqual(config(profile)["gateway"]["api_base"], base.rstrip("/") + "/v1")

    def test_connection_describes_the_active_gateway(self):
        # Freehand ignores a connection's model list when its gateway differs from
        # the session's, and /model then lists every model CLIProxyAPI serves.
        for profile in PROFILES:
            with self.subTest(profile=profile):
                self.assertEqual(connection(profile)["config"]["gateway"], config(profile)["gateway"])

    def test_models_bill_the_profiles_accounts(self):
        # Unprefixed ids would bill the ChatGPT or Claude subscription, and work
        # must not reach the personal OpenRouter account.
        for profile in PROFILES:
            picker = load(f"dotfiles/{profile}/claude/settings.json")["modelPicker"]["options"]
            copilot = {row["model"] for row in picker if row["model"].startswith("copilot/")}
            for model in connection(profile)["models"]:
                with self.subTest(profile=profile, model=model):
                    self.assertTrue(model in copilot or
                                    (profile == "personal" and model.startswith("openrouter/")))

    def test_every_model_has_a_window_within_claude_codes_cap(self):
        # Freehand's tables miss dotted Claude ids and Copilot's price-tier caps;
        # without a window it summarizes only after the provider reports an overflow.
        caps = load("dotfiles/common/claude/settings.json")["modelSettings"]
        for profile in PROFILES:
            current = config(profile)
            self.assertIn(current["model"], connection(profile)["models"])
            for model in connection(profile)["models"]:
                window = current["model_options"].get(model, {}).get("context_window", 0)
                with self.subTest(profile=profile, model=model):
                    self.assertGreater(window, 0)
                    if model in caps:
                        self.assertEqual(window, caps[model]["autoCompactWindow"])

    def test_mcp_servers_match_claude_code(self):
        # Heimdall reaches Claude through ACM's plugin instead of these files.
        for profile, extra in (("personal", set()), ("work", {"heimdall"})):
            with self.subTest(profile=profile):
                self.assertEqual(set(config(profile)["mcp_servers"]), claude_servers(profile) | extra)

    def test_mcp_variables_sit_where_they_are_expanded(self):
        # Freehand does not expand url, command, or args, nor ${NAME:-default}: there
        # the text would reach the server as typed.
        for profile in PROFILES:
            for name, server in config(profile)["mcp_servers"].items():
                args = server.get("args", [])
                if server.get("command") == "sh":
                    args = []
                elif server.get("command") == "mcp-remote":
                    args = [arg for flag, arg in zip(["", *args], args)
                            if flag not in MCP_REMOTE_EXPANDING_FLAGS]
                literal = [server.get("url", ""), server.get("command", ""), *args]
                expanded = [*server.get("env", {}).values(), *server.get("headers", {}).values()]
                with self.subTest(profile=profile, server=name):
                    self.assertFalse([value for value in literal if "$" in value])
                    self.assertFalse([value for value in expanded if ":-" in value])


if __name__ == "__main__":
    unittest.main()
