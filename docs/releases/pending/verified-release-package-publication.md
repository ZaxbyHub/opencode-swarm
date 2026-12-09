# Verify the package that npm receives

Release CI now retains the exact tarball that passed package smoke and validates its SHA-512 digest again before sending it to npm. The tagged release version, registry version, and `latest` selection must agree. The existing token fallback runs only when a registry read confirms the version is absent and the previous selection is unchanged. The release job records the verified result in its `npm-publication-receipt` artifact.

Merge-group CI uses the reduced release-history path only when the protected-branch checker can verify every changed archive, manifest, and consumed fragment. A missing checker or uncertain proof runs the normal checks.

## Preview a registry rollback

Download `publication.json` from the successful release job. Run the preview from a checkout containing that release's publication script.

```bash
node scripts/publish-verified-package.mjs restore --receipt /path/to/publication.json
```

The command reads npm metadata and prints the proposed arguments. It refuses when the previous selection is unknown or the current selection or package digest has changed. The operator coordinates any tag change under the existing npm authority. Keep the receipt if a coordinated recovery may outlast the Actions artifact's retention period.
