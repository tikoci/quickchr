#!/bin/sh
# Lint example shell scripts as POSIX sh. SC1091 (can't follow sourced common.sh)
# is info-level and excluded by --severity=warning.
#
# A missing shellcheck is a skip only locally. Under CI it fails: CI installs it,
# and an install that silently did nothing must not turn this gate green (#279).
set -eu

if ! command -v shellcheck >/dev/null 2>&1; then
	if [ -n "${CI:-}" ]; then
		echo "shellcheck not installed, and CI is set: failing rather than skipping (#279)" >&2
		exit 1
	fi
	echo "shellcheck not installed — skipping (local run; CI installs it and fails without it)"
	exit 0
fi

find examples -name '*.sh' -print0 | xargs -0 shellcheck -s sh --severity=warning
echo "✓ shellcheck: example .sh scripts are clean POSIX sh"
