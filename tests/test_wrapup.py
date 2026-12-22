#!/usr/bin/python3 -I
"""Tests for bin/wrapup_all.py. Run: /usr/bin/python3 -I tests/test_wrapup.py

HOME points at a temporary folder with fake transcripts, and `claude` is a stub
in HOME/.local/bin that records how it was called. PATH holds only system
folders, so the real claude can never run."""
import glob
import json
import os
import re
import stat
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WRAPUP = os.path.join(HERE, "bin", "wrapup_all.py")

tmp = os.path.realpath(tempfile.mkdtemp(prefix="ct-wrapup-"))
HOME = os.path.join(tmp, "home")
DATA = os.path.join(tmp, "data")
PROJ = os.path.join(HOME, ".claude", "projects")
START_DIR = os.path.join(tmp, "work", "site")
MOVED_DIR = os.path.join(tmp, "work", "site", "sub")
CALLS = os.path.join(tmp, "calls.jsonl")
for d in (os.path.join(PROJ, "-work-site"), os.path.join(PROJ, "-work-helpdesk-bot"),
          os.path.join(HOME, ".local", "bin"), DATA, MOVED_DIR):
    os.makedirs(d)
stub = os.path.join(HOME, ".local", "bin", "claude")
with open(stub, "w") as f:
    f.write("#!/usr/bin/python3 -I\nimport json, os, sys\n"
            "with open(%r, 'a') as f:\n"
            "    f.write(json.dumps({'argv': sys.argv[1:], 'cwd': os.getcwd(),\n"
            "                        'ignore': os.environ.get('CLAUDE_TASKS_IGNORE')}) + '\\n')\n"
            "fail = os.path.exists(%r)\n"
            "print(json.dumps({'result': 'boom' if fail else 'Wrapped up.', 'is_error': fail}))\n"
            % (CALLS, os.path.join(tmp, "fail")))
os.chmod(stub, os.stat(stub).st_mode | stat.S_IEXEC)

ENV = {"HOME": HOME, "PATH": "/usr/bin:/bin", "CLAUDE_TASKS_HOME": DATA, "LC_ALL": "en_US.UTF-8"}
failures = []


def check(cond, what):
    print(("  ok    " if cond else "  FAIL  ") + what)
    if not cond:
        failures.append(what)


def config(**kw):
    with open(os.path.join(DATA, "config.json"), "w") as f:
        json.dump(kw, f)


def run(*args):
    p = subprocess.run(["/usr/bin/python3", "-I", WRAPUP] + list(args), env=ENV, capture_output=True,
                       text=True, timeout=60)
    return p.stdout.split("\n"), p


def calls():
    try:
        return [json.loads(l) for l in open(CALLS)]
    except OSError:
        return []


def write(path, *recs):
    with open(path, "a") as f:
        for r in recs:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")


def prompt(text, cwd=START_DIR):
    return {"type": "user", "cwd": cwd, "message": {"role": "user", "content": text}}


A = os.path.join(PROJ, "-work-site", "aaaa.jsonl")
B = os.path.join(PROJ, "-work-site", "bbbb.jsonl")
P = os.path.join(PROJ, "-work-helpdesk-bot", "pppp.jsonl")
write(A, prompt("Old work in A"), {"type": "assistant", "cwd": START_DIR, "message": {"content": "done"}})
write(B, prompt("Old work in B"))
write(P, prompt("Old work in helpdesk"))
config(features={"wrapup": True}, wrapupExclude=["helpdesk"])

print("1. The first run marks every old session as seen (bug 11)")
out, p = run()
check("FOUND 0" in out and "DONE 0 0" in out, "nothing found on the first run (%s)" % " | ".join(out[:3]))
check(calls() == [], "claude never started")
state = json.load(open(os.path.join(HOME, ".claude", "wrapup-button", "state.json")))
check(set(state) == {"aaaa", "bbbb"}, "old sessions recorded as seen, the excluded folder skipped")

print("2. New work is wrapped up from where the session started, outside the hooks (bug 17)")
write(A, prompt("Add the blog page"), {"type": "assistant", "cwd": MOVED_DIR, "message": {"content": "ok"}},
      prompt("And the sitemap", cwd=MOVED_DIR))
n0 = len(calls())
out, p = run()
check("FOUND 1" in out and any(l.startswith("OK 1 Add the blog page") for l in out), "one session wrapped up")
c = calls()[n0:]
check(len(c) == 1 and c[0]["argv"][:3] == ["-p", "--resume", "aaaa"], "claude -p --resume for that session")
check(c and c[0]["cwd"] == START_DIR, "run in the folder the session started in, not the one it moved to")
check(c and c[0]["ignore"] == "1", "CLAUDE_TASKS_IGNORE=1 tells the hooks and ctask to stay out")
out, p = run()
check("FOUND 0" in out and len(calls()) == n0 + 1, "the same work is not wrapped up twice")

print("3. A desktop chat that starts with a harness reminder counts (bug 32)")
C = os.path.join(PROJ, "-work-site", "cccc.jsonl")
write(C, prompt("<system-reminder>\nThe user started this session without choosing a project folder.\n"
                "</system-reminder>\nFix the login bug"),
      {"type": "user", "isMeta": True, "message": {"content": "<local-command-caveat>x</local-command-caveat>"}},
      prompt("/clear"))
out, p = run("--count")
check("FOUND 1" in out, "found by --count")
out, p = run()
check(any(l.startswith("START 1 1 Fix the login bug") for l in out), "labelled with the user's words")

print("4. Config")
write(P, prompt("New helpdesk work"))
out, p = run("--count")
check("FOUND 0" in out, "an excluded project folder is skipped")
config(features={"wrapup": False})
write(B, prompt("New work in B"))
n = len(calls())
out, p = run()
check("FOUND 0" in out and "DONE 0 0" in out and len(calls()) == n, "wrapup turned off: nothing runs")
os.remove(os.path.join(DATA, "config.json"))
out, p = run()
check("FOUND 0" in out and len(calls()) == n, "no config.json: off by default")
check(p.returncode == 0 and p.stderr == "", "exit 0, nothing on stderr")

STATE = os.path.join(HOME, ".claude", "wrapup-button", "state.json")


def session(name, cwd, *texts, age=0):
    """A transcript where Claude Code keeps it: a folder named after the start folder."""
    folder = os.path.join(PROJ, re.sub(r"[^A-Za-z0-9]", "-", cwd))
    os.makedirs(folder, exist_ok=True)
    path = os.path.join(folder, name + ".jsonl")
    write(path, *[prompt(t, cwd=cwd) for t in texts])
    if age:
        os.utime(path, (time.time() - age, time.time() - age))
    return path


def state():
    return json.load(open(STATE))


print("5. Sessions the old version skipped are not wrapped up when the exclusion goes (fix round 1)")
config(features={"wrapup": True})               # the owner's config before wrapupExclude existed
out, p = run()
old_p = session("pold", os.path.join(tmp, "work", "helpdesk-old"), "Old helpdesk work", age=3600)
os.utime(STATE, (time.time() - 60, time.time() - 60))
n = len(calls())
out, p = run()
check("FOUND 0" in out and len(calls()) == n, "an old session missing from the state is not wrapped up (%s)" % out[0])
check(state().get("pold") == os.path.getsize(old_p), "it is recorded as seen")
os.utime(STATE, (time.time() - 60, time.time() - 60))
open(os.path.join(tmp, "fail"), "w").close()
new_s = session("nnew", os.path.join(tmp, "work", "fresh"), "Brand new work")
out, p = run()
check("FOUND 1" in out and any(l.startswith("FAIL 1 Brand new work") for l in out),
      "a session started after the last run is new work (its run fails here)")
os.remove(os.path.join(tmp, "fail"))
time.sleep(0.05)
os.utime(STATE, (time.time() + 5, time.time() + 5))
out, p = run()
check(any(l.startswith("OK 1 Brand new work") for l in out), "and a failed one is tried again next time")

print("6. Exclusions with spaces, dots and non-Latin letters (fix round 2)")
import unicodedata
proj = os.path.join(tmp, "work", unicodedata.normalize("NFD", "Мій проєкт v2.0"))
ex = session("uuuu", proj, "Робота в проєкті")
other = session("oooo", os.path.join(tmp, "work", "other"), "Other work")
config(features={"wrapup": True}, wrapupExclude=["мій ПРОЄКТ v2.0"])
out, p = run("--count")
check("FOUND 1" in out, "the excluded folder is skipped, the other session is found (%s)" % out[0])
out, p = run()
check(any(l.startswith("START 1 1 Other work") for l in out), "only the other session is wrapped up")
check("uuuu" not in state(), "the excluded session is not recorded either")

print("7. A damaged state file is kept and reported, not taken for a first run (fix round 13)")
old_x = session("xold", os.path.join(tmp, "work", "x"), "Done long ago", age=7200)
with open(STATE, "w") as f:
    f.write('{"aaaa": 12, "bbbb": ')
os.utime(STATE, (time.time() - 3600, time.time() - 3600))
y = session("ynew", os.path.join(tmp, "work", "y"), "Work after the damage")
out, p = run("--count")
check(open(STATE).read() == '{"aaaa": 12, "bbbb": ', "--count leaves the damaged file where it is")
n = len(calls())
out, p = run()
kept = glob.glob(STATE + ".corrupt-*")
check(len(kept) == 1 and open(kept[0]).read() == '{"aaaa": 12, "bbbb": ', "the damaged file is kept as a copy")
check(any(l.startswith("NOTE ") and "could not be read" in l for l in out), "a NOTE line says so")
report = open(os.path.join(HOME, ".claude", "wrapup-button", "last-report.md")).read()
check("could not be read" in report and kept and kept[0] in report, "and so does the report")
started = [c["argv"][2] for c in calls()[n:]]
check("ynew" in started and "xold" not in started,
      "sessions changed since it was written are wrapped up, older ones are not (%s)" % started)
check(state().get("xold") == os.path.getsize(old_x), "older ones are marked as seen in the new state")

print()
print("FAILED: %d" % len(failures) if failures else "ALL PASSED")
sys.exit(1 if failures else 0)
