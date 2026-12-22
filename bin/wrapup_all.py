#!/usr/bin/env python3
"""Run the wrapup skill in every Claude Code session that has new work.

The corner button of Claude Tasks runs it from its right-click menu. It works
only when config.json in the data dir turns the feature on:
  {"features": {"wrapup": true}, "wrapupExclude": ["part of a project folder name"]}
An exclusion is matched, ignoring case, against the folder the session started
in, so "Мій проєкт" or "site v2.0" work as written.

Prints one progress line per event for the corner button:
  FOUND <n>
  START <i> <n> <label>
  OK <i> <label>
  FAIL <i> <label> :: <reason>
  DONE <ok> <failed>
  NOTE <text>          (something the report explains, such as a damaged state file)
State and the last report live in ~/.claude/wrapup-button/. The first run (no
state yet) marks every existing session as seen and wraps up nothing. Later, a
session missing from the state whose transcript is older than the state file
(one that was excluded, or skipped by an older version) is marked as seen too:
only sessions that changed since the last run are new work. A state file that
cannot be read is kept as state.json.corrupt-<date>-<time>; sessions changed
since it was written are wrapped up from their start (the skill records only
what the vault does not hold yet), the others are marked as seen, and the
report says so.
"""
import glob, json, os, re, subprocess, sys, time, unicodedata

HOME = os.path.expanduser("~")
DATA = os.environ.get("CLAUDE_TASKS_HOME") or os.path.join(HOME, ".claude-tasks")
PROJECTS = os.path.join(HOME, ".claude", "projects")
STATE_DIR = os.path.join(HOME, ".claude", "wrapup-button")
STATE = os.path.join(STATE_DIR, "state.json")
REPORT = os.path.join(STATE_DIR, "last-report.md")
TIMEOUT = 25 * 60
PROMPT = (
    "Run the wrapup skill now, in full mode, for this session: invoke the Skill tool "
    "with skill 'wrapup' and follow it start to finish. You were started in the "
    "background by the Wrapup button and nobody is watching, so do not ask questions "
    "and do not wait for answers. Record only work that the vault does not already "
    "hold. If a push is blocked, leave the commit local and say so. Finish with a "
    "report of at most five short lines."
)
# The harness's notes around the user's words (a desktop chat starts with one).
REMINDER = re.compile(r"<system-reminder(?:\s[^>]*)?>.*?(?:</system-reminder>|\Z)", re.S)


def say(line):
    print(line, flush=True)


def config():
    try:
        with open(os.path.join(DATA, "config.json"), encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def read_state(move=True):
    """(offsets, written, kept): the saved offsets by session id, the time the
    state file was last written, and where a damaged one was moved to (with
    move False it stays where it is). Before the first run: (None, None, None)."""
    try:
        written = os.path.getmtime(STATE)
    except OSError:
        return None, None, None
    try:
        with open(STATE, encoding="utf-8") as f:
            data = json.load(f)
        if isinstance(data, dict):
            return {k: v for k, v in data.items() if isinstance(v, int)}, written, None
    except Exception:
        pass
    if not move:
        return {}, written, STATE
    kept = "%s.corrupt-%s" % (STATE, time.strftime("%Y%m%d-%H%M%S"))
    try:
        os.replace(STATE, kept)
    except OSError:
        kept = STATE
    return {}, written, kept


def save_state(state):
    os.makedirs(STATE_DIR, exist_ok=True)
    tmp = "%s.%d.tmp" % (STATE, os.getpid())
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(state, f, indent=1)
    os.replace(tmp, STATE)


def fold(text):
    """For matching: one Unicode form (macOS file names may be decomposed), no case."""
    return unicodedata.normalize("NFC", text).casefold()


def excluded(path, exclude):
    """Whether the session started in a folder an exclusion names. Claude Code
    keeps transcripts in a folder named after that one with every character
    but letters and digits turned into "-" (and non-Latin letters too), so the
    real folder is read from the transcript; the encoded name is the fallback."""
    if not exclude:
        return False
    folder = os.path.basename(os.path.dirname(path))
    hay = fold(start_cwd(path, lines=50) or folder)
    return any(fold(x) in hay or (re.fullmatch(r"[A-Za-z0-9-]+", x) and x.lower() in folder.lower())
               for x in exclude)


def sessions(exclude=()):
    for path in glob.glob(os.path.join(PROJECTS, "*", "*.jsonl")):
        if not excluded(path, exclude):
            yield os.path.basename(path)[:-6], path


def start_cwd(path, lines=None):
    """The folder the session started in. Later records carry the folder Claude
    moved to, but `claude --resume` finds a session by where it started."""
    try:
        with open(path, "rb") as f:
            for n, raw in enumerate(f):
                if lines is not None and n >= lines:
                    break
                try:
                    cwd = json.loads(raw).get("cwd")
                except Exception:
                    continue
                if isinstance(cwd, str) and cwd:
                    return cwd
    except OSError:
        pass
    return None


def user_text(rec):
    """The user's own words in a transcript record, or ''."""
    if rec.get("type") != "user" or rec.get("isSidechain") or rec.get("isMeta"):
        return ""
    content = (rec.get("message") or {}).get("content")
    if isinstance(content, list):
        content = " ".join(b.get("text", "") for b in content
                           if isinstance(b, dict) and b.get("type") == "text")
    if not isinstance(content, str):
        return ""
    text = REMINDER.sub(" ", content).strip()
    if not text or text.startswith("<") or text.startswith("/"):
        return ""      # commands and harness output, not a request
    return text


def new_work(path, offset):
    """Return (count of real user prompts after offset, cwd, first prompt text)."""
    count, first = 0, ""
    with open(path, "rb") as f:
        size = f.seek(0, 2)
        if offset > size:
            offset = 0
        f.seek(offset)
        for raw in f:
            try:
                rec = json.loads(raw)
            except Exception:
                continue
            if not isinstance(rec, dict):
                continue
            text = user_text(rec)
            if text:
                count += 1
                first = first or text
    return count, start_cwd(path), first


def mark_all(exclude=(), quiet=False):
    state = read_state()[0] or {}
    for sid, path in sessions(exclude):
        state[sid] = os.path.getsize(path)
    save_state(state)
    if not quiet:
        say(f"MARKED {len(state)}")


def pending(exclude=(), count_only=False):
    """(sessions with new work, a note for the report or None). Counting leaves
    a damaged state file for the real run to deal with and report."""
    state, written, kept = read_state(move=not count_only)
    if state is None:
        # First run: older sessions are history, not new work. Without this the
        # button would start one `claude -p` for every session ever recorded.
        mark_all(exclude, quiet=True)
        return [], None
    note = None
    if kept:
        note = ("The saved wrapup state could not be read; it is kept as %s. Sessions changed since %s were "
                "wrapped up from their start, the others were marked as seen."
                % (kept, time.strftime("%Y-%m-%d %H:%M", time.localtime(written))))
    todo = []
    for sid, path in sessions(exclude):
        size = os.path.getsize(path)
        if sid not in state and os.path.getmtime(path) < written:
            # older than the state itself, yet not in it: excluded or skipped when
            # it last changed, so nothing in it is new since the last run
            state[sid] = size
            continue
        if size <= state.get(sid, 0):
            continue
        count, cwd, first = new_work(path, state.get(sid, 0))
        if count == 0:
            state[sid] = size
            continue
        label = " ".join(first.split())[:60] or sid[:8]
        todo.append((os.path.getmtime(path), sid, path, cwd, label))
        state.setdefault(sid, 0)     # on record, so a run that fails is tried again next time
    if not (kept and count_only):
        save_state(state)
    return sorted(todo), note


def run_one(sid, cwd):
    env = dict(os.environ)
    env["PATH"] = f"{HOME}/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:" + env.get("PATH", "")
    # The hooks and ctask ignore this run: it resumes the real session's id, and
    # would otherwise replace its card and end it.
    env["CLAUDE_TASKS_IGNORE"] = "1"
    if not cwd or not os.path.isdir(cwd):
        cwd = HOME
    proc = subprocess.run(
        ["claude", "-p", "--resume", sid, "--no-session-persistence",
         "--permission-mode", "auto", "--output-format", "json", PROMPT],
        cwd=cwd, env=env, capture_output=True, text=True, timeout=TIMEOUT)
    try:
        out = json.loads(proc.stdout)
    except Exception:
        return False, (proc.stderr or proc.stdout or "no output").strip()[-400:]
    text = (out.get("result") or "").strip()
    if proc.returncode != 0 or out.get("is_error"):
        return False, text[-400:] or f"exit code {proc.returncode}"
    return True, text


def main():
    cfg = config()
    exclude = [str(x) for x in cfg.get("wrapupExclude") or [] if x]
    if "--mark-all" in sys.argv:
        return mark_all(exclude)
    if not (cfg.get("features") or {}).get("wrapup"):
        say("FOUND 0")
        if "--count" not in sys.argv:
            say("DONE 0 0")
        return
    todo, note = pending(exclude, "--count" in sys.argv)
    if note:
        say("NOTE " + note)
    if "--count" in sys.argv:
        return say(f"FOUND {len(todo)}")
    say(f"FOUND {len(todo)}")
    ok = failed = 0
    lines = [f"# Wrapup button, {time.strftime('%Y-%m-%d %H:%M')}", ""]
    if note:
        lines += [note, ""]
    for i, (_, sid, path, cwd, label) in enumerate(todo, 1):
        say(f"START {i} {len(todo)} {label}")
        size_before = os.path.getsize(path)
        try:
            good, text = run_one(sid, cwd)
        except subprocess.TimeoutExpired:
            good, text = False, "timed out after 25 minutes"
        except Exception as e:
            good, text = False, str(e)
        if good:
            ok += 1
            state = read_state()[0] or {}
            state[sid] = size_before
            save_state(state)
            say(f"OK {i} {label}")
        else:
            failed += 1
            say(f"FAIL {i} {label} :: {' '.join(text.split())[:200]}")
        lines += [f"## {'Done' if good else 'FAILED'}: {label}", f"Session `{sid}`", "", text, ""]
    if not todo:
        lines.append("Nothing new to wrap up.")
    os.makedirs(STATE_DIR, exist_ok=True)
    with open(REPORT, "w", encoding="utf-8") as f:
        f.write("\n".join(lines))
    say(f"DONE {ok} {failed}")


if __name__ == "__main__":
    main()
