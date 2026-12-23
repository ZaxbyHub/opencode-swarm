#!/usr/bin/env bash
set -euo pipefail
test "$(git rev-parse HEAD)" = c43fd2c5310fef3c2b624d668297c981cab33def
python3 ../packet/.github/diagnostics/4212-final-mutations.py "$2"
git diff --exit-code -- src/hooks/agent-activity.ts
