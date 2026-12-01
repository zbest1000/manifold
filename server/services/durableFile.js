'use strict';

/**
 * Crash-safe file writes, shared by every whole-file store in the data directory.
 *
 * A whole-file store (profiles.json, binding-retained.json, history.json, an outbox cursor) is
 * replaced atomically: the new content goes to `<file>.tmp` in the SAME directory, the temp file is
 * fsynced, renamed over the old file, and the directory is fsynced so the rename itself is on disk.
 * A crash or power cut at any instant leaves either the complete old file or the complete new one,
 * never a mix and never a zero-length file. At most one `<file>.tmp` can be left behind per store;
 * `removeStaleTemps()` deletes those at start-up.
 *
 * Append-only files (alerts.jsonl, outbox segments, recordings, the audit log) are not handled here:
 * each of their readers skips a torn last line.
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');

/** fsync a directory so a rename or create inside it survives a power cut. Best effort (Windows cannot). */
function fsyncDirSync(dir) {
  let fd;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch {
    // EISDIR/EPERM on Windows, EINVAL on some file systems: nothing more can be done
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

async function fsyncDir(dir) {
  let fh;
  try {
    fh = await fsp.open(dir, 'r');
    await fh.sync();
  } catch {
    // see fsyncDirSync
  } finally {
    await fh?.close().catch(() => {});
  }
}

/**
 * Replace `file` with `data` atomically and durably (synchronous).
 * `beforeRename(file)` runs after the temp file is on disk and before it replaces `file`
 * (the profile store cuts its backups there).
 */
function writeFileAtomicSync(file, data, { mode = 0o600, beforeRename } = {}) {
  const dir = path.dirname(file);
  const tmp = `${file}.tmp`;
  try {
    fs.unlinkSync(tmp);
  } catch {
    // none
  }
  const fd = fs.openSync(tmp, 'w', mode);
  try {
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    if (beforeRename) beforeRename(file);
    fs.renameSync(tmp, file);
  } catch (error) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw error;
  }
  fsyncDirSync(dir);
}

/** Asynchronous twin of writeFileAtomicSync (for stores written while traffic flows). */
async function writeFileAtomic(file, data, { mode = 0o600 } = {}) {
  const dir = path.dirname(file);
  const tmp = `${file}.tmp`;
  await fsp.unlink(tmp).catch(() => {});
  const fh = await fsp.open(tmp, 'w', mode);
  try {
    await fh.writeFile(data);
    await fh.sync();
  } finally {
    await fh.close();
  }
  try {
    await fsp.rename(tmp, file);
  } catch (error) {
    await fsp.unlink(tmp).catch(() => {});
    throw error;
  }
  await fsyncDir(dir);
}

/**
 * Delete temp files a crash left in `dir` (not recursive): `*.tmp` only. Called once at start-up,
 * after the data-directory lock is held, so no live writer can own them. Returns the names removed.
 */
function removeStaleTemps(dir) {
  const removed = [];
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return removed;
  }
  for (const name of names) {
    if (!name.endsWith('.tmp')) continue;
    try {
      const full = path.join(dir, name);
      if (!fs.statSync(full).isFile()) continue;
      fs.unlinkSync(full);
      removed.push(name);
    } catch {
      // vanished or not ours to remove
    }
  }
  return removed;
}

/**
 * Append-only JSONL files: a crash mid-append can leave a last line without its newline. Readers
 * skip that torn line; calling this before appending again makes sure the next record starts on a
 * line of its own instead of being glued onto the fragment (which would lose it too).
 * Returns true when a newline was added.
 */
function terminateTornLineSync(file) {
  let fd;
  try {
    const size = fs.statSync(file).size;
    if (!size) return false;
    fd = fs.openSync(file, 'r+');
    const b = Buffer.alloc(1);
    fs.readSync(fd, b, 0, 1, size - 1);
    if (b[0] === 10) return false;
    fs.writeSync(fd, '\n', size);
    return true;
  } catch {
    return false; // no file yet, or unreadable: the writer reports real errors
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

module.exports = { writeFileAtomicSync, writeFileAtomic, fsyncDirSync, fsyncDir, removeStaleTemps, terminateTornLineSync };
