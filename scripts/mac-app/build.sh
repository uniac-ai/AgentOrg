#!/usr/bin/env bash
# After the workspace build: scripts/mac-app/build.sh NODE_ARCHIVE NEW_OUTPUT_DIRECTORY COMPUTER_INPUT
# Keep the extracted app for local proof. Only release/ is a candidate for publication.
set -euo pipefail
umask 022
export COPYFILE_DISABLE=1 LC_ALL=C
unset NODE_OPTIONS NODE_PATH TAR_OPTIONS
die() { printf '%s\n' "$1" >&2; exit 1; }

[[ $# == 3 && $3 == /* ]] || die 'Expected the pinned Node archive, a new output directory and an absolute desktop input path.'
[[ $(uname -sm) == 'Darwin arm64' ]] || die 'The desktop build needs an arm64 Mac.'
[[ -f $1 && ! -L $1 ]] || die 'Expected a regular Node archive.'
out="$(cd "$(dirname "$2")" && pwd -P)/$(basename "$2")"
[[ ! -e $out && ! -L $out ]] || die 'The output must be new.'
root="$(cd "$(dirname "$0")/../.." && pwd -P)"
work="$(mktemp -d "$(dirname "$out")/.agentorg-desktop.XXXXXXXX")"
trap 'rm -rf "$work"' EXIT
cp "$1" "$work/node.tar.gz"
cd "$root"
src="$root/scripts/mac-app"
version="$(node -p 'require("./packages/app/package.json").version')"
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die 'Invalid app version.'

# One pin for the official Node archive, shared with the installer. Extract only
# the executable and its notices. Nothing is downloaded by the app.
pin() { sed -n "s/^$1=\"\(.*\)\"\$/\1/p" install.sh; }
node_version="$(pin NODE_VERSION)"
node_sum="$(pin NODE_SHA256)"
[[ $node_version =~ ^24\.[0-9]+\.[0-9]+$ && $node_sum =~ ^[a-f0-9]{64}$ ]] || die 'Invalid Node pin.'
(cd "$work" && printf '%s  node.tar.gz\n' "$node_sum" | shasum -a 256 -c -)
node_root="node-v$node_version-darwin-arm64"

stage="$work/stage"
node scripts/distribution.mjs "$stage" "$3"
app="$work/AgentOrg.app"
bin="$app/Contents/MacOS"
resources="$app/Contents/Resources"
plist="$app/Contents/Info.plist"
mkdir -p "$bin" "$resources"
icon="$src/Resources/AgentOrg.icns"
[[ -f $icon && ! -L $icon && ! -L $src/Resources ]] || die 'Expected the desktop icon.'
cp "$icon" "$resources/AgentOrg.icns"
mkdir "$resources/runtime"
mv "$stage/agentorg" "$resources/agentorg"
# Node reads the packaged scripts as data, including npm packages' command entries.
find "$resources/agentorg" -type f -links 1 -exec chmod a-x {} +
tar -xOzf "$work/node.tar.gz" "$node_root/bin/node" > "$bin/node"
tar -xOzf "$work/node.tar.gz" "$node_root/LICENSE" > "$resources/runtime/LICENSE"
chmod 755 "$bin/node"
cp "$src/Info.plist" "$plist"
plutil -replace CFBundleShortVersionString -string "$version" "$plist"
plutil -replace CFBundleVersion -string "$version" "$plist"
xcrun swiftc -swift-version 5 -parse-as-library -O -target arm64-apple-macosx14.0 \
  -module-cache-path "$work/swift-cache" -framework AppKit -framework SwiftUI -framework WebKit \
  "$src"/Sources/*.swift -o "$bin/AgentOrg"

# Local ad-hoc signatures only. Sign nested code before sealing the entire app.
for program in "$bin/node" "$bin/AgentOrg"; do
  [[ $(lipo -archs "$program") == arm64 ]] || die 'Expected an arm64 executable.'
done
codesign --force --sign - --timestamp=none "$bin/node"
codesign --verify --strict "$bin/node"
codesign --force --sign - --timestamp=none "$app"
codesign --verify --deep --strict "$app"

# Round-trip the final zip into a fresh path with spaces, then compare the actual
# contents, including the standalone archives' frontend bytes and digest.
result="$work/Delivery check"
drop="$result/release"
mkdir -p "$drop"
zip="AgentOrg-$version-mac-arm64.zip"
ditto -c -k --norsrc --keepParent "$app" "$drop/$zip"
unzip -Z1 "$drop/$zip" | awk -F/ '
  $1 != "AgentOrg.app" || NF < 2 { exit 1 }
  { for (i = 2; i <= NF; i++) if ($i ~ /^([.][.]|[.]DS_Store|[.]_.*|__MACOSX)$/) exit 1 }
'
ditto -x -k --norsrc "$drop/$zip" "$result"
received="$result/AgentOrg.app"
diff -qr "$app" "$received" >/dev/null
cmp "$icon" "$received/Contents/Resources/AgentOrg.icns"
codesign --verify --strict "$received/Contents/MacOS/node"
codesign --verify --deep --strict "$received"
xcrun otool -L "$received/Contents/MacOS/AgentOrg" | awk '
  $1 == "/System/Library/Frameworks/WebKit.framework/Versions/A/WebKit" { linked = 1 }
  END { exit !linked }
' || die 'Expected the extracted host to link system WebKit.'

files=("$zip")
for role in coordinator frontend provider; do
  file="agentorg-$role-$version.tgz"
  if [[ $role == provider ]]; then file="agentorg-provider-$version-mac-arm64.tgz"; fi
  files+=("$file")
  mv "$stage/$file" "$drop/"
  mkdir "$work/$role"
  tar -xzf "$drop/$file" -C "$work/$role"
done
node "$src/verify.mjs" "$received" "$work" "$drop/agentorg-frontend-$version.tgz"
(
  cd "$drop"
  shasum -a 256 "${files[@]}" > SHA256SUMS
  shasum -a 256 -c SHA256SUMS
)
mkdir "$out"
mv "$received" "$drop" "$out/"
