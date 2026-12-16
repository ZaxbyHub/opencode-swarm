# Shell Write Detection

Agents can write files through shell commands as well as through the direct write tools. Swarm analyzes a shell command before it runs, finds the file writes it would perform, and passes those targets through the same scope and file-authority checks that direct writes use. This page describes what the detector recognizes, the commands that are denied outright, and how declared scope is persisted across processes.

The detector is static analysis, not an operating-system sandbox. It reads the command text. It cannot see what a script body does once it runs, so script runners (`npm run <script>`, `bun run <script>`, `pnpm|yarn run <script>`, `node <file>`) are not treated as write vectors. Owner-policy files such as `.secretscanignore` are protected separately and are denied for every agent role.

Source: `src/hooks/shell-write-detect.ts` (detection), `src/hooks/guardrails/destructive-command.ts` and `src/security/command-classifier.ts` (destructive-command blocking), `src/scope/scope-persistence.ts` and `src/scope/scope-binding.ts` (scope).

## What is detected

Each detected write is reported with one of these categories: `redirect`, `here_doc`, `builtin_write`, `inplace_edit`, `interpreter_eval`, `network_download`, `archive_extract`, `git_destructive`, `patch_apply`, and `launcher_write`.

### POSIX shells

POSIX commands are parsed into an AST with `bash-parser`. When the parser rejects a command, a string-based fallback resolves what it can and denies targets whose operand or working directory cannot be resolved safely. The detector recognizes:

- Redirect operators (`>`, `>>`, `>|`, `<<`, `<<-`), here-documents, and here-strings.
- Write-effect builtins such as `cp`, `mv`, `install`, `ln`, `truncate`, and `dd`.
- In-place editors: `sed -i`, `perl -i`, `awk -i`.
- Inline interpreter evaluation: `python -c`, `node -e`, `bun -e`, `ruby -e`, `php -r`, and an inline `awk` program (`gawk`/`mawk` spellings and the gawk `-e` form included).
- Network downloaders: `curl -o`, `wget -O`, `scp`.
- Archive extraction: `tar -x`, `unzip`, `gunzip`.
- Git destructive operations such as `git clean -fd` and `git reset --hard`.
- Patch application (`git apply`, `patch`) and directory-copy destinations (`rsync`).

Inline interpreter evaluations are never admitted on the strength of program text that looks read-only: the guard cannot statically verify what arbitrary inline code will do. For a role with no write scope the invocation is denied outright; for a scoped role it is judged as a write at its working directory, so an inline program run from an in-scope directory is admitted even when its text names an escaping redirect target (the program body is not analysed). `busybox awk` is not treated as an inline-eval spelling. The denial names the supported read-only alternative for field/record extraction — the `grep` or `read` tool on the input, with the field parsed client-side from the returned record; that route needs no write authority.

### PowerShell and cmd.exe

Windows shells are matched with regular-expression heuristics rather than an AST:

- PowerShell cmdlets: `Out-File`, `Set-Content`, `Add-Content`, `Clear-Content`, `Copy-Item`, `Move-Item`, `Remove-Item`, and `New-Item`, plus `Invoke-WebRequest` (and its `curl` alias) with `-OutFile` or `-o`.
- cmd.exe builtins: `copy`, `move`, `ren`, `del`, `rd`, `md`.
- Redirect operators (`>`, `>>`).

### Interactive sessions

Commands that open a persistent or open-ended session are denied: `watch`, `screen`, and `tmux` (bare or `new-session`) on POSIX, and `Start-Process` in PowerShell.

## Destructive commands

The guardrails block destructive shell commands before they run. Blocked targets and patterns include:

- System paths such as `/root`, `/home`, `/etc`, `/var`, `/usr`, `/boot`, and `/dev`, and the Windows system directories.
- Symlink and junction creation when the link target resolves outside the working directory. A link whose target resolves inside the working directory is allowed.
  - Link verbs: every `mklink` invocation is treated as link-creating, including switchless forms, `/H`, and directory-link switches `/J` and `/D`; `New-Item` or its `ni` alias with an `-ItemType` or `-Type` of `Junction`, `SymbolicLink` or `HardLink` or any prefix of them; `ln -s`; and `cp -s`, `cp -rs`, or `cp --symbolic-link`. Every mklink target is checked regardless of link kind.
  - New-Item target parsing: the target is read from `-Target` or `-Value`, including unambiguous parameter prefixes, the colon form `-Target:<path>`, the en dash, em dash, or horizontal bar that PowerShell also accepts as the parameter dash, and the Unicode single (U+2018 to U+201B) and double (U+201C to U+201E) quotes it accepts. The verb is found at every statement start (the start of the command or after `;`, `{`, `(`, `|`, `=`, or `&`; quoted, after `&` or `.`, or module-qualified) and at every other `New-Item` in the command, and every occurrence is checked.
  - Fail-closed New-Item cases: a `New-Item` command that cannot be verified is blocked. At a statement start, that is one that passes parameters by splatting (`@params`) without a literal link type and target, or that creates a link without a literal `-Target` or `-Value` (the target can come from the pipeline). Anywhere, it is one whose arguments have an unterminated quote or parenthesis, or a command that repeats `New-Item` or `-Target` more than 32 times. A `New-Item` that is only mentioned in text is blocked only for a literal link type with a blocked target.
  - Provider and drive targets: a `New-Item` target that is provider-qualified (`FileSystem::C:\x`) or starts with a multi-letter PowerShell drive (`Temp:\x`) is blocked as unresolvable.
  - Unresolvable target forms: a target that the check cannot resolve is blocked, because it cannot prove that the target stays inside the working directory. This covers any `$` expansion (`$VAR`, `${...}`, `$env:VAR`, `$(...)`, `$1`, `$@`, and ANSI-C `$'...'`), cmd.exe `%...%` and `!...!` expansion (including substring and replace forms such as `%VAR:~0%`), a leading home shorthand (`~`, `~/x`, `~user`), backticks, bash brace expansion (`{a,b}` or `{a..b}`), and a target that starts with `(`, `{`, or `@` (a PowerShell expression). A `~` in the middle of a path, a lone `!` or `%`, and a trailing `$` are treated as literal characters.
  - Bash escapes and quotes: bash removes backslash escapes and quotes from unquoted words before PowerShell or cmd.exe runs, and `powershell -Command` joins its arguments and parses them again. Bash also drops a backslash-newline completely, as a line continuation, and cmd.exe removes a caret escape (`^X` becomes `X`). So a `New-Item` or `mklink` command is checked as written, as bash delivers it (each backslash-newline removed, each other `\X` read as `X`, every quote removed), as cmd.exe delivers it (each `^X` read as `X`), and as bash and then cmd.exe deliver it. It is blocked if any form blocks. A `mklink` command is also checked as cmd.exe receives it from Git Bash when bash keeps a double quote literally (inside single quotes, or as `\"`): the MSYS runtime passes that quote as `\"`, so `cmd //c 'mklink /J l "sub"'` links to `\sub\` on the current drive. That form wraps each argument that holds whitespace or a double quote in double quotes, as MSYS does when it builds the command line. A cmd launcher is any bash word that, after MSYS quote stripping, is `cmd` or `cmd.exe` alone or at the end of a path — anywhere in the command, at the start of a command, in a parenthesized sub-command (`exec cmd`, `(cmd ...)`), bare (`cmd.exe`), past a bash prefix such as a variable assignment (`FOO=1 cmd`), or behind a quoted path (`"C:/Program Files/x/cmd.exe"`); bash redirects after it (every operator: `>`, `>>`, `>|`, `&>`, `>&`, `<`, `<&`, `<>`, `<<`, `<<<`, with an optional handle number before it and a handle duplication such as `2>&1` after it) and cmd.exe switches up to `/c` or `/k` are skipped; when the skip stops on text it does not model, the text after the next `/c` or `/k` is read as well. A backtick ends a bash word, so a launcher inside a `` `...` `` substitution is read. Every `mklink` word in the text a launcher runs starts a command that runs to cmd.exe's next unquoted `&`, `|`, or newline (a `^&`, and an `&` inside an argument MSYS quotes, do not end it). So a chain such as `echo a & mklink ...` and a body that switches between double and single quotes (`cmd //c "mklink /J l"' "sub"'`) are read. A `mklink` word that is only an argument is read the same way, so `cmd //c 'echo see mklink /J docs "x"'` is blocked. Text that starts with a quote loses that quote and the last one, as cmd.exe /c removes them (unless the text is exactly two quotes with no special character between), and the command string of `bash -c`, `sh -c`, `ash -c`, `dash -c`, `zsh -c`, `ksh -c`, `mksh -c` or `yash -c`, and the words after the first `eval` of each command (`eval`, `time eval`, `command -p eval`), are checked as a command line of their own. Options after `-c` are skipped: each `o` or `O` in a short-option cluster, the `-c` cluster included, takes the next word (`-o pipefail`, `-eo pipefail`, `-co pipefail`), and `-` or `--` ends them. This is read up to three shells deep, and for up to eight command strings in one command; past either bound, the command at that bound fails closed when its own text names mklink (even `grep mklink`). More than eight `mklink` words or cmd launchers in a command with a kept quote fail closed when its text names mklink. Text inside an argument, such as `echo 'mklink /J l "x"'` or a `git commit -m` message, is not read this way, because only cmd.exe runs mklink. A launcher named by a variable (`"$COMSPEC"`) or a glob, and input piped to `cmd`, are not read (#4082). Not read either: a launcher glued to its switch (`cmd //cmklink /J lnk ...` — the switch word is not recognized, so the body starts at the glued token), a brace-expanded link verb (`m{k,}link /J ...`), and an `mklink` inside a single-quoted `trap ... EXIT` body (`trap 'mklink /J lnk ...' EXIT`). Only the link target is checked: a kept quote around the link name (`cmd //c 'mklink /J "my link" sub'`) creates the link itself at `\my link\` on the current drive, which is not blocked (#4082). This covers `-ItemType \Junction`, `-T\ype Junction`, `"-ItemType" Junction`, `"-ItemType Junction"`, `-Tar\`+newline+`get`, `-Target .\./x` (which runs as `../x`), and `-Target ^../x`. For `mklink`, each form is read with cmd.exe's argument grammar (the same one used for `rd` and `del`). Arguments split on unquoted whitespace and `, ; = ( ) < > | &`. In each argument, the text before the first unquoted `/` is a path and the text after it is switch text. When that switch text fails `/^[jdh]{1,3}$/i`, the entire quote-stripped token is rejoined as one positional path; for example, `../x` remains `../x`. Valid `j`, `d`, and `h` switch text marks the corresponding link kind, so `mklink /J,lnk,..\x`, `mklink lnk/J ..\x`, and `mklink lnk ..\x/J` are read as links (including the last-switch-wins `/H /J` form). The verb may be glued to its arguments (`mklink/J`). Every path argument after the link name is resolved as a target with Windows path rules on every host, and more than four path arguments fail closed (a handle duplication such as `2>&1` is not counted). Any mklink argument holding a variable or another unresolvable form (`%SW%`, `!SW!`, `%V:a=b%`, `$SW`) is blocked whatever switches are present, because cmd.exe expands it before mklink reads its switches. Escapes and quotes are handled by the delivered forms (`/\J`, `"/J"`, `/"J"`, `mk"li"nk`). A CRLF after a backslash is also read as a continuation, which can only add a block: Git Bash ends the command there unless `igncr` is set.
- Recursive deletes that would traverse a symlink or junction.
- Recursive deletes whose target contains `.git` or `.swarm` state, at any depth.
- Fork bombs and disk-wiping or disk-formatting commands (`mkfs`, `dd` data wipes, `diskpart`, `format`, `cipher`, `sdelete`).
- Forced pushes, `git reset --hard`, `git clean -f`, recursive `rm`, `rsync --delete`, and the PowerShell and cmd.exe recursive-delete forms.

### Substitutions, statement prefixes and wrapper hops

The destructive-command guard examines executable `$(...)` and backtick substitution bodies recursively, including nested process substitutions and wrapper payloads. Single-quoted literal text is not examined. The scanners follow bash:
- A backtick body ends at the first unescaped backtick. Quotes and parentheses inside it do not nest. The body is de-escaped one level (`` \` ``, `\$` and `\\`) before it is read again, as bash does, so a nested `` \`rm …\` `` is read as a command.
- A `$(...)` body tracks single quotes, double quotes (inside which `(` and `)` do not count, but a nested `$(` opens a new body), `#` comments and here-documents.
- The segment split treats a quote inside a bash `#` comment as a plain character, so an apostrophe in a comment cannot hide the next line. The comment text is still split on `;`, `&`, `|` and newlines, because cmd.exe has no `#` comment.
- A `'` inside a double-quoted string is a literal character.
- An escaped backtick inside `$(...)` is a literal character, so a quoted here-document commit message holding `` \`code\` `` is not refused.

The guard reads through cmd.exe statement prefixes, bash prefixes and wrapper hops in any order, up to the bound below:
- cmd.exe prefixes: a run of `@`, leading redirects, `if …`, `for … do`, `start …` and parenthesized blocks. A redirect target is one word, and a quoted span glued to it is part of it: `>a"b c" rd …` writes to `ab c` and runs the `rd`.
- `start` switches: any number, before or after the quoted title, in any case, spelled `/`, `//` or `-`, separated or glued (`start/b/wait …`). `/d`, `/affinity`, `/node` and `/machine` take an argument; a quoted directory glued to `/d` (`/d"..\x y"`) is part of the switch.
- Bash prefixes: `then`, `do`, `else`, `elif`, `while`, `until`, `{`, `!`, `case WORD in`, a `pattern)` clause, `name() {`, `function name {` and `NAME=value` assignments. An assignment value keeps the blanks inside quotes, `$( … )`, `${ … }` and backticks, so `X=$(echo a) mklink …` reaches the `mklink`.
- Wrapper hops: `cmd /c`, `bash -c` and the other unwrapped launchers. The write rules read a cmd.exe hop only when it is spelled with blanks: `cmd`, `cmd.exe` or an absolute path to it, then switches (`/x`, `//x`, `/x:on`, `/x:off`) each followed by a blank, then `/c`, `//c`, `/k` or `//k` and a blank. They do not read `cmd/c`, `cmd/d/c`, `%COMSPEC% /c`, `$COMSPEC`, a quoted `"…\cmd.exe" /c` or any spelling in the next bullet.
- The destructive rules recognise a cmd.exe launcher by its binary, and read its arguments the way cmd.exe does. Each rule below was checked on cmd.exe or from Git Bash, with a real directory removal or with an `echo` payload:
  - The binary: `cmd` or `cmd.exe` alone or at the end of a path, quoted or not (a double-quoted path may hold an apostrophe, `"C:\Users\O'Brien\cmd.exe"`); `%COMSPEC%`; `$COMSPEC`, `${COMSPEC}` and `${COMSPEC:-…}`, `${COMSPEC:=…}`, `${COMSPEC:?…}` with or without the colon (each expands to COMSPEC when it is set), quoted or not. An unquoted path may end in one stray `"`, which is what the unwrap leaves of `cmd /s /c ""C:\…\cmd.exe" /c …"`. `${COMSPEC:+…}` expands to its word, not to COMSPEC, and is not a binary. In bash text only a blank (or that stray `"`) ends the binary: `cmd=…` is an assignment, `cmd/…` and `./cmd/…` are paths and `cmd,x` is one word (Git Bash runs none of `cmd=/c`, `cmd/c`, `cmd,/c` or `cmd.exe/c` as cmd.exe). In text cmd.exe runs, a bare `cmd` or `cmd.exe` may be followed by a glued `/`, `,`, `;` or `=` (each ran its payload), and an unquoted path with a `/` names no cmd.exe: cmd.exe runs `.` for `./cmd/x` and `x` for `x/cmd`.
  - The command: cmd.exe runs the text after the first `/c`, `/k` or `/r` (any case; `/r` is read as `/c`) that follows the binary in the same cmd.exe statement, wherever it is. It may follow any other switch (`/foo`, `/-`, `/`, `/dx`, `/e:o-n`, `/t:`, `//foo`), a word that is no switch (`cmd foo /c …`), or be glued to a word (`foo/c`, `/x/c`, `cmd /d/c`). Blanks, `,`, `;` and `=` before the command are skipped (`cmd /c,rd …`, `cmd /c =rd …`), and the command may be glued to the switch (`cmd /c"rd …"`, `cmd //cmklink …`). The search is one forward scan, linear in the length of the command.
  - With no `/c`, `/k` or `/r` cmd.exe runs nothing from its arguments; it opens an interactive shell (`cmd /dc rd …`, `cmd foo rd …`). The guard refuses such a launcher with one reason ("cmd.exe launcher has no `/c`, `/k` or `/r` the guard can read") when its arguments hold a delete or link word (`rd`, `rmdir`, `del`, `erase`, `rm`, `mklink`, `robocopy`), or hold a launcher, `if` or `for` word (`if`, `for`, `cmd`, `start`, `%COMSPEC%`, `$COMSPEC`, `powershell`, `pwsh`, `bash`, `sh`) and any character other than letters, digits, blanks, `-`, `.`, `_` and `=`. Arguments made only of those characters can build no switch, so `cmd help if` and `cmd --shell=bash` are allowed; a `/`, a quote, an escape or an expansion can (`cmd x"/"c …` and `cmd $'\x2f\x2f'c …` both ran their payload from Git Bash). This is a deliberate over-block, not a reading of every switch: bash quoting or escapes inside the switch or the verb (`cmd //"c" "r"d …`, `cmd //\c r\d …`), a quoted or escaped operator before the switch (`cmd x\| //c rd …`, `cmd x ^& /c rd …`) and input piped or redirected into cmd (`echo rd … | cmd`, `cmd < file`) are not read.
  - Text that cmd.exe runs is split into statements at cmd.exe's own operators, `&`, `&&`, `|`, `||` and line ends, and never at `;`. So `echo hi & cmd;/c rd …` keeps its launcher whole. When it holds a delete, link or launcher word it is also read once more with each run of `,`, `;` and lone `=` as one blank, so `cmd /c rd;/s;/q ..\x` is read as `rd /s /q ..\x`. Only cmd.exe's built-ins read these characters as blanks; an external program receives them unsplit. bash text still splits at `;`: in the `bash` tool, `echo hi && cmd /d;/c rd …` runs `cmd /d` and then a program named `/c`.
  - Git's start script: bare `start`, quoted or not, and any path that resolves to `/usr/bin/start` or `/bin/start` count as `start`. A path is resolved before it is matched: an empty or `.` component is dropped and `..` drops the component before it, so `/usr//bin/start`, `/usr/./bin/start` and `/usr/lib/../bin/start` are `start`, as are `usr\bin\start` under any prefix (`"C:\Program Files\Git\usr\bin\start"`). Any other path to a program named `start` is another program (`./scripts/start`, `./bin/start`, `bin/start`, `usrx/bin/start`, `/usr/bin/start.exe`).
  - Behind a cmd launcher or `start`, a word that bash passes as exactly `//x` (quoted or not) is read as `/x`, because Git Bash rewrites it before cmd.exe starts. So `"$COMSPEC" //c rd //s //q ..\x` is read as `rd /s /q ..\x`.
- A quoted command word behind a prefix (`@"rm" -rf …`) is read without its quotes.
- A launcher payload that is one quoted span is read as the command line it holds, so `{ cmd //c 'rd /s /q ..\x'; }` and `@cmd //c 'rd /s /q ..\x'` reach the rd.
- A substitution that holds a `;` (`X=$(echo a; echo b) rm …`) is also read with the substitution replaced by one word, because the segment split does not know substitutions.

The `if` condition is split into tokens by these cmd.exe rules. The forms read are `[/i] [not] exist|errorlevel|defined|cmdextversion X`, `[/i] [not] a==b` and `[/i] [not] a OP b` for `EQU`, `NEQ`, `LSS`, `LEQ`, `GTR` and `GEQ`, with keywords in any case.
- A space, `,`, `;` or `=` separates tokens, and a double-quoted span is part of the token it touches.
- Outside double quotes, a caret escapes the next character, which stays in its token even when it is a separator. So `if a^ b^ c^ d==a^ b^ c^ d rd …` compares `a b c d`, and `if exist x^ y rd …` tests the file `x y`. The first runs the rd, and the second runs it only when a file named `x y` exists. A caret-escaped blank in a leading redirect target is part of the target too: `>a^ b rd …` writes the file `a b`. Each was checked on cmd.exe.
- A caret before a letter, a digit or `/` is removed before a keyword, switch or verb is read (`ex^ist`, `^/i`, `d^o`, `i^f`, `c^md`, `co^py`).
- The destructive rules read the command twice: once with `^ ` decoded to a blank and once with the escaped blank kept in its token. The command is blocked if either reading blocks.

An `if` whose condition is not one of these forms, or a `for` head that does not match the `for` grammar, is never peeled to the rest of the line. Each of the first eight condition tokens is checked as a place the body could start; for `for`, the text after each of the first eight `do` words is checked. When text remains past the eighth place and cmd.exe runs the head, the destructive rules refuse the command with one reason ("runs past the 8 places its command could start") instead of reading further. Write analysis keeps the original command for such a head, so the parse check still judges it.

cmd.exe runs the head in these cases:

- The head is behind a cmd launcher: `cmd /c`, `cmd //c`, or any launcher the destructive rules read above (`cmd/c`, `%COMSPEC% /c`, a quoted `cmd.exe` path, `cmd /d/c`, `cmd /r`, `cmd,/c`, `cmd /foo /c`, `"$COMSPEC" //c`). The launcher can itself sit behind other wrappers, such as `env`, `sudo`, `bash -c` or `powershell -Command`. Everything the launcher runs is treated as cmd.exe text, including a later `bash -c` payload, so `cmd /c bash -c "if [ -n x -a -f y -a -d z ]; then echo ok; fi"` is refused.
- The head follows `start`, bare or as Git's start script (a path that resolves to `/usr/bin/start` or `/bin/start`). Git Bash's `start` is a script that runs `"$COMSPEC" //c start "$@"`, and cmd.exe's `start` runs a built-in such as `if` as `cmd /K`. For example, `start //b //wait if a==a echo HIT` prints `HIT` from Git Bash.
- The command was given to the `shell` tool, and the host reported cmd.exe as its shell. Then every top-level segment is cmd.exe text. The report alone decides: before the host has reported a shell, no top-level segment is cmd.exe text, on Windows too. The first `shell` call can run before that report, so an unread `if`/`for` head typed straight into it is not refused then. `/swarm guardrail explain` evaluates as the `shell` tool, so it uses the cmd.exe reading whenever the host has reported cmd.exe.

The `bash` tool runs a top-level segment on bash. There, a cmd-style `if … body` without `then` is a syntax error, and `IF` or `FOR` is a command that is not found, so the head does not run. Such a segment is not refused this way. A bash `if` whose condition has nine or more cmd.exe tokens, such as `if [ -n "$x" -a -f "$y" -a -d "$z" ]; then …`, keeps its verdict.

Every segment is peeled, unwrapped and split again until no new form appears. Each form is checked by every destructive rule, and the command is blocked if any form blocks. A prefix or a `cmd /c` hop keeps the caller's working directory, so the destructive rules resolve a peeled body's targets against the same directory as the bare command. `start /d DIR` moves it, so a recursive delete behind `start /d` is refused as uncertain. A chain of more than 32 peel or unwrap steps, or more than 256 forms from one segment, is refused with one reason ("too deeply to analyse").

### Write analysis of prefixed commands

The write-detection parser separately removes supported statement heads and nothing else. A redirect ahead of the body stays in front of it, so `if exist x >../outside echo y` is analysed as `>../outside echo y`. The then-branch and every else-branch are analysed together, so `if exist x cp a ../o else echo b` is analysed as `cp a ../o; echo b`, and the destructive rules check each branch of an `else` chain. When every `if` and `for` head is read exactly, the peeled body is analysed like the bare body, and its Windows executor (for example `powershell -c`) is judged from the peeled text.

The whole command is analysed unpeeled, and is refused on the parse failure, when a head cannot be carried by the peeled text:
- an `if` or `for` head that is not read exactly;
- a `for /f` loop, whose set can run a command (`for /f %i in ('cp a ../o') do …`);
- `start /d DIR`, which moves the directory the write resolves against;
- a redirect inside the `if` condition (`if exist x>../o echo a`, which cmd.exe applies to the whole statement).

The destructive rules also check the command a `for /f` set runs.

A prefixed command whose command-position verbs include a cmd.exe write verb the detector does not model is analysed unpeeled instead, and is refused on the parse failure. Those verbs are `attrib`, `call`, `copy`, `del`, `deltree`, `erase`, `expand`, `makecab`, `md`, `mkdir`, `mklink`, `move`, `rd`, `rename`, `ren`, `replace`, `rmdir`, `robocopy`, `sort` and `xcopy`.

Bare cmd.exe write verbs, the `start`- and `@`-led forms, an upper-case `IF …` (bash reads it as a command named `IF`), and `cmd /c robocopy …` parse cleanly. A declared-scope write in these forms, for example `IF CMDEXTVERSION 2 copy a ..\o`, is not refused.

### Working directory changes in another segment

A `cd`, `cd /d` or `pushd` in an earlier segment of the same command is not tracked. The later segment's targets are resolved against the session working directory. These forms are allowed:
- `cd .. && rm -rf build`, `cd /d .. & rd /s /q build`, `@cd .. & rd /s /q build`;
- `cd ../x && mklink /J l sub`, `pushd ..\x & mklink /J l sub`;
- `start "" cmd /c "cd .. & rd /s /q build"`.

The link rule also ignores a working directory moved by a prefix or wrapper (`start /d ..\x mklink /J l sub`). The write check does not read the body of a bare or `@`-led `start /d DIR`, as before this release: an architect's `start /d .. cp a.md ../o.md` is allowed, and `start /d ..\x echo a > o.md` resolves `o.md` against the session working directory. Behind an `if` or `for` head the same text keeps the whole command unpeeled and is refused on the parse failure.

### Spellings not read

The following spellings are not read:
- For the write rules only: a launcher spelling other than the spaced form in the wrapper-hop list, such as `cmd/c copy a ..\o`, `%COMSPEC% /c copy …`, `"C:\Windows\System32\cmd.exe" /c copy …`, `cmd /d/c copy …`, `cmd /r copy …`, `cmd /c"copy …"`, `cmd,/c copy …`, `cmd /foo /c copy …`, `"$COMSPEC" //c copy …` and `/usr/bin/start //b copy …`. The destructive rules read these.
- A brace-expanded verb: `m{k,}link …`.
- A `trap '…' EXIT` body, for any verb.
- A launcher named by a bash variable other than `COMSPEC`, or by a glob (`cm? /c …`).
- Input piped to `cmd`.
- The abbreviated target-directory options `ln --target-d=`, `ln --target-dir=` and `cp -s --target-d=`. A scoped coder is still refused by the write scope check.
- The working directory changes listed above.

These spellings are not read because cmd.exe runs nothing for them (each was checked on cmd.exe):
- `if/i a==a …`: cmd.exe looks for a program named `if`.
- A glued numeric `start` switch such as `/affinity3`: "Invalid switch".
- A quoted built-in command word such as `"rd"`, `"del"`, `"mklink"`, `"copy"` or `"md"`: cmd.exe looks for a program by that name. A quoted external program name does run, so `"rm"`, `"rmdir"` (Git's `rmdir.exe` on `PATH`) and `"robocopy"` are read without their quotes.
- An `if` whose condition or body start lies inside an unterminated quote: "The syntax of the command is incorrect".

For link creation, the guard checks cmd.exe `mklink` positional targets using switch-validity-aware token parsing; every `ln -s` operand and target-directory value; and `cp -s`, `cp -rs`, or `cp --symbolic-link` operands. PowerShell `New-Item` honors a literal `$PSDefaultParameterValues['New-Item:ItemType']` and supported piped property hashtables; abbreviated link item types are recognized, while unknown types and drive-relative targets fail closed. Timed commands using GNU `time -o FILE` or its `--output[=]` spelling — including the `-a -o FILE` form — are inspected from the execution tail; bash's keyword `time -p` is the only keyword form. Literal in-working-directory targets remain allowed.

Recursive deletes are evaluated as one set of targets. A bare safe artifact name is allowed after the common target checks. A nested target needs an allowlisted final path component and an active scope binding that covers the target. An arbitrary in-scope directory is never exempt, and a target that cannot be verified statically is denied.

## Scope persistence across processes

A coder's declared scope (`declare_scope`) is stored in `.swarm/swarm.db`, so that a separate process resolves the same scope as the process that declared it. Direct-write tools and statically detected shell write targets resolve through the same active task-correlated binding. A coder write with no binding, or with a target that cannot be verified, is denied with `SCOPE_NOT_DECLARED` or `SCOPE_VIOLATION`. Scope enforcement also covers array path arguments (`files[]`, `paths[]`, `targetFiles[]`).

The authoritative v2 bindings are `coordination_state` rows in the `scope-binding` namespace of `.swarm/swarm.db`. A binding has a lease with a nominal 1 hour TTL that is renewed while the binding is in use:

- After a lease lapses, an idle binding that was never revoked, superseded, or denied can still be revived for 24 hours (`SCOPE_BINDING_AUTO_REVIVE_WINDOW_MS`). Past that window the binding fails closed with `SCOPE_BINDING_EXPIRED`.
- Durable renewal is refused once 24 hours have passed since `declaredAt` (`MAX_SCOPE_BINDING_AGE_MS`), so a session that writes into one declared scope for longer than that needs a fresh `declare_scope`.

The `.swarm/scopes/` directory holds files that are derived from the database and never grant authority on their own:

- `scope-<taskId>.json`: the legacy v1 projection, used when worktrees are materialized. Its default TTL is 24 hours from `declaredAt`; an expired projection reads as absent.
- `binding-*.json`: compatibility shadows of the v2 bindings.

Reads of the `.swarm/scopes/` files fail closed:

- An unknown schema version is rejected.
- The `.swarm/scopes/` directory is checked with `realpath` for containment, and files are opened with `O_NOFOLLOW`. `O_NOFOLLOW` has no effect on Windows, where the `realpath` containment check is the main guard.
- The `taskId` stored in a file must match its file name, `declaredAt` must not be in the future, and the file list and plan size are capped.
- Windows reserved device names (`CON`, `NUL`, `LPT1`, and similar) are rejected.

Scope files are written atomically through a temporary file and rename. See [Plan durability](plan-durability.md) for how scope files are materialized at worktree paths.
