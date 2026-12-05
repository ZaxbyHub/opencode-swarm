# Uninstall cleans linked config artifacts

Fixed opencode-swarm uninstall --clean leaving a dangling link when live and legacy configuration paths point to the same plugin artifact. Links to unrelated locations remain protected.
