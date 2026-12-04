# Reject PR body placeholders

## What changed

PR Standards now rejects unfilled invariant-audit template lines and test plans without a validation item. This applies to automatic and manually dispatched validation.

## Why

Required section headings could previously pass the check even when the body contained only template text.
