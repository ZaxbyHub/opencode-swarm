# Block junction and symlink creation with an unresolvable target

## What changed

The destructive-command guardrail now blocks junction and symlink creation when the link target cannot be resolved without running the shell. A target is unresolvable when it contains:

- any `$` expansion: `$VAR`, `${...}`, `$env:VAR`, `$(...)`, a POSIX positional or special parameter such as `$1` or `$@`, or ANSI-C quoting `$'...'`;
- cmd.exe expansion: `%VAR%`, a substring or replace form such as `%VAR:~0%` or `%VAR:a=b%`, or delayed expansion `!VAR!`;
- a leading home shorthand: `~`, `~/x`, `~\x`, or `~user`;
- backticks;
- bash brace expansion: `{a,b}` or `{a..b}`;
- a leading `(`, `{`, or `@`, which PowerShell evaluates as an expression (for example `(Resolve-Path ..)`).

This covers `mklink /J` and `/D`, `ln -s` (including `ln -s -- <target>` and the other symbolic spellings), and `New-Item` with an item type of `Junction`, `SymbolicLink`, or `HardLink`. The block reason says the target contains a variable, home shorthand, or command substitution that cannot be resolved, so it cannot be proven to stay inside the working directory. `guardrail explain` reports the same block.

The guardrail removes every backtick pair from a command before it splits the command into segments, to decode PowerShell escapes. That turned a POSIX command substitution target such as ``ln -s `echo /etc` lnk`` into the literal word `echo`, which is inside the working directory. The link check now also runs on the command with its backticks kept, over the same segments the guardrail checks (including process-substitution bodies such as ``cat >(ln -s `echo /etc` lnk)``, chdir wrappers, and `time -o` tails), and blocks if either form blocks. In that form a `New-Item` item type is read with its PowerShell escapes decoded only when the backtick is the only one in the command and the decoded value is a real item type (or a prefix of one): ``powershell -Command 'New-Item -ItemType `Directory -Path d'`` creates a directory. Under bash a second backtick can close a command substitution whose output becomes the type, so it is never decoded then. That form also drops an empty pair, as the POSIX shell does: ``l``n`` runs `ln`.

The `New-Item` check now follows PowerShell's parameter grammar, so these spellings are checked too. Each one was verified to create the same junction with `-WhatIf` on Windows PowerShell 5.1:

- the `ni` alias at the start of a statement: at the start of the command, or after `;`, `{`, `(`, `|`, `=` (an assignment), or `&` (for example `1 | % { ni ... }`);
- `-Type` (an alias of `-ItemType`) and unambiguous prefixes such as `-It` or `-Ty`;
- an item type given as a prefix (`j`, `s`, `h`, `Sym`), quoted, or colon-bound (`-ItemType:Junction`);
- the target given with `-Value` (`-Target` is its alias) or a prefix such as `-Va`, `-V`, or `-Ta`;
- the colon-bound form `-Target:<path>`, quoted or not;
- a quoted, called, or module-qualified verb: `& 'New-Item'`, `& "New-Item"`, `& 'ni'`, `$x = ni`, `Microsoft.PowerShell.Management\New-Item`;
- the en dash (U+2013), em dash (U+2014), or horizontal bar (U+2015) as the parameter dash, which PowerShell accepts;
- the Unicode quotes PowerShell accepts around the verb, the item type, or the target: U+2018 to U+201B as single quotes and U+201C to U+201E as double quotes (any member of a class closes any other);
- a splat or an item type with a `;`, `|`, `)`, or `}` glued to it, as happens inside a quoted `-Command` string. The verified spellings, with `$p` a hashtable that defines a junction, are `ni @p;echo done`, `ni @p|Out-Null`, `& {ni @p}`, `(ni @p)`, and `ni -Path lnk -Target <dir> -ItemType Junction;echo done`;
- an item type written with a PowerShell backtick escape: ``New-Item -ItemType `Junction -Path lnk -Target <dir>``.

The check examines every `New-Item` or `ni` that starts a statement (command position) and every other `New-Item` in the command, and blocks if any of them creates a link with a blocked target. A later mention such as `-OutVariable "New-Item"` can no longer hide the real command.

These `New-Item` forms are blocked because they cannot be verified:

- in command position, splatting (`New-Item @p`), unless the command also gives a literal non-link item type, or a literal link type and target;
- in command position, a link item type with no literal `-Target` or `-Value`, because the target can come from the pipeline (`'C:\x' | New-Item -ItemType Junction -Path lnk` creates the link);
- arguments with an unterminated `(` or `{`, or a quote that stays unterminated after the closing quote of an enclosing string is removed;
- more than 32 `New-Item`/`ni` occurrences when an item type or a splat-like `@name` is present (this also blocks prose that mentions `New-Item` more than 32 times next to an `@name`), or more than 32 distinct targets, in one command (this bounds the work the check does).

A `New-Item` target that is provider-qualified (`FileSystem::C:\x`, `Microsoft.PowerShell.Core\FileSystem::C:\x`) or starts with a multi-letter PowerShell drive (`Temp:\x`, a custom drive `OUTX:\`) is blocked as unresolvable. A single-letter drive such as `C:\x` keeps the literal path check.

An item type that cannot be resolved (`-ItemType $t`) is treated as a link type.

Link creation with a literal target is unchanged. A literal target inside the working directory is allowed, and a literal target outside it is blocked with the existing message. A `~` in the middle of a path (`./a~b`), a lone `!` or `%` (`./a!b`, `./100%`), a trailing `$` (`./a$`), and a brace pair without `,` or `..` (`./a{b}`) are literal characters and do not trigger the new rule.

## Why

The check exists to stop the K2.6 data-loss pattern: create a junction to a directory outside the project, then delete the junction recursively. It skipped targets that contained a variable, and it resolved other expansions as literal file names inside the working directory. It also recognized only one spelling of `New-Item`. So commands such as these were allowed:

- `New-Item -ItemType Junction -Path lnk -Target $env:USERPROFILE`, `ln -s $HOME lnk`, `ln -s ~ lnk`, `ln -s $(echo /etc) lnk`, ``ln -s `echo /etc` lnk``, and `mklink /J lnk !USERPROFILE!`;
- `ni -ItemType Junction -Path lnk -Target C:\Windows`, `New-Item -ItemType Junction -Path lnk -Value C:\Windows`, and `New-Item -Type Junction -Path lnk -Target:C:\Windows`;
- `& 'New-Item' -ItemType Junction -Path lnk -Target C:\Windows` (the arm read the closing quote as the start of a string that swallowed every argument), the same command with an en dash before each parameter or with Unicode quotes around the target, `New-Item @p`, `'C:\Windows' | New-Item -ItemType Junction -Path lnk`, `1 | % { ni -ItemType Junction -Path lnk -Target C:\Windows }`, and `New-Item -ItemType Junction -Path lnk -Target FileSystem::C:\Windows`.

The guard failed open on exactly the targets and spellings that create links outside the project. It now fails closed (issue #4065).

## Migration

A junction or symlink command whose target contains any of the expansions listed above is now blocked. Use a literal path inside the working directory as the target instead. `New-Item` link commands written with `ni`, `-Type`, `-Value`, a parameter prefix, or the colon form are now checked like the `-ItemType ... -Target` spelling.

## Breaking changes and caveats

- A command that previously created a link to an unresolvable target inside the project, for example `ln -s $PWD/assets assets-link`, is now blocked. Write the target as a literal path inside the working directory, for example `ln -s ./assets assets-link`. The check resolves a relative target against the working directory.
- The check does not expand anything and removes shell quotes before it inspects the `ln` target. So it also blocks quoted forms that the POSIX shell would treat literally: `ln -s '~' lnk`, `ln -s '$HOME' lnk`, `ln -s '$(echo /etc)' lnk`, and `ln -s '{a,b}' lnk`.
- The rule applies to every link command, whichever shell grammar the syntax comes from. So it also blocks:
  - a `~` target for `mklink`, where cmd.exe does not expand `~`;
  - a `!NAME!` or `%NAME%`-style pair in any target (for example a literal file name `a%b%c`);
  - a `$` followed by any character, including literal names such as `a$b` or `a$/b`;
  - a backtick in a PowerShell or cmd.exe target, where it is an escape character or a literal (for example ``-Target ./my` dir``);
  - brace pairs in cmd.exe and PowerShell targets;
  - a target that starts with `(`, `{`, or `@`.
- A parenthesized splat such as `(New-Item @params)` is treated as a call wherever it appears, because `echo (ni @p) foo` is valid PowerShell that runs `ni @p`. So prose such as `git commit -m "fix: handle (New-Item @params) splatting"` is blocked.
- Text that shows a `New-Item` link example in inline code is blocked, because the backtick-kept check reads the closing backtick as part of the target. For example: ``gh pr create --body 'Run `New-Item -ItemType Junction -Path x -Target ./a` locally'``.
- A splat with a glued `,` (`ni @p,1`) is blocked too, although PowerShell rejects it at parse time.
- A backtick in a `New-Item` item type is blocked as an unresolvable (link) type when the command has another backtick, or when the decoded value is not a real item type. For example ``New-Item -ItemType `Directory -Path x`y`` and ``New-Item -ItemType `printf Junction` -Path l -Target C:\Windows`` are blocked.
- In the backtick-kept check, an item type keeps the special PowerShell escapes (lowercase `` `0 `a `b `e `f `n `r `t `u `v ``) encoded and is treated as a link type. So ``New-Item -ItemType Dir`ectory -Name x`` is blocked, although Windows PowerShell 5.1 reads `` `e `` as `e` (PowerShell 7 reads it as the escape character).
- `New-Item @p` is blocked even when the splatted table creates a file or directory. Give the item type as a literal parameter (`New-Item @p -ItemType Directory`) to keep such a command allowed.
- A `New-Item` link command in command position with no literal target is blocked, including a pipeline that supplies the target and a link item type given as a variable (`New-Item -ItemType $t -Path x`) that would in fact create a directory.
- `New-Item` is matched anywhere in a command, not only in command position, so that `powershell -Command "New-Item ..."` stays covered. A command that only mentions a `New-Item` link is therefore checked too, and blocked when the mention names a literal link item type with a target that is unresolvable or outside the working directory, for example `git commit -m "docs: New-Item -ItemType Junction -Target $HOME"` or `echo New-Item -ItemType Junction -Target C:\Windows`. To avoid this, reword the text, for example by writing the target as a literal path inside the working directory. A mention is not blocked for a splat-like word or a missing target, so prose such as `gh pr comment 1 --body "New-Item -ItemType Junction fixed cc @octocat"` is allowed. Text that puts `New-Item` or `ni` right after `;`, `{`, `(`, `|`, `=`, or `&` is read as a statement and gets the command-position rules. The `ni` alias is matched only at a statement start, so `echo ni ...` is not checked.
- A `New-Item` target that is provider-qualified or starts with a multi-letter drive is blocked even when it points inside the working directory.
- The check is part of the destructive-command guardrail and follows `block_destructive_commands`. When that setting is `false`, link creation is not checked.
