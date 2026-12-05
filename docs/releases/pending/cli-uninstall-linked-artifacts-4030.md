# Uninstall cleans linked config artifacts

`opencode-swarm uninstall --clean` now removes the link and its target when the live and legacy paths point to the same plugin config file or prompts directory. When the live and legacy prompts paths are linked, the target directory must be empty or contain only regular `.md` files. If it contains other entries, cleanup keeps both paths. Links to unrelated locations are still protected. The command only pairs links whose target still exists, so an already-dangling link from an earlier uninstall remains in place.
