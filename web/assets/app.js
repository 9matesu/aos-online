/* aos.online — 2012 ace-spades.com/play server list, wired to live relay */
(() => {
  'use strict';

  const NAME_KEY = 'aos.online.name';
  const NAME_RE = /^[A-Za-z0-9 _.\-\[\]()]{1,31}$/;
  const REFRESH_MS = 45000;
  const CFG = (typeof window !== 'undefined' && window.AOS_CONFIG) || {};
  const API_BASE = String(CFG.apiBase || '').replace(/\/+$/, '');
  const API_BASES = [API_BASE, ...(Array.isArray(CFG.apiFallbacks) ? CFG.apiFallbacks : [])]
    .map((u) => String(u || '').replace(/\/+$/, ''))
    .filter((u, i, a) => u && a.indexOf(u) === i);

  const $ = (sel) => document.querySelector(sel);

  const rowsEl = $('#serverRows');
  const nameInput = $('#playerName');
  const nameForm = $('#nameForm');
  const nameMsg = $('#nameMsg');
  const relayPill = $('#relayPill');
  const relayText = $('#relayText');
  const refreshBtn = $('#refreshBtn');
  const quickForm = $('#quickForm');
  const quickInput = $('#quickInput');
  const quickMsg = $('#quickMsg');
  const gameOverlay = $('#gameOverlay');
  const gameFrame = $('#gameFrame');
  const gameBoot = $('#gameBoot');
  const gameBootServer = $('#gameBootServer');
  const shareBtn = $('#shareBtn');
  const shareMsg = $('#shareMsg');

  let gameOpen = false;

  /* Crouch is Ctrl; keep browser shortcuts from closing the game tab. */
  const GUARDED = new Set(['w', 'r', 't', 'n']);
  window.addEventListener('keydown', (e) => {
    if (!gameOpen) return;
    const key = String(e.key || '').toLowerCase();
    if ((e.ctrlKey || e.metaKey) && (GUARDED.has(key) || (e.shiftKey && (key === 'w' || key === 'r')))) {
      e.preventDefault();
      e.returnValue = false;
    }
  }, true);
  window.addEventListener('beforeunload', (e) => {
    if (!gameOpen) return;
    e.preventDefault();
    e.returnValue = '';
  });

  let servers = [];
  let loading = false;
  let lastFetched = 0;
  let msgTimer = null;
  let nameMsgTimer = null;

  /* ───────────── helpers ───────────── */

  function getSavedName() {
    try { return localStorage.getItem(NAME_KEY) || ''; } catch { return ''; }
  }

  function saveName(name) {
    try { localStorage.setItem(NAME_KEY, name); } catch { /* private mode */ }
  }

  function cleanName(raw) {
    return String(raw || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 31);
  }

  function setNameMsg(text, isError = false) {
    clearTimeout(nameMsgTimer);
    nameMsg.textContent = text || '';
    nameMsg.classList.toggle('is-error', Boolean(isError));
    nameMsg.classList.toggle('is-visible', Boolean(text));
    if (text) {
      nameMsgTimer = setTimeout(() => nameMsg.classList.remove('is-visible'), 2600);
    }
  }

  function validateName(raw, { quiet = false } = {}) {
    const name = cleanName(raw);
    if (!name) {
      nameInput.classList.add('invalid');
      if (!quiet) setNameMsg('Pick a name first, then click a server.', true);
      nameInput.focus();
      return null;
    }
    if (!NAME_RE.test(name)) {
      nameInput.classList.add('invalid');
      if (!quiet) setNameMsg('Letters, numbers, spaces and _ - . [ ] ( ) only.', true);
      nameInput.focus();
      return null;
    }
    nameInput.classList.remove('invalid');
    return name;
  }

  function normalizeTarget(raw) {
    let s = String(raw || '').trim();
    if (!s) return null;
    if (/^aos:\/\//i.test(s)) s = 'aos://' + s.slice(6);
    else s = 'aos://' + s.replace(/^\/+/, '');

    const body = s.slice(6).replace(/\/+$/, '');
    const m = /^([A-Za-z0-9.\-]+)(?::(\d{1,5}))?$/.exec(body);
    if (!m) return null;
    if (m[2] !== undefined) {
      const port = Number(m[2]);
      if (port < 1 || port > 65535) return null;
      return `aos://${m[1]}:${port}`;
    }
    return `aos://${m[1]}:32887`;
  }

  function playUrl(target, rawName) {
    const name = cleanName(rawName);
    return `play.html?server=${encodeURIComponent(target)}${name ? `&name=${encodeURIComponent(name)}` : ''}`;
  }

  function openGame(target, name, serverName) {
    // Feedback appears immediately, before the iframe has painted its loader.
    gameOpen = true;
    gameOverlay.classList.remove('is-running');
    gameBootServer.textContent = serverName || target.slice(6);
    gameBoot.hidden = false;
    gameOverlay.hidden = false;
    document.body.classList.add('is-playing');
    gameFrame.src = `${playUrl(target, name)}&embed=1`;
  }

  function closeGame() {
    if (!gameOpen) return;
    gameOpen = false;
    gameOverlay.hidden = true;
    gameOverlay.classList.remove('is-running');
    document.body.classList.remove('is-playing');
    gameFrame.src = 'about:blank';
    loadServers();
    checkRelay();
  }

  function joinServer(ev, serverIdentifier, serverName) {
    if (ev && (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || (typeof ev.button === 'number' && ev.button !== 0))) return;
    if (ev) ev.preventDefault();
    const name = validateName(nameInput.value);
    if (!name) return;
    const target = normalizeTarget(serverIdentifier);
    if (!target) return;
    saveName(name);
    openGame(target, name, serverName);
  }

  function fetchTimeout(url, ms) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms);
    return fetch(url, { cache: 'no-store', headers: { Accept: 'application/json' }, signal: ctrl.signal })
      .finally(() => clearTimeout(timer));
  }

  /* ───────────── rendering ───────────── */

  function make(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  function setTableMessage(text, { isError = false, retry = false } = {}) {
    rowsEl.replaceChildren();
    const tr = make('tr');
    const td = make('td', 'table-msg' + (isError ? ' is-error' : ''), text);
    td.colSpan = 6;
    if (retry) {
      td.append(' ');
      const btn = make('button', 'retry-link', 'Retry');
      btn.type = 'button';
      btn.addEventListener('click', () => loadServers(true));
      td.append(btn);
    }
    tr.append(td);
    rowsEl.append(tr);
  }

  function renderLoading() {
    rowsEl.replaceChildren();
    for (let i = 0; i < 6; i++) {
      const tr = make('tr', 'srv-skeleton');
      for (let c = 0; c < 6; c++) {
        const td = make('td');
        td.append(make('span', 'skel-bar', c === 4 || c === 5 ? '···········' : '·····'));
        tr.append(td);
      }
      rowsEl.append(tr);
    }
  }

  function flagCell(country) {
    const cc = String(country || '').trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(cc)) return make('span', 'flag-fallback', '—');
    const img = document.createElement('img');
    img.className = 'flag';
    img.src = `assets/flags/${cc.toLowerCase()}.png`;
    img.width = 20;
    img.height = 12;
    img.alt = cc;
    img.title = cc;
    img.addEventListener('error', () => {
      img.replaceWith(make('span', 'flag-fallback', cc));
    });
    return img;
  }

  function renderRow(s) {
    const tr = make('tr', 'srv');
    tr.tabIndex = 0;
    tr.dataset.target = s.identifier;
    tr.setAttribute('aria-label', `Join ${s.name || 'server'}`);

    tr.append(make('td', 'cell-slots', `${s.players_current}/${s.players_max}`));
    tr.append(make('td', 'cell-ping', s.latency > 0 ? String(s.latency) : '—'));

    const countryTd = make('td', 'cell-country');
    countryTd.append(flagCell(s.country));
    tr.append(countryTd);

    tr.append(make('td', 'cell-mode', (s.game_mode || '—').toLowerCase()));
    tr.append(make('td', 'cell-map', s.map || '—'));

    const nameTd = make('td', 'cell-name');
    const link = make('a', 'srv-link', s.name || 'Unnamed server');
    link.href = playUrl(s.identifier, nameInput.value);
    link.title = `${s.identifier} — click to play in your browser`;
    link.addEventListener('click', (e) => {
      // Stop here so the row's own click handler does not launch twice.
      e.stopPropagation();
      joinServer(e, s.identifier, s.name);
    });
    link.addEventListener('auxclick', (e) => { if (e.button === 1) e.preventDefault(); });
    nameTd.append(link);
    tr.append(nameTd);

    tr.addEventListener('click', (e) => joinServer(e, s.identifier, s.name));
    tr.addEventListener('keydown', (e) => {
      if (e.target !== tr) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        joinServer(e, s.identifier, s.name);
      }
    });
    return tr;
  }

  function syncLinks() {
    const name = cleanName(nameInput.value);
    rowsEl.querySelectorAll('a.srv-link').forEach((a) => {
      const row = a.closest('tr');
      const target = row && row.dataset.target;
      if (target) a.href = playUrl(target, name);
    });
  }

  function sortedServers() {
    return servers.slice().sort((a, b) =>
      (b.players_current - a.players_current) ||
      (a.latency - b.latency) ||
      a.name.localeCompare(b.name));
  }

  function render() {
    if (!servers.length) {
      setTableMessage('No servers in the list right now.', { retry: true });
      return;
    }
    const frag = document.createDocumentFragment();
    for (const s of sortedServers()) frag.append(renderRow(s));
    rowsEl.replaceChildren(frag);
  }

  /* ───────────── data ───────────── */

  async function checkRelay() {
    const results = await Promise.all(API_BASES.map(async (base) => {
      try {
        const res = await fetchTimeout(`${base}/healthz`, 10000);
        if (!res.ok) return null;
        const data = await res.json();
        return data.ok ? data : null;
      } catch {
        return null;
      }
    }));
    const online = results.filter(Boolean);
    if (online.length) {
      relayPill.classList.add('is-online');
      relayPill.classList.remove('is-offline');
      const n = online.reduce((sum, d) => sum + (Number(d.sessions) || 0), 0);
      relayText.textContent = `relay online${n ? ` · ${n} in game` : ''}${online.length > 1 ? ` · ${online.length} regions` : ''}`;
      return;
    }
    relayPill.classList.add('is-offline');
    relayPill.classList.remove('is-online');
    relayText.textContent = 'relay unreachable';
  }

  async function loadServers(manual = false, attempt = 1) {
    if (loading) return;
    loading = true;
    refreshBtn.disabled = true;
    refreshBtn.classList.add('is-loading');

    if (!servers.length) {
      if (attempt > 1) setTableMessage('Waking the relay…');
      else renderLoading();
    }

    let data = null;
    for (const base of API_BASES) {
      try {
        const res = await fetchTimeout(`${base}/api/servers`, 20000);
        if (res.ok) {
          data = await res.json();
          break;
        }
      } catch { /* try the next region */ }
    }
    try {
      if (!data) throw new Error('no relay region answered');
      const list = Array.isArray(data.servers) ? data.servers : [];
      servers = list.map((s) => ({
        name: String(s.name || ''),
        identifier: String(s.identifier || ''),
        map: String(s.map || ''),
        game_mode: String(s.game_mode || ''),
        country: String(s.country || ''),
        latency: Number(s.latency) || 0,
        players_current: Number(s.players_current) || 0,
        players_max: Number(s.players_max) || 0,
      })).filter((s) => /^aos:\/\//.test(s.identifier));
      lastFetched = Date.now();
      render();
      checkRelay();
      if (manual) {
        clearTimeout(msgTimer);
        refreshBtn.textContent = '✓ updated';
        msgTimer = setTimeout(() => { refreshBtn.textContent = '↻ refresh'; }, 1400);
      }
    } catch (err) {
      if (servers.length) {
        /* keep showing the last known list */
      } else if (attempt < 8) {
        // Free cloud relays sleep when idle and take ~30–60 s to wake.
        clearTimeout(msgTimer);
        loading = false;
        refreshBtn.disabled = false;
        refreshBtn.classList.remove('is-loading');
        setTableMessage(`Waking the relay… (${attempt})`);
        msgTimer = setTimeout(() => loadServers(false, attempt + 1), 3500);
        return;
      } else {
        setTableMessage('Could not load the server list.', { isError: true, retry: true });
      }
    } finally {
      loading = false;
      refreshBtn.disabled = false;
      refreshBtn.classList.remove('is-loading');
    }
  }

  /* ───────────── events ───────────── */

  nameInput.addEventListener('input', () => {
    nameInput.classList.remove('invalid');
    nameMsg.classList.remove('is-visible');
  });

  nameInput.addEventListener('blur', () => {
    const raw = cleanName(nameInput.value);
    if (raw) nameInput.value = raw;
    if (!raw) {
      try { localStorage.removeItem(NAME_KEY); } catch { /* ignore */ }
      syncLinks();
      return;
    }
    syncLinks();
    if (NAME_RE.test(raw)) saveName(raw);
  });

  nameForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const name = validateName(nameInput.value);
    if (!name) return;
    saveName(name);
    nameInput.blur();
  });

  quickForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const target = normalizeTarget(quickInput.value);
    if (!target) {
      quickInput.classList.add('invalid');
      quickMsg.textContent = 'Use aos://2172410698:32000 or ip:port';
      quickInput.focus();
      return;
    }
    quickInput.classList.remove('invalid');
    quickMsg.textContent = '';
    const name = validateName(nameInput.value);
    if (!name) return;
    saveName(name);
    openGame(target, name, target.slice(6));
  });

  quickInput.addEventListener('input', () => {
    quickInput.classList.remove('invalid');
    quickMsg.textContent = '';
  });

  nameInput.addEventListener('input', syncLinks);

  window.addEventListener('message', (e) => {
    if (e.origin !== location.origin) return;
    if (e.data && e.data.type === 'aos:leave') closeGame();
  });

  gameFrame.addEventListener('load', () => {
    if (!gameOpen) return;
    gameOverlay.classList.add('is-running');
    gameBoot.hidden = true;
    try { gameFrame.focus(); } catch { /* ignore */ }
  });

  refreshBtn.addEventListener('click', () => {
    refreshBtn.textContent = '↻ refresh';
    loadServers(true);
    checkRelay();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      loadServers();
      checkRelay();
    }
  });

  if (shareBtn) {
    shareBtn.addEventListener('click', async () => {
      const url = `${location.origin}${location.pathname}`;
      try {
        if (navigator.share) {
          await navigator.share({ title: 'aos.online', text: 'Ace of Spades in your browser', url });
          return;
        }
      } catch { /* cancelled */ }
      try {
        await navigator.clipboard.writeText(url);
        if (shareMsg) shareMsg.textContent = 'Link copied';
      } catch {
        if (shareMsg) shareMsg.textContent = url;
      }
      if (shareMsg) setTimeout(() => { shareMsg.textContent = ''; }, 2500);
    });
  }

  /* ───────────── boot ───────────── */

  const saved = getSavedName();
  if (saved) nameInput.value = saved;

  // Deep link: /aos/?server=aos://...&name=X opens the game on top of the page.
  const bootParams = new URLSearchParams(location.search);
  const bootServer = normalizeTarget(bootParams.get('server'));
  if (bootServer) {
    const bootName = cleanName(bootParams.get('name')) || saved || 'Player';
    nameInput.value = bootName;
    openGame(bootServer, bootName, bootServer.slice(6));
  }

  loadServers();
  checkRelay();

  setInterval(() => {
    if (document.visibilityState === 'visible') {
      loadServers();
      checkRelay();
    }
  }, REFRESH_MS);

  window.__aos = { loadServers, checkRelay, getServers: () => servers, getLastFetched: () => lastFetched };
})();
