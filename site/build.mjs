#!/usr/bin/env node
// Builds the project website into site/dist/ from what is in the repository:
//   /                 landing page: package.json version, marked README sections, newest release notes,
//                     the MCP tool count from mcp/index.js, screenshots from docs/wiki/images/
//   /docs/...         every docs/wiki page (in _Sidebar.md order) and the repository documents in site.config.mjs
//   /docs/releases/   one page per docs/releases/vX.Y.Z.md
// SVG drawings that switch colours with prefers-color-scheme are put inline (lib/figures.mjs), so they follow
// the site's own theme switch as well; every other image is an <img>.
// It exits non-zero, so the Pages workflow does not deploy, on a missing README marker, a broken link or anchor,
// a missing image, an unsafe drawing, a Mermaid block that does not parse, or a page over the size limit.
//
// Environment: SITE_BASE (default /manifold/), SITE_URL (absolute URL of the base), SITE_OUT (output directory).

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import defaultConfig from './site.config.mjs';
import { createMarkdown, escapeHtml, stripEmoji } from './lib/markdown.mjs';
import { createLinkResolver } from './lib/links.mjs';
import { extractSection, listItems, markdownSection, markerNames, mcpToolNames, newestRelease, compareVersions } from './lib/sources.mjs';
import { imageSize } from './lib/images.mjs';
import { inlineSvg, isThemeAware } from './lib/figures.mjs';
import { parseSidebar } from './lib/sidebar.mjs';
import { checkSite } from './lib/check.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

function normalizeBase(b) {
  let s = b || '/';
  if (!s.startsWith('/')) s = '/' + s;
  if (!s.endsWith('/')) s += '/';
  return s;
}

function fill(template, vars, name) {
  return template.replace(/\{\{(\w+)\}\}/g, (all, key) => {
    if (!(key in vars)) throw new Error(`template ${name}: no value for {{${key}}}`);
    return vars[key];
  });
}

const stripTags = (html) => html.replace(/<[^>]+>/g, '').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const attrText = (s) => escapeHtml(s);

function git(root, args) {
  try {
    return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

function copyDir(src, dest, filter = () => true) {
  fs.mkdirSync(dest, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name);
    const d = path.join(dest, e.name);
    if (e.isDirectory()) copyDir(s, d, filter);
    else if (filter(s)) fs.copyFileSync(s, d);
  }
}

/**
 * @returns {Promise<{errors: string[], warnings: string[], pages: object[], stats: object}>}
 */
export async function build({ root = path.resolve(here, '..'), out = path.join(here, 'dist'), base = '/manifold/', siteUrl, config: overrides = {} } = {}) {
  const config = { ...defaultConfig, ...overrides };
  siteUrl = siteUrl || config.siteUrl;
  const t0 = Date.now();
  base = normalizeBase(base);
  siteUrl = siteUrl.endsWith('/') ? siteUrl : siteUrl + '/';
  const errors = [];
  const warnings = [];
  const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
  const exists = (rel) => fs.existsSync(path.join(root, rel));
  const absolute = (url) => new URL(url.slice(base.length), siteUrl).href;
  const repoUrl = config.repoUrl;
  const blob = (rel) => `${repoUrl}/blob/${config.branch}/${rel}`;

  const pkg = JSON.parse(read('package.json'));
  const version = pkg.version;
  const license = pkg.license || 'MIT';
  if (!version) throw new Error('package.json has no version');

  // ---- the pages ------------------------------------------------------------------------------
  const pages = []; // in navigation order
  const bySource = new Map();
  const addPage = (p) => {
    if (!pages.includes(p)) pages.push(p);
    return p;
  };
  const wikiDir = config.wikiDir;
  const wikiFiles = fs.readdirSync(path.join(root, wikiDir)).filter((f) => f.endsWith('.md') && !f.startsWith('_')).sort();
  const wikiUrl = (file) => (file === 'Home.md' ? `${base}docs/` : `${base}docs/${file.slice(0, -3).toLowerCase()}/`);
  for (const f of wikiFiles) {
    const p = { source: `${wikiDir}/${f}`, url: wikiUrl(f), label: f.slice(0, -3).replace(/-/g, ' '), kind: 'wiki' };
    bySource.set(p.source, p);
  }
  for (const d of config.documents) {
    if (!exists(d.source)) {
      errors.push(`site.config.mjs: document ${d.source} does not exist`);
      continue;
    }
    bySource.set(d.source, { source: d.source, url: `${base}docs/${d.slug}/`, label: d.label, kind: 'document' });
  }
  const releaseFiles = exists(config.releasesDir) ? fs.readdirSync(path.join(root, config.releasesDir)).filter((f) => /^v\d+\.\d+\.\d+(?:-[\w.]+)?\.md$/.test(f)) : [];
  releaseFiles.sort((a, b) => compareVersions(b.slice(0, -3), a.slice(0, -3)));
  for (const f of releaseFiles) {
    const v = f.slice(0, -3);
    bySource.set(`${config.releasesDir}/${f}`, { source: `${config.releasesDir}/${f}`, url: `${base}docs/releases/${v}/`, label: `Release ${v.slice(1)}`, kind: 'release' });
  }

  // ---- links, anchors, images -------------------------------------------------------------------
  const anchorCache = new Map();
  const images = new Map(); // site path (under out) -> repo path
  const imageSizes = new Map(); // url -> size
  const drawings = new Map(); // url -> {source, rel}: SVGs that follow the colour scheme, shown inline
  let md; // assigned below; anchorsOf needs the parser
  const kindOf = (rel) => {
    if (rel.split('/').includes('node_modules')) return null;
    try {
      const st = fs.statSync(path.join(root, rel));
      return st.isDirectory() ? 'dir' : 'file';
    } catch {
      return null;
    }
  };
  const anchorsOf = (rel) => {
    if (!rel.endsWith('.md')) return null;
    if (!anchorCache.has(rel)) anchorCache.set(rel, md.anchorsOf(read(rel)));
    return anchorCache.get(rel);
  };
  const imageUrl = (rel) => {
    const inWiki = rel.startsWith(`${wikiDir}/images/`);
    const sitePath = inWiki ? `images/${rel.slice(wikiDir.length + 8)}` : `files/${rel}`;
    const url = base + sitePath.split('/').map(encodeURIComponent).join('/');
    if (!images.has(sitePath)) {
      images.set(sitePath, rel);
      try {
        const buf = fs.readFileSync(path.join(root, rel));
        imageSizes.set(url, imageSize(buf, rel));
        if (/\.svg$/i.test(rel) && isThemeAware(buf.toString('utf8'))) drawings.set(url, { source: buf.toString('utf8'), rel });
      } catch (e) {
        errors.push(e.message);
      }
    }
    return url;
  };
  const pageFor = (rel) => {
    const p = bySource.get(rel);
    return p ? { url: p.url, anchors: anchorsOf(rel) } : undefined;
  };
  const resolver = createLinkResolver({ repoUrl, branch: config.branch, pageFor, kindOf, anchorsOf, imageUrl });
  const figure = (url, env) => {
    const d = drawings.get(url);
    if (!d) return undefined;
    // A drawing used twice on one page gets a second set of ids.
    const base = path.basename(d.rel, '.svg').toLowerCase().replace(/[^a-z0-9]+/g, '-');
    const n = (env.figures.get(base) || 0) + 1;
    env.figures.set(base, n);
    const r = inlineSvg(d.source, { name: n === 1 ? base : `${base}-${n}`, file: d.rel });
    env.problems.push(...r.errors);
    return r.html;
  };
  md = createMarkdown({ resolve: resolver.resolve, imageSize: (url) => imageSizes.get(url), figure });

  // ---- navigation from _Sidebar.md ----------------------------------------------------------------
  const nav = []; // [{title, items: [{label, href, page?, external}]}]
  try {
    const sb = parseSidebar(read(`${wikiDir}/_Sidebar.md`));
    const navItem = (it) => {
      const r = resolver.resolve(it.target, `${wikiDir}/_Sidebar.md`);
      if (r.error) errors.push(`${wikiDir}/_Sidebar.md: "${it.label}": ${r.error}`);
      const page = [...bySource.values()].find((p) => p.url === r.href);
      if (page) {
        page.label = it.label;
        addPage(page);
      }
      return { label: it.label, href: r.href, page, external: !!r.external };
    };
    if (sb.top) nav.push({ title: null, items: [navItem(sb.top)] });
    for (const g of sb.groups) nav.push({ title: g.title, items: g.items.map(navItem) });
  } catch (e) {
    errors.push(e.message);
  }
  for (const f of wikiFiles) {
    const p = bySource.get(`${wikiDir}/${f}`);
    if (!pages.includes(p)) {
      errors.push(`${wikiDir}/${f} is not linked from ${wikiDir}/_Sidebar.md (add it so the wiki and the site can reach it)`);
      addPage(p);
    }
  }
  const extraDocs = config.documents.map((d) => bySource.get(d.source)).filter((p) => p && !pages.includes(p));
  if (extraDocs.length) {
    nav.push({ title: config.documentsGroup, items: extraDocs.map((p) => ({ label: p.label, href: p.url, page: p })) });
    extraDocs.forEach(addPage);
  }
  const releasePages = releaseFiles.map((f) => bySource.get(`${config.releasesDir}/${f}`));
  if (releasePages.length) {
    nav.push({ title: config.releasesGroup, items: releasePages.map((p) => ({ label: p.label, href: p.url, page: p })) });
    releasePages.forEach(addPage);
  }

  // ---- render every page --------------------------------------------------------------------------
  const mermaidBlocks = []; // {from, index, src}
  for (const p of pages) {
    const src = read(p.source);
    const { html, env, sections } = md.render(src, { from: p.source, extractTitle: true });
    p.title = env.title || p.label;
    p.titleId = env.titleId || 'top';
    p.html = html;
    p.headings = env.headings;
    p.sections = sections;
    p.description = env.description || `${p.title}: Manifold documentation.`;
    p.diagrams = env.mermaid.length;
    env.mermaid.forEach((m, i) => mermaidBlocks.push({ from: p.source, index: i + 1, src: m }));
    errors.push(...env.problems);
    warnings.push(...env.warnings.map((w) => `${p.source}: ${w}`));
    p.updated = git(root, ['log', '-1', '--format=%cs', '--', p.source]);
  }

  // ---- landing page -----------------------------------------------------------------------------
  const landing = {};
  const landingEnv = md.newEnv('README.md', false);
  const readme = read('README.md');
  const section = (name) => {
    try {
      return extractSection(readme, name);
    } catch (e) {
      errors.push(e.message);
      return null;
    }
  };
  for (const name of markerNames(readme)) {
    if (!config.readmeSections.includes(name)) warnings.push(`README.md: marker "site:${name}" is not used by the site`);
  }
  const renderReadme = (text) => (text ? md.render(text, { from: 'README.md', env: landingEnv }).html : '');
  const inline = (text) => md.renderInline(text, 'README.md', landingEnv);

  const desc = section('description');
  landing.description = renderReadme(desc);
  landing.descriptionText = desc ? stripTags(landing.description) : 'Manifold';

  const what = section('what-you-can-do');
  landing.whatYouCanDo = '';
  if (what) {
    try {
      landing.whatYouCanDo = listItems(what, 'README.md site:what-you-can-do')
        .map((item) => {
          const m = /^\*\*(.+?)\*\*\s*(.*)$/.exec(item);
          if (!m) return `<div class="card"><p>${inline(item)}</p></div>`;
          let rest = m[2].replace(/^[,.;:]\s*/, '');
          rest = rest.charAt(0).toUpperCase() + rest.slice(1);
          return `<div class="card"><h3>${inline(m[1].replace(/\.$/, ''))}</h3><p>${inline(rest)}</p></div>`;
        })
        .join('\n          ');
    } catch (e) {
      errors.push(e.message);
    }
  }

  const shots = section('screenshots');
  landing.heroShot = '';
  landing.showcase = '';
  landing.screenshotNote = '';
  landing.ogImage = '';
  landing.ogImageAlt = '';
  if (shots) {
    const imgs = [...shots.matchAll(/<img\s[^>]*>/g)].map((m) => ({ src: /\ssrc="([^"]+)"/.exec(m[0])?.[1], alt: /\salt="([^"]*)"/.exec(m[0])?.[1] }));
    const note = /<sub>([\s\S]+?)<\/sub>/.exec(shots);
    landing.screenshotNote = note ? inline(note[1].trim()) : '';
    if (!imgs.length) errors.push('README.md site:screenshots: no <img> found');
    const fig = (img, i) => {
      const r = resolver.resolve(img.src, 'README.md', { image: true });
      if (r.error || r.external) {
        errors.push(`README.md site:screenshots: image "${img.src}": ${r.error || 'must be a file in the repository'}`);
        return '';
      }
      const size = imageSizes.get(r.href);
      if (!size) return '';
      if (!img.alt) errors.push(`README.md site:screenshots: image "${img.src}" has no alt text`);
      const hero = i === 0;
      if (hero) {
        landing.ogImage = absolute(r.href);
        landing.ogImageAlt = img.alt || '';
      }
      // The caption carries the description, so the image itself is not announced twice.
      return `<figure class="${hero ? 'shot' : ''}"><img src="${r.href}" alt="" width="${size.width}" height="${size.height}" ${hero ? 'fetchpriority="high"' : 'loading="lazy"'} decoding="async"><figcaption>${escapeHtml(img.alt || '')}</figcaption></figure>`;
    };
    const figs = imgs.map(fig);
    landing.heroShot = figs[0] || '';
    landing.showcase = figs.slice(1).join('\n          ');
  }

  landing.howItWorks = renderReadme(section('how-it-works'));
  landing.diagrams = (landing.howItWorks.match(/data-diagram/g) || []).length;
  landingEnv.mermaid.forEach((m, i) => mermaidBlocks.push({ from: 'README.md', index: i + 1, src: m }));
  const mermaidSeen = landingEnv.mermaid.length;

  landing.connectsTo = renderReadme(section('connects-to')).replace(/<td>(Experimental)\b/g, '<td><span class="status-exp">$1</span>');
  landing.quickStart = renderReadme(section('quick-start'));
  const sec = section('security');
  landing.security = '';
  if (sec) {
    try {
      landing.security = listItems(sec, 'README.md site:security').map((item) => `<li>${inline(item)}</li>`).join('\n          ');
    } catch (e) {
      errors.push(e.message);
    }
  }
  const mcpText = section('mcp');
  landing.mcp = renderReadme(mcpText);
  landingEnv.mermaid.slice(mermaidSeen).forEach((m, i) => mermaidBlocks.push({ from: 'README.md', index: mermaidSeen + i + 1, src: m }));
  errors.push(...landingEnv.problems);
  warnings.push(...landingEnv.warnings.map((w) => `README.md: ${w}`));

  let toolCount = 0;
  try {
    toolCount = mcpToolNames(read('mcp/index.js')).length;
  } catch (e) {
    errors.push(e.message);
  }
  if (mcpText && toolCount) {
    const said = /(\d+)\s+tools/.exec(mcpText);
    if (!said) errors.push('README.md site:mcp: expected the number of MCP tools ("N tools")');
    else if (Number(said[1]) !== toolCount) errors.push(`README.md says ${said[1]} MCP tools, mcp/index.js registers ${toolCount}`);
  }
  const quick = section('quick-start') || '';
  for (const m of quick.matchAll(/ghcr\.io\/[\w.-]+\/manifold:(\d+\.\d+\.\d+[\w.-]*)/g)) {
    if (m[1] !== version) warnings.push(`README.md quick start uses image tag ${m[1]}, package.json is ${version}`);
  }

  // Latest release: the newest docs/releases file, else the top released CHANGELOG section.
  const changelog = exists('CHANGELOG.md') ? read('CHANGELOG.md') : '';
  const releaseDate = (v) => new RegExp(`^## \\[${v.replace(/\./g, '\\.')}\\] - (\\d{4}-\\d{2}-\\d{2})`, 'm').exec(changelog)?.[1];
  const newest = newestRelease(releaseFiles);
  landing.releaseLinks = [];
  if (newest) {
    const rel = `${config.releasesDir}/${newest}.md`;
    const v = newest.slice(1);
    const hl = markdownSection(read(rel), /^Highlights$/i);
    if (!hl) errors.push(`${rel}: no "## Highlights" section for the landing page`);
    const r = hl ? md.render(hl.body, { from: rel }) : null;
    if (r) errors.push(...r.env.problems);
    landing.releaseHeading = `What is new in ${escapeHtml(v)}`;
    const date = releaseDate(v);
    landing.releaseIntro = `${date ? `Released ${date}. ` : ''}Highlights from the release notes.`;
    landing.releaseHighlights = r ? r.html : '';
    landing.releaseLinks.push(`<a href="${bySource.get(rel).url}">Full release notes for ${escapeHtml(v)}</a>`);
    // The published release: its page on GitHub has the downloads (tar.gz, zip, SHA256SUMS).
    if (config.repoUrl && releaseDate(v)) landing.releaseLinks.unshift(`<a href="${config.repoUrl}/releases/tag/${newest}">Download ${escapeHtml(v)}</a>`);
    if (compareVersions(v, version) !== 0) warnings.push(`newest release notes are ${newest}, package.json is ${version}`);
  } else {
    const top = markdownSection(changelog, /^\[\d+\.\d+\.\d+[^\]]*\]/);
    if (!top) errors.push('no release notes in docs/releases/ and no released section in CHANGELOG.md');
    else {
      const v = /\[([^\]]+)\]/.exec(top.heading)[1];
      const hl = markdownSection(top.body, /^Highlights$/i, 3);
      const r = md.render(hl ? hl.body : top.body, { from: 'CHANGELOG.md' });
      errors.push(...r.env.problems);
      landing.releaseHeading = `What is new in ${escapeHtml(v)}`;
      landing.releaseIntro = `${releaseDate(v) ? `Released ${releaseDate(v)}. ` : ''}From the changelog.`;
      landing.releaseHighlights = r.html;
    }
  }
  const changelogPage = bySource.get('CHANGELOG.md');
  if (changelogPage) {
    landing.releaseLinks.push(`<a href="${changelogPage.url}">Changelog</a>`);
    const anchors = anchorsOf('CHANGELOG.md');
    if (anchors.has('upgrade-notes')) landing.releaseLinks.push(`<a href="${changelogPage.url}#upgrade-notes">Upgrade notes</a>`);
    const unreleased = markdownSection(changelog, /^\[Unreleased\]$/i);
    if (unreleased && unreleased.body.trim() && anchors.has('unreleased')) landing.releaseLinks.push(`<a href="${changelogPage.url}#unreleased">Changes since the last release</a>`);
  }

  // ---- validate Mermaid at build time with Mermaid's own parser -------------------------------------
  if (mermaidBlocks.length) {
    // Mermaid passes label text through DOMPurify, which has nothing to work with outside a browser. Parsing does
    // not depend on sanitising, so give it pass-through functions (the browser build sanitises for real).
    try {
      const { default: purify } = await import('dompurify');
      if (typeof purify.sanitize !== 'function') {
        purify.sanitize = (s) => String(s);
        purify.addHook = () => {};
        purify.removeHook = () => {};
      }
    } catch {
      /* Mermaid no longer uses DOMPurify: nothing to stub */
    }
    const { default: mermaid } = await import('mermaid');
    for (const b of mermaidBlocks) {
      try {
        await mermaid.parse(b.src);
      } catch (e) {
        errors.push(`${b.from}: Mermaid diagram ${b.index} does not parse: ${String(e.message || e).split('\n').slice(0, 4).join(' ')}`);
      }
    }
  }

  // ---- write ----------------------------------------------------------------------------------
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  const tpl = (name) => fs.readFileSync(path.join(here, 'templates', name), 'utf8');
  const baseTpl = tpl('base.html');
  const sha = process.env.GITHUB_SHA || git(root, ['rev-parse', 'HEAD']);
  const commitDate = git(root, ['log', '-1', '--format=%cs']);
  const assetVersion = (sha || String(Date.now())).slice(0, 10);
  const buildInfo = sha
    ? `Built from <a href="${repoUrl}/commit/${sha}">${sha.slice(0, 7)}</a>${commitDate ? ` (${commitDate})` : ''}.`
    : 'Built from a working copy.';
  const navLinks = (current) =>
    [
      ['docs', `${base}docs/`, 'Docs', ''],
      ['architecture', `${base}docs/architecture/`, 'Architecture', 'wide'],
      ['changelog', `${base}docs/changelog/`, 'Changelog', 'wide'],
      ['github', repoUrl, 'GitHub', ''],
    ]
      .map(([key, href, label, cls]) => `<a href="${href}"${cls ? ` class="${cls}"` : ''}${key === current ? ' aria-current="page"' : ''}>${label}</a>`)
      .join('\n        ');
  const pageShell = ({ title, description, url, content, bodyClass, current = '', menu = false, ogType = 'article', ogTitle = title }) =>
    fill(
      baseTpl,
      {
        base,
        title: attrText(title),
        ogTitle: attrText(ogTitle),
        description: attrText(description),
        canonical: absolute(url),
        ogType,
        ogImage: landing.ogImage,
        ogImageAlt: attrText(landing.ogImageAlt),
        assetVersion,
        bodyClass,
        version: escapeHtml(version),
        license: escapeHtml(license),
        navLinks: navLinks(current),
        menuButton: menu
          ? `<button type="button" class="icon-btn menu-btn needs-js" aria-controls="sidebar" aria-expanded="false" aria-label="Open navigation"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16"/></svg></button>`
          : '',
        repoUrl,
        footerAbout: escapeHtml(landing.descriptionText),
        buildInfo,
        content,
      },
      'base.html',
    );
  const writePage = (url, html) => {
    const file = path.join(out, url.slice(base.length), url.endsWith('/') ? 'index.html' : '');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, html);
  };

  const docTpl = tpl('doc.html');
  const sidebarHtml = (current) =>
    nav
      .map((g, gi) => {
        const items = g.items
          .map((it) => {
            const cur = it.page && it.page === current;
            const cls = [g.title === null ? 'top' : '', it.external ? 'ext' : ''].filter(Boolean).join(' ');
            return `<li><a href="${escapeHtml(it.href)}"${cls ? ` class="${cls}"` : ''}${cur ? ' aria-current="page"' : ''}>${escapeHtml(it.label)}</a></li>`;
          })
          .join('\n        ');
        const head = g.title ? `<h2 id="nav-${gi}">${escapeHtml(g.title)}</h2>\n      ` : '';
        return `${head}<ul${g.title ? ` aria-labelledby="nav-${gi}"` : ''}>\n        ${items}\n      </ul>`;
      })
      .join('\n      ');

  for (let i = 0; i < pages.length; i++) {
    const p = pages[i];
    const toc = p.headings.filter((h) => h.level === 2 || h.level === 3);
    const tocHtml =
      toc.length >= 2
        ? `<nav class="toc" aria-label="On this page"><details open><summary>On this page</summary><ul>\n${toc
            .map((h) => `      <li class="l${h.level}"><a href="#${escapeHtml(h.id)}">${escapeHtml(h.text)}</a></li>`)
            .join('\n')}\n    </ul></details></nav>`
        : '';
    const prev = pages[i - 1];
    const next = pages[i + 1];
    const pager =
      prev || next
        ? `<nav class="pager" aria-label="Previous and next page">${prev ? `<a class="prev" href="${prev.url}" rel="prev"><span>Previous</span><b>${escapeHtml(prev.title)}</b></a>` : ''}${next ? `<a class="next" href="${next.url}" rel="next"><span>Next</span><b>${escapeHtml(next.title)}</b></a>` : ''}</nav>`
        : '';
    const meta = [`<span>Source: <a href="${blob(p.source)}"><code>${escapeHtml(p.source)}</code></a></span>`];
    if (p.updated) meta.push(`<span>Last changed ${p.updated}</span>`);
    const content = fill(
      docTpl,
      {
        sidebar: sidebarHtml(p),
        toc: tocHtml,
        titleId: escapeHtml(p.titleId),
        title: escapeHtml(p.title),
        meta: meta.join(''),
        body: p.html,
        editUrl: `${repoUrl}/edit/${config.branch}/${p.source}`,
        sourceUrl: blob(p.source),
        pager,
      },
      'doc.html',
    );
    const current = p.source === 'ARCHITECTURE.md' ? 'architecture' : p.source === 'CHANGELOG.md' ? 'changelog' : 'docs';
    writePage(
      p.url,
      pageShell({ title: `${p.title} · Manifold docs`, ogTitle: p.title, description: p.description, url: p.url, content, bodyClass: 'page-doc', current, menu: true }),
    );
  }

  // Version and licence are already in the line above the title; these are the counts the build can prove.
  const driverCount = exists('server/drivers')
    ? fs.readdirSync(path.join(root, 'server/drivers')).filter((d) => exists(`server/drivers/${d}/index.js`)).length
    : 0;
  const facts = [
    driverCount ? `<li><b>${driverCount}</b> read-only device drivers</li>` : '',
    toolCount ? `<li><b>${toolCount}</b> MCP tools</li>` : '',
    `<li><b>${pages.length}</b> documentation pages</li>`,
  ].filter(Boolean);
  const landingHtml = fill(
    tpl('landing.html'),
    {
      base,
      repoUrl,
      version: escapeHtml(version),
      license: escapeHtml(license),
      description: landing.description,
      facts: facts.join('\n          '),
      heroShot: landing.heroShot,
      whatYouCanDo: landing.whatYouCanDo,
      screenshotNote: landing.screenshotNote,
      showcase: landing.showcase,
      howItWorks: landing.howItWorks,
      connectsTo: landing.connectsTo,
      releaseHeading: landing.releaseHeading || 'Releases',
      releaseIntro: landing.releaseIntro || '',
      releaseHighlights: landing.releaseHighlights || '',
      releaseLinks: landing.releaseLinks.join('\n            '),
      quickStart: landing.quickStart,
      security: landing.security,
      mcp: landing.mcp,
    },
    'landing.html',
  );
  writePage(
    base,
    pageShell({
      title: `Manifold ${version}: self-hosted industrial data explorer`,
      ogTitle: 'Manifold',
      description: landing.descriptionText,
      url: base,
      content: landingHtml,
      bodyClass: 'page-landing',
      ogType: 'website',
    }),
  );

  fs.writeFileSync(
    path.join(out, '404.html'),
    pageShell({
      title: 'Page not found · Manifold',
      description: 'There is no page at this address on the Manifold website.',
      url: `${base}404.html`,
      content: fill(tpl('404.html'), { base }, '404.html'),
      bodyClass: 'page-404',
    }),
  );

  // Assets: the site's own files, Mermaid's browser build (no CDN), and the images the pages use.
  const assets = path.join(out, 'assets');
  copyDir(path.join(here, 'static'), assets);
  const mermaidDist = path.join(path.dirname(fileURLToPath(import.meta.resolve('mermaid'))), '..');
  const mermaidSrc = fs.existsSync(path.join(mermaidDist, 'mermaid.esm.min.mjs')) ? mermaidDist : path.join(mermaidDist, 'dist');
  if (mermaidBlocks.length) {
    fs.mkdirSync(path.join(assets, 'mermaid'), { recursive: true });
    fs.copyFileSync(path.join(mermaidSrc, 'mermaid.esm.min.mjs'), path.join(assets, 'mermaid', 'mermaid.esm.min.mjs'));
    // The minified ESM build loads its chunks from chunks/ beside it; chunks/esm/ belongs to the unminified build.
    const chunkSrc = path.join(mermaidSrc, 'chunks');
    const chunkDest = path.join(assets, 'mermaid', 'chunks');
    fs.mkdirSync(chunkDest, { recursive: true });
    for (const e of fs.readdirSync(chunkSrc, { withFileTypes: true })) {
      if (e.isFile() && e.name.endsWith('.mjs')) fs.copyFileSync(path.join(chunkSrc, e.name), path.join(chunkDest, e.name));
    }
  }
  for (const [sitePath, rel] of images) {
    const dest = path.join(out, sitePath);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(root, rel), dest);
  }

  // Search index: one entry per section of every docs page.
  const index = { pages: [], sections: [] };
  pages.forEach((p, pi) => {
    index.pages.push({ t: p.title, u: p.url });
    for (const s of p.sections) {
      index.sections.push({ p: pi, h: s.heading === p.title ? '' : s.heading, a: s.id === p.titleId ? '' : s.id, x: s.text.slice(0, 1500) });
    }
  });
  fs.writeFileSync(path.join(out, 'search-index.json'), JSON.stringify(index));

  const urls = [{ loc: absolute(base), lastmod: commitDate }, ...pages.map((p) => ({ loc: absolute(p.url), lastmod: p.updated }))];
  fs.writeFileSync(
    path.join(out, 'sitemap.xml'),
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls
      .map((u) => `  <url><loc>${escapeHtml(u.loc)}</loc>${u.lastmod ? `<lastmod>${u.lastmod}</lastmod>` : ''}</url>`)
      .join('\n')}\n</urlset>\n`,
  );
  fs.writeFileSync(path.join(out, 'robots.txt'), `User-agent: *\nAllow: /\nSitemap: ${absolute(`${base}sitemap.xml`)}\n`);
  fs.writeFileSync(path.join(out, '.nojekyll'), '');

  // ---- check the output -----------------------------------------------------------------------
  const check = checkSite(out, { base, maxHtmlBytes: config.maxHtmlBytes });
  errors.push(...check.errors);
  const htmlSizes = pages.map((p) => ({ url: p.url, bytes: fs.statSync(path.join(out, p.url.slice(base.length), 'index.html')).size }));
  return {
    errors,
    warnings,
    pages,
    stats: {
      ms: Date.now() - t0,
      pages: check.pages,
      files: check.files,
      bytes: check.bytes,
      images: images.size,
      diagrams: mermaidBlocks.length,
      toolCount,
      version,
      largest: htmlSizes.sort((a, b) => b.bytes - a.bytes).slice(0, 3),
      searchIndexBytes: fs.statSync(path.join(out, 'search-index.json')).size,
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await build({
    base: process.env.SITE_BASE ?? '/manifold/',
    siteUrl: process.env.SITE_URL || defaultConfig.siteUrl,
    out: process.env.SITE_OUT ? path.resolve(process.env.SITE_OUT) : undefined,
  });
  for (const w of [...new Set(result.warnings)]) console.warn(`warning: ${w}`);
  const s = result.stats;
  console.log(
    `site: ${s.pages} HTML pages, ${s.images} images, ${s.diagrams} diagrams checked, ${s.toolCount} MCP tools, version ${s.version}; ` +
      `${s.files} files, ${(s.bytes / 1048576).toFixed(1)} MiB, search index ${(s.searchIndexBytes / 1024).toFixed(0)} KiB, in ${(s.ms / 1000).toFixed(1)} s`,
  );
  console.log(`largest pages: ${s.largest.map((l) => `${l.url} ${(l.bytes / 1024).toFixed(0)} KiB`).join(', ')}`);
  if (result.errors.length) {
    const unique = [...new Set(result.errors)];
    console.error(`\n${unique.length} problem(s); the site was not built cleanly:`);
    for (const e of unique) console.error(`  - ${e}`);
    process.exit(1);
  }
}
