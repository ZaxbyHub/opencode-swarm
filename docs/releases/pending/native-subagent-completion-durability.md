# Native-subagent completion durability (park + reconcile, #4094)

## What changed

- **A native-subagent completion can no longer be lost on the one-shot live path.** Every completion notice for a child Swarm dispatched is parked durably (`.swarm/pending-completions/<childSessionId>.json`, first-write-wins, capacity-bounded) BEFORE any drop branch can lose it: the v2 event pump captures every parsed completion before the mapping's verified-child gate (drop point B), and the completion observer captures every terminal envelope before its no-row and identity-mismatch drops (drop point A).

- **A maintenance reconcile applies every parked completion exactly once.** A new Phase D in `maintainBackgroundDelegations` (wired at the session-close and post-init maintenance points) feeds each parked envelope through the SAME completion-observer pipeline as a live event — claim, settlement landing, closeout, advisory — so the observer's identity checks re-validate child and parent against the durable row. A fabricated or foreign notice has no matching row and expires with an audit event; parking widens nothing.

- **Wedges self-heal instead of waiting for the stale sweep or a human `/swarm recover --force`.** A parked completion whose row is pending is applied; one whose row never materialized expires after 15 minutes (`no-row-expired`); one whose application repeatedly fails is bounded at 5 attempts (`exhausted`); a row that is already terminal retires the entry (`applied-elsewhere` / `superseded`). Every decision is audited as a `pending_completion` core event in `.swarm/events.jsonl`. Applied coder completions move the settlement WAL out of `DISPATCHED`, so the next dispatch is not refused with `CODER_DISPATCH_IN_PROGRESS`.

## Why

Issue #4094 (severity:high) documented two drop points — the notice arriving before the pending delegation row is recorded, or before the child is registered as verified — reproduced on OpenCode 2.3.2; nothing replays a dropped completion, and the row stays `pending` until the 30-minute stale sweep burns it. A 2026-12-08 production field incident (task 3.10 Teil-2b, OpenCode 2.4.6 + opencode-swarm v7.207.1) proved a third variant: the row existed and the child was verified, yet the application never landed — the row stayed `pending` with no terminal result, no closeout, and no advisory, the settlement WAL stayed `DISPATCHED` for 81 minutes (owner pid alive, so the stale sweep would not touch it), and unblocking required a human `/swarm recover --force`. The one-shot application path needs a durable, bounded, exactly-once backstop regardless of which drop point fires.

## Migration steps

None required. The store self-empties; no state is migrated.

## Known caveats

- The pump capture is v2-host only (native subagents); on v1 hosts the observer-side capture still parks every terminal envelope that reaches it.
- A parked entry is applied at the next maintenance pass (session-close / post-init driven) — typically seconds to minutes after the row exists, not instantaneously at row creation.
- The 15-minute no-row TTL is deliberately far below the 30-minute stale-sweep horizon; a dispatch whose row takes longer than that to appear never materialized (foreign or crashed dispatch) and is discarded audited.
