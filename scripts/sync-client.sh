#!/bin/bash
# Copy the compiled WebAssembly client into web/client/.
# Run this after ./webspades/build-wasm.sh (or the CMake build) has produced
# webspades/build-wasm/BetterSpades/client.{js,wasm,data}.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="${1:-$ROOT/webspades/build-wasm/BetterSpades}"
DST="$ROOT/web/client"

for f in client.js client.wasm client.data; do
  if [ ! -f "$SRC/$f" ]; then
    echo "missing $SRC/$f — build the WASM client first (see webspades/build-wasm.sh)" >&2
    exit 1
  fi
done

mkdir -p "$DST"
cp "$SRC/client.js" "$SRC/client.wasm" "$SRC/client.data" "$DST/"
echo "Synced WASM client into $DST:"
ls -lh "$DST"/client.js "$DST"/client.wasm "$DST"/client.data
