#!/usr/bin/env bash
# Open a Defiant LAN station fullscreen on a Linux machine (built with XFCE on Mint/Debian/Kali in mind).
#
#   ./kiosk.sh bridge                  # server on this machine
#   ./kiosk.sh engineering 192.168.1.20:3000
#   ./kiosk.sh viewer                  # the passive main viewer for a TV or spare monitor
#   DEFIANT_HOST=192.168.1.20:3000 ./kiosk.sh engineering
#   DRY_RUN=1 ./kiosk.sh bridge        # just print what it would do
#
# What it does for you:
#   - keeps the screen from blanking or sleeping (xset), so a quiet engineering room stays alive
#   - hides the mouse pointer when idle (if `unclutter` is installed)
#   - lets the page play sound without a click (Chromium flag), so the repair klaxon and the music work
#     even if nobody has touched that machine yet
# Leave kiosk mode with Alt+F4.

set -u
station="${1:-bridge}"
host="${2:-${DEFIANT_HOST:-localhost:3000}}"

case "$station" in
  bridge|engineering|tactical|viewer) ;;
  *) echo "usage: $0 bridge|engineering|tactical|viewer [host:port]" >&2; exit 2 ;;
esac

url="http://${host}/${station}.html"
profile="${TMPDIR:-/tmp}/defiant-${station}"

run() {
  if [ -n "${DRY_RUN:-}" ]; then echo "[dry run] $*"; else "$@"; fi
}

# keep the display awake (X11 only; XFCE's own power manager can still override, see the README)
if command -v xset >/dev/null 2>&1; then
  run xset s off
  run xset s noblank
  run xset -dpms
fi

if command -v unclutter >/dev/null 2>&1; then
  if [ -n "${DRY_RUN:-}" ]; then echo "[dry run] unclutter -idle 3 -root &"; else (unclutter -idle 3 -root >/dev/null 2>&1 &); fi
fi

for b in chromium chromium-browser google-chrome google-chrome-stable; do
  if command -v "$b" >/dev/null 2>&1; then
    if [ -n "${DRY_RUN:-}" ]; then
      echo "[dry run] $b --kiosk --noerrdialogs --disable-infobars --autoplay-policy=no-user-gesture-required --user-data-dir=$profile $url"
      exit 0
    fi
    exec "$b" --kiosk --noerrdialogs --disable-infobars \
      --autoplay-policy=no-user-gesture-required \
      --user-data-dir="$profile" "$url"
  fi
done

if command -v firefox >/dev/null 2>&1; then
  echo "Using Firefox. For sound without a click, allow autoplay for this site (see the README)." >&2
  if [ -n "${DRY_RUN:-}" ]; then echo "[dry run] firefox --kiosk $url"; exit 0; fi
  exec firefox --kiosk "$url"
fi

echo "No Chromium or Firefox found. Open $url in any browser instead." >&2
exit 1
