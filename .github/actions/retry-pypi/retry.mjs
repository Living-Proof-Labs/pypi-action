// SPDX-License-Identifier: Apache-2.0
import { appendFile, readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const SHA = /^[a-f0-9]{40}$/;
const POSITIVE_ID = /^[1-9][0-9]*$/;
const MAIN = 'refs/heads/main';
const REPO = /^Living-Proof-Labs\/[\da-z][\da-z._-]*$/i;
const PUBLISH_WORKFLOW = '.github/workflows/publish-pypi.yml';
const DIST_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const NORMALIZED_DIST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const JOB_NAME = /^[^\u0000-\u001f\u007f]{1,100}$/u;
const RUN_TITLE = /^PyPI (v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)) @ ([a-f0-9]{40})(?: \([1-9][0-9]*:[1-9][0-9]*\))?$/;
const RELEASE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const ALLOWED_LOG_HOST = /\.(?:blob\.core\.windows\.net|actions\.githubusercontent\.com)$/i;
const ANSI_ESCAPE = /\u001b\[[0-9;]*[A-Za-z]/g;
const REKOR_5XX = /RekorClientError:\s*Rekor returned an (?:unknown )?error with HTTP 50[0234]\b/;
const DISALLOWED_LOG_MARKERS = [
  /Uploading distributions to\b/i,
  /\bFile already exists\b/i,
  /\binvalid-publisher\b/i,
  /\bUpload failed\b/i,
  /\bHTTPError:\s*[45]\d\d\b/i,
  /\b400 Bad Request\b/i,
  /\b401 Unauthorized\b/i,
  /\b403 Forbidden\b/i,
  /\b409 Conflict\b/i,
  /\b429 Too Many Requests\b/i,
  /\bDistribution set differs\b/i,
  /\bDistribution is not the verified regular file\b/i,
];
const GET_RETRY_DELAYS_MS = [1000, 2000, 4000];
const MAX_LOG_BYTES = 2 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 15_000;

function requireValue(ok, message) {
  if (!ok) throw new Error(message);
}

function matchesRepository(repository, repo, repoId) {
  return repository?.full_name === repo && String(repository.id) === repoId &&
    repository.fork === false && repository.default_branch === 'main';
}

function normalizeDistribution(name) {
  requireValue(typeof name === 'string' && name.length <= 100 && DIST_NAME.test(name),
    'distribution must be a valid Python package name.');
  const normalized = name.toLowerCase().replace(/[-_.]+/g, '-');
  requireValue(NORMALIZED_DIST.test(normalized), 'distribution failed PEP 503 normalization.');
  return normalized;
}

function parseIntegerInRange(raw, label, min, max, defaultValue) {
  const text = raw === undefined || raw === '' ? String(defaultValue) : String(raw).trim();
  requireValue(/^(?:0|[1-9][0-9]*)$/.test(text), `${label} must be an integer between ${min} and ${max}.`);
  const value = Number(text);
  requireValue(Number.isSafeInteger(value) && value >= min && value <= max,
    `${label} must be an integer between ${min} and ${max}.`);
  return value;
}

function matchesPublishRun(run, repo, repoId) {
  return run?.event === 'workflow_dispatch' &&
    run.path === PUBLISH_WORKFLOW &&
    run.head_branch === 'main' &&
    String(run.head_repository?.id) === repoId &&
    run.head_repository?.full_name === repo &&
    run.actor?.login === 'github-actions[bot]' &&
    typeof run.display_title === 'string' &&
    SHA.test(run.head_sha ?? '');
}

function parseRunTitle(title) {
  const match = RUN_TITLE.exec(title ?? '');
  requireValue(Boolean(match), 'publish-pypi.yml run title must match "PyPI vX.Y.Z @ <sha>" (with optional attempt suffix).');
  const [, tag, sourceSha] = match;
  requireValue(tag.length <= 64 && tag !== 'v0.0.0', 'Run title contains an invalid release tag.');
  return { tag, version: tag.slice(1), sourceSha };
}

function fromContext(env, event) {
  const {
    GITHUB_REPOSITORY: repo,
    GITHUB_REPOSITORY_ID: repoId,
    GITHUB_REF: ref,
    GITHUB_REF_PROTECTED: protectedRef,
    GITHUB_WORKFLOW_REF: workflowRef,
    GITHUB_EVENT_NAME: eventName,
    GITHUB_RUN_ID: currentRunId,
    RETRY_DISTRIBUTION: rawDistribution,
    RETRY_PREPARE_JOB: prepareJob = 'prepare',
    RETRY_PUBLISH_JOB: publishJob = 'publish',
    RETRY_MAX_ATTEMPTS: rawMaxAttempts,
    RETRY_SETTLE_SECONDS: rawSettleSeconds,
    GH_TOKEN: token,
  } = env;

  requireValue(!Object.hasOwn(env, 'ACTIONS_ID_TOKEN_REQUEST_TOKEN') &&
    !Object.hasOwn(env, 'ACTIONS_ID_TOKEN_REQUEST_URL'),
  'Run retry-pypi outside any job with OIDC credentials.');
  const repository = event.repository;
  requireValue(REPO.test(repo ?? '') && POSITIVE_ID.test(repoId ?? '') &&
    matchesRepository(repository, repo, repoId),
  'Retry requires a non-fork Living Proof Labs repository with main as its default branch.');
  requireValue(repository.private === false &&
    (repository.visibility === 'public' ||
      (eventName === 'workflow_run' && !Object.hasOwn(repository, 'visibility'))),
  'Retry requires an explicitly public repository event.');
  requireValue(ref === MAIN && protectedRef === 'true' &&
    workflowRef?.startsWith(`${repo}/.github/workflows/`) && workflowRef.endsWith(`@${MAIN}`) &&
    workflowRef !== `${repo}/${PUBLISH_WORKFLOW}@${MAIN}`,
  'Retry must run from a separate protected main workflow, not inside publish-pypi.yml.');
  requireValue(eventName === 'workflow_run' && event.action === 'completed' &&
    POSITIVE_ID.test(currentRunId ?? '') && Boolean(token),
  'Retry requires a completed workflow_run event and the job token.');

  const run = event.workflow_run;
  const runId = String(run?.id);
  const attempt = String(run?.run_attempt);
  requireValue(POSITIVE_ID.test(runId) && runId !== currentRunId && POSITIVE_ID.test(attempt) &&
    run.status === 'completed' && run.conclusion === 'failure' &&
    matchesPublishRun(run, repo, repoId),
  'Retry requires a failed, completed, bot-dispatched publish-pypi.yml run on main in the same repository.');

  const { tag, version, sourceSha } = parseRunTitle(run.display_title);
  const distribution = normalizeDistribution(rawDistribution);
  requireValue(JOB_NAME.test(prepareJob) && JOB_NAME.test(publishJob) && prepareJob !== publishJob,
    'prepare-job and publish-job must be distinct, non-empty job names.');
  const maxAttempts = parseIntegerInRange(rawMaxAttempts, 'max-attempts', 2, 3, 2);
  const settleSeconds = parseIntegerInRange(rawSettleSeconds, 'settle-seconds', 0, 300, 30);

  return {
    repo,
    repoId,
    token,
    runId,
    attempt,
    title: run.display_title,
    tag,
    version,
    sourceSha,
    headSha: run.head_sha,
    distribution,
    prepareJob,
    publishJob,
    maxAttempts,
    settleSeconds,
    runUrl: `https://github.com/${repo}/actions/runs/${runId}`,
  };
}

function sleepFor(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isRetryable5xx(status) {
  return status >= 500 && status <= 599;
}

function makeGitHubRequest(fetcher, repo, token, sleep) {
  return async function request(path, { method = 'GET', body, expectedStatus = 200, redirect = 'error' } = {}) {
    let response;
    for (let retry = 0; ; retry++) {
      try {
        response = await fetcher(`https://api.github.com/repos/${repo}${path}`, {
          method,
          redirect,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          headers: {
            Accept: 'application/vnd.github+json',
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            'X-GitHub-Api-Version': '2026-03-10',
          },
          body: body ? JSON.stringify(body) : undefined,
        });
      } catch {
        throw new Error(`GitHub ${method} failed before a response. Inspect the publish run and PyPI before retrying.`);
      }
      if (method !== 'GET' || !isRetryable5xx(response.status) || retry >= GET_RETRY_DELAYS_MS.length) break;
      await response.body?.cancel?.();
      await sleep(GET_RETRY_DELAYS_MS[retry]);
    }
    requireValue(response.status === expectedStatus,
      `GitHub ${method} ${path || '/'} returned HTTP ${response.status} (expected ${expectedStatus}).`);
    return response;
  };
}

async function readBoundedText(response, maxBytes) {
  const lengthHeader = response.headers?.get?.('content-length');
  if (lengthHeader !== null && lengthHeader !== undefined && /^\d+$/.test(lengthHeader)) {
    if (Number(lengthHeader) > maxBytes) {
      await response.body?.cancel?.();
      return { tooLarge: true, text: '' };
    }
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) return { tooLarge: true, text: '' };
    return { tooLarge: false, text };
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return { tooLarge: true, text: '' };
    }
    chunks.push(value);
  }
  return { tooLarge: false, text: Buffer.concat(chunks.map(chunk => Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength))).toString('utf8') };
}

function validateLogRedirect(location) {
  requireValue(typeof location === 'string' && location.length > 0, 'GitHub job log redirect did not include a Location header.');
  let parsed;
  try {
    parsed = new URL(location);
  } catch {
    throw new Error('GitHub job log redirect returned an invalid URL.');
  }
  requireValue(parsed.protocol === 'https:' && parsed.username === '' && parsed.password === '' &&
    parsed.port === '' && ALLOWED_LOG_HOST.test(parsed.hostname),
  `Refusing unexpected job log redirect host: ${parsed.hostname}`);
  return parsed.href;
}

async function fetchPublishJobLog(request, fetcher, jobId, sleep) {
  const redirectResponse = await request(`/actions/jobs/${jobId}/logs`, {
    expectedStatus: 302,
    redirect: 'manual',
  });
  const targetUrl = validateLogRedirect(redirectResponse.headers?.get?.('location'));
  let response;
  for (let retry = 0; ; retry++) {
    try {
      // Never forward the GitHub token to the pre-signed log storage host.
      response = await fetcher(targetUrl, {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new Error('Failed to download publish job log before a response.');
    }
    if (!isRetryable5xx(response.status) || retry >= GET_RETRY_DELAYS_MS.length) break;
    await response.body?.cancel?.();
    await sleep(GET_RETRY_DELAYS_MS[retry]);
  }
  requireValue(response.status === 200, `Publish job log download returned HTTP ${response.status}.`);
  return readBoundedText(response, MAX_LOG_BYTES);
}

export function classifyPublishLog(rawLog) {
  const clean = rawLog.replace(ANSI_ESCAPE, '');
  if (!REKOR_5XX.test(clean)) {
    return { eligible: false, reason: 'Publish job log did not match a transient Sigstore Rekor 5xx error.' };
  }
  for (const pattern of DISALLOWED_LOG_MARKERS) {
    if (pattern.test(clean)) {
      return { eligible: false, reason: `Publish job log matched a non-retryable marker (${pattern}); inspect manually.` };
    }
  }
  return { eligible: true, reason: 'Matched transient Sigstore Rekor 5xx error before upload.' };
}

async function checkPyPiVersionAbsent(fetcher, distribution, version, sleep) {
  const url = `https://pypi.org/pypi/${distribution}/${version}/json`;
  let response;
  for (let retry = 0; ; retry++) {
    try {
      response = await fetcher(url, {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: {
          Accept: 'application/json',
          'Cache-Control': 'no-cache',
          Pragma: 'no-cache',
        },
      });
    } catch {
      throw new Error('PyPI JSON API request failed before a response; treating version state as unknown.');
    }
    if (!isRetryable5xx(response.status) || retry >= GET_RETRY_DELAYS_MS.length) break;
    await response.body?.cancel?.();
    await sleep(GET_RETRY_DELAYS_MS[retry]);
  }
  const mediaType = (response.headers?.get?.('content-type') ?? '').split(';', 1)[0].trim().toLowerCase();
  if (response.status === 404) {
    requireValue(mediaType === 'application/json', 'PyPI returned a non-JSON 404 response; treating version state as unknown.');
    const body = await response.json();
    requireValue(body?.message === 'Not Found', 'PyPI returned an unexpected 404 payload; treating version state as unknown.');
    return { absent: true, detail: 'HTTP 404 Not Found' };
  }
  if (response.status === 200) {
    requireValue(mediaType === 'application/json', 'PyPI returned a non-JSON 200 response; treating version state as unknown.');
    const body = await response.json();
    const matchesName = typeof body?.info?.name === 'string' &&
      DIST_NAME.test(body.info.name) &&
      normalizeDistribution(body.info.name) === distribution;
    requireValue(body && typeof body === 'object' && Array.isArray(body.urls) &&
      body.info?.version === version && matchesName,
      'PyPI returned an unexpected version payload; treating version state as unknown.');
    if (body.urls.length === 0) {
      return { absent: true, detail: 'HTTP 200 with zero uploaded files' };
    }
    return { absent: false, fileCount: body.urls.length };
  }
  throw new Error(`PyPI JSON API returned HTTP ${response.status}; treating version state as unknown.`);
}

async function resolveReleaseCommit(request, tag) {
  const ref = await (await request(`/git/ref/tags/${tag}`)).json();
  requireValue(ref.ref === `refs/tags/${tag}`, 'GitHub returned a different release tag.');
  let object = ref.object;
  for (let depth = 0; object?.type === 'tag' && depth < 4; depth++) {
    requireValue(SHA.test(object.sha ?? ''), 'GitHub returned an invalid annotated tag.');
    const annotation = await (await request(`/git/tags/${object.sha}`)).json();
    requireValue(annotation.sha === object.sha, 'GitHub returned a different annotated tag.');
    object = annotation.object;
  }
  requireValue(object?.type === 'commit' && SHA.test(object.sha ?? ''), 'The release tag did not resolve to a commit.');
  return object.sha;
}

function isSameFailedAttempt(run, ctx) {
  return String(run?.id) === ctx.runId &&
    String(run.run_attempt) === ctx.attempt &&
    run.head_sha === ctx.headSha &&
    run.status === 'completed' &&
    run.conclusion === 'failure' &&
    run.display_title === ctx.title &&
    matchesPublishRun(run, ctx.repo, ctx.repoId);
}

function belongsToAttempt(job, ctx) {
  return String(job?.run_id) === ctx.runId &&
    String(job?.run_attempt) === ctx.attempt &&
    job?.head_sha === ctx.headSha;
}

export async function retryPublish(env, event, fetcher = globalThis.fetch, { sleep = sleepFor } = {}) {
  const ctx = fromContext(env, event);
  const request = makeGitHubRequest(fetcher, ctx.repo, ctx.token, sleep);

  const repository = await (await request('')).json();
  requireValue(matchesRepository(repository, ctx.repo, ctx.repoId) &&
    repository.visibility === 'public' && repository.private === false,
  'GitHub must confirm the same repository is still public before retrying.');

  const latestBefore = await (await request(`/actions/runs/${ctx.runId}`)).json();
  if (!isSameFailedAttempt(latestBefore, ctx)) {
    return { retried: false, reason: 'Run state changed or a newer attempt already exists.', runUrl: ctx.runUrl };
  }
  if (Number(ctx.attempt) >= ctx.maxAttempts) {
    return {
      retried: false,
      reason: `Attempt ${ctx.attempt} reached max-attempts (${ctx.maxAttempts}); not rerunning automatically.`,
      runUrl: ctx.runUrl,
    };
  }

  const attemptPath = `/actions/runs/${ctx.runId}/attempts/${ctx.attempt}`;
  const attemptRun = await (await request(attemptPath)).json();
  requireValue(isSameFailedAttempt(attemptRun, ctx),
    'GitHub did not confirm the exact failed publish-pypi.yml attempt.');

  const jobsPayload = await (await request(`${attemptPath}/jobs?per_page=100`)).json();
  requireValue(Array.isArray(jobsPayload?.jobs) && jobsPayload.total_count === jobsPayload.jobs.length,
    'GitHub did not return a complete job list for the failed attempt.');

  const prepareJobs = jobsPayload.jobs.filter(job => job?.name === ctx.prepareJob);
  const publishJobs = jobsPayload.jobs.filter(job => job?.name === ctx.publishJob);
  if (prepareJobs.length !== 1 || !belongsToAttempt(prepareJobs[0], ctx) ||
    prepareJobs[0].status !== 'completed' || prepareJobs[0].conclusion !== 'success') {
    return {
      retried: false,
      reason: `Required prepare job "${ctx.prepareJob}" did not succeed exactly once in attempt ${ctx.attempt}.`,
      runUrl: ctx.runUrl,
    };
  }
  if (publishJobs.length !== 1 || !belongsToAttempt(publishJobs[0], ctx) ||
    publishJobs[0].status !== 'completed' || publishJobs[0].conclusion !== 'failure') {
    return {
      retried: false,
      reason: `Publish job "${ctx.publishJob}" did not fail exactly once in attempt ${ctx.attempt}.`,
      runUrl: ctx.runUrl,
    };
  }
  const otherBadJob = jobsPayload.jobs.find(job =>
    job?.name !== ctx.prepareJob && job?.name !== ctx.publishJob &&
    (!belongsToAttempt(job, ctx) || job?.status !== 'completed' || !['success', 'skipped'].includes(job?.conclusion)));
  if (otherBadJob) {
    return {
      retried: false,
      reason: `Another job ("${otherBadJob.name}") did not complete cleanly; not rerunning automatically.`,
      runUrl: ctx.runUrl,
    };
  }

  const publishJobId = String(publishJobs[0].id);
  requireValue(POSITIVE_ID.test(publishJobId), 'GitHub returned an invalid publish job ID.');

  const log = await fetchPublishJobLog(request, fetcher, publishJobId, sleep);
  if (log.tooLarge) {
    return {
      retried: false,
      reason: `Publish job log exceeded ${MAX_LOG_BYTES} bytes; inspect manually before retrying.`,
      runUrl: ctx.runUrl,
    };
  }
  const classification = classifyPublishLog(log.text);
  if (!classification.eligible) {
    return { retried: false, reason: classification.reason, runUrl: ctx.runUrl };
  }

  const release = await (await request(`/releases/tags/${ctx.tag}`)).json();
  requireValue(release.tag_name === ctx.tag && release.immutable === true &&
    release.draft === false && release.prerelease === false &&
    RELEASE_TIME.test(release.published_at ?? ''),
  'The exact GitHub release must be public, stable, and immutable.');
  requireValue(await resolveReleaseCommit(request, ctx.tag) === ctx.sourceSha,
    'The immutable release tag points to a different commit.');
  if (ctx.sourceSha !== attemptRun.head_sha) {
    const comparison = await (await request(`/compare/${ctx.sourceSha}...${attemptRun.head_sha}`)).json();
    requireValue(comparison.status === 'ahead' && comparison.merge_base_commit?.sha === ctx.sourceSha,
      'The release source is not an ancestor of the publish workflow commit.');
  }

  if (ctx.settleSeconds > 0) {
    await sleep(ctx.settleSeconds * 1000);
  }

  const pypiState = await checkPyPiVersionAbsent(fetcher, ctx.distribution, ctx.version, sleep);
  if (!pypiState.absent) {
    return {
      retried: false,
      reason: `PyPI already lists ${pypiState.fileCount} file(s) for ${ctx.distribution} ${ctx.version}; inspect PyPI before recovery.`,
      runUrl: ctx.runUrl,
    };
  }

  const latestAfter = await (await request(`/actions/runs/${ctx.runId}`)).json();
  if (!isSameFailedAttempt(latestAfter, ctx)) {
    return { retried: false, reason: 'Run state changed during PyPI check; skipping duplicate rerun.', runUrl: ctx.runUrl };
  }

  // Never retry the rerun POST. If it fails or times out, inspect the run before acting.
  await request(`/actions/runs/${ctx.runId}/rerun-failed-jobs`, {
    method: 'POST',
    body: {},
    expectedStatus: 201,
  });

  return {
    retried: true,
    reason: `Requested rerun of failed job "${ctx.publishJob}" (attempt ${ctx.attempt} -> ${Number(ctx.attempt) + 1}) after confirming transient Rekor 5xx and PyPI ${pypiState.detail}.`,
    runUrl: ctx.runUrl,
  };
}

export function formatOutputs({ retried, reason, runUrl }) {
  const safeReason = String(reason).replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ').trim();
  const safeUrl = String(runUrl).replace(/[\r\n\u0000-\u001f\u007f]+/g, '');
  const summary = `PyPI retry ${retried ? 'requested' : 'skipped'}: ${safeReason} (${safeUrl})`;
  return {
    output: `retried=${Boolean(retried)}\nreason=${safeReason}\nrun-url=${safeUrl}\n`,
    summary: `${summary}\n`,
    logLine: summary,
  };
}

async function main() {
  const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const result = await retryPublish(process.env, event);
  const { output, summary, logLine } = formatOutputs(result);
  await appendFile(process.env.GITHUB_OUTPUT, output);
  await appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
  console.log(logLine);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
