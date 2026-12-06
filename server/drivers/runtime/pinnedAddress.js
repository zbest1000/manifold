'use strict';

/**
 * The address a driver must open its socket to. The main process resolves a device
 * hostname, checks every returned address against the egress policy and hands the
 * validated ones over as `device.pinned.addresses`; connecting to the hostname here
 * would resolve it AGAIN and could land on an address that was never checked.
 * A device configured with a literal IP has no pin (nothing to resolve).
 * The hostname stays in `device.host` for messages and logs.
 */
function connectAddress(device) {
  const pinned = device && device.pinned && Array.isArray(device.pinned.addresses) ? device.pinned.addresses : null;
  return pinned && pinned.length && typeof pinned[0] === 'string' ? pinned[0] : device.host;
}

/**
 * The outbound proxy configuration when the main process decided this device is reached through
 * the proxy (`device.pinned.proxy`), else null. The settings come from the environment, which a
 * driver process inherits from the main process like every other setting; `override` is for tests.
 * Throws when the device is marked proxied but this process has no proxy configuration.
 */
function deviceProxy(device, override) {
  if (!(device && device.pinned && device.pinned.proxy === true)) return null;
  const config = override || require('../../services/outboundProxy').envConfig();
  if (!config) throw new Error('this device is reached through the outbound proxy, but MANIFOLD_PROXY is not set in the driver process');
  return config;
}

module.exports = { connectAddress, deviceProxy };
