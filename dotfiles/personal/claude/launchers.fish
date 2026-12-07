# Personal Claude Code uses only the signed-in Anthropic subscription, never a
# gateway: endpoint, key, and model overrides a shell may hold are removed.
function cc --wraps claude --description 'Claude Code with personal connectors'
    env -u ANTHROPIC_BASE_URL -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_API_KEY \
        -u ANTHROPIC_MODEL -u ANTHROPIC_SMALL_FAST_MODEL \
        -u ANTHROPIC_DEFAULT_OPUS_MODEL -u ANTHROPIC_DEFAULT_SONNET_MODEL \
        -u ANTHROPIC_DEFAULT_HAIKU_MODEL -u ANTHROPIC_DEFAULT_FABLE_MODEL \
        -u CLAUDE_CODE_SUBAGENT_MODEL -u CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY \
        claude (__claude_code_args) $argv
end
