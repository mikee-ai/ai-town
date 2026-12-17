#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RELAY_SSH_HOST="${RELAY_SSH_HOST:-herz-vps}"
SINCE="${SINCE:--1h}"
MONITOR_PY="${MONITOR_PY:-$SCRIPT_DIR/relay_bounce_monitor.py}"
SSH_BIN="${SSH_BIN:-ssh}"

log_output="$("$SSH_BIN" -o BatchMode=yes -o ConnectTimeout=15 "$RELAY_SSH_HOST" "journalctl -u postfix@- --since '$SINCE' --no-pager")"
printf '%s\n' "$log_output" | python3 "$MONITOR_PY" "$@"
