#!/usr/bin/env bash
# CI: the lockfile step after the agent resolves package-lock.json for a changed package.json (root project and a
# project in a subdirectory), replaces a planted symlink, ignores the checkout's .npmrc, leaves an unchanged manifest
# alone and ignores a project directory the worker swapped for a link. Needs sudo and registry access.
set -euo pipefail
export GITHUB_ACTION_PATH="$PWD" HARNESS_ACCOUNT=codex-worker
export HARNESS_WORKSPACE="$RUNNER_TEMP/refresh-lock-target" RUN_DIRECTORY="$RUNNER_TEMP/refresh-lock-run"
mkdir -p "$HARNESS_WORKSPACE" "$RUN_DIRECTORY"
sudo chmod o+x /home/runner /home/runner/work 2>/dev/null || true
chmod o+x "$RUNNER_TEMP"
id codex-worker >/dev/null 2>&1 || sudo adduser --system --home /home/codex-worker --shell /bin/bash --group codex-worker
printf '{"name":"fixture","version":"1.0.0","private":true}\n' > "$HARNESS_WORKSPACE/package.json"
(cd "$HARNESS_WORKSPACE" && npm install --package-lock-only --ignore-scripts --no-audit --no-fund)
mkdir -p "$HARNESS_WORKSPACE/frontend" "$HARNESS_WORKSPACE/other" "$HARNESS_WORKSPACE/frontend/node_modules/x"
printf '{"name":"frontend","version":"1.0.0","private":true}\n' > "$HARNESS_WORKSPACE/frontend/package.json"
(cd "$HARNESS_WORKSPACE/frontend" && npm install --package-lock-only --ignore-scripts --no-audit --no-fund)
cp "$HARNESS_WORKSPACE/frontend/package.json" "$HARNESS_WORKSPACE/frontend/package-lock.json" "$HARNESS_WORKSPACE/other/"
printf '{"name":"x"}\n' > "$HARNESS_WORKSPACE/frontend/node_modules/x/package.json"
bash scripts/npm-manifest-snapshot.sh
test -f "$RUN_DIRECTORY/npm-base/package.json"
test -f "$RUN_DIRECTORY/npm-base/frontend/package.json"
test "$(sort "$RUN_DIRECTORY/npm-base/projects" | tr '\n' ' ')" = ". frontend other "
sudo chown -R codex-worker:codex-worker "$HARNESS_WORKSPACE"

# Unchanged manifest: nothing happens.
before="$(sha256sum "$HARNESS_WORKSPACE/package-lock.json")"
bash scripts/refresh-lockfile.sh
test "$(sha256sum "$HARNESS_WORKSPACE/package-lock.json")" = "$before"

# The worker adds a dependency, plants a symlinked lockfile and an .npmrc pointing elsewhere.
sudo -u codex-worker bash -c 'cd "$1" && printf "{\"name\":\"fixture\",\"version\":\"1.0.0\",\"private\":true,\"dependencies\":{\"is-number\":\"7.0.0\"}}\n" > package.json &&
  rm package-lock.json && ln -s /etc/hostname package-lock.json && printf "registry=http://127.0.0.1:9/\n" > .npmrc' _ "$HARNESS_WORKSPACE"
bash scripts/refresh-lockfile.sh
lock="$HARNESS_WORKSPACE/package-lock.json"
test -f "$lock" && test ! -L "$lock"
test "$(stat -c %U "$lock")" = codex-worker
jq -e '.packages["node_modules/is-number"].version == "7.0.0" and (.packages["node_modules/is-number"].resolved | startswith("https://registry.npmjs.org/"))' "$lock" >/dev/null
(cd "$HARNESS_WORKSPACE" && sudo -u codex-worker npm ci --dry-run --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org/ >/dev/null)

# A dependency added to the frontend project only (controla#192): its lockfile is resolved, the root one stays.
before="$(sha256sum "$HARNESS_WORKSPACE/package-lock.json")"
sudo -u codex-worker bash -c 'cd "$1/frontend" && printf "{\"name\":\"frontend\",\"version\":\"1.0.0\",\"private\":true,\"devDependencies\":{\"is-number\":\"7.0.0\"}}\n" > package.json' _ "$HARNESS_WORKSPACE"
bash scripts/refresh-lockfile.sh
test "$(sha256sum "$HARNESS_WORKSPACE/package-lock.json")" = "$before"
jq -e '.packages["node_modules/is-number"].version == "7.0.0"' "$HARNESS_WORKSPACE/frontend/package-lock.json" >/dev/null
(cd "$HARNESS_WORKSPACE/frontend" && sudo -u codex-worker npm ci --dry-run --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org/ >/dev/null)

# A tracked project directory swapped for a link is left alone.
sudo -u codex-worker bash -c 'cd "$1" && mkdir -p /tmp/swapped-$$ && rm -rf other && ln -s /tmp/swapped-$$ other' _ "$HARNESS_WORKSPACE"
out="$(bash scripts/refresh-lockfile.sh)"
grep -q "other: npm project directory is gone or a link" <<<"$out"
echo "Lockfile refresh fixture passed"
