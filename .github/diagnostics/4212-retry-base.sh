#!/usr/bin/env bash
set -euo pipefail
evidence=$2
base=c43fd2c5310fef3c2b624d668297c981cab33def
test "$(git rev-parse HEAD)" = "$base"
trace=.agents/issue-traces/4212-context-flush
spec=tests/unit/hooks/agent-activity-retry-truncation.test.ts
cp "../packet/$spec" "$spec"
cp ../packet/.github/diagnostics/4212-manifest18 "$trace/repro/checkpoint.manifest"
cp ../packet/.github/diagnostics/4212-retry-table.md "$trace/02-reproduction.md"
sha256sum "$spec" > "$evidence/C10-fixture.sha256"
bash .opencode/skills/issue-tracer/scripts/repro-check.sh run --base-only --slug 4212-context-flush --base "$base" --timeout 25 --class DISCRIMINATING --id C10 --expect '-.*"body": ""' --copy "$spec" -- bun test --isolate --timeout 20000 "$spec"
cp "$trace/repro/C10.base.log" "$evidence/C10.base.log"
bash .opencode/skills/issue-tracer/scripts/repro-check.sh checkpoint --slug 4212-context-flush --id C10 --argv "bun test --isolate --timeout 20000 $spec" --expect '-.*"body": ""' --base "$base" "$spec"
bash .opencode/skills/issue-tracer/scripts/repro-check.sh verify-checkpoint --slug 4212-context-flush
bash .opencode/skills/issue-tracer/scripts/repro-check.sh verify-generated --slug 4212-context-flush
cp "$trace/repro/checkpoint.manifest" "$evidence/checkpoint.manifest"
cp "$trace/repro/replay-base.sh" "$evidence/replay-base.sh"
