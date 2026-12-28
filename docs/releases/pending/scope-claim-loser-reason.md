# Correct reason when two child sessions claim one coder scope

When two processes claimed the scope of one Task at the same moment, the child
that lost could be refused with `SCOPE_NOT_DECLARED` instead of
`SCOPE_BINDING_ALREADY_CLAIMED`. Only one child ever owned the scope. The
delegation gate reads `SCOPE_NOT_DECLARED` as "this is not a coder task", so it
stayed silent and kept the parent link of the losing child. With the correct
reason the claim is refused and that link is removed. The refusal is logged only
when `OPENCODE_SWARM_DEBUG=1`.

A dispatch that overlapped a scope replacement in another process could also see
no declaration, and then use the plan or `FILE:` scope instead of the new one.

Both had one cause: a scan of the bindings that was older than the record of
retired bindings. Such a scan is now repeated, at most once in the shared reader
and once in the resolver. If a repeated scan is overtaken too, the retired
binding is still not used, but the new one is not found either.

The lookup that recovers a PR-feedback scope from disk did not check whether a
binding had finished admission. It could return one that had not. It now refuses
such a binding. It also refuses when the record of retired bindings cannot be
read, including on a database error.

Known limits:

- A dispatch that lands after a replacement commits but before it finishes
  admission is refused as `SCOPE_BINDING_EXPIRED`. Retry it. If the replacing
  process stops in that window, call `declare_scope` again with
  `replace_existing=true` (without it the call is refused as
  `SCOPE_BINDING_AMBIGUOUS`), then dispatch a new Task.
- If the process that claims a PR-feedback scope stops before the claim finishes
  admission, that child is refused after a restart. Call
  `prepare_pr_feedback_scope` with a new `task_id` (the used one is refused) and
  dispatch a new Task.
- The repeat in the reader is shared by the whole store, so an unrelated
  retirement can use it up. One relevant claim or replacement during the second
  scan then has the old result: a dispatch sees no declaration, or a losing
  claimer gets `SCOPE_NOT_DECLARED` and keeps its parent link.
- A child that claims after the winner's binding has already been retired or has
  expired still gets `SCOPE_NOT_DECLARED`.
