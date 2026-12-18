/* aos.online — browser game page: wires the wrapper UI to the BetterSpades WASM client */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const BUILD = '20261218c';

  const canvas = $('canvas');
  const loader = $('loader');
  const loaderBadge = $('loaderBadge');
  const loaderTitle = $('loaderTitle');
  const loaderServer = $('loaderServer');
  const loaderStatus = $('loaderStatus');
  const loaderActions = $('loaderActions');
  const progressWrap = $('progressWrap');
  const progressFill = $('progressFill');
  const retryBtn = $('retryBtn');

  let connected = false;
  let worldReady = false;
  let showingError = false;
  let everStarted = false;
  let mapTimer = 0;

  /* ───────────── helpers ───────────── */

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

  function cleanName(raw) {
    return String(raw || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 31);
  }

  function setBadge(text, kind) {
    loaderBadge.textContent = text;
    loaderBadge.className = 'loader-badge' + (kind ? ` is-${kind}` : '');
  }

  function setProgress(pct, { indeterminate = false } = {}) {
    progressWrap.hidden = false;
    progressWrap.classList.toggle('is-indeterminate', indeterminate);
    progressFill.style.width = indeterminate ? '' : `${Math.max(0, Math.min(100, pct))}%`;
  }

  // Make sure the game iframe owns keyboard focus after any click on the stage.
  document.addEventListener('pointerdown', () => {
    try { window.focus(); } catch { /* ignore */ }
    if (document.activeElement !== canvas) {
      try { canvas.focus({ preventScroll: true }); } catch { /* ignore */ }
    }
  }, true);

  function showError(title, detail, badge = 'FAILED') {
    if (showingError) return;
    showingError = true;
    clearTimeout(mapTimer);
    loader.classList.remove('is-hidden');
    loader.classList.add('is-error');
    setBadge(badge, 'error');
    loaderTitle.textContent = title;
    loaderStatus.textContent = detail || '';
    loaderStatus.style.color = 'var(--muted)';
    loaderActions.hidden = false;
    progressWrap.hidden = true;
    loaderServer.hidden = true;
    document.title = 'Disconnected · aos.online';
  }

  function hideLoader() {
    loader.classList.add('is-hidden');
  }

  function parseStatus(text) {
    if (!text) return;
    const m = /\((\d+)\s*\/\s*(\d+)\)/.exec(text);
    if (m) {
      const pct = Math.min(100, Math.round((Number(m[1]) / Number(m[2])) * 100));
      setProgress(pct);
      loaderStatus.textContent = pct >= 100 ? 'Starting the engine…' : `Loading game data… ${pct}%`;
    } else if (/Running/i.test(text)) {
      loaderStatus.textContent = 'Starting the engine…';
    } else {
      loaderStatus.textContent = text;
    }
  }

  /* ───────────── params ───────────── */

  const params = new URLSearchParams(location.search);
  const target = normalizeTarget(params.get('server'));
  const playerName = cleanName(params.get('name')) || 'Player';

  // Embedded in an overlay on the index page (click a server on /aos/): "Leave"
  // asks the parent page to close the overlay instead of navigating the iframe.
  const EMBED = params.get('embed') === '1' && window.parent !== window;
  function leaveGame(e) {
    if (e) e.preventDefault();
    if (EMBED) window.parent.postMessage({ type: 'aos:leave' }, location.origin);
    else window.location.assign('./');
  }
  const leaveBtn = $('leaveBtn');
  if (leaveBtn) leaveBtn.addEventListener('click', leaveGame);
  const backBtn = $('backBtn');
  if (backBtn) backBtn.addEventListener('click', leaveGame);
  if (EMBED) document.documentElement.classList.add('is-embed');

  const CFG = window.AOS_CONFIG || {};
  const relayParam = params.get('relay');
  const relayPool = [];

  function addRelay(ws, api) {
    ws = String(ws || '').trim();
    if (!/^wss?:\/\//i.test(ws)) return;
    api = String(api || '').trim().replace(/\/+$/, '');
    if (relayPool.some((p) => p.ws === ws)) return;
    relayPool.push({ ws, api });
  }

  // A specific relay in the URL wins; then the configured primary, then the
  // fallbacks (one per region). This lets one region cover servers that
  // silently drop another region's egress IP.
  if (relayParam) addRelay(relayParam, CFG.apiBase);
  addRelay(CFG.relayUrl, CFG.apiBase);
  const fbWs = Array.isArray(CFG.relayFallbacks) ? CFG.relayFallbacks : [];
  const fbApi = Array.isArray(CFG.apiFallbacks) ? CFG.apiFallbacks : [];
  for (let i = 0; i < fbWs.length; i++) addRelay(fbWs[i], fbApi[i] || CFG.apiBase);
  if (!relayPool.length) {
    addRelay(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`, location.origin);
  }

  const hasHostedRelay = relayPool.some((p) => p.api);

  async function relayHealth(api, timeout = 20000) {
    if (!api) return { ok: true, sessions: 0 };
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeout);
      const res = await fetch(`${api}/healthz`, { cache: 'no-store', signal: ctrl.signal });
      clearTimeout(timer);
      if (!res.ok) return { ok: false, sessions: 0 };
      const data = await res.json().catch(() => ({}));
      return { ok: true, sessions: Number(data.sessions) || 0 };
    } catch {
      return { ok: false, sessions: 0 };
    }
  }

  // Free cloud relays sleep when idle and can take 30-60 s to wake. Wake every
  // region up front, then prefer the least-loaded healthy one.
  async function wakeRelay() {
    if (!hasHostedRelay) return true;
    const started = Date.now();
    const deadline = started + 120000;
    let round = 0;
    let anyAwake = false;
    while (Date.now() < deadline) {
      round++;
      const results = await Promise.all(relayPool.map((p) => relayHealth(p.api)));
      anyAwake = results.some((r) => r.ok);
      if (anyAwake) {
        const order = relayPool.map((p, i) => ({ p, r: results[i] }));
        order.sort((a, b) => {
          if (a.r.ok !== b.r.ok) return a.r.ok ? -1 : 1;
          return (a.r.sessions || 0) - (b.r.sessions || 0);
        });
        relayPool.splice(0, relayPool.length, ...order.map((o) => o.p));
        const healthy = results.filter((r) => r.ok).length;
        if (healthy === results.length) return true;
        // Start once at least two regions are awake; additional regions keep
        // waking in the background of the page load (the list is static, so
        // only the first usable region matters for this session).
        if (healthy >= 2 && Date.now() - started > 45000) return true;
        if (Date.now() > deadline - 20000) return healthy > 0;
      }
      loaderStatus.textContent = `Waking the relay… (${round})`;
      await new Promise((resolve) => setTimeout(resolve, 2500));
    }
    return anyAwake;
  }

  function applyRelayPool() {
    // Reuse the region that worked last time for this server so players do
    // not repeat failed attempts against regions that block its host.
    try {
      const saved = sessionStorage.getItem(`aos.relay.${target}`);
      const i = saved ? relayPool.findIndex((p) => p.ws === saved) : -1;
      if (i > 0) relayPool.unshift(relayPool.splice(i, 1)[0]);
    } catch { /* storage unavailable */ }
    if (!window.Module) return;
    window.Module.WS_RELAY = relayPool[0].ws;
    window.Module.WS_RELAYS = relayPool.map((p) => p.ws);
  }

  retryBtn.addEventListener('click', () => location.reload());

  if (!target) {
    loaderServer.hidden = true;
    showError('No server selected', 'Pick a server from the list.', 'NO TARGET');
    return;
  }

  const displayTarget = target.slice(6);
  loaderServer.textContent = displayTarget;
  document.title = `${displayTarget} · aos.online`;

  /* ───────────── WebGL preflight / context loss ───────────── */

  try {
    const probe = document.createElement('canvas');
    const gl = probe.getContext('webgl2') || probe.getContext('webgl');
    if (!gl) {
      showError('WebGL is not available',
        'Use a desktop browser with hardware acceleration enabled.', 'NO WEBGL');
      return;
    }
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  } catch {
    showError('WebGL is not available', 'Use a desktop browser with hardware acceleration enabled.', 'NO WEBGL');
    return;
  }

  canvas.addEventListener('webglcontextlost', (e) => {
    e.preventDefault();
    showError('Graphics context lost', 'The browser dropped WebGL (GPU reset or too many tabs). Press Try again.', 'GPU LOST');
  });

  /* ───────────── client hooks ───────────── */

  window.AOS = {
    onConnecting() {
      if (showingError) return;
      setBadge('CONNECTING');
      loaderTitle.textContent = 'Connecting to the server';
      loaderStatus.textContent = 'Contacting server…';
      setProgress(0, { indeterminate: true });
    },
    onConnected() {
      if (connected) return;
      connected = true;
      everStarted = true;
      try {
        const used = window.Module && window.Module._ws_relay_used;
        if (used) sessionStorage.setItem(`aos.relay.${target}`, String(used).split('?')[0]);
      } catch { /* storage unavailable */ }
      if (worldReady) return;
      setBadge('CONNECTED', 'ok');
      loaderTitle.textContent = 'Connected';
      loaderStatus.textContent = 'Waiting for map data…';
      setProgress(0, { indeterminate: true });
      // If the server never delivers map data, tell the player instead of
      // leaving them on a blank screen.
      clearTimeout(mapTimer);
      mapTimer = setTimeout(() => {
        if (!worldReady && !showingError) {
          showError('Map did not load', 'The server did not send the map in time. Press Try again or pick another server.', 'MAP TIMEOUT');
        }
      }, 25000);
    },
    onMapStart() {
      if (showingError) return;
      setBadge('MAP', 'ok');
      loaderTitle.textContent = 'Loading the world';
      loaderStatus.textContent = 'Downloading map…';
      setProgress(0);
    },
    onMapProgress(loaded, total) {
      if (showingError || worldReady) return;
      if (total > 0) {
        const pct = Math.min(99, Math.floor((loaded / total) * 100));
        setProgress(pct);
        setBadge(`MAP ${pct}%`, 'ok');
        loaderStatus.textContent = `Downloading map… ${pct}%`;
      } else {
        setProgress(0, { indeterminate: true });
        loaderStatus.textContent = 'Downloading map…';
      }
    },
    onWorldReady() {
      if (showingError) return;
      worldReady = true;
      everStarted = true;
      clearTimeout(mapTimer);
      setBadge('READY', 'ok');
      setProgress(100);
      loaderStatus.textContent = 'Entering the game…';
      hideLoader();
      try { window.focus(); } catch { /* ignore */ }
      try { canvas.focus({ preventScroll: true }); } catch { /* ignore */ }
    },
    onMapError() {
      showError('Could not load the map', 'The server sent map data that could not be read. Try another server.', 'MAP ERROR');
    },
    onFailed() {
      showError('Could not connect', 'The server did not answer. It may be offline, full, or blocking connections.', 'UNREACHABLE');
    },
    onDisconnected() {
      if (showingError || !everStarted) return;
      // The close handler normally reports a nicer reason; this is the fallback.
      showError('Disconnected', 'The connection to the server was lost.', 'DISCONNECTED');
    },
    onWsClose(code, reason) {
      if (showingError) return;
      if (!everStarted) return; // never got off the ground; onFailed handles it
      let title = 'Disconnected';
      let detail = reason ? `The server closed the connection: ${reason}.` : 'The connection to the server was lost.';
      if (code === 1011 || code === 1006) {
        title = 'Could not connect';
        detail = reason
          ? `Could not reach the game server (${reason}).`
          : 'Could not reach the game server. It may be full, offline, or blocking connections.';
        setBadge('FAILED', 'error');
      } else {
        setBadge('DISCONNECTED', 'error');
      }
      showError(title, detail);
    },
  };

  window.Module = {
    arguments: ['-' + target, playerName, String(viewportWidth()), String(viewportHeight())],
    WS_RELAY: relayPool[0].ws,
    WS_RELAYS: relayPool.map((p) => p.ws),
    canvas,
    print(text) {
      if (text) console.log('[betterspades]', text);
    },
    printErr(text) {
      if (text) console.warn('[betterspades]', text);
    },
    setStatus: parseStatus,
    monitorRunDependencies(left) {
      if (left > 0) {
        setProgress(0, { indeterminate: true });
        loaderStatus.textContent = 'Loading game files…';
      }
    },
    onAbort(what) {
      showError('The game could not start', typeof what === 'string' ? what : 'The WebAssembly runtime aborted. Reload to try again.', 'CRASHED');
    },
    locateFile(path) {
      return `client/${path}?v=${BUILD}`;
    },
  };

  function viewportWidth() {
    return Math.max(640, Math.min(1920, Math.round(window.innerWidth || 1280)));
  }
  function viewportHeight() {
    return Math.max(360, Math.min(1080, Math.round(window.innerHeight || 720)));
  }

  window.addEventListener('error', (e) => {
    if (!connected && !showingError) console.error(e.error || e.message);
  });
  window.addEventListener('unhandledrejection', (e) => {
    if (!connected && !showingError) console.error(e.reason);
  });

  /* ───────────── boot the WASM client ───────────── */

  loaderTitle.textContent = 'Starting the game';
  setProgress(0, { indeterminate: true });
  if (hasHostedRelay) {
    setBadge('STARTING');
    loaderStatus.textContent = 'Waking the relay…';
  }

  // A tiny delay lets the loader paint before the heavy script starts downloading.
  requestAnimationFrame(async () => {
    if (hasHostedRelay && !(await wakeRelay())) {
      showError('Could not reach the relay', 'The relay did not respond. Press Try again.', 'NO RELAY');
      return;
    }
    applyRelayPool();
    const script = document.createElement('script');
    script.src = `client/client.js?v=${BUILD}`;
    script.onerror = () => showError('Could not load the game', 'The client files could not be fetched. Reload to try again.', 'LOAD ERROR');
    document.body.appendChild(script);
  });
})();
