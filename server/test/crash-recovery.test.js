'use strict';

/**
 * Kill test: the REAL server in a child process on a temp data directory, under real load, killed
 * with SIGKILL at random moments and restarted, many times (MANIFOLD_KILL_ITERATIONS, default 25).
 *
 * Load while it runs (all from this process, nothing faked inside the server):
 *  - configuration saves in a loop over HTTP (historian entries with a rising counter),
 *  - an in-process MQTT broker (aedes) feeding a pipeline into a fake Timebase historian that goes
 *    down (503) and up at random, so points are spilled to disk by store-and-forward,
 *  - an alert rule that fires and clears, a file recording,
 *  - a Modbus simulator polled by a device driver (a child process) and a mapping publishing it.
 *
 * After every kill, BEFORE the restart (what is on disk is what survived):
 *  - profiles.json parses and holds every acknowledged (HTTP 2xx) change: for each entry the stored
 *    counter is >= the last acknowledged one (a request in flight at the kill may also have landed);
 *  - the driver host processes of the killed server exit by themselves (IPC channel closed);
 *  - the outbox spill on disk is read: every complete line past the cursor is a DURABLE point.
 * After every restart: /health and /ready answer; no temp file is left; the alert journal and the
 * recording are readable; the broker reconnects; the mapping publishes again; pipelines resume.
 *
 * Guarantee verified at the end (historian up, outbox drained): every point that was durable (in the
 * spill on disk) at any kill is delivered at least once; a point is delivered more than once only
 * if it was durable at a kill (re-sent because the kill came between the historian accepting it and
 * the cursor update), and duplicates stay under one batch per kill. Points still in memory at a
 * kill (not yet sent, not yet spilled: at most the last ~2 s) are not covered: store-and-forward
 * protects points from the moment they are on disk.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const Aedes = require('aedes');
const mqtt = require('mqtt');
const { startServer, pidAlive, sleep, until } = require('./support/serverProcess');
const { startSimulator } = require('./support/modbusSimulator');

const ITERATIONS = Number(process.env.MANIFOLD_KILL_ITERATIONS) || 25;
const SEED = Number(process.env.MANIFOLD_KILL_SEED) || Date.now() % 1e9;
const BATCH = 1000; // HistorianOutbox batch size

function prng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

async function startBroker() {
  const AedesClass = Aedes.Aedes || Aedes;
  const aedes = AedesClass.createBroker ? await AedesClass.createBroker() : new AedesClass();
  const server = net.createServer(aedes.handle);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: server.address().port,
    close: async () => {
      await new Promise((r) => aedes.close(r));
      await new Promise((r) => server.close(r));
    }
  };
}

/** Fake Timebase: records every accepted TVQ by its value (the sequence number); 503 while down. */
async function startHistorian() {
  const counts = new Map(); // seq -> times accepted
  let up = true;
  let requests = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      requests++;
      if (!up) {
        res.writeHead(503).end('down for the test');
        return;
      }
      try {
        for (const tvqs of Object.values(JSON.parse(body))) {
          for (const p of tvqs) counts.set(Number(p.v), (counts.get(Number(p.v)) || 0) + 1);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
      } catch {
        res.writeHead(400).end('bad body');
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    counts,
    setUp: (v) => (up = v),
    requests: () => requests,
    close: () => new Promise((r) => server.close(r))
  };
}

/** Durable outbox points on disk: complete lines past the cursor in <data>/outbox/<id>.*.seg. */
function durableSpill(dataDir, id) {
  const dir = path.join(dataDir, 'outbox');
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const segs = names.filter((n) => n.startsWith(`${id}.`) && n.endsWith('.seg')).sort();
  let cursor = null;
  try {
    cursor = JSON.parse(fs.readFileSync(path.join(dir, `${id}.cursor`), 'utf8'));
  } catch {
    /* none: offset 0 */
  }
  const out = [];
  segs.forEach((name, i) => {
    let buf = fs.readFileSync(path.join(dir, name));
    if (i === 0 && cursor && cursor.seg === name) buf = buf.subarray(Math.min(cursor.offset, buf.length));
    const text = buf.toString('utf8');
    const complete = text.slice(0, text.lastIndexOf('\n') + 1);
    for (const line of complete.split('\n')) {
      if (!line) continue;
      try {
        out.push(Number(JSON.parse(line).value));
      } catch {
        /* a damaged line is skipped by the outbox too */
      }
    }
  });
  return out;
}

const tempFiles = (dir) => {
  const found = [];
  for (const d of [dir, path.join(dir, 'outbox'), path.join(dir, 'recordings')]) {
    try {
      for (const n of fs.readdirSync(d)) if (n.endsWith('.tmp')) found.push(path.join(d, n));
    } catch {
      /* no such dir */
    }
  }
  return found;
};

const json = (r) => r.json();
const post = (url, body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

async function outboxPending(url) {
  const text = await (await fetch(`${url}/metrics`)).text();
  const m = /^manifold_outbox_pending_points\{historian="kh"\} (\d+)/m.exec(text);
  return m ? Number(m[1]) : 0;
}

test(`kill test: ${ITERATIONS} SIGKILLs at random moments under load, then a SIGTERM; nothing acknowledged is lost`, { timeout: 30 * 60 * 1000 }, async (t) => {
  const rand = prng(SEED);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manifold-kill-'));
  const broker = await startBroker();
  const historian = await startHistorian();
  const sim = await startSimulator({ port: 0, units: { 1: { holding: {} } } });
  let reg = 0;
  const simTicker = setInterval(() => sim.setRegister(1, 'holding', 100, ++reg % 65536), 200);
  const publisher = mqtt.connect(`mqtt://127.0.0.1:${broker.port}`, { clientId: 'kill-publisher' });
  const witness = mqtt.connect(`mqtt://127.0.0.1:${broker.port}`, { clientId: 'kill-witness' });
  await Promise.all([new Promise((r) => publisher.on('connect', r)), new Promise((r) => witness.on('connect', r))]);
  let mapped = 0;
  witness.on('message', (topic) => {
    if (topic.startsWith('kill/map/')) mapped++;
  });
  await new Promise((r) => witness.subscribe('kill/map/#', r));

  const env = { MANIFOLD_ALLOW_LOOPBACK_DEVICES: '1', MANIFOLD_RATE_MAX: '100000' };
  const acked = new Map(); // config id -> last acknowledged counter
  const durable = new Set(); // seqs on disk in the spill at some kill
  let seq = 0;
  let counter = 0;
  let server = null;
  const stats = { kills: 0, durableAtKill: 0, tempFilesAfterKill: 0, maxRestartMs: 0 };
  t.diagnostic(`seed ${SEED} (MANIFOLD_KILL_SEED=${SEED} reproduces the kill timings)`);

  try {
    // ---- first start: configure everything through the API ----------------------------------
    server = await startServer({ dataDir, env });
    const u = server.url;
    assert.equal((await post(`${u}/api/mqtt/brokers`, { id: 'kb', name: 'kill broker', host: '127.0.0.1', port: broker.port, protocol: 'mqtt', autoSubscribe: true, reconnect: true, reconnectPeriod: 500 })).status, 202);
    assert.equal((await post(`${u}/api/historians`, { id: 'kh', name: 'kill historian', type: 'timebase', url: historian.url, dataset: 'd' })).status, 201);
    await until(async () => (await json(await fetch(`${u}/api/mqtt/brokers`))).brokers.find((b) => b.id === 'kb')?.status === 'connected', 10000, 'broker connected');
    assert.equal((await post(`${u}/api/pipelines`, { id: 'kp', name: 'kill route', source: { brokerId: 'kb', filter: 'kill/p/#' }, transforms: [], target: { type: 'historian', historianId: 'kh' } })).status, 201);
    assert.equal((await post(`${u}/api/alerts/rules`, { name: 'kill alarm', type: 'value-threshold', brokerId: 'kb', topic: 'kill/alarm', field: 'value', op: '>', value: 50, sustainMs: 0 })).status, 201);
    const rec = await post(`${u}/api/recorder`, { name: 'kill recording', brokerId: 'kb', filter: 'kill/p/#', target: { type: 'file' } });
    assert.equal(rec.status, 201);
    const recId = (await rec.json()).id;
    const dev = await post(`${u}/api/devices`, { name: 'kill plc', protocol: 'modbus-tcp', host: '127.0.0.1', port: sim.port, unitId: 1, enabled: true, pollGroups: [{ id: 'default', intervalMs: 200 }], tags: [{ key: 'a', address: '40101', type: 'uint16', pollGroup: 'default' }] });
    assert.equal(dev.status, 201, await dev.clone().text());
    const deviceId = (await dev.json()).id;
    const map = await post(`${u}/api/tags/bindings`, { name: 'kill mapping', source: { type: 'device', deviceId, tags: [{ address: 'a', name: 'a' }] }, target: { mode: 'mqtt', brokerId: 'kb', assetPath: 'kill/map', format: 'envelope', layout: 'topic-per-tag' } });
    assert.equal(map.status, 201, await map.clone().text());

    for (let i = 0; i <= ITERATIONS; i++) {
      const s = server;
      // ---- after a restart: the server is whole again --------------------------------------
      assert.equal((await fetch(`${s.url}/health`)).status, 200);
      assert.equal((await fetch(`${s.url}/ready`)).status, 200);
      assert.deepEqual(tempFiles(dataDir), [], 'no temp file left after start-up');
      await until(async () => (await json(await fetch(`${s.url}/api/mqtt/brokers`))).brokers.find((b) => b.id === 'kb')?.status === 'connected', 15000, `broker reconnected (iteration ${i})`);
      const mappedBefore = mapped;
      await until(() => mapped > mappedBefore, 15000, `mapping publishing again (iteration ${i})`);
      assert.equal((await fetch(`${s.url}/api/alerts/history?limit=5`)).status, 200, 'alert journal readable');
      assert.equal((await fetch(`${s.url}/api/recorder/${recId}/data?limit=5`)).status, 200, 'recording readable');
      const hosts = (await json(await fetch(`${s.url}/api/devices`))).hosts;
      const driverPids = Object.values(hosts).map((h) => h.pid).filter(Boolean);
      assert.ok(driverPids.length >= 1, 'a driver host process is running');
      if (i === ITERATIONS) break;

      // ---- load, then a SIGKILL at a random moment -----------------------------------------
      let running = true;
      const configLoop = (async () => {
        while (running) {
          const id = `cfg-${Math.floor(rand() * 8)}`;
          const n = ++counter;
          try {
            const r = await post(`${s.url}/api/historians`, { id, name: `n${n}`, type: 'timebase', url: 'http://127.0.0.1:9', dataset: 'cfg' });
            if (r.ok) acked.set(id, Math.max(acked.get(id) || 0, n));
          } catch {
            return; // killed mid-request: not acknowledged
          }
        }
      })();
      const pubTimer = setInterval(() => {
        for (let k = 0; k < 10; k++) {
          const n = ++seq;
          publisher.publish(`kill/p/${n}`, String(n));
        }
        publisher.publish('kill/alarm', JSON.stringify({ value: rand() < 0.5 ? 10 : 90 }));
      }, 50);
      // Historian for this window: down the whole time (every flush spills), up, or flapping.
      const mode = i % 3 === 0 ? 'down' : rand() < 0.5 ? 'up' : 'flap';
      historian.setUp(mode !== 'down');
      const flapTimer = setInterval(() => mode === 'flap' && historian.setUp(rand() < 0.5), 300);
      await sleep(1000 + Math.floor(rand() * 3000)); // the outbox flushes every 2 s: long enough to deliver and to spill
      if (process.env.MANIFOLD_KILL_VERBOSE) {
        const m = await (await fetch(`${s.url}/metrics`)).text().catch(() => '');
        t.diagnostic(`iteration ${i}: published ${seq}, historian requests ${historian.requests()}, delivered ${historian.counts.size}; ${(m.match(/^manifold_outbox_\w+_points\{historian="kh"\} \d+$/gm) || []).join(', ')}`);
      }
      s.child.kill('SIGKILL');
      await s.exited;
      running = false;
      clearInterval(pubTimer);
      clearInterval(flapTimer);
      await configLoop;
      stats.kills++;

      // ---- what survived on disk -------------------------------------------------------------
      const profiles = JSON.parse(fs.readFileSync(path.join(dataDir, 'profiles.json'), 'utf8'));
      for (const [id, n] of acked) {
        const stored = Number(String(profiles.historians[id]?.name || 'n0').slice(1));
        assert.ok(stored >= n, `acknowledged change ${id}=n${n} missing after kill ${i} (stored n${stored})`);
      }
      for (const v of durableSpill(dataDir, 'kh')) {
        durable.add(v);
        stats.durableAtKill++;
      }
      stats.tempFilesAfterKill += tempFiles(dataDir).length;
      await until(() => driverPids.every((pid) => !pidAlive(pid)), 5000, `driver hosts ${driverPids.join(',')} of the killed server to exit`);
      const lines = fs.readFileSync(path.join(dataDir, 'alerts.jsonl'), 'utf8').split('\n').filter(Boolean);
      assert.ok(lines.length > 0, 'alert journal on disk');

      const t0 = Date.now();
      server = await startServer({ dataDir, env });
      stats.maxRestartMs = Math.max(stats.maxRestartMs, Date.now() - t0);
    }

    // ---- historian up for good: drain, then account for every point -------------------------
    historian.setUp(true);
    let zeroes = 0;
    await until(async () => {
      zeroes = (await outboxPending(server.url)) === 0 && durableSpill(dataDir, 'kh').length === 0 ? zeroes + 1 : 0;
      return zeroes >= 3;
    }, 120000, 'outbox drained', 500);
    const lostDurable = [...durable].filter((v) => !historian.counts.has(v));
    const dupes = [...historian.counts].filter(([, c]) => c > 1);
    const dupNotDurable = dupes.filter(([v]) => !durable.has(v));
    const dupExtra = dupes.reduce((a, [, c]) => a + c - 1, 0);
    let notDelivered = 0;
    for (let v = 1; v <= seq; v++) if (!historian.counts.has(v)) notDelivered++;
    t.diagnostic(
      `kills ${stats.kills}; points published ${seq}, delivered ${historian.counts.size} distinct; durable at a kill ${durable.size}, ` +
        `durable lost ${lostDurable.length}; duplicate deliveries ${dupExtra} (of points durable at a kill: ${dupes.length - dupNotDurable.length}); ` +
        `in memory at a kill, never delivered: ${notDelivered}; temp files seen right after kills ${stats.tempFilesAfterKill}; ` +
        `config saves acknowledged ${acked.size} ids / ${counter} attempts; slowest restart ${stats.maxRestartMs} ms; historian requests ${historian.requests()}`
    );
    assert.ok(durable.size > 0, 'the historian outages produced spilled points (the test exercised store-and-forward)');
    assert.deepEqual(lostDurable, [], 'every point that was on disk at a kill is delivered');
    assert.deepEqual(dupNotDurable.map(([v]) => v), [], 'only points that were on disk at a kill are ever delivered twice');
    assert.ok(dupExtra <= stats.kills * BATCH, `duplicates ${dupExtra} stay under one batch per kill`);

    // ---- SIGTERM under load with the historian down: clean, fast, nothing lost --------------
    historian.setUp(false);
    const from = seq + 1;
    const pubTimer = setInterval(() => {
      for (let k = 0; k < 10; k++) publisher.publish(`kill/p/${++seq}`, String(seq));
    }, 50);
    await sleep(1500);
    clearInterval(pubTimer);
    await sleep(800); // let the server ingest what is already on its way
    const t0 = Date.now();
    const { code } = await server.stop('SIGTERM');
    const took = Date.now() - t0;
    assert.equal(code, 0, server.output().slice(-2000));
    assert.ok(took < 8000, `SIGTERM exit took ${took} ms`);
    assert.ok(!fs.existsSync(path.join(dataDir, 'manifold.lock')));
    historian.setUp(true);
    server = await startServer({ dataDir, env });
    await until(async () => (await outboxPending(server.url)) === 0 && durableSpill(dataDir, 'kh').length === 0, 60000, 'drained after SIGTERM', 500);
    const missing = [];
    for (let v = from; v <= seq; v++) if (!historian.counts.has(v)) missing.push(v);
    t.diagnostic(`SIGTERM: exit 0 in ${took} ms; ${seq - from + 1} points published with the historian down, ${missing.length} missing after restart`);
    assert.deepEqual(missing, [], 'every point received before SIGTERM is delivered after the restart');
    await server.stop('SIGTERM');
  } finally {
    await server?.kill();
    clearInterval(simTicker);
    publisher.end(true);
    witness.end(true);
    await sim.close();
    await historian.close();
    await broker.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
