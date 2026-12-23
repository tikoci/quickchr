# The secondary's LACP system ID during a primary fault, from examples/mlag --capture runs (#431).
#
# 7.26rc1 added "notify the MLAG peer when the device is about to reboot or shut down" and "fix
# the MLAG session staying connected when the peer stops sending heartbeats". Both change when
# the secondary stops offering the pair's shared LACP system ID and offers its own (the
# mlag-lacp-fallback ID). This reads the LACPDUs on each host's cable to the secondary
# (ether3 -> switch2) and on its cable to the primary (ether2 -> switch1), for the hung-primary
# and primary-reboot steps of a single-pair run, and prints, from the start of the step (the
# fault follows a lead-in of ten 100 ms probes, about 1 s). Times are on each capture's own
# clock (the QEMU of the host whose NIC it is): host1's and host2's columns can be a few hundred
# ms apart for the same moment, so compare across hosts only after aligning on shared frames.
#
#   primary quiet  the primary's last LACPDU on host1's ether2 before a silence of 1.5 s or more
#                  (a CHR keeps carrier while it is paused or rebooting, so this marks the fault)
#   own ID         the first LACPDU from the secondary that carries an actor ID other than the
#                  shared one; "-" if it never did within the step
#   shared again   the secondary's first LACPDU with the shared ID after that
#   hostN out/in   hostN's member to the secondary: the first LACPDU it sent without Sync, and
#                  the first one after that with Collecting and Distributing again
#   rejoin         the member between host1 and the primary once the primary is back: the
#                  primary's first LACPDU after its silence, its first that advertises Collecting
#                  and Distributing, and the first in which host1 advertises them after it had
#                  cleared them. These are advertised states, the first of each (not held); where
#                  the traffic went is in the ICMP frames, not here
#
# "-" means the capture ran to the step's end and the event did not happen in it; "-(to X)" that
# it stopped X s into the step with no event by then (an event that needs an earlier one which
# did not happen, such as shared again without an own ID, carries the earlier one's cell). "n/c" means the capture does not cover the
# step (no file, or no frames from before it or after its start), and
# "no base" that the secondary's and the primary's IDs before the step did not agree, so there is
# no shared ID to compare with. Only untagged LACPDUs with a well-formed Actor TLV are read; the
# lab sends no tagged ones, and any it found would be counted on stderr.
#
# Usage: python3 -I fallback-ids.py <run dir>...   (a dir with mlag.json and pcap/, as uploaded by CI)
import glob, json, os, re, struct, sys
from datetime import datetime

SYNC, COLLECTING, DISTRIBUTING = 0x08, 0x10, 0x20
QUIET = 1.5  # s: LACP fast rate sends every second; a longer silence is the primary gone
HOST_IP = {"host1": 1, "host2": 2}


def frames(path):
    with open(path, "rb") as fh:
        data = fh.read()
    if len(data) < 24:
        return
    magic = struct.unpack("<I", data[:4])[0]
    if magic not in (0xA1B2C3D4, 0xA1B23C4D, 0xD4C3B2A1, 0x4D3CB2A1):
        raise ValueError(f"{path}: not a pcap file")
    endian = "<" if magic in (0xA1B2C3D4, 0xA1B23C4D) else ">"
    nano = magic in (0xA1B23C4D, 0x4D3CB2A1)
    off = 24
    while off + 16 <= len(data):
        sec, frac, incl, _ = struct.unpack(endian + "IIII", data[off:off + 16])
        off += 16
        if off + incl > len(data):
            break  # a capture cut off mid-record (QEMU killed): drop the partial frame
        frame = data[off:off + incl]
        off += incl
        if len(frame) >= 14:
            yield sec + frac / (1e9 if nano else 1e6), frame


TAGGED_LACP = 0


def lacpdus(captured):
    """(t, actor system ID, actor state) for each untagged LACPDU (Slow Protocols subtype 1)."""
    global TAGGED_LACP
    out = []
    for t, fr in captured:
        kind = struct.unpack(">H", fr[12:14])[0]
        if kind == 0x8100 and len(fr) >= 18 and struct.unpack(">H", fr[16:18])[0] == 0x8809:
            TAGGED_LACP += 1  # not expected in this lab; counted, not parsed
            continue
        # subtype 1 (LACP), version, then the Actor TLV: type 1, length 20, system priority,
        # system, key, port priority, port, state, 3 reserved
        if kind != 0x8809 or len(fr) < 36 or fr[14] != 1 or fr[16] != 1 or fr[17] != 20:
            continue
        actor = fr[16:36]
        out.append((t, actor[4:10], actor[16]))
    return out


def host_macs(captured, host):
    """The host's own MACs: the source of every IPv4 frame from its address (its bond MAC is its LACP ID)."""
    macs = set()
    for _, fr in captured:
        t = struct.unpack(">H", fr[12:14])[0]
        if t == 0x8100 and len(fr) < 18:
            continue
        body = fr[18:] if t == 0x8100 else fr[14:]
        if (struct.unpack(">H", fr[16:18])[0] if t == 0x8100 else t) == 0x0800 and len(body) >= 16 \
                and body[12:15] == bytes([10, 0, 10]) and body[15] == HOST_IP[host]:
            macs.add(fr[6:12])
    return macs


def first(seq, pred, after):
    return next((x for x in seq if x[0] >= after and pred(x)), None)


def covers(captured, start):
    """A capture covers a step if it has frames from before the step and from after its start."""
    return any(t < start for t, _ in captured) and any(t >= start for t, _ in captured)


def horizon(captured):
    """The capture's last frame: nothing after it was observed."""
    return captured[-1][0] if captured else float("-inf")


def run(path):
    with open(os.path.join(path, "mlag.json")) as fh:
        record = json.load(fh)
    if record["options"].get("twoPair"):
        return record, None
    caps = {}
    for f in sorted(glob.glob(os.path.join(path, "pcap", "*.pcap"))):
        m = re.search(r"-(host\d)-(ether\d)-\d{8}T\d{6}Z\.pcap$", f)
        if m:
            caps.setdefault((m[1], m[2]), []).extend(frames(f))
    for k in caps:
        caps[k].sort(key=lambda x: x[0])
    own = {h: host_macs(caps.get((h, "ether2"), []) + caps.get((h, "ether3"), []), h) for h in HOST_IP}
    rows = []
    for s in record["steps"]:
        if not (s["name"].startswith("hung primary") or s["name"].startswith("reboot of the primary")):
            continue
        start = datetime.fromisoformat(s["startedAt"].replace("Z", "+00:00")).timestamp()
        end = start + s["windowMs"] / 1000
        keys = [(h, p) for h in HOST_IP for p in ("ether2", "ether3")]
        nc = {k: not covers(caps.get(k, []), start) for k in keys}
        hz = {k: horizon(caps.get(k, [])) for k in keys}

        def rel(x, key=("host1", "ether3")):
            """A time from the step's start; for no event, "-" only if the capture ran to the step's end."""
            if x:
                return f"{x[0] - start:.1f}"
            return "-" if hz[key] >= end else f"-(to {hz[key] - start:.1f})"

        carrying = lambda x: x[2] & COLLECTING and x[2] & DISTRIBUTING
        # The shared ID: what the secondary offered host1 just before the step, checked against
        # what the primary offered on host1's other cable (its own bond MAC, the pair's ID).
        to_secondary = [x for x in lacpdus(caps.get(("host1", "ether3"), [])) if x[1] not in own["host1"]]
        primary_all = [x for x in lacpdus(caps.get(("host1", "ether2"), [])) if x[1] not in own["host1"]]
        before_s = [x for x in to_secondary if start - 3 <= x[0] < start]
        before_p = [x for x in primary_all if start - 3 <= x[0] < start]
        shared = before_s[-1][1] if before_s and before_p and before_s[-1][1] == before_p[-1][1] else None
        if nc[("host1", "ether3")]:
            own_cell = back_cell = "n/c"
        elif shared is None:
            own_cell = back_cell = "no base"
        else:
            in_step = [x for x in to_secondary if start <= x[0] <= end]
            own_id = first(in_step, lambda x: x[1] != shared, start)
            back = first(in_step, lambda x: x[1] == shared, own_id[0]) if own_id else None
            own_cell = rel(own_id)
            back_cell = rel(back) if own_id else own_cell  # no own ID: nothing to return from, same cutoff

        if nc[("host1", "ether2")]:
            quiet_cell, rejoin_cell = "n/c", "n/c"
        else:
            k2 = ("host1", "ether2")
            primary = [x for x in primary_all if start - 2 <= x[0] <= end]
            quiet = next((a for a, b in zip(primary, primary[1:]) if b[0] - a[0] >= QUIET), None)
            if quiet is None and primary and min(hz[k2], end) - primary[-1][0] >= QUIET:
                quiet = primary[-1]  # silent to the end of what was observed: no return in the step
            returned = first(primary, lambda x: True, quiet[0] + QUIET) if quiet else None
            p_in = first(primary, carrying, quiet[0] + QUIET) if quiet else None
            # host1's own side of that member: cleared after the primary went quiet, and set again
            # only once the primary had come back (not a lead-in flap, nor the primary's own C+D)
            h1_to_primary = [x for x in lacpdus(caps.get(k2, [])) if x[1] in own["host1"] and start <= x[0] <= end]
            h_out = first(h1_to_primary, lambda x: not carrying(x), quiet[0]) if quiet else None
            h_in = first(h1_to_primary, carrying, max(h_out[0], returned[0])) if h_out and returned else None
            quiet_cell = rel(quiet, k2)
            rejoin_cell = f"{rel(returned, k2)}/{rel(p_in, k2)}/{rel(h_in, k2)}" if quiet else "/".join([quiet_cell] * 3)
        hosts = []
        for h in HOST_IP:
            if nc[(h, "ether3")]:
                hosts.append("n/c")
                continue
            mine = [x for x in lacpdus(caps.get((h, "ether3"), [])) if x[1] in own[h] and start <= x[0] <= end]
            out = first(mine, lambda x: not x[2] & SYNC, start)
            back_in = first(mine, carrying, out[0]) if out else None
            hosts.append(f"{rel(out, (h, 'ether3'))}/{rel(back_in, (h, 'ether3'))}")
        rows.append({
            "step": "hang" if s["name"].startswith("hung") else "reboot",
            "path": (s.get("path") or {}).get("txSwitch", "?"),
            "gap": f"{s['longestGapMs'] / 1000:.1f}",
            "quiet": quiet_cell,
            "own": own_cell,
            "shared": back_cell,
            "hosts": hosts,
            "rejoin": rejoin_cell,
        })
    return record, rows


def variant(o):
    v = [f for f, on in (("--lacp-strict", o.get("lacpStrict")), ("--lacp-fallback", o.get("lacpFallback")), ("--no-lacp-fallback", o.get("noLacpFallback"))) if on]
    return " ".join(v) or "defaults"


print("| Run | Build | Variant | Step | Stream via | Gap, s | Primary quiet | Own ID | Shared again | host1 out/in | host2 out/in | Rejoin: primary back/C+D, host1 C+D |")
print("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |")
for path in sys.argv[1:]:
    record, rows = run(path)
    if rows is None:
        print(f"{path}: two pairs, skipped", file=sys.stderr)
        continue
    build = (record.get("routeros") or "?").split(" ")[0]
    name = os.path.basename(os.path.normpath(path))
    if name.startswith("integration-results-"):  # a CI artifact: name it by its run ID
        name = os.path.basename(os.path.dirname(os.path.normpath(path)))
    for r in rows:
        print(f"| {name} | {build} | {variant(record['options'])} | {r['step']} | {r['path']} | {r['gap']} | {r['quiet']} | {r['own']} | {r['shared']} | {r['hosts'][0]} | {r['hosts'][1]} | {r['rejoin']} |")
if TAGGED_LACP:
    print(f"{TAGGED_LACP} VLAN-tagged LACPDUs skipped (not parsed)", file=sys.stderr)
