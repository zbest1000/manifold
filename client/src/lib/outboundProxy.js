// Outbound proxy (MANIFOLD_PROXY on the server): the pure parts of what the Health page and the
// connection views show. GET /api/system/status carries `outboundProxy`:
//   { enabled: false }
//   { enabled: true, proxy: 'host:port', url: 'http://user:***@host:port', authentication,
//     noProxy: [...], proxied: [kind, ...], direct: [{ kind, reason }, ...] }
// The server never sends the proxy password; nothing here could show it.

const list = (v) => (Array.isArray(v) ? v : []);
const text = (v) => (typeof v === 'string' ? v : '');

/** What the Health page shows, or null when no proxy is in use (or the server predates the setting). */
export function proxyView(status) {
  const p = status?.outboundProxy;
  if (!p || p.enabled !== true || !text(p.proxy)) return null;
  return {
    proxy: p.proxy,
    address: text(p.url) || p.proxy,
    authentication: p.authentication === 'basic' ? 'User name and password' : 'None',
    noProxy: list(p.noProxy).filter((x) => typeof x === 'string' && x),
    proxied: list(p.proxied).filter((x) => typeof x === 'string' && x),
    direct: list(p.direct)
      .filter((d) => d && typeof d.kind === 'string' && d.kind)
      .map((d) => ({ kind: d.kind, reason: text(d.reason) }))
  };
}

/** "via proxy host:port" for a connection that is tunnelled ({ via: 'proxy', proxy }), else null. */
export function routeText(route) {
  return route && route.via === 'proxy' && text(route.proxy) ? `via proxy ${route.proxy}` : null;
}
