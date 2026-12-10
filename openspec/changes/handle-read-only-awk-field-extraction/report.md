# Handle read-only awk field extraction

## Symptom

A read-only comparison of two MCP server lists failed because the shell scope guard treated a field-printing `awk` programme as an interpreter capable of writing.

## Environment

The tap’s local OpenCode 2 session `Brew manage MCP servers` recorded the denial. A smaller benign command was denied in the reviewing session as well.

## Reproduction Steps

The original command used shell process substitution to compare field output from the OpenSpec plan against a live MCP inventory. The following fixture reproduces the denial without querying that inventory or writing any file:

```text
$ printf '%s\n' '| `alpha` | example |' 'ignored' | awk -F '`' '/^\| `/ {print $2}'
BLOCKED: awk [eval] evaluates inline code whose write targets cannot be verified against the declared scope — rejecting for safety.
```

The diagnostic above is the first sentence of the guard response.

## Expected vs Actual

**Expected:** The field extraction can complete under ordinary read authority when the complete invocation is provably read-only. If the guard cannot prove that, it still denies or uses the existing write-authority route and explains the limit.

**Actual:** The guard rejects the read-only case under its documented inline-eval policy. This is a request to narrow deliberate over-denial, not a claim that the implementation regressed or let writes through.
