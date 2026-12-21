#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ "$(uname -m)" != arm64 ]]; then
  echo 'Run this packaging script on an Apple Silicon Mac.' >&2
  exit 1
fi
# Do not embed the build machine's home directory in the distributed binary.
export CARGO_ENCODED_RUSTFLAGS="$(printf '%s\037%s' '--remap-path-prefix' "$HOME=/build-home")"
npm run tauri build -- --bundles app --config '{"bundle":{"active":true}}' --ci
mkdir -p releases
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
installer="$work/Install Transcription.app"
/usr/bin/osacompile -o "$installer" -e 'on run' -e 'set setupScript to POSIX path of (path to resource "Install Dependencies.command")' -e 'do shell script "/usr/bin/open -a Terminal " & quoted form of setupScript' -e 'end run'
resources="$installer/Contents/Resources"
cp src-tauri/icons/icon.icns "$resources/applet.icns"
/usr/bin/ditto src-tauri/target/release/bundle/macos/Transcription.app "$resources/Transcription.app"
/usr/bin/codesign --force --deep --sign - "$resources/Transcription.app"
cp scripts/install-macos.command "$resources/Install Dependencies.command"
/usr/bin/codesign --force --deep --sign - "$installer"
/usr/bin/codesign --verify --deep --strict "$installer"
cat > "$work/Read Me.txt" <<'README'
Transcription — macOS 0.1.0 preview (Apple Silicon)

Open Install Transcription.app. The installer prepares Homebrew (if needed), Whisper, FFmpeg and the local models, installs the editor in your Applications folder (~/Applications), and opens it automatically. Follow any instructions in Terminal, including installing Apple command line tools if requested. Internet is required once for setup. Updating an existing installation preserves your projects.

This preview is ad-hoc signed and has not been notarized by Apple. If macOS blocks the installer or app, try opening it once, then use Privacy & Security in System Settings to allow that specific item, if you trust the source.

Transcription and export processing take place locally. Models are stored in ~/Library/Application Support/com.local.transcription/runtime. Allow a few GB of free disk space for installation.

Source: https://github.com/juri-bd/transcription
README
/usr/bin/ditto -c -k --sequesterRsrc "$work" "releases/Transcription-0.1.0-macOS-arm64.zip"
/usr/bin/hdiutil create -ov -format UDZO -volname 'Install Transcription' -srcfolder "$work" "releases/Transcription-0.1.0-macOS-arm64.dmg"
echo 'Created the macOS installer in releases/'
