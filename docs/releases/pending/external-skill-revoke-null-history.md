# External skill revoke malformed-history guidance

Revoking a rejected external skill with a non-object or array evaluation-history entry now returns manual-inspection guidance without changing its record or generated files. Malformed legacy promotion reasons also fail closed, and unrelated revokes can proceed when the candidate store contains a JSON null record.
