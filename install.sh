#!/bin/bash
# Claude Tasks installer for macOS.
#
#   Install or update:  curl -fsSL https://raw.githubusercontent.com/claude-tasks/claude-tasks/main/install.sh | bash
#   From a clone:       ~/.claude-tasks/install.sh
#   Remove:             ~/.claude-tasks/install.sh --uninstall [--purge]
#
# What it does, in order:
#   1. checks macOS 13 or later and the Xcode Command Line Tools (swiftc, git, python3);
#   2. clones the code into ~/.claude-tasks, or updates it there with a fast-forward pull;
#   3. builds "Claude Tasks.app" from source into ~/Applications (built on your Mac, so
#      macOS opens it without a Gatekeeper warning);
#   4. runs bin/ct-setup install: Claude Code hooks and status line in ~/.claude/settings.json,
#      the bridge extension in VS Code, Cursor and Windsurf if they are installed, and a short
#      rule in ~/.claude/CLAUDE.md that asks Claude to report its plan (skip it with --no-rule).
#      Each file it changes is backed up first, and running it twice changes nothing;
#   5. opens the app (skip with --no-open).
#
# --uninstall removes the hooks, status line, rule and bridge, and the app. Your data in
# ~/.claude-tasks stays unless you add --purge.
#
# Environment: CLAUDE_TASKS_REPO overrides the git URL (the tests install from a local clone).
set -euo pipefail

REPO="${CLAUDE_TASKS_REPO:-https://github.com/claude-tasks/claude-tasks.git}"
DIR="$HOME/.claude-tasks"
APP="$HOME/Applications/Claude Tasks.app"
RULE=1 OPEN=1 UNINSTALL=0 PURGE=0
for a in "$@"; do
  case "$a" in
    --no-rule) RULE=0 ;;
    --no-open) OPEN=0 ;;
    --uninstall) UNINSTALL=1 ;;
    --purge) PURGE=1 ;;
    -h|--help) sed -n '2,23p' "$0" 2>/dev/null | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $a (see --help)" >&2; exit 2 ;;
  esac
done

if [ -t 1 ]; then B=$'\033[1m' G=$'\033[32m' Y=$'\033[33m' R=$'\033[31m' N=$'\033[0m'; else B='' G='' Y='' R='' N=''; fi
step() { printf '%s==>%s %s\n' "$B" "$N" "$*"; }
ok()   { printf '%s  ✓%s %s\n' "$G" "$N" "$*"; }
warn() { printf '%s  !%s %s\n' "$Y" "$N" "$*"; }
die()  { printf '%s  ✗ %s%s\n' "$R" "$*" "$N" >&2; exit 1; }

# ---------------------------------------------------------------- uninstall
if [ "$UNINSTALL" = 1 ]; then
  step "Removing Claude Tasks"
  if [ -x "$DIR/bin/ct-setup" ]; then
    "$DIR/bin/ct-setup" uninstall && ok "hooks, status line, rule and bridge removed" || warn "ct-setup uninstall reported a problem (see above)"
  fi
  pkill -x ClaudeTasks 2>/dev/null || true
  for job in local.claude-tasks local.claude-tasks.iphone-renew; do
    launchctl bootout "gui/$(id -u)/$job" 2>/dev/null || true
    rm -f "$HOME/Library/LaunchAgents/$job.plist"
  done
  if [ -d "$APP" ]; then rm -rf "$APP" && ok "removed $APP"; fi
  if [ "$PURGE" = 1 ]; then
    rm -rf "$DIR" && ok "removed $DIR with all its data"
  else
    ok "kept your data in $DIR (add --purge to delete it)"
  fi
  exit 0
fi

# ---------------------------------------------------------------- checks
step "Checking this Mac"
[ "$(uname -s)" = Darwin ] || die "Claude Tasks runs on macOS only."
MAJOR=$(sw_vers -productVersion | cut -d. -f1)
[ "$MAJOR" -ge 13 ] || die "macOS 13 Ventura or later is needed (this Mac has $(sw_vers -productVersion))."
ok "macOS $(sw_vers -productVersion)"
if ! xcode-select -p >/dev/null 2>&1 || ! xcrun --find swiftc >/dev/null 2>&1; then
  xcode-select --install 2>/dev/null || true
  die "The Xcode Command Line Tools are needed. A window to install them has opened: finish it, then run this installer again."
fi
ok "Command Line Tools ($(xcrun swiftc --version 2>&1 | head -1 | sed -E 's/.*(Swift version [0-9.]+).*/\1/'))"
[ -x /usr/bin/python3 ] && /usr/bin/python3 -c 'import sys' 2>/dev/null || die "/usr/bin/python3 does not run; reinstall the Command Line Tools."
if command -v claude >/dev/null 2>&1; then ok "Claude Code found"; else warn "Claude Code (the claude command) was not found. Install it from https://claude.com/claude-code; the board fills in once you use it."; fi

# ---------------------------------------------------------------- code
if [ -d "$DIR/.git" ]; then
  step "Updating $DIR"
  git -C "$DIR" fetch --quiet origin || die "Could not reach $(git -C "$DIR" remote get-url origin)"
  if ! git -C "$DIR" merge --ff-only --quiet '@{u}' 2>/dev/null; then
    # the published history was rewritten: take it as it is, unless you changed the code yourself
    [ -z "$(git -C "$DIR" status --porcelain --untracked-files=no)" ] ||
      die "You have changed files in $DIR. Commit or stash them, then run again."
    git -C "$DIR" reset --hard --quiet '@{u}'
  fi
  ok "now at $(git -C "$DIR" log -1 --format='%h %s')"
elif [ -e "$DIR" ] && [ -n "$(ls -A "$DIR" 2>/dev/null)" ]; then
  # an older copy without git: put the code next to the data that is already there
  step "Adding the code to the existing $DIR"
  TMP=$(mktemp -d)
  git clone --quiet --depth 1 "$REPO" "$TMP/src" || die "Could not download $REPO"
  rsync -a "$TMP/src/" "$DIR/"
  rm -rf "$TMP"
  ok "code copied into $DIR, your data left as it was"
else
  step "Downloading Claude Tasks into $DIR"
  git clone --quiet --depth 1 "$REPO" "$DIR" || die "Could not download $REPO"
  ok "downloaded $(git -C "$DIR" log -1 --format='%h')"
fi

# chat copies and prompts live here: only you may read them
chmod 700 "$DIR"

# ---------------------------------------------------------------- build
step "Building the app (under a minute)"
LOG="$DIR/.build-install.log"
if ! CT_NO_OPEN=1 "$DIR/app/build.sh" >"$LOG" 2>&1; then
  tail -25 "$LOG" >&2
  die "The build failed (the whole output is in $LOG)."
fi
ok "built $APP"

# ---------------------------------------------------------------- connect to Claude Code
step "Connecting to Claude Code"
SETUP_ARGS=(install)
[ "$RULE" = 1 ] && SETUP_ARGS+=(--ctask-rule)
"$DIR/bin/ct-setup" "${SETUP_ARGS[@]}" || warn "Some steps did not finish (see above). The app's Settings can retry them."

# ---------------------------------------------------------------- done
if [ "$OPEN" = 1 ]; then
  pkill -x ClaudeTasks 2>/dev/null || true
  sleep 0.5
  open "$APP"
fi
cat <<EOF

${B}Claude Tasks is installed.${N}
  • Start a Claude Code session (in a terminal or VS Code): its card appears on the board.
  • Already-open sessions show up after their next message.
  • The iPhone: Settings → Connections → iPhone in the app shows a QR code.
  • Update later by running this installer again; remove with: $DIR/install.sh --uninstall
EOF
