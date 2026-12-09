// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import YAML from 'yaml';

const ROOT = resolve('.');
const ACTION_YML = join(ROOT, '.github/actions/package-python/action.yml');
const PACKAGE_SH = join(ROOT, '.github/actions/package-python/package.sh');

function makeFakeProject({ buildExit = 0 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pkg-action-'));
  const binDir = join(dir, 'bin');
  const venvBin = join(dir, '.venv/bin');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(venvBin, { recursive: true });

  // Fake uv records whether SETUPTOOLS_SCM_PRETEND_VERSION was unset.
  const uv = join(binDir, 'uv');
  writeFileSync(
    uv,
    `#!/usr/bin/env bash
set -euo pipefail
echo "uv:$* pretend=\${SETUPTOOLS_SCM_PRETEND_VERSION:-<unset>}" >> "${dir}/calls.log"
`,
  );
  chmodSync(uv, 0o755);

  // Fake .venv/bin/python simulates `python -m build --outdir <dir> --no-isolation`.
  const py = join(venvBin, 'python');
  writeFileSync(
    py,
    `#!/usr/bin/env bash
set -euo pipefail
if [ "${buildExit}" -ne 0 ]; then
  exit "${buildExit}"
fi
out_dir=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --outdir) out_dir="$2"; shift 2 ;;
    *) shift ;;
  esac
done
ver="\${SETUPTOOLS_SCM_PRETEND_VERSION:-1.0.0}"
echo "build:ver=$ver out=$out_dir" >> "${dir}/calls.log"
mkdir -p "$out_dir"
printf 'wheel-%s' "$ver" > "$out_dir/livingproof_example-\${ver}-py3-none-any.whl"
printf 'sdist-%s' "$ver" > "$out_dir/livingproof_example-\${ver}.tar.gz"
`,
  );
  chmodSync(py, 0o755);
  return { dir, binDir };
}

test('package-python action.yml declares expected inputs, outputs, and setup-uv pin', () => {
  const doc = YAML.parse(readFileSync(ACTION_YML, 'utf8'));
  assert.deepEqual(Object.keys(doc.inputs).sort(), ['checksums', 'out-dir', 'version']);
  assert.deepEqual(Object.keys(doc.outputs).sort(), ['version', 'wheel-name', 'wheel-sha256']);
  assert.match(doc.runs.steps[0].uses, /^astral-sh\/setup-uv@[0-9a-f]{40}$/);
});

test('package.sh unsets pretend version during uv sync, builds with 42-digit dev version, and verifies SHA256SUMS', () => {
  const { dir, binDir } = makeFakeProject();
  const outFile = join(dir, 'github_output');
  try {
    const devVer = '11.2.1.dev340000000004804919181900000000000000000001';
    execFileSync('bash', [PACKAGE_SH], {
      cwd: dir,
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        INPUT_VERSION: devVer,
        INPUT_OUT_DIR: 'dist',
        INPUT_CHECKSUMS: 'true',
        SETUPTOOLS_SCM_PRETEND_VERSION: 'stale-env-value',
        GITHUB_OUTPUT: outFile,
      },
    });
    const log = readFileSync(join(dir, 'calls.log'), 'utf8');
    assert.match(log, /uv:sync --locked --no-python-downloads pretend=<unset>/);
    assert.match(log, new RegExp(`build:ver=${devVer} out=dist`));

    const sums = readFileSync(join(dir, 'dist/SHA256SUMS'), 'utf8');
    assert.match(sums, new RegExp(`livingproof_example-${devVer}-py3-none-any\\.whl`));
    assert.match(sums, new RegExp(`livingproof_example-${devVer}\\.tar\\.gz`));

    const outputs = readFileSync(outFile, 'utf8');
    assert.match(outputs, new RegExp(`version=${devVer}`));
    assert.match(outputs, new RegExp(`wheel-name=livingproof_example-${devVer}-py3-none-any\\.whl`));
    assert.match(outputs, /wheel-sha256=[0-9a-f]{64}/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('package.sh skips SHA256SUMS when checksums=false and rejects invalid checksums flag', () => {
  const { dir, binDir } = makeFakeProject();
  const outFile = join(dir, 'github_output');
  try {
    execFileSync('bash', [PACKAGE_SH], {
      cwd: dir,
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        INPUT_VERSION: '',
        INPUT_OUT_DIR: 'out',
        INPUT_CHECKSUMS: 'false',
        GITHUB_OUTPUT: outFile,
      },
    });
    assert.throws(() => readFileSync(join(dir, 'out/SHA256SUMS'), 'utf8'));
    const outputs = readFileSync(outFile, 'utf8');
    assert.match(outputs, /version=1\.0\.0/);
    assert.match(outputs, /wheel-sha256=[0-9a-f]{64}/);

    assert.throws(() =>
      execFileSync('bash', [PACKAGE_SH], {
        cwd: dir,
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, INPUT_CHECKSUMS: 'invalid' },
      }),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
