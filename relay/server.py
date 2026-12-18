"""
aos.online relay
================

Bridges the browser (BetterSpades/WASM) WebSocket transport to the real
Ace of Spades protocol spoken over ENet/UDP by stock piqueserver-style
servers (aloha.pk, buildandshoot, ...).

    browser  --WebSocket-->  relay  --ENet/UDP-->  game server

The WASM client sends *bare* AoS packets (packet id + payload) over the
WebSocket.  On this side we act as a normal ENet client: we perform the
ENet handshake/version negotiation, wrap every WebSocket frame in a
reliable ENet packet and forward every received ENet packet back as one
WebSocket frame.

The same process also serves the static wrapper site (web/).
"""

from __future__ import annotations

import asyncio
import ipaddress
import logging
import mimetypes
import os
import re
import socket
import time
from pathlib import Path

import enet
from aiohttp import ClientSession, ClientTimeout, WSMsgType, web

logging.basicConfig(
    level=os.environ.get("AOS_LOG_LEVEL", "INFO").upper(),
    format="%(asctime)s %(levelname)-7s %(message)s",
)
log = logging.getLogger("aos.relay")

# --------------------------------------------------------------------------
# Configuration
# --------------------------------------------------------------------------

ROOT = Path(__file__).resolve().parent.parent
WEB_DIR = Path(os.environ.get("AOS_WEB_DIR", ROOT / "web"))
CLIENT_DIR = WEB_DIR / "client"

HOST = os.environ.get("AOS_HOST", "0.0.0.0")
PORT = int(os.environ.get("AOS_PORT", os.environ.get("PORT", "8080")))

# Public server list (same one BetterSpades' native server browser uses).
SERVERLIST_URL = os.environ.get(
    "AOS_SERVERLIST_URL", "https://services.buildandshoot.com/serverlist.json"
)
SERVERLIST_TTL = float(os.environ.get("AOS_SERVERLIST_TTL", "10"))

VERSION_075 = 3
VERSION_076 = 4

CONNECT_TIMEOUT = float(os.environ.get("AOS_CONNECT_TIMEOUT", "6"))
FIRST_PACKET_TIMEOUT = float(os.environ.get("AOS_FIRST_PACKET_TIMEOUT", "3"))
MAX_SESSIONS = int(os.environ.get("AOS_MAX_SESSIONS", "150"))
MAX_SESSIONS_PER_IP = int(os.environ.get("AOS_MAX_SESSIONS_PER_IP", "20"))
ALLOW_PRIVATE_TARGETS = os.environ.get("AOS_ALLOW_PRIVATE", "0") == "1"
WS_HEARTBEAT = float(os.environ.get("AOS_WS_HEARTBEAT", "25"))
PRECONNECT_LIMIT = int(os.environ.get("AOS_PRECONNECT_LIMIT", "48"))

DISCONNECT_REASONS = {
    1: "Banned",
    2: "Connection limit",
    3: "Wrong protocol",
    4: "Server full",
    5: "Server shutdown",
    10: "Kicked",
    20: "Invalid name",
}

# --------------------------------------------------------------------------
# State
# --------------------------------------------------------------------------

sessions: "set[RelaySession]" = set()
sessions_by_ip: dict[str, int] = {}
serverlist_cache: dict = {"data": None, "at": 0.0}
serverlist_lock = asyncio.Lock()
http_client: ClientSession | None = None
preconnecting = 0


# --------------------------------------------------------------------------
# Target parsing / SSRF guards
# --------------------------------------------------------------------------


class TargetError(ValueError):
    pass


def parse_target(raw: str) -> tuple[str, int]:
    """Accept ``aos://<ip>:<port>``, ``<ip>:<port>`` or ``<host>``."""
    raw = (raw or "").strip()
    if raw.lower().startswith("aos://"):
        raw = raw[6:]
    # Strip anything after a path/query (e.g. "1.2.3.4:32887/ws").
    raw = raw.split("/", 1)[0]

    if raw.startswith("["):  # [v6]:port (IPv6 is not supported by ENet here)
        raise TargetError("IPv6 targets are not supported")

    if ":" in raw:
        host, _, port_s = raw.rpartition(":")
        try:
            port = int(port_s)
        except ValueError as exc:
            raise TargetError("invalid port") from exc
    else:
        host, port = raw, 32887

    if not host or not (1 <= port <= 65535):
        raise TargetError("invalid target address")

    # Numeric AoS identifier (aos://<uint32>:<port>, little-endian IP).
    if re.fullmatch(r"\d+", host):
        n = int(host) & 0xFFFFFFFF
        host = f"{n & 255}.{(n >> 8) & 255}.{(n >> 16) & 255}.{(n >> 24) & 255}"

    return host, port


async def resolve_target(host: str, port: int) -> tuple[str, int]:
    """Resolve to an IPv4 address and refuse obviously unsafe targets."""
    loop = asyncio.get_running_loop()
    try:
        infos = await loop.getaddrinfo(
            host, port, family=socket.AF_INET, type=socket.SOCK_DGRAM
        )
    except socket.gaierror as exc:
        raise TargetError("unknown host") from exc
    if not infos:
        raise TargetError("unknown host")
    ip = infos[0][4][0]

    if not ALLOW_PRIVATE_TARGETS:
        addr = ipaddress.ip_address(ip)
        if (
            addr.is_private
            or addr.is_loopback
            or addr.is_link_local
            or addr.is_multicast
            or addr.is_reserved
            or addr.is_unspecified
        ):
            raise TargetError("target address not allowed")

    return ip, port


async def connect_enet(ip: str, port: int, loop) -> tuple[enet.Host, enet.Peer, list[bytes]]:
    """Perform the ENet handshake before the browser WebSocket is accepted.

    A WebSocket that opened while the target was still being contacted made
    the WASM client think it was already in-game; players then sat on the
    team-select screen with no map until the relay timed out and closed the
    socket.  Connecting first lets the HTTP upgrade fail cleanly instead
    (empty server, blocked port, dead host, ...), exactly like the native
    client.

    Both protocol versions are tried, mirroring the native BetterSpades
    client (0.75 then 0.76).
    """
    last_error = "server unreachable"
    overall_deadline = loop.time() + CONNECT_TIMEOUT
    per_version = CONNECT_TIMEOUT / 2.0
    for version in (VERSION_075, VERSION_076):
        host = enet.Host(None, 1, 2, 0, 0)
        # BetterSpades/piqueserver negotiate ENet's range-coder compression.
        # Without this, servers that compress the CONNECT/VERIFY_CONNECT
        # handshake (piqueserver does) look unreachable even though they reply.
        try:
            host.compress_with_range_coder()
        except Exception:  # noqa: BLE001
            log.debug("range coder unavailable", exc_info=True)
        addr = enet.Address(ip.encode("ascii"), port)
        peer = host.connect(addr, 1, version)
        if peer is None:
            del host
            continue
        pending: list[bytes] = []
        deadline = min(loop.time() + per_version, overall_deadline)
        ok = False
        connected = False
        first_packet_deadline = 0.0
        silent = False
        try:
            while loop.time() < deadline:
                ev = host.service(0)
                etype = ev.type
                if etype == enet.EVENT_TYPE_CONNECT:
                    connected = True
                    first_packet_deadline = min(
                        loop.time() + FIRST_PACKET_TIMEOUT, overall_deadline
                    )
                if etype == enet.EVENT_TYPE_DISCONNECT:
                    last_error = f"server refused connection (protocol {version})"
                    break
                if etype == enet.EVENT_TYPE_RECEIVE:
                    # Keep anything that raced in before the upgrade.
                    pending.append(bytes(ev.packet.data))
                    if connected:
                        ok = True
                        break
                if connected and loop.time() >= first_packet_deadline:
                    # ENet answered but the game server never sent its first
                    # AoS packet. Treat it as unreachable so the browser can
                    # fall back to another relay region instead of waiting
                    # ten seconds on a blank screen.
                    last_error = "server accepted the connection but sent no game data"
                    silent = True
                    break
                await asyncio.sleep(0.002)
            else:
                if connected:
                    last_error = "server accepted the connection but sent no game data"
                    silent = True
                else:
                    last_error = "server did not answer"
        except asyncio.CancelledError:
            try:
                peer.reset()
            except Exception:  # noqa: BLE001
                pass
            del host
            raise
        except Exception:  # noqa: BLE001
            last_error = "connect error"
            log.debug("enet connect attempt failed for %s:%s", ip, port, exc_info=True)
        if ok:
            return host, peer, pending
        if silent:
            try:
                peer.reset()
            except Exception:  # noqa: BLE001
                pass
            del host
            break
        try:
            peer.reset()
        except Exception:  # noqa: BLE001
            pass
        del host
    raise TargetError(last_error)


# --------------------------------------------------------------------------
# Relay session
# --------------------------------------------------------------------------


class RelaySession:
    def __init__(
        self,
        ws: web.WebSocketResponse,
        client_ip: str,
        target: str,
        *,
        host: enet.Host | None = None,
        peer: enet.Peer | None = None,
        pending: list[bytes] | None = None,
        target_addr: tuple[str, int] | None = None,
    ):
        self.ws = ws
        self.client_ip = client_ip
        self.target = target
        self.host = host
        self.peer = peer
        self.pending = pending or []
        self.preconnected = host is not None and peer is not None
        self.target_addr = target_addr
        self.connected = False
        self.closed = False
        self.bytes_up = 0
        self.bytes_down = 0
        self.packets_up = 0
        self.packets_down = 0

    # -- lifecycle ---------------------------------------------------------

    async def run(self) -> None:
        loop = asyncio.get_running_loop()
        try:
            if self.preconnected:
                ip, port = self.target_addr or (self.target, 0)
                self.connected = True
            else:
                host_s, port = parse_target(self.target)
                ip, port = await resolve_target(host_s, port)
                try:
                    self.host, self.peer, self.pending = await connect_enet(ip, port, loop)
                except TargetError:
                    log.info("connect failed  %s:%s  from %s", ip, port, self.client_ip)
                    await self._safe_close(1011, "server unreachable")
                    return
                self.connected = True

            log.info("session open    %s:%s  from %s", ip, port, self.client_ip)

            sender = asyncio.create_task(self._ws_to_enet())
            receiver = asyncio.create_task(self._enet_to_ws())
            done, pending = await asyncio.wait(
                {sender, receiver}, return_when=asyncio.FIRST_COMPLETED
            )
            for task in pending:
                task.cancel()
            for task in done:
                try:
                    task.result()
                except asyncio.CancelledError:
                    pass
                except Exception:  # noqa: BLE001
                    log.exception("session task crashed")
        except TargetError as exc:
            await self._safe_close(1008, str(exc))
        except Exception:  # noqa: BLE001
            log.exception("relay session failed")
            await self._safe_close(1011, "relay error")
        finally:
            await self._cleanup(loop)

    async def _ws_to_enet(self) -> None:
        try:
            async for msg in self.ws:
                if msg.type == WSMsgType.BINARY:
                    data = msg.data
                    if not data or self.peer is None:
                        continue
                    try:
                        self.peer.send(
                            0, enet.Packet(data, enet.PACKET_FLAG_RELIABLE)
                        )
                        self.host.flush()
                    except Exception:  # noqa: BLE001
                        log.debug("peer send failed", exc_info=True)
                        return
                    self.bytes_up += len(data)
                    self.packets_up += 1
                elif msg.type == WSMsgType.ERROR:
                    return
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001
            log.debug("ws_to_enet ended", exc_info=True)

    async def _enet_to_ws(self) -> None:
        # Forward packets that were already read during the pre-WebSocket
        # ENet handshake before servicing new ones.
        for data in self.pending:
            self.bytes_down += len(data)
            self.packets_down += 1
            try:
                await self.ws.send_bytes(data)
            except (ConnectionResetError, RuntimeError):
                return
        self.pending = []

        while not self.closed and not self.ws.closed:
            ev = self.host.service(0)
            etype = ev.type
            if etype == enet.EVENT_TYPE_RECEIVE:
                data = ev.packet.data
                self.bytes_down += len(data)
                self.packets_down += 1
                try:
                    await self.ws.send_bytes(data)
                except (ConnectionResetError, RuntimeError):
                    return
            elif etype == enet.EVENT_TYPE_DISCONNECT:
                code = int(getattr(ev, "data", 0) or 0)
                reason = DISCONNECT_REASONS.get(code, f"disconnected ({code})")
                log.info("server closed   %s  reason=%s", self.target, reason)
                await self._safe_close(1000, reason)
                return
            await asyncio.sleep(0.005)

    async def _safe_close(self, code: int, message: str) -> None:
        if self.ws.closed:
            return
        try:
            await self.ws.close(
                code=code, message=message.encode("utf-8", "replace")[:120]
            )
        except Exception:  # noqa: BLE001
            pass

    async def _cleanup(self, loop) -> None:
        self.closed = True
        if self.peer is not None and self.host is not None:
            try:
                if self.connected:
                    self.peer.disconnect(0)
                    self.host.flush()
            except Exception:  # noqa: BLE001
                pass
        if self.host is not None:
            # Give ENet a moment to flush the disconnect packet.
            try:
                for _ in range(3):
                    self.host.service(0)
                    await asyncio.sleep(0)
            except Exception:  # noqa: BLE001
                pass
        self.peer = None
        self.host = None
        if self.connected:
            log.info(
                "session close   %s  up=%dB/%dpkt down=%dB/%dpkt",
                self.target,
                self.bytes_up,
                self.packets_up,
                self.bytes_down,
                self.packets_down,
            )


# --------------------------------------------------------------------------
# HTTP handlers
# --------------------------------------------------------------------------


def _client_ip(request: web.Request) -> str:
    # Only trust proxy headers when told to (e.g. Fly.io / Caddy / nginx).
    if os.environ.get("AOS_TRUST_PROXY", "0") == "1":
        # Fly.io sets this directly from its edge; prefer it over XFF.
        fly_ip = request.headers.get("Fly-Client-IP", "").strip()
        if fly_ip:
            return fly_ip
        fwd = request.headers.get("X-Forwarded-For", "")
        if fwd:
            return fwd.split(",", 1)[0].strip()
    return request.remote or "unknown"


def _drop_connection(host: enet.Host | None, peer: enet.Peer | None) -> None:
    if peer is not None:
        try:
            peer.reset()
        except Exception:  # noqa: BLE001
            pass
    if host is not None:
        try:
            del host
        except Exception:  # noqa: BLE001
            pass


async def ws_handler(request: web.Request) -> web.StreamResponse:
    global preconnecting

    ip = _client_ip(request)
    if len(sessions) + preconnecting >= MAX_SESSIONS:
        return web.Response(status=503, text="relay is full")
    if sessions_by_ip.get(ip, 0) + preconnecting >= MAX_SESSIONS_PER_IP:
        return web.Response(status=429, text="too many connections")
    if preconnecting >= PRECONNECT_LIMIT:
        return web.Response(status=503, text="relay is busy")

    target = request.query.get("target", "")
    try:
        host_s, port = parse_target(target)
        target_ip, port = await resolve_target(host_s, port)
    except TargetError as exc:
        return web.Response(status=400, text=str(exc))

    # Complete the ENet handshake *before* upgrading to WebSocket so an
    # unreachable or full server fails the connection instead of opening a
    # socket that closes a few seconds later.
    preconnecting += 1
    loop = asyncio.get_running_loop()
    host: enet.Host | None = None
    peer: enet.Peer | None = None
    pending: list[bytes] = []
    try:
        host, peer, pending = await connect_enet(target_ip, port, loop)
    except TargetError as exc:
        log.info("connect failed  %s:%s  from %s (%s)", target_ip, port, ip, exc)
        return web.Response(status=502, text=str(exc))
    except asyncio.CancelledError:
        raise
    finally:
        preconnecting -= 1

    ws = web.WebSocketResponse(
        heartbeat=WS_HEARTBEAT,
        max_msg_size=2 * 1024 * 1024,
        compress=False,
    )
    try:
        await ws.prepare(request)
    except Exception:  # noqa: BLE001
        _drop_connection(host, peer)
        raise

    if len(sessions) >= MAX_SESSIONS:
        _drop_connection(host, peer)
        await ws.close(code=1013, message=b"relay is full")
        return ws
    if sessions_by_ip.get(ip, 0) >= MAX_SESSIONS_PER_IP:
        _drop_connection(host, peer)
        await ws.close(code=1013, message=b"too many connections")
        return ws

    session = RelaySession(
        ws,
        ip,
        target,
        host=host,
        peer=peer,
        pending=pending,
        target_addr=(target_ip, port),
    )
    sessions.add(session)
    sessions_by_ip[ip] = sessions_by_ip.get(ip, 0) + 1
    try:
        await session.run()
    finally:
        sessions.discard(session)
        remaining = sessions_by_ip.get(ip, 1) - 1
        if remaining <= 0:
            sessions_by_ip.pop(ip, None)
        else:
            sessions_by_ip[ip] = remaining
        if not ws.closed:
            await ws.close()
    return ws


async def api_servers(request: web.Request) -> web.Response:
    now = time.time()
    if (
        serverlist_cache["data"] is not None
        and now - serverlist_cache["at"] < SERVERLIST_TTL
    ):
        return _json_servers(serverlist_cache["data"])

    async with serverlist_lock:
        now = time.time()
        if (
            serverlist_cache["data"] is not None
            and now - serverlist_cache["at"] < SERVERLIST_TTL
        ):
            return _json_servers(serverlist_cache["data"])

        try:
            assert http_client is not None
            async with http_client.get(SERVERLIST_URL) as resp:
                resp.raise_for_status()
                data = await resp.json(content_type=None)
            if not isinstance(data, list):
                raise ValueError("unexpected server list payload")
            # Keep every real entry from the community list.  Dead servers are
            # reported by the connect attempt (which now fails before the game
            # opens), so do not silently hide rows here.
            clean = []
            for s in data:
                try:
                    clean.append(
                        {
                            "name": str(s.get("name", ""))[:64],
                            "identifier": str(s.get("identifier", "")),
                            "map": str(s.get("map", ""))[:64],
                            "game_mode": str(s.get("game_mode", ""))[:32],
                            "country": str(s.get("country", ""))[:8],
                            "latency": int(s.get("latency", 0) or 0),
                            "players_current": int(s.get("players_current", 0) or 0),
                            "players_max": int(s.get("players_max", 0) or 0),
                            "last_updated": int(s.get("last_updated", 0) or 0),
                            "game_version": str(s.get("game_version", ""))[:16],
                        }
                    )
                except (TypeError, ValueError):
                    continue
            serverlist_cache["data"] = clean
            serverlist_cache["at"] = now
        except Exception:  # noqa: BLE001
            log.warning("server list fetch failed", exc_info=True)
            if serverlist_cache["data"] is not None:
                return _json_servers(serverlist_cache["data"])
            return web.json_response(
                {"error": "server list unavailable", "servers": []},
                status=502,
                headers=CORS_HEADERS,
            )

    return _json_servers(serverlist_cache["data"])


# Headers for the JSON endpoints so a static front-end (e.g. GitHub Pages)
# can query the relay's server list and health from another origin.
CORS_HEADERS = {"Access-Control-Allow-Origin": "*"}


def _json_servers(data: list) -> web.Response:
    return web.json_response(
        {"servers": data, "fetched_at": serverlist_cache["at"]},
        headers={"Cache-Control": "public, max-age=5", **CORS_HEADERS},
    )


async def healthz(request: web.Request) -> web.Response:
    return web.json_response(
        {
            "ok": True,
            "sessions": len(sessions),
            "max_sessions": MAX_SESSIONS,
            "connecting": preconnecting,
            "build": (os.environ.get("RENDER_GIT_COMMIT") or os.environ.get("AOS_BUILD") or "dev")[:7],
        },
        headers=CORS_HEADERS,
    )


async def index(request: web.Request) -> web.StreamResponse:
    return _html(WEB_DIR / "index.html")


async def play(request: web.Request) -> web.StreamResponse:
    return _html(WEB_DIR / "play.html")


def _html(path: Path) -> web.StreamResponse:
    if not path.is_file():
        raise web.HTTPNotFound()
    return web.FileResponse(
        path, headers={"Cache-Control": "no-cache", "Content-Type": "text/html; charset=utf-8"}
    )


async def on_startup(app: web.Application) -> None:
    global http_client
    http_client = ClientSession(
        timeout=ClientTimeout(total=8),
        headers={"User-Agent": "aos.online relay"},
    )


async def on_shutdown(app: web.Application) -> None:
    global http_client
    for session in list(sessions):
        await session._safe_close(1001, "relay shutting down")
    if http_client is not None:
        await http_client.close()
        http_client = None


def create_app() -> web.Application:
    mimetypes.add_type("application/wasm", ".wasm")
    mimetypes.add_type("application/octet-stream", ".data")

    app = web.Application()
    app.on_startup.append(on_startup)
    app.on_shutdown.append(on_shutdown)

    app.router.add_get("/", index)
    app.router.add_get("/index.html", index)
    app.router.add_get("/play", play)
    app.router.add_get("/play.html", play)
    app.router.add_get("/ws", ws_handler)
    app.router.add_get("/api/servers", api_servers)
    app.router.add_get("/healthz", healthz)

    # Static wrapper assets (css/js/icons) and the compiled WASM client.
    if (WEB_DIR / "assets").is_dir():
        app.router.add_static("/assets", WEB_DIR / "assets", show_index=False)
    if CLIENT_DIR.is_dir():
        app.router.add_static("/client", CLIENT_DIR, show_index=False)

    async def _not_found(request: web.Request) -> web.StreamResponse:
        # Static host fallback: only SPA-style paths; missing files stay 404.
        if "." in request.match_info.get("tail", ""):
            raise web.HTTPNotFound()
        return _html(WEB_DIR / "index.html")

    # SPA-ish fallback for unknown paths except the API/ws routes.
    app.router.add_get("/{tail:.*}", _not_found)

    return app


def main() -> None:
    web.run_app(
        create_app(),
        host=HOST,
        port=PORT,
        access_log=log if os.environ.get("AOS_ACCESS_LOG") == "1" else None,
        print=None,
    )


if __name__ == "__main__":
    main()
