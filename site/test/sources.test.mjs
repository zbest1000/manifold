import test from 'node:test';
import assert from 'node:assert/strict';
import { extractSection, listItems, markdownSection, mcpToolNames, newestRelease, compareVersions } from '../lib/sources.mjs';
import { imageSize } from '../lib/images.mjs';
import { parseSidebar } from '../lib/sidebar.mjs';
import { createMarkdown } from '../lib/markdown.mjs';

const readme = `# X

<!-- site:intro:start -->

Hello **world**.

<!-- site:intro:end -->

<!-- site:list:start -->
- **One** first
- **Two** second,
  continued
<!-- site:list:end -->
`;

test('extractSection returns the marked Markdown', () => {
  assert.equal(extractSection(readme, 'intro'), 'Hello **world**.');
  assert.deepEqual(listItems(extractSection(readme, 'list'), 'list'), ['**One** first', '**Two** second, continued']);
});

test('extractSection fails loudly on missing, repeated, reversed or empty markers', () => {
  assert.throws(() => extractSection(readme, 'nope'), /marker "<!-- site:nope:start -->" is missing/);
  assert.throws(() => extractSection('<!-- site:a:start -->x', 'a'), /site:a:end -->" is missing/);
  assert.throws(() => extractSection('<!-- site:a:start -->x<!-- site:a:end --><!-- site:a:start --><!-- site:a:end -->', 'a'), /more than once/);
  assert.throws(() => extractSection('<!-- site:a:end -->x<!-- site:a:start -->', 'a'), /comes before/);
  assert.throws(() => extractSection('<!-- site:a:start -->  <!-- site:a:end -->', 'a'), /empty/);
  assert.throws(() => listItems('some paragraph', 'x'), /expected only a bullet list/);
});

test('mcpToolNames counts registrations and rejects duplicates', () => {
  const src = "server.tool(\n  'a', 'd', {}, f);\nserver.tool('b', 'd');\nserver.registerTool(\"c\", {});";
  assert.deepEqual(mcpToolNames(src), ['a', 'b', 'c']);
  assert.throws(() => mcpToolNames('nothing'), /no server.tool/);
  assert.throws(() => mcpToolNames("server.tool('a');server.tool('a');"), /twice/);
});

test('release helpers pick the newest version and its sections', () => {
  assert.equal(newestRelease(['v1.1.0.md', 'v1.10.0.md', 'v1.9.2.md', 'notes.md', 'v2.0.0-rc.1.md']), 'v2.0.0-rc.1');
  assert.ok(compareVersions('2.0.0', '2.0.0-rc.1') > 0);
  const md = '# T\n\n## Highlights\n\n- a\n\n```\n## not a heading\n```\n\n### Sub\n\nb\n\n## Next\n\nc';
  assert.equal(markdownSection(md, 'Highlights').body, '- a\n\n```\n## not a heading\n```\n\n### Sub\n\nb');
  assert.equal(markdownSection(md, 'Missing'), null);
});

test('imageSize reads PNG dimensions', () => {
  const png = Buffer.alloc(24);
  png.writeUInt32BE(0x89504e47, 0);
  png.write('IHDR', 12, 'ascii');
  png.writeUInt32BE(2880, 16);
  png.writeUInt32BE(1800, 20);
  assert.deepEqual(imageSize(png), { width: 2880, height: 1800 });
  assert.deepEqual(imageSize(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50"></svg>')), { width: 100, height: 50 });
  assert.throws(() => imageSize(Buffer.from('not an image')), /cannot read/);
});

test('parseSidebar keeps order and groups, without emoji', () => {
  const sb = parseSidebar('**[🏠 Manifold](Home)**\n\n**Guides**\n\n- 🏁 [Getting Started](Getting-Started)\n- [Alerts](Alerts)\n\n**Repo docs**\n\n- 📖 [README](https://x/y#readme)\n');
  assert.deepEqual(sb.top, { label: 'Manifold', target: 'Home' });
  assert.deepEqual(sb.groups.map((g) => [g.title, g.items.map((i) => i.label)]), [['Guides', ['Getting Started', 'Alerts']], ['Repo docs', ['README']]]);
  assert.throws(() => parseSidebar('- [A](A)'), /before any group/);
});

test('Markdown rendering: GitHub heading ids, title, tables, code, diagrams, external images', () => {
  const md = createMarkdown({
    resolve: (href) => (href.startsWith('http') ? { href, external: true } : { href: `/b/${href}` }),
    imageSize: () => ({ width: 10, height: 5 }),
  });
  const { html, env } = md.render(
    '# 🔔 Alerts\n\nIntro text that is long enough to be the description of the page.\n\n## 🚀 Start `here`\n\n## Start here\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```bash\necho hi # c\n```\n\n```mermaid\nflowchart LR\n  A-->B\n```\n\n![badge](https://img.example/x.svg) ![shot](img.png)\n\n# Second\n',
    { from: 'docs/wiki/Alerts.md', extractTitle: true },
  );
  assert.equal(env.title, 'Alerts');
  assert.equal(env.titleId, '-alerts');
  assert.match(env.description, /^Intro text/);
  assert.deepEqual(env.headings.map((h) => h.id), ['-start-here', 'start-here', 'second']);
  assert.ok(!/<h1/.test(html), 'title is not repeated in the body and a second h1 is demoted');
  assert.match(html, /<h2 id="second">/);
  assert.match(html, /<h2 id="-start-here">Start <code>here<\/code><\/h2>/);
  assert.match(html, /<div class="table-wrap" role="region" tabindex="0"/);
  assert.match(html, /<span class="hljs-built_in">echo<\/span>/);
  assert.match(html, /<figure class="diagram" data-diagram><pre class="diagram-src" tabindex="0"><code class="language-mermaid">flowchart LR\n  A--&gt;B/);
  assert.match(html, /<span class="ext-img">badge<\/span>/);
  assert.match(html, /<img src="\/b\/img.png" alt="shot" width="10" height="5" loading="lazy" decoding="async">/);
  assert.equal(env.mermaid.length, 1);
});
