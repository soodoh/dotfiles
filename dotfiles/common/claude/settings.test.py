#!/usr/bin/env python3
"""Invariants across the merged Claude Code settings and the plugins they load."""
import json
import tomllib
import unittest
from pathlib import Path

COMMON = Path(__file__).resolve().parent
ROOT = COMMON.parents[2]
PROFILES = ("personal", "work")
ALIASES = ("ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL",
           "ANTHROPIC_DEFAULT_HAIKU_MODEL")
# Installed locations (mise.toml and the profile configs) of this checkout's plugins.
INSTALLED = {
    "~/.config/claude-code/common": COMMON,
    "~/.config/claude-code/profile": None,  # Per profile.
}


def load(path):
    return json.loads(Path(path).read_text())


def merge(base, overlay):
    """mise's `merge = true`: objects merge recursively, anything else replaces."""
    if not (isinstance(base, dict) and isinstance(overlay, dict)):
        return overlay
    return {**base, **{key: merge(base.get(key), value) for key, value in overlay.items()}}


def settings(profile):
    """The profile's settings as applied over the common layer."""
    return merge(load(COMMON / "settings.json"),
                 load(ROOT / f"dotfiles/{profile}/claude/settings.json"))


def t3_model_preferences(profile):
    """T3 Code's per-provider model order and hidden models for the profile."""
    return merge(load(ROOT / "dotfiles/common/t3/settings.json"),
                 load(ROOT / f"dotfiles/{profile}/t3/settings.json"))["providerModelPreferences"]


def plugin_servers(profile):
    """{plugin name: server names} for checkout plugins the profile loads."""
    servers = {}
    for entry in settings(profile)["env"]["CLAUDE_CODE_PLUGIN_DIRS"].split(":"):
        for prefix, source in INSTALLED.items():
            if entry.startswith(prefix + "/"):
                source = source or ROOT / f"dotfiles/{profile}/claude"
                plugin = source / entry.removeprefix(prefix + "/")
                name = load(plugin / ".claude-plugin/plugin.json")["name"]
                mcp = plugin / ".mcp.json"
                servers[name] = set(load(mcp)["mcpServers"]) if mcp.exists() else set()
    return servers


class ClaudeSettingsTests(unittest.TestCase):
    def test_endpoint_is_the_cliproxyapi_mise_exports(self):
        # Pi and ai-usage read mise's URL; Claude Code cannot expand it in settings.
        base = tomllib.loads((ROOT / "mise.toml").read_text())["env"]["CLIPROXYAPI_BASE_URL"]
        common = load(COMMON / "settings.json")
        self.assertEqual(common["env"]["ANTHROPIC_BASE_URL"], base.rstrip("/"))
        self.assertIn("CLIPROXYAPI_API_KEY", common["apiKeyHelper"])

    def test_profiles_keep_every_common_plugin(self):
        # The plugin-dir list is one string, so a profile that sets its own
        # replaces the common list instead of extending it.
        common = load(COMMON / "settings.json")
        for profile in PROFILES:
            applied = settings(profile)
            with self.subTest(profile=profile):
                self.assertEqual(applied["env"]["CLAUDE_CODE_PLUGIN_DIRS"],
                                 common["env"]["CLAUDE_CODE_PLUGIN_DIRS"])
                self.assertLessEqual(common["enabledPlugins"].items(),
                                     applied["enabledPlugins"].items())

    def test_mcp_permission_rules_name_servers_a_loaded_plugin_defines(self):
        # A rule naming a renamed plugin or server matches nothing, so its tools
        # would silently skip the prompt or denial.
        for profile in PROFILES:
            servers = plugin_servers(profile)
            self.assertTrue(any(servers.values()), profile)
            permissions = settings(profile)["permissions"]
            rules = [rule for key in ("ask", "deny") for rule in permissions.get(key, [])
                     if rule.startswith("mcp__")]
            if profile == "work":
                self.assertTrue(rules, profile)
            prefixes = {f"mcp__plugin_{plugin}_{server}__"
                        for plugin, names in servers.items() for server in names}
            for rule in rules:
                with self.subTest(profile=profile, rule=rule):
                    self.assertTrue(any(rule.startswith(prefix) for prefix in prefixes), rule)

    def test_default_models_bill_the_profile_upstream(self):
        # Subagents and background tasks resolve these aliases; the default and
        # aliases choose which CLIProxyAPI account bills a session.
        upstream = {"personal": r"claude-[a-z0-9-]+", "work": r"copilot/.+"}
        for profile in PROFILES:
            current = settings(profile)
            picker = [row["model"] for row in current["modelPicker"]["options"]]
            # The enforced default is an id or an alias the env resolves.
            default = f"ANTHROPIC_DEFAULT_{current['model'].upper()}_MODEL"
            models = {alias: current["env"][alias] for alias in ALIASES}
            if default not in ALIASES:
                models["model"] = current["model"]
            for name, model in models.items():
                with self.subTest(profile=profile, setting=name):
                    self.assertRegex(model, rf"^{upstream[profile]}$")
                    self.assertIn(model, picker)

    def test_picker_offers_every_alias_family_per_provider(self):
        # model-router points the aliases at the active model's provider using
        # these rows; a missing one leaves that alias on the other provider.
        for profile in PROFILES:
            picker = [row["model"] for row in settings(profile)["modelPicker"]["options"]]
            for provider in {model.rpartition("/")[0] for model in picker}:
                prefix = f"{provider}/" if provider else ""
                for family in ("opus", "sonnet", "haiku"):
                    with self.subTest(profile=profile, provider=provider, family=family):
                        self.assertTrue(any(model.startswith(f"{prefix}claude-{family}-")
                                            for model in picker))

    def test_personal_picker_lists_the_subscription_first(self):
        picker = [row["model"] for row in settings("personal")["modelPicker"]["options"]]
        # CLIProxyAPI routes unprefixed ids to the Claude subscription.
        subscription = [model for model in picker if "/" not in model]
        self.assertTrue(subscription)
        self.assertEqual(picker[:len(subscription)], subscription)

    def test_t3_orders_the_picker_models_and_hides_none_of_them(self):
        # T3 appends the picker to its own Claude catalog, so its order and hidden
        # list are maintained separately and go stale when the picker changes.
        for profile in PROFILES:
            picker = [row["model"] for row in settings(profile)["modelPicker"]["options"]]
            preferences = t3_model_preferences(profile)
            with self.subTest(profile=profile):
                self.assertEqual(preferences["claudeAgent"]["modelOrder"], picker)
            for provider, models in preferences.items():
                with self.subTest(profile=profile, provider=provider):
                    self.assertFalse(set(models["modelOrder"]) & set(models["hiddenModels"]))


if __name__ == "__main__":
    unittest.main()
