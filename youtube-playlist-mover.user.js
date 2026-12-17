// ==UserScript==
// @name         YouTube Playlist Mover
// @namespace    tampermonkey-scripts/youtube-playlist-mover
// @version      1.0
// @description  Create a new playlist and move (or copy) all videos from another playlist into it
// @match        https://www.youtube.com/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  const BATCH = 50; // edits per request
  const DELAY = 400; // ms between requests

  // YouTube enforces Trusted Types; raw innerHTML assignments throw.
  let ttPolicy = null;
  try {
    if (window.trustedTypes?.createPolicy) {
      ttPolicy = window.trustedTypes.createPolicy('ypm-policy', { createHTML: (s) => s });
    }
  } catch (e) {
    console.warn('[YPM] could not create Trusted Types policy', e);
  }
  const html = (s) => (ttPolicy ? ttPolicy.createHTML(s) : s);

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const cfg = (k) => window.ytcfg && window.ytcfg.get(k);

  function getCookie(name) {
    const m = document.cookie.match(new RegExp('(?:^|; )' + name.replace(/[$()*+.?[\\\]^{|}]/g, '\\$&') + '=([^;]*)'));
    return m ? decodeURIComponent(m[1]) : null;
  }

  async function sha1(str) {
    const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(str));
    return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  async function authHeader() {
    const sapisid = getCookie('SAPISID') || getCookie('__Secure-3PAPISID');
    if (!sapisid) throw new Error('Not signed in (SAPISID cookie missing).');
    const ts = Math.floor(Date.now() / 1000);
    const origin = 'https://www.youtube.com';
    return `SAPISIDHASH ${ts}_${await sha1(`${ts} ${sapisid} ${origin}`)}`;
  }

  async function api(endpoint, body) {
    const res = await fetch(`/youtubei/v1/${endpoint}?prettyPrint=false&key=${cfg('INNERTUBE_API_KEY')}`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        Authorization: await authHeader(),
        'X-Origin': 'https://www.youtube.com',
        'X-Goog-AuthUser': String(cfg('SESSION_INDEX') || 0),
        'X-Youtube-Client-Name': String(cfg('INNERTUBE_CONTEXT_CLIENT_NAME') || 1),
        'X-Youtube-Client-Version': cfg('INNERTUBE_CLIENT_VERSION') || '',
      },
      body: JSON.stringify({ context: cfg('INNERTUBE_CONTEXT'), ...body }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`${endpoint} failed (${res.status}): ${json?.error?.message || ''}`);
    return json;
  }

  // Recursively collect playlist items and continuation tokens from a response
  function walk(obj, items, tokens) {
    if (!obj || typeof obj !== 'object') return;
    if (obj.playlistVideoRenderer) {
      const r = obj.playlistVideoRenderer;
      items.push({
        videoId: r.videoId,
        setVideoId: r.setVideoId,
        title: r.title?.runs?.[0]?.text || r.title?.simpleText || r.videoId,
      });
      return;
    }
    if (obj.continuationItemRenderer) {
      const t = obj.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token;
      if (t) tokens.push(t);
      return;
    }
    for (const k in obj) walk(obj[k], items, tokens);
  }

  async function getPlaylistItems(playlistId, log) {
    const all = [];
    let tokens = [];
    walk(await api('browse', { browseId: 'VL' + playlistId }), all, tokens);
    while (tokens.length) {
      log(`Fetched ${all.length} videos...`);
      const next = [];
      for (const t of tokens) {
        await sleep(DELAY);
        walk(await api('browse', { continuation: t }), all, next);
      }
      tokens = next;
    }
    return all;
  }

  async function editPlaylist(playlistId, actions) {
    return api('browse/edit_playlist', { playlistId, actions });
  }

  function parsePlaylistId(input) {
    input = input.trim();
    try {
      const u = new URL(input);
      return u.searchParams.get('list') || input;
    } catch {
      return input;
    }
  }

  async function run({ source, title, privacy, targetExisting, move }, log) {
    const srcId = parsePlaylistId(source);
    if (!srcId) throw new Error('Source playlist is required.');

    log(`Reading playlist ${srcId}...`);
    const items = (await getPlaylistItems(srcId, log)).filter((i) => i.videoId);
    log(`Found ${items.length} videos.`);
    if (!items.length) return;

    let dstId = parsePlaylistId(targetExisting || '');
    if (!dstId) {
      if (!title) throw new Error('New playlist title is required.');
      log(`Creating playlist "${title}"...`);
      const res = await api('playlist/create', { title, privacyStatus: privacy });
      dstId = res.playlistId;
      if (!dstId) throw new Error('Create failed: no playlistId returned.');
      log(`Created: ${dstId}`);
    }

    for (let i = 0; i < items.length; i += BATCH) {
      const chunk = items.slice(i, i + BATCH);
      await editPlaylist(dstId, chunk.map((v) => ({ action: 'ACTION_ADD_VIDEO', addedVideoId: v.videoId })));
      log(`Added ${Math.min(i + BATCH, items.length)}/${items.length}`);
      await sleep(DELAY);
    }

    if (move) {
      const removable = items.filter((v) => v.setVideoId);
      for (let i = 0; i < removable.length; i += BATCH) {
        const chunk = removable.slice(i, i + BATCH);
        await editPlaylist(srcId, chunk.map((v) => ({ action: 'ACTION_REMOVE_VIDEO', setVideoId: v.setVideoId })));
        log(`Removed from source ${Math.min(i + BATCH, removable.length)}/${removable.length}`);
        await sleep(DELAY);
      }
    }

    log(`Done! <a href="/playlist?list=${dstId}" style="color:#3ea6ff">Open playlist</a>`);
  }

  // ---------- UI ----------
  function buildUI() {
    if (document.getElementById('ypm-btn')) return;

    const btn = document.createElement('button');
    btn.id = 'ypm-btn';
    btn.textContent = '⇄ Playlists';
    Object.assign(btn.style, {
      position: 'fixed', bottom: '20px', right: '20px', zIndex: 9999,
      padding: '8px 12px', borderRadius: '18px', border: 'none',
      background: '#c00', color: '#fff', fontSize: '14px', cursor: 'pointer',
    });

    const panel = document.createElement('div');
    panel.id = 'ypm-panel';
    Object.assign(panel.style, {
      position: 'fixed', bottom: '64px', right: '20px', zIndex: 9999, width: '340px',
      padding: '14px', borderRadius: '10px', background: '#212121', color: '#fff',
      fontSize: '13px', fontFamily: 'Roboto, Arial, sans-serif', display: 'none',
      boxShadow: '0 4px 16px rgba(0,0,0,.5)',
    });
    const inp = 'width:100%;box-sizing:border-box;margin:3px 0 8px;padding:6px;background:#121212;color:#fff;border:1px solid #444;border-radius:4px';
    panel.innerHTML = html(`
      <b style="font-size:15px">Move playlist videos</b><br><br>
      Source playlist (URL or ID, e.g. WL for Watch Later)
      <input id="ypm-src" style="${inp}">
      New playlist title
      <input id="ypm-title" style="${inp}">
      Privacy
      <select id="ypm-priv" style="${inp}">
        <option value="PRIVATE">Private</option>
        <option value="UNLISTED">Unlisted</option>
        <option value="PUBLIC">Public</option>
      </select>
      Or add to existing playlist instead (URL/ID, optional)
      <input id="ypm-dst" style="${inp}">
      <label><input type="checkbox" id="ypm-move" checked> Remove from source (move instead of copy)</label><br><br>
      <button id="ypm-go" style="padding:6px 14px;background:#3ea6ff;border:none;border-radius:4px;cursor:pointer">Start</button>
      <div id="ypm-log" style="margin-top:10px;max-height:150px;overflow:auto;white-space:pre-wrap"></div>`);

    document.body.append(btn, panel);

    btn.onclick = () => {
      const show = panel.style.display === 'none';
      panel.style.display = show ? 'block' : 'none';
      const list = new URLSearchParams(location.search).get('list');
      if (show && list && !panel.querySelector('#ypm-src').value) panel.querySelector('#ypm-src').value = list;
    };

    const logEl = panel.querySelector('#ypm-log');
    const log = (msg) => { logEl.innerHTML = html(logEl.innerHTML + msg + '\n'); logEl.scrollTop = logEl.scrollHeight; };

    panel.querySelector('#ypm-go').onclick = async (e) => {
      const go = e.target;
      const opts = {
        source: panel.querySelector('#ypm-src').value,
        title: panel.querySelector('#ypm-title').value.trim(),
        privacy: panel.querySelector('#ypm-priv').value,
        targetExisting: panel.querySelector('#ypm-dst').value,
        move: panel.querySelector('#ypm-move').checked,
      };
      if (opts.move && !confirm('Videos will be REMOVED from the source playlist after copying. Continue?')) return;
      go.disabled = true;
      logEl.textContent = '';
      try {
        await run(opts, log);
      } catch (err) {
        log('❌ ' + err.message);
        console.error(err);
      } finally {
        go.disabled = false;
      }
    };
  }

  const tryBuild = () => { try { buildUI(); } catch (e) { console.error('[YPM] UI failed', e); } };
  tryBuild();
  setInterval(tryBuild, 2000); // re-add if YouTube's SPA wipes it
})();
