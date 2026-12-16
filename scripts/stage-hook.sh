#!/usr/bin/env bash
# Stage the signed bundle copy on macOS, never the unsigned cargo output.
set -euo pipefail
target=$1
source_file=$2
stage=$3
case "$target" in
  x86_64-apple-darwin) name=canopy-hook-darwin-x64; cpu=x86_64 ;;
  aarch64-apple-darwin) name=canopy-hook-darwin-arm64; cpu=arm64 ;;
  x86_64-unknown-linux-gnu) name=canopy-hook-linux-x64; cpu=62 ;;
  aarch64-unknown-linux-gnu) name=canopy-hook-linux-arm64; cpu=183 ;;
  *) echo "Unsupported hook target: $target" >&2; exit 1 ;;
esac
mkdir -p "$stage"
install -m 755 "$source_file" "$stage/$name"
(
  cd "$stage"
  case "$target" in
    *-apple-darwin)
      lipo "$name" -verify_arch "$cpu"
      codesign --verify --strict -R='anchor apple generic and identifier "canopy-hook"' "$name"
      ;;
    *-linux-gnu)
      # ELF64 little-endian, e_machine at offset 18. Avoid file(1)'s
      # variable "aarch64"/"AArch64" descriptions across distributions.
      header=$(od -An -tx1 -N6 "$name" | tr -d '[:space:]')
      machine=$(od -An -tu2 -j18 -N2 "$name" | tr -d '[:space:]')
      if [[ "$header" != 7f454c460201 || "$machine" != "$cpu" ]]; then
        echo "Expected ELF64 $target, got header=$header machine=$machine" >&2
        exit 1
      fi
      ;;
  esac
  shasum -a 256 "$name" > "$name.sha256"
)
