// Theme toggle, docs drawer, table of contents, search, and the lazy loader for diagrams. No dependencies.
(function () {
  'use strict';
  var root = document.documentElement;
  var BASE = root.getAttribute('data-base') || '/';
  var KEY = 'manifold-site-theme';
  var mqLight = window.matchMedia('(prefers-color-scheme: light)');

  // ---- theme ------------------------------------------------------------------------------
  function currentTheme() {
    var t = root.getAttribute('data-theme');
    if (t === 'light' || t === 'dark') return t;
    return mqLight.matches ? 'light' : 'dark';
  }
  var themeBtn = document.querySelector('.theme-btn');
  function labelTheme() {
    if (!themeBtn) return;
    var next = currentTheme() === 'dark' ? 'light' : 'dark';
    themeBtn.setAttribute('aria-label', 'Switch to ' + next + ' theme');
    themeBtn.setAttribute('title', 'Switch to ' + next + ' theme');
  }
  function announceTheme() {
    labelTheme();
    document.dispatchEvent(new CustomEvent('site-theme', { detail: currentTheme() }));
  }
  if (themeBtn) {
    labelTheme();
    themeBtn.addEventListener('click', function () {
      var next = currentTheme() === 'dark' ? 'light' : 'dark';
      root.setAttribute('data-theme', next);
      try { localStorage.setItem(KEY, next); } catch (e) { /* not stored; still applied */ }
      announceTheme();
    });
  }
  if (mqLight.addEventListener) mqLight.addEventListener('change', function () { if (!root.getAttribute('data-theme')) announceTheme(); });

  // ---- docs drawer (narrow screens) ---------------------------------------------------------
  var menuBtn = document.querySelector('.menu-btn');
  var sidebar = document.getElementById('sidebar');
  function setDrawer(open, restoreFocus) {
    document.body.classList.toggle('drawer-open', open);
    if (menuBtn) menuBtn.setAttribute('aria-expanded', String(open));
    if (open && sidebar) {
      var cur = sidebar.querySelector('[aria-current="page"]') || sidebar.querySelector('a, button');
      if (cur) cur.focus();
    } else if (restoreFocus && menuBtn) menuBtn.focus();
  }
  if (menuBtn && sidebar) {
    menuBtn.addEventListener('click', function () { setDrawer(!document.body.classList.contains('drawer-open'), false); });
    var closeBtn = sidebar.querySelector('.drawer-close');
    if (closeBtn) closeBtn.addEventListener('click', function () { setDrawer(false, true); });
    var scrim = document.querySelector('.scrim');
    if (scrim) scrim.addEventListener('click', function () { setDrawer(false, true); });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && document.body.classList.contains('drawer-open')) setDrawer(false, true);
    });
    window.matchMedia('(min-width: 901px)').addEventListener('change', function (m) { if (m.matches) setDrawer(false, false); });
  }

  // ---- table of contents ------------------------------------------------------------------------
  var toc = document.querySelector('.toc details');
  if (toc && window.matchMedia('(max-width: 1200px)').matches) toc.removeAttribute('open');
  var tocLinks = document.querySelectorAll('.toc a[href^="#"]');
  if (tocLinks.length && 'IntersectionObserver' in window) {
    var byId = {};
    tocLinks.forEach(function (a) { byId[decodeURIComponent(a.getAttribute('href').slice(1))] = a; });
    var visible = {};
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) { visible[en.target.id] = en.isIntersecting; });
      var first = null;
      document.querySelectorAll('.prose h2[id], .prose h3[id]').forEach(function (h) { if (!first && visible[h.id] && byId[h.id]) first = h.id; });
      if (!first) return;
      tocLinks.forEach(function (a) { a.classList.remove('active'); });
      byId[first].classList.add('active');
    }, { rootMargin: '-60px 0px -55% 0px' });
    document.querySelectorAll('.prose h2[id], .prose h3[id]').forEach(function (h) { io.observe(h); });
  }

  // ---- diagrams: load the renderer only when one comes near the viewport --------------------------
  var diagrams = document.querySelectorAll('[data-diagram]');
  if (diagrams.length) {
    var loaded = false;
    var load = function () {
      if (loaded) return;
      loaded = true;
      import(BASE + 'assets/diagrams.js').then(function (m) { return m.start(BASE); }).catch(function (err) {
        diagrams.forEach(function (d) { d.classList.add('is-failed'); });
        console.warn('diagrams could not be drawn', err);
      });
    };
    if ('IntersectionObserver' in window) {
      var dio = new IntersectionObserver(function (entries) {
        if (entries.some(function (e) { return e.isIntersecting; })) { dio.disconnect(); load(); }
      }, { rootMargin: '600px 0px' });
      diagrams.forEach(function (d) { dio.observe(d); });
    } else load();
  }

  // ---- search ---------------------------------------------------------------------------------
  var dialog = document.getElementById('search');
  var openers = document.querySelectorAll('[data-search-open]');
  if (!dialog) return;
  var input = dialog.querySelector('input');
  var list = dialog.querySelector('[role="listbox"]');
  var status = dialog.querySelector('.search-status');
  var index = null;
  var loading = null;
  var results = [];
  var active = -1;

  function loadIndex() {
    if (loading) return loading;
    loading = fetch(BASE + 'search-index.json').then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (data) {
      index = data.sections.map(function (s) {
        var page = data.pages[s.p];
        return { page: page.t, url: page.u + (s.a ? '#' + s.a : ''), h: s.h || page.t, x: s.x || '', lt: page.t.toLowerCase(), lh: (s.h || page.t).toLowerCase(), lx: (s.x || '').toLowerCase() };
      });
    });
    return loading;
  }

  function esc(s) { return s.replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function mark(text, terms) {
    var out = esc(text);
    terms.forEach(function (t) {
      if (t.length < 2) return;
      out = out.replace(new RegExp('(' + esc(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')', 'gi'), '<mark>$1</mark>');
    });
    return out;
  }
  function snippet(e, terms) {
    var i = -1;
    for (var k = 0; k < terms.length && i < 0; k++) i = e.lx.indexOf(terms[k]);
    if (i < 0) return e.x.slice(0, 140) + (e.x.length > 140 ? '…' : '');
    var from = Math.max(0, i - 50);
    var s = e.x.slice(from, from + 150);
    return (from > 0 ? '…' : '') + s + (from + 150 < e.x.length ? '…' : '');
  }
  function search(q) {
    var terms = q.toLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length || !index) return [];
    var phrase = q.toLowerCase().trim();
    var scored = [];
    for (var n = 0; n < index.length; n++) {
      var e = index[n];
      var score = 0;
      var ok = true;
      for (var k = 0; k < terms.length; k++) {
        var t = terms[k];
        var s = 0;
        if (e.lt.indexOf(t) >= 0) s += 6;
        if (e.lh.indexOf(t) >= 0) s += e.lh.indexOf(t) === 0 ? 10 : 7;
        if (e.lx.indexOf(t) >= 0) s += 1 + Math.min(3, e.lx.split(t).length - 2) * 0.5;
        if (!s) { ok = false; break; }
        score += s;
      }
      if (!ok) continue;
      if (terms.length > 1 && (e.lh.indexOf(phrase) >= 0 || e.lx.indexOf(phrase) >= 0)) score += 8;
      scored.push({ e: e, score: score });
    }
    scored.sort(function (a, b) { return b.score - a.score; });
    return scored.slice(0, 20).map(function (r) { return r.e; });
  }
  function setActive(i) {
    var items = list.children;
    if (active >= 0 && items[active]) items[active].setAttribute('aria-selected', 'false');
    active = i;
    if (i >= 0 && items[i]) {
      items[i].setAttribute('aria-selected', 'true');
      input.setAttribute('aria-activedescendant', items[i].id);
      items[i].scrollIntoView({ block: 'nearest' });
    } else input.removeAttribute('aria-activedescendant');
  }
  function renderResults() {
    var q = input.value.trim();
    results = search(q);
    var terms = q.toLowerCase().split(/\s+/).filter(Boolean);
    list.innerHTML = results.map(function (e, i) {
      var title = e.h === e.page ? mark(e.page, terms) : mark(e.h, terms) + ' <span class="r-page">· ' + esc(e.page) + '</span>';
      return '<li role="option" id="sr-' + i + '" aria-selected="false" data-url="' + esc(e.url) + '">' +
        '<a href="' + esc(e.url) + '" tabindex="-1"><span class="r-title">' + title + '</span><span class="r-text">' + mark(snippet(e, terms), terms) + '</span></a></li>';
    }).join('');
    input.setAttribute('aria-expanded', String(results.length > 0));
    active = -1;
    if (results.length) setActive(0);
    status.textContent = !q ? 'Type to search the documentation.' : results.length ? results.length + (results.length === 20 ? '+' : '') + ' results' : 'No results for “' + q + '”.';
  }
  function go(i) {
    var r = results[i];
    if (!r) return;
    dialog.close();
    window.location.href = r.url;
  }
  function openSearch() {
    if (dialog.open) { input.focus(); return; }
    dialog.showModal();
    input.focus();
    input.select();
    status.textContent = 'Loading the index…';
    loadIndex().then(renderResults, function () { status.textContent = 'The search index could not be loaded.'; });
  }
  openers.forEach(function (b) { b.addEventListener('click', openSearch); });
  input.addEventListener('input', function () { if (index) renderResults(); });
  input.addEventListener('keydown', function (e) {
    if (e.key === 'ArrowDown') { e.preventDefault(); if (results.length) setActive((active + 1) % results.length); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); if (results.length) setActive((active - 1 + results.length) % results.length); }
    else if (e.key === 'Enter') { e.preventDefault(); go(active < 0 ? 0 : active); }
    else if (e.key === 'Escape') { e.preventDefault(); dialog.close(); }
  });
  list.addEventListener('click', function (e) {
    var li = e.target.closest('li[role="option"]');
    if (!li) return;
    e.preventDefault();
    go(Array.prototype.indexOf.call(list.children, li));
  });
  var closer = dialog.querySelector('[data-search-close]');
  if (closer) closer.addEventListener('click', function () { dialog.close(); });
  dialog.addEventListener('click', function (e) { if (e.target === dialog) dialog.close(); });
  document.addEventListener('keydown', function (e) {
    var tag = (e.target && e.target.tagName) || '';
    var typing = /^(INPUT|TEXTAREA|SELECT)$/.test(tag) || (e.target && e.target.isContentEditable);
    if ((e.key === '/' && !typing && !e.metaKey && !e.ctrlKey && !e.altKey) || ((e.key === 'k' || e.key === 'K') && (e.metaKey || e.ctrlKey))) {
      e.preventDefault();
      openSearch();
    }
  });
})();
