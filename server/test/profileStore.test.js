const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ProfileStore = require('../services/profileStore');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tc-profiles-'));
}

test('profiles persist across instances (restart survival)', () => {
  const dir = tmpDir();
  const a = new ProfileStore(dir);
  a.upsertBroker('b1', { id: 'b1', host: '10.0.0.5', port: 1883, username: 'u', password: 'p' });
  a.setBrokerAdmin('b1', { type: 'emqx', url: 'http://h:18083/api/v5', apiKey: 'k', apiSecret: 's' });
  a.upsertOpcua('o1', { id: 'o1', endpointUrl: 'opc.tcp://plc:4840' });
  a.setCesmii({ endpoint: 'https://smip/graphql', userName: 'x' });
  a.setI3x({ baseUrl: 'http://i3x:8080' });

  a.flush();
  const b = new ProfileStore(dir); // fresh instance = simulated restart
  assert.strictEqual(b.brokers().length, 1);
  assert.strictEqual(b.brokers()[0].config.host, '10.0.0.5');
  assert.strictEqual(b.brokers()[0].admin.apiSecret, 's');
  assert.strictEqual(b.opcuaEndpoints()[0].endpointUrl, 'opc.tcp://plc:4840');
  assert.strictEqual(b.data.cesmii.endpoint, 'https://smip/graphql');
  assert.strictEqual(b.data.i3x.baseUrl, 'http://i3x:8080');
});

test('removals persist too', () => {
  const dir = tmpDir();
  const a = new ProfileStore(dir);
  a.upsertBroker('b1', { id: 'b1', host: 'h' });
  a.removeBroker('b1');
  a.setI3x({ baseUrl: 'http://x' });
  a.clearI3x();
  a.flush();

  const b = new ProfileStore(dir);
  assert.strictEqual(b.brokers().length, 0);
  assert.strictEqual(b.data.i3x, null);
});

test('profiles file is owner-only (0600)', () => {
  const dir = tmpDir();
  const a = new ProfileStore(dir);
  a.upsertBroker('b1', { id: 'b1', host: 'h', password: 'secret' });
  a.flush();
  const mode = fs.statSync(path.join(dir, 'profiles.json')).mode & 0o777;
  assert.strictEqual(mode, 0o600);
});

// A damaged profiles.json with nothing to recover from used to load as an EMPTY configuration
// (a plant's whole setup silently gone on the next save). It now refuses: the constructor throws,
// the server exits with the message, and the damaged file stays in place so the next start refuses too.
test('corrupt file with no backup is refused (throws), never replaced by an empty configuration', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'profiles.json');
  fs.writeFileSync(file, '{not json');
  assert.throws(() => new ProfileStore(dir), (e) => e.name === 'ProfileStoreCorruptError' && /no valid backup/.test(e.message) && /move profiles\.json out/.test(e.message));
  assert.strictEqual(fs.readFileSync(file, 'utf8'), '{not json', 'the damaged file is left in place');
  // ...so a second start refuses again instead of seeing "no file" and starting empty.
  assert.throws(() => new ProfileStore(dir), /no valid backup/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('corrupt profiles file is kept aside with a timestamp, not silently discarded', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manifold-prof-bak-'));
  const file = path.join(dir, 'profiles.json');
  fs.writeFileSync(file, '{ this is not json');
  let err;
  try {
    new ProfileStore(dir);
  } catch (e) {
    err = e;
  }
  assert.ok(err, 'refused');
  const copies = fs.readdirSync(dir).filter((f) => /^profiles\.json\.corrupt-\d{4}-\d{2}-\d{2}T/.test(f));
  assert.strictEqual(copies.length, 1, 'corrupt content must be preserved as profiles.json.corrupt-<timestamp>');
  assert.strictEqual(fs.readFileSync(path.join(dir, copies[0]), 'utf8'), '{ this is not json');
  assert.strictEqual(err.corruptCopy, path.join(dir, copies[0]));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a profiles.json that exists but cannot be read is refused, not treated as missing', () => {
  // A directory in its place gives EISDIR on read, the same branch as EACCES (which root cannot see).
  const dir = tmpDir();
  fs.mkdirSync(path.join(dir, 'profiles.json'));
  assert.throws(() => new ProfileStore(dir), /cannot be read/);
  fs.rmSync(dir, { recursive: true, force: true });
});
