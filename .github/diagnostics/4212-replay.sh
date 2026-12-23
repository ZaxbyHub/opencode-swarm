#!/usr/bin/env bash
set -euo pipefail
base=$1
evidence=$2
slug=4212-context-flush
trace=".agents/issue-traces/$slug"
runner=.opencode/skills/issue-tracer/scripts/repro-check.sh
spec=tests/unit/hooks/agent-activity-flush-hardening.test.ts
test "$(git rev-parse HEAD)" = fc38ebcc9bb13eb23c2c1cc594aef78df37fa1d6
execute() {
  local id=$1 class=$2 expect=$3 filter=$4
  local replaybase="$base"
  if [ "$id" = C10 ]; then replaybase=c43fd2c5310fef3c2b624d668297c981cab33def; fi
  shift 4
  local argv=(bun test --isolate --timeout 20000)
  if [ -n "$filter" ]; then argv+=(-t "$filter"); fi
  argv+=("$@")
  local cmd=(bash "$runner" run --slug "$slug" --base "$replaybase" --timeout 25 --class "$class" --id "$id")
  if [ -n "$expect" ]; then cmd+=(--expect "$expect"); fi
  if [ "$class" = DISCRIMINATING ]; then cmd+=(--copy "$spec"); fi
  if [ "$id" = C10 ]; then cmd+=(--copy tests/unit/hooks/agent-activity-retry-truncation.test.ts); fi
  if [ "$id" = C9 ]; then cmd+=(--copy tests/unit/hooks/agent-activity-async-truncation.test.ts); fi
  if [ "$id" = C8 ]; then cmd+=(--copy tests/unit/hooks/agent-activity-deferred-batch.test.ts); fi
  cmd+=(-- "${argv[@]}")
  printf 'argv: '; printf '%q ' "${cmd[@]}"; printf '\n'
  local result=0
  "${cmd[@]}" || result=$?
  cp "$trace/repro/$id.base.log" "$evidence/$id.base.log"
  cp "$trace/repro/$id.head.log" "$evidence/$id.head.log"
  printf '%s exit=%s\n' "$id" "$result"
  return "$result"
}
failed=0
execute C1 DISCRIMINATING 'Expected to contain: "External edit during yield"' 'event-loop yield' "$spec" || failed=1
execute C2 DISCRIMINATING 'Expected to contain: "External edit after fsync"' 'after temp-file fsync' "$spec" || failed=1
execute C3 DISCRIMINATING 'Expected to contain: "## Available Skills"' 'Available Skills writer' "$spec" || failed=1
execute C4 DISCRIMINATING 'Expected: false' 'three flush triggers' "$spec" || failed=1
execute C5 DISCRIMINATING '-.*"body": ""' 'file truncated during an edit' "$spec" || failed=1
execute C6 DISCRIMINATING '-.*"starts": 42' 'persistent skips are bounded' "$spec" || failed=1
execute C7 PRESERVING '' '' tests/unit/hooks/agent-activity.test.ts tests/unit/hooks/agent-activity-lost-update-regression.test.ts tests/unit/hooks/agent-activity-lost-update-guard-states.test.ts tests/unit/hooks/agent-activity-atomic-write.test.ts || failed=1

execute C8 DISCRIMINATING '-.*"observations": 12' "" tests/unit/hooks/agent-activity-deferred-batch.test.ts || failed=1

execute C9 DISCRIMINATING '-.*"body": ""' "" tests/unit/hooks/agent-activity-async-truncation.test.ts || failed=1
execute C10 DISCRIMINATING '-.*"body": ""' "" tests/unit/hooks/agent-activity-retry-truncation.test.ts || failed=1
bun test --isolate --timeout 20000 tests/unit/hooks/agent-activity-async-truncation.test.ts > "$evidence/async-truncation.stdout.txt" 2> "$evidence/async-truncation.stderr.txt" || failed=1
python3 "../packet/.github/diagnostics/4212-mutations.py" "$evidence" || failed=1
bun run typecheck > "$evidence/typecheck.stdout.txt" 2> "$evidence/typecheck.stderr.txt" || failed=1
bun run check:registry-citations > "$evidence/registry.stdout.txt" 2> "$evidence/registry.stderr.txt" || failed=1
bun run check:retention > "$evidence/retention.stdout.txt" 2> "$evidence/retention.stderr.txt" || failed=1
bun run test:unit:ci tests/unit/evidence/task-file.test.ts tests/unit/hooks/agent-activity-context-md-stale-read-regression.test.ts tests/unit/hooks/agent-activity-adversarial.test.ts > "$evidence/wrapper-unit.stdout.txt" 2> "$evidence/wrapper-unit.stderr.txt" || failed=1
bun run lint:ci > "$evidence/lint.stdout.txt" 2> "$evidence/lint.stderr.txt" || failed=1
bun run build > "$evidence/build.stdout.txt" 2> "$evidence/build.stderr.txt" || failed=1
bun run drift:check --enforce --no-report > "$evidence/drift.stdout.txt" 2> "$evidence/drift.stderr.txt" || failed=1
exit "$failed"
