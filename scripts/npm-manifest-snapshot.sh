#!/usr/bin/env bash
# Before the worker gets the checkout: remember every npm manifest and lockfile pair (the root one and projects in
# subdirectories such as frontend/), so the step after the agent can tell whether the worker changed dependencies.
# Only plain npm projects count: regular files, no workspaces, no node_modules or .git, at most MAX_PROJECTS.
# The relative directories are listed in npm-base/projects ("." is the root); each pair is copied under
# npm-base/<directory>/.
set -euo pipefail
TARGET="${HARNESS_WORKSPACE:?}"; BASE="${RUN_DIRECTORY:?}/npm-base"
MAX_PROJECTS="${NPM_SNAPSHOT_MAX_PROJECTS:-20}"
mkdir -p "$BASE"
: > "$BASE/projects"
count=0
while IFS= read -r -d '' manifest; do
  rel="${manifest#"$TARGET"/}"; dir="$(dirname -- "$rel")"
  # Plain relative paths only: no newlines, no "..", no leading dash.
  if [[ "$dir" == *$'\n'* || "$dir" == *..* || "$dir" == -* ]]; then echo "npm snapshot: skipped $dir (unusual path)"; continue; fi
  [[ -f "$TARGET/$dir/package-lock.json" && ! -L "$TARGET/$dir/package-lock.json" && ! -L "$manifest" ]] || continue
  [[ "$(wc -c < "$manifest")" -le 1000000 ]] || { echo "npm snapshot: skipped $dir (package.json too large)"; continue; }
  jq -e 'type == "object" and (has("workspaces") | not)' "$manifest" >/dev/null 2>&1 || { echo "npm snapshot: skipped $dir (no plain npm manifest)"; continue; }
  if (( count >= MAX_PROJECTS )); then echo "npm snapshot: more than $MAX_PROJECTS npm projects, $dir and later ones are not tracked"; break; fi
  mkdir -p "$BASE/$dir"
  cp -- "$manifest" "$TARGET/$dir/package-lock.json" "$BASE/$dir/"
  printf '%s\n' "$dir" >> "$BASE/projects"
  count=$((count + 1))
done < <(find "$TARGET" \( -name node_modules -o -name .git \) -prune -o -type f -name package.json -print0 | sort -z)
echo "npm snapshot: $count npm project(s) tracked"
