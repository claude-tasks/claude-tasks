#!/bin/zsh
# Builds the Claude Tasks iPhone app.
#   ./build.sh           compile only, unsigned: checks the code
#   ./build.sh install   sign with the Apple ID in Xcode and install on the iPhone
#   ./build.sh install --fresh   the same with a new signing profile (renew.sh)
# The team and the iPhone come from local.env (not in git): TEAM=... DEVICE=...
# BUNDLE=... there gives the app your own identifier: Apple lets only one team use each one.
# A free Apple ID signs the app for 7 days; renew.sh signs it again before then.
set -u
cd "${0:A:h}"
mkdir -p .build
[[ -f local.env ]] && source ./local.env
APP=.build/Release-iphoneos/ClaudeTasks.app
BUNDLE=${BUNDLE:-local.claudetasks.iphone.a7f2}
BUILD=(xcodebuild -project ClaudeTasks.xcodeproj -target ClaudeTasks -configuration Release -sdk iphoneos
       SYMROOT="$PWD/.build" build -quiet)

if [[ ${1:-} != install ]]; then
  "${BUILD[@]}" CODE_SIGNING_ALLOWED=NO && echo "compiled (unsigned)"
  exit
fi

[[ -n ${TEAM:-} ]] || { echo "no TEAM in local.env"; exit 1; }
[[ -n ${DEVICE:-} ]] || DEVICE=$(xcrun devicectl list devices 2>/dev/null | grep -oE '0000[0-9A-F]{4}-[0-9A-F]{16}' | head -1)
[[ -n ${DEVICE:-} ]] || { echo "no iPhone found"; exit 1; }

# --fresh (renew.sh): drop this app's signing profile, so Xcode asks Apple for a new 7-day one
# instead of reusing the one that is about to run out
if [[ ${2:-} == --fresh ]]; then
  for f in ~/Library/Developer/Xcode/UserData/Provisioning\ Profiles/*.mobileprovision(N) \
           ~/Library/MobileDevice/Provisioning\ Profiles/*.mobileprovision(N); do
    security cms -D -i "$f" 2>/dev/null | grep -q "\.$BUNDLE</string>" && rm -f "$f"
  done
fi

"${BUILD[@]}" -allowProvisioningUpdates -allowProvisioningDeviceRegistration \
  DEVELOPMENT_TEAM="$TEAM" CODE_SIGN_STYLE=Automatic PRODUCT_BUNDLE_IDENTIFIER="$BUNDLE" || { echo "signing or build failed"; exit 2; }
xcrun devicectl device install app --device "$DEVICE" "$APP" >/dev/null || { echo "install failed (iPhone away or locked?)"; exit 3; }

# when this signature stops working, from the profile inside the app
date +%s > .build/installed-at
security cms -D -i "$APP/embedded.mobileprovision" 2>/dev/null > .build/profile.plist
/usr/bin/python3 -I -c '
import plistlib, sys
p = plistlib.load(open(sys.argv[1], "rb"))
print(int(p["ExpirationDate"].timestamp()))' .build/profile.plist > .build/expires-at
rm -f .build/profile.plist
echo "installed; it opens until $(date -r "$(cat .build/expires-at)" '+%a %d %b %H:%M')"
