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
register_cleanup "$r1"
register_cleanup "$r2"
clean_up() {
	_qc_cleanup
	qc networks sockets remove "$cable" >/dev/null 2>&1 || true
	SSH_AUTH_SOCK="$dir/agent" SSH_AGENT_PID="${agent_pid:-}" ssh-agent -k >/dev/null 2>&1 || true
	rm -rf "$dir"
}
trap clean_up EXIT
trap 'exit 130' INT TERM

# What uv downloads, Networka and Python itself if there is none, stays in the temporary directory.
private() {
	env HOME="$dir" UV_CACHE_DIR="$dir/uv" UV_PYTHON_INSTALL_DIR="$dir/python" SSH_AUTH_SOCK="$dir/agent" NO_COLOR=1 "$@"
}
nw() {
	private uvx -q --python '>=3.12' --from "$networka" nw "$@" --config "$dir"
}
# ssh_field <key>: one value of the descriptor's SSH service (host, port, username, privateKeyPath).
ssh_field() {
	private uv run -q --no-project python -c 'import json, sys
ssh = json.load(open(sys.argv[1]))["services"]["ssh"]
print({**ssh, **ssh["auth"]}[sys.argv[2]])' "$dir/inspect.json" "$1"
}

echo "→ booting two linked CHRs: $r1 and $r2"
for name in "$r1" "$r2"; do
	qc start "$name" --channel stable --secure-login --add-network user --add-network "socket::$cable"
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
nw run lab ':put [/system/resource/get version]'

cat >"$dir/link.yml" <<'EOF'
- name: r1 reaches r2
  device: r1
  check: ping
  params: { dest: 198.51.100.2, count: 3, interval_ms: 200 }
  expected: { reachable: true }
EOF
echo "→ nw intent: the link works"
nw intent run "$dir/link.yml" --until-pass 30

echo "→ dropping r2's end of the cable; the same check must fail"
qc set "$r2" --link ether2=down
# 1 = a check failed. 2 would mean that Networka could not read something, which proves nothing.
status=0
nw intent run "$dir/link.yml" || status=$?
[ "$status" -eq 1 ] || { echo "✗ expected exit status 1, got $status" >&2; exit 1; }

qc set "$r2" --link ether2=up
echo "→ cable back; nw intent waits until the check passes again"
nw intent run "$dir/link.yml" --until-pass 30
echo "✓ Networka saw the link work, break and come back"
