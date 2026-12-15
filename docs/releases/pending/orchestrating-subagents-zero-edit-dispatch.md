# Agents: a subagent that returns no edits is a failed dispatch

The `orchestrating-subagents` skill now covers the zero-edit outcome, which the
prompt contract previously left open: if a dispatched subagent reports no change
to the files it was asked to edit, the dispatch has failed rather than stalled —
the orchestrator should take the small edits over, or re-dispatch with verbatim
`file:line` anchors and an explicit per-file edit list, instead of waiting for
more output.

This is guidance only. No runtime behaviour, tool registration or agent map
changes; both native skill trees carry the same sentence.
