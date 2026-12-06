import { describe, it, expect } from 'vitest';
import { proxyView, routeText } from '@/lib/outboundProxy';

const STATUS = {
  status: 'ok',
  outboundProxy: {
    enabled: true,
    proxy: 'proxy.plant.example:3128',
    scheme: 'http',
    url: 'http://plant:***@proxy.plant.example:3128',
    authentication: 'basic',
    noProxy: ['historian.plant.example', '10.20.0.0/16'],
    source: 'MANIFOLD_PROXY',
    proxied: ['MQTT brokers (mqtt, mqtts, ws, wss)', 'Alert webhooks'],
    direct: [
      { kind: 'OPC UA', reason: 'the OPC UA client library opens its own socket and cannot be given a tunnel' },
      { kind: 'SNMP, BACnet/IP, CoAP', reason: 'UDP cannot go through an HTTP proxy' }
    ]
  }
};

describe('outbound proxy status', () => {
  it('shows nothing when no proxy is in use', () => {
    expect(proxyView(null)).toBeNull();
    expect(proxyView({})).toBeNull();
    expect(proxyView({ outboundProxy: { enabled: false } })).toBeNull();
    expect(proxyView({ outboundProxy: { enabled: true } })).toBeNull(); // no address: nothing to say
    expect(proxyView({ outboundProxy: 'yes' })).toBeNull();
  });

  it('shows the proxy, what uses it and what stays direct', () => {
    const v = proxyView(STATUS);
    expect(v.proxy).toBe('proxy.plant.example:3128');
    expect(v.address).toBe('http://plant:***@proxy.plant.example:3128');
    expect(v.authentication).toBe('User name and password');
    expect(v.noProxy).toEqual(['historian.plant.example', '10.20.0.0/16']);
    expect(v.proxied).toEqual(['MQTT brokers (mqtt, mqtts, ws, wss)', 'Alert webhooks']);
    expect(v.direct.map((d) => d.kind)).toEqual(['OPC UA', 'SNMP, BACnet/IP, CoAP']);
    expect(v.direct[0].reason).toMatch(/cannot be given a tunnel/);
  });

  it('tolerates a partial answer', () => {
    const v = proxyView({ outboundProxy: { enabled: true, proxy: 'p:8080', direct: [null, { kind: '' }, { kind: 'OPC UA' }], proxied: [1, 'MQTT'], noProxy: 'x' } });
    expect(v).toEqual({ proxy: 'p:8080', address: 'p:8080', authentication: 'None', noProxy: [], proxied: ['MQTT'], direct: [{ kind: 'OPC UA', reason: '' }] });
  });

  it('carries only the known fields: nothing else in the answer reaches the page', () => {
    const v = proxyView({ outboundProxy: { ...STATUS.outboundProxy, password: 'hunter2-value', authorization: 'Basic aHVudGVyMg==' } });
    expect(Object.keys(v).sort()).toEqual(['address', 'authentication', 'direct', 'noProxy', 'proxied', 'proxy']);
    expect(JSON.stringify(v)).not.toMatch(/hunter2|aHVudGVyMg/);
    expect(v.address).toContain(':***@');
  });

  it('labels a tunnelled connection', () => {
    expect(routeText({ via: 'proxy', proxy: 'proxy.plant.example:3128' })).toBe('via proxy proxy.plant.example:3128');
    expect(routeText({ via: 'direct', proxy: null })).toBeNull();
    expect(routeText(null)).toBeNull();
    expect(routeText({ via: 'proxy' })).toBeNull();
  });
});
