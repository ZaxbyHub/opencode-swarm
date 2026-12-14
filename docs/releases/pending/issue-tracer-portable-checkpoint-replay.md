# Replay issue-tracer checkpoints in downstream checkouts

Generated checkpoint replay now finds a vendored or user-installed issue-tracer runner when the repository has no canonical copy. The checkpoint records the replay format, so verification still rejects edited drivers. Existing canonical replays remain compatible.
