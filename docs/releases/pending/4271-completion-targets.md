# Verify specific files in directory-scoped plans

Completion verification now treats existing directory entries in a task’s `files_touched` as scope. It checks explicitly listed files for the task identifiers. A directory-only task now receives a phase-close message explaining how to add its concrete files.

For an existing plan, use `save_plan` with the same task ID and include the original directory entries alongside the actual project-relative files. The existing completed status is preserved by default.
