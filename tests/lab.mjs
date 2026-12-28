// Build and verify with the locked psidk toolchain, then exercise a new private
// TestUsers chain. No URL argument, persisted identity or deployment option.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL, fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

if (process.platform !== 'darwin' || !process.env.PSIDE_RESOURCES || !process.env.PSIDK_HOME || process.argv.length !== 2)
  throw Error(
    'On macOS, set PSIDK_HOME to your installed SDK and PSIDE_RESOURCES to the Contents/Resources directory of an app.toml-compatible PsiDE app. Run node tests/lab.mjs.',
  );
process.umask(0o077);
const prefix = await realpath(process.env.PSIDE_RESOURCES);
const source = fileURLToPath(new URL('../', import.meta.url));
const kit = await realpath(process.env.PSIDK_HOME);
const psidk = await realpath(process.env.PSIDK_BIN || join(kit, 'psidk'));
const load = (dir, name) => import(pathToFileURL(join(dir, name + '.mjs')));
const { startChain } = await load(join(prefix, 'host'), 'chain');
const { deploy } = await load(join(prefix, 'host'), 'deploy');
const exec = promisify(execFile);
const dir = await mkdtemp(join(tmpdir(), 'wikilab-'));
const log = (message) => console.error(String(message).slice(-260));
const ctl = new AbortController();
let chain;
const stop = () => ctl.abort();
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
const run = async (program, ...args) => {
  try {
    const { stdout, stderr } = await exec(program, args, {
      cwd: dir,
      env: { ...process.env, PSIDK_HOME: kit, PSIDE_RESOURCES: prefix, PSIDE_CACHE_DIR: join(dir, 'cache') },
      maxBuffer: 8 * 1024 * 1024,
      timeout: 600000,
      signal: ctl.signal,
    });
    if (stderr) log(stderr);
    return stdout;
  } catch (e) {
    log(e.stderr || e.message);
    throw Error('Failed ' + args[0] + '. Check the pinned SDK and test dependencies.');
  }
};
try {
  const release = join(dir, 'release'),
    zip = release + '.zip';
  log('Checking all prepared PQL plans against the published schema');
  await run(process.execPath, join(source, 'tools/prepare.mjs'), '--check');
  log('Building Wiki from source');
  await run(psidk, 'build', source, '--clean', '--profile', 'release', '--out', release, '--zip', zip);
  log('Verifying the release by a second compilation');
  const report = JSON.parse(await run(psidk, 'verify', zip, '--report', 'json'));
  assert.ok(report.ok && report.locked && report.status === 'verified' && report.account === 'wiki');
  assert.match(report.bundle, /^[0-9a-f]{64}$/);
  const tls = join(dir, 'tls');
  await mkdir(tls);
  await exec(
    '/usr/bin/openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=pside.test',
      '-addext',
      'subjectAltName=DNS:pside.test,DNS:*.pside.test',
      '-keyout',
      'key.pem',
      '-out',
      'certificate.pem',
    ],
    { cwd: tls },
  );
  await exec(
    '/usr/bin/openssl',
    ['x509', '-in', 'certificate.pem', '-outform', 'DER', '-out', 'certificate.der'],
    { cwd: tls },
  );
  log('Starting a fresh private test network');
  chain = await startChain({ prefix, dir: join(dir, 'Network'), signal: ctl.signal });
  const descriptor = join(dir, 'chain.json');
  await writeFile(descriptor, JSON.stringify(chain), { flag: 'wx' });
  const installation = await deploy({ chain, prefix, release, zip, report, onLog: log });
  assert.equal(installation.account, 'wiki');
  log('Testing individual actions and authenticated PQL queries');
  const service = JSON.parse(await run(process.execPath, join(source, 'tests/chain.mjs'), descriptor));
  log('Testing two separate signed-in Home sessions');
  const home = JSON.parse(await run(process.execPath, join(source, 'tests/home.mjs'), descriptor));
  console.log(JSON.stringify({ bundle: report.bundle, service, home }, null, 2));
} finally {
  await chain?.stop();
  await rm(dir, { recursive: true, force: true });
}
