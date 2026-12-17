# Stop PR feedback when the target PR has already merged

## What

Swarm PR feedback now records the PR lifecycle and current revisions at every
round boundary. If the target PR has merged, the round stops before dispatching
more gates and reports the merge commit and time.

## Why

A parallel session can merge the PR without changing its reviewed head. The
lifecycle check prevents an active round from reviewing a superseded PR.
