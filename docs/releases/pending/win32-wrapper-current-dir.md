# Windows sandbox wrapper: multi-line commands run when `NoDefaultCurrentDirectoryInExePath` is set

## What

On Windows, the PowerShell sandbox wrapper writes a multi-line command to a
temporary batch file and starts that file with `cmd.exe`. It used the bare file
name. When the environment variable `NoDefaultCurrentDirectoryInExePath` exists,
`cmd.exe` does not search the current directory, so it did not find the file.
Every multi-line command that used this wrapper failed with exit code 1 and
`'"opencode-swarm-<id>.cmd"' is not recognized as an internal or external command`.
The command did not run, inside or outside the sandbox. Single-line commands
were not affected.

The wrapper now calls the file as `.\<name>`. `cmd.exe` then uses exactly that
file, with or without the variable, and never searches `PATH` for it.

## Why

Some users and tools set this variable to stop `cmd.exe` from running programs
out of the current directory. The wrapper must work with that setting, so it
does not remove the variable from the command's environment.

A full path is not used: `cmd.exe` parses the argument of `call` a second time,
so a temporary folder with `%` or `^` in its name breaks the call or can inject
commands.

## Migration / breaking changes

None.
