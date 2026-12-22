<!-- SPDX-License-Identifier: Apache-2.0 -->

# Handling transient Sigstore Rekor 5xx failures

Two of fifteen `publish-pypi.yml` runs in `livingproof-unitree-g1` failed on
attempt 1 inside `pypa/gh-action-pypi-publish` (`v1.14.3`, commit
`7245906fb61fa33a13554f9d5fb856fe61758086`) during Sigstore Rekor attestation
signing, before `twine upload` began:

- `v5.3.0` (`livingproof-unitree-g1#262`, run `50590567469`): succeeded on
  attempt 2.
- `v5.3.2` (`livingproof-unitree-g1#266`, run `51003139261`, job
  `157461390358`): failed at `2026-12-22T07:46:08Z` with
  `sigstore._internal.rekor.RekorClientError: Rekor returned an unknown error with HTTP 502`
  for `POST https://rekor.sigstore.dev/api/v1/log/entries`, and succeeded on
  attempt 2 at `2026-12-22T21:04:10Z` after a manual rerun.

In `pypa/gh-action-pypi-publish` `v1.14.3`, `twine-upload.sh` runs
`python /app/attestations.py` for all staged distributions before calling
`exec twine upload`.

## Evaluation of options

### Option 1: Upstream retries in `sigstore-python` and `pypa/gh-action-pypi-publish`

- `sigstore/sigstore-python` `v4.6.0` (released `2026-11-22`, pull request
  `#1970`) switched Rekor clients to `urllib3.PoolManager` with
  `urllib3.Retry(connect=2, read=1, status=2, allowed_methods={"GET", "POST"}, status_forcelist={408, 429, 500, 502, 503, 504}, backoff_factor=1.0, backoff_jitter=0.5, respect_retry_after_header=True, raise_on_status=False)`
  and added Rekor v1 `409` lookup handling. It also changed the error string
  from `Rekor returned an unknown error with HTTP <status>` to
  `Rekor returned an error with HTTP <status>`.
- `pypa/gh-action-pypi-publish` `v1.14.3` (released `2026-10-20`, still `main`
  on `2026-12-22`) pins `sigstore==4.5.1`. Upstream issue
  `pypa/gh-action-pypi-publish#364` remains open, with no pull request yet
  upgrading `sigstore` to `4.6.0`.
- **Recommendation:** track `pypa/gh-action-pypi-publish#364` and adopt a new
  pinned PyPA release (and matching `check-pypi-metadata/uploader-constraints.txt`)
  once published and verified against the metadata fixtures. Note that two
  in-process retries absorb brief hiccups only, not multi-minute Rekor outages.

### Option 2: Separate, opt-in `retry-pypi` rerun action

`.github/actions/retry-pypi` provides an opt-in helper that runs outside the
`publish-pypi.yml` workflow and outside any OpenID Connect (`id-token: write`)
job. Calling `rerun-failed-jobs` from inside `publish-pypi.yml` itself is not
possible because GitHub refuses to rerun a workflow run that is still executing.

Before calling `POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs`
(never retried, expecting HTTP `201`), `retry-pypi` requires all of the
following:

1. A separate protected-`main` `workflow_run` event on a failed, completed,
   bot-dispatched `.github/workflows/publish-pypi.yml` run in the same public,
   non-fork Living Proof Labs repository.
2. No `ACTIONS_ID_TOKEN_REQUEST_TOKEN` or `ACTIONS_ID_TOKEN_REQUEST_URL` in the
   environment.
3. Exact run-title format (`PyPI vX.Y.Z @ <sha>` with optional `(run:attempt)`
   suffix), immutable non-prerelease GitHub release, matching tag commit, and
   ancestor check against the run's `head_sha` (pinned across all run and job
   rechecks).
4. `run_attempt` strictly below `max-attempts` (default `2`, maximum `3`).
5. Complete job list for the exact attempt confirming `prepare-job` succeeded
   once, `publish-job` failed once, and no other job failed.
6. Failed `publish-job` log fetched from a validated GitHub Actions log
   subdomain (`*.blob.core.windows.net` or `*.actions.githubusercontent.com`,
   without forwarding `GH_TOKEN`, capped at 2 MiB) matching
   `RekorClientError:\s*Rekor returned an (?:unknown )?error with HTTP 50[0234]`
   and matching no upload or permanent-failure marker
   (`Uploading distributions to`, `File already exists`, `invalid-publisher`,
   `Upload failed`, `HTTPError: 4xx`/`5xx`, `400 Bad Request`,
   `401 Unauthorized`, `403 Forbidden`, `409 Conflict`,
   `429 Too Many Requests`, `Distribution set differs`, or
   `Distribution is not the verified regular file`).
7. After a configurable `settle-seconds` pause (default `30`), public PyPI
   (`https://pypi.org/pypi/<normalized-name>/<version>/json`) returning either
   exact `application/json` HTTP `404` (`{"message": "Not Found"}`) or HTTP
   `200` with matching `info.name` (normalized per PEP 503), matching
   `info.version`, and `urls: []`. Any files, redirects, HTTP `429`/`5xx`, or
   malformed responses fail closed without rerunning.
8. A final `GET /actions/runs/{run_id}` confirming no newer attempt started
   while waiting.

### Opt-in caller workflow

Adopting this workflow in a consumer repository is a separate reviewed change.
Keep `publish-pypi.yml` unchanged. Set `workflows:` to the exact `name:` of
that repository's `publish-pypi.yml` (for example, `livingproof-unitree-g1`
uses `Publish verified Unitree G1 distributions to PyPI`), and set `publish-job`
if the publication job is not named `publish` (for example, `pypi`). Pin
`vX.Y.Z` to a published `pypi-action` release tag or full commit SHA:

```yaml
name: Retry transient PyPI Rekor failures
on:
  workflow_run:
    workflows: [Publish verified distributions to PyPI]
    types: [completed]
    branches: [main]
permissions: {}
concurrency:
  group: retry-pypi-${{ github.event.workflow_run.id }}
  cancel-in-progress: false
jobs:
  retry:
    if: >-
      github.ref == 'refs/heads/main' &&
      github.ref_protected &&
      github.event.action == 'completed' &&
      github.event.workflow_run.event == 'workflow_dispatch' &&
      github.event.workflow_run.path == '.github/workflows/publish-pypi.yml' &&
      github.event.workflow_run.status == 'completed' &&
      github.event.workflow_run.conclusion == 'failure' &&
      github.event.workflow_run.head_branch == 'main' &&
      github.event.workflow_run.head_repository.id == github.repository_id &&
      github.event.workflow_run.head_repository.full_name == github.repository &&
      github.event.workflow_run.actor.login == 'github-actions[bot]'
    runs-on: ubuntu-24.04
    timeout-minutes: 10
    permissions:
      actions: write
      contents: read
    steps:
      - uses: Living-Proof-Labs/pypi-action/.github/actions/retry-pypi@vX.Y.Z
        with:
          distribution: example-package
```

## Limitations

- Public PyPI JSON API responses sit behind Fastly content delivery network
  (CDN) caching, which generally ignores client `Cache-Control: no-cache`
  headers by default. The default 30-second settle delay and the job-log check
  (confirming failure occurred before `twine upload`) provide the primary
  protection against stale `404` responses, though upstream CDN anomalies
  during a PyPI incident cannot be eliminated completely.
- Because `rerun-failed-jobs` keeps the original `publish-pypi.yml` revision,
  this action never replaces repairing a broken caller workflow definition or
  investigating partial uploads.
- Because `retry-pypi` calls `rerun-failed-jobs` with `GITHUB_TOKEN`, GitHub
  may suppress a follow-up `workflow_run` event if attempt 2 also fails.
  Verify live behavior on GitHub before relying on `max-attempts: 3` for a
  second automatic retry.
- Local unit tests mock GitHub and PyPI responses and do not exercise a live
  hosted `workflow_run` rerun or live PyPI endpoint.
