# Personal Claude Code uses only the signed-in Anthropic subscription.
function cc --wraps claude --description 'Claude Code with personal connectors'
    claude (__claude_code_args) $argv
end
