"""Cross-field invariants of each profile's Pi model settings."""

import fnmatch
import json
import unittest
from pathlib import Path

PROFILES = Path(__file__).resolve().parents[2]
THINKING = (":off", ":minimal", ":low", ":medium", ":high", ":xhigh", ":max")


def load(layer):
    return json.loads((PROFILES / layer / "pi/agent/settings.json").read_text())


def merge(base, overlay):
    """mise's `merge = true`: objects merge recursively, anything else replaces."""
    if not (isinstance(base, dict) and isinstance(overlay, dict)):
        return overlay
    return {**base, **{key: merge(base.get(key), value) for key, value in overlay.items()}}


def settings(profile):
    """The keys mise enforces in the profile's ~/.pi/agent/settings.json."""
    return merge(load("common"), load(profile))


def enabled(settings, model):
    """Pi's matching: a `provider/id` pattern, optional thinking suffix, `*` globs."""
    for pattern in settings.get("enabledModels", []):
        base = pattern.lower()
        for suffix in THINKING:
            base = base.removesuffix(suffix)
        if fnmatch.fnmatchcase(model.lower(), base):
            return True
    return False


class PiModelSettingsTests(unittest.TestCase):
    def test_every_configured_model_is_enabled(self):
        # A default or title model outside the enabled set would escape the
        # scope that subagents and model cycling are held to.
        for profile in ("personal", "work"):
            applied = settings(profile)
            models = [f"{applied['defaultProvider']}/{applied['defaultModel']}"]
            models += applied.get("autoSessionName", {}).get("titleModel", [])
            for model in models:
                with self.subTest(profile=profile, model=model):
                    self.assertTrue(enabled(applied, model))

    def test_subagents_are_held_to_the_enabled_models(self):
        for profile in ("personal", "work"):
            scope = settings(profile).get("subagents", {}).get("modelScope", {})
            with self.subTest(profile=profile):
                self.assertTrue(scope.get("enforce") and scope.get("strict"))
                # Any other entry (a glob or `inherit`) could widen the scope.
                self.assertEqual(set(scope.get("allow", [])), {"scoped"})

    def test_pi_never_uses_the_claude_subscription(self):
        # Through CLIProxyAPI, an unprefixed `claude-*` id bills the Claude
        # subscription, which is reserved for Claude Code.
        for profile in ("personal", "work"):
            for pattern in settings(profile).get("enabledModels", []):
                with self.subTest(profile=profile, model=pattern):
                    self.assertFalse(enabled({"enabledModels": [pattern]}, "cliproxyapi/claude-opus-5-5"))
                    self.assertFalse(pattern.lower().startswith("cliproxyapi/claude"))


if __name__ == "__main__":
    unittest.main()
