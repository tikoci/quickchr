"""Stand in for `ssh` and log the bytes of both directions.

scrapli runs `ssh` on a pseudo-terminal of its own. Put a file named `ssh` that runs this script
first on PATH, and it runs the real client on a second pseudo-terminal, passes every byte
through, and appends one JSON line per read to $TAP_LOG: seconds since the start, `sent` or
`received`, and the bytes as text (latin-1, so each character is one byte).
"""

import json
import os
import pty
import sys
import time

REAL = os.environ.get("TAP_SSH", "/usr/bin/ssh")
START = time.monotonic()


def note(direction, data):
    with open(os.environ["TAP_LOG"], "a") as log:
        log.write(json.dumps([round(time.monotonic() - START, 3), direction, data.decode("latin-1")]) + "\n")


def received(fd):
    data = os.read(fd, 65536)
    note("received", data)
    return data


def sent(fd):
    data = os.read(fd, 65536)
    note("sent", data)
    return data


status = pty.spawn([REAL, *sys.argv[1:]], received, sent)
sys.exit(os.waitstatus_to_exitcode(status))
