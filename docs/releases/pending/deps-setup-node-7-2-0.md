# CI: bump actions/setup-node to v7.2.0

## What

The CI and release workflows now pin `actions/setup-node` to v7.2.0
(`8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce`), up from v7.1.0. The recorded
local validation hash for `.github/workflows/ci.yml` in
`docs/ci/required-check-evidence.json` is refreshed to match.

## Why

Dependabot update. Upstream v7.2.0 avoids GitHub API rate limits when it
fetches the Node manifest and excludes prereleases when it resolves the
`latest`/`current`/`node` aliases.

## User impact

None for plugin users; this affects CI and release builds only.
