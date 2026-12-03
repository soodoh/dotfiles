#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/bin"

cat >"$work/bin/gost" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
[[ $1 == -C && ${2:-} == - ]]
[[ $* != *test-app-password* ]]
[[ -z ${GOST_AUTH_USERNAME+x} && -z ${GOST_AUTH_PASSWORD+x} ]]
[[ -z ${HTTP_PROXY+x} && -z ${HTTPS_PROXY+x} && -z ${ALL_PROXY+x} ]]
[[ -z ${http_proxy+x} && -z ${https_proxy+x} && -z ${all_proxy+x} ]]
cat
EOF
chmod 0755 "$work/bin/gost"

output=$(
  PATH="$work/bin:$PATH" \
  GOST_AUTH_USERNAME=gost-proxy-user \
  GOST_AUTH_PASSWORD=test-app-password \
  HTTP_PROXY=http://127.0.0.1:1056 \
  HTTPS_PROXY=http://127.0.0.1:1056 \
  ALL_PROXY=http://127.0.0.1:1056 \
  http_proxy=http://127.0.0.1:1056 \
  https_proxy=http://127.0.0.1:1056 \
  all_proxy=http://127.0.0.1:1056 \
    bash "$root/dotfiles/work/gost-tailscale-control.sh"
)
expected=$(printf '%s' 'gost-proxy-user:test-app-password' | base64 | tr -d '\n')

printf '%s\n' "$output" >"$work/rendered.yaml"
python3 - "$root/dotfiles/work/mise-credentials.toml" "$work/rendered.yaml" "$expected" <<'PY'
import re
import sys
import tomllib
from pathlib import Path
from urllib.parse import urlsplit

with open(sys.argv[1], "rb") as source:
    proxy = urlsplit(tomllib.load(source)["env"]["HTTP_PROXY"])
rendered = Path(sys.argv[2]).read_text()
expected_auth = sys.argv[3]

if "test-app-password" in rendered:
    raise SystemExit("plaintext app password leaked into rendered configuration")

def split_items(section: str) -> dict[str, str]:
    match = re.search(rf"(?ms)^{section}:\n(.*?)(?=^\S|\Z)", rendered)
    if not match:
        raise SystemExit(f"missing {section} section")
    items = {}
    for block in re.split(r"(?m)^  - name: ", match.group(1))[1:]:
        name, body = block.split("\n", 1)
        items[name.strip()] = body
    return items

services = split_items("services")
chains = split_items("chains")

assert len(services) == 1, f"expected one proxy listener, got {services}"
service_name, service_body = next(iter(services.items()))
assert f'addr: "{proxy.netloc}"' in service_body, f"{service_name} must listen on {proxy.netloc}"

assert len(chains) == 1, f"expected one relay chain, got {chains}"
chain_name, chain_body = next(iter(chains.items()))
assert f"chain: {chain_name}" in service_body
assert "bypass:" not in chain_body, f"{chain_name} must route all traffic without a direct bypass"
assert not re.search(r"(?m)^bypasses:", rendered), "unexpected bypasses section"

for expected_line in (
    'addr: "gost.diloreto.com:443"',
    "path: /tailscale-control",
    "host: gost.diloreto.com",
    "serverName: gost.diloreto.com",
    f'Authorization: "Basic {expected_auth}"',
):
    assert expected_line in chain_body, f"{chain_name} missing {expected_line}"
PY

if env -u GOST_AUTH_PASSWORD PATH="$work/bin:$PATH" GOST_AUTH_USERNAME=gost-proxy-user \
  bash "$root/dotfiles/work/gost-tailscale-control.sh" >/dev/null 2>&1; then
  printf 'expected missing GOST_AUTH_PASSWORD to fail\n' >&2
  exit 1
fi
