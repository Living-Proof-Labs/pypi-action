// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = (name) => YAML.parse(readFileSync(path.join(ROOT, '.github/workflows', name), 'utf8'));
const PINNED_IMAGE = /^ghcr\.io\/living-proof-labs\/pypi-action:\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/;
const HOST_SETUP = /^(actions\/setup-node|go-task\/setup-task|astral-sh\/setup-uv|actions\/setup-python)@/;

test('verify runs inside the version- and digest-pinned tooling image', () => {
  // npm test (task verify) runs offline without network access, so this check
  // validates the version@sha256: format only; tests/real/verify-pin.real.mjs
  // (run by task test:package) verifies the digest against the GitHub release.
  const job = load('verify.yml').jobs.verify;
  const image = typeof job.container === 'string' ? job.container : job.container?.image;
  assert.match(image ?? '', PINNED_IMAGE);
});

test('verify installs no tools on the host', () => {
  for (const step of load('verify.yml').jobs.verify.steps) {
    assert.doesNotMatch(step.uses ?? '', HOST_SETUP, `host tool setup step: ${step.uses}`);
  }
});

test('verify sends testing to the candidate image when package.json or package-lock.json changes', () => {
  const step = load('verify.yml').jobs.verify.steps.find((s) => s.id === 'image');
  assert.ok(step, 'verify must have an image-change detection step');
  const normalized = step.run.replace(/\\\n/g, ' ');
  const diffMatch = /git diff --quiet "\$base" HEAD -- ([^;]+)/.exec(normalized);
  assert.ok(diffMatch, 'image-change detection step must diff against $base');
  const paths = diffMatch[1].trim().split(/\s+/);
  assert.ok(paths.includes('package.json'), 'package.json must trigger the candidate image when node_modules is reused');
  assert.ok(paths.includes('package-lock.json'), 'package-lock.json must trigger the candidate image when node_modules is reused');
});

test('package-python real builds run in the pinned image, or in the candidate image when its inputs change', () => {
  const steps = load('verify.yml').jobs.verify.steps;
  const real = steps.filter((step) => /\btask test:package\b/.test(step.run ?? ''));
  assert.equal(real.length, 1);
  assert.equal(real[0].if, "steps.image.outputs.changed == 'false'");
  const build = load('tooling-image.yml').jobs.build.steps.map((step) => step.run ?? '').join('\n');
  assert.match(build, /docker run --rm "\$image" task verify\n/);
  assert.match(build, /docker run --rm "\$image" task test:package\n/);
  // The candidate image job runs exactly when the pinned image would be stale.
  assert.equal(load('verify.yml').jobs['tooling-image'].if, "needs.verify.result == 'success' && needs.verify.outputs.image-changed == 'true'");
});
