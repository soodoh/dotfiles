set -gx LANG en_US.UTF-8
set -gx LC_CTYPE en_US.UTF-8
set -g fish_greeting
fish_add_path --path "$HOME/.local/bin"

# Keep local secrets in ~/.config/fish/conf.d/00-secrets.fish. This repository
# intentionally does not manage that file.
set -a fish_function_path \
    ~/.config/fish/plugins/abbreviation-tips/functions \
    ~/.config/fish/custom/functions

if command -q mise
    mise activate fish | source
end

if status is-interactive
    set -gx GPG_TTY (tty)

    if test -f ~/.config/fish/plugins/abbreviation-tips/conf.d/abbr_tips.fish
        source ~/.config/fish/plugins/abbreviation-tips/conf.d/abbr_tips.fish
    end

    for file in ~/.config/fish/custom/conf.d/*.fish
        test -f "$file"; and source "$file"
    end

    if command -q fnm
        fnm env --use-on-cd --shell fish | source
    end
    if command -q starship
        starship init fish | source
    end
    if command -q zoxide
        zoxide init fish | source
    end
    if command -q atuin
        atuin init fish --disable-up-arrow | source
    end
    if command -q fzf
        fzf --fish | source
    end

    fish_hybrid_key_bindings
    if functions -q __abbr_tips_init
        __abbr_tips_init
    end

    # T3 Code hardcodes the VS Code Dark+ 16-color ANSI palette in its
    # libghostty-vt terminal drawer even with a custom app theme; apply
    # Ghostty's TokyoNight ANSI palette (0-15) via OSC 4 while letting
    # T3's Tokyo Night theme own background, foreground, and cursor.
    if test "$TERM_PROGRAM" = t3code
        set -l idx 0
        for color in \
            '#15161e' '#f7768e' '#9ece6a' '#e0af68' \
            '#7aa2f7' '#bb9af7' '#7dcfff' '#a9b1d6' \
            '#414868' '#f7768e' '#9ece6a' '#e0af68' \
            '#7aa2f7' '#bb9af7' '#7dcfff' '#c0caf5'
            printf '\e]4;%d;%s\a' $idx $color
            set idx (math $idx + 1)
        end
    end

    # Herdr is macOS-only. HERDR_ENV covers panes AND popup terminals; TMUX allows safe coexistence.
    # Command-style startup means detach returns here without a restart loop.
    if test (uname -s) = Darwin; and command -q herdr; and not set -q HERDR_ENV; and not set -q HERDR_PANE_ID; and not set -q TMUX; and not set -q VSCODE_RESOLVING_ENVIRONMENT
        if test "$TERM_PROGRAM" != vscode; and test "$TERM_PROGRAM" != zed
            # Over SSH, compress pane images and drop stale frames instead of
            # queueing every full-size frame on the slow terminal connection.
            set -l remote_attach ~/.local/share/dotfiles/dotfiles/macos/herdr/attach-over-ssh
            if set -q SSH_CONNECTION; and test -x $remote_attach
                $remote_attach
            else
                command herdr
            end
        end
    end
end
