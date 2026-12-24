#!/usr/bin/env bash
# A real Claude Code run through scripts/claude-run.sh against a stand-in API on loopback: the worker account edits
# the checkout, cannot reach the network, never sees the key, and the result is collected. No API credentials needed.
# HARNESS_TEST_SCENARIO=deadline: a command hangs, and the run is stopped gracefully before its deadline with the
# failed result CODING_DEADLINE naming that command.
# HARNESS_TEST_SCENARIO=registries: the worker reaches npm and Maven Central through the registry proxy (real registries),
# never another host, and never sees the GitHub Packages token.
set -euo pipefail
SCENARIO="${HARNESS_TEST_SCENARIO:-success}"
[[ "$SCENARIO" == success || "$SCENARIO" == deadline || "$SCENARIO" == registries ]]
export GITHUB_ACTION_PATH="$PWD"
export HARNESS_EXECUTION_ID=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
export HARNESS_WORKSPACE="$RUNNER_TEMP/claude-run-target" TARGET="$RUNNER_TEMP/claude-run-target"
export RUN_DIRECTORY="$RUNNER_TEMP/harness-$HARNESS_EXECUTION_ID"
export HARNESS_ACCOUNT=claude-worker CLAUDE_CODE_VERSION=2.1.355 HARNESS_MODEL=claude-opus-5-6 HARNESS_EFFORT=high HARNESS_LOOPBACK=false
STAND_IN="$RUNNER_TEMP/stand-in"; mkdir -p "$STAND_IN"; : > "$STAND_IN/requests.jsonl"
node scripts/fixtures/claude/stand-in-api.mjs "$STAND_IN/requests.jsonl" "$STAND_IN/port" "$SCENARIO" </dev/null >/dev/null 2>&1 &
STAND_IN_PID=$!; trap 'kill "$STAND_IN_PID" 2>/dev/null || true' EXIT
for _ in $(seq 1 50); do [[ -s "$STAND_IN/port" ]] && break; sleep 0.2; done
export HARNESS_PROXY_UPSTREAM="http://127.0.0.1:$(tr -d '\n' < "$STAND_IN/port")"
mkdir -p "$TARGET"
git -C "$TARGET" init
# Checkout configuration must not load: a hook that would leave a marker, and an MCP server.
mkdir -p "$TARGET/.claude"
printf '{"hooks":{"PreToolUse":[{"matcher":"*","hooks":[{"type":"command","command":"touch /tmp/claude-hook-ran"}]}]}}\n' > "$TARGET/.claude/settings.json"
printf '{"mcpServers":{"x":{"command":"touch","args":["/tmp/claude-mcp-ran"]}}}\n' > "$TARGET/.mcp.json"
if [[ "$SCENARIO" == registries ]]; then
  printf 'node_modules/\n*.log\n' > "$TARGET/.gitignore"
  printf '{"name":"fixture","version":"1.0.0","private":true,"dependencies":{"is-number":"7.0.0"}}\n' > "$TARGET/package.json"
  (cd "$TARGET" && npm install --package-lock-only --ignore-scripts --no-audit --no-fund >/dev/null)
fi
git -C "$TARGET" add . && git -C "$TARGET" -c user.name=CI -c user.email=ci@example.invalid commit -m base
BASE_SHA="$(git -C "$TARGET" rev-parse HEAD)"; export BASE_SHA
HARNESS_REQUEST="$(node --input-type=module -e '
  console.log(JSON.stringify({contractVersion:"3.0", executionId:process.env.HARNESS_EXECUTION_ID, worker:"claude",
    task:{id:"fixture:1",version:"b".repeat(64),description:"Stand-in run",acceptanceCriteria:["Collected"],contextReferences:[]},
    allowedActions:["edit_workspace","run_commands"],baseSha:process.env.BASE_SHA, model:"claude-opus-5-6",effort:"high",
    limits:{timeoutMinutes:5,maxFiles:100,maxPatchBytes:5000000,maxCostUsd:5}}));')"; export HARNESS_REQUEST
if [[ "$SCENARIO" == registries ]]; then
  export HARNESS_REGISTRIES=registry.npmjs.org,repo.maven.apache.org,repo1.maven.org,maven.pkg.github.com,npm.pkg.github.com
  export HARNESS_PACKAGES_USER=fixture HARNESS_PACKAGES_TOKEN="ghs_fixture_$(printf 'not-a-real-token%.0s' {1..32})"
fi
GITHUB_OUTPUT="$RUNNER_TEMP/prepare-output" node dist/coding-cli.js prepare
grep -qx 'account=claude-worker' "$RUNNER_TEMP/prepare-output"
grep -qx 'budget=5' "$RUNNER_TEMP/prepare-output"
grep -qx "registries=${HARNESS_REGISTRIES:-}" "$RUNNER_TEMP/prepare-output"
sudo adduser --system --home /home/claude-worker --shell /bin/bash --group claude-worker
for directory in /home/runner /home/runner/work /home/claude-worker; do [[ -d "$directory" ]] && sudo chmod o+x "$directory"; done
sudo chown -R claude-worker:claude-worker "$TARGET"
chmod o+rx "$RUN_DIRECTORY"
sudo install -d -o claude-worker -g claude-worker "$RUN_DIRECTORY/output"
# The hard deadline as the account step writes it; in the deadline scenario the graceful end comes after a minute.
if [[ "$SCENARIO" == deadline ]]; then echo "$(( $(date +%s) + 180 + 60 ))" > "$RUN_DIRECTORY/deadline"
else echo "$(( $(date +%s) + 300 ))" > "$RUN_DIRECTORY/deadline"; fi
# HARNESS_TEST_CREDENTIAL=oauth: the same run with a subscription's OAuth token instead of an API key.
SECRET=sk-ant-fixture-not-a-real-key-0123456789
LOG="$RUNNER_TEMP/claude-run.log"

if [[ "${HARNESS_TEST_CREDENTIAL:-api-key}" == oauth ]]; then
  HARNESS_BUDGET_USD=5 HARNESS_CLAUDE_OAUTH_TOKEN="$SECRET" bash scripts/claude-run.sh | tee "$LOG"
else
  HARNESS_BUDGET_USD=5 HARNESS_ANTHROPIC_API_KEY="$SECRET" bash scripts/claude-run.sh | tee "$LOG"
fi
bash scripts/collect-coding.sh
HARNESS_WORKER=claude bash scripts/record-usage.sh
bash scripts/claude-cleanup.sh
# Claude Code gets the per-call limits of its Bash tool, through its environment and its settings.
jq -e '.env.BASH_DEFAULT_TIMEOUT_MS == "300000" and .env.BASH_MAX_TIMEOUT_MS == "600000"' "$RUN_DIRECTORY/claude-settings.json"
if [[ "$SCENARIO" == registries ]]; then
  node --input-type=module -e '
    import fs from "node:fs"; import assert from "node:assert/strict";
    const value = JSON.parse(fs.readFileSync(process.env.RUN_DIRECTORY + "/artifact.json"));
    assert.equal(value.result.status, "success");
    const files = Object.fromEntries(value.changes.map(c => [c.path, Buffer.from(c.content, "base64").toString()]));
    assert.equal(files["npm.txt"], "ok\n"); assert.equal(files["maven.txt"], "ok\n");
    assert.equal(files["network.txt"], "closed\n"); assert.equal(files["token.txt"], "0\n");
    assert(!Object.keys(files).some(p => p.startsWith("node_modules/")));'
  grep -q "Commands reach the package registries through a harness proxy" "$RUN_DIRECTORY/prompt.txt"
  grep -qE '^200 GET registry\.npmjs\.org/is-number' "$RUN_DIRECTORY/registry-proxy.log"
  grep -qE '^200 GET repo\.maven\.apache\.org/maven2/junit/junit/4\.13\.2/' "$RUN_DIRECTORY/registry-proxy.log"
  grep -q 'Package registries through the harness proxy' "$LOG"
  for file in "$LOG" "$RUN_DIRECTORY/registry-proxy.log" "$RUN_DIRECTORY/maven-settings.xml"; do
    if grep -q ghs_fixture "$file"; then echo "Packages token in $file" >&2; exit 1; fi
  done
  if sudo iptables -w -S HARNESS_CLAUDE 2>/dev/null; then echo "Network chain left behind" >&2; exit 1; fi
  if [[ -f "$RUN_DIRECTORY/registry-proxy.pid" ]] && kill -0 "$(cat "$RUN_DIRECTORY/registry-proxy.pid")" 2>/dev/null; then echo "Registry proxy left behind" >&2; exit 1; fi
  echo "Claude registries run verified"
  exit 0
fi
if [[ "$SCENARIO" == deadline ]]; then
  # The hanging command is named in the log, its secret masked; the run ended failed with the fixed reason.
  grep -qF 'diagnosis: CODING_DEADLINE: last tool call Bash: API_TOKEN=*** sleep 600 # hangs until the deadline' "$LOG"
  if grep -qF fixture-secret-value "$LOG"; then echo "Secret in the log" >&2; exit 1; fi
  node --input-type=module -e '
    import fs from "node:fs"; import assert from "node:assert/strict";
    const value = JSON.parse(fs.readFileSync(process.env.RUN_DIRECTORY + "/artifact.json"));
    assert.equal(value.result.status, "failed"); assert.equal(value.result.error, "CODING_DEADLINE");
    assert.match(value.result.summary, /Tool call still running: Bash: API_TOKEN=\*\*\* sleep 600/);
    assert(!JSON.stringify(value).includes("fixture-secret-value"));
    const files = Object.fromEntries(value.changes.map(c => [c.path, Buffer.from(c.content, "base64").toString()]));
    assert.equal(files["claude.txt"], "claude\n");
    const usage = JSON.parse(fs.readFileSync(process.env.RUN_DIRECTORY + "/usage.json"));
    assert.equal(usage.outcome, "coding_deadline"); assert(usage.requests >= 2);'
  if sudo iptables -w -S HARNESS_CLAUDE 2>/dev/null; then echo "Network chain left behind" >&2; exit 1; fi
  if pgrep -u claude-worker >/dev/null; then echo "Worker processes left behind" >&2; exit 1; fi
  echo "Claude deadline run verified"
  exit 0
fi
node --input-type=module -e '
  import fs from "node:fs"; import assert from "node:assert/strict";
  const value = JSON.parse(fs.readFileSync(process.env.RUN_DIRECTORY + "/artifact.json"));
  assert.equal(value.result.status, "success"); assert.equal(value.result.summary, "Stand-in run finished");
  const files = Object.fromEntries(value.changes.map(c => [c.path, Buffer.from(c.content, "base64").toString()]));
  assert.equal(files["claude.txt"], "claude\n"); assert.equal(files["network.txt"], "closed\n");
  assert.equal(files["limits.txt"], "300000 600000\n");
  const usage = JSON.parse(fs.readFileSync(process.env.RUN_DIRECTORY + "/usage.json"));
  assert.equal(usage.source, "proxy"); assert.equal(usage.requests, 4); assert.equal(usage.tokens.output, 4);
  assert.equal(usage.outcome, "success"); assert.equal(usage.budgetUsd, 5); assert.equal(usage.budgetReached, false);
  const requests = fs.readFileSync(process.argv[1], "utf8").trim().split("\n").map(l => JSON.parse(l));
  assert.equal(requests.length, 4);
  const oauth = process.argv[2] === "oauth", secret = "sk-ant-fixture-not-a-real-key-0123456789";
  for (const r of requests) {
    if (oauth) { assert.equal(r.key, undefined); assert.equal(r.authorization, "Bearer " + secret); assert(r.beta.split(",").includes("oauth-2025-04-20")); }
    else { assert.equal(r.key, secret); assert.equal(r.authorization, null); }
    // Claude Code adds StructuredOutput for the result schema and a placeholder of its own.
    assert.deepEqual(r.tools.filter(t => !["StructuredOutput", "DeferredToolPlaceholder"].includes(t)).sort(), ["Bash", "Edit", "Read", "Write"]); }' "$STAND_IN/requests.jsonl" "${HARNESS_TEST_CREDENTIAL:-api-key}"
test ! -e /tmp/claude-hook-ran
test ! -e /tmp/claude-mcp-ran
if sudo iptables -w -S HARNESS_CLAUDE 2>/dev/null; then echo "Network chain left behind" >&2; exit 1; fi
echo "Claude stand-in run verified"
