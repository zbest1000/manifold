'use strict';

/**
 * `bin/manifold --check` (also `node server/tools/check.js`): look before you start. Reads the same
 * environment the server would (after bin/manifold loaded manifold.env), checks without changing
 * anything, prints what would start, and exits 0 when everything passed, 1 otherwise.
 *
 * Checks: Node.js version; the data directory exists or can be created and is writable; no other
 * Manifold holds its lock; profiles.json parses (or a backup would be restored); the port is free
 * on the bind address; the built web UI is present; the token settings.
 */

const fs = require('fs');
const net = require('net');
const path = require('path');

const SERVER_DIR = path.join(__dirname, '..');
const MIN_NODE = [20, 19, 0];

const results = [];
const ok = (what, detail) => results.push({ ok: true, what, detail });
const bad = (what, detail) => results.push({ ok: false, what, detail });
const warn = (what, detail) => results.push({ ok: true, warn: true, what, detail });

function nodeVersionOk(v = process.versions.node) {
  const p = v.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (p[i] > MIN_NODE[i]) return true;
    if (p[i] < MIN_NODE[i]) return false;
  }
  return true;
}

function checkDataDir(dir) {
  let existed = true;
  try {
    const st = fs.statSync(dir);
    if (!st.isDirectory()) return bad('data directory', `${dir} exists but is not a directory`);
  } catch (error) {
    if (error.code !== 'ENOENT') return bad('data directory', `${dir}: ${error.code}`);
    existed = false;
  }
  // Find the nearest existing ancestor and test writability there without leaving anything behind.
  let probeDir = dir;
  while (!fs.existsSync(probeDir)) probeDir = path.dirname(probeDir);
  const probe = path.join(probeDir, `.manifold-check-${process.pid}`);
  try {
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
  } catch (error) {
    return bad('data directory', `${existed ? dir : `${dir} (to be created in ${probeDir})`} is not writable: ${error.code || error.message}`);
  }
  ok('data directory', existed ? `${dir} (writable)` : `${dir} (will be created)`);
  if (!existed) return;

  const { readHolder, staleReason } = require('../services/dataDirLock');
  const lockFile = path.join(dir, 'manifold.lock');
  const seen = readHolder(lockFile);
  if (seen.holder) {
    const reason = staleReason(seen.holder, lockFile);
    if (reason) warn('instance lock', `a stale lock is present (${reason}); it will be taken over`);
    else bad('instance lock', `another Manifold (pid ${seen.holder.pid}, started ${seen.holder.startedAt}) is running on this data directory`);
  } else {
    ok('instance lock', 'no other Manifold is using the data directory');
  }

  const ProfileStore = require('../services/profileStore');
  const file = path.join(dir, 'profiles.json');
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return ok('configuration', 'no profiles.json yet (first start: empty configuration)');
    return bad('configuration', `${file} cannot be read: ${error.code}`);
  }
  try {
    const data = ProfileStore._parse(raw);
    const count = (o) => Object.keys(o || {}).length;
    ok('configuration', `profiles.json is valid: ${count(data.mqtt)} broker(s), ${count(data.opcua)} OPC UA, ${count(data.devices)} device(s), ${count(data.bindings)} mapping(s), ${count(data.pipelines)} route(s), ${count(data.historians)} historian(s)`);
  } catch (error) {
    const backups = ['profiles.json.bak', ...[1, 2, 3, 4, 5].map((i) => `profiles.json.bak.${i}`)].filter((b) => {
      try {
        ProfileStore._parse(fs.readFileSync(path.join(dir, b), 'utf8'));
        return true;
      } catch {
        return false;
      }
    });
    if (backups.length) warn('configuration', `profiles.json is damaged (${error.message}); the server will restore ${backups[0]} and keep the damaged file aside`);
    else bad('configuration', `profiles.json is damaged (${error.message}) and no valid backup exists: the server will refuse to start`);
  }
}

function checkPort(host, port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', (error) => {
      const { describeListenError } = require('../services/lifecycle');
      bad('port', describeListenError(error, { host, port }).message);
      resolve();
    });
    srv.listen(port, host, () => {
      ok('port', `${host}:${port} is free`);
      srv.close(() => resolve());
    });
  });
}

async function main() {
  if (nodeVersionOk()) ok('Node.js', `v${process.versions.node}`);
  else bad('Node.js', `v${process.versions.node} is too old: Manifold needs Node.js ${MIN_NODE.join('.')} or newer`);

  const { parseNamedTokens } = require('../services/authConfig');
  const named = parseNamedTokens(process.env.MANIFOLD_TOKENS);
  for (const e of named.errors) bad('MANIFOLD_TOKENS', e);
  const authOn = Boolean(process.env.MANIFOLD_AUTH_TOKEN || process.env.MANIFOLD_VIEWER_TOKEN || named.configured);
  const host = process.env.MANIFOLD_HOST || (authOn ? '0.0.0.0' : '127.0.0.1');
  const port = Number(process.env.PORT || 5000);
  if (authOn) {
    const short = process.env.MANIFOLD_AUTH_TOKEN && process.env.MANIFOLD_AUTH_TOKEN.length < 16;
    (short ? warn : ok)('access token', short ? 'MANIFOLD_AUTH_TOKEN is shorter than 16 characters: use a long random token' : 'set (the API and the UI ask for it)');
  } else {
    warn('access token', 'not set: Manifold will answer on this machine only (bin/manifold --print-token-help)');
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) bad('port', `PORT=${process.env.PORT} is not a port number`);
  else await checkPort(host, port);

  const dataDir = path.resolve(process.env.MANIFOLD_DATA_DIR || path.join(SERVER_DIR, 'data'));
  checkDataDir(dataDir);

  const ui = path.join(SERVER_DIR, '..', 'client', 'dist', 'index.html');
  if (fs.existsSync(ui)) ok('web UI', 'built client found');
  else warn('web UI', `${ui} is missing: the API works, the browser UI does not (run npm run build)`);

  const version = require('../package.json').version;
  const width = Math.max(...results.map((r) => r.what.length));
  for (const r of results) console.log(`${r.ok ? (r.warn ? 'WARN' : ' OK ') : 'FAIL'}  ${r.what.padEnd(width)}  ${r.detail}`);
  const failed = results.filter((r) => !r.ok).length;
  console.log('');
  console.log(`Would start: Manifold ${version} on ${host}:${port}, data directory ${dataDir}, ${authOn ? 'token required' : 'no token (this machine only)'}.`);
  console.log(failed ? `${failed} check(s) failed: fix them before starting.` : 'All checks passed.');
  process.exitCode = failed ? 1 : 0;
}

if (require.main === module) {
  try {
    require('dotenv').config({ quiet: true }); // same as the server: .env in the working directory
  } catch {
    /* optional */
  }
  main();
}

module.exports = { nodeVersionOk };
