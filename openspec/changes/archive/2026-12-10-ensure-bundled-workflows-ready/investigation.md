## Hypothesis

The installed Homebrew formula drops the source workflows, so both initialisation and the mode-command backstop run without the assets they need. A separate lifecycle gap may affect an installation whose source assets are intact if the runtime directory disappears after initialisation.

## Evidence

```text
$ ls -ad /opt/homebrew/opt/opencode-plugin-swarm/libexec/.opencode /opt/homebrew/opt/opencode-plugin-swarm/libexec/dist/.opencode
ls: /opt/homebrew/opt/opencode-plugin-swarm/libexec/.opencode: No such file or directory
ls: /opt/homebrew/opt/opencode-plugin-swarm/libexec/dist/.opencode: No such file or directory
```

The tap formula installs only `dist`, `package.json`, `node_modules` and `server.js` (`Formula/opencode-plugin-swarm.rb:166–167` in the tap). In contrast, the upstream `package.json#files` includes the static workflow directories. The same install carried `session-retrospective`, which comes from the generated `dist` source rather than `.opencode/skills` ([loader](../../../../src/config/bundled-skills.ts#L563-L603)). The [command backstop](../../../../src/commands/registry.ts#L394-L419) runs the best-effort sync, then invokes the mode handler; the loader skips absent static files and can still report `materialized: true` ([copy loop](../../../../src/config/bundled-skills.ts#L592-L638)).

## Root Cause

The installed package’s source layout cannot provide the static skills; the readiness contract then treats a partial copy as success and the command can emit a MODE signal anyway. Restarts cannot create assets absent from the installed package. Upstream npm package contents were not freshly installed during this review.

The [await helper](../../../../src/config/bundled-skills.ts#L214-L232) reads a settled in-memory outcome, not present files. Source supports a separate stale-ready scenario after deletion; it does not prove that this scenario caused the tap incident. Test that scenario with a complete package before relying on the root-cause claim for a running host.

## Blast Radius

Behaviour impact: **yes** — `Mode workflows are available before mode entry`. Cover Homebrew staged install and upstream packed install; standalone CLI, host v1/v2 slash commands, and the first-turn gate (examined, not changed) and automatic mode guidance; missing source, missing destination, partial copy and warm re-entry. Keep plugin initialisation bounded and fail-open, private runtime destinations, ownership of native skill roots, and command policy intact. The lane dispatch failure has its own change.
