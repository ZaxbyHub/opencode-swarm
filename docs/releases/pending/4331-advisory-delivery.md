# Background notices no longer repeat the oldest one forever

## What

- Every background notice of a session is now offered once before any notice is
  repeated. The oldest notice goes first.
- A notice counts as delivered after its second offer. An insertion that was
  rolled back does not count as an offer.
- If a pending coder-transfer warning was already delivered, the final "requires
  manual recovery" notice now replaces it. Before, the final notice could be lost.

## Why

With more than 30 seconds between requests, the same oldest notice was chosen each
time, so newer notices, such as a lost verdict, were never shown. A notice left the
pending state only when its text came back in a later request, but the host does not
store that text. So notices stayed pending and kept their records in the live
checkpoint (issue #4331, part B).

## Limits

- Two failed requests in a row can still lose a notice.
- The stored notice has a new optional field, `offerCount`. An older plugin version
  that shares the same project store at the same time does not know this field: it
  skips such records when it reads and refuses delegation writes until it is
  updated. Restart all OpenCode sessions of the project after the update.
