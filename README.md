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
  builds one wheel and one source archive from a caller's lockfile in a fresh
  environment, smoke-installs the wheel in a clean environment, and writes
  `SHA256SUMS`.
- [split-pypi-proof](.github/actions/split-pypi-proof/action.yml):
  authenticates split robot releases and stages original verified PyPI files.
- [retry-pypi](.github/actions/retry-pypi/action.yml):
  opt-in helper (outside OIDC jobs) that reruns a failed `publish-pypi.yml`
  publish job only after confirming a transient Sigstore Rekor 5xx error
  before upload and no files on PyPI; see
  [Rekor 5xx retry evaluation](docs/rekor-5xx-retry.md).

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

## Building a candidate with package-python

`package-python` installs no tools. Run it in a build job whose image has
Python, `uv` and `git` preinstalled and no Living Proof packages. Pin that image
in the calling workflow, so refreshing the image never needs an action release.
The caller's lockfile must include `build` and the build backend in its default
dependency groups (for example the `dev` group).

```yaml
jobs:
  package:
    runs-on: ubuntu-24.04
    # The caller's pinned build image:
    container: ghcr.io/example/python-uv-build@sha256:<digest>
    steps:
      - uses: actions/checkout@<sha>
        with:
          fetch-depth: 0
      - id: package
        uses: Living-Proof-Labs/pypi-action/.github/actions/package-python@vX.Y.Z
        with:
          # Empty for a tagged release:
          version: ${{ needs.candidate.outputs.pep440-version }}
          out-dir: dist
          smoke-import: my_package
```

- Builds from the locked environment (`uv sync --locked`) in a fresh directory
  outside the checkout; it never reuses a `.venv`.
- `out-dir` must not exist or must be empty. Nothing in it is ever deleted.
- With `version` set, the build fails unless the wheel carries exactly that
  PEP 440 version, so a project with a static version cannot produce a mislabeled
  candidate. Without it, the version comes from the Git tag.
- The wheel is installed alone into a clean environment with `pip` and checked
  with `pip check`, so a dependency available only to the build cannot hide.
  `smoke-import` also imports your package there. This step uses the package
  index; the offline install test belongs in the Living Proof runtime image as a
  separate integration check. It uses `pip` because `uv` refuses the 42-digit
  `.devN` candidate versions.
- Writes `SHA256SUMS` for the wheel and source archive, and outputs `version`,
  `wheel-name` and `wheel-sha256`.

## Development

Requires Node `>=24.10.0` and Task `3.54.0` (both provided by the shared
`ghcr.io/living-proof-labs/livingproof:<version>-development` image):

```bash
task setup
task verify
task test:package  # real fixture builds; needs uv, git, network
```

Extracted from `Living-Proof-Labs/collaboration-guidelines` commit
`d8192d8af6d671de422b9ea2ae0105ab43bf877f`.
