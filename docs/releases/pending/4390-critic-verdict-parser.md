# A contradicted critic approval no longer counts (#4390)

### Fixed

- A critic answer with a labelled negative verdict no longer counts as an approval because another line says `APPROVED`. Before, the verdict check for plan approval, critic gates, and the sounding-board retry approval silently skipped verdict lines that it could not read, such as `**VERDICT:** REJECTED`, `VERDICT: REJECTED - gaps`, `## VERDICT: REJECTED`, `Final verdict: REJECTED`, or `Verdict: REPHRASE`. Now such a line blocks the approval, also when the verdict is on the line below its label. The output template (`VERDICT: APPROVED | NEEDS_REVISION | REJECTED`) and fenced, quoted, or deeply indented (four columns or more) examples are still ignored. A table line never proves a verdict, but a labelled line with `|` can block one. A fence or quote directly below an empty `Verdict:` label does block.
- `VERDICT: **APPROVED**`, `**VERDICT:** APPROVED`, and `**VERDICT: APPROVED**` are now read as approvals. The same bold formats work for `NEEDS_REVISION` and `REJECTED`.
- On OpenCode 2, a verdict on the first or the last line of a foreground critic answer is now read. Before, an answer that was only `VERDICT: APPROVED` was refused, and an example in a code fence on the first line could count as an approval.

### Changed

- An answer that has a clean approval and also a verdict line with extra text, such as `VERDICT: APPROVED - sound` or `VERDICT: APPROVED | CONFIDENCE: HIGH`, is no longer accepted. The same applies to an empty `Verdict:` label with other text on the next line, and to a line that starts with `REJECTED`, `Rejected`, or `Needs revision` under a `## Verdict` heading. Run the critic again to get one clear `VERDICT: APPROVED` line.
- A verdict line whose bold marks do not close on the same line, such as `**VERDICT: APPROVED`, cannot prove an approval. An unreadable negative verdict still blocks one.
- A critic answer whose task envelope says that the task failed, was cancelled, or is still running never gives an approval, also when its text has an `APPROVED` line.
- A foreground critic answer that was cut because it is too long is refused. On OpenCode 2, an answer that is completely inside a code fence is refused too.

### Known limits

- As before this change, an answer can still read as `APPROVED` when a code fence is never closed before the rejection, when an unlabelled `REJECTED` is far above the end, when it quotes a complete multi-line approved envelope, or when OpenCode 1 cut a long answer that quotes the closing tags `</task_result>` and `</task>` together. On OpenCode 2, the first two limits now also apply to an approval on the first or last line of a foreground answer.
