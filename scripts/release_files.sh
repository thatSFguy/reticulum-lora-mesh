#!/usr/bin/env bash
# Copy the packaged firmware to a folder under names that end in the release version:
#   heltec-v4-esp32s3-full.bin -> heltec-v4-esp32s3-full-v0.19.0.bin
# People keep these files, so the name says which release each one is.
# An ESP32 board gets one file in the release: <board>-full-<version>.bin, for 0x0. Its parts and
# its manifest are for the web flasher and the desktop app, which take their own unversioned copies
# from the web page, so they are left out here.
# Usage: bash scripts/release_files.sh <version, e.g. v0.19.0> <indir> <outdir>
set -euo pipefail
V=$1 IN=$2 OUT=$3
mkdir -p "$OUT"
shopt -s nullglob
n=0
for f in "$IN"/*; do
  [ -d "$f" ] && continue        # patch/: difference files, for the web page only
  b=$(basename "$f")
  case $b in
    version.txt) continue ;;
    *.manifest.json) continue ;;
    *.dfu.json)      ext=.dfu.json ;;
    *.app.bin)       ext=.app.bin ;;
    *.uf2)           ext=.uf2 ;;
    *-full.bin)      ext=.bin ;;
    *.bin)           continue ;;   # an ESP32's application or one of its other parts
    *) echo "release_files.sh: unknown kind of file: $b" >&2; exit 1 ;;
  esac
  o="$OUT/${b%"$ext"}-$V$ext"
  cp "$f" "$o"
  n=$((n+1))
done
[ "$n" -gt 0 ] || { echo "release_files.sh: no firmware files in $IN" >&2; exit 1; }
cp "$IN/version.txt" "$OUT/"
ls -la "$OUT"
