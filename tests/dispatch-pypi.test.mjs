// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { dispatch } from '../.github/actions/dispatch-pypi/dispatch.mjs';

const repo = 'Living-Proof-Labs/example-package';
const repoId = 1234;
const tag = 'v1.2.3';
const sha = 'a'.repeat(40);
const head = 'b'.repeat(40);
const annotation = 'c'.repeat(40);
const since = '2026-12-02T01:02:03Z';
const origin = 'https://api.github.com';
const prefix = `/repos/${repo}`;
const workflow = '/actions/workflows/publish-pypi.yml';
const releasePath = `/releases/tags/${tag}`;
const refPath = `/git/ref/tags/${tag}`;
const dispatchPath = `${workflow}/dispatches`;
const listPath = `${workflow}/runs`;
const env = {
  GITHUB_REPOSITORY: repo, GITHUB_REPOSITORY_ID: String(repoId),
  GITHUB_REF: 'refs/heads/main', GITHUB_REF_PROTECTED: 'true', GITHUB_SHA: sha,
  GITHUB_WORKFLOW_REF: `${repo}/.github/workflows/release.yml@refs/heads/main`,
  GITHUB_EVENT_NAME: 'push', GITHUB_RUN_ID: '500',
  DISPATCH_TAG: tag, DISPATCH_SOURCE_SHA: sha, GH_TOKEN: 'test-token',
};
const repository = {
  id: repoId, full_name: repo, fork: false, default_branch: 'main', visibility: 'public', private: false,
};
const push = { ref: env.GITHUB_REF, after: sha, forced: false, deleted: false, repository };
const verifiedEvent = {
  action: 'completed', repository,
  workflow_run: {
    path: '.github/workflows/verify.yml', event: 'push', conclusion: 'success',
    head_branch: 'main', head_sha: sha, head_repository: repository,
  },
};
const release = { tag_name: tag, immutable: true, draft: false, prerelease: false, published_at: since };
const tagRef = { ref: `refs/tags/${tag}`, object: { type: 'commit', sha } };
const run = {
  id: 501, event: 'workflow_dispatch', display_title: `PyPI ${tag} @ ${sha}`,
  head_branch: 'main', head_repository: repository, actor: { login: 'github-actions[bot]' },
};
const runUrl = `https://github.com/${repo}/actions/runs/501`;

const verifyEnv = {
  ...env, DISPATCH_SOURCE_EVENT: 'verify-attempt', GITHUB_EVENT_NAME: 'workflow_run',
  GITHUB_WORKFLOW_REF: `${repo}/.github/workflows/docs.yml@refs/heads/main`,
  GITHUB_RUN_ATTEMPT: '3',
};
const verifyRun = { ...verifiedEvent.workflow_run, id: 401, run_attempt: 2, status: 'completed' };
const verifyEvent = { ...verifiedEvent, workflow_run: verifyRun };
const verifyPath = '/actions/runs/401/attempts/2';

const splitEnv = {
  ...env, DISPATCH_SOURCE_EVENT: 'split-release', GITHUB_EVENT_NAME: 'workflow_run',
  GITHUB_WORKFLOW_REF: `${repo}/.github/workflows/dispatch-pypi.yml@refs/heads/main`,
};
const splitEvent = {
  action: 'completed', repository,
  workflow_run: {
    ...verifiedEvent.workflow_run, id: 412, run_attempt: 2,
    path: '.github/workflows/release.yml', event: 'workflow_run', status: 'completed',
    conclusion: 'failure', // Optional docs failed after assembly.
  },
};
const attemptPath = '/actions/runs/412/attempts/2';
const jobsPath = `${attemptPath}/jobs`;
const assembly = {
  name: 'assemble', run_id: 412, run_attempt: 2, head_sha: sha, status: 'completed', conclusion: 'success',
  started_at: '2026-12-02T01:00:00Z', completed_at: '2026-12-02T01:05:00Z',
};
const splitRoutes = {
  [attemptPath]: splitEvent.workflow_run,
  [jobsPath]: { total_count: 2, jobs: [assembly, { name: 'docs', conclusion: 'failure' }] },
};

function mock(overrides = {}) {
  const calls = [];
  const routes = {
    '': repository,
    [releasePath]: release,
    [refPath]: tagRef,
    [listPath]: { workflow_runs: [] },
    [dispatchPath]: { workflow_run_id: 501, html_url: 'https://untrusted.invalid' },
    ...overrides,
  };
  const fetch = async (url, options) => {
    const parsed = new URL(url);
    assert.equal(parsed.origin, origin);
    assert.ok(parsed.pathname === prefix || parsed.pathname.startsWith(`${prefix}/`));
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, 'Bearer test-token');
    assert.equal(options.headers['X-GitHub-Api-Version'], '2026-03-10');
    const path = parsed.pathname.slice(prefix.length);
    calls.push({ path, method: options.method, body: options.body && JSON.parse(options.body), query: parsed.searchParams });
    assert.ok(Object.hasOwn(routes, path), `unexpected request: ${path}`);
    const value = routes[path];
    if (typeof value === 'function') return value(parsed.searchParams, options);
    return { status: 200, json: async () => value };
  };
  return { calls, fetch };
}

test('one exact same-repository dispatch on protected main, returns immediately with its run URL', async () => {
  const { calls, fetch } = mock();
  assert.deepEqual(await dispatch(env, push, fetch), { existing: false, runUrl });
  assert.deepEqual(calls.map(({ path, method }) => [method, path]), [
    ['GET', ''], ['GET', releasePath], ['GET', refPath], ['GET', listPath], ['POST', dispatchPath],
  ]);
  assert.deepEqual(calls[4].body,
    { ref: 'main', inputs: { release_tag: tag, source_sha: sha, release_run_id: '500' } });
  assert.equal(calls[3].query.get('created'), `>=${since}`);
});

test('accepts a narrowly authenticated verify run at an ancestor of the current protected head', async () => {
  const comparePath = `/compare/${sha}...${head}`;
  const annotationPath = `/git/tags/${annotation}`;
  const { calls, fetch } = mock({
    [comparePath]: { status: 'ahead', merge_base_commit: { sha } },
    [refPath]: { ...tagRef, object: { type: 'tag', sha: annotation } },
    [annotationPath]: { sha: annotation, object: { type: 'commit', sha } },
  });
  assert.deepEqual(await dispatch({ ...env, GITHUB_EVENT_NAME: 'workflow_run', GITHUB_SHA: head },
    verifiedEvent, fetch), { existing: false, runUrl });
  assert.deepEqual(calls.map(({ path }) => path), ['', comparePath, releasePath, refPath, annotationPath, listPath, dispatchPath]);
});

test('refuses inexact events, fork context, injection, unprotected branches, and untrusted verify runs before network access', async t => {
  const failures = [
    ['unprotected', { GITHUB_REF_PROTECTED: 'false' }],
    ['other branch', { GITHUB_REF: 'refs/heads/topic' }],
    ['wrong workflow ref', { GITHUB_WORKFLOW_REF: `${repo}/.github/workflows/release.yml@refs/heads/topic` }],
    ['PR', { GITHUB_EVENT_NAME: 'pull_request' }],
    ['PR target', { GITHUB_EVENT_NAME: 'pull_request_target' }],
    ['manual sender invocation', { GITHUB_EVENT_NAME: 'workflow_dispatch' }],
    ['other tag', { DISPATCH_TAG: 'v1.2.3-rc.1' }],
    ['tag injection', { DISPATCH_TAG: 'v1.2.3/../pwn' }],
    ['SHA injection', { DISPATCH_SOURCE_SHA: `${sha}\n` }],
    ['different push source', { DISPATCH_SOURCE_SHA: head }],
    ['alternate repository', { GITHUB_REPOSITORY: 'other/example-package' }],
    ['repository ID mismatch', { GITHUB_REPOSITORY_ID: '9999' }],
    ['fork', {}, { ...push, repository: { ...repository, fork: true } }],
    ['forced push', {}, { ...push, forced: true }],
    ...[
      ['private event', { private: true, visibility: 'private' }],
      ['internal event', { visibility: 'internal' }],
      ['inconsistent event', { private: true }],
      ['missing event visibility', { visibility: undefined }],
      ['missing event private flag', { private: undefined }],
    ].map(([name, fields]) => [name, {}, { ...push, repository: { ...repository, ...fields } }]),
    ['inconsistent workflow_run event', { GITHUB_EVENT_NAME: 'workflow_run' },
      { ...verifiedEvent, repository: { ...repository, visibility: 'internal' } }],
    ['non-default main', {}, { ...push, repository: { ...repository, default_branch: 'topic' } }],
    ...[
      ['verify caller path', { path: '.github/workflows/other.yml' }],
      ['verify not completed', { conclusion: null }],
      ['verify failure', { conclusion: 'failure' }],
      ['verify non-main', { head_branch: 'topic' }],
      ['verify wrong SHA', { head_sha: head }],
      ['verify non-push', { event: 'pull_request' }],
      ['verify alternate repo', { head_repository: { ...repository, id: 321 } }],
    ].map(([name, extra]) => [name, { GITHUB_EVENT_NAME: 'workflow_run' },
      { ...verifiedEvent, workflow_run: { ...verifiedEvent.workflow_run, ...extra } }]),
  ];
  for (const [name, vars, event = push] of failures) {
    await t.test(name, async () => {
      const { calls, fetch } = mock();
      await assert.rejects(dispatch({ ...env, ...vars }, event, fetch));
      assert.equal(calls.length, 0);
    });
  }
});

test('only explicit split-release mode queues an exact successful assembly despite optional docs failure', async () => {
  const { calls, fetch } = mock(splitRoutes);
  await assert.rejects(dispatch({ ...splitEnv, DISPATCH_SOURCE_EVENT: 'standard' }, splitEvent, fetch),
    /successful verify.yml/);
  assert.equal(calls.length, 0);
  assert.deepEqual(await dispatch(splitEnv, splitEvent, fetch), { existing: false, runUrl });
  assert.deepEqual(calls.map(({ path, method }) => [method, path]), [
    ['GET', ''], ['GET', releasePath], ['GET', refPath], ['GET', attemptPath], ['GET', jobsPath],
    ['GET', listPath], ['POST', dispatchPath],
  ]);
  assert.equal(calls[4].query.get('per_page'), '100');
  assert.deepEqual(calls[6].body,
    { ref: 'main', inputs: { release_tag: tag, source_sha: sha, release_run_id: '500' } });
});

test('refuses inexact split context before any GitHub API request', async t => {
  const badRun = fields => ({ ...splitEvent, workflow_run: { ...splitEvent.workflow_run, ...fields } });
  for (const [name, event = splitEvent, overrides = {}] of [
    ['unknown opt-in', splitEvent, { DISPATCH_SOURCE_EVENT: 'other' }],
    ['ordinary push cannot opt in', push, { GITHUB_EVENT_NAME: 'push' }],
    ['Verify cannot opt in', verifiedEvent],
    ['nonterminal callback', { ...splitEvent, action: 'requested' }],
    ['noncanonical caller', splitEvent, { GITHUB_WORKFLOW_REF: env.GITHUB_WORKFLOW_REF }],
    ['unprotected ref', splitEvent, { GITHUB_REF_PROTECTED: 'false' }],
    ['bad run id', badRun({ id: '412/../999' })],
    ['bad attempt', badRun({ run_attempt: 0 })],
    ['not completed', badRun({ status: 'in_progress' })],
    ['cancelled', badRun({ conclusion: 'cancelled' })],
    ['manual release trigger', badRun({ event: 'workflow_dispatch' })],
    ['different SHA', badRun({ head_sha: head })],
    ['different repository', badRun({ head_repository: { ...repository, id: 91 } })],
  ]) {
    await t.test(name, async () => {
      const { calls, fetch } = mock(splitRoutes);
      await assert.rejects(dispatch({ ...splitEnv, ...overrides }, event, fetch));
      assert.equal(calls.length, 0);
    });
  }
});

test('never posts when the exact same split attempt, unique assembly, or publication time cannot be proven', async t => {
  for (const [name, route] of [
    ['later rerun', { [attemptPath]: { ...splitEvent.workflow_run, run_attempt: 3 } }],
    ['different run', { [attemptPath]: { ...splitEvent.workflow_run, id: 99 } }],
    ['different conclusion', { [attemptPath]: { ...splitEvent.workflow_run, conclusion: 'success' } }],
    ['different source', { [attemptPath]: { ...splitEvent.workflow_run, head_sha: head } }],
    ['truncated job listing', { [jobsPath]: { total_count: 101, jobs: [assembly] } }],
    ['duplicate assembly', { [jobsPath]: { total_count: 2, jobs: [assembly, assembly] } }],
    ['missing assembly', { [jobsPath]: { total_count: 0, jobs: [] } }],
    ...[
      ['failed assembly', { conclusion: 'failure' }],
      ['skipped assembly', { conclusion: 'skipped' }],
      ['different job run', { run_id: 99 }],
      ['different job attempt', { run_attempt: 3 }],
      ['different job SHA', { head_sha: head }],
      ['release posted before assembly', { started_at: '2026-12-02T01:03:00Z' }],
      ['release posted after assembly', { completed_at: '2026-12-02T01:01:00Z' }],
    ].map(([label, fields]) => [label, { [jobsPath]: { total_count: 1, jobs: [{ ...assembly, ...fields }] } }]),
  ]) {
    await t.test(name, async () => {
      const { calls, fetch } = mock({ ...splitRoutes, ...route });
      await assert.rejects(dispatch(splitEnv, splitEvent, fetch), /split release/);
      assert.ok(calls.every(({ method }) => method === 'GET'));
    });
  }
});

test('requires fresh public visibility on the same repository before any release lookup', async t => {
  for (const [name, fields] of [
    ['privacy changed after the event', { visibility: 'private', private: true }],
    ['internal live repository', { visibility: 'internal', private: true }],
    ['private flag disagrees', { private: true }],
    ['visibility disagrees', { visibility: 'private' }],
    ['no visibility', { visibility: undefined }],
    ['no private flag', { private: undefined }],
    ['different repository ID', { id: repoId + 1 }],
    ['different repository name', { full_name: `${repo}-different` }],
  ]) {
    await t.test(name, async () => {
      const { calls, fetch } = mock({ '': { ...repository, ...fields } });
      await assert.rejects(dispatch(env, push, fetch), /still public/);
      assert.deepEqual(calls.map(({ path, method }) => [path, method]), [['', 'GET']]);
    });
  }
});

test('allows workflow_run’s optional visibility to be omitted only with live public confirmation', async () => {
  const { visibility, ...webhookRepository } = repository;
  const context = { ...env, GITHUB_EVENT_NAME: 'workflow_run' };
  const event = { ...verifiedEvent, repository: webhookRepository };
  assert.deepEqual(await dispatch(context, event, mock().fetch), { existing: false, runUrl });
  await assert.rejects(dispatch(context, event,
    mock({ '': webhookRepository }).fetch), /still public/);
});

test('never dispatches a draft, prerelease, mutable release, wrong source, or non-ancestor', async t => {
  for (const [name, overrides, vars = {}, event = push] of [
    ['draft', { [releasePath]: { ...release, draft: true } }],
    ['prerelease', { [releasePath]: { ...release, prerelease: true } }],
    ['mutable', { [releasePath]: { ...release, immutable: false } }],
    ['wrong tag', { [releasePath]: { ...release, tag_name: 'v1.2.4' } }],
    ['wrong source', { [refPath]: { ...tagRef, object: { type: 'commit', sha: head } } }],
    ['diverged source', { [`/compare/${sha}...${head}`]: { status: 'diverged', merge_base_commit: { sha } } },
      { GITHUB_EVENT_NAME: 'workflow_run', GITHUB_SHA: head }, verifiedEvent],
  ]) {
    await t.test(name, async () => {
      const { calls, fetch } = mock(overrides);
      await assert.rejects(dispatch({ ...env, ...vars }, event, fetch));
      assert.ok(calls.every(({ method }) => method === 'GET'));
    });
  }
});

test('reruns query all bounded pages and skip a matching queued or failed PyPI run', async () => {
  const { calls, fetch } = mock({
    [listPath]: async query => ({ status: 200, json: async () => ({
      workflow_runs: query.get('page') === '1'
        ? Array.from({ length: 100 }, () => ({ ...run, actor: { login: 'someone-else' } }))
        : [{ ...run, conclusion: 'failure' }],
    }) }),
  });
  assert.deepEqual(await dispatch({ ...env, GITHUB_RUN_ATTEMPT: '2' }, push, fetch), { existing: true, runUrl });
  assert.equal(calls.filter(({ path }) => path === listPath).length, 2);
  assert.ok(calls.every(({ method }) => method === 'GET'));
});

test('fails closed with an incomplete duplicate search and never retries an ambiguous or failed POST', async t => {
  await t.test('search result cap', async () => {
    const { calls, fetch } = mock({
      [listPath]: { workflow_runs: Array.from({ length: 100 }, () => ({ display_title: 'unrelated' })) },
    });
    await assert.rejects(dispatch(env, push, fetch), /search exceeded/);
    assert.equal(calls.filter(({ path }) => path === listPath).length, 10);
    assert.ok(calls.every(({ method }) => method === 'GET'));
  });
  for (const [name, reply] of [
    ['transport error', () => { throw new Error('secret-bearing cause'); }],
    ['API refused', () => ({ status: 422 })],
    ['server error', () => ({ status: 502 })],
    ['ambiguous receipt', { workflow_run_id: 'anything-else' }],
  ]) {
    await t.test(name, async () => {
      const { calls, fetch } = mock({ [dispatchPath]: reply });
      await assert.rejects(dispatch(env, push, fetch), /[Ii]nspect/);
      assert.equal(calls.filter(({ method }) => method === 'POST').length, 1);
    });
  }
});

function recordedSleep() {
  const delays = [];
  return { delays, sleep: async ms => { delays.push(ms); } };
}

test('retries a transient 5xx on an idempotent GET with backoff, then dispatches once', async () => {
  let attempts = 0;
  const { delays, sleep } = recordedSleep();
  const { calls, fetch } = mock({
    [releasePath]: () => (++attempts < 3 ? { status: 502 } : { status: 200, json: async () => release }),
  });
  assert.deepEqual(await dispatch(env, push, fetch, { sleep }), { existing: false, runUrl });
  assert.equal(calls.filter(({ path }) => path === releasePath).length, 3);
  assert.deepEqual(delays, [1000, 2000]);
  assert.equal(calls.filter(({ method }) => method === 'POST').length, 1);
});

test('gives up after bounded retries of a persistent 5xx GET and never dispatches', async () => {
  const { delays, sleep } = recordedSleep();
  const { calls, fetch } = mock({ [refPath]: () => ({ status: 503 }) });
  await assert.rejects(dispatch(env, push, fetch, { sleep }), /HTTP 503\. Inspect PyPI runs/);
  assert.equal(calls.filter(({ path }) => path === refPath).length, 4);
  assert.deepEqual(delays, [1000, 2000, 4000]);
  assert.ok(calls.every(({ method }) => method === 'GET'));
});

test('does not retry a 4xx GET', async () => {
  const { delays, sleep } = recordedSleep();
  const { calls, fetch } = mock({ [releasePath]: () => ({ status: 404 }) });
  await assert.rejects(dispatch(env, push, fetch, { sleep }), /HTTP 404\. Inspect PyPI runs/);
  assert.equal(calls.filter(({ path }) => path === releasePath).length, 1);
  assert.deepEqual(delays, []);
});

test('a retried runs-list GET still finds an existing PyPI run and never posts', async () => {
  let attempts = 0;
  const { delays, sleep } = recordedSleep();
  const { calls, fetch } = mock({
    [listPath]: () => (++attempts === 1
      ? { status: 502 }
      : { status: 200, json: async () => ({ workflow_runs: [run] }) }),
  });
  assert.deepEqual(await dispatch(env, push, fetch, { sleep }), { existing: true, runUrl });
  assert.equal(calls.filter(({ path }) => path === listPath).length, 2);
  assert.deepEqual(delays, [1000]);
  assert.ok(calls.every(({ method }) => method === 'GET'));
});

test('the public composite invokes the tested dispatcher with the job token and no checkout or upload', async () => {
  const action = await readFile(new URL('../.github/actions/dispatch-pypi/action.yml', import.meta.url), 'utf8');
  assert.match(action, /GH_TOKEN: \$\{\{ github\.token \}\}/);
  assert.match(action, /DISPATCH_TAG: \$\{\{ inputs\.tag \}\}/);
  assert.match(action, /DISPATCH_SOURCE_SHA: \$\{\{ inputs\.source-sha \}\}/);
  assert.match(action, /DISPATCH_SOURCE_EVENT: \$\{\{ inputs\.source-event \}\}/);
  assert.match(action, /run: node "\$DISPATCH_ACTION_PATH\/dispatch\.mjs"/);
  assert.doesNotMatch(action, /checkout|twine|pypa\//);
});


test('runs the action command with mocked REST and emits its dispatch receipt', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'dispatch-pypi-test-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const event = join(temp, 'event.json');
  const output = join(temp, 'output');
  const summary = join(temp, 'summary');
  const fixture = join(temp, 'mock.mjs');
  await writeFile(event, JSON.stringify(push));
  const fixtures = {
    '': repository,
    [releasePath]: release,
    [refPath]: tagRef,
    [listPath]: { workflow_runs: [] },
    [dispatchPath]: { workflow_run_id: 501 },
    ...splitRoutes,
    [verifyPath]: verifyRun,
  };
  await writeFile(fixture, `
    const responses = ${JSON.stringify(fixtures)};
    globalThis.fetch = async (url, { method, body }) => {
      if (method === 'POST' && process.env.DISPATCH_SOURCE_EVENT === 'push-attempt' &&
          JSON.parse(body).inputs.release_run_attempt !== '3') throw new Error('Wrong originating attempt');
      if (method === 'POST' && process.env.DISPATCH_SOURCE_EVENT === 'verify-attempt') {
        const { release_run_id, release_run_attempt } = JSON.parse(body).inputs;
        if (release_run_id !== '500' || release_run_attempt !== '3') throw new Error('Wrong assembly attempt');
      }
      const path = new URL(url).pathname.slice(${prefix.length});
      if (method !== (path.endsWith('/dispatches') ? 'POST' : 'GET') ||
          !Object.hasOwn(responses, path)) throw new Error('Unexpected REST request');
      const response = path === '' && process.env.MOCK_PRIVATE_REPO
        ? { ...responses[path], visibility: 'private', private: true }
        : responses[path];
      return { status: 200, json: async () => response };
    };
  `);
  const cli = fileURLToPath(new URL('../.github/actions/dispatch-pypi/dispatch.mjs', import.meta.url));
  const cliEnv = { ...env, GITHUB_EVENT_PATH: event, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary };
  const invoke = extra => promisify(execFile)(process.execPath, ['--import', fixture, cli], {
    env: { ...cliEnv, ...extra },
  });
  await assert.rejects(invoke({ MOCK_PRIVATE_REPO: '1' }), { code: 1, stderr: /still public/ });
  await assert.rejects(readFile(output, 'utf8'), { code: 'ENOENT' });
  await writeFile(event, JSON.stringify({ ...push, repository: { ...repository, visibility: undefined } }));
  await assert.rejects(invoke(), { code: 1, stderr: /explicitly public/ });
  await assert.rejects(readFile(output, 'utf8'), { code: 'ENOENT' });
  await writeFile(event, JSON.stringify(splitEvent));
  const { DISPATCH_SOURCE_EVENT, GITHUB_EVENT_NAME, GITHUB_WORKFLOW_REF } = splitEnv;
  await assert.rejects(invoke({ GITHUB_EVENT_NAME, GITHUB_WORKFLOW_REF }),
    { code: 1, stderr: /successful verify.yml/ });
  await assert.rejects(readFile(output, 'utf8'), { code: 'ENOENT' });
  const split = await invoke({ DISPATCH_SOURCE_EVENT, GITHUB_EVENT_NAME, GITHUB_WORKFLOW_REF });
  assert.equal(split.stdout, `PyPI workflow queued: ${runUrl}\n`);
  assert.equal(await readFile(output, 'utf8'), `run-url=${runUrl}\n`);
  assert.equal(await readFile(summary, 'utf8'), split.stdout);
  await Promise.all([rm(output), rm(summary)]);
  await writeFile(event, JSON.stringify(push));
  const { stdout } = await invoke({ DISPATCH_SOURCE_EVENT: 'push-attempt', GITHUB_RUN_ATTEMPT: '3' });
  assert.equal(stdout, `PyPI workflow queued: ${runUrl}
`);
  assert.equal(await readFile(output, 'utf8'), `run-url=${runUrl}
`);
  assert.equal(await readFile(summary, 'utf8'), stdout);
  await Promise.all([rm(output), rm(summary)]);
  await writeFile(event, JSON.stringify(verifyEvent));
  const verified = await invoke(verifyEnv);
  assert.equal(verified.stdout, `PyPI workflow queued: ${runUrl}\n`);
  assert.equal(await readFile(output, 'utf8'), `run-url=${runUrl}\n`);
});

test('attempt-bound main push deduplicates only its exact producer run and attempt', async () => {
  const sender = { ...env, DISPATCH_SOURCE_EVENT: 'push-attempt', GITHUB_RUN_ATTEMPT: '2' };
  for (const suffix of ['', ' (500:1)', ' (499:2)', ' (500:2)']) {
    const prior = { ...run, display_title: run.display_title + suffix };
    const { calls, fetch } = mock({ [listPath]: { workflow_runs: [prior] } });
    const result = await dispatch(sender, push, fetch);
    assert.equal(result.existing, suffix === ' (500:2)');
    const posts = calls.filter(call => call.method === 'POST');
    assert.deepEqual(posts.map(call => call.body.inputs), result.existing ? [] : [{
      release_tag: tag, source_sha: sha, release_run_id: '500', release_run_attempt: '2',
    }]);
  }
});

test('attempt-bound mode refuses invalid attempts and relay events before any request', async () => {
  for (const extra of [{}, { GITHUB_RUN_ATTEMPT: '0' }, { GITHUB_RUN_ATTEMPT: '1.2' },
    { GITHUB_RUN_ATTEMPT: '1', GITHUB_EVENT_NAME: 'workflow_run' }]) {
    const { calls, fetch } = mock();
    await assert.rejects(dispatch({ ...env, ...extra, DISPATCH_SOURCE_EVENT: 'push-attempt' },
      push, fetch), /Attempt-bound dispatch/);
    assert.equal(calls.length, 0);
  }
});


test('Verify completion binds the docs assembly attempt, not the upstream Verify run', async () => {
  for (const suffix of ['', ' (500:2)', ' (401:3)', ' (401:2)', ' (500:3)']) {
    const { calls, fetch } = mock({
      [verifyPath]: verifyRun,
      [listPath]: { workflow_runs: [{ ...run, display_title: run.display_title + suffix }] },
    });
    const existing = suffix === ' (500:3)';
    assert.deepEqual(await dispatch(verifyEnv, verifyEvent, fetch), { existing, runUrl });
    assert.deepEqual(calls.map(({ path }) => path), [
      '', releasePath, refPath, verifyPath, listPath, ...(existing ? [] : [dispatchPath]),
    ]);
    if (!existing) assert.deepEqual(calls.at(-1).body, {
      ref: 'main',
      inputs: { release_tag: tag, source_sha: sha, release_run_id: '500', release_run_attempt: '3' },
    });
  }

  const legacy = mock();
  assert.deepEqual(await dispatch({ ...verifyEnv, DISPATCH_SOURCE_EVENT: 'standard' }, verifyEvent, legacy.fetch),
    { existing: false, runUrl });
  assert.deepEqual(legacy.calls.map(({ path }) => path), ['', releasePath, refPath, listPath, dispatchPath]);
  assert.deepEqual(legacy.calls.at(-1).body.inputs, { release_tag: tag, source_sha: sha, release_run_id: '500' });
});

test('verify-attempt refuses crossed modes and unauthenticated event data before network access', async t => {
  const badRun = fields => ({ ...verifyEvent, workflow_run: { ...verifyRun, ...fields } });
  for (const [name, event, ctx = {}] of [
    ['push', push, env],
    ['split relay', splitEvent, { GITHUB_WORKFLOW_REF: splitEnv.GITHUB_WORKFLOW_REF }],
    ['wrong assembly path', verifyEvent, { GITHUB_WORKFLOW_REF: env.GITHUB_WORKFLOW_REF }],
    ['missing assembly attempt', verifyEvent, { GITHUB_RUN_ATTEMPT: undefined }],
    ['invalid assembly attempt', verifyEvent, { GITHUB_RUN_ATTEMPT: '3/2' }],
    ['unsuccessful Verify', badRun({ conclusion: 'failure' })],
    ['in-progress Verify', badRun({ status: 'in_progress' })],
    ['wrong Verify source', badRun({ head_sha: head })],
    ['wrong Verify repository', badRun({ head_repository: { ...repository, id: 999 } })],
    ['no Verify attempt', badRun({ run_attempt: undefined })],
    ['unsafe Verify run id', badRun({ id: '401/attempts/2' })],
    ['crossed run id', badRun({ id: 500 })],
    ['wrong action', { ...verifyEvent, action: 'requested' }],
  ]) {
    await t.test(name, async () => {
      const { calls, fetch } = mock();
      await assert.rejects(dispatch({ ...verifyEnv, ...ctx, DISPATCH_SOURCE_EVENT: 'verify-attempt' }, event, fetch));
      assert.equal(calls.length, 0);
    });
  }
});

test('verify-attempt never posts if GitHub cannot prove the exact Verify attempt', async t => {
  for (const [name, fields] of [
    ['later retry', { run_attempt: 3 }],
    ['assembly identity', { id: 500, run_attempt: 3 }],
    ['wrong Verify path', { path: '.github/workflows/other.yml' }],
    ['wrong Verify source', { head_sha: head }],
    ['wrong Verify trigger', { event: 'pull_request' }],
    ['wrong Verify branch', { head_branch: 'topic' }],
    ['wrong Verify repository', { head_repository: { ...repository, full_name: `${repo}-other` } }],
    ['in-progress Verify', { status: 'in_progress' }],
    ['unsuccessful Verify', { conclusion: 'failure' }],
  ]) {
    await t.test(name, async () => {
      const { calls, fetch } = mock({ [verifyPath]: { ...verifyRun, ...fields } });
      await assert.rejects(dispatch(verifyEnv, verifyEvent, fetch), /exact completed Verify main push attempt/);
      assert.deepEqual(calls.map(({ path }) => path), ['', releasePath, refPath, verifyPath]);
      assert.ok(calls.every(({ method }) => method === 'GET'));
    });
  }
});

// --- a failed unrelated job must not block the dispatch of a published release (#208) ---
//
// livingproof-common v1.0.69: the release jobs succeeded, deploy-documentation
// was refused as stale, the Verify run concluded failure and PyPI was never queued.
// The opt-in `required-jobs` input gates on the jobs that built and published the
// release instead of on the whole run's conclusion.

const gateEnv = {
  ...env, GITHUB_EVENT_NAME: 'workflow_run', DISPATCH_REQUIRED_JOBS: 'release, publish',
};
const gateRun = { ...verifiedEvent.workflow_run, id: 600, run_attempt: 1, status: 'completed' };
const gateEvent = { ...verifiedEvent, workflow_run: { ...gateRun, conclusion: 'failure' } };
const gatePath = '/actions/runs/600/attempts/1';
const gateJobsPath = `${gatePath}/jobs`;
const gateJob = name => ({
  name, run_id: 600, run_attempt: 1, head_sha: sha, status: 'completed', conclusion: 'success',
});
const gateJobs = [gateJob('verify'), gateJob('release'), gateJob('publish'),
  { ...gateJob('deploy-documentation'), conclusion: 'failure' }];
const gateRoutes = {
  [gatePath]: gateEvent.workflow_run,
  [gateJobsPath]: { total_count: gateJobs.length, jobs: gateJobs },
};

test('a failed docs job still dispatches when the required release jobs succeeded', async () => {
  const { calls, fetch } = mock(gateRoutes);
  assert.deepEqual(await dispatch(gateEnv, gateEvent, fetch), { existing: false, runUrl });
  assert.deepEqual(calls.map(({ path, method }) => [method, path]), [
    ['GET', ''], ['GET', releasePath], ['GET', refPath], ['GET', gatePath], ['GET', gateJobsPath],
    ['GET', listPath], ['POST', dispatchPath],
  ]);
  assert.equal(calls[4].query.get('per_page'), '100');
  assert.deepEqual(calls[6].body,
    { ref: 'main', inputs: { release_tag: tag, source_sha: sha, release_run_id: '500' } });
});

test('a successful Verify run dispatches with required jobs too', async () => {
  const { fetch } = mock({
    [gatePath]: { ...gateRun, conclusion: 'success' },
    [gateJobsPath]: gateRoutes[gateJobsPath],
  });
  const event = { ...gateEvent, workflow_run: { ...gateRun, conclusion: 'success' } };
  assert.deepEqual(await dispatch(gateEnv, event, fetch), { existing: false, runUrl });
});

test('without required-jobs a failed Verify run is still refused, exactly as before', async () => {
  const { calls, fetch } = mock(gateRoutes);
  await assert.rejects(dispatch({ ...gateEnv, DISPATCH_REQUIRED_JOBS: '' }, gateEvent, fetch),
    /successful verify.yml/);
  await assert.rejects(dispatch({ ...gateEnv, DISPATCH_REQUIRED_JOBS: undefined }, gateEvent, fetch),
    /successful verify.yml/);
  assert.equal(calls.length, 0);
});

test('required-jobs does not loosen the other checks on the Verify event', async t => {
  const badRun = fields => ({ ...gateEvent, workflow_run: { ...gateEvent.workflow_run, ...fields } });
  for (const [name, event, vars = {}] of [
    ['cancelled run', badRun({ conclusion: 'cancelled' })],
    ['skipped run', badRun({ conclusion: 'skipped' })],
    ['run not completed', badRun({ status: 'in_progress', conclusion: null })],
    ['wrong caller path', badRun({ path: '.github/workflows/other.yml' })],
    ['non-push Verify', badRun({ event: 'pull_request' })],
    ['non-main Verify', badRun({ head_branch: 'topic' })],
    ['wrong Verify source', badRun({ head_sha: head })],
    ['alternate repository', badRun({ head_repository: { ...repository, id: 321 } })],
    ['crossed run id', badRun({ id: 500 })],
    ['unsafe run id', badRun({ id: '600/../1' })],
    ['no attempt', badRun({ run_attempt: undefined })],
    ['nonterminal callback', { ...gateEvent, action: 'requested' }],
    ['unprotected ref', gateEvent, { GITHUB_REF_PROTECTED: 'false' }],
    ['fork', { ...gateEvent, repository: { ...repository, fork: true } }],
    ['private event', { ...gateEvent, repository: { ...repository, private: true, visibility: 'private' } }],
    ['other tag', gateEvent, { DISPATCH_TAG: 'v1.2.3-rc.1' }],
    ['empty job name', gateEvent, { DISPATCH_REQUIRED_JOBS: 'release,,publish' }],
    ['repeated job name', gateEvent, { DISPATCH_REQUIRED_JOBS: 'release,release' }],
    ['control character in a job name', gateEvent, { DISPATCH_REQUIRED_JOBS: 'release\npublish' }],
  ]) {
    await t.test(name, async () => {
      const { calls, fetch } = mock(gateRoutes);
      await assert.rejects(dispatch({ ...gateEnv, ...vars }, event, fetch));
      assert.equal(calls.length, 0);
    });
  }
});

test('never posts when GitHub cannot prove the exact attempt and every required job', async t => {
  const jobsWith = jobs => ({ [gateJobsPath]: { total_count: jobs.length, jobs } });
  const replace = (name, fields) => gateJobs.map(job => (job.name === name ? { ...job, ...fields } : job));
  for (const [name, routes, message] of [
    ['later rerun', { [gatePath]: { ...gateRun, conclusion: 'failure', run_attempt: 2 } }, /exact completed Verify/],
    ['different run', { [gatePath]: { ...gateRun, conclusion: 'failure', id: 99 } }, /exact completed Verify/],
    ['different conclusion', { [gatePath]: { ...gateRun, conclusion: 'success' } }, /exact completed Verify/],
    ['different source', { [gatePath]: { ...gateRun, conclusion: 'failure', head_sha: head } }, /exact completed Verify/],
    ['truncated job listing', { [gateJobsPath]: { total_count: 101, jobs: gateJobs } }, /complete Verify attempt jobs/],
    ['missing release job', jobsWith(gateJobs.filter(job => job.name !== 'release')), /"release"/],
    ['duplicate publish job', jobsWith([...gateJobs, gateJob('publish')]), /"publish"/],
    ['failed release job', jobsWith(replace('release', { conclusion: 'failure' })), /"release"/],
    ['skipped publish job', jobsWith(replace('publish', { conclusion: 'skipped' })), /"publish"/],
    ['cancelled publish job', jobsWith(replace('publish', { conclusion: 'cancelled' })), /"publish"/],
    ['unfinished publish job', jobsWith(replace('publish', { status: 'in_progress', conclusion: null })), /"publish"/],
    ['job from another run', jobsWith(replace('release', { run_id: 99 })), /"release"/],
    ['job from another attempt', jobsWith(replace('release', { run_attempt: 2 })), /"release"/],
    ['job for another commit', jobsWith(replace('release', { head_sha: head })), /"release"/],
  ]) {
    await t.test(name, async () => {
      const { calls, fetch } = mock({ ...gateRoutes, ...routes });
      await assert.rejects(dispatch(gateEnv, gateEvent, fetch), message);
      assert.ok(calls.every(({ method }) => method === 'GET'));
    });
  }
});

test('required-jobs leaves an ordinary main push unchanged', async () => {
  const { calls, fetch } = mock();
  assert.deepEqual(await dispatch({ ...env, DISPATCH_REQUIRED_JOBS: 'release,publish' }, push, fetch),
    { existing: false, runUrl });
  assert.deepEqual(calls.map(({ path }) => path), ['', releasePath, refPath, listPath, dispatchPath]);
});

test('the action exposes required-jobs, empty by default, and passes it to the sender', async () => {
  const action = await readFile(new URL('../.github/actions/dispatch-pypi/action.yml', import.meta.url), 'utf8');
  assert.match(action, /^ {2}required-jobs:\n(?: {4}.*\n)*? {4}default: ''$/m);
  assert.match(action, /DISPATCH_REQUIRED_JOBS: \$\{\{ inputs\.required-jobs \}\}/);
});

// --- adversarial coverage of the required-jobs rule (#208, review of #209) ---
//
// The rule must stay an exact, case-sensitive name match: a prefix, substring,
// differently cased or caller-qualified job name must never stand in for the
// named job, and only a Verify run on its own main push may carry the input.

test('required-jobs matches the exact job name only, never a prefix, substring, case variant or qualified name', async t => {
  const only = (...jobs) => ({ [gateJobsPath]: { total_count: jobs.length, jobs } });
  for (const [name, required, jobs] of [
    ['prefix', 'release', [gateJob('release-docs'), gateJob('publish')]],
    ['suffix', 'release', [gateJob('pre-release'), gateJob('publish')]],
    ['substring', 'notes', [gateJob('release-notes-x'), gateJob('publish')]],
    ['case variant', 'release', [gateJob('Release'), gateJob('publish')]],
    ['trailing space in the job name', 'release', [gateJob('release '), gateJob('publish')]],
    ['matrix cell for a bare name', 'build', [gateJob('build (amd64)'), gateJob('publish')]],
    ['bare name for a matrix cell', 'build (amd64)', [gateJob('build'), gateJob('publish')]],
    ['reusable caller name for a bare name', 'release', [gateJob('ci / release'), gateJob('publish')]],
    ['bare name for a reusable caller name', 'ci / release', [gateJob('release'), gateJob('publish')]],
  ]) {
    await t.test(name, async () => {
      const { calls, fetch } = mock({ ...gateRoutes, ...only(...jobs) });
      await assert.rejects(dispatch({ ...gateEnv, DISPATCH_REQUIRED_JOBS: `${required},publish` }, gateEvent, fetch),
        /must have succeeded exactly once/);
      assert.ok(calls.every(({ method }) => method === 'GET'));
    });
  }
});

test('required-jobs accepts exact matrix and reusable-workflow job names and ignores look-alike failures', async () => {
  const jobs = [gateJob('ci / release'), gateJob('build (amd64)'), gateJob('build (arm64)'),
    { ...gateJob('release-docs'), conclusion: 'failure' }, gateJob('Release')];
  const { calls, fetch } = mock({ ...gateRoutes, [gateJobsPath]: { total_count: jobs.length, jobs } });
  assert.deepEqual(await dispatch({ ...gateEnv, DISPATCH_REQUIRED_JOBS: ' ci / release ,build (amd64),build (arm64)' },
    gateEvent, fetch), { existing: false, runUrl });
  assert.equal(calls.at(-1).method, 'POST');
});

test('a job name that contains a comma cannot be required and fails closed', async () => {
  const jobs = [gateJob('build (3.12, linux)'), gateJob('publish')];
  const { calls, fetch } = mock({ ...gateRoutes, [gateJobsPath]: { total_count: 2, jobs } });
  await assert.rejects(dispatch({ ...gateEnv, DISPATCH_REQUIRED_JOBS: 'build (3.12, linux),publish' }, gateEvent, fetch),
    /must have succeeded exactly once/);
  assert.ok(calls.every(({ method }) => method === 'GET'));
});

test('required-jobs input edge cases: blank is the default rule, malformed or oversized refuses before any request', async t => {
  for (const blank of [' ', '\t', '  \t ']) {
    await t.test(`blank ${JSON.stringify(blank)} keeps the default rule`, async () => {
      const { calls, fetch } = mock(gateRoutes);
      await assert.rejects(dispatch({ ...gateEnv, DISPATCH_REQUIRED_JOBS: blank }, gateEvent, fetch), /successful verify.yml/);
      assert.equal(calls.length, 0);
    });
  }
  const many = Array.from({ length: 21 }, (_, index) => `job${index}`).join(',');
  for (const [name, value] of [
    ['only a comma', ','], ['trailing comma', 'release,'], ['leading comma', ',release'],
    ['embedded tab', 'rel\tease'], ['too long a name', 'x'.repeat(101)], ['21 names', many],
  ]) {
    await t.test(name, async () => {
      const { calls, fetch } = mock(gateRoutes);
      await assert.rejects(dispatch({ ...gateEnv, DISPATCH_REQUIRED_JOBS: value }, gateEvent, fetch),
        /required-jobs must be/);
      assert.equal(calls.length, 0);
    });
  }
});

test('required-jobs never lets a non-push, non-Verify or non-terminal run conclusion through', async t => {
  const badRun = fields => ({ ...gateEvent, workflow_run: { ...gateEvent.workflow_run, ...fields } });
  for (const [name, event] of [
    ['merge_group Verify', badRun({ event: 'merge_group' })],
    ['workflow_dispatch Verify', badRun({ event: 'workflow_dispatch' })],
    ['schedule Verify', badRun({ event: 'schedule' })],
    ['workflow_run Verify', badRun({ event: 'workflow_run' })],
    ['head repository name differs', badRun({ head_repository: { ...repository, full_name: 'Someone-Else/example-package' } })],
    ['missing head repository', badRun({ head_repository: undefined })],
    ['neutral run', badRun({ conclusion: 'neutral' })],
    ['timed_out run', badRun({ conclusion: 'timed_out' })],
    ['action_required run', badRun({ conclusion: 'action_required' })],
    ['startup_failure run', badRun({ conclusion: 'startup_failure' })],
    ['stale run', badRun({ conclusion: 'stale' })],
    ['null conclusion', badRun({ conclusion: null })],
    ['Verify run for the sender itself', badRun({ id: Number(gateEnv.GITHUB_RUN_ID) })],
  ]) {
    await t.test(name, async () => {
      const { calls, fetch } = mock(gateRoutes);
      await assert.rejects(dispatch(gateEnv, event, fetch));
      assert.equal(calls.length, 0);
    });
  }
});

test('required-jobs never counts a neutral, timed-out or otherwise non-success required job', async t => {
  for (const conclusion of ['neutral', 'timed_out', 'action_required', 'startup_failure', 'stale', null]) {
    await t.test(String(conclusion), async () => {
      const jobs = gateJobs.map(job => (job.name === 'release' ? { ...job, conclusion } : job));
      const { calls, fetch } = mock({ ...gateRoutes, [gateJobsPath]: { total_count: jobs.length, jobs } });
      await assert.rejects(dispatch(gateEnv, gateEvent, fetch), /"release"/);
      assert.ok(calls.every(({ method }) => method === 'GET'));
    });
  }
});

test('required-jobs refuses an API error, a partial reply or a missing jobs list and never posts', async t => {
  const status = code => () => ({ status: code, json: async () => ({}) });
  for (const [name, routes] of [
    ['attempt 404', { [gatePath]: status(404) }],
    ['attempt 500', { [gatePath]: status(500) }],
    ['attempt reply is empty', { [gatePath]: {} }],
    ['jobs 404', { [gateJobsPath]: status(404) }],
    ['jobs 403', { [gateJobsPath]: status(403) }],
    ['jobs reply without a list', { [gateJobsPath]: { total_count: 0 } }],
    ['jobs list is not an array', { [gateJobsPath]: { total_count: 1, jobs: { name: 'release' } } }],
    ['jobs total_count missing', { [gateJobsPath]: { jobs: gateJobs } }],
    ['100 of 150 jobs returned', { [gateJobsPath]: { total_count: 150, jobs: gateJobs } }],
    ['jobs list holds a null entry and no release', { [gateJobsPath]: { total_count: 2, jobs: [null, gateJob('publish')] } }],
  ]) {
    await t.test(name, async () => {
      const { calls, fetch } = mock({ ...gateRoutes, ...routes });
      await assert.rejects(dispatch(gateEnv, gateEvent, fetch, { sleep: async () => {} }));
      assert.ok(calls.every(({ method }) => method === 'GET'));
    });
  }
});

test('required-jobs is ignored for verify-attempt and split-release, which keep their own proof', async t => {
  await t.test('verify-attempt still needs a successful Verify run', async () => {
    const failed = { ...verifyEvent, workflow_run: { ...verifyRun, conclusion: 'failure' } };
    const { calls, fetch } = mock({ [verifyPath]: failed.workflow_run,
      '/actions/runs/401/attempts/2/jobs': { total_count: gateJobs.length, jobs: gateJobs.map(job => ({ ...job, run_id: 401, run_attempt: 2 })) } });
    await assert.rejects(dispatch({ ...verifyEnv, DISPATCH_REQUIRED_JOBS: 'release,publish' }, failed, fetch));
    assert.ok(calls.every(({ method }) => method === 'GET'));
  });
  await t.test('verify-attempt with a successful Verify run still dispatches', async () => {
    const { calls, fetch } = mock({ [verifyPath]: { ...verifyRun, conclusion: 'success' },
      '/actions/runs/401/attempts/2/jobs': { total_count: gateJobs.length, jobs: gateJobs.map(job => ({ ...job, run_id: 401, run_attempt: 2 })) } });
    await dispatch({ ...verifyEnv, DISPATCH_REQUIRED_JOBS: 'release,publish' }, verifyEvent, fetch);
    assert.equal(calls.at(-1).method, 'POST');
  });
});
