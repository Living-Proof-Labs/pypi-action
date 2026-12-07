// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

export function verify(checksums, env = process.env) {
  if (!['push', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME)
      || env.GITHUB_REF !== 'refs/heads/main' || env.GITHUB_REF_PROTECTED !== 'true') {
    throw new Error('Publication requires a protected main push or manual main run');
  }
  const workspace = env.GITHUB_WORKSPACE;
  if (!workspace || !isAbsolute(workspace) || realpathSync(workspace) !== resolve(workspace)
      || !lstatSync(workspace).isDirectory()) {
    throw new Error('Expected a real absolute GitHub workspace root');
  }
  const directory = join(workspace, 'pypi-dist');
  const expected = new Map();
  for (const line of checksums.trim().split('\n')) {
    const match = /^([a-f0-9]{64})  ([A-Za-z0-9][A-Za-z0-9_.+-]*\.(?:whl|tar\.gz))$/.exec(line);
    if (!match || expected.has(match[2])) throw new Error('Invalid or duplicate distribution checksum');
    expected.set(match[2], match[1]);
  }
  const names = [...expected.keys()];
  if (!names.some(name => name.endsWith('.whl'))
      || names.filter(name => name.endsWith('.tar.gz')).length !== 1) {
    throw new Error('Expected tested wheel(s) and one source distribution');
  }
  if (lstatSync(directory).isSymbolicLink() || !lstatSync(directory).isDirectory()) {
    throw new Error('Distribution directory must be a real directory');
  }
  const actual = readdirSync(directory).sort();
  if (JSON.stringify(actual) !== JSON.stringify(names.sort())) {
    throw new Error('Distribution set differs from the verified checksum set');
  }
  for (const [name, digest] of expected) {
    const path = join(directory, name);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || sha256File(path) !== digest) {
      throw new Error(`Distribution is not the verified regular file: ${name}`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  verify(process.env.PYPI_CHECKSUMS);
}
