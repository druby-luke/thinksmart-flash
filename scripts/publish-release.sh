#!/usr/bin/env bash
# Publishes one image set as a GitHub release, for the tool's release source (PLAN.md §5):
#   tag = the set name (build37, build15-clean); assets = the images + SHA256SUMS (+ EXPANDED.tsv, DEVICE-COMMIT).
# Never uploads flash.log or flash-summary reports (they contain unit serials).
#
# Usage: scripts/publish-release.sh <flash/flash-images-TAG> [owner/repo] [--force]
#   Default repo: druby-luke/thinksmart-view-lineageos24. Needs the gh CLI, logged in.
#   Refuses a set that didn't pass VERIFY OK + boot on the test unit (shell pipeline or this tool),
#   unless --force.
set -euo pipefail
DIR="${1:?usage: publish-release.sh <flash-images-TAG dir> [owner/repo] [--force]}"
REPO="druby-luke/thinksmart-view-lineageos24"; FORCE=0
for a in "${@:2}"; do case "$a" in --force) FORCE=1;; */*) REPO="$a";; *) echo "unknown arg $a"; exit 2;; esac; done
DIR="${DIR%/}"; NAME="$(basename "$DIR")"; TAG="${NAME#flash-images-}"
[[ "$NAME" == flash-images-* && "$TAG" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "not a flash-images-<tag> folder: $DIR"; exit 2; }
[ -f "$DIR/SHA256SUMS" ] || { echo "no SHA256SUMS in $DIR"; exit 2; }

echo "== hashes"; (cd "$DIR" && sha256sum -c --quiet SHA256SUMS) || { echo "hash mismatch: not publishing"; exit 1; }
[ ! -f "$DIR/EXPANDED.tsv" ] || [ -f "$DIR/userdata-wipe.img" ] || { echo "EXPANDED.tsv without wipe images?"; exit 1; }

echo "== tested on the test unit?"
ok=0
grep -q '^VERIFY OK' "$DIR/flash-summary.txt" 2>/dev/null && ok=1
for j in "$DIR"/flash-summary-*.json; do
  [ -f "$j" ] || continue
  python3 -I -c 'import json,sys; r=json.load(open(sys.argv[1])); sys.exit(0 if not r.get("simulated") and r.get("verify") and all(v["ok"] for v in r["verify"]) and r.get("bootSeconds") else 1)' "$j" && ok=1
done
if [ $ok = 0 ] && [ $FORCE = 0 ]; then echo "no VERIFY OK + boot for $TAG: flash it on the test unit first (or --force)"; exit 1; fi

gh release view "$TAG" --repo "$REPO" >/dev/null 2>&1 && { echo "release $TAG already exists in $REPO"; exit 1; }

FILES=("$DIR"/*.img "$DIR/SHA256SUMS")
[ -f "$DIR/DEVICE-COMMIT" ] && FILES+=("$DIR/DEVICE-COMMIT")
[ -f "$DIR/EXPANDED.tsv" ] && FILES+=("$DIR/EXPANDED.tsv")
COMMIT="$(cat "$DIR/DEVICE-COMMIT" 2>/dev/null || echo 'unknown')"
KIND=update; [ -f "$DIR/userdata-wipe.img" ] && KIND=clean
NOTES="$(cat <<NOTES
Image set **$TAG** ($KIND) for the Lenovo ThinkSmart View CD-18781Y.

Device tree: \`$COMMIT\`

Flash it with ThinkSmart Flash (it downloads and checks this release itself), or by hand: \`sha256sum -c SHA256SUMS\`, then flash-clean.sh.
$( [ $KIND = update ] && echo 'Update set: boot, system, vendor only; keeps data.' || echo 'Clean set: also wipes userdata, cache and metadata.' )
NOTES
)"
echo "== publishing $TAG to $REPO: ${FILES[*]##*/}"
gh release create "$TAG" "${FILES[@]}" --repo "$REPO" --title "$TAG: ${COMMIT#* }" --notes "$NOTES"
echo "done: https://github.com/$REPO/releases/tag/$TAG"
