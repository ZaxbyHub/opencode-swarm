# Handle read-only awk field extraction

## Symptom

A read-only comparison of two MCP server lists failed because the shell scope guard treated a field-printing `awk` programme as an interpreter capable of writing.

## Environment

A local OpenCode 2 session recorded the denial. A smaller benign command was denied in the reviewing session as well.

## Reproduction Steps

The original command used shell process substitution to compare field output from the OpenSpec plan against a live MCP inventory. The following fixture reproduces the denial without querying that inventory or writing any file:

```text
$ printf '%s\n' '| `alpha` | example |' 'ignored' | awk -F '`' '/^\| `/ {print $2}'
BLOCKED: awk [eval] evaluates inline code whose write targets cannot be verified against the declared scope — rejecting for safety.
```

The diagnostic above is the first sentence of the guard response.

## Expected vs Actual

**Expected:** The denial stays in force but tells the caller how to obtain the data read-only. The shipped change appends advisory text naming the host `grep` or `read` tool as the intended read-only route. It adds no new tool or route and does not admit the inline `awk`. Scoped roles admit an in-scope inline eval, and explorer, sme and scoped coders get no read-only advice.

**Actual:** The guard rejects the read-only case under its documented inline-eval policy. This is a request to narrow deliberate over-denial, not a claim that the implementation regressed or let writes through.
