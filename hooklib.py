"""Claude Tasks: records the live state of every Claude Code session.

hook.py is what Claude Code runs; it sets up the bytecode cache and calls
run() here. Keeping the code in a module lets Python reuse its compiled form
instead of compiling it on every event.

Claude Code runs the hook (see ~/.claude/settings.json, written by bin/ct-setup)
with the event JSON on stdin. It keeps one file per session in
<data dir>/sessions/ and appends finished turns and answered questions to
history.jsonl, which the productivity view reads.

It must never print anything (stdout from SessionStart and UserPromptSubmit
lands in Claude's context) and never fail loudly: every error is swallowed and
the exit code is always 0.
"""
import fcntl
import json
import os
import re
import sys
import time

# The data dir; CLAUDE_TASKS_HOME points the tests and test builds elsewhere.
BASE = os.environ.get("CLAUDE_TASKS_HOME") or os.path.expanduser("~/.claude-tasks")
SESS = os.path.join(BASE, "sessions")
STATUSLINE = os.path.join(BASE, "statusline")
SAMPLES = os.path.join(BASE, "samples")     # only with CLAUDE_TASKS_SAMPLES=1
HISTORY = os.path.join(BASE, "history.jsonl")
TASKS = os.path.join(BASE, "tasks.json")
HOME = os.path.realpath(os.path.expanduser("~"))


def load_config():
    """config.json in the data dir:
      {"projectRoots": ["~/Projects"], "vault": "~/Notes", ...}
    A missing file or key means the default: no project roots and no vault, so
    no project notes are read and no board note is written."""
    try:
        with open(os.path.join(BASE, "config.json"), encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


CONFIG = load_config()
VAULT = os.path.expanduser(CONFIG["vault"]) if isinstance(CONFIG.get("vault"), str) and CONFIG["vault"].strip() else None
ROOTS = [os.path.expanduser(r) for r in CONFIG.get("projectRoots") or [] if isinstance(r, str) and r.strip()]
VAULT_PROJECTS = os.path.join(VAULT, "01 Projects") if VAULT else None
BOARD_NOTE = os.path.join(VAULT, "04 Reference", "Claude Tasks board.md") if VAULT else None


# ---------- small helpers ----------

def read_json(path):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return None


# A lone surrogate (an emoji cut in half, sent as "\\ud83d") cannot be written
# as UTF-8; it becomes the replacement character.
SURROGATE = re.compile("[\ud800-\udfff]")


def write_text(path, text):
    """Write a file atomically: a reader never sees half of it."""
    tmp = "%s.%d.tmp" % (path, os.getpid())
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(SURROGATE.sub("\ufffd", text))
        os.replace(tmp, path)
    except BaseException:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise


def write_json(path, data):
    # no indent: the C encoder is several times faster than the indenting one
    write_text(path, json.dumps(data, ensure_ascii=False, separators=(",", ":")))


def short(text, n):
    text = re.sub(r"\s+", " ", str(text or "")).strip()
    return text if len(text) <= n else text[: n - 1].rstrip() + "…"


# Text the harness puts around the user's words, such as the note Claude's
# desktop app adds to a chat opened without a project folder ("The user
# started this session without choosing a project folder..."). It is not
# what the user asked, so it never becomes the prompt or a card's title.
# A block may carry attributes (<system-reminder id="...">). One without its end
# tag is dropped only when it starts a line; a reply that merely mentions the
# tag, in prose or in `code`, keeps its text.
REMINDER = re.compile(
    r"(?<!`)<system-reminder(?:\s[^>]*)?>.*?</system-reminder>"
    r"|(?:^|(?<=\n))[ \t]*<system-reminder(?:\s[^>]*)?>(?:(?!</system-reminder>).)*\Z", re.S)


def prompt_text(text):
    return REMINDER.sub(" ", str(text or ""))


def append_history(rec):
    try:
        with open(HISTORY, "a", encoding="utf-8") as f:
            f.write(SURROGATE.sub("\ufffd", json.dumps(rec, ensure_ascii=False)) + "\n")
    except Exception:
        pass


# ---------- projects (from the vault's project notes) ----------

def project_roots():
    """Where project folders are looked for: each configured root, the folders
    right inside it (projects grouped by client or year), then Documents and
    the home folder."""
    roots = list(ROOTS)
    for root in ROOTS:
        try:
            roots += [os.path.join(root, n) for n in sorted(os.listdir(root))
                      if not n.startswith(".") and os.path.isdir(os.path.join(root, n))]
        except OSError:
            pass
    home = os.path.expanduser("~")
    return roots + [os.path.join(home, "Documents"), home]


def find_project_dir(folder, roots):
    """The full path of a project's folder, from the name in its vault note."""
    for root in roots:
        cand = os.path.join(root, folder)
        if os.path.isdir(cand):
            return cand
    return None


EMPTY_MAP = {"folders": {}, "projects": [], "paths": {}}


def project_map(refresh=True):
    """{'folders': {folder_lower: title}, 'projects': [{'title', 'status', 'archived'}]}

    Vault project notes carry `folder:` in their frontmatter. The map is cached
    for 10 minutes in projects.json, which the app also reads for its project
    picker. Tool events (refresh=False) take the cache whatever its age: they
    come too often to read the vault."""
    cache = os.path.join(BASE, "projects.json")
    try:
        if not refresh or time.time() - os.path.getmtime(cache) < 600:
            data = read_json(cache)
            if isinstance(data, dict) and "folders" in data and data.get("vault", VAULT) == VAULT:
                return data
    except OSError:
        pass
    if not refresh:
        return EMPTY_MAP
    folders, projects, paths, roots = {}, [], {}, None
    dirs = ((VAULT_PROJECTS, False), (os.path.join(VAULT_PROJECTS, "Archive"), True)) if VAULT else ()
    for d, archived in dirs:
        try:
            names = sorted(os.listdir(d))
        except OSError:
            continue
        for n in names:
            if not n.endswith(".md"):
                continue
            try:
                with open(os.path.join(d, n), encoding="utf-8") as f:
                    head = f.read(3000)
            except OSError:
                continue
            title = n[:-3]
            fm = re.search(r"^folder:[ \t]*(\S.*?)[ \t]*$", head, re.M)
            st = re.search(r"^status:[ \t]*(\S+)", head, re.M)
            if fm:
                folders.setdefault(fm.group(1).lower(), title)
                roots = roots if roots is not None else project_roots()
                where = find_project_dir(fm.group(1), roots)
                if where:
                    paths.setdefault(title, where)
            projects.append({"title": title, "status": st.group(1) if st else "",
                             "archived": archived})
    data = {"folders": folders, "projects": projects, "paths": paths, "vault": VAULT}
    try:
        write_json(cache, data)
    except Exception:
        pass
    return data


def project_from_path(path, pm):
    if not path:
        return None
    real = os.path.realpath(path)
    if real == HOME:
        return None
    for part in reversed(real.split(os.sep)):
        title = pm["folders"].get(part.lower())
        if title:
            return title
    return None


def word_at(text, i, n):
    """Whether text[i:i+n] stands as a whole word (no letter, digit or _ around)."""
    before = text[i - 1] if i > 0 else " "
    after = text[i + n] if i + n < len(text) else " "
    return not (before.isalnum() or before == "_" or after.isalnum() or after == "_")


def project_from_text(text, pm):
    """A project named in the session title or prompt, earliest mention first."""
    low = (text or "").lower()
    if not low:
        return None
    best = None
    names = [(p["title"], p["title"]) for p in pm["projects"]]
    names += [(f, t) for f, t in pm["folders"].items()]
    for name, title in names:
        name = name.lower()
        if len(name) < 4:
            continue
        i = low.find(name)
        while i >= 0 and (best is None or i < best[0]):
            if word_at(low, i, len(name)):
                best = (i, title)
                break
            i = low.find(name, i + 1)
    return best[1] if best else None


def effective_project(st):
    return st.get("launch_project") or st.get("text_project") or st.get("cwd_project")


# ---------- the claude process and the app hosting it ----------

def pid_alive(pid):
    try:
        os.kill(int(pid), 0)
        return True
    except PermissionError:
        return True
    except (OSError, TypeError, ValueError):
        return False


# The app a terminal belongs to, from a part of its executable's path. VS Code,
# Cursor and Windsurf run their terminals under helper processes inside the app.
HOST_APPS = (
    ("/Visual Studio Code", "vscode"),      # also "Visual Studio Code - Insiders.app"
    ("/VSCodium.app/", "vscode"),
    ("/Cursor.app/", "cursor"),
    ("/Windsurf.app/", "windsurf"),
    ("/Windsurf - Next.app/", "windsurf"),
    ("/Terminal.app/", "terminal"),
    ("/iTerm.app/", "iterm"),
    ("/Claude.app/", "claude-app"),
)


def host_of(comm):
    for needle, host in HOST_APPS:
        if needle in comm and ".app/" in comm:
            return host
    return None


def process_chain(start):
    """[(pid, executable)] from `start` up to launchd, from a single `ps` call."""
    import subprocess          # only here: the hot paths never start a process
    try:
        out = subprocess.run(["/bin/ps", "-axo", "pid=,ppid=,comm="], capture_output=True,
                             timeout=3).stdout.decode("utf-8", "replace")
    except Exception:
        return []
    parent, comm = {}, {}
    for line in out.splitlines():
        parts = line.split(None, 2)
        try:
            pid, ppid = int(parts[0]), int(parts[1])
        except (ValueError, IndexError):
            continue
        parent[pid], comm[pid] = ppid, (parts[2] if len(parts) > 2 else "")
    chain, pid = [], start
    while pid > 1 and pid in comm and len(chain) < 40:
        chain.append((pid, comm[pid]))
        pid = parent[pid]
    return chain


def classify(chain, claude_pid=None):
    """(claude pid, the shell it runs in, host app) from the hook's ancestry,
    nearest first. Claude Code names its own pid in CLAUDE_PID; older versions
    are found by the executable's name."""
    claude = shell = None
    for i, (pid, comm) in enumerate(chain):
        if claude is None and (pid == claude_pid or os.path.basename(comm) == "claude"):
            claude = pid
            if i + 1 < len(chain):
                shell = chain[i + 1][0]     # the terminal's shell, which VS Code knows by pid
        host = host_of(comm)
        if host:
            return claude, shell, host
    return claude, shell, "other"


def claude_pid_env():
    """The pid Claude Code gives its hooks in CLAUDE_PID (v2.1.214 and later)."""
    try:
        return int(os.environ.get("CLAUDE_PID") or 0) or None
    except ValueError:
        return None


def needs_locate(st, name):
    """Walk the process tree once per session, and again when the session runs
    in another process (a resume); never on tool events, which come too often."""
    if name not in ("SessionStart", "UserPromptSubmit", "Stop"):
        return False
    if not st.get("walked_at"):
        return True
    cpid = claude_pid_env()
    if cpid:
        return cpid != st.get("pid")
    return name == "SessionStart" or bool(st.get("pid") and not pid_alive(st["pid"]))


def locate(st, now):
    """Find the claude process, its shell and the host app."""
    hint = claude_pid_env()
    chain = process_chain(os.getppid())
    st["walked_at"] = now
    if not chain:
        return
    pid, shell, host = classify(chain, hint)
    if pid:
        st["pid"], st["shell_pid"] = pid, shell
    tmux, pane = os.environ.get("TMUX"), os.environ.get("TMUX_PANE")
    if tmux and pane:
        host = "tmux"
        st["tmux_pane"], st["tmux_socket"] = pane, tmux.split(",")[0]
    else:
        st.pop("tmux_pane", None)
        st.pop("tmux_socket", None)
    st["host"] = host


# ---------- tasks started from the app ----------

def claim_task(tid, sid, st):
    """Whether this session is the one the app started for task `tid`.

    CLAUDE_TASK_ID stays in the environment of the terminal the app opened
    (VS Code keeps it for the terminal's life) and of everything Claude runs, so
    a later or nested claude sees it too. The first session to report a task
    claims it; another takes it over only when it runs in the same claude
    process (after /clear), or when the claimed one is gone and the new one runs
    in a different terminal (the app started the task again)."""
    path = os.path.join(BASE, "task-claims.json")
    claims = read_json(path)
    if not isinstance(claims, dict):
        claims = {}
    c = claims.get(tid)
    pid, shell = st.get("pid"), st.get("shell_pid")
    if isinstance(c, dict) and c.get("sid") != sid:
        same_process = pid and c.get("pid") == pid
        if not same_process:
            if shell and c.get("shell") == shell:
                return False         # a later claude in the task's terminal
            if c.get("pid") and pid_alive(c["pid"]):
                return False         # the task's claude still runs: this one is nested in it
            if not c.get("pid") and not pid:
                return False         # neither process known: keep the first
    claims[tid] = {"sid": sid, "pid": pid, "shell": shell, "t": round(time.time())}
    try:
        write_json(path, claims)
    except Exception:
        pass
    return True


# ---------- transcript and status line ----------

def transcript_tail(path, size=400_000):
    try:
        total = os.path.getsize(path)
        with open(path, "rb") as f:
            f.seek(max(0, total - size))
            return f.read().decode("utf-8", "ignore").splitlines()
    except Exception:
        return []


def context_from_transcript(lines):
    for line in reversed(lines):
        if '"usage"' not in line:
            continue
        try:
            obj = json.loads(line)
        except Exception:
            continue
        if obj.get("type") != "assistant":
            continue
        u = (obj.get("message") or {}).get("usage") or {}
        total = sum(u.get(k) or 0 for k in (
            "input_tokens", "cache_read_input_tokens",
            "cache_creation_input_tokens", "output_tokens"))
        if total:
            return total
    return None


def title_from_transcript(lines):
    for line in reversed(lines):
        if '"ai-title"' in line:
            try:
                return json.loads(line).get("aiTitle")
            except Exception:
                pass
    return None


def statusline(sid):
    return read_json(os.path.join(STATUSLINE, sid + ".json")) or {}


# The whole last reply is kept for the card's "Reply" toggle; the app sends it to
# the page only when that toggle is open, so the board itself stays small.
REPLY_MAX = 20000


def clean_reply(text):
    text = REMINDER.sub("", str(text or "")).strip()
    if len(text) > REPLY_MAX:
        text = text[:REPLY_MAX].rstrip() + "\n\n…"
    return text


def reply_from_transcript(lines):
    """The text of the turn's last assistant message, for when the Stop event
    does not carry it. Nothing from before the user's last prompt: a turn that
    ended without text has no reply, rather than an older one."""
    for line in reversed(lines):
        try:
            obj = json.loads(line)
        except Exception:
            continue
        kind = obj.get("type")
        # side agents, harness notes and the summary a compaction leaves are not the turn
        if kind not in ("user", "assistant") or obj.get("isSidechain") or obj.get("isMeta") \
                or obj.get("isCompactSummary") or obj.get("isVisibleInTranscriptOnly"):
            continue
        content = (obj.get("message") or {}).get("content")
        if kind == "user":
            blocks = content if isinstance(content, list) else []
            if isinstance(content, str) or not any(
                    isinstance(b, dict) and b.get("type") == "tool_result" for b in blocks):
                return None          # the user's prompt: this turn wrote no text
            continue
        blocks = content if isinstance(content, list) else []
        text = "\n\n".join(b.get("text") or "" for b in blocks
                           if isinstance(b, dict) and b.get("type") == "text").strip()
        if text:
            return text
    return None


# ---------- what the session is doing ----------

def describe_tool(name, inp):
    """{'k': kind, 'v': detail}; the app turns the kind into words in its language."""
    inp = inp if isinstance(inp, dict) else {}
    base = os.path.basename
    if name == "Bash":
        cmd = str(inp.get("command") or "")
        if "ctask" in cmd and "progress" in cmd:
            return None                       # progress reports are not activity
        return {"k": "bash", "v": short(inp.get("description") or cmd, 70)}
    if name in ("Edit", "Write", "MultiEdit", "NotebookEdit"):
        return {"k": "edit", "v": base(str(inp.get("file_path") or inp.get("notebook_path") or ""))}
    if name == "Read":
        return {"k": "read", "v": base(str(inp.get("file_path") or ""))}
    if name in ("Grep", "Glob"):
        return {"k": "search", "v": short(inp.get("pattern"), 50)}
    if name in ("Agent", "Task"):
        return {"k": "agent", "v": short(inp.get("description"), 60)}
    if name == "WebSearch":
        return {"k": "web", "v": short(inp.get("query"), 60)}
    if name == "WebFetch":
        return {"k": "web", "v": short(inp.get("url"), 60)}
    if name == "Skill":
        return {"k": "skill", "v": short(inp.get("skill"), 50)}
    if name == "AskUserQuestion":
        return None
    if name.startswith("mcp__"):
        return {"k": "tool", "v": short(name.split("__")[-1].replace("_", " "), 60)}
    return {"k": "tool", "v": short(name, 60)}


def question_text(inp):
    """'Choose intro (A / B)' from an AskUserQuestion call."""
    try:
        q = (inp.get("questions") or [])[0]
    except Exception:
        return None
    if not isinstance(q, dict):
        return None
    labels = [o.get("label") for o in (q.get("options") or []) if isinstance(o, dict) and o.get("label")]
    text = short(q.get("question") or q.get("header"), 110)
    if labels:
        text += " (" + " / ".join(short(l, 30) for l in labels[:4]) + ")"
    return text


def question_list(inp):
    """The questions of an AskUserQuestion call, for buttons on the card."""
    out = []
    for q in (inp.get("questions") or [])[:4]:
        if not isinstance(q, dict):
            continue
        opts = [{"l": short(o.get("label"), 60), "d": short(o.get("description"), 140)}
                for o in (q.get("options") or [])[:6] if isinstance(o, dict) and o.get("label")]
        out.append({"q": short(q.get("question"), 300), "h": short(q.get("header"), 24),
                    "multi": bool(q.get("multiSelect")), "o": opts})
    return out


def permission_detail(name, inp):
    """The exact thing a permission prompt asks about, shown on the card."""
    inp = inp if isinstance(inp, dict) else {}
    if name == "Bash":
        return short(inp.get("command"), 240)
    if name in ("Edit", "Write", "MultiEdit", "NotebookEdit", "Read"):
        return short(inp.get("file_path") or inp.get("notebook_path"), 240)
    if name in ("WebFetch",):
        return short(inp.get("url"), 240)
    for k in ("description", "confirm_to", "query", "prompt"):
        if inp.get(k):
            return short(inp.get(k), 240)
    return ""


def always_label(suggestions):
    """What option 2 of the permission menu ("Yes, and don't ask again") covers.

    Claude Code lists that option only when it has permission suggestions, and
    option 2 is built from the first one."""
    if not isinstance(suggestions, list) or not suggestions:
        return None
    first = suggestions[0] if isinstance(suggestions[0], dict) else {}
    kind = first.get("type")
    if kind == "addDirectories":
        dirs = first.get("directories") or []
        return {"k": "dir", "v": os.path.basename(str(dirs[0]).rstrip("/")) if dirs else ""}
    if kind == "setMode":
        return {"k": "mode", "v": str(first.get("mode") or "")}
    if kind in ("addRules", "replaceRules"):
        rules = first.get("rules") or []
        r = rules[0] if rules and isinstance(rules[0], dict) else {}
        return {"k": "rule", "v": short((r.get("toolName") or "") +
                                         (" " + r["ruleContent"] if r.get("ruleContent") else ""), 80)}
    return {"k": "other", "v": ""}


def trailing_question(msg):
    """The question a reply ends with, or None: the last paragraph, when it
    ends with a question mark. A reply like that waits for the user."""
    text = str(msg or "").strip()
    if not text or text.endswith("```"):
        return None
    paras = [p.strip() for p in re.split(r"\n\s*\n", text) if p.strip()]
    if not paras:
        return None
    last = re.sub(r"[*_`]+", "", paras[-1]).strip()
    last = re.sub(r"^[#>\-\s]+", "", last)
    if not last.endswith(("?", "\uff1f")):
        return None
    return short(last, 300)


def launch_dir(transcript_path):
    """Transcripts live in ~/.claude/projects/<launch dir with / as ->/.

    The encoding is lossy (spaces and dashes also become -), so the guess is
    used only when it names a real folder."""
    if not transcript_path:
        return None
    enc = os.path.basename(os.path.dirname(transcript_path))
    if not enc.startswith("-"):
        return None
    guess = "/" + enc[1:].replace("-", "/")
    return guess if os.path.isdir(guess) else None


# ---------- applying one event ----------

SHELL_OPS = "();<>|&`\n"
ANSI_C = {"n": "\n", "t": "\t", "r": "\r", "a": "\a", "b": "\b", "e": "\x1b", "E": "\x1b", "f": "\f",
          "v": "\v", "\\": "\\", "'": "'", '"': '"', "?": "?"}


def shell_words(s):
    """The words and operators of a shell command line, split as sh splits them:
    quotes, backslashes and $'...' are undone, a backslash-newline joins two
    lines, a # that starts a word starts a comment, and each run of ; & | < > ( )
    ` and unquoted newlines is one operator. A number written right before a
    redirection (`2>&1`) is a file descriptor and is left out. [(text, is_op)]"""
    out, word, i, n = [], None, 0, len(s)
    while i < n:
        c = s[i]
        if c == "\\":
            if s.startswith("\n", i + 1):
                i += 2                                   # a line continuation
                continue
            word = (word or "") + s[i + 1:i + 2]
            i += 2
        elif c == "'":
            j = s.find("'", i + 1)
            j = n if j < 0 else j
            word = (word or "") + s[i + 1:j]
            i = j + 1
        elif c == "$" and s.startswith("'", i + 1):       # $'tab\there'
            i += 2
            buf = []
            while i < n and s[i] != "'":
                if s[i] == "\\" and i + 1 < n:
                    buf.append(ANSI_C.get(s[i + 1], "\\" + s[i + 1]))
                    i += 2
                else:
                    buf.append(s[i])
                    i += 1
            word = (word or "") + "".join(buf)
            i += 1
        elif c == '"' or (c == "$" and s.startswith('"', i + 1)):
            i += 2 if c == "$" else 1
            buf = []
            while i < n and s[i] != '"':
                if s[i] == "\\" and i + 1 < n and s[i + 1] in '\\"$`\n':
                    if s[i + 1] != "\n":
                        buf.append(s[i + 1])
                    i += 2
                else:
                    buf.append(s[i])
                    i += 1
            word = (word or "") + "".join(buf)
            i += 1
        elif c in " \t\r":
            if word is not None:
                out.append((word, False))
                word = None
            i += 1
        elif c == "#" and word is None:
            j = s.find("\n", i)
            i = n if j < 0 else j                        # the newline still ends the command
        elif c in SHELL_OPS:
            j = i
            while j < n and s[j] in SHELL_OPS:
                j += 1
            op = s[i:j]
            if word is not None and not (word.isdigit() and op[0] in "<>"):
                out.append((word, False))
            word = None
            out.append((op, True))
            i = j
        else:
            word = (word or "") + c
            i += 1
    if word is not None:
        out.append((word, False))
    return out


def ctask_calls(command):
    """The argument lists of every `ctask` in a shell command line, also when
    the command spans lines."""
    calls, cur, target = [], None, False
    for tok, op in shell_words(command):
        if op:
            if ("<" in tok or ">" in tok) and not any(ch in tok for ch in ";|()`\n"):
                target = True                    # a redirection: the next word is its file
                continue
            if cur is not None:
                calls.append(cur)
            cur, target = None, False
        elif target:
            target = False
        elif os.path.basename(tok) == "ctask":
            if cur is not None:
                calls.append(cur)
            cur = []
        elif cur is not None:
            cur.append(tok)
    if cur is not None:
        calls.append(cur)
    return calls


# Seconds a subagent's ctask call stays on record when no event ends it (bin/ctask
# reads the same limit). Every record normally goes sooner: when its call ends,
# fails or is denied, when its subagent stops, or when the main agent starts the
# same ctask command. What is left is a call that never ran, such as one the user
# refused in a permission dialog; the limit has to cover a call that waits for
# that dialog and then runs, which the Bash tool's default timeout of two minutes
# roughly matches.
CTASK_SUB_TTL = 120


def note_ctask(st, name, ev, agent, now):
    """Subagents run in their parent's session, with its CLAUDE_CODE_SESSION_ID,
    so a plan they report with ctask would replace the parent's. Their tool
    events carry agent_id: record each ctask call a subagent starts, for ctask
    to see, and drop the record when the call ends. PreToolUse runs before the
    command (settings: synchronous for Bash), so the record is there in time."""
    recs = [r for r in st.get("ctask_sub") or [] if isinstance(r, dict) and now - (r.get("t") or 0) < CTASK_SUB_TTL]
    tid = ev.get("tool_use_id")
    if name == "PreToolUse":
        cmd = str((ev.get("tool_input") or {}).get("command") or "")
        if "ctask" in cmd:
            calls = ctask_calls(cmd)
            if agent:
                recs += [{"a": a, "t": now, "id": tid, "ag": agent} for a in calls]
            else:
                # the main agent's own call: an older record of the same command
                # belongs to a subagent call that never ran (it was refused)
                recs = [r for r in recs if r.get("a") not in calls]
    elif name == "SubagentStop":
        recs = [r for r in recs if r.get("ag") != agent]
    elif tid:                                    # the call ended, failed or was denied
        recs = [r for r in recs if r.get("id") != tid]
    if recs:
        st["ctask_sub"] = recs
    else:
        st.pop("ctask_sub", None)


HOT = ("PreToolUse", "PostToolUse", "PostToolUseFailure")     # every tool call: keep these fast

# A Notification about one of these is a prompt on screen; reason.sub tells the
# page which (Yes/No buttons only for a permission).
PROMPT_NOTIFICATIONS = {"permission_prompt": "permission", "elicitation_dialog": "elicitation",
                        "elicitation_url_dialog": "elicitation"}

# Tools of one message that run side by side start within moments of each
# other. A tool the asking agent starts this long after its prompt appeared
# means the prompt was answered.
MOVED_ON = 2.0


def closes_prompt(reason, ev, agent):
    """Whether a tool event ends the pending question or permission prompt: the
    asked tool itself finished, failed or was denied, or the main agent's Agent
    tool returned from the subagent that asked (a subagent whose prompt was
    refused fires no tool event of its own). Another tool of the same agent
    finishing is not enough: tools of one message run side by side, and one can
    finish while the prompt for another is still on screen."""
    asker = reason.get("agent")
    tool = ev.get("tool_name") or ""
    if not agent and asker and tool in ("Agent", "Task"):
        resp = ev.get("tool_response")
        return (resp if isinstance(resp, dict) else {}).get("agentId") in (None, asker)
    if agent != asker:
        return False                  # another agent's tool
    if reason.get("k") == "question":
        return tool == "AskUserQuestion"
    if "tool" not in reason:
        return True                   # recorded by an older version: any tool of the asker
    return tool == reason["tool"] and permission_detail(tool, ev.get("tool_input")) == reason.get("cmd")


def apply(st, name, ev, now, sid, pm):
    cwd = ev.get("cwd")
    agent = ev.get("agent_id") or None     # set when a subagent's tool fires the event

    # Where the session was started stays fixed; later events carry the shell's
    # current folder, which moves when Claude changes directory.
    if name == "SessionStart" and cwd:
        st["cwd"] = cwd
    elif not st.get("cwd"):
        st["cwd"] = launch_dir(ev.get("transcript_path")) or cwd
    st["launch_project"] = project_from_path(st.get("cwd"), pm)
    if cwd:
        p = project_from_path(cwd, pm)
        if p:
            st["cwd_project"] = p
    if ev.get("transcript_path"):
        st["transcript"] = ev["transcript_path"]
    window = (ev.get("context_window") or {}).get("context_window_size")
    if window:
        st["context_window"] = window
    if ev.get("model"):
        st["model"] = ev["model"]
    if needs_locate(st, name):
        locate(st, now)
    tid = os.environ.get("CLAUDE_TASK_ID")
    # once per session and task, when the process is known (a claim without it is weak)
    if tid and st.get("task_seen") != tid and not agent and st.get("walked_at"):
        st["task_seen"] = tid
        if claim_task(tid, sid, st):
            st["task_id"] = tid
        elif st.get("task_id") == tid:
            st.pop("task_id", None)
    if (agent or st.get("ctask_sub")) and (name == "SubagentStop" or ev.get("tool_name") == "Bash" and name in (
            "PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionDenied")):
        note_ctask(st, name, ev, agent, now)

    title = st.get("title")
    sl = statusline(sid)
    if sl.get("session_name"):
        st["title"] = sl["session_name"]

    status = st.get("status")
    reason = st.get("reason") if isinstance(st.get("reason"), dict) else {}
    stale = now < st.get("status_at", 0)   # async hooks may arrive out of order

    def set_status(s, why=None):
        st["status"], st["reason"], st["status_at"] = s, why, now

    def mine(why):
        """The pending prompt, marked with the subagent that raised it."""
        if agent:
            why["agent"] = agent
        return why

    def rewake():
        """Claude works again without a new prompt (a Stop hook sent it back, or a
        background task woke it): the card follows, and the new stretch is a
        turn of its own in the history."""
        if not stale and not agent and (status == "done" or (status == "needs_input" and reason.get("k") == "reply")):
            set_status("working")
            st["turn_start"], st["turn_end"] = now, None
            return True
        return False

    def answered():
        """The prompt on the card is gone: log how long it waited."""
        waited = now - st.get("status_at", now)
        append_history({"type": "wait", "t": round(now, 1), "sid": sid,
                        "wait": round(waited, 1), "project": effective_project(st)})
        # a background subagent's prompt after the turn ended: back to done
        set_status("done" if agent and st.get("turn_end") else "working")

    asking = status == "needs_input" and reason.get("k") in ("question", "permission")

    if name == "SessionStart":
        if ev.get("source") != "compact" or status not in ("working", "needs_input"):
            set_status("idle")
        st.setdefault("started", now)
    elif name == "UserPromptSubmit":
        set_status("working")
        # a prompt that is only a harness reminder keeps the last real one
        st["prompt"] = short(prompt_text(ev.get("prompt")), 300) or st.get("prompt")
        st["turn_start"], st["turn_end"], st["activity"] = now, None, None
        st["turns"] = st.get("turns", 0) + 1
    elif name == "PreToolUse" and ev.get("tool_name") == "AskUserQuestion":
        inp = ev.get("tool_input") or {}
        set_status("needs_input", mine({"k": "question", "v": question_text(inp), "qs": question_list(inp)}))
    elif name == "PreToolUse":
        if asking and not stale and reason.get("agent") == agent and now - st.get("status_at", now) > MOVED_ON:
            answered()           # the asking agent went on to another tool: its prompt was answered
            st["activity"] = describe_tool(ev.get("tool_name") or "", ev.get("tool_input")) or st.get("activity")
        elif rewake():
            st["activity"] = describe_tool(ev.get("tool_name") or "", ev.get("tool_input")) or st.get("activity")
    elif name == "PermissionRequest":
        tool = ev.get("tool_name") or ""
        inp = ev.get("tool_input") or {}
        if tool == "AskUserQuestion":
            # It also asks for permission; the question is what the user answers.
            set_status("needs_input", mine({"k": "question", "v": question_text(inp), "qs": question_list(inp)}))
        else:
            d = describe_tool(tool, ev.get("tool_input")) or {}
            set_status("needs_input", mine({"k": "permission", "v": d.get("v") or tool, "tool": tool,
                                            "cmd": permission_detail(tool, ev.get("tool_input")),
                                            "always": always_label(ev.get("permission_suggestions"))}))
    elif name == "Notification":
        ntype = ev.get("notification_type") or ""
        msg = ev.get("message") or ""
        sub = PROMPT_NOTIFICATIONS.get(ntype)
        if not sub and not ntype.startswith("elicitation") and ntype != "idle_prompt" and "permission" in msg.lower():
            sub = "permission"                   # an older Claude Code without notification_type
        if sub:
            # Claude Code sends it about six seconds into a prompt; one that arrives
            # after the turn ended describes a prompt that is already gone.
            if status in ("working", None) and not stale:
                set_status("needs_input", {"k": "message", "v": short(msg, 120), "sub": sub})
        elif ntype == "idle_prompt" and status == "working":
            set_status("done")
            st["turn_end"] = now
    elif name in ("PostToolUse", "PostToolUseFailure", "PermissionDenied"):
        if not stale:
            if asking and not closes_prompt(reason, ev, agent):
                pass   # another tool finished; the prompt is still on screen
            elif status == "needs_input" and reason.get("k") != "reply":
                answered()
            elif status is None:
                set_status("working")
            else:
                rewake()
            if st.get("status") == "working" and name != "PermissionDenied":
                d = describe_tool(ev.get("tool_name") or "", ev.get("tool_input"))
                if d:
                    st["activity"] = d
    elif name == "SubagentStop":
        # a subagent that stopped asks nothing any more, also when the user refused
        # its prompt and no tool event followed (a background subagent's has none)
        if asking and not stale and agent and reason.get("agent") == agent:
            answered()
    elif name == "Stop":
        q = trailing_question(ev.get("last_assistant_message"))
        if q:
            set_status("needs_input", {"k": "reply", "v": q})
        else:
            set_status("done")
        st["turn_end"] = now
        st["activity"] = None
        if ev.get("last_assistant_message"):
            st["last_message"] = short(ev["last_assistant_message"], 240)
        lines = transcript_tail(st.get("transcript") or "")
        reply = clean_reply(ev.get("last_assistant_message") or reply_from_transcript(lines))
        if reply:
            st["reply"], st["reply_at"] = reply, now
        tokens = context_from_transcript(lines)
        if tokens:
            st["context"] = tokens
        if not st.get("title"):
            st["title"] = title_from_transcript(lines)
    elif name == "StopFailure":
        err = ev.get("error") or ev.get("error_message") or ev.get("message") or "unknown error"
        if isinstance(err, dict):
            err = err.get("message") or json.dumps(err, ensure_ascii=False)
        set_status("error", {"k": "error", "v": short(err, 160)})
        st["turn_end"] = now
    elif name == "Interrupt":
        set_status("interrupted")
        st["turn_end"] = now
    elif name == "SessionEnd":
        set_status("ended")
        st["ended"] = now

    if name not in HOT or st.get("title") != title:
        st["text_project"] = project_from_text(st.get("title"), pm) or \
            project_from_text(st.get("prompt"), pm)

    # One history record per stretch of work: a second Stop with no new prompt
    # and no new work in between is the same turn, already counted.
    start = st.get("turn_start")
    if name == "Stop" and start and (st.get("logged_to") or 0) < start:
        append_history({"type": "turn", "t": round(now, 1), "sid": sid, "start": round(start, 1),
                        "dur": round(now - start, 1), "title": st.get("title"),
                        "project": effective_project(st)})
        st["logged_to"] = now


# ---------- the vault copy of the task list ----------

def export_board():
    """Write the user's tasks to a vault note, grouped by project. One way only:
    the app is where tasks are edited. Only when config.json names a vault."""
    if not BOARD_NOTE:
        return
    data = read_json(TASKS)
    if not isinstance(data, dict):
        return
    tasks = [t for t in data.get("tasks") or [] if isinstance(t, dict)]
    settings = read_json(os.path.join(BASE, "settings.json"))
    if isinstance(settings, dict) and settings.get("lang") == "en":
        labels = {"queued": "queued", "running": "running", "needs_input": "waiting for a decision",
                  "done": "done"}
        no_project = "No project"
    else:
        labels = {"queued": "в черзі", "running": "в роботі", "needs_input": "чекає на рішення",
                  "done": "готово"}
        no_project = "Без проєкту"
    groups = {}
    for t in tasks:
        groups.setdefault(t.get("project") or no_project, []).append(t)
    lines = ["---", "type: reference", "updated: " + time.strftime("%Y-%m-%d"), "tags:",
             "  - reference", "---", "", "# Claude Tasks board", "",
             "Generated by the Claude Tasks app from `~/.claude-tasks/tasks.json`. "
             "Edit tasks in the app: changes made here are overwritten.", ""]
    if not groups:
        lines.append("No tasks yet.")
    for project in sorted(groups):
        lines += ["## " + project, ""]
        for t in sorted(groups[project], key=lambda x: (x.get("status") == "done", x.get("created") or 0)):
            box = "x" if t.get("status") == "done" else " "
            extra = []
            if t.get("stage"):
                extra.append(short(t["stage"], 60))
            if t.get("total"):
                extra.append("%s/%s" % (t.get("done") or 0, t["total"]))
            tail = (" (" + ", ".join(extra) + ")") if extra else ""
            lines.append("- [%s] %s · %s%s" % (box, short(t.get("title"), 120),
                                                labels.get(t.get("status"), t.get("status") or ""), tail))
        lines.append("")
    text = "\n".join(lines).rstrip() + "\n"
    try:
        with open(BOARD_NOTE, encoding="utf-8") as f:
            old = f.read()
    except OSError:
        old = None

    def strip(s):    # the date line changes daily; compare without it
        return re.sub(r"^updated: .*$", "", s or "", flags=re.M)

    if (old is None or strip(old) != strip(text)) and os.path.isdir(os.path.dirname(BOARD_NOTE)):
        write_text(BOARD_NOTE, text)     # Obsidian or a sync never sees half a note


# ---------- housekeeping ----------

def save_sample(name, raw):
    """Keep the latest raw payload of each event type, to check field names.

    Off unless CLAUDE_TASKS_SAMPLES=1: payloads can hold file contents,
    commands and their output, secrets included."""
    if os.environ.get("CLAUDE_TASKS_SAMPLES") != "1":
        return
    try:
        os.makedirs(SAMPLES, exist_ok=True)
        with open(os.path.join(SAMPLES, name + ".json"), "w", encoding="utf-8") as f:
            f.write(raw[:6000])
    except Exception:
        pass


DAY = 86400
HISTORY_DAYS = 90         # the stats view shows a week; history keeps about three months


def unarchived_keeper():
    """With the app's auto-archive on (settings.json "autoArchive", on unless false), a
    closed chat's file stays until the app has put it in archive.json, for at most 14 days:
    the app may have been closed when the two days ran out. The archive is read once, and
    only when a file is about to go."""
    cache = {}

    def keep(sid):
        if "ids" not in cache:
            st = read_json(os.path.join(BASE, "settings.json")) or {}
            if not isinstance(st, dict) or st.get("autoArchive", True) is False:
                cache["ids"] = None
            else:
                data = read_json(os.path.join(BASE, "archive.json")) or {}
                items = data.get("items") if isinstance(data, dict) else None
                cache["ids"] = {e.get("sid") for e in items or [] if isinstance(e, dict)}
        ids = cache["ids"]
        return ids is not None and sid not in ids
    return keep


def cleanup(now):
    """Drop sessions closed more than 2 days ago and anything silent for 14
    days. A session's plan, progress and status line go 2 days after the session
    itself; temp files a crash left go after an hour. Runs at SessionStart,
    outside the lock: it only removes files nobody has written for days."""
    live = set()
    keep = unarchived_keeper()
    try:
        names = os.listdir(SESS)
    except OSError:
        names = []
    for n in names:
        p = os.path.join(SESS, n)
        try:
            mtime = os.path.getmtime(p)
            if n.endswith(".tmp"):
                if now - mtime > 3600:
                    os.remove(p)
                continue
            if not n.endswith(".json"):
                continue
            st = read_json(p) or {}
            age = now - (st.get("updated") or mtime)
            if ((st.get("status") == "ended" and age > 2 * DAY) or age > 14 * DAY) \
                    and os.path.getmtime(p) == mtime:      # not written meanwhile
                if age <= 14 * DAY and keep(n[:-5]):
                    live.add(n)                            # the app archives it first
                    continue
                os.remove(p)
            else:
                live.add(n)
        except Exception:
            pass
    for d in (STATUSLINE, os.path.join(BASE, "progress"), os.path.join(BASE, "plans"), SAMPLES):
        try:
            names = os.listdir(d)
        except OSError:
            continue
        for n in names:
            p = os.path.join(d, n)
            try:
                age = now - os.path.getmtime(p)
                if n.endswith(".tmp"):
                    if age > 3600:
                        os.remove(p)
                elif n.endswith(".json") and (age > 14 * DAY or (age > 2 * DAY and d != SAMPLES and n not in live)):
                    os.remove(p)
            except Exception:
                pass


def trim(now):
    """Keep history.jsonl to about three months and forget old task claims.
    Runs under the lock, at SessionStart, and reads the history only when its
    first record is older than that."""
    try:
        if os.path.getsize(HISTORY) > 256 * 1024:
            with open(HISTORY, encoding="utf-8", errors="replace") as f:
                first = json.loads(f.readline() or "{}")
            if (first.get("t") or now) < now - HISTORY_DAYS * DAY:
                cutoff = now - (HISTORY_DAYS - 10) * DAY      # then no trim for ten days
                keep = []
                with open(HISTORY, encoding="utf-8", errors="replace") as f:
                    for line in f:
                        try:
                            if (json.loads(line).get("t") or 0) >= cutoff:
                                keep.append(line)
                        except Exception:
                            pass
                write_text(HISTORY, "".join(keep))
    except Exception:
        pass
    path = os.path.join(BASE, "task-claims.json")
    claims = read_json(path)
    if isinstance(claims, dict):
        fresh = {k: v for k, v in claims.items() if isinstance(v, dict) and (v.get("t") or 0) > now - 30 * DAY}
        if len(fresh) != len(claims):
            write_json(path, fresh)


def main():
    if len(sys.argv) > 1 and sys.argv[1] == "--export":
        export_board()      # the app calls this after the task list changes
        return
    if os.environ.get("CLAUDE_TASKS_IGNORE"):
        return              # the Wrapup button's background `claude -p --resume`
    now = time.time()
    # bytes, then UTF-8: the locale may not be UTF-8 (LANG=uk_UA), and a bad
    # byte must not cost the event
    raw = sys.stdin.buffer.read().decode("utf-8", "replace")
    ev = json.loads(raw)
    if not isinstance(ev, dict):
        return
    name = ev.get("hook_event_name") or (sys.argv[1] if len(sys.argv) > 1 else "")
    sid = re.sub(r"[^A-Za-z0-9_-]", "", str(ev.get("session_id") or ""))
    if not sid or not name:
        return
    os.makedirs(SESS, exist_ok=True)
    save_sample(name, raw)
    pm = project_map(refresh=name not in HOT)      # may read the vault: not under the lock
    with open(os.path.join(BASE, ".lock"), "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        path = os.path.join(SESS, sid + ".json")
        st = read_json(path) or {"session_id": sid, "created": now}
        apply(st, name, ev, now, sid, pm)
        st["updated"] = now
        write_json(path, st)
        if name == "SessionStart":
            trim(now)
    if name == "SessionStart":
        cleanup(now)
    if name in ("Stop", "SessionStart"):
        try:
            export_board()
        except Exception:
            pass


def run():
    try:
        main()
    except Exception:
        pass
