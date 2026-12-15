#!/usr/bin/env bash
set -euo pipefail

: "${GOST_AUTH_USERNAME:?Set GOST_AUTH_USERNAME in the work mise environment}"
: "${GOST_AUTH_PASSWORD:?Set GOST_AUTH_PASSWORD in the work mise environment}"

if [[ $GOST_AUTH_USERNAME == *:* || $GOST_AUTH_USERNAME == *$'\n'* ]]; then
  printf 'error: GOST_AUTH_USERNAME cannot contain a colon or newline\n' >&2
  exit 64
fi

gost_bin=$(command -v gost) || {
  printf 'error: gost is not installed\n' >&2
  exit 69
}
authorization=$(printf '%s:%s' "$GOST_AUTH_USERNAME" "$GOST_AUTH_PASSWORD" | base64 | tr -d '\n')
unset GOST_AUTH_USERNAME GOST_AUTH_PASSWORD
unset HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy

render_relay_node() {
  cat <<EOF
          - name: authenticated-websocket
            addr: "gost.diloreto.com:443"
            connector:
              type: http
            dialer:
              type: wss
              metadata:
                host: gost.diloreto.com
                path: /tailscale-control
                keepAlive: true
                ttl: 15s
                header:
                  Authorization: "Basic ${authorization}"
            tls:
              serverName: gost.diloreto.com
EOF
}

render_config() {
  cat <<EOF
# At info, GOST logs every proxied connection, gigabytes a month. It keeps
# running, so launchd's stderr file cannot be rotated under it; GOST writes and
# rotates its own log instead.
log:
  level: warn
  format: json
  output: "${HOME}/Library/Logs/tailscale-control-proxy.gost.log"
  rotation:
    maxSize: 10
    maxBackups: 3
    localTime: true
    compress: true

services:
  - name: tailscale-control-local
    addr: "127.0.0.1:1055"
    handler:
      type: http
      chain: tailscale-control-relay
    listener:
      type: tcp
  - name: browser-relay-local
    addr: "127.0.0.1:1056"
    handler:
      type: http
      chain: browser-relay
    listener:
      type: tcp

chains:
  - name: tailscale-control-relay
    hops:
      - name: home-lab-selective
        # Only these destinations use the authenticated remote relay.
        # Other requests through this loopback proxy exit directly from this Mac.
        bypass: relay-destinations
        nodes:
$(render_relay_node)
  - name: browser-relay
    hops:
      - name: home-lab-all
        # Every request through this loopback proxy uses the authenticated remote relay
        # with no direct fallback if the relay is unavailable.
        nodes:
$(render_relay_node)

bypasses:
  - name: relay-destinations
    whitelist: true
    matchers:
      - "tailscale.com:80"
      - "tailscale.com:443"
      - "*.tailscale.com:80"
      - "*.tailscale.com:443"
      - "*.ts.diloreto.com:443"
      # Claude Code subscription: inference, OAuth, connectors, updates, and bridges.
      - "anthropic.com:443"
      - "*.anthropic.com:443"
      - "claude.ai:443"
      - "*.claude.ai:443"
      - "claude.com:443"
      - "*.claude.com:443"
      - "*.claudeusercontent.com:443"
      - "*.claudemcpcontent.com:443"
      # Claude Code's own telemetry and error-report intake (not all of Datadog).
      - "http-intake.logs.us5.datadoghq.com:443"
      - "browser-intake-us5-datadoghq.com:443"
      # Codex ChatGPT subscription: inference, auth, Statsig, cloud, and assets.
      - "chatgpt.com:443"
      - "*.chatgpt.com:443"
      - "openai.com:443"
      - "*.openai.com:443"
      - "*.oaistatic.com:443"
      # Codex /feedback uploads (OpenAI's Sentry project, not all of Sentry).
      - "o33249.ingest.us.sentry.io:443"
EOF
}

# GOST does not interpolate environment variables in YAML. Feed the generated
# configuration through inherited stdin so the Authentik app password is absent
# from launchd plists, argv, and persistent plaintext files. The explicit "-"
# tells GOST to parse stdin as YAML; an extensionless /dev/fd path is unsupported.
exec "$gost_bin" -C - < <(render_config)
