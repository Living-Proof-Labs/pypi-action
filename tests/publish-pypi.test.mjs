// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, symlinkSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { verify } from '../.github/actions/publish-pypi/verify.mjs';

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}
const env = { GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main', GITHUB_REF_PROTECTED: 'true' };
function fixture(fn) {
  const workspace = mkdtempSync(join(tmpdir(), 'pypi-verified-'));
  const dir = join(workspace, 'pypi-dist');
  mkdirSync(dir);
  try {
    const names = ['sample-1.0.0-py3-none-any.whl', 'sample-1.0.0.tar.gz'];
    for (const name of names) writeFileSync(join(dir, name), name);
    const sums = names.map(name => `${sha256File(join(dir, name))}  ${name}`).join('\n');
    fn(dir, sums, names, workspace);
  } finally { rmSync(workspace, { recursive: true, force: true }); }
}
test('actual action entry verifies transferred bytes without changing them', () => fixture((dir, sums, names, workspace) => {
  const result = spawnSync(process.execPath, ['.github/actions/publish-pypi/verify.mjs'], {
    env: { ...process.env, ...env, GITHUB_WORKSPACE: workspace, PYPI_CHECKSUMS: sums }, encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  for (const name of names) assert.equal(readFileSync(join(dir, name), 'utf8'), name);
  verify(sums, { ...env, GITHUB_WORKSPACE: workspace, GITHUB_EVENT_NAME: 'push' });
}));
for (const change of [{ GITHUB_EVENT_NAME: 'pull_request' }, { GITHUB_EVENT_NAME: 'pull_request_target' },
  { GITHUB_EVENT_NAME: 'workflow_run' }, { GITHUB_REF: 'refs/tags/v1.0.0' },
  { GITHUB_REF: 'refs/heads/topic' }, { GITHUB_REF_PROTECTED: 'false' }]) {
  test(`rejects unsafe context ${JSON.stringify(change)}`, () => fixture((dir, sums, names, workspace) => {
    assert.throws(() => verify(sums, { ...env, GITHUB_WORKSPACE: workspace, ...change }), /protected main/);
  }));
}
for (const kind of ['tamper', 'extra', 'missing', 'symlink', 'duplicate', 'path', 'no-source']) {
  test(`rejects ${kind}`, () => fixture((dir, sums, names, workspace) => {
    if (kind === 'tamper') writeFileSync(join(dir, names[0]), 'changed');
    if (kind === 'extra') writeFileSync(join(dir, 'extra.whl'), 'extra');
    if (kind === 'missing' || kind === 'symlink') rmSync(join(dir, names[0]));
    if (kind === 'symlink') symlinkSync(names[1], join(dir, names[0]));
    if (kind === 'duplicate') sums += `\n${sums.split('\n')[0]}`;
    if (kind === 'path') sums = sums.replace('  sample-', '  ../sample-');
    if (kind === 'no-source') sums = sums.split('\n')[0];
    assert.throws(() => verify(sums, { ...env, GITHUB_WORKSPACE: workspace }));
  }));
}
test('guard action validates bytes through the real step without launching a nested publisher', async () => {
  const { parse } = await import('../node_modules/yaml/dist/index.js');
  const actionPath = resolve('.github/actions/verify-pypi');
  const action = parse(readFileSync(join(actionPath, 'action.yml'), 'utf8'));
  assert.deepEqual(Object.keys(action.inputs), ['checksums']);
  assert.equal(action.inputs.checksums.required, true);
  assert.equal(action.runs.using, 'composite');
  assert.equal(action.runs.steps.length, 2);
  const [runtime, guard] = action.runs.steps;
  assert.match(runtime.uses, /^actions\/setup-node@[0-9a-f]{40}$/);
  assert.equal(guard.shell, 'bash');
  assert.equal(guard['continue-on-error'], undefined);
  assert.equal(guard.if, undefined);
  assert.deepEqual(guard.env, {
    PYPI_ACTION_PATH: '${{ github.action_path }}',
    PYPI_CHECKSUMS: '${{ inputs.checksums }}',
  });
  assert.equal(guard.run, 'node "$PYPI_ACTION_PATH/../publish-pypi/verify.mjs"');
  fixture((dir, sums, names, workspace) => {
    const run = (change = {}) => spawnSync('bash', ['-eo', 'pipefail', '-c', guard.run], {
      cwd: workspace,
      env: {
        PATH: process.env.PATH, ...env, GITHUB_WORKSPACE: workspace,
        PYPI_ACTION_PATH: actionPath, PYPI_CHECKSUMS: sums, ...change,
      },
      encoding: 'utf8',
    });
    const clean = run();
    assert.equal(clean.status, 0, clean.stderr);
    for (const name of names) assert.equal(readFileSync(join(dir, name), 'utf8'), name);
    const unprotected = run({ GITHUB_REF_PROTECTED: 'false' });
    assert.equal(unprotected.status, 1, unprotected.stderr);
    assert.match(unprotected.stderr, /protected main/);
    writeFileSync(join(dir, names[0]), 'same filename, changed bytes');
    const tampered = run();
    assert.equal(tampered.status, 1, tampered.stderr);
    assert.match(tampered.stderr, /not the verified regular file/);
  });
});

test('onboarding keeps verification read-only and OIDC job repository-local', async () => {
  const { parse } = await import('../node_modules/yaml/dist/index.js');
  const docs = readFileSync('README.md', 'utf8');
  const example = parse(docs.split('```yaml\n')[1].split('```')[0]).jobs['publish-pypi'];
  assert.equal(example.needs, 'verify-release');
  assert.match(example.if, /github\.ref == 'refs\/heads\/main'/);
  assert.match(example.if, /github\.ref_protected/);
  assert.match(example.if, /needs\.verify-release\.result == 'success'/);
  assert.equal(example.environment, 'pypi');
  assert.deepEqual(example.permissions, { 'id-token': 'write' });
  assert.equal(example.steps.length, 3);
  assert.match(example.steps[0].uses, /^actions\/download-artifact@[0-9a-f]{40}$/);
  assert.deepEqual(Object.keys(example.steps[0].with).sort(), ['name', 'path']);
  assert.equal(example.steps[0].with.path, 'pypi-dist/');
  assert.match(example.steps[1].uses, /^Living-Proof-Labs\/pypi-action\/\.github\/actions\/verify-pypi@/);
  assert.deepEqual(Object.keys(example.steps[1].with), ['checksums']);
  assert.deepEqual(example.steps[2], {
    uses: 'pypa/gh-action-pypi-publish@7245906fb61fa33a13554f9d5fb856fe61758086',
    with: { 'packages-dir': 'pypi-dist/' },
  });
  assert.match(docs, /Name the caller workflow `publish-pypi.yml`/);
  assert.equal(example.steps[1].with.checksums, '${{ needs.verify-release.outputs.checksums }}');
  assert(!example.steps.some(step => step.run || step.uses.includes('checkout')));
});

test('refuses symlinked workspace, distribution directory and absent workspace', () => fixture((dir, sums, names, workspace) => {
  assert.throws(() => verify(sums, env), /workspace root/);
  assert.throws(() => verify(sums, { ...env, GITHUB_WORKSPACE: '.' }), /workspace root/);
  const alias = join(workspace, 'alias');
  symlinkSync(workspace, alias);
  assert.throws(() => verify(sums, { ...env, GITHUB_WORKSPACE: alias }), /workspace root/);
  rmSync(dir, { recursive: true });
  symlinkSync(workspace, dir);
  assert.throws(() => verify(sums, { ...env, GITHUB_WORKSPACE: workspace }), /real directory/);
}));

test('actual entry ignores arbitrary directory override and requires workspace pypi-dist', () => fixture((dir, sums, names, workspace) => {
  const result = spawnSync(process.execPath, ['.github/actions/publish-pypi/verify.mjs'], {
    env: { ...process.env, ...env, GITHUB_WORKSPACE: workspace,
      PYPI_PACKAGES_DIRECTORY: '/nonexistent/override', PYPI_CHECKSUMS: sums }, encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  rmSync(join(dir, names[0]));
  const refused = spawnSync(process.execPath, ['.github/actions/publish-pypi/verify.mjs'], {
    env: { ...process.env, ...env, GITHUB_WORKSPACE: workspace,
      PYPI_PACKAGES_DIRECTORY: '/nonexistent/override', PYPI_CHECKSUMS: sums }, encoding: 'utf8',
  });
  assert.notEqual(refused.status, 0);
}));
