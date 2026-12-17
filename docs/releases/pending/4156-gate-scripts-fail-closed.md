# Fail closed across issue-tracer evidence gates

Issue-tracer and PR-review evidence gates now preserve base bytes during generated replay, match evidence within its intended section, stop interrupted checks with an incomplete-output diagnostic, and scan tracked plus untracked changes without swallowing Git failures. Cost ledgers report unknown token-derived costs and identify malformed rows by input-file line.

## Why

These checks previously allowed copied head files, substring matches, swallowed signals and Git errors, or incomplete token data to appear successful or misleading.

## Migration steps

None.

## Breaking changes

None.

## Known caveats

None.
