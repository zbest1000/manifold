// Theme-aware SVG drawings (docs/wiki/images/install/*.svg) switch their colours with
// `@media (prefers-color-scheme: dark)`. That works where the file is shown as an image (GitHub, the wiki).
// On this site the visitor can also pick a theme, which sets `data-theme` on <html>; an SVG loaded through
// <img> is a separate document and cannot see that attribute. So the site puts such drawings inline and
// rewrites the dark rule to follow the site's theme. Everything else in the file is kept as written.

const DARK_RULE = /@media\s*\(\s*prefers-color-scheme\s*:\s*dark\s*\)\s*\{\s*([^{}]+?)\s*\{([^{}]*)\}\s*\}/g;

/** True when the SVG adapts to the colour scheme by itself (and so must be inlined to follow the site's switch). */
export const isThemeAware = (source) => /prefers-color-scheme/.test(source);

/**
 * @param {string} source  the SVG file
 * @param {object} o
 * @param {string} o.name  short unique name on the page; prefixes every id in the drawing
 * @param {string} o.file  repo path, for messages
 * @returns {{html: string, errors: string[]}}
 */
export function inlineSvg(source, { name, file }) {
  const errors = [];
  let svg = source
    .replace(/^﻿/, '')
    .replace(/<\?xml[\s\S]*?\?>/g, '')
    .replace(/<!DOCTYPE[\s\S]*?>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .trim();
  if (!/^<svg[\s>]/.test(svg) || !/<\/svg>$/.test(svg)) return { html: '', errors: [`${file}: not a single <svg> element`] };

  // The drawing becomes part of the page, so it must be inert: no script, no event handlers, nothing loaded.
  if (/<script[\s>]/i.test(svg)) errors.push(`${file}: <script> is not allowed in a drawing`);
  if (/<foreignObject[\s>]/i.test(svg)) errors.push(`${file}: <foreignObject> is not allowed in a drawing`);
  if (/\son[a-z]+\s*=/i.test(svg)) errors.push(`${file}: event-handler attributes are not allowed in a drawing`);
  if (/@import/i.test(svg)) errors.push(`${file}: @import is not allowed in a drawing`);
  for (const m of svg.matchAll(/\s(?:xlink:)?href\s*=\s*"([^"]*)"/gi)) {
    if (!m[1].startsWith('#')) errors.push(`${file}: a drawing must not link or load anything ("${m[1]}")`);
  }
  for (const m of svg.matchAll(/url\(\s*['"]?([^'")\s]+)/gi)) {
    if (!m[1].startsWith('#')) errors.push(`${file}: a drawing must not load anything (url(${m[1]}))`);
  }
  if (!/<title[\s>]/.test(svg)) errors.push(`${file}: no <title> (the drawing needs a name for screen readers)`);
  if (!/<desc[\s>]/.test(svg)) errors.push(`${file}: no <desc> (the drawing needs a description for screen readers)`);
  if (!/\sviewBox="/.test(svg)) errors.push(`${file}: no viewBox (the drawing could not scale down on a phone)`);

  // Ids are per document in a file but per page once inline: prefix them and every reference to them.
  const prefix = `fig-${name}-`;
  const ids = new Set([...svg.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
  svg = svg
    .replace(/\sid="([^"]+)"/g, (all, id) => ` id="${prefix}${id}"`)
    .replace(/\s(aria-labelledby|aria-describedby)="([^"]+)"/g, (all, attr, list) => ` ${attr}="${list.split(/\s+/).map((id) => (ids.has(id) ? prefix + id : id)).join(' ')}"`)
    .replace(/url\(#([^)]+)\)/g, (all, id) => `url(#${prefix}${id})`)
    .replace(/\s((?:xlink:)?href)="#([^"]+)"/g, (all, attr, id) => ` ${attr}="#${prefix}${id}"`);

  // Dark colours: when the system prefers dark and the visitor did not pick light, or when the visitor picked dark.
  let rewritten = 0;
  svg = svg.replace(DARK_RULE, (all, selector, body) => {
    rewritten += 1;
    const sel = selector.trim();
    return `@media (prefers-color-scheme:dark){:root:not([data-theme='light']) ${sel}{${body}}}:root[data-theme='dark'] ${sel}{${body}}`;
  });
  const mentions = (svg.match(/prefers-color-scheme/g) || []).length;
  if (rewritten === 0 || mentions !== rewritten) {
    errors.push(`${file}: the dark colours must be one rule of the form "@media (prefers-color-scheme:dark){<selector>{...}}" so the site can follow its theme switch`);
  }
  return { html: `<span class="figure">${svg}</span>`, errors };
}
