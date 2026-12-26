# Fail closed across issue-tracer evidence gates (#4156)

Issue-tracer and PR-review evidence gates now preserve base bytes during generated replay, match evidence within its intended section, stop interrupted checks with an incomplete-output diagnostic, and scan tracked plus untracked changes without swallowing Git failures. Cost ledgers report unknown token-derived costs and identify malformed rows by input-file line. A failing control-byte check now refuses the field instead of accepting it.

The freeze gate and the generated base replay now use one rule to decide which frozen files are copied to the base tree. A check that passes the gate can no longer run with different files in the replay.

The deferred-work scan now reads the content of files that Git treats as binary, in tracked and in untracked changes. A NUL byte, a `-diff` attribute, a text conversion filter or UTF-16 and UTF-32 text can no longer hide a marker, within the limit in Known caveats. A file named `-` is scanned like any other. A failing stage of the scan stops it with exit 2.

The checkpoint anchor receipt now has a last field `copies=`, the digest of `repro/checkpoint.copies`. A declaration can no longer change unseen after the anchor.

The scan now covers the whole work tree when it starts in a subdirectory. `rebind-identities.sh` and `trace-check.sh merge-identity` now compare the whole tree. Diff drivers, submodule diff settings and replace refs can no longer hide a change from them. `trace-check.sh` now exits 2 when its control-byte check fails. The cost ledger now says when every actionable finding is in a row with unknown cost.

## Why

These checks previously allowed copied head files, substring matches, swallowed signals and Git errors, binary diffs, or incomplete token data to appear successful or misleading.

## Migration steps

- An open trace made with skill 3.2.0 or older fails `verify-generated` as stale when a `PRESERVING` or `DISCRIMINATING` check froze a file that exists at its base. To keep the replay as it was, list each such file as `<check id><TAB><path>` in `repro/checkpoint.copies`, also when the bytes are equal. The driver, the manifest and a published anchor receipt then stay valid, unless the driver has `--frozen-copy` for a `NEW-SURFACE` check. Some 3.1.1 and 3.2.0 skills wrote that. No declaration repairs such a driver: a checkpoint or amendment must generate it again, and the trace then needs a new anchor receipt. Do not otherwise add or amend a checkpoint only for this: that makes a published receipt invalid.
- An anchor receipt without `copies=` still verifies for such a trace. `verify-anchor` prints a note, because that receipt does not bind the declarations.
- Refresh or remove user-level `issue-tracer` copies older than 3.2.1, then run `trace-check.sh handshake`. Older scripts report some new replay drivers as stale and refuse the new receipt as malformed.
- A check that must fail at base, and whose test file already exists at base with other content, needs a `<check id><TAB><path>` line in `repro/checkpoint.copies`. For a Bun test file, the checkpoint command refuses the check without that line and names the file. For any other file, such as a shell check, the command accepts the check. The replay then runs the base bytes of that file, so a resulting failure appears only at the replay.
- A checkpoint command can refuse an older check that it accepted before, when a declaration in `repro/checkpoint.copies` changed after the check was frozen. The refusal names the reason.

## Breaking changes

- Open traces can need the declaration step above.
- The deferred-work scan stops with exit 2 at an untracked nested repository or linked worktree. Ignore or remove the entry. For an untracked symlink it reads the link text and does not follow the link. It leaves out `.agents/issue-traces/` at the top of the work tree.
- The checkpoint command refuses a new path with an empty component, such as `tests//x.test.ts`, and a path that differs only in the case of ASCII letters from the same file at base.

## Known caveats

- The deferred-work scan does not decode compressed or encoded content.
- A bare-word marker in UTF-16 or UTF-32 text is missed when the nearest non-NUL byte of an adjacent character, without a separator, is an ASCII letter, digit or underscore. U+4E2D directly before a UTF-16LE marker is one example.
- A UTF-16LE or UTF-32 bare-word marker is also missed directly after a NUL-terminated ASCII string.
- Random bytes that spell a short marker are reported.
- `rebind-identities.sh` does not see a change that a Git clean filter removes.
