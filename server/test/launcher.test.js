'use strict';

// bin/manifold (the POSIX launcher the service units run): env file loading, the Node.js version
// check, --version / --check / --print-token-help, and starting the server so that SIGTERM reaches
// Node directly (exec) and stops it cleanly.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { startServer } = require('./support/serverProcess');

const ROOT = path.join(__dirname, '..', '..');
const LAUNCHER = path.join(ROOT, 'bin', 'manifold');
const dirs = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'manifold-launcher-'));
  dirs.push(d);
  return d;
};
test.after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

/** Run the launcher with a clean Manifold environment (+ env). */
function launch(args, env = {}) {
  const base = { ...process.env };
  for (const k of Object.keys(base)) if (k.startsWith('MANIFOLD_') || k === 'PORT') delete base[k];
  return spawnSync('/bin/sh', [LAUNCHER, ...args], { env: { ...base, ...env }, encoding: 'utf8', timeout: 30000 });
}

test('--version prints the version from server/package.json', () => {
  const r = launch(['--version']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), `manifold ${require('../package.json').version}`);
});

test('--print-token-help explains how to create and set the token', () => {
  const r = launch(['--print-token-help']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /randomBytes\(32\)/);
  assert.match(r.stdout, /\/etc\/manifold\/manifold\.env/);
  assert.match(r.stdout, /MANIFOLD_AUTH_TOKEN=/);
});

test('env file: KEY=VALUE, comments, quotes, CRLF, export; the environment wins; bad names are ignored; nothing is executed', () => {
  const d = tmp();
  const marker = path.join(d, 'executed');
  fs.writeFileSync(
    path.join(d, 'm.env'),
    [
      '# a comment',
      '',
      'MANIFOLD_A=plain',
      'MANIFOLD_B="double quoted value"\r',
      "MANIFOLD_C='single'",
      'export MANIFOLD_D=exported',
      'MANIFOLD_E=from-file',
      'bad-name=1',
      `MANIFOLD_F=$(touch ${marker})`,
      'MANIFOLD_G=a=b=c'
    ].join('\n')
  );
  // A fake node that prints the environment it was given, in place of starting the server.
  const fake = path.join(d, 'node');
  fs.writeFileSync(fake, `#!/bin/sh\ncase "$1" in -e) exit 0 ;; esac\nenv | grep '^MANIFOLD_' | sort\n`, { mode: 0o755 });
  const r = launch([], { MANIFOLD_ENV_FILE: path.join(d, 'm.env'), MANIFOLD_NODE: fake, MANIFOLD_E: 'from-environment' });
  assert.equal(r.status, 0, r.stderr);
  const env = Object.fromEntries(r.stdout.trim().split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  assert.equal(env.MANIFOLD_A, 'plain');
  assert.equal(env.MANIFOLD_B, 'double quoted value');
  assert.equal(env.MANIFOLD_C, 'single');
  assert.equal(env.MANIFOLD_D, 'exported');
  assert.equal(env.MANIFOLD_E, 'from-environment', 'the environment wins over the file');
  assert.equal(env.MANIFOLD_F, `$(touch ${marker})`, 'kept literally');
  assert.equal(env.MANIFOLD_G, 'a=b=c');
  assert.equal(env.MANIFOLD_DATA_DIR, path.join(fs.realpathSync(ROOT), 'data'), 'data directory default: <app>/data');
  assert.ok(!fs.existsSync(marker), 'nothing in the file is executed');
  assert.match(r.stderr, /ignoring a line .*"bad-name" is not a variable name/);
});

test('Node.js missing or too old: a helpful message and exit 8', () => {
  let r = launch(['--version'], { MANIFOLD_NODE: '/nonexistent/node' });
  assert.equal(r.status, 8);
  assert.match(r.stderr, /Node\.js was not found .*20\.19 or newer/);
  const d = tmp();
  const old = path.join(d, 'node');
  fs.writeFileSync(old, '#!/bin/sh\ncase "$1" in -e) exit 1 ;; --version) echo v18.20.0 ;; esac\n', { mode: 0o755 });
  r = launch(['--version'], { MANIFOLD_NODE: old });
  assert.equal(r.status, 8);
  assert.match(r.stderr, /Node\.js v18\.20\.0 is too old\. Manifold needs Node\.js 20\.19 or newer/);
});

test('an unreadable MANIFOLD_ENV_FILE is an error, not silently ignored', () => {
  const r = launch(['--version'], { MANIFOLD_ENV_FILE: '/nonexistent/manifold.env' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /cannot be read/);
});

test('--check: passes on a fresh setup, fails (exit 1) with the reason when the port is taken or the configuration is damaged', async () => {
  const d = tmp();
  let r = launch(['--check'], { MANIFOLD_DATA_DIR: path.join(d, 'data'), PORT: '0' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Would start: Manifold \S+ on 127\.0\.0\.1:0, data directory .*no token/);
  assert.match(r.stdout, /All checks passed/);
  assert.ok(!fs.existsSync(path.join(d, 'data')), '--check creates nothing');

  const blocker = net.createServer();
  await new Promise((res) => blocker.listen(0, '127.0.0.1', res));
  try {
    r = launch(['--check'], { MANIFOLD_DATA_DIR: path.join(d, 'data'), PORT: String(blocker.address().port) });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /FAIL\s+port\s+port \d+ is already in use/);
  } finally {
    blocker.close();
  }

  fs.mkdirSync(path.join(d, 'data'));
  fs.writeFileSync(path.join(d, 'data', 'profiles.json'), '{broken');
  r = launch(['--check'], { MANIFOLD_DATA_DIR: path.join(d, 'data'), PORT: '0' });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /FAIL\s+configuration\s+profiles\.json is damaged .* will refuse to start/);
  fs.writeFileSync(path.join(d, 'data', 'profiles.json.bak'), '{}');
  r = launch(['--check'], { MANIFOLD_DATA_DIR: path.join(d, 'data'), PORT: '0' });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /WARN\s+configuration\s+.*will restore profiles\.json\.bak/);
});

test('the launcher starts the server; SIGTERM reaches Node (exec) and it exits 0', async () => {
  const d = tmp();
  fs.writeFileSync(path.join(d, 'manifold.env'), 'PORT=0\n');
  const s = await startServer({ dataDir: path.join(d, 'data'), command: '/bin/sh', args: [LAUNCHER], env: { MANIFOLD_ENV_FILE: path.join(d, 'manifold.env') } });
  try {
    assert.equal((await fetch(`${s.url}/ready`)).status, 200);
    const { code } = await s.stop('SIGTERM');
    assert.equal(code, 0, s.output());
  } finally {
    await s.kill();
  }
});
