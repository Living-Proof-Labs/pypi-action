// SPDX-License-Identifier: Apache-2.0
import { appendFile, readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const SHA = /^[a-f0-9]{40}$/;
const TAG = /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const POSITIVE_ID = /^[1-9][0-9]*$/;
const MAIN = 'refs/heads/main';
const REPO = /^Living-Proof-Labs\/[\da-z][\da-z._-]*$/i;
const WORKFLOW = 'publish-pypi.yml';
const RELEASE_WORKFLOW = '.github/workflows/release.yml';
const DOCS_WORKFLOW = '.github/workflows/docs.yml';
const VERIFY_WORKFLOW = '.github/workflows/verify.yml';
const RELAY_WORKFLOW = '.github/workflows/dispatch-pypi.yml';
const TERMINAL_RELEASE = new Set(['success', 'failure']);
const JOB_NAME = /^[^\u0000-\u001f\u007f]{1,100}$/u;
const RELEASE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

function requireValue(ok, message) {
  if (!ok) throw new Error(message);
}

function matchesRepository(repository, repo, repoId) {
  return repository?.full_name === repo && String(repository.id) === repoId &&
    repository.fork === false && repository.default_branch === 'main';
}

function fromContext(env, event) {
  const { GITHUB_REPOSITORY: repo, GITHUB_REPOSITORY_ID: repoId,
    GITHUB_REF: ref, GITHUB_REF_PROTECTED: protectedRef, GITHUB_SHA: head,
    GITHUB_WORKFLOW_REF: workflowRef, GITHUB_EVENT_NAME: eventName, GITHUB_RUN_ID: runId,
    DISPATCH_TAG: tag, DISPATCH_SOURCE_SHA: sourceSha, DISPATCH_SOURCE_EVENT: sourceEvent = 'standard',
    DISPATCH_REQUIRED_JOBS: requiredJobsText = '', GH_TOKEN: token } = env;
  const repository = event.repository;
  requireValue(REPO.test(repo ?? '') && POSITIVE_ID.test(repoId ?? '') &&
    matchesRepository(repository, repo, repoId),
  'Dispatch requires a non-fork Living Proof Labs repository with main as its default branch.');
  // GitHub's workflow_run repository schema permits omitting visibility. The
  // current repository endpoint below must report it for every event.
  requireValue(repository.private === false &&
    (repository.visibility === 'public' ||
      (eventName === 'workflow_run' && !Object.hasOwn(repository, 'visibility'))),
  'Dispatch requires an explicitly public repository event.');
  requireValue(ref === MAIN && protectedRef === 'true' &&
    workflowRef?.startsWith(`${repo}/.github/workflows/`) && workflowRef.endsWith(`@${MAIN}`),
  'Dispatch requires the protected main workflow in the calling repository.');
  requireValue(TAG.test(tag ?? '') && tag.length <= 64 && tag !== 'v0.0.0' &&
    SHA.test(sourceSha ?? '') && SHA.test(head ?? '') && POSITIVE_ID.test(runId ?? '') && token,
  'Dispatch requires a stable vX.Y.Z tag, an exact source SHA, and the job token.');
  let senderAttempt;
  if (sourceEvent === 'push-attempt') {
    senderAttempt = env.GITHUB_RUN_ATTEMPT;
    requireValue(eventName === 'push' && POSITIVE_ID.test(senderAttempt ?? ''),
      'Attempt-bound dispatch requires a main push and its positive GITHUB_RUN_ATTEMPT.');
  }
  let verifyAttempt;
  if (sourceEvent === 'verify-attempt') {
    senderAttempt = env.GITHUB_RUN_ATTEMPT;
    const { workflow_run: verify } = event;
    const id = String(verify?.id);
    const attempt = String(verify?.run_attempt);
    requireValue(eventName === 'workflow_run' &&
      workflowRef === `${repo}/${DOCS_WORKFLOW}@${MAIN}` &&
      POSITIVE_ID.test(senderAttempt ?? '') && POSITIVE_ID.test(id) && id !== runId &&
      POSITIVE_ID.test(attempt) && verify.status === 'completed',
    'Verify-attempt dispatch requires the protected docs.yml assembly attempt and a distinct completed Verify attempt.');
    verifyAttempt = { id, attempt };
  }
  const requiredJobs = parseRequiredJobs(requiredJobsText);
  let releaseAttempt;
  let verifyJobs;
  if (sourceEvent === 'split-release') {
    const run = event.workflow_run;
    const id = String(run?.id);
    const attempt = String(run?.run_attempt);
    requireValue(eventName === 'workflow_run' && event.action === 'completed' &&
      workflowRef === `${repo}/${RELAY_WORKFLOW}@${MAIN}` &&
      POSITIVE_ID.test(id) && POSITIVE_ID.test(attempt) &&
      matchesSplitRelease(run, repo, repoId, sourceSha),
    'Split dispatch requires the completed same-repository release.yml main attempt in dispatch-pypi.yml.');
    releaseAttempt = { id, attempt, conclusion: run.conclusion };
  } else if (!['standard', 'push-attempt', 'verify-attempt'].includes(sourceEvent)) {
    throw new Error('Dispatch source-event must be standard, push-attempt, verify-attempt, or split-release.');
  } else if (eventName === 'push') {
    requireValue(event.ref === MAIN && event.after === head && head === sourceSha &&
      event.deleted === false && event.forced === false,
    'The verified release source must be the exact ordinary main push.');
  } else if (eventName === 'workflow_run' && requiredJobs.length > 0) {
    // The release and package jobs decide, not the whole run: an unrelated job
    // (a docs deploy refused as stale) may fail the run after they succeeded.
    const verify = event.workflow_run;
    const id = String(verify?.id);
    const attempt = String(verify?.run_attempt);
    requireValue(event.action === 'completed' && POSITIVE_ID.test(id) && id !== runId &&
      POSITIVE_ID.test(attempt) && verify.status === 'completed' &&
      matchesVerify(verify, repo, repoId, sourceSha, TERMINAL_RELEASE),
    'Dispatch requires the same repository’s completed verify.yml main push at the exact release SHA, successful or failed.');
    verifyJobs = { id, attempt, conclusion: verify.conclusion, requiredJobs };
  } else if (eventName === 'workflow_run') {
    const verify = event.workflow_run;
    requireValue(event.action === 'completed' && matchesVerify(verify, repo, repoId, sourceSha),
    'Dispatch requires the same repository’s successful verify.yml main push at the exact release SHA.');
  } else {
    throw new Error('Only an ordinary main push or its successful verify.yml completion may dispatch PyPI.');
  }
  return { repo, repoId, tag, sourceSha, head, runId, token, releaseAttempt, senderAttempt, verifyAttempt, verifyJobs };
}

// DISPATCH_REQUIRED_JOBS: comma-separated exact job names. Empty keeps the
// original rule (the whole Verify run must be successful).
function parseRequiredJobs(text) {
  if (text.trim() === '') return [];
  const names = text.split(',').map(name => name.trim());
  requireValue(names.length <= 20 && names.every(name => JOB_NAME.test(name)) &&
    new Set(names).size === names.length,
  'required-jobs must be a comma-separated list of up to 20 distinct, non-empty job names.');
  return names;
}

const SUCCESS_ONLY = new Set(['success']);

function matchesVerify(run, repo, repoId, sourceSha, conclusions = SUCCESS_ONLY) {
  return run?.event === 'push' && run.path === VERIFY_WORKFLOW && conclusions.has(run.conclusion) &&
    run.head_branch === 'main' && run.head_sha === sourceSha &&
    String(run.head_repository?.id) === repoId && run.head_repository?.full_name === repo;
}

function matchesSplitRelease(run, repo, repoId, sourceSha) {
  return run?.event === 'workflow_run' && run.path === RELEASE_WORKFLOW &&
    run.status === 'completed' && TERMINAL_RELEASE.has(run.conclusion) &&
    run.head_branch === 'main' && run.head_sha === sourceSha &&
    String(run.head_repository?.id) === repoId && run.head_repository?.full_name === repo;
}

async function requireAssembly(request, releaseAttempt, repo, repoId, sourceSha, publishedAt) {
  const { id, attempt, conclusion } = releaseAttempt;
  const path = `/actions/runs/${id}/attempts/${attempt}`;
  const run = await request(path);
  requireValue(String(run?.id) === id && String(run.run_attempt) === attempt &&
    run.conclusion === conclusion && matchesSplitRelease(run, repo, repoId, sourceSha),
  'GitHub did not confirm the exact completed split release workflow attempt.');
  const list = await request(`${path}/jobs?per_page=100`);
  requireValue(Array.isArray(list?.jobs) && list.total_count === list.jobs.length,
    'GitHub did not return a complete split release attempt jobs list.');
  const assembly = list.jobs.filter(job => job?.name === 'assemble');
  const job = assembly[0];
  requireValue(assembly.length === 1 && String(job.run_id) === id &&
    String(job.run_attempt) === attempt && job.head_sha === sourceSha &&
    job.status === 'completed' && job.conclusion === 'success' &&
    RELEASE_TIME.test(job.started_at ?? '') && RELEASE_TIME.test(job.completed_at ?? '') &&
    job.started_at <= publishedAt && publishedAt <= job.completed_at,
  'The split release must have been published during its exact successful assemble job.');
}

// The Verify run may have failed in a job that does not produce the release, so
// GitHub must confirm the exact attempt, and every required job in it must have
// succeeded for the same commit.
async function requireVerifyJobs(request, { id, attempt, conclusion, requiredJobs }, repo, repoId, sourceSha) {
  const path = `/actions/runs/${id}/attempts/${attempt}`;
  const run = await request(path);
  requireValue(String(run?.id) === id && String(run.run_attempt) === attempt &&
    run.status === 'completed' && run.conclusion === conclusion &&
    matchesVerify(run, repo, repoId, sourceSha, TERMINAL_RELEASE),
  'GitHub did not confirm the exact completed Verify main push attempt for this release.');
  const list = await request(`${path}/jobs?per_page=100`);
  requireValue(Array.isArray(list?.jobs) && list.total_count === list.jobs.length,
    'GitHub did not return a complete Verify attempt jobs list.');
  for (const name of requiredJobs) {
    const matches = list.jobs.filter(job => job?.name === name);
    const job = matches[0];
    requireValue(matches.length === 1 && String(job.run_id) === id &&
      String(job.run_attempt) === attempt && job.head_sha === sourceSha &&
      job.status === 'completed' && job.conclusion === 'success',
    `The required job "${name}" must have succeeded exactly once in the exact Verify attempt.`);
  }
}

// An idempotent GET that GitHub answers with a 5xx is retried with this backoff
// before the hand-off fails. The dispatch POST and any non-5xx answer never retry.
const GET_RETRY_DELAYS_MS = [1000, 2000, 4000];

function sleepFor(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function makeRequest(fetcher, repo, token, sleep) {
  return async function request(path, body) {
    const method = body ? 'POST' : 'GET';
    let response;
    for (let attempt = 0; ; attempt++) {
      try {
        response = await fetcher(`https://api.github.com/repos/${repo}${path}`, {
          method,
          redirect: 'error',
          signal: AbortSignal.timeout(15_000),
          headers: {
            Accept: 'application/vnd.github+json',
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            'X-GitHub-Api-Version': '2026-03-10',
          },
          body: body ? JSON.stringify(body) : undefined,
        });
      } catch {
        throw new Error(`GitHub ${method} failed before a response. Inspect PyPI runs before retrying a dispatch.`);
      }
      if (method !== 'GET' || response.status < 500 || response.status > 599 ||
        attempt >= GET_RETRY_DELAYS_MS.length) break;
      await sleep(GET_RETRY_DELAYS_MS[attempt]);
    }
    requireValue(response.status === 200, `GitHub ${method} returned HTTP ${response.status}. Inspect PyPI runs before retrying a dispatch.`);
    return response.json();
  };
}

async function releaseCommit(request, tag) {
  const ref = await request(`/git/ref/tags/${tag}`);
  requireValue(ref.ref === `refs/tags/${tag}`, 'GitHub returned a different release tag.');
  let object = ref.object;
  for (let depth = 0; object?.type === 'tag' && depth < 4; depth++) {
    requireValue(SHA.test(object.sha ?? ''), 'GitHub returned an invalid annotated tag.');
    const annotation = await request(`/git/tags/${object.sha}`);
    requireValue(annotation.sha === object.sha, 'GitHub returned a different annotated tag.');
    object = annotation.object;
  }
  requireValue(object?.type === 'commit' && SHA.test(object.sha ?? ''), 'The release tag did not resolve to a commit.');
  return object.sha;
}

async function previousRun(request, repoId, title, publishedAt) {
  // GitHub caps filtered workflow-run searches at 1,000 entries. If the cap
  // prevents proving there was no earlier dispatch, fail closed.
  for (let page = 1; page <= 10; page++) {
    const query = new URLSearchParams({
      event: 'workflow_dispatch', branch: 'main', created: `>=${publishedAt}`,
      per_page: '100', page: String(page),
    });
    const result = await request(`/actions/workflows/${WORKFLOW}/runs?${query}`);
    requireValue(Array.isArray(result.workflow_runs), 'GitHub returned an invalid PyPI run listing.');
    const match = result.workflow_runs.find(run => run.display_title === title &&
      run.actor?.login === 'github-actions[bot]' && run.event === 'workflow_dispatch' &&
      run.head_branch === 'main' && String(run.head_repository?.id) === repoId);
    if (match) return match.id;
    if (result.workflow_runs.length < 100) return undefined;
  }
  throw new Error('PyPI run search exceeded its limit. Inspect the receiver before dispatching.');
}

export async function dispatch(env, event, fetcher = globalThis.fetch, { sleep = sleepFor } = {}) {
  const { repo, repoId, tag, sourceSha, head, runId, token, releaseAttempt, senderAttempt, verifyAttempt,
    verifyJobs } = fromContext(env, event);
  const request = makeRequest(fetcher, repo, token, sleep);
  const repository = await request('');
  requireValue(matchesRepository(repository, repo, repoId) &&
    repository.visibility === 'public' && repository.private === false,
  'GitHub must confirm the same repository is still public before dispatch.');

  if (sourceSha !== head) {
    const comparison = await request(`/compare/${sourceSha}...${head}`);
    requireValue(comparison.status === 'ahead' && comparison.merge_base_commit?.sha === sourceSha,
      'The release source is not an ancestor of the protected main workflow commit.');
  }
  const release = await request(`/releases/tags/${tag}`);
  requireValue(release.tag_name === tag && release.immutable === true &&
    release.draft === false && release.prerelease === false &&
    RELEASE_TIME.test(release.published_at ?? ''),
  'The exact GitHub release must be public, stable, and immutable.');
  requireValue(await releaseCommit(request, tag) === sourceSha,
    'The immutable release tag points to a different commit.');

  if (releaseAttempt) {
    await requireAssembly(request, releaseAttempt, repo, repoId, sourceSha, release.published_at);
  }

  if (verifyJobs) {
    await requireVerifyJobs(request, verifyJobs, repo, repoId, sourceSha);
  }

  if (verifyAttempt) {
    // Verify authorized the assembly; its run and attempt never identify the assembled release.
    const { id, attempt } = verifyAttempt;
    const verify = await request(`/actions/runs/${id}/attempts/${attempt}`);
    requireValue(String(verify?.id) === id && String(verify.run_attempt) === attempt &&
      verify.status === 'completed' && matchesVerify(verify, repo, repoId, sourceSha),
    'GitHub did not confirm the exact completed Verify main push attempt for this release.');
  }

  const title = `PyPI ${tag} @ ${sourceSha}` + (senderAttempt ? ` (${runId}:${senderAttempt})` : '');
  let id = await previousRun(request, repoId, title, release.published_at);
  const existing = id !== undefined;
  if (!existing) {
    const inputs = { release_tag: tag, source_sha: sourceSha, release_run_id: runId };
    if (senderAttempt) inputs.release_run_attempt = senderAttempt;
    const receipt = await request(`/actions/workflows/${WORKFLOW}/dispatches`, {
      ref: 'main',
      inputs,
    });
    id = receipt.workflow_run_id;
  }
  requireValue(Number.isSafeInteger(id) && id > 0, 'GitHub did not return a verifiable PyPI run ID; inspect the receiver before retrying.');
  return { existing, runUrl: `https://github.com/${repo}/actions/runs/${id}` };
}

async function main() {
  const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const { existing, runUrl } = await dispatch(process.env, event);
  const summary = `PyPI workflow ${existing ? 'already exists' : 'queued'}: ${runUrl}`;
  await appendFile(process.env.GITHUB_OUTPUT, `run-url=${runUrl}\n`);
  await appendFile(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  console.log(summary);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
