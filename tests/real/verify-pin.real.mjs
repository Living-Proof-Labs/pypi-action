// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PINNED_IMAGE = /^ghcr\.io\/living-proof-labs\/pypi-action:(\d+\.\d+\.\d+)@(sha256:[0-9a-f]{64})$/;

test('verify tooling image digest matches tooling-index.json of its GitHub release', async () => {
  const job = YAML.parse(readFileSync(path.join(ROOT, '.github/workflows/verify.yml'), 'utf8')).jobs.verify;
  const image = typeof job.container === 'string' ? job.container : job.container?.image;
  const match = PINNED_IMAGE.exec(image ?? '');
  assert.ok(match, `expected version@sha256: image pin, got: ${image}`);
  const [, version, digest] = match;
  const url = `https://github.com/Living-Proof-Labs/pypi-action/releases/download/v${version}/tooling-index.json`;
  const response = await fetch(url);
  assert.equal(response.status, 200, `failed to fetch ${url}: ${response.status} ${response.statusText}`);
  const index = await response.json();
  assert.equal(index.digest, digest, `verify.yml digest ${digest} must match ${url} digest ${index.digest}`);
});
