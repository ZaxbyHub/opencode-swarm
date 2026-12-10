# Block junction creation hidden by a bash escape, a quote, or a cmd.exe caret

## What changed

The destructive-command guardrail now checks a `New-Item` or `mklink` link command in four forms:

- as written;
- as bash delivers it: each backslash-newline (a line continuation) is removed, each other backslash escape `\X` is read as `X`, and every quote character is removed;
- as cmd.exe delivers it: each caret escape `^X` is read as `X`;
- as bash and then cmd.exe deliver it.

The command is blocked if any form blocks.

A `mklink` command is also checked as cmd.exe receives it from Git Bash when bash keeps a double quote literally: a `"` inside single quotes, or a `\"` escape, reaches cmd.exe as `\"`, so mklink reads `\<dir>\`, a path from the drive root. That form is built the way MSYS builds the command line: each argument that holds whitespace or a double quote is wrapped in double quotes. A cmd launcher is any bash word that is `cmd` or `cmd.exe`, alone or at the end of a path, wherever it stands in the command (`exec cmd`, `(cmd ...)`, `FOO=1 cmd`, `"C:/Program Files/x/cmd.exe"`); bash redirects after it (every operator: `>`, `>>`, `>|`, `&>`, `>&`, `<`, `<&`, `<>`, `<<`, `<<<`, with an optional handle number before it and a handle duplication such as `2>&1` after it) and cmd.exe switches up to `/c` or `/k` are skipped; when the skip stops on text it does not model, the text after the next `/c` or `/k` is read as well. A backtick ends a bash word, so a launcher inside a `` `...` `` substitution is read. Every `mklink` word in the text a launcher runs starts a command that runs to cmd.exe's next unquoted `&`, `|`, or newline, so a cmd.exe chain is read, and the `&` in an argument MSYS quotes (`cmd //c mklink //J "l &x" '"<dir>"'`) does not end the command. A `mklink` word that is only an argument is read the same way, so `cmd //c 'echo see mklink /J docs "x"'` is blocked. When that text starts with a quote, cmd.exe /c removes that quote and the last one, unless the text is exactly two quotes with no special character between them; the check follows the same rule. In the same way, the command string of `bash -c`, `sh -c`, `ash -c`, `dash -c`, `zsh -c`, `ksh -c`, `mksh -c` or `yash -c`, and the words after the first `eval` of each command (`eval`, `time eval`, `command -p eval`), are checked as a command line of their own. Options after `-c` are skipped: each `o` or `O` in a short-option cluster, the `-c` cluster included, takes the next word (`-o pipefail`, `-eo pipefail`, `-co pipefail`), and `-` or `--` ends them. This is read up to three shells deep, and for up to eight command strings in one command; past either bound, the command at that bound fails closed when its own text names mklink (even `grep mklink`). More than eight `mklink` words or cmd launchers in a command with a kept quote fail closed when its text names mklink. Quotes that bash removes itself are not affected, and text inside an argument (`echo 'mklink /J l "x"'`, `git commit -m 'fix cmd: mklink ...'`) is not read this way. A launcher named by a variable (`"$COMSPEC" //c`) or a glob, and mklink commands piped to `cmd`, are not read; that gap predates this change and is tracked in #4082. Only the link target is checked: a kept quote around the link name (`cmd //c 'mklink /J "my link" sub'`) creates the link itself at `\my link\` on the current drive, which is not blocked (#4082).

`mklink` arguments are now read with cmd.exe's own argument grammar, the one the guardrail already uses for `rd` and `del`, instead of as whitespace words with the switch first:

- arguments are split on unquoted whitespace and on `, ; = ( ) < > | &`;
- in each argument, the text before the first unquoted `/` is a path and the text after it is switch text, so a switch can be glued after a word (`lnk/J`, `<dir>/J`), and `../<dir>` is read as the path `..` (cmd.exe rejects `<dir>` as a switch);
- switch text containing `J` or `D` marks a directory link (`/J/D` and `/H /J` create a junction, because the last switch wins);
- the verb may be glued to its arguments (`mklink/J`, `mklink,/J`);
- every path argument after the link name is checked as a target, resolved with Windows path rules on every host, since mklink runs only under cmd.exe (so `C:\<dir>` and `\<dir>` are outside);
- more than four path arguments fail closed (mklink takes two); a handle duplication such as `2>&1` names no path and is not counted, so `mklink /J lnk sub >nul 2>&1` stays allowed;
- an argument that holds a variable or another value that cannot be resolved (`%SW%`, `!SW!`, `%V:a=b%`, `$SW`) fails closed whatever switches are present, because cmd.exe expands it before mklink reads its switches.

So these spellings are now checked like `New-Item -ItemType Junction -Target <dir>` or `mklink /J lnk <dir>`:

- a backslash in the item type: `-ItemType \Junction`, `-ItemType Junc\tion`, `-Type \Junction`, `-ItemType:\Junction`;
- a backslash before or inside the parameter name: `\-ItemType`, `-\ItemType`, `-I\temType`, `-T\ype`;
- quotes around or inside the parameter name, from bash: `"-ItemType" Junction`, `'-ItemType' Junction`, `"-ItemType Junction"`, `-I"tem"Type Junction`;
- a line continuation (backslash-newline) inside a parameter name, item type, or target, for example `-Tar\` + newline + `get ../<dir>`;
- a backslash in the target: `New-Item ... -Target .\./<dir>` and `mklink /J lnk .\./<dir>`, which run as `../<dir>`;
- a caret in the target: `cmd //c mklink /J lnk ^../<dir>`, `mklink /J lnk .^./<dir>`, and `cmd //c powershell -Command New-Item ... -Target ^../<dir>`;
- an escaped or quoted mklink switch: `/\J`, `/\D`, `"/J"`, `/"J"`, also through `cmd //c`;
- a quoted or escaped mklink verb: `mk"li"nk`, `"mklink"`, `mk\link`, `mk^link`;
- the mklink switch after the link or the target: `mklink lnk ../<dir> /J`, `mklink lnk /J ../<dir>`, and `mklink /D /J lnk ../<dir>`;
- cmd.exe delimiters and glued switches: `mklink /J,lnk,..\<dir>`, `mklink /J lnk;..\<dir>`, `mklink /J=lnk=..\<dir>`, `mklink lnk/J ..\<dir>`, `mklink lnk ..\<dir>/J`, `mklink/J lnk ..\<dir>`, and `mklink >nul /J lnk ..\<dir>`;
- a double quote bash keeps inside single quotes, from Git Bash: `cmd //c 'mklink /J lnk "<dir>"'`, bodies that switch between double and single quotes such as `cmd //c "mklink /J lnk"' "<dir>"'`, the same after a cmd.exe chain (`cmd //c "echo a & mklink /J lnk"' "<dir>"'`), several `cmd //c` launchers, a link name that MSYS quotes because it holds a space (`cmd //c mklink //J "l &x" '"<dir>"'`), or a bash word or redirect around the launcher (`exec cmd //c ...`, `(cmd //c ...)`, `cmd 2>&1 //c ...`, `cmd >&/dev/null //c ...`, a `` `cmd //c ...` `` substitution, `bash -c "cmd //c ..."`, `bash -c -e "cmd //c ..."`), which link to `\<dir>\` on the current drive, and `cmd //c 'mklink /J lnk ^"<dir>^"'`, which links to `\<dir>^\` (the `\"` spellings, such as `cmd //c "mklink /J lnk \"<dir>\""`, were already blocked);
- a switch from a variable: `mklink %SW% lnk ..\<dir>`, `cmd /v:on /c "set SW=/J&& mklink !SW! lnk ..\<dir>"`, and `mklink /H lnk %X%` with X=`..\<dir> /J`.

`guardrail explain` reports the same block.

## Why

Issue #4072. Bash removes backslash escapes, line continuations, and quotes from unquoted words before it runs a program, and `powershell -Command` joins its arguments with spaces and parses the result again. cmd.exe removes caret escapes and reads the mklink switch in any position. The check read the words as written and took the first mklink argument as the switch, so it did not see the item type, parameter name, switch, or target that PowerShell or cmd.exe received. These commands were allowed from Git Bash, and PowerShell or cmd.exe then created a junction to a directory outside the working directory:

- `powershell -Command New-Item -ItemType \Junction -Path l -Target <outside dir>`, and the same command with `Junc\tion`;
- `New-Item -\ItemType Junction ...`, `New-Item \-ItemType Junction ...`, and `New-Item -T\ype Junction ...`;
- `powershell -Command New-Item "-ItemType" Junction ...`, the same command with `'-ItemType'` or `-I"tem"Type`, and `powershell -Command New-Item "-ItemType Junction" ...`;
- `powershell -Command New-Item -ItemType Junction -Path l -Tar\` + newline + `get <outside dir>`;
- `New-Item -ItemType Junction -Path l -Target .\./<dir>` and `mklink /J lnk .\./<dir>`. The check resolved `.\./<dir>` inside the working directory, and bash passed `../<dir>`;
- `cmd //c mklink /\J lnk <outside dir>`, `mklink "/J" ...`, `mklink /"J" ...`, and `cmd //c mklink /\D lnk <outside dir>`;
- `mklink lnk <outside dir> /J` and `mklink /J lnk ^..\<dir>`;
- the cmd.exe delimiter, glued-switch, glued-verb, and variable-switch spellings listed above. These were allowed before this change too.

Each PowerShell spelling was verified with `-WhatIf` on Windows PowerShell 5.1 from Git Bash, and a real `-Target .\./tgt` junction pointed one directory up. The mklink spellings were verified by creating real junctions with cmd.exe and removing them, including `/H /J`, a variable that adds `/J` after `/H`, and the rejections `mklink /J lnk ../tgt` (`Invalid switch`), `/JD` (`Parameter format not correct`), and three path arguments (`The syntax of the command is incorrect`). The check now fails closed for them.

## Migration

No action is needed for link commands written without backslash escapes, line continuations, quotes, or carets in the item type, the parameter names, the mklink switch, or the target. Write a link target inside the working directory with `/` separators, or with `\` separators that do not form `..` once bash removes them.

## Breaking changes and caveats

- The as-delivered forms do not model quoting. They remove every backslash, quote, and caret, including ones that bash keeps inside quotes or that PowerShell reads itself. So they can block a command that would not create a link outside the working directory, for example `powershell -Command 'New-Item -ItemType "\Junction" -Path l -Target ../x'`, which PowerShell rejects as an unknown item type.
- A quote can also join words in the as-delivered form. For example, `-Path "my -Type Junction -Target ../x"` is read as a link with an outside target and is blocked.
- A backslash followed by CRLF is read as a line continuation. Git Bash continues the line there only when `igncr` is set; otherwise the command ends at the line feed, and the gate already checks each line on its own. Reading it as a continuation can only add a block.
- Every mklink path argument after the link name is checked as a target, so a redirect operand before the link name (`>nul`) cannot hide the real target. A stray path argument can therefore block a command that cmd.exe would reject.
- Any mklink switch text containing `J` or `D` is read as a directory link, including switch text that cmd.exe rejects, such as `/JD` or the `dir` of `./dir`. That can only add a block.
- A mklink argument with a variable is now blocked even after `/H` or with no switch, because the variable can add `/J`. Write a literal link name and target.
- From Git Bash, a mklink command whose kept double quote names a redirect file, such as `cmd //c 'mklink /J l sub > "log.txt"'`, is now blocked: cmd.exe receives `\"log.txt\"` and writes `\log.txt\` on the current drive, which the check reads as a path outside the working directory. Write the redirect file without quotes.
- A command is blocked when a command string nested more than three `bash -c` (or `sh -c`, or `eval`) layers deep names mklink, or when it runs more than eight such command strings and its text names mklink, or when a command with a kept quote has more than eight `mklink` words or cmd launchers and its text names mklink, even when the target is inside the working directory or mklink is only an argument (`grep mklink`), because the command lines are not read past those bounds. Run the mklink command with fewer nested shells.
- A mklink command with more than four path arguments is blocked. A redirect target such as `>nul` counts as a path argument; a handle duplication such as `2>&1` does not.
- A Windows absolute target such as `C:\proj\sub` is also checked as `C:projsub`, a drive-relative path. On the same drive as the working directory it resolves inside the working directory, so it stays allowed.
- An item type that contains a backslash but is not a link type, for example `-ItemType Dir\ectory`, is still allowed: bash delivers `Directory`, and PowerShell rejects `Dir\ectory`.
- A mklink command without `J` or `D` switch text and without a variable (a file symbolic link or a hard link) is not checked, as before.
- `ln -s` targets already had their backslash escapes removed and are unchanged.
- The check is part of the destructive-command guardrail and follows `block_destructive_commands`. When that setting is `false`, link creation is not checked.
