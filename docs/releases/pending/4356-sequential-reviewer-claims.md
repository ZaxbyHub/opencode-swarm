# Preserve sequential reviewer claims after approval

A completed approved review now leaves unchanged coder scope available for a distinct follow-up reviewer, including the configured second review pass. Each reviewer call remains single-use, and changed files or a newer coder generation still invalidate the scope. The retained call history is bounded.

No configuration migration is required. The separate background coder ingestion symptom reported in #4356 remains under investigation.
