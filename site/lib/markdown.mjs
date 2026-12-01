// Markdown -> HTML for the site: GitHub-compatible heading ids, rewritten links, sized images,
// build-time syntax highlighting, Mermaid blocks left for the browser (with a readable fallback),
// tables in their own scroll container. Also collects what the layout and the search index need.

import MarkdownIt from 'markdown-it';
import GithubSlugger from 'github-slugger';
import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import json from 'highlight.js/lib/languages/json';
import javascript from 'highlight.js/lib/languages/javascript';
import typescript from 'highlight.js/lib/languages/typescript';
import yaml from 'highlight.js/lib/languages/yaml';
import erlang from 'highlight.js/lib/languages/erlang';
import ini from 'highlight.js/lib/languages/ini';
import dockerfile from 'highlight.js/lib/languages/dockerfile';
import diff from 'highlight.js/lib/languages/diff';
import xml from 'highlight.js/lib/languages/xml';
import sql from 'highlight.js/lib/languages/sql';
import plaintext from 'highlight.js/lib/languages/plaintext';

for (const [name, lang] of Object.entries({ bash, json, javascript, typescript, yaml, erlang, ini, dockerfile, diff, xml, sql, plaintext })) {
  hljs.registerLanguage(name, lang);
}
hljs.registerAliases(['sh', 'shell', 'console'], { languageName: 'bash' });
hljs.registerAliases(['text', 'txt', 'csv', 'log'], { languageName: 'plaintext' });

const EMOJI = /(?:\p{Extended_Pictographic}|[\u{1F1E6}-\u{1F1FF}])️?|️|‍/gu;
export const stripEmoji = (s) => s.replace(EMOJI, '').replace(/\s{2,}/g, ' ').trim();

const escapeHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
export { escapeHtml };

/** Plain text of an inline token (text and code spans, as GitHub uses for heading ids). */
function inlineText(inline) {
  if (!inline?.children) return inline?.content ?? '';
  let s = '';
  for (const c of inline.children) {
    if (c.type === 'text' || c.type === 'code_inline') s += c.content;
    else if (c.type === 'softbreak' || c.type === 'hardbreak') s += ' ';
    else if (c.type === 'image') s += '';
  }
  return s;
}

function truncate(s, n) {
  if (s.length <= n) return s;
  const cut = s.slice(0, n - 1);
  return cut.slice(0, Math.max(cut.lastIndexOf(' '), n * 0.6)).replace(/[\s,;:.]+$/, '') + '…';
}

/**
 * @param {object} o
 * @param {(href: string, from: string, opts?: object) => {href: string, external?: boolean, error?: string}} o.resolve
 * @param {(url: string) => {width: number, height: number} | undefined} o.imageSize
 * @param {(url: string, env: object) => string | undefined} [o.figure]  HTML to put in place of an <img> (inline SVG drawings)
 */
export function createMarkdown({ resolve, imageSize, figure = () => undefined }) {
  const md = new MarkdownIt({ html: true, linkify: false, typographer: false });

  md.core.ruler.push('site_structure', (state) => {
    const env = state.env;
    if (!env.slugger) return;
    const tokens = state.tokens;
    let section = { id: '', heading: '', text: [] };
    env.sections.push(section);
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (t.type === 'heading_open') {
        const inline = tokens[i + 1];
        const raw = inlineText(inline);
        const id = env.slugger.slug(raw);
        t.attrSet('id', id);
        const text = stripEmoji(raw);
        // The site shows headings without emoji; the id keeps GitHub's spelling so existing anchors work.
        let first = true;
        for (const c of inline.children ?? []) {
          if (c.type !== 'text') continue;
          c.content = c.content.replace(EMOJI, '');
          if (first) c.content = c.content.replace(/^\s+/, '');
          first = false;
        }
        const level = Number(t.tag.slice(1));
        env.anchors.add(id);
        for (const c of inline.children ?? []) {
          if (c.type === 'html_inline') for (const m of c.content.matchAll(/\s(?:id|name)="([^"]+)"/g)) env.anchors.add(m[1]);
        }
        if (level === 1 && env.extractTitle && env.title === null) {
          env.title = text;
          env.titleId = id;
          tokens.splice(i, 3);
          i -= 1;
          continue;
        }
        if (level === 1) {
          // One <h1> per page: a second top-level heading becomes a section.
          t.tag = 'h2';
          tokens[i + 2].tag = 'h2';
          env.warnings.push(`second top-level heading "${text}" shown as a section heading`);
        }
        env.headings.push({ level: Number(t.tag.slice(1)), id, text });
        section = { id, heading: text, text: [] };
        env.sections.push(section);
        i += 2;
        continue;
      }
      if (t.type === 'inline') {
        for (const c of t.children ?? []) {
          if (c.type === 'html_inline') for (const m of c.content.matchAll(/\s(?:id|name)="([^"]+)"/g)) env.anchors.add(m[1]);
        }
        const text = inlineText(t).trim();
        if (text) section.text.push(text);
        if (env.description === null && tokens[i - 1]?.type === 'paragraph_open' && text.length > 40) {
          env.description = truncate(text.replace(/\s+/g, ' '), 180);
        }
      }
      if (t.type === 'html_block' || t.type === 'html_inline') {
        for (const m of t.content.matchAll(/\s(?:id|name)="([^"]+)"/g)) env.anchors.add(m[1]);
      }
    }
  });

  const rules = md.renderer.rules;
  const defaultLinkOpen = rules.link_open ?? ((tokens, idx, opts, env, self) => self.renderToken(tokens, idx, opts));

  const fix = (env, href, opts) => {
    const r = resolve(href, env.from, opts);
    if (r.error) env.problems.push(`${env.from}: link "${href}": ${r.error}`);
    return r;
  };

  rules.link_open = (tokens, idx, opts, env, self) => {
    const t = tokens[idx];
    const r = fix(env, t.attrGet('href'), {});
    t.attrSet('href', r.href);
    return defaultLinkOpen(tokens, idx, opts, env, self);
  };

  rules.image = (tokens, idx, opts, env, self) => {
    const t = tokens[idx];
    const alt = self.renderInlineAsText(t.children, opts, env);
    const src = t.attrGet('src');
    const r = fix(env, src, { image: true });
    // Never load a third-party image (badges): show its text instead.
    if (r.external) return `<span class="ext-img">${escapeHtml(alt)}</span>`;
    const size = imageSize(r.href);
    if (!size) {
      env.problems.push(`${env.from}: image "${src}" could not be read`);
      return '';
    }
    if (!alt.trim()) env.problems.push(`${env.from}: image "${src}" has no alt text`);
    // A drawing that follows the colour scheme goes inline, so it also follows the site's theme switch.
    const inline = figure(r.href, env);
    if (inline) return inline;
    const title = t.attrGet('title');
    return `<img src="${escapeHtml(r.href)}" alt="${escapeHtml(alt)}" width="${size.width}" height="${size.height}" loading="lazy" decoding="async"${title ? ` title="${escapeHtml(title)}"` : ''}>`;
  };

  const code = (content, lang, env) => {
    if (lang === 'mermaid') {
      env.mermaid.push(content);
      return (
        `<figure class="diagram" data-diagram>` +
        `<pre class="diagram-src" tabindex="0"><code class="language-mermaid">${escapeHtml(content)}</code></pre>` +
        `</figure>\n`
      );
    }
    let body;
    let cls = 'hljs';
    if (lang && hljs.getLanguage(lang)) {
      body = hljs.highlight(content, { language: lang, ignoreIllegals: true }).value;
      cls += ` language-${lang}`;
    } else {
      if (lang) env.warnings.push(`no highlighter for "${lang}" code; shown as plain text`);
      body = escapeHtml(content);
    }
    return `<pre class="code" tabindex="0"><code class="${cls}">${body}</code></pre>\n`;
  };

  rules.fence = (tokens, idx, opts, env) => {
    const t = tokens[idx];
    const lang = (t.info || '').trim().split(/\s+/)[0].toLowerCase();
    return code(t.content, lang, env);
  };
  rules.code_block = (tokens, idx, opts, env) => code(tokens[idx].content, '', env);

  rules.table_open = (tokens, idx, opts, env) => {
    env.tables += 1;
    return `<div class="table-wrap" role="region" tabindex="0" aria-label="Table ${env.tables} (scrolls sideways)"><table>\n`;
  };
  rules.table_close = () => '</table></div>\n';

  const rewriteHtml = (html, env) =>
    html.replace(/(\s(?:src|href))="([^"]*)"/g, (all, attr, value) => {
      const r = fix(env, value, { image: attr.trim() === 'src' });
      return `${attr}="${escapeHtml(r.href)}"`;
    });
  rules.html_block = (tokens, idx, opts, env) => rewriteHtml(tokens[idx].content, env);
  rules.html_inline = (tokens, idx, opts, env) => rewriteHtml(tokens[idx].content, env);

  function newEnv(from, extractTitle) {
    return {
      from,
      extractTitle,
      slugger: new GithubSlugger(),
      title: null,
      titleId: null,
      description: null,
      headings: [],
      anchors: new Set(),
      sections: [],
      mermaid: [],
      problems: [],
      warnings: [],
      figures: new Map(),
      tables: 0,
    };
  }

  /** Renders a document (or a fragment). The first `# heading` becomes the title when `extractTitle`. */
  function render(src, { from, extractTitle = false, env: shared } = {}) {
    const env = shared ?? newEnv(from, extractTitle);
    if (shared) {
      env.from = from;
      env.extractTitle = extractTitle;
    }
    const html = md.render(src, env);
    const sections = env.sections
      .map((s) => ({ id: s.id, heading: s.heading, text: s.text.join(' ').replace(/\s+/g, ' ').trim() }))
      .filter((s) => s.heading || s.text);
    return { html, env, sections };
  }

  /** Heading ids (and explicit HTML ids) of a Markdown file, as GitHub would generate them. */
  function anchorsOf(src) {
    const env = newEnv('', false);
    md.parse(src, env);
    return env.anchors;
  }

  function renderInline(src, from, env) {
    const e = env ?? newEnv(from, false);
    e.from = from;
    return md.renderInline(src, e);
  }

  return { render, renderInline, anchorsOf, newEnv };
}
