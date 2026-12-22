#!/bin/zsh
# launchd runs this every 6 hours (~/Library/LaunchAgents/local.claude-tasks.iphone-renew.plist).
# A free Apple ID signs the iPhone app for 7 days. From day 5 on, this signs it again and
# installs it over the Wi-Fi (or the cable), and keeps trying at each run until it works.
# When the end is less than 2 days away and it still has not worked, the Mac says so.
cd "${0:A:h}"
mkdir -p .build
LOG=.build/renew.log
now=$(date +%s)
last=$(cat .build/installed-at 2>/dev/null || echo 0)
(( now - last < 5 * 86400 )) && [[ ${1:-} != --force ]] && exit 0

{ echo "== $(date '+%Y-%m-%d %H:%M')"; ./build.sh install --fresh; } >> "$LOG" 2>&1 && exit 0

ends=$(cat .build/expires-at 2>/dev/null || echo 0)
left=$(( (ends - now) / 3600 ))
if (( left < 48 )); then
  osascript -e "display notification \"The iPhone app stops opening in about $left hours. Unlock the iPhone on the same Wi-Fi as the Mac, or connect the cable: it renews by itself.\" with title \"Claude Tasks\""
fi
tail -n 200 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"
exit 1
