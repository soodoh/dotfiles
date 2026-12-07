# Dotfiles

## Language

**Mise tool declaration**: The version requests for one named tool in a shared config, profile, or task. Each request can specify which operating systems it applies to and carry its own install options.

**Mise tool resolution**: The read-only mapping of this checkout’s declared tool version requests to the concrete versions reported by mise. It does not install tools or refresh lockfiles.

**Mise lock record**: A committed entry for one resolved tool version and its backend, with any backend options and per-platform download metadata.

**Herdr terminal control stream**: The exchange of control sequences between Herdr and the attached terminal, including mouse-mode changes, pixel reports, and status requests and replies. A status reply belongs to the oldest unanswered request that reached the terminal, whether from Herdr or from the SSH image proxy.

**SSH image lifecycle**: The progression of a Herdr pane image during an SSH attach. A newer frame may replace an unsent frame; a hidden image can retain its pixels for later reveal, while a released image needs a new upload.

**Workstation cleanup maintenance**: The macOS plan that stops user LaunchAgents, Herdr sessions, and blocking Fish shells holding pruned targets, verifies retained replacements, and refreshes stale ones afterward without mutating system daemons.

**Usage snapshot**: The versioned, credential-free file written only by the `ai-usage` service and read by SketchyBar and every agent statusline. Readers never fetch, sign in, or coordinate with each other.

**Billing provider**: The subscription or account that pays for a request, which decides whose usage a statusline shows. Claude through Copilot is Copilot usage; a harness pointed at a gateway's base URL bills that gateway, and one pointed at CLIProxyAPI bills the upstream account that serves its requested model id.

**Session title ownership**: The rule governing whether automatic naming may set or refine a Pi session’s title. Automatic naming keeps ownership across initial naming and one refinement until an explicit user rename or clear releases it permanently for that session.
