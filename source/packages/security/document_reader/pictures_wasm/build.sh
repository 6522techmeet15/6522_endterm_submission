#!/bin/sh
# Builds pictures.wasm (#171): Tesseract and Leptonica (no image libraries) with Wuffs decoders and
# pictures_main.cpp, for WASI preview 1. reader/documents/ocr.py runs it in wasmtime and checks it against
# PICTURES_WASM_SHA256; after a rebuild, put the hash this prints there.
#
#   sh packages/security/document_reader/pictures_wasm/build.sh [work folder]
#
# Needs cmake, ninja, git and curl. Every download is pinned: the wasi-sdk archive and Wuffs by
# sha256, Tesseract and Leptonica by commit. File paths are mapped to fixed names, so the same
# toolchain gives the same file wherever it runs. The reader never builds or downloads it.
set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
WORK=${1:-${TMPDIR:-/tmp}/ethps-pictures-wasm}
WASI_SDK_VERSION=33.0
TESSERACT_TAG=5.5.1
TESSERACT_COMMIT=3b7c70e34dea179549ed3e995872e2e019eb8477
LEPTONICA_TAG=1.85.0
LEPTONICA_COMMIT=63aef18d98432b8582a1565e241f7bd2ee9cc8d9
WUFFS_TAG=v0.4.0-alpha.9
WUFFS_SHA256=51d2f73b757adfab105386fd3641aebd69dabc3a19126d5e060b6996ede94714

case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) SDK_ASSET=arm64-macos SDK_SHA256=85c997a2665ead91673b5bb88b7d0df3fc8900df3bfa244f720d478187bbdc78 ;;
  Linux-x86_64) SDK_ASSET=x86_64-linux SDK_SHA256=0ba8b5bfaeb2adf3f29bab5841d76cf5318ab8e1642ea195f88baba1abd47bce ;;
  *)
    # Only the archives above were checked. On another system, check the release's own hash, then
    # pass it: WASI_SDK_ASSET=x86_64-linux WASI_SDK_SHA256=<hash> sh build.sh
    SDK_ASSET=${WASI_SDK_ASSET:?"Set WASI_SDK_ASSET (for example x86_64-linux) and WASI_SDK_SHA256 for this system, then try again."}
    SDK_SHA256=${WASI_SDK_SHA256:?"Set WASI_SDK_SHA256 to the release's sha256 for $SDK_ASSET, then try again."} ;;
esac

# Without pipefail a pipeline's status is cut's, so pick the tool first instead of falling back with ||.
sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }
fetch() {  # url, file, sha256
  [ -f "$2" ] || curl -fsSL --max-time 600 -o "$2" "$1"
  got=$(sha256 "$2")
  [ "$got" = "$3" ] || { echo "$2 has sha256 $got, not the pinned $3. Delete it and try again." >&2; exit 1; }
}
checkout() {  # repo url, tag, commit, folder
  [ -d "$4" ] || git clone -q --depth 1 --branch "$2" "$1" "$4"
  got=$(git -C "$4" rev-parse HEAD)
  [ "$got" = "$3" ] || { echo "$4 is at $got, not the pinned $3. Delete it and try again." >&2; exit 1; }
}

mkdir -p "$WORK/src" "$WORK/prefix"
cd "$WORK"
SDK="$WORK/wasi-sdk-$WASI_SDK_VERSION-$SDK_ASSET"
if [ ! -d "$SDK" ]; then
  fetch "https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-${WASI_SDK_VERSION%.0}/wasi-sdk-$WASI_SDK_VERSION-$SDK_ASSET.tar.gz" sdk.tar.gz "$SDK_SHA256"
  tar xzf sdk.tar.gz
fi
fetch "https://raw.githubusercontent.com/google/wuffs/$WUFFS_TAG/release/c/wuffs-v0.4.c" src/wuffs-v0.4.c "$WUFFS_SHA256"
checkout https://github.com/DanBloomberg/leptonica.git "$LEPTONICA_TAG" "$LEPTONICA_COMMIT" src/leptonica
checkout https://github.com/tesseract-ocr/tesseract.git "$TESSERACT_TAG" "$TESSERACT_COMMIT" src/tesseract
git -C src/tesseract apply --check "$HERE/tesseract-wasi.patch" 2>/dev/null && git -C src/tesseract apply "$HERE/tesseract-wasi.patch"

WASI="-D_WASI_EMULATED_SIGNAL -D_WASI_EMULATED_PROCESS_CLOCKS -D_WASI_EMULATED_MMAN"
# Build folders and sources get fixed names in the output (assertion messages hold file paths).
MAP="-ffile-prefix-map=$WORK/src=src -ffile-prefix-map=$WORK=work"
COMMON="-DCMAKE_TOOLCHAIN_FILE=$SDK/share/cmake/wasi-sdk-p1.cmake -DWASI_SDK_PREFIX=$SDK -DCMAKE_BUILD_TYPE=Release
  -DCMAKE_INSTALL_PREFIX=$WORK/prefix -DBUILD_SHARED_LIBS=OFF -DSW_BUILD=OFF"

# Leptonica: no image libraries (pictures are decoded by Wuffs). It calls mkstemp and system, which
# WASI lacks; pictures_main.cpp gives both as stubs that always fail.
cmake -G Ninja -S src/leptonica -B build/lept $COMMON -DBUILD_PROG=OFF -DENABLE_ZLIB=OFF -DENABLE_PNG=OFF \
  -DENABLE_JPEG=OFF -DENABLE_TIFF=OFF -DENABLE_GIF=OFF -DENABLE_WEBP=OFF -DENABLE_OPENJPEG=OFF \
  -DCMAKE_C_FLAGS="$WASI $MAP -Wno-error=implicit-function-declaration" >/dev/null
ninja -C build/lept install >/dev/null

# Tesseract: the LSTM engine only, no graphics, network, archives or training tools; the library only
# (its command-line program needs exceptions).
cmake -G Ninja -S src/tesseract -B build/tess $COMMON -DCMAKE_PREFIX_PATH="$WORK/prefix" \
  -DLeptonica_DIR="$WORK/prefix/lib/cmake/leptonica" -DLEPT_TIFF_RESULT=1 -DLEPT_TIFF_RESULT__TRYRUN_OUTPUT= \
  -DOPENMP_BUILD=OFF -DGRAPHICS_DISABLED=ON -DDISABLED_LEGACY_ENGINE=ON -DBUILD_TRAINING_TOOLS=OFF \
  -DDISABLE_TIFF=ON -DDISABLE_ARCHIVE=ON -DDISABLE_CURL=ON -DENABLE_NATIVE=OFF -DINSTALL_CONFIGS=OFF \
  -DHAVE_AVX=OFF -DHAVE_AVX2=OFF -DHAVE_FMA=OFF -DHAVE_SSE4_1=OFF -DHAVE_NEON=OFF \
  -DCMAKE_CXX_FLAGS="$WASI $MAP -fno-exceptions" >/dev/null
ninja -C build/tess libtesseract >/dev/null

cp "$HERE/pictures_main.cpp" src/pictures_main.cpp
"$SDK/bin/clang++" --target=wasm32-wasip1 --sysroot="$SDK/share/wasi-sysroot" -O2 -std=c++17 -fno-exceptions \
  $WASI $MAP -Isrc -I"$WORK/prefix/include" -Ibuild/tess/include -Isrc/tesseract/include \
  src/pictures_main.cpp build/tess/libtesseract.a "$WORK/prefix/lib/libleptonica.a" \
  -lwasi-emulated-signal -lwasi-emulated-process-clocks -lwasi-emulated-mman \
  -Wl,-z,stack-size=8388608 -Wl,--strip-all -o "$HERE/pictures.wasm"
sha256 "$HERE/pictures.wasm"
