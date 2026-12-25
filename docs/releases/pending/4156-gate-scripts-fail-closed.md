# Fail closed across issue-tracer evidence gates (#4156)

Issue-tracer and PR-review evidence gates now preserve base bytes during generated replay, match evidence within its intended section, stop interrupted checks with an incomplete-output diagnostic, and scan tracked plus untracked changes without swallowing Git failures. Cost ledgers report unknown token-derived costs and identify malformed rows by input-file line. A failing control-byte check now refuses the field instead of accepting it.

The freeze gate and the generated base replay now use one rule to decide which frozen files are copied to the base tree. A check that passes the gate can no longer run with different files in the replay.

The deferred-work scan now reads the content of files that Git treats as binary, in tracked and in untracked changes. A NUL byte, a `-diff` attribute, a text conversion filter or UTF-16 and UTF-32 text can no longer hide a marker. An untracked file named `-` no longer makes the scan skip the files after it. A failing stage of the scan stops it with exit 2.

## Why

These checks previously allowed copied head files, substring matches, swallowed signals and Git errors, binary diffs, or incomplete token data to appear successful or misleading.

## Migration steps

- Regenerate `repro/replay-base.sh` of an open trace by adding or amending a checkpoint. `verify-generated` reports an old driver as stale.
- A check that must fail at base, and whose test file already exists at base with other content, needs a `<check id><TAB><path>` line in `repro/checkpoint.copies`. The checkpoint command refuses the check without it and names the file.
- A checkpoint command can refuse an older check that it accepted before, when a declaration in `repro/checkpoint.copies` changed after the check was frozen. The refusal names the reason.

## Breaking changes

None.

## Known caveats

- The deferred-work scan does not decode compressed or encoded content.
- A UTF-16LE marker is missed when it follows, without a separator, a character whose high byte is an ASCII letter, digit or underscore, for example U+4E2D.
- Random bytes that spell a short marker are reported.
