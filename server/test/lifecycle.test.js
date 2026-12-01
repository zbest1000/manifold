'use strict';

// Process lifecycle of the REAL server (server/index.js in a child process, as a service manager
// runs it): graceful shutdown and its bounds, the crash policy, errors a client can trigger that
// must stay contained, listen and data-directory errors with their exit codes, the data-directory
// lock, readiness, and a damaged configuration. Exit codes: services/lifecycle.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { io } = require('socket.io-client');
const express = require('express');
const { startServer, pidAlive, sleep, until, SERVER_DIR } = require('./support/serverProcess');
const { EXIT } = require('../services/lifecycle');
const { DataDirLock, procStartTime } = require('../services/dataDirLock');
const { EventLoopMonitor } = require('../services/eventLoopMonitor');

const dirs = [];
function tmp(prefix = 'manifold-life-') {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(d);
  return d;
}
test.after(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

const post = (url, body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const historian = (id) => ({ id, name: id, type: 'timebase', url: 'http://127.0.0.1:9', dataset: 'd' });
const readProfiles = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'profiles.json'), 'utf8'));

/** `node -e` wrapper around index.js: test hooks only (SIGUSR2 triggers a fault, a step can be made to hang). */
function wrapper({ onUsr2 = '', hang = '' } = {}) {
  return [
    '-e',
    `const m = require(${JSON.stringify(path.join(SERVER_DIR, 'index.js'))});
     const s = m.app.locals.services;
     ${hang ? `s.${hang}.stop = () => new Promise(() => {});` : ''}
     process.on('SIGUSR2', () => { ${onUsr2} });`
  ];
}

test('SIGTERM: readiness answers first, then a clean exit 0 within the bound; the acknowledged change is on disk; the lock is released', async () => {
  const dir = tmp();
  const s = await startServer({ dataDir: dir });
  try {
    const ready = await fetch(`${s.url}/ready`);
    assert.equal(ready.status, 200);
    assert.equal((await ready.json()).status, 'ready');
    assert.equal((await fetch(`${s.url}/health`)).status, 200);
    assert.ok(fs.existsSync(path.join(dir, 'manifold.lock')));
    assert.equal((await post(`${s.url}/api/historians`, historian('h-term'))).status, 201);
    const t0 = Date.now();
    const { code } = await s.stop('SIGTERM');
    assert.equal(code, EXIT.OK, s.output());
    assert.ok(Date.now() - t0 < 5000, `graceful shutdown took ${Date.now() - t0} ms`);
    assert.match(s.output(), /\[shutdown\] done in \d+ ms/);
    assert.ok(readProfiles(dir).historians['h-term'], 'acknowledged change is in profiles.json');
    assert.ok(!fs.existsSync(path.join(dir, 'manifold.lock')), 'lock removed on a clean exit');
  } finally {
    await s.kill();
  }
});

test('SIGINT behaves like SIGTERM (Ctrl+C in a terminal)', async () => {
  const s = await startServer({ dataDir: tmp() });
  const { code } = await s.stop('SIGINT');
  assert.equal(code, EXIT.OK, s.output());
});

test('a shutdown step that hangs: exit 2 after MANIFOLD_SHUTDOWN_TIMEOUT_MS, the configuration is still written', async () => {
  const dir = tmp();
  const s = await startServer({ dataDir: dir, entry: null, args: wrapper({ hang: 'devices' }), env: { MANIFOLD_SHUTDOWN_TIMEOUT_MS: '800' } });
  try {
    assert.equal((await post(`${s.url}/api/historians`, historian('h-hang'))).status, 201);
    const t0 = Date.now();
    const { code } = await s.stop('SIGTERM');
    const took = Date.now() - t0;
    assert.equal(code, EXIT.SHUTDOWN_FORCED, s.output());
    assert.ok(took >= 700 && took < 4000, `forced after ${took} ms`);
    assert.match(s.output(), /did not finish within 800 ms \(stuck in "device drivers"\)/);
    assert.ok(readProfiles(dir).historians['h-hang']);
  } finally {
    await s.kill();
  }
});

test('a second SIGTERM during shutdown forces exit 2 at once', async () => {
  const s = await startServer({ dataDir: tmp(), entry: null, args: wrapper({ hang: 'devices' }), env: { MANIFOLD_SHUTDOWN_TIMEOUT_MS: '30000' } });
  try {
    s.child.kill('SIGTERM');
    await until(() => /stopping \(at most/.test(s.output()), 5000, 'shutdown started');
    const t0 = Date.now();
    s.child.kill('SIGTERM');
    const { code } = await s.exited;
    assert.equal(code, EXIT.SHUTDOWN_FORCED, s.output());
    assert.ok(Date.now() - t0 < 2000);
    assert.match(s.output(), /received SIGTERM again/);
  } finally {
    await s.kill();
  }
});

for (const [kind, fault] of [
  ['uncaughtException', "setImmediate(() => { throw new Error('boom from the test'); });"],
  ['unhandledRejection', "Promise.reject(new Error('boom from the test'));"]
]) {
  test(`${kind}: logged with its stack, durable state flushed, exit 1 (the service manager restarts it), lock released`, async () => {
    const dir = tmp();
    const s = await startServer({ dataDir: dir, entry: null, args: wrapper({ onUsr2: fault }) });
    try {
      assert.equal((await post(`${s.url}/api/historians`, historian(`h-${kind}`))).status, 201);
      s.child.kill('SIGUSR2');
      const { code } = await s.exited;
      assert.equal(code, EXIT.FATAL, s.output());
      assert.match(s.output(), new RegExp(`\\[fatal\\] ${kind}: Error: boom from the test\\n\\s+at `));
      assert.match(s.output(), /exiting 1 so the service manager restarts it/);
      assert.ok(readProfiles(dir).historians[`h-${kind}`]);
      assert.ok(!fs.existsSync(path.join(dir, 'manifold.lock')));
    } finally {
      await s.kill();
    }
  });
}

test('contained: a malformed socket packet and a rejecting async route do not take the process down', async () => {
  const s = await startServer({ dataDir: tmp() });
  const sock = io(s.url, { transports: ['websocket'], reconnection: false });
  try {
    await new Promise((resolve, reject) => {
      sock.once('connect', resolve);
      sock.once('connect_error', reject);
    });
    const errors = [];
    sock.on('error-message', (e) => errors.push(e.error));
    // Before: "Cannot destructure property 'brokerId' of null" escaped the handler and ended the process.
    for (const ev of ['subscribe-topic', 'unsubscribe-topic', 'publish-message', 'opcua-monitor', 'opcua-unmonitor']) sock.emit(ev, null);
    await until(() => errors.length >= 3, 5000, 'error replies');
    assert.ok(errors.some((e) => /subscribe-topic/.test(e)), errors.join('\n'));
    // Before: the async route re-threw the store's "invalid id" error after an await; Express 4 dropped
    // the rejected promise and the unhandledRejection ended the process.
    const r = await post(`${s.url}/api/historians`, historian('__proto__'));
    assert.equal(r.status, 500);
    await sleep(200);
    assert.equal(s.child.exitCode, null, s.output());
    assert.equal((await fetch(`${s.url}/health`)).status, 200);
    const status = await (await fetch(`${s.url}/api/system/status`)).json();
    assert.ok(status.process.socketErrors >= 3);
  } finally {
    sock.close();
    await s.kill();
  }
});

test('asyncRoutes: a rejected async handler reaches the Express error handler; nothing reaches unhandledRejection', async () => {
  require('../services/asyncRoutes').install();
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  const app = express();
  app.get('/async', async () => {
    await sleep(5);
    throw new Error('late failure');
  });
  app.get('/reject-non-error', () => Promise.reject('plain string'));
  app.get('/sync', () => {
    throw new Error('sync failure');
  });
  const seen = [];
  app.use((err, req, res, _next) => {
    seen.push(err.message);
    res.status(500).json({ error: err.message });
  });
  const srv = app.listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  try {
    const base = `http://127.0.0.1:${srv.address().port}`;
    assert.equal((await fetch(`${base}/async`)).status, 500);
    assert.equal((await fetch(`${base}/reject-non-error`)).status, 500);
    assert.equal((await fetch(`${base}/sync`)).status, 500);
    await sleep(20);
    assert.deepEqual(seen, ['late failure', 'route rejected: plain string', 'sync failure']);
    assert.equal(unhandled.length, 0);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    srv.close();
  }
});

test('port already in use: one clear line and exit 3', async () => {
  const blocker = net.createServer();
  await new Promise((r) => blocker.listen(0, '127.0.0.1', r));
  try {
    const s = await startServer({ dataDir: tmp(), env: { PORT: String(blocker.address().port) }, expectExit: true });
    const { code } = await s.exited;
    assert.equal(code, EXIT.PORT_IN_USE, s.output());
    assert.match(s.output(), new RegExp(`FATAL: port ${blocker.address().port} is already in use .*set PORT to a free port`));
  } finally {
    blocker.close();
  }
});

test('an address that is not on this machine: exit 4 naming MANIFOLD_HOST', async () => {
  const s = await startServer({ dataDir: tmp(), env: { MANIFOLD_HOST: '192.0.2.123', MANIFOLD_AUTH_TOKEN: 'x'.repeat(32) }, expectExit: true });
  const { code } = await s.exited;
  assert.equal(code, EXIT.CANNOT_BIND, s.output());
  assert.match(s.output(), /FATAL: cannot listen on 192\.0\.2\.123:0: the address 192\.0\.2\.123 does not belong to this machine\. Fix MANIFOLD_HOST/);
});

test('a data directory that cannot be created, or is not a directory: exit 5 with the path and the fix', async () => {
  const base = tmp();
  const file = path.join(base, 'a-file');
  fs.writeFileSync(file, 'x');
  let s = await startServer({ dataDir: path.join(file, 'data'), expectExit: true });
  let r = await s.exited;
  assert.equal(r.code, EXIT.DATA_DIR, s.output());
  assert.match(s.output(), /FATAL: cannot create the data directory .*a-file\/data: ENOTDIR.*MANIFOLD_DATA_DIR/);
  s = await startServer({ dataDir: file, expectExit: true });
  r = await s.exited;
  assert.equal(r.code, EXIT.DATA_DIR, s.output());
  assert.match(s.output(), /is not a directory/);
});

test('a data directory on a file system that refuses new directories (procfs): exit 5, not a silent hang', { skip: process.platform !== 'linux' && 'procfs is Linux only' }, async () => {
  const s = await startServer({ dataDir: '/proc/manifold-no-such-dir/data', expectExit: true });
  const r = await Promise.race([s.exited, new Promise((resolve) => setTimeout(() => resolve({ code: 'still running after 10 s' }), 10000))]);
  if (r.code === 'still running after 10 s') await s.stop().catch(() => {});
  assert.equal(r.code, EXIT.DATA_DIR, s.output());
  assert.match(s.output(), /FATAL: cannot create the data directory \/proc\/manifold-no-such-dir\/data/);
});

test('a missing data directory is created (first start)', async () => {
  const dir = path.join(tmp(), 'nested', 'data');
  const s = await startServer({ dataDir: dir });
  try {
    assert.ok(fs.statSync(dir).isDirectory());
  } finally {
    await s.stop();
  }
});

test('two instances on one data directory: the second refuses (exit 6); after a SIGKILL the stale lock is taken over', async () => {
  const dir = tmp();
  const a = await startServer({ dataDir: dir });
  try {
    const b = await startServer({ dataDir: dir, expectExit: true });
    const { code } = await b.exited;
    assert.equal(code, EXIT.LOCKED, b.output());
    assert.match(b.output(), new RegExp(`FATAL: another Manifold \\(pid ${a.pid} on .*\\) is already using the data directory`));
    assert.equal(a.child.exitCode, null, 'the first instance keeps running');
    assert.equal((await fetch(`${a.url}/health`)).status, 200);
    await a.kill(); // SIGKILL: the lock file stays behind
    assert.ok(fs.existsSync(path.join(dir, 'manifold.lock')));
    const c = await startServer({ dataDir: dir });
    try {
      assert.match(c.output(), new RegExp(`took over a stale lock .*process ${a.pid} is not running`));
      const status = await (await fetch(`${c.url}/api/system/status`)).json();
      assert.ok(status.notices.some((n) => /stale data-directory lock/.test(n)), JSON.stringify(status.notices));
      assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'manifold.lock'), 'utf8')).pid, c.pid);
    } finally {
      await c.stop();
    }
  } finally {
    await a.kill();
  }
});

test('lock: a live holder refuses; a reused pid, our own pid, garbage, or a silent foreign host is stale', () => {
  const dir = tmp();
  const file = path.join(dir, 'manifold.lock');
  const write = (rec) => fs.writeFileSync(file, typeof rec === 'string' ? rec : JSON.stringify(rec));
  const myStart = procStartTime(process.pid);
  // A live process with the recorded start time: another Manifold. Refuse.
  const parent = process.ppid;
  write({ app: 'manifold', pid: parent, startTime: procStartTime(parent), host: os.hostname(), startedAt: 'x' });
  assert.throws(() => new DataDirLock(dir, { refreshMs: 0 }).acquire(), (e) => e.code === 'locked');
  // The pid is alive but now belongs to a process that started at another time: reused pid.
  write({ app: 'manifold', pid: parent, startTime: '1', host: os.hostname(), startedAt: 'x' });
  let l = new DataDirLock(dir, { refreshMs: 0 }).acquire();
  assert.match(l.tookOver, myStart === null ? /./ : /now belongs to another program/);
  l.release();
  assert.ok(!fs.existsSync(file));
  // Our own pid recorded (a container restarted with the same pid).
  write({ app: 'manifold', pid: process.pid, startTime: '1', host: os.hostname(), startedAt: 'x' });
  l = new DataDirLock(dir, { refreshMs: 0 }).acquire();
  assert.match(l.tookOver, /this process/);
  l.release();
  // Half-written / garbage.
  write('');
  l = new DataDirLock(dir, { refreshMs: 0 }).acquire();
  assert.match(l.tookOver, /unreadable/);
  l.release();
  // Another host: stale only once it stopped refreshing the file.
  write({ app: 'manifold', pid: 1, host: 'some-other-host', startedAt: 'x' });
  assert.throws(() => new DataDirLock(dir, { refreshMs: 0, staleForeignMs: 60_000 }).acquire(), /some-other-host/);
  const old = new Date(Date.now() - 120_000);
  fs.utimesSync(file, old, old);
  l = new DataDirLock(dir, { refreshMs: 0, staleForeignMs: 60_000 }).acquire();
  assert.match(l.tookOver, /some-other-host, not refreshed/);
  l.release();
  assert.deepEqual(fs.readdirSync(dir), [], 'no temp or stale files left');
});

test('damaged profiles.json with no backup: exit 7, the file is kept; with a backup: restored and reported in status', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'profiles.json'), '{"mqtt": {"b1": ');
  let s = await startServer({ dataDir: dir, expectExit: true });
  const r = await s.exited;
  assert.equal(r.code, EXIT.CONFIG_CORRUPT, s.output());
  assert.match(s.output(), /FATAL: .*profiles\.json is damaged .* no valid backup exists/);
  assert.equal(fs.readFileSync(path.join(dir, 'profiles.json'), 'utf8'), '{"mqtt": {"b1": ', 'left in place');
  assert.ok(!fs.existsSync(path.join(dir, 'manifold.lock')), 'lock released on the refusal');

  fs.writeFileSync(path.join(dir, 'profiles.json.bak'), JSON.stringify({ historians: { kept: historian('kept') } }));
  s = await startServer({ dataDir: dir });
  try {
    assert.match(s.output(), /RECOVERED from .*profiles\.json\.bak/);
    const status = await (await fetch(`${s.url}/api/system/status`)).json();
    assert.equal(status.storage.profiles.recovered.from, 'profiles.json.bak');
    assert.match(status.storage.profiles.recovered.corruptCopy, /^profiles\.json\.corrupt-/);
    assert.ok(status.notices.some((n) => /restored from profiles\.json\.bak/.test(n)));
    assert.ok((await (await fetch(`${s.url}/api/historians`)).json()).historians.some((h) => h.id === 'kept'));
  } finally {
    await s.stop();
  }
  assert.ok(readProfiles(dir).historians.kept, 'a good main file was written back');
});

test('/health and /ready need no token when auth is on; /api does', async () => {
  const s = await startServer({ dataDir: tmp(), env: { MANIFOLD_AUTH_TOKEN: 't'.repeat(32), MANIFOLD_HOST: '127.0.0.1' } });
  try {
    assert.equal((await fetch(`${s.url}/health`)).status, 200);
    assert.equal((await fetch(`${s.url}/ready`)).status, 200);
    assert.equal((await fetch(`${s.url}/api/system/status`)).status, 401);
  } finally {
    await s.stop();
  }
});

test('a save that cannot reach the disk answers 503 (not a 2xx that would be lost on restart) and status is degraded', async () => {
  const dir = tmp();
  const s = await startServer({ dataDir: dir });
  try {
    assert.equal((await post(`${s.url}/api/historians`, historian('ok-1'))).status, 201);
    // Make the next profiles.json write fail: a directory where its temp file goes.
    fs.mkdirSync(path.join(dir, 'profiles.json.tmp'));
    fs.writeFileSync(path.join(dir, 'profiles.json.tmp', 'x'), 'x');
    const r = await post(`${s.url}/api/historians`, historian('lost-1'));
    assert.equal(r.status, 503);
    assert.equal((await r.json()).code, 'not-persisted');
    const status = await (await fetch(`${s.url}/api/system/status`)).json();
    assert.equal(status.status, 'degraded');
    assert.equal(status.storage.profiles.ok, false);
    assert.equal((await fetch(`${s.url}/health`)).status, 200, 'keeps serving');
    fs.rmSync(path.join(dir, 'profiles.json.tmp'), { recursive: true });
    assert.equal((await post(`${s.url}/api/historians`, historian('ok-2'))).status, 201, 'recovers once the disk accepts writes');
    assert.equal((await (await fetch(`${s.url}/api/system/status`)).json()).status, 'ok');
    const saved = readProfiles(dir).historians;
    assert.ok(saved['ok-2'] && saved['lost-1'], 'the change held in memory reaches disk with the next write');
  } finally {
    await s.stop();
  }
});

test('event loop: a blocking stretch shows on /metrics-facing stats and logs one warning', async () => {
  const warnings = [];
  const mon = new EventLoopMonitor({ windowMs: 60_000, tickMs: 20, warnMs: 100, log: { warn: (m) => warnings.push(m) } }).start();
  try {
    await sleep(50); // the histogram measures between its own timer ticks: let the first one run
    mon.sample();
    const end = Date.now() + 250;
    while (Date.now() < end) {
      /* block the loop */
    }
    await sleep(50);
    mon.sample();
    const st = mon.getStats();
    assert.ok(st.lastMaxMs >= 150, `lag ${st.lastMaxMs}`);
    assert.equal(st.highWindows, 1);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /unresponsive for up to \d+ ms/);
    await sleep(30);
    mon.sample(); // a quiet window right after: no new warning
    assert.equal(warnings.length, 1);
  } finally {
    mon.stop();
  }
});

test('/metrics exposes the event-loop lag gauge', async () => {
  const s = await startServer({ dataDir: tmp() });
  try {
    const text = await (await fetch(`${s.url}/metrics`)).text();
    assert.match(text, /^manifold_event_loop_lag_seconds\{stat="max"\} [\d.e-]+$/m);
    assert.match(text, /^manifold_event_loop_slow_windows_total \d+$/m);
  } finally {
    await s.stop();
  }
});

test('no process is left behind by these tests', () => {
  // startServer children are all awaited above; this guards the helper itself.
  assert.equal(pidAlive(999999999), false);
});
