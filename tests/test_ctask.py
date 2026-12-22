#!/usr/bin/python3 -I
"""Tests for bin/ctask. Run: /usr/bin/python3 -I tests/test_ctask.py

Everything runs in a temporary folder given as CLAUDE_TASKS_HOME, with HOME
pointed at another one, so the real ~/.claude-tasks is never touched."""
import json
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
HOOK = os.path.join(HERE, "hook.py")
CTASK = os.path.join(HERE, "bin", "ctask")

tmp = tempfile.mkdtemp(prefix="ct-ctask-")
DATA = os.path.join(tmp, "data")
FAKE_HOME = os.path.join(tmp, "home")
os.makedirs(DATA)
os.makedirs(FAKE_HOME)
ENV = dict(os.environ, CLAUDE_TASKS_HOME=DATA, HOME=FAKE_HOME, CLAUDE_CODE_SESSION_ID="s1")
for k in ("CLAUDE_TASK_ID", "CLAUDE_TASKS_IGNORE", "CLAUDE_TASKS_SAMPLES"):
    ENV.pop(k, None)
failures = []


def check(cond, what):
    print(("  ok    " if cond else "  FAIL  ") + what)
    if not cond:
        failures.append(what)


def ct(*args, env=None):
    return subprocess.run([CTASK] + list(args), env=env or ENV, capture_output=True, text=True, timeout=30)


def plan_of(sid="s1"):
    with open(os.path.join(DATA, "plans", sid + ".json")) as f:
        return json.load(f)


def hook(payload, env=None):
    return subprocess.run(["/usr/bin/python3", "-I", HOOK], input=json.dumps(payload), capture_output=True,
                          text=True, env=env or ENV, timeout=30)


print("1. ctask writes to CLAUDE_TASKS_HOME, not ~/.claude-tasks (bug 36)")
r = ct("plan", "-r", "Request", "one", "two")
check(r.returncode == 0 and r.stdout.strip() == "ok", "plan accepted")
check(os.path.exists(os.path.join(DATA, "plans", "s1.json")), "plan file in CLAUDE_TASKS_HOME")
check(not os.path.exists(os.path.join(FAKE_HOME, ".claude-tasks")), "nothing written under HOME")

print("2. Parallel calls neither corrupt the plan nor lose steps (bug 12)")
ct("plan", "-r", "Parallel", *["step %d" % i for i in range(1, 21)])
bad = 0
for rnd in range(5):
    procs = [subprocess.Popen([CTASK, "check", str(i)], env=ENV, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                              text=True) for i in range(1, 21)]
    for p in procs:
        out, err = p.communicate()
        bad += p.returncode != 0 or "Traceback" in err
    done = sum(1 for x in plan_of()["requests"][-1]["items"] if x["state"] == "done")
    if done != 20:
        bad += 1
    ct("plan", "-r", "Parallel", *["step %d" % i for i in range(1, 21)])
check(bad == 0, "5 rounds of 20 parallel `check`: every step done, no crash (%d problems)" % bad)
lost = 0
for rnd in range(10):
    ct("plan", "-r", "parent", "p1")
    a = subprocess.Popen([CTASK, "plan", "-r", "A", "a1"], env=ENV, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    b = subprocess.Popen([CTASK, "plan", "-r", "B", "b1"], env=ENV, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    a.communicate(), b.communicate()
    asks = [q["ask"] for q in plan_of()["requests"]]
    lost += not ("A" in asks[-2:] and "B" in asks[-2:])
check(lost == 0, "two parallel plans are both kept (%d lost in 10 rounds)" % lost)
left = [n for n in os.listdir(os.path.join(DATA, "plans")) + os.listdir(os.path.join(DATA, "progress"))
        if n.endswith(".tmp")]
check(not left, "no temp files left behind")

print("3. `doing N` after `finish` reopens the request (bug 31)")
ct("plan", "-r", "Reopen", "a", "b", "c")
ct("finish")
check(plan_of()["requests"][-1]["finished"], "finish marks the request finished")
ct("doing", "2")
req = plan_of()["requests"][-1]
check(req["finished"] is None and req["items"][1]["state"] == "doing", "doing 2 clears finished")
prog = json.load(open(os.path.join(DATA, "progress", "s1.json")))
check(not prog.get("finished"), "the card's progress is no longer finished")

print("4. A background wrapup session does not touch the plan (bug 17)")
before = json.dumps(plan_of())
r = ct("plan", "-r", "Wrapup", "x", env=dict(ENV, CLAUDE_TASKS_IGNORE="1"))
check(r.returncode == 0 and r.stdout == "" and "ignored" in r.stderr, "exit 0, one line on stderr")
check(json.dumps(plan_of()) == before, "plan unchanged")

print("5. A subagent's ctask call does not replace the parent's plan")
ct("plan", "-r", "Parent request", "p1", "p2", "p3")
os.makedirs(os.path.join(DATA, "sessions"), exist_ok=True)
base = {"session_id": "s1", "transcript_path": "/x/t.jsonl", "cwd": tmp}
cmd = "~/.claude-tasks/bin/ctask plan -r 'Subagent research' s1 s2 && echo done"
hook(dict(base, hook_event_name="PreToolUse", tool_name="Bash", tool_use_id="toolu_sub",
          agent_id="a123", agent_type="Explore", tool_input={"command": cmd}))
r = ct("plan", "-r", "Subagent research", "s1", "s2")
check(r.returncode == 0 and "subagent" in r.stderr and r.stdout == "", "subagent call ignored with a line on stderr")
reqs = plan_of()["requests"]
check(reqs[-1]["ask"] == "Parent request", "the parent's request stays the latest")
r = ct("next")
check(r.stdout.strip() == "ok" and plan_of()["requests"][-1]["items"][0]["state"] == "done",
      "the parent's own next still works")
hook(dict(base, hook_event_name="PostToolUse", tool_name="Bash", tool_use_id="toolu_sub",
          agent_id="a123", tool_input={"command": cmd}, tool_response={"stdout": ""}))
st = json.load(open(os.path.join(DATA, "sessions", "s1.json")))
check(not st.get("ctask_sub"), "the record goes when the subagent's command ends")
r = ct("plan", "-r", "Subagent research", "s1", "s2")
check(r.stdout.strip() == "ok", "the same command from the main session is not ignored afterwards")
hook(dict(base, hook_event_name="PreToolUse", tool_name="Bash", tool_use_id="toolu_sub2", agent_id="a123",
          tool_input={"command": "~/.claude-tasks/bin/ctask next 2>&1 | tail -1"}))
before = json.dumps(plan_of())
r = ct("next")
check("subagent" in r.stderr and json.dumps(plan_of()) == before, "also with a redirection after it (2>&1)")
hook(dict(base, hook_event_name="PostToolUse", tool_name="Bash", tool_use_id="toolu_sub2", agent_id="a123",
          tool_input={"command": "x"}, tool_response={"stdout": ""}))
hook(dict(base, hook_event_name="PreToolUse", tool_name="Bash", tool_use_id="toolu_main",
          tool_input={"command": "~/.claude-tasks/bin/ctask next"}))
r = ct("next")
check(r.stdout.strip() == "ok", "a main-session ctask call (no agent_id) is not ignored")

print("5b. Commands over several lines, and calls that never ran (fix round 4, 5)")
ct("plan", "-r", "Parent again", "p1", "p2")
before = json.dumps(plan_of())
for n, cmd, args in (
        (1, '~/.claude-tasks/bin/ctask plan -r "Sub" \\\n  "step 1" \\\n  "step 2"', ["plan", "-r", "Sub", "step 1", "step 2"]),
        (2, 'cd /x\n~/.claude-tasks/bin/ctask add "one\ntwo"\necho ok', ["add", "one\ntwo"]),
        (3, "true && \\\n  ctask add $'tab\\there' # a comment", ["add", "tab\there"])):
    hook(dict(base, hook_event_name="PreToolUse", tool_name="Bash", tool_use_id="toolu_ml%d" % n, agent_id="a7",
              tool_input={"command": cmd}))
    r = ct(*args)
    check("subagent" in r.stderr and json.dumps(plan_of()) == before, "multi-line subagent command %d is ignored" % n)
    hook(dict(base, hook_event_name="PostToolUse", tool_name="Bash", tool_use_id="toolu_ml%d" % n, agent_id="a7",
              tool_input={"command": cmd}, tool_response={"stdout": ""}))
hook(dict(base, hook_event_name="PreToolUse", tool_name="Bash", tool_use_id="toolu_den", agent_id="a8",
          tool_input={"command": "ctask next"}))
hook(dict(base, hook_event_name="PermissionDenied", tool_name="Bash", tool_use_id="toolu_den", agent_id="a8",
          tool_input={"command": "ctask next"}, reason="denied"))
check(r.returncode == 0 and ct("next").stdout.strip() == "ok", "denied by auto mode: the record goes with it")
hook(dict(base, hook_event_name="PreToolUse", tool_name="Bash", tool_use_id="toolu_no", agent_id="a8",
          tool_input={"command": "ctask add late"}))
hook(dict(base, hook_event_name="PreToolUse", tool_name="Bash", tool_use_id="toolu_main2",
          tool_input={"command": "~/.claude-tasks/bin/ctask add late"}))
r = ct("add", "late")
check(r.stdout.strip() == "ok", "refused in a dialog (no event): the main agent's same command still runs")
hook(dict(base, hook_event_name="PreToolUse", tool_name="Bash", tool_use_id="toolu_ss", agent_id="a9",
          tool_input={"command": "ctask add z"}))
hook(dict(base, hook_event_name="SubagentStop", agent_id="a9", agent_type="Explore"))
st = json.load(open(os.path.join(DATA, "sessions", "s1.json")))
check(not st.get("ctask_sub") and ct("add", "z").stdout.strip() == "ok", "a subagent that stopped leaves no record")

print("6. Odd input")
r = subprocess.run([CTASK.encode(), b"plan", b"-r", b"bad \xff byte", b"step \xed\xa0\xbd"], env=ENV,
                   capture_output=True, timeout=30)
check(r.returncode == 0 and b"Traceback" not in r.stderr, "invalid UTF-8 in arguments: no crash")
check("\ufffd" in plan_of()["requests"][-1]["ask"], "bad bytes saved as the replacement character")
lenv = dict(ENV, LANG="uk_UA")
lenv.pop("LC_ALL", None)
lenv.pop("LC_CTYPE", None)
r = ct("plan", "-r", "Запит", "крок", env=lenv)
check(r.returncode == 0 and r.stdout.strip() == "ok" and plan_of()["requests"][-1]["ask"] == "Запит",
      "runs with LANG=uk_UA, where a plain python3 shebang dies (bug 24)")
r = ct("check", "99")
check(r.returncode == 0 and "step number" in r.stdout, "a step out of range is explained")
r = ct("progress", "2/4", "Stage", env=dict(ENV, CLAUDE_CODE_SESSION_ID=""))
check(r.returncode == 0 and "not inside" in r.stdout, "outside a session: explained, exit 0")

print()
print("FAILED: %d" % len(failures) if failures else "ALL PASSED")
sys.exit(1 if failures else 0)
