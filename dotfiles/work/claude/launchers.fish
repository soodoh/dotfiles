# Each launcher pins one endpoint for its Claude process, and its own settings
# file (cc.settings.json, ccl.settings.json) pins the default model and how
# /model lists what that endpoint serves: a curated picker for CLIProxyAPI, whose
# catalog is too large to browse, and gateway discovery for LLM Hub. Settings
# passed this way outrank
# a model saved by /model, so each launch starts on its launcher's default. The
# statusline attributes usage from the endpoint and the session's model id, so
# inherited endpoint, key, and model variables are always replaced or removed.

function __claude_code_unset_provider
    printf '%s\n' -u ANTHROPIC_API_KEY -u ANTHROPIC_MODEL -u ANTHROPIC_SMALL_FAST_MODEL \
        -u ANTHROPIC_DEFAULT_OPUS_MODEL -u ANTHROPIC_DEFAULT_SONNET_MODEL \
        -u ANTHROPIC_DEFAULT_HAIKU_MODEL -u ANTHROPIC_DEFAULT_FABLE_MODEL \
        -u CLAUDE_CODE_SUBAGENT_MODEL -u CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY
end

function __claude_code_require --argument-names launcher
    for name in $argv[2..]
        if test -z "$$name"
            echo "$launcher: $name is not set; load the mise credentials" >&2
            return 1
        end
    end
end

# CLIProxyAPI holds the Copilot seat and the Claude subscription; the requested
# model id selects the upstream. Sessions and the opus/sonnet/haiku aliases
# default to Copilot; the picker also offers other Copilot models and the
# subscription's.
function cc --wraps claude --description 'Claude Code via CLIProxyAPI (Copilot, or the Claude subscription)'
    __claude_code_require cc CLIPROXYAPI_BASE_URL CLIPROXYAPI_API_KEY; or return 1
    set -l args (__claude_code_args ~/.config/claude-code/profile/cc.settings.json); or return 1
    # Exported locally so the key never appears in a process argument list.
    set -lx ANTHROPIC_BASE_URL (string trim --right --chars=/ -- $CLIPROXYAPI_BASE_URL)
    set -lx ANTHROPIC_AUTH_TOKEN $CLIPROXYAPI_API_KEY
    env (__claude_code_unset_provider) claude $args $argv
end

function ccl --wraps claude --description 'Claude Code on LLM Hub'
    __claude_code_require ccl LLM_HUB_BASE_URL LLM_HUB_API_KEY; or return 1
    set -l args (__claude_code_args ~/.config/claude-code/profile/ccl.settings.json); or return 1
    set -lx ANTHROPIC_BASE_URL $LLM_HUB_BASE_URL
    set -lx ANTHROPIC_AUTH_TOKEN $LLM_HUB_API_KEY
    env (__claude_code_unset_provider) claude $args $argv
end
