#!/usr/bin/env bash
# scan-deferred.sh — Full-Resolution Contract clause 2 gate (issue-tracer).
#
# Exits 1 if tracked diff additions or untracked non-ignored files hold
# deferred-work markers: committed and uncommitted work since the merge-base,
# binary additions read as text. Prints every hit to eliminate or disposition.
# A failed stage exits 2.
#
# Not detected: compressed or encoded content. In UTF-16 or UTF-32, a bare-word
# marker is also missed when the nearest non-NUL byte of an adjacent character,
# without a separator, is an ASCII letter, digit or underscore; a UTF-16LE or
# UTF-32 one also directly after a NUL-terminated ASCII string.
#
# Usage:
#   scan-deferred.sh [base-ref]
# If base-ref is omitted, it is resolved from origin/HEAD, then origin/main,
# origin/master, main, master (first that exists wins).
set -eu
# Force the C locale (as trace-init.sh): bracket-range collation and grep -E
# matching are locale-dependent, so this keeps results the same on CI runners.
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

# An unresolvable base (bad ref, or a dash-prefixed arg git reads as an option)
# must not reach diff, where a failure could be mistaken for a clean scan.
if ! git rev-parse --verify --quiet "$mb^{commit}" >/dev/null 2>&1; then
  echo "scan-deferred: base ref '$mb' (resolved from '$base') does not resolve to a commit" >&2
  exit 2
fi

# Scan tracked added lines only, minus diff file headers: "+++ b/<path>" also
# starts with '+', so a path holding a marker word would hit. A header can ONLY
# sit between "diff --git" and that file's first "@@", and content never yields
# either line (it is prefixed +/-/space), so anchor on that span. A content-only
# match, or "follows a '--- ' line", is spoofable by added "++ b/..." text or a
# removed "-- ..." line.
# zmem #309: the four bare-word markers need word boundaries on BOTH sides, or
# names like ZMEM_MODEL_AUTODOWNLOAD hit. Keep s? on the first one so its plural
# ("<marker>s:") still hits. Long-form markers stay unbounded: the "!" or the
# identifier tail already discriminates.
# Markers are built from quoted halves so this script's diff cannot trip the gate.
bare_word_markers='TO''DOs?|FIX''ME|XX''X|HA''CK'
long_form_markers='NotImple''mented|raise NotImple''mentedError|unimple''mented!|to''do!'
marker_pattern='(\b('"$bare_word_markers"')\b|'"$long_form_markers"')'
tracked_pattern='^\+.*'"$marker_pattern"

# ls-files --others lists only the current directory, and diff.relative narrows
# the diff to it, so scan from the top of the work tree.
top="$(git rev-parse --show-toplevel)" || {
  echo "scan-deferred: could not find the top of the work tree" >&2
  exit 2
}
cd -- "$top" || {
  echo "scan-deferred: could not enter the top of the work tree: $top" >&2
  exit 2
}

scan_tmp="$(mktemp -d "${TMPDIR:-/tmp}/scan-deferred.XXXXXX")" || {
  echo "scan-deferred: could not create temporary scan directory" >&2
  exit 2
}
cleanup_scan_tmp() { rm -rf -- "$scan_tmp"; }
trap cleanup_scan_tmp EXIT

scan_fail() {
  echo "scan-deferred: ${1//[[:cntrl:]]/?}" >&2
  exit 2
}

# TMPDIR may be in the tree.
printf '*\n' > "$scan_tmp/.gitignore" || scan_fail "could not write in $scan_tmp"

# Drop unified-diff file headers: <input> <output>.
filter_headers() {
  awk '
    /^diff --git / { in_header = 1; preimage = 0; print; next }
    in_header && /^@@ / { in_header = 0 }
    in_header && /^--- / { preimage = 1; next }
    in_header && preimage && /^\+\+\+ (a\/|b\/|\/dev\/null)/ { preimage = 0; next }
    { preimage = 0; print }
  ' < "$1" > "$2" || scan_fail "could not filter tracked diff output"
}

# grep exit 1 is "no match"; above 1 is a failure: <what> <grep args...>.
search() {
  what="$1"
  shift
  if grep -naE "$@"; then
    :
  else
    grep_status=$?
    if [ "$grep_status" -gt 1 ]; then scan_fail "could not read $what"; fi
  fi
}

hits=""
add_hits() {
  if [ -n "$1" ]; then hits="${hits}${hits:+$'\n'}$1"; fi
}

# The one translate-and-search path: <tracked|untracked> <file>, appending to
# $hits. Never call it in $(...): scan_fail must end the script. Each stage writes a
# file so its status is checked. Only tr sees NUL: awk, sed, $(...) get copies.
scan_text() {
  kind="$1"
  src="$2"
  if [ "$kind" = tracked ]; then
    label="tracked diff output"
  else
    label="untracked file: $src"
  fi

  tr -dc '\000' < "$src" > "$scan_tmp/nuls" || scan_fail "could not read $label"

  # Without a NUL byte all three views below equal the file itself.
  if [ ! -s "$scan_tmp/nuls" ]; then
    if [ "$kind" = tracked ]; then
      filter_headers "$src" "$scan_tmp/filtered"
      search "$label" "$tracked_pattern" < "$scan_tmp/filtered" > "$scan_tmp/hits" || scan_fail "could not search $label"
    else
      search "$label" -H "$marker_pattern" -- "$src" > "$scan_tmp/hits" || scan_fail "could not search $label"
    fi
    if [ -s "$scan_tmp/hits" ]; then
      found="$(command cat "$scan_tmp/hits")" || scan_fail "could not read $label"
      add_hits "$found"
    fi
    return 0
  fi

  # NUL becomes \001, and an original \001 becomes \002, so the two stay apart.
  # Neither is a word character.
  tr '\000\001' '\001\002' < "$src" > "$scan_tmp/coded" || scan_fail "could not translate $label"
  coded="$scan_tmp/coded"
  pattern="$marker_pattern"
  prefix="$src:"
  if [ "$kind" = tracked ]; then
    filter_headers "$coded" "$scan_tmp/filtered"
    coded="$scan_tmp/filtered"
    pattern="$tracked_pattern"
    prefix=""
  fi

  # View 1: NUL to space. View 2: NUL deleted (UTF-16, UTF-32). View 3: a run of
  # NULs to one space, then single NULs deleted (a UTF-16 string that follows a
  # NUL-terminated one).
  tr '\001' ' ' < "$coded" > "$scan_tmp/view.1" || scan_fail "could not translate $label"
  tr -d '\001' < "$coded" > "$scan_tmp/view.2" || scan_fail "could not translate $label"
  sed "s/$soh$soh$soh*/ /g" < "$coded" > "$scan_tmp/view.runs" || scan_fail "could not translate $label"
  tr -d '\001' < "$scan_tmp/view.runs" > "$scan_tmp/view.3" || scan_fail "could not translate $label"

  for view in 1 2 3; do
    search "$label" "$pattern" < "$scan_tmp/view.$view" > "$scan_tmp/hits.$view" || scan_fail "could not search $label"
  done
  # The views keep every newline, so a line number names the same line in each.
  found="$(PREFIX="$prefix" awk '
    { number = $0; sub(/:.*/, "", number) }
    !seen[number]++ { print ENVIRON["PREFIX"] $0 }
  ' "$scan_tmp/hits.1" "$scan_tmp/hits.2" "$scan_tmp/hits.3")" || scan_fail "could not merge hits for $label"
  add_hits "$found"
}

# Never search "joined": it merges lines.
group=()
scan_group() {
  [ "${#group[@]}" -gt 0 ] || return 0
  command cat -- ${group[@]+"${group[@]}"} > "$scan_tmp/joined" &&
    tr -dc '\000' < "$scan_tmp/joined" > "$scan_tmp/nuls" || scan_fail "could not read untracked files"
  if [ -s "$scan_tmp/nuls" ]; then
    for member in ${group[@]+"${group[@]}"}; do scan_text untracked "$member"; done
  else
    search "untracked files" -H "$marker_pattern" -- ${group[@]+"${group[@]}"} > "$scan_tmp/hits" &&
      found="$(command cat "$scan_tmp/hits")" || scan_fail "could not search untracked files"
    add_hits "$found"
  fi
  group=()
}

# Mask and cut the print only.
print_hits() {
  [ -n "$hits" ] || return 0
  echo "scan-deferred: deferred-work markers found on added lines (base=$base):" >&2
  printf '%s\n' "$hits" > "$scan_tmp/report" && awk '
    { sub(/\r$/, ""); keep = 300 }
    match($0, /^[^:]*:[0-9]+:/) && RLENGTH > keep { keep = RLENGTH }
    length($0) > keep { $0 = substr($0, 1, keep) " [cut]" }
    1
  ' < "$scan_tmp/report" > "$scan_tmp/shown" &&
    tr '\001-\010\013-\037\177' '[?*]' < "$scan_tmp/shown" >&2 || scan_fail "could not print hits"
}

soh="$(printf '\001')" || scan_fail "could not build the NUL stand-in byte"

# --text and --no-textconv keep files that git treats as binary in the diff as
# their own bytes.
diff_err="$scan_tmp/diff.err"
tracked_diff="$scan_tmp/tracked.diff"
if git -c color.ui=false -c core.pager=cat diff --text --no-textconv --no-ext-diff --no-color "$mb" -- >"$tracked_diff" 2>"$diff_err"; then
  :
else
  echo "scan-deferred: git diff failed (base=$base)" >&2
  if [ -f "$diff_err" ]; then command cat "$diff_err" >&2; fi
  exit 2
fi
scan_text tracked "$tracked_diff"

ls_err="$scan_tmp/ls-files.err"
untracked_list="$scan_tmp/untracked-files.list"
if git ls-files --others --exclude-standard -z -- . ':(exclude).agents/issue-traces/' >"$untracked_list" 2>"$ls_err"; then
  :
else
  echo "scan-deferred: git ls-files failed" >&2
  if [ -f "$ls_err" ]; then command cat "$ls_err" >&2; fi
  exit 2
fi
while IFS= read -r -d '' file; do
  # "-" means stdin to grep and cat.
  [ "$file" != - ] || file=./-
  if [ -L "$file" ]; then
    # Git stores the link text; never follow it.
    readlink "./$file" > "$scan_tmp/link" || scan_fail "could not read link: $file"
    found="$(search "$file" "$marker_pattern" < "$scan_tmp/link")" || exit 2
    add_hits "${found:+$file:$found}"
  elif [ -f "$file" ]; then
    group+=("$file")
    if [ "${#group[@]}" -ge 100 ]; then scan_group; fi
  else
    scan_group
    print_hits
    scan_fail "untracked entry is not a regular file: $file (ignore or remove it)"
  fi
done < "$untracked_list"
scan_group

if [ -n "$hits" ]; then
  print_hits
  echo "" >&2
  echo "Eliminate each hit, or disposition it FALSE_POSITIVE in writing when it is" >&2
  echo "non-production content (fixtures, docs quoting, test data). Production hits" >&2
  echo "are always eliminate-or-waiver." >&2
  exit 1
fi

echo "scan-deferred: clean (base=$base) — no deferred-work markers on added lines."
exit 0
