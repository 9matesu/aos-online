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
  const loaderTips = $('loaderTips');
  const loaderActions = $('loaderActions');
  const progressWrap = $('progressWrap');
  const progressFill = $('progressFill');
  const retryBtn = $('retryBtn');
  const fsBtn = $('fsBtn');
  const serverLabel = $('serverLabel');
  const stage = $('stage');

  let connected = false;
  let showingError = false;
  let everStarted = false;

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

  function showError(title, detail, badge = 'FAILED') {
    if (showingError) return;
    showingError = true;
    loader.classList.remove('is-hidden');
    loader.classList.add('is-error');
    setBadge(badge, 'error');
    loaderTitle.textContent = title;
    loaderStatus.textContent = detail || '';
    loaderStatus.style.color = 'var(--muted)';
    loaderActions.hidden = false;
    progressWrap.hidden = true;
    loaderTips.hidden = true;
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
      progressWrap.classList.remove('is-indeterminate');
      progressFill.style.width = `${pct}%`;
      loaderStatus.textContent = pct >= 100 ? 'Starting the engine…' : `Loading game data… ${pct}%`;
    } else if (/Running/i.test(text)) {
      loaderStatus.textContent = 'Starting the engine…';
    } else if (/Downloading/i.test(text)) {
      loaderStatus.textContent = text;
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
    showError('No server selected', 'Go back to the server browser and pick a server to join.', 'NO TARGET');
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

  /* ───────────── WebGL preflight ───────────── */

  try {
    const probe = document.createElement('canvas');
    const gl = probe.getContext('webgl2') || probe.getContext('webgl');
    if (!gl) {
      showError('WebGL is not available',
        'This browser or device cannot create a WebGL context. Try a recent Chrome, Safari, Firefox or Edge with hardware acceleration enabled.', 'NO WEBGL');
      return;
    }
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  } catch {
    showError('WebGL is not available', 'Try a recent desktop browser with hardware acceleration enabled.', 'NO WEBGL');
    return;
  }

  /* ───────────── client hooks ───────────── */

  window.AOS = {
    onConnected() {
      if (connected) return;
      connected = true;
      everStarted = true;
      setBadge('CONNECTED', 'ok');
      loaderStatus.textContent = 'Connected. Loading the world…';
      progressFill.style.width = '100%';
      hideLoader();
      canvas.focus({ preventScroll: true });
    },
    onFailed() {
      showError('Could not connect', 'The server did not answer. It may be offline, full, or refusing connections right now. Try another server or try again.', 'NO RESPONSE');
    },
    onDisconnected() {
      if (showingError) return;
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
          ? `Could not reach the game server (${reason}). It may be full, offline, or blocking browser clients.`
          : 'Could not reach the game server. It may be full, offline, or blocking browser clients.';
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
        progressWrap.classList.add('is-indeterminate');
        loaderStatus.textContent = 'Fetching game files…';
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
    if (!connected && !showingError) {
      console.error(e.error || e.message);
    }
  });
  window.addEventListener('unhandledrejection', (e) => {
    if (!connected && !showingError) console.error(e.reason);
  });

  /* ───────────── boot the WASM client ───────────── */

  progressWrap.classList.add('is-indeterminate');
  if (apiBase) {
    setBadge('STARTING');
    loaderStatus.textContent = 'Waking the relay…';
  }

  // A tiny delay lets the loader paint before the heavy script starts downloading.
  requestAnimationFrame(async () => {
    if (apiBase && !(await wakeRelay())) {
      showError('Could not reach the relay', 'The relay did not respond. Wait a moment and press Try again.', 'NO RELAY');
      return;
    }
    const script = document.createElement('script');
    script.src = 'client/client.js';
    script.onerror = () => showError('Could not load the game', 'The client files could not be fetched. Check your connection and reload.', 'LOAD ERROR');
    document.body.appendChild(script);
  });
})();
