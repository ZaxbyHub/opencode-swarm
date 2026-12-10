# External skill lifecycle recovery

Rejecting an external skill now refuses a candidate that has already been promoted, preserving the approved artifact and its audit record. A pending candidate can still be rejected.

Previously rejected candidates with promotion history can be revoked to remove their owned generated skill files. Revoke validates every recorded target before removing any file, checks structured content hashes and legacy ownership where available, reports partial removal for a safe retry, and keeps the candidate record until revocation succeeds. Delete and FIFO eviction also retain records with promotion history until they are revoked.

Promotion and rejection now use verdict checks under the candidate lock so a concurrent operation cannot leave a promoted artifact attached to a rejected record. Quarantined candidates that pass fresh validation remain promotable.

Malformed promotion history or an artifact whose identity cannot be verified is left intact for manual inspection rather than removed automatically. A stale record can be revoked without removing a replacement file when a different promoted candidate's record and the file together verify that candidate's ownership.

Legacy promotion records with a target path but no recorded content hash can also be revoked after the file's candidate identity is verified; a present malformed hash still refuses removal.
