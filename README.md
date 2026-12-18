# aos.online — Ace of Spades 0.75 in the browser

A browser wrapper around [BetterSpades](https://github.com/xtreme8000/BetterSpades)
(the open-source Ace of Spades 0.75 client) compiled to WebAssembly with
Emscripten, plus a small relay that lets the browser client join real
**Build and Shoot / aloha.pk** servers over ENet/UDP.

No download, no install, no launcher — open `https://matesu.me/aos/` (a 1:1
recreation of the 2012 `ace-spades.com/play` page), type a name, and click a
server. The live Build and Shoot server list comes from
`services.buildandshoot.com`, every row is a real link to its `aos://`
identifier, and the WASM client launches right on top of the index page.

```
browser (WASM client)  ──WebSocket──▶  relay (Python)  ──ENet/UDP──▶  Build and Shoot server
        ▲                                   │
        └──────── HTTP static site ─────────┘
```

Browsers cannot open UDP sockets, so the relay opens a normal ENet connection
to the game server and bridges packets over a WebSocket to the client. The game
server sees an ordinary BetterSpades client.

## What's here

| Path | Purpose |
| --- | --- |
| `web/` | Static wrapper site (landing page, server browser, `/play` page) and compiled WASM client in `web/client/` |
| `relay/server.py` | WebSocket ↔ ENet relay, server-list proxy, health check, and static file server |
| `webspades/` | [rs-v/WebSpades](https://github.com/rs-v/WebSpades) source (BetterSpades WASM fork) with the `aos.online` patches |
| `patches/webspades-aos.patch` | Diff of our changes to WebSpades |
| `scripts/build-pages.sh` | Builds a static GitHub Pages bundle pointed at an external relay |
| `scripts/sync-client.sh` | Copies the built WASM client into `web/client/` |
| `scripts/dev.sh` | Runs the relay locally |
| `Dockerfile`, `fly.toml`, `deploy/` | Deployment files (Fly.io, Docker/VPS + Caddy/systemd) |

## Run locally

```bash
# one-time relay venv (pyenet's PyPI sdist lacks its enet submodule)
python3.12 -m venv relay/.venv
git clone --depth 1 --recursive https://github.com/piqueserver/pyenet.git relay/pyenet-src
relay/.venv/bin/pip install ./relay/pyenet-src aiohttp

# start (serves the site, server list proxy and /ws relay on :8080)
./scripts/dev.sh
# open http://127.0.0.1:8080/
```

Environment variables: `AOS_HOST` (default `0.0.0.0`), `AOS_PORT`/`PORT`
(default `8080`), `AOS_TRUST_PROXY=1` when behind Fly/Caddy/nginx,
`AOS_MAX_SESSIONS` (default `100`), `AOS_MAX_SESSIONS_PER_IP` (default `8`),
`AOS_CONNECT_TIMEOUT` (default `5` seconds for both ENet protocol versions),
`AOS_PRECONNECT_LIMIT` (default `24` concurrent handshakes),
`AOS_ALLOW_PRIVATE=1` only for testing against a local server,
`AOS_SERVERLIST_URL`, `AOS_LOG_LEVEL`, `AOS_ACCESS_LOG=1`.

The relay completes the ENet handshake with the game server *before* upgrading
the browser WebSocket. Unreachable, offline, or refusing servers therefore fail
the WebSocket upgrade (HTTP 502) instead of opening a socket that closes a few
seconds later; the client only reports "connected" after the game server sends
its first real AoS packet and the map has decompressed.

## What was changed in WebSpades (GPLv3)

1. `src/library_websocket.js`
   - `Module.WS_RELAY` rewrites `ws://<ip>:<port>/ws` to `<relay>?target=<ip>:<port>`.
   - `ws_recv` no longer silently truncates packets; reports close code/reason via `Module.AOS.onWsClose`.
2. `src/network.c`
   - `recv_buf` enlarged from 16 KB to a static 4 MB buffer. Real servers send
     map chunks of ~128 KB (not 8 KB), which previously made map decompression
     fail and left the world empty.
   - Map-chunk accumulation grows in 1 MB steps instead of a single step, so
     coalesced chunks no longer overflow the buffer. Hooks report map download
     progress and world readiness (`onConnecting`, `onMapStart`, `onMapProgress`,
     `onWorldReady`, `onMapError`, `onConnected`, `onDisconnected`).
   - `network_connect_sub` waits for the WebSocket upgrade (25 s) and then for
     the server's first real packet (10 s) before returning success, so the
     team-select HUD never appears on an empty, failing connection.
3. `src/main.c`
   - Emscripten arguments `argv[2]`=player name, `argv[3]`/`argv[4]`=viewport
     width/height, so the wrapper can launch straight into a server.
   - Hooks `window.AOS.onFailed` / `onConnected`.
4. `src/cameracontroller.c`
   - Team-select camera sits above the terrain at the map centre and looks
     across the map instead of the old fixed `y=79` transform, which could end
     up inside the terrain or render a glitched backdrop.
5. `src/CMakeLists.txt`
   - Removed a hard-coded third-party `gh-proxy.org` FetchContent prefix.

The full diff is in `patches/webspades-aos.patch`.

### Rebuild the WASM client

```bash
# Emscripten SDK (one-time)
git clone https://github.com/emscripten-core/emsdk.git emsdk
./emsdk/emsdk install latest && ./emsdk/emsdk activate latest

# build (the build dir is already configured in this workspace)
source emsdk/emsdk_env.sh
cd webspades/build-wasm && emmake make -j4 client
cd ../.. && ./scripts/sync-client.sh
```

Clean rebuild if needed:

```bash
source emsdk/emsdk_env.sh
cd webspades && ./build-wasm.sh    # includes -DCMAKE_POLICY_VERSION_MINIMUM=3.5 for CMake 4
```

`webspades/bsresources.zip` is required by the build (the CMake build extracts
the BetterSpades assets into the `.data` file).

## Deploying

The relay is the only stateful piece. **GitHub Pages cannot host it** (Pages is
static-only: no WebSockets, no UDP/ENet, no server code), so the site and relay
are split when using Pages.

### Option A — GitHub Pages (site) + a relay elsewhere (recommended for `9matesu`)

1. Deploy the relay somewhere with WebSockets (Fly.io example below, or any
   Docker VPS). You get a URL like `https://aos-relay.example.com` and
   `wss://aos-relay.example.com/ws`.
2. Build the static bundle pointed at that relay:

   ```bash
   ./scripts/build-pages.sh wss://aos-relay.example.com/ws https://aos-relay.example.com
   # -> dist/pages/ (index.html, play.html, assets/, client/, .nojekyll)
   ```

   `assets/config.js` in the bundle contains the relay URL and API base; the
   relay sends `Access-Control-Allow-Origin: *` on `/api/servers` and `/healthz`
   so the static site can read them cross-origin. The site uses only relative
   paths, so it works under a subpath such as `https://matesu.me/aos/` or
   `https://9matesu.github.io/aos/`.
3. Publish the contents of `dist/pages/`:
   - **Existing user site** (`9matesu/9matesu.github.io`, served at
     `https://matesu.me/`): copy the contents into an `aos/` subfolder and
     commit/push. The game will be at `https://matesu.me/aos/`.
   - **Dedicated project repo** (e.g. `9matesu/aos`): copy the contents into the
     repo root, enable **Settings → Pages → Deploy from branch `main` / root**;
     it will be at `https://9matesu.github.io/aos/`.
4. GitHub Pages serves `.wasm` with the right MIME type and the client is
   single-threaded (no COOP/COEP required), so the WASM build runs as-is.
   Note: the game page is `play.html` on static hosts (Pages has no rewrite
   rules); the relay host also accepts `/play`.

### Option B — Render free web service (relay) + GitHub Pages (site)

`render.yaml` is a Render Blueprint for the relay only (free plan).

1. Push this project to a GitHub repo (e.g. `9matesu/aos-online`).
2. Open `https://render.com/deploy?repo=https://github.com/9matesu/aos-online`
   (or Render dashboard → **New + → Blueprint**), sign in with GitHub, and
   apply the Blueprint.
3. The relay comes up at:
   - `https://aos-online-relay-9matesu.onrender.com`
   - `wss://aos-online-relay-9matesu.onrender.com/ws`

   If the service name is already taken Render will ask you to pick another;
   use that URL below.
4. Build the static GitHub Pages bundle pointed at the Render relay and copy
   it into the `aos/` folder of the `9matesu.github.io` repo:

   ```bash
   ./scripts/build-pages.sh \
     wss://aos-online-relay-9matesu.onrender.com/ws \
     https://aos-online-relay-9matesu.onrender.com
   # -> dist/pages/  ->  copy contents into 9matesu.github.io/aos/
   ```

5. Commit and push `9matesu.github.io`; the game is live at
   `https://matesu.me/aos/`.

Render's free tier sleeps the relay after 15 minutes without traffic and takes
~30–60 s to wake. The landing page automatically retries while waking, and
`play.html` calls `/healthz` with retries before loading the WASM client, so a
cold start shows "Waking the relay…" instead of failing. While anyone is in a
game the WebSocket traffic keeps the relay awake.

### Option C — Fly.io (relay + site in one container)

```bash
fly auth login
fly launch --no-deploy     # edit the app name in fly.toml first, or accept a generated one
fly deploy
```

`fly.toml` is ready: it sets `AOS_TRUST_PROXY=1`, forwards HTTP/WebSockets to
port 8080, and health-checks `/healthz`. After the first deploy you can use the
static-site bundle from Option A pointed at the Fly URL, or just serve the
built-in site from the Fly app.

### Option D — any Docker VPS

```bash
docker build -t aos-online .
docker run -d --name aos-relay --restart unless-stopped -p 127.0.0.1:8080:8080 \
  -e AOS_TRUST_PROXY=1 aos-online
```

Put Caddy (see `deploy/Caddyfile`) or nginx in front for HTTPS, and optionally
use `deploy/aos-relay.service` to run `relay/server.py` directly from
`/opt/aos.online`. Open TCP 443 only; the relay itself makes all outbound
UDP/ENet connections.

### Domain note

`aos.online` is already registered (GoDaddy, parked) — the deploy configs use
placeholder domains; point DNS for whichever hostname you own at the relay or
GitHub Pages. `aos.online` itself cannot be registered through this repo.

## Verified behaviour

Tested locally with headless Chrome 159 + SwiftShader against live servers
from `services.buildandshoot.com`:

- `/api/servers` returns every real entry from the community list (about
  40 servers at the time of writing), with local country flag images and a
  text fallback when a country code is unknown.
- Browser → relay → `[LS2] spaghetti and meatballs` (`66.135.15.57:32777`):
  connected, downloaded map chunks, map rendered behind the team-select screen,
  entered Blue team, full voxel world + minimap + HUD + chat rendered.
- Unreachable targets (e.g. `aos://192.0.2.1:32887` or a server that drops ENet
  handshakes) show an `UNREACHABLE` error card with Try again / Back to servers
  instead of a blue team-select screen. The same error card can be dismissed
  from the in-page overlay with Leave.
- Browser → relay → `aloha.pk pinpoint 24/7` (`74.91.124.129:32100`):
  ENet handshake + map data received.
- Static bundle served from a subpath (`/aos/`) with cross-origin relay:
  server list, join flow and map load all work.

Server compatibility caveats:

- Some servers in the public list are stale/offline, full, or silently drop
  ENet handshakes from some IP ranges. From the dev Mac's current IP, aloha's
  `32100` (pinpoint) answers ENet, while `32000` (babel) and `32020` (arena)
  do not, even though babel appears in the list. A relay on a clean hosting IP
  may behave differently; always check `/healthz` and try another server.
- The list is provided by the community (`services.buildandshoot.com`); some
  entries are modded or require clients/settings BetterSpades 0.75 does not have.

## License & attribution

BetterSpades and WebSpades are free software under the **GNU GPL v3** (see
`LICENSE`). The relay and wrapper code in this repository are provided under
the same license. Screenshots in `web/assets/screens/` are from the BetterSpades
project docs. Ace of Spades was created by Ben Aksoy; this is a fan-made,
non-commercial project, not affiliated with or endorsed by Jagex or the
original game's rights holders. No original retail game files are included.
