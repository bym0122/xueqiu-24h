#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
: "${HOME:?}" "${PREFIX:?}"
command -v runsvdir >/dev/null
command -v sv >/dev/null
mkdir -p "$HOME/bin" "$HOME/.local/share" "$HOME/.termux/boot" "$PREFIX/var/service/daily-crawl"
for name in daily-1350 daily-2200 daily-midday-watch ensure-daily-job daily-service-start daily-scheduler-probe; do
  install -m 700 "$ROOT/bin/$name" "$HOME/bin/$name"
done
install -m 700 "$ROOT/service/run" "$PREFIX/var/service/daily-crawl/run"
install -m 700 "$ROOT/boot/20-daily-crawl" "$HOME/.termux/boot/20-daily-crawl"
# Preserve the documented xq-browser main-process lookup repair as well.
install -m 700 "$ROOT/bin/xq-browser" "$PREFIX/bin/xq-browser"
"$HOME/bin/ensure-daily-job" --if-missing
