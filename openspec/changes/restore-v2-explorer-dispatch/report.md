# Restore OpenCode 2 explorer dispatch

## Symptom

A read-only explorer lane could not launch asynchronously; the blocking fallback started a shim session but did not return before the five-minute deadline. This delayed the investigation independently of the missing workflow files.

## Environment

OpenCode 2 2.4.5, in the source checkout after the tap session moved there. Evidence is from the local `Brew manage MCP servers` session. It is not a Claude Code transcript.

## Reproduction Steps

From a fresh OpenCode 2 session in an isolated project, dispatch a single configured read-only explorer with a deterministic short response. Exercise the async entry point first and independently exercise the blocking entry point, recording launch/response lifecycle. The original incident reads:

```text
failure_class: no_client
OpenCode session promptAsync client is not available
Lane "evidence" session.prompt timed out after 300000ms
```

The history contains these as **two different calls**. The blocking call created a shim session; it was not a second `no_client`.

## Expected vs Actual

**Expected:** Supported async routes accept the launch and let the caller collect a result; unsupported routes report the missing capability immediately. A blocking attempt either returns a result or a typed failure with enough context to distinguish the failed lifecycle stage.

**Actual:** Async reported a generic client failure and dispatched nothing. Blocking timed out. The log does not establish why the blocking lane timed out or that a reset caused either result.
