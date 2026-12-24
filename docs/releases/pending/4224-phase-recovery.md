# Phase completion recovery

## What changed

- When receipt policy rejects a phase closure, `phase_complete` now directs the caller to check the phase label, exact session and lifecycle scope instead of repeating the same request. It distinguishes a blocked phase from a phase that already closed. Store availability and lock timeout errors still recommend retrying.
