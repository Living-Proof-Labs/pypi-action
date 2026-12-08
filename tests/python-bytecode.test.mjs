// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function ignoreRules() {
  return readFileSync(path.join(ROOT, '.gitignore'), 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
}

test('Python bytecode is gitignored and not tracked', () => {
  const rules = ignoreRules();
  assert.ok(rules.includes('__pycache__/'), '.gitignore must ignore __pycache__/');
  assert.ok(rules.includes('*.pyc'), '.gitignore must ignore *.pyc');

  const listed = spawnSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(listed.status, 0, listed.stderr);
  const tracked = listed.stdout.split('\0').filter(Boolean);
  const bytecode = tracked.filter((file) => file.includes('__pycache__/') || file.endsWith('.pyc'));
  assert.deepEqual(bytecode, []);
});
