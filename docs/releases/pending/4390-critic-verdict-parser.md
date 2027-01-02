### Fixed

- A critic answer that states a negative verdict no longer counts as an approval because another line says `APPROVED`. Before, the verdict check for plan approval, critic gates, and the sounding-board retry approval silently skipped verdict lines that it could not read, such as `**VERDICT:** REJECTED`, `VERDICT: REJECTED - gaps`, `## VERDICT: REJECTED`, or `Verdict: REPHRASE`. Now such a line blocks the approval, also when the verdict is on the line below its label. The output template (`VERDICT: APPROVED | NEEDS_REVISION | REJECTED`) and fenced, quoted, or indented examples are still ignored.
- `VERDICT: **APPROVED**`, `**VERDICT:** APPROVED`, and `**VERDICT: APPROVED**` are now read as approvals. The same bold formats work for `NEEDS_REVISION` and `REJECTED`.

### Changed

- An answer that has a clean approval and also a verdict line with extra text, such as `VERDICT: APPROVED - sound` or `VERDICT: APPROVED | CONFIDENCE: HIGH`, is no longer accepted. The same applies to an empty `Verdict:` label with other text on the next line. Run the critic again to get one clear `VERDICT: APPROVED` line.
