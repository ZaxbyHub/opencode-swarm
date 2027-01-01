# Background critic answers need an APPROVED verdict (#4379)

## What

- A background `critic` or `critic_sounding_board` run records its gate only when
  the answer has the verdict `APPROVED`, as the foreground path already requires.
  `NEEDS_REVISION`, `REJECTED`, `UNNECESSARY`, `REPHRASE`, `RESOLVE`, an answer
  without a verdict and a truncated answer are stored as `rejected`. An empty
  answer is stored as `skipped` (capture loss).
- A refused critic answer changes no gate. Required gates, the proofs of the
  reviewer and the test engineer, the task state and the retry count stay as they
  are.
- The parent notice and its replay name the critic, and the verdict or why none was
  read. They also name the remedy, if the task waits for the gate: a new run that
  returns `VERDICT: APPROVED`. Before, the replay of an empty answer named the test
  gate.
- `approve_retry_sounding_board` no longer accepts an accepted sounding-board
  record whose answer text is gone or truncated. It refuses with
  `APPROVE_RETRY_CONSULTATION_REQUIRED`.
- A sounding-board run without a task id is bound to the task of the background
  coder run that was dispatched last. If that run has no task, or two tasks have
  the same dispatch time, the run stays unbound: name the task on a line with
  only `TASK: <task id>`. Before, a late notice of an older coder run could change the binding.
- The repair of a background coder round in `pre_check_batch` is refused when
  another run of the task was dispatched at the same time or later, is still open,
  or ended later. A late notice of an older, finished run no longer refuses it.

## Why

A background critic that answered `REJECTED` wrote the same gate proof as an
approval. Two decisions also used the last update time of a record. The delivery
of a parent notice raises that time, so it does not show which run came last.

## Limits

- Proofs that an older version wrote are not removed. They stay until the next
  accepted mutation of the task.
- If an older version wrote the gate and stopped before it stored the outcome, the
  new version stores the outcome as `rejected`, but the gate stays.
- A refused critic answer does not delete an earlier approval of the same critic
  for the same round. The foreground path does the same.
- A refused background critic now ends like a refused reviewer: it does not count
  as a successful agent run of the phase, and it writes no success summary to the
  context map.
- `approve_retry_sounding_board` reads the consultation only while the retry epoch
  has no consultation slot. The refusal at the retry threshold writes that slot.
- The binding of a sounding-board run without a task id counts only background
  coder runs. It does not see a later foreground coder run.
- An answer that has a negative verdict in an unknown format, for example
  `**VERDICT:** REJECTED`, and also an APPROVED signal is still read as
  APPROVED. This is an older error of the verdict parser, which the foreground
  path also uses.
