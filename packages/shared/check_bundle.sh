#!/usr/bin/env bash
# Bundle-size gate.
#
# Usage: check_bundle.sh <build_dir> [warn_kb] [error_kb]
#
# Sums every `.js` file under the build dir, gzips it, and prints
# warn/error verdicts against the thresholds. Exits non-zero only when
# the gzipped sum is above the error threshold so CI can plug it in
# without further wrapping.
#
# Defaults match the skill's standard: 200 KB initial JS gzipped.

set -euo pipefail

BUILD_DIR="${1:-.next/static}"
WARN_KB="${2:-180}"
ERROR_KB="${3:-200}"

if [[ ! -d "$BUILD_DIR" ]]; then
  echo "bundle-check: build dir $BUILD_DIR does not exist" >&2
  exit 2
fi

# Sum the gzipped sizes of every chunk under the build dir. We
# deliberately do NOT exclude framework chunks — those count against
# the budget too.
gz_total=0
while IFS= read -r -d '' f; do
  raw_size=$(gzip -c -- "$f" | wc -c)
  gz_total=$((gz_total + raw_size))
done < <(find "$BUILD_DIR" -type f -name '*.js' -print0)

gz_kb=$(( gz_total / 1024 ))

echo "bundle-check: total gzipped JS = ${gz_kb} KB  (warn=${WARN_KB} KB, error=${ERROR_KB} KB)"

if (( gz_kb > ERROR_KB )); then
  echo "::error::Bundle size ${gz_kb}KB exceeds error threshold ${ERROR_KB}KB" >&2
  exit 1
elif (( gz_kb > WARN_KB )); then
  echo "::warning::Bundle size ${gz_kb}KB exceeds warning threshold ${WARN_KB}KB" >&2
fi

# Top-5 largest chunks — surfaced in the CI log so a regression is
# easy to attribute.
echo
echo "bundle-check: top 5 chunks (raw size):"
find "$BUILD_DIR" -type f -name '*.js' -printf '%s\t%p\n' \
  | sort -nr \
  | head -5 \
  | awk '{ printf "  %s  %s\n", $1, $2 }'
