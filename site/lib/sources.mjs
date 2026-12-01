// Reads facts out of the repository: marked README sections, the MCP tool count, the newest release notes.
// Everything here throws on a missing or malformed input so the build fails instead of publishing stale text.

/**
 * Returns the Markdown between `<!-- site:NAME:start -->` and `<!-- site:NAME:end -->` in `text`.
 * Throws when either marker is missing, repeated or out of order, or when the section is empty.
 */
export function extractSection(text, name, file = 'README.md') {
  const start = `<!-- site:${name}:start -->`;
  const end = `<!-- site:${name}:end -->`;
  const count = (needle) => text.split(needle).length - 1;
  const starts = count(start);
  const ends = count(end);
  if (starts === 0) throw new Error(`${file}: marker "${start}" is missing`);
  if (ends === 0) throw new Error(`${file}: marker "${end}" is missing`);
  if (starts > 1 || ends > 1) throw new Error(`${file}: marker "site:${name}" appears more than once`);
  const i = text.indexOf(start);
  const j = text.indexOf(end);
  if (j < i) throw new Error(`${file}: "${end}" comes before "${start}"`);
  const inner = text.slice(i + start.length, j).trim();
  if (!inner) throw new Error(`${file}: section "site:${name}" is empty`);
  return inner;
}

/** Every `site:NAME` marker name in `text` (start markers only). */
export function markerNames(text) {
  return [...text.matchAll(/<!-- site:([a-z0-9-]+):start -->/g)].map((m) => m[1]);
}

/** Splits a Markdown bullet list into items (continuation lines joined). Throws when there is no list. */
export function listItems(markdown, label) {
  const items = [];
  for (const line of markdown.split('\n')) {
    if (/^[-*] /.test(line)) items.push(line.slice(2).trim());
    else if (/^\s+\S/.test(line) && items.length) items[items.length - 1] += ' ' + line.trim();
    else if (line.trim()) throw new Error(`${label}: expected only a bullet list, found "${line.trim().slice(0, 60)}"`);
  }
  if (!items.length) throw new Error(`${label}: the bullet list is empty`);
  return items;
}

/** Names of the tools `mcp/index.js` registers (`server.tool('name', ...)` or `server.registerTool('name', ...)`). */
export function mcpToolNames(source) {
  const names = [...source.matchAll(/server\.(?:tool|registerTool)\(\s*['"`]([A-Za-z0-9_.-]+)['"`]/g)].map((m) => m[1]);
  if (!names.length) throw new Error('mcp/index.js: found no server.tool(...) registrations');
  const dupes = names.filter((n, i) => names.indexOf(n) !== i);
  if (dupes.length) throw new Error(`mcp/index.js: tool names registered twice: ${[...new Set(dupes)].join(', ')}`);
  return names;
}

/** Compares two "1.2.3" strings (pre-release suffixes sort before the release). */
export function compareVersions(a, b) {
  const parse = (v) => {
    const [core, pre = ''] = v.replace(/^v/, '').split('-');
    return { nums: core.split('.').map((n) => Number(n) || 0), pre };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) if ((x.nums[i] ?? 0) !== (y.nums[i] ?? 0)) return (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  return x.pre < y.pre ? -1 : 1;
}

/** The newest `vX.Y.Z.md` in a list of file names, or null. */
export function newestRelease(fileNames) {
  const versions = fileNames.filter((f) => /^v\d+\.\d+\.\d+(?:-[\w.]+)?\.md$/.test(f)).map((f) => f.slice(0, -3));
  versions.sort(compareVersions);
  return versions.length ? versions[versions.length - 1] : null;
}

/**
 * The body of the `## heading` section (up to the next heading of the same or a higher level) in Markdown text.
 * Fenced code is skipped when looking for headings. Returns null when the heading is not there.
 */
export function markdownSection(text, matcher, level = 2) {
  const lines = text.split('\n');
  let inFence = false;
  let startLine = -1;
  let endLine = lines.length;
  let heading = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^(```|~~~)/.test(line)) inFence = !inFence;
    if (inFence) continue;
    const m = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (!m) continue;
    const lvl = m[1].length;
    if (startLine === -1) {
      if (lvl === level && (typeof matcher === 'string' ? m[2] === matcher : matcher.test(m[2]))) {
        startLine = i + 1;
        heading = m[2];
      }
    } else if (lvl <= level) {
      endLine = i;
      break;
    }
  }
  if (startLine === -1) return null;
  return { heading, body: lines.slice(startLine, endLine).join('\n').trim() };
}
