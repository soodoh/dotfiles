# Each launcher pins one billing provider for its Claude process. The
# statusline attributes usage from the same variables, so inherited provider
# variables are always replaced or removed.

function ccp --wraps claude --description 'Claude Code on the Anthropic subscription'
    env -u ANTHROPIC_BASE_URL -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_API_KEY \
        claude (__claude_code_args) $argv
end

function ccl --wraps claude --description 'Claude Code on LLM Hub'
    for name in LLM_HUB_BASE_URL LLM_HUB_API_KEY
        if test -z "$$name"
            echo "ccl: $name is not set; load the work mise credentials" >&2
            return 1
        end
    end
    # Exported locally so the key never appears in a process argument list.
    set -lx ANTHROPIC_BASE_URL $LLM_HUB_BASE_URL
    set -lx ANTHROPIC_AUTH_TOKEN $LLM_HUB_API_KEY
    env -u ANTHROPIC_API_KEY claude (__claude_code_args) $argv
end

function ccc --wraps claude --description 'Claude Code on GitHub Copilot via the local gateway'
    # The copilot-api LaunchAgent listens on loopback without gateway keys.
    set -lx ANTHROPIC_BASE_URL http://127.0.0.1:4141
    set -lx ANTHROPIC_AUTH_TOKEN copilot-api
    set -lx CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY 1
    env -u ANTHROPIC_API_KEY claude (__claude_code_args) $argv
end
