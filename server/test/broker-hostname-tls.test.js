// A broker addressed by host name (the way every cloud broker is), with the certificate verified
// against that name, over all four transports. The other broker tests connect to 127.0.0.1 with
// verification off, which would not notice a lost server name or a broken connect-time lookup.

const { test } = require('node:test');
const assert = require('node:assert');
const net = require('net');
const tls = require('tls');
const http = require('http');
const https = require('https');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const Aedes = require('aedes');
const WebSocket = require('ws');

const MqttManager = require('../services/mqttManager');

function certFor(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'broker-name-'));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '5', '-subj', `/CN=${name}`, '-addext', `subjectAltName=DNS:${name}`,
      '-keyout', path.join(dir, 'k'), '-out', path.join(dir, 'c')], { stdio: 'ignore' });
    return { key: fs.readFileSync(path.join(dir, 'k')), cert: fs.readFileSync(path.join(dir, 'c')) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('a broker given by host name connects over mqtt, mqtts, ws and wss; TLS is verified against the name', async () => {
  const pair = certFor('localhost');
  const AedesClass = Aedes.Aedes || Aedes;
  const aedes = AedesClass.createBroker ? await AedesClass.createBroker() : new AedesClass();
  const overWs = (server) => new WebSocket.WebSocketServer({ server }).on('connection', (sock) => aedes.handle(WebSocket.createWebSocketStream(sock)));
  const servers = { mqtt: net.createServer(aedes.handle), mqtts: tls.createServer(pair, aedes.handle), ws: http.createServer(), wss: https.createServer(pair) };
  overWs(servers.ws);
  overWs(servers.wss);
  for (const s of Object.values(servers)) await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const manager = new MqttManager({ emit() {} });
  try {
    for (const [protocol, server] of Object.entries(servers)) {
      manager.connectToBroker({ id: protocol, host: 'localhost', port: server.address().port, protocol, ca: pair.cert.toString(), subscribeFilter: 'a/#', timeout: 5000 });
    }
    const all = () => Object.keys(servers).every((id) => manager.getConnection(id).status === 'connected');
    for (let waited = 0; waited < 10000 && !all(); waited += 25) await new Promise((r) => setTimeout(r, 25));
    for (const id of Object.keys(servers)) assert.strictEqual(manager.getConnection(id).status, 'connected', `${id}: ${manager.getConnection(id).error || ''}`);

    // The same certificate under a name it was not issued for must be refused: verification is on.
    const wrong = certFor('other.example');
    manager.connectToBroker({ id: 'wrong-ca', host: 'localhost', port: servers.mqtts.address().port, protocol: 'mqtts', ca: wrong.cert.toString(), subscribeFilter: 'a/#', timeout: 3000, reconnect: false });
    for (let waited = 0; waited < 5000 && manager.getConnection('wrong-ca').status === 'connecting'; waited += 25) await new Promise((r) => setTimeout(r, 25));
    assert.notStrictEqual(manager.getConnection('wrong-ca').status, 'connected');
  } finally {
    for (const id of [...Object.keys(servers), 'wrong-ca']) {
      try {
        manager.disconnectFromBroker(id);
      } catch {
        /* never connected */
      }
    }
    await new Promise((r) => aedes.close(r));
    for (const s of Object.values(servers)) s.close();
  }
});
