#!/usr/bin/env bash
# Run from the AgentOrg root with a scoped clean environment.
set -euo pipefail
umask 077
[[ $# == 2 && $1 == /* && $2 == /* ]] || exit 1
source_root="$1"
stage="$2"
revision="$(node scripts/mac-app/computer-source.mjs "$source_root" "$stage/isolated-source")"
(
  cd "$stage/isolated-source"
  npm ci --ignore-scripts --no-audit --no-fund
  export npm_config_offline=true
  npm --offline --ignore-scripts run build
  node scripts/desktop-pack.mjs --revision "$revision" --out "$stage/packs"
)
node scripts/mac-app/computer-input.mjs "$stage/packs" "$stage/input"
