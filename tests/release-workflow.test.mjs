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
const PUBLISHED_OR_TOOLING = "needs.release.outputs.published == 'true' || needs.publish-tooling.result == 'success'";
const VERSION_TAG_COMMIT = "needs.release.outputs.version != '' && needs.release.outputs.git-tag == format('v{0}', needs.release.outputs.version) && needs.release.outputs.commit == github.sha";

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

  const deploy = job(workflow, 'deploy-docs');
  assert.ok(neededJobs(deploy).includes('build-manual'), 'deploy-docs must need build-manual');
  assert.doesNotMatch(String(deploy.if), /\balways\s*\(/, 'deploy-docs if must not use always()');
  assert.equal(deploy.if, DEPLOY_DOCS_IF);

  const manual = job(workflow, 'build-manual');
  const manualNeeds = neededJobs(manual);
  assert.ok(manualNeeds.includes('release'), 'build-manual must need release');
  assert.ok(manualNeeds.includes('publish-tooling'), 'build-manual must need publish-tooling');
  const manualIf = String(manual.if);
  assert.doesNotMatch(manualIf, /\balways\s*\(/, 'build-manual if must not use always()');
  assert.match(manualIf, /!cancelled\(\)/, 'build-manual if must keep !cancelled()');
  assert.ok(manualIf.includes(PUBLISHED_OR_TOOLING), 'build-manual if must keep the published/publish-tooling success guard');
  assert.ok(manualIf.includes(VERSION_TAG_COMMIT), 'build-manual if must keep the version/tag/commit binding');

  const release = job(workflow, 'release');
  assert.ok(neededJobs(release).includes('verify'), 'release must need verify');
  assert.ok(
    String(release.if).includes("needs.verify.result == 'success'"),
    "release if must require needs.verify.result == 'success'",
  );
});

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
