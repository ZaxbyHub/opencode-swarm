---
---

# Bump googleapis/release-please-action to 5.0.3

## What

- Bumps the `googleapis/release-please-action` GitHub Action from 5.0.0 to 5.0.3 in `.github/workflows/release-and-publish.yml` (dependabot bump, re-pinned from 5.0.2).

## Why

- v5.0.3 is the first release that ships the rebuilt `dist/index.js` (release-please 17.12.0). The intermediate v5.0.2 tag changed only `.github/*`, `CHANGELOG.md`, `package.json` and `package-lock.json` with no `dist/index.js`, so it still ran the v5.0.1 bundle. Pinning v5.0.3 delivers the upgrade this bump advertises.