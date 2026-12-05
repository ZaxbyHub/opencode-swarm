# Uninstall cleans linked config artifacts

`opencode-swarm uninstall --clean` now removes the link and its target when the live and legacy paths point to the same plugin config file or prompts directory. Links to unrelated locations are still protected. The command only pairs links whose target still exists, so an already-dangling link from an earlier uninstall remains in place.
