<div align="center">

# Claude Tasks

**A live board for every Claude Code session on your Mac, and on your iPhone.**

See what each session is doing, which one waits for you, and answer it from one window instead of hunting through terminals.

[![tests](https://github.com/claude-tasks/claude-tasks/actions/workflows/test.yml/badge.svg)](https://github.com/claude-tasks/claude-tasks/actions/workflows/test.yml)
[![macOS 13+](https://img.shields.io/badge/macOS-13%2B-black?logo=apple)](#install)
[![MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

[Install](#install) · [Features](#features) · [iPhone](#on-the-iphone) · [Privacy](#privacy) · [Українською](README.uk.md)

<img src="docs/board.gif" width="420" alt="The Claude Tasks board on a Mac: steps tick off, a session asks for permission to push and gets a yes, a task finishes">
&nbsp;&nbsp;
<img src="docs/board-iphone.png" width="260" alt="The same board on an iPhone">

<sub>Unofficial. Not made by or affiliated with Anthropic.</sub>

</div>

## Why

Run three or four Claude Code sessions at once and you spend half your time flipping between terminals to see which one finished, which one is asking for permission, and which one has been stuck on an error for ten minutes. Claude Tasks puts them all on one board and lets you act on them from there.

## Install

```bash
curl -fsSL https://raw.githubusercontent.com/claude-tasks/claude-tasks/main/install.sh | bash
```

The installer checks your Mac, downloads the code into `~/.claude-tasks`, builds the app from source into `~/Applications` (about a minute), connects it to Claude Code, and opens it. Already-open sessions appear on the board after their next message.

**Needs:** macOS 13 or later, the Xcode Command Line Tools (the installer offers them if missing), and [Claude Code](https://claude.com/claude-code).

<details>
<summary>What exactly does the installer change?</summary>

- `~/.claude/settings.json`: one hook entry per Claude Code event the board listens to, and a status line if you have none. The file is backed up first (`settings.json.bak-<date>-<time>`); your other settings and hooks are left alone.
- `~/.claude/CLAUDE.md`: a short rule between `claude-tasks` markers asking Claude to report multi-step work as a plan, which the cards show as steps. Skip it with `--no-rule`.
- VS Code, Cursor and Windsurf, if installed: a small bridge extension so the board can type into their terminals.
- `~/Applications/Claude Tasks.app`, built on your Mac, so macOS opens it without a Gatekeeper warning.

Run it twice and nothing changes. The app's Settings, Connections tab shows each item and can remove them.
</details>

**Update:** run the same command again. **Remove:** `~/.claude-tasks/install.sh --uninstall` (add `--purge` to delete your data too).

## Features

| | |
|---|---|
| **Every session, one board** | Terminal, tmux, VS Code, Cursor and Windsurf sessions, each with its state, time, context used and time left. Orange is working, yellow waits for you, green is done, red is an error. |
| **The plan, step by step** | Claude reports its plan with a tiny `ctask` command, and the card shows your request, the steps done, the one in progress and those still ahead. |
| **Answer from the card** | Permission prompts and Claude's questions become buttons on the card. Type a reply or hold the mic and speak; the words go into that session's terminal. |
| **Queue tasks** | Add a task with a folder and the tasks it waits for, and it starts by itself when they are done. |
| **Notifications** | A Mac notification when a session waits for you, fails, or finishes a long turn. |
| **Work log and stats** | Every tool call of a session as a readable timeline, and how your hours went across projects this week. |
| **Archive** | Closed chats move to a searchable archive with a copy of their history, and any of them can be reopened where it left off. |
| **iPhone** | The same board on your phone over Wi-Fi, or from anywhere with [Tailscale](https://tailscale.com). It buzzes when a session waits for you. |
| **English and Ukrainian** | The interface follows your system language or the one you pick. |

Show or hide the window from any app with <kbd>⌃⌥⌘T</kbd>.

## On the iPhone

Turn on **iPhone** in Settings, Connections, and scan the QR code.

- **In Safari:** scan with the Camera and add the page to the Home Screen. Nothing to build.
- **As an app:** `ios/` holds a small native app (vibration, quick actions, the screen kept on). Build it with Xcode and your own Apple ID: set `TEAM=` and a unique `BUNDLE=` in `ios/local.env`, then run `ios/build.sh install` with the iPhone plugged in. A free Apple ID signs it for 7 days; `ios/renew.sh` signs it again.
- **Away from home:** install Tailscale on the Mac and the iPhone with the same account, and the Connections tab shows a second QR code that works over any network. The Mac has to stay awake.

The phone only sees the board while its page or app is open: closed, it cannot be woken without Apple's paid push service.

## Privacy

Everything stays on your Mac. The app has no server, no account and no analytics, and sends nothing anywhere. Its data lives in `~/.claude-tasks`. The iPhone connection is off until you turn it on, and then only a device that scanned the QR code, which carries a random key, can open the board. On Wi-Fi that connection is not encrypted, so turn it on only on networks you trust, or use Tailscale. More in [SECURITY.md](SECURITY.md).

## How it works

```
Claude Code ──hooks──▶ hook.py ──▶ ~/.claude-tasks/sessions/*.json ──▶ Claude Tasks.app (Swift + WebKit)
                                                                          │
VS Code / Cursor / Windsurf ◀── bridge extension (types into terminals) ◀─┤
                                                                          └──▶ iPhone (local HTTP, key)
```

- `hook.py` and `hooklib.py`: the hook Claude Code runs on each event. Python from macOS, no packages, about 20 ms an event.
- `app/`: the Mac app in Swift (AppKit and WebKit), built with `swiftc`, no Xcode project.
- `ui/`: the board itself, plain HTML, CSS and JavaScript with no framework and no build step.
- `bin/ctask`: the command Claude uses to report its plan. `bin/ct-setup` installs and removes the hooks.
- `ios/`: the iPhone app, a thin native shell around the same board.

## Development

```bash
app/build.sh                         # build and restart the Mac app
node tests/test_page.js              # the board in headless Chrome against a fake Mac
/usr/bin/python3 -I tests/test_hook.py
/usr/bin/python3 -I tests/test_app.py   # the real app in a test mode, on its own data folder
ios/test.sh                          # the iPhone app's pairing and Tailscale logic
```

The page tests need Google Chrome. `CT_SHOTS=<folder> node tests/test_page.js "README pictures"` redraws the pictures above from made-up data; the test file has the `ffmpeg` line that turns the frames into the GIF. Issues and pull requests are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE). Claude and Claude Code are trademarks of Anthropic, PBC; this project is not affiliated with Anthropic.
