# Correction to v7.195.0 checkout line-ending evidence

The [v7.195.0 release notes](../v7.195.0.md) describe a discrepancy in the line endings of three workflow working copies. The committed workflow blobs had LF line endings. The discrepancy was reproduced in a clone and came from checkout state.

At `cb49c455b`, `.gitattributes` began with a UTF-8 BOM, so Git did not apply the first LF rule as intended. A clone made at `748751413^` with `core.autocrlf=true` materialized the three workflows with CRLF. The fix at `748751413` restored the LF rule, but Git could retain the CRLF working copy for files it did not rewrite. In that clone, checking out `8b497e61f^` gave CR counts of 0 / 0 / 227 for `ci.yml`, `drift-check.yml`, and `pr-standards.yml`, respectively, with clean Git status.

The reproduction accounts for the reported split at those revisions. This correction is recorded separately so the originally published v7.195.0 body and its manifest digest remain intact.
