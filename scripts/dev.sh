#!/bin/bash
# Run the aos.online relay + wrapper locally.
# Expects the venv at relay/.venv (see README "Run locally").
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

if [ ! -x relay/.venv/bin/python ]; then
  echo "relay/.venv is missing. Create it first:" >&2
  echo "  python3.12 -m venv relay/.venv" >&2
  echo "  git clone --depth 1 --recursive https://github.com/piqueserver/pyenet.git relay/pyenet-src" >&2
  echo "  relay/.venv/bin/pip install ./relay/pyenet-src aiohttp" >&2
  exit 1
fi

if [ ! -f web/client/client.js ]; then
  echo "web/client is missing. Build/sync the WASM client first:" >&2
  echo "  ./scripts/sync-client.sh" >&2
  exit 1
fi

export AOS_HOST="${AOS_HOST:-127.0.0.1}"
export AOS_PORT="${AOS_PORT:-8080}"
exec relay/.venv/bin/python relay/server.py
