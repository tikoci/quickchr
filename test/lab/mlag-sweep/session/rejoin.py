# When the returning switch-a2 first speaks LACP to pair B, and what becomes of the replies switch-b2
# sends it before that. For session.ts runs with a `peer` step and all-cables steps; needs the captures.
#
#   python3 -I rejoin.py <run dir>...
#
# "LACP" is switch-a2's first LACPDU on the inter-pair cable after its last cable came back, against the
# moment the pair's session opened. "Replies" are host2's, seen between the cables' return and the
# session: on the cable at switch-b2, at switch-a2's port, and leaving switch-a2 to host1 or its peer.
import glob, json, re, statistics, struct, sys
from datetime import datetime


def frames(run, role, ether):
    path = max(glob.glob(f"{run}/pcap/*-{role}-ether{ether}-*.pcap"))
    with open(path, "rb") as fh:
        data = fh.read()
    at = 24
    while at + 16 <= len(data):
        sec, micros, size, _ = struct.unpack("<IIII", data[at:at + 16])
        at += 16
        yield sec + micros / 1e6, data[at:at + size]
        at += size


def ping(frame):
    """An ICMP frame's addresses, type, ID and sequence, whatever its tag."""
    if frame[12:14] == b"\x81\x00":
        frame = frame[:12] + frame[16:]
    return frame[26:42] if len(frame) >= 42 and frame[12:14] == b"\x08\x00" and frame[23] == 1 else None


def on_clock(reference, other):
    """`other` moved onto `reference`'s clock, by the pings in both. Each QEMU stamps with its own."""
    first = [{}, {}]
    for seen, capture in zip(first, (reference, other)):
        for t, frame in capture:
            if ping(frame):
                seen.setdefault(ping(frame), t)
    shift = statistics.median(first[0][k] - first[1][k] for k in first[0] if k in first[1])
    return [(t + shift, frame) for t, frame in other]


def is_lacp(frame):
    return frame[12:14] == b"\x88\x09" and frame[14] == 1


for run in sys.argv[1:]:
    with open(f"{run}/mlag.json") as fh:
        record = json.load(fh)
    host1 = [*frames(run, "host1", 2), *frames(run, "host1", 3)]
    marks = []
    for marker in record["markers"]:
        address = bytes(map(int, marker["address"].split(".")))
        seen = [t for t, f in host1 if f[12:14] == b"\x08\x06" and f[21] == 1 and f[38:42] == address]
        if seen:
            marks.append(marker["at"] / 1000 - min(seen))
    host1 = [(t + max(marks), f) for t, f in host1]
    b2 = on_clock(host1, list(frames(run, "switch-b2", 3)))
    a2 = {ether: list(frames(run, "switch-a2", ether)) for ether in (2, 3, 4)}
    offset = on_clock(b2, a2[3])[0][0] - a2[3][0][0]
    start = {id(s): datetime.fromisoformat(s["startedAt"].replace("Z", "+00:00")).timestamp() for s in record["steps"]}
    # While switch-a2 boots with that cable up (`peer`), switch-b2 is the only one sending on it.
    peer = next(s for s in record["steps"] if s["kind"] == "peer")
    booting = (peer["resetMs"] / 1000 + 0.3, min(peer["portsMs"].values()) / 1000 - 0.2)
    [b2_port] = {f[6:12] for t, f in b2 if is_lacp(f) and booting[0] < t - start[id(peer)] < booting[1]}
    for step in record["steps"]:
        if not step["kind"].startswith("all"):
            continue
        back = max(*step["portsMs"].values(), *step["cablesUpMs"].values()) / 1000 + start[id(step)]
        session = step["result"]["noSessionMs"][1] / 1000 + start[id(step)]
        first = min(t for t, f in b2 if is_lacp(f) and f[6:12] != b2_port and t >= back - 0.1)
        sent = {ping(f) for t, f in b2 if back <= t < session and ping(f) and f[34] == 0 and f[29] == 2}
        reached = {ping(f) for t, f in a2[3] if back <= t + offset < session + 0.1}
        out = {ping(f) for ether in (2, 4) for _, f in a2[ether]}
        print(f"{re.split('/', run.rstrip('/'))[-1]:20} {step['kind']:9} cables back {back - start[id(step)]:4.1f}, session {session - start[id(step)]:4.1f}, "
              f"LACP {first - session:+.2f} s from the session; replies sent to switch-a2 {len(sent):3}, reached it {len(sent & reached):3}, left it {len(sent & out)}")
