# Correct reason when two child sessions claim one coder scope

When two processes claimed the scope of one Task at the same moment, the child
that lost could be refused with `SCOPE_NOT_DECLARED` instead of
`SCOPE_BINDING_ALREADY_CLAIMED`. Only one child ever owned the scope. The
delegation gate reads `SCOPE_NOT_DECLARED` as "this is not a coder task", so it
stayed silent and kept the parent link of the losing child. With the correct
reason it reports the conflict and removes that link.

A dispatch that overlapped a scope replacement in another process could also see
no declaration, and then use the plan or `FILE:` scope instead of the new one.

Both had one cause: a scan of the bindings that was older than the record of
retired bindings. Such a scan is now repeated once. If the second scan is
overtaken too, the retired binding is still not used, but the new one is not
found either. In that case a dispatch can still see no declaration.

A child that claims after the winner's binding has already been retired or has
expired still gets `SCOPE_NOT_DECLARED`.
