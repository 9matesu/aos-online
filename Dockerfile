# syntax=docker/dockerfile:1
#
# aos.online — single container serving the wrapper site, server-list proxy
# and WebSocket <-> ENet relay.
#
# Build (from the repository root):
#   docker build -t aos-online .

# ── Stage 1: build wheels (pyenet needs git submodules + a C compiler) ──────
FROM python:3.12-slim AS builder

ENV PIP_DISABLE_PIP_VERSION_CHECK=1

RUN apt-get update \
    && apt-get install -y --no-install-recommends git build-essential ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# pyenet's sdist on PyPI is missing the enet C sources, so build from the
# upstream repo with its submodule.
RUN git clone --depth 1 --recursive https://github.com/piqueserver/pyenet.git /tmp/pyenet

# Cloud providers often run an overlay network whose path MTU is smaller than
# ENet's 1392-byte default, and some drop fragmented UDP. Keep ENet datagrams
# comfortably below that so handshakes and map data get through.
RUN sed -i 's/ENET_HOST_DEFAULT_MTU                  = 1392/ENET_HOST_DEFAULT_MTU                  = 1200/' /tmp/pyenet/enet/include/enet/enet.h

RUN pip wheel --no-cache-dir --wheel-dir /wheels /tmp/pyenet 'aiohttp>=3.10,<4'

# ── Stage 2: minimal runtime ────────────────────────────────────────────────
FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 \
    AOS_HOST=0.0.0.0 \
    AOS_PORT=8080 \
    AOS_TRUST_PROXY=0

COPY --from=builder /wheels /wheels
RUN pip install --no-cache-dir --no-index --find-links=/wheels pyenet aiohttp \
    && rm -rf /wheels

RUN useradd --create-home --uid 10001 aos

WORKDIR /app
COPY relay/server.py /app/relay/server.py
COPY web /app/web

USER aos
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
    CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/healthz', timeout=2)"

CMD ["python", "relay/server.py"]
