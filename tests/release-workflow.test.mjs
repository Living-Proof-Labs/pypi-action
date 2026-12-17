// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOWS = path.join(ROOT, '.github/workflows');

const DEPLOY_DOCS_IF = "!cancelled() && needs.build-manual.result == 'success'";
const BUILD_MANUAL_IF = "!cancelled() && github.ref == 'refs/heads/main' && needs.release.result == 'success' && needs.release.outputs.published == 'true' && needs.release.outputs.version != '' && needs.release.outputs.git-tag == format('v{0}', needs.release.outputs.version) && needs.release.outputs.commit == github.sha";
const RELEASE_IF = "needs.verify.result == 'success' && github.ref == 'refs/heads/main' && vars.RELEASES_ENABLED != 'false'";

function neededJobs(job) {
  if (typeof job.needs === 'string') return [job.needs];
  if (Array.isArray(job.needs)) return job.needs;
  return [];
}

function job(workflow, name) {
  const value = workflow.jobs?.[name];
  assert.ok(value, `missing ${name} job`);
  return value;
}

test('release workflow pins deploy-docs, build-manual, and release success conditions', () => {
  const workflow = parse(readFileSync(path.join(WORKFLOWS, 'release.yml'), 'utf8'));

  assert.equal(workflow.jobs['publish-tooling'], undefined);

  const deploy = job(workflow, 'deploy-docs');
  assert.ok(neededJobs(deploy).includes('build-manual'), 'deploy-docs must need build-manual');
  assert.doesNotMatch(String(deploy.if), /\balways\s*\(/, 'deploy-docs if must not use always()');
  assert.equal(deploy.if, DEPLOY_DOCS_IF);

  const manual = job(workflow, 'build-manual');
  assert.deepEqual(neededJobs(manual), ['release'], 'build-manual must need release only');
  assert.doesNotMatch(String(manual.if), /\balways\s*\(/, 'build-manual if must not use always()');
  assert.equal(manual.if, BUILD_MANUAL_IF);

  const release = job(workflow, 'release');
  assert.ok(neededJobs(release).includes('verify'), 'release must need verify');
  assert.equal(release.if, RELEASE_IF);
  assert.equal(release.with, undefined);
});

const DEPLOY_PAGES = 'actions/deploy-pages@d6db90164ac5ed86f2b6aed7e0febac5b3c0c03e';

for (const [file, jobName] of [['release.yml', 'deploy-docs'], ['manual-previews.yml', 'deploy-docs']]) {
  test(file + ' scopes the Pages artifact by run attempt and retries deploy-pages once', () => {
    const workflow = parse(readFileSync(path.join(WORKFLOWS, file), 'utf8'));
    const deploy = job(workflow, jobName);
    assert.equal(deploy.env?.PAGES_ARTIFACT, 'github-pages-previews-$' + '{{ github.run_attempt }}');
    const steps = deploy.steps;
    const upload = steps.find((step) => String(step.uses ?? '').startsWith('actions/upload-pages-artifact@'));
    assert.equal(upload?.with?.name, '$' + '{{ env.PAGES_ARTIFACT }}');
    const first = steps.find((step) => step.id === 'deploy_manual');
    const retry = steps.find((step) => step.id === 'deploy_manual_retry');
    assert.ok(first && retry, 'missing deploy_manual or deploy_manual_retry step');
    assert.equal(first.uses, DEPLOY_PAGES);
    assert.equal(retry.uses, DEPLOY_PAGES);
    assert.equal(first['continue-on-error'], true);
    assert.equal(retry['continue-on-error'], undefined, 'the retry must fail the job');
    assert.equal(first.with.artifact_name, '$' + '{{ env.PAGES_ARTIFACT }}');
    assert.deepEqual(retry.with, first.with, 'the retry must use the same inputs');
    assert.equal(retry.if, "steps.deploy_manual.outcome == 'failure'");
    const settle = steps[steps.indexOf(first) + 1];
    assert.equal(settle.if, retry.if);
    assert.match(settle.run, /\bsleep 15\b/);
    assert.equal(steps.indexOf(retry), steps.indexOf(settle) + 1, 'the retry follows the settle step');
    assert.equal(
      deploy.environment.url,
      '$' + '{{ steps.deploy_manual_retry.outputs.page_url || steps.deploy_manual.outputs.page_url }}',
    );
    assert.equal(steps.filter((step) => String(step.uses ?? '').startsWith('actions/deploy-pages@')).length, 2);
    assert.equal(steps.some((step) => step.id === 'deployment'), false);
  });
}

test('every workflow YAML file parses', () => {
  const names = readdirSync(WORKFLOWS)
    .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
    .sort();
  assert.ok(names.length > 0, 'expected workflow files under .github/workflows');
  for (const name of names) {
    const text = readFileSync(path.join(WORKFLOWS, name), 'utf8');
    try {
      parse(text);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      assert.fail(`${name} failed to parse: ${message}`);
    }
  }
});
