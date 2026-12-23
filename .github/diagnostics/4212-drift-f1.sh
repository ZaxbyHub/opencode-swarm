#!/usr/bin/env bash
set -euo pipefail
test "$(git rev-parse HEAD)" = 62caf4b218db8c7aceac97776890765b7ea8963a
test "$(git rev-parse '160dc2b770a61560b6e65bbb4cfce6c2e87b75bf^{commit}')" = 160dc2b770a61560b6e65bbb4cfce6c2e87b75bf
printf 'captured-workflow-commit=%s\n' 160dc2b770a61560b6e65bbb4cfce6c2e87b75bf > "$2/capture-proof.txt"
timeout --kill-after=5s 120s bun run drift:check --enforce --no-report > "$2/drift.stdout.txt" 2> "$2/drift.stderr.txt"
