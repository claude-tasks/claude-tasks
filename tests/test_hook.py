#!/usr/bin/python3 -I
"""Tests for hook.py and ctask. Run: /usr/bin/python3 -I tests/test_hook.py

Everything runs in a temporary folder (CLAUDE_TASKS_HOME, with a config.json
that names a temporary vault), so the real sessions, history and vault are
never touched."""
import json
import os
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
HOOK = os.path.join(HERE, "hook.py")
HOOKLIB = os.path.join(HERE, "hooklib.py")
CTASK = os.path.join(HERE, "bin", "ctask")

tmp = tempfile.mkdtemp(prefix="ct-test-")
HOME = os.path.join(tmp, "home")
VAULT = os.path.join(tmp, "vault")
PROJ_DIR = os.path.join(tmp, "work", "NORTHWIND")
os.makedirs(os.path.join(VAULT, "01 Projects", "Archive"))
os.makedirs(os.path.join(VAULT, "04 Reference"))
os.makedirs(PROJ_DIR)
os.makedirs(HOME)
for title, folder, status, sub in (("Northwind", "NORTHWIND", "active", ""),
                                   ("Larkspur", "Larkspur", "active", ""),
                                   ("pixelkit", "Image Tools", "archived", "Archive")):
    with open(os.path.join(VAULT, "01 Projects", sub, title + ".md"), "w") as f:
        f.write("---\ntype: project\nstatus: %s\nfolder: %s\n---\n# %s\n" % (status, folder, title))

GROUPED = os.path.join(tmp, "work2", "Clients", "Larkspur")
os.makedirs(GROUPED)
with open(os.path.join(HOME, "config.json"), "w") as f:
    json.dump({"projectRoots": [os.path.join(tmp, "work"), os.path.join(tmp, "work2")], "vault": VAULT,
               "features": {"wrapup": True}}, f)
ENV = dict(os.environ, CLAUDE_TASKS_HOME=HOME)
for k in ("CLAUDE_TASK_ID", "CLAUDE_TASKS_IGNORE", "CLAUDE_TASKS_SAMPLES", "TMUX", "TMUX_PANE", "CLAUDE_PID"):
    ENV.pop(k, None)
failures = []


def hook(payload, env=None):
    p = subprocess.run(["/usr/bin/python3", "-I", "-S", HOOK], input=json.dumps(payload),
                       capture_output=True, text=True, env=env or ENV, timeout=20)
    check(p.returncode == 0, "exit code 0 for %s" % payload.get("hook_event_name"))
    check(p.stdout == "", "no stdout for %s (got %r)" % (payload.get("hook_event_name"), p.stdout[:80]))
    return p


def state(sid):
    with open(os.path.join(HOME, "sessions", sid + ".json")) as f:
        return json.load(f)


def history():
    try:
        return [json.loads(l) for l in open(os.path.join(HOME, "history.jsonl"))]
    except OSError:
        return []


def check(cond, what):
    print(("  ok    " if cond else "  FAIL  ") + what)
    if not cond:
        failures.append(what)


def ev(name, sid, **kw):
    d = {"hook_event_name": name, "session_id": sid}
    d.update(kw)
    return d


# a transcript with usage and an AI title, like Claude Code writes
transcript = os.path.join(tmp, "t.jsonl")
with open(transcript, "w") as f:
    f.write(json.dumps({"type": "ai-title", "aiTitle": "Generate Shorts (Batch 3/10)"}) + "\n")
    f.write(json.dumps({"type": "assistant", "message": {"usage": {
        "input_tokens": 20, "cache_read_input_tokens": 48000, "cache_creation_input_tokens": 300,
        "output_tokens": 0}}}) + "\n")

print("1. Full life of a session in a project folder")
S = "s-project"
hook(ev("SessionStart", S, cwd=PROJ_DIR, source="startup", transcript_path=transcript))
st = state(S)
check(st["status"] == "idle", "SessionStart -> idle")
check(st["launch_project"] == "Northwind", "folder NORTHWIND maps to project Northwind")
check(st["cwd"] == PROJ_DIR, "launch folder recorded")

hook(ev("UserPromptSubmit", S, cwd=PROJ_DIR, prompt="Зроби   нову сторінку\nблогу"))
st = state(S)
check(st["status"] == "working", "UserPromptSubmit -> working")
check(st["prompt"] == "Зроби нову сторінку блогу", "prompt saved with spaces collapsed")
check(st.get("turn_start"), "turn start time recorded")

hook(ev("PostToolUse", S, cwd=PROJ_DIR, tool_name="Edit", tool_input={"file_path": "/a/b/index.html"}))
check(state(S)["activity"] == {"k": "edit", "v": "index.html"}, "Edit -> activity 'edit index.html'")

hook(ev("PostToolUse", S, tool_name="Bash",
        tool_input={"command": "~/.claude-tasks/bin/ctask progress 2/5 x"}))
check(state(S)["activity"] == {"k": "edit", "v": "index.html"}, "ctask calls do not count as activity")

time.sleep(0.05)
hook(ev("PreToolUse", S, tool_name="AskUserQuestion", tool_input={"questions": [{
    "question": "Choose intro", "header": "Intro",
    "options": [{"label": "A", "description": "x"}, {"label": "B", "description": "y"}]}]}))
st = state(S)
check(st["status"] == "needs_input", "AskUserQuestion -> needs input")
check(st["reason"]["k"] == "question" and st["reason"]["v"] == "Choose intro (A / B)", "question text with options")
check(st["reason"]["qs"] == [{"q": "Choose intro", "h": "Intro", "multi": False,
                              "o": [{"l": "A", "d": "x"}, {"l": "B", "d": "y"}]}], "question options kept for buttons")

time.sleep(0.05)
hook(ev("PermissionRequest", S, tool_name="AskUserQuestion", tool_input={"questions": [{
    "question": "Choose intro", "header": "Intro",
    "options": [{"label": "A", "description": "x"}, {"label": "B", "description": "y"}]}]}))
check(state(S)["reason"]["k"] == "question", "AskUserQuestion permission keeps the question")

time.sleep(0.05)
hook(ev("PostToolUse", S, tool_name="AskUserQuestion", tool_input={}))
check(state(S)["status"] == "working", "answered question -> working again")
waits = [h for h in history() if h["type"] == "wait"]
check(len(waits) == 1 and waits[0]["project"] == "Northwind", "answer time logged to history")

hook(ev("PermissionRequest", S, tool_name="Bash",
        tool_input={"command": "npm run deploy", "description": "Deploy site"}))
st = state(S)
check(st["status"] == "needs_input" and st["reason"] == {"k": "permission", "v": "Deploy site", "tool": "Bash",
                                                          "cmd": "npm run deploy", "always": None},
      "PermissionRequest -> needs input with what is asked")

time.sleep(0.05)
hook(ev("PermissionRequest", S, tool_name="Bash", tool_input={"command": "touch /x/y/z"},
        permission_suggestions=[{"type": "addDirectories", "directories": ["/x/y"], "destination": "session"},
                                {"type": "setMode", "mode": "acceptEdits", "destination": "session"}]))
check(state(S)["reason"]["always"] == {"k": "dir", "v": "y"}, "'always allow' option described from suggestions")

hook(ev("Notification", S, notification_type="permission_prompt",
        message="Claude needs your permission to use Bash"))
check(state(S)["reason"]["k"] == "permission", "notification does not overwrite a precise reason")

time.sleep(0.05)
hook(ev("PostToolUse", S, tool_name="Bash", tool_input={"command": "touch /x/y/z"}))
check(state(S)["status"] == "working", "permission granted -> working")

hook(ev("Stop", S, last_assistant_message="Готово, сторінку опубліковано.",
        model="claude-opus-5-5", context_window={"context_window_size": 1000000}))
st = state(S)
check(st["status"] == "done", "Stop -> done")
check(st["last_message"] == "Готово, сторінку опубліковано.", "last reply kept for the card")
check(st["context"] == 48320, "context tokens read from transcript (48,320)")
check(st["title"] == "Generate Shorts (Batch 3/10)", "title read from transcript ai-title")
check(st["context_window"] == 1000000 and st["model"] == "claude-opus-5-5", "model and window kept")
turns = [h for h in history() if h["type"] == "turn"]
check(len(turns) == 1 and turns[0]["project"] == "Northwind" and turns[0]["dur"] >= 0,
      "finished turn logged to history")

time.sleep(0.05)
hook(ev("Stop", S, last_assistant_message="Зробив чернетку.\n\nНадіслати її Дані?"))
st = state(S)
check(st["status"] == "needs_input" and st["reason"] == {"k": "reply", "v": "Надіслати її Дані?"},
      "reply ending with a question -> waits for the user")
hook(ev("UserPromptSubmit", S, prompt="так"))
check(state(S)["status"] == "working", "answer to the question -> working")

hook(ev("StopFailure", S, error="TTS quota exceeded"))
st = state(S)
check(st["status"] == "error" and st["reason"] == {"k": "error", "v": "TTS quota exceeded"},
      "StopFailure -> error with message")
hook(ev("StopFailure", S, error={"type": "rate_limit", "message": "Rate limited"}))
check(state(S)["reason"]["v"] == "Rate limited", "error given as an object")

hook(ev("Interrupt", S))
check(state(S)["status"] == "interrupted", "Interrupt -> interrupted")
hook(ev("SessionEnd", S, reason="other"))
check(state(S)["status"] == "ended" and state(S).get("ended"), "SessionEnd -> ended")

print("2. A session started in the home folder")
H = "s-home"
home_real = os.path.realpath(os.path.expanduser("~"))
hook(ev("SessionStart", H, cwd=home_real, source="startup"))
check(state(H)["launch_project"] is None, "home folder is not a project")
hook(ev("UserPromptSubmit", H, cwd=home_real, prompt="Глянь, що з Larkspur і чому білд падає"))
check(state(H)["text_project"] == "Larkspur", "project named in the prompt is picked up")
hook(ev("PostToolUse", H, cwd=os.path.join(tmp, "work", "NORTHWIND"), tool_name="Read",
        tool_input={"file_path": "x.py"}))
st = state(H)
check(st["cwd"] == home_real, "launch folder does not move when Claude changes directory")
check(st["cwd_project"] == "Northwind", "folder Claude worked in is remembered")

print("3. Sessions that predate the hooks, odd input")
O = "s-old"
hook(ev("PostToolUse", O, cwd=PROJ_DIR, tool_name="Grep", tool_input={"pattern": "TODO"}))
st = state(O)
check(st["status"] == "working", "first event mid-turn -> working, not blank")
check(st["activity"] == {"k": "search", "v": "TODO"}, "search activity")
p = subprocess.run(["/usr/bin/python3", "-I", HOOK], input="not json", capture_output=True,
                   text=True, env=ENV)
check(p.returncode == 0 and p.stdout == "", "garbage input: exit 0, silent")
p = subprocess.run(["/usr/bin/python3", "-I", HOOK], input="{}", capture_output=True,
                   text=True, env=ENV)
check(p.returncode == 0 and p.stdout == "", "empty payload: exit 0, silent")
hook(ev("Stop", "../../etc/x"))
check(os.path.exists(os.path.join(HOME, "sessions", "etcx.json")), "session id is sanitised")

print("4. A session started from a task in the app")
T = "s-task"
hook(ev("SessionStart", T, cwd=PROJ_DIR, source="startup"), env=dict(ENV, CLAUDE_TASK_ID="task-42"))
check(state(T)["task_id"] == "task-42", "CLAUDE_TASK_ID links the session to its task")

print("5. Projects list for the app")
pj = json.load(open(os.path.join(HOME, "projects.json")))
titles = {p["title"]: p for p in pj["projects"]}
check(set(titles) == {"Northwind", "Larkspur", "pixelkit"}, "all three vault projects listed")
check(titles["pixelkit"]["archived"] is True, "archived project flagged")
check(pj["paths"].get("Northwind") == PROJ_DIR, "a project folder found in a configured root")
check(pj["paths"].get("Larkspur") == GROUPED, "and one level down, in a group folder")

old_pj = {k: v for k, v in pj.items() if k != "vault"}        # written by the previous version
with open(os.path.join(HOME, "projects.json"), "w") as f:
    json.dump(old_pj, f)
os.utime(os.path.join(HOME, "projects.json"), (time.time() - 3600, time.time() - 3600))
hook(ev("PostToolUse", "s-oldcache", cwd=PROJ_DIR, tool_name="Read", tool_input={}))
check(state("s-oldcache")["launch_project"] == "Northwind", "a tool event uses an older projects.json as it is")

print("6. Vault copy of the task list")
with open(os.path.join(HOME, "tasks.json"), "w") as f:
    json.dump({"tasks": [
        {"id": "a", "title": "Publish to YouTube & TikTok", "project": "Garden Club",
         "status": "queued", "created": 1},
        {"id": "b", "title": "Write Script: Texas Episode", "project": "Garden Club",
         "status": "done", "created": 2},
        {"id": "c", "title": "Blog page", "project": "Northwind", "status": "running",
         "stage": "Writing", "done": 2, "total": 5, "created": 3}]}, f)
hook(ev("Stop", "s-export"))
note = open(os.path.join(VAULT, "04 Reference", "Claude Tasks board.md")).read()
check("## Garden Club" in note and "## Northwind" in note, "tasks grouped by project")
check("- [x] Write Script: Texas Episode · готово" in note, "done task ticked")
check("- [ ] Blog page · в роботі (Writing, 2/5)" in note, "stage and progress shown")
mtime = os.path.getmtime(os.path.join(VAULT, "04 Reference", "Claude Tasks board.md"))
time.sleep(0.05)
hook(ev("Stop", "s-export"))
check(os.path.getmtime(os.path.join(VAULT, "04 Reference", "Claude Tasks board.md")) == mtime,
      "note not rewritten when nothing changed")

print("6b. A harness reminder before the prompt is not the user's words")
R = "s-reminder"
hook(ev("SessionStart", R, cwd=tmp, source="startup"))
hook(ev("UserPromptSubmit", R, cwd=tmp, prompt="<system-reminder>\nThe user started this session without choosing "
        "a project folder, so your working directory is a scratch workspace.\n</system-reminder>\nТи розумієш українську?"))
check(state(R)["prompt"] == "Ти розумієш українську?", "reminder stripped, the user's words kept")
hook(ev("UserPromptSubmit", R, cwd=tmp, prompt="<system-reminder>only a reminder</system-reminder>"))
check(state(R)["prompt"] == "Ти розумієш українську?", "a prompt that is only a reminder keeps the last one")
hook(ev("UserPromptSubmit", R, cwd=tmp, prompt="<system-reminder>cut off before its end tag " + "x" * 400))
check(state(R)["prompt"] == "Ти розумієш українську?", "an unclosed reminder is dropped too")

print("6c. The whole last reply is kept for the card's Reply toggle")
P = "s-reply"
long_reply = "**Готово.** Таблиця нижче.\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n" + "слово " * 300
hook(ev("SessionStart", P, cwd=tmp, source="startup"))
hook(ev("UserPromptSubmit", P, cwd=tmp, prompt="Зроби звіт"))
time.sleep(0.02)
hook(ev("Stop", P, last_assistant_message=long_reply + "<system-reminder>harness</system-reminder>"))
st = state(P)
check(st.get("reply") == long_reply.strip(), "full reply kept, reminder stripped (%d chars)" % len(st.get("reply") or ""))
check(len(st["last_message"]) <= 240, "last_message stays short for the card line")
check(st.get("reply_at", 0) >= st.get("turn_start", 1), "reply_at is after the turn's start")
hook(ev("UserPromptSubmit", P, cwd=tmp, prompt="Ще раз"))
st = state(P)
check(st.get("reply") and st["reply_at"] < st["turn_start"], "a new prompt leaves the old reply, older than the turn")
hook(ev("Stop", P, last_assistant_message="x" * 30000))
check(len(state(P)["reply"]) < 20010 and state(P)["reply"].endswith("…"), "a very long reply is capped at 20,000")

# no last_assistant_message: read the turn's last text from the transcript
tr2 = os.path.join(tmp, "t2.jsonl")
with open(tr2, "w") as f:
    for o in ({"type": "user", "message": {"role": "user", "content": "старий запит"}},
              {"type": "assistant", "message": {"content": [{"type": "text", "text": "Стара відповідь"}]}},
              {"type": "user", "message": {"role": "user", "content": "новий запит"}},
              {"type": "assistant", "message": {"content": [{"type": "text", "text": "Перевіряю."},
                                                            {"type": "tool_use", "name": "Bash", "input": {}}]}},
              {"type": "user", "message": {"content": [{"type": "tool_result", "content": "ok"}]}},
              {"type": "assistant", "message": {"content": [{"type": "text", "text": "Нова відповідь"}]}},
              {"type": "user", "isMeta": True, "message": {"content": "<local-command-caveat>x</local-command-caveat>"}},
              {"type": "user", "isCompactSummary": True, "isVisibleInTranscriptOnly": True,
               "message": {"content": "This session is being continued from a previous conversation"}},
              {"type": "system", "subtype": "stop_hook_summary"}):
        f.write(json.dumps(o, ensure_ascii=False) + "\n")
Q = "s-reply-tr"
hook(ev("SessionStart", Q, cwd=tmp, source="startup", transcript_path=tr2))
hook(ev("UserPromptSubmit", Q, cwd=tmp, prompt="новий запит"))
hook(ev("Stop", Q))
check(state(Q).get("reply") == "Нова відповідь", "without the field, the transcript's last text of the turn is used")
with open(tr2, "a") as f:
    f.write(json.dumps({"type": "user", "message": {"role": "user", "content": "третій запит"}}) + "\n")
    f.write(json.dumps({"type": "assistant", "message": {"content": [{"type": "tool_use", "name": "Bash", "input": {}}]}}) + "\n")
hook(ev("UserPromptSubmit", Q, cwd=tmp, prompt="третій запит"))
hook(ev("Stop", Q))
st = state(Q)
check(st.get("reply") == "Нова відповідь" and st["reply_at"] < st["turn_start"],
      "a turn with no text gives no reply, and never an older turn's as new")

print("7. ctask progress reports")
cenv = dict(ENV, CLAUDE_CODE_SESSION_ID="s-ctask")
cenv["HOME"] = os.path.dirname(HOME)   # ctask writes to CLAUDE_TASKS_HOME, never under HOME
pfile = os.path.join(HOME, "progress", "s-ctask.json")
r = subprocess.run([CTASK, "progress", "0/10", "Scene generation", "Creating video"], env=cenv,
                   capture_output=True, text=True)
check(r.stdout.strip() == "ok" and json.load(open(pfile))["total"] == 10, "0/10 starts a plan")
first = json.load(open(pfile))["first"]
time.sleep(0.05)
subprocess.run([CTASK, "progress", "3/10", "Scene generation", "Creating video"], env=cenv,
               capture_output=True)
d = json.load(open(pfile))
check(d["done"] == 3 and d["first"] == first and d["detail"] == "Creating video",
      "3/10 keeps the plan's start time")
subprocess.run([CTASK, "stage", "Rendering"], env=cenv, capture_output=True)
check(json.load(open(pfile))["stage"] == "Rendering" and json.load(open(pfile))["done"] == 3,
      "stage changes the label only")
subprocess.run([CTASK, "progress", "done"], env=cenv, capture_output=True)
d = json.load(open(pfile))
check(d["done"] == 10 and d.get("finished"), "done fills the bar")
r = subprocess.run([CTASK, "progress", "abc"], env=cenv, capture_output=True, text=True)
check(r.returncode == 0 and "expected" in r.stdout, "bad input explained, exit 0")

print("8. Input that the locale or a cut emoji cannot spoil (bugs 24, 29)")
L = "s-locale"
lenv = dict(ENV, LANG="en_US.ISO8859-1")
for k in ("LC_ALL", "LC_CTYPE"):
    lenv.pop(k, None)
p = subprocess.run(["/usr/bin/python3", "-I", HOOK], env=lenv, capture_output=True, input=json.dumps(
    ev("UserPromptSubmit", L, cwd=tmp, prompt="Привіт, зроби звіт"), ensure_ascii=False).encode("utf-8"))
check(state(L)["prompt"] == "Привіт, зроби звіт", "stdin read as UTF-8 whatever the locale")
U = "s-surrogate"
hook(ev("SessionStart", U, cwd=tmp, source="startup"))
raw = '{"hook_event_name":"UserPromptSubmit","session_id":"%s","prompt":"emoji cut \\ud83d here"}' % U
p = subprocess.run(["/usr/bin/python3", "-I", HOOK], input=raw, capture_output=True, text=True, env=ENV)
st = state(U)
check(p.returncode == 0 and st["status"] == "working" and st["prompt"] == "emoji cut \ufffd here",
      "a lone surrogate becomes the replacement character, the event is kept")
check(not [n for n in os.listdir(os.path.join(HOME, "sessions")) if n.endswith(".tmp")], "no temp file left")
p = subprocess.run(["/usr/bin/python3", "-I", HOOK], input=b'{"hook_event_name":"Stop","session_id":"s-bytes",'
                   b'"last_assistant_message":"bad \xff byte"}', capture_output=True, env=ENV)
check(p.returncode == 0 and "\ufffd" in state("s-bytes")["last_message"], "a bad byte does not lose the event")

print("9. Reminder tags (bug 23)")
G = "s-tags"
hook(ev("UserPromptSubmit", G, cwd=tmp, prompt='<system-reminder id="abc">The user started this session '
        'without choosing a project folder.</system-reminder>\nFix the bug'))
check(state(G)["prompt"] == "Fix the bug", "a reminder with attributes is stripped")
mention = ("Done. The hook strips `<system-reminder>` blocks from prompts.\n\n"
           "It also handles <system-reminder> tags left open, and nothing else changed.")
hook(ev("Stop", G, last_assistant_message=mention))
check(state(G)["reply"] == mention, "a reply that mentions the tag is kept whole")
hook(ev("Stop", G, last_assistant_message="All done.\n<system-reminder>\nharness note cut off"))
check(state(G)["reply"] == "All done.", "an unclosed reminder on its own line is still dropped")

print("10. The vault note is replaced, never written in place (bug 30)")
note_path = os.path.join(VAULT, "04 Reference", "Claude Tasks board.md")
ino = os.stat(note_path).st_ino
with open(os.path.join(HOME, "tasks.json"), "w") as f:
    json.dump({"tasks": [{"id": "n", "title": "New task", "project": "Northwind", "status": "queued",
                          "created": 9}]}, f)
hook(ev("Stop", "s-export"))
check("New task" in open(note_path).read() and os.stat(note_path).st_ino != ino,
      "the note is a new file (written to a temp file, then renamed)")

print("11. Raw payloads are kept only when asked (bug 36)")
check(not os.path.exists(os.path.join(HOME, "samples")), "no samples/ by default")
hook(ev("Notification", "s-sample", notification_type="idle_prompt", message="x"),
     env=dict(ENV, CLAUDE_TASKS_SAMPLES="1"))
check(os.path.exists(os.path.join(HOME, "samples", "Notification.json")), "CLAUDE_TASKS_SAMPLES=1 keeps them")

print("12. The Wrapup button's background run is ignored (bug 17)")
before = state(S)
hook(ev("UserPromptSubmit", S, prompt="Run the wrapup skill"), env=dict(ENV, CLAUDE_TASKS_IGNORE="1"))
hook(ev("SessionEnd", S, reason="other"), env=dict(ENV, CLAUDE_TASKS_IGNORE="1"))
check(state(S) == before, "the real session's card is untouched")

print("13. A turn re-woken without a new prompt (bug 15)")
W = "s-rewake"


def turns_of(sid):
    return [h for h in history() if h["type"] == "turn" and h["sid"] == sid]


hook(ev("UserPromptSubmit", W, cwd=tmp, prompt="go"))
time.sleep(0.05)
hook(ev("Stop", W, last_assistant_message="Started 2 background agents."))
hook(ev("Stop", W, last_assistant_message="Still done.", stop_hook_active=True))
check(len(turns_of(W)) == 1, "a second Stop with nothing in between is not logged again")
time.sleep(0.05)
t_wake = time.time()
hook(ev("PostToolUse", W, cwd=tmp, tool_name="Edit", tool_input={"file_path": "/a/report.md"}))
st = state(W)
check(st["status"] == "working" and st["activity"] == {"k": "edit", "v": "report.md"},
      "Claude working again after Stop -> the card shows it working")
time.sleep(0.05)
hook(ev("Stop", W, last_assistant_message="Report written."))
t = turns_of(W)
check(len(t) == 2 and t[1]["start"] >= round(t_wake, 1) - 0.1 and t[1]["dur"] < 5,
      "the re-woken stretch is logged on its own, not the whole turn again")
hook(ev("PreToolUse", W, cwd=tmp, tool_name="Bash", tool_input={"command": "make", "description": "Build"}))
check(state(W)["status"] == "working", "a tool starting after Stop also wakes the card")
hook(ev("Stop", W, last_assistant_message="Built."))
hook(ev("PostToolUse", W, cwd=tmp, tool_name="Read", tool_input={"file_path": "/x"}, agent_id="bg1"))
check(state(W)["status"] == "done", "a background subagent's tool does not reopen the finished turn")

print("14. A subagent's tool does not answer the main prompt (bug 16)")
B = "s-sub"
hook(ev("UserPromptSubmit", B, cwd=tmp, prompt="go"))
time.sleep(0.05)
hook(ev("PermissionRequest", B, tool_name="Bash", tool_input={"command": "rm -rf build"}))
time.sleep(0.05)
hook(ev("PostToolUse", B, tool_name="Read", tool_input={"file_path": "/x/y.py"}, agent_id="sub1"))
st = state(B)
check(st["status"] == "needs_input" and st["reason"]["k"] == "permission", "the permission stays on the card")
check(not [h for h in history() if h["type"] == "wait" and h["sid"] == B], "no answer time logged")
time.sleep(0.05)
hook(ev("PostToolUse", B, tool_name="Bash", tool_input={"command": "rm -rf build"}))
check(state(B)["status"] == "working", "the main agent's own tool ends the wait")
time.sleep(0.05)
hook(ev("PermissionRequest", B, tool_name="WebFetch", tool_input={"url": "https://x.org"}, agent_id="sub2"))
check(state(B)["reason"].get("agent") == "sub2", "a subagent's prompt is marked as its own")
time.sleep(0.05)
hook(ev("PostToolUse", B, tool_name="Read", tool_input={"file_path": "/z"}))
check(state(B)["status"] == "needs_input", "the main agent's tool does not answer the subagent's prompt")
time.sleep(0.05)
hook(ev("PostToolUse", B, tool_name="WebFetch", tool_input={"url": "https://x.org"}, agent_id="sub2"))
check(state(B)["status"] == "working", "the subagent's own tool does")
time.sleep(0.05)
hook(ev("PermissionRequest", B, tool_name="Bash", tool_input={"command": "rm x"}, agent_id="sub3"))
time.sleep(0.05)
hook(ev("PostToolUse", B, tool_name="Agent", tool_input={"description": "x"},
        tool_response={"agentId": "sub9", "content": []}))
check(state(B)["status"] == "needs_input", "another subagent returning leaves it")
time.sleep(0.05)
hook(ev("PostToolUse", B, tool_name="Agent", tool_input={"description": "x"},
        tool_response={"agentId": "sub3", "content": []}))
check(state(B)["status"] == "working", "the asking subagent returning (its prompt denied) ends the wait")
time.sleep(0.05)
hook(ev("PermissionRequest", B, tool_name="Bash", tool_input={"command": "rm y"}))
time.sleep(0.05)
hook(ev("PermissionDenied", B, tool_name="Bash", tool_input={"command": "rm y"}))
check(state(B)["status"] == "working", "PermissionDenied ends the wait too")
hook(ev("Stop", B, last_assistant_message="Done."))
time.sleep(0.05)
hook(ev("PermissionRequest", B, tool_name="WebFetch", tool_input={"url": "https://y.org"}, agent_id="bg"))
time.sleep(0.05)
hook(ev("PostToolUse", B, tool_name="WebFetch", tool_input={"url": "https://y.org"}, agent_id="bg"))
check(state(B)["status"] == "done", "a background subagent's prompt after the turn ended goes back to done")

print("15. A permission notification after the turn ended (bug 25)")
N = "s-late"
hook(ev("UserPromptSubmit", N, cwd=tmp, prompt="go"))
hook(ev("Stop", N, last_assistant_message="All done."))
hook(ev("Notification", N, notification_type="permission_prompt", message="Claude needs your permission to use Bash"))
check(state(N)["status"] == "done", "a late notification does not make the card wait")
hook(ev("UserPromptSubmit", N, cwd=tmp, prompt="go on"))
hook(ev("Notification", N, notification_type="permission_prompt", message="Claude needs your permission to use Bash"))
check(state(N)["status"] == "needs_input", "during a turn it still does")

print("16. CLAUDE_TASK_ID links only the session the app started (bug 26)")


def hook_sh(payload, env):
    """Through a shell that says it is claude (CLAUDE_PID=$$), as Claude Code does."""
    return subprocess.run(["/bin/sh", "-c", 'CLAUDE_PID=$$ /usr/bin/python3 -I "$0"; true', HOOK],
                          input=json.dumps(payload), capture_output=True, text=True, env=env, timeout=30)


tenv = dict(ENV, CLAUDE_TASK_ID="task-7")
hook_sh(ev("SessionStart", "s-task7", cwd=tmp, source="startup"), tenv)
check(state("s-task7").get("task_id") == "task-7", "the first session takes the task")
hook_sh(ev("SessionStart", "s-later", cwd=tmp, source="startup"), tenv)
hook_sh(ev("UserPromptSubmit", "s-later", cwd=tmp, prompt="something else"), tenv)
check("task_id" not in state("s-later"), "a later claude in the same terminal does not")
hook(ev("PreToolUse", "s-mid", cwd=tmp, tool_name="Read", tool_input={}), env=dict(ENV, CLAUDE_TASK_ID="task-8"))
check("task_id" not in state("s-mid"), "a session first seen mid-turn waits for its process to be known")
hook(ev("UserPromptSubmit", "s-mid", cwd=tmp, prompt="go"), env=dict(ENV, CLAUDE_TASK_ID="task-8"))
check(state("s-mid").get("task_id") == "task-8", "and claims the task at its next prompt")
hook_sh(ev("UserPromptSubmit", "s-task7", cwd=tmp, prompt="more"), tenv)
check(state("s-task7").get("task_id") == "task-7", "the task's own session keeps it")

os.environ["CLAUDE_TASKS_HOME"] = HOME
import importlib.util
spec = importlib.util.spec_from_file_location("ct_hook", HOOKLIB)
H_ = importlib.util.module_from_spec(spec)
spec.loader.exec_module(H_)
dead = 999999
while H_.pid_alive(dead):
    dead -= 1
claim = lambda tid, sid, pid, shell: H_.claim_task(tid, sid, {"pid": pid, "shell_pid": shell})
check(claim("t9", "a", dead, 50), "unit: first claim")
check(claim("t9", "a", dead, 50), "unit: the same session again")
check(not claim("t9", "b", dead - 1, 50), "unit: another claude in the task's terminal is refused")
check(claim("t9", "c", dead, 60), "unit: the same claude process after /clear takes it over")
check(claim("t8", "a", os.getpid(), 50) and not claim("t8", "n", dead, 70),
      "unit: a nested claude, while the task's claude runs, is refused")
check(claim("t7", "a", dead, 50) and claim("t7", "r", dead - 1, 80),
      "unit: the task started again in a new terminal, the old claude gone, is accepted")

print("17. Hosts and the process walk (C5)")
app = lambda path: "/Applications/" + path
chains = {
    "vscode": [(9, "/bin/sh"), (8, "claude"), (7, "/bin/zsh"),
               (6, app("Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin).app/Contents/MacOS/Code Helper (Plugin)"))],
    "cursor": [(8, "claude"), (7, "-zsh"), (6, app("Cursor.app/Contents/Frameworks/Cursor Helper (Plugin).app/Contents/MacOS/Cursor Helper (Plugin)"))],
    "windsurf": [(8, "claude"), (7, "/bin/bash"), (6, app("Windsurf.app/Contents/Frameworks/Windsurf Helper (Plugin).app/Contents/MacOS/Windsurf Helper (Plugin)"))],
    "terminal": [(8, "claude"), (7, "-zsh"), (5, "login"), (4, "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal")],
    "iterm": [(8, "claude"), (7, "-zsh"), (4, app("iTerm.app/Contents/MacOS/iTerm2"))],
    "claude-app": [(8, "claude"), (4, app("Claude.app/Contents/Frameworks/Claude Helper.app/Contents/MacOS/Claude Helper"))],
    "other": [(8, "claude"), (7, "-zsh"), (4, app("Ghostty.app/Contents/MacOS/ghostty"))],
}
ok = True
for want, chain in chains.items():
    got = H_.classify(chain)
    if got != (8, 4 if want == "claude-app" else 7, want):
        ok = False
        print("    ", want, got)
check(ok, "VS Code, Cursor, Windsurf, Terminal, iTerm, Claude app and others told apart")
check(H_.classify([(9, "/bin/sh"), (5, "node"), (4, "/bin/zsh")], claude_pid=5)[:2] == (5, 4),
      "CLAUDE_PID finds claude whatever its executable is called")
X = "s-tmux"
hook_sh(ev("SessionStart", X, cwd=tmp, source="startup"),
        dict(ENV, TMUX="/private/tmp/tmux-501/default,4242,0", TMUX_PANE="%3"))
st = state(X)
check(st.get("host") == "tmux" and st.get("tmux_pane") == "%3" and st.get("tmux_socket") == "/private/tmp/tmux-501/default",
      "tmux: host, pane and socket")
walked = st.get("walked_at")
pid = st.get("pid")
check(bool(pid), "CLAUDE_PID names the claude process")
hook(ev("PostToolUse", X, cwd=tmp, tool_name="Read", tool_input={"file_path": "/x"}))
hook(ev("PreToolUse", X, cwd=tmp, tool_name="Read", tool_input={"file_path": "/x"}))
check(state(X).get("walked_at") == walked, "tool events never walk the process tree")
hook(ev("UserPromptSubmit", X, cwd=tmp, prompt="hi"), env=dict(ENV, CLAUDE_PID=str(pid)))
check(state(X).get("walked_at") == walked, "a prompt in the same claude process does not walk again")
hook(ev("SessionStart", X, cwd=tmp, source="compact"), env=dict(ENV, CLAUDE_PID=str(pid)))
check(state(X).get("walked_at") == walked, "nor does a SessionStart (compact) in it")
hook(ev("SessionStart", X, cwd=tmp, source="resume"), env=dict(ENV, CLAUDE_PID=str(os.getpid())))
check(state(X).get("walked_at") != walked, "another claude process (a resume) walks again")

print("18. Old plans, temp files and history are cleaned up (bug 28)")
now = time.time()
os.makedirs(os.path.join(HOME, "plans"), exist_ok=True)


def aged(path, days, text="{}"):
    with open(path, "w") as f:
        f.write(text)
    os.utime(path, (now - days * 86400, now - days * 86400))


aged(os.path.join(HOME, "plans", "old.json"), 15)
aged(os.path.join(HOME, "plans", "orphan.json"), 3)
aged(os.path.join(HOME, "plans", "s-project.json"), 3)
aged(os.path.join(HOME, "plans", "fresh-orphan.json"), 0.5)
aged(os.path.join(HOME, "sessions", "s-x.json.123.tmp"), 0.1)
aged(os.path.join(HOME, "progress", "gone.json"), 3)
old_rec = json.dumps({"type": "turn", "t": now - 120 * 86400, "sid": "old", "dur": 5, "pad": "x" * 300})
new_rec = json.dumps({"type": "turn", "t": now - 5 * 86400, "sid": "new", "dur": 5})
with open(os.path.join(HOME, "history.jsonl"), "w") as f:
    f.write((old_rec + "\n") * 1000 + (new_rec + "\n") * 3)
hook(ev("SessionStart", S, cwd=PROJ_DIR, source="resume"))
plans = sorted(os.listdir(os.path.join(HOME, "plans")))
check("old.json" not in plans and "orphan.json" not in plans, "plans silent 14 days, or 2 days without a session, go")
check("s-project.json" in plans and "fresh-orphan.json" in plans, "a live session's plan and a fresh one stay")
check(not os.path.exists(os.path.join(HOME, "progress", "gone.json")), "progress of a gone session goes")
check(not os.path.exists(os.path.join(HOME, "sessions", "s-x.json.123.tmp")), "a crash's temp file goes")
h = history()
check(len(h) == 3 and all(r["sid"] == "new" for r in h), "history keeps the last three months")

print("19. Without config.json: no vault, no personal folders (C3)")
BARE = os.path.join(tmp, "bare")
os.makedirs(BARE)
benv = dict(ENV, CLAUDE_TASKS_HOME=BARE)
with open(os.path.join(BARE, "tasks.json"), "w") as f:
    json.dump({"tasks": [{"id": "a", "title": "A task", "status": "queued", "created": 1}]}, f)
hook(ev("SessionStart", "s-bare", cwd=PROJ_DIR, source="startup"), env=benv)
hook(ev("UserPromptSubmit", "s-bare", cwd=PROJ_DIR, prompt="Look at Northwind"), env=benv)
hook(ev("Stop", "s-bare", last_assistant_message="Done."), env=benv)
with open(os.path.join(BARE, "sessions", "s-bare.json")) as f:
    st = json.load(f)
check(st["status"] == "done" and st["launch_project"] is None and st["text_project"] is None,
      "the card works, with no project guessed")
pj = json.load(open(os.path.join(BARE, "projects.json")))
check(pj["projects"] == [] and pj["paths"] == {}, "no projects listed")
note_mtime = os.path.getmtime(os.path.join(VAULT, "04 Reference", "Claude Tasks board.md"))
p = subprocess.run(["/usr/bin/python3", "-I", HOOK, "--export"], env=benv, capture_output=True, text=True)
check(p.returncode == 0 and os.path.getmtime(os.path.join(VAULT, "04 Reference", "Claude Tasks board.md")) == note_mtime,
      "no board note written anywhere")
src = open(HOOK, encoding="utf-8").read() + open(HOOKLIB, encoding="utf-8").read()
check(not any(x in src for x in ("/Users/", "Obsidian/", "Projects/")),
      "no personal path left in hook.py and hooklib.py")

print("20. A notification about a prompt says which kind (C10)")
for ntype, msg, sub in (("permission_prompt", "Claude needs your permission to use Bash", "permission"),
                        ("elicitation_dialog", "MCP server needs your input", "elicitation"),
                        ("elicitation_url_dialog", "Open this page to sign in", "elicitation"),
                        ("", "Claude needs your permission", "permission")):
    sid = "s-note-" + (ntype or "none")
    hook(ev("UserPromptSubmit", sid, cwd=tmp, prompt="go"))
    hook(ev("Notification", sid, notification_type=ntype, message=msg))
    r = state(sid)["reason"] or {}
    check(state(sid)["status"] == "needs_input" and r.get("k") == "message" and r.get("sub") == sub,
          "%s -> message, sub %s" % (ntype or "no type", sub))
hook(ev("UserPromptSubmit", "s-note-done", cwd=tmp, prompt="go"))
hook(ev("Notification", "s-note-done", notification_type="elicitation_complete", message="permission form done"))
check(state("s-note-done")["status"] == "working", "elicitation_complete is not a prompt")


def backdate(sid, secs):
    """As if the card had waited secs seconds already."""
    p = os.path.join(HOME, "sessions", sid + ".json")
    st = json.load(open(p))
    st["status_at"] -= secs
    with open(p, "w") as f:
        json.dump(st, f)


print("21. Another tool of the same agent finishing leaves its prompt on the card (fix round 13)")
M = "s-parallel"
hook(ev("UserPromptSubmit", M, cwd=tmp, prompt="go"))
time.sleep(0.02)
hook(ev("PermissionRequest", M, tool_name="WebFetch", tool_input={"url": "https://a.org", "prompt": "x"}))
for e in (ev("PostToolUse", M, tool_name="WebFetch", tool_input={"url": "https://b.org", "prompt": "x"}),
          ev("PostToolUseFailure", M, tool_name="Read", tool_input={"file_path": "/x"}),
          ev("PostToolUse", M, tool_name="Agent", tool_input={"description": "x"},
             tool_response={"agentId": "z1", "content": []})):
    time.sleep(0.02)
    hook(e)
    check(state(M)["status"] == "needs_input" and state(M)["reason"]["k"] == "permission",
          "%s %s does not clear the WebFetch prompt" % (e["hook_event_name"], e["tool_name"]))
time.sleep(0.02)
hook(ev("PostToolUse", M, tool_name="WebFetch", tool_input={"url": "https://a.org", "prompt": "x"}))
check(state(M)["status"] == "working", "the asked tool itself finishing does")
hook(ev("PreToolUse", M, tool_name="AskUserQuestion", tool_input={"questions": [{"question": "Which?",
     "options": [{"label": "A"}, {"label": "B"}]}]}))
time.sleep(0.02)
hook(ev("PostToolUse", M, tool_name="Read", tool_input={"file_path": "/y"}))
check(state(M)["status"] == "needs_input", "a question stays while another tool finishes")
time.sleep(0.02)
hook(ev("PostToolUse", M, tool_name="AskUserQuestion", tool_input={"questions": []}))
check(state(M)["status"] == "working", "and goes when it is answered")
time.sleep(0.02)
hook(ev("PermissionRequest", M, tool_name="Bash", tool_input={"command": "make deploy"}))
time.sleep(0.02)
hook(ev("PermissionDenied", M, tool_name="Bash", tool_input={"command": "make deploy"}, reason="x"))
check(state(M)["status"] == "working", "a denial of the asked tool ends the wait")
time.sleep(0.02)
hook(ev("PermissionRequest", M, tool_name="Bash", tool_input={"command": "make a"}))
time.sleep(0.02)
hook(ev("PreToolUse", M, tool_name="Bash", tool_input={"command": "ls"}))
check(state(M)["status"] == "needs_input", "a tool started together with the asked one leaves it")
backdate(M, 5)
hook(ev("PreToolUse", M, tool_name="Bash", tool_input={"command": "ls"}))
check(state(M)["status"] == "working", "a tool started well after the prompt means it was answered")
p = os.path.join(HOME, "sessions", M + ".json")
st = json.load(open(p))
st.update(status="needs_input", status_at=time.time() - 1, reason={"k": "permission", "v": "x"})
with open(p, "w") as f:
    json.dump(st, f)
hook(ev("PostToolUse", M, tool_name="Read", tool_input={"file_path": "/z"}))
check(state(M)["status"] == "working", "a prompt recorded by the previous version still clears as before")

print("22. A subagent's refused prompt does not leave the card waiting (fix round 13)")
D = "s-denied"
hook(ev("UserPromptSubmit", D, cwd=tmp, prompt="go"))
hook(ev("PostToolUse", D, tool_name="Agent", tool_input={"description": "bg", "run_in_background": True},
        tool_response={"agentId": "bgx", "status": "async_launched"}))
hook(ev("Stop", D, last_assistant_message="Started a background agent."))
time.sleep(0.02)
hook(ev("PermissionRequest", D, agent_id="bgx", tool_name="Bash", tool_input={"command": "rm -rf build"}))
time.sleep(0.02)
hook(ev("PostToolUse", D, tool_name="Read", tool_input={"file_path": "/x"}))
check(state(D)["status"] == "needs_input", "refused in the dialog: no event of its own, the card still waits")
time.sleep(0.02)
hook(ev("SubagentStop", D, agent_id="bgx", agent_type="general-purpose"))
check(state(D)["status"] == "done", "the subagent stopping ends the wait; the turn had ended, so done")
hook(ev("UserPromptSubmit", D, cwd=tmp, prompt="again"))
time.sleep(0.02)
hook(ev("PermissionRequest", D, agent_id="fg", tool_name="Bash", tool_input={"command": "rm x"}))
time.sleep(0.02)
hook(ev("SubagentStop", D, agent_id="other"))
check(state(D)["status"] == "needs_input", "another subagent stopping leaves it")
time.sleep(0.02)
hook(ev("SubagentStop", D, agent_id="fg"))
check(state(D)["status"] == "working", "a foreground subagent stopping: back to working")

print("Auto-archive: a closed chat's file waits for the app's archive, at most 14 days")
AR = os.path.join(tmp, "archome")
os.makedirs(os.path.join(AR, "sessions"))
aenv = dict(ENV, CLAUDE_TASKS_HOME=AR)


def closed(sid, days):
    t = time.time() - days * 86400
    p = os.path.join(AR, "sessions", sid + ".json")
    with open(p, "w") as f:
        json.dump({"session_id": sid, "status": "ended", "updated": t, "ended": t, "prompt": "x"}, f)
    os.utime(p, (t, t))


def files():
    return sorted(n[:-5] for n in os.listdir(os.path.join(AR, "sessions")) if n.endswith(".json"))


closed("c-waits", 3)
closed("c-archived", 3)
closed("c-old", 15)
closed("c-fresh", 0.5)
with open(os.path.join(AR, "archive.json"), "w") as f:
    json.dump({"v": 1, "items": [{"sid": "c-archived", "at": time.time()}]}, f)
hook(ev("SessionStart", "c-new", cwd=tmp, source="startup"), env=aenv)
got = files()
check("c-waits" in got and "c-fresh" in got, "a closed chat not yet archived stays past two days")
check("c-archived" not in got and "c-old" not in got, "an archived one goes after two days, any after 14")
with open(os.path.join(AR, "settings.json"), "w") as f:
    json.dump({"autoArchive": False}, f)
hook(ev("SessionStart", "c-new2", cwd=tmp, source="startup"), env=aenv)
check("c-waits" not in files(), "with auto-archive off it goes after two days, as before")

print()
print("FAILED: %d" % len(failures) if failures else "ALL PASSED")
sys.exit(1 if failures else 0)
