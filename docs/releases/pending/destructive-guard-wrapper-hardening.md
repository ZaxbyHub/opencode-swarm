---
"destructive-guard-wrapper-hardening": patch
---

The shell guard now inspects nested command and process substitutions, cmd.exe statement-prefixed commands, and additional link-creation forms. Link targets for `mklink`, PowerShell `New-Item`, `ln`, and `cp -s` are checked across operands, defaults, and supported pipeline properties. Wrapper analysis preserves redirects and recognizes GNU `time -o` tails. Literal in-scope targets remain allowed; unverifiable targets fail closed.
