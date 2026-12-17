// ==UserScript==
// @name         AliExpress Wishlist+
// @namespace    tampermonkey-scripts/aliexpress-wishlist-plus
// @version      2.0.0
// @description  Better AliExpress wishlist: load everything, sort, filter, hide items already in your lists, bulk-select for moving, price-drop tracking.
// @match        *://*.aliexpress.com/p/wish-manage/*
// @match        *://*.aliexpress.us/p/wish-manage/*
// @match        *://*.aliexpress.ru/p/wish-manage/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addStyle
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  // ---------- storage ----------
  const KEY_LISTS = 'wlp_lists'; // { listName: { ids: [...], updated: ts } }
  const KEY_PREFS = 'wlp_prefs';
  const KEY_SEEN = 'wlp_seen'; // { id: { first: ts, price: number, low: number } }
  const getLists = () => GM_getValue(KEY_LISTS, {});
  const setLists = (v) => GM_setValue(KEY_LISTS, v);
  const prefs = Object.assign(
    { sort: 'original', hideSorted: false, hideUnavailable: false, onlyDropped: false,
      query: '', min: '', max: '', open: true, autoRemember: true, compact: false },
    GM_getValue(KEY_PREFS, {})
  );
  const savePrefs = () => GM_setValue(KEY_PREFS, prefs);

  // ---------- selectors (AliExpress uses CSS-module names: "block--name--hash") ----------
  const S = {
    operator: '[data-id^="operator_"]',
    card: '[class*="editItemWrap--editItemWrap"]',
    editHidden: 'editItemWrap--editItemWrapHidden',
    checkbox: 'input.comet-v2-checkbox-input',
    title: '[class*="sideTitleText"]',
    price: '[class*="formatPriceInfo"]',
    cross: '[class*="crossPrice"]',
    cut: '[class*="priceCut"]',
    picture: '[class*="pictureUrl"]',
    cart: '[class*="shoppingCartPC"]',
    bottom: '[class*="productCardV2--bottom"]',
    side: '[class*="productCardSide"]',
    tabActive: '[class*="tabItemActive"]',
    headerIcon: '[class*="customHeader--icon"]',
  };

  // ---------- helpers ----------
  const PRICE_RE = /(?:US\s?\$|[$€£¥₽]|EUR|CHF|zł|R\$)\s?\d[\d.,']*|\d[\d.,']*\s?(?:[$€£¥₽]|EUR|CHF|zł)/;
  function parsePrice(text) {
    const m = text && text.replace(/\s+/g, '').match(PRICE_RE);
    if (!m) return NaN;
    let n = m[0].replace(/[^\d.,]/g, '');
    const lastDot = n.lastIndexOf('.'), lastComma = n.lastIndexOf(',');
    if (lastComma > lastDot) n = n.replace(/\./g, '').replace(',', '.');
    else n = n.replace(/,/g, '');
    return parseFloat(n);
  }
  const currencyOf = (t) => ((t || '').match(/US\s?\$|[$€£¥₽]|EUR|CHF|zł|R\$/) || [''])[0];
  const fmt = (n, cur) => (isNaN(n) ? '–' : `${cur} ${n.toFixed(2)}`.trim());
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  // ---------- scraping ----------
  let seq = 0;
  function scanCards() {
    const byId = new Map();
    document.querySelectorAll(S.operator).forEach((op) => {
      const id = op.dataset.id.replace('operator_', '');
      if (!/^\d+$/.test(id) || byId.has(id)) return;
      const el = op.closest(S.card) || op.parentElement;
      if (el) byId.set(id, { id, el });
    });
    for (const c of byId.values()) {
      const el = c.el;
      if (el.dataset.wlpIdx === undefined) el.dataset.wlpIdx = String(seq++);
      c.origIdx = +el.dataset.wlpIdx;
      c.title = (el.querySelector(S.title)?.textContent || '').trim();
      const pEl = el.querySelector(S.price);
      c.priceText = pEl ? pEl.textContent : '';
      c.price = parsePrice(c.priceText);
      c.currency = currencyOf(c.priceText);
      c.cross = parsePrice(el.querySelector(S.cross)?.textContent || '');
      c.discount = !isNaN(c.cross) && c.cross > c.price ? (1 - c.price / c.cross) * 100 : 0;
      const cutText = el.querySelector(S.cut)?.textContent || '';
      c.drop = cutText ? parsePrice(cutText) || 0 : 0; // "CHF 1.14 off since on Wishlist"
      const m = el.querySelector(S.picture)?.style.backgroundImage.match(/url\("?(.*?)"?\)/);
      c.img = m ? m[1] : '';
      c.url = `https://www.aliexpress.com/item/${c.id}.html`;
      c.hasCart = !!el.querySelector(S.cart);
      c.unavailable = !pEl || /unavailable|sold out|no longer|nicht verfügbar|ausverkauft|indisponible/i.test(el.textContent);
      c.checkbox = el.querySelector(S.checkbox);
    }
    return [...byId.values()];
  }

  /** Remember first-seen date + lowest price we have observed (AliExpress only shows the drop). */
  function trackPrices(cards) {
    const seen = GM_getValue(KEY_SEEN, {});
    let changed = false;
    const now = Date.now();
    for (const c of cards) {
      if (isNaN(c.price)) continue;
      const s = seen[c.id];
      if (!s) { seen[c.id] = { first: now, price: c.price, low: c.price }; changed = true; continue; }
      if (s.price !== c.price) { s.price = c.price; changed = true; }
      if (c.price < s.low) { s.low = c.price; changed = true; }
      c.low = s.low; c.first = s.first;
    }
    if (changed) GM_setValue(KEY_SEEN, seen);
  }

  function currentListName() {
    const t = document.querySelector(S.tabActive);
    let name = t ? t.textContent : '';
    // fall back to a generic "active/selected" element (list detail pages)
    if (!name || !/all/i.test(name)) {
      for (const e of document.querySelectorAll('[aria-selected="true"], [class*="Active"], [class*="selected" i]')) {
        if (e.closest('#wlp-panel') || e.querySelector(S.operator)) continue;
        const txt = e.textContent.trim();
        if (txt && txt.length < 60) { name = txt; break; }
      }
    }
    return name.replace(/\s*\(\s*\d+\s*\)\s*$/, '').trim();
  }
  const isAllList = (name) => /^(all|alle|tous|todos|tutti|все)\b/i.test(name || '');
  const isEditMode = () => {
    const c = document.querySelector(S.card);
    return !!c && !c.className.includes(S.editHidden);
  };

  // ---------- auto-scroll ----------
  let loading = false;
  async function loadAll() {
    if (loading) { loading = false; return; }
    loading = true;
    updateLoadBtn();
    let last = -1, stable = 0;
    const y = window.scrollY;
    while (loading && stable < 5) {
      const scroller = document.querySelector('.infinite-scroll-component');
      window.scrollTo(0, document.documentElement.scrollHeight);
      if (scroller) scroller.scrollTop = scroller.scrollHeight;
      // nudge: infinite-scroll listens to scroll events
      window.dispatchEvent(new Event('scroll'));
      await sleep(1000);
      const n = document.querySelectorAll(S.operator).length;
      setStatus(`Loading… ${n} items`);
      if (n === last) stable++; else { stable = 0; last = n; }
    }
    const finished = loading; // false if user pressed stop
    loading = false;
    window.scrollTo(0, y);
    updateLoadBtn();
    fullyLoaded = finished;
    setStatus(finished ? `All ${last} items loaded` : `Stopped at ${last} items`);
    apply();
    if (finished && prefs.autoRemember) {
      const name = currentListName();
      if (name && !isAllList(name)) rememberList(name, scanCards(), true);
    }
  }
  let fullyLoaded = false;

  // ---------- core: filter / sort / decorate ----------
  let applying = false;
  function apply() {
    applying = true;
    try {
      const cards = scanCards();
      trackPrices(cards);
      const lists = getLists();
      const current = currentListName();
      const membership = new Map();
      for (const [name, v] of Object.entries(lists)) {
        if (isAllList(name)) continue;
        v.ids.forEach((id) => membership.set(id, [...(membership.get(id) || []), name]));
      }

      const q = prefs.query.toLowerCase().trim();
      const terms = q.split(/\s+/).filter(Boolean);
      const min = parseFloat(prefs.min), max = parseFloat(prefs.max);
      const visible = [];
      for (const c of cards) {
        c.lists = (membership.get(c.id) || []).filter((n) => n !== current);
        let ok = true;
        // all terms must match; "-word" excludes
        for (const t of terms) {
          const neg = t.startsWith('-') && t.length > 1;
          const hit = c.title.toLowerCase().includes(neg ? t.slice(1) : t);
          if (neg ? hit : !hit) ok = false;
        }
        if (!isNaN(min) && !(c.price >= min)) ok = false;
        if (!isNaN(max) && !(c.price <= max)) ok = false;
        if (prefs.hideSorted && c.lists.length) ok = false;
        if (prefs.hideUnavailable && c.unavailable) ok = false;
        if (prefs.onlyDropped && !(c.drop > 0 || c.discount > 0)) ok = false;
        c.visible = ok;
        c.el.classList.toggle('wlp-hidden', !ok);
        if (ok) visible.push(c);
        decorate(c);
      }

      const byPrice = (a, b) => (isNaN(a.price) ? 1e12 : a.price) - (isNaN(b.price) ? 1e12 : b.price);
      const sorted = [...cards];
      switch (prefs.sort) {
        case 'price-asc': sorted.sort(byPrice); break;
        case 'price-desc': sorted.sort((a, b) => -byPrice(a, b)); break;
        case 'discount': sorted.sort((a, b) => b.discount - a.discount); break;
        case 'drop': sorted.sort((a, b) => b.drop - a.drop); break;
        case 'title': sorted.sort((a, b) => a.title.localeCompare(b.title)); break;
        case 'lists': sorted.sort((a, b) => a.lists.length - b.lists.length || a.origIdx - b.origIdx); break;
        case 'original-rev': sorted.sort((a, b) => b.origIdx - a.origIdx); break;
        default: sorted.sort((a, b) => a.origIdx - b.origIdx);
      }
      sorted.forEach((c, i) => { if (c.el.style.order !== String(i)) c.el.style.order = String(i); });

      const total = visible.reduce((s, c) => s + (isNaN(c.price) ? 0 : c.price), 0);
      const cur = visible[0]?.currency || cards[0]?.currency || '';
      const unsorted = cards.filter((c) => !c.lists.length).length;
      setInfo(
        `<b>${visible.length}</b> / ${cards.length} shown · total ${esc(fmt(total, cur))}<br>` +
        `List: <b>${esc(current || '?')}</b>${isAllList(current) ? ` · ${unsorted} not in any remembered list` : ''}` +
        (fullyLoaded ? '' : '<br><span style="color:#c60">Not fully loaded – click “Load all”.</span>')
      );
      renderLists();
      lastCards = cards;
    } finally {
      // let our own mutations flush before observing again
      setTimeout(() => (applying = false), 0);
    }
  }
  let lastCards = [];

  /** Per-card extras: list badge, "open" link, cart fallback, price info. Only ever appended once. */
  function decorate(c) {
    let box = c.el.querySelector(':scope > .wlp-tools');
    if (!box) {
      box = document.createElement('div');
      box.className = 'wlp-tools';
      c.el.appendChild(box);
    }
    const parts = [];
    if (c.lists.length) parts.push(`<span class="wlp-chip" title="In your lists">📁 ${esc(c.lists.join(', '))}</span>`);
    if (c.discount >= 1) parts.push(`<span class="wlp-chip wlp-red">-${Math.round(c.discount)}%</span>`);
    if (c.low !== undefined && c.low < c.price) parts.push(`<span class="wlp-chip" title="Lowest price seen by Wishlist+">low ${esc(fmt(c.low, c.currency))}</span>`);
    parts.push(`<a class="wlp-chip wlp-link" href="${c.url}" target="_blank" rel="noopener" title="Open product in new tab">↗ open</a>`);
    if (!c.hasCart) parts.push(`<a class="wlp-chip wlp-link" href="${c.url}" target="_blank" rel="noopener" title="AliExpress shows no cart button for this item (bundle deal / unavailable). Open the product to buy.">🛒 buy</a>`);
    const html = parts.join('');
    if (box.dataset.html !== html) { box.innerHTML = html; box.dataset.html = html; }
  }

  // ---------- bulk selection (drives AliExpress' own Edit mode) ----------
  async function ensureEditMode() {
    if (isEditMode()) return true;
    const btn = [...document.querySelectorAll(S.headerIcon)].find((e) => /edit|bearbeiten|modifier|editar/i.test(e.textContent));
    if (!btn) { alert('Could not find AliExpress’ “Edit” button.'); return false; }
    btn.click();
    for (let i = 0; i < 20 && !isEditMode(); i++) await sleep(150);
    return isEditMode();
  }

  /** mode: 'visible' | 'none' | 'invert' */
  async function bulkSelect(mode) {
    if (!(await ensureEditMode())) return;
    await sleep(200);
    const cards = scanCards();
    let n = 0;
    for (const c of cards) {
      if (!c.checkbox) continue;
      const hidden = c.el.classList.contains('wlp-hidden');
      let want;
      if (mode === 'none') want = false;
      else if (mode === 'invert') want = hidden ? false : !c.checkbox.checked;
      else want = !hidden;
      // never leave hidden items selected – this is what made bulk moves grab the wrong items
      if (hidden) want = false;
      if (c.checkbox.checked !== want) {
        c.checkbox.click(); // real click so React's state updates
        await sleep(25);
      }
      if (want) n++;
    }
    setStatus(mode === 'none' ? 'Selection cleared' : `${n} items selected – now use AliExpress’ Move/Delete buttons`);
  }

  function rememberList(name, cards, silent) {
    name = name.trim();
    const lists = getLists();
    lists[name] = { ids: cards.map((c) => c.id), updated: Date.now() };
    setLists(lists);
    setStatus(`Remembered “${name}” (${cards.length} items)${silent ? ' automatically' : ''}`);
    apply();
  }

  // ---------- UI ----------
  GM_addStyle(`
    .wlp-hidden{display:none!important}
    #wlp-toggle{position:fixed;right:16px;bottom:16px;z-index:2147483646;background:#e62e04;color:#fff;border:0;border-radius:22px;padding:10px 16px;font:600 14px system-ui;cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.25)}
    #wlp-panel{position:fixed;right:16px;bottom:66px;z-index:2147483646;width:310px;max-height:78vh;overflow:auto;background:#fff;color:#222;border-radius:12px;box-shadow:0 8px 30px rgba(0,0,0,.25);font:13px/1.4 system-ui;padding:12px}
    #wlp-panel h3{margin:0 0 8px;font-size:15px;display:flex;justify-content:space-between}
    #wlp-panel h4{margin:12px 0 6px;font-size:13px;border-top:1px solid #eee;padding-top:10px}
    #wlp-panel label{display:block;margin:6px 0}
    #wlp-panel input[type=text],#wlp-panel input[type=number],#wlp-panel select{width:100%;box-sizing:border-box;padding:5px 7px;border:1px solid #ccc;border-radius:6px;font:inherit;background:#fff;color:#222}
    #wlp-panel .row{display:flex;gap:6px;flex-wrap:wrap}
    #wlp-panel .row>*{flex:1}
    #wlp-panel button{padding:6px 9px;border:1px solid #ccc;background:#f6f6f6;color:#222;border-radius:6px;cursor:pointer;font:inherit}
    #wlp-panel button:hover{background:#eee}
    #wlp-panel button.primary{background:#e62e04;color:#fff;border-color:#e62e04}
    #wlp-panel .info{color:#555;font-size:12px;margin-top:6px}
    #wlp-panel .hint{color:#888;font-size:11px}
    #wlp-panel ul{list-style:none;padding:0;margin:0}
    #wlp-panel li{display:flex;justify-content:space-between;align-items:center;gap:6px;padding:3px 0;border-bottom:1px solid #eee}
    #wlp-panel li button{padding:1px 6px}
    .wlp-tools{display:flex;flex-wrap:wrap;gap:4px;padding:4px 8px 6px;position:relative;z-index:3}
    .wlp-chip{font:11px/1.6 system-ui;padding:0 6px;border-radius:4px;background:#f0f0f0;color:#333;white-space:nowrap;max-width:100%;overflow:hidden;text-overflow:ellipsis}
    .wlp-red{background:#fde8ea;color:#d0021b}
    a.wlp-link{text-decoration:none;color:#0a58ca;background:#e8f0fe}
    a.wlp-link:hover{background:#d2e3fc}
    body.wlp-compact [class*="productCardV2--productCardImg"]{max-height:120px;overflow:hidden}
    body.wlp-compact [class*="discount--discount"],body.wlp-compact [class*="service--service"]{display:none}
  `);

  const toggle = document.createElement('button');
  toggle.id = 'wlp-toggle';
  toggle.textContent = '♥ Wishlist+';
  const panel = document.createElement('div');
  panel.id = 'wlp-panel';
  panel.innerHTML = `
    <h3><span>Wishlist+</span><span class="hint">v2</span></h3>
    <div class="row"><button class="primary" id="wlp-load">⬇ Load all items</button></div>
    <div class="info" id="wlp-status"></div>

    <label>Sort
      <select id="wlp-sort">
        <option value="original">Wishlist order (newest first)</option>
        <option value="original-rev">Oldest first</option>
        <option value="price-asc">Price ↑</option>
        <option value="price-desc">Price ↓</option>
        <option value="discount">Biggest discount %</option>
        <option value="drop">Biggest drop since added</option>
        <option value="lists">Unsorted first</option>
        <option value="title">Title A–Z</option>
      </select></label>
    <label>Search <input type="text" id="wlp-q" placeholder="words… use -word to exclude"></label>
    <div class="row">
      <label>Min <input type="number" id="wlp-min" step="0.01"></label>
      <label>Max <input type="number" id="wlp-max" step="0.01"></label>
    </div>
    <label><input type="checkbox" id="wlp-hide"> Hide items already in my lists</label>
    <label><input type="checkbox" id="wlp-drop"> Only discounted / price dropped</label>
    <label><input type="checkbox" id="wlp-unav"> Hide unavailable</label>
    <label><input type="checkbox" id="wlp-compact"> Compact cards</label>
    <div class="row"><button id="wlp-reset">Reset filters</button></div>
    <div class="info" id="wlp-info"></div>

    <h4>Bulk move / delete</h4>
    <div class="hint">Selects in AliExpress’ own Edit mode, only the items you can currently see. Then use AliExpress’ Move or Delete button.</div>
    <div class="row" style="margin-top:6px">
      <button id="wlp-sel">☑ Select visible</button>
      <button id="wlp-inv">Invert</button>
      <button id="wlp-none">Clear</button>
    </div>

    <h4>Remembered lists</h4>
    <div class="hint">Open a list, click “Load all” and it is remembered automatically (or click below). Used for “Hide items already in my lists”.</div>
    <label><input type="checkbox" id="wlp-auto"> Remember lists automatically after loading</label>
    <div class="row" style="margin:6px 0"><button id="wlp-snap">📌 Remember this list</button></div>
    <ul id="wlp-lists"></ul>

    <h4>Export</h4>
    <div class="row"><button id="wlp-csv">CSV (visible)</button><button id="wlp-copy">Copy links</button></div>
    <div class="row" style="margin-top:6px"><button id="wlp-backup">Backup settings</button><button id="wlp-restore">Restore</button></div>
  `;
  document.body.append(toggle, panel);
  panel.style.display = prefs.open ? '' : 'none';
  toggle.onclick = () => { prefs.open = panel.style.display === 'none'; panel.style.display = prefs.open ? '' : 'none'; savePrefs(); };

  const $ = (s) => panel.querySelector(s);
  const setInfo = (h) => ($('#wlp-info').innerHTML = h);
  const setStatus = (t) => ($('#wlp-status').textContent = t);
  const updateLoadBtn = () => ($('#wlp-load').textContent = loading ? '⏹ Stop loading' : '⬇ Load all items');

  const fields = [
    ['#wlp-sort', 'sort', 'value', 'change'], ['#wlp-q', 'query', 'value', 'input'],
    ['#wlp-min', 'min', 'value', 'input'], ['#wlp-max', 'max', 'value', 'input'],
    ['#wlp-hide', 'hideSorted', 'checked', 'change'], ['#wlp-unav', 'hideUnavailable', 'checked', 'change'],
    ['#wlp-drop', 'onlyDropped', 'checked', 'change'], ['#wlp-auto', 'autoRemember', 'checked', 'change'],
    ['#wlp-compact', 'compact', 'checked', 'change'],
  ];
  const syncFields = () => fields.forEach(([sel, key, prop]) => ($(sel)[prop] = prefs[key]));
  syncFields();
  document.body.classList.toggle('wlp-compact', prefs.compact);
  let debounce;
  fields.forEach(([sel, key, prop, ev]) =>
    $(sel).addEventListener(ev, (e) => {
      prefs[key] = e.target[prop];
      savePrefs();
      document.body.classList.toggle('wlp-compact', prefs.compact);
      clearTimeout(debounce);
      debounce = setTimeout(apply, ev === 'input' ? 150 : 0);
    })
  );

  $('#wlp-reset').onclick = () => {
    Object.assign(prefs, { query: '', min: '', max: '', hideSorted: false, hideUnavailable: false, onlyDropped: false, sort: 'original' });
    savePrefs(); syncFields(); apply();
  };
  $('#wlp-load').onclick = loadAll;
  $('#wlp-sel').onclick = () => bulkSelect('visible');
  $('#wlp-inv').onclick = () => bulkSelect('invert');
  $('#wlp-none').onclick = () => bulkSelect('none');

  $('#wlp-snap').onclick = () => {
    const cards = scanCards();
    if (!fullyLoaded && !confirm('This list may not be fully loaded yet. Remember it anyway?')) return;
    const name = prompt(`Remember ${cards.length} items as list:`, currentListName());
    if (!name) return;
    if (isAllList(name) && !confirm('This looks like the “All items” list – remembering it would hide everything. Continue?')) return;
    rememberList(name, cards);
  };

  function renderLists() {
    const ul = $('#wlp-lists');
    const lists = getLists();
    const names = Object.keys(lists).sort();
    const sig = JSON.stringify(names.map((n) => [n, lists[n].ids.length, lists[n].updated]));
    if (ul.dataset.sig === sig) return;
    ul.dataset.sig = sig;
    ul.innerHTML = names.length ? '' : '<li class="hint">none yet</li>';
    for (const n of names) {
      const li = document.createElement('li');
      li.innerHTML = `<span><b></b> · ${lists[n].ids.length} · <span class="hint">${new Date(lists[n].updated).toLocaleDateString()}</span></span>
        <span><button data-a="rename" title="Rename">✎</button> <button data-a="del" title="Forget">✕</button></span>`;
      li.querySelector('b').textContent = n;
      li.querySelector('[data-a=del]').onclick = () => {
        if (!confirm(`Forget “${n}”? (Only removes it from Wishlist+, not from AliExpress.)`)) return;
        const l = getLists(); delete l[n]; setLists(l); apply();
      };
      li.querySelector('[data-a=rename]').onclick = () => {
        const nn = prompt('New name', n);
        if (!nn || nn === n) return;
        const l = getLists(); l[nn.trim()] = l[n]; delete l[n]; setLists(l); apply();
      };
      ul.appendChild(li);
    }
  }

  const visibleCards = () => lastCards.filter((c) => c.visible).sort((a, b) => +a.el.style.order - +b.el.style.order);
  function download(name, text, type) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type }));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }
  $('#wlp-csv').onclick = () => {
    const q = (s) => `"${String(s ?? '').replace(/"/g, '""')}"`;
    const rows = [['id', 'title', 'price', 'currency', 'original', 'discount_%', 'drop_since_added', 'lists', 'url', 'image']]
      .concat(visibleCards().map((c) => [c.id, c.title, isNaN(c.price) ? '' : c.price, c.currency,
        isNaN(c.cross) ? '' : c.cross, c.discount.toFixed(0), c.drop || '', c.lists.join('; '), c.url, c.img]));
    download(`aliexpress-wishlist-${(currentListName() || 'list').replace(/\W+/g, '_')}.csv`,
      '﻿' + rows.map((r) => r.map(q).join(',')).join('\n'), 'text/csv');
  };
  $('#wlp-copy').onclick = async () => {
    await navigator.clipboard.writeText(visibleCards().map((c) => c.url).join('\n'));
    setStatus(`${visibleCards().length} links copied`);
  };
  $('#wlp-backup').onclick = () =>
    download('wishlist-plus-backup.json', JSON.stringify({ lists: getLists(), seen: GM_getValue(KEY_SEEN, {}), prefs }, null, 1), 'application/json');
  $('#wlp-restore').onclick = () => {
    const inp = document.createElement('input');
    inp.type = 'file'; inp.accept = '.json';
    inp.onchange = async () => {
      try {
        const data = JSON.parse(await inp.files[0].text());
        if (data.lists) setLists(data.lists);
        if (data.seen) GM_setValue(KEY_SEEN, data.seen);
        setStatus('Backup restored');
        apply();
      } catch (e) { alert('Invalid backup file'); }
    };
    inp.click();
  };

  // ---------- react to page changes (more items loaded, tab switched, items moved) ----------
  let t, lastName = '';
  new MutationObserver((muts) => {
    if (applying) return;
    const relevant = muts.some((m) => {
      if (panel.contains(m.target) || m.target.closest?.('.wlp-tools')) return false;
      if (m.type === 'attributes') return m.attributeName === 'class' && m.target.matches?.(S.tabActive);
      return [...m.addedNodes, ...m.removedNodes].some((n) => n.nodeType === 1 && !n.classList.contains('wlp-tools'));
    });
    if (!relevant) return;
    clearTimeout(t);
    t = setTimeout(() => {
      const name = currentListName();
      if (name !== lastName) { lastName = name; fullyLoaded = false; }
      apply();
    }, 400);
  }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });

  lastName = currentListName();
  apply();
})();
