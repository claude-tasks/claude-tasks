#!/bin/zsh
# Builds "Claude Tasks.app" into ~/Applications and (re)starts it.
# Extra arguments go to the app (for example --demo).
set -e
cd "$(dirname "$0")"
APP="$HOME/Applications/Claude Tasks.app"
BUILD="$(pwd)/.build"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources" "$BUILD"

swiftc -O -o "$APP/Contents/MacOS/ClaudeTasks" main.swift core.swift corner.swift voice.swift remote.swift uploads.swift timeline.swift archive.swift \
  -framework AppKit -framework WebKit -framework UserNotifications -framework Carbon \
  -framework AVFAudio -framework Speech -framework Network -framework CoreImage -framework SystemConfiguration

if [ ! -f "$BUILD/AppIcon.icns" ] || [ mkicon.swift -nt "$BUILD/AppIcon.icns" ]; then
  swiftc -O -o "$BUILD/mkicon" mkicon.swift -framework AppKit
  "$BUILD/mkicon" "$BUILD/icon_1024.png"
  rm -rf "$BUILD/AppIcon.iconset" && mkdir "$BUILD/AppIcon.iconset"
  for s in 16 32 128 256 512; do
    sips -z $s $s "$BUILD/icon_1024.png" --out "$BUILD/AppIcon.iconset/icon_${s}x${s}.png" >/dev/null
    d=$((s * 2))
    sips -z $d $d "$BUILD/icon_1024.png" --out "$BUILD/AppIcon.iconset/icon_${s}x${s}@2x.png" >/dev/null
  done
  iconutil -c icns "$BUILD/AppIcon.iconset" -o "$BUILD/AppIcon.icns"
fi
cp "$BUILD/AppIcon.icns" "$APP/Contents/Resources/AppIcon.icns"

cat > "$APP/Contents/Info.plist" <<'P'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleName</key><string>Claude Tasks</string>
<key>CFBundleDisplayName</key><string>Claude Tasks</string>
<key>CFBundleIdentifier</key><string>local.claude-tasks</string>
<key>CFBundleExecutable</key><string>ClaudeTasks</string>
<key>CFBundleIconFile</key><string>AppIcon</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>1.0</string>
<key>CFBundleVersion</key><string>1</string>
<key>LSMinimumSystemVersion</key><string>13.0</string>
<key>NSHighResolutionCapable</key><true/>
<key>NSMicrophoneUsageDescription</key><string>Claude Tasks listens only while you hold the microphone button, and turns your words into text on this Mac.</string>
<key>NSSpeechRecognitionUsageDescription</key><string>Claude Tasks turns what you say into text on this Mac.</string>
<key>NSAppleEventsUsageDescription</key><string>Claude Tasks opens Terminal to start a task when VS Code is not running.</string>
</dict></plist>
P
codesign --force -s - -r='designated => identifier "local.claude-tasks"' "$APP"
# CT_NO_OPEN=1 (the installer) builds without stopping or starting anything
if [ -n "${CT_NO_OPEN:-}" ]; then echo "built $APP"; exit 0; fi
pkill -x ClaudeTasks 2>/dev/null || true
sleep 0.5
open "$APP" --args "$@"
echo "built and started $APP"
