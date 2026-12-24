# Personal services

Read `~/.agents/ynab.md` before making any YNAB mutation. It defines the shared YNAB write workflow for Pi, Claude, and agy.

# Subagent code review

Read-only `reviewer` subagents in Pi have no shell or `git` tool, and `watchdog_diff` only inspects uncommitted working-tree changes. When reviewing a committed range (`<base>...HEAD`) with `reviewer` subagents:

1. Materialize the committed diff to a temp file before spawning subagents — use the repo's diff helper if one is configured, otherwise write `git diff --stat <base>...HEAD` and `git diff <base>...HEAD` (excluding noisy lockfiles and generated files) to `DIFF_FILE=$(mktemp /tmp/code-review.XXXXXX)` (keep `XXXXXX` at the end for BSD/macOS `mktemp`).
2. Spawn parallel review axes together via `subagent({ tasks: [{ agent: "reviewer", task: "..." }, ...] })`.
3. Pass each `reviewer` subagent the temp diff path, commit list (`git log <base>..HEAD --oneline`), and any excluded paths, instructing it to `read` the diff file first instead of using `watchdog_diff` or crawling the repository.
4. Remove the temp diff file (and its temp directory, if created) after aggregating the reports.
