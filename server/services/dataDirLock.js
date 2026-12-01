'use strict';

/**
 * One Manifold per data directory. Two servers writing the same profiles.json, outbox and journals
 * would corrupt each other's state, so the server takes `<data>/manifold.lock` before it opens any
 * store and refuses to start while another live instance holds it.
 *
 * The lock file is JSON: { app, pid, startTime, host, startedAt, version }. It is created
 * atomically (written to a temp file, then hard-linked into place, which fails if the lock exists),
 * so a reader never sees a half-written lock. The holder touches the file every
 * REFRESH_MS (mtime = "still alive") and removes it on a normal exit.
 *
 * A lock left by a process that died without removing it (SIGKILL, power cut, OOM kill) is stale
 * and is taken over when:
 *  - same host, and that pid is not running, or it is our own pid (a container restarted with the
 *    same pid), or (Linux) the process now running under that pid started at a different time than
 *    the one recorded (the pid was reused by another program);
 *  - another host (a data directory on a network share, or a re-created container whose host name
 *    changed): the lock has not been refreshed for STALE_FOREIGN_MS.
 * An unreadable / empty lock file is treated as stale (a lock is written before the holder does
 * anything else, so there is nothing to protect yet).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const LOCK_NAME = 'manifold.lock';
const REFRESH_MS = 10_000;
const STALE_FOREIGN_MS = 60_000;

class DataDirLockedError extends Error {
  constructor(message, holder) {
    super(message);
    this.name = 'DataDirLockedError';
    this.code = 'locked';
    this.holder = holder;
  }
}

/** Linux: the start time of a process in clock ticks since boot (field 22 of /proc/<pid>/stat), or null. */
function procStartTime(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    // The command name (field 2) is in parentheses and may contain spaces: split after the last ')'.
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const v = rest[19]; // field 22 overall; rest starts at field 3
    return v ? String(v) : null;
  } catch {
    return null;
  }
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM'; // exists, owned by someone else
  }
}

function readHolder(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { missing: true };
    return { unreadable: error.message };
  }
  try {
    const h = JSON.parse(raw);
    if (!h || typeof h !== 'object' || !Number.isInteger(h.pid)) return { unreadable: 'not a lock record', raw };
    return { holder: h, raw };
  } catch {
    return { unreadable: 'not JSON', raw };
  }
}

/** Why `holder` is stale, or null when it must be presumed alive. */
function staleReason(holder, file, { staleForeignMs = STALE_FOREIGN_MS } = {}) {
  if (holder.host && holder.host !== os.hostname()) {
    let age = Infinity;
    try {
      age = Date.now() - fs.statSync(file).mtimeMs;
    } catch {
      /* vanished */
    }
    return age > staleForeignMs ? `held by host ${holder.host}, not refreshed for ${Math.round(age / 1000)} s` : null;
  }
  if (holder.pid === process.pid) return 'the recorded pid is this process (restarted with the same pid)';
  if (!pidAlive(holder.pid)) return `process ${holder.pid} is not running`;
  if (holder.startTime) {
    const now = procStartTime(holder.pid);
    if (now !== null && now !== String(holder.startTime)) return `pid ${holder.pid} now belongs to another program`;
  }
  return null;
}

class DataDirLock {
  constructor(dir, { version = null, refreshMs = REFRESH_MS, staleForeignMs = STALE_FOREIGN_MS } = {}) {
    this.dir = dir;
    this.file = path.join(dir, LOCK_NAME);
    this.version = version;
    this.refreshMs = refreshMs;
    this.staleForeignMs = staleForeignMs;
    this.record = null;
    this.timer = null;
    this.tookOver = null; // reason, when a stale lock was replaced
  }

  _create() {
    const record = {
      app: 'manifold',
      pid: process.pid,
      startTime: procStartTime(process.pid),
      host: os.hostname(),
      startedAt: new Date().toISOString(),
      version: this.version
    };
    const body = JSON.stringify(record) + '\n';
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, body, { mode: 0o600 });
    try {
      const fd = fs.openSync(tmp, 'r');
      try {
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      try {
        fs.linkSync(tmp, this.file); // atomic: fails with EEXIST when a lock is there
      } catch (error) {
        if (error.code === 'EEXIST') return false;
        if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV'].includes(error.code)) throw error;
        // File system without hard links: exclusive create instead.
        try {
          fs.writeFileSync(this.file, body, { flag: 'wx', mode: 0o600 });
        } catch (e2) {
          if (e2.code === 'EEXIST') return false;
          throw e2;
        }
      }
    } finally {
      try {
        fs.unlinkSync(tmp);
      } catch {
        /* ignore */
      }
    }
    this.record = record;
    return true;
  }

  /** Take the lock or throw DataDirLockedError. */
  acquire() {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (this._create()) {
        this._startRefresh();
        return this;
      }
      const seen = readHolder(this.file);
      if (seen.missing) continue; // released between our attempt and the read
      let reason;
      if (seen.unreadable) reason = `the lock file is unreadable (${seen.unreadable})`;
      else reason = staleReason(seen.holder, this.file, { staleForeignMs: this.staleForeignMs });
      if (!reason) {
        const h = seen.holder;
        throw new DataDirLockedError(
          `another Manifold (pid ${h.pid} on ${h.host || 'this host'}, started ${h.startedAt || 'at an unknown time'}) is already using the data directory ${this.dir}. ` +
            'Two servers on one data directory would corrupt its files. Stop the other one first (or give this one its own MANIFOLD_DATA_DIR). ' +
            `If you are certain no other Manifold is running, delete ${this.file}.`,
          h
        );
      }
      // Stale: move it aside, then make sure what we moved is what we judged (another starter may
      // have replaced it in between; if so, put theirs back and try again).
      const aside = `${this.file}.stale-${process.pid}`;
      try {
        fs.renameSync(this.file, aside);
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      let movedRaw = null;
      try {
        movedRaw = fs.readFileSync(aside, 'utf8');
      } catch {
        /* ignore */
      }
      if (seen.raw !== undefined && movedRaw !== seen.raw) {
        try {
          fs.linkSync(aside, this.file);
        } catch {
          /* someone else holds it now; the next attempt sees that */
        }
        try {
          fs.unlinkSync(aside);
        } catch {
          /* ignore */
        }
        continue;
      }
      try {
        fs.unlinkSync(aside);
      } catch {
        /* ignore */
      }
      this.tookOver = reason;
    }
    throw new DataDirLockedError(`could not take the lock ${this.file} (it keeps changing: is another Manifold starting at the same time?)`, null);
  }

  _startRefresh() {
    if (!this.refreshMs) return;
    this.timer = setInterval(() => {
      const now = new Date();
      try {
        fs.utimesSync(this.file, now, now);
      } catch {
        /* the data directory may be read-only for a moment; the next tick retries */
      }
    }, this.refreshMs);
    this.timer.unref?.();
  }

  /** Remove the lock if it is still ours. Synchronous: safe in an 'exit' handler. */
  release() {
    clearInterval(this.timer);
    this.timer = null;
    if (!this.record) return;
    const seen = readHolder(this.file);
    if (seen.holder && seen.holder.pid === this.record.pid && seen.holder.startedAt === this.record.startedAt) {
      try {
        fs.unlinkSync(this.file);
      } catch {
        /* ignore */
      }
    }
    this.record = null;
  }
}

module.exports = { DataDirLock, DataDirLockedError, LOCK_NAME, procStartTime, staleReason, readHolder };
