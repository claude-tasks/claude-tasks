#!/usr/bin/python3
"""Tests for the work log's transcript reader (app/timeline.swift).

Run: /usr/bin/python3 -I tests/test_timeline.py
It runs the built app with --timeline on a made-up transcript and checks the events.
CT_BIN can point at another build of the app's binary.
"""
import json
import os
import subprocess
import sys
import tempfile

BIN = os.environ.get("CT_BIN") or os.path.expanduser("~/Applications/Claude Tasks.app/Contents/MacOS/ClaudeTasks")
failures = []


def check(cond, what, got=None):
    print(("  ok    " if cond else "  FAIL  ") + what + ("" if cond else "\n        got: %r" % (got,)))
    if not cond:
        failures.append(what)


def run(path, *extra, limit=150):
    r = subprocess.run([BIN, "--timeline", path, str(limit), *map(str, extra)], capture_output=True, text=True, timeout=20)
    return json.loads(r.stdout)


T = "2026-12-20T02:%02d:00.000Z"
lines = [
    {"type": "mode", "mode": "x", "sessionId": "s"},
    {"type": "user", "uuid": "u1", "timestamp": T % 1, "origin": {"kind": "human"},
     "message": {"role": "user", "content": "<system-reminder>harness words</system-reminder>\nЗроби вкладку"}},
    {"type": "user", "uuid": "meta", "timestamp": T % 1, "isMeta": True, "message": {"role": "user", "content": "skill text"}},
    {"type": "assistant", "uuid": "a1", "timestamp": T % 2,
     "message": {"role": "assistant", "content": [{"type": "thinking", "thinking": "secret"}]}},
    {"type": "assistant", "uuid": "a2", "timestamp": T % 2,
     "message": {"role": "assistant", "content": [{"type": "text", "text": "Дивлюся код."}]}},
    {"type": "assistant", "uuid": "a3", "timestamp": T % 3,
     "message": {"role": "assistant", "content": [{"type": "tool_use", "id": "toolu_1", "name": "Bash",
                                                    "input": {"command": "ls\n" + "x" * 5000, "description": "List"}}]}},
    {"type": "user", "uuid": "r1", "timestamp": T % 3,
     "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "toolu_1",
                                               "content": "\n".join("line %d" % i for i in range(100))}]}},
    {"type": "assistant", "uuid": "side", "timestamp": T % 3, "isSidechain": True,
     "message": {"role": "assistant", "content": [{"type": "text", "text": "subagent inner step"}]}},
    {"type": "attachment", "uuid": "q1", "timestamp": T % 4,
     "attachment": {"type": "queued_command", "prompt": "і ще кнопку"}},
    {"type": "assistant", "uuid": "a4", "timestamp": T % 5,
     "message": {"role": "assistant", "content": [{"type": "tool_use", "id": "toolu_2", "name": "Read",
                                                    "input": {"file_path": "/Users/me/a.txt"}}]}},
    {"type": "user", "uuid": "r2", "timestamp": T % 5,
     "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "toolu_2", "is_error": True,
                                               "content": [{"type": "text", "text": "File not found"}]}]}},
    {"type": "assistant", "uuid": "a5", "timestamp": T % 6,
     "message": {"role": "assistant", "content": [{"type": "text", "text": "Готово."}]}},
    {"type": "system", "subtype": "turn_duration", "uuid": "e1", "timestamp": T % 6, "durationMs": 300000},
    {"type": "user", "uuid": "p1", "timestamp": T % 7,
     "origin": {"kind": "peer", "name": "Інша сесія", "body": "привіт від сесії"},
     "message": {"role": "user", "content": "Another Claude session sent a message: ..."}},
    {"type": "user", "uuid": "n1", "timestamp": T % 8,
     "message": {"role": "user", "content": "<task-notification>\n<status>completed</status>\n<summary>Agent done</summary>\n</task-notification>"}},
    {"type": "user", "uuid": "c1", "timestamp": T % 9,
     "message": {"role": "user", "content": "<command-name>/compact</command-name>\n<command-args></command-args>"}},
    {"type": "user", "uuid": "c2", "timestamp": T % 9,
     "message": {"role": "user", "content": "<local-command-stdout>done</local-command-stdout>"}},
    {"type": "user", "uuid": "k1", "timestamp": T % 10, "isCompactSummary": True,
     "message": {"role": "user", "content": "This session is being continued..."}},
    {"type": "user", "uuid": "i1", "timestamp": T % 11,
     "message": {"role": "user", "content": [{"type": "text", "text": "[Request interrupted by user]"}]}},
]
tmp = tempfile.mkdtemp()
path = os.path.join(tmp, "t.jsonl")
with open(path, "w") as f:
    for o in lines:
        f.write(json.dumps(o, ensure_ascii=False) + "\n")
    f.write("{\"type\":\"user\",\"uuid\":\"half")   # a line still being written

print("transcript reader")
d = run(path)
ev = d["events"]
ks = [e["k"] for e in ev]
check(ks == ["user", "text", "tool", "res", "user", "tool", "res", "text", "end", "peer", "note", "cmd", "compact", "note"],
      "events in order; thinking, meta, sidechain and local output left out", ks)
check(ev[0]["text"] == "Зроби вкладку" and ev[0]["id"] == "u1", "the harness's reminder is cut from the prompt", ev[0])
check(ev[0]["t"] == 1797732060.0, "time in seconds since 1970", ev[0]["t"])
tool = ev[2]
check(tool["name"] == "Bash" and tool["id"] == "toolu_1" and tool["inp"]["description"] == "List", "tool call with its input", tool)
check(len(tool["inp"]["command"]) <= 3001 and tool["inp"]["command"].endswith("…"), "a long input is cut", len(tool["inp"]["command"]))
res = ev[3]
check(res["id"] == "toolu_1" and res["n"] == 100 and res["cut"] and res["out"].count("\n") == 39 and not res["err"],
      "a long result keeps 40 lines and says how many there were", res)
check(ev[4].get("mid") is True and ev[4]["text"] == "і ще кнопку", "a message typed mid-turn is marked", ev[4])
check(ev[6]["err"] is True and ev[6]["out"] == "File not found", "an error result, text from a list", ev[6])
check(ev[8]["ms"] == 300000, "turn end with its length", ev[8])
check(ev[9]["name"] == "Інша сесія" and ev[9]["text"] == "привіт від сесії", "another session's message, its own words", ev[9])
check(ev[10]["what"] == "task" and ev[10]["text"] == "Agent done", "an agent's notification as a note", ev[10])
check(ev[11]["text"] == "/compact", "a slash command", ev[11])
check(ev[13]["what"] == "interrupt", "an interruption", ev[13])
size = os.path.getsize(path)
check(d["end"] < size and d["start"] == 0 and d["more"] is False, "the half-written last line waits; whole file read", d)

print("windows")
d2 = run(path, limit=3)
vis = [e for e in d2["events"] if e["k"] != "res"]
check(len(vis) >= 3 and d2["more"] is True and d2["start"] > 0 and d2["end"] == d["end"], "the tail stops after the limit", d2)
d3 = run(path, "--before", d2["start"], limit=500)
check(d3["start"] == 0 and d3["end"] == d2["start"] and not d3["more"], "an older window ends where the tail began", d3)
check(len(d3["events"]) + len(d2["events"]) == len(ev), "older + tail = everything, nothing twice",
      (len(d3["events"]), len(d2["events"]), len(ev)))

with open(path, "a") as f:
    f.write("\",\"timestamp\":\"%s\",\"message\":{\"role\":\"user\",\"content\":\"нове\"}}\n" % (T % 12))
d4 = run(path, "--from", d["end"])
check([e["k"] for e in d4["events"]] == ["user"] and d4["events"][0]["text"] == "нове" and d4["end"] == os.path.getsize(path),
      "live: only what was added, once the line is whole", d4)
d5 = run(path, "--from", os.path.getsize(path) + 50)
check(d5.get("reset") is True, "a file that shrank asks the page to start over", d5)
d6 = run(os.path.join(tmp, "missing.jsonl"))
check(d6.get("error") == "missing" and d6["events"] == [], "a missing transcript says so", d6)

print()
print("FAILED: %d" % len(failures) if failures else "ALL PASSED")
sys.exit(1 if failures else 0)
