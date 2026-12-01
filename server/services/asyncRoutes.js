'use strict';

/**
 * Express 4 ignores the promise an async route handler returns: a rejection (a historian that
 * times out, a bad payload that throws after an await) never reaches the error handler. It becomes
 * a process-level unhandledRejection, which under the crash policy (services/lifecycle.js) ends the
 * process. One bad request must not do that, so every handler's returned promise is caught here and
 * passed to next(err) like a synchronous throw: the request gets a 500 and the server keeps running.
 *
 * Done once, on Express's Layer, so it covers app.use, app.get, Router and every route file without
 * touching them. Error handlers (four arguments) are left as Express runs them.
 */

const Layer = require('express/lib/router/layer');

let installed = false;

function install() {
  if (installed) return;
  installed = true;
  Layer.prototype.handle_request = function handleRequest(req, res, next) {
    const fn = this.handle;
    if (fn.length > 3) return next(); // an error handler: not for a request without an error
    try {
      const ret = fn(req, res, next);
      if (ret && typeof ret.then === 'function') {
        ret.then(undefined, (error) => next(error instanceof Error ? error : new Error(`route rejected: ${String(error)}`)));
      }
    } catch (error) {
      next(error);
    }
  };
}

module.exports = { install };
