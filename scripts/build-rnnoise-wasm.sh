#!/usr/bin/env bash
# MeetDX v0.8.0 — Reproducible Xiph RNNoise (BSD-3-Clause) WASM Build Recipe
# Usage: RNNOISE_COMMIT=<exact-40-hex-sha> ./scripts/build-rnnoise-wasm.sh
# Requires: emcc (Emscripten SDK), git, autoconf, automake, libtool, make
set -euo pipefail

RNNOISE_COMMIT="${RNNOISE_COMMIT:?Specify exact pinned Xiph RNNoise 40-hex commit SHA}"
OUT_DIR="public/models/audio"
WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT

git clone https://github.com/xiph/rnnoise.git "$WORK_DIR/rnnoise"
cd "$WORK_DIR/rnnoise"
git checkout --detach "$RNNOISE_COMMIT"

./autogen.sh
emconfigure ./configure --disable-examples --disable-doc --disable-shared --enable-static
emmake make -j"$(nproc 2>/dev/null || echo 2)"

mkdir -p "$OLDPWD/$OUT_DIR"
emcc -O3 -s WASM=1 -s STANDALONE_WASM=1 --no-entry \
  -s EXPORTED_FUNCTIONS='["_rnnoise_create","_rnnoise_destroy","_rnnoise_process_frame","_rnnoise_get_frame_size","_malloc","_free"]' \
  -s INITIAL_MEMORY=4194304 \
  -s ALLOW_MEMORY_GROWTH=1 \
  .libs/librnnoise.a \
  -o "$OLDPWD/$OUT_DIR/rnnoise.wasm"

cp COPYING "$OLDPWD/$OUT_DIR/RNNOISE_BSD3_LICENSE.txt"
sha256sum "$OLDPWD/$OUT_DIR/rnnoise.wasm"
wc -c "$OLDPWD/$OUT_DIR/rnnoise.wasm"
echo "[OK] Built standalone RNNoise WASM -> $OUT_DIR/rnnoise.wasm"
echo "[INFO] Record exact commit, bytes, and SHA-256 into scripts/audio-assets-manifest.json."
