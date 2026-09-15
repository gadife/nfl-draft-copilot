#!/bin/bash
# Bind the chrome-devtools daemon to the user's ALREADY-RUNNING Chrome (real
# profile, logged into Yahoo) rather than letting it launch a throwaway one.
#
# Why not just `chrome-devtools start --autoConnect`: on Chrome 152 that ends up
# on a fresh isolated profile that is signed out of Yahoo, and `--browserUrl
# http://127.0.0.1:9222` fails because this Chrome does not serve the /json
# HTTP endpoints. The browser-level WebSocket path in DevToolsActivePort does
# work, and that file also carries the per-launch uuid, so it has to be re-read
# every time Chrome restarts.
set -euo pipefail

PORT_FILE="$HOME/Library/Application Support/Google/Chrome/DevToolsActivePort"
[ -f "$PORT_FILE" ] || { echo "No $PORT_FILE — is Chrome running with remote debugging enabled?" >&2; exit 1; }

PORT=$(sed -n 1p "$PORT_FILE")
WS_PATH=$(sed -n 2p "$PORT_FILE")
ENDPOINT="ws://127.0.0.1:${PORT}${WS_PATH}"

chrome-devtools start --wsEndpoint "$ENDPOINT" >/dev/null 2>&1
chrome-devtools list_pages 2>/dev/null | grep -v '^Update available' || true
echo "Connected: $ENDPOINT"
