// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { classifyPublishLog, formatOutputs, retryPublish } from '../.github/actions/retry-pypi/retry.mjs';

const execFileAsync = promisify(execFile);
const repo = 'Living-Proof-Labs/example-package';
const repoId = 1234;
const tag = 'v1.2.3';
const version = '1.2.3';
const sha = 'a'.repeat(40);
const head = 'b'.repeat(40);
const annotation = 'c'.repeat(40);
const since = '2026-12-22T07:43:00Z';
const apiOrigin = 'https://api.github.com';
const prefix = `/repos/${repo}`;
const runId = 501;
const publishJobId = 9002;
const logUrl = 'https://productionresultssa4.blob.core.windows.net/actions-results/job-logs.txt?se=example';
const runUrl = `https://github.com/${repo}/actions/runs/${runId}`;

const repository = {
  id: repoId, full_name: repo, fork: false, default_branch: 'main', visibility: 'public', private: false,
};
const publishRun = {
  id: runId,
  run_attempt: 1,
  event: 'workflow_dispatch',
  path: '.github/workflows/publish-pypi.yml',
  status: 'completed',
  conclusion: 'failure',
  head_branch: 'main',
  head_sha: sha,
  head_repository: repository,
  actor: { login: 'github-actions[bot]' },
  display_title: `PyPI ${tag} @ ${sha}`,
};
const event = { action: 'completed', repository, workflow_run: publishRun };
const env = {
  GITHUB_REPOSITORY: repo,
  GITHUB_REPOSITORY_ID: String(repoId),
  GITHUB_REF: 'refs/heads/main',
  GITHUB_REF_PROTECTED: 'true',
  GITHUB_WORKFLOW_REF: `${repo}/.github/workflows/retry-pypi.yml@refs/heads/main`,
  GITHUB_EVENT_NAME: 'workflow_run',
  GITHUB_RUN_ID: '600',
  RETRY_DISTRIBUTION: 'example-package',
  RETRY_SETTLE_SECONDS: '0',
  GH_TOKEN: 'test-token',
};
const release = { tag_name: tag, immutable: true, draft: false, prerelease: false, published_at: since };
const tagRef = { ref: `refs/tags/${tag}`, object: { type: 'commit', sha } };
const jobs = {
  total_count: 2,
  jobs: [
    { id: 9001, name: 'prepare', run_id: runId, run_attempt: 1, head_sha: sha, status: 'completed', conclusion: 'success' },
    { id: publishJobId, name: 'publish', run_id: runId, run_attempt: 1, head_sha: sha, status: 'completed', conclusion: 'failure' },
  ],
};
const rekorLog = [
  '2026-12-22T07:45:40.000Z ::notice::Generating and uploading digital attestations',
  '2026-12-22T07:46:08.000Z sigstore._internal.rekor.RekorClientError: Rekor returned an unknown error with HTTP 502',
].join('\n');

function jsonResponse(status, body, headers = { 'content-type': 'application/json; charset=utf-8' }) {
  let cancelled = false;
  return {
    status,
    headers: new Headers(headers),
    body: { cancel: async () => { cancelled = true; } },
    get cancelled() { return cancelled; },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function textResponse(status, text, headers = { 'content-type': 'text/plain; charset=utf-8' }) {
  let cancelled = false;
  return {
    status,
    headers: new Headers(headers),
    body: {
      cancel: async () => { cancelled = true; },
      getReader: () => {
        let sent = false;
        return {
          read: async () => {
            if (sent) return { done: true, value: undefined };
            sent = true;
            return { done: false, value: new TextEncoder().encode(text) };
          },
          cancel: async () => { cancelled = true; },
        };
      },
    },
    get cancelled() { return cancelled; },
    text: async () => text,
  };
}

function mock(overrides = {}, { expectedLogUrl = logUrl } = {}) {
  const calls = [];
  const delays = [];
  const routes = {
    [`${apiOrigin}${prefix}`]: () => jsonResponse(200, repository),
    [`${apiOrigin}${prefix}/actions/runs/${runId}`]: () => jsonResponse(200, publishRun),
    [`${apiOrigin}${prefix}/actions/runs/${runId}/attempts/1`]: () => jsonResponse(200, publishRun),
    [`${apiOrigin}${prefix}/actions/runs/${runId}/attempts/1/jobs`]: () => jsonResponse(200, jobs),
    [`${apiOrigin}${prefix}/actions/jobs/${publishJobId}/logs`]: () => ({
      status: 302, headers: new Headers({ location: expectedLogUrl }),
    }),
    [expectedLogUrl]: () => textResponse(200, rekorLog),
    [`${apiOrigin}${prefix}/releases/tags/${tag}`]: () => jsonResponse(200, release),
    [`${apiOrigin}${prefix}/git/ref/tags/${tag}`]: () => jsonResponse(200, tagRef),
    [`https://pypi.org/pypi/example-package/${version}/json`]: () => jsonResponse(404, { message: 'Not Found' }),
    [`${apiOrigin}${prefix}/actions/runs/${runId}/rerun-failed-jobs`]: () => jsonResponse(201, {}),
    ...overrides,
  };
  const fetcher = async (url, options) => {
    const parsed = new URL(url);
    const key = `${parsed.origin}${parsed.pathname}${parsed.origin === apiOrigin ? '' : parsed.search}`;
    calls.push({ url, key, method: options.method, headers: options.headers, redirect: options.redirect, body: options.body });
    if (key === expectedLogUrl) {
      assert.equal(options.headers, undefined);
      assert.equal(options.redirect, 'error');
    } else if (parsed.origin === 'https://pypi.org') {
      assert.equal(options.headers.Authorization, undefined);
      assert.equal(options.headers['Cache-Control'], 'no-cache');
      assert.equal(options.redirect, 'error');
    } else if (parsed.origin === apiOrigin) {
      assert.equal(options.headers.Authorization, 'Bearer test-token');
      assert.equal(options.headers['X-GitHub-Api-Version'], '2026-03-10');
    }
    const handler = routes[key];
    assert.ok(handler, `unexpected request: ${key}`);
    return handler(options, parsed);
  };
  const sleep = async ms => { delays.push(ms); };
  return { calls, delays, fetcher, sleep };
}

test('reruns failed publish job after confirming Rekor 502 log and PyPI 404', async () => {
  const { calls, delays, fetcher, sleep } = mock();
  const result = await retryPublish({ ...env, RETRY_SETTLE_SECONDS: '30' }, event, fetcher, { sleep });
  assert.equal(result.retried, true);
  assert.equal(result.runUrl, runUrl);
  assert.match(result.reason, /attempt 1 -> 2/);
  assert.match(result.reason, /HTTP 404 Not Found/);
  assert.deepEqual(delays, [30_000]);
  const rerunCalls = calls.filter(c => c.method === 'POST');
  assert.equal(rerunCalls.length, 1);
  assert.equal(rerunCalls[0].key, `${apiOrigin}${prefix}/actions/runs/${runId}/rerun-failed-jobs`);
});

test('supports attempt-bound title, sigstore 4.6 message, PEP 503 name, annotated tag, ancestor head, actions log host, and empty PyPI urls', async () => {
  const attemptTitle = `PyPI ${tag} @ ${sha} (400:2)`;
  const attemptRun = { ...publishRun, head_sha: head, display_title: attemptTitle };
  const attemptJobs = {
    total_count: 3,
    jobs: [
      { id: 9001, name: 'stage', run_id: runId, run_attempt: 1, head_sha: head, status: 'completed', conclusion: 'success' },
      { id: publishJobId, name: 'pypi', run_id: runId, run_attempt: 1, head_sha: head, status: 'completed', conclusion: 'failure' },
      { id: 9003, name: 'optional', run_id: runId, run_attempt: 1, head_sha: head, status: 'completed', conclusion: 'skipped' },
    ],
  };
  const altLogUrl = 'https://results-receiver.actions.githubusercontent.com/logs/job.txt';
  const eventRepoNoVis = { id: repoId, full_name: repo, fork: false, default_branch: 'main', private: false };
  const { calls, fetcher, sleep } = mock({
    [`${apiOrigin}${prefix}/actions/runs/${runId}`]: () => jsonResponse(200, attemptRun),
    [`${apiOrigin}${prefix}/actions/runs/${runId}/attempts/1`]: () => jsonResponse(200, attemptRun),
    [`${apiOrigin}${prefix}/actions/runs/${runId}/attempts/1/jobs`]: () => jsonResponse(200, attemptJobs),
    [altLogUrl]: () => textResponse(200, '\u001b[31mRekorClientError: Rekor returned an error with HTTP 503\u001b[0m'),
    [`${apiOrigin}${prefix}/git/ref/tags/${tag}`]: () => jsonResponse(200, {
      ref: `refs/tags/${tag}`, object: { type: 'tag', sha: annotation },
    }),
    [`${apiOrigin}${prefix}/git/tags/${annotation}`]: () => jsonResponse(200, {
      sha: annotation, object: { type: 'commit', sha },
    }),
    [`${apiOrigin}${prefix}/compare/${sha}...${head}`]: () => jsonResponse(200, {
      status: 'ahead', merge_base_commit: { sha },
    }),
    [`https://pypi.org/pypi/living-proof-sample/${version}/json`]: () => jsonResponse(200, {
      info: { name: 'Living_Proof.Sample', version }, urls: [],
    }),
  }, { expectedLogUrl: altLogUrl });
  const result = await retryPublish(
    { ...env, RETRY_DISTRIBUTION: 'Living_Proof.Sample', RETRY_PREPARE_JOB: 'stage', RETRY_PUBLISH_JOB: 'pypi' },
    { ...event, repository: eventRepoNoVis, workflow_run: attemptRun },
    fetcher,
    { sleep },
  );
  assert.equal(result.retried, true);
  assert.match(result.reason, /zero uploaded files/);
  assert.equal(calls.filter(c => c.method === 'POST').length, 1);
});

test('max-attempts supports 2 -> 3 and stops at 3', async () => {
  const attempt2 = { ...publishRun, run_attempt: 2 };
  const attempt2Jobs = {
    total_count: 2,
    jobs: jobs.jobs.map(job => ({ ...job, run_attempt: 2 })),
  };
  const allow2 = mock({
    [`${apiOrigin}${prefix}/actions/runs/${runId}`]: () => jsonResponse(200, attempt2),
    [`${apiOrigin}${prefix}/actions/runs/${runId}/attempts/2`]: () => jsonResponse(200, attempt2),
    [`${apiOrigin}${prefix}/actions/runs/${runId}/attempts/2/jobs`]: () => jsonResponse(200, attempt2Jobs),
  });
  const res2 = await retryPublish({ ...env, RETRY_MAX_ATTEMPTS: '3' }, { ...event, workflow_run: attempt2 }, allow2.fetcher, { sleep: allow2.sleep });
  assert.equal(res2.retried, true);
  assert.match(res2.reason, /attempt 2 -> 3/);

  const attempt3 = { ...publishRun, run_attempt: 3 };
  const stop3 = mock({
    [`${apiOrigin}${prefix}/actions/runs/${runId}`]: () => jsonResponse(200, attempt3),
  });
  const res3 = await retryPublish({ ...env, RETRY_MAX_ATTEMPTS: '3' }, { ...event, workflow_run: attempt3 }, stop3.fetcher, { sleep: stop3.sleep });
  assert.equal(res3.retried, false);
  assert.match(res3.reason, /max-attempts \(3\)/);
  assert.equal(stop3.calls.filter(c => c.method === 'POST').length, 0);
});

test('skips rerun when max-attempts default (2) is reached without touching logs or PyPI', async () => {
  const attempt2 = { ...publishRun, run_attempt: 2 };
  const { calls, fetcher, sleep } = mock({
    [`${apiOrigin}${prefix}/actions/runs/${runId}`]: () => jsonResponse(200, attempt2),
  });
  const result = await retryPublish(env, { ...event, workflow_run: attempt2 }, fetcher, { sleep });
  assert.equal(result.retried, false);
  assert.match(result.reason, /max-attempts \(2\)/);
  assert.equal(calls.filter(c => c.method === 'POST').length, 0);
  assert.equal(calls.filter(c => c.url.includes('pypi.org')).length, 0);
});

test('skips rerun when run state or head_sha changes before or during settle delay', async () => {
  const changedBefore = mock({
    [`${apiOrigin}${prefix}/actions/runs/${runId}`]: () => jsonResponse(200, { ...publishRun, head_sha: head }),
  });
  const resBefore = await retryPublish(env, event, changedBefore.fetcher, { sleep: changedBefore.sleep });
  assert.equal(resBefore.retried, false);
  assert.match(resBefore.reason, /Run state changed/);

  let runChecks = 0;
  const changedDuring = mock({
    [`${apiOrigin}${prefix}/actions/runs/${runId}`]: () => {
      runChecks += 1;
      return jsonResponse(200, runChecks === 1 ? publishRun : { ...publishRun, run_attempt: 2 });
    },
  });
  const resDuring = await retryPublish(env, event, changedDuring.fetcher, { sleep: changedDuring.sleep });
  assert.equal(resDuring.retried, false);
  assert.match(resDuring.reason, /changed during PyPI check/);
  assert.equal(changedDuring.calls.filter(c => c.method === 'POST').length, 0);

  const attemptMismatch = mock({
    [`${apiOrigin}${prefix}/actions/runs/${runId}/attempts/1`]: () => jsonResponse(200, { ...publishRun, head_sha: head }),
  });
  await assert.rejects(() => retryPublish(env, event, attemptMismatch.fetcher, { sleep: attemptMismatch.sleep }), /exact failed/);
});

test('skips rerun when prepare, publish, or other jobs fail validation or cross commits/attempts', async () => {
  const cases = [
    { name: 'prepare failed', payload: { total_count: 2, jobs: [{ ...jobs.jobs[0], conclusion: 'failure' }, jobs.jobs[1]] }, pattern: /prepare job/ },
    { name: 'prepare wrong head_sha', payload: { total_count: 2, jobs: [{ ...jobs.jobs[0], head_sha: head }, jobs.jobs[1]] }, pattern: /prepare job/ },
    { name: 'prepare wrong attempt', payload: { total_count: 2, jobs: [{ ...jobs.jobs[0], run_attempt: 2 }, jobs.jobs[1]] }, pattern: /prepare job/ },
    { name: 'prepare duplicated', payload: { total_count: 3, jobs: [jobs.jobs[0], { ...jobs.jobs[0], id: 9010 }, jobs.jobs[1]] }, pattern: /prepare job/ },
    { name: 'publish duplicated', payload: { total_count: 3, jobs: [jobs.jobs[0], jobs.jobs[1], { ...jobs.jobs[1], id: 9003 }] }, pattern: /Publish job/ },
    { name: 'publish in_progress', payload: { total_count: 2, jobs: [jobs.jobs[0], { ...jobs.jobs[1], status: 'in_progress' }] }, pattern: /Publish job/ },
    { name: 'publish wrong head_sha', payload: { total_count: 2, jobs: [jobs.jobs[0], { ...jobs.jobs[1], head_sha: head }] }, pattern: /Publish job/ },
    { name: 'other job failed', payload: { total_count: 3, jobs: [jobs.jobs[0], jobs.jobs[1], { id: 9004, name: 'notify', run_id: runId, run_attempt: 1, head_sha: sha, status: 'completed', conclusion: 'failure' }] }, pattern: /Another job/ },
    { name: 'other job cancelled', payload: { total_count: 3, jobs: [jobs.jobs[0], jobs.jobs[1], { id: 9004, name: 'notify', run_id: runId, run_attempt: 1, head_sha: sha, status: 'completed', conclusion: 'cancelled' }] }, pattern: /Another job/ },
    { name: 'other job wrong head_sha', payload: { total_count: 3, jobs: [jobs.jobs[0], jobs.jobs[1], { id: 9004, name: 'notify', run_id: runId, run_attempt: 1, head_sha: head, status: 'completed', conclusion: 'success' }] }, pattern: /Another job/ },
    { name: 'other job wrong attempt', payload: { total_count: 3, jobs: [jobs.jobs[0], jobs.jobs[1], { id: 9004, name: 'notify', run_id: runId, run_attempt: 2, head_sha: sha, status: 'completed', conclusion: 'success' }] }, pattern: /Another job/ },
  ];
  for (const item of cases) {
    const { calls, fetcher, sleep } = mock({
      [`${apiOrigin}${prefix}/actions/runs/${runId}/attempts/1/jobs`]: () => jsonResponse(200, item.payload),
    });
    const result = await retryPublish(env, event, fetcher, { sleep });
    assert.equal(result.retried, false, item.name);
    assert.match(result.reason, item.pattern, item.name);
    assert.equal(calls.filter(c => c.method === 'POST').length, 0, item.name);
  }
});

test('classifyPublishLog matches narrow Rekor 50x errors and blocks non-retryable markers', () => {
  assert.equal(classifyPublishLog(rekorLog).eligible, true);
  for (const code of ['500', '502', '503', '504']) {
    assert.equal(classifyPublishLog(`RekorClientError: Rekor returned an error with HTTP ${code}`).eligible, true, code);
  }
  for (const rejected of [
    'generic failure without rekor',
    'Rekor returned an error with HTTP 502',
    'RekorClientError: Rekor returned an error with HTTP 501',
    'RekorClientError: Rekor returned an error with HTTP 505',
    'RekorClientError: Rekor returned an error with HTTP 5020',
    'RekorClientError: Rekor returned an error with HTTP 400',
    'RekorClientError: Rekor returned an error with HTTP 409',
    'RekorClientError: Rekor returned an error with HTTP 429',
  ]) {
    assert.equal(classifyPublishLog(rejected).eligible, false, rejected);
  }
  for (const marker of [
    'Uploading distributions to https://upload.pypi.org/legacy/',
    'uploading distributions to https://upload.pypi.org/legacy/',
    'File already exists',
    'invalid-publisher',
    'Upload failed',
    'HTTPError: 400 Bad Request',
    'HTTPError: 500 Server Error',
    '401 Unauthorized',
    '403 Forbidden',
    '409 Conflict',
    '429 Too Many Requests',
    'Distribution set differs from the verified checksum set',
    'Distribution is not the verified regular file: sample.whl',
    '\u001b[31mFile\u001b[0m already exists',
  ]) {
    assert.equal(classifyPublishLog(`${rekorLog}\n${marker}`).eligible, false, marker);
  }
});

test('handles log size boundaries, cancellation, and non-zero byteOffset chunks', async () => {
  const oversizedResp = textResponse(200, rekorLog, { 'content-length': String(3 * 1024 * 1024) });
  const oversized = mock({ [logUrl]: () => oversizedResp });
  const res1 = await retryPublish(env, event, oversized.fetcher, { sleep: oversized.sleep });
  assert.equal(res1.retried, false);
  assert.equal(oversizedResp.cancelled, true);

  const exact2MiB = rekorLog.padEnd(2 * 1024 * 1024, ' ');
  const exact = mock({ [logUrl]: () => textResponse(200, exact2MiB, { 'content-length': String(2 * 1024 * 1024) }) });
  assert.equal((await retryPublish(env, event, exact.fetcher, { sleep: exact.sleep })).retried, true);

  const sliceBuf = new TextEncoder().encode(`PADDING:${rekorLog}:TRAILING`);
  const sliced = new Uint8Array(sliceBuf.buffer, 8, new TextEncoder().encode(rekorLog).byteLength);
  const offsetMock = mock({
    [logUrl]: () => ({
      status: 200,
      headers: new Headers({ 'content-length': 'not-a-number' }),
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(sliced);
          controller.close();
        },
      }),
    }),
  });
  assert.equal((await retryPublish(env, event, offsetMock.fetcher, { sleep: offsetMock.sleep })).retried, true);

  const streamed = mock({
    [logUrl]: () => ({
      status: 200,
      headers: new Headers(),
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(2 * 1024 * 1024 + 1));
          controller.close();
        },
      }),
    }),
  });
  const res2 = await retryPublish(env, event, streamed.fetcher, { sleep: streamed.sleep });
  assert.equal(res2.retried, false);
  assert.match(res2.reason, /exceeded/);
  assert.equal(streamed.calls.filter(c => c.method === 'POST').length, 0);
});

test('skips rerun when PyPI already lists uploaded files', async () => {
  const { calls, fetcher, sleep } = mock({
    [`https://pypi.org/pypi/example-package/${version}/json`]: () => jsonResponse(200, {
      info: { name: 'example-package', version }, urls: [{ filename: 'example_package-1.2.3-py3-none-any.whl' }],
    }),
  });
  const result = await retryPublish(env, event, fetcher, { sleep });
  assert.equal(result.retried, false);
  assert.match(result.reason, /already lists 1 file/);
  assert.equal(calls.filter(c => c.method === 'POST').length, 0);
});

test('fails closed on unsafe PyPI responses, retries GET 5xx with cancellation, and throws on exhaustion', async () => {
  let attempts = 0;
  const cancelled = [];
  const okAfter5xx = mock({
    [`https://pypi.org/pypi/example-package/${version}/json`]: () => {
      attempts += 1;
      if (attempts < 3) {
        const resp = jsonResponse(503, {});
        cancelled.push(resp);
        return resp;
      }
      return jsonResponse(404, { message: 'Not Found' });
    },
  });
  const res = await retryPublish(env, event, okAfter5xx.fetcher, { sleep: okAfter5xx.sleep });
  assert.equal(res.retried, true);
  assert.deepEqual(okAfter5xx.delays, [1000, 2000]);
  assert.ok(cancelled.every(r => r.cancelled));

  const exhausted = mock({
    [`https://pypi.org/pypi/example-package/${version}/json`]: () => jsonResponse(502, {}),
  });
  await assert.rejects(() => retryPublish(env, event, exhausted.fetcher, { sleep: exhausted.sleep }), /HTTP 502/);
  assert.deepEqual(exhausted.delays, [1000, 2000, 4000]);

  const badResponses = [
    () => textResponse(404, '<html>not found</html>', { 'content-type': 'text/html' }),
    () => jsonResponse(404, { message: 'Not Found' }, { 'content-type': 'application/json-patch+json' }),
    () => jsonResponse(404, { message: 'Proxy Error' }),
    () => jsonResponse(429, {}),
    () => jsonResponse(200, { info: { name: 'other-package', version }, urls: [] }),
    () => jsonResponse(200, { info: { name: 'example-package', version: '9.9.9' }, urls: [] }),
    () => jsonResponse(200, { info: { name: 'example-package', version } }),
    () => { throw new TypeError('network down'); },
  ];
  for (const handler of badResponses) {
    const m = mock({ [`https://pypi.org/pypi/example-package/${version}/json`]: handler });
    await assert.rejects(() => retryPublish(env, event, m.fetcher, { sleep: m.sleep }), /unknown/);
    assert.equal(m.calls.filter(c => c.method === 'POST').length, 0);
  }
});

test('never retries POST rerun-failed-jobs and requires HTTP 201', async () => {
  const wrongStatus = mock({
    [`${apiOrigin}${prefix}/actions/runs/${runId}/rerun-failed-jobs`]: () => jsonResponse(200, {}),
  });
  await assert.rejects(() => retryPublish(env, event, wrongStatus.fetcher, { sleep: wrongStatus.sleep }), /expected 201/);
  assert.equal(wrongStatus.calls.filter(c => c.method === 'POST').length, 1);

  const serverErr = mock({
    [`${apiOrigin}${prefix}/actions/runs/${runId}/rerun-failed-jobs`]: () => jsonResponse(502, {}),
  });
  await assert.rejects(() => retryPublish(env, event, serverErr.fetcher, { sleep: serverErr.sleep }), /HTTP 502/);
  assert.equal(serverErr.calls.filter(c => c.method === 'POST').length, 1);

  const netErr = mock({
    [`${apiOrigin}${prefix}/actions/runs/${runId}/rerun-failed-jobs`]: () => { throw new Error('reset'); },
  });
  await assert.rejects(() => retryPublish(env, event, netErr.fetcher, { sleep: netErr.sleep }), /failed before a response/);
  assert.equal(netErr.calls.filter(c => c.method === 'POST').length, 1);
});

test('validates log redirect URLs, missing Location, non-302, and log download errors/retries', async () => {
  for (const badLocation of [
    'https://blob.core.windows.net/logs.txt',
    'https://actions.githubusercontent.com/logs.txt',
    'https://evil.example/logs.txt',
    'https://evil.blob.core.windows.net.evil.com/logs.txt',
    'https://evilblob.core.windows.net/logs.txt',
    'http://productionresultssa4.blob.core.windows.net/logs.txt',
    'https://user:pass@productionresultssa4.blob.core.windows.net/logs.txt',
    'https://productionresultssa4.blob.core.windows.net:8443/logs.txt',
    'https://evil.com?.blob.core.windows.net/logs.txt',
  ]) {
    const m = mock({
      [`${apiOrigin}${prefix}/actions/jobs/${publishJobId}/logs`]: () => ({
        status: 302, headers: new Headers({ location: badLocation }),
      }),
    });
    await assert.rejects(() => retryPublish(env, event, m.fetcher, { sleep: m.sleep }), /redirect host/);
    assert.equal(m.calls.filter(c => c.url === badLocation).length, 0);
  }

  const missingLoc = mock({
    [`${apiOrigin}${prefix}/actions/jobs/${publishJobId}/logs`]: () => ({ status: 302, headers: new Headers() }),
  });
  await assert.rejects(() => retryPublish(env, event, missingLoc.fetcher, { sleep: missingLoc.sleep }), /Location/);

  const non302 = mock({
    [`${apiOrigin}${prefix}/actions/jobs/${publishJobId}/logs`]: () => jsonResponse(404, {}),
  });
  await assert.rejects(() => retryPublish(env, event, non302.fetcher, { sleep: non302.sleep }), /expected 302/);

  const log403 = mock({ [logUrl]: () => textResponse(403, 'denied') });
  await assert.rejects(() => retryPublish(env, event, log403.fetcher, { sleep: log403.sleep }), /HTTP 403/);

  let logAttempts = 0;
  const logRetry = mock({
    [logUrl]: () => {
      logAttempts += 1;
      return logAttempts === 1 ? textResponse(503, 'busy') : textResponse(200, rekorLog);
    },
  });
  assert.equal((await retryPublish(env, event, logRetry.fetcher, { sleep: logRetry.sleep })).retried, true);
  assert.deepEqual(logRetry.delays, [1000]);
});

test('rejects invalid contexts, OIDC env vars, and invalid inputs', async () => {
  const { fetcher, sleep } = mock();
  const invalidCases = [
    [{ ...env, ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'secret' }, event, /OIDC/],
    [{ ...env, ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.invalid' }, event, /OIDC/],
    [{ ...env, GITHUB_WORKFLOW_REF: `${repo}/.github/workflows/publish-pypi.yml@refs/heads/main` }, event, /separate protected main workflow/],
    [{ ...env, GITHUB_WORKFLOW_REF: `${repo}/.github/workflows/retry-pypi.yml@refs/heads/topic` }, event, /separate protected main workflow/],
    [{ ...env, GITHUB_WORKFLOW_REF: 'Living-Proof-Labs/other/.github/workflows/retry-pypi.yml@refs/heads/main' }, event, /separate protected main workflow/],
    [{ ...env, GITHUB_REF: 'refs/heads/topic' }, event, /separate protected main workflow/],
    [{ ...env, GITHUB_REF_PROTECTED: 'false' }, event, /separate protected main workflow/],
    [{ ...env, GITHUB_EVENT_NAME: 'workflow_dispatch' }, event, /workflow_run/],
    [{ ...env, GH_TOKEN: '' }, event, /job token/],
    [{ ...env, GITHUB_RUN_ID: String(runId) }, event, /bot-dispatched/],
    [{ ...env, RETRY_MAX_ATTEMPTS: '1' }, event, /max-attempts/],
    [{ ...env, RETRY_MAX_ATTEMPTS: '4' }, event, /max-attempts/],
    [{ ...env, RETRY_SETTLE_SECONDS: '-1' }, event, /settle-seconds/],
    [{ ...env, RETRY_SETTLE_SECONDS: '01' }, event, /settle-seconds/],
    [{ ...env, RETRY_SETTLE_SECONDS: '1.5' }, event, /settle-seconds/],
    [{ ...env, RETRY_SETTLE_SECONDS: '301' }, event, /settle-seconds/],
    [{ ...env, RETRY_PREPARE_JOB: 'publish', RETRY_PUBLISH_JOB: 'publish' }, event, /distinct/],
    [{ ...env, RETRY_PREPARE_JOB: 'bad\njob' }, event, /distinct/],
    [{ ...env, RETRY_DISTRIBUTION: '' }, event, /distribution/],
    [{ ...env, RETRY_DISTRIBUTION: '-bad' }, event, /distribution/],
    [{ ...env, RETRY_DISTRIBUTION: 'bad-' }, event, /distribution/],
    [{ ...env, RETRY_DISTRIBUTION: 'a'.repeat(101) }, event, /distribution/],
    [{ ...env, RETRY_DISTRIBUTION: '../bad' }, event, /distribution/],
    [env, { ...event, action: 'requested' }, /workflow_run/],
    [env, { ...event, workflow_run: { ...publishRun, actor: { login: 'someone' } } }, /bot-dispatched/],
    [env, { ...event, workflow_run: { ...publishRun, event: 'push' } }, /bot-dispatched/],
    [env, { ...event, workflow_run: { ...publishRun, path: '.github/workflows/other.yml' } }, /bot-dispatched/],
    [env, { ...event, workflow_run: { ...publishRun, head_branch: 'topic' } }, /bot-dispatched/],
    [env, { ...event, workflow_run: { ...publishRun, head_repository: { ...repository, id: 9999 } } }, /bot-dispatched/],
    [env, { ...event, workflow_run: { ...publishRun, status: 'in_progress' } }, /failed/],
    [env, { ...event, workflow_run: { ...publishRun, conclusion: 'success' } }, /failed/],
    [env, { ...event, workflow_run: { ...publishRun, display_title: 'Manual run' } }, /run title/],
    [env, { ...event, workflow_run: { ...publishRun, display_title: `PyPI v01.2.3 @ ${sha}` } }, /run title/],
    [env, { ...event, workflow_run: { ...publishRun, display_title: `PyPI v1.2.3-rc1 @ ${sha}` } }, /run title/],
    [env, { ...event, workflow_run: { ...publishRun, display_title: `PyPI v1.2.3 @ ${sha} (0:1)` } }, /run title/],
    [env, { ...event, workflow_run: { ...publishRun, display_title: `PyPI v1.2.3 @ ${sha} (1:0)` } }, /run title/],
    [env, { ...event, workflow_run: { ...publishRun, display_title: `PyPI v1.2.3 @ ${'A'.repeat(40)}` } }, /run title/],
    [env, { ...event, workflow_run: { ...publishRun, display_title: `PyPI v0.0.0 @ ${sha}` } }, /invalid release tag/],
    [env, { ...event, workflow_run: { ...publishRun, display_title: `PyPI v${'1'.repeat(63)}.0.0 @ ${sha}` } }, /invalid release tag/],
    [env, { ...event, repository: { ...repository, fork: true } }, /non-fork/],
    [env, { ...event, repository: { ...repository, private: true, visibility: 'private' } }, /public/],
  ];
  for (const [e, ev, pattern] of invalidCases) {
    await assert.rejects(() => retryPublish(e, ev, fetcher, { sleep }), pattern);
  }
});

test('rejects private repo on live check, incomplete job list, bad release, deep tag, and diverged compare', async () => {
  const privateLive = mock({ [`${apiOrigin}${prefix}`]: () => jsonResponse(200, { ...repository, visibility: 'internal' }) });
  await assert.rejects(() => retryPublish(env, event, privateLive.fetcher, { sleep: privateLive.sleep }), /still public/);

  const incomplete = mock({
    [`${apiOrigin}${prefix}/actions/runs/${runId}/attempts/1/jobs`]: () => jsonResponse(200, { total_count: 3, jobs: jobs.jobs }),
  });
  await assert.rejects(() => retryPublish(env, event, incomplete.fetcher, { sleep: incomplete.sleep }), /complete job list/);

  for (const badRelease of [
    { ...release, immutable: false },
    { ...release, draft: true },
    { ...release, prerelease: true },
    { ...release, tag_name: 'v9.9.9' },
    { ...release, published_at: 'invalid' },
  ]) {
    const m = mock({ [`${apiOrigin}${prefix}/releases/tags/${tag}`]: () => jsonResponse(200, badRelease) });
    await assert.rejects(() => retryPublish(env, event, m.fetcher, { sleep: m.sleep }), /immutable/);
  }

  const wrongCommit = mock({
    [`${apiOrigin}${prefix}/git/ref/tags/${tag}`]: () => jsonResponse(200, { ref: `refs/tags/${tag}`, object: { type: 'commit', sha: 'd'.repeat(40) } }),
  });
  await assert.rejects(() => retryPublish(env, event, wrongCommit.fetcher, { sleep: wrongCommit.sleep }), /different commit/);

  const deepTag = mock({
    [`${apiOrigin}${prefix}/git/ref/tags/${tag}`]: () => jsonResponse(200, { ref: `refs/tags/${tag}`, object: { type: 'tag', sha: annotation } }),
    [`${apiOrigin}${prefix}/git/tags/${annotation}`]: () => jsonResponse(200, { sha: annotation, object: { type: 'tag', sha: annotation } }),
  });
  await assert.rejects(() => retryPublish(env, event, deepTag.fetcher, { sleep: deepTag.sleep }), /resolve to a commit/);

  const aheadRun = { ...publishRun, head_sha: head };
  const diverged = mock({
    [`${apiOrigin}${prefix}/actions/runs/${runId}`]: () => jsonResponse(200, aheadRun),
    [`${apiOrigin}${prefix}/actions/runs/${runId}/attempts/1`]: () => jsonResponse(200, aheadRun),
    [`${apiOrigin}${prefix}/actions/runs/${runId}/attempts/1/jobs`]: () => jsonResponse(200, {
      total_count: 2, jobs: jobs.jobs.map(job => ({ ...job, head_sha: head })),
    }),
    [`${apiOrigin}${prefix}/compare/${sha}...${head}`]: () => jsonResponse(200, { status: 'diverged', merge_base_commit: { sha: 'd'.repeat(40) } }),
  });
  await assert.rejects(() => retryPublish(env, { ...event, workflow_run: aheadRun }, diverged.fetcher, { sleep: diverged.sleep }), /ancestor/);
});

test('action.yml refuses OIDC env vars, pins setup-node, and does not nest PyPA publisher', async () => {
  const { parse } = await import('../node_modules/yaml/dist/index.js');
  const action = parse(await readFile(resolve('.github/actions/retry-pypi/action.yml'), 'utf8'));
  assert.equal(action.runs.using, 'composite');
  assert.equal(action.runs.steps.length, 3);
  assert.match(action.runs.steps[0].run, /ACTIONS_ID_TOKEN_REQUEST_TOKEN/);
  assert.match(action.runs.steps[0].run, /ACTIONS_ID_TOKEN_REQUEST_URL/);
  assert.match(action.runs.steps[1].uses, /^actions\/setup-node@[0-9a-f]{40}$/);
  assert.equal(action.runs.steps[2].run, 'node "$RETRY_ACTION_PATH/retry.mjs"');
  assert.ok(!JSON.stringify(action).includes('gh-action-pypi-publish'));
});

test('formatOutputs sanitizes control characters and newlines', () => {
  const formatted = formatOutputs({
    retried: false,
    reason: 'Another job ("bad\r\nretried=true\njob") failed\x00here',
    runUrl: `${runUrl}\r\nextra=1`,
  });
  assert.equal(formatted.output, `retried=false\nreason=Another job ("bad retried=true job") failed here\nrun-url=${runUrl}extra=1\n`);
  assert.equal(formatted.output.trim().split('\n').length, 3);
  assert.equal(formatted.summary.trim().includes('\n'), false);
});

test('CLI entry exits nonzero and leaves outputs empty on invalid event', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'retry-pypi-cli-'));
  const eventPath = join(dir, 'event.json');
  const outPath = join(dir, 'output.txt');
  const sumPath = join(dir, 'summary.md');
  try {
    await writeFile(eventPath, JSON.stringify({ ...event, workflow_run: { ...publishRun, actor: { login: 'not-bot' } } }));
    await writeFile(outPath, '');
    await writeFile(sumPath, '');
    await assert.rejects(
      () => execFileAsync(process.execPath, ['.github/actions/retry-pypi/retry.mjs'], {
        env: { ...process.env, ...env, GITHUB_EVENT_PATH: eventPath, GITHUB_OUTPUT: outPath, GITHUB_STEP_SUMMARY: sumPath },
      }),
      error => error.code === 1 && /bot-dispatched/.test(error.stderr),
    );
    assert.equal(await readFile(outPath, 'utf8'), '');
    assert.equal(await readFile(sumPath, 'utf8'), '');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('docs/rekor-5xx-retry.md example workflow keeps permissions isolated and parses', async () => {
  const { parse } = await import('../node_modules/yaml/dist/index.js');
  const doc = await readFile('docs/rekor-5xx-retry.md', 'utf8');
  const yamlBlock = doc.split('```yaml\n')[1].split('```')[0];
  const workflow = parse(yamlBlock);
  assert.deepEqual(workflow.permissions, {});
  assert.equal(workflow.concurrency.group, 'retry-pypi-${{ github.event.workflow_run.id }}');
  assert.equal(workflow.concurrency['cancel-in-progress'], false);
  const retryJob = workflow.jobs.retry;
  assert.deepEqual(retryJob.permissions, { actions: 'write', contents: 'read' });
  assert.equal(retryJob.environment, undefined);
  assert.equal(retryJob['timeout-minutes'], 10);
  assert.match(retryJob.if, /github\.ref_protected/);
  assert.match(retryJob.if, /head_repository\.id == github\.repository_id/);
  assert.ok(!retryJob.steps.some(step => step.uses?.includes('checkout') || step.uses?.includes('gh-action-pypi-publish')));
  assert.match(retryJob.steps[0].uses, /^Living-Proof-Labs\/pypi-action\/\.github\/actions\/retry-pypi@/);
});
