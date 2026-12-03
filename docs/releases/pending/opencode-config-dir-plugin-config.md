# Installer writes the plugin config where the plugin reads it when OPENCODE_CONFIG_DIR is set

## What changed

- With `OPENCODE_CONFIG_DIR` set, `bunx opencode-swarm install` now writes the
  plugin config (`opencode-swarm.json`) and the custom prompts directory
  (`opencode-swarm/`) to `$XDG_CONFIG_HOME/opencode` (or `~/.config/opencode`
  when `XDG_CONFIG_HOME` is unset). That is the only global location the
  plugin reads them from (a project's `.opencode/opencode-swarm.json` still
  applies).
- `opencode.json`, its install backup (`opencode.swarm-install-backup.json`)
  and the legacy `config.json` migration stay in `OPENCODE_CONFIG_DIR`, the
  directory OpenCode itself reads.
- The install summary prints the real path of each file.
- If `OPENCODE_CONFIG_DIR` holds an `opencode-swarm.json` or a non-empty
  `opencode-swarm/` directory (older installers wrote them there), `install`
  prints a warning naming that path, stating that the plugin does not read it
  from there, and naming the path to move it to. The installer does not move,
  copy or edit those files.
- `uninstall --clean` removes the plugin config and prompts directory from the
  XDG directory, removes the leftover copies in `OPENCODE_CONFIG_DIR`, and
  removes the install backup next to `opencode.json`. Each deletion is bound to
  the directory that file belongs to and is refused if it resolves anywhere
  else. The leftover `opencode-swarm/` directory in `OPENCODE_CONFIG_DIR` is
  removed only when it holds nothing but `*.md` files.
- Without `OPENCODE_CONFIG_DIR`, or when it names the XDG directory itself,
  nothing changes: all files stay in one directory.

## Why

The installer used the `OPENCODE_CONFIG_DIR` override for every file it
wrote, but the plugin reads its global config (the config loader, `/swarm
config`, the config doctor) and custom prompts (the prompt loader) only from
`$XDG_CONFIG_HOME/opencode`; besides that it reads only the per-project
`.opencode/opencode-swarm.json`. With
the override set, the installer created a plugin config the plugin never read,
so edits to it had no effect and the plugin ran on defaults (for example,
without the `auto_select_architect: true` a fresh install is meant to enable).

## Migration steps

Only users who set `OPENCODE_CONFIG_DIR` are affected.

1. Run `bunx opencode-swarm install`. If it warns about a plugin config or
   prompts directory in `OPENCODE_CONFIG_DIR`, the plugin never read those
   files from there.
2. If you edited `<OPENCODE_CONFIG_DIR>/opencode-swarm.json`, move or merge
   those settings into `$XDG_CONFIG_HOME/opencode/opencode-swarm.json`
   (`~/.config/opencode/opencode-swarm.json` when `XDG_CONFIG_HOME` is unset).
   The install may already have created a default file there; keep the keys
   you want from both.
3. Move any custom prompt files from `<OPENCODE_CONFIG_DIR>/opencode-swarm/`
   into `$XDG_CONFIG_HOME/opencode/opencode-swarm/`.
4. Delete the old copies in `OPENCODE_CONFIG_DIR`, or leave them; the plugin
   ignores them, and `uninstall --clean` removes them (the `opencode-swarm/`
   directory only if it holds nothing but `*.md` files).

## Breaking changes

None for users without `OPENCODE_CONFIG_DIR`. With it set, the plugin config
location the installer reports moves to the XDG directory; settings stored only
in the old location keep having no effect until moved (they never had any).

## Known caveats

- The install warning repeats on every install until the leftover files are
  moved or deleted. An empty leftover prompts directory, which older
  installers always created, does not trigger it.
- The installer cannot tell who created a file or directory in
  `OPENCODE_CONFIG_DIR`, so the warning names what it found without claiming
  an older installer made it. A directory named `opencode-swarm` there that
  holds anything other than regular `*.md` files (for example a repository
  clone when the override is a projects folder) is reported as not being a
  prompts directory, and `uninstall --clean` refuses to delete it.
- When `OPENCODE_CONFIG_DIR` names a project's `.opencode` directory (any
  directory named `.opencode` other than `~/.opencode`, including through a
  link), the `opencode-swarm.json` there is that project's live config, so
  `install` does not warn about it and `uninstall --clean` leaves it in place.
  The `opencode-swarm/` prompts directory there is never read, so it is still
  reported and cleaned as a leftover.
- When `OPENCODE_CONFIG_DIR` is `~/.opencode`, the plugin still reads
  `~/.opencode/opencode-swarm.json` as a project config when OpenCode runs from
  your home directory; the warning says so, and `uninstall --clean` removes it.
- A leftover path that the live path already resolves to (for example a link
  you created as a workaround) is not reported.
- `uninstall --clean` refuses to delete a prompts directory that contains
  either config directory.
- `uninstall --clean` now deletes the XDG plugin config and prompts directory
  even when `OPENCODE_CONFIG_DIR` is set. Back them up first if you share that
  directory with another OpenCode setup that does not use the override.
- With `OPENCODE_CONFIG_DIR` set, `install` now also needs
  `$XDG_CONFIG_HOME/opencode` (or `~/.config/opencode`) to be writable, since
  the plugin config and prompts directory are written there.
