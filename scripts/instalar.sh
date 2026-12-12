#!/usr/bin/env bash
# Gera a versão otimizada do ztide e instala só para o seu usuário (sem sudo).
# Para atualizar depois de mexer no código: feche o app e rode `npm run instalar`.
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f "$HOME/.cargo/env" ] && . "$HOME/.cargo/env"

[ -f src-tauri/onnxruntime/libonnxruntime.so ] || bash scripts/stage-onnxruntime.sh linux-x64
npx tauri build --no-bundle

out=src-tauri/target/release
dest="$HOME/.local/opt/ztide"
new="$dest.novo"
rm -rf "$new"
# O app procura os recursos em ../lib/ztide, a partir da pasta do executável.
mkdir -p "$new/bin" "$new/lib/ztide" "$HOME/.local/bin" "$HOME/.local/share/applications"
install -m755 "$out/ztide" "$out/canopy-hook" "$out/canopy-pty-host" "$new/bin/"
cp -r src-tauri/onnxruntime src-tauri/preview-host "$new/lib/ztide/"
rm -rf "$dest.antigo"
[ -d "$dest" ] && mv "$dest" "$dest.antigo"
mv "$new" "$dest"
rm -rf "$dest.antigo"
ln -sfn "$dest/bin/ztide" "$HOME/.local/bin/ztide"

for size in 32x32:32x32 64x64:64x64 128x128:128x128 256x256:128x128@2x 512x512:icon; do
  install -Dm644 "src-tauri/icons/${size#*:}.png" "$HOME/.local/share/icons/hicolor/${size%%:*}/apps/ztide.png"
done
install -Dm644 public/favicon.svg "$HOME/.local/share/icons/hicolor/scalable/apps/ztide.svg"

cat > "$HOME/.local/share/applications/ztide.desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Name=ztide
Comment=IDE para orquestrar agentes
Exec="$dest/bin/ztide" %U
Icon=ztide
StartupWMClass=ztide
Terminal=false
Categories=Development;IDE;
MimeType=x-scheme-handler/canopy;
DESKTOP
update-desktop-database "$HOME/.local/share/applications" 2>/dev/null || true
xdg-mime default ztide.desktop x-scheme-handler/canopy 2>/dev/null || true
echo "ztide instalado em $dest"
