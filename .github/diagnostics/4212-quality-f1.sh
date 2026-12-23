#!/usr/bin/env bash
set -euo pipefail
base=$1
evidence=$2
test "$(git rev-parse HEAD)" = 62caf4b218db8c7aceac97776890765b7ea8963a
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
check typecheck bun run typecheck
check vendored bun run scripts/check-vendored-surface-probe.ts
check lint bun run lint:ci
check tools bun run scripts/check-tool-registration.ts
for cmd in mock-cleanup invariants cross-contamination test-clock runtime-src-refs events retention registry-citations core-events shell-audit trajectory-store test-file-cap pending-fragment gate-portability bare-spawn test-tmpdir bash-portability error-channel-discard path-identity token-formula; do
  check "$cmd" bun run "check:$cmd"
done
check vacuous bun run scripts/check-vacuous-assertions.ts
check config-consumption bun run scripts/check-config-consumption.ts
pushd scripts/swarm-model > /dev/null
check swarm-model node --test
popd > /dev/null
check drift bun run drift:check --enforce --no-report
check focused-unit bun run test:unit:ci tests/unit/hooks/agent-activity-retry-truncation.test.ts tests/unit/hooks/agent-activity-flush-hardening.test.ts tests/unit/hooks/agent-activity-deferred-batch.test.ts tests/unit/hooks/agent-activity-async-truncation.test.ts tests/unit/hooks/agent-activity.test.ts tests/unit/hooks/agent-activity-lost-update-regression.test.ts tests/unit/hooks/agent-activity-lost-update-guard-states.test.ts tests/unit/hooks/agent-activity-atomic-write.test.ts
trace=.agents/issue-traces/4212-context-flush
cp ../packet/.github/diagnostics/4212-manifest19 "$trace/repro/checkpoint.manifest"
cp ../packet/.github/diagnostics/4212-table-current.md "$trace/02-reproduction.md"
cp ../packet/.github/diagnostics/4212-plan-current.md "$trace/05-fix-plan.md"
cp "$trace/repro/checkpoint.manifest" "$trace/repro/checkpoint-candidate.manifest"
original=$(git hash-object --no-filters "$trace/repro/checkpoint.manifest")
python3 ../packet/.github/diagnostics/4212-table-only.py "$trace" > "$trace/repro/checkpoint-table.tsv"
node .opencode/skills/issue-tracer/scripts/generate-checkpoint-artifacts.mjs "$trace/repro/checkpoint-candidate.manifest" "$trace" 4212-context-flush --publish "$original" < "$trace/repro/checkpoint-table.tsv" > "$evidence/checkpoint-publish.stdout.txt" 2> "$evidence/checkpoint-publish.stderr.txt"
check checkpoint-verify bash .opencode/skills/issue-tracer/scripts/repro-check.sh verify-checkpoint --slug 4212-context-flush
check checkpoint-generated bash .opencode/skills/issue-tracer/scripts/repro-check.sh verify-generated --slug 4212-context-flush
cp "$trace/repro/checkpoint.manifest" "$evidence/checkpoint.manifest"
cp "$trace/repro/replay-base.sh" "$evidence/replay-base.sh"
cp "$trace/05-fix-plan.md" "$evidence/05-fix-plan.md"
git status --porcelain --untracked-files=no > "$evidence/source-status.txt"
exit "$failed"
