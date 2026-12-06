# Bound path checks on macOS automount roots

## What changed

Path validation and uninstall cleanup resolve macOS and Linux path components without calling synchronous `realpath` on automount roots. Cleanup also checks the physical identity of home-directory ancestors when macOS path spelling differs.

## Why

On affected Macs, Bun could block indefinitely while resolving the `/home` automount root. The plugin now settles these checks while preserving symlink containment and cleanup refusal for protected directories.
