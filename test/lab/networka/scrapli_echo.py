"""scrapli without Networka: send commands on one login each, and say what happened.

    python scrapli_echo.py HOST PORT USER PLATFORM < commands.json

Reads a JSON list of [command, input_handling, retain_input, close] from stdin; `close` is
"force" (drop the connection, as Networka does after a hang) or "clean" (scrapli's own close,
which types `quit` or `exit`). Prints one JSON object per command. PLATFORM is a scrapli
definition name, or "none" for scrapli's default one.
"""

import json
import sys
import time

from scrapli import AuthOptions, Cli, SessionOptions, TransportBinOptions
from scrapli.cli import InputHandling

HOST, PORT, USER, PLATFORM = sys.argv[1:5]
ROUTEROS = PLATFORM == "mikrotik_routeros"
SECONDS = 5

for command, handling, retain, close in json.load(sys.stdin):
    received = []
    cli = Cli(
        HOST,
        port=int(PORT),
        definition_file_or_name=None if PLATFORM == "none" else PLATFORM,
        # The suffix Networka adds: no colors, no terminal detection, a 511 x 4098 screen.
        auth_options=AuthOptions(username=USER + ("+ct511w4098h" if ROUTEROS else "")),
        session_options=SessionOptions(
            return_char="\r" if ROUTEROS else None,
            operation_timeout_ns=SECONDS * 10**9,
            recorder_callback=received.append,
        ),
        transport_options=TransportBinOptions(ssh_config_path="/dev/null"),
    )
    cli.open()
    seen = len(received)
    started = time.monotonic()
    out = {"command": command, "handling": handling, "retain_input": retain, "close": close}
    try:
        out["result"] = cli.send_input(command, input_handling=InputHandling(handling), retain_input=retain).result
    except Exception as error:  # noqa: BLE001
        out["error"] = f"{type(error).__name__}: {error}"[:160]
    out["seconds"] = round(time.monotonic() - started, 1)
    out["received"] = "".join(received[seen:])[:200]
    try:
        cli.close(force=close == "force")
    except Exception as error:  # noqa: BLE001
        out["close_error"] = f"{type(error).__name__}: {error}"[:120]
    print(json.dumps(out), flush=True)
