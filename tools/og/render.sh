#!/usr/bin/env bash
# Renders the share cards (1200 x 630) from tools/og/*.html with headless Chrome. Needs `node server.js` on :4800.
#   bash tools/og/render.sh            -> og-home.png, og-race.png, og-portfolio.png, og-memewars.png in the site root
# X caches images per URL: after re-rendering, bump the ?v= on the og:image / twitter:image tags.
set -e
cd "$(dirname "$0")/../.."
CHROME="${CHROME:-/c/Program Files/Google/Chrome/Application/chrome.exe}"
for pair in home:og-home.png kart:og-race.png portfolio:og-portfolio.png memewars:og-memewars.png; do
  page="${pair%%:*}"; out="$(pwd)/${pair#*:}"
  command -v cygpath >/dev/null && out="$(cygpath -w "$out")"
  "$CHROME" --headless=new --use-angle=swiftshader --enable-unsafe-swiftshader --hide-scrollbars --autoplay-policy=no-user-gesture-required \
    --window-size=1200,630 --virtual-time-budget=12000 --screenshot="$out" "http://localhost:4800/tools/og/$page.html" 2>&1 | grep -v '^\[' || true
done
