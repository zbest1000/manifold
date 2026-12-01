'use strict';

/**
 * Event-loop lag watch. Everything in the server (HTTP, sockets, MQTT ingest, driver IPC,
 * heartbeats) shares one event loop, so a request that computes for seconds freezes all of it.
 * A light timer (every TICK_MS) measures how late it fires; over each window this
 *  - exposes the window's maximum and mean lag on /metrics (manifold_event_loop_lag_seconds),
 *  - logs a warning when the maximum passes MANIFOLD_EVENT_LOOP_WARN_MS (default 1000 ms),
 *    at most once a minute, with the count of slow windows since the last warning.
 * It only observes; it never kills or throttles anything. (perf_hooks' monitorEventLoopDelay is
 * not used for the window: its reset() also forgets the interval in progress, so a stall that
 * starts right after a reset goes unrecorded.)
 */

const TICK_MS = 100;
const WINDOW_MS = 5000;
const WARN_EVERY_MS = 60_000;

class EventLoopMonitor {
  constructor({ windowMs = WINDOW_MS, tickMs = TICK_MS, warnMs = Number(process.env.MANIFOLD_EVENT_LOOP_WARN_MS) || 1000, log = console } = {}) {
    this.windowMs = windowMs;
    this.tickMs = tickMs;
    this.warnMs = warnMs;
    this.log = log;
    this.last = { maxMs: 0, meanMs: 0, at: 0 };
    this.peakMs = 0; // highest window maximum since start
    this.highWindows = 0; // windows whose maximum passed warnMs
    this._win = { max: 0, sum: 0, n: 0 };
    this._suppressed = 0;
    this._lastWarn = 0;
    this._tick = null;
    this._window = null;
    this._expected = 0;
  }

  start() {
    if (this._tick) return this;
    this._expected = performanceNow() + this.tickMs;
    this._tick = setInterval(() => {
      const now = performanceNow();
      this._record(Math.max(0, now - this._expected));
      this._expected = now + this.tickMs;
    }, this.tickMs);
    this._tick.unref?.();
    this._window = setInterval(() => this.sample(), this.windowMs);
    this._window.unref?.();
    return this;
  }

  stop() {
    clearInterval(this._tick);
    clearInterval(this._window);
    this._tick = null;
    this._window = null;
  }

  _record(lagMs) {
    const w = this._win;
    if (lagMs > w.max) w.max = lagMs;
    w.sum += lagMs;
    w.n++;
  }

  /** Close the current window (also callable from tests). */
  sample(now = Date.now()) {
    // A stall still in progress is not visible to the tick yet; count what is late so far.
    if (this._tick) this._record(Math.max(0, performanceNow() - this._expected));
    const w = this._win;
    const maxMs = w.max;
    const meanMs = w.n ? w.sum / w.n : 0;
    this._win = { max: 0, sum: 0, n: 0 };
    this.last = { maxMs, meanMs, at: now };
    if (maxMs > this.peakMs) this.peakMs = maxMs;
    if (maxMs >= this.warnMs) {
      this.highWindows++;
      if (now - this._lastWarn >= WARN_EVERY_MS) {
        const more = this._suppressed ? ` (${this._suppressed} more slow window(s) since the last warning)` : '';
        this.log.warn(
          `[event-loop] the server was unresponsive for up to ${Math.round(maxMs)} ms in the last ${Math.round(this.windowMs / 1000)} s${more}. ` +
            'Something is computing on the main thread (a very large request, a huge wildcard query, an overloaded broker feed). ' +
            'See manifold_event_loop_lag_seconds on /metrics.'
        );
        this._lastWarn = now;
        this._suppressed = 0;
      } else {
        this._suppressed++;
      }
    }
    return this.last;
  }

  getStats() {
    return { windowMs: this.windowMs, warnMs: this.warnMs, lastMaxMs: this.last.maxMs, lastMeanMs: this.last.meanMs, peakMs: this.peakMs, highWindows: this.highWindows };
  }
}

function performanceNow() {
  return Number(process.hrtime.bigint() / 1000n) / 1000;
}

module.exports = { EventLoopMonitor };
