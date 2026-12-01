#!/usr/bin/env node
/**
 * Prove a release archive works on a machine that has only Node.js:
 *
 *   node scripts/verify-release-bundle.mjs [dist/release]
 *
 * For the archives that scripts/package-release.mjs wrote to that folder:
 *  1. SHA256SUMS matches both archives.
 *  2. Unpack the .tar.gz and the .zip into fresh temp folders OUTSIDE the repository (so nothing can
 *     be loaded from the checkout); both hold the same files under one folder manifold-<version>/;
 *     the required files are there; no test code, no development dependency, no native addon.
 *  3. bin/manifold --version and --check from the unpacked folder.
 *  4. Start the unpacked server with bin/manifold on a temp data directory, with the app folder NOT
 *     writable (as in the Docker image and the systemd unit): as the 'nobody' user when running as
 *     root, otherwise by removing write permission. Then: /health, /ready, the web UI and one of its
 *     assets; a Modbus device added over the API against a simulator (the simulator runs in this
 *     process, the device driver in a child process of the unpacked server) delivers a value.
 *  5. SIGTERM: exit code 0 within 10 s, the driver process gone, the lock file removed.
 * Exits non-zero on the first failure. Cleans up every temp folder and process.
 */

import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const OUT = path.resolve(process.argv[2] || path.join(ROOT, 'dist', 'release'));
const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const name = `manifold-${version}`;

const cleanups = [];
const log = (m) => console.log(`[verify] ${m}`);
function check(cond, message) {
  if (!cond) throw new Error(message);
  log(`ok  ${message}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};
const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
async function until(fn, ms, what) {
  const end = Date.now() + ms;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {
      /* not yet */
    }
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(200);
  }
}
function listFiles(dir, base = dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) listFiles(p, base, out);
    else out.push(path.relative(base, p));
  }
  return out;
}

async function main() {
  const tarFile = path.join(OUT, `${name}.tar.gz`);
  const zipFile = path.join(OUT, `${name}.zip`);
  // ---- 1. checksums ----------------------------------------------------------------------------
  const sums = fs.readFileSync(path.join(OUT, 'SHA256SUMS'), 'utf8').trim().split('\n').map((l) => l.split(/\s+/));
  for (const [hash, file] of sums) {
    const actual = crypto.createHash('sha256').update(fs.readFileSync(path.join(OUT, file))).digest('hex');
    check(actual === hash, `SHA256SUMS matches ${file}`);
  }
  check(sums.length === 2, 'SHA256SUMS lists the two archives');

  // ---- 2. unpack outside the repository -----------------------------------------------------------
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'manifold-bundle-'));
  cleanups.push(() => {
    try {
      execFileSync('chmod', ['-R', 'u+w', base]);
    } catch {
      /* ignore */
    }
    fs.rmSync(base, { recursive: true, force: true });
  });
  check(!base.startsWith(ROOT), `unpacking outside the repository (${base})`);
  fs.mkdirSync(path.join(base, 'tar'));
  fs.mkdirSync(path.join(base, 'zip'));
  execFileSync('tar', ['-xzf', tarFile, '-C', path.join(base, 'tar')]);
  execFileSync('unzip', ['-q', zipFile, '-d', path.join(base, 'zip')]);
  check(fs.readdirSync(path.join(base, 'tar')).join() === name, `the .tar.gz holds one folder, ${name}/`);
  check(fs.readdirSync(path.join(base, 'zip')).join() === name, `the .zip holds one folder, ${name}/`);
  const app = path.join(base, 'tar', name);
  const tarList = listFiles(app).sort();
  const zipList = listFiles(path.join(base, 'zip', name)).sort();
  check(JSON.stringify(tarList) === JSON.stringify(zipList), `both archives hold the same ${tarList.length} files`);
  for (const f of ['server/index.js', 'server/package.json', 'server/tools/check.js', 'client/dist/index.html', 'bin/manifold', 'bin/manifold.cmd',
    'service/linux/manifold.service', 'service/linux/install.sh', 'service/docker/compose.yml', 'service/docker/.env.example',
    'service/windows/install.ps1', 'service/windows/uninstall.ps1', 'service/windows/run-manifold.ps1',
    'service/macos/com.manifold.server.plist', 'service/macos/install.sh', 'manifold.env.example', 'INSTALL.txt', 'LICENSE', 'CHANGELOG.md', 'VERSION']) {
    check(fs.existsSync(path.join(app, f)), `contains ${f}`);
  }
  check(fs.readFileSync(path.join(app, 'VERSION'), 'utf8').trim() === version, `VERSION is ${version}`);
  check(!tarList.some((f) => f.startsWith('server/test/') || f.startsWith('server/data/')), 'no test code and no data directory');
  const devDeps = Object.keys(JSON.parse(fs.readFileSync(path.join(ROOT, 'server', 'package.json'), 'utf8')).devDependencies || {});
  const present = devDeps.filter((d) => fs.existsSync(path.join(app, 'server', 'node_modules', d, 'package.json')));
  check(present.length === 0, `no development dependency installed (${devDeps.join(', ')})`);
  check(!tarList.some((f) => f.endsWith('.node') || f.endsWith('binding.gyp')), 'no native addon');
  check(!tarList.some((f) => path.basename(f) === '.env'), 'no .env file');
  check(/\r\n/.test(fs.readFileSync(path.join(app, 'bin', 'manifold.cmd'), 'utf8')), 'bin/manifold.cmd has CRLF line endings');
  check((fs.statSync(path.join(app, 'bin', 'manifold')).mode & 0o111) !== 0, 'bin/manifold is executable');

  // ---- 3/4. run it with the app folder not writable --------------------------------------------------
  const runAsNobody = typeof process.getuid === 'function' && process.getuid() === 0;
  const data = path.join(base, 'data');
  fs.mkdirSync(data, { mode: 0o700 });
  if (runAsNobody) {
    execFileSync('chown', ['-R', '65534:65534', data]);
    // nobody must be able to reach the folders above (mkdtemp makes base 0700)
    fs.chmodSync(base, 0o755);
    fs.chmodSync(path.join(base, 'tar'), 0o755);
  }
  execFileSync('chmod', ['-R', 'a-w', app]);
  const port = await freePort();
  const env = {
    PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: base,
    PORT: String(port),
    MANIFOLD_DATA_DIR: data,
    MANIFOLD_ALLOW_LOOPBACK_DEVICES: '1',
    MANIFOLD_NODE: process.execPath
  };
  const launcher = path.join(app, 'bin', 'manifold');
  const cmd = runAsNobody ? 'setpriv' : launcher;
  const argvFor = (extra) => (runAsNobody ? ['--reuid=65534', '--regid=65534', '--clear-groups', launcher, ...extra] : extra);
  const probe = path.join(app, '.write-probe');
  let writable = true;
  try {
    if (runAsNobody) execFileSync('setpriv', ['--reuid=65534', '--regid=65534', '--clear-groups', 'touch', probe], { stdio: 'ignore' });
    else fs.writeFileSync(probe, 'x'); // same (non-root) user as the server
  } catch {
    writable = false;
  }
  check(!writable && !fs.existsSync(probe), `the app folder is not writable for the server (${runAsNobody ? 'running as nobody' : 'write permission removed'})`);

  const v = execFileSync(cmd, argvFor(['--version']), { cwd: base, env, encoding: 'utf8' }).trim();
  check(v === `manifold ${version}`, `bin/manifold --version prints "${v}"`);
  const chk = execFileSync(cmd, argvFor(['--check']), { cwd: base, env, encoding: 'utf8' });
  check(/All checks passed/.test(chk) && chk.includes(`on 127.0.0.1:${port}`), 'bin/manifold --check passes and names the address');

  const { startSimulator } = require(path.join(ROOT, 'server', 'test', 'support', 'modbusSimulator.js'));
  const sim = await startSimulator({ port: 0, units: { 1: { holding: {} } } });
  cleanups.push(() => sim.close());
  sim.setRegister(1, 'holding', 100, 4242);

  const child = spawn(cmd, argvFor([]), { cwd: base, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  const exited = new Promise((r) => child.once('exit', (code, signal) => r({ code, signal })));
  cleanups.push(() => child.exitCode === null && child.kill('SIGKILL'));
  const url = `http://127.0.0.1:${port}`;
  try {
    await until(async () => (await fetch(`${url}/health`)).ok, 30000, '/health');
    check(true, `the unpacked server answers /health on ${url}`);
    await until(async () => (await fetch(`${url}/ready`)).status === 200, 15000, '/ready');
    check(true, '/ready is 200');
    const html = await (await fetch(`${url}/`)).text();
    check(/<div id="root">/.test(html), 'the web UI is served (index.html)');
    const asset = /(?:src|href)="(\/assets\/[^"]+\.js)"/.exec(html)?.[1];
    check(asset && (await fetch(`${url}${asset}`)).ok, `a UI asset is served (${asset})`);
    check(/listening on 127\.0\.0\.1:\d+ \(data directory /.test(output), 'the log names the address and the data directory');

    const res = await fetch(`${url}/api/devices`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'bundle plc', protocol: 'modbus-tcp', host: '127.0.0.1', port: sim.port, unitId: 1, enabled: true, pollGroups: [{ id: 'default', intervalMs: 200 }], tags: [{ key: 'a', address: '40101', type: 'uint16', pollGroup: 'default' }] })
    });
    check(res.status === 201, `a Modbus device is added over the API (${res.status})`);
    const deviceId = (await res.json()).id;
    const value = await until(async () => {
      const vals = (await (await fetch(`${url}/api/devices/${deviceId}/values`)).json()).values;
      const a = Array.isArray(vals) ? vals.find((x) => x.key === 'a') : vals?.a;
      return a && Number(a.v) === 4242 ? a : null;
    }, 20000, 'the device value');
    check(Number(value.v) === 4242, 'the device driver (a child process of the unpacked server) reads the simulator: 4242');
    const hosts = (await (await fetch(`${url}/api/devices`)).json()).hosts;
    const driverPid = hosts['modbus-tcp']?.pid;
    check(driverPid && alive(driverPid), `the driver host process runs (pid ${driverPid})`);

    // ---- 5. SIGTERM ---------------------------------------------------------------------------
    const t0 = Date.now();
    child.kill('SIGTERM');
    const { code } = await Promise.race([exited, sleep(10000).then(() => ({ code: 'timeout' }))]);
    check(code === 0, `SIGTERM: exit code 0 in ${Date.now() - t0} ms`);
    check(!alive(driverPid), 'the driver host process is gone');
    check(!fs.existsSync(path.join(data, 'manifold.lock')), 'the lock file is removed');
    check(fs.existsSync(path.join(data, 'profiles.json')) && JSON.parse(fs.readFileSync(path.join(data, 'profiles.json'), 'utf8')).devices[deviceId], 'the device is saved in profiles.json');
  } catch (error) {
    console.error(output.slice(-4000));
    throw error;
  }
  const size = (f) => `${(fs.statSync(f).size / 1024 / 1024).toFixed(1)} MB`;
  log(`archives: ${path.basename(tarFile)} ${size(tarFile)}, ${path.basename(zipFile)} ${size(zipFile)}`);
}

main()
  .then(
    () => {
      log('release bundle verified');
      process.exitCode = 0;
    },
    (error) => {
      console.error(`[verify] FAILED: ${error.message}`);
      process.exitCode = 1;
    }
  )
  .finally(async () => {
    for (const c of cleanups.reverse()) {
      try {
        await c();
      } catch {
        /* best effort */
      }
    }
  });
