#!/usr/bin/env bash
# repro-check.sh - disposable-worktree acceptance checks for issue-tracer v3.
set -eu
export LC_ALL=C

# Bounds for a check log. These are FIXED, not configurable: the artifact the
# relay produces is byte-identical to the artifact the historical post-execution
# bound produced, and a configurable cap could not keep that identity.
#
# LOG_HEAD_CAP is the largest the log file may grow while the child runs (the
# historical 2 MiB ceiling). LOG_TAIL_CAP is the trailing window the artifact
# keeps, and LOG_KEEP is the leading window - both are the historical 1 MiB.
LOG_HEAD_CAP=2097152
LOG_TAIL_CAP=1048576
LOG_KEEP=1048576

to_shell_path() {
  case "$(uname -s 2>/dev/null || true)" in
    MINGW* | MSYS* | CYGWIN*) if command -v cygpath >/dev/null 2>&1; then cygpath -u "$1"; return; fi ;;
  esac
  printf '%s\n' "$1"
}

to_native_path() {
  case "$(uname -s 2>/dev/null || true)" in
    MINGW* | MSYS* | CYGWIN*)
      command -v cygpath >/dev/null 2>&1 || return 1
      cygpath -w "$1"
      ;;
    *) printf '%s\n' "$1" ;;
  esac
}

root="$(git rev-parse --show-toplevel 2>/dev/null)" || { echo "repro-check: not inside a git work tree" >&2; exit 2; }
root="$(to_shell_path "$root")"
root_real="$(cd "$root" && pwd -P)"
script_dir="$(cd "$(dirname "$0")" && pwd -P)"
. "$script_dir/github-api.sh"
trace_root_real=""
# Artifacts of the bounded-log relay. One owner cleans them up: the relay
# directory (FIFO included), the relay process, and the temporary files.
REPRO_RELAY_DIRS=()
REPRO_RELAY_PID=""
REPRO_RELAY_ARTIFACTS=()
REPRO_CHECK_PID=""
# Teardown-test seam: when REPRO_RUN_PIDFILE is set, record this run's own
# shell PID (in the shell's numbering) so a test can deliver a signal this
# script traps. On Windows a harness kill does not reach the shell's trap, so
# the test signals this recorded PID through Git Bash instead. Gated by the
# environment; a normal run never writes it.
if [ -n "${REPRO_RUN_PIDFILE:-}" ]; then
  printf '%s\n' "$$" > "$REPRO_RUN_PIDFILE"
fi

usage() { echo "usage: repro-check.sh {run|checkpoint|verify-checkpoint|verify-semantics|verify-generated|anchor|verify-anchor} --slug <slug> ..." >&2; exit 2; }

# Remove every artifact the bounded-log relay can leave behind. Called from
# the EXIT trap, so a relay that is still running is stopped and its files are
# removed on every exit path - success, failure, timeout, or signal.
#
# The relay shell is not the only process to stop: the reader it launched
# (a separate shell that execs dd) blocks on the FIFO and holds the FIFO,
# the chunk file and the inherited log descriptor. Its PID is recorded while
# it runs, so it is stopped too - otherwise a reader could survive the run
# with the log descriptor still open, which makes the removal of the log
# unreliable.
cleanup_relay_artifacts() {
  local helper_pid="" attempt=0
  local unresolved=()
  for REPRO_RELAY_DIR in ${REPRO_RELAY_DIRS[@]+"${REPRO_RELAY_DIRS[@]}"}; do
    if [ -s "$REPRO_RELAY_DIR/helper.pid" ]; then
      helper_pid="$(tr -d ' \t\r\n' < "$REPRO_RELAY_DIR/helper.pid" 2>/dev/null)"
      break
    fi
  done
  # The check is stopped FIRST: while it lives it holds the FIFO's write end,
  # so the relay's files cannot be removed and it would keep writing into a
  # stream nobody reads.
  if [ -n "${REPRO_CHECK_PID:-}" ]; then
    kill -TERM -- "-$REPRO_CHECK_PID" 2>/dev/null || kill -TERM "$REPRO_CHECK_PID" 2>/dev/null || true
    sleep 0.2
    kill -KILL -- "-$REPRO_CHECK_PID" 2>/dev/null || kill -KILL "$REPRO_CHECK_PID" 2>/dev/null || true
    REPRO_CHECK_PID=""
  fi
  # The reader is stopped next: while it lives it holds the FIFO's read end
  # open, so the files it has open cannot be removed and a child still writing
  # would block instead of seeing the end of the stream. (Bash defers a trap
  # until the foreground command finishes, so the relay cannot be relied on to
  # stop its own reader - the parent does it.)
  if [ -n "$helper_pid" ]; then
    kill -TERM "$helper_pid" 2>/dev/null || true
    sleep 0.2
    kill -KILL "$helper_pid" 2>/dev/null || true
  fi
  if [ -n "${REPRO_RELAY_PID:-}" ]; then
    kill -TERM "$REPRO_RELAY_PID" 2>/dev/null || true
    sleep 0.2
    kill -KILL "$REPRO_RELAY_PID" 2>/dev/null || true
    # The relay is WAITED for: until it is gone it may still write its count
    # file, and the removal below would race with it.
    wait "$REPRO_RELAY_PID" 2>/dev/null || true
    REPRO_RELAY_PID=""
  fi
  # The log descriptor is closed before anything is removed, so a reader that
  # still holds it cannot keep the file alive.
  close_exclusive_target 2>/dev/null || true
  # The temporary log is ONE path and is removed as one literal operand: an
  # unquoted expansion would split it on spaces and expand any glob character
  # in it, which could remove paths the run does not own.
  if [ -n "${REPRO_RELAY_ARTIFACTS:-}" ]; then
    rm -f -- ${REPRO_RELAY_ARTIFACTS[@]+"${REPRO_RELAY_ARTIFACTS[@]}"} 2>/dev/null || true
    REPRO_RELAY_ARTIFACTS=()
  fi
  # The files are removed one by one and the directory afterwards: a
  # recursive removal of a directory that still holds an open FIFO can fail
  # as a whole, while the individual files are removable.
  #
  # The removal runs twice: the relay may write its count file once more
  # while it is being stopped, and a single pass could remove the files
  # before that write and leave them behind.
  # Every directory THIS RUN created is removed, and a directory is forgotten
  # only once it is confirmed absent: an empty or reset state must never turn
  # the cleanup into a removal of paths at the root of the filesystem, and a
  # directory that could not be removed must stay known to the exit trap,
  # which retries it. The ownership is a LIST, so a second leg cannot
  # overwrite the reference to a directory that is still unresolved.
  for REPRO_RELAY_DIR in ${REPRO_RELAY_DIRS[@]+"${REPRO_RELAY_DIRS[@]}"}; do
    while [ "$attempt" -lt 12 ]; do
      for relay_file in "$REPRO_RELAY_DIR"/chunk "$REPRO_RELAY_DIR"/count \
        "$REPRO_RELAY_DIR"/spool "$REPRO_RELAY_DIR"/spool.trim \
        "$REPRO_RELAY_DIR"/helper.pid "$REPRO_RELAY_DIR"/relay.fifo \
        "$REPRO_RELAY_DIR"/relay.fifo.lnk; do
        rm -f -- "$relay_file" 2>/dev/null || true
      done
      rmdir "$REPRO_RELAY_DIR" 2>/dev/null || true
      [ -d "$REPRO_RELAY_DIR" ] || break
      attempt=$((attempt + 1))
      sleep 0.2
    done
    rm -rf -- "$REPRO_RELAY_DIR" 2>/dev/null || true
    if [ -d "$REPRO_RELAY_DIR" ]; then
      echo "repro-check: the relay scratch directory could not be removed: $REPRO_RELAY_DIR" >&2
      unresolved+=("$REPRO_RELAY_DIR")
    fi
  done
  REPRO_RELAY_DIRS=(${unresolved[@]+"${unresolved[@]}"})
}
valid_slug() { case "$1" in ''|*[!a-z0-9-]*) return 1;; *) return 0;; esac; }
valid_id() {
  local suffix
  case "$1" in
    C[0-9]*) suffix="${1#C}"; case "$suffix" in ''|*[!0-9]*) return 1;; esac; return 0;;
    *) return 1;;
  esac
}
has_bad_field() { case "$1" in *$'\t'*|*$'\n'*|*$'\r'*) return 0;; *) return 1;; esac; }
# Unlike a shell option, a regex beginning with `--` is valid input. Keep it
# as data for grep by using `--` at the option/operand boundary. Reject control
# bytes before echoing the regex in the result artifact.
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
# POSIX pathnames may contain tabs/newlines, but trace paths are also rendered
# in diagnostics. Reject every C0/DEL byte at the checkpoint boundary so an
# ANSI escape or other control byte cannot become terminal-visible evidence.
has_bad_path() {
  has_bad_control "$1"
}
is_sha1() { printf '%s' "$1" | grep -Eq '^[0-9a-f]{40}$'; }
is_inside_root() {
  case "$1" in /*|[A-Za-z]:*|*\\*) return 1;; esac
  case "/$1/" in */../*|*/./*) return 1;; esac
  return 0
}

# Resolve a repository-relative path without following a symlink or junction in
# any component. `-f`, `cp`, and `git hash-object` all follow links, so checking
# only the parent directory is insufficient: a link leaf could copy or freeze
# bytes from outside the repository and later make verification report a false
# match. Use the canonical repository root as the walk anchor so a symlinked
# checkout path does not weaken the component checks.
repo_path_safe() {
  local rel="$1" current part
  is_inside_root "$rel" || return 1
  current="$root_real"
  while IFS= read -r part; do
    [ -n "$part" ] || continue
    current="$current/$part"
    [ -L "$current" ] && return 1
  done <<EOF
$(printf '%s' "$rel" | tr '/' '\n')
EOF
  [ -e "$current" ] || return 1
  return 0
}

repo_file_safe() {
  local rel="$1"
  repo_path_safe "$rel" || return 1
  [ -f "$root_real/$rel" ] || return 1
  return 0
}
issue_traces_base="$root_real/.agents/issue-traces"

# Path-only preflight: trace_dir (default or --trace-dir override) must be
# textually rooted at <repo>/.agents/issue-traces/ before we touch the
# filesystem. Runs before any mkdir/write, so a caller cannot point the
# script at an arbitrary path via that flag.
validate_trace_dir_prefix() {
  has_bad_path "$trace_dir" && {
    echo "repro-check: --trace-dir cannot contain control bytes" >&2
    exit 2
  }
  case "$trace_dir/" in
    "$root"/.agents/issue-traces/*) ;;
    *)
      echo "repro-check: --trace-dir must be inside .agents/issue-traces" >&2
      exit 2
      ;;
  esac
}

# Symlink-escape guard: resolve the deepest EXISTING ancestor of trace_dir
# (it may not exist yet) and require it to land inside the repo root. Must
# run before any mkdir -p, since mkdir -p happily follows an existing
# symlinked ancestor before any later check on the final path can catch it.
refuse_ancestor_symlink_escape() {
  local check="${1:-$trace_dir}" resolved parent
  while :; do
    # `-e` is false for a dangling link. Test `-L` before deciding whether to
    # ascend so a broken link cannot be skipped and later followed by mkdir -p.
    if [ -L "$check" ]; then
      echo "repro-check: --trace-dir must be inside .agents/issue-traces" >&2
      exit 2
    fi
    [ -e "$check" ] && break
    parent="$(dirname "$check")"
    [ "$parent" != "$check" ] || break
    check="$parent"
  done
  resolved="$(cd "$check" && pwd -P)"
  case "$resolved/" in
    "$root_real"/*) ;;
    *)
      echo "repro-check: --trace-dir must be inside .agents/issue-traces" >&2
      exit 2
      ;;
  esac
}

# Post-mkdir, strict resolution check: once a path under trace_dir exists,
# its pwd -P form must land inside <repo-root>/.agents/issue-traces/. Also
# refuses the path itself being a symlink (created between the ancestor
# check above and this call).
require_contained() {
  local dir="$1" resolved
  [ -e "$dir" ] || return 0
  if [ -L "$dir" ]; then
    echo "repro-check: refusing symlinked path: $dir" >&2
    exit 2
  fi
  resolved="$(cd "$dir" && pwd -P)"
  case "$resolved/" in
    "$issue_traces_base"/*) ;;
    *)
      echo "repro-check: refusing path outside .agents/issue-traces: $dir" >&2
      exit 2
      ;;
  esac
}

# Validate a trace artifact immediately before reading or hashing it.  Shell
# tests such as `[ -f ]` and `git hash-object` follow symlinks, so walk every
# component first and require the canonical parent to remain beneath the
# canonical trace root.  This rejects both POSIX symlinks and Windows
# junctions surfaced by MSYS as `test -L`, including dangling leaf links.
trace_path_safe() {
  local path="$1" kind="${2:-file}" ancestor parent resolved
  [ -n "$trace_root_real" ] || { echo "repro-check: trace root is not initialized" >&2; exit 2; }
  case "$path/" in
    "$trace_root_real/"*) ;;
    *) echo "repro-check: refusing path outside canonical trace root: $path" >&2; exit 2;;
  esac
  case "$path/" in
    */../*|*/./*) echo "repro-check: refusing ambiguous trace path: $path" >&2; exit 2;;
  esac
  ancestor="$path"
  while [ "$ancestor" != "$trace_root_real" ] && [ "$ancestor" != "/" ]; do
    if [ -L "$ancestor" ]; then
      echo "repro-check: refusing symlinked trace component: $ancestor" >&2
      exit 2
    fi
    ancestor="$(dirname "$ancestor")"
  done
  [ "$ancestor" = "$trace_root_real" ] || { echo "repro-check: trace path is not rooted at canonical trace directory: $path" >&2; exit 2; }
  [ "$path" = "$trace_root_real" ] && { [ "$kind" = dir ] && [ -d "$path" ]; return $?; }
  parent="$(dirname "$path")"
  [ -d "$parent" ] || return 1
  resolved="$(cd "$parent" 2>/dev/null && pwd -P)" || { echo "repro-check: could not resolve trace artifact parent: $path" >&2; exit 2; }
  case "$resolved/" in
    "$trace_root_real/"*) ;;
    *) echo "repro-check: trace artifact parent resolves outside canonical trace root: $path" >&2; exit 2;;
  esac
  case "$kind" in
    file) [ -f "$path" ] || return 1;;
    dir) [ -d "$path" ] || return 1;;
    *) echo "repro-check: internal invalid trace path kind: $kind" >&2; exit 2;;
  esac
}

set_trace_root() {
  require_contained "$trace_dir"
  [ -d "$trace_dir" ] || { echo "repro-check: trace directory is missing: $trace_dir" >&2; exit 2; }
  trace_root_real="$(cd "$trace_dir" 2>/dev/null && pwd -P)" || { echo "repro-check: could not resolve trace directory: $trace_dir" >&2; exit 2; }
  trace_path_safe "$trace_root_real" dir >/dev/null
}

trace_for() {
  [ -n "$trace_dir" ] || trace_dir="$root/.agents/issue-traces/$slug"
  # A generated runner or Windows caller may supply a native drive path.
  case "$trace_dir" in [A-Za-z]:/*) trace_dir="$(to_shell_path "$trace_dir")" ;; esac
  validate_trace_dir_prefix
  refuse_ancestor_symlink_escape
}
manifest_for() { trace_for; printf '%s\n' "$trace_dir/repro/checkpoint.manifest"; }

# Structural integrity of the checkpoint manifest, shared by `checkpoint` and
# `verify-checkpoint` so both refuse the same mangled file. Three properties:
# line 1 is the version header AND records the expected data-row count; every
# later line carries exactly 10 TAB-separated fields; the seq column counts
# 1..N with no gaps.
#
# The recorded count is what makes this total rather than a PREFIX invariant.
# Seq contiguity alone is satisfied by any prefix of a valid file, so `head -3`
# (or deleting just the last row) would still validate - silently dropping
# those checks from the replay set AND un-freezing their paths, so a plain
# `checkpoint` could then re-baseline a weakened check to green through the
# very guard below. Comparing the header count against the rows actually
# present closes the tail; seq closes the middle. Together they refuse deletion
# anywhere, reordering, duplication, and field mangling.
#
# The legacy header with no `rows=` count (`... v1`) is REJECTED rather than
# accepted for compatibility: accepting it would itself be a one-line bypass
# (write the old header, then truncate freely). Existing v3 manifests can,
# however, contain an AMEND row with the historical FORMAT_ONLY reason. That
# reason is accepted only by verification (and by a later, newly reasoned
# amendment while recovering such a trace); do_checkpoint never accepts it as
# a new reason, so FORMAT_ONLY cannot be introduced through this script.
#
# This is tamper-EVIDENCE, not tamper-proofing: the trace directory is the
# agent's own write surface, so a rewriter that renumbers every row AND
# restamps the header count still gets through, and so does deleting the
# manifest outright and re-running `checkpoint` (nothing binds the file's
# existence or completeness to anything outside it). What it stops is a
# partial write or a hand edit that leaves the file internally inconsistent.
validate_manifest() {
  local file="$1" allow_conflicts="${2:-}" allow_legacy_format_only="${3:-}" problem counts header
  trace_path_safe "$file" file || { echo "repro-check: checkpoint manifest missing or unsafe" >&2; exit 2; }
  # `awk` on some supported shells normalizes CRLF records, so inspect the
  # raw header first. A CRLF manifest is not byte-valid for the checkpoint
  # format and must fail as a malformed header rather than reaching replay and
  # reporting a stale digest.
  header=""
  IFS= read -r header < "$file" || true
  case "$header" in
    *$'\r'*) problem="header" ;;
    *) problem="$(awk -F '\t' -v allow_conflicts="$allow_conflicts" -v allow_legacy_format_only="$allow_legacy_format_only" '
    NR == 1 {
      if ($0 !~ /^# issue-tracer checkpoint manifest v[123] rows=[0-9]+$/) { bad = "header"; exit }
      declared = $0
      sub(/^.*rows=/, "", declared)
      declared = declared + 0
      next
    }
    {
      rows += 1
      if (NF != 10) { bad = "fields " NR; exit }
      if ($1 "" != rows "") { bad = "seq " NR; exit }
      if ($3 ~ /[[:cntrl:]]/) { bad = "unsafe-path"; exit }
      if ($2 != "CHECKPOINT" && $2 != "AMEND") { bad = "kind " NR; exit }
      if (($2 == "CHECKPOINT" && $10 != "-") || ($2 == "AMEND" && $10 != "CHECK_WRONG" && $10 != "AC_CHANGED_BY_USER" && !(allow_legacy_format_only == "allow-legacy-format-only" && $10 == "FORMAT_ONLY"))) { bad = "reason " NR; exit }
      # A pair is frozen by its first row; every later row for that exact
      # (path, check-id) pair must be a reasoned AMEND. A path may legitimately
      # carry multiple checks, so path alone is not an identity key here.
      # Length-prefix the path so the composite key remains injective even if
      # a legal path contains the awk SUBSEP byte.
      pair = length($3) ":" $3 ":" $6
      if ($2 == "CHECKPOINT" && seen_pair[pair]) { bad = "duplicate " NR; exit }
      if ($2 == "AMEND" && !seen_pair[pair]) { bad = "orphan " NR; exit }
      seen_pair[pair] = 1
      latest_path[pair] = $3
      latest_blob[pair] = $4
    }
    END {
      if (bad != "") { print bad; exit }
      if (NR == 0) { print "header"; exit }
      # The effective manifest is one latest row per pair. A checkpoint tree
      # has one blob per path, so identical blobs for multiple checks are
      # safely deduplicable but divergent effective blobs are invalid rather
      # than silently becoming last-writer-wins by path.
      for (pair in latest_path) {
        path = latest_path[pair]
        if (effective_seen[path] && effective_blob[path] != latest_blob[pair] && allow_conflicts != "allow-conflicts") {
          print "conflict " path
          exit
        }
        effective_seen[path] = 1
        effective_blob[path] = latest_blob[pair]
      }
      if (declared != rows + 0) { print "count " declared " " rows + 0 }
    }
  ' "$file")" ;;
  esac
  case "$problem" in
    '') return 0 ;;
    'fields '*) echo "repro-check: checkpoint manifest line ${problem#fields } does not have 10 tab-separated fields" >&2 ;;
    'seq '*) echo "repro-check: checkpoint manifest seq is not contiguous (row deleted or reordered) at line ${problem#seq }" >&2 ;;
    'duplicate '*) echo "repro-check: checkpoint manifest line ${problem#duplicate } duplicates an existing CHECKPOINT pair (re-freezes without an AMEND reason)" >&2 ;;
    'orphan '*) echo "repro-check: checkpoint manifest line ${problem#orphan } AMENDs an unknown path/check-id pair" >&2 ;;
    'unsafe-path') echo "repro-check: checkpoint manifest contains a path with control bytes" >&2 ;;
    'conflict '*) echo "repro-check: checkpoint manifest has conflicting effective blobs for path ${problem#conflict }" >&2 ;;
    'kind '*) echo "repro-check: checkpoint manifest line ${problem#kind } has an invalid kind (use CHECKPOINT or AMEND)" >&2 ;;
    'reason '*) echo "repro-check: checkpoint manifest line ${problem#reason } has an invalid reason for its kind" >&2 ;;
    'count '*)
      counts="${problem#count }"
      echo "repro-check: checkpoint manifest header records ${counts%% *} rows, found ${counts#* } (rows deleted or truncated)" >&2
      ;;
    *) echo "repro-check: invalid manifest header (expected version 1, 2, or 3 and row count on line 1)" >&2 ;;
  esac
  exit 2
}

# True when an exact (path, check-id) pair already appears in the manifest.
# Multiple checks may share a path, but a pair can only be introduced once and
# then superseded by an AMEND row.
manifest_has_pair() {
  trace_path_safe "$1" file || return 1
  awk -F '\t' -v want_path="$2" -v want_check="$3" \
    'NR > 1 && $3 == want_path && $6 == want_check { found = 1; exit } END { exit !found }' "$1"
}

# Refuse to redirect/append into a pre-existing path that is not a regular
# file (a symlink, device, fifo, directory, ...). Must run immediately before
# every `>`/`>>` into a leaf artifact path (base/head logs, checkpoint
# manifest), since a pre-existing symlink there would otherwise be silently
# followed by the shell redirection, writing through it to an arbitrary
# target.
refuse_nonregular_target() {
  local path="$1"
  if { [ -e "$path" ] && [ ! -f "$path" ]; } || [ -L "$path" ]; then
    echo "repro-check: refusing non-regular target: $path" >&2
    exit 2
  fi
}

# Open a new regular file and retain a descriptor. `exec {var}>...` would be
# convenient, but automatic brace descriptor allocation is Bash 4+ syntax and
# breaks the system Bash 3.2 shipped with macOS. Probe a reserved range of
# descriptors instead; callers write through $exclusive_fd and close it before
# publishing the path with rename/mv. The range starts at 20, ABOVE the
# 9-19 range the check is given: the check probes and writes 9-19, so a log
# descriptor inside that range could be reached by the check and written
# behind the relay's back. Keeping the log at 20+ puts it out of the check's
# reach even if a close fails. The parent directory is checked by the caller;
# portable shell code cannot hold an open directory descriptor across all
# supported Bash/MSYS environments, so the final rename remains the
# containment boundary.
open_exclusive_target() {
  local path="$1" fd
  refuse_nonregular_target "$path"
  set -C
  for fd in 20 21 22 23 24 25 26 27 28 29; do
    # A successful duplication means the descriptor is already in use; leave
    # it untouched and try the next reserved descriptor.
    if true 2>/dev/null >&"$fd"; then
      continue
    fi
    case "$fd" in
      20) exec 20>"$path" && exclusive_fd=20 && set +C && return 0 ;;
      21) exec 21>"$path" && exclusive_fd=21 && set +C && return 0 ;;
      22) exec 22>"$path" && exclusive_fd=22 && set +C && return 0 ;;
      23) exec 23>"$path" && exclusive_fd=23 && set +C && return 0 ;;
      24) exec 24>"$path" && exclusive_fd=24 && set +C && return 0 ;;
      25) exec 25>"$path" && exclusive_fd=25 && set +C && return 0 ;;
      26) exec 26>"$path" && exclusive_fd=26 && set +C && return 0 ;;
      27) exec 27>"$path" && exclusive_fd=27 && set +C && return 0 ;;
      28) exec 28>"$path" && exclusive_fd=28 && set +C && return 0 ;;
      29) exec 29>"$path" && exclusive_fd=29 && set +C && return 0 ;;
    esac
  done
  set +C
  return 1
}

close_exclusive_target() {
  case "${exclusive_fd:-}" in
    20) exec 20>&- ;;
    21) exec 21>&- ;;
    22) exec 22>&- ;;
    23) exec 23>&- ;;
    24) exec 24>&- ;;
    25) exec 25>&- ;;
    26) exec 26>&- ;;
    27) exec 27>&- ;;
    28) exec 28>&- ;;
    29) exec 29>&- ;;
  esac
  exclusive_fd=""
}

# Close EVERY descriptor in the check's range (9-19) in the current shell. The
# check probes and writes 9-19, so any descriptor inherited into that range
# lets the check write behind the relay's back. The parent can inherit such
# descriptors from its harness - e.g. a harness that already holds fd 10 open
# (observed on macOS under the Bun test runner). A forked child inherits every
# open descriptor, so closing only $exclusive_fd would still let the check
# write to any other inherited fd in the range. Closing the whole range makes
# "no reserved fd is open in the check" hold on every platform. The log
# descriptor itself lives at 20+ (open_exclusive_target), outside this range,
# and is neutralized by the caller before the fork. Closing an already-closed
# descriptor is a no-op; the guard keeps `set -e` and a closed fd from
# aborting the chain.
close_reserved_fds() {
  local fd before after rc
  # Diagnostic: print exclusive_fd and fd 12 target to STDOUT so the child's
  # view lands in the published log (child stdout -> FIFO -> relay -> log).
  if [ -n "${REPRO_CHECK_FD_DEBUG:-}" ]; then
    printf 'FDX exclusive_fd=%s fd12=%s\n' "${exclusive_fd:-unset}" "$(ls -l /dev/fd/12 2>/dev/null | sed 's/.*-> //' || echo closed)"
  fi
  # Close the entire reserved range with a single exec, highest descriptor
  # first: per-descriptor closes in a forward loop were observed to leave
  # fd 10 and fd 11 open on macOS bash 3.2 while fd 9 closed cleanly.
  exec 19>&- 18>&- 17>&- 16>&- 15>&- 14>&- 13>&- 12>&- 11>&- 10>&- 9>&- || true
  # Verify each descriptor; retry any that survived, reporting state under debug.
  for fd in 19 18 17 16 15 14 13 12 11 10 9; do
    before=0
    after=0
    true 2>/dev/null >&"$fd" && before=1
    if [ "$before" -eq 1 ]; then
      rc=0
      eval "exec $fd>&-" || rc=$?
      true 2>/dev/null >&"$fd" && after=1
      # bash 3.2 on macOS can report a successful close yet leave the
      # descriptor open; redirect the survivor to /dev/null so the child can
      # never write to it.
      if [ "$after" -eq 1 ]; then
        eval "exec $fd>/dev/null" || true
      fi
      if [ -n "${REPRO_CHECK_FD_DEBUG:-}" ]; then
        printf 'FDDBG fd=%s before=%s after=%s rc=%s\n' "$fd" "$before" "$after" "$rc" >&2
      fi
    fi
  done
  # Diagnostic: dump where each reserved descriptor points AFTER the close, so
  # a leaked log descriptor is visible by target, not just by open/closed.
  if [ -n "${REPRO_CHECK_FD_DEBUG:-}" ]; then
    for fd in 9 10 11 12 13 14 15 16 17 18 19; do
      tgt="$(ls -l "/dev/fd/$fd" 2>/dev/null | sed 's/.*-> //')"
      printf 'FDTGT fd=%s %s\n' "$fd" "${tgt:-closed}" >&2
    done
  fi
}

# Null the reserved descriptors to /dev/null in the current shell. Closing alone
# is not enough on macOS bash 3.2: a descriptor that is merely closed can let the
# check's `>&"$fd"` write fall back to the check's stdout (the relay FIFO), so
# the bytes still land in the published log behind the relay's back. Redirecting
# every descriptor from 3 to 29 to /dev/null guarantees the check's writes to
# that range are silent and can never reach the log or the FIFO, whether the
# descriptor was inherited open, inherited closed, or a stubborn character
# device. The log descriptor lives at 20+ and is neutralized by the caller before
# the fork; the relay holds its own copy, so nulling 20-29 here is safe.
null_reserved_fds() {
  local fd
  for fd in 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29; do
    eval "exec $fd>/dev/null" || true
  done
}

# Bounded relay for a check log.
#
# The child's output is carried by a FIFO and read here, so the log can be
# bounded WHILE the child runs instead of only after it finished. The first
# LOG_HEAD_CAP bytes go into the log through the descriptor the caller opened
# (the child never inherits it); the trailing LOG_TAIL_CAP bytes are spooled
# beside it so the published artifact can end with the child's tail. The
# relay reads to EOF without ever exiting early, so the child never sees a
# broken pipe (SIGPIPE) and its exit status is never affected by the bound.
#
# dd reads in bounded multi-block reads and reports EOF with a short or empty
# read, so the loop ends only after the child closed its output. dd's exit
# status IS consulted: a read error must never be reported as a clean EOF.
bounded_relay() {
  local spool="$1" count_file="$2" chunk="$3" helper_pid_file="$4"
  local size room written=0 total=0 kept=0 helper=0 dd_status=0
  # When the relay is stopped, its reader must go with it. The reader is a
  # separate process blocked on the FIFO: while it lives it holds the FIFO's
  # read end open, so a child still writing would block forever instead of
  # seeing the end of the stream - and the relay's directory could not be
  # removed while the reader holds the files open. The relay is blocked
  # waiting for the reader it started, so the recorded PID is exactly the
  # reader to stop.
  # When the relay stops it takes its reader with it. The relay's own files
  # are the parent's to remove: the parent needs the spool and the count
  # after the relay is gone.
  trap 'if [ -s "$helper_pid_file" ]; then kill -TERM "$(tr -d " \t\r\n" < "$helper_pid_file")" 2>/dev/null || true; fi' EXIT HUP INT TERM
  # The spool exists from the start, so measuring it never fails.
  refuse_nonregular_target "$spool"
  : > "$spool"
  refuse_nonregular_target "$count_file"
  : > "$count_file"
  refuse_nonregular_target "$chunk"
  : > "$chunk"
  while :; do
    rm -f "$chunk"
    # The reader runs in the FOREGROUND: an asynchronous command would get
    # its standard input redirected from /dev/null, which would end the relay
    # at the first block and close the FIFO under the child. The helper
    # records its own PID (and keeps it across the exec) so the parent can
    # stop a reader that is blocked on the FIFO when the relay is
    # terminated.
    dd_status=0
    rm -f "$helper_pid_file"
    # The reader pulls up to 16 blocks (1 MiB) per call. Every iteration also
    # spawns the count/append/trim helpers, so on hosts where process spawn is
    # expensive (Windows) a single-block read turns a multi-MiB log into
    # hundreds of spawns. A 1 MiB read keeps the iteration count proportional
    # to the log size divided by 1 MiB; the head/tail bounds are enforced per
    # byte below, so the published artifact is identical. dd still reports EOF
    # with a short or empty read, so the loop ends only after the child closed
    # its output, and a read error stays a non-zero exit rather than an EOF.
    sh -c 'printf "%s\n" "$$" > "$1"; exec dd bs=65536 count=16 of="$2" 2>/dev/null' \
      _ "$helper_pid_file" "$chunk" || dd_status=$?
    # The PID file exists only while a reader is running: the reader records
    # its own PID when it starts and the file is removed as soon as it ends.
    # A stale PID would make the parent stop a process that is already gone
    # while the live reader survives.
    rm -f "$helper_pid_file"
    if [ "$dd_status" -ne 0 ]; then
      echo "repro-check: the bounded log relay could not read the check output" >&2
      exit 3
    fi
    size="$(wc -c < "$chunk" | tr -d ' ')"
    if [ "${size:-0}" -eq 0 ]; then break; fi
    total=$((total + size))
    # The count is kept current after every block, so it survives a relay
    # that has to be stopped before it reaches the end of the output.
    printf '%s\n' "$total" > "$count_file"
    # Rolling tail: the spool keeps the last LOG_TAIL_CAP bytes of the output.
    cat "$chunk" >> "$spool"
    kept="$(wc -c < "$spool" | tr -d ' ')"
    if [ "$kept" -gt "$LOG_TAIL_CAP" ]; then
      tail -c "$LOG_TAIL_CAP" "$spool" > "$spool.trim" && mv "$spool.trim" "$spool"
    fi
    # Leading window: the log grows to LOG_HEAD_CAP and no further.
    if [ "$written" -lt "$LOG_HEAD_CAP" ]; then
      room=$((LOG_HEAD_CAP - written))
      if [ "$size" -le "$room" ]; then
        cat "$chunk" >&"$exclusive_fd"
        written=$((written + size))
      else
        head -c "$room" "$chunk" >&"$exclusive_fd"
        written=$((LOG_HEAD_CAP))
      fi
    fi
  done
  printf '%s\n' "$total" > "$count_file"
  rm -f "$chunk" "$spool.trim"
}

# Publish the bounded log.
#
# The artifact is byte-identical to the historical one: an output of at most
# 2 MiB is published unchanged, and a larger one becomes the first LOG_KEEP
# bytes, the truncation marker, and the last LOG_TAIL_CAP bytes.
publish_bounded_log() {
  local log="$1" temp="$2" spool="$3" count_file="$4"
  local total truncated
  total="$(tr -d ' \t\r\n' < "$count_file" 2>/dev/null)"
  [ -n "$total" ] || total=0
  if [ "$total" -le "$LOG_HEAD_CAP" ]; then
    mv "$temp" "$log"
    return 0
  fi
  truncated="$log.truncate.tmp"
  # The truncation file is created through the same exclusive-descriptor
  # contract as every other artifact, so a pre-existing target there is
  # refused rather than clobbered and a symlink is never followed.
  open_exclusive_target "$truncated" || { echo "repro-check: could not create log temp file safely" >&2; exit 2; }
  # The truncation temp is owned from the moment it exists: a failure after
  # this point must not leave it behind.
  REPRO_RELAY_ARTIFACTS+=("$truncated")
  {
    head -c "$LOG_KEEP" "$temp"
    printf '\n[... truncated %s bytes ...]\n' "$((total - (LOG_KEEP * 2)))"
    tail -c "$LOG_TAIL_CAP" "$spool"
  } >&"$exclusive_fd"
  close_exclusive_target
  mv "$truncated" "$log"
  # The head temp is consumed by the publish; it must not survive it.
  rm -f "$temp" 2>/dev/null || true
}

# Runs one check leg. The status is reported through the global
# RUN_ONE_STATUS rather than on stdout: run_one must run in the CURRENT
# shell, because a command substitution would run it in a subshell where the
# relay globals are invisible to the exit trap that cleans them up, and where
# bash clears `set -e`.
RUN_ONE_STATUS=0

run_one() {
  local cwd="$1" log="$2" seconds="$3"; shift 3
  local status=0 pid child_pid=0 started timed=0 waited=0 temp parent
  local spool count_file chunk helper_pid_file relay_dir relay_pid=0 relay_done=0 relay_wait=0
  parent="$(dirname "$log")"
  trace_path_safe "$parent" dir || { echo "repro-check: log parent is missing or unsafe" >&2; exit 2; }
  refuse_nonregular_target "$log"
  temp="$log.run.tmp.$$.$RANDOM"
  relay_dir="$(mktemp -d "${TMPDIR:-/tmp}/issue-tracer-relay.XXXXXX")"
  spool="$relay_dir/spool"
  count_file="$relay_dir/count"
  chunk="$relay_dir/chunk"
  helper_pid_file="$relay_dir/helper.pid"
  fifo="$relay_dir/relay.fifo"
  REPRO_RELAY_DIRS+=("$relay_dir")
  REPRO_RELAY_PID=""
  REPRO_RELAY_DIR_ARTIFACTS="$relay_dir"
  # The log is opened and validated BEFORE the child runs, so an unsafe log
  # path fails closed without executing the check. The relay writes through
  # this descriptor; the child never inherits it.
  #
  # Ownership of the temporary log is established by the CREATION: the path
  # is registered for removal only once this run has created it. A path that
  # already existed and could not be opened is not this run's file and must
  # survive untouched.
  open_exclusive_target "$temp" || { echo "repro-check: could not create log temp file safely" >&2; exit 2; }
  if [ -n "${REPRO_CHECK_FD_DEBUG:-}" ]; then
    printf 'FDTGT exclusive_fd=%s log=%s\n' "${exclusive_fd:-unset}" "$temp" >&2
  fi
  REPRO_RELAY_ARTIFACTS=("$temp")
  # The child's output is carried by a FIFO so the relay can bound it while
  # the child runs. Without one the log would be written unbounded, so fail
  # closed instead of producing an unbounded artifact.
  mkfifo_cmd="${REPRO_CHECK_MKFIFO:-mkfifo}"
  if [ -z "$mkfifo_cmd" ] || ! command -v "$mkfifo_cmd" >/dev/null 2>&1 || ! "$mkfifo_cmd" "$fifo" 2>/dev/null; then
    echo "repro-check: could not create the bounded relay FIFO; refusing to write an unbounded log" >&2
    exit 2
  fi
  # The relay opens the FIFO for reading and the child's redirection opens it
  # for writing; the two rendezvous. The relay is checked for liveness before
  # the parent blocks on that open, so a relay that died cannot hang the run.
  ( bounded_relay "$spool" "$count_file" "$chunk" "$helper_pid_file" < "$fifo" ) &
  relay_pid=$!
  REPRO_RELAY_PID="$relay_pid"
  relay_wait=0
  while [ "$relay_wait" -lt 50 ]; do
    kill -0 "$relay_pid" 2>/dev/null && break
    relay_wait=$((relay_wait + 1))
    sleep 0.1
  done
  if ! kill -0 "$relay_pid" 2>/dev/null; then
    echo "repro-check: the bounded log relay did not start" >&2
    exit 2
  fi
  # Neutralize the log descriptor in the PARENT before the child is forked.
  # Closing alone is not portable: macOS bash 3.2 was observed to leave the log
  # descriptor (exclusive_fd) open through close_reserved_fds, and the child's
  # per-descriptor /dev/null redirections below were observed NOT to override an
  # inherited log descriptor, so the check could still write the log behind the
  # relay's back. Redirecting the descriptor to /dev/null here guarantees the
  # child inherits /dev/null at that descriptor instead of the log, even if the
  # later close fails. The relay was forked above and holds its own copy of the
  # descriptor, and publish_bounded_log re-opens the path, so nothing downstream
  # needs the original descriptor.
  if [ -n "${exclusive_fd:-}" ]; then
    eval "exec $exclusive_fd>/dev/null" || true
    # Verify the redirect took: if the descriptor is still open, close it
    # outright so the child cannot inherit the log even if the redirect failed.
    if true 2>/dev/null >&"$exclusive_fd"; then
      eval "exec $exclusive_fd>&-" || true
    fi
  fi
  # Close the reserved descriptors in the PARENT before the child is forked, so
  # the child never inherits them. The child-side call below remains a backstop.
  close_reserved_fds
  # The child's output goes to the FIFO. The reserved descriptor range is
  # redirected to /dev/null in the child's redirections so the check can never
  # write the log itself and bypass the bound. This does not rely on close:
  # macOS bash 3.2 was observed to leave fd 10 (the log) open through both the
  # per-descriptor and single-exec closes, so close alone is not portable.
  # close_reserved_fds inside the child stays as a backstop.
  if [ "${REPRO_CHECK_FORCE_FALLBACK:-0}" != "1" ] && command -v timeout >/dev/null 2>&1; then
    # The check runs as a background job and is waited for: a trapped signal
    # interrupts a wait, but bash defers a trap until the FOREGROUND command
    # finishes - so a foreground check would postpone the cleanup (and the
    # stopping of the relay's reader) until the check ended on its own.
    # The check runs in its own process group, so the teardown can stop the
    # whole tree - the check and anything it started - rather than only the
    # process that wraps it.
    if command -v setsid >/dev/null 2>&1; then
      ( cd "$cwd" && close_reserved_fds && null_reserved_fds && close_exclusive_target && exec setsid timeout --foreground -k 5 "${seconds}s" "$@" ) > "$fifo" 2>&1 3>/dev/null 4>/dev/null 5>/dev/null 6>/dev/null 7>/dev/null 8>/dev/null 9>/dev/null 10>/dev/null 11>/dev/null 12>/dev/null 13>/dev/null 14>/dev/null 15>/dev/null 16>/dev/null 17>/dev/null 18>/dev/null 19>/dev/null 20>/dev/null 21>/dev/null 22>/dev/null 23>/dev/null 24>/dev/null 25>/dev/null 26>/dev/null 27>/dev/null 28>/dev/null 29>/dev/null &
    else
      # Without setsid, job control gives the check its own process group,
      # so the teardown can still stop the whole tree.
      set -m
      ( cd "$cwd" && close_reserved_fds && null_reserved_fds && close_exclusive_target && timeout --foreground -k 5 "${seconds}s" "$@" ) > "$fifo" 2>&1 3>/dev/null 4>/dev/null 5>/dev/null 6>/dev/null 7>/dev/null 8>/dev/null 9>/dev/null 10>/dev/null 11>/dev/null 12>/dev/null 13>/dev/null 14>/dev/null 15>/dev/null 16>/dev/null 17>/dev/null 18>/dev/null 19>/dev/null 20>/dev/null 21>/dev/null 22>/dev/null 23>/dev/null 24>/dev/null 25>/dev/null 26>/dev/null 27>/dev/null 28>/dev/null 29>/dev/null &
      set +m
    fi
    child_pid=$!
    REPRO_CHECK_PID="$child_pid"
    wait "$child_pid" || status=$?
    # The check's group stays on record until the capture is over: a
    # descendant that inherited the output is still part of the tree the
    # runner owns, and the teardown stops it.
  else
    # POSIX watchdog fallback: run the child in its own process group so the
    # whole group (not just the immediate child) can be killed on timeout.
    if command -v setsid >/dev/null 2>&1; then
      ( cd "$cwd" && close_reserved_fds && null_reserved_fds && close_exclusive_target && exec setsid "$@" ) > "$fifo" 2>&1 3>/dev/null 4>/dev/null 5>/dev/null 6>/dev/null 7>/dev/null 8>/dev/null 9>/dev/null 10>/dev/null 11>/dev/null 12>/dev/null 13>/dev/null 14>/dev/null 15>/dev/null 16>/dev/null 17>/dev/null 18>/dev/null 19>/dev/null 20>/dev/null 21>/dev/null 22>/dev/null 23>/dev/null 24>/dev/null 25>/dev/null 26>/dev/null 27>/dev/null 28>/dev/null 29>/dev/null &
    else
      set -m
      ( cd "$cwd" && close_reserved_fds && null_reserved_fds && close_exclusive_target && "$@" ) > "$fifo" 2>&1 3>/dev/null 4>/dev/null 5>/dev/null 6>/dev/null 7>/dev/null 8>/dev/null 9>/dev/null 10>/dev/null 11>/dev/null 12>/dev/null 13>/dev/null 14>/dev/null 15>/dev/null 16>/dev/null 17>/dev/null 18>/dev/null 19>/dev/null 20>/dev/null 21>/dev/null 22>/dev/null 23>/dev/null 24>/dev/null 25>/dev/null 26>/dev/null 27>/dev/null 28>/dev/null 29>/dev/null &
      set +m
    fi
    pid=$!
    REPRO_CHECK_PID="$pid"
    started=$SECONDS
    while kill -0 "$pid" 2>/dev/null; do
      if [ "$((SECONDS - started))" -ge "$seconds" ]; then
        timed=1
        kill -TERM -- "-$pid" >/dev/null 2>&1 || kill -TERM "$pid" >/dev/null 2>&1 || true
        waited=0
        while [ "$waited" -lt 5 ] && kill -0 "$pid" 2>/dev/null; do sleep 1; waited=$((waited + 1)); done
        kill -KILL -- "-$pid" >/dev/null 2>&1 || kill -KILL "$pid" >/dev/null 2>&1 || true
        break
      fi
      sleep 1
    done
    wait "$pid" 2>/dev/null || status=$?
    # The check's group stays on record until the common teardown below: a
    # descendant that inherited the output is still part of the tree the
    # runner owns, on this branch as much as on the timeout branch.
    [ "$timed" -eq 0 ] || status=124
  fi
  # The child is gone, so the FIFO has no writer left - unless a descendant
  # that inherited the write end is still alive. The relay is therefore given
  # a bounded grace period and then stopped: waiting for an EOF that a
  # surviving writer will never send could hang the whole run.
  relay_wait=0
  while kill -0 "$relay_pid" 2>/dev/null; do
    relay_wait=$((relay_wait + 1))
    if [ "$relay_wait" -ge 50 ]; then
      kill -TERM "$relay_pid" 2>/dev/null || true
      sleep 0.5
      kill -KILL "$relay_pid" 2>/dev/null || true
      # The relay's own helper (the reader blocked on the FIFO) is stopped
      # too, so no relay process survives the run.
      if [ -s "$helper_pid_file" ]; then
        helper_pid="$(tr -d ' \t\r\n' < "$helper_pid_file" 2>/dev/null)"
        if [ -n "$helper_pid" ]; then
          kill -TERM "$helper_pid" 2>/dev/null || true
          sleep 0.2
          kill -KILL "$helper_pid" 2>/dev/null || true
        fi
      fi
      break
    fi
    sleep 0.1
  done
  wait "$relay_pid" 2>/dev/null || relay_done=$?
  REPRO_RELAY_PID=""
  close_exclusive_target
  # The check's process group is stopped here: the check itself has finished,
  # but a descendant that inherited the output may still be running and still
  # holds the FIFO's write end. The runner owns that tree.
  if [ -n "${REPRO_CHECK_PID:-}" ]; then
    kill -TERM -- "-$REPRO_CHECK_PID" 2>/dev/null || kill -TERM "$REPRO_CHECK_PID" 2>/dev/null || true
    sleep 0.2
    kill -KILL -- "-$REPRO_CHECK_PID" 2>/dev/null || kill -KILL "$REPRO_CHECK_PID" 2>/dev/null || true
    REPRO_CHECK_PID=""
  fi
  # A timed-out check is an interrupted capture EVEN WHEN the relay itself
  # exited cleanly: on macOS the descendant that holds the FIFO write end can
  # be stopped before the relay's grace period ends, so the relay reaches EOF
  # and reports success while the capture was still cut short. The incomplete
  # marker is therefore keyed on the TIMEOUT status, not on the relay's exit
  # status. A non-timeout run whose relay failed or had to be stopped captured
  # an unknown prefix and is never published as a complete log.
  if [ "$status" -eq 124 ]; then
    # The check timed out and the capture never reached a clean end of
    # file. The captured bytes are an unknown prefix, so NOT ONE of them is
    # published: the log states that the capture was incomplete, and the
    # run keeps its TIMEOUT status.
    # The paths are revalidated before the marker is written and again
    # before the publish: a substituted temp or leaf must not be written
    # through, and the parent must still be the one this run checked.
    refuse_nonregular_target "$temp"
    refuse_nonregular_target "$log"
    trace_path_safe "$parent" dir || { echo "repro-check: log parent became unsafe" >&2; exit 2; }
    printf '%s\n' '[... capture incomplete: the check was interrupted before its output ended ...]' > "$temp"
    refuse_nonregular_target "$log"
    trace_path_safe "$parent" dir || { echo "repro-check: log parent became unsafe" >&2; exit 2; }
    mv "$temp" "$log"
    # This leg's relay state is finished with, and it is removed before
    # the next leg starts.
    rm -f -- "$spool" "$count_file" 2>/dev/null || true
    rm -rf -- "$relay_dir" 2>/dev/null || true
    # The directory stays OWNED until its removal is confirmed: an
    # unresolved removal must still be known to the exit trap, which
    # retries it. The ownership list is not cleared here.
    if [ -d "$relay_dir" ]; then
      echo "repro-check: the relay scratch directory could not be removed: $relay_dir" >&2
    fi
    REPRO_RELAY_ARTIFACTS=()
    RUN_ONE_STATUS=124
    return 0
  fi
  if [ "$relay_done" -ne 0 ]; then
    echo "repro-check: the bounded log relay did not finish; refusing to publish an incomplete log" >&2
    exit 2
  fi
  trace_path_safe "$parent" dir || { echo "repro-check: log parent became unsafe" >&2; exit 2; }
  refuse_nonregular_target "$log"
  publish_bounded_log "$log" "$temp" "$spool" "$count_file"
  # The relay's whole directory goes with it - the FIFO inside it included -
  # so a successful run leaves nothing behind either.
  rm -rf "$relay_dir" 2>/dev/null || true
  # The directory stays owned until its removal is confirmed: an unresolved
  # removal must still be known to the exit trap, which retries it.
  if [ -d "$relay_dir" ]; then
    echo "repro-check: the relay scratch directory could not be removed: $relay_dir" >&2
  fi
  REPRO_RELAY_ARTIFACTS=()
  RUN_ONE_STATUS="$status"
}

worktree_path_safe() {
  local rel="$1" current part resolved target
  is_inside_root "$rel" || return 1
  [ -n "${worktree_real:-}" ] || return 1
  current="$worktree_real"
  while IFS= read -r part; do
    [ -n "$part" ] || continue
    current="$current/$part"
    [ -L "$current" ] && return 1
    if [ -e "$current" ]; then
      if [ -d "$current" ]; then
        resolved="$(cd "$current" 2>/dev/null && pwd -P)" || return 1
        case "$resolved/" in
          "$worktree_real/"*) ;;
          *) return 1 ;;
        esac
      elif [ "$current" != "$worktree_real/$rel" ] || [ ! -f "$current" ]; then
        return 1
      fi
    fi
  done <<EOF
$(printf '%s' "$rel" | tr '/' '\n')
EOF
  target="$worktree_real/$rel"
  [ ! -L "$target" ] || return 1
  return 0
}

copy_path() {
  local rel="$1" source target source_dir target_parent
  is_inside_root "$rel" || { echo "repro-check: --copy path must be repo-relative without ..: $rel" >&2; exit 2; }
  repo_path_safe "$rel" || { echo "repro-check: --copy path must remain inside repo without symlink components: $rel" >&2; exit 2; }
  source="$root_real/$rel"
  source_dir="$(cd "$(dirname "$source")" && pwd -P)"
  case "$source_dir" in "$root_real"|"$root_real"/*) ;; *) echo "repro-check: --copy path resolves outside repo: $rel" >&2; exit 2;; esac
  target="$worktree_real/$rel"
  target_parent="$(dirname "$target")"
  worktree_path_safe "$rel" || { echo "repro-check: --copy target must remain inside disposable worktree: $rel" >&2; exit 2; }
  mkdir -p -- "$target_parent"
  worktree_path_safe "$rel" || { echo "repro-check: --copy target became unsafe while preparing destination: $rel" >&2; exit 2; }
  rm -rf -- "$target"
  worktree_path_safe "$rel" || { echo "repro-check: --copy target became unsafe before copy: $rel" >&2; exit 2; }
  cp -R -- "$source" "$target"
  worktree_path_safe "$rel" || { echo "repro-check: --copy target became unsafe after copy: $rel" >&2; exit 2; }
}

link_deps() {
  [ "$deps" = link ] || return 0
  [ -e "$root/node_modules" ] || return 0
  local source_real linked_real
  source_real="$(cd "$root/node_modules" 2>/dev/null && pwd -P)" || { echo "repro-check: dependency source cannot be resolved" >&2; return 1; }
  # An existing directory, junction, or symlink is not silently accepted: it
  # must resolve to the exact dependency source this run would have linked.
  # This also rejects dangling links, which otherwise look absent to `-e`.
  if [ -e "$worktree/node_modules" ] || [ -L "$worktree/node_modules" ]; then
    linked_real="$(cd "$worktree/node_modules" 2>/dev/null && pwd -P)" || {
      echo "repro-check: existing dependency target cannot be resolved" >&2
      return 1
    }
    if [ "$source_real" = "$linked_real" ]; then
      return 0
    fi
    echo "repro-check: existing dependency target resolves to '$linked_real', expected '$source_real'" >&2
    return 1
  fi
  case "$(uname -s 2>/dev/null || true)" in
    MINGW* | MSYS* | CYGWIN*)
      local destination source
      destination="$(to_native_path "$worktree/node_modules")" || { echo "repro-check: cygpath is required to create a Windows dependency junction" >&2; return 1; }
      source="$(to_native_path "$root/node_modules")" || { echo "repro-check: cygpath is required to create a Windows dependency junction" >&2; return 1; }
      if ! command -v cmd >/dev/null 2>&1 || ! cmd //c mklink //J "$destination" "$source" >/dev/null 2>&1; then
        echo "repro-check: could not create dependency junction: $destination -> $source" >&2
        return 1
      fi
      ;;
    *)
      ln -s "$root/node_modules" "$worktree/node_modules" || { echo "repro-check: could not link dependency directory" >&2; return 1; }
      ;;
  esac
  linked_real="$(cd "$worktree/node_modules" 2>/dev/null && pwd -P)" || { echo "repro-check: dependency link cannot be resolved" >&2; return 1; }
  if [ "$source_real" != "$linked_real" ]; then
    echo "repro-check: dependency link resolved to '$linked_real', expected '$source_real'" >&2
    return 1
  fi
}

quoted_argv() { local arg; for arg in "$@"; do printf '%q ' "$arg"; done; }

do_run() {
  local base="" class="" check_id="" expect="" timeout_seconds=600 deps=link arg base_status head_status base_result head_result verdict exit_code=0
  local base_only=0
  local copies=()
  local frozen_paths=() frozen_blobs=() index
  trace_dir=""; slug=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --base) [ "$#" -ge 2 ] || usage; base="$2"; shift 2;;
      --class) [ "$#" -ge 2 ] || usage; class="$2"; shift 2;;
      --id) [ "$#" -ge 2 ] || usage; check_id="$2"; shift 2;;
      --expect) [ "$#" -ge 2 ] || usage; expect="$2"; shift 2;;
      --copy) [ "$#" -ge 2 ] || usage; copies+=("$2"); shift 2;;
      --frozen-copy)
        [ "$#" -ge 3 ] && is_sha1 "$3" || usage
        frozen_paths+=("$2"); frozen_blobs+=("$3"); shift 3;;
      --base-only) base_only=1; shift;;
      --deps) [ "$#" -ge 2 ] || usage; deps="$2"; shift 2;;
      --timeout) [ "$#" -ge 2 ] || usage; timeout_seconds="$2"; shift 2;;
      --slug) [ "$#" -ge 2 ] || usage; slug="$2"; shift 2;;
      --trace-dir) [ "$#" -ge 2 ] || usage; trace_dir="$2"; shift 2;;
      --) shift; break;;
      *) usage;;
    esac
  done
  [ "$#" -gt 0 ] || usage
  valid_slug "$slug" && valid_id "$check_id" || { echo "repro-check: invalid slug or check id" >&2; exit 2; }
  case "$base" in ''|-*) echo "repro-check: --base must name a commit" >&2; exit 2;; esac
  git rev-parse --verify --quiet "$base^{commit}" >/dev/null || { echo "repro-check: --base does not resolve to a commit" >&2; exit 2; }
  case "$class" in DISCRIMINATING|PRESERVING|NEW-SURFACE) ;; *) echo "repro-check: unknown class" >&2; exit 2;; esac
  case "$deps" in link|none) ;; *) echo "repro-check: --deps must be link or none" >&2; exit 2;; esac
  case "$timeout_seconds" in ''|*[!0-9]*|0) echo "repro-check: --timeout must be a positive integer" >&2; exit 2;; esac
  case "$class" in DISCRIMINATING|NEW-SURFACE) [ -n "$expect" ] || { echo "repro-check: --expect is required for $class" >&2; exit 2; };; esac
  has_bad_control "$expect" && { echo "repro-check: --expect cannot contain control bytes" >&2; exit 2; }
  trace_for
  require_contained "$trace_dir"
  require_contained "$trace_dir/repro"
  refuse_ancestor_symlink_escape "$trace_dir/repro"
  mkdir -p "$trace_dir/repro"
  require_contained "$trace_dir/repro"
  set_trace_root
  trace_path_safe "$trace_dir/repro" dir || { echo "repro-check: repro directory is missing or unsafe" >&2; exit 2; }
  worktree="$(mktemp -d "${TMPDIR:-/tmp}/issue-tracer-repro.XXXXXX")"
  cleanup() { cleanup_relay_artifacts; git worktree remove --force "$worktree" >/dev/null 2>&1 || true; rm -rf "$worktree"; }
  # A caught signal ENDS the run: the handler returns, and a handler that
  # returns would let the run continue into another leg or start another
  # reader after the teardown.
  trap cleanup EXIT
  trap 'cleanup; exit 143' HUP INT TERM
  git worktree add --detach "$worktree" "$base" >/dev/null 2>&1 || { echo "repro-check: could not create disposable worktree" >&2; exit 2; }
  worktree_real="$(cd "$worktree" 2>/dev/null && pwd -P)" || { echo "repro-check: disposable worktree cannot be resolved" >&2; exit 2; }
  for arg in ${copies[@]+"${copies[@]}"}; do copy_path "$arg"; done
  index=0
  for arg in ${frozen_paths[@]+"${frozen_paths[@]}"}; do
    repo_file_safe "$arg" || { echo "repro-check: frozen input is not a regular repository file" >&2; exit 2; }
    copy_path "$arg"
    if [ ! -f "$worktree_real/$arg" ] || [ "$(git -C "$root_real" hash-object --path="$arg" "$worktree_real/$arg")" != "${frozen_blobs[$index]}" ]; then
      echo "repro-check: copied input differs from its frozen blob: $arg" >&2; exit 2
    fi
    index=$((index + 1))
  done
  link_deps
  run_one "$worktree" "$trace_dir/repro/$check_id.base.log" "$timeout_seconds" "$@"
  base_status="$RUN_ONE_STATUS"
  trace_path_safe "$trace_dir/repro/$check_id.base.log" file || { echo "repro-check: base log was not created safely" >&2; exit 2; }
  if [ "$base_only" -eq 1 ]; then
    printf 'base %s: %s exit=%s log=repro/%s.base.log\n' "$check_id" "$base" "$base_status" "$check_id"
    case "$class:$base_status" in
      PRESERVING:0) exit 0;;
      NEW-SURFACE:126|NEW-SURFACE:127) grep -Eq -- "$expect" "$trace_dir/repro/$check_id.base.log"; exit $?;;
      *:0|*:124|*:125|*:126|*:127|PRESERVING:*) exit 1;;
      *) grep -Eq -- "$expect" "$trace_dir/repro/$check_id.base.log"; exit $?;;
    esac
  fi
  run_one "$root" "$trace_dir/repro/$check_id.head.log" "$timeout_seconds" "$@"
  head_status="$RUN_ONE_STATUS"
  trace_path_safe "$trace_dir/repro/$check_id.head.log" file || { echo "repro-check: head log was not created safely" >&2; exit 2; }
  if [ "$base_status" -eq 124 ] || [ "$head_status" -eq 124 ]; then
    base_result="TIMEOUT"; head_result="TIMEOUT"; verdict="FAIL"; exit_code=6
  elif [ "$class" = DISCRIMINATING ]; then
    if [ "$base_status" -eq 0 ]; then base_result="VACUOUS"; verdict="VACUOUS"; exit_code=4
    elif trace_path_safe "$trace_dir/repro/$check_id.base.log" file && grep -Eq -- "$expect" "$trace_dir/repro/$check_id.base.log"; then
      base_result="RED"
      if [ "$head_status" -eq 0 ]; then head_result="GREEN"; verdict="PASS"; else head_result="FAIL"; verdict="FAIL"; exit_code=5; fi
    else base_result="ERROR"; verdict="ERROR"; exit_code=3; fi
  elif [ "$class" = PRESERVING ]; then
    base_result="$( [ "$base_status" -eq 0 ] && echo GREEN || echo FAIL )"
    head_result="$( [ "$head_status" -eq 0 ] && echo GREEN || echo FAIL )"
    if [ "$base_status" -eq 0 ] && [ "$head_status" -eq 0 ]; then verdict=PASS; else verdict=FAIL; exit_code=5; fi
  else
    if [ "$base_status" -ne 0 ] && trace_path_safe "$trace_dir/repro/$check_id.base.log" file && grep -Eq -- "$expect" "$trace_dir/repro/$check_id.base.log"; then
      base_result="ERROR"
      if [ "$head_status" -eq 0 ]; then head_result="GREEN"; verdict=PASS; else head_result="FAIL"; verdict=FAIL; exit_code=5; fi
    else base_result="FAIL"; head_result="$( [ "$head_status" -eq 0 ] && echo GREEN || echo FAIL )"; verdict=FAIL; exit_code=5; fi
  fi
  [ -n "${head_result:-}" ] || head_result="$( [ "$head_status" -eq 0 ] && echo GREEN || echo FAIL )"
  printf '### Check %s (%s)\n- base: %s exit=%s result=%s log=repro/%s.base.log\n- head: %s exit=%s result=%s log=repro/%s.head.log\n- argv: %s\n- expect: %s\n- verdict: %s\n' "$check_id" "$class" "$base" "$base_status" "$base_result" "$check_id" "$(git rev-parse HEAD)" "$head_status" "$head_result" "$check_id" "$(quoted_argv "$@")" "${expect:--}" "$verdict"
  exit "$exit_code"
}

acceptance_rows() {
  local file="$trace_dir/02-reproduction.md"
  trace_path_safe "$file" file || return 1
  if [ "$(wc -c < "$file")" -gt 2097152 ]; then
    echo "repro-check: acceptance source exceeds 2 MiB" >&2; return 1
  fi
  awk -F '|' '
    # Acceptance tables deliberately accept LF and CRLF files. Remove only
    # the record terminator CR; an embedded CR remains a rejected control byte.
    { sub(/\r$/, "", $0) }
    /^## Acceptance checks$/ { in_table = 1; next }
    /^## / { if (in_table) in_table = 0 }
    !in_table { next }
    $0 == "| AC | class | check | argv | expect | pre-fix | post-fix | notes |" { header = 1; next }
    /^\|[-[:space:]|]+\|[[:space:]]*$/ { next }
    /^\|[[:space:]]*AC[0-9]+[[:space:]]*\|/ {
      if (NF != 10) { bad = 1; next }
      for (i = 2; i <= 9; i++) {
        cell = $i
        sub(/^[ \t]+/, "", cell)
        sub(/[ \t]+$/, "", cell)
        if (cell ~ /[[:cntrl:]]/) bad = 1
        cells[i] = cell
      }
      print cells[2] "\t" cells[3] "\t" cells[4] "\t" cells[5] "\t" cells[6]
      count += 1
      next
    }
    /^\|/ { bad = 1 }
    END { if (!header || bad || count == 0) exit 1 }
  ' "$file"
}

semantic_digest() {
  local canonical
  canonical="$(acceptance_rows)" || {
    echo "repro-check: acceptance table is missing or malformed" >&2
    return 1
  }
  printf '%s\n' "$canonical" | git hash-object --stdin
}

verify_manifest_semantics() {
  local manifest="$1" rows table_exec manifest_exec manifest_semantics
  trace_path_safe "$manifest" file || return 1
  validate_manifest "$manifest" "" allow-legacy-format-only
  rows="$(acceptance_rows)" || {
    echo "repro-check: acceptance table is missing or malformed" >&2
    return 1
  }
  table_exec="$(printf '%s\n' "$rows" | awk -F '\t' '$2 != "NON-EXECUTABLE" { print $3 "\t" $4 "\t" $5 }' | LC_ALL=C sort)"
  # A single acceptance check may freeze multiple files. The manifest keeps
  # one row per (path, check-id) pair for file-integrity replay, while the
  # acceptance table has one semantic row per check. Collapse the effective
  # manifest by check-id here, but reject a hand-edited manifest that gives one
  # check divergent argv/expect semantics on different paths.
  if ! manifest_semantics="$(awk -F '\t' '
    NR > 1 {
      pair = length($3) ":" $3 ":" $6
      latest_seq[pair] = $1
      latest_check[pair] = $6
      latest_argv[pair] = $7
      latest_expect[pair] = $8
      latest_base[pair] = $9
    }
    END {
      for (pair in latest_check) {
        check = latest_check[pair]
        if (seen[check] && (check_argv[check] != latest_argv[pair] || check_expect[check] != latest_expect[pair] || check_base[check] != latest_base[pair])) {
          exit 1
        }
        seen[check] = 1
        check_argv[check] = latest_argv[pair]
        check_expect[check] = latest_expect[pair]
        check_base[check] = latest_base[pair]
      }
      for (check in seen) print check "\t" check_argv[check] "\t" check_expect[check]
    }
  ' "$manifest")"; then
    echo "repro-check: checkpoint manifest has divergent semantics for one check" >&2
    return 1
  fi
  manifest_exec="$(printf '%s\n' "$manifest_semantics" | LC_ALL=C sort)"
  if [ "$table_exec" = "$manifest_exec" ]; then
    return 0
  fi
  echo "repro-check: acceptance table semantics do not match checkpoint manifest" >&2
  return 1
}

do_checkpoint() (
  local reason="-" check_id="" argv="" expect="" base="" path manifest seq=0 kind mode blob row
  local candidate original="" table="" checked manifest_version=2 manifest_header=""
  local paths=() rows=()
  trace_dir=""; slug=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --slug) [ "$#" -ge 2 ] || usage; slug="$2"; shift 2;; --trace-dir) [ "$#" -ge 2 ] || usage; trace_dir="$2"; shift 2;;
      --reason) [ "$#" -ge 2 ] || usage; reason="$2"; shift 2;; --id) [ "$#" -ge 2 ] || usage; check_id="$2"; shift 2;;
      --argv) [ "$#" -ge 2 ] || usage; argv="$2"; shift 2;; --expect) [ "$#" -ge 2 ] || usage; expect="$2"; shift 2;; --base) [ "$#" -ge 2 ] || usage; base="$2"; shift 2;;
      --) shift; break;; *) break;;
    esac
  done
  [ "$#" -gt 0 ] || usage
  valid_slug "$slug" && valid_id "$check_id" || { echo "repro-check: invalid slug or check id" >&2; exit 2; }
  case "$reason" in -) kind=CHECKPOINT;; CHECK_WRONG|AC_CHANGED_BY_USER) kind=AMEND;; *) echo "repro-check: invalid amendment reason (use CHECK_WRONG or AC_CHANGED_BY_USER)" >&2; exit 2;; esac
  case "$base" in ''|-*) echo "repro-check: --base must name a commit" >&2; exit 2;; esac
  git rev-parse --verify --quiet "$base^{commit}" >/dev/null || { echo "repro-check: --base does not resolve to a commit" >&2; exit 2; }
  if has_bad_control "$argv" || has_bad_control "$expect"; then
    echo "repro-check: manifest fields cannot contain control bytes" >&2
    exit 2
  fi
  trace_for
  require_contained "$trace_dir"
  require_contained "$trace_dir/repro"
  refuse_ancestor_symlink_escape "$trace_dir/repro"
  mkdir -p "$trace_dir/repro"
  require_contained "$trace_dir/repro"
  set_trace_root
  manifest="$trace_dir/repro/checkpoint.manifest"
  trace_path_safe "$trace_dir/repro" dir || { echo "repro-check: repro directory is missing or unsafe" >&2; exit 2; }
  trace_path_safe "$manifest" file || true
  refuse_nonregular_target "$manifest"
  # validate_manifest owns the header check: it is strictly stronger than the
  # old `grep -Fx` (which matched the string on ANY line) and additionally
  # proves the recorded count, the seq run, and the field count.
  if [ -f "$manifest" ]; then
    original="$(git hash-object --no-filters "$manifest")"
    seq="$(awk 'END {print NR - 1}' "$manifest")"
  fi
  if [ "$kind" = AMEND ] && [ -f "$manifest" ]; then
    # An amendment may be the next step in reconciling two same-path checks
    # that captured different bytes. Strict verification still rejects the
    # intermediate manifest; permit only this targeted append to proceed. The
    # legacy FORMAT_ONLY exception is validation-only: the reason parser above
    # still rejects a newly requested FORMAT_ONLY amendment.
    validate_manifest "$manifest" allow-conflicts allow-legacy-format-only
  elif [ -f "$manifest" ]; then
    validate_manifest "$manifest"
  fi
  base="$(git rev-parse "$base^{commit}")"
  for path in "$@"; do
    is_inside_root "$path" || { echo "repro-check: checkpoint path must be repo-relative without ..: $path" >&2; exit 2; }
    has_bad_path "$path" && { echo "repro-check: checkpoint path cannot contain control bytes" >&2; exit 2; }
    repo_file_safe "$path" || { echo "repro-check: checkpoint path must be a regular in-repository file: $path" >&2; exit 2; }
    # Re-running the sanctioned `checkpoint` command on an already-frozen pair
    # would append a fresh CHECKPOINT row that last-writer-wins re-baselines a
    # weakened check to green in do_verify. Refuse it: superseding a frozen
    # pair requires an AMEND row that names a reason and stays in the file.
    for checked in ${paths[@]+"${paths[@]}"}; do
      [ "$path" != "$checked" ] || { echo "repro-check: $path ($check_id) is already frozen in this invocation" >&2; exit 2; }
    done
    paths+=("$path")
    if [ "$kind" = CHECKPOINT ] && manifest_has_pair "$manifest" "$path" "$check_id"; then
      echo "repro-check: $path ($check_id) is already frozen; supersede it with --reason CHECK_WRONG|AC_CHANGED_BY_USER" >&2
      exit 2
    fi
    if [ "$kind" = AMEND ] && ! manifest_has_pair "$manifest" "$path" "$check_id"; then
      echo "repro-check: $path ($check_id) cannot be amended before it is checkpointed" >&2
      exit 2
    fi
    # Always capture the current bytes for a new pair. Do not inherit the blob
    # from another check that happens to use the same path.
    blob="$(git hash-object "$root_real/$path")"
    mode="$(git ls-files -s -- "$path" | awk 'NR==1 {print $1}')"
    [ -n "$mode" ] || { [ -x "$root_real/$path" ] && mode=100755 || mode=100644; }
    seq=$((seq + 1))
    row="$(printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s' "$seq" "$kind" "$path" "$blob" "$mode" "$check_id" "$argv" "$expect" "$base" "$reason")"
    rows+=("$row")
  done
  if trace_path_safe "$trace_dir/02-reproduction.md" file; then
    table="$(acceptance_rows)" || { echo "repro-check: invalid acceptance table for replay generation" >&2; exit 2; }
  fi
  # Keep historical canonical drivers byte-compatible. Once a checkpoint
  # uses a portable driver, its format must survive a later layout change.
  if [ -n "$original" ]; then
    IFS= read -r manifest_header < "$manifest" || [ -n "$manifest_header" ]
  fi
  if [[ "$manifest_header" == '# issue-tracer checkpoint manifest v3 rows='* ]] ||
     ! repo_file_safe '.opencode/skills/issue-tracer/scripts/repro-check.sh' ||
     [ ! -r "$root_real/.opencode/skills/issue-tracer/scripts/repro-check.sh" ]; then
    manifest_version=3
  fi
  candidate="$(mktemp "$trace_dir/repro/.checkpoint-manifest.XXXXXX")"
  trap 'rm -f -- "$candidate"' EXIT
  {
    printf '# issue-tracer checkpoint manifest v%s rows=%s\n' "$manifest_version" "$seq"
    if [ -n "$original" ]; then awk 'NR > 1' "$manifest"; fi
    printf '%s\n' "${rows[@]}"
  } >"$candidate"
  if [ -n "$table" ]; then
    printf '%s\n' "$table" | node "$script_dir/generate-checkpoint-artifacts.mjs" "$candidate" "$trace_dir" "$slug" --publish "$original"
  else
    node "$script_dir/generate-checkpoint-artifacts.mjs" "$candidate" "$trace_dir" "$slug" --publish "$original" </dev/null
  fi
  for path in ${paths[@]+"${paths[@]}"}; do echo "checkpoint: $kind $path"; done
)

do_verify() {
  local manifest line path old check_id new changed=0
  trace_dir=""; slug=""
  while [ "$#" -gt 0 ]; do case "$1" in --slug) [ "$#" -ge 2 ] || usage; slug="$2"; shift 2;; --trace-dir) [ "$#" -ge 2 ] || usage; trace_dir="$2"; shift 2;; *) usage;; esac; done
  valid_slug "$slug" || { echo "repro-check: invalid slug" >&2; exit 2; }
  trace_for
  set_trace_root
  manifest="$trace_dir/repro/checkpoint.manifest"
  trace_path_safe "$manifest" file || { echo "repro-check: checkpoint manifest missing or invalid" >&2; exit 2; }
  # Iterating only the surviving rows would silently drop a frozen check when a
  # row is deleted OR the tail is truncated, so structure - header count, seq
  # run, field count - is proven before any row is replayed.
  validate_manifest "$manifest" "" allow-legacy-format-only
  while IFS=$'\t' read -r path old check_id; do
    if [ -z "$path" ] || ! is_inside_root "$path" || ! valid_id "$check_id"; then
      echo "repro-check: checkpoint manifest contains an unsafe path or invalid check id" >&2
      exit 2
    fi
    if ! repo_file_safe "$path"; then
      echo "CHANGED $path $old MISSING"; changed=1; continue
    fi
    new="$(git hash-object "$root_real/$path")"
    if [ "$old" = "$new" ]; then echo "OK $path ($check_id)"; else echo "CHANGED $path $old $new ($check_id)"; changed=1; fi
  done < <(awk -F '\t' '
    NR > 1 {
      pair = length($3) ":" $3 ":" $6
      latest_seq[pair] = $1
      latest_path[pair] = $3
      latest_blob[pair] = $4
      latest_check[pair] = $6
    }
    END {
      for (pair in latest_path) print latest_seq[pair] "\t" latest_path[pair] "\t" latest_blob[pair] "\t" latest_check[pair]
    }
  ' "$manifest" | sort -n -k1,1 | cut -f2-)
  [ "$changed" -eq 0 ] || exit 1
}

do_verify_semantics() {
  local manifest
  trace_dir=""; slug=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --slug) [ "$#" -ge 2 ] || usage; slug="$2"; shift 2;;
      --trace-dir) [ "$#" -ge 2 ] || usage; trace_dir="$2"; shift 2;;
      *) usage;;
    esac
  done
  valid_slug "$slug" || { echo "repro-check: invalid slug" >&2; exit 2; }
  trace_for
  set_trace_root
  manifest="$trace_dir/repro/checkpoint.manifest"
  trace_path_safe "$manifest" file || { echo "repro-check: checkpoint manifest missing or invalid" >&2; exit 2; }
  verify_manifest_semantics "$manifest"
  echo "semantics: OK"
}

do_verify_generated() {
  local manifest table=""
  do_verify "$@"
  manifest="$trace_dir/repro/checkpoint.manifest"
  if trace_path_safe "$trace_dir/02-reproduction.md" file; then
    table="$(acceptance_rows)" || { echo "repro-check: invalid acceptance table for replay verification" >&2; exit 2; }
    verify_manifest_semantics "$manifest"
  fi
  printf '%s\n' "$table" | node "$script_dir/generate-checkpoint-artifacts.mjs" "$manifest" "$trace_dir" "$slug" --verify
}

state_value() {
  local key="$1" state_file="$trace_dir/state.md"
  [ -n "$trace_dir" ] || state_file="$root/.agents/issue-traces/$slug/state.md"
  state_file="$(to_shell_path "$state_file")"
  trace_path_safe "$state_file" file || return 0
  awk -F ': ' -v key="$key" '$1 == key { print substr($0, length(key) + 3); exit }' "$state_file" 2>/dev/null || true
}

receipt_for() {
  local manifest="$1" digest semantics tree
  trace_path_safe "$manifest" file || { echo "repro-check: checkpoint manifest missing or unsafe" >&2; exit 2; }
  digest="$(git hash-object --no-filters "$manifest")"
  semantics="$(semantic_digest)" || exit 2
  tree="$(state_value checkpoint-tree-id)"
  is_sha1 "$tree" || { echo "repro-check: state.md has no valid checkpoint-tree-id" >&2; exit 2; }
  printf 'issue-tracer-checkpoint-v1 slug=%s manifest=%s semantics=%s tree=%s\n' "$slug" "$digest" "$semantics" "$tree"
}

do_anchor() {
  local manifest
  trace_dir=""; slug=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --slug) [ "$#" -ge 2 ] || usage; slug="$2"; shift 2;;
      --trace-dir) [ "$#" -ge 2 ] || usage; trace_dir="$2"; shift 2;;
      *) usage;;
    esac
  done
  valid_slug "$slug" || { echo "repro-check: invalid slug" >&2; exit 2; }
  trace_for
  set_trace_root
  manifest="$trace_dir/repro/checkpoint.manifest"
  trace_path_safe "$manifest" file || { echo "repro-check: checkpoint manifest missing or invalid" >&2; exit 2; }
  # Verification diagnostics are intentionally kept on stderr by do_verify;
  # anchor's stdout is a machine-readable, single-line receipt for reviewers
  # to copy without filtering replay output.
  do_verify --slug "$slug" --trace-dir "$trace_dir" >/dev/null
  verify_manifest_semantics "$manifest" >/dev/null
  receipt_for "$manifest"
}

do_verify_anchor() {
  local receipt="" published="" body="" external="" manifest expected_digest expected_semantics expected_tree parsed_slug parsed_manifest parsed_semantics parsed_tree
  trace_dir=""; slug=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --slug) [ "$#" -ge 2 ] || usage; slug="$2"; shift 2;;
      --trace-dir) [ "$#" -ge 2 ] || usage; trace_dir="$2"; shift 2;;
      --receipt) [ "$#" -ge 2 ] || usage; receipt="$2"; shift 2;;
      --published) [ "$#" -ge 2 ] || usage; published="$2"; shift 2;;
      *) usage;;
    esac
  done
  valid_slug "$slug" || { echo "repro-check: invalid slug" >&2; exit 2; }
  case "$receipt" in *$'\n'*|*$'\r'*|*$'\t'*) echo "repro-check: anchor receipt must be one single line" >&2; exit 2;; esac
  if ! printf '%s\n' "$receipt" | grep -Eq '^issue-tracer-checkpoint-v1 slug=[a-z0-9-]+ manifest=[0-9a-f]{40} semantics=[0-9a-f]{40} tree=[0-9a-f]{40}$'; then
    echo "repro-check: malformed anchor receipt" >&2
    exit 2
  fi
  parsed_slug="${receipt#*slug=}"; parsed_slug="${parsed_slug%% manifest=*}"
  parsed_manifest="${receipt#*manifest=}"; parsed_manifest="${parsed_manifest%% semantics=*}"
  parsed_semantics="${receipt#*semantics=}"; parsed_semantics="${parsed_semantics%% tree=*}"
  parsed_tree="${receipt##* tree=}"
  [ "$parsed_slug" = "$slug" ] || { echo "repro-check: anchor receipt slug does not match --slug" >&2; exit 2; }
  trace_for
  set_trace_root
  if [ -n "$published" ]; then
    local comment_pattern='^https://github\.com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/issues/([1-9][0-9]*)#issuecomment-([1-9][0-9]*)$'
    [[ "$published" =~ $comment_pattern ]] || { echo "repro-check: invalid published issue comment URL" >&2; exit 2; }
    local repo="${BASH_REMATCH[1]}" number="${BASH_REMATCH[2]}" comment_id="${BASH_REMATCH[3]}"
    local bound origin expected_issue remote_issue repo_lower
    repo_lower="$(printf '%s' "$repo" | tr '[:upper:]' '[:lower:]')"
    expected_issue="https://github.com/$repo_lower/issues/$number"
    bound="$(state_value published-issue)"
    origin="$(git -C "$root_real" config --get remote.origin.url || true)"
    case "$(printf '%s' "${origin%.git}" | tr '[:upper:]' '[:lower:]')" in
      "https://github.com/$repo_lower"|"git@github.com:$repo_lower"|"ssh://git@github.com/$repo_lower") ;;
      *) echo "repro-check: published comment repository differs from origin" >&2; exit 2;;
    esac
    if [ -n "$bound" ] && [ "$(printf '%s' "$bound" | tr '[:upper:]' '[:lower:]')" != "$expected_issue" ]; then
      echo "repro-check: published comment issue differs from trace issue" >&2; exit 2
    fi
    body="$(bounded_gh_api 15 "repos/$repo/issues/comments/$comment_id" --jq '.issue_url, .body')" || { echo "repro-check: could not retrieve published receipt" >&2; exit 1; }
    remote_issue="${body%%$'\n'*}"
    if [ "$(printf '%s' "$remote_issue" | tr '[:upper:]' '[:lower:]')" != "https://api.github.com/repos/$repo_lower/issues/$number" ]; then
      echo "repro-check: published comment belongs to a different issue" >&2; exit 1
    fi
    body="${body#*$'\n'}"
    external="$(printf '%s\n' "$body" | awk '/^issue-tracer-checkpoint-v1 / { sub(/\r$/, ""); print; n++ } END { if (n != 1) exit 1 }')" || { echo "repro-check: expected one published receipt" >&2; exit 1; }
    [ "$external" = "$receipt" ] || { echo "repro-check: published receipt differs" >&2; exit 1; }
  fi
  manifest="$trace_dir/repro/checkpoint.manifest"
  trace_path_safe "$manifest" file || { echo "repro-check: checkpoint manifest missing or invalid" >&2; exit 2; }
  do_verify --slug "$slug" --trace-dir "$trace_dir"
  trace_path_safe "$manifest" file || { echo "repro-check: checkpoint manifest became unsafe" >&2; exit 2; }
  verify_manifest_semantics "$manifest" >/dev/null
  expected_digest="$(git hash-object --no-filters "$manifest")"
  expected_semantics="$(semantic_digest)"
  expected_tree="$(state_value checkpoint-tree-id)"
  [ "$expected_digest" = "$parsed_manifest" ] || { echo "repro-check: anchor manifest digest does not match checkpoint manifest" >&2; exit 1; }
  [ "$expected_semantics" = "$parsed_semantics" ] || { echo "repro-check: anchor semantic digest does not match acceptance table" >&2; exit 1; }
  [ "$expected_tree" = "$parsed_tree" ] || { echo "repro-check: anchor tree does not match state.md checkpoint-tree-id" >&2; exit 1; }
}

command="${1:-}"; shift || true
case "$command" in
  run) do_run "$@";;
  checkpoint) do_checkpoint "$@";;
  verify-checkpoint) do_verify "$@";;
  verify-semantics) do_verify_semantics "$@";;
  verify-generated) do_verify_generated "$@";;
  anchor) do_anchor "$@";;
  verify-anchor) do_verify_anchor "$@";;
  *) usage;;
esac
