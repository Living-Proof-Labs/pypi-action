// SPDX-License-Identifier: Apache-2.0
// Real builds of a locked fixture project with real uv, Python and the build
// backend (needs the network for the locked packages). Run with `task test:package`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve('.');
const PACKAGE_SH = join(ROOT, '.github/actions/package-python/package.sh');
const FIXTURE = join(ROOT, 'tests/fixtures/package-python-project');
const DEV_VERSION = '11.2.1.dev340000000004804919181900000000000000000001';

function git(dir, ...args) {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, encoding: 'utf8' });
}

function project({ tag = 'v0.1.0', edit } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pkg-real-'));
  cpSync(FIXTURE, dir, { recursive: true });
  git(dir, 'init', '-q');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'fixture');
  git(dir, 'tag', tag);
  if (edit) {
    edit(dir);
    execFileSync('uv', ['lock'], { cwd: dir, stdio: 'pipe' });
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'edit');
    git(dir, 'tag', '-f', tag);
  }
  return dir;
}

function pkg(dir, env = {}) {
  const output = join(dir, 'github_output');
  writeFileSync(output, '');
  const result = spawnSync('bash', [PACKAGE_SH], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, INPUT_OUT_DIR: 'dist', INPUT_VERSION: '', INPUT_CHECKSUMS: 'true', GITHUB_OUTPUT: output, ...env },
  });
  const outputs = Object.fromEntries(
    readFileSync(output, 'utf8').split('\n').filter(Boolean).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );
  return { ...result, outputs };
}

function archiveFile(path, member) {
  return execFileSync('python3', ['-c', `
import sys, tarfile, zipfile
path, member = sys.argv[1], sys.argv[2]
if path.endswith('.whl'):
    z = zipfile.ZipFile(path)
    name = next(n for n in z.namelist() if n.endswith(member))
    sys.stdout.write(z.read(name).decode())
else:
    t = tarfile.open(path)
    name = next(n for n in t.getnames() if n.endswith(member))
    sys.stdout.write(t.extractfile(name).read().decode())
`, path, member], { encoding: 'utf8' });
}

function metadataVersion(text) {
  return /^Version: (.+)$/m.exec(text)[1];
}

function assertCleanBuild(dir, result, version) {
  assert.equal(result.status, 0, result.stderr);
  const dist = join(dir, 'dist');
  const wheel = `pp_fixture-${version}-py3-none-any.whl`;
  const sdist = `pp_fixture-${version}.tar.gz`;
  assert.deepEqual(readdirSync(dist).sort(), [wheel, 'SHA256SUMS', sdist].sort());
  assert.equal(metadataVersion(archiveFile(join(dist, wheel), '.dist-info/METADATA')), version);
  assert.equal(metadataVersion(archiveFile(join(dist, sdist), 'PKG-INFO')), version);
  assert.match(archiveFile(join(dist, sdist), 'pyproject.toml'), /name = "pp-fixture"/);
  assert.match(archiveFile(join(dist, sdist), 'src/pp_fixture/__init__.py'), /VALUE = 1/);
  assert.match(archiveFile(join(dist, wheel), 'pp_fixture/__init__.py'), /VALUE = 1/);

  const sums = readFileSync(join(dist, 'SHA256SUMS'), 'utf8').trim().split('\n');
  const digest = (name) => createHash('sha256').update(readFileSync(join(dist, name))).digest('hex');
  assert.deepEqual(sums.sort(), [`${digest(sdist)}  ${sdist}`, `${digest(wheel)}  ${wheel}`].sort());
  execFileSync('sha256sum', ['--strict', '-c', 'SHA256SUMS'], { cwd: dist });

  assert.equal(result.outputs.version, version);
  assert.equal(result.outputs['wheel-name'], wheel);
  assert.equal(result.outputs['wheel-sha256'], digest(wheel));
  assert.equal(existsSync(join(dir, '.venv')), false, 'the build must not create or reuse a project .venv');
}

test('42-digit .devN candidate: wheel, sdist and SHA256SUMS carry the requested version', () => {
  const dir = project();
  try {
    const result = pkg(dir, { INPUT_VERSION: DEV_VERSION, INPUT_SMOKE_IMPORT: 'pp_fixture' });
    assertCleanBuild(dir, result, DEV_VERSION);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tagged release builds the tag version even when a stale pretend version is exported', () => {
  const dir = project({ tag: 'v1.2.3' });
  try {
    const result = pkg(dir, { SETUPTOOLS_SCM_PRETEND_VERSION: '99.0.0.dev1' });
    assertCleanBuild(dir, result, '1.2.3');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('existing files in a fresh sibling directory are untouched and a non-empty out-dir fails the real build', () => {
  const dir = project({ tag: 'v1.2.3' });
  try {
    writeFileSync(join(dir, 'keep.txt'), 'keep');
    const ok = pkg(dir, { INPUT_OUT_DIR: 'out/new' });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(readFileSync(join(dir, 'keep.txt'), 'utf8'), 'keep');
    const again = pkg(dir, { INPUT_OUT_DIR: 'out/new' });
    assert.equal(again.status, 2);
    assert.match(again.stderr, /not empty/);
    assert.ok(existsSync(join(dir, 'out/new/SHA256SUMS')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checksums=false writes no SHA256SUMS but still reports the wheel digest', () => {
  const dir = project({ tag: 'v1.2.3' });
  try {
    const result = pkg(dir, { INPUT_CHECKSUMS: 'false' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(join(dir, 'dist/SHA256SUMS')), false);
    const wheel = join(dir, 'dist/pp_fixture-1.2.3-py3-none-any.whl');
    assert.equal(result.outputs['wheel-sha256'], createHash('sha256').update(readFileSync(wheel)).digest('hex'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a project that ignores the version override is rejected', () => {
  const dir = project({
    edit(d) {
      const p = join(d, 'pyproject.toml');
      let text = readFileSync(p, 'utf8');
      text = text.replace('dynamic = ["version"]', 'version = "0.5.0"');
      text = text.replace(/\[tool\.hatch\.version\][\s\S]*?\n\n\[tool\.hatch\.build/, '[tool.hatch.build');
      writeFileSync(p, text);
    },
  });
  try {
    const result = pkg(dir, { INPUT_VERSION: DEV_VERSION });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /does not match requested/);
    assert.equal(existsSync(join(dir, 'dist')), false, 'a failed build leaves no partial out-dir');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an invalid version override is rejected with a clear message', () => {
  const dir = project();
  try {
    const result = pkg(dir, { INPUT_VERSION: 'not-a-version' });
    assert.notEqual(result.status, 0);
    assert.equal(existsSync(join(dir, 'dist')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a dependency available only in the build environment fails the clean smoke import', () => {
  const dir = project({
    edit(d) {
      writeFileSync(join(d, 'src/pp_fixture/__init__.py'), 'import packaging  # packaging is a build dependency, not declared\nVALUE = 1\n');
    },
  });
  try {
    const result = pkg(dir, { INPUT_VERSION: DEV_VERSION, INPUT_SMOKE_IMPORT: 'pp_fixture' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Importing 'pp_fixture' failed in a clean environment/);
    assert.equal(existsSync(join(dir, 'dist')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a lockfile without the build package fails with a clear message', () => {
  const dir = project({
    edit(d) {
      const p = join(d, 'pyproject.toml');
      writeFileSync(p, readFileSync(p, 'utf8').replace('    "build>=1.2",\n', ''));
    },
  });
  try {
    const result = pkg(dir);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /no 'build' package/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an out-of-date lockfile is refused rather than silently relocked', () => {
  const dir = project();
  try {
    const p = join(dir, 'pyproject.toml');
    writeFileSync(p, readFileSync(p, 'utf8').replace('"build>=1.2"', '"build>=1.2", "packaging>=20"'));
    const result = pkg(dir);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /lockfile|--locked|needs to be updated/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a declared runtime dependency passes the hash-checked smoke install and import', () => {
  const dir = project({
    edit(d) {
      const p = join(d, 'pyproject.toml');
      writeFileSync(p, readFileSync(p, 'utf8').replace('dependencies = []', 'dependencies = ["packaging>=20"]'));
      writeFileSync(join(d, 'src/pp_fixture/__init__.py'), 'import packaging\nVALUE = 1\n');
    },
  });
  try {
    const result = pkg(dir, { INPUT_VERSION: DEV_VERSION, INPUT_SMOKE_IMPORT: 'pp_fixture' });
    assert.equal(result.status, 0, result.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
