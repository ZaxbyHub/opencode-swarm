---
"opencode-swarm": patch
---

## Destructive guard wrapper hardening — nested substitutions, cmd.exe prefixes, link forms

The destructive-command guard now reads command text hidden behind syntactic wrappers. This narrows the fail-open surface in three areas (#4072, #4077, #4082). #4082 stays open for the launcher spellings listed under the caveats below.

- **Prefixes and wrapper hops compose (#4082):** the guard reads a command hidden behind cmd.exe statement prefixes and wrapper hops in any order, up to the bound below.
  - The cmd.exe prefixes are `@` (a whole run of them), leading redirects (a quoted span glued to the target is part of it), `if`, `for ... do`, `start ...` and parenthesized blocks.
  - The `if` condition is split into tokens by cmd.exe's rules. A space, `,`, `;` or `=` separates tokens, and a quoted span is part of its token. The forms read are `[/i] [not] exist|errorlevel|defined|cmdextversion X`, `a==b` and `a EQU|NEQ|LSS|LEQ|GTR|GEQ b`, in any letter case.
  - A caret escape outside quotes stays in its token, as on cmd.exe, so `cmd /c if a^ b^ c^ d==a^ b^ c^ d rd /s /q ..\x` and `if exist x^ y rd …` reach the rd. The same applies to a leading redirect target (`>a^ b rd …`). A caret inside a keyword, switch or verb (`ex^ist`, `^/i`, `d^o`, `co^py`) is removed before the word is read.
  - An `if` condition or `for` head outside that grammar is never peeled to the rest of the line.
    - The first eight places the body could start are checked: the condition tokens for `if`, and the text after each `do` for `for`.
    - When text remains past the eighth place and cmd.exe runs the head, the command is refused with one reason ("runs past the 8 places its command could start"). The gate and `/swarm guardrail explain` give the same reason.
    - cmd.exe runs the head behind a cmd launcher (`cmd /c`, `cmd //c`, and the other launchers described under the wrapper hops below), also when the launcher sits behind `env`, `sudo`, `bash -c` or `powershell -Command`. It also runs the head after `start`, bare or as Git's start script, because Git Bash's `start` runs `cmd //c start`. In the `shell` tool, it runs every top-level segment when the host reports cmd.exe as its shell. The host report alone decides: before it, no top-level segment is read as cmd.exe text.
    - The `bash` tool runs a top-level segment on bash, where a cmd-style head without `then` is a syntax error and `IF` or `FOR` is not a command. So such a segment is not refused this way, and a long bash condition such as `if [ -n "$x" -a -f "$y" -a -d "$z" ]; then …` keeps its verdict.
    - Write analysis keeps the original command. So `if cmdextversion 2 rd /s /q ..\x` and `if "a b"=="a b" mklink …` are refused.
  - The bash prefixes are `then`, `do`, `else`, `elif`, `while`, `until`, `{`, `!`, `case WORD in`, `pattern)`, `name() {`, `function name {` and `NAME=value` assignments. An assignment value keeps blanks inside quotes, `$( … )`, `${ … }` and backticks. A substitution holding `;` is also read as one word.
  - The wrapper hops are `cmd /c`, `cmd //c`, `bash -c`, `start cmd /c "..."` and the other unwrapped launchers. The write rules read a cmd.exe hop only in the spaced form (`cmd /d /c …`). The destructive rules recognise a cmd.exe launcher by its binary and read its arguments as cmd.exe does:
    - the binary is `cmd` or `cmd.exe` alone or at the end of a path, quoted or not (a double-quoted path may hold an apostrophe), `%COMSPEC%`, or `$COMSPEC`, `${COMSPEC}`, `${COMSPEC:-…}`, `${COMSPEC:=…}` and `${COMSPEC:?…}` with or without the colon, quoted or not;
    - the command is the text after the first `/c`, `/k` or `/r` behind the binary in the same cmd.exe statement, wherever it is: past any other switch (`/foo`, `/-`, `/`, `/dx`, `/e:o-n`), past a word that is no switch, or glued to a word (`cmd/c`, `cmd /d/c`); blanks, `,`, `;` and `=` before the command are skipped (`cmd /c,rd …`), and the command may be glued to the switch (`cmd /c"rd …"`);
    - after a recognised cmd binary, text the guard cannot read is refused. With no `/c`, `/k` or `/r`, cmd.exe runs nothing from its arguments, and the guard allows the launcher only when its arguments hold no delete, link or launcher word; otherwise it refuses it with one reason ("cmd.exe launcher has no `/c`, `/k` or `/r` the guard can read"), a deliberate over-block;
    - text cmd.exe runs is split at cmd.exe's operators (`&`, `&&`, `|`, `||`, line ends), never at `;`, and, when it holds a delete, link or launcher word, is read once more with `,`, `;` and `=` as blanks (only cmd.exe's built-ins read them as blanks), so `echo hi & cmd;/c rd …` and `cmd /c rd;/s;/q ..\x` are read; bash text still splits at `;`;
    - a quoted cmd.exe path inside a `/c` payload (`cmd /s /c ""C:\…\cmd.exe" /c rd …"`);
    - Git's start script, by any path that resolves to `/usr/bin/start` or `/bin/start` (`//`, `.` and `..` components are resolved first), as `start`; any other path to a `start` is another program;
    - a `//s` word behind a cmd launcher or `start` as the `/s` Git Bash passes to cmd.exe (`"$COMSPEC" //c rd //s //q ..\x`).

    Each rule was checked on cmd.exe or from Git Bash, with a real directory removal or with an `echo` payload. Reading a launcher is linear in the length of the command. A quoted command word behind a prefix (`@"rm" …`) is read without its quotes. A payload in one quoted span behind a prefix (`@cmd //c 'rd /s /q ..\x'`) is read as the command line it holds.
  - Every segment is peeled and unwrapped again until nothing new appears. So `if exist x cmd /c @rd /s ../outside` and `@cmd /c @mklink /J l ../x` get the verdict of the bare `rd` or `mklink`.
  - A command that nests these more than 32 steps deep, or produces more than 256 forms from one segment, is refused with one reason ("too deeply to analyse"). The gate and `/swarm guardrail explain` give the same reason.
- **`start` switch grammar (#4082):** `start` switches are skipped in any order and number, before or after the quoted title, in any letter case, separated or glued (`start/b/wait`), with a quoted directory glued to `/d` (`/d"..\x y"`) read as part of the switch. The guard reads the `/`, `//` and `-` spellings. `/d`, `/affinity`, `/node` and `/machine` take an argument.
- **Working directory of a peeled body:** a prefix or a `cmd /c` hop does not change the working directory. A peeled delete's targets resolve as the bare command's do, so `@rd /s /q build` is allowed exactly when `rd /s /q build` is. `start /d DIR` (and the glued `/dDIR`) does change the directory, so a recursive delete behind it is refused as uncertain.
- **Substitution bodies (#4077):** `$(...)` and backtick bodies are extracted recursively, and the depth and candidate caps fail closed. Bodies are read inside double quotes but never inside single quotes. Nested process substitutions and bodies inside `bash -c` payloads are included.
  - A backtick body ends at the first unescaped backtick, as in bash. It is de-escaped one level before it is read again, so a nested `` \`rm …\` `` is judged by the recursive-delete rule.
  - A `$(...)` body follows bash quoting, comments and here-documents.
  - A `'` inside a double-quoted string is literal, so `echo "it's $(rm -rf ../x)"` is read.
  - An escaped backtick inside `$(...)` is a literal character. A commit message such as `git commit -m "$(cat <<'EOF' … \`x\` … EOF)"` is allowed again.
- **Write analysis of prefixed commands:** when every `if` and `for` head is read exactly, the peeled body is checked by the write detector like the bare body. A peeled `powershell -c "Copy-Item …"` is judged with its own executor.
  - Only the prefix heads are removed. A redirect ahead of the body stays with it (`if exist x >../o echo a`), and the then-branch is checked with every else-branch (`if exist x cp a ../o else echo b`).
  - A `for /f` loop, `start /d DIR` and a redirect inside the `if` condition keep the whole command unpeeled, so it is refused on the parse failure as before this release. The destructive rules also check the command a `for /f` set runs.
- **Comments in the segment split:** a quote inside a bash `#` comment no longer opens a quoted span, so `echo x # it's` followed by a line holding `rm -rf ../x` is refused.
  - A prefixed command whose verbs include a cmd.exe write verb the detector does not model is analysed unpeeled. Those verbs are `attrib`, `call`, `copy`, `del`, `deltree`, `erase`, `expand`, `makecab`, `md`, `mkdir`, `mklink`, `move`, `rd`, `rename`, `ren`, `replace`, `rmdir`, `robocopy`, `sort` and `xcopy`. Such a command keeps the fail-closed parse refusal it had before.
  - Bare forms are unchanged.
- **Link-creation forms (#4072):**
  - mklink tokens whose cmd switch text is not `/[jdh]` are read as whole positional paths.
  - Every mklink invocation is link-creating, including the switchless and `/H` forms.
  - `ln` and `cp -s` check every operand, plus `-t` and `--target-directory`.
  - `New-Item` default and `ItemType` pipeline properties arm the link rule. A piped `Target` that holds `%…%`, `!…!`, `$` or a backtick is refused as unresolvable.
  - Drive-relative `New-Item` targets fail closed.
  - The tails of GNU `time -o FILE` and `command time --output FILE` are extracted.

Literal in-scope targets remain allowed. Targets that cannot be verified fail closed.

`/swarm guardrail explain` builds its destructive-rule forms with the same collector as the gate, so its destructive refusals match the gate's, with one exception. On a host that reported cmd.exe as its shell, explain reads top-level segments as cmd.exe text, as the `shell` tool does. So it also refuses an unread `if`/`for` head that the `bash` tool allows. Its write prediction differs for some cmd.exe write verbs. For example, explain refuses bare `copy a ..\o`, `del /q ..\o` and `cmd /c if exist x^ y copy a ..\o`. The gate allows them for the `bash` tool (see the unchanged write gaps below). For the `shell` tool on a host that reported cmd.exe, the gate refuses bare `copy a ..\o` and `del /q ..\o` as well.

## Caveats

- **Spellings the guard still does not read** (each probed against this release):
  - A brace-expanded link verb: `m{k,}link …`.
  - A `trap '…' EXIT` body, for any verb, `rm -rf` included.
  - A launcher named by a bash variable other than `COMSPEC`, or by a glob (`cm?`), and input piped to `cmd` (`echo rd /s /q ..\x | cmd`). These are tracked in #4082.
  - A kept quote around a link name (`cmd //c 'mklink /J "my link" sub'`). This creates the link at `\my link\` on the current drive, and only the target is checked.
  - The abbreviated `--target-d=` / `--target-dir=` options of `ln`, and `--target-d=` of `cp -s`. A scoped coder is still refused by the write scope check.
- **Working directory changes in another segment are not tracked.** `cd .. && rm -rf build`, `cd /d .. & rd /s /q build`, `pushd ..\x & mklink /J l sub` and `start "" cmd /c "cd .. & rd /s /q build"` resolve the later targets against the session working directory and are allowed, as before this release. The link rule also ignores a directory moved by `start /d`, and the write check does not read the body of a bare or `@`-led `start /d DIR` (`start /d .. cp a.md ../o.md` is allowed for the architect, as before this release).
- **Long bash `if` conditions inside cmd.exe are refused.** Everything a cmd launcher runs keeps the cmd.exe reading, even behind a later `bash -c`. So `cmd /c bash -c "if [ -n x -a -f y -a -d z ]; then echo ok; fi"` is refused, although bash runs that condition. Before this release it was allowed in every check. The same applies to a long condition in the `shell` tool when the host reports cmd.exe as its shell, and `/swarm guardrail explain` refuses it whenever the host has reported cmd.exe, even for a command the `bash` tool would run. A top-level bash `if` in the `bash` tool is not affected.
- **The first `shell` call can run before the host reports its shell.** Until the report, no top-level segment of the `shell` tool is read as cmd.exe text, on Windows too. So an unread `if`/`for` head typed straight into that first call is not refused. A head behind a cmd launcher or `start` is refused at any time.
- **`//x` words behind a cmd launcher are read as `/x`.** Git Bash rewrites them, so `cmd //c rd //s //q ..\x` removes the directory. Typed in one quoted payload (`cmd //c "rd //s //q ..\x"`), cmd.exe receives `//s`, rejects it ("Invalid switch") and removes nothing, but the guard refuses it too.
- **A cmd launcher with no `/c`, `/k` or `/r` is refused when its arguments hold a delete, link or launcher word** (`cmd /dc rd …`, `cmd foo rd …`), although cmd.exe runs nothing from them. This is a deliberate over-block; a launcher with no such word (`cmd`, `cmd --version`, `cmd /dc echo hi`) is allowed. On a host that reported cmd.exe, `;` does not end the arguments, so `cmd /dc echo hi; echo rd` is refused in the `shell` tool.
- **Long cmd.exe statement chains reach the form bound.** Each statement of a `cmd /c` payload is one or more forms, so a payload of about 250 statements or more is refused with the "too deeply to analyse" reason (200 `echo` or `set k=v` statements are read; 300 are refused). A statement that holds `;` is also read at cmd.exe's operators, so such chains reach the bound sooner: 250 statements of the form `echo a;b` are refused.
- **Spellings cmd.exe does not run** are not read: `if/i …` (cmd.exe looks for a program named `if`), a glued numeric `start` switch such as `/affinity3` ("Invalid switch"), and a quoted built-in name such as `"rd"` or `"mklink"`. Each was checked on cmd.exe.
- **Unchanged write gaps:** some cmd write forms parse cleanly, so a declared-scope write in them is allowed as before this release.
  - Prefixed forms that are not lower-case `if` or `for` led: `start "" /b copy …`, `@copy …`, `@mkdir …`, `IF CMDEXTVERSION 2 copy …`.
  - `cmd /c robocopy …`.
  - Caret spellings behind `cmd /c`: `cmd /c co^py a ..\o`, `cmd /c i^f exist x copy a ..\o` and `cmd /c if exist x^ y copy a ..\o`. The write detector does not decode the caret.
  - Non-recursive `del` behind a prefix: `cmd /c if exist x del /q ..\o`.
  - Write verbs behind the launcher spellings only the destructive rules read, which is every spelling except the spaced `cmd /c`: `cmd/c copy a ..\o`, `%COMSPEC% /c copy …`, `"C:\Windows\System32\cmd.exe" /c copy …`, `cmd /d/c copy …`, `cmd /r copy …`, `cmd /c"copy …"`, `cmd,/c copy …`, `cmd /foo /c copy …`, `"$COMSPEC" //c copy …`, `/usr/bin/start //b copy …` and `cmd /d/c del /q ..\o`.
- **Keyword `time`:** bash's keyword `time` accepts only `-p`. `time -o FILE cmd` runs a command named `-o` and writes nothing, so it is not treated as a write. The write goes through `command time`, `env time` or `/usr/bin/time`.
- **Redirect-heavy commands:** superlinear time on these is tracked on #4082 as a separate bound or linear fix, with a timing test. It is a known follow-up and is not fixed here.
  - Measured on comment-0 main and on #4081, not on this PR head: on main, 10 KB took about 1.4 s and 20 KB about 2.7 s; 100 KB took about 33.4 s on main and about 25.7 s on #4081; 500 KB took about 698 s on #4081 (main was not measured at 500 KB).
  - At 500 KB, the junction arm accounts for only about 6.5 s; the rest is elsewhere in the gate pipeline.
  - The choice between a superlinear bound and a linear fix is an open maintainer decision.

## Notes

- **Scope freeze for launcher spellings:** this is the last round of this PR that fixes launcher spellings that predate it. Rather than adding spellings one at a time, the launcher reader now follows cmd.exe's own rule (the first `/c`, `/k` or `/r` behind the binary) and refuses what it cannot read after a recognised cmd binary. A launcher spelling found after this release is reported as a comment on #4082, which stays open for the caveats above (the write-path gaps, piped input to `cmd`, and launchers named by another variable or a glob).
