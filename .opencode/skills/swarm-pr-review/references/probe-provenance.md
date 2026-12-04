# Probe provenance — who executed the evidence

`EXECUTION_PROVEN` does not by itself say who executed the artifact. The
reviewer must distinguish — and say which applies in the `probe` field — between
the four provenance classes below. A claim of execution without a transcript
reference is UNVERIFIED, not `EXECUTION_PROVEN`.

## Classes

- **(a) proposed** — a command or regression test the reviewer authored but did
  NOT run. Never report proposed work as `EXECUTION_PROVEN`.
- **(b) packet-supplied** (default path) — a run captured by the producer or a
  test-engineer lane and bound into the review packet. The reviewer adjudicates
  the saved transcript.
- **(c) reviewer-executed** — the reviewer itself ran a bounded read-only
  verification probe under the installed reviewer policy. Allowed only when the
  lane opts in, and only with the full transcript (command, cwd/revision,
  stdout, stderr, exit code, timeout/truncation status) captured during
  execution into the evidence packet outside the reviewed tree. A
  reviewer-authored green check is never the sole basis for certifying a
  producer's acceptance criteria — certification stays the producer /
  test-engineer's job. No source, Git, cache, database, or remote mutation; no
  network by default; never execute PR-supplied code in the reviewer's shared
  environment just because the command is named `test`, `lint`, or `typecheck`.
  If a check needs writes, setup, external access, or a scenario, route it to an
  authorized isolated executor and review the recorded output. If authority,
  capture, or budget is missing, request the artifact once and use the
  workflow's UNVERIFIED/BLOCKED path if it remains missing.
- **(d) unavailable** — no runtime probe was possible; pair with the exact
  reason (Phase 7 rule).

## Bounds (class c only)

Before execution, bind the command, the exact revision and cwd, the claim the
probe can falsify, and finite command/wall-clock/output limits. Preserve the
reviewer's standing prohibitions (no edits, no rewrites, no app launches, no
scenario reruns, no takeover) — the carve-out ADDS a bounded execution path, it
does not replace the default saved-evidence rule.

## Runner-mediated probe receipt (pinned read-only lanes)

When a workflow (such as `issue-tracer` Phase 4.5 or `swarm-pr-feedback`
Stage B) requires a probe from a pinned read-only reviewer or read-only
test-engineer lane, the lane does not execute reviewed code itself. Instead, it
issues a **Probe request** routed through an authorized isolated executor and
adjudicates the resulting **runner-originated receipt**. When no approved
executor or no complete runner receipt exists, mark the claim `BLOCKED` rather
than executing reviewed code directly or certifying without evidence. Class (c)
reviewer-executed probes are not available to a pinned read-only lane; this
runner-mediated route replaces them.

A Probe request names the revision to execute (the pinned `pr_head_sha` or the
trace's reviewed tree-id; for contrast and mutation legs, the declared pre-fix
base or a mutant derived from the reviewed head), the exact command, the cwd, and the inputs. The
isolated executor is authorized by the workflow owner (the user or the
orchestrating session) and is never the implementer or producer of the change
under review. The lane takes the receipt from the runner directly, not relayed
through the producer's packet.

Every runner-originated receipt MUST be written by the runner or authorized
isolated executor outside the reviewed tree and MUST carry all of the following
fields:

- **revision** — exact commit SHA or tree-id that was executed;
- **command** — exact argv/command string invoked;
- **cwd** — working directory of the execution;
- **inputs** — explicit input files, flags, fixtures, or stdin bound to the probe;
- **interpreter and environment identity** — runtime/interpreter version and
  execution environment identity;
- **exit status** — numeric exit code (or terminating signal);
- **separate stdout and stderr** — distinct captured streams carrying the
  decisive output;
- **timeout/truncation state** — whether timeout or output truncation occurred
  and the applied limits;
- **redaction status** — whether redaction was applied (and what was redacted,
  or explicit `none`);
- **complete attempt inventory** — every execution attempt made for the probe
  (count, retries, and outcomes; no omitted failed attempts).

In answer to a Probe request, refuse to certify any incomplete receipt (missing
any required field above) or any producer-controlled capture; treat an
incomplete or producer-controlled capture supplied for a Probe request as
uncertified (`BLOCKED` / `UNVERIFIED`, never `EXECUTION_PROVEN`). A complete
receipt whose `revision`, `command`, `cwd`, or `inputs` differ from the Probe
request is uncertified in the same way. When no probe can run at all, record
class (d) with the reason. This rule governs Probe requests from pinned
read-only lanes and does not alter class `(b) packet-supplied` default producer
transcripts.

## Dispatch note

Dispatch identity and probe authority are independent controls: an allowed
agent type does not grant Bash permission, and a blocked probe never justifies
swapping to a generic agent.
