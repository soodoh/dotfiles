#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/bin"

# Each fake records its calls; behavior comes from FAKE_* variables.
cat >"$work/bin/az" <<'EOF'
#!/usr/bin/env bash
profile=$(basename "$(dirname "$AZURE_CONFIG_DIR")")
printf '%s %s\n' "$profile" "$*" >>"$FAKE_DIR/az.log"
case "$1 $2" in
  "account get-access-token")
    if [[ -n ${FAKE_OFFLINE:-} ]]; then
      printf 'ERROR: HTTPSConnectionPool: Max retries exceeded\n' >&2
      exit 1
    fi
    if [[ " ${FAKE_EXPIRED:-} " == *" $profile "* ]]; then
      printf 'ERROR: AADSTS70043: The refresh token has expired.\nTo re-authenticate, please run:\naz login --tenant x\n' >&2
      exit 1
    fi
    ;;
  "account show") printf 'subscription-%s\n' "$profile" ;;
esac
EOF
cat >"$work/bin/osascript" <<'EOF'
#!/usr/bin/env bash
cat >/dev/null
printf '%s\n' "$2" >>"$FAKE_DIR/dialogs.log"
printf '%s\n' "$FAKE_ANSWER"
EOF
cat >"$work/bin/ioreg" <<'EOF'
#!/usr/bin/env bash
printf '    |   "HIDIdleTime" = %s\n' "${FAKE_IDLE_NS:-0}"
EOF
chmod 0755 "$work/bin/"*

# Runs the script in a fresh home and state; leaves logs in $FAKE_DIR.
run() {
  FAKE_DIR="$work/case-$1"
  shift
  mkdir -p "$FAKE_DIR/home"
  touch "$FAKE_DIR/az.log" "$FAKE_DIR/dialogs.log"
  env PATH="$work/bin:$PATH" HOME="$FAKE_DIR/home" XDG_STATE_HOME="$FAKE_DIR/state" \
    FAKE_DIR="$FAKE_DIR" AZURE_DEV_TENANT_ID=tenant-dev AZURE_PROD_TENANT_ID=tenant-prod \
    "$@"
}

fail() {
  printf 'FAIL: %s\n' "$1" >&2
  exit 1
}

script=$root/dotfiles/work/azure-auth.sh

# A network failure is not an expired sign-in and must not interrupt the user.
run offline env FAKE_OFFLINE=1 FAKE_ANSWER="Sign in" bash "$script" prompt 2>/dev/null
[[ ! -s $FAKE_DIR/dialogs.log ]] || fail "offline check showed a dialog"
! grep -q ' login ' "$FAKE_DIR/az.log" || fail "offline check started a sign-in"

# Accepting signs in to only the expired profile, in its own tenant and
# config, and keeps the default subscription the MCP servers use.
run accept env FAKE_EXPIRED=prod FAKE_ANSWER="Sign in" bash "$script" prompt 2>/dev/null
grep -q 'prod' "$FAKE_DIR/dialogs.log" || fail "dialog did not name the expired profile"
grep -qx 'prod login --tenant tenant-prod --output none' "$FAKE_DIR/az.log" ||
  fail "expired profile did not sign in to its tenant"
! grep -q '^dev login' "$FAKE_DIR/az.log" || fail "signed-in profile was asked to sign in"
grep -qx 'prod account set --subscription subscription-prod' \
  <<<"$(grep -A1 '^prod login' "$FAKE_DIR/az.log")" ||
  fail "default subscription was not restored after sign-in"

# Later snoozes the dialog instead of asking again on the next run.
run later env FAKE_EXPIRED=prod FAKE_ANSWER=Later bash "$script" prompt
run later env FAKE_EXPIRED=prod FAKE_ANSWER="Sign in" bash "$script" prompt
[[ $(wc -l <"$FAKE_DIR/dialogs.log") -eq 1 ]] || fail "snoozed dialog was shown again"
! grep -q ' login ' "$FAKE_DIR/az.log" || fail "snoozed check started a sign-in"

# An away user gets no dialog left waiting on screen.
run idle env FAKE_EXPIRED=prod FAKE_IDLE_NS=3600000000000 FAKE_ANSWER="Sign in" \
  bash "$script" prompt
[[ ! -s $FAKE_DIR/dialogs.log ]] || fail "dialog was shown while idle"

# check reports status for scripts and agents without prompting.
status=0
output=$(run check env FAKE_EXPIRED=dev bash "$script" check) || status=$?
[[ $status -eq 1 ]] || fail "check did not fail for an expired profile"
[[ $output == *"dev: sign-in required"* && $output == *"prod: signed in"* ]] ||
  fail "check misreported profile status: $output"
