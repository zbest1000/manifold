// Builds the real site into a temporary directory and checks it is clean; then builds small broken
// repositories and checks the build reports each kind of problem (so the Pages workflow will not deploy).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from '../build.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `manifold-site-${name}-`));

test('the repository builds with no broken links, markers, images, diagrams or oversized pages', async () => {
  const out = tmp('real');
  const r = await build({ root: repo, out, base: '/manifold/' });
  assert.deepEqual([...new Set(r.errors)], []);
  for (const f of ['index.html', '404.html', 'docs/index.html', 'docs/architecture/index.html', 'docs/changelog/index.html', 'sitemap.xml', 'robots.txt', 'search-index.json', 'assets/mermaid/mermaid.esm.min.mjs']) {
    assert.ok(fs.existsSync(path.join(out, f)), `${f} is built`);
  }
  const landing = fs.readFileSync(path.join(out, 'index.html'), 'utf8');
  const version = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).version;
  assert.match(landing, new RegExp(`Version ${version.replace(/\./g, '\\.')}`));
  assert.match(landing, new RegExp(`<b>${r.stats.toolCount}</b> MCP tools`));
  // Every experimental row of the README table keeps its wording.
  const readme = fs.readFileSync(path.join(repo, 'README.md'), 'utf8');
  const experimental = (readme.match(/\| Experimental;/g) || []).length;
  assert.ok(experimental > 0);
  assert.equal((landing.match(/<span class="status-exp">Experimental<\/span>;/g) || []).length, experimental);
  const index = JSON.parse(fs.readFileSync(path.join(out, 'search-index.json'), 'utf8'));
  assert.ok(index.pages.length >= 20 && index.sections.length > 200);
  fs.rmSync(out, { recursive: true, force: true });
});

function fixture(files) {
  const root = tmp('fixture');
  const base = {
    'package.json': JSON.stringify({ version: '9.9.9', license: 'MIT' }),
    'mcp/index.js': "server.tool('a', 'd');\nserver.tool('b', 'd');\n",
    'docs/wiki/_Sidebar.md': '**[Home](Home)**\n\n**Guides**\n\n- [Getting Started](Getting-Started)\n',
    'docs/wiki/Home.md': '# Home\n\nThe home page of the fixture documentation, long enough for a description.\n',
    'docs/wiki/Getting-Started.md': '# Getting started\n\nHow to start, written out at a length that makes a description.\n\n## Install\n\nText.\n',
    'docs/releases/v9.9.9.md': '# 9.9.9\n\n## Highlights\n\n- Things.\n',
    'CHANGELOG.md': '# Changelog\n\n## [9.9.9] - 2026-01-01\n\n- Things.\n',
    'README.md': ['description', 'what-you-can-do', 'screenshots', 'how-it-works', 'quick-start', 'connects-to', 'security', 'mcp']
      .map((n) => {
        const body = {
          'what-you-can-do': '- **Do** things.',
          security: '- **Safe** by default.',
          mcp: 'The MCP server has 2 tools.',
          screenshots: '<p><img src="docs/wiki/images/a.png" alt="A screenshot"></p>',
        }[n] || `Text for ${n}, see [start](docs/wiki/Getting-Started.md#install).`;
        return `<!-- site:${n}:start -->\n\n${body}\n\n<!-- site:${n}:end -->\n`;
      })
      .join('\n'),
  };
  const png = Buffer.alloc(24);
  png.writeUInt32BE(0x89504e47, 0);
  png.write('IHDR', 12, 'ascii');
  png.writeUInt32BE(40, 16);
  png.writeUInt32BE(20, 20);
  fs.mkdirSync(path.join(root, 'docs/wiki/images'), { recursive: true });
  fs.writeFileSync(path.join(root, 'docs/wiki/images/a.png'), png);
  for (const [f, text] of Object.entries({ ...base, ...files })) {
    if (text === null) continue;
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), text);
  }
  return root;
}

async function errorsFor(files, config = {}) {
  const root = fixture(files);
  const out = path.join(root, 'dist');
  const r = await build({ root, out, base: '/manifold/', config: { documents: [], ...config } });
  fs.rmSync(root, { recursive: true, force: true });
  return r.errors.join('\n');
}

test('a missing README marker fails the build', async () => {
  const readme = fixture({}).toString();
  const text = fs.readFileSync(path.join(readme, 'README.md'), 'utf8').replace('<!-- site:security:end -->', '');
  assert.match(await errorsFor({ 'README.md': text }), /marker "<!-- site:security:end -->" is missing/);
});

test('a broken wiki link or anchor fails the build', async () => {
  const e = await errorsFor({ 'docs/wiki/Home.md': '# Home\n\nSee [nothing](Nowhere) and [bad anchor](Getting-Started#nope) for a long enough description.\n' });
  assert.match(e, /"docs\/wiki\/Nowhere" does not exist/);
  assert.match(e, /has no heading "#nope"/);
});

test('a missing image fails the build', async () => {
  assert.match(await errorsFor({ 'docs/wiki/Home.md': '# Home\n\nA page with a picture that is not there, described at length.\n\n![gone](images/gone.png)\n' }), /images\/gone.png" does not exist/);
});

test('a Mermaid block that does not parse fails the build', async () => {
  assert.match(await errorsFor({ 'docs/wiki/Home.md': '# Home\n\nA page with a broken diagram, described at enough length here.\n\n```mermaid\nflowchart LR\n  A -->\n```\n' }), /Mermaid diagram 1 does not parse/);
});

test('an oversized page, a wrong MCP tool count and an unlisted wiki page fail the build', async () => {
  const big = '# Home\n\nA very long page that goes over the configured limit for one page.\n\n' + 'word '.repeat(5000) + '\n';
  const e = await errorsFor({ 'docs/wiki/Home.md': big, 'mcp/index.js': "server.tool('a', 'd');\n", 'docs/wiki/Orphan.md': '# Orphan\n\nNot in the sidebar, which should be reported by the build.\n' }, { maxHtmlBytes: 20000 });
  assert.match(e, /over the 20000-byte limit/);
  assert.match(e, /README.md says 2 MCP tools, mcp\/index.js registers 1/);
  assert.match(e, /Orphan.md is not linked from docs\/wiki\/_Sidebar.md/);
});
