# pypi-action

## Scope

Reusable GitHub Actions for verifying, dispatching, and publishing Python
distributions to PyPI through Trusted Publishing.

## Actions

- [check-pypi-metadata](.github/actions/check-pypi-metadata/action.yml):
  validates staged wheels and source archives without OIDC credentials.
- [dispatch-pypi](.github/actions/dispatch-pypi/action.yml):
  queues a repository's protected-main PyPI workflow for a verified release.
- [publish-pypi](.github/actions/publish-pypi/action.yml):
  rechecks exact tested bytes and publishes through Trusted Publishing.
- [verify-pypi](.github/actions/verify-pypi/action.yml):
  verifies protected `main` and exact tested distribution bytes without
  publishing.
- [package-python](.github/actions/package-python/action.yml):
  builds wheel and source distributions from the locked environment and
  verifies `SHA256SUMS`.
- [split-pypi-proof](.github/actions/split-pypi-proof/action.yml):
  authenticates split robot releases and stages original verified PyPI files.

## Caller usage

Name the caller workflow `publish-pypi.yml` and pin the latest published version
tag from
[the releases page](https://github.com/Living-Proof-Labs/pypi-action/releases):

```yaml
jobs:
  publish-pypi:
    needs: verify-release
    if: >-
      github.ref == 'refs/heads/main' &&
      github.ref_protected &&
      needs.verify-release.result == 'success'
    environment: pypi
    permissions:
      id-token: write
    steps:
      - uses: actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093
        with:
          name: pypi-dist
          path: pypi-dist/
      - uses: Living-Proof-Labs/pypi-action/.github/actions/verify-pypi@vX.Y.Z
        with:
          checksums: ${{ needs.verify-release.outputs.checksums }}
      - uses: pypa/gh-action-pypi-publish@7245906fb61fa33a13554f9d5fb856fe61758086
        with:
          packages-dir: pypi-dist/
```

## Development

```bash
task setup
task verify
```

Extracted from `Living-Proof-Labs/collaboration-guidelines` commit
`d8192d8af6d671de422b9ea2ae0105ab43bf877f`.
