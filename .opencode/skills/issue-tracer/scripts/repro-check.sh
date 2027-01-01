#!/usr/bin/env bash
# repro-check.sh - disposable-worktree acceptance checks for issue-tracer v3.
set -eu
export LC_ALL=C

# Check-log bounds, FIXED so the relay's artifact stays byte-identical to the
# historical post-execution one: LOG_HEAD_CAP is the growth ceiling while the
# child runs (2 MiB); LOG_KEEP and LOG_TAIL_CAP are the leading and trailing
# windows kept (1 MiB each).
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
REPRO_RUN_MARK=""
REPRO_INTERRUPTED=""
REPRO_TRACKED="?"
REPRO_UNCONFIRMED="repro-check: could not confirm that every process of the check has stopped"
# Teardown-test seam: record the shell PID when REPRO_RUN_PIDFILE is set, so a
# test can signal it (a harness kill misses the trap on Windows).
if [ -n "${REPRO_RUN_PIDFILE:-}" ]; then
  printf '%s\n' "$$" > "$REPRO_RUN_PIDFILE"
fi

usage() { echo "usage: repro-check.sh {run|checkpoint|verify-checkpoint|verify-semantics|verify-generated|anchor|verify-anchor} --slug <slug> ..." >&2; exit 2; }

# Print the given /proc files that hold this run's marker. Git Bash `grep` can
# crash (status 129) on one process: halve the list, so that this process cannot
# hide the others. Status 1: the scan is not complete.
find_marked() {
  local rc=0 half=$(($# / 2))
  grep -lzxF -- "$REPRO_RUN_MARK=1" "$@" 2>/dev/null || rc=$?
  [ "$rc" -gt 2 ] || return 0
  [ "$rc" -ge 128 ] && [ "$half" -gt 0 ] || return 1
  rc=0
  find_marked "${@:1:half}" || rc=1
  find_marked "${@:half+1}" || rc=1
  return "$rc"
}

# Stop the check's processes that left its process group (`set -m`, `setsid`,
# nested `timeout`). Only a process whose own environment holds this run's marker
# is a target. The marker is read again right before each signal, because a pid
# can be reused. Two finished empty passes end it ($1 are done): a process in
# `exec` may be unreadable. From pass 3 and after 10 s, an unfinished empty pass
# also ends it, with the message. KILL only: Git Bash passes TERM on to the pid's
# Windows children, and a reused pid can list a stranger there.
stop_marked_processes() {
  local empty="${1:-0}" pass files file finished started=$SECONDS
  [ -n "$REPRO_RUN_MARK" ] || return 0
  [ -r /proc/self/environ ] || { stop_tracked_processes; return 0; }
  for pass in 1 2 3 4 5 6 7 8; do
    finished=1
    files="$(find_marked /proc/[0-9]*/environ)" || finished=0
    if [ -z "$files" ]; then
      empty=$((empty + finished))
      [ "$empty" -lt 2 ] || return 0
      [ "$finished" -eq 1 ] || [ "$pass" -lt 3 ] || [ "$((SECONDS - started))" -lt 10 ] || break
      continue
    fi
    empty=0
    for file in $files; do
      grep -qzxF -- "$REPRO_RUN_MARK=1" "$file" 2>/dev/null || continue
      file="${file#/proc/}"
      kill -KILL "${file%/environ}" 2>/dev/null || true
    done
    sleep 0.2
  done
  echo "$REPRO_UNCONFIRMED" >&2
}

# macOS has no /proc. Record the live descendants of the check as "pid
# start-time": an orphan stays known, a reused pid does not match. Pid $1, the
# check, starts the record. Status 1: no reading, same record.
track_descendants() {
  local list root="${1:-}"
  [ ! -r /proc/self/environ ] || return 0
  [ "$REPRO_TRACKED" = "?" ] || root=""
  list="$(TZ=UTC0 LC_ALL=C ps -axo pid=,ppid=,stat=,lstart= 2>/dev/null)" && [ -n "$list" ] || return 1
  list="$(printf '%s\n' "$list" | KNOWN="$REPRO_TRACKED" awk -v root="$root" '
    BEGIN { n = split(ENVIRON["KNOWN"], k, "\n"); for (i = 1; i <= n; i++) known[k[i]] = 1 }
    $3 !~ /^Z/ { id[$1] = $1 " " $4 " " $5 " " $6 " " $7 " " $8; up[$1] = $2
      if ($1 == root || id[$1] in known) mine[$1] = 1 }
    END { do { more = 0; for (p in up) if (!(p in mine) && up[p] in mine) more = mine[p] = 1 } while (more)
      for (p in mine) print id[p] }')" || return 1
  [ "$REPRO_TRACKED$list" = "?" ] || REPRO_TRACKED="$list"
}

# Each pass reads the list again right before its signals. Record "?": no reading
# found the check.
stop_tracked_processes() {
  local pass pid rest
  [ "$REPRO_TRACKED" != "?" ] || { echo "$REPRO_UNCONFIRMED" >&2; return 0; }
  for pass in 1 2 3 4 5 6 7 8; do
    if track_descendants; then
      [ -n "$REPRO_TRACKED" ] || return 0
      while read -r pid rest; do kill -KILL "$pid" 2>/dev/null || true; done <<< "$REPRO_TRACKED"
    fi
    sleep 0.2
  done
  echo "$REPRO_UNCONFIRMED" >&2
}

# Print the Windows pid of each given /proc file that holds the marker now.
marked_winpids() {
  local file
  for file in "$@"; do
    if grep -qzxF -- "$REPRO_RUN_MARK=1" "$file" 2>/dev/null; then cat "${file%environ}winpid" 2>/dev/null || true; fi
  done
}

# Run the PowerShell text $2 on the numbers $1, for 40 s at most.
ask_windows() {
  REPRO_PIDS="$1" timeout -s KILL 40 powershell.exe -NoProfile -NonInteractive -Command "$2" </dev/null 2>/dev/null
}

# After a deadline. Git Bash does not list what a native Windows program started.
# So ask Windows for the descendants of the marked processes first: while a parent
# lives, a listed child that is not older than it is its own. A root counts only if
# it still holds the marker after the query. The last KILL goes through a handle
# and compares the start time, because a pid can be reused.
stop_escaped_processes() {
  local files roots list="" kids="" root rest empty=0
  if [ -r /proc/self/winpid ]; then
    empty=1
    files="$(find_marked /proc/[0-9]*/environ)" || files="$(find_marked /proc/[0-9]*/environ)" || { empty=0; echo "$REPRO_UNCONFIRMED" >&2; }
    [ -z "$files" ] || empty=0
    roots="$(marked_winpids $files)"
    if [ -n "$roots" ]; then
      list="$(ask_windows "$roots" '
        $ErrorActionPreference = "Stop"
        $all = @(Get-CimInstance Win32_Process)
        foreach ($r in -split $env:REPRO_PIDS) {
          $q = @($all | ? { $_.ProcessId -eq $r })
          for ($i = 0; $i -lt $q.Count; $i++) { foreach ($c in $all) {
            if ($c.ParentProcessId -eq $q[$i].ProcessId -and $c.CreationDate.ToUniversalTime() -ge $q[$i].CreationDate.ToUniversalTime() -and $q -notcontains $c) {
              $q += $c; "$r $($c.ProcessId) $($c.CreationDate.Ticks)" } } } }')" || echo "$REPRO_UNCONFIRMED" >&2
      roots=" $(marked_winpids $files | tr '\n' ' ')"
      while read -r root rest; do
        case "$roots" in *" $root "*) kids="$kids ${rest%$'\r'}";; esac
      done <<< "$list"
    fi
  fi
  stop_marked_processes "$empty"
  [ -z "$kids" ] || ask_windows "$kids" '
    $k = -split $env:REPRO_PIDS; $bad = 0
    for ($i = 0; $i -lt $k.Count; $i += 2) {
      try { $p = [Diagnostics.Process]::GetProcessById($k[$i]); [void]$p.Handle; $t = $p.StartTime
        if (!$t) { if (!$p.HasExited) { $bad = 1 } }
        elseif ([Math]::Abs($t.Ticks - [long]$k[$i + 1]) -lt 10000) { $p.Kill(); if (!$p.WaitForExit(5000)) { $bad = 1 } }
      } catch [ArgumentException] {} catch { $bad = 1 } }
    exit $bad' >/dev/null || echo "$REPRO_UNCONFIRMED" >&2
}

# Stop the relay and its reader and remove their artifacts on every exit path.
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
  # so the relay's files cannot be removed.
  if [ -n "${REPRO_CHECK_PID:-}" ]; then
    kill -TERM -- "-$REPRO_CHECK_PID" 2>/dev/null || kill -TERM "$REPRO_CHECK_PID" 2>/dev/null || true
    sleep 0.2
    kill -KILL -- "-$REPRO_CHECK_PID" 2>/dev/null || kill -KILL "$REPRO_CHECK_PID" 2>/dev/null || true
    REPRO_CHECK_PID=""
  fi
  # Stop the reader too: bash defers the relay trap while the reader runs.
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
  # Windows only: #4371 tracks the signal on Linux and macOS.
  [ -z "$REPRO_INTERRUPTED" ] || [ ! -r /proc/self/winpid ] || stop_marked_processes
  # Close the log descriptor before anything is removed.
  close_exclusive_target 2>/dev/null || true
  # Quoted, so that a space or a glob character in the path cannot remove a file
  # the run does not own.
  if [ -n "${REPRO_RELAY_ARTIFACTS:-}" ]; then
    rm -f -- ${REPRO_RELAY_ARTIFACTS[@]+"${REPRO_RELAY_ARTIFACTS[@]}"} 2>/dev/null || true
    REPRO_RELAY_ARTIFACTS=()
  fi
  # Remove files before directories, twice (the relay may write once more), and
  # forget a directory only once it is confirmed absent.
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
  local matches grep_status
  # grep -c drains stdin. A terminal grep -q can make printf receive SIGPIPE
  # under inherited pipefail, turning a real control byte into a false miss.
  if matches="$(LC_ALL=C printf '%s' "$1" | LC_ALL=C grep -c '[[:cntrl:]]')"; then
    grep_status=0
  else
    grep_status=$?
  fi
  if [ "$grep_status" -gt 1 ]; then
    echo "repro-check: could not check manifest field for control bytes" >&2
    exit 2
  fi
  [ "${matches:-0}" -gt 0 ]
}
# Trace paths are rendered in diagnostics, so reject every C0/DEL byte: a control
# byte must not become terminal-visible evidence.
has_bad_path() {
  has_bad_control "$1"
}
is_sha1() { printf '%s' "$1" | grep -Eq '^[0-9a-f]{40}$'; }
is_inside_root() {
  case "$1" in /*|[A-Za-z]:*|*\\*) return 1;; esac
  case "/$1/" in */../*|*/./*) return 1;; esac
  return 0
}

# Resolve a repo-relative path refusing a symlink/junction in ANY component: a
# link leaf could freeze outside bytes. Walk from the canonical repo root.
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

# Path-only preflight, before any write: trace_dir must be textually rooted at
# <repo>/.agents/issue-traces/.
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

# Symlink-escape guard: the deepest EXISTING ancestor of trace_dir must land
# inside the repo root. Run it before mkdir -p, which follows a symlink.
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

# Post-mkdir check: the pwd -P form of a path under trace_dir must land inside
# <repo-root>/.agents/issue-traces/, and the path itself must not be a symlink.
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

# Validate a trace artifact before reading or hashing it: `[ -f ]` and
# `git hash-object` follow symlinks, so walk each component (symlinks, MSYS
# `test -L` junctions, dangling leaves) and keep the parent under the root.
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

# Manifest integrity, shared by `checkpoint` and `verify-checkpoint`: line 1 is
# the version header AND the data-row count; rows have exactly 10 TAB fields;
# seq runs 1..N. The count matters because seq alone accepts a truncated file.
# The legacy `... v1` header without `rows=` is REJECTED. A historical AMEND
# FORMAT_ONLY reason passes verification, but do_checkpoint never accepts it as
# new. Tamper-EVIDENCE only: it catches partial writes and hand edits.
validate_manifest() {
  local file="$1" allow_conflicts="${2:-}" allow_legacy_format_only="${3:-}" problem counts header
  trace_path_safe "$file" file || { echo "repro-check: checkpoint manifest missing or unsafe" >&2; exit 2; }
  # `awk` on some supported shells normalizes CRLF records, so inspect the
  # raw header first: a CRLF manifest must fail as a malformed header, not as a
  # stale digest in the replay.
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
      # A pair is frozen by its first row; every later row for that exact (path,
      # check-id) pair must be a reasoned AMEND. Length-prefix the path, so that
      # the key stays injective even if a path contains the awk SUBSEP byte.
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
      # The latest row per pair counts. A tree has one blob per path, so checks
      # that share a path must agree on its blob.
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

# Refuse a pre-existing non-regular leaf (symlink, device, fifo, directory).
# Call immediately before every `>`/`>>` into an artifact (logs, manifest), else
# the redirection writes through a symlink to an arbitrary target.
refuse_nonregular_target() {
  local path="$1"
  if { [ -e "$path" ] && [ ! -f "$path" ]; } || [ -L "$path" ]; then
    echo "repro-check: refusing non-regular target: $path" >&2
    exit 2
  fi
}

# Open a new regular file and keep its descriptor. `exec {var}>` is Bash 4+
# (macOS ships 3.2), so probe descriptors from 20, above the check's 9-19;
# callers write through $exclusive_fd and close it before renaming.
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

# Close the check's descriptor range (9-19), including descriptors inherited
# from the harness. The log lives at 20+.
close_reserved_fds() {
  local fd before after
  # One exec, highest descriptor first: closing in a forward loop left fd 10 and
  # fd 11 open on macOS bash 3.2.
  exec 19>&- 18>&- 17>&- 16>&- 15>&- 14>&- 13>&- 12>&- 11>&- 10>&- 9>&- || true
  # Verify each descriptor; redirect any survivor to /dev/null so the child
  # can never write to it.
  for fd in 19 18 17 16 15 14 13 12 11 10 9; do
    before=0
    after=0
    true 2>/dev/null >&"$fd" && before=1
    if [ "$before" -eq 1 ]; then
      eval "exec $fd>&-" || true
      true 2>/dev/null >&"$fd" && after=1
      # bash 3.2 on macOS can report a close yet leave the descriptor open.
      if [ "$after" -eq 1 ]; then
        eval "exec $fd>/dev/null" || true
      fi
    fi
  done
}

# Closing is not enough on macOS bash 3.2 (writes can fall back to the FIFO),
# so redirect descriptors 3-29 to /dev/null.
null_reserved_fds() {
  local fd
  for fd in 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29; do
    eval "exec $fd>/dev/null" || true
  done
}

# Runs in the check's subshell only: the runner and the relay never carry the mark.
enter_check() {
  cd "$1" && close_reserved_fds && close_exclusive_target && null_reserved_fds && export "$REPRO_RUN_MARK=1"
}

# Bounded relay: bounds the log WHILE the check runs. The first LOG_HEAD_CAP
# bytes go to the log, the last LOG_TAIL_CAP are spooled. It reads to EOF, so
# the check never sees SIGPIPE; an output holder left behind makes the run
# exit 2. Only an empty read means EOF, and a dd error is never EOF.
bounded_relay() {
  local spool="$1" count_file="$2" chunk="$3" helper_pid_file="$4"
  local size room written=0 total=0 kept=0 helper=0 dd_status=0
  # Stopping the relay must stop its reader, which otherwise holds the FIFO
  # open. The parent removes the relay files.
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
    # Foreground, because an async command gets /dev/null as stdin. The recorded
    # PID lets the parent stop a blocked reader.
    dd_status=0
    rm -f "$helper_pid_file"
    # Short reads are kept (no iflag=fullblock) so a stopped relay loses nothing.
    sh -c 'printf "%s\n" "$$" > "$1"; exec dd bs=65536 count=16 of="$2" 2>/dev/null' \
      _ "$helper_pid_file" "$chunk" || dd_status=$?
    # A stale PID would make the parent miss the live reader.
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

# Publish the bounded log, byte-identical to the historical artifact: up to 2 MiB
# unchanged, else LOG_KEEP bytes + truncation marker + last LOG_TAIL_CAP bytes.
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
  # Exclusive, like every artifact: an existing target or a symlink is refused.
  open_exclusive_target "$truncated" || { echo "repro-check: could not create log temp file safely" >&2; exit 2; }
  # Owned from the moment it exists, so a later failure does not leave it behind.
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

# Runs one check leg in the current shell (the exit trap needs the relay
# globals); the status is returned in RUN_ONE_STATUS.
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
  # Open the log before the check runs so an unsafe path fails closed. Register
  # the temp for removal only after this run created it.
  open_exclusive_target "$temp" || { echo "repro-check: could not create log temp file safely" >&2; exit 2; }
  REPRO_RELAY_ARTIFACTS=("$temp")
  # The relay bounds the child's output through a FIFO. Without one, fail closed.
  mkfifo_cmd="${REPRO_CHECK_MKFIFO:-mkfifo}"
  if [ -z "$mkfifo_cmd" ] || ! command -v "$mkfifo_cmd" >/dev/null 2>&1 || ! "$mkfifo_cmd" "$fifo" 2>/dev/null; then
    echo "repro-check: could not create the bounded relay FIFO; refusing to write an unbounded log" >&2
    exit 2
  fi
  # The relay and the child's redirection rendezvous on the FIFO. Check that the
  # relay lives before the parent blocks on that open.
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
  # Point the log descriptor at /dev/null before forking, for the same macOS
  # reason. The relay already holds its own copy.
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
  started=$SECONDS
  REPRO_TRACKED="?"
  # Without /proc only the watchdog can record the descendants of the check.
  if [ "${REPRO_CHECK_FORCE_FALLBACK:-0}" != "1" ] && [ -r /proc/self/environ ] && command -v timeout >/dev/null 2>&1; then
    # Background job plus wait, so a trapped signal is handled at once; own
    # process group, so teardown stops the whole tree.
    if command -v setsid >/dev/null 2>&1; then
      ( enter_check "$cwd" && exec setsid timeout --foreground -k 5 "${seconds}s" "$@" ) > "$fifo" 2>&1 3>/dev/null 4>/dev/null 5>/dev/null 6>/dev/null 7>/dev/null 8>/dev/null 9>/dev/null 10>/dev/null 11>/dev/null 12>/dev/null 13>/dev/null 14>/dev/null 15>/dev/null 16>/dev/null 17>/dev/null 18>/dev/null 19>/dev/null 20>/dev/null 21>/dev/null 22>/dev/null 23>/dev/null 24>/dev/null 25>/dev/null 26>/dev/null 27>/dev/null 28>/dev/null 29>/dev/null &
    else
      # Without setsid, job control gives the check its own process group,
      # so the teardown can still stop the whole tree.
      set -m
      ( enter_check "$cwd" && timeout --foreground -k 5 "${seconds}s" "$@" ) > "$fifo" 2>&1 3>/dev/null 4>/dev/null 5>/dev/null 6>/dev/null 7>/dev/null 8>/dev/null 9>/dev/null 10>/dev/null 11>/dev/null 12>/dev/null 13>/dev/null 14>/dev/null 15>/dev/null 16>/dev/null 17>/dev/null 18>/dev/null 19>/dev/null 20>/dev/null 21>/dev/null 22>/dev/null 23>/dev/null 24>/dev/null 25>/dev/null 26>/dev/null 27>/dev/null 28>/dev/null 29>/dev/null &
      set +m
    fi
    child_pid=$!
    REPRO_CHECK_PID="$child_pid"
    wait "$child_pid" || status=$?
    # Since coreutils 9.1, timeout returns 137 when it had to send KILL. Past the
    # deadline that is a timeout, not the check's own failure.
    if [ "$status" -eq 137 ] && [ "$((SECONDS - started))" -ge "$seconds" ]; then status=124; fi
    # The group stays on record until the common teardown below: a descendant
    # that inherited the output still belongs to the runner.
  else
    # POSIX watchdog fallback: run the child in its own process group so the
    # whole group (not just the immediate child) can be killed on timeout.
    if command -v setsid >/dev/null 2>&1; then
      ( enter_check "$cwd" && exec setsid "$@" ) > "$fifo" 2>&1 3>/dev/null 4>/dev/null 5>/dev/null 6>/dev/null 7>/dev/null 8>/dev/null 9>/dev/null 10>/dev/null 11>/dev/null 12>/dev/null 13>/dev/null 14>/dev/null 15>/dev/null 16>/dev/null 17>/dev/null 18>/dev/null 19>/dev/null 20>/dev/null 21>/dev/null 22>/dev/null 23>/dev/null 24>/dev/null 25>/dev/null 26>/dev/null 27>/dev/null 28>/dev/null 29>/dev/null &
    else
      set -m
      ( enter_check "$cwd" && "$@" ) > "$fifo" 2>&1 3>/dev/null 4>/dev/null 5>/dev/null 6>/dev/null 7>/dev/null 8>/dev/null 9>/dev/null 10>/dev/null 11>/dev/null 12>/dev/null 13>/dev/null 14>/dev/null 15>/dev/null 16>/dev/null 17>/dev/null 18>/dev/null 19>/dev/null 20>/dev/null 21>/dev/null 22>/dev/null 23>/dev/null 24>/dev/null 25>/dev/null 26>/dev/null 27>/dev/null 28>/dev/null 29>/dev/null &
      set +m
    fi
    pid=$!
    REPRO_CHECK_PID="$pid"
    while kill -0 "$pid" 2>/dev/null; do
      track_descendants "$pid" || true
      if [ "$((SECONDS - started))" -ge "$seconds" ]; then
        timed=1
        kill -TERM -- "-$pid" >/dev/null 2>&1 || kill -TERM "$pid" >/dev/null 2>&1 || true
        waited=0
        while [ "$waited" -lt 5 ] && kill -0 "$pid" 2>/dev/null; do sleep 1; track_descendants "$pid" || true; waited=$((waited + 1)); done
        kill -KILL -- "-$pid" >/dev/null 2>&1 || kill -KILL "$pid" >/dev/null 2>&1 || true
        break
      fi
      sleep 1
    done
    wait "$pid" 2>/dev/null || status=$?
    # The group stays on record here too.
    [ "$timed" -eq 0 ] || status=124
  fi
  # A surviving descendant can hold the FIFO open, so the relay gets a bounded
  # grace period and is then stopped.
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
    [ "$status" -ne 124 ] || [ "$((relay_wait % 10))" -ne 0 ] || track_descendants || true
    sleep 0.1
  done
  wait "$relay_pid" 2>/dev/null || relay_done=$?
  REPRO_RELAY_PID=""
  close_exclusive_target
  # The check has finished, but a descendant may still run. The runner owns it.
  if [ -n "${REPRO_CHECK_PID:-}" ]; then
    kill -TERM -- "-$REPRO_CHECK_PID" 2>/dev/null || kill -TERM "$REPRO_CHECK_PID" 2>/dev/null || true
    sleep 0.2
    kill -KILL -- "-$REPRO_CHECK_PID" 2>/dev/null || kill -KILL "$REPRO_CHECK_PID" 2>/dev/null || true
    REPRO_CHECK_PID=""
  fi
  # After the group, so that the check still gets its TERM and grace first.
  [ "$status" -ne 124 ] || stop_escaped_processes
  # Key the marker on TIMEOUT, not the relay status: the relay can reach EOF
  # although the capture was cut short.
  if [ "$status" -eq 124 ]; then
    # An incomplete capture is an unknown prefix: publish only a marker, and
    # revalidate the paths before writing and before publishing.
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
    # The directory stays owned until its removal is confirmed, so that the exit
    # trap can try again.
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
  rm -rf "$relay_dir" 2>/dev/null || true
  # Still owned if this failed: the exit trap tries again.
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
  # A name of its own, so that a run inside a check does not hide the outer mark.
  REPRO_RUN_MARK="REPRO_RUN_$$_${worktree##*.}"
  cleanup() { cleanup_relay_artifacts; git worktree remove --force "$worktree" >/dev/null 2>&1 || true; rm -rf "$worktree" || { sleep 0.2; rm -rf "$worktree"; }; }
  trap cleanup EXIT
  # A caught signal ENDS the run: a handler that returns would let the run
  # continue into another leg or start another reader after the teardown.
  # Later signals are ignored so they cannot cut the teardown short.
  interrupt() {
    trap - EXIT
    trap '' HUP INT TERM
    local signal="$1"
    REPRO_INTERRUPTED=1
    cleanup || true
    printf 'repro-check.sh: INTERRUPTED (%s); output is incomplete\n' "$signal" >&2
    exit 143
  }
  trap 'interrupt HUP' HUP
  trap 'interrupt INT' INT
  trap 'interrupt TERM' TERM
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
  # The manifest has a row per (path, check-id); the acceptance table one per
  # check. Collapse by check-id, rejecting divergent argv/expect across paths.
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
  # validate_manifest proves the header, the row count, the seq run and the
  # field count.
  if [ -f "$manifest" ]; then
    original="$(git hash-object --no-filters "$manifest")"
    seq="$(awk 'END {print NR - 1}' "$manifest")"
  fi
  if [ "$kind" = AMEND ] && [ -f "$manifest" ]; then
    # An amendment may be reconciling same-path checks with different bytes, so
    # permit this append though strict verification rejects the intermediate
    # manifest. FORMAT_ONLY is validation-only: the parser still rejects a new one.
    validate_manifest "$manifest" allow-conflicts allow-legacy-format-only
  elif [ -f "$manifest" ]; then
    validate_manifest "$manifest"
  fi
  base="$(git rev-parse "$base^{commit}")"
  local base_paths="" matches spelled
  [ "$kind" != CHECKPOINT ] || base_paths="$(git -c core.quotePath=false ls-tree -r --full-tree --name-only "$base")" || { echo "repro-check: could not list the base tree" >&2; exit 2; }
  for path in "$@"; do
    is_inside_root "$path" || { echo "repro-check: checkpoint path must be repo-relative without ..: $path" >&2; exit 2; }
    has_bad_path "$path" && { echo "repro-check: checkpoint path cannot contain control bytes" >&2; exit 2; }
    repo_file_safe "$path" || { echo "repro-check: checkpoint path must be a regular in-repository file: $path" >&2; exit 2; }
    # Re-running `checkpoint` on a frozen pair would append a row that re-baselines
    # a weakened check to green in do_verify; superseding needs a reasoned AMEND.
    for checked in ${paths[@]+"${paths[@]}"}; do
      [ "$path" != "$checked" ] || { echo "repro-check: $path ($check_id) is already frozen in this invocation" >&2; exit 2; }
    done
    paths+=("$path")
    # New pairs only; the base tree decides case.
    if [ "$kind" = CHECKPOINT ]; then
      case "$path" in *//*) echo "repro-check: checkpoint path cannot contain //: $path" >&2; exit 2;; esac
      matches="$(awk -v p="$path" 'tolower($0) == tolower(p)' <<<"$base_paths")" || { echo "repro-check: could not search the base tree" >&2; exit 2; }
      if [ -n "$matches" ] && ! grep -qxF -- "$path" <<<"$matches"; then
        while IFS= read -r spelled; do
          [ "$root_real/$spelled" -ef "$root_real/$path" ] || continue
          echo "repro-check: use the base spelling $spelled, not $path" >&2; exit 2
        done <<<"$matches"
      fi
    fi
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

copies_digest() {
  local file="$trace_dir/repro/checkpoint.copies"
  refuse_nonregular_target "$file"
  if [ -e "$file" ]; then git hash-object --no-filters "$file"; else git hash-object --stdin </dev/null; fi
}

# No copies=: only copy-everything passes (v1 has no driver).
require_old_placement() {
  local driver="$trace_dir/repro/replay-base.sh" copies="$trace_dir/repro/checkpoint.copies" header="" status=0
  refuse_nonregular_target "$copies"
  [ -e "$copies" ] || copies=/dev/null
  IFS= read -r header < "$1" || true
  if [[ "$header" != *' v1 rows='* ]] || [ -e "$driver" ] || [ -L "$driver" ]; then
    trace_path_safe "$driver" file || { echo "repro-check: repro/replay-base.sh missing or unsafe" >&2; exit 1; }
    grep -q '^# NOTE: .*; base bytes kept' "$driver" || status=$?
    case "$status" in
      1) ;;
      0) echo "repro-check: receipt without copies= does not bind placement; declare each base-present pair in repro/checkpoint.copies" >&2; exit 1;;
      *) exit 2;;
    esac
  fi
  awk 'NF { gsub(/[[:cntrl:]]/, " "); list = list " [" $0 "]" }
    END { print "repro-check: note: no copies=, placement not bound; declared:" list }' "$copies" >&2
}

receipt_for() {
  local manifest="$1" digest semantics tree copies
  trace_path_safe "$manifest" file || { echo "repro-check: checkpoint manifest missing or unsafe" >&2; exit 2; }
  digest="$(git hash-object --no-filters "$manifest")"
  semantics="$(semantic_digest)" || exit 2
  tree="$(state_value checkpoint-tree-id)"
  is_sha1 "$tree" || { echo "repro-check: state.md has no valid checkpoint-tree-id" >&2; exit 2; }
  copies="$(copies_digest)" || exit 2
  printf 'issue-tracer-checkpoint-v1 slug=%s manifest=%s semantics=%s tree=%s copies=%s\n' "$slug" "$digest" "$semantics" "$tree" "$copies"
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
  local receipt="" published="" body="" external="" manifest expected_digest expected_semantics expected_tree parsed_slug parsed_manifest parsed_semantics parsed_tree expected_copies parsed_copies=""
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
  if ! printf '%s\n' "$receipt" | grep -Eq '^issue-tracer-checkpoint-v1 slug=[a-z0-9-]+ manifest=[0-9a-f]{40} semantics=[0-9a-f]{40} tree=[0-9a-f]{40}( copies=[0-9a-f]{40})?$'; then
    echo "repro-check: malformed anchor receipt" >&2
    exit 2
  fi
  parsed_slug="${receipt#*slug=}"; parsed_slug="${parsed_slug%% manifest=*}"
  parsed_manifest="${receipt#*manifest=}"; parsed_manifest="${parsed_manifest%% semantics=*}"
  parsed_semantics="${receipt#*semantics=}"; parsed_semantics="${parsed_semantics%% tree=*}"
  parsed_tree="${receipt##* tree=}"; parsed_tree="${parsed_tree%% *}"
  case "$receipt" in *' copies='*) parsed_copies="${receipt##* copies=}";; esac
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
  if [ -n "$parsed_copies" ]; then
    expected_copies="$(copies_digest)" || exit 2
    [ "$expected_copies" = "$parsed_copies" ] || { echo "repro-check: anchor copies digest does not match repro/checkpoint.copies" >&2; exit 1; }
  else
    require_old_placement "$manifest"
  fi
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
