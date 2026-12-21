#!/bin/bash
set -euo pipefail

# One-time setup for the Apple Silicon macOS preview.
if [[ "$(uname -m)" != arm64 ]]; then
  echo "This build requires an Apple Silicon Mac."
  exit 1
fi

runtime="$HOME/Library/Application Support/com.local.transcription/runtime"
mkdir -p "$runtime/models/diarization" "$runtime/tools/sherpa-onnx"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

if [[ ! -x /opt/homebrew/bin/brew ]]; then
  echo "Installing Homebrew (macOS may request your password or developer tools)."
  curl -fL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh -o "$work/homebrew.sh"
  /bin/bash "$work/homebrew.sh"
fi
missing=()
[[ -x /opt/homebrew/bin/whisper-cli ]] || missing+=(whisper.cpp)
[[ -x /opt/homebrew/bin/ffmpeg || -x /opt/homebrew/opt/ffmpeg-full/bin/ffmpeg ]] || missing+=(ffmpeg)
if (( ${#missing[@]} )); then
  for formula in "${missing[@]}"; do
    owned=false
    if ! /opt/homebrew/bin/brew list --versions "$formula" >/dev/null 2>&1; then
      owned=true
    fi
    /opt/homebrew/bin/brew install "$formula"
    if [[ "$owned" == true ]]; then
      printf '%s\n' "$formula" >> "$runtime/installed-formulas.txt"
    fi
  done
fi

fetch_model() {
  local url=$1 destination=$2 checksum=$3
  if [[ -f "$destination" ]] && [[ "$(shasum -a 256 "$destination" | awk '{print $1}')" == "$checksum" ]]; then
    return
  fi
  curl -fL --retry 3 "$url" -o "$work/model"
  echo "$checksum  $work/model" | shasum -a 256 -c -
  mv "$work/model" "$destination"
}

fetch_model 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin' \
  "$runtime/models/ggml-large-v3-turbo-q5_0.bin" \
  '394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2'

# Install the same optional diarization runtime and models as the dev setup.
releases=https://github.com/k2-fsa/sherpa-onnx/releases/download
version=v2.0.4
package="sherpa-onnx-$version-osx-arm64-shared-no-tts"
if [[ ! -x "$runtime/tools/sherpa-onnx/bin/sherpa-onnx-offline-speaker-diarization" ]]; then
  curl -fL --retry 3 "$releases/$version/$package.tar.bz2" -o "$work/sherpa.tar.bz2"
  echo "3cc8adbcccd438e6246c830ad27dff1bae7606fe83353a0af513b4c920dda824  $work/sherpa.tar.bz2" | shasum -a 256 -c -
  tar -xjf "$work/sherpa.tar.bz2" -C "$runtime/tools/sherpa-onnx" --strip-components 1 "$package/bin/sherpa-onnx-offline-speaker-diarization" "$package/lib"
fi
segmentation=sherpa-onnx-pyannote-segmentation-3-0
if [[ ! -f "$runtime/models/diarization/model.int8.onnx" ]]; then
  curl -fL --retry 3 "$releases/speaker-segmentation-models/$segmentation.tar.bz2" -o "$work/segmentation.tar.bz2"
  tar -xjf "$work/segmentation.tar.bz2" -C "$runtime/models/diarization" --strip-components 1 "$segmentation/model.int8.onnx" "$segmentation/LICENSE"
fi
fetch_model "$releases/speaker-recongition-models/nemo_en_titanet_small.onnx" \
  "$runtime/models/diarization/nemo_en_titanet_small.onnx" \
  'ad4a1802485d8b34c722d2a9d04249662f2ece5d28a7a039063ca22f515a789e'

# When launched from the installer, install and open the bundled application.
source_app="$(dirname "$0")/Transcription.app"
if [[ -d "$source_app" ]]; then
  applications="$HOME/Applications"
  destination="$applications/Transcription.app"
  mkdir -p "$applications"
  if [[ -e "$destination" ]] && [[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$destination/Contents/Info.plist" 2>/dev/null || true)" != com.local.transcription ]]; then
    echo "An unrelated app already exists at $destination. Move it before retrying."
    exit 1
  fi
  echo 'Installing Transcription…'
  staging=$(mktemp -d "$applications/.transcription-install.XXXXXX")
  /usr/bin/ditto "$source_app" "$staging/Transcription.app"
  /usr/bin/codesign --verify --deep --strict "$staging/Transcription.app"
  if [[ -e "$destination" ]]; then
    mv "$destination" "$staging/Previous.app"
  fi
  if ! mv "$staging/Transcription.app" "$destination"; then
    if [[ -e "$staging/Previous.app" ]]; then
      mv "$staging/Previous.app" "$destination" || echo "Previous app is in $staging"
    fi
    exit 1
  fi
  rm -rf "$staging"
  echo "Installation complete: $destination"
  /usr/bin/open "$destination"
else
  echo 'Setup complete. You can now open Transcription.app.'
fi
