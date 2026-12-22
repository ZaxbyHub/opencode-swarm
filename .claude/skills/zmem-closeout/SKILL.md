---
name: zmem-closeout
description: >
  The zmem memory closeout for sessions that cannot reach the zmem store, such
  as Claude Code cloud sessions and project PR-review threads. Use when a
  workflow says to run "the zmem closeout", "zmem:closeout", "the memory
  closeout", or "closeout-remote", or when a PR review or PR feedback run
  reaches its closeout step and the zmem plugin is not installed. Reflects on
  the session with the same capture bar as the local closeout and delivers a
  portable JSON harvest for a later /zmem:ingest-harvest on the box that owns
  the store. Never creates or writes a store in the cloud container.
metadata:
  audience: swarm-plugin
---

# zmem closeout for store-less (cloud) sessions

This is the cloud variant of the zmem `closeout` skill. It is vendored from
zmem `skills/closeout-remote/SKILL.md` and `docs/CLOUD.md` (zmem commit
`a33d0b8b`). zmem is a separate repository: edit the source there, then
refresh this copy. If the two ever disagree, the zmem copy wins.

## Why this skill exists

The zmem plugin is not installed in Anthropic-hosted cloud sessions. Cloud
sessions ignore `extraKnownMarketplaces` and `enabledPlugins` entries from a
repository, so the `zmem:closeout` plugin skill never loads there. Even if it
did, the session has no access to the box-wide store (`~/.zmem/store.sqlite`).
A closeout that wrote to a fresh store inside the container would look
successful and lose every lesson when the container ends. This skill is the
repository-level fix: it always loads, and it never pretends to write a store.

## Step 0 — Pick the right closeout

- If this session's SessionStart context injected a `store.py` path that
  actually resolves, you have store access. Use the zmem `closeout` skill
  instead (the plugin skill named `zmem:closeout`) and stop reading this one.
- Otherwise, continue here. In particular, do all of these:
  - Do not run `store.py`, `store.py init`, or any zmem script.
  - Do not create `~/.zmem` or set `ZMEM_DATA`.
  - Do not set `ZMEM_ALLOW_NEWER_SCHEMA=1`.
  - Do not install the zmem plugin from inside the session.
- A schema-version refusal from a local store means update zmem on that box,
  not use this skill. Use this skill only when no store is reachable.

## Step 1 — Gather inputs

When the calling workflow handed you inputs, use them:
- the closure ledger (dispositions: FIX-NOW, ABSORB, FILE, RECORD, ASK);
- the session-retrospective lesson candidates;
- the review or feedback outcome (PR number, head SHA, verdict, comment link).

## Step 2 — Apply the capture bar

The store compounds only if what goes in is true, general, and non-redundant.
Capturing nothing is a good outcome. Capturing five mediocre items is a bad
one. This harvest is ingested without the ingester having seen this session,
so err toward a smaller, higher-bar list than a local closeout.

An item earns a row only if all of these hold:
1. A future session facing a different but similar task would act differently
   because of it.
2. It is not already discoverable in the repo (README, CLAUDE.md, AGENTS.md,
   skill text, docstrings).
3. It is not a one-off: not a typo, a transient network failure, or a bug you
   already fixed.
4. Getting it wrong again would cost real time.

Write each item as an actionable claim with its trigger ("when X, do Y,
because Z"), never as a story. Aim for 0 to 5 items.

Signal honesty is load-bearing, because signal sets confidence:

| Signal | Means | Only if |
|---|---|---|
| `test` / `compile` / `lint` | a tool verified it | that tool ran in this session and gave that result |
| `reviewer` | an independent review confirmed it | a reviewer or critic lane actually said so |
| `user` | the user stated it | they actually did |
| `none` | your own inference | everything else |

A finding you verified by executing a probe is `test`. A finding from a
review lane that only read code is `reviewer` or `none`, not `test`.

## Step 3 — Namespace

Default to `user:global`. Use a project namespace only when it is verified:

```bash
git remote get-url origin
```

- A real GitHub URL gives `project:github.com/<org>/<repo>` (lowercase).
- Cloud sessions usually show a loopback proxy remote of the form
  `http://local_proxy@127.0.0.1:<port>/git/<org>/<repo>`. You may derive
  `<org>/<repo>` from the path after `git/`, but say so in that item's `why`
  ("derived org/repo from the CCR loopback proxy remote path, not a verified
  github.com URL").
- Anything else: use `user:global` and say why in `why`.

Never hand-write a namespace from a folder name.

## Step 4 — Emit the harvest

Produce one fenced JSON array. Each object has exactly these keys:

```json
[
  {
    "namespace": "user:global",
    "type": "lesson",
    "content": "Specific, actionable claim including the trigger condition.",
    "tags": "comma,separated,tags",
    "signal": "test",
    "why": "One sentence: which signal, and what concretely verified it."
  }
]
```

- `type` is one of `fact`, `lesson`, `convention`, `preference`.
- `signal` is one of `test`, `compile`, `lint`, `reviewer`, `user`, `none`.
- `tags` is a comma-separated string, not an array.
- If nothing clears the bar, emit `[]`. Do not pad it.
- Never put secrets, tokens, credentials, or personal data in `content`. If a
  lesson only makes sense with a secret, drop it.
- Never record in-trajectory narrative ("first I tried X"). Record only the
  conclusion.

## Step 5 — Deliver so the harvest survives

A harvest only counts when a session that owns the store can ingest it.
Deliver in this order, and do all that apply:

1. Paste the fenced JSON array in your final reply.
2. Write it to `zmem-harvest/<short-session-id>.json` in the working
   directory. Use the first 8 characters of the session or thread id for
   `<short-session-id>`.
3. Attach that file to the thread reply. In a project thread, attach it with
   `post_message`'s `attached_outputs` so it lands in the project library;
   with `SendUserFile` first if the harness requires the file to be sent
   before it can be declared. This is the channel the ingester reads.
4. Do not commit `zmem-harvest/` to the PR branch you reviewed, do not push
   it to a contributor's fork, and do not post harvest JSON as a public PR
   comment. The harvest is private memory content. Keep it out of any public
   artifact. Commit it only when the session owns its own private working
   branch and the user asked for that.

## Step 6 — Report

State plainly:
- items captured, each with signal and namespace (or "none");
- what you deliberately did not capture, and why;
- where the harvest was delivered (pasted, file path, attachment name);
- the pending step: "not ingested yet; run `/zmem:ingest-harvest` on the zmem
  box against the attached file". Never say the lessons were stored.

If the calling workflow keeps a closure ledger, record this closeout as
"harvest delivered, ingestion pending", not as "captured".

## Never

- Never claim a closeout succeeded because a harvest was written. Only the
  ingest step writes the store.
- Never write to a local store, ever, in a cloud session.
- Never inflate a signal to look grounded.
- Never skip the closeout silently. If you cannot deliver a harvest, tell the
  user exactly what is blocked and what decision they need to make.
