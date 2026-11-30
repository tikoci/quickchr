#!/bin/sh
# CLI boot/configuration; the cable and power faults use the QEMU monitor through the
# library, which the CLI has no command for (see README "Friction found").
set -eu
. "$(dirname "$0")/../common.sh"
export QUICKCHR
# exec: bun must receive Ctrl-C/TERM itself, so the lab's own teardown runs.
exec bun run "$(dirname "$0")/mlag.ts" --cli "$@"
