#!/usr/bin/env bash
set -eu
# A replace ref must not stand in for the reviewed objects.
export GIT_NO_REPLACE_OBJECTS=1
script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
root="$(git rev-parse --show-toplevel)"
# Diff drivers, submodule settings and an fsmonitor hook must not hide a change.
git -C "$root" -c core.fsmonitor=false diff --quiet --no-ext-diff --no-textconv --ignore-submodules=untracked HEAD -- || { echo 'rebind-identities: tracked changes must be committed' >&2; exit 1; }
exec node "$script_dir/rebind-identities.mjs" "$root" "$(git rev-parse HEAD)" "$(git rev-parse 'HEAD^{tree}')" "$@"
