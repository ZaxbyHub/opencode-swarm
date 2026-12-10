## OpenCode 2.4.3 v2 host-contract refresh

Refreshes the vendored OpenCode 2 structural types and committed contract corpus to `@opencode/plugin`, `@opencode/schema`, and `@opencode/client` 2.4.3, plus the corresponding `sst/opencode` v2.4.3 host-source corpus. The newly represented Code Mode, hook metadata, idle-event, automation, and agent-instructions surfaces are not adopted at runtime by this change.

The real-host smoke remains pinned to `@opencode/cli@2.0.29`. Native async subagent behavior remains qualified only for 2.3.x; 2.4.x continues using the legacy mapping pending dedicated runtime qualification.
