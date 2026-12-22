#!/usr/bin/python3 -IS
"""Claude Tasks hook: Claude Code runs this on every session event with the
event JSON on stdin (see hooklib.py, and bin/ct-setup for the settings entry):

  LC_ALL=en_US.UTF-8 /usr/bin/python3 -I -S <code dir>/hook.py

`--export` rewrites the vault copy of the task list. It never prints and
always exits 0.
"""
import sys
import posix


def use_bytecode_cache():
    """The python3 that macOS ships has no compiled copy of its standard library
    and is set not to write one, so every run compiled json, re and os from
    source: about half of each event's time. Compiled copies go to a cache
    folder instead. With -S nothing but builtins is loaded before this runs."""
    env = posix.environ
    if env.get(b"CLAUDE_TASKS_HOME"):
        d = env[b"CLAUDE_TASKS_HOME"] + b"/.pycache"
    else:
        d = env.get(b"HOME", b"") + b"/Library/Caches/claude-tasks/pycache"
    if d.startswith(b"/"):
        sys.pycache_prefix = d.decode("utf-8", "surrogateescape")
        sys.dont_write_bytecode = False


try:
    use_bytecode_cache()
    # -I leaves this folder off sys.path; appended, so the standard library wins
    sys.path.append(__file__.rpartition("/")[0] or ".")
    import hooklib
    hooklib.run()
except Exception:
    pass
sys.exit(0)
