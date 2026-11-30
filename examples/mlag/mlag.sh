#!/bin/sh
# CLI boot, configuration, cable faults (set --link) and power faults (stop/start);
# the 100 ms probes stay on the library (see README "Friction found").
set -eu
. "$(dirname "$0")/../common.sh"
export QUICKCHR
# exec: bun must receive Ctrl-C/TERM itself, so the lab's own teardown runs.
exec bun run "$(dirname "$0")/mlag.ts" --cli "$@"
