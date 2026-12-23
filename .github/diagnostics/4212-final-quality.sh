#!/usr/bin/env bash
set -euo pipefail
base=$1
evidence=$2
test "$(git rev-parse HEAD)" = c43fd2c5310fef3c2b624d668297c981cab33def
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
pushd scripts/swarm-model > /dev/null
check swarm-model node --test
popd > /dev/null
check package bun run package:smoke
check registry bun run check:registry-citations
check retention bun run check:retention
trace=.agents/issue-traces/4212-context-flush
cp ../packet/.github/diagnostics/4212-amended.manifest "$trace/repro/checkpoint.manifest"
cp ../packet/.github/diagnostics/4212-acceptance.md "$trace/02-reproduction.md"
cp ../packet/.github/diagnostics/4212-plan.md "$trace/05-fix-plan.md"
cp "$trace/repro/checkpoint.manifest" "$trace/repro/checkpoint-candidate.manifest"
original=$(git hash-object --no-filters "$trace/repro/checkpoint.manifest")
node .opencode/skills/issue-tracer/scripts/generate-checkpoint-artifacts.mjs "$trace/repro/checkpoint-candidate.manifest" "$trace" 4212-context-flush --publish "$original" < ../packet/.github/diagnostics/4212-table.tsv > "$evidence/metadata.stdout.txt" 2> "$evidence/metadata.stderr.txt"
cp "$trace/repro/checkpoint.manifest" "$evidence/checkpoint.manifest"
cp "$trace/repro/replay-base.sh" "$evidence/replay-base.sh"
cp "$trace/05-fix-plan.md" "$evidence/05-fix-plan.md"
check checkpoint-verify bash .opencode/skills/issue-tracer/scripts/repro-check.sh verify-checkpoint --slug 4212-context-flush
check checkpoint-generated bash .opencode/skills/issue-tracer/scripts/repro-check.sh verify-generated --slug 4212-context-flush
git status --porcelain --untracked-files=no > "$evidence/source-status.txt"
exit "$failed"
