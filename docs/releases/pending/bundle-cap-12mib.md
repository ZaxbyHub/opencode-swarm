# Main bundle size cap raised to 12 MiB

## What

- **Larger size limit.** The packaging smoke test caps `dist/index.js` at `MAIN_BUNDLE_MAX_BYTES`. That cap is now 12 MiB, up from 11 MiB. Builds that merged main with pending pull requests had exceeded the old limit by about 1.6 KB, even though each pull request's own CI passed.
- **Skill guidance updated.** The `bundle-safety` skill's guidance now names the live packaging cap. It no longer quotes the stale 8.0 MiB figure.

## Notes

- **Raising the cap is the standing policy.** Issue #1582 is closed: identifier-preserving minification shipped in PR #1626, and full identifier mangling was rejected.
- **No runtime behavior changes.**
