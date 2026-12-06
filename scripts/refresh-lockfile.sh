#!/usr/bin/env bash
# After the agent: the sandbox had no network, so a worker that added or changed an npm dependency could not update
# package-lock.json. For every npm project the snapshot before the agent recorded (the root one and projects in
# subdirectories such as frontend/) whose package.json differs from that snapshot, resolve the lockfile here: as the
# runner account, outside the checkout, on a copy of the two files, with scripts off, the public registry and no npm
# configuration of the checkout or the account (no credentials). The result replaces the project's lockfile and is
# collected like any other change; the independent validation still installs it with npm ci.
# Failing to resolve never fails the run: the lockfile stays as the worker left it and validation reports it.
set -euo pipefail
ACCOUNT="${HARNESS_ACCOUNT:?}"; TARGET="${HARNESS_WORKSPACE:?}"; BASE="${RUN_DIRECTORY:?}/npm-base"
[[ "$ACCOUNT" == codex-worker || "$ACCOUNT" == claude-worker ]]
projects=()
if [[ -f "$BASE/projects" ]]; then mapfile -t projects < "$BASE/projects"
elif [[ -f "$BASE/package.json" ]]; then projects=(.); fi
(( ${#projects[@]} )) || exit 0
sudo pkill -KILL -u "$ACCOUNT" || true
target_real="$(realpath -e -- "$TARGET")"
work="$(mktemp -d "${RUNNER_TEMP:-/tmp}/npm-lock-XXXXXX")"
trap 'rm -rf -- "$work"' EXIT

refresh() {
  local dir="$1" label="$1" project="$TARGET/$1" base="$BASE/$1"
  [[ "$dir" == . ]] && label="root"
  # The worker may have replaced the directory with a link: only the real directory inside the checkout counts.
  local expected="$target_real"; [[ "$dir" == . ]] || expected="$target_real/$dir"
  if [[ ! -d "$project" || "$(realpath -e -- "$project")" != "$expected" ]]; then
    echo "$label: npm project directory is gone or a link; package-lock.json left as is"; return 0
  fi
  local manifest="$project/package.json" lock="$project/package-lock.json"
  [[ -f "$manifest" && ! -L "$manifest" && "$(wc -c < "$manifest")" -le 1000000 ]] || return 0
  if cmp -s -- "$manifest" "$base/package.json"; then return 0; fi
  local copy="$work/$(printf '%s' "$dir" | sha256sum | cut -c1-16)"
  mkdir "$copy" "$copy/project" "$copy/home"
  : > "$copy/user.npmrc"; : > "$copy/global.npmrc"
  cp -- "$manifest" "$copy/project/package.json"
  if [[ -f "$lock" && ! -L "$lock" && "$(wc -c < "$lock")" -le 20000000 ]]; then cp -- "$lock" "$copy/project/package-lock.json"
  else cp -- "$base/package-lock.json" "$copy/project/package-lock.json"; fi
  if ! jq -e 'type == "object" and (has("workspaces") | not)' "$copy/project/package.json" >/dev/null 2>&1; then
    echo "$label: package.json changed but is no plain npm manifest; package-lock.json left as is"; return 0
  fi
  # Only the runner's proxy settings pass on (self-hosted runners may need them); no token, no other variable.
  local pass=(PATH="$PATH" HOME="$copy/home") name
  for name in HTTPS_PROXY https_proxy HTTP_PROXY http_proxy NO_PROXY no_proxy NODE_EXTRA_CA_CERTS; do
    if [[ -n "${!name:-}" ]]; then pass+=("$name=${!name}"); fi
  done
  if ! (cd "$copy/project" && env -i "${pass[@]}" timeout 300 npm install --package-lock-only --ignore-scripts \
      --no-audit --no-fund --userconfig="$copy/user.npmrc" --globalconfig="$copy/global.npmrc" --registry=https://registry.npmjs.org/); then
    echo "::warning::$label: package.json changed, but package-lock.json could not be resolved; it is left as the worker left it"
    return 0
  fi
  if [[ -f "$lock" && ! -L "$lock" ]] && cmp -s -- "$copy/project/package-lock.json" "$lock"; then return 0; fi
  sudo rm -f -- "$lock"
  sudo install -o "$ACCOUNT" -g "$ACCOUNT" -m 0644 -- "$copy/project/package-lock.json" "$lock"
  echo "$label: resolved package-lock.json for the changed package.json"
}

for dir in "${projects[@]}"; do
  [[ -n "$dir" ]] && refresh "$dir"
done
