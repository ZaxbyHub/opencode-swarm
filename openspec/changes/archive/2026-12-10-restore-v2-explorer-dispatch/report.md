# Restore OpenCode 2 explorer dispatch

## Symptom

A read-only explorer lane could not launch asynchronously; the blocking fallback started a shim session but did not return before the five-minute deadline. This delayed the investigation independently of the missing workflow files.

## Environment

OpenCode 2 2.4.5 is the version recorded for the incident-time source checkout (the later implementation investigation ran on 2.4.6 in its own scratch environment). Evidence is from a local session. It is not a Claude Code transcript.

## Reproduction Steps

From a fresh OpenCode 2 session in an isolated project, dispatch a single configured read-only explorer with a deterministic short response. Exercise the async entry point first and independently exercise the blocking entry point, recording launch/response lifecycle. The original incident reads:

```text
failure_class: no_client
OpenCode session promptAsync client is not available
Lane "evidence" session.prompt timed out after 300000ms
```

The history contains these as **two different calls**. The blocking call created a shim session; it was not a second `no_client`.

## Expected vs Actual

**Expected:** Supported async routes accept the launch and let the caller collect a result; unsupported routes report the missing capability immediately. Async dispatch against a connected host without async support reports a distinct capability failure. The blocking timeout is unresolved: identifying its stalled stage is NOT delivered by this change.

**Actual:** Async reported a generic client failure and dispatched nothing. Blocking timed out. The log does not establish why the blocking lane timed out or that a reset caused either result.
