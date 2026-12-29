#!/bin/sh
# networka (CLI) — the same as networka.ts: two linked CHRs, one `nw run`, and one `nw intent`
# check that passes, fails with the cable out, and passes again.
set -eu

. "$(dirname "$0")/../common.sh"

networka="networka==0.10.1"

dir="$(mktemp -d)"
r1="$(example_name networka-r1)"
r2="$(example_name networka-r2)"
cable="$(example_name networka-link)"
started=""
# Instead of common.sh's cleanup, which has no agent or directory to remove. A step that fails
# says so and fails the run, and the next one still runs. The link goes with its last machine.
clean_up() {
	status=$?
	trap - EXIT
	trap '' INT TERM # a second Ctrl-C must not cut this short
	for name in $started; do
		# A start that failed has already removed its machine.
		out="$(qc remove "$name" 2>&1)" || case "$out" in
		*"\"$name\" not found."*) ;;
		*) echo "$out" >&2 && status=1 ;;
		esac
	done
	[ -z "${agent_pid:-}" ] || kill "$agent_pid" || status=1
	rm -rf "$dir" || status=1
	exit "$status"
}
trap clean_up EXIT
trap 'exit 130' INT TERM

# NW_* would bring in your own Networka passwords.
for name in $(env | sed -n 's/^\(NW_[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$name"; done
# What uv downloads, Networka and Python itself if there is none, stays in the temporary directory.
# The XDG directories too: your own Networka sequences would load from there.
private() {
	env HOME="$dir" XDG_CONFIG_HOME="$dir/.config" XDG_DATA_HOME="$dir/.local/share" \
		XDG_STATE_HOME="$dir/.local/state" XDG_CACHE_HOME="$dir/.cache" \
		UV_CACHE_DIR="$dir/uv" UV_PYTHON_INSTALL_DIR="$dir/python" SSH_AUTH_SOCK="$dir/agent" NO_COLOR=1 "$@"
}
nw() {
	private uvx -q --python '>=3.12' --from "$networka" nw "$@" --config "$dir"
}
# verdict pass|fail [option ...]: run the check and insist on this verdict. `nw` ends with 0 if
# every check passes, 1 if one fails, and 2 if it could not read something. The exit status alone
# proves too little: `uvx` ends with 1 too, when it can't install Networka.
verdict() {
	want="$1"
	shift
	status=0
	nw intent run "$dir/link.yml" "$@" >"$dir/out" || status=$?
	cat "$dir/out"
	case "$want $status" in
	"pass 0" | "fail 1") grep -q "Intent verdict: $want" "$dir/out" && return ;;
	esac
	echo "✗ expected the verdict \"$want\", got exit status $status" >&2
	exit 1
}
# ssh_field <key>: one value of the descriptor's SSH service (host, port, username, privateKeyPath).
ssh_field() {
	private uv run -q --no-project python -c 'import json, sys
ssh = json.load(open(sys.argv[1]))["services"]["ssh"]
print({**ssh, **ssh["auth"]}[sys.argv[2]])' "$dir/inspect.json" "$1"
}

echo "→ booting two linked CHRs: $r1 and $r2"
for name in "$r1" "$r2"; do
	started="$started $name"
	# Its summary shows the generated password, so keep it out of the output. Errors go to stderr.
	# It ignores Ctrl-C: interrupted just after QEMU starts, it would leave a router that `remove`
	# does not know yet. The cleanup runs when the boot is done.
	(
		trap '' INT TERM
		qc start "$name" --channel stable --secure-login --add-network user --add-network "socket::$cable" >/dev/null
	)
	echo "  $name is up"
done
qc exec "$r1" "/ip/address/add address=198.51.100.1/30 interface=ether2"
qc exec "$r2" "/ip/address/add address=198.51.100.2/30 interface=ether2"

echo "→ Networka's inventory, from quickchr inspect"
agent_pid="$(SSH_AUTH_SOCK='' ssh-agent -s -a "$dir/agent" | sed -n 's/^SSH_AGENT_PID=\([0-9]*\).*/\1/p')"
mkdir -p "$dir/devices" "$dir/groups"
# These routers have a new host key every time, so leave ~/.ssh out of it.
printf 'general:\n  ssh_config_file: false\n  ssh_strict_host_key_checking: false\n' >"$dir/config.yml"
printf 'groups:\n  lab:\n    members: [r1, r2]\n' >"$dir/groups/lab.yml"
echo "devices:" >"$dir/devices/lab.yml"
for pair in "r1=$r1" "r2=$r2"; do
	qc inspect "${pair#*=}" >"$dir/inspect.json"
	SSH_AUTH_SOCK="$dir/agent" ssh-add -q "$(ssh_field privateKeyPath)"
	printf '  %s:\n    device_type: mikrotik_routeros\n    host: %s\n    port: %s\n    user: %s\n' \
		"${pair%%=*}" "$(ssh_field host)" "$(ssh_field port)" "$(ssh_field username)" >>"$dir/devices/lab.yml"
done
rm "$dir/inspect.json" # it holds the REST password
cat "$dir/devices/lab.yml"

echo "→ nw run: ask both routers for their version"
status=0
nw run lab ':put [/system/resource/get version]' >"$dir/out" || status=$?
cat "$dir/out"
for name in r1 r2; do
	grep -qF "OK [$name] Success" "$dir/out" || status=1
done
[ "$status" -eq 0 ] || { echo "✗ nw run did not get an answer from both routers" >&2; exit 1; }

cat >"$dir/link.yml" <<'EOF'
- name: r1 reaches r2
  device: r1
  check: ping
  params: { dest: 198.51.100.2, count: 3, interval_ms: 200 }
  expected: { reachable: true }
EOF
verdict pass --until-pass 30
echo "✓ the check passes on a working link"

echo "→ dropping r2's end of the cable; r1 keeps its carrier"
qc set "$r2" --link ether2=down
verdict fail
echo "✓ the same check fails with the cable out"

qc set "$r2" --link ether2=up
verdict pass --until-pass 30
echo "✓ cable back: the check passes again"
