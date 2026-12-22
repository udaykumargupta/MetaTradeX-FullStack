#!/bin/sh
# Copies the chart pages (TradeView = pro.html, Standard = std.html, Depth = depth.html) and their code from the
# TradeEyeShot extension into public/charts/, where the app shows them in iframes (src/components/CoinChart.jsx).
# The pages run unchanged; public/charts/src/chrome-shim.js (kept here, not copied) stands in for the extension's
# chrome.storage, and is added before the pages' first script.
#   sh scripts/sync-charts.sh [path/to/tradeeyeshot]     (default: ../../tradeeyeshot, next to this repo)
set -eu
cd "$(dirname "$0")/.."
SRC=${1:-../../tradeeyeshot}
[ -f "$SRC/pro.html" ] || { echo "no TradeEyeShot checkout at $SRC" >&2; exit 1; }
OUT=public/charts
mkdir -p "$OUT/src" "$OUT/vendor/fonts"
for f in defaults.js kline.js kline.css kline-icons.js feed.js store.js formula.js market.js goto.js draw-tools.js \
         draw-geom.js indicators.js axis.js std.js std.css depth.js depth.css; do
  cp "$SRC/src/$f" "$OUT/src/$f"
done
cp "$SRC/vendor/chart-core.min.js" "$SRC/vendor/chart-core.LICENSE" "$OUT/vendor/"
cp "$SRC"/vendor/fonts/* "$OUT/vendor/fonts/"
for page in pro.html std.html depth.html; do
  # the shim goes in before src/defaults.js (the first script that reads chrome.storage)
  perl -pe 's#^(\s*)<script src="src/defaults.js"></script>#$1<script src="src/chrome-shim.js"></script>\n$1<script src="src/defaults.js"></script>#' \
    "$SRC/$page" > "$OUT/$page"
  grep -q 'src/chrome-shim.js' "$OUT/$page" || { echo "could not add the shim to $page" >&2; exit 1; }
done
echo "charts synced from $SRC ($(cd "$SRC" && git log -1 --format='%h %s' 2>/dev/null || echo 'no git'))"
