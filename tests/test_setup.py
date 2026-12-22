#!/usr/bin/python3 -I
"""Tests for bin/ct-setup and bin/statusline. Run: /usr/bin/python3 -I tests/test_setup.py

HOME points at a temporary folder, so the real ~/.claude is never read or
written. The editors' command-line tools are stubs: VS Code inside a fake app
bundle (CT_SETUP_APP_DIRS), Cursor on PATH, Windsurf missing."""
import glob
import json
import os
import stat
import subprocess
import sys
import tempfile
import zipfile

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SETUP = os.path.join(HERE, "bin", "ct-setup")
HOOK = os.path.join(HERE, "hook.py")
STATUSLINE = os.path.join(HERE, "bin", "statusline")

tmp = os.path.realpath(tempfile.mkdtemp(prefix="ct-setup-test-"))
HOME = os.path.join(tmp, "home")
DATA = os.path.join(tmp, "data")
APPS = os.path.join(tmp, "Apps")
BIN = os.path.join(tmp, "bin")
CLAUDE = os.path.join(HOME, ".claude")
SETTINGS = os.path.join(CLAUDE, "settings.json")
CLAUDE_MD = os.path.join(CLAUDE, "CLAUDE.md")
assert HOME != os.path.expanduser("~")
for d in (CLAUDE, DATA, BIN):
    os.makedirs(d)

STUB = r'''#!/usr/bin/python3 -I
import json, os, sys, zipfile
me = os.path.abspath(__file__)
state = me + ".state"
exts = json.load(open(state)) if os.path.exists(state) else []
with open(os.path.join(%r, "calls.log"), "a") as f:
    f.write(json.dumps([os.path.basename(me)] + sys.argv[1:]) + "\n")
a = sys.argv[1:]
# where the editor keeps its extensions, as VS Code and Cursor do
folder = os.path.join(os.environ["HOME"], {"code": ".vscode", "cursor": ".cursor"}[os.path.basename(me)],
                      "extensions", "local.claude-tasks-bridge-1.1.0")
if a[:1] == ["--list-extensions"]:
    print("\n".join(exts))
elif a[:1] == ["--install-extension"]:
    names = zipfile.ZipFile(a[1]).namelist()
    assert "extension/package.json" in names and "extension/bridge.js" in names
    exts = sorted(set(exts) | {"local.claude-tasks-bridge"})
    os.makedirs(folder, exist_ok=True)
elif a[:1] == ["--uninstall-extension"]:
    exts = [e for e in exts if e != a[1]]
    if os.path.isdir(folder):
        os.rmdir(folder)
json.dump(exts, open(state, "w"))
''' % tmp


def stub(path):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        f.write(STUB)
    os.chmod(path, os.stat(path).st_mode | stat.S_IEXEC)


stub(os.path.join(APPS, "Visual Studio Code.app", "Contents", "Resources", "app", "bin", "code"))
stub(os.path.join(BIN, "cursor"))

ENV = {"HOME": HOME, "CLAUDE_TASKS_HOME": DATA, "CT_SETUP_APP_DIRS": APPS, "PATH": BIN + ":/usr/bin:/bin",
       "LC_ALL": "en_US.UTF-8"}
failures = []


def check(cond, what):
    print(("  ok    " if cond else "  FAIL  ") + what)
    if not cond:
        failures.append(what)


def setup(*args, env=None):
    p = subprocess.run(["/usr/bin/python3", "-I", SETUP] + list(args) + ["--json"], env=env or ENV,
                       capture_output=True, text=True, timeout=120)
    try:
        out = json.loads(p.stdout)
    except ValueError:
        print(p.stdout, p.stderr)
        raise
    return out, {x["id"]: x for x in out["items"]}


def calls():
    try:
        return [json.loads(l) for l in open(os.path.join(tmp, "calls.log"))]
    except OSError:
        return []


def read(path):
    with open(path, encoding="utf-8") as f:
        return f.read()


def backups():
    return sorted(glob.glob(SETTINGS + ".bak-*"))


ORIGINAL = {
    "model": "opus",
    "permissions": {"allow": ["Bash(ls:*)"]},
    "hooks": {
        "PreToolUse": [{"matcher": "Bash", "hooks": [{"type": "command", "command": "~/bin/guard.sh"}]}],
        "Stop": [{"hooks": [{"type": "command", "command": "say done"}]}],
    },
}
with open(SETTINGS, "w") as f:
    json.dump(ORIGINAL, f, indent=2)
ORIGINAL_TEXT = read(SETTINGS)
MD = "# My rules\n\nAlways answer in English.\n"
with open(CLAUDE_MD, "w") as f:
    f.write(MD)
CMD = 'LC_ALL=en_US.UTF-8 /usr/bin/python3 -I -S "%s"' % HOOK
EVENTS = {"SessionStart", "UserPromptSubmit", "PreToolUse", "PermissionRequest", "PostToolUse",
          "PostToolUseFailure", "PermissionDenied", "Notification", "SubagentStop", "Stop", "StopFailure",
          "Interrupt", "SessionEnd"}
BACKGROUND = {"PermissionRequest", "PostToolUse", "PostToolUseFailure", "PermissionDenied", "Notification",
              "SubagentStop"}
PRE = "Bash|AskUserQuestion|Agent"


def ours(data):
    found = {}
    for event, groups in data.get("hooks", {}).items():
        for g in groups:
            for h in g["hooks"]:
                if HOOK in h.get("command", ""):
                    found.setdefault(event, []).append((g.get("matcher"), h))
    return found


print("1. status before install")
out, it = setup("status")
check(out["ok"] is False and it["hooks"]["ok"] is False and "Not connected" in it["hooks"]["detail"], "hooks missing")
check(set(it) == {"hooks", "statusline", "bridge-vscode", "bridge-cursor", "bridge-windsurf", "ctask-rule"},
      "the six items of contract C4")
check(it["bridge-windsurf"]["ok"] is False and "not found" in it["bridge-windsurf"]["detail"],
      "a missing editor is ok:false with a plain detail")
check(read(SETTINGS) == ORIGINAL_TEXT and not backups(), "status changes nothing")

print("2. install")
out, it = setup("install", "--ctask-rule")
data = json.loads(read(SETTINGS))
check(out["ok"] is True and it["hooks"]["ok"], "install ok, hooks connected (%s)" % it["hooks"]["detail"])
found = ours(data)
check(set(found) == EVENTS and all(len(v) == 1 for v in found.values()), "one entry for each of the 13 events")
check(all(h["command"] == CMD for v in found.values() for _, h in v), "command: LC_ALL=en_US.UTF-8 python3 -I -S")
check(found["PreToolUse"][0][0] == PRE and found["PostToolUse"][0][0] == "*" and found["Stop"][0][0] is None,
      "PreToolUse matches Bash, AskUserQuestion and Agent only, the other tool events every tool")
check(all((h.get("async") is True) == (e in BACKGROUND) and h["timeout"] == 10 for e, v in found.items() for _, h in v),
      "PreToolUse, the prompt, Stop and session events in the foreground, the rest in the background")
check(data["hooks"]["PreToolUse"][0] == ORIGINAL["hooks"]["PreToolUse"][0] and
      data["hooks"]["Stop"][0] == ORIGINAL["hooks"]["Stop"][0], "the user's own hooks are untouched")
check(data["model"] == "opus" and data["permissions"] == ORIGINAL["permissions"], "other settings untouched")
b = backups()
check(len(b) == 1 and read(b[0]) == ORIGINAL_TEXT, "settings.json backed up first (%s)" % (os.path.basename(b[0]) if b else "none"))
check(data["statusLine"]["command"] == 'LC_ALL=en_US.UTF-8 /usr/bin/python3 -I -S "%s"' % STATUSLINE and
      it["statusline"]["ok"], "the status line is set, as none was")
md = read(CLAUDE_MD)
check(md.startswith(MD) and "<!-- claude-tasks:begin -->" in md and "ctask plan -r" in md and md.endswith(
    "<!-- claude-tasks:end -->\n"), "the ctask rule added after the user's own text")
check(it["bridge-vscode"]["ok"] and it["bridge-cursor"]["ok"] and not it["bridge-windsurf"]["ok"],
      "the bridge installed into VS Code (app bundle) and Cursor (PATH); Windsurf not found")
inst = [c for c in calls() if c[1] == "--install-extension"]
check(sorted(c[0] for c in inst) == ["code", "cursor"] and not any(os.path.exists(c[2]) for c in inst),
      "each editor got the packed extension; the temporary package is gone")

print("3. install again changes nothing")
snap, md_snap = read(SETTINGS), read(CLAUDE_MD)
out, it = setup("install", "--ctask-rule")
check(out["ok"] and read(SETTINGS) == snap and read(CLAUDE_MD) == md_snap and len(backups()) == 1,
      "settings.json and CLAUDE.md unchanged, no new backup")
out, it = setup("status")
check(out["ok"] and all(it[k]["ok"] for k in it if k != "bridge-windsurf"), "status: all connected")

print("4. The installed command survives a locale Python cannot start with (bug 24)")
hook_cmd = found["UserPromptSubmit"][0][1]["command"]
payload = json.dumps({"hook_event_name": "UserPromptSubmit", "session_id": "loc", "prompt": "Привіт, світе"},
                     ensure_ascii=False).encode("utf-8")
for name, cmd in (("without", hook_cmd.replace("LC_ALL=en_US.UTF-8 ", "")), ("with", hook_cmd)):
    d = os.path.join(tmp, "data-" + name)
    p = subprocess.run(["/bin/sh", "-c", cmd], input=payload, capture_output=True, timeout=30,
                       env={"HOME": HOME, "PATH": "/usr/bin:/bin", "LANG": "uk_UA", "CLAUDE_TASKS_HOME": d})
    sess = os.path.join(d, "sessions", "loc.json")
    got = json.load(open(sess))["prompt"] if os.path.exists(sess) else None
    if name == "without":
        check(got is None, "without LC_ALL, LANG=uk_UA stops Python before the hook runs (the bug)")
    else:
        check(p.returncode == 0 and p.stdout == b"" and got == "Привіт, світе", "with it, the event is recorded")

print("5. The status line writer")
sl_cmd = json.loads(read(SETTINGS))["statusLine"]["command"]
status = {"session_id": "abc-1", "session_name": "Blog page", "model": {"display_name": "Opus"},
          "workspace": {"current_dir": "/Users/x/site"}, "cost": {"total_cost_usd": 0.4234},
          "context_window": {"context_window_size": 200000, "used_percentage": 8}}
p = subprocess.run(["/bin/sh", "-c", sl_cmd], input=json.dumps(status).encode(), capture_output=True, timeout=30,
                   env={"HOME": HOME, "PATH": "/usr/bin:/bin", "LANG": "uk_UA", "CLAUDE_TASKS_HOME": DATA})
check(p.returncode == 0 and p.stdout.decode().strip() == "Opus · site · 8% context · $0.42",
      "prints one short line (%r)" % p.stdout.decode().strip())
saved = json.load(open(os.path.join(DATA, "statusline", "abc-1.json")))
check(saved == status, "saves the JSON as statusline/<session id>.json")
check(not [n for n in os.listdir(os.path.join(DATA, "statusline")) if n.endswith(".tmp")], "atomically, no temp file")
p = subprocess.run(["/bin/sh", "-c", sl_cmd], input=b"garbage", capture_output=True, timeout=30,
                   env={"HOME": HOME, "PATH": "/usr/bin:/bin", "CLAUDE_TASKS_HOME": DATA})
check(p.returncode == 0 and p.stdout.decode().strip() == "Claude Tasks", "bad input: a plain line, exit 0")

print("6. uninstall removes exactly what install added")
out, it = setup("uninstall")
check(out["ok"] and json.loads(read(SETTINGS)) == ORIGINAL, "settings.json is back to the original")
check(read(CLAUDE_MD) == MD, "CLAUDE.md is back to the user's text")
un = sorted(c[0] for c in calls() if c[1] == "--uninstall-extension")
check(un == ["code", "cursor"], "the extension removed from both editors")
check(len(backups()) == 2, "backed up again before the change")
out, it = setup("uninstall")
check(out["ok"] and len(backups()) == 2, "uninstall again: nothing to do, no backup")

print("7. An older entry is updated, someone else's status line is left alone")
old = json.loads(json.dumps(ORIGINAL))
old["statusLine"] = {"type": "command", "command": "~/bin/my-statusline.sh"}
old["hooks"]["Stop"].append({"hooks": [{"type": "command", "command": '/usr/bin/python3 -I "%s"' % HOOK,
                                        "async": True}]})
old["hooks"]["Stop"].append({"hooks": [{"type": "command", "command": '/usr/bin/python3 "%s"' % HOOK}]})
with open(SETTINGS, "w") as f:
    json.dump(old, f, indent=2)
for n in os.listdir(os.path.join(DATA, "statusline")):
    os.remove(os.path.join(DATA, "statusline", n))
out, it = setup("status")
check(not it["hooks"]["ok"] and "older command" in it["hooks"]["detail"] and "more than one" in it["hooks"]["detail"],
      "status names the older command and the duplicate")
out, it = setup("install")
data = json.loads(read(SETTINGS))
stop = ours(data)["Stop"]
check(len(stop) == 1 and stop[0][1]["command"] == CMD and stop[0][1].get("async") is True,
      "the older entry gets the new command and keeps its own keys; the duplicate goes")
check(data["statusLine"] == old["statusLine"] and not it["statusline"]["ok"] and
      "left as it is" in it["statusline"]["detail"], "another status line is kept, and the detail says so")
check(it["ctask-rule"]["ok"] is False and "<!-- claude-tasks" not in read(CLAUDE_MD), "no rule without --ctask-rule")
with open(os.path.join(DATA, "statusline", "s1.json"), "w") as f:
    f.write("{}")
out, it = setup("status")
check(it["statusline"]["ok"] and "writes" in it["statusline"]["detail"],
      "when that status line writes the session data, the item is ok")
out, it = setup("uninstall")
data = json.loads(read(SETTINGS))
check(not ours(data) and data["statusLine"] == old["statusLine"], "uninstall keeps the other status line")

print("8. A broken or missing settings.json")
with open(SETTINGS, "w") as f:
    f.write("{ not json")
out, it = setup("install")
check(out["ok"] is False and not it["hooks"]["ok"] and "not valid JSON" in it["hooks"]["detail"] and
      read(SETTINGS) == "{ not json", "broken JSON: left as it is, and said so")
odd = {"hooks": {"Stop": {"not": "a list"}}}
with open(SETTINGS, "w") as f:
    json.dump(odd, f)
before = read(SETTINGS)
out, it = setup("install")
check(out["ok"] is False and "unexpected shape" in it["hooks"]["detail"] and read(SETTINGS) == before,
      "a hooks section of an odd shape: left as it is, and said so")
keep = {"hooks": {"Stop": [{"hooks": []}, {"matcher": "x", "hooks": [{"type": "command", "command": "true"}]}]}}
with open(SETTINGS, "w") as f:
    json.dump(keep, f)
setup("install")
setup("uninstall")
check(json.loads(read(SETTINGS)) == keep, "the user's own empty group survives install and uninstall")
narrow = {"hooks": {"PreToolUse": [{"matcher": "Bash", "hooks": [
    {"type": "command", "command": "~/bin/guard.sh"}, {"type": "command", "command": CMD}]}]}}
with open(SETTINGS, "w") as f:
    json.dump(narrow, f)
out, it = setup("status")
check(not it["hooks"]["ok"] and "PreToolUse has to match Bash|AskUserQuestion" in it["hooks"]["detail"],
      "our entry behind a Bash-only matcher is reported")
setup("install")
pre = json.loads(read(SETTINGS))["hooks"]["PreToolUse"]
check(pre[0] == {"matcher": "Bash", "hooks": [{"type": "command", "command": "~/bin/guard.sh"}]} and
      [(m, h["command"]) for m, h in ours(json.loads(read(SETTINGS)))["PreToolUse"]] == [(PRE, CMD)],
      "install moves it to a group of its own with its own matcher")
for odd in ({"hooks": {"Stop": [{"hooks": 5}]}}, {"hooks": {"Stop": [7]}}):
    with open(SETTINGS, "w") as f:
        json.dump(odd, f)
    before = read(SETTINGS)
    out, it = setup("install")
    check(out["ok"] is False and "unexpected shape" in it["hooks"]["detail"] and read(SETTINGS) == before,
          "odd group %s: no crash, left as it is" % json.dumps(odd["hooks"]["Stop"]))
with open(SETTINGS, "w") as f:
    json.dump({"hooks": None, "env": {"KEY": "x"}}, f)
os.chmod(SETTINGS, 0o600)
out, it = setup("install")
check(out["ok"] and set(ours(json.loads(read(SETTINGS)))) == EVENTS, '"hooks": null is treated as no hooks')
check(stat.S_IMODE(os.stat(SETTINGS).st_mode) == 0o600, "a private settings.json stays private (0600)")
os.remove(SETTINGS)
os.remove(CLAUDE_MD)
out, it = setup("install", "--ctask-rule")
check(out["ok"] and set(ours(json.loads(read(SETTINGS)))) == EVENTS, "no settings.json: created with the hooks")
out, it = setup("uninstall")
check(json.loads(read(SETTINGS)) == {} and not os.path.exists(CLAUDE_MD), "and uninstall leaves nothing of ours")

print("9. The owner's settings from before: PreToolUse for AskUserQuestion in the background (fix round 10)")
os.remove(SETTINGS)
setup("install")
live = json.loads(read(SETTINGS))
for event, groups in live["hooks"].items():          # the live layout: everything timeout 10
    for g, h in [(g, h) for g in groups for h in g["hooks"]]:
        h.pop("async", None)
        if event in ("PostToolUse", "PermissionRequest", "Notification"):
            h["async"] = True
        if event == "PreToolUse":
            g["matcher"], h["async"] = "AskUserQuestion", True
for event in ("PostToolUseFailure", "PermissionDenied", "SubagentStop"):
    live["hooks"].pop(event, None)
for event in ("TaskCreated", "TaskCompleted"):
    live["hooks"][event] = [{"hooks": [{"type": "command", "command": CMD, "timeout": 10, "async": True}]}]
with open(SETTINGS, "w") as f:
    json.dump(live, f, indent=2)
out, it = setup("status")
check(not out["ok"] and "PreToolUse has to match Bash|AskUserQuestion|Agent and run in the foreground" in
      it["hooks"]["detail"] and "in the background" in it["hooks"]["detail"], "status asks for the upgrade (%s)"
      % it["hooks"]["detail"])
out, it = setup("install")
data = json.loads(read(SETTINGS))
pre = data["hooks"]["PreToolUse"]
check(pre == [{"matcher": PRE, "hooks": [{"type": "command", "command": CMD, "timeout": 10}]}],
      "install turns it into exactly Bash|AskUserQuestion|Agent in the foreground")
f = ours(data)
check(all(f[e][0][1].get("async") is True for e in BACKGROUND) and
      not any(f[e][0][1].get("async") for e in ("SessionStart", "UserPromptSubmit", "Stop", "StopFailure",
                                               "Interrupt", "SessionEnd")),
      "the background events keep async (and the missing ones get it), the others stay in the foreground")
check(data["hooks"]["TaskCreated"] == live["hooks"]["TaskCreated"], "entries on other events are left alone")
check(out["ok"] and it["hooks"]["ok"], "and status says connected")
data["hooks"]["PreToolUse"][0]["matcher"] = "Agent, AskUserQuestion, Bash"
with open(SETTINGS, "w") as f:
    json.dump(data, f, indent=2)
out, it = setup("status")
check(it["hooks"]["ok"], "the same three tools written in another order also count")
data["hooks"]["PreToolUse"][0]["matcher"] = "*"
with open(SETTINGS, "w") as f:
    json.dump(data, f, indent=2)
out, it = setup("status")
check(not it["hooks"]["ok"], "PreToolUse for every tool (the previous version) is not")
setup("install")
check(json.loads(read(SETTINGS))["hooks"]["PreToolUse"][0]["matcher"] == PRE, "and install narrows it")

print("10. Only our own paths count as ours (fix round 9)")
mine = os.path.join(HERE, "bin", "statusline-mine.sh")
data = json.loads(read(SETTINGS))
data["statusLine"] = {"type": "command", "command": mine}
data["hooks"]["Stop"].append({"hooks": [{"type": "command", "command": "/usr/bin/python3 %s.orig" % HOOK}]})
with open(SETTINGS, "w") as f:
    json.dump(data, f, indent=2)
out, it = setup("status")
check("Your own status line" in it["statusline"]["detail"], "statusline-mine.sh is someone else's status line")
setup("uninstall")
data = json.loads(read(SETTINGS))
check(data.get("statusLine", {}).get("command") == mine and
      data["hooks"]["Stop"] == [{"hooks": [{"type": "command", "command": "/usr/bin/python3 %s.orig" % HOOK}]}],
      "uninstall leaves it, and hook.py.orig, alone")
os.environ["HOME"] = HOME
os.environ["CLAUDE_TASKS_HOME"] = DATA
import importlib.machinery
import importlib.util
loader = importlib.machinery.SourceFileLoader("ct_setup", SETUP)
CS = importlib.util.module_from_spec(importlib.util.spec_from_loader("ct_setup", loader))
loader.exec_module(CS)
check(all(CS.runs(c, HOOK) for c in ('python3 "%s"' % HOOK, "python3 %s" % HOOK, "python3 '%s' --x" % HOOK,
                                     "sh -c 'python3 %s;true'" % HOOK, "python3 ~%s" % HOOK[len(HOME):]
                                     if HOOK.startswith(HOME) else "python3 %s" % HOOK)) and
      not any(CS.runs(c, HOOK) for c in ("python3 %s.bak" % HOOK, "python3 /x%s" % HOOK, "python3 %s2" % HOOK)),
      "unit: a path counts only as a whole word")

print("11. Writing a file: never a read-only one, never a readable or leftover temp file (fix round 7, 8)")
before = read(SETTINGS)
nb = len(backups())
os.chmod(SETTINGS, 0o444)
out, it = setup("install")
check(not it["hooks"]["ok"] and "read-only" in it["hooks"]["detail"] and read(SETTINGS) == before and
      stat.S_IMODE(os.stat(SETTINGS).st_mode) == 0o444 and len(backups()) == nb,
      "a read-only settings.json is reported and left as it is, with no backup")
os.chmod(SETTINGS, 0o600)
target = os.path.join(tmp, "private.json")
with open(target, "w") as f:
    f.write("old")
os.chmod(target, 0o600)
seen = []
real_os_open, real_open = os.open, open


def spy_os_open(path, *a, **kw):            # the mode the temporary file is created with
    fd = real_os_open(path, *a, **kw)
    if str(path).endswith(".tmp"):
        seen.append(stat.S_IMODE(os.stat(path).st_mode))
    return fd


def spy_open(path, *a, **kw):
    f = real_open(path, *a, **kw)
    if str(path).endswith(".tmp"):
        seen.append(stat.S_IMODE(os.stat(path).st_mode))
    return f


CS.os.open, CS.open = spy_os_open, spy_open
try:
    CS.replace(target, "new")
finally:
    CS.os.open = real_os_open
    del CS.open
check(seen == [0o600] and read(target) == "new" and stat.S_IMODE(os.stat(target).st_mode) == 0o600,
      "the temporary file is 0600 from the moment it exists, like the file it replaces (%s)"
      % [oct(m) for m in seen])
try:
    CS.replace(target, "bad \udc80 text")
    failed = False
except UnicodeEncodeError:
    failed = True
check(failed and read(target) == "new" and not [n for n in os.listdir(tmp) if n.endswith(".tmp")],
      "a write that fails leaves the old file and no temporary file")

print("12. CLAUDE.md: markers that do not pair, unreadable text, backups (fix round 3, 6)")
B, E = "<!-- claude-tasks:begin -->", "<!-- claude-tasks:end -->"
broken = "# Mine\n\n" + B + "\nhalf a rule, its end marker lost\n\n## My own notes\nKeep me.\n\n" + B + "\nrule\n" + E + "\n"
with open(CLAUDE_MD, "w") as f:
    f.write(broken)
mdbaks = lambda: sorted(glob.glob(CLAUDE_MD + ".bak-*"))
nmd = len(mdbaks())
for op in (("uninstall",), ("install", "--ctask-rule"), ("status",)):
    out, it = setup(*op)
    check(read(CLAUDE_MD) == broken and not it["ctask-rule"]["ok"] and "do not pair up" in it["ctask-rule"]["detail"],
          "%s: markers that do not pair up are reported, the file is untouched" % op[0])
check(it["hooks"]["ok"], "and the hooks item does not suffer")
check(len(mdbaks()) == nmd, "nothing written, so no backup")
with open(CLAUDE_MD, "w") as f:
    f.write(MD)
setup("install", "--ctask-rule")
b = mdbaks()
check(len(b) == nmd + 1 and read(b[-1]) == MD, "CLAUDE.md is backed up before the rule is added")
setup("uninstall")
check(read(CLAUDE_MD) == MD and len(mdbaks()) == nmd + 2, "and before it is taken out")
with open(CLAUDE_MD, "wb") as f:
    f.write(b"# Mine\n\xff\xfe not UTF-8\n")
for op in (("install", "--ctask-rule"), ("status",), ("uninstall",)):
    out, it = setup(*op)
    check(set(it) == {"hooks", "statusline", "bridge-vscode", "bridge-cursor", "bridge-windsurf", "ctask-rule"} and
          "not UTF-8" in it["ctask-rule"]["detail"] and not it["ctask-rule"]["ok"] and
          (it["hooks"]["ok"] or op[0] == "uninstall"), "%s: a CLAUDE.md that is not UTF-8 is reported on its item only"
          % op[0])
setup("install")
os.chmod(CLAUDE_MD, 0)
out, it = setup("status")
check(out["ok"] and it["hooks"]["ok"] and "cannot be read" in it["ctask-rule"]["detail"],
      "an unreadable CLAUDE.md: status still says the hooks are connected")
os.chmod(CLAUDE_MD, 0o644)
with open(CLAUDE_MD, "w") as f:
    f.write(MD)
os.chmod(CLAUDE_MD, 0o444)
out, it = setup("install", "--ctask-rule")
check(read(CLAUDE_MD) == MD and "read-only" in it["ctask-rule"]["detail"], "a read-only CLAUDE.md is left as it is")
os.chmod(CLAUDE_MD, 0o644)

print("13. status reads the extension folders, it never runs an editor (fix round 12)")
setup("install")
n = len(calls())
out, it = setup("status")
check(len(calls()) == n, "no editor command line ran (%d calls)" % (len(calls()) - n))
check(it["bridge-vscode"]["ok"] and it["bridge-cursor"]["ok"], "the bridge is found in ~/.vscode and ~/.cursor")
ext_dir = os.path.join(HOME, ".cursor", "extensions")
with open(os.path.join(ext_dir, ".obsolete"), "w") as f:
    json.dump({"local.claude-tasks-bridge-1.1.0": True}, f)
os.makedirs(os.path.join(ext_dir, "local.claude-tasks-bridge-extra-2.0.0"))
out, it = setup("status")
check(it["bridge-vscode"]["ok"] and not it["bridge-cursor"]["ok"],
      "a folder the editor marked as removed, or another extension's, does not count")

print()
print("FAILED: %d" % len(failures) if failures else "ALL PASSED")
sys.exit(1 if failures else 0)
