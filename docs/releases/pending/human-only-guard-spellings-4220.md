# Human-only command guard reads more shell spellings

## What changed

- The guard that stops agents from running human-only and restricted `opencode-swarm run <subcommand>` calls now reads more spellings of them: backslash escapes, globs, brace lists and ranges, `$IFS`, assigned values, and calls that go through another command such as `env`, `xargs`, `find -exec`, `ssh` or `wsl`. A subcommand that the guard cannot read as plain text is refused. That includes `${NAME/a/b}` and the like, and a variable that `read`, `printf -v`, a `for` loop or `+=` sets.
- The guard also refuses more ways to set or remove the three variables that the CLI reads for this check. Examples are `export -pn NAME`, `unset NAM{E,X}`, `read NAME`, `printf -v NAME` and `Remove-Item Env:NAME`.
- `/swarm guardrail explain` now gives the same verdict as the live guard for these commands. Before this change it reported some of them as allowed.
- The CLI refuses human-only and restricted commands from an agent shell, also when `SWARM_ALLOW_HUMAN_ONLY_CLI=1` is set and also in a terminal. On OpenCode 1 the plugin marks agent shell commands with `SWARM_AGENT_SHELL`. On OpenCode 2 the CLI reads the host's own `OPENCODE_SESSION_ID`. The processes that the plugin starts and that can run project code (tests, builds, audits, Git hooks) carry the mark too.
- More spellings of a forced push are refused, among them `git push origin +main`, `git push --mirror`, clustered short options, `git {push,--force}`, a force option in a variable (`F=--fo\rce; git push $F`, also from `for`, `printf -v` or `export "F=..."`), and forced pushes inside another command, a substitution or a here-document that a shell reads. `--force-with-lease` stays allowed.
- Three related checks read backslash spellings too: deleting files in `.swarm` with `rm` or moving them out with `mv`, `move`, `Move-Item`, `rsync`, `tar`, `zip` or `7z` (`mv .sw\arm/plan.json x`, also globs, brace lists and ranges), `cmd` switches in Git Bash (`cmd //c rd /\/s`), and the `cmd` name itself (`c\md //c ...`, `c"m"d //c ...`).
- The check on files that an architect writes also reads backslash and redirect spellings, and the `newString` key of OpenCode's `edit` tool.

## What you may notice

If the CLI refuses a command that you typed yourself, run it in a separate terminal that no agent started. A host that was started from an agent shell passes the mark on to every command it runs, your own `!` commands included.

These agent commands are now refused, although some of them do no harm:

- `opencode-swarm run` with a subcommand that is not plain text, and `xargs` in front of it without a literal subcommand.
- `opencode-swarm run "$NAME"` when the command gives `NAME` several values and a condition, a loop, a pipe or a function can select one of them. Values that cannot be a part of a human-only name do not count. The guard reads quoted text too, so `echo "wait for NAME"` counts as a loop that sets `NAME`.
- A command that holds the word `opencode` or `swarm` (the path of this repository is enough) and whose variables or nested commands (`bash -c` in `env` in `sudo`) add very much text, about 75,000 characters or more.
- Setting or removing `SWARM_ALLOW_HUMAN_ONLY_CLI`, `SWARM_AGENT_SHELL` or `OPENCODE_SESSION_ID`, also as the name in a `for` loop or a `read`.
- `env -i` or `exec -c` in front of the CLI.
- `<runner> run $NAME` in a command that also names `opencode-swarm`, as this repository's path does, when the command sets `IFS` to a character and a human-only name such as `reset` stands in it as a whole word. The same command is refused when the value of `IFS` is computed or when `read` or `printf -v` sets it. `IFS=: read ...` and `IFS= read ...` do not count.
- `git push --mirror`.
- An architect edit whose new text holds a literal human-only call. The check also reads prose, so a sentence that looks like such a call is refused.
- A command that gives one variable several values, one of which would force a push.
- A here-document that a shell or a script file reads, when a line of it only quotes a forced push.
- A sentence that starts with `git push`, or with a command that runs another command, and mentions a force option in a place where commands stand.
- PowerShell text with backtick escapes in a double-quoted string, followed by text that mentions a forced push.
- A `git push` with a word whose brace list or range has more than 256 results, or whose variables hold more than 4,096 characters or can yield more than 256 different words.
- A very large command that holds the words `git` and `push` and that takes more work to read than the guard allows. Ordinary commands and scripts of 64 KB stay far below that limit.
- `mv`, `rm` and the other commands that move or delete files, with a brace list of more than 256 results. Number ranges such as `{1..300}` do not count.

## What the guard still does not read

The guard reads one command as text. It does not run it. These spellings are still allowed.

For human-only commands:

- A value that one call computes and a later call uses, and a value that a sourced script (`. ./file`) or an `eval` of computed text (`eval "$(tool env)"`) sets.
- A variable with a human-only value, when later text only looks like a new value for it, such as `echo NAME=status` or an assignment inside `$(...)`.
- The CLI name in a `${NAME%x}` form (`bunx ${p%x}-swarm`). The subcommand and `run` in such a form are refused.
- Commands that run another command and that the guard does not know, such as `docker exec`, `xvfb-run`, `taskset`, `systemd-run`, `direnv exec`, `mise exec`, `corepack`, `unbuffer`, `tmux` and Git aliases.
- The name of one of the three variables when a substitution prints it (`unset $(echo NAME)`), when it stands in a `${NAME%x}` form, or when PowerShell passes it on through a pipe (`Get-ChildItem Env:SWARM_* | Remove-Item`).
- A whole call in one variable that `IFS` splits, when quotes also break up the command name.
- Wrappers in script files, `package.json` scripts and Makefiles, and `make` variables.
- Processes that Python, Node, `expect` or a pty starts.
- Aliases or functions that separate the CLI from its subcommand, and renamed CLI binaries.
- `cd dist/cli && node index.js`, expansions that only zsh has, and remote shells other than `ssh` and `wsl`.

For forced pushes:

- The command itself in a variable (`P="git push"; $P origin +main`), arrays, `set --`, `+=`, `read`, an unassigned variable or one that an earlier call set, and an option or refspec that a substitution prints.
- A script that the same command writes and then runs, text that is piped or passed with `<<<` to a shell, `. /dev/stdin` with a here-document, `cat <<'EOF' |` with the shell on the line after the body, and refspecs that `xargs` appends.
- `git submodule foreach`, `git rebase --exec`, `git send-pack --force`, Git aliases and Git configuration files.
- `cmd` carets outside a `set` value, `cmd` loop variables, `start`, and a lone apostrophe in `cmd` text.
- PowerShell `Start-Process`, argument arrays, `powershell /c`, `pwsh -CommandWithArgs`, `-Command "& {git push ...}"` without a space after the brace, `$out, $err = git push ...`, and a push after a string whose backtick escapes enclose an apostrophe, `(` or `#`.
- `git -C C:\repo\ push`, where the path ends in a backslash.
- A `for` or `printf -v` value from a brace list with more than 256 results.
- The first values of a variable to which one command gives more than 32 values.
- A value that reaches the push through more than four variables in a row.
- ANSI-C quoting (`$'\x2bmain'`), `eval 'F=--force'; git push $F`, and a `while read` loop that runs the lines of a here-document.
- Commands that run another command and that the guard does not know, other scripts and interpreters, and hosting APIs.

For moves out of `.swarm`: a path in a variable, a bare `*`, `cmd` carets, `git mv`, `del` and `cp`. For the `cmd` name: globs and brace lists (`cm? //c`).

For the write check: it covers architect sessions only, and it does not read a call that is split over variables.

For the CLI check: a script can remove the mark, for example with `env -i` or `unset`. `sudo`, `ssh`, `wsl` and `docker exec` can start the CLI without it. A CLI older than this release does not read it. The check was not tested on a live OpenCode 1.18.3 or OpenCode desktop 2.5.1.
