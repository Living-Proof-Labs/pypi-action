// SPDX-License-Identifier: Apache-2.0
// Fast guard tests that need neither uv nor the network. The real build of a
// locked project is tested in tests/real/package-python.real.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import YAML from 'yaml';

const ROOT = resolve('.');
const ACTION_YML = join(ROOT, '.github/actions/package-python/action.yml');
const PACKAGE_SH = join(ROOT, '.github/actions/package-python/package.sh');

function sandbox({ withUv = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pkg-guard-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  // Only tools the guards need; a recording uv proves the guards run before any build step.
  for (const tool of ['ls', 'mktemp', 'rm']) {
    symlinkSync(spawnSync('which', [tool], { encoding: 'utf8' }).stdout.trim(), join(bin, tool));
  }
  if (withUv) {
    writeFileSync(join(bin, 'uv'), `#!/bin/bash\necho "$*" >> "${dir}/uv.log"\nexit 1\n`);
    chmodSync(join(bin, 'uv'), 0o755);
  }
  return { dir, bin };
}

function run(dir, bin, env) {
  return spawnSync('/bin/bash', [PACKAGE_SH], {
    cwd: dir,
    encoding: 'utf8',
    env: { PATH: bin, HOME: dir, ...env },
  });
}

test('action.yml declares the expected inputs and outputs and installs no tools', () => {
  const doc = YAML.parse(readFileSync(ACTION_YML, 'utf8'));
  assert.deepEqual(Object.keys(doc.inputs).sort(), ['checksums', 'out-dir', 'smoke-import', 'version']);
  assert.deepEqual(Object.keys(doc.outputs).sort(), ['version', 'wheel-name', 'wheel-sha256']);
  // uv and Python come from the caller's pinned build image, not from this action.
  for (const step of doc.runs.steps) {
    assert.equal(step.uses, undefined, `unexpected nested action: ${step.uses}`);
  }
});

test('a non-empty out-dir is rejected and its files are preserved', () => {
  const { dir, bin } = sandbox();
  try {
    mkdirSync(join(dir, 'dist'));
    writeFileSync(join(dir, 'dist/keep.txt'), 'precious');
    const result = run(dir, bin, { INPUT_OUT_DIR: 'dist' });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /not empty/);
    assert.equal(readFileSync(join(dir, 'dist/keep.txt'), 'utf8'), 'precious');
    assert.equal(existsSync(join(dir, 'uv.log')), false, 'uv must not run before the guard');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an out-dir that is a file is rejected and preserved', () => {
  const { dir, bin } = sandbox();
  try {
    writeFileSync(join(dir, 'dist'), 'a file');
    const result = run(dir, bin, { INPUT_OUT_DIR: 'dist' });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /not a directory/);
    assert.equal(readFileSync(join(dir, 'dist'), 'utf8'), 'a file');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an invalid checksums flag is rejected before anything runs', () => {
  const { dir, bin } = sandbox();
  try {
    const result = run(dir, bin, { INPUT_CHECKSUMS: 'invalid' });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /expected 'true' or 'false'/);
    assert.equal(existsSync(join(dir, 'uv.log')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a missing uv fails with a message naming the build image', () => {
  const { dir, bin } = sandbox({ withUv: false });
  try {
    const result = run(dir, bin, {});
    assert.equal(result.status, 2);
    assert.match(result.stderr, /uv is not on PATH.*build image/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
