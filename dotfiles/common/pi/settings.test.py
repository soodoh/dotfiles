"""Cross-field invariants of each profile's Pi model settings."""

import fnmatch
import json
import unittest
from pathlib import Path

PROFILES = Path(__file__).resolve().parents[2]
THINKING = (":off", ":minimal", ":low", ":medium", ":high", ":xhigh", ":max")


def load(profile, name):
    path = PROFILES / profile / "pi/agent" / name
    return json.loads(path.read_text()) if path.exists() else {}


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
            settings = load(profile, "settings.json")
            models = [f"{settings['defaultProvider']}/{settings['defaultModel']}"]
            models += settings.get("autoSessionName", {}).get("titleModel", [])
            for model in models:
                with self.subTest(profile=profile, model=model):
                    self.assertTrue(enabled(settings, model))

    def test_subagents_are_held_to_the_enabled_models(self):
        for profile in ("personal", "work"):
            scope = load(profile, "settings.json").get("subagents", {}).get("modelScope", {})
            with self.subTest(profile=profile):
                self.assertTrue(scope.get("enforce") and scope.get("strict"))
                # Any other entry (a glob or `inherit`) could widen the scope.
                self.assertEqual(set(scope.get("allow", [])), {"scoped"})

    def test_enabled_copilot_models_are_capped_at_copilots_prompt_limit(self):
        # CLIProxyAPI's catalog overstates Copilot context windows; an enabled
        # model without a cap would compact too late and fail upstream.
        settings = load("work", "settings.json")
        overrides = (
            load("work", "models.json")
            .get("providers", {})
            .get("cliproxyapi", {})
            .get("modelOverrides", {})
        )
        for pattern in settings["enabledModels"]:
            provider, _, model = pattern.partition("/")
            if provider == "cliproxyapi" and model.startswith("copilot/"):
                with self.subTest(model=model):
                    self.assertIn("contextWindow", overrides.get(model, {}))


if __name__ == "__main__":
    unittest.main()
