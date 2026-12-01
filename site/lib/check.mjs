// Checks the built site as a browser would see it: every internal link and anchor resolves under the base path,
// no page loads anything from another origin, every page has one <h1>, a title and a description, and no page
// is larger than the limit.

import fs from 'node:fs';
import path from 'node:path';

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

const attr = (tag, name) => {
  const m = new RegExp(`\\s${name}="([^"]*)"`, 'i').exec(tag);
  return m ? m[1].replace(/&amp;/g, '&') : null;
};

/**
 * @param {string} dir   the built site
 * @param {object} o
 * @param {string} o.base           e.g. /manifold/
 * @param {number} o.maxHtmlBytes
 * @returns {{errors: string[], pages: number, bytes: number, files: number}}
 */
export function checkSite(dir, { base, maxHtmlBytes }) {
  const errors = [];
  const files = walk(dir);
  const htmlFiles = files.filter((f) => f.endsWith('.html'));
  const idCache = new Map();
  const idsOf = (file) => {
    if (!idCache.has(file)) {
      const html = fs.readFileSync(file, 'utf8');
      idCache.set(file, new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1])));
    }
    return idCache.get(file);
  };
  const resolveFile = (urlPath) => {
    let rel = urlPath.slice(base.length);
    try {
      rel = decodeURIComponent(rel);
    } catch {
      return null;
    }
    let file = path.join(dir, rel);
    if (rel === '' || rel.endsWith('/')) file = path.join(file, 'index.html');
    if (fs.existsSync(file) && fs.statSync(file).isFile()) return file;
    return null;
  };

  let bytes = 0;
  for (const f of files) bytes += fs.statSync(f).size;

  for (const file of htmlFiles) {
    const rel = path.relative(dir, file);
    const html = fs.readFileSync(file, 'utf8');
    const size = Buffer.byteLength(html);
    if (size > maxHtmlBytes) errors.push(`${rel}: ${size} bytes, over the ${maxHtmlBytes}-byte limit for one page`);
    const h1 = (html.match(/<h1[\s>]/g) || []).length;
    if (h1 !== 1) errors.push(`${rel}: ${h1} <h1> elements (expected exactly one)`);
    if (!/<title>[^<]+<\/title>/.test(html)) errors.push(`${rel}: no <title>`);
    if (!/<meta name="description" content="[^"]{20,}"/.test(html)) errors.push(`${rel}: no meta description`);
    const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
    const dupes = [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))];
    if (dupes.length) errors.push(`${rel}: duplicate id(s) ${dupes.slice(0, 5).join(', ')}`);

    for (const m of html.matchAll(/<(a|link|script|img|source|iframe|video|audio)\b[^>]*>/gi)) {
      const tag = m[0];
      const name = m[1].toLowerCase();
      const relAttr = (attr(tag, 'rel') || '').toLowerCase();
      if (name === 'link' && /canonical|alternate/.test(relAttr)) continue;
      for (const key of ['href', 'src', 'srcset']) {
        const value = attr(tag, key);
        if (value === null) continue;
        const isLoad = name !== 'a';
        if (/^(https?:)?\/\//i.test(value)) {
          if (isLoad) errors.push(`${rel}: <${name}> loads from another origin: ${value}`);
          continue;
        }
        if (/^(mailto:|tel:)/i.test(value)) continue;
        if (/^data:/i.test(value)) {
          if (name === 'a') errors.push(`${rel}: data: link`);
          continue;
        }
        if (value.startsWith('#')) {
          const id = decodeURIComponent(value.slice(1));
          if (id && !ids.includes(id)) errors.push(`${rel}: anchor "${value}" has no target on the page`);
          continue;
        }
        if (!value.startsWith(base)) {
          // Relative URLs break on 404.html, which GitHub Pages serves at any depth.
          errors.push(`${rel}: <${name} ${key}="${value}"> is not under the base path ${base}`);
          continue;
        }
        const [p, anchor] = value.split('#');
        const target = resolveFile(p.split('?')[0]);
        if (!target) {
          errors.push(`${rel}: broken link ${value}`);
          continue;
        }
        if (anchor && target.endsWith('.html') && !idsOf(target).has(decodeURIComponent(anchor))) {
          errors.push(`${rel}: ${value} — the target page has no id "${anchor}"`);
        }
      }
    }
  }

  for (const css of files.filter((f) => f.endsWith('.css'))) {
    const text = fs.readFileSync(css, 'utf8');
    for (const m of text.matchAll(/url\(\s*['"]?([^'")]+)/g)) {
      if (/^(https?:)?\/\//.test(m[1])) errors.push(`${path.relative(dir, css)}: url() from another origin: ${m[1]}`);
    }
    if (/@import\s+(url\()?['"]?(https?:)?\/\//.test(text)) errors.push(`${path.relative(dir, css)}: @import from another origin`);
  }

  return { errors, pages: htmlFiles.length, bytes, files: files.length };
}
