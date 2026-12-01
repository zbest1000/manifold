// Reads docs/wiki/_Sidebar.md: a bold top link, then bold group titles, each followed by a bullet list of links.

import { stripEmoji } from './markdown.mjs';

/** @returns {{top: {label: string, target: string} | null, groups: {title: string, items: {label: string, target: string}[]}[]}} */
export function parseSidebar(text) {
  let top = null;
  const groups = [];
  let current = null;
  text.split('\n').forEach((line, n) => {
    const s = line.trim();
    if (!s) return;
    let m;
    if ((m = /^\*\*\[(.+?)\]\((.+?)\)\*\*$/.exec(s))) {
      if (top || groups.length) throw new Error(`_Sidebar.md line ${n + 1}: a bold link is only expected first`);
      top = { label: stripEmoji(m[1]), target: m[2] };
    } else if ((m = /^\*\*(.+?)\*\*$/.exec(s))) {
      current = { title: stripEmoji(m[1]), items: [] };
      groups.push(current);
    } else if ((m = /^[-*]\s+.*?\[(.+?)\]\((.+?)\)\s*$/.exec(s))) {
      if (!current) throw new Error(`_Sidebar.md line ${n + 1}: link before any group title`);
      current.items.push({ label: stripEmoji(m[1]), target: m[2] });
    } else {
      throw new Error(`_Sidebar.md line ${n + 1}: unexpected line "${s.slice(0, 60)}"`);
    }
  });
  if (!groups.length) throw new Error('_Sidebar.md: no groups found');
  return { top, groups };
}
