# OpenCode v2 coder retries distinguish provider outages from content failures (#4233)

A recognized transient provider failure from the host keeps the existing content
retry budget available for a clean coder round. Background retry reconciliation
uses the classification stored on the accepted terminal. Repeated settlement
notifications for the same coder dispatch keep the first accounting outcome.
Older plugin versions can read the stored terminal and apply their existing
retry behavior.
