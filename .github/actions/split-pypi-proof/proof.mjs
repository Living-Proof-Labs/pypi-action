// SPDX-License-Identifier: Apache-2.0
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const MAIN = 'refs/heads/main';
const TEST = '.github/workflows/test.yml';
const RELEASE = '.github/workflows/release.yml';
const RELAY = '.github/workflows/dispatch-pypi.yml';
const RECEIVER = '.github/workflows/publish-pypi.yml';
const ID = '[1-9][0-9]{0,19}';
const SHA = '[0-9a-f]{40}';
const DIGEST = 'sha256:[0-9a-f]{64}';
const TAG = 'v(?:0|[1-9][0-9]*)\\.(?:0|[1-9][0-9]*)\\.(?:0|[1-9][0-9]*)';
const TIME = '[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z';
const LIMIT = 16 * 1024 * 1024;
const TERMINAL = new Set(['success', 'failure']);
const exec = promisify(execFile);

function check(ok, message) {
  if (!ok) throw new Error(message);
}

function exact(value, pattern) {
  return typeof value === 'string' && new RegExp(`^(?:${pattern})$`).exec(value)?.[0] === value;
}

function sameRepo(repo, context) {
  return repo?.full_name === context.repo && String(repo.id) === context.repoId;
}

function publicRepo(repo, context, webhook = false) {
  return sameRepo(repo, context) && repo.fork === false && repo.private === false
    && repo.default_branch === 'main'
    && (repo.visibility === 'public' || (webhook && !Object.hasOwn(repo, 'visibility')));
}

function matchesRun(run, context, path, event, sha) {
  return run?.path === path && run.event === event && run.head_branch === 'main'
    && sameRepo(run.head_repository, context) && (sha === undefined || run.head_sha === sha);
}

function inputs(env, event) {
  const context = { repo: env.GITHUB_REPOSITORY, repoId: env.GITHUB_REPOSITORY_ID };
  const { PROOF_MODE: mode, PROOF_DIST: distribution, GITHUB_SHA: head, GH_TOKEN: token } = env;
  check(exact(context.repo, 'Living-Proof-Labs/[a-z0-9][a-z0-9._-]*')
    && exact(context.repoId, ID) && env.GITHUB_REF === MAIN && env.GITHUB_REF_PROTECTED === 'true'
    && exact(head, SHA) && token && publicRepo(event.repository, context, true),
  'Split proof requires the public protected main repository and its job token.');
  check(exact(distribution, '[a-z0-9]+(?:-[a-z0-9]+)*') && distribution.length <= 100,
    'Expected the reviewed canonical PyPI distribution name.');
  if (mode === 'discover') {
    const run = event.workflow_run;
    check(env.GITHUB_EVENT_NAME === 'workflow_run' && event.action === 'completed'
      && env.GITHUB_WORKFLOW_REF === `${context.repo}/${RELAY}@${MAIN}`
      && matchesRun(run, context, RELEASE, 'workflow_run')
      && run.status === 'completed' && TERMINAL.has(run.conclusion)
      && exact(run.head_sha, SHA) && exact(String(run.id), ID) && exact(String(run.run_attempt), ID)
      && !env.PROOF_TAG && !env.PROOF_SHA && !env.PROOF_RELAY,
    'Discover requires the canonical relay, completed Release event, and no caller-selected release.');
    return { ...context, mode, distribution, head, token, sha: run.head_sha,
      releaseId: String(run.id), releaseAttempt: String(run.run_attempt), conclusion: run.conclusion };
  }

  const { PROOF_TAG: tag, PROOF_SHA: sha, PROOF_RELAY: relayId } = env;
  check(mode === 'stage' && env.GITHUB_EVENT_NAME === 'workflow_dispatch'
    && env.GITHUB_ACTOR === 'github-actions[bot]' && event.sender?.login === 'github-actions[bot]'
    && env.GITHUB_WORKFLOW_REF === `${context.repo}/${RECEIVER}@${MAIN}`
    && ['main', MAIN].includes(event.ref) && exact(tag, TAG) && tag.length <= 64 && tag !== 'v0.0.0'
    && exact(sha, SHA) && exact(relayId, ID)
    && event.inputs?.release_tag === tag && event.inputs.source_sha === sha
    && event.inputs.release_run_id === relayId,
  'Stage requires the canonical bot-dispatched receiver and its exact release selectors.');
  return { ...context, mode, distribution, head, token, sha, tag, relayId };
}

async function gitCommand(...args) {
  try {
    const { stdout } = await exec('git', args, { timeout: 30_000, maxBuffer: 1024 * 1024 });
    return stdout.trim();
  } catch {
    throw new Error(`Git did not confirm ${args[0]} for the exact checked-out source.`);
  }
}

function requester(ctx, fetcher) {
  return async path => {
    const response = await fetcher(`https://api.github.com/repos/${ctx.repo}${path}`, {
      redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${ctx.token}`,
        'X-GitHub-Api-Version': '2026-03-10' },
    });
    check(response.status === 200, `GitHub did not confirm split proof metadata (HTTP ${response.status}).`);
    return response.json();
  };
}

async function exactRun(request, ctx, id, attempt, path, event, sha) {
  check(exact(id, ID) && exact(attempt, ID), 'Expected exact positive run and attempt identifiers.');
  const endpoint = `/actions/runs/${id}/attempts/${attempt}`;
  const run = await request(endpoint);
  check(String(run?.id) === id && String(run.run_attempt) === attempt
    && matchesRun(run, ctx, path, event, sha), 'GitHub did not confirm the exact same-repository workflow attempt.');
  return { endpoint, run };
}

async function exactJob(request, endpoint, name, run) {
  const listed = await request(`${endpoint}/jobs?per_page=100`);
  check(Array.isArray(listed?.jobs) && listed.jobs.length === listed.total_count,
    'GitHub did not return a complete exact-attempt job listing.');
  const matching = listed.jobs.filter(job => job?.name === name);
  const job = matching[0];
  check(matching.length === 1 && String(job.run_id) === String(run.id)
    && String(job.run_attempt) === String(run.run_attempt) && job.head_sha === run.head_sha
    && job.status === 'completed', `The unique completed ${name} job must bind to the exact attempt.`);
  return job;
}

function sealedTitle(title, prefix, sha, upstream) {
  const pattern = new RegExp(`^${prefix} ${sha} \\(${upstream} (${ID}):(${ID})\\)$`);
  const match = typeof title === 'string' && pattern.exec(title);
  check(match && match[0] === title, `${prefix} title must seal the original ${upstream} run, attempt and source.`);
  return match.slice(1);
}

async function assembly(request, ctx, id, attempt) {
  const { endpoint, run } = await exactRun(request, ctx, id, attempt, RELEASE, 'workflow_run', ctx.sha);
  check(run.status === 'completed' && TERMINAL.has(run.conclusion)
    && (!ctx.conclusion || run.conclusion === ctx.conclusion), 'Expected the exact terminal Release attempt.');
  const [testId, testAttempt] = sealedTitle(run.display_title, 'PyPI release', ctx.sha, 'Test');
  const test = await exactRun(request, ctx, testId, testAttempt, TEST, 'push', ctx.sha);
  check(test.run.status === 'completed' && test.run.conclusion === 'success',
    'The original native Test attempt did not complete successfully.');
  const gate = await exactJob(request, test.endpoint, 'Robot verification gate', test.run);
  check(gate.conclusion === 'success', 'Original native Robot verification gate did not succeed.');
  const job = await exactJob(request, endpoint, 'assemble', run);
  if (job.conclusion === 'skipped') return undefined;
  check(job.conclusion === 'success' && exact(job.started_at, TIME) && exact(job.completed_at, TIME)
    && job.started_at <= job.completed_at, 'The exact successful Release assembly could not be proven.');
  return [job.started_at, job.completed_at];
}

function artifactNames(ctx, tag) {
  check(exact(tag, TAG) && tag.length <= 64 && tag !== 'v0.0.0', 'Expected the stable release tag.');
  const base = `${ctx.distribution.replaceAll('-', '_')}-${tag.slice(1)}`;
  return [`${base}-py3-none-any.whl`, `${base}.tar.gz`];
}

async function immutableRelease(request, git, ctx, tag, window) {
  const names = artifactNames(ctx, tag);
  check(await git('rev-parse', `refs/tags/${tag}^{commit}`) === ctx.sha,
    'The release tag does not name the exact authenticated source.');
  const release = await request(`/releases/tags/${tag}`);
  const published = release?.published_at;
  check(release?.tag_name === tag && release.immutable === true && release.draft === false
    && release.prerelease === false && window && exact(published, TIME)
    && window[0] <= published && published <= window[1],
  'The immutable release was not published by the authenticated successful assembly.');
  const assets = release.assets;
  check(Array.isArray(assets) && assets.length === 3 && [...names, 'SHA256SUMS']
    .every(name => assets.filter(asset => asset?.name === name).length === 1),
  'Release assets must be exactly the expected wheel, source archive, and SHA256SUMS.');
  for (const asset of assets) {
    check(exact(asset.digest, DIGEST) && Number.isSafeInteger(asset.size) && asset.size > 0 && asset.size <= LIMIT,
      'Every original release asset requires its bounded size and SHA-256 digest.');
  }
  return { assets, names };
}

const digest = bytes => createHash('sha256').update(bytes).digest('hex');

async function download(fetcher, ctx, tag, asset) {
  const response = await fetcher(`https://github.com/${ctx.repo}/releases/download/${tag}/${asset.name}`, {
    redirect: 'follow', signal: AbortSignal.timeout(30_000),
  });
  check(response.status === 200 && response.body, `Could not read original public asset ${asset.name}.`);
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    check(size <= asset.size, `Original asset ${asset.name} exceeded its recorded length.`);
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks, size);
  check(size === asset.size && `sha256:${digest(body)}` === asset.digest,
    `Original asset ${asset.name} differs from its GitHub digest.`);
  return body;
}

export async function prove(env, event, { fetcher = globalThis.fetch, git = gitCommand } = {}) {
  const ctx = inputs(env, event);
  const request = requester(ctx, fetcher);
  check(publicRepo(await request(''), ctx), 'GitHub must still confirm the same public main repository.');
  check(await git('rev-parse', 'HEAD') === ctx.head, 'Use a full checkout at the protected main workflow commit.');
  await git('merge-base', '--is-ancestor', ctx.sha, ctx.head);
  const enrollment = new Set((await git('ls-tree', '-r', '--name-only', ctx.sha, RELEASE, RELAY, RECEIVER)).split('\n'));
  const enrolled = [RELEASE, RELAY, RECEIVER].every(path => enrollment.has(path));
  let { tag } = ctx;
  let window;
  if (ctx.mode === 'discover') {
    if (!enrolled) return {};
    window = await assembly(request, ctx, ctx.releaseId, ctx.releaseAttempt);
    if (!window) return {};
    const tags = (await git('tag', '--points-at', ctx.sha)).split('\n').filter(t => exact(t, TAG));
    check(tags.length === 1, 'Expected one stable release tag at the exact source.');
    [tag] = tags;
  } else {
    check(enrolled, 'This source predates enrollment; do not backfill old releases.');
    // Workflow retries retain the original event and title. Never look up the latest retry.
    const { run } = await exactRun(request, ctx, ctx.relayId, '1', RELAY, 'workflow_run');
    const [id, attempt] = sealedTitle(run.display_title, 'PyPI relay', ctx.sha, 'Release');
    window = await assembly(request, ctx, id, attempt);
  }
  const { assets, names } = await immutableRelease(request, git, ctx, tag, window);
  if (ctx.mode === 'discover') return { tag, sha: ctx.sha };
  const files = new Map(await Promise.all(assets.map(async asset =>
    [asset.name, await download(fetcher, ctx, tag, asset)])));
  const manifest = files.get('SHA256SUMS').toString('utf8');
  const rows = (manifest.endsWith('\n') ? manifest.slice(0, -1) : manifest).split('\n');
  check(rows.length === names.length && names.every(name =>
    rows.filter(row => row === `${digest(files.get(name))}  ${name}`).length === 1),
  'SHA256SUMS must contain exactly the authenticated wheel and source archive digests.');
  return { tag, sha: ctx.sha, files: new Map(names.map(name => [name, files.get(name)])) };
}

async function main() {
  const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const { tag, sha, files } = await prove(process.env, event);
  if (!tag) return;
  if (files) {
    await mkdir('pypi-dist');
    await Promise.all([...files].map(([name, bytes]) =>
      writeFile(join('pypi-dist', name), bytes, { flag: 'wx' })));
  }
  await appendFile(process.env.GITHUB_OUTPUT, `tag=${tag}\nsource-sha=${sha}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
