/* aos.online — browser game page: wires the wrapper UI to the BetterSpades WASM client */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);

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
  const fsBtn = $('fsBtn');
  const serverLabel = $('serverLabel');
  const stage = $('stage');
  const joinHint = $('joinHint');
  const joinHintTitle = $('joinHintTitle');
  const joinHintText = $('joinHintText');
  const joinHintClose = $('joinHintClose');

  let connected = false;
  let worldReady = false;
  let showingError = false;
  let everStarted = false;
  let mapTimer = 0;
  let hintShown = false;
  let hintStep = 0; // 0 = team select, 1 = weapon select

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

  function hideJoinHint() {
    joinHint.hidden = true;
  }

  function showJoinHint() {
    if (showingError || hintShown) return;
    hintShown = true;
    hintStep = 0;
    joinHint.classList.remove('is-weapon');
    joinHintTitle.textContent = 'Join a team';
    joinHintText.innerHTML = 'Click the game to capture the mouse, then press <kbd>1</kbd> for Blue or <kbd>2</kbd> for Green (<kbd>3</kbd> spectates). Press <kbd>1</kbd>, <kbd>2</kbd> or <kbd>3</kbd> again to pick a weapon and spawn.';
    joinHint.hidden = false;
  }

  joinHintClose.addEventListener('click', hideJoinHint);

  // Advance the hint as the player picks team -> weapon, then hide it.
  window.addEventListener('keydown', (e) => {
    if (joinHint.hidden || e.ctrlKey || e.metaKey || e.altKey) return;
    const key = e.key;
    if (key !== '1' && key !== '2' && key !== '3') return;
    if (key === '3' && hintStep === 0) { hideJoinHint(); return; }
    if (hintStep === 0) {
      hintStep = 1;
      joinHint.classList.add('is-weapon');
      joinHintTitle.textContent = 'Pick a weapon';
      joinHintText.innerHTML = 'Press <kbd>1</kbd> for rifle, <kbd>2</kbd> for SMG or <kbd>3</kbd> for shotgun to spawn.';
      return;
    }
    hideJoinHint();
  }, true);

  // Make sure the game iframe owns keyboard focus after any click on the stage.
  document.addEventListener('pointerdown', (e) => {
    if (e.target === joinHintClose) return;
    try { window.focus(); } catch { /* ignore */ }
    if (e.target === canvas) {
      try { canvas.focus({ preventScroll: true }); } catch { /* ignore */ }
    }
  }, true);

  function showError(title, detail, badge = 'FAILED') {
    if (showingError) return;
    showingError = true;
    hideJoinHint();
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
  const apiBase = String(CFG.apiBase || '').replace(/\/+$/, '');
  const relayParam = params.get('relay');
  let relay = relayParam;
  if (!relay || !/^wss?:\/\//i.test(relay)) relay = CFG.relayUrl || '';
  if (!relay || !/^wss?:\/\//i.test(relay)) {
    relay = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
  }

  // Free cloud relays (Render free tier) sleep when idle; wake before playing.
  async function wakeRelay() {
    const deadline = Date.now() + 75000;
    let attempt = 0;
    while (Date.now() < deadline) {
      attempt++;
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 25000);
        const res = await fetch(`${apiBase}/healthz`, { cache: 'no-store', signal: ctrl.signal });
        clearTimeout(timer);
        if (res.ok) return true;
      } catch { /* relay still waking */ }
      loaderStatus.textContent = `Waking the relay… (${attempt})`;
      await new Promise((resolve) => setTimeout(resolve, 2500));
    }
    return false;
  }

  retryBtn.addEventListener('click', () => location.reload());

  if (!target) {
    loaderServer.hidden = true;
    showError('No server selected', 'Pick a server from the list.', 'NO TARGET');
    return;
  }

  const displayTarget = target.slice(6);
  loaderServer.textContent = displayTarget;
  serverLabel.textContent = displayTarget;
  document.title = `${displayTarget} · aos.online`;

  /* ───────────── fullscreen ───────────── */

  function updateFsLabel() {
    const on = Boolean(document.fullscreenElement);
    fsBtn.innerHTML = on ? '⛶ <span>Exit fullscreen</span>' : '⛶ <span>Fullscreen</span>';
    fsBtn.title = on ? 'Exit fullscreen' : 'Enter fullscreen';
  }
  fsBtn.addEventListener('click', async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await stage.requestFullscreen({ navigationUI: 'hide' });
    } catch { /* denied — not important */ }
  });
  document.addEventListener('fullscreenchange', updateFsLabel);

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
      showJoinHint();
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
    WS_RELAY: relay,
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
      return `client/${path}`;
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
  if (apiBase) {
    setBadge('STARTING');
    loaderStatus.textContent = 'Waking the relay…';
  }

  // A tiny delay lets the loader paint before the heavy script starts downloading.
  requestAnimationFrame(async () => {
    if (apiBase && !(await wakeRelay())) {
      showError('Could not reach the relay', 'The relay did not respond. Press Try again.', 'NO RELAY');
      return;
    }
    const script = document.createElement('script');
    script.src = 'client/client.js';
    script.onerror = () => showError('Could not load the game', 'The client files could not be fetched. Reload to try again.', 'LOAD ERROR');
    document.body.appendChild(script);
  });
})();
