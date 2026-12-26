import AxeBuilder from '@axe-core/playwright';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from './fixtures.js';
import { api, baseUrl, unique } from './support.js';

/**
 * Exports and bundle import.
 *
 *   - the export dialog opened for one route: preview (files, coverage per broker, warnings),
 *     samples left out, the downloaded ZIP holds what the preview listed
 *   - the page-level Export button with several items of different kinds
 *   - keyboard: the dialog opens from the keyboard, traps focus and closes with Escape
 *   - bundle import from the export ZIP: every connection must be mapped, the imported items
 *     arrive switched off; a file that is not a bundle is refused with a reason
 *   - both dialogs in both themes without serious axe violations
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const requireServer = createRequire(path.resolve(here, '../../server/package.json'));
const { readZip } = requireServer('./services/exportArtifacts/zip.js');

async function axe(page, label) {
  const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice']).analyze();
  const serious = results.violations
    .filter((v) => v.impact === 'serious' || v.impact === 'critical')
    .map((v) => `${v.impact} ${v.id}: ${v.help} -> ${v.nodes.slice(0, 3).map((n) => n.html.slice(0, 160)).join(' | ')}`);
  expect(serious, `axe violations (${label})`).toEqual([]);
}

async function useTheme(page, theme) {
  await page.addInitScript((t) => {
    try {
      localStorage.setItem('tc.theme', t);
    } catch {
      /* storage unavailable */
    }
  }, theme);
}

async function createItems(marker) {
  const routeName = `${marker} route`;
  const modelName = `${marker} model`;
  // Switched off: the test must not add traffic to the shared broker. Samples do not need a running item.
  const route = await api.post('/api/pipelines', {
    name: routeName,
    enabled: false,
    source: { brokerId: 'e2e-broker', filter: 'plant/line1/#' },
    transforms: [{ type: 'repath', to: `${marker}/{2-}` }, { type: 'pick', fields: ['value'] }, { type: 'scale', field: 'value', mul: 2 }],
    target: { type: 'mqtt', brokerId: 'e2e-broker', qos: 1 }
  });
  expect(route.status).toBe(201);
  const model = await api.post('/api/models', {
    name: modelName,
    enabled: false,
    target: { brokerId: 'e2e-broker', topic: `${marker}/line1` },
    publishMode: 'on-change',
    attributes: [
      { name: 'temperature', source: { brokerId: 'e2e-broker', topic: 'plant/line1/temperature', field: 'value' } },
      { name: 'pressure', source: { brokerId: 'e2e-broker', topic: 'plant/line1/pressure', field: 'value' } }
    ]
  });
  expect(model.status).toBe(201);
  return { routeName, modelName, routeId: route.json.id, modelId: model.json.id };
}

async function removeMarked(marker) {
  for (const [kind, key] of [['pipelines', 'routes'], ['models', 'models']]) {
    const { json } = await api.get(`/api/${kind}`).catch(() => ({ json: null }));
    for (const item of json?.[key] || []) if (JSON.stringify(item).includes(marker)) await api.del(`/api/${kind}/${item.id}`).catch(() => {});
  }
}

async function downloadBundleZip(selection) {
  const res = await fetch(`${baseUrl()}/api/exports/download`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ selection, artifacts: ['bundle'], includeSamples: false }) });
  expect(res.status).toBe(200);
  return Buffer.from(await res.arrayBuffer());
}

for (const theme of ['dark', 'light']) {
  test(`export one route: preview, samples left out, download (${theme} theme)`, async ({ page, consoleErrors }, testInfo) => {
    const marker = unique('e2eexp');
    const { routeName } = await createItems(marker);
    try {
      await useTheme(page, theme);
      await page.goto('/pipelines');
      const row = page.getByRole('row', { name: new RegExp(routeName) });
      await row.getByRole('button', { name: `Export route ${routeName}` }).click();
      const dialog = page.getByRole('dialog', { name: 'Export' });
      await expect(dialog).toBeVisible();

      // Only this route is ticked; the model of the same test is listed and not ticked.
      await expect(dialog.getByRole('checkbox', { name: new RegExp(routeName) })).toBeChecked();
      await expect(dialog.getByRole('checkbox', { name: new RegExp(`${marker} model`) })).not.toBeChecked();
      await expect(dialog.getByText('Items (1 selected)')).toBeVisible();

      // Preview: files, coverage per broker, warnings.
      const files = dialog.getByTestId('export-files');
      await expect(files.getByText('specification.md')).toBeVisible();
      await expect(files.getByText('vectors.json')).toBeVisible();
      await expect(files.getByText('manifold-bundle.json')).toBeVisible();
      const emqx = dialog.getByTestId('coverage-emqx');
      await expect(emqx.getByRole('row', { name: new RegExp(routeName) })).toContainText('Full');
      await expect(emqx.getByRole('row', { name: new RegExp(routeName) })).toContainText('Every step is translated.');
      const hivemq = dialog.getByTestId('coverage-hivemq');
      await expect(hivemq).toContainText('Not run against a real broker');
      const hiveRow = hivemq.getByRole('row', { name: new RegExp(routeName) });
      await expect(hiveRow).toContainText('Partial');
      await expect(hiveRow).toContainText('QoS and retain:');
      const warnings = dialog.getByTestId('export-warnings');
      await expect(warnings).toContainText('real values captured from the plant');
      await expect(warnings).toContainText('NOT RUN AGAINST A REAL BROKER');
      await expect(dialog.locator('[aria-busy="true"]')).toHaveCount(0);
      await axe(page, `export dialog, ${theme}`);

      // Leave the samples out: the vectors and the plant-data notice go away.
      await dialog.getByRole('checkbox', { name: /Include sample inputs and outputs/ }).uncheck();
      await expect(files.getByText('vectors.json')).toHaveCount(0);
      await expect(warnings).not.toContainText('real values captured from the plant');

      // Leave HiveMQ out: its coverage table and files go away.
      await dialog.getByRole('checkbox', { name: /^HiveMQ Data Hub/ }).uncheck();
      await expect(dialog.getByTestId('coverage-hivemq')).toHaveCount(0);
      await expect(files.getByText('hivemq/')).toHaveCount(0);
      await expect(dialog.locator('[aria-busy="true"]')).toHaveCount(0);

      const [download] = await Promise.all([page.waitForEvent('download'), dialog.getByRole('button', { name: 'Download ZIP' }).click()]);
      expect(download.suggestedFilename()).toMatch(/^manifold-export-\d{8}-\d{6}\.zip$/);
      const saved = testInfo.outputPath('export.zip');
      await download.saveAs(saved);
      const names = readZip(fs.readFileSync(saved)).map((f) => f.path);
      expect(names).toContain('spec/specification.md');
      expect(names).toContain('bundle/manifold-bundle.json');
      expect(names).toContain('brokers/emqx/rules.json');
      expect(names.filter((n) => n.startsWith('vectors/') || n.startsWith('brokers/hivemq/'))).toEqual([]);
      await expect(page.getByRole('status').filter({ hasText: 'Downloaded manifold-export-' })).toBeVisible();

      // Nothing selected: the dialog says so and the download is off.
      await dialog.getByRole('checkbox', { name: new RegExp(routeName) }).uncheck();
      await expect(dialog.getByText('Choose at least one item to export.')).toBeVisible();
      await expect(dialog.getByRole('button', { name: 'Download ZIP' })).toBeDisabled();
      expect(consoleErrors).toEqual([]);
    } finally {
      await removeMarked(marker);
    }
  });
}

test('the page Export button starts with every route ticked; a model can be added; samples show real values', async ({ page }) => {
  const marker = unique('e2eexp');
  const { routeName, modelName } = await createItems(marker);
  try {
    await page.goto('/pipelines');
    await expect(page.getByRole('row', { name: new RegExp(routeName) })).toBeVisible();
    await page.getByRole('button', { name: 'Export', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Export' });
    const routes = dialog.getByRole('group', { name: 'Pipeline routes' });
    await expect(routes.getByRole('checkbox', { name: new RegExp(routeName) })).toBeChecked();
    for (const box of await routes.getByRole('checkbox').all()) await expect(box).toBeChecked();
    // Keep this test's route only, then add its model.
    for (const box of await routes.getByRole('checkbox').all()) {
      if (!((await box.getAttribute('aria-label')) || (await box.evaluate((el) => el.closest('label').innerText))).includes(routeName)) await box.uncheck();
    }
    await dialog.getByRole('group', { name: 'Models' }).getByRole('checkbox', { name: new RegExp(modelName) }).check();
    await expect(dialog.getByText('Items (2 selected)')).toBeVisible();
    for (const target of ['emqx', 'hivemq']) {
      const modelRow = dialog.getByTestId(`coverage-${target}`).getByRole('row', { name: new RegExp(modelName) });
      await expect(modelRow).toContainText('Not translated');
      await expect(modelRow).toContainText('needs state kept between messages');
    }
    // The archive the dialog would download holds vectors computed from the live topics.
    const res = await fetch(`${baseUrl()}/api/exports/download`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ selection: { pipelines: [(await api.get('/api/pipelines')).json.routes.find((r) => r.name === routeName).id] } }) });
    const vectors = JSON.parse(readZip(Buffer.from(await res.arrayBuffer())).find((f) => f.path === 'vectors/vectors.json').data);
    const temp = vectors.items[0].cases.find((c) => c.input.topic === 'plant/line1/temperature');
    expect(temp.expected).toHaveLength(1);
    expect(temp.expected[0].topic).toBe(`${marker}/line1/temperature`);
    expect(temp.expected[0].payload).toEqual({ value: temp.input.payload.value * 2 });
    expect(temp.expected[0].qos).toBe(1);

    // On the Models tab the same button starts from the models.
    await dialog.getByRole('button', { name: 'Close' }).last().click();
    await page.getByRole('tab', { name: 'Models' }).click();
    await expect(page.getByRole('row', { name: new RegExp(modelName) })).toBeVisible();
    await page.getByRole('row', { name: new RegExp(modelName) }).getByRole('button', { name: `Export model ${modelName}` }).click();
    const second = page.getByRole('dialog', { name: 'Export' });
    await expect(second.getByRole('checkbox', { name: new RegExp(modelName) })).toBeChecked();
    await expect(second.getByText('Items (1 selected)')).toBeVisible();
  } finally {
    await removeMarked(marker);
  }
});

test('the export dialog works from the keyboard', async ({ page }) => {
  const marker = unique('e2eexp');
  const { routeName } = await createItems(marker);
  try {
    await page.goto('/pipelines');
    const trigger = page.getByRole('row', { name: new RegExp(routeName) }).getByRole('button', { name: `Export route ${routeName}` });
    await trigger.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Export' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('export-files')).toBeVisible();
    // Focus stays inside the dialog while tabbing through all of it.
    for (let i = 0; i < 40; i++) {
      await page.keyboard.press('Tab');
      expect(await page.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"]')))).toBe(true);
    }
    // Space toggles a checkbox.
    const samples = dialog.getByRole('checkbox', { name: /Include sample inputs and outputs/ });
    await samples.focus();
    await page.keyboard.press('Space');
    await expect(samples).not.toBeChecked();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
  } finally {
    await removeMarked(marker);
  }
});

for (const theme of ['dark', 'light']) {
  test(`import a bundle from an export ZIP: connections must be mapped, items arrive switched off (${theme} theme)`, async ({ page, consoleErrors }) => {
    const marker = unique('e2eimp');
    const { routeName, modelName, routeId, modelId } = await createItems(marker);
    try {
      const zip = await downloadBundleZip({ pipelines: [routeId], models: [modelId] });
      await useTheme(page, theme);
      await page.goto('/pipelines');
      await page.getByRole('button', { name: 'Import bundle' }).click();
      const dialog = page.getByRole('dialog', { name: 'Import a bundle' });
      await expect(dialog.getByRole('button', { name: 'Import switched off' })).toBeDisabled();

      // A file that is not a bundle is refused with a reason.
      await dialog.locator('input[type="file"]').setInputFiles({ name: 'manifest.json', mimeType: 'application/json', buffer: Buffer.from('{"manifoldExport":1}') });
      await expect(dialog.getByRole('alert')).toContainText('This is the manifest of an export');
      await dialog.locator('input[type="file"]').setInputFiles({ name: 'broken.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ manifoldBundle: 1, config: { manifoldConfig: 1, pipelines: [{ id: '../x' }] } })) });
      await expect(dialog.getByRole('alert')).toContainText('The bundle is not valid. Nothing was imported.');
      await expect(dialog.getByTestId('import-errors')).toContainText('id must match');

      // The export ZIP itself.
      await dialog.locator('input[type="file"]').setInputFiles({ name: 'manifold-export.zip', mimeType: 'application/zip', buffer: zip });
      await expect(dialog.getByRole('alert')).toHaveCount(0);
      const connection = dialog.getByRole('combobox', { name: /MQTT broker on this instance for E2E broker/ });
      await expect(connection).toHaveValue('e2e-broker'); // the same id exists here, so it is suggested
      await expect(dialog.getByRole('row', { name: new RegExp(routeName) })).toContainText('An item with this id exists');
      await expect(dialog.getByRole('row', { name: new RegExp(modelName) })).toBeVisible();
      await expect(dialog.getByRole('radio', { name: /Add as copies/ })).toBeChecked();

      // Unmapped: nothing can be imported, and the dialog says which connection is open.
      await connection.selectOption('');
      await expect(dialog.getByText('1 connection is not mapped')).toBeVisible();
      await expect(dialog.getByRole('button', { name: 'Import switched off' })).toBeDisabled();
      await axe(page, `import dialog, ${theme}`);
      await connection.selectOption('e2e-broker');
      await expect(dialog.getByText('1 connection is not mapped')).toHaveCount(0);

      await dialog.getByRole('button', { name: 'Import switched off' }).click();
      const result = dialog.getByTestId('import-result');
      await expect(result).toContainText(`Added as a copy: pipeline ${routeName}`);
      await expect(result).toContainText(`Added as a copy: model ${modelName}`);
      await expect(dialog.getByText('Imported 2 items, all switched off')).toBeVisible();
      await axe(page, `import result, ${theme}`);
      await dialog.getByRole('button', { name: 'Done' }).click();

      // The server holds the original and the copy, and the copy is off.
      const routes = (await api.get('/api/pipelines')).json.routes.filter((r) => r.name === routeName);
      expect(routes).toHaveLength(2);
      const copy = routes.find((r) => r.id !== routeId);
      expect(copy.enabled).toBe(false);
      expect(copy.source).toEqual({ brokerId: 'e2e-broker', filter: 'plant/line1/#' });
      const models = (await api.get('/api/models')).json.models.filter((m) => m.name === modelName);
      expect(models).toHaveLength(2);
      expect(models.every((m) => m.enabled === false)).toBe(true);
      // The page lists both routes, paused.
      await expect(page.getByRole('row', { name: new RegExp(routeName) })).toHaveCount(2);
      for (const r of await page.getByRole('row', { name: new RegExp(routeName) }).all()) await expect(r).toContainText('Paused');
      expect(consoleErrors).toEqual([]);
    } finally {
      await removeMarked(marker);
    }
  });
}

test('the Tags page exports a mapping and offers the bundle import', async ({ page }) => {
  const marker = unique('e2eexp');
  const name = `${marker} mapping`;
  const created = await api.post('/api/tags/bindings', {
    name,
    enabled: false,
    source: { type: 'mqtt', brokerId: 'e2e-broker', tags: [{ address: 'plant/line1/temperature', field: 'value', name: 'temperature', unit: 'degC' }] },
    target: { mode: 'mqtt', brokerId: 'e2e-broker', assetPath: `${marker}/line1`, format: 'envelope' }
  });
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  try {
    await page.goto('/tags?view=mappings');
    await expect(page.getByRole('button', { name: 'Import bundle' })).toBeVisible();
    await page.getByRole('row', { name: new RegExp(name) }).getByRole('button', { name: `Export mapping ${name}` }).click();
    const dialog = page.getByRole('dialog', { name: 'Export' });
    await expect(dialog.getByRole('group', { name: 'Mappings' }).getByRole('checkbox', { name: new RegExp(name) })).toBeChecked();
    await expect(dialog.getByTestId('export-files').getByText('tags.csv')).toBeVisible();
    for (const target of ['emqx', 'hivemq']) await expect(dialog.getByTestId(`coverage-${target}`).getByRole('row', { name: new RegExp(name) })).toContainText('Not translated');
    await axe(page, 'export dialog on the Tags page');
  } finally {
    await api.del(`/api/tags/bindings/${created.json.id}`).catch(() => {});
  }
});
