#!/usr/bin/env bash
# scan-deferred.sh — Full-Resolution Contract clause 2 gate (issue-tracer).
#
# Fails (exit 1) if tracked diff additions or untracked non-ignored files hold
# deferred-work markers. Portable: resolves the default branch, scans committed
# and uncommitted work relative to the merge-base, and prints every hit so it can
# be eliminated or dispositioned.
#
# Usage:
#   scan-deferred.sh [base-ref]
# If base-ref is omitted, it is resolved from origin/HEAD, then origin/main,
# origin/master, main, master (first that exists wins).
set -eu
# Force the C locale for the same reason as trace-init.sh: POSIX bracket-range
# collation is locale-dependent, and grep -E pattern matching can be affected
# by locale too. This script has no bracket-range slug validation today, but
# C locale keeps its regex/grep behavior deterministic across CI runners.
export LC_ALL=C

base="${1:-}"

if [ -z "$base" ]; then
  if base_ref="$(git symbolic-ref --quiet refs/remotes/origin/HEAD 2>/dev/null)"; then
    base="origin/${base_ref#refs/remotes/origin/}"
  fi
fi

if [ -z "$base" ]; then
  for cand in origin/main origin/master main master; do
    if git rev-parse --verify --quiet "$cand" >/dev/null 2>&1; then
      base="$cand"
      break
    fi
  done
fi

if [ -z "$base" ]; then
  echo "scan-deferred: could not resolve a base branch; pass one explicitly:" >&2
  echo "  scan-deferred.sh <base-ref>" >&2
  exit 2
fi

# Compare the merge-base to the working tree, falling back to the base tip
# only when the histories do not have a merge-base.
if mb="$(git merge-base "$base" HEAD 2>/dev/null)"; then
  :
else
  mb="$base"
fi

# Validate $mb resolves to a real commit before diffing against it. Without
# this, an unresolvable base (a bad ref, or a dash-prefixed base arg git
# rejects as an invalid option) would otherwise be passed to the diff command
# and could be mistaken for a clean scan if that command failed.
if ! git rev-parse --verify --quiet "$mb^{commit}" >/dev/null 2>&1; then
  echo "scan-deferred: base ref '$mb' (resolved from '$base') does not resolve to a commit" >&2
  exit 2
fi

# Deferred-work markers on tracked added lines only, excluding unified-diff file
# headers ("+++ a/<path>", "+++ b/<path>", "+++ /dev/null"). Those lines also
# start with '+' like an added content line, so an unqualified `^\+` pattern
# false-positives on any added/renamed/modified file whose PATH contains a
# marker word (e.g. "+++ b/todo-list.ts").
#
# The exclusion is anchored to each file's "diff --git" boundary, not a bare
# content match and not merely "immediately follows a '---' line": a real
# "+++ ..." header can ONLY appear between a file's "diff --git a/X b/X"
# line and that same file's first "@@" hunk marker — content lines never
# appear there. A content-only match (`^\+\+\+ (a/|b/|/dev/null)`) would
# ALSO swallow a genuine ADDED line whose file content literally starts with
# "++ b/" etc. (git's own '+' prefix turns that into a "+++"-shaped line). A
# naive fix anchoring only on "the immediately preceding line starts with
# '--- '" is itself spoofable: a REMOVED line whose original content was
# "-- ..." renders as "--- ..." (git's '-' prefix + the original two
# dashes), and a following genuine added TODO shaped like "++ b/... TODO"
# would then be wrongly excluded as a "double-spoofed" header pair — even
# though both lines are ordinary hunk content, not a real header. Gating the
# whole state machine on "are we still between 'diff --git' and the first
# '@@' for this file" closes that gap: neither a "diff --git " boundary line
# nor an "@@" hunk marker can ever be produced by added/removed content
# (git never prefixes those with +/-/space), so this anchor is unspoofable
# from either direction.
# zmem #309: the four bare-word markers below now carry word boundaries on
# BOTH sides, so identifier-shaped content that merely CONTAINS the marker
# letter-run can no longer trip the scan. Verified false positive: the
# env-var name ZMEM_MODEL_AUTODOWNLOAD embeds the first marker's letters
# mid-word (between its AU- and -WNLOAD halves), so every added line
# setting that env var — CI env blocks, test fixtures — fired the scan and
# left trace-check phase 4 permanently red until each hit was
# hand-dispositioned. The first marker keeps an optional plural via s? so
# a leading list-header shape ("<marker>s:") still hits — a plain \b pair
# without the s? would silently drop it, because "s" is a word character
# and would eat the trailing boundary. A real marker always keeps a
# non-word character (or line end) on each side, so "# <marker>",
# "//<marker>:", and "<marker>:" all still hit. The long-form markers are
# left unbounded exactly as before: the trailing "!" or the identifier
# tail already discriminates them.
#
# The marker text is assembled from quoted halves on these assignments so the
# diff introducing this pattern cannot trip the very gate it tightens; the
# zmem #309 PR body spells the assembled regex in full.
bare_word_markers='TO''DOs?|FIX''ME|XX''X|HA''CK'
long_form_markers='NotImple''mented|raise NotImple''mentedError|unimple''mented!|to''do!'
marker_pattern='(\b('"$bare_word_markers"')\b|'"$long_form_markers"')'
tracked_pattern='^\+.*'"$marker_pattern"

scan_tmp="$(mktemp -d "${TMPDIR:-/tmp}/scan-deferred.XXXXXX")" || {
  echo "scan-deferred: could not create temporary scan directory" >&2
  exit 2
}
cleanup_scan_tmp() { rm -rf -- "$scan_tmp"; }
trap cleanup_scan_tmp EXIT

diff_err="$scan_tmp/diff.err"
if diff="$(git -c color.ui=false -c core.pager=cat diff --no-ext-diff --no-color "$mb" -- 2>"$diff_err")"; then
  :
else
  diff_status=$?
  echo "scan-deferred: git diff failed (base=$base)" >&2
  if [ -f "$diff_err" ]; then command cat "$diff_err" >&2; fi
  exit 2
fi
# Keep awk status separate from grep: failed awk can leave grep with an empty
# stream and status 1 (no match); pipefail still reports grep's rightmost status.
tracked_filtered="$scan_tmp/tracked-filtered.diff"
if ! printf '%s\n' "$diff" | awk '
  /^diff --git / { in_header = 1; preimage = 0; print; next }
  in_header && /^@@ / { in_header = 0 }
  in_header && /^--- / { preimage = 1; next }
  in_header && preimage && /^\+\+\+ (a\/|b\/|\/dev\/null)/ { preimage = 0; next }
  { preimage = 0; print }
' > "$tracked_filtered"; then
  echo "scan-deferred: could not filter tracked diff output" >&2
  exit 2
fi
if tracked_hits="$(grep -nIE "$tracked_pattern" "$tracked_filtered")"; then
  hits="$tracked_hits"
else
  grep_status=$?
  if [ "$grep_status" -gt 1 ]; then
    echo "scan-deferred: could not read tracked diff output" >&2
    exit 2
  fi
  hits=""
fi

ls_err="$scan_tmp/ls-files.err"
untracked_list="$scan_tmp/untracked-files.list"
if git ls-files --others --exclude-standard -z >"$untracked_list" 2>"$ls_err"; then
  :
else
  echo "scan-deferred: git ls-files failed" >&2
  if [ -f "$ls_err" ]; then command cat "$ls_err" >&2; fi
  exit 2
fi
while IFS= read -r -d '' file; do
  if [ -L "$file" ] || [ ! -f "$file" ]; then
    echo "scan-deferred: untracked entry is not a regular file: $file" >&2
    exit 2
  fi
  # Read untracked files as text so NUL bytes cannot make grep ignore markers.
  # Use -a rather than -I, which treats binary-containing input as non-matching.
  if file_hits="$(grep -naEH "$marker_pattern" -- "$file" 2>/dev/null)"; then
    hits="${hits}${hits:+$'\n'}${file_hits}"
  else
    grep_status=$?
    if [ "$grep_status" -gt 1 ]; then
      echo "scan-deferred: could not read untracked file: $file" >&2
      exit 2
    fi
  fi
done < "$untracked_list"

if [ -n "$hits" ]; then
  echo "scan-deferred: deferred-work markers found on added lines (base=$base):" >&2
  printf '%s\n' "$hits" >&2
  echo "" >&2
  echo "Eliminate each hit, or disposition it FALSE_POSITIVE in writing when it is" >&2
  echo "non-production content (fixtures, docs quoting, test data). Production hits" >&2
  echo "are always eliminate-or-waiver." >&2
  exit 1
fi

echo "scan-deferred: clean (base=$base) — no deferred-work markers on added lines."
exit 0
