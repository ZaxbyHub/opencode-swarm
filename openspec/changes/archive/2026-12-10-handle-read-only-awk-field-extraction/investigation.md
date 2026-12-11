## Hypothesis

The failure comes from treating the whole inline interpreter invocation as a potential write. No output destination or mutating operation is needed to trigger it.

## Evidence

The fixture in [the report](report.md) returned a guard denial. The [awk branch](../../../../src/hooks/shell-write-detect.ts#L6998-L7010) explicitly documents benign over-denial under #3648. The [scope guard](../../../../src/hooks/guardrails/tool-before.ts#L1918-L1953) routes qualified interpreter capabilities through write authority and otherwise denies them. [Existing tests](../../../../tests/unit/hooks/guardrails-shell-write-awk-eval-3648.test.ts#L92-L121) pin denial at an out-of-scope working directory and admission in a declared working directory; they were inspected, not run here.

## Root Cause

The current classifier reports inline `awk` as an `interpreter_eval` capability even for field extraction. The scope guard therefore does not evaluate it as an ordinary read.

## Blast Radius

Behaviour impact: **yes** — `The guard handles verified read-only field extraction`. Prefer a dedicated read-only extraction route or a positively verified, reviewed invocation shape; do not infer safety merely from absence of a write token. Do not weaken current handling of unknown grammar or options, other evaluators, or shell-level effects. Before an inline allowance is chosen, establish the actual executable and grammar provenance on supported hosts; if that proof is unavailable, keep inline denial and offer a dedicated read-only route. Prove the policy through the live adapter and guard, not only a classifier fixture.
