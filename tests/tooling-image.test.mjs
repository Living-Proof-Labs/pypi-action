// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UV_COPY = /^COPY --from=ghcr\.io\/astral-sh\/uv:(\d+\.\d+\.\d+)@sha256:[0-9a-f]{64} \/uv \/uvx \/usr\/local\/bin\/$/m;

function pinnedUv() {
  const match = UV_COPY.exec(readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8'));
  assert.ok(match, 'Dockerfile must copy uv and uvx from a version- and digest-pinned ghcr.io/astral-sh/uv image');
  return match[1];
}

test('the tooling image pins uv by version and digest', () => {
  pinnedUv();
});

// PYPI_ACTION_TWINE is set only inside the tooling image (see Dockerfile).
const IN_IMAGE = { skip: !process.env.PYPI_ACTION_TWINE && 'not in the tooling image' };

test('inside the tooling image, uv matches the pinned version', IN_IMAGE, () => {
  const uv = spawnSync('uv', ['--version'], { encoding: 'utf8' });
  assert.equal(uv.status, 0, uv.stderr);
  assert.match(uv.stdout, new RegExp(`^uv ${pinnedUv().replaceAll('.', '\\.')}[ \\n]`));
});

test('inside the tooling image, python3 creates a working venv with pip', IN_IMAGE, () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tooling-venv-'));
  try {
    const venv = path.join(dir, 'venv');
    const created = spawnSync('python3', ['-m', 'venv', venv], { encoding: 'utf8' });
    assert.equal(created.status, 0, created.stderr);
    const python = path.join(venv, 'bin/python');
    const prefix = spawnSync(python, ['-c', 'import sys; print(sys.prefix != sys.base_prefix)'], { encoding: 'utf8' });
    assert.equal(prefix.status, 0, prefix.stderr);
    assert.equal(prefix.stdout.trim(), 'True');
    const pip = spawnSync(python, ['-m', 'pip', '--version'], { encoding: 'utf8' });
    assert.equal(pip.status, 0, pip.stderr);
    assert.ok(pip.stdout.includes(venv), `pip must run from the venv: ${pip.stdout}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
