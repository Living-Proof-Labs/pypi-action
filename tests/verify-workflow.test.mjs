// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { accessSync, constants, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = (name) => YAML.parse(readFileSync(path.join(ROOT, '.github/workflows', name), 'utf8'));
const PINNED_IMAGE = /^ghcr\.io\/living-proof-labs\/livingproof:\d+\.\d+\.\d+-development@sha256:[0-9a-f]{64}$/;
const HOST_SETUP = /^(actions\/setup-node|go-task\/setup-task|astral-sh\/setup-uv|actions\/setup-python)@/;

test('no repository Dockerfile or tooling-image workflow remains', () => {
  assert.throws(() => accessSync(path.join(ROOT, 'Dockerfile'), constants.F_OK), { code: 'ENOENT' });
  assert.throws(() => accessSync(path.join(ROOT, '.github/workflows/tooling-image.yml'), constants.F_OK), { code: 'ENOENT' });
});

test('verify runs inside the version- and digest-pinned shared -development image with --user root', () => {
  const job = load('verify.yml').jobs.verify;
  const image = typeof job.container === 'string' ? job.container : job.container?.image;
  assert.match(image ?? '', PINNED_IMAGE);
  assert.equal(job.container?.options, '--user root');
});

test('verify installs no tools on the host', () => {
  for (const step of load('verify.yml').jobs.verify.steps) {
    assert.doesNotMatch(step.uses ?? '', HOST_SETUP, `host tool setup step: ${step.uses}`);
  }
});

test('verify installs npm dependencies and twine from uploader-constraints.txt into a job venv', () => {
  const script = load('verify.yml').jobs.verify.steps.map((step) => step.run ?? '').join('\n');
  assert.match(script, /npm ci --ignore-scripts/);
  assert.match(script, /uv venv\b/);
  assert.match(script, /uv pip install\b[^\n]*-c \.github\/actions\/check-pypi-metadata\/uploader-constraints\.txt/);
  assert.match(script, /PYPI_ACTION_TWINE=/);
});

test('verify runs task verify and task test:package in the shared -development image without tooling-image', () => {
  const workflow = load('verify.yml');
  assert.equal(workflow.jobs['tooling-image'], undefined);
  const steps = workflow.jobs.verify.steps;
  const verifyStep = steps.find((step) => /\btask verify\b/.test(step.run ?? ''));
  const packageStep = steps.find((step) => /\btask test:package\b/.test(step.run ?? ''));
  assert.ok(verifyStep, 'verify must run task verify');
  assert.ok(packageStep, 'verify must run task test:package');
  assert.equal(verifyStep.if, undefined);
  assert.equal(packageStep.if, undefined);
  assert.deepEqual(workflow.jobs['verification-gate'].needs, ['verify', 'release-candidate']);
});
