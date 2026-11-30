# `docs(skills)`: state Bun's `mock.module` restore semantics in the test-authoring guidance

## Summary

- **`AGENTS.md` invariant 7** now states the mechanism behind the spread-real-exports
  pattern: under Bun, `mock.restore()` does not undo a `mock.module` registration, and a
  namespace read at call time or restore time returns the MOCK rather than the original
  module. The guidance now names the required restore shape — capture the original exports
  BEFORE `mock.module` and delegate to those captures, never re-reading the live
  namespace from inside the replacement or from the restore path.
- **`.opencode/skills/writing-tests/SKILL.md`** carries the same rule in its "Mock
  Isolation Rules" section. The "Additional critical limitation" paragraph now names the
  mechanism and its two live consequences (spreading the live namespace at restore time
  re-registers the poisoned export; a mock that delegates through the live namespace
  re-enters itself), and Rule 1 now distinguishes the two roles — the spread preserves the
  OTHER exports, the capture preserves the ones you override.
- No `src/` change and no production-behaviour change: this is guidance plus the test files
  that guard it — a paragraph-scoped text pin, the Markdown machinery the pin uses and its own
  tests, a child-process behaviour probe, a mutation battery over the pin (split by concern into
  the load-bearing content legs, the legs that must SURVIVE an ordinary edit, and the
  hidden-placement legs), the probes that grade that battery's kill
  criterion, the file that grades the criterion's rejection guards, and the shared helper that
  holds the criterion and the harness it runs on. The evidence is an
  executed probe from PR #3958's feedback round — 20 pass / 2 fail with the live-namespace
  restore, 21/0 when the same file ran alone, and 31/0 when it did not run at all; a second
  probe measured 305,070 of 305,071 calls self-recursing through the live namespace, with 10
  unasserted stack-overflow warnings. Two findings in that round (FB-105 and FB-106) were
  caused by following the previous guidance exactly as written.
- The batteries' file-binding control is now a shared helper that both battery files call, so
  the two cannot drift apart. It exercises twelve cases instead of two: a leg that declares one file and edits one DIFFERENT file of the same count (which only a path comparison can reject), a leg that declares two files and edits one, a leg that declares two and edits two different ones with the same first path, a leg whose two sets share their last sorted path, a leg whose declaration differs only in case, a leg that DECLARES a path that does not exist while another file is edited, a leg whose changed path did not exist before the edit, a leg that changes a file and restores its exact original content, and three accepted legs with their results, their changed sets, their scratch trees and the launch count asserted after each. The
  runner compares the DECLARED and CHANGED file sets rather than their positions, which is what
  the control has always said the contract is, and the child launches are counted at the
  subprocess boundary as well as through the launch seam — so a runner that launched the pin
  for a rejected leg by another route would still be seen.
