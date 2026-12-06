# Fix false architect model-switch advisories

The architect no longer reports a provider-driven fallback as a UI model change. The resume advisory checks once, so a deliberate model switch later in the session no longer triggers a resume warning. Existing session snapshots remain readable.
