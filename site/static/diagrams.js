// Draws the Mermaid diagrams of a page with the copy of Mermaid served from this site (no CDN), in the
// current theme, and draws them again when the theme changes. The source stays available under each one.
//
// Each diagram is shrunk to the width of its column, but never below MIN_SCALE (so labels stay at least
// about 11 px). A diagram that is still wider scrolls sideways inside its frame, with faded edges and a
// visible hint. Every diagram has an Enlarge button that opens it in a full-window dialog at actual size,
// where it scrolls (or drags) in both directions.

const MIN_SCALE = 0.7;

let mermaid = null;
let counter = 0;
let pending = Promise.resolve();
const sources = new WeakMap();
const svgs = new WeakMap(); // figure -> { markup, id }
let dialog = null;
let opener = null;

function isDark() {
  const t = document.documentElement.getAttribute('data-theme');
  if (t === 'dark' || t === 'light') return t === 'dark';
  return !window.matchMedia('(prefers-color-scheme: light)').matches;
}

function configure() {
  const dark = isDark();
  const css = getComputedStyle(document.documentElement);
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    // The themes the site was designed around; Mermaid 13 gave 'default' and 'dark' a new look and smaller text.
    theme: dark ? 'classic-dark' : 'classic',
    fontFamily: getComputedStyle(document.body).fontFamily,
    themeVariables: dark
      ? { background: css.getPropertyValue('--panel').trim(), lineColor: '#a3a3a9', textColor: '#ececee', edgeLabelBackground: '#2a2a2d' }
      : { lineColor: '#55555c', textColor: '#17171a', edgeLabelBackground: '#f0f0f2' },
    flowchart: { useMaxWidth: true },
    sequence: { useMaxWidth: true },
  });
}

function sizeSvg(svg, width) {
  const vb = svg.viewBox.baseVal;
  svg.style.maxWidth = 'none';
  svg.setAttribute('width', String(Math.round(width)));
  svg.setAttribute('height', String(Math.round((width * vb.height) / vb.width)));
  svg.style.width = `${Math.round(width)}px`;
  svg.style.height = 'auto';
}

function updateEdges(frame) {
  const box = frame.querySelector('.diagram-svg');
  const max = box.scrollWidth - box.clientWidth;
  frame.classList.toggle('fade-left', max > 1 && box.scrollLeft > 1);
  frame.classList.toggle('fade-right', max > 1 && box.scrollLeft < max - 1);
}

function fit(fig) {
  const frame = fig.querySelector('.diagram-frame');
  const box = frame?.querySelector('.diagram-svg');
  const svg = box?.querySelector('svg');
  const vb = svg?.viewBox?.baseVal;
  if (!vb || !vb.width) return;
  const style = getComputedStyle(box);
  const avail = box.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  const scale = Math.max(Math.min(1, avail / vb.width), MIN_SCALE);
  sizeSvg(svg, vb.width * Math.min(1, scale));
  const scrolls = vb.width * scale > avail + 1;
  fig.classList.toggle('is-scrollable', scrolls);
  const hint = fig.querySelector('.diagram-hint');
  hint.hidden = !scrolls;
  if (scrolls) {
    box.setAttribute('tabindex', '0');
    box.setAttribute('aria-describedby', hint.id);
  } else {
    box.removeAttribute('tabindex');
    box.removeAttribute('aria-describedby');
  }
  updateEdges(frame);
}

function headingFor(fig) {
  // The nearest heading before the diagram in document order.
  let found = '';
  for (const h of document.querySelectorAll('main h1, main h2, main h3, main h4')) {
    if (h.compareDocumentPosition(fig) & Node.DOCUMENT_POSITION_FOLLOWING) found = h.textContent.trim();
    else break;
  }
  return found;
}

function buildFrame(fig, pre, n) {
  const bar = document.createElement('div');
  bar.className = 'diagram-bar';
  const hint = document.createElement('p');
  hint.className = 'diagram-hint';
  hint.id = `diagram-hint-${n}`;
  hint.hidden = true;
  hint.textContent = 'Wider than the page: scroll sideways to see the rest, or enlarge it.';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'diagram-enlarge';
  btn.innerHTML =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg>Enlarge<span class="visually-hidden"> diagram</span>';
  btn.addEventListener('click', () => openDialog(fig, btn));
  bar.append(hint, btn);

  const frame = document.createElement('div');
  frame.className = 'diagram-frame';
  const box = document.createElement('div');
  box.className = 'diagram-svg';
  box.setAttribute('role', 'group');
  const title = headingFor(fig);
  box.setAttribute('aria-label', `Diagram${title ? `: ${title}` : ''} (its source text follows)`);
  box.addEventListener('scroll', () => updateEdges(frame), { passive: true });
  frame.append(box);

  const details = document.createElement('details');
  details.className = 'diagram-source';
  const summary = document.createElement('summary');
  summary.textContent = 'Diagram source';
  details.append(summary, pre);
  fig.prepend(bar, frame);
  fig.append(details);
  fig.dataset.title = title;
  return box;
}

async function renderOne(fig) {
  let src = sources.get(fig);
  const pre = fig.querySelector('pre.diagram-src');
  if (src === undefined) {
    src = pre.textContent;
    sources.set(fig, src);
  }
  const id = `diagram-${++counter}`;
  try {
    const { svg } = await mermaid.render(id, src);
    const box = fig.querySelector('.diagram-svg') || buildFrame(fig, pre, counter);
    box.innerHTML = svg;
    svgs.set(fig, { markup: svg, id });
    fig.classList.add('is-rendered');
    fig.classList.remove('is-failed');
    fit(fig);
  } catch (err) {
    // Show the source as a code block with a short note rather than a broken picture.
    document.getElementById(id)?.remove();
    document.getElementById(`d${id}`)?.remove();
    fig.classList.add('is-failed');
    if (!fig.querySelector('.diagram-error')) {
      const p = document.createElement('p');
      p.className = 'diagram-error';
      p.textContent = 'This diagram could not be drawn; its source is shown instead.';
      fig.insertBefore(p, fig.firstChild);
    }
    console.warn('diagram failed', err);
  }
}

// ---- the Enlarge dialog ------------------------------------------------------------------------

function ensureDialog() {
  if (dialog) return dialog;
  dialog = document.createElement('dialog');
  dialog.className = 'diagram-dialog';
  dialog.setAttribute('aria-labelledby', 'diagram-dialog-title');
  dialog.innerHTML =
    '<div class="dd-bar">' +
    '<h2 id="diagram-dialog-title">Diagram</h2>' +
    '<div class="dd-actions">' +
    '<button type="button" class="icon-btn" data-zoom="fit" aria-pressed="false">Fit to window</button>' +
    '<button type="button" class="icon-btn" data-zoom="actual" aria-pressed="true">Actual size</button>' +
    '<button type="button" class="icon-btn" data-close>Close</button>' +
    '</div></div>' +
    '<div class="dd-view" tabindex="0" role="group" aria-label="Diagram at actual size; scroll or drag in any direction"></div>';
  document.body.append(dialog);
  const view = dialog.querySelector('.dd-view');
  dialog.querySelector('[data-close]').addEventListener('click', () => dialog.close());
  dialog.querySelectorAll('[data-zoom]').forEach((b) => b.addEventListener('click', () => zoom(b.dataset.zoom)));
  dialog.addEventListener('close', () => {
    view.innerHTML = '';
    document.documentElement.classList.remove('dialog-open');
    if (opener) opener.focus();
    opener = null;
  });
  dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });
  // Keep Tab inside the dialog (a modal dialog alone lets focus leave to the browser's own controls).
  dialog.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return;
    const items = [...dialog.querySelectorAll('button, [tabindex="0"]')];
    const first = items[0];
    const last = items[items.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  });
  // Drag to pan with a mouse; touch and trackpads scroll natively.
  let drag = null;
  view.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'mouse' || e.button !== 0) return;
    drag = { x: e.clientX, y: e.clientY, left: view.scrollLeft, top: view.scrollTop };
    view.classList.add('dragging');
    view.setPointerCapture(e.pointerId);
  });
  view.addEventListener('pointermove', (e) => {
    if (!drag) return;
    view.scrollLeft = drag.left - (e.clientX - drag.x);
    view.scrollTop = drag.top - (e.clientY - drag.y);
  });
  const end = () => { drag = null; view.classList.remove('dragging'); };
  view.addEventListener('pointerup', end);
  view.addEventListener('pointercancel', end);
  return dialog;
}

function zoom(mode) {
  const view = dialog.querySelector('.dd-view');
  const svg = view.querySelector('svg');
  if (!svg) return;
  const vb = svg.viewBox.baseVal;
  const style = getComputedStyle(view);
  const w = view.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  const h = view.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
  const scale = mode === 'fit' ? Math.min(w / vb.width, h / vb.height, 1) : 1;
  sizeSvg(svg, vb.width * scale);
  view.classList.toggle('is-fit', mode === 'fit');
  dialog.querySelectorAll('[data-zoom]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.zoom === mode)));
}

function openDialog(fig, btn) {
  const entry = svgs.get(fig);
  if (!entry) return;
  ensureDialog();
  opener = btn;
  const title = fig.dataset.title;
  dialog.querySelector('#diagram-dialog-title').textContent = title ? `Diagram: ${title}` : 'Diagram';
  // A copy with its own ids, so its styles and arrowheads do not clash with the one on the page.
  dialog.querySelector('.dd-view').innerHTML = entry.markup.split(entry.id).join(`${entry.id}-zoom`);
  document.documentElement.classList.add('dialog-open');
  dialog.showModal();
  zoom('actual');
  dialog.querySelector('.dd-view').focus();
}

// ---- rendering ----------------------------------------------------------------------------------

async function renderAll() {
  configure();
  for (const fig of document.querySelectorAll('[data-diagram]')) {
    await renderOne(fig);
  }
  document.documentElement.setAttribute('data-diagrams', 'done');
}

export async function start(base) {
  const mod = await import(`${base}assets/mermaid/mermaid.esm.min.mjs`);
  mermaid = mod.default;
  pending = pending.then(renderAll);
  await pending;
  document.addEventListener('site-theme', () => {
    document.documentElement.setAttribute('data-diagrams', 'pending');
    if (dialog?.open) dialog.close();
    pending = pending.then(renderAll);
  });
  let t = 0;
  window.addEventListener('resize', () => {
    clearTimeout(t);
    t = setTimeout(() => document.querySelectorAll('[data-diagram].is-rendered').forEach(fit), 120);
  });
}
