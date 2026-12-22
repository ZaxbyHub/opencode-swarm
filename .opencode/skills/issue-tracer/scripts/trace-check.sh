#!/usr/bin/env bash
# trace-check.sh - read-only validation for issue-tracer v3 evidence.
set -eu
export LC_ALL=C

to_shell_path() {
  case "$(uname -s 2>/dev/null || true)" in
    MINGW* | MSYS* | CYGWIN*)
      if command -v cygpath >/dev/null 2>&1; then cygpath -u "$1"; return; fi
      ;;
  esac
  printf '%s\n' "$1"
}

root="$(git rev-parse --show-toplevel 2>/dev/null)" || { echo "trace-check: not inside a git work tree" >&2; exit 2; }
root="$(to_shell_path "$root")"
root_real="$(cd "$root" && pwd -P)"
issue_traces_base="$root_real/.agents/issue-traces"
script_dir="$(cd "$(dirname "$0")" && pwd -P)"
. "$script_dir/github-api.sh"
failed=0
legacy=0
trace_root_real=""

usage() { echo "usage: trace-check.sh {tree-id|handshake|phase <phase> --slug <slug> [--trace-dir <dir>]|ladder --slug <slug> [--reply <path>] [--trace-dir <dir>]|merge --slug <slug>|rebind --gate <gate> --reason <text> --slug <slug>}" >&2; exit 2; }
valid_slug() { case "$1" in ''|*[!a-z0-9-]*) return 1;; *) return 0;; esac; }
trim() { printf '%s' "$1" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//'; }
has_bad_control() {
  # Shell variables can carry newlines, but grep treats them as record
  # separators; reject those explicitly before scanning the remaining bytes.
  case "$1" in *$'\t'*|*$'\n'*|*$'\r'*) return 0;; esac
  local matches
  # grep -c drains stdin. A terminal grep -q can make printf receive SIGPIPE
  # under inherited pipefail, turning a real control byte into a false miss.
  matches="$(LC_ALL=C printf '%s' "$1" | LC_ALL=C grep -c '[[:cntrl:]]' || true)"
  [ "${matches:-0}" -gt 0 ]
}

# Markdown trace artifacts are commonly authored on Windows.  Keep every
# line-oriented parser below independent of the file's record separator while
# preserving embedded control bytes for the explicit validation paths.
normalize_terminal_cr() { sed 's/\r$//' "$1"; }

# Validate the caller-selected trace directory before opening state.md.  The
# lexical prefix check rejects absolute escapes and dot components before any
# canonicalization (which would otherwise turn an escaped path back into an
# apparently safe one).  The deepest existing ancestor and each existing
# component are then checked for symlinks/junctions so a path that looks inside
# the root cannot redirect reads outside it.
validate_trace_dir() {
  local candidate="$1" check parent resolved canonical_candidate
  has_bad_control "$candidate" && { echo "trace-check: --trace-dir cannot contain control bytes" >&2; exit 2; }
  candidate="$(to_shell_path "$candidate")"
  has_bad_control "$candidate" && { echo "trace-check: --trace-dir cannot contain control bytes" >&2; exit 2; }
  case "$candidate/" in
    */../*|*/./*|*\\*) echo "trace-check: --trace-dir cannot contain . or .. components or backslashes" >&2; exit 2;;
  esac
  # Inspect the caller's spelling before the alias fallback canonicalizes it.
  # Otherwise a symlink/junction that resolves back inside the trace root would
  # disappear from the later component walk and be accepted as a safe path.
  check="$candidate"
  while :; do
    if [ -L "$check" ]; then
      echo "trace-check: refusing symlinked trace component: $check" >&2
      exit 2
    fi
    [ "$check" = "/" ] && break
    parent="$(dirname "$check")"
    [ "$parent" != "$check" ] || break
    check="$parent"
  done
  case "$candidate/" in
    "$root_real/.agents/issue-traces/"*) ;;
    *)
      # Windows may preserve an 8.3 alias (for example RUNNER~1) in the
      # caller's absolute path while Git resolves the repository through its
      # long spelling. Resolve an existing explicit directory before rejecting
      # it, while retaining the lexical traversal/backslash rejection above.
      canonical_candidate="$(cd "$candidate" 2>/dev/null && pwd -P)" || {
        echo "trace-check: --trace-dir must be inside .agents/issue-traces" >&2
        exit 2
      }
      case "$canonical_candidate/" in
        "$root_real/.agents/issue-traces/"*) candidate="$canonical_candidate" ;;
        *) echo "trace-check: --trace-dir must be inside .agents/issue-traces" >&2; exit 2;;
      esac
      ;;
  esac

  check="$candidate"
  while [ -L "$check" ]; do
    echo "trace-check: refusing symlinked trace path: $candidate" >&2
    exit 2
  done
  while [ ! -e "$check" ]; do
    parent="$(dirname "$check")"
    [ "$parent" != "$check" ] || break
    check="$parent"
    [ -L "$check" ] || continue
    echo "trace-check: refusing symlinked trace ancestor: $check" >&2
    exit 2
  done
  [ -e "$check" ] || { echo "trace-check: could not resolve trace path: $candidate" >&2; exit 2; }
  resolved="$(cd "$check" 2>/dev/null && pwd -P)" || { echo "trace-check: could not resolve trace path: $candidate" >&2; exit 2; }
  case "$resolved/" in
    "$root_real/"*) ;;
    *) echo "trace-check: --trace-dir resolves outside the project root" >&2; exit 2;;
  esac

  check="$candidate"
  while [ "$check" != "$root_real" ] && [ "$check" != "/" ]; do
    if [ -L "$check" ]; then
      echo "trace-check: refusing symlinked trace component: $check" >&2
      exit 2
    fi
    check="$(dirname "$check")"
  done
  [ "$check" = "$root_real" ] || { echo "trace-check: --trace-dir is not rooted at the project" >&2; exit 2; }
}

# Validate a path below the already-canonical trace root immediately before it
# is read.  `[ -f ]` follows symlinks, so it cannot be used as the first check:
# a leaf or an intermediate directory could redirect an otherwise in-root
# artifact to an arbitrary outside file.  The ancestor walk catches both POSIX
# symlinks and Windows junctions as reported by MSYS `test -L`; the canonical
# parent check is defense in depth for filesystem races and unusual link forms.
trace_path_safe() {
  local path="$1" kind="${2:-file}" ancestor parent resolved
  [ -n "$trace_root_real" ] || { echo "trace-check: trace root is not initialized" >&2; exit 2; }
  case "$path/" in
    "$trace_root_real/"*) ;;
    *) echo "trace-check: refusing path outside canonical trace root: $path" >&2; exit 2;;
  esac
  case "$path/" in
    */../*|*/./*|*\\*) echo "trace-check: refusing ambiguous trace path: $path" >&2; exit 2;;
  esac
  ancestor="$path"
  while [ "$ancestor" != "$trace_root_real" ] && [ "$ancestor" != "/" ]; do
    if [ -L "$ancestor" ]; then
      echo "trace-check: refusing symlinked trace component: $ancestor" >&2
      exit 2
    fi
    ancestor="$(dirname "$ancestor")"
  done
  [ "$ancestor" = "$trace_root_real" ] || { echo "trace-check: trace path is not rooted at the canonical trace directory: $path" >&2; exit 2; }
  [ "$path" = "$trace_root_real" ] && { [ "$kind" = dir ] && [ -d "$path" ]; return $?; }
  parent="$(dirname "$path")"
  [ -d "$parent" ] || return 1
  resolved="$(cd "$parent" 2>/dev/null && pwd -P)" || { echo "trace-check: could not resolve trace artifact parent: $path" >&2; exit 2; }
  case "$resolved/" in
    "$trace_root_real/"*) ;;
    *) echo "trace-check: trace artifact parent resolves outside canonical trace root: $path" >&2; exit 2;;
  esac
  case "$kind" in
    file) [ -f "$path" ] && [ -r "$path" ] || return 1;;
    dir) [ -d "$path" ] || return 1;;
    *) echo "trace-check: internal invalid trace path kind: $kind" >&2; exit 2;;
  esac
}

tree_id() {
  # Trace artifacts under .agents/issue-traces/ must never affect this
  # identity. trace-init.sh writes that directory to info/exclude, but that
  # entry is an unenforced convention, so after staging the working tree
  # (tracked + untracked-not-ignored, exactly like `git add -A .`) the trace
  # directory is removed from the temporary index explicitly. Never use
  # `add -f` here: it would stage gitignored content (node_modules, build
  # output), making the identity machine-specific and writing ignored blobs
  # into the real object store.
  local index
  index="$(mktemp "${TMPDIR:-/tmp}/issue-tracer-index.XXXXXX")"
  rm -f "$index"
  if ! GIT_INDEX_FILE="$index" git -C "$root" read-tree HEAD \
    || ! GIT_INDEX_FILE="$index" git -C "$root" add -A -- . \
    || ! GIT_INDEX_FILE="$index" git -C "$root" rm -r --cached --ignore-unmatch -q -- .agents/issue-traces \
    || ! GIT_INDEX_FILE="$index" git -C "$root" write-tree; then
    rm -f "$index"
    return 1
  fi
  rm -f "$index"
}

handshake() {
  local version= candidate value shim verdict skill_root worst="MATCH"
  for skill_root in .opencode .agents; do
    version="$(awk '{ sub(/\r$/, "", $0) } /^metadata:/{in_metadata=1; next} in_metadata && /^  version:/{sub(/^  version:[[:space:]]*/, ""); print; exit}' "$root/$skill_root/skills/issue-tracer/SKILL.md" 2>/dev/null || true)"
    if [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then break; fi
    version=
  done
  [ -n "$version" ] || version="unknown"
  for candidate in "${HOME:-}/.claude/skills/issue-tracer/SKILL.md" "${HOME:-}/.codex/skills/issue-tracer/SKILL.md" "${HOME:-}/.agents/skills/issue-tracer/SKILL.md" "${HOME:-}/.zcode/skills/issue-tracer/SKILL.md"; do
    if [ ! -f "$candidate" ]; then
      verdict="ABSENT"
    else
      value="$(normalize_terminal_cr "$candidate" 2>/dev/null | grep -m1 '^  version:' | sed 's/^  version:[[:space:]]*//' || true)"
      shim="$(normalize_terminal_cr "$candidate" 2>/dev/null | grep -m1 '^shim:' | sed 's/^shim:[[:space:]]*//' || true)"
      if [ "$value" = "$version" ] && [ "$shim" = "true" ]; then verdict="SHIM"
      elif [ "$value" = "$version" ]; then verdict="MATCH"
      else verdict="STALE:$candidate"; fi
    fi
    echo "handshake: $verdict $candidate"
    case "$verdict" in
      STALE:*) worst="$verdict" ;;
      ABSENT) case "$worst" in STALE:*) ;; *) worst="ABSENT";; esac ;;
      SHIM) if [ "$worst" = "MATCH" ]; then worst="SHIM"; fi ;;
    esac
  done
  echo "handshake-summary: $worst"
}

rule_ok() { echo "OK $1"; }
rule_bad() {
  if [ "$legacy" -eq 1 ]; then echo "WARN $1: $2"; else echo "FAIL $1: $2"; failed=1; fi
}
# Protocol 3.2.0 rules (plan-frozen, plan-round-after-approval,
# amendment-cycles, pr-owner-grants, new-surface-revert-probe, and the
# round-history rules) FAIL only on a protocol 3.2.0 trace. On 3.1.0, 3.0.0
# and legacy traces a violation prints WARN and a pass prints nothing, so the
# status lines of an older trace do not change. protocol_320 is set once the
# state.md protocol line has been validated.
protocol_320=0
new_rule_ok() { if [ "$protocol_320" -eq 1 ]; then rule_ok "$1"; fi; }
enforce_new_rule() {
  if [ "$protocol_320" -eq 1 ]; then rule_bad "$1" "$2"; else echo "WARN $1: $2"; fi
}
state_key_count() { state_lines | grep -c "^$1:" || true; }
# sha256 of the file's raw bytes (no line-ending normalization). A tool that
# rejects -b is retried without it, and shasum is tried when sha256sum fails.
file_sha256() {
  local out="" f="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    out="$(sha256sum -b "$f" 2>/dev/null)" || out="$(sha256sum "$f" 2>/dev/null)" || out=""
  fi
  if [ -z "$out" ] && command -v shasum >/dev/null 2>&1; then
    out="$(shasum -a 256 -b "$f" 2>/dev/null)" || out="$(shasum -a 256 "$f" 2>/dev/null)" || out=""
  fi
  [ -n "$out" ] || return 1
  # GNU coreutils prefixes the line with a backslash when the name holds one.
  out="${out#\\}"
  out="${out%% *}"
  [[ $out =~ ^[0-9a-f]{64}$ ]] || return 1
  printf '%s\n' "$out"
}
state_lines() {
  trace_path_safe "$state" file || return 0
  normalize_terminal_cr "$state"
}
state_value() {
  trace_path_safe "$state" file || return 0
  state_lines | awk -F ': ' -v key="$1" '$1 == key { print substr($0, length(key) + 3); exit }' 2>/dev/null || true
}
is_hex() { case "$1" in [0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]) return 0;; *) return 1;; esac; }

check_headings() {
  local file="$1"; shift
  if ! trace_path_safe "$file" file; then rule_bad "artifact-$(basename "$file")" "missing"; return; fi
  local heading count
  for heading in "$@"; do
    count="$(awk -v want="$heading" '{ sub(/\r$/, "", $0); if ($0 == want) n++ } END { print n + 0 }' "$file" 2>/dev/null)"
    if [ "$count" -eq 1 ]; then rule_ok "heading-${heading#\#\# }"
    elif [ "$count" -gt 1 ]; then rule_bad "duplicate-heading-${heading#\#\# }" "in $(basename "$file")"
    else rule_bad "heading-${heading#\#\# }" "missing in $(basename "$file")"; fi
  done
  # Any duplicated level-two heading is invalid even when it is not required.
  while IFS= read -r heading; do rule_bad "duplicate-heading-${heading#\#\# }" "in $(basename "$file")"; done < <(awk '{ sub(/\r$/, "", $0); if ($0 ~ /^## /) print }' "$file" 2>/dev/null | sort | uniq -d)
}

# Parse the `## Gates` table row-by-row (split on '|', trim each cell) and
# return success (0) iff a row exists whose gate/verdict/commit/treeid all
# match. An empty commit/treeid argument means "don't filter on that column".
# An unanchored substring match here previously let a DISAPPROVED row satisfy
# an APPROVE gate, since "APPROVE|RECORDED" as a regex also matches
# "DISAPPROVED"; matching is done cell-by-cell after trimming instead.
gate_row_exists() {
  local gate="$1" verdict_want="$2" commit="$3" treeid="$4" line g v c t
  trace_path_safe "$state" file || return 1
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in '|'*) ;; *) continue;; esac
    IFS='|' read -r _ g v c t _ <<EOF
$line
EOF
    g="$(trim "$g")"; v="$(trim "$v")"; c="$(trim "$c")"; t="$(trim "$t")"
    [ "$g" = "$gate" ] || continue
    [ "$v" = "$verdict_want" ] || continue
    [ -z "$commit" ] || [ "$c" = "$commit" ] || continue
    [ -z "$treeid" ] || [ "$t" = "$treeid" ] || continue
    return 0
  done < <(state_lines)
  return 1
}

state_gate() {
  local gate="$1" verdict_want="$2" commit="$3" treeid="$4"
  gate_row_exists "$gate" "$verdict_want" "$commit" "$treeid" && rule_ok "gate-$gate" || rule_bad "gate-$gate" "missing approved bound row"
}

# Extract the section starting at a `## <heading>` line up to (but not
# including) the next `## ` heading or EOF, then require EXACTLY one verdict
# line in the section, and that line must be `APPROVE` or `Verdict: APPROVE`.
# Blank lines and template-guidance lines (starting with `[`) are ignored.
# Any additional verdict line - bare or `Verdict: X` - for NEEDS_REVISION,
# BLOCKED, DISAPPROVED, or REJECTED fails the section even if an APPROVE line
# is also present, so a stray leftover verdict cannot be shadowed by a later
# APPROVE.
artifact_verdict_approved() {
  local file="$1"
  trace_path_safe "$file" file || return 1
  awk '
    { sub(/\r$/, "", $0) }
    /^## Verdict$/ { infield = 1; next }
    /^## / { infield = 0 }
    infield {
      line = $0
      sub(/^[[:space:]]+/, "", line); sub(/[[:space:]]+$/, "", line)
      if (line == "") next
      if (line ~ /^\[.*\]$/) next
      verdict = line
      if (line ~ /^Verdict: /) { sub(/^Verdict: /, "", verdict) }
      else if (line !~ /^[A-Z_-]+$/) { next }
      if (verdict == "APPROVE" || verdict == "NEEDS_REVISION" || verdict == "BLOCKED" || verdict == "DISAPPROVED" || verdict == "REJECTED") {
        count++
        if (verdict == "APPROVE") { approve_count++ } else { other_count++ }
      } else {
        unknown_count++
      }
    }
    END { exit !(count == 1 && approve_count == 1 && other_count == 0 && unknown_count == 0) }
  ' "$file" 2>/dev/null
}

# Extract the `## Reviewed SHA / diff hash` section from an artifact and
# require exactly one line matching `reviewed-commit: <40hex>` and exactly
# one matching `tree-id: <40hex>`. Sets ARTIFACT_COMMIT / ARTIFACT_TREE
# (empty unless exactly one matching line was found) and
# ARTIFACT_COMMIT_COUNT / ARTIFACT_TREE_COUNT (the actual match counts, so
# callers can distinguish "0 matches" from "duplicate matches").
artifact_identity() {
  local file="$1" section
  trace_path_safe "$file" file || return 1
  section="$(awk '
    function fence_line(line,    start, rest, ch, n) {
      start = match(line, /[^[:space:]]/)
      if (!start) return 0
      rest = substr(line, start)
      ch = substr(rest, 1, 1)
      if (ch != "`" && ch != "~") return 0
      n = 0
      while (substr(rest, n + 1, 1) == ch) n++
      if (n < 3) return 0
      FENCE_CHAR = ch; FENCE_SIZE = n
      return 1
    }
    function closes_fence(line,    start, rest, n, tail) {
      start = match(line, /[^[:space:]]/)
      if (!start) return 0
      rest = substr(line, start); n = 0
      while (substr(rest, n + 1, 1) == FENCE_CHAR) n++
      if (n < FENCE_SIZE) return 0
      tail = substr(rest, n + 1)
      return tail ~ /^[[:space:]]*$/
    }
    { sub(/\r$/, "", $0) }
    {
      if (fenced) {
        if (closes_fence($0)) fenced = 0
        next
      }
      if (fence_line($0)) { fenced = 1; next }
      if ($0 == "## Reviewed SHA / diff hash") { infield = 1; next }
      if ($0 ~ /^## /) { infield = 0 }
      if (infield) print
    }
  ' "$file" 2>/dev/null || true)"
  local commit_matches tree_matches
  # Count every prefixed line (well-formed or not) so a malformed duplicate
  # such as "reviewed-commit: stale" cannot hide behind one valid line; the
  # sole surviving line must then be well-formed to yield a value.
  commit_matches="$(printf '%s\n' "$section" | grep -E '^reviewed-commit:' || true)"
  tree_matches="$(printf '%s\n' "$section" | grep -E '^tree-id:' || true)"
  ARTIFACT_COMMIT_COUNT="$(printf '%s\n' "$commit_matches" | grep -c . || true)"
  ARTIFACT_TREE_COUNT="$(printf '%s\n' "$tree_matches" | grep -c . || true)"
  ARTIFACT_COMMIT=""
  ARTIFACT_TREE=""
  if [ "$ARTIFACT_COMMIT_COUNT" -eq 1 ] && printf '%s\n' "$commit_matches" | grep -Eq '^reviewed-commit: [0-9a-f]{40}$'; then
    ARTIFACT_COMMIT="$(printf '%s\n' "$commit_matches" | sed 's/^reviewed-commit: //')"
  fi
  if [ "$ARTIFACT_TREE_COUNT" -eq 1 ] && printf '%s\n' "$tree_matches" | grep -Eq '^tree-id: [0-9a-f]{40}$'; then
    ARTIFACT_TREE="$(printf '%s\n' "$tree_matches" | sed 's/^tree-id: //')"
  fi
}

# Gate agent types for the three dispatch-checked gates. The optional state.md
# line `gate-types: plan-critic=<type> implementation-review=<type>
# final-critic=<type>` (one line, all three keys exactly once, any order, single
# spaces, each <type> a dispatch-record type token) names the host's types.
# Without the line the ZCode defaults apply. A deny-listed type is never a gate
# type: it is rejected in gate-types and in a dispatch record, disclosed or not.
GATE_TYPE_DENY_LIST='general general-purpose explore Explore'
gate_type_denied() {
  case " $GATE_TYPE_DENY_LIST " in *" $1 "*) return 0;; *) return 1;; esac
}
GATE_TYPES_SHAPE='^[a-z-]+=[A-Za-z0-9_.:-]+( [a-z-]+=[A-Za-z0-9_.:-]+)*$'
gate_types_read() {
  GATE_TYPES_STATE=absent; GATE_TYPES_ERROR=""; GATE_TYPES_VALUE=""
  GATE_TYPE_PLAN=swarm-plan-critic; GATE_TYPE_REVIEW=swarm-reviewer; GATE_TYPE_FINAL=swarm-critic
  local lines value token key type seen=" "
  local shape="$GATE_TYPES_SHAPE"
  lines="$(state_lines | grep '^gate-types:' || true)"
  [ -n "$lines" ] || return 0
  GATE_TYPES_STATE=bad
  if [ "$(printf '%s\n' "$lines" | grep -c . || true)" -ne 1 ]; then
    GATE_TYPES_ERROR="gate-types must appear at most once"; return 0
  fi
  case "$lines" in
    "gate-types: "*) value="${lines#gate-types: }" ;;
    *) GATE_TYPES_ERROR="expected 'gate-types: <gate>=<type> ...'"; return 0 ;;
  esac
  if ! [[ $value =~ $shape ]]; then
    GATE_TYPES_ERROR="expected single-space-separated <gate>=<type> pairs"; return 0
  fi
  # The shape check admits no glob or whitespace byte inside a token, so this
  # unquoted expansion only splits on the single separating spaces.
  for token in $value; do
    key="${token%%=*}"; type="${token#*=}"
    case "$key" in
      plan-critic|implementation-review|final-critic) ;;
      *) GATE_TYPES_ERROR="unknown gate $key"; return 0 ;;
    esac
    case "$seen" in *" $key "*) GATE_TYPES_ERROR="gate $key appears more than once"; return 0;; esac
    seen="$seen$key "
    if gate_type_denied "$type"; then
      GATE_TYPES_ERROR="$key=$type is on the gate-type deny-list ($GATE_TYPE_DENY_LIST)"; return 0
    fi
    case "$key" in
      plan-critic) GATE_TYPE_PLAN="$type" ;;
      implementation-review) GATE_TYPE_REVIEW="$type" ;;
      final-critic) GATE_TYPE_FINAL="$type" ;;
    esac
  done
  for key in plan-critic implementation-review final-critic; do
    case "$seen" in *" $key "*) ;; *) GATE_TYPES_ERROR="gate $key is missing"; return 0;; esac
  done
  GATE_TYPES_VALUE="$value"
  GATE_TYPES_STATE=ok
}
gate_type_mapped() {
  case "$1" in
    plan-critic) printf '%s\n' "$GATE_TYPE_PLAN" ;;
    implementation-review) printf '%s\n' "$GATE_TYPE_REVIEW" ;;
    final-critic) printf '%s\n' "$GATE_TYPE_FINAL" ;;
  esac
}

# Fence rules shared by the dispatch-record and gate-types-binding parsers, so
# both orchestrator-written Reviewed-section lines follow the same fencing.
REVIEWED_FENCE_AWK='
    function open_fence(line,    rest, c, n) {
      if (!match(line, /^ ? ? ?[`~]/)) return 0
      rest = substr(line, RLENGTH); c = substr(rest, 1, 1)
      n = 0; while (substr(rest, n + 1, 1) == c) n++
      if (n < 3) return 0
      if (c == "`" && index(substr(rest, n + 1), "`") > 0) return 0
      fence_char = c; fence_len = n; return 1
    }
    function close_fence(line,    rest, n, tail) {
      if (!match(line, /^ ? ? ?[`~]/)) return 0
      rest = substr(line, RLENGTH)
      if (substr(rest, 1, 1) != fence_char) return 0
      n = 0; while (substr(rest, n + 1, 1) == fence_char) n++
      if (n < fence_len) return 0
      tail = substr(rest, n + 1); return tail ~ /^[[:space:]]*$/
    }
'

# Parse the dispatch record only from the fence-aware Reviewed section. Every
# unfenced `dispatch:` line is counted across the artifact, so misplaced or
# duplicate records fail even when a valid line is also present. The section's
# disclosure bit requires non-whitespace content inside a fenced block.
artifact_dispatch_read() {
  local file="$1" values
  trace_path_safe "$file" file || return 1
  values="$(awk "$REVIEWED_FENCE_AWK"'
    { sub(/\r$/, "", $0) }
    {
      if (fenced) {
        if (close_fence($0)) { fenced = 0; next }
        if (in_disclosure && $0 !~ /^[[:space:]]*$/) disclosure_content = 1
        next
      }
      if (open_fence($0)) { fenced = 1; next }
      stripped = $0; sub(/^[[:space:]]+/, "", stripped)
      if (stripped ~ /^dispatch:/) { all_dispatch++ }
      if ($0 == "## Reviewed SHA / diff hash") { in_reviewed = 1; in_disclosure = 0; next }
      if ($0 ~ /^## /) { in_reviewed = 0; in_disclosure = 0 }
      if ($0 == "## Delegation failure") { in_disclosure = 1; next }
      if (in_reviewed && stripped ~ /^dispatch:/) {
        reviewed_dispatch++
        if (stripped ~ /^dispatch: subagent_type=[A-Za-z0-9_.:-]+ invocation=[A-Za-z0-9_.:-]+$/) {
          valid_dispatch++
          type = stripped; sub(/^dispatch: subagent_type=/, "", type); sub(/ invocation=.*/, "", type)
          id = stripped; sub(/^.* invocation=/, "", id)
          record_type = type; record_id = id
        }
      }
    }
    END { printf "%d\t%d\t%d\t%d\t%s\t%s\n", all_dispatch, reviewed_dispatch, valid_dispatch, disclosure_content + 0, record_type, record_id }
  ' "$file" 2>/dev/null || true)"
  IFS=$'\t' read -r DISPATCH_ALL_COUNT DISPATCH_SECTION_COUNT DISPATCH_VALID_COUNT DISPATCH_DISCLOSED DISPATCH_TYPE DISPATCH_ID <<EOF
$values
EOF
  [ -n "$DISPATCH_ALL_COUNT" ] || {
    DISPATCH_ALL_COUNT=0; DISPATCH_SECTION_COUNT=0; DISPATCH_VALID_COUNT=0
    DISPATCH_DISCLOSED=0; DISPATCH_TYPE=""; DISPATCH_ID=""
  }
  return 0
}

# A gate passes with exactly one valid record whose type is not deny-listed and
# is either the gate's mapped type (gate-types or the ZCode default) or any
# other type backed by a non-empty fenced `## Delegation failure` disclosure.
artifact_dispatch_check() {
  local file="$1" gate="$2" mapped
  if [ "$legacy" -eq 1 ]; then return 0; fi
  if [ "$(state_value protocol)" = "3.0.0" ]; then
    echo "WARN dispatch-record: not enforced (protocol 3.0.0)"
    return 0
  fi
  gate_types_read
  if [ "$GATE_TYPES_STATE" = bad ]; then
    rule_bad "artifact-dispatch-$gate" "state.md gate-types is invalid: $GATE_TYPES_ERROR"
    return
  fi
  mapped="$(gate_type_mapped "$gate")"
  if ! artifact_dispatch_read "$file"; then
    rule_bad "artifact-dispatch-$gate" "dispatch record missing or unsafe in $(basename "$file")"
    return
  fi
  if [ "$DISPATCH_ALL_COUNT" -ne 1 ] || [ "$DISPATCH_SECTION_COUNT" -ne 1 ] || [ "$DISPATCH_VALID_COUNT" -ne 1 ]; then
    rule_bad "artifact-dispatch-$gate" "expected exactly one valid dispatch record in the Reviewed section of $(basename "$file")"
  elif gate_type_denied "$DISPATCH_TYPE"; then
    rule_bad "artifact-dispatch-$gate" "dispatch record type $DISPATCH_TYPE is on the gate-type deny-list ($GATE_TYPE_DENY_LIST)"
  elif [ "$DISPATCH_TYPE" = "$mapped" ] || [ "$DISPATCH_DISCLOSED" -eq 1 ]; then
    rule_ok "artifact-dispatch-$gate"
  else
    rule_bad "artifact-dispatch-$gate" "dispatch record type $DISPATCH_TYPE is not the $gate gate type $mapped and has no non-empty fenced Delegation failure disclosure"
  fi
}

artifact_dispatch_pair() {
  local first="$1" first_gate="$2" second="$3" second_gate="$4" first_type second_type
  if [ "$legacy" -eq 1 ] || [ "$(state_value protocol)" = "3.0.0" ]; then
    artifact_dispatch_check "$first" "$first_gate"
    return
  fi
  artifact_dispatch_check "$first" "$first_gate"
  local dispatch_failed_before=$failed
  artifact_dispatch_read "$first" || return
  local first_valid=$DISPATCH_VALID_COUNT first_id=$DISPATCH_ID first_value=$DISPATCH_TYPE first_disclosed=$DISPATCH_DISCLOSED
  artifact_dispatch_check "$second" "$second_gate"
  artifact_dispatch_read "$second" || return
  gate_types_read
  first_type="$(gate_type_mapped "$first_gate")"
  second_type="$(gate_type_mapped "$second_gate")"
  [ "$dispatch_failed_before" -eq "$failed" ] || return
  if [ "$first_valid" -eq 1 ] && [ "$DISPATCH_VALID_COUNT" -eq 1 ]; then
    if [ "$first_id" = "$DISPATCH_ID" ]; then
      rule_bad dispatch-distinct "dispatch invocation id $first_id is reused by $(basename "$first") and $(basename "$second")"
    else
      rule_ok dispatch-distinct
      if [ "$first_value" = "$DISPATCH_TYPE" ] && [ "$first_disclosed" -eq 1 ] && [ "$DISPATCH_DISCLOSED" -eq 1 ] \
        && [ "$first_value" != "$first_type" ] && [ "$DISPATCH_TYPE" != "$second_type" ]; then
        echo "WARN dispatch-same-type-fallback: both disclosed fallback records use $DISPATCH_TYPE"
      fi
    fi
  fi
}

# Phase 3 binds the effective gate-types into 06-critic-review.md: its Reviewed
# section carries exactly one unfenced `gate-types: <value>` line, the state.md
# value verbatim or `absent` when state.md has no gate-types line. Phase 3 and
# every later dispatch-checked run (4.5, 4.6, release-review) compare it with
# the current state.md, so a gate-types line added or edited after the plan
# critic ran fails instead of turning a substitute that needed a disclosure
# into a declared type. Counting and fencing mirror artifact_dispatch_read.
artifact_gate_types_binding_read() {
  local file="$1" values
  trace_path_safe "$file" file || return 1
  values="$(awk "$REVIEWED_FENCE_AWK"'
    { sub(/\r$/, "", $0) }
    {
      if (fenced) {
        if (close_fence($0)) fenced = 0
        next
      }
      if (open_fence($0)) { fenced = 1; next }
      stripped = $0; sub(/^[[:space:]]+/, "", stripped)
      if (stripped ~ /^gate-types:/) { all_binding++ }
      if ($0 == "## Reviewed SHA / diff hash") { in_reviewed = 1; next }
      if ($0 ~ /^## /) { in_reviewed = 0 }
      if (in_reviewed && stripped ~ /^gate-types:/) {
        reviewed_binding++
        value = stripped
        sub(/^gate-types:[[:space:]]*/, "", value); sub(/[[:space:]]+$/, "", value)
      }
    }
    END { printf "%d\t%d\t%s\n", all_binding, reviewed_binding, value }
  ' "$file" 2>/dev/null || true)"
  IFS=$'\t' read -r BINDING_ALL_COUNT BINDING_SECTION_COUNT BINDING_VALUE <<EOF
$values
EOF
  [ -n "$BINDING_ALL_COUNT" ] || { BINDING_ALL_COUNT=0; BINDING_SECTION_COUNT=0; BINDING_VALUE=""; }
  return 0
}
gate_types_binding_check() {
  local file="$trace/06-critic-review.md" current
  if [ "$legacy" -eq 1 ] || [ "$(state_value protocol)" = "3.0.0" ]; then return 0; fi
  gate_types_read
  if [ "$GATE_TYPES_STATE" = bad ]; then
    rule_bad gate-types-binding "state.md gate-types is invalid: $GATE_TYPES_ERROR"
    return
  fi
  if [ "$GATE_TYPES_STATE" = ok ]; then current="$GATE_TYPES_VALUE"; else current=absent; fi
  if ! artifact_gate_types_binding_read "$file"; then
    rule_bad gate-types-binding "06-critic-review.md is missing or unsafe, so the Phase 3 gate-types binding cannot be checked"
    return
  fi
  if [ "$BINDING_ALL_COUNT" -ne 1 ] || [ "$BINDING_SECTION_COUNT" -ne 1 ]; then
    rule_bad gate-types-binding "expected exactly one unfenced gate-types line, in the Reviewed section of 06-critic-review.md"
  elif [ "$BINDING_VALUE" != absent ] && ! [[ $BINDING_VALUE =~ $GATE_TYPES_SHAPE ]]; then
    rule_bad gate-types-binding "the 06-critic-review.md gate-types binding must be the state.md gate-types value or absent"
  elif [ "$BINDING_VALUE" = "$current" ]; then
    rule_ok gate-types-binding
  else
    rule_bad gate-types-binding "state.md gate-types ($current) differs from the Phase 3 binding in 06-critic-review.md ($BINDING_VALUE); gate-types is never added or edited after the plan-critic gate"
  fi
}

# Require the artifact's own `## Reviewed SHA / diff hash` identity to equal
# the expected commit/tree-id (the same values state_gate was called with for
# this phase), AND require a `<gate> | APPROVE | <expected-commit> |
# <expected-tree>` row to exist in the ledger. Checking only "the first
# APPROVE row for this gate" here (regardless of which commit/tree it names)
# previously let a STALE re-review row satisfy a CURRENT artifact and vice
# versa, once the append-only re-review path produced two APPROVE rows for
# the same gate.
artifact_identity_matches_gate() {
  local file="$1" gate="$2" expected_commit="$3" expected_treeid="$4"
  artifact_identity "$file"
  if [ "$ARTIFACT_COMMIT_COUNT" -ne 1 ] || [ "$ARTIFACT_TREE_COUNT" -ne 1 ]; then
    rule_bad "artifact-identity-$gate" "expected exactly one reviewed-commit and one tree-id line"
  elif [ -n "$ARTIFACT_COMMIT" ] && [ "$ARTIFACT_COMMIT" = "$expected_commit" ] \
    && [ -n "$ARTIFACT_TREE" ] && [ "$ARTIFACT_TREE" = "$expected_treeid" ] \
    && gate_row_exists "$gate" APPROVE "$expected_commit" "$expected_treeid"; then
    rule_ok "artifact-identity-$gate"
  else
    rule_bad "artifact-identity-$gate" "$(basename "$file") reviewed-commit/tree-id does not match the current $gate gate row"
  fi
}

# Success iff a rebind-marked APPROVE row for the gate binds (commit, treeid)
# with an artifact cell of `<artifact> rebind(<reason>)`, exactly the shape
# `rebind` emits. An unmarked APPROVE row at the same coordinates does not
# satisfy this - the rebind marker is what makes the head-drift event explicit.
rebind_row_exists() {
  local gate="$1" commit="$2" treeid="$3" artifact="$4" line g v c t a
  trace_path_safe "$state" file || return 1
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in '|'*) ;; *) continue;; esac
    IFS='|' read -r _ g v c t a _ <<EOF
$line
EOF
    g="$(trim "$g")"; v="$(trim "$v")"; c="$(trim "$c")"; t="$(trim "$t")"; a="$(trim "${a:-}")"
    [ "$g" = "$gate" ] || continue
    [ "$v" = "APPROVE" ] || continue
    [ "$c" = "$commit" ] || continue
    [ "$t" = "$treeid" ] || continue
    case "$a" in
      "$artifact rebind("*) return 0 ;;
    esac
  done < <(state_lines)
  return 1
}

# Phase 3 only: accept either the strict identity match or an explicit rebind
# chain. Strict: the artifact's identity pair equals the current head/tree AND
# an APPROVE row binds that pair. Rebind chain: the artifact's identity pair
# equals a historical APPROVE row for the gate AND a rebind-marked APPROVE row
# (emitted by `trace-check.sh rebind`, carrying `rebind(<reason>)`) binds the
# current head/tree. Phases 4.5/4.6 deliberately keep the strict check; their
# sanctioned drift path is a fresh delta-review artifact (06b/09b).
artifact_identity_matches_gate_or_rebind() {
  local file="$1" gate="$2" expected_commit="$3" expected_treeid="$4" artifact_prefix="$5"
  artifact_identity "$file"
  if [ "$ARTIFACT_COMMIT_COUNT" -ne 1 ] || [ "$ARTIFACT_TREE_COUNT" -ne 1 ] \
    || [ -z "$ARTIFACT_COMMIT" ] || [ -z "$ARTIFACT_TREE" ]; then
    rule_bad "artifact-identity-$gate" "expected exactly one reviewed-commit and one tree-id line"
    return
  fi
  if [ "$ARTIFACT_COMMIT" = "$expected_commit" ] && [ "$ARTIFACT_TREE" = "$expected_treeid" ] \
    && gate_row_exists "$gate" APPROVE "$expected_commit" "$expected_treeid"; then
    rule_ok "artifact-identity-$gate"
    return
  fi
  if gate_row_exists "$gate" APPROVE "$ARTIFACT_COMMIT" "$ARTIFACT_TREE" \
    && rebind_row_exists "$gate" "$expected_commit" "$expected_treeid" "$artifact_prefix"; then
    rule_ok "artifact-identity-$gate-rebind-chain"
    return
  fi
  rule_bad "artifact-identity-$gate" "$(basename "$file") reviewed-commit/tree-id does not match the current $gate gate row"
}

# Parse the Gates table and set REBIND_COMMIT / REBIND_TREE / REBIND_ARTIFACT
# from the LAST APPROVE row for the gate (return failure when none exists).
gate_latest_approve_row() {
  local gate="$1" line g v c t a found=0
  trace_path_safe "$state" file || return 1
  REBIND_COMMIT=""; REBIND_TREE=""; REBIND_ARTIFACT=""
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in '|'*) ;; *) continue;; esac
    IFS='|' read -r _ g v c t a _ <<EOF
$line
EOF
    g="$(trim "$g")"; v="$(trim "$v")"; c="$(trim "$c")"; t="$(trim "$t")"; a="$(trim "${a:-}")"
    [ "$g" = "$gate" ] || continue
    [ "$v" = "APPROVE" ] || continue
    REBIND_COMMIT="$c"; REBIND_TREE="$t"; REBIND_ARTIFACT="$a"; found=1
  done < <(state_lines)
  [ "$found" -eq 1 ]
}

recurrence_justification_ok() {
  local file="$1"
  trace_path_safe "$file" file || return 1
  awk '
    { sub(/\r$/, "", $0) }
    /^## Justification$/ { infield = 1; next }
    /^## / { infield = 0 }
    infield {
      line = $0
      sub(/^[[:space:]]+/, "", line); sub(/[[:space:]]+$/, "", line)
      if (line == "") next
      if (line ~ /^\[.*\]$/) next
      found = 1
    }
    END { exit !found }
  ' "$file" 2>/dev/null
}

clean_tree() {
  local dirty
  dirty="$(git -C "$root" status --porcelain | awk '$0 !~ /^.. \.agents\/issue-traces\//')"
  [ -z "$dirty" ] && rule_ok clean-tree || rule_bad clean-tree "working tree has non-trace changes"
}

phase0() {
  local keys key expected actual previous=0 line fresh
  trace_path_safe "$state" file || return
  keys='protocol phase tier classification base-ref base-sha freshness phase0-tree-id checkpoint-tree-id handshake tools merge next-action'
  for key in $keys; do
    line="$(state_lines | grep -n "^$key: " | cut -d: -f1 | head -n1 || true)"
    if [ -z "$line" ]; then rule_bad "state-$key" "missing"; continue; fi
    if [ "$(state_lines | grep -c "^$key: " || true)" -ne 1 ]; then rule_bad "state-$key" "must appear once"; fi
    if [ "$line" -le "$previous" ]; then rule_bad "state-order" "$key is out of order"; fi
    previous="$line"
  done
  case "$(state_value protocol)" in 3.2.0|3.1.0|3.0.0) rule_ok protocol;; *) rule_bad protocol "expected 3.2.0, 3.1.0 or 3.0.0";; esac
  gate_types_read
  case "$GATE_TYPES_STATE" in
    ok)
      rule_ok state-gate-types
      if [ "$GATE_TYPE_REVIEW" = "$GATE_TYPE_FINAL" ]; then
        echo "WARN gate-types-same-type: implementation-review and final-critic both map to $GATE_TYPE_REVIEW, so the two gates share one role type"
      fi
      ;;
    bad) rule_bad state-gate-types "$GATE_TYPES_ERROR" ;;
  esac
  is_hex "$(state_value base-sha)" && rule_ok base-sha || rule_bad base-sha "must be 40 hex"
  is_hex "$(state_value phase0-tree-id)" && rule_ok phase0-tree-id || rule_bad phase0-tree-id "must be 40 hex"
  # Accept only these exact forms:
  #   synced                                            -> OK
  #   behind:<n>                                        -> FAIL (must sync first)
  #   fetch-failed:<reason> user-override:"<non-empty>"  -> OK (explicit override)
  #   fetch-failed:<reason>                              -> FAIL (fail closed)
  #   user-override:"<non-empty>"                        -> OK (standalone override)
  #   anything else                                      -> FAIL (unknown value)
  fresh="$(state_value freshness)"
  case "$fresh" in
    unset|'') rule_bad freshness "must be recorded" ;;
    synced) rule_ok freshness ;;
    behind:*) rule_bad freshness "behind, sync before proceeding" ;;
    fetch-failed:*)
      # Fully anchored: fetch-failed:<reason, no spaces/quotes> user-override:"<non-empty>"
      # and nothing else trailing. An unanchored match previously let trailing
      # garbage after a valid override slip through as OK.
      if printf '%s' "$fresh" | grep -Eq '^fetch-failed:[^[:space:]"]+ user-override:"[^"]+"$'; then
        rule_ok freshness
      else
        rule_bad freshness-fail-closed "fetch failure lacks user override"
      fi
      ;;
    user-override:*)
      if printf '%s' "$fresh" | grep -Eq '^user-override:"[^"]+"$'; then
        rule_ok freshness
      else
        rule_bad freshness "unknown value"
      fi
      ;;
    *) rule_bad freshness "unknown value" ;;
  esac
  case "$(state_value tier)" in S|M|L) rule_ok tier;; *) rule_bad tier "must be S, M, or L";; esac
  [ "$(state_value handshake)" != "unset" ] && [ -n "$(state_value handshake)" ] && rule_ok handshake || rule_bad handshake "must be recorded"
  # Claim gate (SKILL.md rule 13): the claim token or the not_applicable marker
  # rides the existing tools: line. This is advisory (WARN, never FAIL): existing
  # traces predate the gate and a hard failure needs a protocol-version decision.
  if printf '%s' "$(state_value tools)" | grep -Eq '(^|[, ])session=[A-Za-z0-9-]{16,64}([, ]|$)|claim: not_applicable \([^)]+\)'; then
    rule_ok claim-recorded
  else
    echo "WARN claim-recorded: tools: records neither session=<token> nor claim: not_applicable (<reason>) (claim gate, SKILL.md rule 13)"
  fi
}

acceptance_ids() {
  local file="$trace/01-issue-summary.md"
  sed 's/\r$//' "$file" 2>/dev/null | grep -E '^- \[[ x]\] AC[0-9]+:' | sed -E 's/^- \[[ x]\] (AC[0-9]+):.*/\1/'
}

# Return normalized acceptance-table rows as tab-separated cells. The table is
# intentionally tolerant of LF or CRLF line endings, but never of an embedded
# control byte: strip only the record-ending CR before validating cells. Shape
# and control validation happen in this complete pass before phase25 uses AC,
# check, argv, expect, or notes in rule names/messages.
acceptance_table_header() {
  awk '
    { sub(/\r$/, "", $0) }
    /^## Acceptance checks$/ { in_table = 1; next }
    /^## / { if (in_table) in_table = 0 }
    in_table && $0 == "| AC | class | check | argv | expect | pre-fix | post-fix | notes |" { found = 1 }
    END { exit !found }
  ' "$1"
}
acceptance_table_rows() {
  awk -F '|' '
    { sub(/\r$/, "", $0) }
    /^## Acceptance checks$/ { in_table = 1; next }
    /^## / { if (in_table) in_table = 0 }
    !in_table { next }
    $0 == "| AC | class | check | argv | expect | pre-fix | post-fix | notes |" { header = 1; next }
    /^\|[-|[:space:]]+\|[[:space:]]*$/ { next }
    /^\|[[:space:]]*AC[0-9]+[[:space:]]*\|/ {
      # The leading and trailing delimiters make a valid row exactly ten
      # fields. Do not inspect or interpolate any cell until this is true.
      if (NF != 10) { bad_shape = 1; next }
      for (i = 2; i <= 9; i++) {
        cell = $i
        sub(/^[ \t]+/, "", cell)
        sub(/[ \t]+$/, "", cell)
        if (cell ~ /[[:cntrl:]]/) { bad_control = 1 }
        cells[i] = cell
      }
      print cells[2] "\t" cells[3] "\t" cells[4] "\t" cells[5] "\t" cells[6] "\t" cells[7] "\t" cells[8] "\t" cells[9]
      count += 1
      next
    }
    /^\|/ { bad_shape = 1 }
    END {
      if (!header || bad_shape || bad_control || count == 0) exit 1
    }
  ' "$1"
}
is_already_fixed() { [ "$(state_value classification)" = "ALREADY_FIXED" ]; }

phase1() {
  local file="$trace/01-issue-summary.md" value acceptance_count classification_count
  local preflight preflight_text candidate_sections candidates_ok
  check_headings "$file" '## Source' '## Observed Behavior' '## Expected Behavior' '## Acceptance Criteria' '## Classification' '## Related Issues'
  trace_path_safe "$file" file || return
  acceptance_count="$(acceptance_ids | grep -c . || true)"
  [ "${acceptance_count:-0}" -gt 0 ] && rule_ok acceptance-criteria || rule_bad acceptance-criteria "missing AC checkbox"
  value="$(state_value classification)"
  case "$value" in VALID|AMBIGUOUS|ALREADY_FIXED|NOT_A_BUG|FEATURE) ;; *) rule_bad classification "invalid state value"; return;; esac
  classification_count="$(normalize_terminal_cr "$file" | grep -A100 '^## Classification$' | grep -c "$value" || true)"
  if normalize_terminal_cr "$file" | grep -A100 '^## Classification$' | grep -Eq 'VALID|AMBIGUOUS|ALREADY_FIXED|NOT_A_BUG|FEATURE' && [ "${classification_count:-0}" -gt 0 ]; then rule_ok classification
  else rule_bad classification "artifact does not match state"; fi
  # Cluster preflight (#3605 AC3): the claim/open-PR sweep must be recorded as
  # a trace artifact BEFORE Phase-0 setup work, with per-candidate claim and
  # open-PR evidence. Universal by design: every trace selects a cluster of
  # >=1 issue, the validator cannot distinguish collated from single, and the
  # parallel-session race applies identically to single-issue picks.
  preflight="$trace/repro/cluster-preflight.md"
  if [ ! -f "$preflight" ]; then
    rule_bad cluster-preflight "phase-1 requires repro/cluster-preflight.md (claim/open-PR sweep recorded before Phase-0 setup)"
    return
  fi
  trace_path_safe "$preflight" file || return
  preflight_text="$(normalize_terminal_cr "$preflight")"
  if ! printf '%s\n' "$preflight_text" | grep -Eq '^recorded-at: [0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}'; then
    rule_bad cluster-preflight "preflight artifact missing its recorded-at line or the timestamp is not RFC3339"
    return
  fi
  # An unfilled copy of the canonical template (phase-0-setup.md) must not
  # satisfy the gate: its literal <...> placeholders are refused.
  if printf '%s\n' "$preflight_text" | grep -Eq '<(RFC3339|result)'; then
    rule_bad cluster-preflight "preflight artifact still carries template placeholders (record the live sweep results, not the template)"
    return
  fi
  candidate_sections="$(printf '%s\n' "$preflight_text" | grep -c '^## candidate #' || true)"
  if [ "${candidate_sections:-0}" -lt 1 ]; then
    rule_bad cluster-preflight "preflight artifact records no candidate sections (recorded-at alone is vacuous)"
    return
  fi
  # Every candidate section must carry BOTH evidence classes: a claim line and
  # an open-PR line (awk-scoped section-wise; a missing class fails naming the
  # candidate heading). The section scope resets on EVERY '## ' heading, so a
  # trailing non-candidate section (## Summary, ## Notes) carrying the words
  # "claim"/"open PR" cannot be attributed to the last candidate.
  candidates_ok="$(printf '%s\n' "$preflight_text" | awk '
    /^## / {
      if (sec != "" && !(has_claim && has_openpr)) { bad = bad (bad == "" ? "" : ", ") sec }
      if ($0 ~ /^## candidate #/) { sec = $0; has_claim = 0; has_openpr = 0 } else { sec = "" }
      next
    }
    sec != "" {
      if ($0 ~ /claim/) has_claim = 1
      if ($0 ~ /open PR/) has_openpr = 1
    }
    END {
      if (sec != "" && !(has_claim && has_openpr)) { bad = bad (bad == "" ? "" : ", ") sec }
      print (bad == "" ? "ok" : "bad: " bad)
    }
  ')"
  if [ "$candidates_ok" = "ok" ]; then
    rule_ok cluster-preflight
  else
    rule_bad cluster-preflight "candidate section(s) missing claim or open-PR evidence ($candidates_ok)"
  fi
}

phase2() {
  local file="$trace/02-reproduction.md" text_block_count
  check_headings "$file" '## Commands Tried' '## Reproduction Verdict'
  trace_path_safe "$file" file || return
  text_block_count="$(normalize_terminal_cr "$file" | grep -c '^```text$' || true)"
  [ "${text_block_count:-0}" -gt 0 ] && rule_ok reproduction-text-block || rule_bad reproduction-text-block "missing"
  normalize_terminal_cr "$file" | grep -Eq '^- Exit code: [0-9]+' && rule_ok reproduction-exit-code || rule_bad reproduction-exit-code "missing"
  if is_already_fixed; then check_headings "$file" '## Fixing Change'; fi
}

phase25() {
  local file="$trace/02-reproduction.md" header ac row found class check argv expect pre post notes reason checkpoint manifest_path diff_path duplicate_check rows summary_ids
  if is_already_fixed; then rule_ok obe-subset; return; fi
  check_headings "$file" '## Commands Tried' '## Reproduction Verdict'
  trace_path_safe "$file" file || return
  header='| AC | class | check | argv | expect | pre-fix | post-fix | notes |'
  acceptance_table_header "$file" && rule_ok acceptance-table || { rule_bad acceptance-table "missing exact header"; return; }
  if ! rows="$(acceptance_table_rows "$file")"; then
    rule_bad acceptance-table "each row must have exactly 10 pipe columns and no control bytes"
    return
  fi
  # Keep Phase 2.5 bound to the same semantic verifier used at Phase 4. The
  # helper is read-only: it validates the manifest and acceptance table, and
  # does not invoke trace-check, so calling it through bash cannot recurse or
  # introduce checkpoint side effects.
  if bash "$script_dir/repro-check.sh" verify-semantics --slug "$slug" --trace-dir "$trace" >/dev/null 2>&1; then
    rule_ok acceptance-manifest-semantics
  else
    rule_bad acceptance-manifest-semantics "acceptance table semantics do not match checkpoint manifest"
  fi
  while IFS= read -r ac; do
    found=0
    while IFS=$'\t' read -r row_ac _ _ _ _ _ _ _; do
      [ "$row_ac" = "$ac" ] && found=$((found + 1))
    done <<EOF
$rows
EOF
    [ "$found" -eq 1 ] && rule_ok "acceptance-$ac" || rule_bad "acceptance-$ac" "must appear exactly once"
  done < <(acceptance_ids)
  summary_ids="$(acceptance_ids)"
  while IFS=$'\t' read -r row_ac _ _ _ _ _ _ _; do
    [ -n "$row_ac" ] || continue
    found=0
    while IFS= read -r ac; do
      [ "$row_ac" = "$ac" ] && found=1
    done <<EOF
$summary_ids
EOF
    [ "$found" -eq 1 ] || rule_bad "acceptance-$row_ac" "table row is absent from issue summary"
  done <<EOF
$rows
EOF
  duplicate_check="$(printf '%s\n' "$rows" | awk -F '\t' '$2 ~ /^(DISCRIMINATING|PRESERVING|NEW-SURFACE)$/ { if (++seen[$3] > 1 && duplicate == "") duplicate = $3 } END { if (duplicate != "") print duplicate }')"
  check="$duplicate_check"
  [ -z "$check" ] && rule_ok acceptance-check-ids || rule_bad acceptance-check-ids "duplicate check id $check"
  while IFS=$'\t' read -r ac class check argv expect pre post notes; do
    [ -n "$ac" ] || continue
    case "$class" in
      DISCRIMINATING) [ "$pre" = RED ] || rule_bad "pre-fix-$ac" "DISCRIMINATING must be RED"; trace_path_safe "$trace/repro/$check.base.log" file || rule_bad "base-log-$check" "missing or unsafe" ;;
      PRESERVING) [ "$pre" = GREEN ] || rule_bad "pre-fix-$ac" "PRESERVING must be GREEN"; trace_path_safe "$trace/repro/$check.base.log" file || rule_bad "base-log-$check" "missing or unsafe" ;;
      NEW-SURFACE) [ "$pre" = ERROR ] || rule_bad "pre-fix-$ac" "NEW-SURFACE must be ERROR"; trace_path_safe "$trace/repro/$check.base.log" file || rule_bad "base-log-$check" "missing or unsafe" ;;
      NON-EXECUTABLE) case "$check" in DOCS_ONLY|HOST_ONLY|PRODUCT_DECISION|EXTERNAL_SERVICE_UNAVAILABLE) ;; *) rule_bad "non-executable-$ac" "unknown reason";; esac; [ -n "$notes" ] && [ "$notes" != '-' ] || rule_bad "notes-$ac" "required" ;;
      *) rule_bad "class-$ac" "invalid" ;;
    esac
  done <<EOF
$rows
EOF
  check_headings "$file" '## Red checkpoint'
  checkpoint="$(awk '/^checkpoint-tree-id: / { sub(/\r$/, "", $0); sub(/^checkpoint-tree-id: /, ""); print; exit }' "$file" 2>/dev/null)"
  is_hex "$checkpoint" && [ "$checkpoint" = "$(state_value checkpoint-tree-id)" ] && rule_ok red-checkpoint || rule_bad red-checkpoint "state binding missing or invalid"
  manifest_path="$trace/repro/checkpoint.manifest"
  trace_path_safe "$trace/repro" dir || { rule_bad checkpoint-manifest "missing or unsafe repro directory"; return; }
  # Header shape only - repro-check.sh owns full validation (row count, seq
  # run, field count). The `rows=<N>` suffix is required, matching the fact
  # that repro-check refuses a header with no count; awk rather than a
  # `head | grep -q` pipeline so no SIGPIPE can decide the verdict, and the
  # END guard makes an empty manifest fail instead of vacuously passing.
  trace_path_safe "$manifest_path" file && awk 'NR == 1 { sub(/\r$/, "", $0); if ($0 ~ /^# issue-tracer checkpoint manifest v[123] rows=[0-9]+$/) exit 0; exit 1 } END { if (NR == 0) exit 1 }' "$manifest_path" && rule_ok checkpoint-manifest || { rule_bad checkpoint-manifest "missing or invalid"; return; }
  # A checkpoint tree has one effective blob per path. Multiple acceptance
  # checks may share a path when they captured identical bytes; those rows can
  # be deduplicated while deriving the tree. Divergent effective blobs for one
  # path are unsafe, however, and must fail before the tree/path comparison can
  # accidentally treat the manifest as a path-only set.
  if awk -F '\t' '
    NR > 1 {
      if ($3 ~ /[[:cntrl:]]/) { bad = 1; next }
      pair = length($3) ":" $3 ":" $6
      latest_path[pair] = $3
      latest_blob[pair] = $4
    }
    END {
      for (pair in latest_path) {
        path = latest_path[pair]
        if (seen[path] && blob[path] != latest_blob[pair]) {
          print "conflicting effective blobs for " path > "/dev/stderr"
          bad = 1
        }
        seen[path] = 1
        blob[path] = latest_blob[pair]
      }
      exit bad
    }
  ' "$manifest_path"; then
    rule_ok manifest-effective-blobs
  else
    rule_bad manifest-effective-blobs "same path has divergent effective blobs"
    return
  fi
  diff_path="$(git diff-tree -r --name-only "$(state_value phase0-tree-id)" "$checkpoint" 2>/dev/null || true)"
  while IFS= read -r check; do
    [ -z "$check" ] && continue
    awk -F '\t' -v p="$check" 'NR > 1 && $3 == p {found=1} END {exit !found}' "$manifest_path" && rule_ok "manifest-path-$check" || rule_bad "manifest-path-$check" "not recorded"
  done <<EOF
$diff_path
EOF
}

phase3() {
  local head tid
  check_headings "$trace/05-fix-plan.md" '## Selected Fix' '## Candidate Fixes' '## Impact Analysis' '## Anticipated Defect-Class Sweep (Phase 4.2)'
  check_headings "$trace/06-critic-review.md" '## Reviewed SHA / diff hash' '## Verdict' '## Check replay'
  trace_path_safe "$trace/05-fix-plan.md" file || return
  trace_path_safe "$trace/06-critic-review.md" file || return
  awk '{ sub(/\r$/, "", $0); if ($0 ~ /^## Round [0-9]+[ \t]*$/) found=1 } END { exit !found }' "$trace/06-critic-review.md" 2>/dev/null && rule_ok heading-round || rule_bad heading-round "missing ## Round N heading in $(basename "$trace/06-critic-review.md")"
  artifact_verdict_approved "$trace/06-critic-review.md" && rule_ok critic-verdict || rule_bad critic-verdict "06-critic-review.md Verdict section must be exactly APPROVE"
  plan_progress_recorded
  plan_owner_line
  trace_path_safe "$trace/07-approved-plan.md" file && rule_ok approved-plan || rule_bad approved-plan "missing or unsafe"
  # The checkpoint tree may be dirty relative to HEAD at Phase 3 (the fix is
  # not implemented yet), so the plan-critic gate row is bound to the current
  # HEAD commit and the current working-tree identity (tree_id), not the
  # frozen checkpoint-tree-id.
  head="$(git rev-parse HEAD)"; tid="$(tree_id)"
  state_gate plan-critic APPROVE "$head" "$tid"
  # Phase 3 is the one gate that may legitimately observe head drift after
  # approval (implementation commits land after the plan critic approved at
  # the pre-implementation head). Accept the explicit rebind chain there;
  # phases 4.5/4.6 keep the strict artifact identity check.
  artifact_identity_matches_gate_or_rebind "$trace/06-critic-review.md" plan-critic "$head" "$tid" "06-critic-review.md"
  artifact_dispatch_check "$trace/06-critic-review.md" plan-critic
  gate_types_binding_check
  plan_ladder_rules
  plan_frozen
  plan_round_after_approval
  amendment_cycles
  plan_size
}

executable_ids() {
  local file="$trace/02-reproduction.md"
  normalize_terminal_cr "$file" | grep -E '^\|[[:space:]]*AC[0-9]+[[:space:]]*\|' | awk -F'|' '{gsub(/^[ \t]+|[ \t]+$/, "", $3); gsub(/^[ \t]+|[ \t]+$/, "", $4); if ($3 != "NON-EXECUTABLE") print $4}'
}
manifest_has_check_id() {
  local manifest="$1" want="$2"
  trace_path_safe "$manifest" file || return 1
  awk -F '\t' -v want="$want" '
    NR > 1 { latest[length($3) ":" $3 ":" $6] = $6 }
    END { for (pair in latest) if (latest[pair] == want) found = 1; exit !found }
  ' "$manifest"
}

# Validate one recorded replay block against the acceptance table and the
# checkpoint manifest. Presence of `### Check C1` alone is not evidence: the
# block must carry the base/head SHA, exit status, result, verdict, and the two
# replay logs produced by `repro-check.sh run`. The result pair is checked
# against the row's class and the post-fix column, so a fabricated narrative
# cannot turn Phase 4 green without real replay artifacts.
phase4_check_evidence() {
  local file="$1" id="$2" rows row class expect post block base_line head_line
  local base_sha head_sha manifest_base base_exit head_exit base_result head_result verdict
  rows="$(acceptance_table_rows "$trace/02-reproduction.md")" || {
    rule_bad acceptance-table "missing or malformed acceptance table"
    return
  }
  row="$(printf '%s\n' "$rows" | awk -F '\t' -v want="$id" '$3 == want { print; exit }')"
  [ -n "$row" ] || { rule_bad "check-evidence-$id" "missing acceptance row"; return; }
  IFS=$'\t' read -r _ class _ _ expect _ post _ <<EOF
$row
EOF
  [ "$post" = GREEN ] || rule_bad "post-fix-$id" "acceptance row must record post-fix GREEN"

  block="$(normalize_terminal_cr "$file" | awk -v marker="### Check $id" '
    ($0 == marker || index($0, marker " (") == 1) { found += 1; in_block = 1; next }
    in_block && /^### Check / { exit }
    in_block { print }
    END { if (found != 1) exit 1 }
  ')" || {
    rule_bad "check-evidence-$id" "must contain exactly one complete replay block"
    return
  }
  base_line="$(printf '%s\n' "$block" | awk '/^- base: / { print; exit }')"
  head_line="$(printf '%s\n' "$block" | awk '/^- head: / { print; exit }')"
  verdict="$(printf '%s\n' "$block" | awk '/^- verdict: / { sub(/^- verdict: /, ""); print; exit }')"
  if ! printf '%s\n' "$base_line" | grep -Eq "^- base: [0-9a-f]{40} exit=[0-9]+ result=(RED|GREEN|ERROR|FAIL|TIMEOUT|VACUOUS) log=repro/${id}\.base\.log$"; then
    rule_bad "base-evidence-$id" "missing bound base SHA, exit, result, or replay log"
    return
  fi
  if ! printf '%s\n' "$head_line" | grep -Eq "^- head: [0-9a-f]{40} exit=[0-9]+ result=(RED|GREEN|ERROR|FAIL|TIMEOUT|VACUOUS) log=repro/${id}\.head\.log$"; then
    rule_bad "head-evidence-$id" "missing bound head SHA, exit, result, or replay log"
    return
  fi
  [ "$verdict" = PASS ] || { rule_bad "verdict-$id" "replay verdict must be PASS"; return; }

  base_sha="$(printf '%s\n' "$base_line" | sed -E 's/^- base: ([0-9a-f]{40}).*/\1/')"
  head_sha="$(printf '%s\n' "$head_line" | sed -E 's/^- head: ([0-9a-f]{40}).*/\1/')"
  base_exit="$(printf '%s\n' "$base_line" | sed -E 's/.* exit=([0-9]+) result=.*/\1/')"
  head_exit="$(printf '%s\n' "$head_line" | sed -E 's/.* exit=([0-9]+) result=.*/\1/')"
  base_result="$(printf '%s\n' "$base_line" | sed -E 's/.* result=([^ ]+) log=.*/\1/')"
  head_result="$(printf '%s\n' "$head_line" | sed -E 's/.* result=([^ ]+) log=.*/\1/')"
  # A check can cover multiple paths, and an AMEND row supersedes the earlier
  # row for its exact (path, check-id) pair. Resolve the effective pair rows
  # first, then select the highest sequence so an amended checkpoint's base
  # SHA—not the historical first row—binds the replay evidence.
  manifest_base="$(awk -F '\t' -v want="$id" '
    NR > 1 && $6 == want {
      pair = length($3) ":" $3 ":" $6
      if (!(pair in latest_seq) || ($1 + 0) > latest_seq[pair]) {
        latest_seq[pair] = $1 + 0
        latest_base[pair] = $9
      }
    }
    END {
      for (pair in latest_seq) {
        if (!found || latest_seq[pair] > max_seq) {
          found = 1
          max_seq = latest_seq[pair]
          selected = latest_base[pair]
        }
      }
      if (found) print selected
    }
  ' "$manifest")"
  [ "$base_sha" = "$manifest_base" ] || rule_bad "base-identity-$id" "base SHA does not match checkpoint manifest"
  [ "$head_sha" = "$(git rev-parse HEAD)" ] || rule_bad "head-identity-$id" "head SHA does not match current HEAD"
  case "$class" in
    DISCRIMINATING) expected_base=RED; expected_head=GREEN; ;;
    PRESERVING) expected_base=GREEN; expected_head=GREEN; ;;
    NEW-SURFACE) expected_base=ERROR; expected_head=GREEN; ;;
    *) rule_bad "class-$id" "invalid executable class"; return ;;
  esac
  [ "$base_result" = "$expected_base" ] || rule_bad "base-result-$id" "expected $expected_base, recorded $base_result"
  [ "$head_result" = "$expected_head" ] || rule_bad "head-result-$id" "expected $expected_head, recorded $head_result"
  [ "$head_exit" -eq 0 ] || rule_bad "head-exit-$id" "post-fix replay must exit 0"
  case "$class" in
    DISCRIMINATING|NEW-SURFACE)
      [ "$base_exit" -ne 0 ] || rule_bad "base-exit-$id" "pre-fix replay must be nonzero"
      if ! trace_path_safe "$trace/repro/$id.base.log" file || ! grep -Eq -- "$expect" "$trace/repro/$id.base.log"; then
        rule_bad "base-log-$id" "pre-fix replay log is missing or does not match expect"
      fi
      ;;
    PRESERVING) [ "$base_exit" -eq 0 ] || rule_bad "base-exit-$id" "preserving replay must be green at base" ;;
  esac
  # new-surface-revert-probe (protocol 3.2.0): a NEW-SURFACE block records its
  # revert probe as "revert-probe: RED repro/<check>.revert.log" (an optional
  # "- " list marker) and that log exists (acceptance-checks.md recipe).
  if [ "$class" = NEW-SURFACE ]; then
    if [ "$(printf '%s\n' "$block" | P="revert-probe: RED repro/$id.revert.log" awk '{ l = $0; sub(/^- /, "", l); sub(/[ \t]+$/, "", l); if (l == ENVIRON["P"]) c++ } END { print c + 0 }')" -ne 1 ]; then
      enforce_new_rule new-surface-revert-probe "NEW-SURFACE check $id needs exactly one line 'revert-probe: RED repro/$id.revert.log' in its 08-test-results.md block"
    elif ! trace_path_safe "$trace/repro/$id.revert.log" file; then
      enforce_new_rule new-surface-revert-probe "NEW-SURFACE check $id records a revert probe but repro/$id.revert.log is missing or unsafe"
    else
      new_rule_ok new-surface-revert-probe
    fi
  fi
  trace_path_safe "$trace/repro/$id.base.log" file || rule_bad "base-log-$id" "missing or unsafe replay log"
  trace_path_safe "$trace/repro/$id.head.log" file || rule_bad "head-log-$id" "missing or unsafe replay log"
  rule_ok "check-evidence-$id"
}
phase4() {
  local file="$trace/08-test-results.md" id manifest check_block_count deferred_clean_count rows row class
  check_headings "$file" '## Regression Test' '## Acceptance check results' '## Quality Checks' '## Deferred-Work Scan' '## Verification Reasoning' '## Checkpoint verification'
  plan_frozen require
  manifest="$trace/repro/checkpoint.manifest"
  trace_path_safe "$trace/02-reproduction.md" file || { rule_bad acceptance-source "missing or unsafe reproduction artifact"; return; }
  phase4_published_argv
  execution_receipts
  trace_path_safe "$trace/repro" dir || { rule_bad recurrence-manifest "missing or unsafe repro directory"; return; }
  trace_path_safe "$manifest" file || { rule_bad recurrence-manifest "missing or unsafe checkpoint manifest"; return; }
  rows="$(acceptance_table_rows "$trace/02-reproduction.md")" || { rule_bad acceptance-table "missing or malformed acceptance table"; return; }
  while IFS= read -r id; do
    [ -z "$id" ] || {
      check_block_count="$(normalize_terminal_cr "$file" | awk -v marker="### Check $id" '$0 == marker || index($0, marker " (") == 1 { count++ } END { print count + 0 }')"
      [ "${check_block_count:-0}" -eq 1 ] && rule_ok "check-block-$id" || rule_bad "check-block-$id" "must appear exactly once"
      [ "${check_block_count:-0}" -eq 1 ] && phase4_check_evidence "$file" "$id"
    }
  done < <(executable_ids)
  while IFS= read -r id; do
    [ -z "$id" ] || { manifest_has_check_id "$manifest" "$id" && rule_ok "manifest-check-$id" || rule_bad "manifest-check-$id" "executable acceptance check is missing from the effective manifest"; }
  done < <(executable_ids)
  if bash "$script_dir/repro-check.sh" verify-semantics --slug "$slug" --trace-dir "$trace" >/dev/null 2>&1; then
    rule_ok acceptance-manifest-semantics
  else
    rule_bad acceptance-manifest-semantics "acceptance table semantics do not match checkpoint manifest"
  fi
  if bash "$script_dir/repro-check.sh" verify-checkpoint --slug "$slug" --trace-dir "$trace" >/dev/null 2>&1; then rule_ok checkpoint-verification; else rule_bad checkpoint-verification "verify-checkpoint failed"; fi
  # Version 1 is the legacy manifest format. Versions 2 and 3 commit to the
  # generated artifacts through the manifest covered by the checkpoint anchor.
  if IFS= read -r row < "$manifest" && [[ "${row%$'\r'}" =~ ^#\ issue-tracer\ checkpoint\ manifest\ v[23]\ rows=[0-9]+$ ]]; then
    if bash "$script_dir/repro-check.sh" verify-generated --slug "$slug" --trace-dir "$trace"; then
      rule_ok generated-checkpoint
    else
      rule_bad generated-checkpoint "generated replay or inventory does not match the checkpoint"
    fi
  elif [ -L "$trace/repro/replay-base.sh" ] ||
    { [ -e "$trace/repro/replay-base.sh" ] && ! trace_path_safe "$trace/repro/replay-base.sh" file; }; then
    rule_bad generated-checkpoint "unsafe legacy replay"
  fi
  deferred_clean_count="$(normalize_terminal_cr "$file" | grep -A100 '^## Deferred-Work Scan$' | grep -c '^scan-deferred: clean' || true)"
  [ "${deferred_clean_count:-0}" -gt 0 ] && rule_ok deferred-work-scan || rule_bad deferred-work-scan "clean result missing"
}

execution_receipts() {
  local name line commit file blob actual pattern
  pattern='\[receipt ([0-9a-f]{40}):([A-Za-z0-9._/-]+) blob=([0-9a-f]{40})\]$'
  for name in 08-test-results.md 08a-recurrence-sweep.md; do
    [ -e "$trace/$name" ] || continue
    trace_path_safe "$trace/$name" file || { rule_bad receipts "$name is unsafe"; continue; }
    while IFS= read -r line; do
      if [[ "$line" =~ $pattern ]]; then
        commit="${BASH_REMATCH[1]}"; file="${BASH_REMATCH[2]}"; blob="${BASH_REMATCH[3]}"
        actual="$(git rev-parse --verify "$commit:$file" 2>/dev/null || true)"
        if [ "$actual" = "$blob" ] && [ "$(git cat-file -t "$commit" 2>/dev/null)" = commit ] &&
          [ "$(git cat-file -t "$blob" 2>/dev/null)" = blob ]; then
          rule_ok receipts
          continue
        fi
      fi
      rule_bad receipts "$name: unverified execution receipt: $line"
    done < <(normalize_terminal_cr "$trace/$name" | awk '
      /^[[:space:]]*-[[:space:]]+([Ee]vidence|[Dd]isposition):/ { print; next }
      /\[receipt / { print }
    ')
  done
}

phase4_published_argv() {
  local issue repo origin number replay replay_head bound_extras n raw_urls url urls_csv ac_map
  local replay_args=()
  # fetch_args must be an ARRAY, not a bare scalar local. On macOS bash 3.2 an
  # empty scalar expands through "${fetch_args[@]+...}" to one empty word, which
  # the checker rejects as "invalid arguments"; an empty array expands to nothing.
  local fetch_args=()
  local numbers=()
  issue="$(state_value published-issue)"
  [ -n "$issue" ] || return 0
  if [[ ! "$issue" =~ ^https://github\.com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/issues/([1-9][0-9]*)$ ]]; then
    rule_bad published-argv "invalid published-issue URL"
    return
  fi
  repo="${BASH_REMATCH[1]}"; number="${BASH_REMATCH[2]}"
  origin="$(git config --get remote.origin.url || true)"
  repo="$(printf '%s' "$repo" | tr '[:upper:]' '[:lower:]')"
  origin="$(printf '%s' "${origin%.git}" | tr '[:upper:]' '[:lower:]')"
  case "$origin" in
    "https://github.com/$repo"|"git@github.com:$repo"|"ssh://git@github.com/$repo") ;;
    *) rule_bad published-argv "published issue repository differs from origin"; return ;;
  esac
  numbers+=("$number")
  # Optional additional bound issues: published-on holds a comma-separated list
  # of issue URLs on the SAME origin repo (see the "Published acceptance
  # commands" section of references/acceptance-checks.md). Blank entries are
  # skipped; anything that is not a valid same-repo issues URL fails the rule.
  raw_urls="$(state_value published-on)"
  if [ -n "$raw_urls" ]; then
    bound_extras=0
    while IFS= read -r url; do
      [ -n "$url" ] || continue
      url="$(printf '%s' "$url" | tr -d '[:space:]')"
      [ -n "$url" ] || continue
      if [[ ! "$url" =~ ^https://github\.com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/issues/([1-9][0-9]*)$ ]]; then
        rule_bad published-argv "invalid published-on URL: $url"
        return
      fi
      local extra_repo="${BASH_REMATCH[1]}"
      extra_repo="$(printf '%s' "$extra_repo" | tr '[:upper:]' '[:lower:]')"
      if [ "$extra_repo" != "$repo" ]; then
        rule_bad published-argv "published-on issue repository differs from origin: $url"
        return
      fi
      numbers+=("${BASH_REMATCH[2]}")
      bound_extras=1
    done < <(printf '%s\n' "$raw_urls" | tr ',' '\n')
    if [ "$bound_extras" -eq 0 ]; then
      rule_bad published-argv "published-on lists no valid issue URLs"
      return
    fi
  fi
  replay="$trace/repro/published-replay.tsv"
  if [ -e "$replay" ] || [ -L "$replay" ]; then
    trace_path_safe "$replay" file || { rule_bad published-argv "unsafe published argv replay"; return; }
    trace_path_safe "$trace/repro/checkpoint.manifest" file || { rule_bad published-argv "missing checkpoint manifest for published replay"; return; }
    replay_head="$(git rev-parse HEAD)" || { rule_bad published-argv "unable to identify replay head"; return; }
    replay_args=(--published-replay "$replay" --expected-head "$replay_head" --checkpoint-manifest "$trace/repro/checkpoint.manifest")
  fi
  urls_csv="$(printf '%s\n' ${numbers[@]+"${numbers[@]}"} | paste -sd, -)"
  # Fail-closed pass-through of the optional renumbered-criteria map; the checker
  # validates the grammar and every referenced issue/source.
  ac_map="$(state_value published-ac-map)"
  if [ "${#numbers[@]}" -ge 2 ]; then
    fetch_args=(--searched-issues "$urls_csv")
    [ -n "$ac_map" ] && fetch_args+=(--ac-map "$ac_map")
  elif [ -n "$ac_map" ]; then
    # A renumbering map only makes sense for a collated trace: with a single
    # bound issue every criterion resolves by literal id, and the checker has
    # no numeric issue key to bind map entries against. Fail closed instead of
    # silently rejecting every mapped row as an unbound issue.
    rule_bad published-argv "published-ac-map requires at least two bound issues (published-on)"
    return
  fi
  if (
    set -o pipefail
    if [ "${#numbers[@]}" -ge 2 ]; then
      # Several bound issues: fetch each body bounded, join on stdin with the
      # documented marker line. Every failed fetch aborts the producer
      # immediately — a compound loop's own exit status would otherwise mask an
      # intermediate failure (the assignment after a failed fetch succeeds).
      local separator_printed=0
      for n in ${numbers[@]+"${numbers[@]}"}; do
        if [ "$separator_printed" -eq 1 ]; then
          printf '%s\n' '<<<published-issue-body-separator>>>'
        fi
        if ! bounded_gh_api 30 "repos/$repo/issues/$n" --jq '.body'; then
          echo "trace-check: published-argv fetch failed for issue $n" >&2
          exit 1
        fi
        separator_printed=1
      done
    else
      bounded_gh_api 30 "repos/$repo/issues/$number" --jq '.body'
    fi |
      bash "$script_dir/check-published-argv.sh" --reproduction "$trace/02-reproduction.md" --published-issue-body - ${fetch_args[@]+"${fetch_args[@]}"} ${replay_args[@]+"${replay_args[@]}"}
  ); then
    rule_ok published-argv
  else
    if [ "${#numbers[@]}" -ge 2 ]; then
      rule_bad published-argv "could not verify published acceptance commands (searched issues: $urls_csv)"
    else
      rule_bad published-argv "could not verify published acceptance commands"
    fi
  fi
}

phase42() {
  local file="$trace/08a-recurrence-sweep.md" hits rows
  trace_path_safe "$file" file || { rule_bad recurrence-sweep "missing"; return; }
  if normalize_terminal_cr "$file" | grep -Eq '^no-defect-class: true$'; then
    if recurrence_justification_ok "$file"; then rule_ok recurrence-sweep; else rule_bad recurrence-sweep "fast-path Justification must have non-placeholder text"; fi
    return
  fi
  check_headings "$file" '## Defect Class' '## Predicates and Results' '## Dispositions' '## Guardrail'
  hits="$(normalize_terminal_cr "$file" | grep -E '^- Predicate.*hits: [0-9]+' | sed -E 's/.*hits: ([0-9]+).*/\1/' | awk '{s += $1} END {print s + 0}')"
  normalize_terminal_cr "$file" | grep -Eq '^- Predicate.*hits: [0-9]+' && rule_ok recurrence-predicates || rule_bad recurrence-predicates "missing hit counts"
  rows="$(normalize_terminal_cr "$file" | awk '/^## Dispositions$/{in_table=1; next} /^## /{in_table=0} in_table && /^\|/ && $0 !~ /^\|[ -]*\|/ {n++} END {print n-1}')"
  [ "$hits" -eq "$rows" ] && rule_ok recurrence-dispositions || rule_bad recurrence-dispositions "rows ($rows) do not equal hits ($hits)"
  normalize_terminal_cr "$file" | grep -A100 '^## Guardrail$' | tr '\n' ' ' | grep -Eq '### Check .*RED.*GREEN' && rule_ok recurrence-guardrail || rule_bad recurrence-guardrail "missing RED then GREEN check"
}

phase45() {
  clean_tree
  plan_frozen require
  amendment_cycles
  local file="$trace/08b-implementation-review.md" head tid
  check_headings "$file" '## Reviewed SHA / diff hash' '## Verdict' '## Independently re-run' '## Check integrity' '## Deferred / Scoped-Out / Unwired'
  trace_path_safe "$file" file || return
  artifact_verdict_approved "$file" && rule_ok artifact-verdict-implementation-review || rule_bad artifact-verdict-implementation-review "must contain APPROVE under ## Verdict"
  head="$(git rev-parse HEAD)"; tid="$(tree_id)"
  state_gate implementation-review APPROVE "$head" "$tid"
  artifact_identity_matches_gate "$file" implementation-review "$head" "$tid"
  artifact_dispatch_check "$file" implementation-review
  gate_types_binding_check
}
phase46() {
  local ac file="$trace/09-final-critic.md" head tid evidence_count
  clean_tree
  plan_frozen require
  check_headings "$file" '## Reviewed SHA / diff hash' '## Verdict' '## Review Freshness' '## Deferred / Scoped-Out / Unwired' '## Acceptance criteria evidence'
  trace_path_safe "$file" file || return
  trace_path_safe "$trace/01-issue-summary.md" file || { rule_bad acceptance-source "missing or unsafe issue summary"; return; }
  artifact_verdict_approved "$file" && rule_ok artifact-verdict-final-critic || rule_bad artifact-verdict-final-critic "must contain APPROVE under ## Verdict"
  head="$(git rev-parse HEAD)"; tid="$(tree_id)"
  state_gate final-critic APPROVE "$head" "$tid"
  artifact_identity_matches_gate "$file" final-critic "$head" "$tid"
  artifact_dispatch_pair "$trace/08b-implementation-review.md" implementation-review "$file" final-critic
  gate_types_binding_check
  while IFS= read -r ac; do
    evidence_count="$(normalize_terminal_cr "$file" | grep -A100 '^## Acceptance criteria evidence$' | grep -c "$ac" || true)"
    [ "${evidence_count:-0}" -gt 0 ] && rule_ok "final-$ac" || rule_bad "final-$ac" "missing evidence"
  done < <(acceptance_ids)
  final_ledger_discharged "$file" final-carry-discharged CARRY '^CARRY([^A-Z]|$)' '## CARRY discharge' no
  final_ledger_discharged "$file" final-trace-record-discharged TRACE_RECORD '^TRACE[ -]?RECORD([^A-Z]|$)' '## TRACE_RECORD discharge' yes
}
# Print the IDs of the 06a-findings-ledger.md rows (| ID | round | class | ...)
# whose class cell, uppercased with Markdown emphasis, backticks and
# underscores removed, matches the ERE in $2 (so TRACE_RECORD is matched as
# TRACERECORD). A matching row whose ID is not a bare PC-<n> prints
# "BAD:<id>". Rows are told apart by shape, not by where they sit: a row with
# six or more cells, or whose last cell (the status) starts with OPEN, CLOSED
# or REOPENED, is a ledger row and is always read, indented or not, in any
# section. The status is read from the last cell, so a "|" inside a claim
# does not hide it. Inside a "Consult" section (a heading of any level whose
# text starts with "Consult", case-insensitive, up to the next heading
# outside a code fence), shorter rows without a ledger status are the
# helper's advisory output (critic-gate.md: consult classes are recorded
# under "## Consult (round N)", never in a row's class cell) and are not
# read. Rows inside code fences are read here (reading too much only adds a
# discharge requirement); the CARRY row-existence check in
# final_ledger_discharged skips fenced rows and fails on an unclosed fence.
# Known limits: a row with no
# leading "|" is not read, and a row of five or fewer cells with no status
# inside a Consult section is skipped (neither matches the six-column schema).
ledger_class_ids() {
  normalize_terminal_cr "$1" | awk -F'|' -v want="$2" 'function fenceop(l,   t, c, k) { if (l ~ /^(    |\t)/) return 0; t = l; sub(/^ */, "", t); c = substr(t, 1, 1); if (c != "`" && c != "~") return 0; k = 0; while (substr(t, k + 1, 1) == c) k++; if (k < 3) return 0; fc_try = c; fl_try = k; rest_try = substr(t, k + 1); if (c == "`" && index(rest_try, "`")) return 0; return 1 } fenceop($0) { if (!fence) { fence = 1; fc = fc_try; fl = fl_try; next } if (fc_try == fc && fl_try >= fl && rest_try ~ /^[ \t]*$/) { fence = 0; next } } !fence && /^[ \t]*#+[ \t]/ { consult = (toupper($0) ~ /^[ \t]*#+[ \t]+CONSULT([ \t(:]|$)/); next } /^[ \t]*\|/ { id=$2; cls=$4; n = NF; if ($n ~ /^[ \t]*$/) n--; st=$n; cells = n - 1; gsub(/[`*_]/, "", id); gsub(/[`*_]/, "", cls); gsub(/[`*_~]/, "", st); gsub(/^[ \t]+|[ \t]+$/, "", id); gsub(/^[ \t]+|[ \t]+$/, "", cls); gsub(/^[ \t]+|[ \t]+$/, "", st); if (consult && cells < 6 && toupper(st) !~ /^(OPEN|CLOSED|REOPENED)([^A-Z]|$)/) next; if (toupper(cls) ~ want) { if (id ~ /^PC-[0-9]+$/) print id; else print "BAD:" id } }' | sort -u
}
# carry_review_ids: for final-carry-discharged, read 06-critic-review.md and
# set CARRY_REVIEW_IDS (every PC-<n> ID on a line that also names CARRY) and
# CARRY_LATEST_IDS (IDs whose latest 06 finding is classed CARRY: read from a
# "PC-<n> | class | claim" row, from the third cell when the second is not a
# class word, as in the ledger's "| PC-<n> | round | class |" shape, or from a
# "#### PC-<n> [CLASS]" heading; a leading list marker is ignored, so a
# bulleted row is read like any other; prose without a "|" is not read. A class
# that starts with other words takes its first class word, and any other
# mention of CARRY counts as CARRY). Returns 1 with CARRY_REVIEW_ERR set when
# the file is unsafe, unreadable or cannot be parsed (fails closed).
carry_review_ids() {
  local review="$trace/06-critic-review.md" text
  CARRY_REVIEW_IDS=""; CARRY_LATEST_IDS=""; CARRY_REVIEW_ERR=""
  [ -e "$review" ] || [ -L "$review" ] || return 0
  trace_path_safe "$review" file || { CARRY_REVIEW_ERR="unsafe 06-critic-review.md"; return 1; }
  text="$(normalize_terminal_cr "$review")" || { CARRY_REVIEW_ERR="could not read 06-critic-review.md"; return 1; }
  CARRY_REVIEW_IDS="$(printf '%s\n' "$text" | grep -E 'PC-[0-9]' | grep -Ei 'carry' | grep -Eo 'PC-[0-9]+' | sort -u || true)"
  CARRY_LATEST_IDS="$(set -o pipefail; printf '%s\n' "$text" | awk -F'|' 'function clean(x) { gsub(/[`*_]/, "", x); gsub(/^[ \t]+|[ \t]+$/, "", x); return x } function norm(k) { k=toupper(k); if (k ~ /^(CARRY|(BLOCKING|BOOKKEEPING|CONTRADICTS|OWNERDECISION|NEEDSEXPERIMENT|NOTSHOWN|MINOR|TRACERECORD)([^A-Z0-9]|$))/) return k; if (match(k, /(^|[^A-Z0-9])(CARRY|BLOCKING|BOOKKEEPING|CONTRADICTS|OWNERDECISION|NEEDSEXPERIMENT|NOTSHOWN|MINOR|TRACERECORD)([^A-Z0-9]|$)/)) { k=substr(k, RSTART); sub(/^[^A-Z0-9]/, "", k); return k } if (k ~ /CARRY/) return "CARRY"; return "" } { line=$0; sub(/^[ \t]*([-*+][ \t]+|[0-9]+\.[ \t]+)?/, "", line); gsub(/[`*_]/, "", line); if (line ~ /^#+[ \t]+PC-[0-9]+[ \t]+\[[^]]+\]/) { id=line; sub(/^#+[ \t]+/, "", id); cls=id; sub(/[ \t].*/, "", id); sub(/^[^[]*\[/, "", cls); sub(/\].*/, "", cls); if (norm(clean(cls)) != "") last[id]=norm(clean(cls)); next } if (line !~ /\|/) next; sub(/^\|/, "", line); n=split(line, c, "|"); id=clean(c[1]); k=norm(clean(c[2])); if (k == "" && n >= 3 && toupper(clean(c[2])) ~ /^(R?[0-9]+|ROUND[ \t]*[0-9]+|OPEN|CLOSED|REOPENED)$/ && (toupper(clean(c[3])) ~ /^CARRY/ || clean(c[3]) ~ /(^|[^A-Za-z0-9])(CARRY|BLOCKING|BOOKKEEPING|CONTRADICTS|OWNERDECISION|NEEDSEXPERIMENT|NOTSHOWN|MINOR|TRACERECORD)([^A-Za-z0-9]|$)/)) k=norm(clean(c[3])); if (id ~ /^PC-[0-9]+$/ && n >= 2 && k != "") last[id]=k } END { for (i in last) if (toupper(last[i]) ~ /^CARRY/) print i }' | sort -u)" || { CARRY_REVIEW_ERR="could not parse 06-critic-review.md"; return 1; }
}
# final_ledger_discharged <09 file> <rule> <class label> <class ERE> <section heading> <reject-open yes|no>
# Every ledger row of the class (see ledger_class_ids) must have a line under
# the final critic's discharge section that names the ID and carries a
# path:line; an undischarged ID is a NEEDS_REVISION item
# (references/critic-gate.md "What blocks" and "Trace-record findings").
# - final-carry-discharged: CARRY rows, "## CARRY discharge".
# - final-trace-record-discharged: TRACE_RECORD rows, "## TRACE_RECORD
#   discharge"; a line for the ID marked open (case-insensitive: "open:",
#   an OPEN cell, including a last cell with no closing pipe, "still open"
#   in any position except the whole words "not still open" ("not" after a
#   letter, digit, hyphen or "can" does not count) or a word such as
#   "still open-source", "not true", "status: open" in any case, or the
#   upper-case word OPEN anywhere (not touching a letter or digit, and not
#   joined by a hyphen to a following word such as OPEN-SOURCE), as in
#   "OPEN, see" or "OPEN (see") fails
#   even when it also cites a path:line. Lower-case prose such as "no
#   longer open" or "reopened" is not read as open. "still open" in
#   history prose ("was still open in round 2") and any other upper-case
#   OPEN (an enum name, "was OPEN") also fail: write the discharge as
#   "true (path:line)".
# A matching row whose ID is not a bare PC-<n> fails closed. The path:line
# must contain a '.' or '/' (src/a.ts:10), so a time like 12:30 does not
# count. A discharge line must name exactly one PC-<n> ID; a line naming two
# discharges neither. No ledger, or a ledger with no rows of the class,
# passes, except for CARRY (see carry_review_ids): a missing ledger fails
# when 06-critic-review.md names a PC-<n> ID with CARRY, every such ID needs
# a ledger row, and every ID whose latest 06 finding is CARRY needs a CARRY
# row. A ledger or 06 file the rule cannot parse fails closed.
final_ledger_discharged() {
  local final="$1" rule="$2" label="$3" want="$4" heading="$5" reject_open="$6"
  local ledger="$trace/06a-findings-ledger.md" ids id section lines norm missing="" open="" bad rows unrecorded="" stale=""
  CARRY_REVIEW_IDS=""; CARRY_LATEST_IDS=""
  if [ "$label" = CARRY ]; then carry_review_ids || { rule_bad "$rule" "$CARRY_REVIEW_ERR"; return; }; fi
  if [ ! -e "$ledger" ] && [ ! -L "$ledger" ]; then
    [ -z "$CARRY_REVIEW_IDS" ] || { rule_bad "$rule" "06-critic-review.md names a PC-<n> ID with CARRY but 06a-findings-ledger.md is missing: record the findings ledger so its CARRY IDs are checked"; return; }
    rule_ok "$rule"; return
  fi
  trace_path_safe "$ledger" file || { rule_bad "$rule" "unsafe 06a-findings-ledger.md"; return; }
  ids="$(set -o pipefail; ledger_class_ids "$ledger" "$want")" || { rule_bad "$rule" "could not parse 06a-findings-ledger.md"; return; }
  bad="$(grep '^BAD:' <<< "$ids" || true)"
  if [ -n "$bad" ]; then rule_bad "$rule" "$label row(s) in 06a-findings-ledger.md without a bare PC-<n> ID: $(printf '%s' "$bad" | tr '\n' ' ')"; return; fi
  if [ -n "$CARRY_REVIEW_IDS" ]; then
    rows="$(set -o pipefail; normalize_terminal_cr "$ledger" | awk -F'|' 'function fenceop(l,   t, c, k) { if (l ~ /^(    |\t)/) return 0; t = l; sub(/^ */, "", t); c = substr(t, 1, 1); if (c != "`" && c != "~") return 0; k = 0; while (substr(t, k + 1, 1) == c) k++; if (k < 3) return 0; fc_try = c; fl_try = k; rest_try = substr(t, k + 1); if (c == "`" && index(rest_try, "`")) return 0; return 1 } fenceop($0) { if (!fence) { fence = 1; fc = fc_try; fl = fl_try; next } if (fc_try == fc && fl_try >= fl && rest_try ~ /^[ \t]*$/) { fence = 0; next } } !fence && /^[ \t]*\|/ { id=$2; n = NF; if ($n ~ /^[ \t]*$/) n--; st=$n; gsub(/[`*_]/, "", id); gsub(/[`*_~]/, "", st); gsub(/^[ \t]+|[ \t]+$/, "", id); gsub(/^[ \t]+|[ \t]+$/, "", st); if (n - 1 < 6 && toupper(st) !~ /^(OPEN|CLOSED|REOPENED)([^A-Z]|$)/) next; if (id ~ /^PC-[0-9]+$/) print id } END { if (fence) exit 3 }' | sort -u)" || { rule_bad "$rule" "could not parse 06a-findings-ledger.md"; return; }
    while IFS= read -r id; do grep -Fxq -- "$id" <<< "$rows" || unrecorded="$unrecorded $id"; done <<< "$CARRY_REVIEW_IDS"
    [ -z "$unrecorded" ] || { rule_bad "$rule" "06-critic-review.md names CARRY on a line with ID(s) that have no row in 06a-findings-ledger.md (record every round's findings, the approving round included):$unrecorded"; return; }
  fi
  if [ -n "$CARRY_LATEST_IDS" ]; then
    while IFS= read -r id; do grep -Fxq -- "$id" <<< "$ids" || stale="$stale $id"; done <<< "$CARRY_LATEST_IDS"
    [ -z "$stale" ] || { rule_bad "$rule" "06-critic-review.md classes ID(s) CARRY in their latest finding but no 06a-findings-ledger.md row for them is CARRY (update the class cell to the critic's latest class):$stale"; return; }
  fi
  [ -n "$ids" ] || { rule_ok "$rule"; return; }
  section="$(normalize_terminal_cr "$final" | H="$heading" awk '$0 == ENVIRON["H"] { on=1; next } /^## / { on=0 } on')"
  while IFS= read -r id; do
    lines="$(grep -E "(^|[^A-Za-z0-9-])${id}([^A-Za-z0-9-]|\$)" <<< "$section" || true)"
    if [ "$reject_open" = yes ]; then
      norm="$(tr -d '*_`' <<< "$lines" | sed -E -e 's/(^|[^A-Za-z0-9-])[Cc][Aa][Nn]([[:space:]]+|-)[Nn][Oo][Tt]([[:space:]]+[Ss][Tt][Ii][Ll][Ll][[:space:]])/\1cannot\3/g' -e 's/(^|[^A-Za-z0-9-])[Nn][Oo][Tt][[:space:]]+[Ss][Tt][Ii][Ll][Ll][[:space:]]+[Oo][Pp][Ee][Nn]/\1resolved/g')"
      if grep -Eiq '(^|[^A-Za-z])(still[[:space:]]+open([^A-Za-z-]|-([[:space:]]|$)|$)|open[[:space:]]*(:|\||-([[:space:]]|$))|\|[[:space:]]*open[[:space:]]*$|not[[:space:]]+(yet[[:space:]]+)?true|status[[:space:]]*[:=|][[:space:]]*open([^A-Za-z0-9-]|$))' <<< "$norm" \
        || grep -Eq '(^|[^A-Za-z0-9])OPEN([^A-Za-z0-9-]|-([[:space:]]|$)|$)' <<< "$norm"; then open="$open $id"; continue; fi
    fi
    grep -Ev 'PC-[0-9]+.*PC-[0-9]+' <<< "$lines" | grep -Eq '[A-Za-z0-9_-]*[./][A-Za-z0-9_./-]*:[0-9]+' || missing="$missing $id"
  done <<< "$ids"
  if [ -z "$missing" ] && [ -z "$open" ]; then rule_ok "$rule"; return; fi
  rule_bad "$rule" "$label ID(s) under $heading in 09-final-critic.md:${missing:+ without a discharging path:line:$missing}${open:+ marked open:$open}"
}
# Phase 3 progress check (references/critic-gate.md "Progress check"): every
# "## Round N" with N >= 2 in 06-critic-review.md (a heading suffix such as
# "## Round 2 (delta)" is allowed; a round number may appear only once, and a
# heading such as "## Round 2 responses" is not a round heading) must
# carry the critic's "progress:" line with a non-empty body: the first line in
# that round's section, up to the next "## Round" heading, that starts with
# "progress:" (case-insensitive) once list markers, blockquote markers,
# numbering, emphasis and backticks are removed. That line must be copied
# verbatim under the "## Progress" section of 06a-findings-ledger.md (lines
# normalized the same way). After the copied text the line may hold only the
# CONVERGING/STALLED result (optionally after "->", "=>", "|", "-", ":", "(",
# ",", an em dash or an arrow), so
# a copy that extends the text ("open=1" vs "open=10", or extra fields) does
# not count. Two rounds with the same progress text need two copies. Round 1
# is never judged. A trace with rounds 2+ but no 06a-findings-ledger.md
# predates the ledger protocol: WARN, not FAIL (same precedent as the
# claim-recorded gate); a trace that has a ledger is held to the rule.
plan_progress_recorded() {
  local review="$trace/06-critic-review.md" ledger="$trace/06a-findings-ledger.md" rounds section n pstate text seen="" need have missing="" value carried_first=0
  # At protocol 3.2.0 the first round after a carried prefix is treated like round 1 (critic-gate.md), so it needs no progress: line.
  if [ "$protocol_320" -eq 1 ]; then
    value="$(state_value rounds-carried)"
    if [[ $value =~ ^([1-9][0-9]*)\ from\ [a-z0-9-]+$ ]]; then carried_first=$((BASH_REMATCH[1] + 1)); fi
  fi
  rounds="$(normalize_terminal_cr "$review" | awk -v skip="$carried_first" '
    function norm(l) { gsub(/[*`]/, "", l); sub(/^[-+> \t]*/, "", l); sub(/^[0-9]+[.)][ \t]*/, "", l); sub(/[ \t]+$/, "", l); return l }
    /^## Round [0-9]+([ \t]*\(.*\))?[ \t]*$/ { cur = $3 + 0; if (cur >= 2 && cur != skip) { if (cur in seen) dup[cur] = 1; else order[++k] = cur; seen[cur] = 1 } next }
    cur >= 2 && !(cur in got) { l = norm($0); if (tolower(substr(l, 1, 9)) == "progress:") { body = substr(l, 10); sub(/^[ \t]+/, "", body); got[cur] = (body == "") ? "" : "progress: " body; empty[cur] = (body == "") } }
    END { for (i = 1; i <= k; i++) { r = order[i]; st = (r in dup) ? "DUP" : !(r in got) ? "NONE" : empty[r] ? "EMPTY" : "OK"; print r "\t" st "\t" got[r] } }')"
  [ -n "$rounds" ] || { rule_ok plan-progress-recorded; return; }
  if [ ! -e "$ledger" ] && [ ! -L "$ledger" ]; then echo "WARN plan-progress-recorded: 06-critic-review.md has round 2 or later but no 06a-findings-ledger.md (trace predates the findings ledger)"; return; fi
  trace_path_safe "$ledger" file || { rule_bad plan-progress-recorded "unsafe 06a-findings-ledger.md"; return; }
  section="$(normalize_terminal_cr "$ledger" | awk '/^## Progress([ \t]|$)/ { on=1; next } /^## / { on=0 } on { gsub(/[*`]/, ""); print }')"
  while IFS=$'\t' read -r n pstate text; do
    [ -n "$n" ] || continue
    case "$pstate" in
      DUP) missing="$missing round-$n(duplicate ## Round $n heading in 06-critic-review.md)"; continue ;;
      NONE) missing="$missing round-$n(no progress: line in 06-critic-review.md)"; continue ;;
      EMPTY) missing="$missing round-$n(empty progress: line in 06-critic-review.md)"; continue ;;
    esac
    seen="$seen$text"$'\n'
    need="$(grep -cxF -- "$text" <<< "$seen" || true)"
    have="$(T="$text" awk '{ t = ENVIRON["T"]; s = $0; sub(/^[-+> \t]*/, "", s); sub(/^[0-9]+[.)][ \t]*/, "", s); i = index(tolower(s), tolower(t)); if (i != 1) next; r = tolower(substr(s, i + length(t))); sub(/^[ \t]+/, "", r); sub(/[ \t]+$/, "", r); if (r == "" || r ~ /^(->|=>|\||-|:|,|—|→)?[ \t]*(converging|stalled)[ \t.]*$/ || r ~ /^\([ \t]*(converging|stalled)[ \t]*\)[ \t.]*$/) c++ } END { print c + 0 }' <<< "$section")"
    [ "${have:-0}" -ge "${need:-1}" ] || missing="$missing round-$n"
  done <<< "$rounds"
  [ -z "$missing" ] && rule_ok plan-progress-recorded || rule_bad plan-progress-recorded "progress: line(s) not copied verbatim under ## Progress in 06a-findings-ledger.md:$missing"
}
# plan-owner-line: every "## Round N" of 06-critic-review.md carries a
# non-empty "OWNER:" line (critic-gate.md findings template: "OWNER: <the one
# question only the owner can answer>" or "OWNER: None"), so an owner question
# cannot be dropped by leaving the line out. Emphasis, backticks and list,
# blockquote or numbering markers are ignored. Round headings may carry
# trailing whitespace. A code fence opens on ``` or ~~~ indented at most
# three spaces (a backtick opener whose info string holds a backtick is
# inline code, not a fence) and closes only on the same character, at
# least the opener's length, with nothing after it but whitespace. Lines
# inside a fence do not count; an unclosed fence, or a round heading inside
# a fence (which the other phase 3 rules still read as a round), fails the
# rule. Lines under a "## Round N <suffix>" heading
# that is not a round (such as "## Round 1 responses") do not count, up to
# the next "## " heading. Best effort: an OWNER: line quoted in prose, or
# under any other later "## " heading, still counts. A trace without
# 06a-findings-ledger.md predates the line and only gets a WARN; a new
# round-1 trace with no findings has no ledger either, and cannot be told
# apart from a legacy one, so it gets the same WARN.
plan_owner_line() {
  local review="$trace/06-critic-review.md" ledger="$trace/06a-findings-ledger.md" missing
  local out problems msg
  out="$(normalize_terminal_cr "$review" | awk '
    function norm(l) { gsub(/[*`]/, "", l); sub(/^[-+> \t]*/, "", l); sub(/^[0-9]+[.)][ \t]*/, "", l); sub(/[ \t]+$/, "", l); return l }
    /^(   |  | )?(```|~~~)/ { s = $0; sub(/^ +/, "", s); c = substr(s, 1, 1); n = 0; while (substr(s, n + 1, 1) == c) n++; r = substr(s, n + 1)
      if (!fence) { if (c == "`" && index(r, "`")) next; fence = 1; fc = c; fl = n; next }
      if (c == fc && n >= fl && r ~ /^[ \t]*$/) { fence = 0; next } }
    fence { if ($0 ~ /^## Round [0-9]+([ \t]*\(.*\))?[ \t]*$/) fround = 1; next }
    /^## Round [0-9]+([ \t]*\(.*\))?[ \t]*$/ { order[++k] = $3 + 0; off = 0; next }
    /^## Round [0-9]+/ { off = 1; next }
    /^## / { off = 0 }
    k && !off { l = norm($0); if (tolower(substr(l, 1, 6)) == "owner:") { b = substr(l, 7); sub(/^[ \t]+/, "", b); if (b != "") got[k] = 1 } }
    END { for (i = 1; i <= k; i++) if (!(i in got)) printf " round-%d", order[i]
      if (fence) printf "|unclosed code fence"; if (fround) printf "|## Round heading inside a code fence" }')"
  missing="${out%%|*}"; problems=""
  [ "$out" = "$missing" ] || problems="${out#*|}"
  [ -n "$out" ] || { rule_ok plan-owner-line; return; }
  msg=""
  [ -z "$missing" ] || msg="no non-empty OWNER: line in 06-critic-review.md for$missing"
  [ -z "$problems" ] || msg="${msg:+$msg; }${problems//|/; } in 06-critic-review.md"
  if [ ! -e "$ledger" ] && [ ! -L "$ledger" ]; then echo "WARN plan-owner-line: $msg (trace predates the findings ledger)"; return; fi
  rule_bad plan-owner-line "$msg"
}

# ---------------------------------------------------------------------------
# Protocol 3.2.0 plan-critic loop rules (references/critic-gate.md "Progress
# check", "Escalation ladder" and "After APPROVE").
#
# Round history: the live 06-critic-review.md holds the latest raw critic reply
# (one "## Round N" heading); each earlier round K of this trace is kept as
# 06-critic-review-round<K>.md, one raw reply per file. A trace whose earlier
# rounds ran under another slug records "rounds-carried: <n> from <slug>" in
# state.md; its rounds start at n+1, that first round is treated like round 1
# (not judged; its BLOCKING and BOOKKEEPING finding lines give the base open
# count and open set), and its findings ledger starts fresh (IDs restart at
# PC-1). The reader runs at protocol 3.2.0 only; plan_progress_recorded keeps
# reading the live file alone at every protocol.
#
# ladder_compute is the one implementation of the label, open-set, consult,
# check-age and grant logic. phase 3 (plan_ladder_rules), the `ladder`
# subcommand and record-round.sh (through `ladder --reply`) all consume its
# output; none of them recomputes it.
# ---------------------------------------------------------------------------
ROUND_HEADING_AWK='{ sub(/\r$/, "", $0) } /^## Round [0-9]+([ \t]*\(.*\))?[ \t]*$/ { print $3 + 0 }'

# One pass over the round files given as arguments. ENVIRON["LADDER_ROUNDS"]
# lists the round number of each argument in order. For each round it prints
#   ROUND <k> <OK|BAD> <verdict or ->   PROG <k> <progress body>
#   FIND <k> <id> <class>                HEADERR <k> <heading count> <number>
# Only lines after the file's first round heading count. The progress line is
# the first line starting with "progress:" after list, blockquote, numbering,
# emphasis and backtick markers are removed (the plan_progress_recorded
# normalization). A finding line is "PC-<n> | <CLASS> | ..." (an optional
# "- " or "+ " list marker), CLASS one of BLOCKING, BOOKKEEPING, CARRY,
# TRACE_RECORD or MINOR, optionally followed by non-word text such as
# "CARRY (4.5: ...)"; the last line for an ID wins.
ROUND_SCAN_AWK='
  BEGIN { n = split(ENVIRON["LADDER_ROUNDS"], rk, " "); for (i = 1; i < ARGC; i++) fidx[ARGV[i]] = i }
  function norm(l) { gsub(/[*`]/, "", l); gsub(/\t/, " ", l); sub(/^[-+> ]*/, "", l); sub(/^[0-9]+[.)] */, "", l); sub(/ +$/, "", l); return l }
  { sub(/\r$/, "", $0); f = fidx[FILENAME] }
  /^## Round [0-9]+([ \t]*\(.*\))?[ \t]*$/ { hc[f]++; if (hc[f] == 1) hv[f] = $3 + 0; seen[f] = 1; next }
  !seen[f] { next }
  /^## Verdict[ \t]*$/ { inv[f] = 1; next }
  /^## / { inv[f] = 0 }
  inv[f] && !(f in vd) {
    l = $0; sub(/^[ \t]+/, "", l); sub(/[ \t]+$/, "", l); sub(/^Verdict: /, "", l)
    if (l ~ /^(APPROVE|NEEDS_REVISION|BLOCKED|DISAPPROVED|REJECTED)$/) vd[f] = l
  }
  !(f in pg) { l = norm($0); if (tolower(substr(l, 1, 9)) == "progress:") { b = substr(l, 10); sub(/^ +/, "", b); pg[f] = b } }
  {
    l = $0; gsub(/[*`]/, "", l); sub(/^[ \t]*([-+][ \t]+)?/, "", l)
    if (l ~ /^PC-[0-9]+[ \t]*\|/) {
      split(l, c, "|"); id = c[1]; gsub(/[ \t]/, "", id); k = c[2]; sub(/^[ \t]+/, "", k)
      if (match(k, /^(BLOCKING|BOOKKEEPING|CARRY|TRACE_RECORD|MINOR)/)) {
        w = substr(k, 1, RLENGTH); r = substr(k, RLENGTH + 1)
        if (r == "" || r ~ /^[^A-Za-z0-9_]/) { if (!((f, id) in cls)) { nf[f]++; fid[f, nf[f]] = id }; cls[f, id] = w }
      }
    }
  }
  END {
    for (i = 1; i <= n; i++) {
      k = rk[i]
      if (hc[i] != 1 || hv[i] != k + 0) { printf "HEADERR\t%d\t%d\t%d\n", k, hc[i] + 0, hv[i] + 0; printf "ROUND\t%d\tBAD\t-\n", k; continue }
      printf "ROUND\t%d\tOK\t%s\n", k, ((i in vd) ? vd[i] : "-")
      if (i in pg) printf "PROG\t%d\t%s\n", k, pg[i]
      for (j = 1; j <= nf[i]; j++) printf "FIND\t%d\t%s\t%s\n", k, fid[i, j], cls[i, fid[i, j]]
    }
  }
'

# One pass over 06a-findings-ledger.md (CR already stripped). Prints
#   CONSULT <K> <1 when approach: and residual: lines are present> <IDs named>
#     for each "## Consult (round K..." section (to the next "## " heading);
#   GRANT <a> <b> <option> and QUOTE <owner words> for each well-formed
#     "owner-grant: rounds=<a>-<b> option=<a|b|c|d> ask=<id> quote="<words>""
#     line under "## Owner grants", GRANTBAD <line> for a malformed one;
#   REC <line> for each non-empty line under "## Progress" (normalized like
#     plan_progress_recorded); DESIGN <M> for each "## Design amendment (round M)".
LEDGER_SCAN_AWK='
  function norm(l) { gsub(/[*`]/, "", l); gsub(/\t/, " ", l); sub(/^[-+> ]*/, "", l); sub(/^[0-9]+[.)] */, "", l); sub(/ +$/, "", l); return l }
  function flush() { if (cs) printf "CONSULT\t%d\t%d\t%s\n", ck, ((ap && rs) ? 1 : 0), ids; cs = 0 }
  { sub(/\r$/, "", $0) }
  /^## / {
    flush(); sec = ""
    if ($0 ~ /^## Consult \(round [0-9]+/) { t = $0; sub(/^## Consult \(round /, "", t); sub(/[^0-9].*$/, "", t); cs = 1; ck = t + 0; ap = 0; rs = 0; ids = "" }
    else if ($0 ~ /^## Owner grants[ \t]*$/) sec = "G"
    else if ($0 ~ /^## Progress([ \t]|$)/) sec = "P"
    else if ($0 ~ /^## Design amendment \(round [0-9]+\)[ \t]*$/) { t = $0; sub(/^## Design amendment \(round /, "", t); sub(/\).*$/, "", t); printf "DESIGN\t%d\n", t + 0 }
    next
  }
  cs {
    l = norm($0)
    if (l ~ /^approach: (RIGHT|WRONG) - [^ ]/) ap = 1
    if (l ~ /^residual: [^ ]/) rs = 1
    s = $0
    while (match(s, /PC-[0-9]+/)) {
      p = (RSTART > 1) ? substr(s, RSTART - 1, 1) : ""
      if (p !~ /[A-Za-z0-9_-]/) ids = ids " " substr(s, RSTART, RLENGTH)
      s = substr(s, RSTART + RLENGTH)
    }
    next
  }
  sec == "P" { l = norm($0); if (l != "") printf "REC\t%s\n", l; next }
  sec == "G" {
    l = $0; gsub(/\t/, " ", l); sub(/^ *([-*+] +)?/, "", l); sub(/ +$/, "", l)
    if (substr(l, 1, 12) != "owner-grant:") next
    if (l ~ /^owner-grant: rounds=[0-9]+-[0-9]+ option=[abcd] ask=[A-Za-z0-9_.:-]+ quote=".+"$/) {
      split(l, g, " "); r = substr(g[2], 8); a = r; sub(/-.*$/, "", a); b = r; sub(/^[0-9]+-/, "", b)
      q = l; sub(/^owner-grant: rounds=[0-9]+-[0-9]+ option=[abcd] ask=[A-Za-z0-9_.:-]+ quote="/, "", q); sub(/"$/, "", q)
      printf "GRANT\t%d\t%d\t%s\n", a + 0, b + 0, substr(g[3], 8, 1)
      printf "QUOTE\t%s\n", q
    } else printf "GRANTBAD\t%s\n", l
    next
  }
  END { flush() }
'

# The ladder engine: reads CFG/ROUND/PROG/FIND records and the ledger records
# above, and prints (tab-separated)
#   APPROVES <rounds>            LABEL <k> <label> <recorded label>
#   OPEN <k> <open IDs>          PSERR <k> <message>       CHECKAGE <k> <checks>
#   UNCONSULTED <k> <IDs>        APPROACH <k> <OK|MISSING|NONE> <checks>
#   ROUND6 <OK|MISSING|NA>       GRANTERR <message>        GRANTCOV <k> <grant|MISSING>
#   LASTGRANT <grant|none> <rounds since its last round>
# Progress grammar: "progress: closed=<list> narrowed=<list> widened=<list>
# reopened=<list> new=<list> new_on_unchanged=<list> open=<n>
# blocking_checks=<list>", fields in this order, a list being comma-separated
# IDs or "none". Labels (critic-gate.md "Progress check"), from the round after
# the first round of the trace on: STALLED when reopened, widened or
# new_on_unchanged is not none, or a check id is in blocking_checks of this
# round and the two before it; otherwise CONVERGING when open is below the
# previous round's open (the first judged round compares with the number of
# BLOCKING and BOOKKEEPING finding lines of the first round's reply), or equal
# to it with a narrowed ID and no new= ID that is BLOCKING or BOOKKEEPING in
# this round's own reply; otherwise STALLED. Classes always come from the
# round's own reply. Open set: Open(first) = BLOCKING and BOOKKEEPING IDs of the
# first reply; Open(N) = Open(N-1) + new= IDs that are BLOCKING or BOOKKEEPING
# in round N + reopened= - closed= + IDs whose finding line in round N is
# BLOCKING or BOOKKEEPING and that are not in closed= (reclassified up) - IDs
# whose finding line in round N has another class.
LADDER_ENGINE_AWK='
  function bbk(c) { return c == "BLOCKING" || c == "BOOKKEEPING" }
  function trim(s) { sub(/^ +/, "", s); sub(/ +$/, "", s); return s }
  function has(s, id) { return index(" " s " ", " " id " ") > 0 }
  function add(s, id) { return has(s, id) ? s : trim(s " " id) }
  function del(s, id,   t, i) { t = " " s " "; i = index(t, " " id " "); if (!i) return s; return trim(substr(t, 1, i) substr(t, i + length(id) + 2)) }
  function csv(s) { s = trim(s); if (s == "") return "none"; gsub(/ +/, ",", s); return s }
  function cnt(s,   a) { s = trim(s); return (s == "") ? 0 : split(s, a, " ") }
  function parse(k,   n, a, i, key, val) {
    n = split(pg[k], a, " ")
    if (n != 8) return 0
    for (i = 1; i <= 8; i++) {
      key = names[i]
      if (substr(a[i], 1, length(key) + 1) != key "=") return 0
      val = substr(a[i], length(key) + 2)
      if (key == "open") { if (val !~ /^[0-9]+$/) return 0; po[k] = val + 0; continue }
      if (val == "none") { pf[k, key] = ""; continue }
      if (key == "blocking_checks") { if (val !~ /^[A-Za-z0-9_.:-]+(,[A-Za-z0-9_.:-]+)*$/) return 0 }
      else if (val !~ /^PC-[0-9]+(,PC-[0-9]+)*$/) return 0
      gsub(/,/, " ", val); pf[k, key] = val
    }
    return 1
  }
  # The k-th round with a given progress text pairs with the k-th copy of it
  # under ## Progress whose remainder is empty or only the result word.
  function reclabel(t,   i, r, rest, seen, want, w) {
    want = ++occ[t]; seen = 0
    for (i = 1; i <= nrec; i++) {
      r = rec[i]
      if (index(tolower(r), tolower(t)) != 1) continue
      rest = tolower(substr(r, length(t) + 1)); sub(/^[ \t]+/, "", rest); sub(/[ \t]+$/, "", rest)
      if (rest == "") w = "NONE"
      else if (rest ~ /^(->|=>|\||-|:|,|—|→)?[ \t]*(converging|stalled)[ \t.]*$/ || rest ~ /^\([ \t]*(converging|stalled)[ \t]*\)[ \t.]*$/) w = (index(rest, "converging") ? "CONVERGING" : "STALLED")
      else continue
      if (++seen == want) return w
    }
    return "MISSING"
  }
  function pserr(k, m) { printf "PSERR\t%d\t%s\n", k, m }
  BEGIN { split("closed narrowed widened reopened new new_on_unchanged open blocking_checks", names, " ") }
  $1 == "CFG" { cfg[$2] = $3; next }
  $1 == "ROUND" { st[$2 + 0] = $3; vd[$2 + 0] = $4; next }
  $1 == "PROG" { pg[$2 + 0] = $3; next }
  $1 == "FIND" { k = $2 + 0; if (!((k, $3) in cl)) { nf[k]++; fid[k, nf[k]] = $3 }; cl[k, $3] = $4; next }
  $1 == "CONSULT" { nc++; ck[nc] = $2 + 0; cap[nc] = $3 + 0; cids[nc] = " " $4 " "; next }
  $1 == "GRANT" { ng++; ga[ng] = $2 + 0; gb[ng] = $3 + 0; gopt[ng] = $4; next }
  $1 == "GRANTBAD" { bad[++nbad] = $2; next }
  $1 == "REC" { rec[++nrec] = $2; next }
  END {
    start = cfg["start"] + 0; last = cfg["last"] + 0; ccmin = cfg["ccmin"] + 0
    ap = ""; for (k = start; k <= last; k++) if (vd[k] == "APPROVE") ap = add(ap, k)
    printf "APPROVES\t%s\n", csv(ap)
    open = ""
    for (j = 1; j <= nf[start]; j++) { id = fid[start, j]; if (bbk(cl[start, id])) open = add(open, id) }
    prev = cnt(open); prevok = (st[start] == "OK")
    if (start <= last) { printf "LABEL\t%d\tNOT_JUDGED\t-\n", start; printf "OPEN\t%d\t%s\n", start, csv(open) }
    for (k = start + 1; k <= last; k++) {
      lab = ""
      if (st[k] != "OK") { pserr(k, "round data is missing or unreadable"); lab = "ERROR" }
      else if (!(k in pg)) { pserr(k, "no progress: line in the round reply"); lab = "ERROR" }
      else if (!parse(k)) { pserr(k, "progress: line does not match the protocol 3.2.0 grammar"); lab = "ERROR" }
      if (lab == "ERROR") { lbl[k] = "ERROR"; oset[k] = open; printf "LABEL\t%d\tERROR\t-\n", k; printf "OPEN\t%d\t%s\n", k, csv(open); prevok = 0; continue }
      pok[k] = 1
      newbbk = 0; n = split(pf[k, "new"], a, " ")
      for (i = 1; i <= n; i++) {
        if (!((k, a[i]) in cl)) pserr(k, "new= ID " a[i] " has no finding line in the round reply")
        else if (bbk(cl[k, a[i]])) newbbk = 1
      }
      chk = ""
      if (pok[k - 1] && pok[k - 2]) {
        n = split(pf[k, "blocking_checks"], a, " ")
        for (i = 1; i <= n; i++) if (has(pf[k - 1, "blocking_checks"], a[i]) && has(pf[k - 2, "blocking_checks"], a[i])) chk = add(chk, a[i])
      }
      if (chk != "") printf "CHECKAGE\t%d\t%s\n", k, csv(chk)
      cage[k] = chk
      if (pf[k, "reopened"] != "" || pf[k, "widened"] != "" || pf[k, "new_on_unchanged"] != "" || chk != "") lab = "STALLED"
      else if (!prevok) { lab = "ERROR"; pserr(k, "the previous round open count is unknown") }
      else if (po[k] < prev || (po[k] == prev && pf[k, "narrowed"] != "" && !newbbk)) lab = "CONVERGING"
      else lab = "STALLED"
      n = split(pf[k, "new"], a, " "); for (i = 1; i <= n; i++) if (((k, a[i]) in cl) && bbk(cl[k, a[i]])) open = add(open, a[i])
      n = split(pf[k, "reopened"], a, " "); for (i = 1; i <= n; i++) open = add(open, a[i])
      n = split(pf[k, "closed"], a, " "); for (i = 1; i <= n; i++) open = del(open, a[i])
      for (j = 1; j <= nf[k]; j++) { id = fid[k, j]; if (bbk(cl[k, id]) && !has(pf[k, "closed"], id)) open = add(open, id) }
      for (j = 1; j <= nf[k]; j++) { id = fid[k, j]; if (!bbk(cl[k, id])) open = del(open, id) }
      oset[k] = open; lbl[k] = lab
      printf "LABEL\t%d\t%s\t%s\n", k, lab, reclabel("progress: " pg[k])
      printf "OPEN\t%d\t%s\n", k, csv(open)
      prev = po[k]; prevok = 1
    }
    for (k = start + 1; k < last; k++) {
      if (lbl[k] != "STALLED") continue
      n = split(oset[k], a, " "); miss = ""
      for (i = 1; i <= n; i++) {
        found = 0
        for (c = 1; c <= nc; c++) if (ck[c] <= k && index(cids[c], " " a[i] " ")) { found = 1; break }
        if (!found) miss = add(miss, a[i])
      }
      if (miss != "") printf "UNCONSULTED\t%d\t%s\n", k, csv(miss)
      if (cage[k] != "") {
        best = 0; for (c = 1; c <= nc; c++) if (ck[c] <= k && ck[c] > best) best = ck[c]
        good = 0; for (c = 1; c <= nc; c++) if (ck[c] == best && cap[c]) good = 1
        printf "APPROACH\t%d\t%s\t%s\n", k, ((best == 0) ? "NONE" : (good ? "OK" : "MISSING")), csv(cage[k])
      }
    }
    if (last >= 7) {
      r6 = (ccmin >= 1 && ccmin <= 6)
      for (c = 1; c <= nc; c++) if (ck[c] >= 1 && ck[c] <= 6) r6 = 1
      printf "ROUND6\t%s\n", (r6 ? "OK" : "MISSING")
    } else print "ROUND6\tNA"
    for (i = 1; i <= nbad; i++) printf "GRANTERR\tmalformed owner-grant line under ## Owner grants: %s\n", bad[i]
    for (g = 1; g <= ng; g++) {
      gv[g] = 0
      if (ga[g] < 1 || gb[g] < ga[g]) printf "GRANTERR\towner-grant rounds=%d-%d is not an ascending round range\n", ga[g], gb[g]
      else if (gb[g] - ga[g] + 1 > 4) printf "GRANTERR\towner-grant rounds=%d-%d covers more than four rounds\n", ga[g], gb[g]
      else gv[g] = 1
    }
    for (g = 1; g <= ng; g++) for (h = g + 1; h <= ng; h++)
      if (gv[g] && gv[h] && ga[g] <= gb[h] && ga[h] <= gb[g]) printf "GRANTERR\towner-grant rounds=%d-%d overlaps rounds=%d-%d\n", ga[g], gb[g], ga[h], gb[h]
    for (k = start; k <= last; k++) {
      if (k <= 12) continue
      cov = ""; for (g = 1; g <= ng; g++) if (gv[g] && ga[g] <= k && k <= gb[g]) cov = ga[g] "-" gb[g] " option=" gopt[g]
      printf "GRANTCOV\t%d\t%s\n", k, ((cov == "") ? "MISSING" : cov)
    }
    lastb = 0; lg = 0; for (g = 1; g <= ng; g++) if (gv[g] && gb[g] > lastb) { lastb = gb[g]; lg = g }
    if (lg) printf "LASTGRANT\t%d-%d option=%s\t%d\n", ga[lg], gb[lg], gopt[lg], ((last > lastb) ? last - lastb : 0)
    else print "LASTGRANT\tnone\t-"
  }
'

LADDER_OK=1; LADDER_RC_ERR=""; LADDER_CC_ERR=""; LADDER_REPLY_ERR=""; LADDER_OUT=""; LADDER_RECORDS=""
LADDER_START=1; LADDER_LAST=0; LADDER_LIVE=""; LADDER_REPLY_ROUND=""; LADDER_CARRIED=0; LADDER_CARRIED_FROM=""
# ladder_compute [<reply path>]: build the round records of this trace (and of
# one not-yet-recorded reply) and run the engine. Sets LADDER_OUT; problems
# with the round history go to LADDER_RC_ERR (plan-rounds-complete), with
# consults-carried to LADDER_CC_ERR, with the reply to LADDER_REPLY_ERR.
# LADDER_OK=0 means the history could not be read at all.
ladder_compute() {
  local reply="${1:-}" live="$trace/06-critic-review.md" ledger="$trace/06a-findings-ledger.md"
  local count value carried=0 start n k f heads records="" cc_min=0 r scan missing="" last tag hc hv
  local files=() rounds=()
  LADDER_OK=1; LADDER_RC_ERR=""; LADDER_CC_ERR=""; LADDER_REPLY_ERR=""; LADDER_OUT=""; LADDER_RECORDS=""
  LADDER_START=1; LADDER_LAST=0; LADDER_LIVE=""; LADDER_REPLY_ROUND=""; LADDER_CARRIED=0; LADDER_CARRIED_FROM=""
  count="$(state_key_count rounds-carried)"
  if [ "$count" -gt 1 ]; then LADDER_RC_ERR=" state.md rounds-carried must appear at most once"; LADDER_OK=0; return 0; fi
  if [ "$count" -eq 1 ]; then
    value="$(state_value rounds-carried)"
    if [[ $value =~ ^([1-9][0-9]*)\ from\ ([a-z0-9-]+)$ ]]; then
      carried="${BASH_REMATCH[1]}"; LADDER_CARRIED_FROM="${BASH_REMATCH[2]}"
    else
      LADDER_RC_ERR=" state.md rounds-carried must be '<n> from <slug>'"; LADDER_OK=0; return 0
    fi
  fi
  LADDER_CARRIED="$carried"; start=$((carried + 1)); LADDER_START="$start"
  count="$(state_key_count consults-carried)"
  if [ "$count" -gt 1 ]; then
    LADDER_CC_ERR=" state.md consults-carried must appear at most once"
  elif [ "$count" -eq 1 ]; then
    value="$(state_value consults-carried)"
    if [[ $value =~ ^([1-9][0-9]*(,[1-9][0-9]*)*)\ from\ ([a-z0-9-]+)$ ]]; then
      for r in ${BASH_REMATCH[1]//,/ }; do
        if [ "$r" -gt "$carried" ]; then
          LADDER_CC_ERR="$LADDER_CC_ERR consults-carried round $r is not a carried round (rounds-carried: $carried)"
        elif [ "$cc_min" -eq 0 ] || [ "$r" -lt "$cc_min" ]; then
          cc_min="$r"
        fi
      done
    else
      LADDER_CC_ERR=" state.md consults-carried must be '<comma list of round numbers> from <slug>'"
    fi
  fi
  if trace_path_safe "$live" file; then
    heads="$(awk "$ROUND_HEADING_AWK" "$live")"
    count="$(printf '%s\n' "$heads" | grep -c . || true)"
    if [ "$count" -ne 1 ]; then
      LADDER_RC_ERR="$LADDER_RC_ERR 06-critic-review.md holds $count ## Round headings; at protocol 3.2.0 it holds the latest round only and each earlier round K is archived as 06-critic-review-round<K>.md"
      LADDER_OK=0; return 0
    fi
    n="$heads"; LADDER_LIVE="$n"
    if [ "$n" -lt "$start" ]; then
      LADDER_RC_ERR="$LADDER_RC_ERR live round $n is not above rounds-carried $carried"; LADDER_OK=0; return 0
    fi
  elif [ -n "$reply" ]; then
    n=$((start - 1))
  else
    LADDER_RC_ERR="$LADDER_RC_ERR 06-critic-review.md is missing or unsafe"; LADDER_OK=0; return 0
  fi
  if [ -n "$reply" ]; then
    heads="$(awk "$ROUND_HEADING_AWK" "$reply")"
    count="$(printf '%s\n' "$heads" | grep -c . || true)"
    if [ "$count" -ne 1 ]; then LADDER_REPLY_ERR="the reply must hold exactly one ## Round N heading (found $count)"; LADDER_OK=0; return 0; fi
    if [ "$heads" -ne $((n + 1)) ]; then LADDER_REPLY_ERR="the reply is round $heads but the next round of this trace is $((n + 1))"; LADDER_OK=0; return 0; fi
    LADDER_REPLY_ROUND="$heads"
  fi
  for ((k = start; k < n; k++)); do
    f="$trace/06-critic-review-round$k.md"
    if trace_path_safe "$f" file; then
      files+=("$f"); rounds+=("$k")
    else
      records+="ROUND"$'\t'"$k"$'\t'"MISSING"$'\t-\n'; missing="$missing $k"
    fi
  done
  [ -z "$missing" ] || LADDER_RC_ERR="$LADDER_RC_ERR missing round archive 06-critic-review-round<K>.md for K =$missing (live round $n)"
  if [ -n "$LADDER_LIVE" ]; then files+=("$live"); rounds+=("$n"); fi
  if [ -n "$reply" ]; then files+=("$reply"); rounds+=("$LADDER_REPLY_ROUND"); last="$LADDER_REPLY_ROUND"; else last="$n"; fi
  LADDER_LAST="$last"
  scan="$(LADDER_ROUNDS="${rounds[*]+"${rounds[*]}"}" awk "$ROUND_SCAN_AWK" ${files[@]+"${files[@]}"} </dev/null)"
  while IFS=$'\t' read -r tag k hc hv; do
    [ "$tag" = HEADERR ] || continue
    LADDER_RC_ERR="$LADDER_RC_ERR 06-critic-review-round$k.md must hold exactly one ## Round $k heading (found $hc heading(s), first ## Round $hv)"
  done <<< "$scan"
  if [ -e "$ledger" ] || [ -L "$ledger" ]; then
    if ! trace_path_safe "$ledger" file; then LADDER_RC_ERR="$LADDER_RC_ERR unsafe 06a-findings-ledger.md"; LADDER_OK=0; return 0; fi
    records+="$(awk "$LEDGER_SCAN_AWK" "$ledger")"$'\n'
  fi
  LADDER_RECORDS="CFG"$'\t'"start"$'\t'"$start"$'\n'"CFG"$'\t'"last"$'\t'"$last"$'\n'"CFG"$'\t'"ccmin"$'\t'"$cc_min"$'\n'"$records$scan"$'\n'
  LADDER_OUT="$(printf '%s' "$LADDER_RECORDS" | awk -F'\t' "$LADDER_ENGINE_AWK")"
}

# Phase 3, protocol 3.2.0 only: the round-history rules, read from
# ladder_compute (W3/W4 in the convergence plan).
plan_ladder_rules() {
  local msg rule
  [ "$protocol_320" -eq 1 ] || return 0
  ladder_compute ""
  if [ -z "$LADDER_RC_ERR" ]; then rule_ok plan-rounds-complete; else rule_bad plan-rounds-complete "${LADDER_RC_ERR# }"; fi
  if [ "$LADDER_OK" -ne 1 ]; then
    for rule in plan-progress-state plan-consult-recorded plan-breaker-grant plan-consult-approach; do
      rule_bad "$rule" "the round history could not be read (see plan-rounds-complete)"
    done
    return 0
  fi
  msg="$(printf '%s\n' "$LADDER_OUT" | awk -F'\t' '
    $1 == "PSERR" { m = m " round-" $2 "(" $3 ")" }
    $1 == "LABEL" && ($3 == "CONVERGING" || $3 == "STALLED") {
      if ($4 == "MISSING") m = m " round-" $2 "(progress: line not copied under ## Progress in 06a-findings-ledger.md)"
      else if ($4 == "NONE") m = m " round-" $2 "(no label recorded under ## Progress; computed " $3 ")"
      else if ($4 != $3) m = m " round-" $2 "(recorded " $4 ", computed " $3 ")"
    }
    END { print m }')"
  if [ -z "$msg" ]; then rule_ok plan-progress-state; else rule_bad plan-progress-state "${msg# }"; fi
  msg="$(printf '%s\n' "$LADDER_OUT" | awk -F'\t' '
    $1 == "UNCONSULTED" { m = m " round-" $2 " is STALLED and followed by round " ($2 + 1) " but open ID(s) " $3 " are in no ## Consult (round K section with K <= " $2 ";" }
    $1 == "ROUND6" && $2 == "MISSING" { m = m " round 7 or later exists but no ## Consult (round K section with K <= 6 is recorded and no consults-carried round is 6 or lower;" }
    END { print m }')"
  msg="$msg$LADDER_CC_ERR"
  if [ -z "$msg" ]; then rule_ok plan-consult-recorded; else msg="${msg# }"; rule_bad plan-consult-recorded "${msg%;}"; fi
  msg="$(printf '%s\n' "$LADDER_OUT" | awk -F'\t' '
    $1 == "GRANTERR" { m = m " " $2 ";" }
    $1 == "GRANTCOV" && $3 == "MISSING" { m = m " round-" $2 " is past the breaker (round 12) and no owner-grant line under ## Owner grants in 06a-findings-ledger.md covers it;" }
    END { print m }')"
  if [ -z "$msg" ]; then rule_ok plan-breaker-grant; else msg="${msg# }"; rule_bad plan-breaker-grant "${msg%;}"; fi
  msg="$(printf '%s\n' "$LADDER_OUT" | awk -F'\t' '
    $1 == "APPROACH" && $3 != "OK" { m = m " round-" $2 " is STALLED on check(s) " $4 " blocking in three consecutive rounds and is followed by round " ($2 + 1) ", but " (($3 == "NONE") ? "no consult section has K <= " $2 : "the consult section with the greatest K <= " $2 " has no approach: <RIGHT|WRONG> - <reason> and residual: <text or none> lines") ";" }
    END { print m }')"
  if [ -z "$msg" ]; then rule_ok plan-consult-approach; else msg="${msg# }"; rule_bad plan-consult-approach "${msg%;}"; fi
}

# plan-size (WARN only, protocol 3.2.0): 05-fix-plan.md is a current-state
# document; superseded text goes to repro/plan-snapshots/.
plan_size() {
  local plan="$trace/05-fix-plan.md" size
  [ "$protocol_320" -eq 1 ] || return 0
  trace_path_safe "$plan" file || return 0
  size="$(wc -c < "$plan" | tr -d '[:space:]')"
  if [ "${size:-0}" -gt 150000 ]; then
    echo "WARN plan-size: 05-fix-plan.md is $size bytes, over 150000; rewrite it in place as a current-state document and move superseded text to repro/plan-snapshots/"
  else
    rule_ok plan-size
  fi
}

# plan-frozen (phases 3, 4, 4.5, 4.6): when state.md records
# plan-approved-sha256, the raw bytes of 07-approved-plan.md hash to it.
# With the argument "require" (phases 4, 4.5, 4.6) a protocol 3.2.0 trace
# whose 07-approved-plan.md exists must also record both stamp lines, so the
# freeze cannot be skipped by never writing them. Older traces are not checked
# for the stamps: they predate them.
plan_frozen() {
  local plan="$trace/07-approved-plan.md" want actual count rcount
  count="$(state_key_count plan-approved-sha256)"
  if [ "${1:-}" = require ] && [ "$protocol_320" -eq 1 ] && { [ -e "$plan" ] || [ -L "$plan" ]; }; then
    rcount="$(state_key_count plan-approved-round)"
    if [ "$count" -eq 0 ] || [ "$rcount" -eq 0 ]; then
      rule_bad plan-frozen "07-approved-plan.md exists but state.md lacks plan-approved-sha256 or plan-approved-round; at owner approval write both stamp lines (see references/critic-gate.md)"; return 0
    fi
    if [ "$rcount" -ne 1 ] || ! [[ $(state_value plan-approved-round) =~ ^[1-9][0-9]*$ ]]; then
      rule_bad plan-frozen "state.md plan-approved-round must appear once as a positive round number"; return 0
    fi
  fi
  [ "$count" -gt 0 ] || { new_rule_ok plan-frozen; return 0; }
  want="$(state_value plan-approved-sha256)"
  if [ "$count" -ne 1 ] || ! [[ $want =~ ^[0-9a-f]{64}$ ]]; then
    enforce_new_rule plan-frozen "state.md plan-approved-sha256 must appear once as 64 lowercase hex"; return 0
  fi
  if ! trace_path_safe "$plan" file; then
    enforce_new_rule plan-frozen "07-approved-plan.md is missing or unsafe, so plan-approved-sha256 cannot be checked"; return 0
  fi
  if ! actual="$(file_sha256 "$plan")"; then
    enforce_new_rule plan-frozen "could not hash 07-approved-plan.md (sha256sum or shasum is required)"; return 0
  fi
  if [ "$actual" = "$want" ]; then
    new_rule_ok plan-frozen
  else
    enforce_new_rule plan-frozen "07-approved-plan.md sha256 $actual differs from state.md plan-approved-sha256 $want; after owner approval 07 changes only through a design amendment, its re-approval and a restamp of plan-approved-round and plan-approved-sha256"
  fi
}

# plan-round-after-approval (phase 3): every plan-critic round M above
# state.md plan-approved-round has "## Design amendment (round M)" in the
# ledger. At 3.2.0 the rounds are those of this trace up to the live round
# (archives included); below 3.2.0 they are the live file's round headings.
# plan-approved-round must not be above the highest round present (it is not
# checked to name an APPROVE round).
plan_round_after_approval() {
  local approved count heads n m start=1 value rounds="" designs=" " missing="" note=""
  local ledger="$trace/06a-findings-ledger.md"
  count="$(state_key_count plan-approved-round)"
  [ "$count" -gt 0 ] || { new_rule_ok plan-round-after-approval; return 0; }
  approved="$(state_value plan-approved-round)"
  if [ "$count" -ne 1 ] || ! [[ $approved =~ ^[1-9][0-9]*$ ]]; then
    enforce_new_rule plan-round-after-approval "state.md plan-approved-round must appear once as a positive round number"; return 0
  fi
  trace_path_safe "$trace/06-critic-review.md" file || return 0
  heads="$(awk "$ROUND_HEADING_AWK" "$trace/06-critic-review.md")"
  n="$(printf '%s\n' "$heads" | sort -n | tail -n 1)"
  # More than nine digits is above any round and would overflow the test.
  if [ "${#approved}" -gt 9 ] || [ "$approved" -gt "${n:-0}" ]; then
    enforce_new_rule plan-round-after-approval "plan-approved-round $approved is above the highest plan-critic round ${n:-0}"; return 0
  fi
  if [ "$protocol_320" -eq 1 ]; then
    value="$(state_value rounds-carried)"
    if [[ $value =~ ^([1-9][0-9]*)\ from\ [a-z0-9-]+$ ]]; then start=$((BASH_REMATCH[1] + 1)); fi
    if [ -n "$n" ]; then for ((m = start; m <= n; m++)); do rounds="$rounds $m"; done; fi
  else
    rounds="$(printf '%s\n' "$heads" | tr '\n' ' ')"
  fi
  if [ -e "$ledger" ] || [ -L "$ledger" ]; then
    if ! trace_path_safe "$ledger" file; then enforce_new_rule plan-round-after-approval "unsafe 06a-findings-ledger.md"; return 0; fi
    designs=" $(awk "$LEDGER_SCAN_AWK" "$ledger" | awk -F'\t' '$1 == "DESIGN" { printf "%s ", $2 }')"
  fi
  for m in $rounds; do
    [ "$m" -gt "$approved" ] || continue
    case "$designs" in *" $m "*) ;; *) missing="$missing $m" ;; esac
  done
  if [ -z "$missing" ]; then new_rule_ok plan-round-after-approval; return 0; fi
  if trace_path_safe "$trace/08-test-results.md" file; then
    note="; 08-test-results.md exists, so an execution outcome goes to 07a-execution-log.md and a check amendment is an ## Amendment A<n> section with ruling: lines there, never a plan-critic round (critic-gate.md After APPROVE)"
  fi
  enforce_new_rule plan-round-after-approval "plan-critic round(s)$missing are above plan-approved-round $approved with no ## Design amendment (round M) section in 06a-findings-ledger.md$note"
}

# amendment-cycles (phases 3, 4.5): in 07a-execution-log.md, an
# "## Amendment A<n>" section with more than three ruling: lines before its
# first APPROVE carries a "consult: <path>" line after the third ruling and
# before the fourth. A ruling line has the shape "ruling: <APPROVE|
# NEEDS_REVISION> gate=<plan-critic|implementation-review> dispatch:
# subagent_type=<type> invocation=<id>", where <type> is never general,
# general-purpose, explore or Explore (critic-gate.md "Gate agent types").
# Each A<n> heading appears once: a repeated heading would restart the count.
amendment_cycles() {
  local log="$trace/07a-execution-log.md" out
  if [ ! -e "$log" ] && [ ! -L "$log" ]; then new_rule_ok amendment-cycles; return 0; fi
  if ! trace_path_safe "$log" file; then enforce_new_rule amendment-cycles "unsafe 07a-execution-log.md"; return 0; fi
  out="$(awk '
    { sub(/\r$/, "", $0) }
    /^## / {
      sec = ""
      if ($0 ~ /^## Amendment A[0-9]+([ \t]*\(.*\))?[ \t]*$/) {
        # The A<n> token, whether or not a space precedes "(": "A1(x)" and
        # "A1 (x)" are the same section.
        t = substr($0, 14); match(t, /^A[0-9]+/); sec = "A" (substr(t, 2, RLENGTH - 1) + 0)
        if (sec in seen) m = m " " sec "(duplicate ## Amendment heading);"
        seen[sec] = 1; nr = 0; approved = 0; consulted = 0
      }
      else if ($0 ~ /^## Amendment/) m = m " malformed ## Amendment heading: " $0 ";"
      next
    }
    sec == "" { next }
    # Normalize like LEDGER_SCAN_AWK norm(): drop bold/code marks, list and
    # quote markers and list numbers, so "- **ruling:** ..." still counts.
    { l = $0; gsub(/[*`]/, "", l); gsub(/\t/, " ", l); sub(/^[-+> ]*/, "", l); sub(/^[0-9]+[.)] */, "", l); sub(/ +$/, "", l) }
    # A ruling line in another case, spacing or markup ("__ruling:__",
    # "### ruling:", "| ruling: |") is reported, never silently skipped.
    tolower(l) ~ /^[^a-z0-9]*ruling *:/ && l !~ /^ruling:/ { m = m " " sec "(malformed ruling: line);"; next }
    l ~ /^ruling:/ {
      if (l !~ /^ruling: (APPROVE|NEEDS_REVISION) gate=(plan-critic|implementation-review) dispatch: subagent_type=[A-Za-z0-9_.:-]+ invocation=[A-Za-z0-9_.:-]+$/) m = m " " sec "(malformed ruling: line);"
      else if (l ~ / subagent_type=(general|general-purpose|explore|Explore) /) m = m " " sec "(malformed ruling: line);"
      if (approved) next
      if (l ~ /^ruling: APPROVE /) { approved = 1; next }
      nr++
      if (nr == 4 && !consulted) m = m " " sec "(a fourth ruling: before APPROVE with no consult: line after the third);"
      next
    }
    l ~ /^consult:[ \t]*[^ \t]/ { if (nr == 3) consulted = 1; next }
    END { print m }
  ' "$log")"
  if [ -z "$out" ]; then new_rule_ok amendment-cycles; else out="${out# }"; enforce_new_rule amendment-cycles "${out%;}"; fi
}

# pr-owner-grants (phase 5): every owner-grant quote in the ledger appears in
# the "## Owner grants" section of 10-pr-body.md, so each grant is visible
# to the PR reviewer.
pr_owner_grants() {
  local ledger="$trace/06a-findings-ledger.md" body quotes q missing=""
  if [ ! -e "$ledger" ] && [ ! -L "$ledger" ]; then new_rule_ok pr-owner-grants; return 0; fi
  if ! trace_path_safe "$ledger" file; then enforce_new_rule pr-owner-grants "unsafe 06a-findings-ledger.md"; return 0; fi
  quotes="$(awk "$LEDGER_SCAN_AWK" "$ledger" | awk -F'\t' '$1 == "QUOTE" { print substr($0, 7) }')"
  body="$(normalize_terminal_cr "$trace/10-pr-body.md" | awk '{ sub(/\r$/, "", $0) } /^## / { on = ($0 ~ /^## Owner grants[ \t]*$/); next } on')"
  while IFS= read -r q; do
    [ -n "$q" ] || continue
    case "$body" in *"$q"*) ;; *) missing="$missing \"$q\"" ;; esac
  done <<< "$quotes"
  if [ -z "$missing" ]; then new_rule_ok pr-owner-grants
  else enforce_new_rule pr-owner-grants "owner-grant quote(s) from 06a-findings-ledger.md are absent from 10-pr-body.md (list them under ## Owner grants):$missing"; fi
}

# `trace-check.sh ladder --slug <slug> [--reply <path>]`: read-only report of
# the plan-critic loop from ladder_compute. Exit 0 with the report, 1 when the
# round history cannot be read or is incomplete (a history-error line; every
# other line that could be computed is still printed), 2 on a usage or reply
# problem. Stable lines
# (record-round.sh reads trace-dir, live-round, reply-round, reply-progress,
# history-error, label, unconsulted and breaker; history-error carries the
# plan-rounds-complete problems, such as a missing round archive):
#   ladder: trace-dir <dir>            ladder: rounds first=<a> last=<b> total=<b> carried=<n>[ from <slug>]
#   ladder: live-round <N|none>        ladder: reply-round <K>     ladder: reply-progress <line|none>
#   ladder: approve-rounds <list|none> ladder: label round <k> <NOT_JUDGED|CONVERGING|STALLED|ERROR>
#   ladder: open round <k> <IDs|none>  ladder: unconsulted round <k> <IDs>
#   ladder: check-age round <k> <checks>  ladder: approach round <k> MISSING (checks <list>)
#   ladder: round-6-consult <present|MISSING|not-applicable>
#   ladder: breaker round <k> grant <a-b option=<x>|MISSING>
#   ladder: last-grant <a-b option=<x> rounds-since=<n>|none>   ladder: error <message>
#   ladder: history-error <message>
ladder_report() {
  local p="" line
  if [ "$protocol_320" -ne 1 ]; then
    echo "trace-check: ladder reads the protocol 3.2.0 round archives; state.md protocol is ${protocol_value:-missing}" >&2
    return 2
  fi
  if [ -n "$reply" ]; then
    if has_bad_control "$reply"; then echo "trace-check: --reply cannot contain control bytes" >&2; return 2; fi
    p="$(to_shell_path "$reply")"
    case "$p" in /*) ;; *) p="$PWD/$p" ;; esac
    if [ -L "$p" ] || [ ! -f "$p" ] || [ ! -r "$p" ]; then
      echo "trace-check: --reply must be a readable regular file, not a symlink: $reply" >&2; return 2
    fi
  fi
  ladder_compute "$p"
  if [ -n "$LADDER_REPLY_ERR" ]; then echo "trace-check: ladder --reply: $LADDER_REPLY_ERR" >&2; return 2; fi
  echo "ladder: trace-dir $trace"
  echo "ladder: rounds first=$LADDER_START last=$LADDER_LAST total=$LADDER_LAST carried=$LADDER_CARRIED${LADDER_CARRIED_FROM:+ from $LADDER_CARRIED_FROM}"
  echo "ladder: live-round ${LADDER_LIVE:-none}"
  if [ -n "$p" ]; then
    echo "ladder: reply-round $LADDER_REPLY_ROUND"
    line="$(printf '%s\n' "$LADDER_RECORDS" | awk -F'\t' -v k="$LADDER_REPLY_ROUND" '$1 == "PROG" && $2 == k { print "progress: " $3; exit }')"
    echo "ladder: reply-progress ${line:-none}"
  fi
  [ -z "$LADDER_RC_ERR" ] || echo "ladder: history-error${LADDER_RC_ERR}"
  [ -z "$LADDER_CC_ERR" ] || echo "ladder: error${LADDER_CC_ERR}"
  [ "$LADDER_OK" -eq 1 ] || return 1
  printf '%s\n' "$LADDER_OUT" | awk -F'\t' '
    $1 == "APPROVES" { print "ladder: approve-rounds " $2 }
    $1 == "LABEL" { print "ladder: label round " $2 " " $3 }
    $1 == "OPEN" { print "ladder: open round " $2 " " $3 }
    $1 == "PSERR" { print "ladder: error round " $2 ": " $3 }
    $1 == "CHECKAGE" { print "ladder: check-age round " $2 " " $3 }
    $1 == "UNCONSULTED" { print "ladder: unconsulted round " $2 " " $3 }
    $1 == "APPROACH" && $3 != "OK" { print "ladder: approach round " $2 " MISSING (checks " $4 ")" }
    $1 == "ROUND6" { print "ladder: round-6-consult " (($2 == "OK") ? "present" : (($2 == "MISSING") ? "MISSING" : "not-applicable")) }
    $1 == "GRANTERR" { print "ladder: error " $2 }
    $1 == "GRANTCOV" { print "ladder: breaker round " $2 " grant " $3 }
    $1 == "LASTGRANT" { print "ladder: last-grant " (($2 == "none") ? "none" : $2 " rounds-since=" $3) }
  '
  [ -z "$LADDER_RC_ERR" ] || return 1
  return 0
}

phase5() {
  if is_already_fixed; then rule_ok obe-subset; return; fi
  local file="$trace/10-pr-body.md" merge_value pr_head_line pr_head_sha
  check_headings "$file" '## Acceptance Criteria -> Evidence' '## Waivers (or none)'
  trace_path_safe "$file" file || return
  pr_head_line="$(awk '{ sub(/\r$/, "", $0); if ($0 ~ /^PR head: [0-9a-f]{40}$/) { print; exit } }' "$file" 2>/dev/null || true)"
  if [ -z "$pr_head_line" ]; then
    rule_bad pr-head "missing PR head: <40-hex> line"
  else
    pr_head_sha="${pr_head_line#PR head: }"
    if [ "$pr_head_sha" = "$(git rev-parse HEAD)" ]; then rule_ok pr-head; else rule_bad pr-head "does not match HEAD"; fi
  fi
  merge_value="$(state_value merge)"
  case "$merge_value" in
    AWAITING_USER_APPROVAL|MERGED) rule_ok merge-state ;;
    APPROVED:*) is_hex "${merge_value#APPROVED:}" && rule_ok merge-state || rule_bad merge-state "APPROVED: must be followed by a 40-hex sha" ;;
    *) rule_bad merge-state "not ready" ;;
  esac
  pr_owner_grants
}
release_review() {
  local release head tid file url failed_before repo pr review run remote origin squash live identity classification_filter filter
  if [ "$legacy" -eq 0 ] && [ "$(state_value classification)" != "ALREADY_FIXED" ]; then
    artifact_dispatch_pair "$trace/08b-implementation-review.md" implementation-review "$trace/09-final-critic.md" final-critic
    gate_types_binding_check
    [ "$failed" -eq 0 ] || return 1
  fi
  head="${1:-}"
  squash="${2:-}"
  release="$(state_value release-bound)"
  case "$release" in
    ''|no|yes) ;;
    *) rule_bad broad-review "invalid release-bound value"; return 1 ;;
  esac
  file="$trace/10-pr-body.md"
  if [ -z "$head" ] && [ "$release" != yes ] && [ ! -e "$file" ] && [ ! -L "$file" ]; then return 0; fi
  trace_path_safe "$file" file || { rule_bad broad-review "missing PR publication evidence"; return 1; }
  url="$(normalize_terminal_cr "$file" | awk '/^PR URL: / { sub(/^PR URL: /, ""); print; n++ } END { if (n != 1) exit 1 }')" || url=""
  if [ -z "$head" ] && [ -z "$url" ] && [ "$release" != yes ] &&
     ! normalize_terminal_cr "$file" | grep '^PR URL:' >/dev/null; then return 0; fi
  if [[ ! "$url" =~ ^https://github\.com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/pull/([1-9][0-9]*)$ ]]; then
    rule_bad broad-review "invalid published PR URL"; return 1
  fi
  repo="$(printf '%s' "${BASH_REMATCH[1]}" | tr '[:upper:]' '[:lower:]')"
  pr="${url##*/}"
  origin="$(git remote get-url origin 2>/dev/null)" || origin=""
  origin="$(printf '%s' "${origin%.git}" | tr '[:upper:]' '[:lower:]')"
  case "$origin" in
    "https://github.com/$repo"|"git@github.com:$repo"|"ssh://git@github.com/$repo") ;;
    *) rule_bad broad-review "published PR is outside the origin repository"; return 1 ;;
  esac
  if [ -n "$squash" ]; then
    is_hex "$head" && is_hex "$squash" || { rule_bad broad-review "invalid recorded merge identity"; return 1; }
    filter='.merged, .head.sha, .merge_commit_sha'
    identity="$(printf 'true\n%s\n%s' "$head" "$squash")"
  else
    live="$(git rev-parse HEAD)" || return 1
    if [ -n "$head" ] && [ "$head" != "$live" ]; then rule_bad broad-review "checkout differs from approved PR head"; return 1; fi
    head="$live"
    filter='.head.sha'
    identity="$head"
  fi
  normalize_terminal_cr "$file" | awk -v head="$head" '/^PR head:/ { n++; if ($0 == "PR head: " head) match_count++ } END { exit !(n == 1 && match_count == 1) }' || { rule_bad broad-review "PR head does not match reviewed commit"; return 1; }
  if [ "$release" != yes ]; then
    classification_filter='if (.labels | type) != "array" or (.head.ref | type) != "string" then error("missing release classification") elif any(.labels[]; (.name | ascii_downcase) == "release-bound") or (.head.ref | startswith("release-please--")) then "yes" else "no" end'
    filter="$filter, ($classification_filter)"
  fi
  live="$(bounded_gh_api 15 "repos/$repo/pulls/$pr" --jq "$filter" 2>/dev/null)" || live=""
  if [ "$release" != yes ]; then
    release="${live##*$'\n'}"
    live="${live%$'\n'*}"
    case "$release" in
      no|yes) ;;
      *) rule_bad broad-review "live PR release applicability could not be verified"; return 1 ;;
    esac
  fi
  if [ "$live" != "$identity" ]; then
    if [ -n "$squash" ]; then
      rule_bad broad-review "live PR merge identity could not be verified"
    else
      rule_bad broad-review "live PR head could not be verified"
    fi
    return 1
  fi
  [ "$release" = yes ] || return 0
  if [ -n "$squash" ]; then
    tid="$(git rev-parse --verify "$head^{tree}")" || return 1
  else
    tid="$(tree_id)" || return 1
  fi
  failed_before="$failed"
  state_gate final-critic APPROVE "$head" "$tid"
  artifact_identity_matches_gate "$trace/09-final-critic.md" final-critic "$head" "$tid"
  [ "$failed" = "$failed_before" ] || return 1
  file="$trace/10c-broad-review.md"
  if trace_path_safe "$file" file; then
    review="$(normalize_terminal_cr "$file" | awk '/^review-id: [1-9][0-9]*$/ { print $2; n++ } END { if (n != 1) exit 1 }')" || review=""
    run="$(normalize_terminal_cr "$file" | awk '/^run-id: [a-zA-Z0-9][a-zA-Z0-9._-]*$/ && length($2) <= 128 { print $2; n++ } END { if (n != 1) exit 1 }')" || run=""
    if [ -n "$review" ] && [ -n "$run" ]; then
      remote="$(bounded_gh_api 15 "repos/$repo/pulls/$pr/reviews/$review" --jq 'select(.state == "COMMENTED" and (.author_association == "OWNER" or .author_association == "MEMBER" or .author_association == "COLLABORATOR")) | .commit_id, .body' 2>/dev/null)" || remote=""
      if [ "${remote%%$'\n'*}" = "$head" ] && printf '%s\n' "$remote" | awk -v run="$run" -v head="$head" '
        $0 == "PR review submission for run " run " at head " head ". Report verdict: COMMENT." { identity++ }
        $0 == "- Coverage kind: FULL" { full++ }
        /^- Coverage kind: / { coverage++ }
        END { exit !(identity == 1 && full == 1 && coverage == 1) }
      '; then
        if printf '%s' "${remote#*$'\n'}" | node "$script_dir/verify-native-review.mjs" "$root_real" "$repo" "$pr" "$run" "$head" "$review"; then
          rule_ok broad-review
          return 0
        fi
        rule_bad broad-review "matching remote review lacks verified native completion provenance"
        return 1
      fi
    fi
  fi
  if [ -z "$squash" ]; then
    printf 'release-review-action-v1 head=%s command=/swarm pr-review %s --release-head %s\n' "$head" "$url" "$head"
  fi
  rule_bad broad-review "native broad review must complete before merge"
  return 1
}

merge_check() {
  local file="$trace/10b-merge-approval.md" pr final squash
  check_headings "$file" '## User approval (verbatim)' '## PR head SHA' '## Final critic reviewed-commit'
  trace_path_safe "$file" file || return
  pr="$(normalize_terminal_cr "$file" | grep -A3 '^## PR head SHA$' | grep -Eo '[0-9a-f]{40}' | head -n1 || true)"
  final="$(normalize_terminal_cr "$file" | grep -A3 '^## Final critic reviewed-commit$' | grep -Eo '[0-9a-f]{40}' | head -n1 || true)"
  is_hex "$pr" && [ "$pr" = "$final" ] && rule_ok merge-sha-binding || rule_bad merge-sha-binding "PR and final critic SHA differ"
  state_gate merge-approval RECORDED "" ""
  if [ "$(state_value merge)" = MERGED ]; then
    squash="$(normalize_terminal_cr "$file" | awk '/^## Merge commit SHA$/ { getline; print; n++ } END { if (n != 1) exit 1 }')" || squash=""
    if merge_identity "$(state_value base-sha)" "$pr" "$squash"; then
      rule_ok stable-patch-id
      release_review "$pr" "$squash" || { [ "$failed" -ne 0 ] || rule_bad broad-review "unable to verify native review"; }
    else
      rule_bad stable-patch-id "reviewed head and squash could not be matched"
    fi
  else
    release_review "$pr" || { [ "$failed" -ne 0 ] || rule_bad broad-review "unable to verify native review"; }
  fi
  echo 'NOTE: human-enforced gate; this validator checks presence and binding only'
}

merge_identity() {
  local base head squash parent reviewed actual commit
  local parents parent_count second=""
  [ "$#" -eq 3 ] || usage
  base="$1"; head="$2"; squash="$3"
  for commit in "$base" "$head" "$squash"; do
    is_hex "$commit" && [ "$(git cat-file -t "$commit" 2>/dev/null)" = commit ] || {
      echo 'merge-identity: expected three full commit IDs' >&2; return 1;
    }
  done
  # A squash carries ONE parent; a merge commit carries TWO. Both are
  # legitimate shapes for the same guarantee (the merged content IS the
  # reviewed content), so the parent COUNT is read rather than assumed: the
  # one-parent arm keeps its existing behaviour exactly, and the two-parent
  # arm compares the FIRST parent's patch-id with the reviewed head's - a
  # merge commit's diff against its first parent is exactly the change that
  # was merged.
  parents="$(git show -s --format=%P "$squash")" || return 1
  parent_count="$(printf '%s' "$parents" | wc -w | tr -d ' ')"
  case "$parent_count" in
    1) parent="$(printf '%s' "$parents" | awk '{print $1}')" ;;
    2) parent="$(printf '%s' "$parents" | awk '{print $1}')"
       second="$(printf '%s' "$parents" | awk '{print $2}')"
       is_hex "$second" || { echo 'merge-identity: second parent is not a commit id' >&2; return 1; } ;;
    *) echo 'merge-identity: expected one or two parents' >&2; return 1 ;;
  esac
  is_hex "$parent" || { echo 'merge-identity: expected a squash with one parent' >&2; return 1; }
  git merge-base --is-ancestor "$base" "$head" || return 1
  git merge-base --is-ancestor "$base" "$parent" || return 1
  reviewed="$(set -o pipefail; git diff --no-ext-diff --binary "$base" "$head" -- | git patch-id --stable)" || return 1
  actual="$(set -o pipefail; git diff --no-ext-diff --binary "$parent" "$squash" -- | git patch-id --stable)" || return 1
  reviewed="${reviewed%% *}"; actual="${actual%% *}"
  is_hex "$reviewed" && [ "$reviewed" = "$actual" ] || { echo 'merge-identity: stable patch IDs differ or are empty' >&2; return 1; }
  printf 'merge-identity-v1 base=%s head=%s squash=%s squash-parent=%s patch-id=%s\n' "$base" "$head" "$squash" "$parent" "$reviewed"
  [ -z "$second" ] || printf 'merge-identity-second-parent=%s\n' "$second"
}

# Print (never write) the rebind gate row that re-binds a gate's existing
# approval to the current HEAD/tree. trace-check.sh stays read-only: the
# caller appends the printed row to state.md's "## Gates" table verbatim.
# A rebind row is append-only bookkeeping for post-approval head drift (for
# example, implementation commits landing after the plan-critic approval),
# NOT a re-approval: it is valid only while the reviewed artifact (the plan)
# is unchanged. If the reviewed artifact changed, run a fresh critic round
# and record it in 06b-critic-recheck.md or the 09b delta artifact instead.
rebind_emit() {
  local head tid
  if ! head="$(git rev-parse HEAD 2>/dev/null)"; then
    echo "trace-check: rebind requires a commit on HEAD" >&2
    return 1
  fi
  if ! tid="$(tree_id)"; then
    echo "trace-check: rebind could not compute the working-tree identity" >&2
    return 1
  fi
  gate_latest_approve_row "$gate" || { echo "trace-check: no $gate APPROVE row to rebind from" >&2; return 1; }
  if ! is_hex "$REBIND_COMMIT" || ! is_hex "$REBIND_TREE" || [ -z "$REBIND_ARTIFACT" ]; then
    echo "trace-check: latest $gate APPROVE row has no valid reviewed-commit/tree-id/artifact cells to rebind from" >&2
    return 1
  fi
  if [ "$REBIND_COMMIT" = "$head" ] && [ "$REBIND_TREE" = "$tid" ]; then
    echo "trace-check: the latest $gate APPROVE row already binds the current HEAD/tree; nothing to rebind" >&2
    return 1
  fi
  printf '| %s | APPROVE | %s | %s | %s rebind(%s) |\n' "$gate" "$head" "$tid" "$REBIND_ARTIFACT" "$reason"
  echo "rebind: append this row to state.md's Gates table verbatim" >&2
  echo "rebind: bookkeeping for head drift, NOT a re-approval; if the reviewed artifact changed, run a fresh critic round instead" >&2
}

command="${1:-}"; shift || true
case "$command" in
  tree-id) [ "$#" -eq 0 ] || usage; tree_id; exit $? ;;
  handshake) [ "$#" -eq 0 ] || usage; handshake; exit 0 ;;
  merge-identity) merge_identity "$@"; exit $? ;;
  phase) phase="${1:-}"; shift || true; case "$phase" in 0|1|2|2.5|3|4|4.2|4.5|4.6|5) ;; *) usage;; esac ;;
  merge) phase="merge" ;;
  release-review) phase="release-review" ;;
  receipts) phase="receipts" ;;
  rebind) phase="rebind" ;;
  ladder) phase="ladder" ;;
  *) usage ;;
esac
slug=""; trace=""; gate=""; reason=""; reply=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --slug) [ "$#" -ge 2 ] || usage; slug="$2"; shift 2;;
    --trace-dir) [ "$#" -ge 2 ] || usage; trace="$2"; shift 2;;
    --gate) [ "$#" -ge 2 ] || usage; gate="$2"; shift 2;;
    --reason) [ "$#" -ge 2 ] || usage; reason="$2"; shift 2;;
    --reply) [ "$#" -ge 2 ] && [ -n "$2" ] || usage; reply="$2"; shift 2;;
    *) usage;;
  esac
done
# --reply adds one not-yet-recorded critic reply to the ladder computation.
[ -z "$reply" ] || [ "$command" = ladder ] || usage
valid_slug "$slug" || { echo "trace-check: invalid slug" >&2; exit 2; }
[ -n "$trace" ] || trace="$root/.agents/issue-traces/$slug"
trace="$(to_shell_path "$trace")"
validate_trace_dir "$trace"
# Use the same canonical spelling that validate_trace_dir checked for all
# subsequent artifact reads. Windows may accept an existing 8.3 alias for the
# explicit directory while pwd -P exposes the long spelling; retaining the
# alias here would make trace_path_safe compare unlike path strings. Preserve
# the established exit-1 result for a valid-but-absent default trace directory.
if [ -d "$trace" ]; then
  trace="$(cd "$trace" 2>/dev/null && pwd -P)" || {
    echo "FAIL state: could not resolve canonical trace root $trace" >&2
    exit 2
  }
fi
state="$trace/state.md"
if [ ! -d "$trace" ]; then
  echo "FAIL state: missing or unsafe trace directory $trace"
  exit 1
fi
trace_root_real="$(cd "$trace" 2>/dev/null && pwd -P)" || {
  echo "FAIL state: could not resolve canonical trace root $trace" >&2
  exit 2
}
case "$trace_root_real/" in
  "$root_real/.agents/issue-traces/"*) ;;
  *) echo "FAIL state: canonical trace root escapes .agents/issue-traces" >&2; exit 2;;
esac
if ! trace_path_safe "$trace" dir; then
  echo "FAIL state: missing or unsafe trace directory $trace"
  exit 1
fi
if ! trace_path_safe "$state" file; then
  echo "FAIL state: missing $state"
  exit 1
fi
protocol_line="$(state_lines | grep -c '^protocol: ' || true)"
protocol_value="$(state_value protocol)"
if [ "${protocol_line:-0}" -eq 0 ]; then
  # No protocol line at all: legacy v2 ledger unless a v3-only key is present,
  # in which case this is a v3 ledger that had its protocol line stripped.
  v3_marker_lines="$(state_lines | grep -Ec '^(phase0-tree-id|checkpoint-tree-id|handshake): ' || true)"
  if [ "${v3_marker_lines:-0}" -gt 0 ]; then
    echo "FAIL state-protocol: missing (v3 ledger without protocol line)"
    exit 1
  fi
  legacy=1
  echo "WARN protocol: legacy trace (protocol missing), all failures downgraded to WARN"
elif [ "${protocol_line:-0}" -ne 1 ]; then
  echo "FAIL state-protocol: protocol must appear exactly once"
  exit 1
elif [ "$protocol_value" != "3.2.0" ] && [ "$protocol_value" != "3.1.0" ] && [ "$protocol_value" != "3.0.0" ]; then
  echo "FAIL state-protocol: unsupported $protocol_value"
  exit 1
fi
if [ "$legacy" -eq 0 ] && [ "$protocol_value" = "3.2.0" ]; then protocol_320=1; fi

if [ "$command" = ladder ]; then
  ladder_report
  exit $?
fi

if [ "$command" = rebind ]; then
  case "$gate" in plan-critic|implementation-review|final-critic) ;; *) echo "trace-check: rebind --gate must be plan-critic, implementation-review, or final-critic" >&2; exit 2;; esac
  reason="$(trim "$reason")"
  [ -n "$reason" ] || { echo "trace-check: rebind requires a non-empty --reason" >&2; exit 2; }
  case "$reason" in *'|'*) echo "trace-check: rebind --reason cannot contain a pipe character (the row lands in a markdown table)" >&2; exit 2;; esac
  has_bad_control "$reason" && { echo "trace-check: rebind --reason cannot contain control bytes" >&2; exit 2; }
  if [ "${#reason}" -gt 120 ]; then
    echo "trace-check: rebind --reason must be 120 characters or fewer" >&2
    exit 2
  fi
  rebind_emit
  exit $?
fi
if [ "$phase" = merge ]; then merge_check
elif [ "$phase" = receipts ]; then execution_receipts
elif [ "$phase" = release-review ]; then release_review || exit 1
else
  if is_already_fixed && [ "$phase" != 0 ] && [ "$phase" != 1 ] && [ "$phase" != 2 ]; then
    rule_ok obe-subset
  else
    case "$phase" in
      0) phase0;; 1) phase1;; 2) phase2;; 2.5) phase25;; 3) phase3;; 4) phase4;; 4.2) phase42;; 4.5) phase45;; 4.6) phase46;; 5) phase5;;
    esac
  fi
fi
[ "$failed" -eq 0 ] || exit 1
exit 0
