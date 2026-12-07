// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { command } from '../.github/actions/check-pypi-metadata/check.mjs';

const action = new URL('../.github/actions/check-pypi-metadata/', import.meta.url);
const constraints = readFileSync(new URL('uploader-constraints.txt', action), 'utf8');
const require = createRequire(new URL('../package.json', import.meta.url));
const manifest = readFileSync(new URL('action.yml', action), 'utf8');
const workflow = require('yaml').parse(manifest);
const oidcVariables = ['ACTIONS_ID_TOKEN_REQUEST_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_URL'];
const lockSha = '7245906fb61fa33a13554f9d5fb856fe61758086';
const wheel = 'example-1.2.3-py3-none-any.whl';
const source = 'example-1.2.3.tar.gz';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'check-pypi-metadata-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  const runner = join(root, 'runner');
  const packages = join(workspace, 'pypi-dist');
  mkdirSync(packages, { recursive: true });
  mkdirSync(runner);
  writeFileSync(join(packages, wheel), 'mock archive');
  writeFileSync(join(packages, source), 'mock archive');
  return { root, runner, packages, env: {
    GITHUB_WORKSPACE: workspace, RUNNER_TEMP: runner, METADATA_PACKAGES_DIR: 'pypi-dist',
  } };
}

test('passes only already-staged files to locked read-only Twine, not the SHA manifest', t => {
  const { env, packages, runner } = fixture(t);
  writeFileSync(join(packages, 'SHA256SUMS'), 'excluded');
  const args = command(env);
  assert.deepEqual(args.slice(0, 7),
    ['--no-config', 'tool', 'run', '--isolated', '--index-url', 'https://pypi.org/simple', '--constraints']);
  assert.equal(args[7], fileURLToPath(new URL('uploader-constraints.txt', action)));
  assert.deepEqual(args.slice(8), ['--from', 'twine', 'twine', 'check', '--strict',
    join(packages, wheel), join(packages, source)]);
  const other = join(runner, 'release-distributions');
  mkdirSync(other);
  writeFileSync(join(other, wheel), '');
  writeFileSync(join(other, source), '');
  assert.equal(command({ ...env, METADATA_PACKAGES_DIR: other }).at(-1), join(other, source));
  assert.match(constraints, /^packaging==26\.2$/m);
  assert.match(constraints, /^twine==7\.0\.0$/m);
  assert.match(constraints, new RegExp(lockSha));
});

test('fails closed on OIDC credentials, nonlocal directories, symlinks and unexpected assets', t => {
  const { env, packages, root } = fixture(t);
  for (const key of oidcVariables) {
    for (const value of ['', 'not-a-real-credential']) {
      assert.throws(() => command({ ...env, [key]: value }), /OIDC/);
    }
  }
  assert.throws(() => command({ ...env, METADATA_PACKAGES_DIR: root }), /inside the workspace/);
  symlinkSync(packages, join(env.GITHUB_WORKSPACE, 'alias'));
  assert.throws(() => command({ ...env, METADATA_PACKAGES_DIR: 'alias' }), /real staged directory/);
  writeFileSync(join(packages, 'signature.asc'), '');
  assert.throws(() => command(env), /only regular Python distributions/);
  rmSync(join(packages, 'signature.asc'));
  rmSync(join(packages, wheel));
  assert.throws(() => command(env), /at least one wheel/);
  symlinkSync(join(packages, source), join(packages, wheel));
  assert.throws(() => command(env), /only regular Python distributions/);
});

test('the first composite step refuses either OIDC variable before external setup', () => {
  const [first, setup] = workflow.runs.steps;
  assert.equal(Object.hasOwn(first, 'uses'), false);
  assert.equal(Object.hasOwn(first, 'if'), false);
  assert.equal(first.shell, 'bash');
  assert.match(setup.uses, /^actions\/setup-node@[a-f0-9]{40}$/);
  const run = env => spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', first.run],
    { env, encoding: 'utf8' });
  const clean = run({});
  assert.equal(clean.status, 0);
  assert.equal(clean.stdout + clean.stderr, '');
  for (const key of oidcVariables) {
    for (const value of ['', 'synthetic-never-log-this-value']) {
      const refused = run({ [key]: value });
      assert.equal(refused.status, 1);
      assert.equal(refused.stdout, '');
      assert.equal(refused.stderr,
        'Run metadata checks in preparation, not in a job with OIDC credentials.\n');
    }
  }
});

test('the action entrypoint propagates metadata refusal and uses no credentials or uploader', t => {
  const { env, root } = fixture(t);
  writeFileSync(join(root, 'uv'), '#!/bin/sh\necho "mock metadata refusal" >&2\nexit 17\n', { mode: 0o755 });
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('check.mjs', action))],
    { env: { ...env, PATH: root }, encoding: 'utf8' });
  assert.equal(result.status, 17);
  assert.match(result.stderr, /mock metadata refusal/);
  assert.match(manifest, /inputs\.packages-dir/);
  assert.match(manifest, /node "\$METADATA_ACTION_PATH\/check\.mjs"/);
  assert.doesNotMatch(manifest, /secrets|github\.token|checkout|pypa\/gh-action-pypi-publish/);
});

test('the constraints exactly reproduce the pinned PyPA runtime versions', {
  skip: process.env.LIVINGPROOF_NETWORK !== '1',
}, async () => {
  const response = await fetch(
    `https://raw.githubusercontent.com/pypa/gh-action-pypi-publish/${lockSha}/requirements/runtime.txt`,
    { redirect: 'error', signal: AbortSignal.timeout(25_000) },
  );
  assert.equal(response.status, 200);
  const upstream = await response.text();
  const digest = createHash('sha256').update(upstream).digest('hex');
  assert.match(constraints, new RegExp(digest));
  const pins = [...upstream.matchAll(/^([a-zA-Z][-a-zA-Z0-9_.]*==[^\s]+).*$/gm)].map(match => match[1]);
  assert.deepEqual(constraints.split('\n').filter(line => line && !line.startsWith('#')), pins);
});
