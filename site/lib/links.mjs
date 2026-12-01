// Rewrites links written for GitHub (relative repo paths, wiki page names, github.com URLs) into site URLs,
// and reports the ones that point nowhere. Pure: the file system is reached only through the callbacks.

import path from 'node:path';

const IMAGE_EXT = /\.(png|jpe?g|gif|svg|webp|avif)$/i;

/**
 * @param {object} o
 * @param {string} o.repoUrl              e.g. https://github.com/owner/repo
 * @param {string} [o.branch]             the branch the docs describe ('main')
 * @param {(rel: string) => {url: string, anchors: Set<string>} | undefined} o.pageFor
 *        the published page for a repo-relative Markdown path, if there is one
 * @param {(rel: string) => 'file' | 'dir' | null} o.kindOf       what is at a repo-relative path
 * @param {(rel: string) => Set<string> | null} o.anchorsOf       heading ids of a repo Markdown file
 * @param {(rel: string) => string} o.imageUrl                    site URL for a repo image (copies it)
 */
export function createLinkResolver({ repoUrl, branch = 'main', pageFor, kindOf, anchorsOf, imageUrl }) {
  const repo = repoUrl.replace(/\/$/, '');
  const blobPrefix = `${repo}/blob/${branch}/`;
  const treePrefix = `${repo}/tree/${branch}/`;
  const wikiPrefix = `${repo}/wiki`;

  /**
   * @param {string} href      the link as written
   * @param {string} from      repo-relative path of the Markdown file containing it
   * @param {{image?: boolean}} [opts]
   * @returns {{href: string, external?: boolean, error?: string}}
   */
  function resolve(href, from, opts = {}) {
    const raw = (href ?? '').trim();
    if (!raw) return { href: raw, error: 'empty link' };
    if (/^(mailto:|tel:|data:)/i.test(raw)) return { href: raw };

    // github.com links into this repository at the documented branch are internal links in disguise.
    let target = null; // repo-relative path
    let anchor = '';
    let viaGithub = false;
    if (raw.startsWith(blobPrefix) || raw.startsWith(treePrefix)) {
      [target, anchor = ''] = splitHash(raw.slice((raw.startsWith(blobPrefix) ? blobPrefix : treePrefix).length));
      viaGithub = true;
    } else if (raw === wikiPrefix || raw.startsWith(wikiPrefix + '/') || raw.startsWith(wikiPrefix + '#')) {
      const [rest, a = ''] = splitHash(raw.slice(wikiPrefix.length).replace(/^\//, ''));
      target = `docs/wiki/${rest || 'Home'}.md`;
      anchor = a;
      viaGithub = true;
    } else if (/^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith('//')) {
      return { href: raw, external: true };
    }

    if (target === null) {
      const [p, a = ''] = splitHash(raw);
      anchor = a;
      if (!p) {
        // same-page anchor
        const page = pageFor(from);
        const anchors = page ? page.anchors : anchorsOf(from);
        if (anchors && !anchors.has(anchor)) return { href: raw, error: `no heading "#${anchor}" in ${from}` };
        // A section of an unpublished file (README text reused on the landing page): its headings live on GitHub.
        if (!page) return { href: `${blobPrefix}${from}#${anchor}`, external: true };
        return { href: `#${anchor}` };
      }
      let decoded;
      try {
        decoded = decodeURI(p.split('?')[0]);
      } catch {
        return { href: raw, error: 'malformed URL' };
      }
      target = decoded.startsWith('/') ? decoded.slice(1) : path.posix.join(path.posix.dirname(from), decoded);
      if (target.startsWith('..')) return { href: raw, error: 'points outside the repository' };
      // GitHub wiki links name a page without ".md".
      if (from.startsWith('docs/wiki/') && !path.posix.extname(target) && kindOf(target) === null && kindOf(target + '.md') === 'file') {
        target += '.md';
      }
    }
    target = path.posix.normalize(target).replace(/\/$/, '');
    if (target === '.') target = '';

    const kind = target === '' ? 'dir' : kindOf(target);
    if (kind === null) return { href: raw, error: `"${target}" does not exist in the repository` };

    const page = kind === 'file' ? pageFor(target) : undefined;
    if (page) {
      if (anchor && !page.anchors.has(anchor)) return { href: raw, error: `"${target}" has no heading "#${anchor}"` };
      return { href: page.url + (anchor ? `#${anchor}` : '') };
    }
    if (kind === 'file' && (opts.image || IMAGE_EXT.test(target)) && !viaGithub) {
      return { href: imageUrl(target) };
    }
    if (anchor && kind === 'file' && target.endsWith('.md') && anchor !== 'readme') {
      const anchors = anchorsOf(target);
      if (anchors && !anchors.has(anchor) && !/^L\d+/.test(anchor)) return { href: raw, error: `"${target}" has no heading "#${anchor}"` };
    }
    const prefix = kind === 'dir' ? treePrefix : blobPrefix;
    const url = target === '' ? repo : prefix + target.split('/').map(encodeURIComponent).join('/');
    return { href: url + (anchor ? `#${anchor}` : ''), external: true };
  }

  return { resolve };
}

function splitHash(s) {
  const i = s.indexOf('#');
  return i === -1 ? [s] : [s.slice(0, i), s.slice(i + 1)];
}
