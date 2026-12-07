// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { prove } from '../.github/actions/split-pypi-proof/proof.mjs';

const REPO = 'Living-Proof-Labs/livingproof-example-robot';
const SHA = 'd'.repeat(40);
const HEAD = 'e'.repeat(40);
const TAG = 'v1.2.3';
const MAIN = 'refs/heads/main';
const [TEST, RELEASE, RELAY, RECEIVER] = ['test', 'release', 'dispatch-pypi', 'publish-pypi']
  .map(name => `.github/workflows/${name}.yml`);
const releasePath = '/actions/runs/200/attempts/3';
const testPath = '/actions/runs/100/attempts/2';
const relayPath = '/actions/runs/300/attempts/1';
const releaseMetadata = `/releases/tags/${TAG}`;
const jobs = '/jobs';
const [wheel, sdist] = ['livingproof_example_robot-1.2.3-py3-none-any.whl', 'livingproof_example_robot-1.2.3.tar.gz'];
const repo = { full_name: REPO, id: 78, fork: false, default_branch: 'main', private: false, visibility: 'public' };
const base = { GITHUB_REPOSITORY: REPO, GITHUB_REPOSITORY_ID: '78', GITHUB_REF: MAIN,
  GITHUB_REF_PROTECTED: 'true', GITHUB_SHA: HEAD, GH_TOKEN: 'fixture', PROOF_DIST: 'livingproof-example-robot' };
const relayEnv = { ...base, PROOF_MODE: 'discover', GITHUB_EVENT_NAME: 'workflow_run',
  GITHUB_WORKFLOW_REF: `${REPO}/${RELAY}@${MAIN}` };
const stageEnv = { ...base, PROOF_MODE: 'stage', GITHUB_EVENT_NAME: 'workflow_dispatch',
  GITHUB_WORKFLOW_REF: `${REPO}/${RECEIVER}@${MAIN}`, GITHUB_ACTOR: 'github-actions[bot]',
  PROOF_TAG: TAG, PROOF_SHA: SHA, PROOF_RELAY: '300' };
const stageEvent = { repository: repo, sender: { login: 'github-actions[bot]' }, ref: MAIN,
  inputs: { release_tag: TAG, source_sha: SHA, release_run_id: '300' } };
const start = '2026-12-02T00:00:00Z';
const end = '2026-12-02T00:10:00Z';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function fixture() {
  const run = (id, run_attempt, path, event, display_title = '') => ({
    id, run_attempt, path, event, display_title, head_sha: SHA, head_branch: 'main',
    head_repository: repo, status: 'completed', conclusion: 'success',
  });
  const job = (name, run_id, run_attempt) => ({ total_count: 1, jobs: [{
    name, run_id, run_attempt, head_sha: SHA, status: 'completed', conclusion: 'success',
    started_at: start, completed_at: end,
  }] });
  const assetBytes = {
    [wheel]: Buffer.from('fake wheel evidence bytes'),
    [sdist]: Buffer.from('fake sdist evidence bytes'),
  };
  assetBytes.SHA256SUMS = Buffer.from([wheel, sdist].map(n => `${digest(assetBytes[n])}  ${n}\n`).join(''));
  const asset = (name, bytes) => ({ name, size: bytes.length, digest: `sha256:${digest(bytes)}` });
  const routes = {
    '': repo,
    [releasePath]: run(200, 3, RELEASE, 'workflow_run', `PyPI release ${SHA} (Test 100:2)`),
    [testPath]: run(100, 2, TEST, 'push'),
    [relayPath]: run(300, 1, RELAY, 'workflow_run', `PyPI relay ${SHA} (Release 200:3)`),
    [releasePath + jobs]: job('assemble', 200, 3),
    [testPath + jobs]: job('Robot verification gate', 100, 2),
    [releaseMetadata]: { tag_name: TAG, published_at: '2026-12-02T00:05:00Z',
      immutable: true, draft: false, prerelease: false,
      assets: Object.entries(assetBytes).map(([name, bytes]) => asset(name, bytes)) },
  };
  const gitReplies = { 'rev-parse HEAD': HEAD, [`merge-base --is-ancestor ${SHA} ${HEAD}`]: '',
    [`ls-tree -r --name-only ${SHA} ${RELEASE} ${RELAY} ${RECEIVER}`]: [RELEASE, RELAY, RECEIVER].join('\n'),
    [`tag --points-at ${SHA}`]: TAG, [`rev-parse refs/tags/${TAG}^{commit}`]: SHA };
  const calls = [];
  const git = async (...args) => {
    const key = args.join(' ');
    assert.ok(Object.hasOwn(gitReplies, key), `unexpected git: ${key}`);
    return gitReplies[key];
  };
  const fetcher = async (url, options) => {
    const u = new URL(url);
    assert.equal(options.method, undefined); // always GET, never dispatch or upload
    if (u.origin === 'https://api.github.com') {
      assert.equal(options.headers.Authorization, 'Bearer fixture');
      assert.equal(options.redirect, 'error');
      const path = u.pathname.slice(`/repos/${REPO}`.length);
      assert.ok(Object.hasOwn(routes, path), `unexpected API request: ${path}`);
      if (path.endsWith(jobs)) assert.equal(u.searchParams.get('per_page'), '100');
      calls.push(path);
      return { status: 200, json: async () => routes[path] };
    }
    assert.equal(u.origin, 'https://github.com');
    assert.equal(options.headers, undefined);
    const base = `/${REPO}/releases/download/${TAG}/`;
    assert.ok(u.pathname.startsWith(base));
    const name = u.pathname.slice(base.length);
    assert.ok(Object.hasOwn(assetBytes, name));
    calls.push(name);
    return { status: 200, body: [assetBytes[name]] };
  };
  return { deps: { git, fetcher }, routes, assetBytes, asset, gitReplies, calls,
    discoverEvent: { repository: repo, action: 'completed', workflow_run: { ...routes[releasePath] } } };
}

test('discovers only the exact terminal release from the authenticated native Test attempt', async () => {
  const f = fixture();
  // A failed optional documentation job does not undo an already successful assembly.
  f.routes[releasePath].conclusion = f.discoverEvent.workflow_run.conclusion = 'failure';
  assert.deepEqual(await prove(relayEnv, f.discoverEvent, f.deps), { tag: TAG, sha: SHA });
  assert.deepEqual(f.calls, ['', releasePath, testPath, testPath + jobs, releasePath + jobs, releaseMetadata]);
});

test('stages only the original wheel and source files using the relay title from attempt 1', async () => {
  const f = fixture();
  const result = await prove(stageEnv, stageEvent, f.deps);
  assert.deepEqual(result, { tag: TAG, sha: SHA, files: new Map([
    [wheel, f.assetBytes[wheel]], [sdist, f.assetBytes[sdist]],
  ]) });
  assert.deepEqual(f.calls, ['', relayPath, releasePath, testPath, testPath + jobs, releasePath + jobs,
    releaseMetadata, wheel, sdist, 'SHA256SUMS']);
});

test('skips discovery without enrollment or a newly assembled release', async t => {
  await t.test('old source cannot be enrolled retroactively', async () => {
    const f = fixture();
    const key = Object.keys(f.gitReplies).find(key => key.startsWith('ls-tree'));
    f.gitReplies[key] = RELEASE;
    assert.deepEqual(await prove(relayEnv, f.discoverEvent, f.deps), {});
    assert.deepEqual(f.calls, ['']);
    await assert.rejects(prove(stageEnv, stageEvent, f.deps), /predates enrollment/);
  });
  await t.test('skipped assembly cannot publish', async () => {
    const f = fixture();
    f.routes[releasePath + jobs].jobs[0].conclusion = 'skipped';
    assert.deepEqual(await prove(relayEnv, f.discoverEvent, f.deps), {});
    assert.ok(!f.calls.includes(releaseMetadata));
    await assert.rejects(prove(stageEnv, stageEvent, f.deps), /immutable release/);
  });
});

for (const [name, change, error] of [
  ['wrong repository', f => { f.routes[releasePath].head_repository = { ...repo, id: 79 }; }, /exact same-repository/],
  ['wrong workflow', f => { f.routes[testPath].path = RELEASE; }, /exact same-repository/],
  ['wrong Test event', f => { f.routes[testPath].event = 'pull_request'; }, /exact same-repository/],
  ['crossed relay attempt', f => { f.routes[relayPath].run_attempt = 2; }, /exact same-repository/],
  ['crossed release attempt', f => { f.routes[releasePath].run_attempt = 4; }, /exact same-repository/],
  ['crossed Test attempt', f => { f.routes[testPath].run_attempt = 3; }, /exact same-repository/],
  ['wrong Test source', f => { f.routes[testPath].head_sha = HEAD; }, /exact same-repository/],
  ['failed Test', f => { f.routes[testPath].conclusion = 'failure'; }, /original native Test/],
  ['failed gate', f => { f.routes[testPath + jobs].jobs[0].conclusion = 'failure'; }, /Robot verification gate/],
  ['missing gate', f => { f.routes[testPath + jobs] = { total_count: 0, jobs: [] }; }, /unique completed/],
  ['partial list', f => { f.routes[testPath + jobs].total_count = 2; }, /complete exact-attempt/],
  ['crossed job attempt', f => { f.routes[releasePath + jobs].jobs[0].run_attempt++; }, /unique completed/],
  ['unbound release title', f => { f.routes[releasePath].display_title += '\n'; }, /title must seal/],
  ['mutable release', f => { f.routes[releaseMetadata].immutable = false; }, /immutable release/],
  ['publication outside assembly', f => { f.routes[releaseMetadata].published_at = end.replace('10:', '11:'); }, /immutable release/],
  ['tag points elsewhere', f => { f.gitReplies[`rev-parse refs/tags/${TAG}^{commit}`] = HEAD; }, /release tag/],
  ['wrong package name', f => { f.routes[releaseMetadata].assets[0].name = 'another_package.whl'; }, /Release assets must/],
  ['duplicate asset', f => { f.routes[releaseMetadata].assets[1] = f.routes[releaseMetadata].assets[0]; }, /Release assets must/],
  ['invalid digest', f => { f.routes[releaseMetadata].assets[0].digest = 'bad'; }, /SHA-256 digest/],
  ['tampered bytes of equal size', f => { f.assetBytes[wheel] = Buffer.alloc(f.assetBytes[wheel].length); }, /differs from its GitHub digest/],
  ['tampered checksums with valid metadata', f => {
    f.assetBytes.SHA256SUMS = Buffer.from('not a manifest');
    f.routes[releaseMetadata].assets[2] = f.asset('SHA256SUMS', f.assetBytes.SHA256SUMS);
  }, /SHA256SUMS must contain/],
]) {
  test(`refuses ${name}`, async () => {
    const f = fixture();
    change(f);
    await assert.rejects(prove(stageEnv, stageEvent, f.deps), error);
  });
}

test('blocks manual, unprotected and foreign jobs before GitHub access', async () => {
  for (const change of [
    { GITHUB_ACTOR: 'someone' }, { GITHUB_REF_PROTECTED: 'false' }, { GITHUB_REPOSITORY: 'Elsewhere/example' },
    { PROOF_SHA: `${SHA}\n` }, { PROOF_DIST: '../wrong' }, { PROOF_RELAY: '300/attempts/2' },
    { GITHUB_WORKFLOW_REF: relayEnv.GITHUB_WORKFLOW_REF },
  ]) {
    const f = fixture();
    await assert.rejects(prove({ ...stageEnv, ...change }, stageEvent, f.deps));
    assert.deepEqual(f.calls, []);
  }
  const f = fixture();
  await assert.rejects(prove({ ...relayEnv, PROOF_SHA: SHA }, f.discoverEvent, f.deps), /no caller-selected release/);
  assert.deepEqual(f.calls, []);
});

test('composite only invokes the protected read-only proof', async () => {
  const action = await readFile(new URL('../.github/actions/split-pypi-proof/action.yml', import.meta.url), 'utf8');
  assert.match(action, /GH_TOKEN: \$\{\{ github\.token \}\}/);
  assert.match(action, /run: node "\$PROOF_ACTION_PATH\/proof\.mjs"/);
  assert.doesNotMatch(action, /pypa\/|checkout@|permissions:/);
});
