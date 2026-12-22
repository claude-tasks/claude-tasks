"""Checks of the Mac app (app/*.swift), run against a real build in test mode.

    /usr/bin/python3 -I tests/test_app.py [name ...]

Builds the app into a temporary folder (or uses CT_APP_BIN), starts it with
CLAUDE_TASKS_HOME pointing at a fresh data folder and CLAUDE_TASKS_PORT at a free
port, then talks to it the way the iPhone page and the window do: HTTP requests
to the phone server, and JavaScript in the window through the app's --test hook
(test/in.js). The app shows its window while the checks run, for a few seconds.
Nothing outside the temporary folder is read or written: in test mode the app
records instead of opening other apps (test/actions.jsonl).

Each check prints PASS or FAIL; the exit code is the number of failures.
CT_TEST_DIR sets where the temporary folders go.
"""

import base64
import hashlib
import hmac
import json
import os
import pty
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
KEY = "TESTKEY_0123456789abcdefghijklmnopqrstuv"
WORK = tempfile.mkdtemp(prefix="ct-app-", dir=os.environ.get("CT_TEST_DIR") or None)


# ---------- build ----------

def swift_sources():
    """The files and frameworks of the swiftc line in app/build.sh."""
    text = open(os.path.join(ROOT, "app", "build.sh"), encoding="utf-8").read()
    m = re.search(r"swiftc .*?(?<!\\)\n", text, re.S)
    words = m.group(0).replace("\\\n", " ").split()
    files = [w for w in words if w.endswith(".swift")]
    fw = [w for i, w in enumerate(words) if i and words[i - 1] == "-framework"]
    return files, fw


def build_app(out, extra=()):
    files, fw = swift_sources()
    app = os.path.join(out, "Claude Tasks Test.app")
    os.makedirs(os.path.join(app, "Contents", "MacOS"), exist_ok=True)
    exe = os.path.join(app, "Contents", "MacOS", "ClaudeTasks")
    cmd = ["swiftc", "-Onone", *extra, "-o", exe] + [os.path.join(ROOT, "app", f) for f in files]
    for f in fw:
        cmd += ["-framework", f]
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        sys.exit("build failed:\n" + r.stderr[-3000:])
    with open(os.path.join(app, "Contents", "Info.plist"), "w") as f:
        f.write("""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleName</key><string>Claude Tasks Test</string>
<key>CFBundleIdentifier</key><string>local.claude-tasks.test</string>
<key>CFBundleExecutable</key><string>ClaudeTasks</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>LSMinimumSystemVersion</key><string>13.0</string>
</dict></plist>
""")
    return exe


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


# ---------- the app under test ----------

class App:
    def __init__(self, exe, name, settings=None, config=None, files=None, env=None, port=None):
        self.exe = exe
        self.home = os.path.join(WORK, name)
        self.port = port or free_port()
        self.env = env or {}
        os.makedirs(os.path.join(self.home, "test"), exist_ok=True)
        shutil.copytree(os.path.join(ROOT, "ui"), os.path.join(self.home, "ui"))  # a link would leave the read access
        self.write("remote.json", {"key": KEY})
        self.write("settings.json", settings if settings is not None else {"remote": True, "lang": "en"})
        if config is not None:
            self.write("config.json", config)
        for path, obj in (files or {}).items():
            self.write(path, obj)
        self.proc = None

    def path(self, p):
        return os.path.join(self.home, p)

    def write(self, p, obj):
        full = self.path(p)
        os.makedirs(os.path.dirname(full), exist_ok=True)
        with open(full, "w", encoding="utf-8") as f:
            if isinstance(obj, str):
                f.write(obj)
            else:
                json.dump(obj, f)

    def start(self, wait_server=True):
        env = dict(os.environ, CLAUDE_TASKS_HOME=self.home, CLAUDE_TASKS_PORT=str(self.port), **self.env)
        self.log = open(self.path("app.log"), "ab")
        self.proc = subprocess.Popen([self.exe, "--test"], env=env, stdout=self.log, stderr=self.log)
        deadline = time.time() + 15
        while wait_server and time.time() < deadline:
            try:
                socket.create_connection(("127.0.0.1", self.port), timeout=0.5).close()
                break
            except OSError:
                time.sleep(0.2)
        self.wait_page()
        return self

    def wait_page(self):
        # the page is ready once a test script runs
        deadline = time.time() + 15
        while time.time() < deadline and self.alive():
            if self.js("return 1", timeout=3) == "OK 1":
                return
        raise RuntimeError("the page did not load")

    def alive(self):
        return self.proc is not None and self.proc.poll() is None

    def stop(self):
        if self.alive():
            self.proc.send_signal(signal.SIGTERM)
            try:
                self.proc.wait(3)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait()

    def js(self, code, timeout=6):
        """Runs code as an async function body in the window; returns the app's 'OK …' or 'ERR …'."""
        out = self.path("test/out.txt")
        if os.path.exists(out):
            os.remove(out)
        self.write("test/in.js", code)
        deadline = time.time() + timeout
        while time.time() < deadline:
            if os.path.exists(out):
                time.sleep(0.05)
                return open(out, encoding="utf-8").read()
            if not self.alive():
                return "DEAD"
            time.sleep(0.1)
        return "TIMEOUT"

    # the phone's side

    def raw(self, data, timeout=3, read=True):
        s = socket.create_connection(("127.0.0.1", self.port), timeout=timeout)
        s.sendall(data)
        if not read:
            return s
        try:
            got = b""
            while True:
                chunk = s.recv(65536)
                if not chunk:
                    break
                got += chunk
            return got
        except socket.timeout:
            return got + b"<timeout>"
        finally:
            s.close()

    def request(self, method, path, body=None, key=True, timeout=5):
        data = json.dumps(body).encode() if body is not None and not isinstance(body, bytes) else (body or b"")
        head = f"{method} {path} HTTP/1.1\r\nHost: x\r\nContent-Length: {len(data)}\r\n"
        if key:
            head += f"X-CT-Key: {KEY}\r\n"
        got = self.raw(head.encode() + b"\r\n" + data, timeout=timeout)
        status = int(got.split(b" ", 2)[1]) if got.startswith(b"HTTP/") else 0
        return status, got.split(b"\r\n\r\n", 1)[1] if b"\r\n\r\n" in got else b""

    def msg(self, body):
        return self.request("POST", "/api/msg", body)[0]

    def events_since(self, e):
        st, body = self.request("GET", f"/api/poll?v=0&e={e}")
        return json.loads(body)

    def event_mark(self):
        return self.events_since(-1)["e"]

    def state(self):
        st, body = self.request("GET", "/api/poll?v=-1&e=-1")
        return json.loads(body)["state"]

    def commands(self):
        d = self.path("vscode/commands")
        out = []
        for n in sorted(os.listdir(d)) if os.path.isdir(d) else []:
            if n.endswith(".json"):
                try:
                    out.append(json.load(open(os.path.join(d, n))))
                except ValueError:
                    pass
        return out

    def clear_commands(self):
        d = self.path("vscode/commands")
        for n in os.listdir(d) if os.path.isdir(d) else []:
            os.remove(os.path.join(d, n))

    def actions(self):
        p = self.path("test/actions.jsonl")
        if not os.path.exists(p):
            return []
        return [json.loads(l) for l in open(p, encoding="utf-8") if l.strip()]

    def open_sockets(self):
        out = subprocess.run(["lsof", "-a", "-p", str(self.proc.pid), "-i", "TCP"],
                             capture_output=True, text=True).stdout
        return sum(1 for l in out.splitlines()[1:] if "LISTEN" not in l)


def js_list(out):
    """The list a test script returned as JSON ('OK [...]'), else None."""
    try:
        return json.loads(out[3:]) if out.startswith("OK [") else None
    except ValueError:
        return None


def wait_for(fn, timeout=4.0, step=0.1):
    deadline = time.time() + timeout
    while time.time() < deadline:
        v = fn()
        if v:
            return v
        time.sleep(step)
    return fn()


# ---------- checks ----------

RESULTS = []
CHECKS = []


def check(fn):
    CHECKS.append(fn)
    return fn


def expect(name, ok, detail=""):
    RESULTS.append((name, bool(ok)))
    print(("PASS " if ok else "FAIL ") + name + ("" if ok else "  " + str(detail)[:300]))


BRIDGE_WINDOW = lambda: {"windowId": "w1", "hostPid": os.getpid(), "focusedAt": 1, "folders": ["/tmp"],
                         "terminals": [{"pid": 4242, "name": "zsh"}], "app": "Visual Studio Code"}


def session(sid, **kw):
    s = {"session_id": sid, "status": "needs_input", "status_at": 1000.5, "host": "vscode", "shell_pid": 4242,
         "reason": {"k": "permission", "v": "Bash"}, "updated": time.time()}
    s.update(kw)
    return s


def main_files():
    return {
        "vscode/windows/w1.json": BRIDGE_WINDOW(),
        "sessions/s1.json": session("s1"),
        "sessions/s2.json": session("s2", status="working", reason=None),
        "evil.json": {"session_id": "evil", "shell_pid": 4242, "reply": "SECRET", "reply_at": 1},
        "bin/ct-setup": FAKE_SETUP,
    }


@check
def server_basics(app):
    """What the phone does every day still works: the page, its files, a 3 MB upload."""
    got = app.raw(f"GET /?k={KEY} HTTP/1.1\r\n\r\n".encode())
    js = app.raw(f"GET /app.js HTTP/1.1\r\nCookie: ct={KEY}\r\n\r\n".encode())
    nokey = app.raw(b"GET /app.js HTTP/1.1\r\n\r\n")
    data = os.urandom(3 * 1024 * 1024)
    st, body = app.request("POST", "/api/upload?name=photo%20one.jpg", data, timeout=20)
    up = json.loads(body) if st == 200 else {}
    stored = up.get("path", "")
    expect("server: the page and its files load with the key", got.startswith(b"HTTP/1.1 200")
           and b"Set-Cookie: ct=" in got and js.startswith(b"HTTP/1.1 200") and nokey.startswith(b"HTTP/1.1 403"),
           (got[:40], js[:40], nokey[:40]))
    expect("server: a 3 MB upload with the key is stored",
           st == 200 and os.path.realpath(stored).startswith(os.path.realpath(app.home)) and os.path.getsize(stored) == len(data), (st, body[:200]))


@check
def phone_settings(app):
    """The phone keeps its own settings on the Mac (signal, screen on, text size) and may turn
    auto-archive on or off; it cannot change the Mac's own, nor store a wrong type."""
    before = readJSON_safe(app.path("settings.json")) or {}
    app.msg({"action": "saveSettings", "data": {"phoneAlerts": False, "phoneAwake": True, "phoneScale": 1.15,
                                                "autoArchive": False, "onTop": True, "scale": 1.2}})
    time.sleep(0.6)
    got = readJSON_safe(app.path("settings.json")) or {}
    expect("phone settings: its own and auto-archive are kept on the Mac",
           got.get("phoneAlerts") is False and got.get("phoneAwake") is True and got.get("phoneScale") == 1.15
           and got.get("autoArchive") is False, got)
    expect("phone settings: the Mac's own window settings stay as they were",
           got.get("onTop") == before.get("onTop") and got.get("scale") == before.get("scale"), (before, got))
    app.msg({"action": "saveSettings", "data": {"phoneScale": 9, "phoneAwake": "yes", "autoArchive": True}})
    time.sleep(0.6)
    got = readJSON_safe(app.path("settings.json")) or {}
    expect("phone settings: a size out of range or a switch that is not true/false is dropped",
           got.get("phoneScale") == 1.15 and got.get("phoneAwake") is True and got.get("autoArchive") is True, got)


@check
def bug1_parser(app):
    """GET /?= and a negative Content-Length crashed the app."""
    got = app.raw(b"GET /?= HTTP/1.1\r\n\r\n")
    got2 = app.raw(b"GET /?&=&k HTTP/1.1\r\n\r\n")
    neg = app.raw(f"POST /api/msg HTTP/1.1\r\nX-CT-Key: {KEY}\r\nContent-Length: -5\r\n\r\n".encode())
    huge = app.raw(f"POST /api/msg HTTP/1.1\r\nX-CT-Key: {KEY}\r\nContent-Length: 99999999999999999999999\r\n\r\n".encode())
    time.sleep(0.5)
    expect("bug 1: GET /?= is answered and the app lives", got.startswith(b"HTTP/1.1 403") and app.alive(), got[:60])
    expect("bug 1: empty query keys are ignored", got2.startswith(b"HTTP/1.1 403") and app.alive(), got2[:60])
    expect("bug 1: negative Content-Length gets 400", neg.startswith(b"HTTP/1.1 400") and app.alive(), neg[:60])
    expect("bug 1: unreadable Content-Length gets 400", huge.startswith(b"HTTP/1.1 400") and app.alive(), huge[:60])


@check
def bug2_limits(app):
    """Half-open connections and big unauthenticated requests held memory and file handles."""
    # a request without the key is answered at once, its body never waited for
    t = time.time()
    got = app.raw(b"POST /api/msg HTTP/1.1\r\nContent-Length: 1999000\r\n\r\n" + b"a" * 100, timeout=3)
    expect("bug 2: a POST without the key is refused before its body",
           got.startswith(b"HTTP/1.1 403") and time.time() - t < 2, got[:60])
    # a head that never ends stops at 16 KB
    s = app.raw(b"GET /" + b"a" * 20000, read=False, timeout=3)
    try:
        s.settimeout(3)
        r = s.recv(100)
    except (socket.timeout, ConnectionResetError) as e:
        r = b"<" + type(e).__name__.encode() + b">"
    s.close()
    expect("bug 2: a head over 16 KB is refused", r.startswith(b"HTTP/1.1 431"), r[:60])
    # many half-open connections: the app keeps only a few
    socks = []
    for _ in range(80):
        try:
            socks.append(app.raw(b"GET / HTTP/1.1\r\n", read=False, timeout=2))
        except OSError:
            break
    time.sleep(1)
    n = app.open_sockets()
    expect("bug 2: at most 16 connections are kept open", n <= 16, f"{n} open")
    # after the 10 s deadline the slots are free again
    time.sleep(10.5)
    st, _ = app.request("GET", "/api/poll?v=-1&e=-1")
    expect("bug 2: half-open connections are closed after 10 s", st == 200 and app.open_sockets() <= 2,
           f"status {st}, {app.open_sockets()} open")
    for s in socks:
        s.close()


@check
def bug3_log_format(app):
    text = "fmt-check " + "%@" * 64 + "%s" * 16
    st = app.msg({"action": "log", "text": text})
    time.sleep(0.8)
    logged = open(app.path("app.log"), "rb").read().decode("utf-8", "replace")
    expect("bug 3: a log text with %@ does not crash the app", st == 200 and app.alive(), st)
    expect("bug 3: the text is logged as it is, not as a format", text in logged, logged[-200:])


@check
def bug13_sid_path(app):
    app.clear_commands()
    e = app.event_mark()
    st1 = app.msg({"action": "send", "sid": "../evil", "keys": ["x"]})
    st2 = app.msg({"action": "reply", "sid": "../evil"})
    time.sleep(1.2)
    evs = app.events_since(e)["events"]
    leaked = [x for x in evs if x["fn"] == "reply"]
    expect("bug 13: a ../ session id from the phone reaches no file",
           st1 == 200 and st2 == 200 and not app.commands() and not leaked, (app.commands(), leaked))


@check
def phone_start_env(app):
    app.clear_commands()
    st = app.msg({"action": "start", "task": {"id": "t1", "title": "T", "cwd": "/tmp", "prompt": "hi",
                                                "env": {"DYLD_INSERT_LIBRARIES": "/tmp/x.dylib"}, "extra": 1}})
    cmds = wait_for(app.commands)
    c = cmds[0] if cmds else {}
    expect("phone start: no environment or extra fields from the phone",
           st == 200 and c.get("action") == "start" and c.get("env") == {} and "extra" not in c
           and c.get("prompt") == "hi", c)


@check
def pid_overflow(app):
    app.write("sessions/big.json", session("big", pid=99999999999, status="working"))
    time.sleep(2.5)
    expect("a session pid above Int32.max does not crash the app", app.alive())
    os.remove(app.path("sessions/big.json"))


@check
def bug7_navigation(app):
    """The web view had no navigation policy and took messages from any frame."""
    app.js("""webkit.messageHandlers.ct.postMessage({action: 'openFolder', path: '/main-frame-heard'});
      const f = document.createElement('iframe');
      f.srcdoc = "<script>webkit.messageHandlers.ct.postMessage({action: 'openFolder', path: '/sub-frame-heard'})<\\/script>";
      document.body.append(f);
      await new Promise((r) => setTimeout(r, 800));
      return 'ok';""")
    heard = [a.get("path") for a in app.actions() if a.get("what") == "openFolder"]
    expect("bug 7: messages from the board are carried out", "/main-frame-heard" in heard, heard)
    expect("bug 7: messages from a frame inside the board are ignored", "/sub-frame-heard" not in heard, heard)
    app.write("evil.html", "<html><body>not the board</body></html>")
    app.js("location.href = location.href.replace(/ui\\/index\\.html.*$/, 'evil.html'); return 'ok';")
    time.sleep(1)
    where = app.js("return location.pathname")
    expect("bug 7: the web view cannot leave the board's folder", where.endswith("/ui/index.html"), where)


@check
def bug4_answer_guard(app):
    """C1: an answer carries the status_at its card showed; a changed prompt drops it."""
    app.clear_commands()
    e = app.event_mark()
    st = app.msg({"action": "send", "sid": "s1", "keys": ["1"], "at": 999.0})
    time.sleep(1.2)
    evs = app.events_since(e)["events"]
    stale = [x["data"] for x in evs if x["fn"] == "event" and x["data"].get("type") == "stale"]
    expect("bug 4: an answer to an older prompt (phone) is dropped", st == 200 and not app.commands(), app.commands())
    expect("bug 4: the phone is told the prompt changed", stale == [{"type": "stale", "sid": "s1"}], evs)
    e = app.event_mark()
    app.msg({"action": "send", "sid": "s1", "keys": ["ok"]})
    time.sleep(1.2)
    stale = [x["data"] for x in app.events_since(e)["events"] if x["fn"] == "event"]
    expect("bug 4: text without at while a permission waits is dropped as stale",
           not app.commands() and stale == [{"type": "stale", "sid": "s1"}], (app.commands(), stale))
    out = app.js("""window.__ev = []; window.ct.event = (m) => window.__ev.push(m);
      webkit.messageHandlers.ct.postMessage({action: 'send', sid: 's1', keys: ['2'], at: 12.5});
      await new Promise((r) => setTimeout(r, 1200));
      return JSON.stringify(window.__ev);""")
    expect("bug 4: an answer to an older prompt (window) is dropped and the window told",
           js_list(out) == [{"type": "stale", "sid": "s1"}] and not app.commands(), (out, app.commands()))
    st = app.msg({"action": "interrupt", "sid": "s1", "at": 1})
    time.sleep(1)
    expect("bug 4: an interrupt for an older prompt is dropped too", st == 200 and not app.commands(), app.commands())
    app.msg({"action": "send", "sid": "s1", "keys": ["1"], "at": 1000.5004})
    got = wait_for(app.commands)
    expect("bug 4: an answer to the current prompt (phone) is typed",
           len(got) == 1 and got[0].get("keys") == ["1"] and got[0].get("shellPid") == 4242, got)
    app.clear_commands()
    app.msg({"action": "send", "sid": "s2", "keys": ["hello", 250, "\r"]})
    got = wait_for(app.commands)
    expect("bug 4: a message without at is typed as before", len(got) == 1 and got[0]["keys"] == ["hello", 250, "\r"], got)
    app.clear_commands()
    # the next prompt of s1, answered from the window
    app.write("sessions/s1.json", session("s1", status_at=1000.75))
    time.sleep(1.2)
    app.js("webkit.messageHandlers.ct.postMessage({action: 'send', sid: 's1', keys: ['2'], at: 1000.75}); return 1")
    got = wait_for(app.commands)
    expect("bug 4: an answer to the current prompt (window) is typed", len(got) == 1 and got[0]["keys"] == ["2"], got)
    app.clear_commands()
    app.write("sessions/s1.json", session("s1"))


def stale_events(app, e):
    return [x["data"] for x in app.events_since(e)["events"] if x["fn"] == "event" and x["data"].get("type") == "stale"]


def session_state(app, sid):
    return next((s for s in app.state()["sessions"] if s["session_id"] == sid), {})


WINDOW_SEND_JS = """window.__ev = []; window.ct.event = (m) => window.__ev.push(m);
  webkit.messageHandlers.ct.postMessage(%s);
  await new Promise((r) => setTimeout(r, 1200));
  return JSON.stringify(window.__ev);"""

WINDOW_STATE_JS = """const o = window.ct.update; let got = null;
  window.ct.update = (p) => { got = p; window.ct.update = o; return o.call(window.ct, p); };
  webkit.messageHandlers.ct.postMessage({action: 'ready'});
  for (let i = 0; i < 40 && !got; i++) await new Promise((r) => setTimeout(r, 100));
  const s = got && got.sessions.find((x) => x.session_id === %s);
  return JSON.stringify(s ? [s.answered_at === undefined ? null : s.answered_at, s.status_at] : []);"""


@check
def c8_answered(app):
    """C8, C9: a prompt is answered once, from either device; words after it are a message."""
    app.write("sessions/a1.json", session("a1", status_at=2000.25))
    time.sleep(1.2)
    app.clear_commands()
    app.msg({"action": "send", "sid": "a1", "keys": ["1"], "at": 2000.25, "mid": "p1"})
    got = wait_for(app.commands)
    expect("C8: the first answer is typed", len(got) == 1 and got[0].get("keys") == ["1"], got)
    st = wait_for(lambda: "answered_at" in session_state(app, "a1") and session_state(app, "a1"))
    expect("C8: the phone's board says the prompt was answered (answered_at === status_at)",
           st and st["answered_at"] == st["status_at"] == 2000.25, st)
    out = app.js(WINDOW_STATE_JS % json.dumps("a1"))
    expect("C8: the window's board says so too", js_list(out) == [2000.25, 2000.25], out)
    app.clear_commands()
    e = app.event_mark()
    app.msg({"action": "send", "sid": "a1", "keys": ["1"], "at": 2000.25, "mid": "p2"})
    out = app.js(WINDOW_SEND_JS % json.dumps({"action": "send", "sid": "a1", "keys": ["2"], "at": 2000.25, "mid": "w1"}))
    expect("C8: the same answer again from the phone is dropped, its mid echoed (C9)",
           not app.commands() and stale_events(app, e) == [{"type": "stale", "sid": "a1", "mid": "p2"}], (app.commands(), stale_events(app, e)))
    expect("C8: the same answer from the window is dropped, its mid echoed (C9)",
           js_list(out) == [{"type": "stale", "sid": "a1", "mid": "w1"}], out)
    app.msg({"action": "send", "sid": "a1", "keys": ["thanks", 250, "\r"], "mid": "p3"})
    got = wait_for(app.commands)
    expect("C8: words without at after the answer are typed as a message",
           len(got) == 1 and got[0].get("keys") == ["thanks", 250, "\r"], got)
    # a new prompt: the answer is forgotten
    app.write("sessions/a1.json", session("a1", status_at=2001.0))
    gone = wait_for(lambda: session_state(app, "a1").get("status_at") == 2001.0 and "answered_at" not in session_state(app, "a1"))
    expect("C8: a new prompt has no answered_at", gone, session_state(app, "a1"))
    app.clear_commands()
    e = app.event_mark()
    app.msg({"action": "send", "sid": "a1", "keys": ["thanks"], "mid": "p4"})
    app.msg({"action": "send", "sid": "a1", "keys": ["1"], "at": 2000.25, "mid": "p5"})
    time.sleep(1.2)
    expect("C9: at the new prompt, words without at and an old answer are stale, each with its mid",
           not app.commands() and stale_events(app, e) == [{"type": "stale", "sid": "a1", "mid": "p4"},
                                                          {"type": "stale", "sid": "a1", "mid": "p5"}],
           (app.commands(), stale_events(app, e)))
    os.remove(app.path("sessions/a1.json"))


@check
def c8_pause(app):
    """C8: a pause (Esc) at a permission prompt answers it: ▶ "continue" is a message then."""
    app.write("sessions/a2.json", session("a2", status_at=3000.5))
    app.write("sessions/a3.json", session("a3", status_at=3100.5, status="working", reason=None))
    time.sleep(1.2)
    app.clear_commands()
    app.msg({"action": "interrupt", "sid": "a2", "mid": "i1"})
    got = wait_for(app.commands)
    expect("C8: the pause is typed", len(got) == 1 and got[0].get("action") == "interrupt", got)
    app.clear_commands()
    app.msg({"action": "send", "sid": "a2", "keys": ["continue", 250, "\r"], "mid": "c1"})
    got = wait_for(app.commands)
    expect("C8: continue after a pause at a permission prompt is typed",
           len(got) == 1 and got[0].get("keys") == ["continue", 250, "\r"], got)
    st = wait_for(lambda: session_state(app, "a2").get("answered_at"))
    expect("C8: the paused prompt shows as answered", st == 3000.5, session_state(app, "a2"))
    app.clear_commands()
    out = app.js(WINDOW_SEND_JS % json.dumps({"action": "interrupt", "sid": "a3"}))
    time.sleep(0.5)
    expect("C8: a pause while working marks nothing", out == "OK []" and "answered_at" not in session_state(app, "a3"),
           (out, session_state(app, "a3")))
    for f in ["sessions/a2.json", "sessions/a3.json"]:
        os.remove(app.path(f))


@check
def c10_message_prompts(app):
    """C10: every needs_input whose reason.k is not "reply" is a menu."""
    cases = [("m1", {"k": "message", "v": "Claude needs your permission to use Bash", "sub": "permission"}, False),
             ("m2", {"k": "message", "v": "Claude Code needs your input", "sub": "elicitation"}, False),
             ("m3", {"k": "question", "v": "A or B?", "qs": []}, False),
             ("m4", {"k": "reply", "v": "Shall I go on?"}, True)]
    for sid, reason, _ in cases:
        app.write(f"sessions/{sid}.json", session(sid, reason=reason, shell_pid=4242))
    time.sleep(1.2)
    for sid, reason, typed in cases:
        app.clear_commands()
        e = app.event_mark()
        app.msg({"action": "send", "sid": sid, "keys": ["hello", 250, "\r"], "mid": "x" + sid})
        time.sleep(1.0)
        what = f"{reason['k']} {reason.get('sub', '')}".strip()
        if typed:
            expect(f"C10: words to a {what} are typed", len(app.commands()) == 1 and not stale_events(app, e), app.commands())
        else:
            expect(f"C10: words without at to a {what} are dropped as stale",
                   not app.commands() and stale_events(app, e) == [{"type": "stale", "sid": sid, "mid": "x" + sid}],
                   (app.commands(), stale_events(app, e)))
        os.remove(app.path(f"sessions/{sid}.json"))


@check
def commands_future(app):
    """Finding 9: a command file dated in the future stayed forever."""
    app.clear_commands()
    now = time.time()
    app.write("vscode/commands/f1.json", {"action": "send", "t": now + 3600})
    app.write("vscode/commands/f2.json", {"action": "send", "t": now + 10})
    app.write("vscode/commands/f3.json", {"action": "send", "t": now - 60})
    app.write("vscode/commands/f4.json", {"action": "send"})
    time.sleep(2.2)
    names = sorted(os.listdir(app.path("vscode/commands")))
    expect("finding 9: a command dated an hour ahead is removed", "f1.json" not in names, names)
    expect("finding 9: one dated 10 s ahead and a fresh one without t wait for the bridge",
           "f2.json" in names and "f4.json" in names, names)
    expect("finding 9: one older than 30 s is removed", "f3.json" not in names, names)
    app.clear_commands()


PING_NONCE = "nonce-0123456789abcdef"


def ping_proof(key, nonce):
    """The proof /ping gives (contract in app/remote.swift, Remote.ping), made independently."""
    mac = hmac.new(key.encode(), ("claude-tasks ping " + nonce).encode(), hashlib.sha256).digest()
    return base64.urlsafe_b64encode(mac).decode().rstrip("=")


@check
def ping_identity(app):
    """Finding 4: the Mac says who it is without the key, and marks every answer."""
    def split(got):
        head, _, body = got.partition(b"\r\n\r\n")
        return head, body
    head, body = split(app.raw(b"GET /ping HTTP/1.1\r\n\r\n"))
    expect("finding 4: /ping answers without the key",
           head.startswith(b"HTTP/1.1 200") and b"\r\nX-CT-App: claude-tasks\r\n" in head
           and json.loads(body) == {"app": "claude-tasks", "v": 1}, (head, body))
    head, body = split(app.raw(f"GET /ping?n={PING_NONCE} HTTP/1.1\r\n\r\n".encode()))
    d = json.loads(body) if head.startswith(b"HTTP/1.1 200") else {}
    expect("finding 4: with a nonce it proves it holds the key, without showing it",
           d.get("proof") == ping_proof(KEY, PING_NONCE) and KEY.encode() not in body, body)
    for n in ["short", "x" * 129, "bad%20chars0123456789"]:
        _, body = split(app.raw(f"GET /ping?n={n} HTTP/1.1\r\n\r\n".encode()))
        expect(f"finding 4: no proof for the nonce {n[:12]!r}", "proof" not in json.loads(body), body)
    answers = {
        "403 without the key": app.raw(b"GET / HTTP/1.1\r\n\r\n"),
        "403 for an old key": app.raw(b"GET /?k=old HTTP/1.1\r\n\r\n"),
        "404": app.raw(f"GET /api/nothing HTTP/1.1\r\nX-CT-Key: {KEY}\r\n\r\n".encode()),
        "400": app.raw(b"GET\r\n\r\n"),
        "POST /ping": app.raw(b"POST /ping HTTP/1.1\r\nContent-Length: 0\r\n\r\n"),
        "the page": app.raw(f"GET /?k={KEY} HTTP/1.1\r\n\r\n".encode()),
    }
    for what, got in answers.items():
        expect(f"finding 4: X-CT-App on {what}", b"\r\nX-CT-App: claude-tasks\r\n" in split(got)[0], got[:120])
    expect("finding 4: POST /ping is not an answer", answers["POST /ping"].startswith(b"HTTP/1.1 404"), answers["POST /ping"][:40])


@check
def peer_lockout(app):
    """Finding 3: 16 silent connections from one device kept the phone out."""
    def legit():
        t = time.time()
        try:
            st, _ = app.request("GET", "/api/poll?v=-1&e=-1", timeout=3)
        except OSError as e:
            st = type(e).__name__
        return st, round(time.time() - t, 2)
    idle = [app.raw(b"", read=False) for _ in range(16)]
    time.sleep(0.3)
    st, dt = legit()
    expect("finding 3: 16 silent connections do not keep a request with its head out", st == 200 and dt < 2, (st, dt))
    time.sleep(1.5)
    n = app.open_sockets()
    expect("finding 3: one address keeps at most 4 silent connections", n <= 4, f"{n} open")
    more = []
    for i in range(120):
        fam, addr = (socket.AF_INET6, "::1") if i % 2 else (socket.AF_INET, "127.0.0.1")
        try:
            s = socket.socket(fam, socket.SOCK_STREAM)
            s.settimeout(2)
            s.connect((addr, app.port))
            more.append(s)
        except OSError:
            pass
    time.sleep(0.3)
    st, dt = legit()
    expect("finding 3: with 120 more from two addresses, a request still gets in", st == 200 and dt < 2, (st, dt))
    for s in idle + more:
        s.close()


SAVE_CONFIG_JS = """
window.__ev = []; window.ct.event = (m) => window.__ev.push(m);
webkit.messageHandlers.ct.postMessage({action: 'saveConfig', config: %s});
for (let i = 0; i < 20 && !window.__ev.length; i++) await new Promise((r) => setTimeout(r, 100));
return JSON.stringify(window.__ev);
"""


@check
def c3_config(app):
    """C3: config.json replaces the personal paths; window-only saveConfig."""
    default = {"projectRoots": [], "vault": None, "features": {"wrapup": False, "mail": False}}
    st = app.state()
    expect("C3: with no config.json the state has the defaults", st.get("config") == default, st.get("config"))
    # a task with no folder starts in the home folder
    app.clear_commands()
    app.msg({"action": "start", "task": {"id": "t2", "title": "T", "cwd": "", "prompt": "p"}})
    got = wait_for(app.commands)
    expect("C3: with no project roots a task starts in the home folder",
           got and got[0].get("cwd") == os.path.expanduser("~"), got)
    # the phone cannot change it
    st = app.msg({"action": "saveConfig", "config": {"features": {"wrapup": True}}})
    expect("C3: saveConfig from the phone is refused", st == 400 and not os.path.exists(app.path("config.json")), st)
    # the window can
    roots = app.path("roots/main")
    os.makedirs(roots)
    cfg = {"projectRoots": [roots, "~/x"], "vault": "~/V", "features": {"wrapup": False, "mail": False}}
    out = app.js(SAVE_CONFIG_JS % json.dumps(cfg))
    saved = json.load(open(app.path("config.json"))) if os.path.exists(app.path("config.json")) else None
    expect("C3: saveConfig from the window writes config.json", js_list(out) == [{"type": "config", "ok": True}]
           and saved == cfg, (out, saved))
    st = wait_for(lambda: app.state().get("config") == cfg)
    expect("C3: the state carries the new config", st, app.state().get("config"))
    app.clear_commands()
    app.msg({"action": "start", "task": {"id": "t3", "title": "T", "cwd": "", "prompt": "p"}})
    got = wait_for(app.commands)
    expect("C3: a task with no folder starts in the first project root", got and got[0].get("cwd") == roots, got)
    for bad in [{"projectRoots": "x"}, {"projectRoots": [""]}, {"features": {"mail": 1}}, {"vault": 5}, []]:
        out = app.js(SAVE_CONFIG_JS % json.dumps(bad))
        ev = js_list(out) or [{}]
        ok = ev[0].get("type") == "config" and ev[0].get("ok") is False and ev[0].get("error") \
            and json.load(open(app.path("config.json"))) == cfg
        expect(f"C3: saveConfig refuses {json.dumps(bad)}", ok, out)
    # leaving a key out keeps it; null removes the vault
    out = app.js(SAVE_CONFIG_JS % json.dumps({"vault": None}))
    saved = json.load(open(app.path("config.json")))
    expect("C3: saveConfig merges: a key left out stays, null removes",
           saved.get("projectRoots") == cfg["projectRoots"] and "vault" not in saved, saved)
    app.js(SAVE_CONFIG_JS % json.dumps({"theme": {"x": 1}, "features": {"later": True}}))
    saved = json.load(open(app.path("config.json")))
    expect("C3: keys the app does not know are kept as the page sent them",
           saved.get("theme") == {"x": 1} and saved["features"].get("later") is True, saved)
    st = app.state()
    expect("state: dataDir is the data folder", os.path.realpath(st.get("dataDir", "")) == os.path.realpath(app.home), st.get("dataDir"))


@check
def window_scale(app):
    """The page keeps one scale: 600 px of layout at the start, whatever the screen, and
    after a bigger interface size the window widens instead of the layout shrinking."""
    w0 = app.js("return window.innerWidth")
    expect("window: the page starts 600 px wide at the standard size", w0 == "OK 600", w0)
    st = json.load(open(app.path("settings.json")))
    st["scale"] = 0.9
    app.js("webkit.messageHandlers.ct.postMessage({action: 'saveSettings', data: %s}); return 1" % json.dumps(st))
    w1 = wait_for(lambda: app.js("return window.innerWidth") == "OK 600" and app.js("return Math.round(devicePixelRatio * 100)"), timeout=4)
    dpr = app.js("return Math.round(devicePixelRatio * 100)")
    w2 = app.js("return window.innerWidth")
    expect("window: a larger size scales the page and widens the window, the layout stays 600 px",
           w2 == "OK 600" and dpr not in ("OK 140", "OK 70"), (w0, w2, dpr))
    st["scale"] = 0.7
    app.js("webkit.messageHandlers.ct.postMessage({action: 'saveSettings', data: %s}); return 1" % json.dumps(st))
    time.sleep(0.5)


ARCHIVE_JS = """
window.__arch = []; window.ct.archive = (d) => window.__arch.push(d);
webkit.messageHandlers.ct.postMessage(%s);
for (let i = 0; i < 20 && !window.__arch.length; i++) await new Promise((r) => setTimeout(r, 100));
return JSON.stringify(window.__arch);
"""


@check
def archive(app):
    """The archive: a finished chat is kept with a copy of its transcript, leaves the board,
    comes back by itself when written to again, resumes with its transcript put back, and is
    deleted with its copy; the phone may do the same."""
    tr = app.path("transcripts/ar1.jsonl")
    os.makedirs(os.path.dirname(tr), exist_ok=True)
    with open(tr, "w") as f:
        f.write('{"type":"user","message":{"content":"hi"}}\n')
    now = time.time()
    app.write("sessions/ar1.json", session("ar1", status="ended", status_at=now - 50, ended=now - 50, prompt="Write the report\nwith charts",
                                           last_message="Report written", reply="The **report** is in report.md",
                                           transcript=tr, cwd="/tmp", created=now - 900, reason=None))
    out = app.js(ARCHIVE_JS % json.dumps({"action": "archive", "sid": "ar1", "list": True,
                                          "card": {"title": "Report", "project": "Docs", "cwd": "/tmp", "tokens": 1200}}))
    got = js_list(out) or []
    items = (got[0] if got else {}).get("items") or []
    e = items[0] if items else {}
    expect("archive: the window's archive keeps the chat with what the page and the session file know",
           len(items) == 1 and e.get("sid") == "ar1" and e.get("title") == "Report" and e.get("project") == "Docs"
           and e.get("prompt", "").startswith("Write the report") and e.get("last") == "The **report** is in report.md"
           and e.get("transcript") == tr and e.get("resumable") is True and e.get("alive") is False and e.get("tokens") == 1200, out)
    copy = app.path("archive/ar1.jsonl")
    expect("archive: a copy of the transcript is kept", wait_for(lambda: os.path.exists(copy)), os.listdir(app.home))
    st = wait_for(lambda: "ar1" in (app.state().get("archived") or {}))
    expect("archive: the board names the archived chat", st, app.state().get("archived"))
    # bad ids are refused
    app.js("webkit.messageHandlers.ct.postMessage({action: 'archive', sid: '../x', card: {title: 'x'}}); return 1")
    saved = json.load(open(app.path("archive.json")))
    expect("archive: an id that is not a plain name is refused", [x["sid"] for x in saved["items"]] == ["ar1"], saved)
    # the work log reads the copy once Claude Code deleted the transcript and the hook the session file
    os.remove(tr)
    os.remove(app.path("sessions/ar1.json"))
    out = app.js("""
window.__tl = []; window.ct.timeline = (d) => window.__tl.push(d);
webkit.messageHandlers.ct.postMessage({action: 'timeline', sid: 'ar1', req: 'r1', via: 'mac'});
for (let i = 0; i < 30 && !window.__tl.length; i++) await new Promise((r) => setTimeout(r, 100));
return JSON.stringify(window.__tl);""")
    tl = (js_list(out) or [{}])[0]
    expect("archive: the work log reads an archived chat from the copy", not tl.get("error") and len(tl.get("events") or []) >= 1, out)
    # resume: the transcript goes back in its place, dated now, and claude --resume starts in its folder
    app.clear_commands()
    mark = app.event_mark()
    st = app.msg({"action": "archiveResume", "sid": "ar1", "list": True})
    cmds = wait_for(app.commands)
    c = cmds[0] if cmds else {}
    expect("archive: Resume from the phone starts claude --resume in the chat's folder",
           st == 200 and c.get("action") == "start" and c.get("resume") == "ar1" and c.get("cwd") == "/tmp", c)
    expect("archive: the transcript is put back before it resumes, dated now",
           os.path.exists(tr) and time.time() - os.path.getmtime(tr) < 30, tr)
    evs = wait_for(lambda: [x for x in app.events_since(mark)["events"] if x["fn"] == "archive"])
    expect("archive: the phone gets the list back, without the resumed chat",
           evs and evs[-1]["data"].get("items") == [], evs)
    # back by itself: archived, then written to again
    app.write("sessions/ar2.json", session("ar2", status="done", status_at=now - 100, prompt="Second", transcript=tr, reason=None))
    app.msg({"action": "archive", "sid": "ar2", "card": {"title": "Second"}})
    wait_for(lambda: "ar2" in (app.state().get("archived") or {}))
    app.write("sessions/ar2.json", session("ar2", status="working", status_at=time.time() + 5, prompt="Second", transcript=tr, reason=None))
    back = wait_for(lambda: "ar2" not in (app.state().get("archived") or {}), timeout=5)
    saved = json.load(open(app.path("archive.json")))
    expect("archive: a chat written to again leaves the archive by itself", back and saved["items"] == [], saved)
    # unarchive and delete
    app.write("sessions/ar2.json", session("ar2", status="done", status_at=time.time() + 6, prompt="Second", transcript=tr, reason=None))
    app.msg({"action": "archive", "sid": "ar2", "card": {"title": "Second"}})
    wait_for(lambda: os.path.exists(app.path("archive/ar2.jsonl")))
    app.msg({"action": "unarchive", "sid": "ar2"})
    gone = wait_for(lambda: "ar2" not in (app.state().get("archived") or {}))
    expect("archive: To the board takes it out and keeps the copy",
           gone and os.path.exists(app.path("archive/ar2.jsonl")), app.state().get("archived"))
    app.msg({"action": "archive", "sid": "ar2", "card": {"title": "Second"}})
    wait_for(lambda: "ar2" in (app.state().get("archived") or {}))
    app.msg({"action": "archiveDelete", "sid": "ar2"})
    gone = wait_for(lambda: not os.path.exists(app.path("archive/ar2.jsonl")))
    saved = json.load(open(app.path("archive.json")))
    expect("archive: Delete removes the entry and its copy", gone and saved["items"] == [], saved)
    os.remove(app.path("sessions/ar2.json"))


@check
def c3_features(app):
    """C3: wrapup off: no corner button and no runner; mail off: never polled."""
    e = app.event_mark()
    app.msg({"action": "mailStatus"})
    time.sleep(1.5)
    mail = [x for x in app.events_since(e)["events"] if x["fn"] == "mail"]
    expect("C3: with mail off the mail status is never polled", not mail, mail)
    app.write("test/corner.cmd", "badge 2\n")
    time.sleep(1.5)
    expect("C3: with wrapup off there is no corner button",
           os.path.exists(app.path("test/corner.cmd")) and not os.path.exists(app.path("test/corner.out")))
    app.msg({"action": "wrapup"})
    app.js("webkit.messageHandlers.ct.postMessage({action: 'wrapup'}); return 1")
    time.sleep(1)
    expect("C3: with wrapup off the wrapup does not run", not os.path.exists(app.path("test/corner.out")))
    app.js(SAVE_CONFIG_JS % json.dumps({"features": {"wrapup": True, "mail": False}}))
    out = wait_for(lambda: os.path.exists(app.path("test/corner.out")), timeout=4)
    state = json.load(open(app.path("test/corner.out"))) if out else {}
    expect("C3: turning wrapup on starts the corner button (hidden until Settings shows it)",
           state.get("badge") == 2 and state.get("visible") is False, state)
    app.js(SAVE_CONFIG_JS % json.dumps({"features": {"wrapup": False}}))
    time.sleep(1.2)
    os.remove(app.path("test/corner.out"))
    app.write("test/corner.cmd", "badge 1\n")
    time.sleep(1.5)
    expect("C3: turning wrapup off removes it again", not os.path.exists(app.path("test/corner.out")))
    os.remove(app.path("config.json"))
    os.remove(app.path("test/corner.cmd"))


FAKE_SETUP = """import json, os, sys
base = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
with open(os.path.join(base, "setup-calls.log"), "a") as f:
    f.write(" ".join(sys.argv[1:]) + " HOME=" + os.environ.get("HOME", "") + "\\n")
mark = os.path.join(base, "installed")
if sys.argv[1] == "install":
    open(mark, "w").close()
elif sys.argv[1] == "uninstall" and os.path.exists(mark):
    os.remove(mark)
ok = os.path.exists(mark)
sys.stderr.write("a warning on stderr\\n")
print(json.dumps({"ok": ok, "items": [{"id": "hooks", "ok": ok, "detail": ""}, {"id": "statusline", "ok": True, "detail": ""}]}))
"""

SETUP_JS = """
window.__ev = []; window.ct.event = (m) => window.__ev.push(m);
webkit.messageHandlers.ct.postMessage({action: 'setup', op: %s});
for (let i = 0; i < 50 && !window.__ev.length; i++) await new Promise((r) => setTimeout(r, 100));
return JSON.stringify(window.__ev);
"""


@check
def c4_setup(app):
    """C4: ct-setup status at launch, setup {op} from the window only."""
    calls = lambda: open(app.path("setup-calls.log")).read().splitlines() if os.path.exists(app.path("setup-calls.log")) else []
    st = app.state().get("setup") or {}
    expect("C4: the state carries ct-setup status with needed: true", st.get("needed") is True
           and [i["id"] for i in st.get("items", [])] == ["hooks", "statusline"], st)
    expect("C4: ct-setup runs with the test folder's home as HOME",
           calls() and calls()[0].startswith("status --json HOME=") and calls()[0].endswith("/home"), calls())
    n = len(calls())
    st = app.msg({"action": "setup", "op": "install"})
    time.sleep(1)
    expect("C4: setup from the phone is refused", st == 400 and len(calls()) == n, (st, calls()))
    out = app.js(SETUP_JS % json.dumps("install"))
    ev = json.loads(out[3:]) if out.startswith("OK [") else []
    expect("C4: setup install from the window runs install --json and answers with the result",
           ev[:1] and ev[0].get("type") == "setup" and ev[0]["result"].get("ok") is True
           and any(c.startswith("install --json ") for c in calls()), (out, calls()))
    st = wait_for(lambda: (app.state().get("setup") or {}).get("needed") is False)
    expect("C4: after install the status is read again and needed is false", st, app.state().get("setup"))
    # No in-page wait here: WebKit throttles timers in a covered window, so a
    # loop that waits for an event that must never come can outlast the timeout.
    app.js("window.__ev = []; window.ct.event = (m) => window.__ev.push(m);"
           " webkit.messageHandlers.ct.postMessage({action: 'setup', op: 'format-disk'}); return 'sent';")
    time.sleep(2)
    out = app.js("return JSON.stringify(window.__ev);")
    expect("C4: an unknown op runs nothing", out == "OK []" and not any(c.startswith("format") for c in calls()), out)
    out = app.js(SETUP_JS % json.dumps("uninstall"))
    st = wait_for(lambda: (app.state().get("setup") or {}).get("needed") is True)
    expect("C4: uninstall from the window", '"type":"setup"' in out and st, out)


FAKE_TMUX = """#!/usr/bin/python3 -I
import json, os, sys, time
base = os.path.dirname(os.path.abspath(__file__))
with open(os.path.join(base, "tmux.log"), "a") as f:
    f.write(json.dumps({"t": time.time(), "argv": sys.argv[1:]}) + "\\n")
if "list-clients" in sys.argv:
    print(os.getppid())
"""


@check
def c5_tmux(app):
    """C5: a tmux session is typed into with tmux send-keys, not the bridge."""
    sock = app.path("tmux-sock")
    app.write("tmux-sock", "")
    app.write("sessions/tm.json", session("tm", host="tmux", tmux_pane="%7", tmux_socket=sock, shell_pid=777))
    app.write("sessions/tmbad.json", session("tmbad", host="tmux", tmux_pane="%7; rm -rf x", tmux_socket=sock))
    log = app.path("tmux.log")
    calls = lambda: [json.loads(l) for l in open(log)] if os.path.exists(log) else []
    app.clear_commands()
    app.msg({"action": "send", "sid": "tm", "keys": ["1", 300, "\x1b[C", "- hi", "\r", "\x1b"], "at": 1000.5})
    got = wait_for(lambda: len(calls()) >= 5, timeout=5)
    c = calls()
    want = [["-S", sock, "send-keys", "-t", "%7", "-l", "--", "1"], ["-S", sock, "send-keys", "-t", "%7", "Right"],
            ["-S", sock, "send-keys", "-t", "%7", "-l", "--", "- hi"], ["-S", sock, "send-keys", "-t", "%7", "Enter"],
            ["-S", sock, "send-keys", "-t", "%7", "Escape"]]
    expect("C5: keys go to the pane with tmux send-keys", [x["argv"] for x in c] == want and not app.commands(), c)
    expect("C5: a number in the keys is a pause", len(c) >= 2 and c[1]["t"] - c[0]["t"] >= 0.28,
           [x["t"] for x in c])
    os.remove(log)
    app.msg({"action": "kill", "sid": "tm"})
    wait_for(lambda: len(calls()) >= 3, timeout=5)
    expect("C5: kill types Escape, /exit and Enter", [x["argv"][5:] for x in calls()] ==
           [["Escape"], ["-l", "--", "/exit"], ["Enter"]], calls())
    os.remove(log)
    app.msg({"action": "send", "sid": "tm", "keys": ["1"], "at": 3.0})
    app.msg({"action": "send", "sid": "tmbad", "keys": ["1"]})
    time.sleep(1.2)
    expect("C5: a stale answer or a strange pane types nothing", not calls() and not app.commands(), calls())
    app.js("webkit.messageHandlers.ct.postMessage({action: 'focus', sid: 'tm'}); return 1")
    wait_for(lambda: len(calls()) >= 4, timeout=5)
    expect("C5: focus selects the pane and finds its client",
           [x["argv"][2] for x in calls()] == ["switch-client", "select-window", "select-pane", "list-clients"], calls())
    os.remove(app.path("sessions/tm.json"))
    os.remove(app.path("sessions/tmbad.json"))


@check
def c5_editors(app):
    """C5: Cursor and Windsurf terminals are found through any bridge window entry."""
    app.write("vscode/windows/w2.json", {"windowId": "w2", "hostPid": os.getpid(), "focusedAt": 0, "app": "Cursor",
                                         "folders": ["/tmp/cur"], "terminals": [{"pid": 5151, "name": "zsh"}]})
    app.write("vscode/windows/w3.json", {"windowId": "w3", "hostPid": os.getpid(), "focusedAt": 0,
                                         "folders": ["/tmp/wind"], "terminals": [{"pid": 6161, "name": "zsh"}]})
    app.write("sessions/cu.json", session("cu", host="cursor", shell_pid=5151))
    app.write("sessions/ws.json", session("ws", host="windsurf", shell_pid=6161))
    app.clear_commands()
    n = len(app.actions())
    app.js("webkit.messageHandlers.ct.postMessage({action: 'focus', sid: 'cu'});"
           "webkit.messageHandlers.ct.postMessage({action: 'focus', sid: 'ws'}); return 1")
    acts = wait_for(lambda: [a for a in app.actions()[n:] if a["what"] == "activate"] if len(app.actions()) >= n + 2 else None)
    acts = acts or []
    cursor_id, windsurf_id = "com.todesktop.230313mzl4w4u92", "com.exafunction.windsurf"
    expect("C5: focusing a Cursor session opens Cursor on its folder",
           acts[:1] and acts[0]["app"] == cursor_id and acts[0]["folder"] == "/tmp/cur", acts)
    expect("C5: focusing a Windsurf session opens Windsurf", len(acts) > 1 and acts[1]["app"] == windsurf_id, acts)
    installed = lambda i: subprocess.run(["mdfind", f"kMDItemCFBundleIdentifier == '{i}'"],
                                         capture_output=True, text=True).stdout.strip() != ""
    expect("C5: whether the editor is installed is known (mdfind agrees)",
           len(acts) > 1 and acts[0]["installed"] == installed(cursor_id) and acts[1]["installed"] == installed(windsurf_id), acts)
    cmds = wait_for(lambda: len(app.commands()) >= 2 and app.commands())
    expect("C5: the bridge is asked to show those terminals by shell pid",
           sorted(c.get("shellPid") for c in cmds or []) == [5151, 6161], cmds)
    app.clear_commands()
    n = len(app.actions())
    app.msg({"action": "start", "task": {"id": "t5", "title": "T", "cwd": "/tmp/cur/sub", "prompt": "p"}})
    cmds = wait_for(app.commands)
    acts = [a for a in app.actions()[n:] if a["what"] == "activate"]
    expect("C5: a task in a Cursor folder starts in that Cursor window",
           cmds and cmds[0].get("target") == "w2" and acts and acts[0]["app"] == cursor_id, (cmds, acts))
    for f in ["vscode/windows/w2.json", "vscode/windows/w3.json", "sessions/cu.json", "sessions/ws.json"]:
        os.remove(app.path(f))


# checks that need an app of their own: name -> (setup, check)
SOLO = {}


def solo(fn):
    SOLO[fn.__name__] = fn
    return fn


REMOTE_INFO_JS = """
window.ct.remote = (i) => { window.__ri = i; };
window.__ri = null;
webkit.messageHandlers.ct.postMessage({action: 'remoteInfo'});
for (let i = 0; i < 20 && !window.__ri; i++) await new Promise((r) => setTimeout(r, 100));
return JSON.stringify(window.__ri);
"""


@solo
def bug21_port_taken(exe):
    """With the port taken, the switch showed on and a QR code that could not work."""
    holder = socket.socket()
    holder.bind(("0.0.0.0", 0))
    holder.listen(1)
    port = holder.getsockname()[1]
    app = App(exe, "busy", port=port).start(wait_server=False)
    try:
        time.sleep(1)
        out = app.js(REMOTE_INFO_JS)
        info = json.loads(out[3:]) if out.startswith("OK {") else {}
        expect("bug 21: with the port taken the phone server reports itself off",
               info.get("enabled") is False and info.get("error") == "busy", out[:200])
    finally:
        app.stop()
        holder.close()


@solo
def auto_archive(exe):
    """Closed chats go to the archive by themselves when they leave the board, unless hidden
    or empty; with closed sessions shown, only after a day."""
    now = time.time()
    closed = lambda sid, mins, **kw: session(sid, status="ended", status_at=now - mins * 60, ended=now - mins * 60,
                                              updated=now - mins * 60, reason=None, **kw)
    files = {
        "sessions/aa-old.json": closed("aa-old", 20, prompt="Old chat", cwd="/tmp", launch_project="Docs"),
        "sessions/aa-new.json": closed("aa-new", 5, prompt="Just closed"),
        "sessions/aa-empty.json": closed("aa-empty", 30),
        "sessions/aa-hid.json": closed("aa-hid", 30, prompt="Hidden"),
        "sessions/aa-mid.json": closed("aa-mid", 120, prompt="Two hours ago", launch_project=None, text_project=None,
                                       cwd_project="Shop"),
        "tasks.json": {"tasks": [], "sessions": {"aa-hid": {"hidden": True}}},
    }
    app = App(exe, "autoarch", settings={"lang": "en", "remote": True, "autoArchive": True, "showClosed": True}, files=files).start()
    try:
        time.sleep(3)
        ids = lambda: [e["sid"] for e in (readJSON_safe(app.path("archive.json")) or {}).get("items", [])]
        expect("auto-archive: with closed sessions shown, nothing younger than a day goes", ids() == [], ids())
        st = {"lang": "en", "remote": True, "autoArchive": True, "showClosed": False}
        app.js("webkit.messageHandlers.ct.postMessage({action: 'saveSettings', data: %s}); return 1" % json.dumps(st))
        got = wait_for(lambda: sorted(ids()) == ["aa-mid", "aa-old"], timeout=6)
        items = (readJSON_safe(app.path("archive.json")) or {}).get("items", [])
        old = next((e for e in items if e["sid"] == "aa-old"), {})
        mid = next((e for e in items if e["sid"] == "aa-mid"), {})
        expect("auto-archive: chats closed over 15 minutes go; a fresh, an empty and a hidden one stay",
               got and old.get("auto") is True and old.get("title") == "Old chat" and old.get("project") == "Docs", items)
        expect("auto-archive: a null in the session file does not hide the project after it", mid.get("project") == "Shop", mid)
        st = app.state()
        expect("auto-archive: the board names them at once", sorted(st.get("archived") or {}) == ["aa-mid", "aa-old"], st.get("archived"))
    finally:
        app.stop()


def readJSON_safe(path):
    try:
        return json.load(open(path))
    except (OSError, ValueError):
        return None


def window_pos(app):
    out = subprocess.run(["osascript", "-e", 'tell application "System Events" to tell (first process whose unix id is %d) '
                          'to get {position, size} of window 1' % app.proc.pid], capture_output=True, text=True).stdout
    return [int(x) for x in re.findall(r"-?\d+", out)]


@solo
def window_place(exe):
    """The window opens where it was last moved, always 600 px of layout wide and the full
    height of the screen; against the right edge the first time."""
    app = App(exe, "place0").start()
    try:
        time.sleep(1)
        first = window_pos(app)
        app.js("return 1")
    finally:
        app.stop()
    if len(first) < 4:
        expect("window: its place can be read (System Events)", False, first)
        return
    screen_w = first[0] + first[2]
    expect("window: the first start is at the right edge, 420 pt wide", first[2] == 420, first)
    app = App(exe, "place1", files={"window.json": {"left": 200, "right": 700, "cy": 400, "edge": "none"}}).start()
    try:
        time.sleep(1)
        pos = window_pos(app)
        expect("window: it opens where it was left, at its fixed width and full height",
               pos[:1] == [200] and pos[2] == 420 and pos[3] == first[3], (pos, first))
        subprocess.run(["osascript", "-e", 'tell application "System Events" to tell (first process whose unix id is %d) '
                        'to set position of window 1 to {320, %d}' % (app.proc.pid, first[1])], capture_output=True)
        saved = wait_for(lambda: (readJSON_safe(app.path("window.json")) or {}).get("left") == 320, timeout=4)
        expect("window: a move is remembered", saved, readJSON_safe(app.path("window.json")))
    finally:
        app.stop()
    app = App(exe, "place2", files={"window.json": {"left": 900, "right": 1300, "cy": 400, "edge": "right"}}).start()
    try:
        time.sleep(1)
        pos = window_pos(app)
        expect("window: left against the right edge, it opens against it", pos and pos[0] + pos[2] == screen_w, (pos, screen_w))
    finally:
        app.stop()


@solo
def bug27_dash_prompt(exe):
    """A prompt that starts with "-" was read by claude as an option."""
    app = App(exe, "dash").start()      # no bridge window: the task goes to Terminal
    try:
        app.msg({"action": "start", "task": {"id": "t9", "title": "T", "cwd": "/tmp", "prompt": "- fix X\tnow"}})
        # with no editor running the app first waits 20 s for one to start
        rec = wait_for(lambda: [a for a in app.actions() if a.get("what") == "terminal"], timeout=26, step=0.3)
        line = rec[0]["line"] if rec else ""
        expect("bug 27: Terminal gets claude -- $'<prompt>'", line.endswith("claude -- $'- fix X\\tnow'"), rec or app.actions())
        script = ["on run argv", 'tell application "Terminal"', "activate", "do script (item 1 of argv)", "end tell", "end run"]
        args = rec[0].get("osascript") if rec else None
        expect("finding 10: Terminal starts through osascript, the line its argument",
               args == [w for x in script for w in ("-e", x)] + [line], args)
        # osascript hands an argument over unchanged (a script that only returns it)
        hard = line + " it's \"q\" \\ $(x) ünï 🙂"
        out = subprocess.run(["/usr/bin/osascript", "-e", "on run argv", "-e", "return item 1 of argv", "-e", "end run", hard],
                             capture_output=True, text=True, timeout=20).stdout
        expect("finding 10: osascript passes the line on as it is", out[:-1] == hard, (out, hard))
    finally:
        app.stop()


@solo
def slow_reader(exe):
    """Finding 10: one 10 s deadline for a whole answer cut a big history off on a slow link."""
    app = App(exe, "slow")
    line = json.dumps({"type": "turn", "t": 1, "sid": "x", "text": "x" * 230})
    app.write("history.jsonl", (line + "\n") * 20000)          # about 5 MB
    app.start()
    try:
        e = app.event_mark()
        app.msg({"action": "history"})
        time.sleep(1.5)
        s = socket.socket()
        s.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 8192)
        s.connect(("127.0.0.1", app.port))
        s.sendall(f"GET /api/poll?v=0&e={e} HTTP/1.1\r\nX-CT-Key: {KEY}\r\n\r\n".encode())
        s.settimeout(15)
        got, t0 = b"", time.time()
        try:
            while True:
                chunk = s.recv(16384)
                if not chunk:
                    break
                got += chunk
                time.sleep(0.05)                            # about 300 KB a second
        except OSError as err:
            got += b"<" + type(err).__name__.encode() + b">"
        took = time.time() - t0
        s.close()
        body = got.split(b"\r\n\r\n", 1)[1] if b"\r\n\r\n" in got else b""
        try:
            hist = [x["data"] for x in json.loads(body)["events"] if x["fn"] == "history"]
        except ValueError:
            hist = []
        expect("finding 10: a 5 MB answer read slowly for more than 10 s arrives whole",
               took > 10 and hist and len(hist[0]) == 20000, f"{len(got)} bytes in {took:.1f} s")
    finally:
        app.stop()


LINES_SWIFT = """import Foundation
let input = FileHandle.standardInput.readDataToEndOfFile()
let cases = try! JSONSerialization.jsonObject(with: input) as! [[String]]
let lines = cases.map { claudeLine(cwd: $0[0], prompt: $0[1], taskId: $0[2], resume: "") }
print(String(data: try! JSONSerialization.data(withJSONObject: lines), encoding: .utf8)!)
"""

CLAUDE_STUB = """#!/usr/bin/python3 -I
import json, os, sys
with open(os.environ["CT_OUT"], "a", encoding="utf-8") as f:
    f.write(json.dumps({"argv": sys.argv[1:], "task": os.environ.get("CLAUDE_TASK_ID"), "cwd": os.getcwd()}) + "\\n")
"""


def type_into_shell(argv, line, env, timeout=10):
    """Starts an interactive shell on a terminal (a pty), types the line and Return the way
    Terminal's "do script" does, then exit; returns what the terminal showed."""
    pid, fd = pty.fork()
    if pid == 0:
        try:
            os.execve(argv[0], argv, env)
        finally:
            os._exit(127)
    shown = b""
    def drain(seconds):
        nonlocal shown
        end = time.time() + seconds
        while time.time() < end:
            import select
            r, _, _ = select.select([fd], [], [], 0.1)
            if r:
                try:
                    chunk = os.read(fd, 65536)
                except OSError:
                    return False
                if not chunk:
                    return False
                shown += chunk
        return True
    def send(b):
        try:
            os.write(fd, b)
            return True
        except OSError:          # the shell is gone already
            return False
    drain(1.0)
    if send(line.encode() + b"\r"):
        drain(2.0)
        send(b"exit\r")
        end = time.time() + timeout
        while time.time() < end and drain(0.3):
            pass
    try:
        os.kill(pid, signal.SIGKILL)
    except OSError:
        pass
    os.waitpid(pid, 0)
    os.close(fd)
    return shown


@solo
def start_line_shells(exe):
    """Finding 8: the Terminal start line, typed into a real zsh and /bin/bash 3.2 on a terminal."""
    work = os.path.join(WORK, "shells")
    os.makedirs(os.path.join(work, "bin"), exist_ok=True)
    os.makedirs(os.path.join(work, "home"), exist_ok=True)
    os.makedirs(os.path.join(work, "src"), exist_ok=True)
    with open(os.path.join(work, "src", "main.swift"), "w") as f:     # top-level code lives in main.swift
        f.write(LINES_SWIFT)
    prog = os.path.join(work, "lines")
    r = subprocess.run(["swiftc", "-Onone", "-o", prog, os.path.join(ROOT, "app", "core.swift"), os.path.join(work, "src", "main.swift")],
                       capture_output=True, text=True)
    if r.returncode != 0:
        expect("finding 8: the line maker compiles", False, r.stderr[-1500:])
        return
    stub = os.path.join(work, "bin", "claude")
    with open(stub, "w") as f:
        f.write(CLAUDE_STUB)
    os.chmod(stub, 0o755)
    plain = os.path.join(work, "plain")
    folder = os.path.join(work, "dir it's !x\tq $(y)")
    for d in (plain, folder):
        os.makedirs(d, exist_ok=True)
    prompts = ["a\tb", "\t\tleading tabs", "two\nlines", "cr\rhere", "it's \"q\" $(touch PWN) `touch PWN2` \\ end",
               "bang !! !$ !-1 ^x^y", "- dash first", "doctor", "keys \x03\x04\x15\x17\x16\x12\x1b[A\x7f end",
               "ünï 🙂 \u0085 \u2028 end", "trailing backslash \\", "semi; && || | > out <in"]
    cases = [[plain, p, f"t-{i}"] for i, p in enumerate(prompts)] + [[folder, "in an odd folder", "t'odd\t!"]]
    out = subprocess.run([prog], input=json.dumps(cases), capture_output=True, text=True).stdout
    lines = json.loads(out)
    shells = [("zsh", ["/bin/zsh", "-f", "-i"]), ("bash 3.2", ["/bin/bash", "--norc", "--noprofile", "-i"])]
    for name, argv in shells:
        results = os.path.join(work, f"out-{name.split()[0]}.jsonl")
        env = {"HOME": os.path.join(work, "home"), "PATH": os.path.join(work, "bin") + ":/usr/bin:/bin",
               "TERM": "xterm-256color", "LANG": "en_US.UTF-8", "LC_ALL": "en_US.UTF-8", "CT_OUT": results,
               "HISTFILE": os.path.join(work, "home", "hist")}
        for (cwd, p, tid), line in zip(cases, lines):
            if os.path.exists(results):
                os.remove(results)
            shown = type_into_shell(argv, line, env)
            got = [json.loads(l) for l in open(results, encoding="utf-8")] if os.path.exists(results) else []
            want = {"argv": ["--", p if any(c.isspace() for c in p) else p + " "], "task": tid,
                    "cwd": os.path.realpath(cwd)}
            ok = len(got) == 1 and got[0]["argv"] == want["argv"] and got[0]["task"] == tid \
                and os.path.realpath(got[0]["cwd"]) == want["cwd"]
            where = " in a folder named with a tab, ' and !" if cwd == folder else ""
            expect(f"finding 8: {name} runs claude with {p[:24]!r} whole{where}", ok, (got, shown[-300:]))
    expect("finding 8: nothing in a prompt ran as a command",
           not any(os.path.exists(os.path.join(d, n)) for d in (plain, folder, work) for n in ("PWN", "PWN2", "out")))


@solo
def unit(exe):
    """app/core.swift on its own: tests/app_unit/main.swift."""
    run_harness("unit", ["app/core.swift", "tests/app_unit/main.swift"])


FAKE_MAIL = """import sys, time
cmd = sys.argv[1]
if cmd == "accounts":
    time.sleep(0.05)
    print("a@example.com: connected, 12 messages")
    print("b@example.com: PROBLEM: token expired")
elif cmd == "connect":
    time.sleep(0.3)
    print("Connected c@example.com")
"""


@solo
def bug22_mail_race(exe):
    """Overlapping mail status calls wrote shared variables from several threads.

    Needs a ThreadSanitizer build: CT_APP_TSAN_BIN, or the check builds one."""
    tsan = os.environ.get("CT_APP_TSAN_BIN") or build_app(os.path.join(WORK, "build-tsan"), ["-sanitize=thread"])
    app = App(tsan, "mail", env={"TSAN_OPTIONS": "halt_on_error=0 report_signal_unsafe=0"})
    app.write("config.json", {"features": {"mail": True}, "mailServer": app.path("mail_server.py")})
    app.write("mail_server.py", FAKE_MAIL)
    app.write("home/.config/claude-mail/accounts.json", ["a@example.com", "b@example.com"])
    app.start()
    try:
        e = app.event_mark()
        app.js("""for (let i = 0; i < 30; i++) {
            webkit.messageHandlers.ct.postMessage({action: i % 10 == 5 ? 'mailConnect' : 'mailStatus'});
            await new Promise((r) => setTimeout(r, 15)); } return 1""")
        for _ in range(10):
            app.msg({"action": "mailStatus"})
        time.sleep(4)
        mails = [x["data"] for x in app.events_since(e)["events"] if x["fn"] == "mail"]
        last = mails[-1] if mails else {}
        log = open(app.path("app.log"), "rb").read().decode("utf-8", "replace")
        races = [b for b in log.split("WARNING: ThreadSanitizer: data race")[1:] if "mail" in b.split("SUMMARY")[0]]
        expect("bug 22: no data race in the mail status", not races, races[0][:1500] if races else "")
        expect("bug 22: the mail status still reports the accounts and the connect",
               [a.get("ok") for a in last.get("accounts", [])] == [True, False]
               and last.get("note", "").endswith("c@example.com") and last.get("busy") is False, mails[-3:])
    finally:
        app.stop()


LATE_DONE = """import os, sys, time
print("FOUND 0", flush=True)
if os.fork() == 0:          # the last line comes after the script itself has exited
    time.sleep(0.6)
    print("DONE 0 0", flush=True)
    os._exit(0)
sys.exit(0)
"""


@solo
def corner_late_done(exe):
    """The wrapup's exit could be handled before its last line: a run that worked showed as failed."""
    app = App(exe, "corner", config={"features": {"wrapup": True}})
    app.write("late_done.py", LATE_DONE)
    app.start()
    try:
        app.write("test/corner.cmd", "wrapup " + app.path("late_done.py") + "\n")
        time.sleep(4)
        app.write("test/corner.cmd", "badge 0\n")
        st = wait_for(lambda: os.path.exists(app.path("test/corner.out")) and not os.path.exists(app.path("test/corner.cmd"))
                      and json.load(open(app.path("test/corner.out"))))
        expect("corner: a run whose last line comes after its exit ends as done, not failed",
               st and st.get("phase") == "idle" and st.get("running") is False and "stopped" not in st.get("tip", ""), st)
    finally:
        app.stop()


def run_harness(name, sources, frameworks=()):
    """Compiles sources (paths from the repo root) into one program and folds its PASS/FAIL lines in."""
    out = os.path.join(WORK, name)
    cmd = ["swiftc", "-Onone", "-o", out] + [os.path.join(ROOT, f) for f in sources]
    for f in frameworks:
        cmd += ["-framework", f]
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        expect(f"{name}: compiles", False, r.stderr[-1500:])
        return
    p = subprocess.run([out], capture_output=True, text=True, timeout=60)
    lines = [l for l in p.stdout.splitlines() if l.startswith(("PASS ", "FAIL "))]
    for line in lines:
        expect(f"{name}: " + line[5:].split("  ")[0], line.startswith("PASS"), line[5:])
    if p.returncode != 0 or not lines:
        expect(f"{name}: runs to the end", False, (p.returncode, p.stderr[-800:]))


@solo
def bug14_voice_tap(exe):
    """The microphone tap stayed after the system stopped the engine; the next press crashed."""
    run_harness("voice", ["app/core.swift", "app/voice.swift", "tests/voice_tap/main.swift"], ["AVFAudio", "Speech"])


@solo
def ios_typecheck(exe):
    """app/voice.swift is compiled into the iPhone app too."""
    sdk = subprocess.run(["xcrun", "--sdk", "iphoneos", "--show-sdk-path"], capture_output=True, text=True).stdout.strip()
    srcs = [os.path.join(ROOT, "app", "voice.swift")] + sorted(
        os.path.join(ROOT, "ios", "Sources", f) for f in os.listdir(os.path.join(ROOT, "ios", "Sources")) if f.endswith(".swift"))
    r = subprocess.run(["swiftc", "-typecheck", "-sdk", sdk, "-target", "arm64-apple-ios17.0"] + srcs,
                       capture_output=True, text=True)
    expect("iOS: voice.swift typechecks with the iPhone app's sources", sdk and r.returncode == 0, r.stderr[-1500:])


# ---------- run ----------

def run(names):
    exe = os.environ.get("CT_APP_BIN") or build_app(os.path.join(WORK, "build"))
    wanted = [c for c in CHECKS if not names or c.__name__ in names]
    solos = [f for n, f in SOLO.items() if not names or n in names]
    app = None
    try:
        for c in wanted:
            if app is None or not app.alive():
                if app is not None:
                    app.stop()
                app = App(exe, f"main{len(RESULTS)}", files=main_files())
                app.write("fake-tmux", FAKE_TMUX)
                os.chmod(app.path("fake-tmux"), 0o755)
                app.env["CLAUDE_TASKS_TMUX"] = app.path("fake-tmux")
                app.start()
            try:
                c(app)
            except Exception as e:      # a crash of the app shows here as a failed check
                expect(c.__name__, False, f"{type(e).__name__}: {e}")
    finally:
        if app is not None:
            app.stop()
    for f in solos:
        try:
            f(exe)
        except Exception as e:
            expect(f.__name__, False, f"{type(e).__name__}: {e}")
    failed = [n for n, ok in RESULTS if not ok]
    print(f"\n{len(RESULTS) - len(failed)} passed, {len(failed)} failed")
    if not failed and not os.environ.get("CT_KEEP"):
        shutil.rmtree(WORK, ignore_errors=True)
    else:
        print("data kept in", WORK)
    return len(failed)


if __name__ == "__main__":
    sys.exit(run(sys.argv[1:]))
