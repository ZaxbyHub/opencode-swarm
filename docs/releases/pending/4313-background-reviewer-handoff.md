### Fixed

- On OpenCode 2.4 and later in the 2.x series, native coders can hand completed edits to automatic review even when the host omits the background argument, as long as background tracking is enabled. A tracked coder with no routed edits and no observed in-scope changes can settle as no change. If a file changes after capture, review stays blocked and the rejection explains the cause and how to recover. Pending publication has its own diagnostic. No migration is required.
