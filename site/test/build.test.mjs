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
// Every temporary directory is removed when the file finishes, including after a failed assertion.
const made = [];
const tmp = (name) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `manifold-site-${name}-`));
  made.push(dir);
  return dir;
};
test.after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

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

test('the install guide is built with every drawing inline, themed, and copied as a file', async () => {
  const out = tmp('guide');
  const r = await build({ root: repo, out, base: '/manifold/' });
  assert.deepEqual([...new Set(r.errors)], []);
  const guideSrc = fs.readFileSync(path.join(repo, 'docs/wiki/Install-Guide.md'), 'utf8');
  const html = fs.readFileSync(path.join(out, 'docs/install-guide/index.html'), 'utf8');
  const dir = path.join(repo, 'docs/wiki/images/install');
  const drawings = fs.readdirSync(dir).filter((f) => f.endsWith('.svg'));
  assert.ok(drawings.length >= 8, 'the guide has its drawings');
  const style = (svg) => /<style>([\s\S]*?)<\/style>/.exec(svg)?.[1];
  const firstStyle = style(fs.readFileSync(path.join(dir, drawings[0]), 'utf8'));
  for (const f of drawings) {
    const name = f.slice(0, -4);
    const svg = fs.readFileSync(path.join(dir, f), 'utf8');
    // Used by the guide, with alt text (GitHub and the wiki show the file as an image).
    const ref = new RegExp(`!\\[([^\\]]{20,})\\]\\(images/install/${name}\\.svg\\)`).exec(guideSrc);
    assert.ok(ref, `${f} is used in the guide with alt text`);
    // One visual language: the same style block in every drawing, light and dark in it.
    assert.equal(style(svg), firstStyle, `${f} has the shared style block`);
    assert.match(svg, /@media \(prefers-color-scheme:dark\)/, `${f} has dark colours`);
    assert.match(svg, /<title id="t">[^<]+<\/title>\s*<desc id="d">[^<]+<\/desc>/, `${f} has a title and a description`);
    assert.doesNotMatch(svg, /<script|<image|<foreignObject|href=|url\(|@import|\son\w+=/i, `${f} loads and runs nothing`);
    // On the site: inline, ids made unique, following the site's theme attribute; the file is published too.
    assert.match(html, new RegExp(`<span class="figure"><svg [^>]*aria-labelledby="fig-${name}-t fig-${name}-d"`), `${f} is inline in the built page`);
    assert.ok(html.includes(`<title id="fig-${name}-t">`), `${f}: the inline title id is prefixed`);
    assert.ok(fs.existsSync(path.join(out, 'images/install', f)), `${f} is copied into the site`);
  }
  assert.ok(html.includes(":root[data-theme='dark'] .ig{"), 'dark colours follow the theme the visitor picked');
  assert.ok(html.includes("@media (prefers-color-scheme:dark){:root:not([data-theme='light']) .ig{"), 'and the system setting unless light was picked');
  assert.doesNotMatch(html, /<img [^>]*images\/install\//, 'no drawing is left as an <img>, which could not follow the theme switch');
  // The guide is reachable from the places a newcomer lands.
  const landing = fs.readFileSync(path.join(out, 'index.html'), 'utf8');
  assert.match(landing, /<section class="section alt" id="quick-start"[\s\S]*?href="\/manifold\/docs\/install-guide\/"/);
  for (const page of ['docs/index.html', 'docs/operations/index.html', 'docs/getting-started/index.html']) {
    assert.ok(fs.readFileSync(path.join(out, page), 'utf8').includes('href="/manifold/docs/install-guide/"'), `${page} links to the guide`);
  }
  fs.rmSync(out, { recursive: true, force: true });
});

const drawing = (extra = '', style = '.ig{--bg:#fff}@media (prefers-color-scheme:dark){.ig{--bg:#000}}') =>
  `<svg xmlns="http://www.w3.org/2000/svg" class="ig" width="40" height="20" viewBox="0 0 40 20" role="img" aria-labelledby="t d"><title id="t">T</title><desc id="d">D</desc><style>${style}</style>${extra}</svg>`;
const pageWith = (svg) => ({
  'docs/wiki/Home.md': '# Home\n\nA page with a drawing that follows the colour scheme, described at length.\n\n![A drawing](images/d.svg)\n\n![The same drawing again](images/d.svg)\n',
  'docs/wiki/images/d.svg': svg,
});

test('a theme-aware drawing goes inline with unique ids; a plain SVG stays an image', async () => {
  const root = fixture({
    ...pageWith(drawing('<rect id="r" width="4" height="4"/>')),
    'docs/wiki/Getting-Started.md': '# Getting started\n\nHow to start, written out at a length that makes a description.\n\n## Install\n\n![A plain picture](images/p.svg)\n',
    'docs/wiki/images/p.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20" viewBox="0 0 40 20"><rect width="4" height="4"/></svg>',
  });
  const out = path.join(root, 'dist');
  const r = await build({ root, out, base: '/manifold/', config: { documents: [] } });
  // The fixture has no architecture, changelog, operations or security page, which the templates link to.
  assert.deepEqual(r.errors.filter((e) => !/: broken link \/manifold\/docs\/(architecture|changelog|operations|security)\/$/.test(e)), []);
  const home =fs.readFileSync(path.join(out, 'docs/index.html'), 'utf8');
  assert.ok(home.includes('id="fig-d-r"') && home.includes('id="fig-d-2-r"'), 'the second use gets its own ids');
  assert.ok(home.includes('aria-labelledby="fig-d-2-t fig-d-2-d"'));
  assert.match(fs.readFileSync(path.join(out, 'docs/getting-started/index.html'), 'utf8'), /<img src="\/manifold\/images\/p\.svg" alt="A plain picture" width="40" height="20"/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a drawing that runs script, loads something or cannot follow the theme fails the build', async () => {
  assert.match(await errorsFor(pageWith(drawing('<script>alert(1)</script>'))), /<script> is not allowed in a drawing/);
  assert.match(await errorsFor(pageWith(drawing('<rect onclick="x()" width="1" height="1"/>'))), /event-handler attributes are not allowed/);
  assert.match(await errorsFor(pageWith(drawing('<image href="https://example.com/a.png"/>'))), /must not link or load anything/);
  assert.match(await errorsFor(pageWith(drawing('<rect fill="url(https://example.com/a.svg#p)" width="1" height="1"/>'))), /must not load anything/);
  assert.match(await errorsFor(pageWith(drawing('', '@media (prefers-color-scheme:dark){.a{fill:#000}.b{fill:#111}}'))), /dark colours must be one rule/);
  assert.match(await errorsFor(pageWith(drawing().replace('<title id="t">T</title>', ''))), /no <title>/);
});
