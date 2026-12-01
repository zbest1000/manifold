import test from 'node:test';
import assert from 'node:assert/strict';
import { createLinkResolver } from '../lib/links.mjs';

const files = new Set([
  'README.md',
  'ARCHITECTURE.md',
  'SECURITY.md',
  'docs/wiki/Home.md',
  'docs/wiki/Operations.md',
  'docs/wiki/images/overview.png',
  'server/drivers/s7/NOTES.md',
  'mcp/index.js',
]);
const dirs = new Set(['docs', 'docs/wiki', 'server', 'server/drivers', 'server/drivers/s7', 'mcp', 'docs/wiki/images']);
const anchors = {
  'README.md': new Set(['license', 'quick-start']),
  'ARCHITECTURE.md': new Set(['diagrams']),
  'SECURITY.md': new Set(['network-discovery']),
  'docs/wiki/Home.md': new Set(['-start-here']),
  'docs/wiki/Operations.md': new Set(['limits-that-protect-the-server']),
  'server/drivers/s7/NOTES.md': new Set(['framing']),
};
const pages = {
  'ARCHITECTURE.md': '/b/docs/architecture/',
  'SECURITY.md': '/b/docs/security/',
  'docs/wiki/Home.md': '/b/docs/',
  'docs/wiki/Operations.md': '/b/docs/operations/',
};

const { resolve } = createLinkResolver({
  repoUrl: 'https://github.com/o/r',
  branch: 'main',
  pageFor: (rel) => (pages[rel] ? { url: pages[rel], anchors: anchors[rel] } : undefined),
  kindOf: (rel) => (files.has(rel) ? 'file' : dirs.has(rel) ? 'dir' : null),
  anchorsOf: (rel) => anchors[rel] ?? null,
  imageUrl: (rel) => `/b/images/${rel.split('/').pop()}`,
});

test('wiki-style page names resolve to site pages, with anchors checked', () => {
  assert.deepEqual(resolve('Operations', 'docs/wiki/Home.md'), { href: '/b/docs/operations/' });
  assert.deepEqual(resolve('Operations#limits-that-protect-the-server', 'docs/wiki/Home.md'), { href: '/b/docs/operations/#limits-that-protect-the-server' });
  assert.match(resolve('Operations#nope', 'docs/wiki/Home.md').error, /no heading "#nope"/);
  assert.match(resolve('Nowhere', 'docs/wiki/Home.md').error, /does not exist/);
});

test('relative repository paths become site pages or GitHub blob/tree URLs', () => {
  assert.deepEqual(resolve('../../SECURITY.md#network-discovery', 'docs/wiki/Operations.md'), { href: '/b/docs/security/#network-discovery' });
  assert.deepEqual(resolve('ARCHITECTURE.md#diagrams', 'README.md'), { href: '/b/docs/architecture/#diagrams' });
  assert.deepEqual(resolve('../../mcp/index.js', 'docs/wiki/Home.md'), { href: 'https://github.com/o/r/blob/main/mcp/index.js', external: true });
  assert.deepEqual(resolve('../../server/drivers', 'docs/wiki/Home.md'), { href: 'https://github.com/o/r/tree/main/server/drivers', external: true });
  assert.deepEqual(resolve('/README.md#license', 'docs/wiki/Home.md'), { href: 'https://github.com/o/r/blob/main/README.md#license', external: true });
  assert.match(resolve('../../server/drivers/s7/NOTES.md#missing', 'docs/wiki/Home.md').error, /no heading/);
  assert.match(resolve('../../../outside.md', 'docs/wiki/Home.md').error, /outside the repository/);
});

test('github.com links into the repository at main are treated as internal', () => {
  assert.deepEqual(resolve('https://github.com/o/r/blob/main/ARCHITECTURE.md#diagrams', 'docs/wiki/Home.md'), { href: '/b/docs/architecture/#diagrams' });
  assert.deepEqual(resolve('https://github.com/o/r/wiki/Operations', 'README.md'), { href: '/b/docs/operations/' });
  assert.deepEqual(resolve('https://github.com/o/r/wiki', 'README.md'), { href: '/b/docs/' });
  assert.match(resolve('https://github.com/o/r/blob/main/GONE.md', 'README.md').error, /does not exist/);
  assert.match(resolve('https://github.com/o/r/blob/main/ARCHITECTURE.md#gone', 'README.md').error, /no heading/);
  // Other refs and other repositories are left alone.
  assert.deepEqual(resolve('https://github.com/o/r/blob/v1.1.0/CHANGELOG.md', 'README.md'), { href: 'https://github.com/o/r/blob/v1.1.0/CHANGELOG.md', external: true });
  assert.deepEqual(resolve('https://example.com/x', 'README.md'), { href: 'https://example.com/x', external: true });
});

test('same-page anchors are checked; on an unpublished file they point at GitHub', () => {
  assert.deepEqual(resolve('#-start-here', 'docs/wiki/Home.md'), { href: '#-start-here' });
  assert.match(resolve('#gone', 'docs/wiki/Home.md').error, /no heading "#gone"/);
  assert.deepEqual(resolve('#license', 'README.md'), { href: 'https://github.com/o/r/blob/main/README.md#license', external: true });
});

test('images are copied into the site; mail links pass through', () => {
  assert.deepEqual(resolve('images/overview.png', 'docs/wiki/Home.md', { image: true }), { href: '/b/images/overview.png' });
  assert.deepEqual(resolve('docs/wiki/images/overview.png', 'README.md', { image: true }), { href: '/b/images/overview.png' });
  assert.match(resolve('images/missing.png', 'docs/wiki/Home.md', { image: true }).error, /does not exist/);
  assert.deepEqual(resolve('mailto:x@example.com', 'README.md'), { href: 'mailto:x@example.com' });
  assert.match(resolve('', 'README.md').error, /empty/);
});
