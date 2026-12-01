'use strict';

// A driver host the supervisor parked after a crash loop is visible in GET /api/devices (hosts) and
// can be resumed with POST /api/devices/hosts/:hostId/resume. The supervisor half (parking, unpark)
// is in driver-supervisor.test.js; this is the HTTP surface on a real supervisor and host process.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const express = require('express');
const { DriverSupervisor } = require('../services/driverSupervisor');
const { DeviceManager } = require('../services/deviceManager');

const FAKE = path.join(__dirname, 'support', 'fakeDriver.js');

async function until(fn, timeoutMs, what) {
  const end = Date.now() + timeoutMs;
  while (!fn()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

test('parked host: listed with state "parked", resumed over HTTP (200), a second resume is 409, unknown host 404', async () => {
  const supervisor = new DriverSupervisor({ drivers: { fake: FAKE }, backoff: { initialMs: 10, maxMs: 20 }, crashLoop: { max: 1, windowMs: 60000 }, heartbeatMs: 100 });
  // The manager's resumeHost/hosts over this supervisor (the rest of DeviceManager is not needed here).
  const devices = { supervisor, io: null, hosts: DeviceManager.prototype.hosts, resumeHost: DeviceManager.prototype.resumeHost };
  const app = express();
  app.use(express.json());
  app.locals.services = { devices };
  app.use('/api/devices', require('../routes/devices'));
  const srv = app.listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}/api/devices`;
  try {
    supervisor.setDevices([{ id: 'd1', name: 'd1', protocol: 'fake', host: '127.0.0.1', port: 502, limits: { requestDeadlineMs: 500, connectTimeoutMs: 500 }, pollGroups: [{ id: 'default', intervalMs: 50 }], tags: [{ key: 't' }], fake: { crashAfterMs: 10 } }]);
    await until(() => devices.hosts().fake?.state === 'parked', 15000, 'parked');
    const restarts = devices.hosts().fake.restarts;
    const r = await fetch(`${base}/hosts/fake/resume`, { method: 'POST' });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.ok, true);
    assert.ok(['starting', 'running', 'backoff'].includes(body.host.state), body.host.state);
    assert.equal((await fetch(`${base}/hosts/fake/resume`, { method: 'POST' })).status, 409);
    await until(() => devices.hosts().fake?.state === 'parked', 15000, 'parked again (the fake still crashes)');
    assert.ok(devices.hosts().fake.restarts >= restarts);
    assert.equal((await fetch(`${base}/hosts/nope/resume`, { method: 'POST' })).status, 404);
  } finally {
    srv.close();
    await supervisor.shutdown();
  }
});
