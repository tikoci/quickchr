# When the returning switch-a2 first speaks LACP to pair B, and what becomes of the replies switch-b2
# sends it before that. For session.ts runs with a `peer` step and all-cables steps; needs the captures.
#
#   python3 -I rejoin.py <run dir>...
#
# "LACP" is switch-a2's first LACPDU on the inter-pair cable after its last cable came back, against the
# moment the pair's session opened. "Replies" are host2's, seen between the cables' return and the
# session: on the cable at switch-b2, at switch-a2's port, and leaving switch-a2 to host1 or its peer.
#
# The indented lines are about what is still lost after the session is back, in seconds from it. "In sync"
# and "passing" are the first LACPDUs with Synchronization, and with Collecting and Distributing too. Then,
# for each stream that crosses switch-a2: the record's gaps that end more than 0.4 s after the session, the
# pings in its groups of lost ones that start more than 0.4 s after it, and how many of those were replies
# seen only on host2's cable to switch-b2. The 0.4 s leaves out the gap that the session ends. If host1
# stopped pinging: when it resumed, and when answers to its ARP requests were on its cable from switch-a2.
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


SYNC, PASSING = 0x08, 0x38


def says(capture, bits, back, session, port, mine=True):
    """When a port, or with `mine` off the one across the cable from it, first says `bits` once the cables are back."""
    return next(t - session for t, f in capture
                if t >= back and is_lacp(f) and (f[6:12] == port) == mine and f[32] & bits == bits)


def pause(host1, to_a2, source, session):
    """host1's longest wait for its next ping to host2 once the session is back, if over 0.5 s, and the ARP answers in it."""
    me, host2 = bytes(map(int, source.split("."))), bytes((10, 0, 10, 2))
    sent = sorted(t - session for t, f in host1 if ping(f) and f[34] == 8 and f[26:30] == me and f[30:34] == host2)
    wait, start, end = max((b - a, a, b) for a, b in zip(sent, sent[1:]) if 0 < b < 4)
    if wait < 0.5:
        return ""
    answers = [t - session for t, f in to_a2 if f[12:14] == b"\x08\x06" and f[21] == 2 and f[28:32] == host2 and f[38:42] == me]
    return f"; host1 resumed at {end:.2f}, ARP answers at " + ", ".join(f"{t:.2f}" for t in answers if start < t <= end + 0.01)


for run in sys.argv[1:]:
    with open(f"{run}/mlag.json") as fh:
        record = json.load(fh)
    host1, to_a2 = [*frames(run, "host1", 2), *frames(run, "host1", 3)], list(frames(run, "host1", 3))
    marks = []
    for marker in record["markers"]:
        address = bytes(map(int, marker["address"].split(".")))
        seen = [t for t, f in host1 if f[12:14] == b"\x08\x06" and f[21] == 1 and f[38:42] == address]
        if seen:
            marks.append(marker["at"] / 1000 - min(seen))
    host1, to_a2 = ([(t + max(marks), f) for t, f in capture] for capture in (host1, to_a2))
    b2 = on_clock(host1, list(frames(run, "switch-b2", 3)))
    a2 = {ether: list(frames(run, "switch-a2", ether)) for ether in (2, 3, 4)}
    offset = on_clock(b2, a2[3])[0][0] - a2[3][0][0]
    start = {id(s): datetime.fromisoformat(s["startedAt"].replace("Z", "+00:00")).timestamp() for s in record["steps"]}
    # While switch-a2 boots with its other cables up (`peer`), switch-b2 and host1 are the only ones sending on them.
    peer = next(s for s in record["steps"] if s["kind"] == "peer")
    booting = (peer["resetMs"] / 1000 + 0.3, min(peer["portsMs"].values()) / 1000 - 0.2)
    [b2_port], [host1_port] = ({f[6:12] for t, f in capture if is_lacp(f) and booting[0] < t - start[id(peer)] < booting[1]}
                               for capture in (b2, to_a2))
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
        print(f"  switch-b2 in sync {says(b2, SYNC, back, session, b2_port):.2f}, passing {says(b2, PASSING, back, session, b2_port):.2f}, "
              f"switch-a2 passing {says(b2, PASSING, back, session, b2_port, False):.2f}; host1 passing {says(to_a2, PASSING, back, session, host1_port):.2f}")
        for stream in step["result"]["streams"]:
            if not stream["crossesA2"]:
                continue
            opened = step["result"]["noSessionMs"][1]
            gaps = [((g["from"] - opened) / 1000, (g["to"] - opened) / 1000) for g in stream["gaps"] if g["to"] and g["to"] > opened + 400]
            late = [x for x in stream["lost"] if x["from"] > opened + 400]
            replies = sum(x["pings"] for x in late if x["what"] == "reply" and x["seenOn"] == "h2-b2")
            print(f"  {stream['source']:9} gaps " + (", ".join(f"{a:.2f} to {b:.2f}" for a, b in gaps) or "none")
                  + (f"; lost {sum(x['pings'] for x in late)}, replies to switch-b2 {replies}" if late else "")
                  + pause(host1, to_a2, stream["source"], session))
