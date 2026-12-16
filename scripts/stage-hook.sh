#!/usr/bin/env bash
# Stage the signed bundle copy on macOS, never the unsigned cargo output.
set -euo pipefail
target=$1
source_file=$2
stage=$3
case "$target" in
  x86_64-apple-darwin) name=canopy-hook-darwin-x64; cpu=x86_64 ;;
  aarch64-apple-darwin) name=canopy-hook-darwin-arm64; cpu=arm64 ;;
  x86_64-unknown-linux-gnu) name=canopy-hook-linux-x64; cpu='x86-64' ;;
  aarch64-unknown-linux-gnu) name=canopy-hook-linux-arm64; cpu='AArch64' ;;
  *) echo "Unsupported hook target: $target" >&2; exit 1 ;;
esac
mkdir -p "$stage"
install -m 755 "$source_file" "$stage/$name"
(
  cd "$stage"
  case "$target" in
    *-apple-darwin)
      lipo -verify_arch "$cpu" "$name"
      codesign --verify --strict -R='anchor apple generic and identifier "canopy-hook"' "$name"
      ;;
    *-linux-gnu)
      file "$name" | grep -E "ELF 64-bit.*$cpu"
      ;;
  esac
  shasum -a 256 "$name" > "$name.sha256"
)
