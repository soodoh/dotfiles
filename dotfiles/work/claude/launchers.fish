# Plain `claude` uses CLIProxyAPI from the merged ~/.claude/settings.json. ccl
# switches one session to LLM Hub via the shared work executable (also used as
# T3 Code's LLM Hub Claude binaryPath).
function ccl --wraps claude --description 'Claude Code on LLM Hub'
    ~/.config/claude-code/profile/ccl $argv
end
