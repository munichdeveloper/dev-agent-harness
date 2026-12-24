#!/usr/bin/env bash
# One Claude Code run as the isolated claude-worker account. The credential (an Anthropic API key, or the OAuth token
# of a Claude subscription) stays with a credential proxy of the runner account (src/claude-proxy.ts); the account may reach that proxy on 127.0.0.1, with
# `registries` the registry proxy (src/registry-proxy.ts, which holds the GitHub Packages read token), with `loopback`
# its own loopback servers, and nothing else: no DNS, no other host, no IPv6.
set -euo pipefail
ACCOUNT=claude-worker
HOME_DIRECTORY=/home/claude-worker
[[ "$RUNNER_OS" == Linux ]]
[[ "$CLAUDE_CODE_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
[[ "$HARNESS_MODEL" =~ ^claude-[a-zA-Z0-9._-]{1,93}$ ]]
[[ "$HARNESS_EFFORT" =~ ^(low|medium|high|xhigh|max)$ ]]
[[ "$HARNESS_LOOPBACK" == true || "$HARNESS_LOOPBACK" == false ]]
REGISTRIES="${HARNESS_REGISTRIES:-}"
[[ -z "$REGISTRIES" || "$REGISTRIES" =~ ^[a-z0-9.-]+(,[a-z0-9.-]+)*$ ]]
[[ "$TARGET" == "$(realpath -e -- "$TARGET")" && "$TARGET" =~ ^[A-Za-z0-9._/-]+$ ]]
[[ -d "$RUN_DIRECTORY" && ! -L "$RUN_DIRECTORY" ]]
# Two time limits below the run's hard deadline (scripts/coding-deadline.sh kills the account at limits.timeoutMinutes;
# the account step writes that moment to $RUN_DIRECTORY/deadline, in epoch seconds):
# - Per Bash tool call: Claude Code stops a command after BASH_DEFAULT_TIMEOUT_MS (5 min) unless the agent asks for
#   longer, at most BASH_MAX_TIMEOUT_MS (10 min), and the agent can react. One hanging command cannot use up the run.
# - Graceful end: DEADLINE_GRACE_SECONDS (3 min) before the hard deadline the run is stopped (SIGTERM, SIGKILL after
#   STOP_SECONDS), the tool call still running is recorded, and collection reports a failed result with the reason
#   CODING_DEADLINE. The remaining minutes leave room for collection before the hard kill.
BASH_DEFAULT_TIMEOUT_MS=300000
BASH_MAX_TIMEOUT_MS=600000
DEADLINE_GRACE_SECONDS=180
STOP_SECONDS=15
[[ -f "$RUN_DIRECTORY/deadline" && ! -L "$RUN_DIRECTORY/deadline" ]]
DEADLINE="$(tr -d '\n' < "$RUN_DIRECTORY/deadline")"
[[ "$DEADLINE" =~ ^[1-9][0-9]{9,10}$ ]]
# Optional spend cap in US dollars; Claude Code stops with error_max_budget_usd when the run reaches it.
BUDGET=()
if [[ -n "${HARNESS_BUDGET_USD:-}" ]]; then
  [[ "$HARNESS_BUDGET_USD" =~ ^[0-9]{1,4}(\.[0-9]{1,4})?$ ]]
  BUDGET=(--max-budget-usd "$HARNESS_BUDGET_USD")
fi
# Exactly one credential. With the subscription's OAuth token Claude Code runs in OAuth mode against the proxy, which
# swaps the placeholder bearer token for the real one.
if [[ -n "${HARNESS_ANTHROPIC_API_KEY:-}" && -n "${HARNESS_CLAUDE_OAUTH_TOKEN:-}" ]]; then echo "Pass either anthropic-api-key or claude-oauth-token, not both" >&2; exit 1; fi
if [[ -n "${HARNESS_CLAUDE_OAUTH_TOKEN:-}" ]]; then
  CREDENTIAL=(CLAUDE_CODE_OAUTH_TOKEN=harness-proxy-placeholder)
  echo "Credential: Claude subscription (OAuth token)"
elif [[ -n "${HARNESS_ANTHROPIC_API_KEY:-}" ]]; then
  CREDENTIAL=(ANTHROPIC_API_KEY=harness-proxy-placeholder)
  echo "Credential: Anthropic API key"
else
  echo "The Claude worker needs the anthropic-api-key or the claude-oauth-token input" >&2; exit 1
fi

# Installed by the runner account while it still has network; the worker only executes it.
npm install -g --no-audit --no-fund "@anthropic-ai/claude-code@$CLAUDE_CODE_VERSION"
CLAUDE="$(command -v claude)"

# Settings passed with --settings (highest precedence below managed settings); project settings, hooks and MCP servers
# of the checkout are not loaded. With --setting-sources user its CLAUDE.md is not loaded either; the prompt tells the
# worker to read the project instructions.
node -e '
  const settings = { permissions: { deny: ["WebFetch", "WebSearch"] }, disableAllHooks: true,
    env: { DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      BASH_DEFAULT_TIMEOUT_MS: process.argv[2], BASH_MAX_TIMEOUT_MS: process.argv[3] } };
  require("node:fs").writeFileSync(process.argv[1], JSON.stringify(settings), { flag: "wx", mode: 0o644 });' \
  "$RUN_DIRECTORY/claude-settings.json" "$BASH_DEFAULT_TIMEOUT_MS" "$BASH_MAX_TIMEOUT_MS"

# The credential proxy: runner account, 127.0.0.1, port chosen by the kernel.
HARNESS_PROXY_PORT_FILE="$RUN_DIRECTORY/proxy.port" HARNESS_PROXY_USAGE_FILE="$RUN_DIRECTORY/proxy-usage.json" setsid node "$GITHUB_ACTION_PATH/dist/claude-proxy.js" \
  </dev/null >"$RUN_DIRECTORY/proxy.log" 2>&1 &
echo "$!" > "$RUN_DIRECTORY/proxy.pid"
unset HARNESS_ANTHROPIC_API_KEY HARNESS_CLAUDE_OAUTH_TOKEN
for _ in $(seq 1 50); do [[ -s "$RUN_DIRECTORY/proxy.port" ]] && break; sleep 0.2; done
PORT="$(tr -d '\n' < "$RUN_DIRECTORY/proxy.port")"
[[ "$PORT" =~ ^[1-9][0-9]{0,4}$ ]]

# Package registries: the registry proxy (runner account, 127.0.0.1) and the worker's npm and Maven configuration
# pointing at it. Without registries the worker stays offline (npm_config_offline).
REGISTRY_PORT=""; REGISTRY_ENV=(npm_config_offline=true)
if [[ -n "$REGISTRIES" ]]; then
  HARNESS_REGISTRY_PORT_FILE="$RUN_DIRECTORY/registry-proxy.port" HARNESS_REGISTRIES="$REGISTRIES" \
    setsid node "$GITHUB_ACTION_PATH/dist/registry-proxy.js" </dev/null >"$RUN_DIRECTORY/registry-proxy.log" 2>&1 &
  echo "$!" > "$RUN_DIRECTORY/registry-proxy.pid"
  unset HARNESS_PACKAGES_TOKEN
  for _ in $(seq 1 50); do [[ -s "$RUN_DIRECTORY/registry-proxy.port" ]] && break; sleep 0.2; done
  if [[ ! -s "$RUN_DIRECTORY/registry-proxy.port" ]]; then
    # The proxy's own log (its error messages, never the token) names the cause in the job log.
    echo "The registry proxy did not start within 10 s; registry-proxy.log:" >&2
    head -c 4000 "$RUN_DIRECTORY/registry-proxy.log" >&2 || true
    exit 1
  fi
  REGISTRY_PORT="$(tr -d '\n' < "$RUN_DIRECTORY/registry-proxy.port")"
  [[ "$REGISTRY_PORT" =~ ^[1-9][0-9]{0,4}$ ]]
  REGISTRY="http://127.0.0.1:$REGISTRY_PORT"
  REGISTRY_ENV=()
  if [[ ",$REGISTRIES," == *,registry.npmjs.org,* ]]; then
    # Environment settings win over the checkout's .npmrc; lockfile URLs on registry.npmjs.org are rewritten too.
    REGISTRY_ENV+=(npm_config_registry="$REGISTRY/registry.npmjs.org/" npm_config_replace_registry_host=always npm_config_audit=false)
  else
    REGISTRY_ENV+=(npm_config_offline=true)
  fi
  if [[ ",$REGISTRIES," == *,repo.maven.apache.org,* ]]; then REGISTRY_ENV+=(MVNW_REPOURL="$REGISTRY/repo.maven.apache.org/maven2"); fi
  HARNESS_REGISTRIES="$REGISTRIES" node "$GITHUB_ACTION_PATH/dist/registry-proxy.js" maven-settings "$TARGET" "$REGISTRY_PORT" > "$RUN_DIRECTORY/maven-settings.xml"
  sudo install -d -o "$ACCOUNT" -g "$ACCOUNT" -m 755 "$HOME_DIRECTORY/.m2"
  sudo install -o root -g "$ACCOUNT" -m 644 "$RUN_DIRECTORY/maven-settings.xml" "$HOME_DIRECTORY/.m2/settings.xml"
  echo "Package registries through the harness proxy: $REGISTRIES"
fi
unset HARNESS_PACKAGES_TOKEN

bash "$GITHUB_ACTION_PATH/scripts/claude-network.sh" "$PORT" "$HARNESS_LOOPBACK" "$REGISTRY_PORT"

# Preflight: the worker reaches the proxy, but not the API host or any other address directly.
API_ADDRESS="$(getent ahostsv4 api.anthropic.com | awk 'NR==1 { print $1 }')"
worker() { sudo -n setpriv --reuid="$ACCOUNT" --regid="$ACCOUNT" --clear-groups --no-new-privs --bounding-set=-all \
  --inh-caps=-all --ambient-caps=-all env -i PATH="$PATH" HOME="$HOME_DIRECTORY" "$@"; }
worker timeout 5 bash -c 'exec 3<>"/dev/tcp/127.0.0.1/$1"' _ "$PORT"
for address in "$API_ADDRESS" "$(getent ahostsv4 registry.npmjs.org | awk 'NR==1 { print $1 }')" 1.1.1.1; do
  if [[ -n "$address" ]] && worker timeout 5 bash -c 'exec 3<>"/dev/tcp/$1/443"' _ "$address" 2>/dev/null; then
    echo "Network isolation of the Claude worker failed" >&2; exit 1
  fi
done
# The registry proxy answers the worker, and refuses a host outside the allowlist.
if [[ -n "$REGISTRY_PORT" ]]; then
  worker timeout 5 bash -c 'exec 3<>"/dev/tcp/127.0.0.1/$1"' _ "$REGISTRY_PORT"
  REFUSED="$(worker timeout 10 curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$REGISTRY_PORT/example.com/" || true)"
  if [[ "$REFUSED" != 403 ]]; then echo "The registry proxy did not refuse a host outside the allowlist ($REFUSED)" >&2; exit 1; fi
fi

# The only built-in tools the worker gets (StructuredOutput comes with --json-schema). Every tool definition is sent with
# each request; subagents, workflows, skills and scheduling are of no use in this sandbox (#18).
TOOLS=Bash,Read,Edit,Write
STREAM="$RUN_DIRECTORY/claude-stream.jsonl"
# The graceful end: a watchdog in its own session, stopped as soon as Claude Code exits on its own. It first records
# the tool call still running (deadline.json, read from the stream before anything is stopped, since a stopped command
# gets its result), then sends SIGTERM to the account's processes and SIGKILL after STOP_SECONDS.
REMAINING=$(( DEADLINE - DEADLINE_GRACE_SECONDS - $(date +%s) ))
if (( REMAINING < 1 )); then REMAINING=1; fi
echo "Graceful end in ${REMAINING}s (hard deadline $(date -u -d "@$DEADLINE" +%H:%M:%SZ)); Bash calls ${BASH_DEFAULT_TIMEOUT_MS}ms, at most ${BASH_MAX_TIMEOUT_MS}ms"
setsid bash -c 'sleep "$1"; node "$2" deadline || echo "The deadline record could not be written"
  sudo -n pkill -TERM -u "$3" || true; sleep "$4"; sudo -n pkill -KILL -u "$3" || true' \
  _ "$REMAINING" "$GITHUB_ACTION_PATH/dist/coding-cli.js" "$ACCOUNT" "$STOP_SECONDS" </dev/null >"$RUN_DIRECTORY/deadline.log" 2>&1 &
WATCHDOG=$!
set +e
(cd "$TARGET" && worker \
  ANTHROPIC_BASE_URL="http://127.0.0.1:$PORT" "${CREDENTIAL[@]}" \
  DISABLE_AUTOUPDATER=1 DISABLE_TELEMETRY=1 DISABLE_ERROR_REPORTING=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \
  BASH_DEFAULT_TIMEOUT_MS="$BASH_DEFAULT_TIMEOUT_MS" BASH_MAX_TIMEOUT_MS="$BASH_MAX_TIMEOUT_MS" \
  NEXT_TELEMETRY_DISABLED=1 npm_config_update_notifier=false "${REGISTRY_ENV[@]}" \
  "$CLAUDE" --print --model "$HARNESS_MODEL" --effort "$HARNESS_EFFORT" "${BUDGET[@]}" \
    --permission-mode bypassPermissions --setting-sources user --settings "$RUN_DIRECTORY/claude-settings.json" \
    --strict-mcp-config --tools "$TOOLS" --disallowedTools WebFetch WebSearch \
    --output-format stream-json --verbose --json-schema "$(cat "$RUN_DIRECTORY/message.schema.json")" \
    < "$RUN_DIRECTORY/prompt.txt" > "$STREAM")
STATUS=$?
set -e
kill -- "-$WATCHDOG" 2>/dev/null || true
sudo pkill -KILL -u "$ACCOUNT" || true
echo "Claude Code exited with $STATUS"
# A trace without tool inputs or outputs: which tools ran, in order.
jq -r 'select(.type == "assistant") | .message.content[]? | select(.type == "tool_use") | "tool: \(.name)"' "$STREAM" 2>/dev/null | head -n 500 || true
# The final result line only; the worker cannot write here. collect-coding.sh validates it.
jq -c 'select(.type == "result")' "$STREAM" 2>/dev/null | tail -n 1 > "$RUN_DIRECTORY/claude.json" || true
jq -r '"result: \(.subtype) turns=\(.num_turns) cost_usd=\(.total_cost_usd)"' "$RUN_DIRECTORY/claude.json" 2>/dev/null || true
chmod 644 "$RUN_DIRECTORY/claude.json"
# Stopped at the deadline: collection reports a failed result with the reason CODING_DEADLINE and the tool call that was
# still running, instead of rejecting the run for a missing result line. A run that still finished in time keeps its result.
if [[ -e "$RUN_DIRECTORY/deadline.json" ]]; then
  if jq -e '.is_error == false and has("structured_output")' "$RUN_DIRECTORY/claude.json" >/dev/null 2>&1; then rm -f "$RUN_DIRECTORY/deadline.json"
  else head -c 2000 "$RUN_DIRECTORY/deadline.log" || true; fi
fi
# Why a run did not end cleanly: the result's error state, whether the structured message is there, Claude Code's
# error text (an API error such as a credit or rate limit) and the proxy's upstream errors. One bounded line each,
# printable characters only; tool inputs and outputs stay out of the log.
if [[ "$STATUS" -ne 0 ]] || ! jq -e '.is_error == false and has("structured_output")' "$RUN_DIRECTORY/claude.json" >/dev/null 2>&1; then
  if [[ -s "$RUN_DIRECTORY/claude.json" ]]; then
    jq -r '"diagnosis: is_error=\(.is_error) subtype=\(.subtype) structured_output=\(if has("structured_output") and .structured_output != null then "present" else "missing" end)"' \
      "$RUN_DIRECTORY/claude.json" 2>/dev/null || true
    jq -r '[(if .is_error == true and .result != null then .result else empty end), (.errors // [] | .[]? | tostring)] | .[:5][]
      | tostring | gsub("[^ -~]+"; " ") | .[:500] | "diagnosis error: \(.)"' "$RUN_DIRECTORY/claude.json" 2>/dev/null || true
  else
    echo "diagnosis: no result line; last stream events: $(jq -r '.type + (if .subtype then "/" + .subtype else "" end)' "$STREAM" 2>/dev/null | tail -n 5 | tr '\n' ' ')"
  fi
  grep -E '^(Upstream|Refused)' "$RUN_DIRECTORY/proxy.log" 2>/dev/null | tail -n 10 | cut -c1-500 | sed 's/^/diagnosis proxy: /' || true
fi
# What the registry proxy refused or could not reach: hosts and paths only, never a header or token.
if [[ -s "$RUN_DIRECTORY/registry-proxy.log" ]]; then
  echo "registry proxy: $(grep -cvE '^(Refused|Upstream)' "$RUN_DIRECTORY/registry-proxy.log" || true) requests passed"
  grep -E '^(Refused|Upstream|Ignored|[45][0-9][0-9] )' "$RUN_DIRECTORY/registry-proxy.log" 2>/dev/null | tail -n 20 | cut -c1-300 | sed 's/^/registry proxy: /' || true
fi
