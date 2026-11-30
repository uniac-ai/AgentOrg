#!/usr/bin/env bash
# The Node install.sh pins, against nodejs.org's own sums: NODE_SHA256 must be the sum
# SHASUMS256.txt of NODE_VERSION gives the darwin-arm64 tarball install.sh downloads. It reads the
# network, so CI runs it as a step of its own, outside npm test.
# Usage: scripts/check-node-sum.sh [install.sh]
set -euo pipefail

script="${1:-$(cd "$(dirname "$0")/.." && pwd)/install.sh}"
pin() { sed -n "s/^$1=\"\(.*\)\"\$/\1/p" "$script"; }
version="$(pin NODE_VERSION)"
sum="$(pin NODE_SHA256)"
[ -n "$version" ] && [ -n "$sum" ] || { echo "$script pins no NODE_VERSION or NODE_SHA256" >&2; exit 1; }
file="node-v$version-darwin-arm64.tar.gz"
# The file the sum is checked for is the one install.sh downloads.
# shellcheck disable=SC2016
grep -qF 'https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-darwin-arm64.tar.gz' "$script" ||
  { echo "$script downloads another Node than $file" >&2; exit 1; }
sums="$(curl -fsSL --retry 2 "https://nodejs.org/dist/v$version/SHASUMS256.txt")" ||
  { echo "Couldn't read nodejs.org's sums for Node $version" >&2; exit 1; }
published="$(awk -v file="$file" '$2 == file { print $1 }' <<<"$sums")"
[ -n "$published" ] || { echo "nodejs.org gives no sum for $file" >&2; exit 1; }
[ "$sum" = "$published" ] ||
  { echo "install.sh's NODE_SHA256 is $sum, but nodejs.org's sum for $file is $published" >&2; exit 1; }
echo "install.sh's NODE_SHA256 is nodejs.org's sum for $file"
