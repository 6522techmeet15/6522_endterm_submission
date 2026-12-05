#!/usr/bin/env bash
# Download a pinned Solidity compiler into .tools/solc (kept inside this folder, gitignored), for the
# live attacker's compile_solidity tool. The hash of each binary is pinned here and checked.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VERSION="0.8.28+commit.7893614a"
BASE="https://binaries.soliditylang.org"

case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*) PLATFORM=windows-amd64; FILE="solc-windows-amd64-v$VERSION.exe"; OUT=solc.exe
    SHA=76a71001309810aafd0462d9b2f2612bf19b89550c866140edca26e533de06bc ;;
  Linux) PLATFORM=linux-amd64; FILE="solc-linux-amd64-v$VERSION"; OUT=solc
    SHA=9a0fb7e0db2c0641dbae1c5cc645dc686820c83af516226abb1c0a2f76636f25 ;;
  Darwin) PLATFORM=macosx-amd64; FILE="solc-macosx-amd64-v$VERSION"; OUT=solc
    SHA=81515b0e53deaa266d549545ccaac0a5a96e6d4e8201c77f673b2c710976d9ea ;;
  *) echo "No pinned solc for $(uname -s)" >&2; exit 1 ;;
esac

mkdir -p "$ROOT/.tools/solc"
TMP="$ROOT/.tools/solc/$OUT.download"
curl -fsSL "$BASE/$PLATFORM/$FILE" -o "$TMP"
if command -v sha256sum >/dev/null; then GOT="$(sha256sum "$TMP" | cut -d' ' -f1)"; else GOT="$(shasum -a 256 "$TMP" | cut -d' ' -f1)"; fi
if [ "$GOT" != "$SHA" ]; then
  rm -f "$TMP"
  echo "solc checksum mismatch: expected $SHA, got $GOT" >&2
  exit 1
fi
mv "$TMP" "$ROOT/.tools/solc/$OUT"
chmod +x "$ROOT/.tools/solc/$OUT"
"$ROOT/.tools/solc/$OUT" --version | tail -1
