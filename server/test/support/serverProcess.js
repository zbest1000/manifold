'use strict';

/**
 * Start the REAL server (server/index.js) as a child process on its own data directory, the way a
 * service manager does. Used by the lifecycle, crash-recovery and release-bundle tests.
 *
 *   const s = await startServer({ dataDir, env });   // resolves once it printed "listening on"
 *   s.port, s.url, s.child, s.output()
 *   await s.exited                                     // { code, signal }
 *   await s.stop('SIGTERM') / s.kill()                 // SIGKILL
 */

const { spawn } = require('child_process');
const path = require('path');

const SERVER_DIR = path.join(__dirname, '..', '..');

function startServer({ dataDir, env = {}, entry = path.join(SERVER_DIR, 'index.js'), args = [], cwd = SERVER_DIR, timeoutMs = 30000, command = process.execPath, expectExit = false } = {}) {
  // entry: null runs `node <args>` (for `node -e <wrapper>`); a non-node command runs `command <args>`.
  const argv = command === process.execPath && entry ? [entry, ...args] : args;
  const child = spawn(command, argv, {
    cwd,
    env: {
      ...process.env,
      PORT: '0',
      MANIFOLD_DATA_DIR: dataDir,
      MANIFOLD_AUTH_TOKEN: '',
      MANIFOLD_VIEWER_TOKEN: '',
      MANIFOLD_TOKENS: '',
      MANIFOLD_HOST: '',
      ...env
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  const api = {
    child,
    pid: child.pid,
    exited,
    output: () => out,
    kill: () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      return exited;
    },
    stop: (signal = 'SIGTERM') => {
      if (child.exitCode === null && child.signalCode === null) child.kill(signal);
      return exited;
    }
  };
  if (expectExit) return Promise.resolve(api);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      api.kill();
      reject(new Error(`server did not start within ${timeoutMs} ms:\n${out}`));
    }, timeoutMs);
    const onData = () => {
      const m = /listening on (?:\[[^\]]+\]|[^\s:]+):(\d+)/.exec(out);
      if (!m) return;
      clearTimeout(timer);
      child.stdout.off('data', onData);
      api.port = Number(m[1]);
      api.url = `http://127.0.0.1:${api.port}`;
      resolve(api);
    };
    child.stdout.on('data', onData);
    exited.then(({ code, signal }) => {
      clearTimeout(timer);
      reject(Object.assign(new Error(`server exited before listening (code ${code}, signal ${signal}):\n${out}`), { code, signal, output: out }));
    });
  });
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/** Direct children of `pid` (Linux /proc). */
function childPids(pid) {
  const fs = require('fs');
  const out = [];
  let names;
  try {
    names = fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n));
  } catch {
    return out;
  }
  for (const n of names) {
    try {
      const stat = fs.readFileSync(`/proc/${n}/stat`, 'utf8');
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      if (ppid === pid) out.push(Number(n));
    } catch {
      /* gone */
    }
  }
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(fn, timeoutMs = 10000, what = 'condition', stepMs = 50) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    let v;
    try {
      v = await fn();
    } catch {
      v = false;
    }
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(stepMs);
  }
}

module.exports = { startServer, pidAlive, childPids, sleep, until, SERVER_DIR };
