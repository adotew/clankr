#!/bin/sh
# Builds the app and replaces /Applications/Clankr.app with it.
set -eu
cd "$(dirname "$0")/.."

npm run app

# electron-builder writes to dist/mac-<arch>/.
for app in dist/mac*/Clankr.app; do break; done
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# By path, so a running dev build is left alone.
pkill -if /Applications/Clankr.app/ && sleep 1 || true
# The old copy is moved aside first, so a failed copy doesn't leave no app at all.
[ -e /Applications/Clankr.app ] && mv /Applications/Clankr.app "$tmp/old.app"
cp -R "$app" /Applications/Clankr.app
# Replacing the app in place leaves the old icon cached by LaunchServices and the Dock.
touch /Applications/Clankr.app
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f /Applications/Clankr.app
killall Dock || true
open /Applications/Clankr.app
echo "Installed /Applications/Clankr.app"
