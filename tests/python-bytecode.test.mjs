// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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

function walk(dir, root = dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === 'node_modules' || entry.name === '.git') return [];
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(full, root) : [path.relative(root, full)];
  });
}

// Tracked files in a Git checkout. The tooling image copies the repository
// without .git, so there every shipped file counts.
export function repositoryFiles(root) {
  if (!existsSync(path.join(root, '.git'))) return walk(root);
  const listed = spawnSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' });
  assert.equal(listed.status, 0, listed.stderr);
  return listed.stdout.split('\0').filter(Boolean);
}

function bytecode(files) {
  return files.filter((file) => /(^|\/)__pycache__\//.test(file) || file.endsWith('.pyc'));
}

test('Python bytecode is gitignored and not tracked', () => {
  const rules = ignoreRules();
  assert.ok(rules.includes('__pycache__/'), '.gitignore must ignore __pycache__/');
  assert.ok(rules.includes('*.pyc'), '.gitignore must ignore *.pyc');
  assert.deepEqual(bytecode(repositoryFiles(ROOT)), []);
});

test('without .git (the tooling image) shipped bytecode is still found', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'bytecode-'));
  try {
    mkdirSync(path.join(dir, 'pkg/__pycache__'), { recursive: true });
    mkdirSync(path.join(dir, 'node_modules/dep'), { recursive: true });
    writeFileSync(path.join(dir, 'pkg/mod.py'), '');
    writeFileSync(path.join(dir, 'node_modules/dep/ignored.pyc'), '');
    assert.deepEqual(bytecode(repositoryFiles(dir)), []);
    writeFileSync(path.join(dir, 'pkg/__pycache__/mod.cpython-311.pyc'), '');
    writeFileSync(path.join(dir, 'stray.pyc'), '');
    assert.deepEqual(bytecode(repositoryFiles(dir)).sort(), ['pkg/__pycache__/mod.cpython-311.pyc', 'stray.pyc']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
