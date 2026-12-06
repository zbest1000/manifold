'use strict';

/**
 * Process lifecycle: start-up checks, graceful shutdown, and the crash policy.
 *
 * Exit codes (also in docs/wiki/Operations.md; a service manager restarts on any non-zero code):
 *   0  clean shutdown after SIGTERM / SIGINT
 *   1  fatal internal error (uncaughtException / unhandledRejection): logged with its stack,
 *      durable state flushed (bounded), then exit so the service manager starts a clean process
 *   2  shutdown forced: a second SIGTERM/SIGINT, or the graceful shutdown did not finish within
 *      MANIFOLD_SHUTDOWN_TIMEOUT_MS
 *   3  the port is already in use
 *   4  the port or address cannot be bound (permission denied, address not on this machine)
 *   5  the data directory cannot be created or written
 *   6  another Manifold is already using the data directory (lock held)
 *   7  the saved configuration (profiles.json) is damaged and nothing could be recovered
 *   8  Node.js is too old (bin/manifold launcher)
 *
 * Policy, in one place:
 *  - An error inside a request handler or a per-connection callback is contained where it
 *    happens (Express error handler, socket handler wrapper) and never reaches the process level.
 *  - Anything that DOES reach uncaughtException / unhandledRejection means the process is in an
 *    unknown state. It is not kept running: log, stop accepting work, flush what can be flushed
 *    within MANIFOLD_CRASH_FLUSH_MS, exit 1. systemd / Docker / launchd / the Windows task restart it.
 */

const fs = require('fs');
const path = require('path');

const EXIT = Object.freeze({
  OK: 0,
  FATAL: 1,
  SHUTDOWN_FORCED: 2,
  PORT_IN_USE: 3,
  CANNOT_BIND: 4,
  DATA_DIR: 5,
  LOCKED: 6,
  CONFIG_CORRUPT: 7,
  NODE_TOO_OLD: 8,
  BAD_SETTING: 9
});

const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;
const DEFAULT_CRASH_FLUSH_MS = 3_000;

function positiveInt(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

const shutdownTimeoutMs = () => positiveInt(process.env.MANIFOLD_SHUTDOWN_TIMEOUT_MS, DEFAULT_SHUTDOWN_TIMEOUT_MS);
const crashFlushMs = () => positiveInt(process.env.MANIFOLD_CRASH_FLUSH_MS, DEFAULT_CRASH_FLUSH_MS);

/** Print one clear line on stderr and exit with `code`. */
function die(code, message) {
  try {
    process.stderr.write(`[manifold] FATAL: ${message}\n`);
  } catch {
    /* stderr gone */
  }
  process.exit(code);
}

/**
 * Make sure the data directory exists and is writable before any store opens it. Exits (code 5)
 * with a message naming the directory, the user and the fix.
 */
/**
 * Create `dir` and its missing parents, one level at a time. Not `mkdirSync(..., { recursive: true })`:
 * on a file system that answers ENOENT for a mkdir inside an existing directory (procfs does), Node's
 * recursive mkdir never returns, and the server would hang at start without printing anything.
 */
function mkdirp(dir) {
  const missing = [];
  let cur = path.resolve(dir);
  for (;;) {
    try {
      fs.statSync(cur);
      break;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    missing.push(cur);
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  for (const d of missing.reverse()) {
    try {
      fs.mkdirSync(d, { mode: 0o700 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
}

function prepareDataDir(dir) {
  const who = typeof process.getuid === 'function' ? ` (running as uid ${process.getuid()})` : '';
  try {
    mkdirp(dir);
  } catch (error) {
    if (error.code === 'EEXIST') die(EXIT.DATA_DIR, `the data directory ${dir} is not a directory. Set MANIFOLD_DATA_DIR to a directory.`);
    die(EXIT.DATA_DIR, `cannot create the data directory ${dir}: ${error.code || error.message}${who}. ` +
      'Create it and give the Manifold user write access, or set MANIFOLD_DATA_DIR to a writable directory.');
  }
  let st;
  try {
    st = fs.statSync(dir);
  } catch (error) {
    die(EXIT.DATA_DIR, `cannot read the data directory ${dir}: ${error.code || error.message}${who}.`);
  }
  if (!st.isDirectory()) die(EXIT.DATA_DIR, `the data directory ${dir} is not a directory. Set MANIFOLD_DATA_DIR to a directory.`);
  const probe = path.join(dir, `.write-test-${process.pid}`);
  try {
    const fd = fs.openSync(probe, 'w', 0o600);
    try {
      fs.writeSync(fd, 'ok');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.unlinkSync(probe);
  } catch (error) {
    try {
      fs.unlinkSync(probe);
    } catch {
      /* ignore */
    }
    const hint = error.code === 'ENOSPC' ? 'The disk is full: free some space.' : error.code === 'EROFS' ? 'The file system is read-only.' :
      'Give the Manifold user write access to it (for example: sudo chown -R manifold:manifold <dir>), or set MANIFOLD_DATA_DIR to a writable directory.';
    die(EXIT.DATA_DIR, `the data directory ${dir} is not writable: ${error.code || error.message}${who}. ${hint}`);
  }
}

/** The one line to print when listen() fails, and the exit code that goes with it. */
function describeListenError(error, { host, port }) {
  const where = `${host}:${port}`;
  switch (error && error.code) {
    case 'EADDRINUSE':
      return {
        code: EXIT.PORT_IN_USE,
        message: `port ${port} is already in use on ${host} (another Manifold, or another program, is listening there). ` +
          'Stop that program, or set PORT to a free port (in manifold.env, or the environment of the service).'
      };
    case 'EACCES':
      return {
        code: EXIT.CANNOT_BIND,
        message: `permission denied listening on ${where}. Ports below 1024 need extra privileges: use a port of 1024 or more ` +
          '(the default is 5000) and, if you need port 80/443, put a reverse proxy in front.'
      };
    case 'EADDRNOTAVAIL':
      return {
        code: EXIT.CANNOT_BIND,
        message: `cannot listen on ${where}: the address ${host} does not belong to this machine. Fix MANIFOLD_HOST (0.0.0.0 = all interfaces).`
      };
    default:
      return { code: EXIT.CANNOT_BIND, message: `cannot listen on ${where}: ${error && (error.code || error.message)}` };
  }
}

/** Run `fn` (sync or async) but give up after `ms`. Resolves { ok, timedOut, error }. */
function bounded(fn, ms) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve({ ok: false, timedOut: true });
      }
    }, ms);
    timer.unref?.();
    Promise.resolve()
      .then(fn)
      .then(
        () => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve({ ok: true });
          }
        },
        (error) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve({ ok: false, error });
          }
        }
      );
  });
}

/**
 * Wire signals and the crash policy.
 *  steps:          [{ name, run }] graceful shutdown, in order (each awaited; failures logged, not fatal)
 *  emergencyFlush: synchronous best-effort flush of durable state (profiles), used on forced exits
 *  crashFlush:     async flush used after a fatal error (bounded by MANIFOLD_CRASH_FLUSH_MS)
 *  onStopAccepting: called first on shutdown or crash (readiness goes 503, listeners close)
 *  log:            console-like
 * Returns { shutdown(reason), state() }.
 */
function install({ steps, emergencyFlush, crashFlush, onStopAccepting, log = console, exit = (c) => process.exit(c) }) {
  let phase = 'running'; // running | stopping | crashed
  let forcedOnce = false;

  const safeEmergency = () => {
    try {
      emergencyFlush?.();
    } catch (error) {
      log.error(`[shutdown] emergency flush failed: ${error && error.message}`);
    }
  };

  const stopAccepting = () => {
    try {
      onStopAccepting?.();
    } catch (error) {
      log.error(`[shutdown] stop accepting failed: ${error && error.message}`);
    }
  };

  async function shutdown(reason) {
    if (phase !== 'running') return;
    phase = 'stopping';
    const started = Date.now();
    const limit = shutdownTimeoutMs();
    log.log(`[shutdown] ${reason}: stopping (at most ${limit} ms)`);
    let current = 'stop accepting';
    const deadline = setTimeout(() => {
      log.error(`[shutdown] did not finish within ${limit} ms (stuck in "${current}"); forcing exit ${EXIT.SHUTDOWN_FORCED}`);
      safeEmergency();
      exit(EXIT.SHUTDOWN_FORCED);
    }, limit);
    // Deliberately NOT unref'd: it keeps the process alive while a step waits on a promise that holds
    // no handle. Unref'd, the event loop could drain and exit 0 in the middle of the shutdown,
    // skipping every later flush.
    stopAccepting();
    for (const step of steps) {
      current = step.name;
      try {
        await step.run();
      } catch (error) {
        log.error(`[shutdown] ${step.name} failed: ${error && error.message}`);
      }
    }
    safeEmergency(); // idempotent: nothing to write unless a step re-dirtied a store
    clearTimeout(deadline);
    log.log(`[shutdown] done in ${Date.now() - started} ms`);
    exit(EXIT.OK);
  }

  function onSignal(signal) {
    if (phase === 'running') {
      shutdown(`received ${signal}`);
      return;
    }
    if (forcedOnce) return;
    forcedOnce = true;
    log.error(`[shutdown] received ${signal} again: forcing exit ${EXIT.SHUTDOWN_FORCED} without waiting`);
    safeEmergency();
    exit(EXIT.SHUTDOWN_FORCED);
  }

  async function onFatal(kind, error) {
    const text = error && error.stack ? error.stack : String(error);
    if (phase === 'crashed') {
      log.error(`[fatal] another ${kind} while exiting: ${text}`);
      return;
    }
    phase = 'crashed';
    log.error(`[fatal] ${kind}: ${text}`);
    log.error(`[fatal] the process is in an unknown state: flushing durable state (at most ${crashFlushMs()} ms) and exiting ${EXIT.FATAL} so the service manager restarts it`);
    stopAccepting();
    safeEmergency();
    if (crashFlush) {
      const r = await bounded(crashFlush, crashFlushMs());
      if (r.timedOut) log.error('[fatal] flush did not finish in time');
      else if (r.error) log.error(`[fatal] flush failed: ${r.error && r.error.message}`);
    }
    exit(EXIT.FATAL);
  }

  process.on('SIGTERM', () => onSignal('SIGTERM'));
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('uncaughtException', (error) => onFatal('uncaughtException', error));
  process.on('unhandledRejection', (reason) => onFatal('unhandledRejection', reason));

  return { shutdown, state: () => phase };
}

module.exports = { EXIT, install, prepareDataDir, describeListenError, die, bounded, shutdownTimeoutMs, crashFlushMs };
