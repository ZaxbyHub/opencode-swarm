# Test teardown: Windows `EBUSY` while removing temp folders

## What changed

Four test files now remove their temp folders with `removeTreeWithRetry`. Two
of them also wait for writes they start before they remove the folder.

## Why

Windows container CI lanes failed in these files with `EBUSY: resource busy or
locked` during teardown.

## Migration

None. Tests only.

## Known caveats

Other test files that call `rmSync` in teardown can still fail the same way.
