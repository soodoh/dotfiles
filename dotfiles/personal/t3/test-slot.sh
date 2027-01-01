#!/usr/bin/env bash
# test-slot.sh COMMAND [ARG...]
# Runs COMMAND once one of the machine's test slots is free. Agents mostly wait on the model, but one
# full test suite uses about 9 cores: from four at once, tests time out at random.
# The last line on stderr gives COMMAND's exit status, which a pipe would otherwise hide.
set -euo pipefail

slots="${T3_TEST_SLOTS:-3}"
# Wait up to 30 minutes (1800s) by default before running anyway: a slow start beats timing out in the queue.
max_wait="${T3_TEST_SLOT_MAX_WAIT:-1800}"
dir="${T3_TEST_SLOT_DIR:-${TMPDIR:-/tmp}/t3-test-slots-$(id -u)}"

# A command already inside a slot must not wait for a second one. The outer call reports the result.
if [[ -n "${T3_TEST_SLOT_HELD:-}" ]]; then
  exec "$@"
fi
export T3_TEST_SLOT_HELD=1

# Runs the command as a child, so this shell can report its result and keeps any slot lock. The
# command doesn't inherit the lock, so a daemon it leaves behind can't hold the slot forever.
run() {
  local status=0 result=passed
  "$@" 9>&- || status=$?
  ((status == 0)) || result=FAILED
  echo "test-slot: $result (exit $status)" >&2
  exit "$status"
}

if ! command -v flock >/dev/null || ! mkdir -p "$dir"; then
  run "$@"
fi

start=$SECONDS
announced=
while ((SECONDS - start < max_wait)); do
  for ((i = 1; i <= slots; i++)); do
    exec 9>"$dir/$i.lock"
    if flock -n 9; then
      run "$@"
    fi
  done
  if [[ -z "$announced" ]]; then
    echo "test-slot: $slots test runs are already going; waiting up to ${max_wait}s for a free slot" >&2
    announced=1
  fi
  sleep 1
done
exec 9>&-
echo "test-slot: no slot after ${max_wait}s; running anyway" >&2
run "$@"
