# Keep residue quarantine recoverable when rollback overlaps it

Updated quarantine and rollback operations coordinate across processes on the same project. If another residue operation is active, retry once it finishes. Drained-batch cleanup removes recognized metadata and empty directories while preserving unrelated files. Older running plugin processes do not take the new lock; finish their residue maintenance before using the updated version.
