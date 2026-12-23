#!/usr/bin/env bash
set -euo pipefail
test "$(git rev-parse HEAD)" = fc38ebcc9bb13eb23c2c1cc594aef78df37fa1d6
evidence=$2
failed=0
check() {
  local label=$1
  shift
  local rc=0
  timeout --kill-after=5s 180s "$@" > "$evidence/$label.stdout.txt" 2> "$evidence/$label.stderr.txt" || rc=$?
  printf '%s exit=%s\n' "$label" "$rc" | tee -a "$evidence/quality-inventory.txt"
  if [ "$rc" -ne 0 ]; then failed=1; fi
}
check build bun run build
check node-import node --input-type=module -e "await import('./dist/index.js'); console.log('dist import OK')"
check package bun run package:smoke
git status --porcelain --untracked-files=no > "$evidence/source-status.txt"
exit "$failed"
