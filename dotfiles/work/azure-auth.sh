#!/usr/bin/env bash
# Keeps the isolated Azure CLI profiles signed in. Sign-in frequency policy
# expires their refresh tokens and only an interactive sign-in renews them, so
# this detects expiry and asks to sign in before agents and tests start failing.
#
#   check   report each profile; exit 1 if any needs to sign in
#   login   sign in to the named profiles, or to every expired one
#   prompt  (launchd) ask in a dialog when a profile has expired
set -euo pipefail

# macOS ships bash 3.2: no mapfile, and empty arrays fail under `set -u`.
profiles="dev prod"
state_dir=${XDG_STATE_HOME:-$HOME/.local/state}/azure-auth
snooze_file=$state_dir/snooze-until
lock_dir=$state_dir/login.lock
snooze_seconds=3600
# Leave an unattended dialog or browser sign-in pending for at most this long.
dialog_seconds=600
login_seconds=300
# Skip the dialog while the user is away; the next run asks again.
idle_seconds=600

usage() {
  printf 'usage: %s check | login [dev|prod]... | prompt\n' "${0##*/}" >&2
  exit 64
}

tenant_for() {
  case $1 in
    dev) printf '%s' "${AZURE_DEV_TENANT_ID:?Load the work mise environment}" ;;
    prod) printf '%s' "${AZURE_PROD_TENANT_ID:?Load the work mise environment}" ;;
    *) usage ;;
  esac
}

# launchd appends stderr to a log file without timestamps; one dated line per
# event keeps that log readable and small.
log() {
  printf '%s %s\n' "$(date '+%Y-%m-%dT%H:%M:%S%z')" "$*" >&2
}

az_profile() {
  local profile=$1
  shift
  AZURE_CONFIG_DIR="$HOME/.azure/$profile/.azure" az "$@"
}

# Returns 0 when signed in, 1 when Azure CLI asks for `az login`, and 2 for
# anything else (such as a network failure), which must not trigger a prompt.
probe() {
  local profile=$1 error summary
  if error=$(az_profile "$profile" account get-access-token \
    --tenant "$(tenant_for "$profile")" --output none 2>&1); then
    return 0
  fi
  [[ $error == *"az login"* ]] && return 1
  # Unexpected failures dump a full traceback; its last ERROR line names the
  # cause (for example, the proxy or DNS failure).
  summary=$(grep '^ERROR: ' <<<"$error" | tail -n 1 || true)
  log "$profile: token check failed: ${summary:-$(head -n 1 <<<"$error")}"
  return 2
}

# Prints the profiles that need to sign in, separated by spaces.
expired_profiles() {
  local profile status expired=
  for profile in $profiles; do
    status=0
    probe "$profile" || status=$?
    if ((status == 1)); then expired="${expired:+$expired }$profile"; fi
  done
  printf '%s' "$expired"
}

acquire_lock() {
  mkdir -p "$state_dir"
  if ! mkdir "$lock_dir" 2>/dev/null; then
    local owner
    owner=$(cat "$lock_dir/pid" 2>/dev/null || true)
    if [[ -n $owner ]] && kill -0 "$owner" 2>/dev/null; then return 1; fi
    rm -rf "$lock_dir"
    mkdir "$lock_dir" || return 1
  fi
  printf '%s\n' "$$" >"$lock_dir/pid"
  trap 'rm -rf "$lock_dir"' EXIT
}

with_timeout() {
  local seconds=$1 pid watchdog status=0
  shift
  "$@" &
  pid=$!
  (
    sleep "$seconds" &
    trap 'kill $! 2>/dev/null' TERM
    wait $! && kill "$pid" 2>/dev/null
  ) &
  watchdog=$!
  wait "$pid" || status=$?
  kill "$watchdog" 2>/dev/null || true
  wait "$watchdog" 2>/dev/null || true
  return "$status"
}

login_profile() {
  local profile=$1 subscription
  # Signing in can change the default subscription the MCP servers rely on.
  subscription=$(az_profile "$profile" account show --query id --output tsv 2>/dev/null || true)
  log "Signing in to the $profile Azure profile in the browser..."
  # Run az as the timed process itself so a timeout stops it. Without a
  # terminal on stdin, az also skips its interactive subscription picker.
  with_timeout "$login_seconds" env AZURE_CONFIG_DIR="$HOME/.azure/$profile/.azure" \
    az login --tenant "$(tenant_for "$profile")" --output none </dev/null || return
  if [[ -n $subscription ]]; then
    az_profile "$profile" account set --subscription "$subscription"
  fi
}

login() {
  local requested="$*" profile failed=0
  if [[ -z $requested ]]; then
    requested=$(expired_profiles)
    if [[ -z $requested ]]; then
      printf 'All Azure profiles are signed in.\n' >&2
      return 0
    fi
  fi
  for profile in $requested; do tenant_for "$profile" >/dev/null; done
  if ! acquire_lock; then
    printf 'error: another Azure sign-in is already in progress\n' >&2
    return 75
  fi
  for profile in $requested; do
    login_profile "$profile" || failed=1
  done
  rm -f "$snooze_file"
  return "$failed"
}

check() {
  local profile status any_expired=0
  for profile in $profiles; do
    status=0
    probe "$profile" || status=$?
    case $status in
      0) printf '%s: signed in\n' "$profile" ;;
      1) printf '%s: sign-in required\n' "$profile"; any_expired=1 ;;
      *) printf '%s: unknown (token check failed)\n' "$profile" ;;
    esac
  done
  return "$any_expired"
}

idle_time() {
  command -v ioreg >/dev/null 2>&1 || { printf '0'; return; }
  ioreg -c IOHIDSystem | awk '/HIDIdleTime/ { print int($NF / 1000000000); exit }'
}

ask() {
  osascript - "$1" "$dialog_seconds" <<'APPLESCRIPT'
on run argv
  activate
  set reply to display dialog (item 1 of argv) with title "Azure sign-in" buttons {"Later", "Sign in"} default button "Sign in" with icon caution giving up after ((item 2 of argv) as integer)
  if gave up of reply then return "timeout"
  return button returned of reply
end run
APPLESCRIPT
}

prompt() {
  local now expired answer
  now=$(date +%s)
  if [[ -f $snooze_file ]] && ((now < $(cat "$snooze_file"))); then return 0; fi
  expired=$(expired_profiles)
  [[ -n $expired ]] || return 0
  if (($(idle_time) > idle_seconds)); then return 0; fi
  if [[ -d $lock_dir ]] && kill -0 "$(cat "$lock_dir/pid" 2>/dev/null)" 2>/dev/null; then
    return 0
  fi

  answer=$(ask "Your Azure CLI sign-in expired for ${expired// / and }. Agents, Azure MCP servers, and local tests that use it will fail until you sign in again.")
  case $answer in
    "Sign in") login "$expired" ;;
    Later)
      mkdir -p "$state_dir"
      printf '%s\n' "$((now + snooze_seconds))" >"$snooze_file"
      ;;
  esac
}

case ${1:-} in check | login | prompt) ;; *) usage ;; esac
for profile in $profiles; do tenant_for "$profile" >/dev/null; done

case $1 in
  check) check ;;
  login) shift; login "$@" ;;
  prompt) prompt ;;
esac
