---
"opencode-swarm": patch
---

## Destructive guard wrapper hardening — nested substitutions, cmd.exe prefixes, link forms

The destructive-command guard now inspects command text hidden behind syntactic wrappers, closing the fail-open surface in three areas (#4072, #4077, #4082):

- **Substitution bodies (#4077):** `$(...)` and backtick bodies are extracted recursively (to depth/candidate caps that fail closed), inside double quotes but never single quotes, including nested process substitution and bodies inside `bash -c`-style payloads. Inert text inside neutralized quoted-heredoc bodies stays out of the candidate set.
- **cmd.exe statement prefixes (#4082):** `@`, leading redirects, `if [not] [/i] [exist|errorlevel|defined|comparison]`, `for ... do`, `start ...`, and parenthesized blocks are unwrapped to candidate bodies; the bash write-analysis peel never peels redirects (bash control-flow words suppress the peel), so benign cmd statements parse and outside writes keep their authorization.
- **Link-creation forms (#4072):** mklink tokens whose cmd switch text is not `/[jdh]` are read as whole positional paths; every mklink invocation is link-creating (no-switch and `/H` included); `ln`/`cp -s` check every operand plus `-t/--target-directory`; `New-Item` default/`ItemType` pipeline properties arm the link rule; drive-relative New-Item targets fail closed; GNU `time -o FILE` tails are extracted.

Literal in-scope targets remain allowed; unverifiable targets fail closed. `/swarm guardrail explain` shares the same collector, so its predictions match the gate.

## Caveats

- Launcher-position coverage is bounded: `exec cmd` / `(cmd ...)` / bare `cmd.exe` are read; a launcher past a variable assignment (`FOO=1 cmd ...`), a launcher glued to its switch (`cmd //cmklink ...`), a brace-expanded link verb (`m{k,}link ...`), an `mklink` inside a single-quoted `trap ... EXIT` body, an `mklink` inside a kept quote (`cmd //c 'mklink /J "my link" sub'` — the kept quote around the link name creates the link at `\my link\` on the current drive), a launcher named by a variable (`"$COMSPEC"`) or a glob, and input piped to `cmd` are not read (#4082). A **quoted destructive payload after `if exist`** (`cmd /c if exist x "rd /s /q ../outside"`) is also not read; this edge is pre-existing at merge-base and is tracked on #4082.
- Superlinear redirect-heavy commands are tracked on #4082 (separate bound/linear fix + timing test) — a known follow-up, not fixed here. Measured on comment-0 main and #4081 (not on this PR head — attribution caveat): 10 KB ≈ 1.4 s and 20 KB ≈ 2.7 s on main; 100 KB ≈ 33.4 s on main vs. ~25.7 s on #4081; 500 KB ≈ 698 s on #4081 (main 500 KB not measured). At 500 KB, the junction arm accounts for only about ~6.5 s of that time; the rest is elsewhere in the gate pipeline. These numbers are main-side measurements, not a measurement of this head; the timing defect is an open maintainer decision (superlinear bound vs. linear fix) tracked on #4082.
- Write-analysis peel scoping: the F-3 fail-closed return only blocks the bare `for … do` / `if …` write shapes (un-parseable after peel). A plain simple-command form (e.g. bare `start "" /b copy a.md b`) and every `cmd /c`-wrapper-led write shape parse cleanly and vacuously allow the declared-scope write — it is not closed here. The remaining Windows write-detector prefix-chain gap is tracked in #4176 (Priority follow-up from this PR).
