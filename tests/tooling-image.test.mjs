// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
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
test('inside the tooling image, uv and a venv-capable Python are installed', { skip: !process.env.PYPI_ACTION_TWINE && 'not in the tooling image' }, () => {
  const uv = spawnSync('uv', ['--version'], { encoding: 'utf8' });
  assert.equal(uv.status, 0, uv.stderr);
  assert.match(uv.stdout, new RegExp(`^uv ${pinnedUv().replaceAll('.', '\\.')}[ \\n]`));
  const py = spawnSync('python3', ['-c', 'import ensurepip, venv'], { encoding: 'utf8' });
  assert.equal(py.status, 0, py.stderr);
});
