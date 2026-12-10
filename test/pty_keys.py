#!/usr/bin/env python3
"""Drive a command in a real pseudo-terminal (Linux/macOS), for the keyboard tests.

usage: pty_keys.py [--expect REGEX | --send TEXT]... -- COMMAND [ARG]...
Steps run in order: --expect waits (up to 120 s) for REGEX in the output so far, --send writes TEXT
(Python escapes allowed, e.g. "\\x03" for Ctrl+C). Prints one JSON line:
{"steps": [...], "exit": <code or null>, "output": "<output without ANSI codes>"}.
"""
import codecs, json, os, pty, re, select, signal, sys, time

argv = sys.argv[1:]
if "--" not in argv:
    sys.exit(__doc__)
split = argv.index("--")
flags, command = argv[:split], argv[split + 1:]
steps = [(flags[i], flags[i + 1]) for i in range(0, len(flags), 2)]

pid, fd = pty.fork()
if pid == 0:
    os.execvp(command[0], command)

buf = b""
def pump(secs, until=None):
    global buf
    end = time.time() + secs
    while time.time() < end:
        if until and re.search(until, strip(buf)):
            return True
        r, _, _ = select.select([fd], [], [], 0.2)
        if r:
            try:
                chunk = os.read(fd, 4096)
            except OSError:
                break
            if not chunk:
                break
            buf += chunk
    return bool(until and re.search(until, strip(buf)))

strip = lambda b: re.sub(r"\x1b\[[0-9;?]*[A-Za-z]", "", b.decode(errors="replace"))

report, failed = [], False
for kind, value in steps:
    if kind == "--expect":
        seen = pump(120, value)
        report.append({"expect": value, "seen": seen})
        if not seen:
            failed = True
            break
    elif kind == "--send":
        os.write(fd, codecs.decode(value, "unicode_escape").encode())
        report.append({"send": value})
    else:
        sys.exit(f"unknown flag {kind}")

if failed:  # hang up like a closed terminal window, so the launcher cleans up after itself
    try: os.killpg(pid, signal.SIGHUP)
    except ProcessLookupError: pass

code = None
end = time.time() + 30
while time.time() < end:
    done, status = os.waitpid(pid, os.WNOHANG)
    if done:
        code = os.waitstatus_to_exitcode(status)
        break
    pump(0.3)
pump(0.5)
print(json.dumps({"steps": report, "exit": code, "output": strip(buf)}))
