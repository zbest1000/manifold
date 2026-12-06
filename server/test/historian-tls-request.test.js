'use strict';

// An HTTPS historian with "allow self-signed" or a CA certificate must really connect.
// These options attach an undici Agent to the request. The request was then sent with the fetch
// built into Node, which is a different undici and rejects an Agent of the installed package:
// every write and read to such a historian failed with "fetch failed". The older tests only
// checked that an Agent was attached, with a fake fetch, so nothing sent a real request.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const https = require('https');

const historians = require('../services/historians');
const { fetchWithTimeout } = require('../services/httpTimeout');
const { KEY, CERT } = require('./support/tlsFixture');

const POINTS = [{ tag: 'plant/line1/temp', ts: 1_700_000_000_000, value: 21.5 }];

test('an HTTPS historian with a self-signed certificate is written with sslInsecure or sslRootCert, and refused without', async () => {
  const requests = [];
  const sockets = new Set();
  const server = https.createServer({ key: KEY, cert: CERT }, (req, res) => {
    req.resume();
    req.on('end', () => {
      requests.push(req.url);
      res.writeHead(204);
      res.end();
    });
  });
  server.on('connection', (c) => {
    sockets.add(c);
    c.on('close', () => sockets.delete(c));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const base = { type: 'influxdb', url: `https://localhost:${server.address().port}`, org: 'o', bucket: 'b', token: 't' };
    assert.equal((await historians.writePoints({ ...base, sslInsecure: true }, POINTS)).written, 1);
    assert.equal((await historians.writePoints({ ...base, sslRootCert: CERT }, POINTS)).written, 1);
    assert.equal(requests.length, 2);
    // Verification is still on by default: without either option the certificate is refused.
    await assert.rejects(historians.writePoints(base, POINTS), /TLS certificate rejected/);
    assert.equal(requests.length, 2);
    // The store-and-forward outbox sends through the same path.
    assert.equal((await historians.writePoints({ ...base, sslInsecure: true }, POINTS, (u, o) => fetchWithTimeout(u, o, 5000))).written, 1);
    assert.equal(requests.length, 3);
  } finally {
    for (const s of sockets) s.destroy();
    await new Promise((r) => server.close(() => r()));
  }
});
