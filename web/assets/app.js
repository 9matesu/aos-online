/* aos.online — server browser + join flow */
(() => {
  'use strict';

  const NAME_KEY = 'aos.online.name';
  const NAME_RE = /^[A-Za-z0-9 _.\-\[\]()]{1,31}$/;
  const REFRESH_MS = 25000;
  const CFG = (typeof window !== 'undefined' && window.AOS_CONFIG) || {};
  const API_BASE = String(CFG.apiBase || '').replace(/\/+$/, '');

  const $ = (sel) => document.querySelector(sel);

  const rowsEl = $('#serverRows');
  const searchEl = $('#searchInput');
  const sortEl = $('#sortSelect');
  const lastUpdatedEl = $('#lastUpdated');
  const refreshBtn = $('#refreshBtn');
  const heroName = $('#heroName');
  const hintEl = $('#nameHint');
  const heroForm = $('#heroForm');
  const quickForm = $('#quickForm');
  const quickInput = $('#quickInput');
  const relayPill = $('#relayPill');
  const relayText = $('#relayText');
  const toastEl = $('#toast');
  const statServers = $('#statServers');
  const statPlayers = $('#statPlayers');

  let servers = [];
  let filter = 'all';
  let loading = false;
  let lastFetched = 0;
  let refreshTimer = null;
  let toastTimer = null;

  /* ───────────── helpers ───────────── */

  function toast(message, isError = false) {
    toastEl.textContent = message;
    toastEl.classList.toggle('is-error', isError);
    toastEl.classList.add('is-visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('is-visible'), 3200);
  }

  function setHint(text, isError = false) {
    hintEl.textContent = text;
    hintEl.classList.toggle('is-error', isError);
  }

  function getSavedName() {
    try { return localStorage.getItem(NAME_KEY) || ''; } catch { return ''; }
  }

  function saveName(name) {
    try { localStorage.setItem(NAME_KEY, name); } catch { /* private mode */ }
  }

  function cleanName(raw) {
    return String(raw || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 31);
  }

  function validateName(raw, { quiet = false } = {}) {
    const name = cleanName(raw);
    if (!name) {
      heroName.classList.add('invalid');
      if (!quiet) setHint('Pick a name first — it can be anything from 1 to 31 characters.', true);
      heroName.focus();
      return null;
    }
    if (!NAME_RE.test(name)) {
      heroName.classList.add('invalid');
      if (!quiet) setHint('Use letters, numbers, spaces and _ - . [ ] ( ) only.', true);
      heroName.focus();
      return null;
    }
    heroName.classList.remove('invalid');
    setHint('1–31 characters: letters, numbers, space, underscore, dash or dot. Saved in this browser only.');
    return name;
  }

  function flagEmoji(code) {
    if (!/^[A-Za-z]{2}$/.test(code || '')) return '🌐';
    const cc = code.toUpperCase();
    return String.fromCodePoint(0x1f1e6 + cc.charCodeAt(0) - 65, 0x1f1e6 + cc.charCodeAt(1) - 65);
  }

  function isAloha(server) {
    return /aloha\.pk/i.test(server.name || '') || (server.identifier || '').includes('2172410698');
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

  function goPlay(serverIdentifier, rawName) {
    const name = validateName(rawName);
    if (!name) return;
    const target = normalizeTarget(serverIdentifier);
    if (!target) { toast('That server address does not look right.', true); return; }
    saveName(name);
    const url = `play.html?server=${encodeURIComponent(target)}&name=${encodeURIComponent(name)}`;
    window.location.assign(url);
  }

  /* ───────────── rendering ───────────── */

  function filteredSorted() {
    const q = (searchEl.value || '').trim().toLowerCase();
    let list = servers.filter((s) => {
      if (filter === 'aloha' && !isAloha(s)) return false;
      if (filter === 'community' && isAloha(s)) return false;
      if (filter === 'active' && !(s.players_current > 0)) return false;
      if (q) {
        const hay = `${s.name} ${s.map} ${s.game_mode} ${s.country}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const byPlayers = (a, b) =>
      (b.players_current - a.players_current) ||
      (a.latency - b.latency) ||
      a.name.localeCompare(b.name);

    const sorters = {
      players: byPlayers,
      ping: (a, b) => (a.latency - b.latency) || byPlayers(a, b),
      name: (a, b) => a.name.localeCompare(b.name),
      map: (a, b) => (a.map || '').localeCompare(b.map || '') || byPlayers(a, b),
    };
    list.sort(sorters[sortEl.value] || byPlayers);
    return list;
  }

  function make(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  function renderRow(s) {
    const row = make('div', 'srv-row' + (s.players_current > 0 ? '' : ' is-empty'));
    row.setAttribute('role', 'row');
    row.tabIndex = 0;
    row.setAttribute('aria-label', `Join ${s.name}`);

    // Server name + badge
    const nameCell = make('div', 'srv-name-cell');
    const aloha = isAloha(s);
    nameCell.append(make('span', 'srv-badge' + (aloha ? ' is-aloha' : ''), aloha ? 'aloha.pk' : 'community'));
    nameCell.append(make('span', 'srv-name', s.name || 'Unnamed server'));
    row.append(nameCell);

    // Players
    const players = make('div', 'players');
    const num = make('span', 'players-num');
    const cur = make('b', '', String(s.players_current));
    const max = make('span', '', `/${s.players_max}`);
    num.append(cur, max);
    const bar = make('span', 'pbar');
    const fill = make('i');
    const pct = s.players_max > 0 ? Math.max(0, Math.min(100, (s.players_current / s.players_max) * 100)) : 0;
    fill.style.width = `${pct}%`;
    bar.append(fill);
    players.append(num, bar);
    row.append(players);

    // Map / mode / region / ping
    row.append(make('span', 'srv-map', s.map || '—'));
    row.append(make('span', 'srv-mode', s.game_mode || '—'));

    const region = make('span', 'srv-region');
    region.append(make('span', '', flagEmoji(s.country)));
    region.append(make('span', '', (s.country || '??').toUpperCase()));
    row.append(region);

    const ping = make('span', 'srv-ping', s.latency > 0 ? `${s.latency} ms` : '—');
    row.append(ping);

    const join = make('span', 'join-btn', 'Join →');
    row.append(join);

    row.addEventListener('click', () => goPlay(s.identifier, heroName.value));
    row.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); goPlay(s.identifier, heroName.value); }
    });

    return row;
  }

  function render() {
    const list = filteredSorted();
    rowsEl.replaceChildren();

    if (!servers.length) {
      const empty = make('div', 'srv-empty-state', loading ? 'Loading servers…' : 'No servers in the list right now. Try Refresh in a moment.');
      rowsEl.append(empty);
      return;
    }
    if (!list.length) {
      rowsEl.append(make('div', 'srv-empty-state', 'No servers match that filter. Try “All”.'));
      return;
    }
    const frag = document.createDocumentFragment();
    for (const s of list) frag.append(renderRow(s));
    rowsEl.append(frag);
  }

  function renderLoading() {
    rowsEl.replaceChildren();
    for (let i = 0; i < 5; i++) rowsEl.append(make('div', 'srv-skeleton'));
  }

  function renderError(message) {
    rowsEl.replaceChildren();
    const box = make('div', 'srv-error');
    box.append(make('strong', '', 'Could not load the server list'));
    box.append(make('span', '', message || 'The master list may be down. Try again in a moment.'));
    const btn = make('button', 'btn btn-small', 'Retry');
    btn.type = 'button';
    btn.style.marginTop = '14px';
    btn.addEventListener('click', () => loadServers(true));
    box.append(document.createElement('br'), btn);
    rowsEl.append(box);
  }

  function updateStats() {
    const totalPlayers = servers.reduce((sum, s) => sum + (s.players_current || 0), 0);
    statServers.textContent = servers.length ? String(servers.length) : '–';
    statPlayers.textContent = servers.length ? String(totalPlayers) : '–';

    if (lastFetched) {
      const secs = Math.max(0, Math.round((Date.now() - lastFetched) / 1000));
      lastUpdatedEl.textContent = secs < 5 ? 'updated just now' :
        secs < 60 ? `updated ${secs}s ago` : `updated ${Math.round(secs / 60)}m ago`;
    }
  }

  /* ───────────── data ───────────── */

  async function loadServers(manual = false, attempt = 1) {
    if (loading) return;
    loading = true;
    refreshBtn.disabled = true;
    refreshBtn.querySelector('.refresh-icon').classList.add('spinning');
    if (!servers.length) {
      renderLoading();
      if (attempt > 1) lastUpdatedEl.textContent = 'waking relay…';
    }

    try {
      const res = await fetch(`${API_BASE}/api/servers`, { headers: { Accept: 'application/json' }, cache: 'no-store' });
      if (!res.ok) throw new Error(`list responded ${res.status}`);
      const data = await res.json();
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
      updateStats();
      checkRelay();
      if (manual) toast(`Refreshed — ${servers.length} servers listed.`);
    } catch (err) {
      if (servers.length) {
        toast('Could not refresh the server list. Showing the last known list.', true);
      } else if (attempt < 8) {
        // Free cloud relays sleep when idle and take ~30-60s to wake.
        lastUpdatedEl.textContent = 'waking relay…';
        setTimeout(() => loadServers(false, attempt + 1), 3500);
        return;
      } else {
        renderError(err && err.message ? err.message : '');
      }
    } finally {
      loading = false;
      refreshBtn.disabled = false;
      refreshBtn.querySelector('.refresh-icon').classList.remove('spinning');
    }
  }

  async function checkRelay() {
    try {
      const res = await fetch(`${API_BASE}/healthz`, { cache: 'no-store' });
      if (!res.ok) throw new Error('bad status');
      const data = await res.json();
      if (!data.ok) throw new Error('not ok');
      relayPill.classList.add('is-online');
      relayPill.classList.remove('is-offline');
      const n = Number(data.sessions) || 0;
      relayText.textContent = `relay online${n ? ` · ${n} in game` : ''}`;
    } catch {
      relayPill.classList.add('is-offline');
      relayPill.classList.remove('is-online');
      relayText.textContent = 'relay unreachable';
    }
  }

  /* ───────────── events ───────────── */

  heroForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const name = validateName(heroName.value);
    if (!name) return;
    saveName(name);
    document.getElementById('servers').scrollIntoView({ behavior: 'smooth', block: 'start' });
    searchEl.focus({ preventScroll: true });
    toast(`Name saved: ${name}. Pick a server to join.`);
  });

  heroName.addEventListener('input', () => {
    heroName.classList.remove('invalid');
    const raw = cleanName(heroName.value);
    if (raw && !NAME_RE.test(raw)) {
      setHint('Use letters, numbers, spaces and _ - . [ ] ( ) only.', true);
    } else {
      setHint('1–31 characters: letters, numbers, space, underscore, dash or dot. Saved in this browser only.');
    }
  });

  heroName.addEventListener('blur', () => {
    const raw = cleanName(heroName.value);
    if (raw) heroName.value = raw;
  });

  quickForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const target = normalizeTarget(quickInput.value);
    if (!target) {
      quickInput.classList.add('invalid');
      toast('Type an address like aos://2172410698:32000 or 74.91.124.129:32000', true);
      return;
    }
    quickInput.classList.remove('invalid');
    goPlay(target, heroName.value);
  });

  quickInput.addEventListener('input', () => quickInput.classList.remove('invalid'));

  searchEl.addEventListener('input', render);
  sortEl.addEventListener('change', render);

  document.querySelectorAll('.chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      document.querySelectorAll('.chip').forEach((c) => c.classList.remove('is-active'));
      chip.classList.add('is-active');
      filter = chip.dataset.filter || 'all';
      render();
    });
  });

  refreshBtn.addEventListener('click', () => loadServers(true));

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') { loadServers(); checkRelay(); }
  });

  /* ───────────── boot ───────────── */

  const saved = getSavedName();
  if (saved) {
    heroName.value = saved;
    heroName.classList.remove('invalid');
  }

  renderLoading();
  loadServers();
  checkRelay();
  updateStats();

  refreshTimer = setInterval(() => {
    if (document.visibilityState === 'visible') { loadServers(); checkRelay(); updateStats(); }
  }, REFRESH_MS);

  // Keep "updated Xs ago" fresh without refetching.
  setInterval(updateStats, 1000);

  window.__aos = { loadServers, checkRelay, getServers: () => servers };
})();
