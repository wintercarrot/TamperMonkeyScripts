// ==UserScript==
// @name         YouTube Watch Later Grouper (Ollama)
// @namespace    tampermonkey-scripts/youtube-watch-later-grouper
// @version      1.0.1
// @description  Group your Watch Later videos by topic (via local Ollama), channel, or age.
// @match        https://www.youtube.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addStyle
// @connect      localhost
// @connect      127.0.0.1
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  const OLLAMA = GM_getValue('ollamaUrl', 'http://localhost:11434');
  const BATCH = 40; // videos per LLM request

  // ---------- Ollama ----------
  function gmJSON(method, url, body, timeout = 300000) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method, url, timeout,
        headers: { 'Content-Type': 'application/json' },
        data: body ? JSON.stringify(body) : undefined,
        onload: r => {
          if (r.status >= 200 && r.status < 300) {
            try { resolve(JSON.parse(r.responseText)); } catch (e) { reject(e); }
          } else if (r.status === 403) {
            reject(new Error('Ollama refused (403). Start it with OLLAMA_ORIGINS="*"'));
          } else reject(new Error(`HTTP ${r.status}: ${r.responseText.slice(0, 200)}`));
        },
        onerror: () => reject(new Error('Cannot reach Ollama at ' + OLLAMA)),
        ontimeout: () => reject(new Error('Ollama request timed out')),
      });
    });
  }

  async function listModels() {
    const res = await gmJSON('GET', OLLAMA + '/api/tags', null, 10000);
    return (res.models || []).filter(m => !/embed|bert|minilm|nomic|bge|clip|llava|vision/i.test(m.name));
  }

  // Heuristic: prefer strong instruction-following families, then param count, capped to avoid huge slow models.
  const FAMILY_RANK = [
    [/qwen3/i, 100], [/qwen2\.5/i, 90], [/gemma3/i, 88], [/llama3\.3|llama3\.[12]/i, 85],
    [/mistral-(small|nemo)/i, 82], [/phi4/i, 80], [/gpt-oss/i, 80], [/deepseek/i, 70],
    [/llama3/i, 70], [/mistral/i, 65], [/gemma/i, 60], [/phi/i, 55], [/llama/i, 50],
  ];
  function paramsB(m) {
    const p = m.details?.parameter_size || m.name;
    const x = /(\d+(?:\.\d+)?)\s*([bm])/i.exec(p);
    if (!x) return (m.size || 0) / 1e9 * 1.8; // rough guess from file size
    return parseFloat(x[1]) / (x[2].toLowerCase() === 'm' ? 1000 : 1);
  }
  function scoreModel(m) {
    const fam = FAMILY_RANK.find(([re]) => re.test(m.name));
    const b = paramsB(m);
    const sizeScore = b <= 0 ? 0 : b > 35 ? 20 - (b - 35) * 0.3 : Math.min(b, 35) * 1.2; // sweet spot ~7–32B
    const coderPenalty = /coder|code/i.test(m.name) ? -25 : 0;
    return (fam ? fam[1] : 40) + sizeScore + coderPenalty;
  }
  const pickBest = models => [...models].sort((a, b) => scoreModel(b) - scoreModel(a))[0];

  async function chat(model, prompt) {
    const res = await gmJSON('POST', OLLAMA + '/api/chat', {
      model, stream: false, format: 'json',
      options: { temperature: 0.2, num_ctx: 8192 },
      messages: [{ role: 'user', content: prompt }],
    });
    let txt = res.message?.content || '';
    txt = txt.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
    return JSON.parse(txt.slice(txt.indexOf('{'), txt.lastIndexOf('}') + 1));
  }

  // ---------- Scraping ----------
  function parseAge(text) {
    const m = /(\d+)\s*(second|minute|hour|day|week|month|year)/i.exec(text || '');
    if (!m) return null;
    const mult = { second: 1 / 86400, minute: 1 / 1440, hour: 1 / 24, day: 1, week: 7, month: 30, year: 365 };
    return +m[1] * mult[m[2].toLowerCase()];
  }

  function scrape() {
    return [...document.querySelectorAll('ytd-playlist-video-renderer')].map((el, i) => {
      const a = el.querySelector('a#video-title');
      const info = el.querySelector('#video-info')?.innerText || '';
      const ageText = info.split(/•|\n/).map(s => s.trim()).find(s => /ago/.test(s)) || '';
      return {
        i,
        title: a?.title || a?.innerText?.trim() || '(untitled)',
        url: a?.href || '#',
        channel: el.querySelector('ytd-channel-name #text, #channel-name a')?.innerText?.trim() || 'Unknown',
        duration: el.querySelector('ytd-thumbnail-overlay-time-status-renderer #text, .badge-shape-wiz__text, badge-shape .yt-badge-shape__text')?.innerText?.trim() || '',
        thumb: el.querySelector('img')?.src || '',
        ageText,
        ageDays: parseAge(ageText),
      };
    });
  }

  async function loadAll(status) {
    let last = -1, stable = 0;
    while (stable < 3) {
      const n = document.querySelectorAll('ytd-playlist-video-renderer').length;
      status(`Loading list… ${n} videos`);
      if (n === last) stable++; else stable = 0;
      last = n;
      window.scrollTo(0, document.documentElement.scrollHeight);
      await new Promise(r => setTimeout(r, 1200));
    }
    window.scrollTo(0, 0);
  }

  // ---------- Grouping ----------
  function byChannel(videos) {
    const g = {};
    videos.forEach(v => (g[v.channel] ||= []).push(v));
    return Object.entries(g).sort((a, b) => b[1].length - a[1].length);
  }

  const AGE_BUCKETS = [
    ['This week', 7], ['This month', 31], ['Last 6 months', 183], ['This year', 366],
    ['1–2 years', 731], ['2–5 years', 1827], ['5+ years', Infinity],
  ];
  function byAge(videos) {
    const g = Object.fromEntries(AGE_BUCKETS.map(([n]) => [n, []]));
    g['Unknown age'] = [];
    videos.forEach(v => {
      if (v.ageDays == null) return g['Unknown age'].push(v);
      g[AGE_BUCKETS.find(([, d]) => v.ageDays <= d)[0]].push(v);
    });
    return Object.entries(g).filter(([, l]) => l.length);
  }

  async function byTopic(videos, model, status) {
    // Pass 1: classify in batches, reusing category names from earlier batches for consistency.
    const assign = {};
    let cats = [];
    for (let s = 0; s < videos.length; s += BATCH) {
      const chunk = videos.slice(s, s + BATCH);
      status(`Asking ${model}… ${s}/${videos.length}`);
      const list = chunk.map(v => `${v.i}: ${v.title} [channel: ${v.channel}]`).join('\n');
      const prompt =
`You organize a YouTube "Watch Later" list into content topics.
Assign each video below to ONE short topic category (1-3 words, e.g. "Programming", "Cooking", "History", "Music", "Gaming", "Science", "Fitness").
${cats.length ? `Prefer reusing these existing categories when they fit: ${cats.join(', ')}.` : ''}
Aim for broad categories, not one per video.
Respond ONLY with JSON: {"assignments": {"<id>": "<category>", ...}}

Videos:
${list}`;
      try {
        const out = await chat(model, prompt);
        const a = out.assignments || out;
        for (const [k, c] of Object.entries(a)) {
          if (typeof c !== 'string') continue;
          const name = c.trim().replace(/^\w/, x => x.toUpperCase());
          assign[k] = name;
          if (!cats.includes(name)) cats.push(name);
        }
      } catch (e) { console.warn('[WL Grouper] batch failed', e); }
    }
    // Pass 2: merge near-duplicate categories if there are many.
    if (cats.length > 12) {
      status('Merging similar categories…');
      try {
        const out = await chat(model,
`Merge these YouTube topic categories into at most 12 broad groups.
Respond ONLY with JSON: {"map": {"<old category>": "<merged group>", ...}} covering every input.
Categories: ${JSON.stringify(cats)}`);
        const map = out.map || {};
        for (const k in assign) if (map[assign[k]]) assign[k] = map[assign[k]];
      } catch (e) { console.warn('[WL Grouper] merge failed', e); }
    }
    const g = {};
    videos.forEach(v => (g[assign[v.i] || 'Uncategorized'] ||= []).push(v));
    return Object.entries(g).sort((a, b) => b[1].length - a[1].length);
  }

  // ---------- UI ----------
  GM_addStyle(`
    #wlg-btn{position:fixed;bottom:20px;right:20px;z-index:9999;background:#c00;color:#fff;border:0;border-radius:20px;padding:10px 16px;font:500 14px Roboto,sans-serif;cursor:pointer;box-shadow:0 2px 8px #0006}
    #wlg-panel{position:fixed;top:60px;right:20px;bottom:70px;width:520px;z-index:9999;background:#181818;color:#eee;border-radius:12px;box-shadow:0 4px 24px #000a;display:flex;flex-direction:column;font:13px Roboto,sans-serif}
    #wlg-panel header{padding:12px;border-bottom:1px solid #333;display:flex;flex-wrap:wrap;gap:6px;align-items:center}
    #wlg-panel button,#wlg-panel select{background:#333;color:#eee;border:1px solid #444;border-radius:6px;padding:6px 10px;cursor:pointer;font-size:13px}
    #wlg-panel button:hover{background:#444}
    #wlg-status{width:100%;color:#aaa;font-size:12px;margin-top:4px}
    #wlg-body{overflow:auto;padding:8px 12px;flex:1}
    #wlg-body details{margin:6px 0;background:#222;border-radius:8px;padding:6px 10px}
    #wlg-body summary{cursor:pointer;font-weight:600;font-size:14px}
    #wlg-body summary span{color:#888;font-weight:400}
    .wlg-v{display:flex;gap:8px;align-items:center;padding:4px 0;text-decoration:none;color:#ddd}
    .wlg-v:hover{color:#fff}.wlg-v img{width:96px;height:54px;object-fit:cover;border-radius:4px;flex:none;background:#333}
    .wlg-v small{color:#888;display:block}
  `);

  // YouTube enforces Trusted Types: plain innerHTML assignments throw.
  const ttPolicy = window.trustedTypes?.createPolicy?.("wlg-policy", { createHTML: s => s });
  const setHTML = (el, html) => { el.innerHTML = ttPolicy ? ttPolicy.createHTML(html) : html; };

  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  let panel, statusEl, bodyEl, modelSel;
  const status = t => (statusEl.textContent = t);

  function render(groups) {
    setHTML(bodyEl, groups.map(([name, vids]) => `
      <details open><summary>${esc(name)} <span>(${vids.length})</span></summary>
        ${vids.map(v => `<a class="wlg-v" href="${esc(v.url)}">
          <img src="${esc(v.thumb)}" loading="lazy">
          <div>${esc(v.title)}<small>${esc(v.channel)} · ${esc(v.duration)} · ${esc(v.ageText || '?')}</small></div></a>`).join('')}
      </details>`).join(''));
  }

  async function initModels() {
    try {
      const models = await listModels();
      if (!models.length) { status('No chat models in Ollama. Try: ollama pull qwen2.5:7b'); return; }
      const best = pickBest(models);
      const saved = GM_getValue('model', '');
      setHTML(modelSel, models
        .sort((a, b) => scoreModel(b) - scoreModel(a))
        .map(m => `<option value="${esc(m.name)}">${esc(m.name)}${m.name === best.name ? ' ★ best' : ''}</option>`).join(''));
      modelSel.value = models.some(m => m.name === saved) ? saved : best.name;
      status(`Ollama OK · ${models.length} models · auto-picked ${best.name}`);
    } catch (e) { status('⚠ ' + e.message); }
  }

  async function run(mode) {
    try {
      if (GM_getValue('autoload', true)) await loadAll(status);
      const videos = scrape();
      if (!videos.length) return status('No videos found on this page.');
      let groups;
      if (mode === 'channel') groups = byChannel(videos);
      else if (mode === 'age') groups = byAge(videos);
      else {
        if (!modelSel.value) return status('No model selected.');
        groups = await byTopic(videos, modelSel.value, status);
      }
      render(groups);
      status(`${videos.length} videos in ${groups.length} groups`);
    } catch (e) { status('⚠ ' + e.message); }
  }

  function openPanel() {
    if (panel) { panel.remove(); panel = null; return; }
    panel = document.createElement('div');
    panel.id = 'wlg-panel';
    setHTML(panel, `
      <header>
        <button data-m="topic">🧠 Topic</button>
        <button data-m="channel">📺 Channel</button>
        <button data-m="age">🕒 Age</button>
        <select id="wlg-model" title="Ollama model"></select>
        <button id="wlg-refresh" title="Re-detect models">↻</button>
        <label style="font-size:12px"><input type="checkbox" id="wlg-auto"> load all</label>
        <div id="wlg-status">Detecting Ollama models…</div>
      </header>
      <div id="wlg-body"></div>`);
    document.body.appendChild(panel);
    statusEl = panel.querySelector('#wlg-status');
    bodyEl = panel.querySelector('#wlg-body');
    modelSel = panel.querySelector('#wlg-model');
    const auto = panel.querySelector('#wlg-auto');
    auto.checked = GM_getValue('autoload', true);
    auto.onchange = () => GM_setValue('autoload', auto.checked);
    modelSel.onchange = () => GM_setValue('model', modelSel.value);
    panel.querySelector('#wlg-refresh').onclick = initModels;
    panel.querySelectorAll('[data-m]').forEach(b => (b.onclick = () => run(b.dataset.m)));
    initModels();
  }

  // YouTube is an SPA: show button only on the Watch Later page.
  function syncButton() {
    const onWL = location.pathname === '/playlist' && new URLSearchParams(location.search).get('list') === 'WL';
    let btn = document.getElementById('wlg-btn');
    if (onWL && !btn) {
      btn = document.createElement('button');
      btn.id = 'wlg-btn';
      btn.textContent = '🗂 Group Watch Later';
      btn.onclick = openPanel;
      document.body.appendChild(btn);
    } else if (!onWL) {
      btn?.remove();
      panel?.remove(); panel = null;
    }
  }
  window.addEventListener('yt-navigate-finish', syncButton);
  syncButton();
})();
