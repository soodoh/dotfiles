# Plain `claude` uses CLIProxyAPI from the merged ~/.claude/settings.json. ccl
# switches one session to LLM Hub: its settings outrank the user file, so it
# replaces the endpoint, default model, aliases, and curated picker (restoring
# the built-in rows plus gateway discovery). The key travels in
# ANTHROPIC_AUTH_TOKEN, which outranks the user apiKeyHelper. Inherited model
# variables are removed so the statusline attributes usage to LLM Hub.
function ccl --wraps claude --description 'Claude Code on LLM Hub'
    for name in LLM_HUB_BASE_URL LLM_HUB_API_KEY
        if test -z "$$name"
            echo "ccl: $name is not set; load the mise credentials" >&2
            return 1
        end
    end
    set -l settings (jq -c --arg url $LLM_HUB_BASE_URL \
        '.env.ANTHROPIC_BASE_URL = $url' ~/.config/claude-code/profile/ccl.settings.json); or return 1
    # Exported locally so the key never appears in a process argument list.
    set -lx ANTHROPIC_AUTH_TOKEN $LLM_HUB_API_KEY
    env -u ANTHROPIC_API_KEY -u ANTHROPIC_MODEL -u ANTHROPIC_SMALL_FAST_MODEL \
        -u ANTHROPIC_DEFAULT_FABLE_MODEL -u CLAUDE_CODE_SUBAGENT_MODEL \
        claude --settings $settings $argv
end
