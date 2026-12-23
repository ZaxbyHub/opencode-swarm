# Reproduction — #4212

Base source: 9441b238ace65125b8ce9a2fb7fc45ebf4823619. The focused source snapshot was constructed from that Git revision and a single independently authored, untracked regression file. No Git history was exported.

R640 Linux job 45ff9ece46204ff2ae29000dd97ddaf7 ran Bun 1.3.13. Manifest SHA-256 3c7a4d5a45bd0eb86b93d3db2d568286f71bbdd16fefe6d39fcf2349850a3764. Regression file SHA-256 55db04d71b86520d158c02fdf86533ed542e2935eb9170daf90108ebdc737357. Remote cleanup verified.

The aggregate wrapper exited 0 because the regression leg exited 1 and the compatibility leg exited 0. The regression file ran all six cases. Its observed failures were the already-landed edit during setImmediate, an edit after fsync, loss of the added Available Skills section, overlapping flushes, an overwritten file observed after truncation, and 245 stat observations against a maximum of 30 in the burst test. All 51 adjacent tests passed. The combined burst test stopped at the attempted-work assertion, so this leg did not independently observe the warning assertion. The existing debug-only warning behavior was traced in source.

The direct source run does not fulfill the canonical repro-check.sh replay. That script binds the base revision with git rev-parse and materializes it with git worktree add. The R640 ordinary source runner does not carry Git metadata. The exact-Git isolated executor was subsequently established by GitHub Actions run 51342643363.

Evidence: repro/r640-baseline-receipt.json, repro/r640-baseline-output.txt, and repro/base-source-binding.json.

## Acceptance checks

| AC | class | check | argv | expect | pre-fix | post-fix | notes |
|---|---|---|---|---|---|---|---|
| AC1 | DISCRIMINATING | C1 | bun test --isolate --timeout 20000 -t 'event-loop yield' tests/unit/hooks/agent-activity-flush-hardening.test.ts | Expected to contain: "External edit during yield" | RED | GREEN | GitHub canonical base replay, independently authored test |
| AC2 | DISCRIMINATING | C2 | bun test --isolate --timeout 20000 -t 'after temp-file fsync' tests/unit/hooks/agent-activity-flush-hardening.test.ts | Expected to contain: "External edit after fsync" | RED | GREEN | GitHub canonical base replay, independently authored test |
| AC3 | DISCRIMINATING | C3 | bun test --isolate --timeout 20000 -t 'Available Skills writer' tests/unit/hooks/agent-activity-flush-hardening.test.ts | Expected to contain: "## Available Skills" | RED | GREEN | GitHub canonical base replay, independently authored test |
| AC4 | DISCRIMINATING | C4 | bun test --isolate --timeout 20000 -t 'three flush triggers' tests/unit/hooks/agent-activity-flush-hardening.test.ts | Expected: false | RED | GREEN | GitHub canonical base replay, independently authored test |
| AC5 | DISCRIMINATING | C5 | bun test --isolate --timeout 20000 -t 'file truncated during an edit' tests/unit/hooks/agent-activity-flush-hardening.test.ts | -.*"body": "" | RED | GREEN | GitHub canonical base replay, independently authored test |
| AC6 | DISCRIMINATING | C6 | bun test --isolate --timeout 20000 -t 'persistent skips are bounded' tests/unit/hooks/agent-activity-flush-hardening.test.ts | -.*"starts": 42 | RED | GREEN | GitHub canonical base replay, independently authored test |
| AC7 | PRESERVING | C7 | bun test --isolate --timeout 20000 tests/unit/hooks/agent-activity.test.ts tests/unit/hooks/agent-activity-lost-update-regression.test.ts tests/unit/hooks/agent-activity-lost-update-guard-states.test.ts tests/unit/hooks/agent-activity-atomic-write.test.ts | - | GREEN | GREEN | Existing compatibility |
| AC8 | NON-EXECUTABLE | DOCS_ONLY | - | - | - | GREEN | Issue permits a documented timestamp resolution limit. Release fragment and engineering docs must state the exact residual. |

| AC9 | DISCRIMINATING | C8 | bun test --isolate --timeout 20000 tests/unit/hooks/agent-activity-deferred-batch.test.ts | -.*"observations": 12 | RED | GREEN | Coalesced in-flight batch companion |
| AC10 | DISCRIMINATING | C9 | bun test --isolate --timeout 20000 tests/unit/hooks/agent-activity-async-truncation.test.ts | -.*"body": "" | RED | GREEN | Async truncation companion |

| AC11 | DISCRIMINATING | C10 | bun test --isolate --timeout 20000 tests/unit/hooks/agent-activity-retry-truncation.test.ts | -.*"body": "" | RED | pending | Whole-flush nonempty observation survives a retry; final criticF1 |

## Canonical exact-base replay

GitHub Actions run https://github.com/ZaxbyHub/opencode-swarm/actions/runs/51342643363 fetched exact base with depth 1. The canonical repro-check.sh run --base-only produced C1-C6 RED with their expected signatures and C7 GREEN (51 tests). Artifact identity.txt records exit 0 and verified cleanup. Earlier diagnostic runs and their failures are recorded in repro/github-executor.md.

## Commands Tried

Run 51342643363 executed the canonical commands listed in repro/github-base/stdout.txt. C1-C6 returned the expected RED base result, and C7 returned GREEN.

## Reproduction Verdict

CONFIRMED. All six intended regression assertions failed on exact base and 51 existing checks passed.

## Red checkpoint
manifest: repro/checkpoint.manifest
checkpoint-tree-id: 46a76550ae66e11ef4d613f1ceeff2b564d2bf00
