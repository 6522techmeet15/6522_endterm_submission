#!/bin/sh
# Builds the installers from a staged release (node scripts/release/stage.mjs --out <dir>):
#   <dir>/ETHPS-Setup.exe          Windows: per-user installer (NSIS), installs ETHPS.exe
#   <dir>/ETHPS-macos-app.zip      macOS: ETHPS.app (Safari unzips it), to drag to Applications
#   <dir>/ETHPS-x86_64.AppImage    Linux: one file, runs without installing anything as root
# Each carries <dir>/ETHPS (the whole release folder, the chat models included, so setup needs no gh login
# or access to this private repository's releases) and the launcher (launcher/), which runs setup the first
# time and `ethps open` after that. Everything is built in one pinned Docker image, the same here and
# in the release workflow, so nothing but Docker is needed. The image runs as linux/amd64 on every host
# (emulated on Apple Silicon): appimagetool is an x86-64 program.
#
#   sh scripts/release/installers/build.sh dist/release
set -eu

GO_IMAGE="golang:1.23.4-bookworm"
APPIMAGETOOL_URL="https://github.com/AppImage/appimagetool/releases/download/1.9.1/appimagetool-x86_64.AppImage"
APPIMAGETOOL_SHA256="ed4ce84f0d9caff66f50bcca6ff6f35aae54ce8135408b3fa33abfc3cb384eb0"
# The AppImage's start-up program; appimagetool would otherwise download the newest one.
RUNTIME_URL="https://github.com/AppImage/type2-runtime/releases/download/20251108/runtime-x86_64"
RUNTIME_SHA256="2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d"
GO_WINRES="github.com/tc-hib/go-winres@v0.3.3"

if [ "${1:-}" != "--inside" ]; then
  out=$(CDPATH='' cd -- "${1:?Usage: build.sh <staged release folder>}" && pwd)
  here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
  [ -f "$out/ETHPS/ethps-install.json" ] || { echo "No staged release in $out (run scripts/release/stage.mjs first)." >&2; exit 1; }
  exec docker run --rm --platform linux/amd64 -v "$here:/installers:ro" -v "$out:/out" -e HOST_UID="$(id -u)" -e HOST_GID="$(id -g)" \
    "$GO_IMAGE" sh /installers/build.sh --inside
fi

# ---- inside the container: /installers (this folder, read-only), /out (the staged release)
apt-get update -qq >/dev/null
apt-get install -y -qq --no-install-recommends nsis zip file >/dev/null
VERSION=$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' /out/ETHPS/ethps-install.json | head -1)
ICONS=/out/ETHPS/scripts/ethps/assets
W=/tmp/work
rm -rf "$W" && mkdir -p "$W" && cp -r /installers/launcher "$W/src"
cd "$W/src"
export CGO_ENABLED=0 GOFLAGS="-trimpath -buildvcs=false"
LDFLAGS="-s -w -buildid="

echo "Launcher for Windows…"
go run "$GO_WINRES" simply --icon "$ICONS/ethps.png" --manifest gui --product-name ETHPS \
  --file-description ETHPS --product-version "$VERSION.0" --file-version "$VERSION.0" --arch amd64
GOOS=windows GOARCH=amd64 go build -ldflags "$LDFLAGS -H windowsgui" -o "$W/win/ETHPS.exe" .
rm -f ./*.syso
echo "Launcher for macOS and Linux…"
GOOS=darwin GOARCH=arm64 go build -ldflags "$LDFLAGS" -o "$W/mac/ethps-arm64" .
GOOS=darwin GOARCH=amd64 go build -ldflags "$LDFLAGS" -o "$W/mac/ethps-x86_64" .
GOOS=linux GOARCH=amd64 go build -ldflags "$LDFLAGS" -o "$W/linux/AppRun" .

echo "Windows installer…"
cp -r /out/ETHPS "$W/win/ETHPS"
cp "$ICONS/ethps.ico" "$W/win/ethps.ico"
makensis -V2 -DVERSION="$VERSION" -DSTAGE="$W/win" -DOUT=/out/ETHPS-Setup.exe /installers/windows/ethps.nsi

echo "macOS app…"
app="$W/macapp/ETHPS.app/Contents"
mkdir -p "$app/MacOS" "$app/Resources"
sed "s/@VERSION@/$VERSION/g" /installers/macos/Info.plist > "$app/Info.plist"
cp "$W/mac/ethps-arm64" "$W/mac/ethps-x86_64" "$app/MacOS/"
# One app for both processors: the bundle's program picks the launcher built for this Mac.
printf '#!/bin/sh\nexec "$(dirname "$0")/ethps-$(uname -m)" "$@"\n' > "$app/MacOS/ETHPS"
chmod 755 "$app/MacOS/"*
cp "$ICONS/ethps.icns" "$app/Resources/ethps.icns"
cp -r /out/ETHPS "$app/Resources/ETHPS"
# A zip, not a .dmg: a compressed .dmg needs hdiutil (macOS only), and an uncompressed one is 4x larger.
# -y keeps links, and zip keeps the executable bits macOS needs.
(cd "$W/macapp" && zip -X -r -y -q /out/ETHPS-macos-app.zip ETHPS.app)

echo "Linux AppImage…"
appdir="$W/linux/ETHPS.AppDir"
mkdir -p "$appdir"
mv "$W/linux/AppRun" "$appdir/AppRun"
cp /installers/linux/ethps.desktop "$appdir/ethps.desktop"
cp "$ICONS/ethps.png" "$appdir/ethps.png"
cp -r /out/ETHPS "$appdir/ETHPS"
curl -fsSL "$APPIMAGETOOL_URL" -o "$W/appimagetool"
curl -fsSL "$RUNTIME_URL" -o "$W/runtime"
printf '%s  %s\n%s  %s\n' "$APPIMAGETOOL_SHA256" "$W/appimagetool" "$RUNTIME_SHA256" "$W/runtime" | sha256sum -c - >/dev/null
chmod +x "$W/appimagetool"
# Zero the AppImage marker ("AI\2" at byte 8, after the checksum check): emulated x86-64 (Docker on Apple
# Silicon) does not recognise an ELF file that carries it ("Exec format error"). A native run ignores it.
dd if=/dev/zero of="$W/appimagetool" bs=1 count=3 seek=8 conv=notrunc 2>/dev/null
ARCH=x86_64 "$W/appimagetool" --appimage-extract-and-run --no-appstream --runtime-file "$W/runtime" "$appdir" /out/ETHPS-x86_64.AppImage >/dev/null

chown "$HOST_UID:$HOST_GID" /out/ETHPS-Setup.exe /out/ETHPS-macos-app.zip /out/ETHPS-x86_64.AppImage
ls -l /out/ETHPS-Setup.exe /out/ETHPS-macos-app.zip /out/ETHPS-x86_64.AppImage
