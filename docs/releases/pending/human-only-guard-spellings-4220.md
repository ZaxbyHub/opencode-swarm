# Human-only command guard reads more shell spellings

## What changed

- The guard that stops agents from running human-only and restricted `opencode-swarm run <subcommand>` calls now reads more spellings of them: backslash escapes, globs, brace lists, `$IFS`, assigned values, and calls that go through another command such as `env`, `xargs`, `find -exec`, `ssh` or `wsl`. A subcommand that the guard cannot read as plain text is refused.
- `/swarm guardrail explain` now gives the same verdict as the live guard for these commands. Before this change it reported some of them as allowed.
- The CLI refuses human-only and restricted commands from an agent shell, also when `SWARM_ALLOW_HUMAN_ONLY_CLI=1` is set and also in a terminal. On OpenCode 1 the plugin marks agent shell commands with `SWARM_AGENT_SHELL`. On OpenCode 2 the CLI reads the host's own `OPENCODE_SESSION_ID`. The processes that the plugin starts and that can run project code (tests, builds, audits, Git hooks) carry the mark too.
- More spellings of a forced push are refused, among them `git push origin +main`, `git push --mirror`, clustered short options, and forced pushes inside another command, a substitution or a here-document that a shell reads. `--force-with-lease` stays allowed.
- Three related checks read backslash spellings too: moving files out of `.swarm` with `mv`, `move`, `Move-Item`, `rsync`, `tar`, `zip` or `7z` (`mv .sw\arm/plan.json x`, also globs and brace lists), `cmd` switches in Git Bash (`cmd //c rd /\/s`), and the `cmd` name itself (`c\md //c ...`).
- The check on files that an architect writes also reads backslash and redirect spellings, and the `newString` key of OpenCode's `edit` tool.

## What you may notice

If the CLI refuses a command that you typed yourself, run it in a separate terminal that no agent started. A host that was started from an agent shell passes the mark on to every command it runs, your own `!` commands included.

These agent commands are now refused, although some of them do no harm:

- `opencode-swarm run` with a subcommand that is not plain text, and `xargs` in front of it without a literal subcommand.
- Setting or removing `SWARM_ALLOW_HUMAN_ONLY_CLI`, `SWARM_AGENT_SHELL` or `OPENCODE_SESSION_ID`.
- `git push --mirror`.
- An architect edit whose new text holds a literal human-only call.
- A command that gives one variable several values, one of which would force a push.
- A here-document that a shell or a script file reads, when a line of it only quotes a forced push.
- A sentence that starts with `git push`, or with a command that runs another command, and mentions a force option in a place where commands stand.
- PowerShell text with backtick escapes in a double-quoted string, followed by text that mentions a forced push.
- A forced-push check on a word whose brace list has more than 256 results.

## What the guard still does not read

The guard reads one command as text. It does not run it. These spellings are still allowed.

For human-only commands:

- A value that one call computes and a later call uses.
- A whole call in one variable that `IFS` splits, when quotes also break up the command name.
- Wrappers in script files, `package.json` scripts and Makefiles, and `make` variables.
- Processes that Python, Node, `expect` or a pty starts.
- Aliases or functions that separate the CLI from its subcommand, and renamed CLI binaries.
- `cd dist/cli && node index.js`, expansions that only zsh has, and remote shells other than `ssh` and `wsl`.

For forced pushes:

- The command itself in a variable (`P="git push"; $P origin +main`), arrays, `set --`, `+=`, `set "F=--force"`, an unassigned variable or one that an earlier call set, and an option or refspec that a substitution prints.
- A script that the same command writes and then runs, text that is piped or passed with `<<<` to a shell, `. /dev/stdin` with a here-document, `cat <<'EOF' |` with the shell on the line after the body, and refspecs that `xargs` appends.
- `git submodule foreach`, `git rebase --exec`, `git send-pack --force`, Git aliases and Git configuration files.
- `cmd` carets, `cmd` loop variables, `start`, and a lone apostrophe in `cmd` text.
- PowerShell `Start-Process`, argument arrays, `powershell /c`, `pwsh -CommandWithArgs`, `-Command "& {git push ...}"` without a space after the brace, `$out, $err = git push ...`, and a push after a string whose backtick escapes enclose an apostrophe, `(` or `#`.
- `git -C C:\repo\ push`, where the path ends in a backslash.
- ANSI-C quoting (`$'\x2bmain'`), `eval 'F=--force'; git push $F`, and a `while read` loop that runs the lines of a here-document.
- Commands that run another command and that the guard does not know, other scripts and interpreters, and hosting APIs.

For moves out of `.swarm`: a path in a variable, a bare `*`, `cmd` carets, `git mv`, `del` and `cp`.

For the write check: it covers architect sessions only, and it does not read a call that is split over variables.

For the CLI check: a script can remove the mark, for example with `env -i` or `unset`. A CLI older than this release does not read it. The check was not tested on a live OpenCode 1.18.3 or OpenCode desktop 2.5.1.
