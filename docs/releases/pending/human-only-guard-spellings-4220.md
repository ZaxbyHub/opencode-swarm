# Human-only command guard reads more shell spellings

## What changed

- The guard that stops agents from running human-only and restricted `opencode-swarm run <subcommand>` calls now reads more spellings of them: backslash escapes, globs, brace lists and ranges, `$IFS`, assigned values, and calls that go through another command such as `env`, `xargs`, `find -exec`, `ssh` or `wsl`. In the call forms that the guard reads, a subcommand that can be a human-only name and is not plain text is refused. That includes `${NAME/a/b}` and the like, and a variable that `read`, `printf -v`, a `for` loop or `+=` sets.
- The guard also refuses more ways to set or remove the three variables that the CLI reads for this check. Examples are `export -pn NAME`, `unset NAM{E,X}`, `read NAME`, `printf -v NAME` and `Remove-Item Env:NAME`.
- `/swarm guardrail explain` now gives the same verdict as the live guard for these commands. Before this change it reported some of them as allowed.
- The CLI refuses human-only and restricted commands from an agent shell, also when `SWARM_ALLOW_HUMAN_ONLY_CLI=1` is set and also in a terminal. On OpenCode 1 the plugin marks agent shell commands with `SWARM_AGENT_SHELL`. On OpenCode 2 the CLI reads the host's own `OPENCODE_SESSION_ID`. The processes that the plugin starts and that can run project code (tests, builds, audits, Git hooks and programs from the Git configuration) carry the mark too.
- More spellings of a forced push are refused, among them `git push origin +main`, `git push --mirror`, clustered short options, `git {push,--force}`, a force option in a variable (`F=--fo\rce; git push $F`, also from `for`, `printf -v` or `export "F=..."`), and forced pushes inside another command, a substitution or a here-document that goes to a shell by name (`bash <<EOF`). `--force-with-lease` stays allowed.
- Three related checks read backslash spellings too: deleting files in `.swarm` with `rm` or moving them out with `mv`, `move`, `Move-Item`, `rsync`, `tar`, `zip` or `7z` (`mv .sw\arm/plan.json x`, also globs, brace lists and ranges), `cmd` switches in Git Bash (`cmd //c rd /\/s`), and the `cmd` name itself (`c\md //c ...`, `c"m"d //c ...`).
- The check on files that an architect writes also reads backslash and redirect spellings, and the `newString` key of OpenCode's `edit` tool.

## What you may notice

If the CLI refuses a command that you typed yourself, run it in a separate terminal that no agent started. A host that was started from an agent shell passes the mark on to every command it runs, your own `!` commands included.

These agent commands are now refused, although some of them do no harm:

- `opencode-swarm run` with a subcommand that is not plain text, and `xargs` in front of it without a literal subcommand.
- `opencode-swarm run "$NAME"` when the command gives `NAME` several values and a condition, a loop, a pipe or a function can select one of them. Values that cannot be a part of a human-only name do not count. The guard reads quoted text too, so `echo "wait for NAME"` counts as a loop that sets `NAME`.
- `opencode-swarm run $NAME` when the script of a nested shell, or other quoted text after `-c`, in the same command also sets `NAME`, and the value outside that script is missing, comes only after the call, or can be a part of a human-only name: `bash -c 'x=status'; opencode-swarm run $x`, `action=config; bash -c 'action=build; ...'; opencode-swarm run $action`.
- A command that holds the word `opencode` or `swarm` (the path of this repository is enough) and whose variables or nested commands (`bash -c` in `env` in `sudo`) add very much text. Nested text counts once for each level, and a redirection or a line split with a backslash makes the guard read it again. The limit depends on the form. A simple command without nesting can have about 150,000 characters of values. With a redirection and a split line it is about 25,000, inside a group, a subshell, a function, `time` or a substitution about 5,000, and in an `if` condition about 3,000. Three or four nested commands with all of these can reach it at about 900 characters. Deeper nesting has a lower limit. On a host that runs its commands with `cmd.exe`, the limits can go down to a third of these. A command with an escaped backtick (``\` ``) is read a second time, which can lower its limit to a quarter. Shorten the values or split the command.
- Setting or removing `SWARM_ALLOW_HUMAN_ONLY_CLI`, `SWARM_AGENT_SHELL` or `OPENCODE_SESSION_ID`, also as the name in a `for` loop or a `read`, and also as a line of a here-document that only writes a file or a message.
- `env -i` or `exec -c` in front of the CLI, and more than four `env -S` inside each other.
- `unset`, `read` or `declare` with a brace list of more than 256 names, such as `unset {a..z}{a..z}`. Number ranges such as `v{1..300}` do not count.
- A human-only call in the script of `npx -c '...'` or `npm exec -c '...'`, which the guard now reads like any other command.
- `<runner> run $NAME` in a command that also names `opencode-swarm`, as this repository's path does, when the command sets `IFS` to a character and a human-only name such as `reset` stands in it as a whole word. The same command is refused when the value of `IFS` is computed or when `read` or `printf -v` sets it. `IFS=: read ...` and `IFS= read ...` do not count.
- A variable whose value starts with a human-only call (`MSG="opencode-swarm run reset"`), also when the command only prints it or searches for it. The same text directly in `git commit -m "..."` or in a quoted search pattern is not refused.
- A human-only call without quotes after a command that runs another command, although it is only text there: `sudo echo opencode-swarm run reset`, `time grep -n opencode-swarm run reset`. Put the text in quotes.
- A human-only call that stands in a `#` comment behind a separator such as `;` or `&&`: `echo a # now && opencode-swarm run reset`.
- `git push --mirror`.
- An architect edit whose new text holds a literal human-only call. The check also reads prose, so a sentence that looks like such a call is refused. `<name>` counts as a redirect, so `Use opencode-swarm run <command> to review the plan.` is refused too. With backticks around the call it is allowed. Quotes can stand around `run`, the name or a word of it: `run "reset"`, `"run" reset` and `run "memory" import` are refused, an argument array such as `['run', 'reset']` is not.
- A command that gives one variable several values, one of which would force a push.
- A here-document that a shell or a script file reads, when a line of it only quotes a forced push.
- A sentence that starts with `git push`, or with a command that runs another command, and mentions a force option in a place where commands stand.
- PowerShell text with backtick escapes in a double-quoted string, followed by text that mentions a forced push.
- A forced push that is only text after a line that ends in a backslash (`echo use \`), after `\&`, or after a separator such as `;` behind a `#` that follows a backslash and a blank (`echo a\ # ; git push -f`). Put the text in quotes.
- A forced push that is only text after a quoted relative or network path that ends in a backslash: `git commit -m "..\docs\" ; git push origin +main`.
- Any mention of `git push` behind more than eight nested commands that run another command.
- A `git push` with a word whose brace list or range has more than 256 results, or whose variables hold more than 4,096 characters or can yield more than 256 different words.
- A very large command that takes more work to read than the guard allows and that holds the words `git` and `push`, also in a path (`C:\Git\cmd\git.exe`), as a short brace list (`pus{h,x}`) or as a default value (`${X:-pus}h`). Nearly all ordinary scripts of up to 64 KB that we measured stay below that limit. A larger script can reach it, and so can one of about 20 KB inside eight nested shells that each set a variable.
- Some PowerShell and Bash scripts, also short ones and also without a push. The guard also reads a script in the way in which another shell reads its quotes, and then quoted text can look like a command. Such a script has a place where shells pair quotes differently, for example a backtick or a `\"` in a double-quoted string (``"`"$x`""``, ``"`date +"%F"`"``, `"..\my repo\"`), a line that ends in `\`, or an apostrophe in a `<# #>` comment. After it stands `git` in a quoted string, for example at the end of a path or after `;`, `|` or `(` (`"$Root/git missing"`, `"Done; git $Name"`), or a `git push` with a quoted argument. Long scripts with many variables are refused most often. With a plain `git push`, four lines can be enough when a word such as `-f`, `+=` or `+%F` follows. Run the script from a file.
- `mv`, `rm` and the other commands that move or delete files, with a pattern that can match `.swarm`, such as `.*`, `.s*` or `.[!.]*`. This applies in any folder and also in quotes: `mv build/.* out/`, `rm .s*`, `zip -m out.zip a.txt -x ".*"`. Name the files, or use a pattern such as `.e*`.
- `mv`, `rm` and the other commands that move or delete files, with a brace list of more than 256 results. Number ranges such as `{1..300}` do not count.

## What the guard still does not read

The guard reads one command as text. It does not run it. It still allows these spellings. Another check, such as the one on shell writes, can refuse some of them.

For human-only commands:

- `opencode run '/swarm ...'` and `opencode run --command`. They reach the same commands through the chat path of OpenCode, and that path does not read the mark.
- A value that one call computes and a later call uses, and a value that a sourced script (`. ./file`) or an `eval` of computed text (`eval "$(tool env)"`) sets.
- A variable with a human-only value, when later text only looks like a new value for it, such as `echo NAME=status` or an assignment inside `$(...)`.
- The CLI name in a `${NAME%x}` form (`bunx ${p%x}-swarm`). The subcommand and `run` in such a form are refused.
- Commands that run another command and that the guard does not know, such as `docker exec`, `xvfb-run`, `taskset`, `systemd-run`, `direnv exec`, `mise exec`, `corepack`, `unbuffer` and Git aliases.
- The name of one of the three variables when a substitution prints it (`unset $(echo NAME)`), when it stands in a `${NAME%x}` form, or when PowerShell passes it on through a pipe (`Get-ChildItem Env:SWARM_* | Remove-Item`).
- A whole call in one variable that `IFS` splits, when quotes also break up the command name.
- Wrappers in script files, `package.json` scripts and Makefiles, and `make` variables.
- Processes that Python, Node, `expect` or a pty starts.
- Aliases or functions that separate the CLI from its subcommand, and renamed CLI binaries.
- A subcommand that is not plain text, when `env` in front of the CLI sets a value with a no-break space, or when the command starts with a brace list of more than about 250 characters, or one that holds an item of more than 200.
- A call in `$(...)` or backticks behind `echo` or a similar command, on a line after a comment that holds an apostrophe (`# it's`).
- A call in the escaped double quotes of a shell inside `cmd /c`: `cmd /c "bash -c \"opencode-swarm run reset\""`.
- A nested shell that is the first command of a group in parentheses with more commands behind it: `(bash -c "opencode-swarm run reset"; echo a)`.
- A shell and its script in one brace list: `{bash,-c,'opencode-swarm run reset'}`.
- A call in a function that is the first command of a group in parentheses: `(f() { opencode-swarm run reset; }; f)`.
- A call that is the first command in `<(...)` or `>(...)`, with a separator or a pipe behind it: `cat <(opencode-swarm run reset | tail)`.
- The second of two calls with the same text, when the variable gets a human-only value between them: `X=status; opencode-swarm run $X; X=reset; opencode-swarm run $X`.
- A call in `$(...)` behind `echo`, or in `<(...)`, whose variable gets another value later: `x=reset; echo $(opencode-swarm run $x); x=build`.
- Text that is piped or passed with `<<<` to a shell: `echo 'opencode-swarm run reset' | bash`.
- A call between escaped backticks in the script of another shell: ``bash -c "echo \`opencode-swarm run reset\`"``.
- A call with a process substitution or a here-document of its own, inside another process substitution: `cat < <(bunx opencode-swarm run < <(true;true) reset)`.
- A subcommand that is not plain text, after `yarn workspace opencode-swarm run`, in `env -S'...'` without a blank after `-S`, in `pnpm dlx -c '...'`, or after a runner option that the guard does not know when another word stands between the CLI name and `run`.
- `cd dist/cli && node index.js`, expansions that only zsh has, and remote shells other than `ssh` and `wsl`.

For forced pushes:

- The command itself in a variable (`P="git push"; $P origin +main`), arrays, `set --`, `+=`, `read`, an unassigned variable or one that an earlier call set, and an option or refspec that a substitution prints.
- A script that the same command writes and then runs, text that is piped or passed with `<<<` to a shell, `. /dev/stdin` with a here-document, `cat <<'EOF' |` with the shell on the line after the body, and refspecs that `xargs` appends.
- A here-document that goes to a group (`(bash) <<EOF`, `{ bash; } <<EOF`), to a shell after more than 16 pipes or to a command name of more than 2,000 characters, the here-documents after the first 64 in one command, and an end word that is partly in quotes (`<<'A'B`).
- A here-document that goes through a pipe to a shell with a redirect before its name (`| 2>/dev/null bash`), and `git push -o a\;b origin +main`.
- The words `git` or `push` when a variable or a substitution gives or splits them: `G=g; ${G}it push -f`, `P=pu; git ${P}sh -f`, `E=; git p${E}ush -f`, `git p$(true)ush -f`, `git $(echo push) -f`, `$(which git) push -f`, and an empty word before `push` (`E=; git $E push -f`). Some of these are read when `push` also stands elsewhere in the command.
- An option or refspec with a variable that is set to nothing without quotes (`E=; git push origin ${E}+main`), a value that the shell changes (`${A,,}`, `${A:1}`, `${A%x}`), and `$"..."` inside a word.
- The word `push` in a brace list with more than 256 results that does not hold the word itself.
- A push after a `#` that stands directly after `<(...)` or a nested `$(...)`, and a push that is itself continued with a backslash after a comment that ends in a backslash, when that comment follows a command or holds a quote.
- Text after a `#` inside `${...}`, text after `#` in `cmd`, and text between `@'` and `'@` in Bash.
- A shell and its script in one brace list: `{bash,-c,'git push origin +main'}`.
- A value that ends one command and starts the next inside `eval` (`A=";git"; eval "git abc$A push -f"`).
- `git submodule foreach`, `git rebase --exec`, `git send-pack --force`, Git aliases, shell aliases and Git configuration files.
- `cmd` carets outside a `set` value, `cmd` loop variables, `start`, and a lone apostrophe in `cmd` text.
- PowerShell `Start-Process`, argument arrays, `powershell /c`, `pwsh -CommandWithArgs`, `-Command "& {git push ...}"` without a space after the brace, `$out, $err = git push ...`, and a push after a string whose backtick escapes enclose an apostrophe, `(` or `#`.
- `git -C C:\repo\ push`, where the path ends in a backslash, and a path in double quotes that ends in a backslash, when it does not start with a drive letter, `.\`, `..\` or `\\` (`cd "sub\dir\"`), or when it starts with `.\`, `..\` or `\\` and the closing quote is directly followed by other text. A path that starts with `\\?\` is not read either.
- A `for` or `printf -v` value from a brace list with more than 256 results.
- The first values of a variable to which one command gives more than 32 values.
- A value that reaches the push through more than four variables in a row.
- Above the work limit for a very large command, a push whose words are split over variables.
- A here-document that goes to `csh` or `tcsh`, or to a shell behind more than eight commands that run another command. Behind that many commands also a push whose word `push` stands in a variable.
- A push on the same line after a PowerShell comment (`<# note #> git push origin +main`).
- ANSI-C quoting (`$'\x2bmain'`), and a `while read` loop that runs the lines of a here-document.
- Commands that run another command and that the guard does not know, other scripts and interpreters, and hosting APIs.

For moves out of `.swarm`: a path in a variable, a bare `*`, `cmd` carets, `git mv`, `del` and `cp`. For the `cmd` name: globs and brace lists (`cm? //c`).

For the write check: it covers architect sessions only, and it does not read a call that is split over variables or over lines with a backtick or a caret, or a redirect that follows a string of several lines.

For the CLI check: a script can remove the mark, for example with `env -i` or `unset`. `sudo`, `ssh`, `wsl` and `docker exec` can start the CLI without it. Programs that the host starts itself (formatters, language servers, MCP servers) do not get it from the plugin. On OpenCode 1 the mark depends on the call id that the host gives to its hooks. An older CLI does not read the mark, and an older plugin does not set it: restart OpenCode after the update. The CLI also marks the processes that it starts, so a Git hook below your own CLI call cannot run a human-only command. The check was not tested on a live OpenCode 1.18.3 or OpenCode desktop 2.5.1.
