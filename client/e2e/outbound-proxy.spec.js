import AxeBuilder from '@axe-core/playwright';
import { test, expect } from './fixtures.js';

/**
 * Outbound proxy on the Health page: when GET /api/system/status says a proxy is in use, the page
 * shows which proxy, what goes through it and what stays direct; without one it shows nothing.
 * The shared e2e backend runs without a proxy, so the status answer is extended in the browser
 * (the server side is covered in server/test/outbound-proxy-start.test.js).
 */

const PROXY = {
  enabled: true,
  proxy: 'proxy.plant.example:3128',
  scheme: 'http',
  url: 'http://plant:***@proxy.plant.example:3128',
  authentication: 'basic',
  noProxy: ['historian.plant.example', '10.20.0.0/16'],
  source: 'MANIFOLD_PROXY',
  proxied: ['MQTT brokers (mqtt, mqtts, ws, wss)', 'Historians: InfluxDB, Timebase, TimescaleDB/PostgreSQL', 'Alert webhooks', 'URL devices: HTTP/JSON, MTConnect, Matter server, Z-Wave JS'],
  direct: [
    { kind: 'OPC UA', reason: 'the OPC UA client library opens its own socket and cannot be given a tunnel' },
    { kind: 'SNMP, BACnet/IP, CoAP', reason: 'UDP cannot go through an HTTP proxy' }
  ]
};

async function withProxy(page) {
  await page.route('**/api/system/status', async (route) => {
    const res = await route.fetch();
    const real = await res.json();
    await route.fulfill({ response: res, json: { ...real, outboundProxy: PROXY } });
  });
}

test('Health shows nothing about a proxy when none is configured', async ({ page }) => {
  await page.goto('/system');
  await expect(page.getByText(/Updated .* from \/metrics/)).toBeVisible();
  await expect(page.getByTestId('outbound-proxy')).toHaveCount(0);
});

for (const theme of ['dark', 'light']) {
  test(`Health shows the outbound proxy, what uses it and what stays direct (${theme}, axe-clean)`, async ({ page, consoleErrors }) => {
    await page.addInitScript((t) => {
      try {
        localStorage.setItem('tc.theme', t);
      } catch {
        /* storage unavailable */
      }
    }, theme);
    await withProxy(page);
    await page.goto('/system');
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    const section = page.getByTestId('outbound-proxy');
    await expect(section).toBeVisible();
    await expect(section.getByRole('heading', { level: 2, name: 'Outbound proxy' })).toBeVisible();
    await expect(section).toContainText('http://plant:***@proxy.plant.example:3128');
    await expect(section).toContainText('Proxy authentication: User name and password');
    await expect(section.getByTestId('proxy-proxied').getByRole('listitem')).toHaveCount(4);
    await expect(section.getByTestId('proxy-proxied')).toContainText('MQTT brokers (mqtt, mqtts, ws, wss)');
    await expect(section.getByTestId('proxy-direct')).toContainText('OPC UA');
    await expect(section.getByTestId('proxy-direct')).toContainText('cannot be given a tunnel');
    await expect(section).toContainText('historian.plant.example, 10.20.0.0/16');

    // Reachable by keyboard: the section sits in the page's scrollable region, which takes focus.
    await page.getByRole('region', { name: 'Health metrics' }).focus();
    await section.scrollIntoViewIfNeeded();
    await expect(section).toBeInViewport();

    const results = await new AxeBuilder({ page }).include('[data-testid="outbound-proxy"]').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice']).analyze();
    expect(results.violations.map((v) => `${v.id}: ${v.nodes.slice(0, 2).map((n) => n.html.slice(0, 120)).join(' | ')}`)).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });
}
