# Verify the package that npm receives

Release CI now retains the exact tarball that passed package smoke and validates its SHA-512 digest again before sending it to npm. The tagged release version, registry version, and `latest` selection must agree. After an OIDC error, the existing token fallback can reuse the same verified bytes when the registry response shows the version absent and the prior selection unchanged. Repository publication jobs run one at a time.

Merge-group CI uses the reduced release-history path when the protected-branch checker verifies archive and manifest consistency and the exact fragment bytes at the release tag and on the protected base. The release workflow captures the published body when it prepares the archive. A missing checker or uncertain local proof runs the normal checks.

## Preview a registry rollback

Download the release attempt's `npm-publication-receipt-<attempt>` artifact. Use `publication.json` when present. If npm accepted the package but verification timed out, use `publication-intent.json` from the original attempt to preserve the previously observed tag. The same preview checks the live package and tag before offering an action. Run it from a checkout containing that release's publication script.

```bash
node scripts/publish-verified-package.mjs restore --receipt /path/to/publication.json
```

The command reads npm metadata and prints the proposed arguments. It refuses when the previous selection is unknown or the current selection or package digest has changed. The operator coordinates any tag change under the existing npm authority. Keep the receipt if a coordinated recovery may outlast the Actions artifact's retention period.
