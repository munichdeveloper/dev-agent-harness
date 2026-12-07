#!/usr/bin/env bash
# Starts the ChatGPT credential proxy (src/chatgpt-proxy.ts) as the runner account on 127.0.0.1 and hands its address to
# the Codex Action as the Responses API endpoint. The token stays in this process: the worker account never sees it.
set -euo pipefail
[[ -d "$RUN_DIRECTORY" ]]
HARNESS_PROXY_PORT_FILE="$RUN_DIRECTORY/chatgpt-proxy.port" setsid node "$GITHUB_ACTION_PATH/dist/chatgpt-proxy.js" \
  </dev/null >"$RUN_DIRECTORY/chatgpt-proxy.log" 2>&1 &
echo "$!" > "$RUN_DIRECTORY/chatgpt-proxy.pid"
unset HARNESS_CHATGPT_ACCESS_TOKEN HARNESS_CHATGPT_ACCOUNT_ID
for _ in $(seq 1 50); do [[ -s "$RUN_DIRECTORY/chatgpt-proxy.port" ]] && break; sleep 0.2; done
if [[ ! -s "$RUN_DIRECTORY/chatgpt-proxy.port" ]]; then cat "$RUN_DIRECTORY/chatgpt-proxy.log" >&2 || true; echo "The ChatGPT proxy did not start" >&2; exit 1; fi
PORT="$(tr -d '\n' < "$RUN_DIRECTORY/chatgpt-proxy.port")"
[[ "$PORT" =~ ^[1-9][0-9]{0,4}$ ]]
echo "endpoint=http://127.0.0.1:$PORT/v1/responses" >> "$GITHUB_OUTPUT"
