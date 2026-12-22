#!/usr/bin/env bash
# test-slot.sh COMMAND [ARG...]
# Runs COMMAND once one of the machine's test slots is free. Agents mostly wait on the model, but one
# full test suite uses about 9 cores: from four at once, tests time out at random.
set -euo pipefail

slots="${T3_TEST_SLOTS:-3}"
# After this long, run anyway: a slow start beats an agent's command timing out in the queue.
max_wait="${T3_TEST_SLOT_MAX_WAIT:-300}"
dir="${T3_TEST_SLOT_DIR:-${TMPDIR:-/tmp}/t3-test-slots-$(id -u)}"

# A command already inside a slot must not wait for a second one.
if [[ -n "${T3_TEST_SLOT_HELD:-}" ]] || ! command -v flock >/dev/null || ! mkdir -p "$dir"; then
  exec "$@"
fi
export T3_TEST_SLOT_HELD=1

start=$SECONDS
announced=
while ((SECONDS - start < max_wait)); do
  for ((i = 1; i <= slots; i++)); do
    exec 9>"$dir/$i.lock"
    if flock -n 9; then
      # This shell keeps the lock. The command doesn't inherit it, so a daemon it leaves behind
      # can't hold the slot forever.
      status=0
      "$@" 9>&- || status=$?
      exit "$status"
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
exec "$@"
