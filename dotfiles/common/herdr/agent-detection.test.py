"""Behavioral tests for dotfiles/common/herdr/agent-detection.py."""

import importlib.util
import os
import re
import tempfile
import tomllib
import unittest
from pathlib import Path
from unittest import mock

MODULE_PATH = Path(__file__).resolve().with_name("agent-detection.py")
SPEC = importlib.util.spec_from_file_location("agent_detection", MODULE_PATH)
assert SPEC and SPEC.loader
agent_detection = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(agent_detection)

RULE = "\u2500" * 58


def screen(*lines):
    return "\n".join(lines)

MINIMAL_AGY_MANIFEST = """\
id = "agy"
version = "2026.10.05.1"
min_engine_version = 1

[[rules]]
id = "permission_prompt"
state = "blocked"
priority = 300
region = "bottom_non_empty_lines(2)"
visible_blocker = true
contains = ["navigate", "tab amend"]

[[rules]]
id = "legacy_permission_prompt"
state = "blocked"
priority = 270
region = "whole_recent"
visible_blocker = true
contains = ["requesting permission for:"]

[[rules]]
id = "esc_cancel_footer_working"
state = "working"
priority = 110
region = "bottom_non_empty_lines(2)"
visible_working = true
regex = ['(?m)^\\s*─{3,}\\s*esc to cancel\\b']

[[rules]]
id = "spinner_working"
state = "working"
priority = 100
region = "bottom_non_empty_lines(12)"
visible_working = true
line_regex = ['^\\s*[\\u2801-\\u28FF]+\\s+\\S']
"""

MINIMAL_CLAUDE_MANIFEST = r"""id = "claude"
version = "2026.10.11.1"
min_engine_version = 2

[[rules]]
id = "background_mcp_task_working"
state = "working"
priority = 965
region = "bottom_non_empty_lines(12)"
visible_working = true
regex = ['(?m)^[\x{002A}\x{00B7}\x{2722}\x{2736}\x{273B}\x{273D}][ \t]+\S[^\n]*?(?:\n[ \t]+[^\n]*?){0,3}·(?:[ \t]+|\n[ \t]*)[1-9]\d*(?:[ \t]+|\n[ \t]*)MCP(?:[ \t]+|\n[ \t]*)tasks?(?:[ \t]+|\n[ \t]*)still(?:[ \t]+|\n[ \t]*)running[ \t]*$']
not = [{ contains = ["do you want to proceed?"] }, { contains = ["esc to cancel"] }]
"""

CLAUDE_STATUS = "  Opus 5.5 (61%)   high   main   15.0%/1.0M"


def generated_rule(manifest_text, agent, rule_id):
    rendered = agent_detection.render(manifest_text, agent=agent)
    assert rendered is not None
    parsed = tomllib.loads(rendered)
    return next(rule for rule in parsed["rules"] if rule["id"] == rule_id), parsed


def collect_regexes(node):
    patterns = []
    for key in ("regex", "line_regex"):
        patterns.extend(agent_detection.as_list(node.get(key)))
    for key in ("any", "all", "not"):
        for child in node.get(key) or []:
            patterns.extend(collect_regexes(child))
    return patterns


class AgyDetectionTests(unittest.TestCase):
    def test_generated_rule_matches_idle_prompt_with_pending_background_work(self):
        rule, parsed = generated_rule(MINIMAL_AGY_MANIFEST, "agy", agent_detection.AGY_RULE_ID)

        blocked_min = min(r["priority"] for r in parsed["rules"] if r["state"] == "blocked")
        upstream_working_min = min(
            r["priority"]
            for r in parsed["rules"]
            if r["state"] == "working" and r["id"] != agent_detection.AGY_RULE_ID
        )
        self.assertLess(rule["priority"], upstream_working_min)
        self.assertLess(rule["priority"], blocked_min)

        screens = {
            "background shell with 2-line statusline": screen(
                RULE,
                ">",
                RULE,
                "  \u25cf [00:26:25] sleep 30 # normal-bg running",
                RULE,
                "Gemini 4 Neon (High) (48%) | high | main",
                "8.5%/1.0M",
            ),
            "workflow and overflow with 1-line statusline": screen(
                RULE,
                ">",
                RULE,
                "  \u2191 1 more",
                "  \u25cf [00:31:34] Probe workflow UI rendering running",
                "  \u25cf [00:31:33] 10m timer running",
                "  \u2193 2 more",
                RULE,
                "Gemini 4 Neon (High) (48%) | high | main | 14.1%/1.0M",
            ),
            "subagent row with custom statusline": screen(
                RULE,
                ">",
                RULE,
                '  \u25cf Agent(research: Subagent UI Probe) \u00b7 Gemini 3.5 Flas...  "Read... \u00b7 1s',
                RULE,
                "Gemini 4 Neon (High) (48%) | high | main | 12.6%/1.0M",
            ),
            "built-in footer without panel": screen(
                RULE,
                ">",
                RULE,
                "? for shortcuts \u00b7 2 task(s) \u00b7 /tasks",
            ),
        }
        for name, sample in screens.items():
            with self.subTest(case=name):
                self.assertTrue(agent_detection.predicate_matches(rule, sample))

    def test_generated_rule_ignores_idle_screens_and_conversation_quotes_above_prompt(self):
        rule, _ = generated_rule(MINIMAL_AGY_MANIFEST, "agy", agent_detection.AGY_RULE_ID)

        non_working = {
            "plain idle with custom statusline": screen(
                "\u25cf Ran 4 commands, killed 1 task (ctrl+o to expand)",
                RULE,
                ">",
                RULE,
                "Gemini 4 Neon (High) (48%) | high | main",
                "7.6%/1.0M",
            ),
            "plain idle with built-in footer": screen(
                RULE,
                ">",
                RULE,
                "? for shortcuts",
            ),
            "conversation quoting a task panel above the prompt box": screen(
                RULE,
                "  \u25cf [00:31:34] sleep 30 running",
                RULE,
                RULE,
                ">",
                RULE,
                "Gemini 4 Neon (High) (48%) | high | main",
            ),
            "conversation quoting a subagent row right above prompt border": screen(
                RULE,
                "  \u25cf Agent(research: Probe) \u00b7 Gemini 3.5 Flas... \u00b7 1s",
                RULE,
                ">",
                RULE,
                "Gemini 4 Neon (High) (48%) | high | main",
            ),
            "conversation quoting built-in task footer above the prompt box": screen(
                "Example footer: ? for shortcuts \u00b7 1 task(s) \u00b7 /tasks",
                RULE,
                ">",
                RULE,
                "Gemini 4 Neon (High) (48%) | high | main",
            ),
        }
        for name, sample in non_working.items():
            with self.subTest(case=name):
                self.assertFalse(agent_detection.predicate_matches(rule, sample))

    def test_generated_regexes_avoid_lookaround_unsupported_by_rust_regex(self):
        rule, _ = generated_rule(MINIMAL_AGY_MANIFEST, "agy", agent_detection.AGY_RULE_ID)
        for pattern in collect_regexes(rule):
            self.assertIsNone(re.search(r"\(\?[<!=]", pattern), pattern)

    def test_retires_override_once_upstream_matches_background_tasks_and_subagents(self):
        upstream_fixed = MINIMAL_AGY_MANIFEST + """
[[rules]]
id = "upstream_bg_tasks"
state = "working"
priority = 95
region = "bottom_non_empty_lines(12)"
visible_working = true
any = [
  { line_regex = ['^\\s*●\\s+(?:\\[\\d{2}:\\d{2}:\\d{2}\\]\\s+\\S.*\\s+running|Agent\\()'] },
  { line_regex = ['[1-9]\\d*\\s+task\\(s\\)\\s*·\\s*/tasks'] },
]
"""
        self.assertIsNone(agent_detection.render(upstream_fixed, agent="agy"))

    def test_does_not_retire_when_upstream_only_matches_footer_without_panel(self):
        # Custom statuslines hide the built-in footer, so a footer-only upstream rule
        # still misses background tasks and subagents in the panel.
        footer_only = MINIMAL_AGY_MANIFEST + """
[[rules]]
id = "upstream_footer_only"
state = "working"
priority = 95
region = "bottom_non_empty_lines(2)"
visible_working = true
line_regex = ['[1-9]\\d*\\s+task\\(s\\)\\s*·\\s*/tasks']
"""
        self.assertIsNotNone(agent_detection.render(footer_only, agent="agy"))


class ClaudeDetectionTests(unittest.TestCase):
    def rule(self):
        rule, _ = generated_rule(MINIMAL_CLAUDE_MANIFEST, "claude", agent_detection.CLAUDE_RULE_ID)
        return rule

    def test_generated_rule_matches_idle_prompt_with_pending_background_work(self):
        rule = self.rule()
        screens = {
            "turn-end shell line": "✻ Worked for 3m 12s · 1 shell still running",
            "footer count of shells": screen(
                "✻ Worked for 3m 12s", RULE, "❯ ", RULE, CLAUDE_STATUS,
                "  ⏵⏵ accept edits on · 1 shell · ↓ to manage",
            ),
            "footer count of mixed tasks above the agent panel": screen(
                "✻ Worked for 41s", RULE, "❯ ", RULE, CLAUDE_STATUS,
                "  ⏵⏵ bypass permissions on · 3 background tasks · ↓ to manage",
                "",
                "  ⏺ main",
                "  ◯ general-purpose  Research agent         11s · ↓ 46.0k tokens",
            ),
            "footer count without a permission mode": screen(
                RULE, "❯ ", RULE, "  1 monitor · ↓ to manage",
            ),
        }
        for name, sample in screens.items():
            with self.subTest(case=name):
                self.assertTrue(agent_detection.predicate_matches(rule, sample))

    def test_generated_rule_ignores_idle_screens_and_permission_prompts(self):
        rule = self.rule()
        non_working = {
            "plain idle": screen(
                "✻ Worked for 5s", RULE, "❯ ", RULE, CLAUDE_STATUS,
                "  ⏵⏵ bypass permissions on",
            ),
            "permission prompt while background work runs": screen(
                " Bash command", " Do you want to proceed?", " ❯ 1. Yes", "   2. No",
                " Esc to cancel",
                "  ⏵⏵ accept edits on · 1 shell · ↓ to manage",
            ),
        }
        for name, sample in non_working.items():
            with self.subTest(case=name):
                self.assertFalse(agent_detection.predicate_matches(rule, sample))

    def test_generated_regexes_avoid_lookaround_unsupported_by_rust_regex(self):
        for pattern in collect_regexes(self.rule()):
            self.assertIsNone(re.search(r"\(\?[<!=]", pattern), pattern)


class ReconcileTests(unittest.TestCase):
    def test_reconcile_writes_retires_and_preserves_hand_written_override(self):
        with tempfile.TemporaryDirectory() as tmp:
            env = {
                **os.environ,
                "XDG_STATE_HOME": f"{tmp}/state",
                "XDG_CONFIG_HOME": f"{tmp}/config",
            }
            with mock.patch.dict(os.environ, env, clear=True):
                remote = agent_detection.remote_path("agy")
                override = agent_detection.override_path("agy")
                remote.parent.mkdir(parents=True)
                remote.write_text(MINIMAL_AGY_MANIFEST)

                self.assertTrue(agent_detection.reconcile("agy"))
                self.assertTrue(override.exists())
                self.assertTrue(override.read_text().startswith(agent_detection.HEADER))
                # Idempotent second run reports no change.
                self.assertFalse(agent_detection.reconcile("agy"))

                # Broken upstream removes our generated override rather than keeping a stale one.
                remote.write_text("id = 'agy'\n")
                self.assertTrue(agent_detection.reconcile("agy"))
                self.assertFalse(override.exists())

                # Hand-written override without HEADER is never replaced.
                remote.write_text(MINIMAL_AGY_MANIFEST)
                override.parent.mkdir(parents=True, exist_ok=True)
                override.write_text("# hand-written\n")
                with self.assertRaises(SystemExit):
                    agent_detection.reconcile("agy")

    def test_claude_derivation_and_retirement_still_work(self):
        rendered = agent_detection.render(MINIMAL_CLAUDE_MANIFEST, agent="claude")
        assert rendered is not None
        parsed = tomllib.loads(rendered)
        ids = [rule["id"] for rule in parsed["rules"]]
        self.assertIn(agent_detection.CLAUDE_RULE_ID, ids)
        self.assertIsNone(agent_detection.render(rendered, agent="claude"))


if __name__ == "__main__":
    unittest.main()
