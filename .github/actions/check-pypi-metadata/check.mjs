// SPDX-License-Identifier: Apache-2.0
import { spawnSync } from 'node:child_process';
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const constraints = fileURLToPath(new URL('uploader-constraints.txt', import.meta.url));
const safeName = /^[A-Za-z0-9][A-Za-z0-9_.+-]*\.(?:whl|tar\.gz)$/;

export function command(env = process.env) {
  // Metadata parsing/tool installation is allowed only before the OIDC job.
  if ('ACTIONS_ID_TOKEN_REQUEST_TOKEN' in env || 'ACTIONS_ID_TOKEN_REQUEST_URL' in env) {
    throw new Error('Run metadata checks in preparation, not in a job with OIDC credentials.');
  }
  const input = env.METADATA_PACKAGES_DIR;
  if (!input || !env.GITHUB_WORKSPACE) throw new Error('Expected a staged packages-dir.');
  const directory = resolve(env.GITHUB_WORKSPACE, input);
  const withinJob = [env.GITHUB_WORKSPACE, env.RUNNER_TEMP].some(root => {
    if (!root || !isAbsolute(root)) return false;
    const path = relative(realpathSync(root), directory);
    return path !== '' && path !== '..' && !path.startsWith('../') && !isAbsolute(path);
  });
  if (!withinJob || realpathSync(directory) !== directory || !lstatSync(directory).isDirectory()) {
    throw new Error('Expected a real staged directory inside the workspace or runner temp.');
  }
  const files = [];
  for (const name of readdirSync(directory).sort()) {
    const path = join(directory, name);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || (name !== 'SHA256SUMS' && !safeName.test(name))) {
      throw new Error('Expected only regular Python distributions and optional SHA256SUMS.');
    }
    if (name !== 'SHA256SUMS') files.push(path);
  }
  if (!files.some(path => path.endsWith('.whl'))
      || files.filter(path => path.endsWith('.tar.gz')).length !== 1) {
    throw new Error('Expected at least one wheel and exactly one source distribution.');
  }
  return ['--no-config', 'tool', 'run', '--isolated', '--index-url', 'https://pypi.org/simple',
    '--constraints', constraints, '--from', 'twine', 'twine', 'check', '--strict', ...files];
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const args = command();
    const prebaked = process.env.PYPI_ACTION_TWINE;
    const { error, status } = prebaked
      ? spawnSync(prebaked, ['check', '--strict', ...args.slice(args.lastIndexOf('--strict') + 1)], { stdio: 'inherit' })
      : spawnSync('uv', args, { stdio: 'inherit' });
    if (error) throw error;
    process.exitCode = status ?? 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
