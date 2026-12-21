#!/usr/bin/env bash
# record-round.sh - record one plan-critic round of an issue-tracer protocol
# 3.2.0 trace (references/critic-gate.md "Progress check").
#
# usage: record-round.sh --slug <slug> --reply <path> [--trace-dir <dir>]
#
# <path> is the plan critic's raw reply for the next round, holding exactly one
# "## Round N" heading. The script:
#   1. runs `trace-check.sh ladder --slug <slug> --reply <path>` (the one
#      implementation of the label, open-set, consult and grant logic) and
#      refuses, exit 2, writing nothing, when the ladder reports an error for
#      the reply round (such as a new= ID with no finding line), when the
#      reply has no single
#      "## Round N" heading for the next round, when the previous round is
#      STALLED and an open ID has no consult section, when the previous round
#      is STALLED by check age and its consult has no approach: and residual:
#      lines, when no owner-grant line covers the round being recorded past
#      the breaker, or when the round history is incomplete (a missing
#      archive) or the label cannot be computed;
#   2. copies the live 06-critic-review.md to 06-critic-review-round<K>.md
#      (verified);
#   3. replaces the live 06-critic-review.md with the reply, with exactly one
#      trailing line feed;
#   4. appends "- <progress: line> (<LABEL>)" at the end of the "## Progress"
#      section of 06a-findings-ledger.md (the section is created when absent).
# It never writes finding rows, class cells, the dispatch record or the
# gate-types binding; the orchestrator adds those as before.
#
# Steps 2 to 4 are not atomic. A kill never leaves the live file absent, but a
# kill between the archive copy, the live-file move and the ledger move can
# leave an archive without the new live round, or the new live round without
# its "## Progress" line (and a stray .record-round-* temporary file). A rerun
# with the same reply then refuses; finish the missing step by hand.
set -eu
export LC_ALL=C

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
usage() { echo "usage: record-round.sh --slug <slug> --reply <path> [--trace-dir <dir>]" >&2; exit 2; }
refuse() { echo "record-round: refused, nothing was written: $1" >&2; exit 2; }

slug=""; reply=""; trace_dir=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --slug) [ "$#" -ge 2 ] || usage; slug="$2"; shift 2 ;;
    --reply) [ "$#" -ge 2 ] || usage; reply="$2"; shift 2 ;;
    --trace-dir) [ "$#" -ge 2 ] || usage; trace_dir="$2"; shift 2 ;;
    *) usage ;;
  esac
done
[ -n "$slug" ] && [ -n "$reply" ] || usage

args=(ladder --slug "$slug" --reply "$reply")
[ -z "$trace_dir" ] || args+=(--trace-dir "$trace_dir")
status=0
report="$(bash "$script_dir/trace-check.sh" "${args[@]}")" || status=$?
field() {
  printf '%s\n' "$report" | awk -v p="ladder: $1 " 'index($0, p) == 1 { print substr($0, length(p) + 1); exit }'
}
# The ladder exits 1 with a history-error line when the round history is
# incomplete; that specific refusal comes before the generic one.
history="$(field history-error)"
[ -z "$history" ] || refuse "the round history is incomplete, so the label cannot be trusted: $history"
if [ "$status" -ne 0 ]; then
  [ -z "$report" ] || printf '%s\n' "$report" >&2
  refuse "trace-check.sh ladder --reply exited $status (see its message above)"
fi

trace="$(field trace-dir)"
live_round="$(field live-round)"
reply_round="$(field reply-round)"
progress="$(field reply-progress)"
[ -n "$trace" ] && [ -d "$trace" ] || refuse "ladder did not report the trace directory"
[[ $reply_round =~ ^[1-9][0-9]*$ ]] || refuse "ladder did not report the reply round"
label="$(field "label round $reply_round")"
previous=$((reply_round - 1))
unconsulted="$(field "unconsulted round $previous")"
approach="$(field "approach round $previous")"
grant="$(field "breaker round $reply_round grant")"

[ -z "$unconsulted" ] || refuse "round $previous is STALLED and open ID(s) $unconsulted have no ## Consult (round K section with K <= $previous in 06a-findings-ledger.md; run the step-2 consult and record it before round $reply_round"
case "$approach" in
  MISSING*) refuse "round $previous is STALLED by check age ${approach#MISSING }, and the ## Consult (round K section with the greatest K <= $previous in 06a-findings-ledger.md is missing or has no approach: <RIGHT|WRONG> - <reason> and residual: <text or none> lines; ask the consult the approach question and record both lines before round $reply_round" ;;
esac
[ "$grant" != MISSING ] || refuse "round $reply_round is past the breaker (round 12) and no owner-grant line under ## Owner grants covers it; take the owner page (ladder step 3) and record the grant first"
ladder_errors="$(printf '%s\n' "$report" | awk -v p="ladder: error round $reply_round:" 'index($0, p) == 1 || $0 ~ /^ladder: error( |$)/ && $0 !~ /^ladder: error round / { print }')"
[ -z "$ladder_errors" ] || refuse "the ladder reports an error for round $reply_round, so the reply cannot be recorded: $(printf '%s' "$ladder_errors" | tr '\n' ' ')"
[[ $'\n'$report$'\n' != *$'\nladder: round-6-consult MISSING\n'* ]] || refuse "round $reply_round is past round 6 and no ## Consult (round K section with K <= 6 exists in 06a-findings-ledger.md; run the round-6 consult and record it before round $reply_round"
case "$label" in
  CONVERGING|STALLED|NOT_JUDGED) ;;
  *) refuse "the label of round $reply_round cannot be computed (${label:-no label}); see: trace-check.sh ladder --slug $slug --reply $reply" ;;
esac

live="$trace/06-critic-review.md"
ledger="$trace/06a-findings-ledger.md"
archive=""
for target in "$live" "$ledger"; do
  [ ! -L "$target" ] || refuse "refusing symlinked target $target"
done
if [ "$live_round" != none ]; then
  [[ $live_round =~ ^[1-9][0-9]*$ ]] || refuse "ladder did not report the live round"
  archive="$trace/06-critic-review-round$live_round.md"
  if [ -e "$archive" ] || [ -L "$archive" ]; then refuse "archive $archive already exists"; fi
fi

line=""
if [ "$reply_round" -ge 2 ] && [ "$progress" != none ] && [ -n "$progress" ]; then
  case "$label" in
    CONVERGING|STALLED) line="- $progress ($label)" ;;
    NOT_JUDGED) line="- $progress" ;;
  esac
fi

tmp_live=""; tmp_ledger=""
cleanup() { rm -f -- "$tmp_live" "$tmp_ledger"; }
trap cleanup EXIT
tmp_live="$(mktemp "$trace/.record-round-live.XXXXXX")"
tmp_ledger="$(mktemp "$trace/.record-round-ledger.XXXXXX")"

# Exactly one trailing line feed: drop every trailing CR and LF, then add one.
content="$(cat -- "$reply"; printf x)"
content="${content%x}"
while :; do
  case "$content" in
    *$'\n') content="${content%$'\n'}" ;;
    *$'\r') content="${content%$'\r'}" ;;
    *) break ;;
  esac
done
printf '%s\n' "$content" > "$tmp_live"

if [ -n "$line" ]; then
  if [ -e "$ledger" ]; then
    # Insert after the last non-blank line of the "## Progress" section (up to
    # the next "## " heading), or append a new section at the end. BINMODE=3
    # keeps CR bytes on MSYS gawk (text mode would drop them); other awks
    # ignore the variable.
    LINE="$line" awk -v BINMODE=3 '
      BEGIN { line = ENVIRON["LINE"] }
      NR == 1 && /\r$/ { eol = "\r" }
      { raw = $0; l = raw; sub(/\r$/, "", l) }
      state == 1 && l ~ /^## / { printf "%s%s\n", line, eol; for (i = 1; i <= nb; i++) print blank[i]; nb = 0; state = 2; print raw; next }
      state == 1 && l ~ /^[ \t]*$/ { blank[++nb] = raw; next }
      state == 1 { for (i = 1; i <= nb; i++) print blank[i]; nb = 0; print raw; next }
      state == 0 && l ~ /^## Progress([ \t]|$)/ { state = 1; print raw; next }
      { print raw }
      END {
        if (state == 1) { printf "%s%s\n", line, eol; for (i = 1; i <= nb; i++) print blank[i] }
        else if (state == 0) { if (NR > 0) printf "%s\n", eol; printf "## Progress%s\n%s%s\n", eol, line, eol }
      }
    ' "$ledger" > "$tmp_ledger"
  else
    printf '## Progress\n%s\n' "$line" > "$tmp_ledger"
  fi
fi

chmod 644 "$tmp_live" "$tmp_ledger" 2>/dev/null || true
# Copy, never move, the live file to the archive first, so a kill never leaves
# the live file absent. The steps are not atomic: a kill after the copy leaves
# an archive without the new live round, and a kill after the live-file move
# leaves the new round without its ## Progress line. A rerun with the same
# reply then refuses; the missing step is finished by hand (header above).
if [ -n "$archive" ]; then
  cp -- "$live" "$archive"
  cmp -s -- "$live" "$archive" || { rm -f -- "$archive"; refuse "could not verify the copy of $live at $archive"; }
fi
mv -- "$tmp_live" "$live"; tmp_live=""
if [ -n "$line" ]; then mv -- "$tmp_ledger" "$ledger"; tmp_ledger=""; fi

echo "record-round: recorded round $reply_round (label $label)${archive:+; archived round $live_round as $(basename "$archive")}"
[ -z "$line" ] || echo "record-round: appended under ## Progress: $line"
exit 0
