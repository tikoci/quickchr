# The secondary's LACP system ID during a primary fault, from examples/mlag --capture runs (#431).
#
# 7.26rc1 added "notify the MLAG peer when the device is about to reboot or shut down" and "fix
# the MLAG session staying connected when the peer stops sending heartbeats". Both change when
# the secondary stops offering the pair's shared LACP system ID and offers its own (the
# mlag-lacp-fallback ID). This reads the LACPDUs on each host's cable to the secondary
# (ether3 -> switch2) and on its cable to the primary (ether2 -> switch1), for the hung-primary
# and primary-reboot steps of a single-pair run, and prints, from the start of the step (the
# fault follows a lead-in of ten 100 ms probes, about 1 s):
#
#   primary quiet  the primary's last LACPDU on host1's ether2 before a silence of 1.5 s or more
#                  (a CHR keeps carrier while it is paused or rebooting, so this marks the fault)
#   own ID         the first LACPDU from the secondary that carries an actor ID other than the
#                  shared one; "-" if it never did within the step
#   shared again   the secondary's first LACPDU with the shared ID after that
#   hostN out/in   hostN's member to the secondary: the first LACPDU it sent without Sync, and
#                  the first one after that with Collecting and Distributing again
#   rejoin         the member between host1 and the primary once the primary is back: the first
#                  LACPDU in which the primary set Collecting and Distributing after its silence,
#                  and the first in which host1 did after it had cleared them. Whichever side
#                  starts first sends into a member the other is not yet collecting on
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


def lacpdus(captured):
    """(t, actor system ID, actor state) for each LACPDU (Slow Protocols subtype 1)."""
    out = []
    for t, fr in captured:
        if struct.unpack(">H", fr[12:14])[0] != 0x8809 or len(fr) < 34 or fr[14] != 1:
            continue
        actor = fr[16:36]  # TLV type, length, system priority, system, key, port priority, port, state
        out.append((t, actor[4:10], actor[16]))
    return out


def host_macs(captured, host):
    """The host's own MACs: the source of every IPv4 frame from its address (its bond MAC is its LACP ID)."""
    macs = set()
    for _, fr in captured:
        t = struct.unpack(">H", fr[12:14])[0]
        body = fr[18:] if t == 0x8100 else fr[14:]
        if (struct.unpack(">H", fr[16:18])[0] if t == 0x8100 else t) == 0x0800 and len(body) >= 16 \
                and body[12:15] == bytes([10, 0, 10]) and body[15] == HOST_IP[host]:
            macs.add(fr[6:12])
    return macs


def first(seq, pred, after):
    return next((x for x in seq if x[0] >= after and pred(x)), None)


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
        rel = lambda x: f"{x[0] - start:.1f}" if x else "-"
        to_secondary = [x for x in lacpdus(caps.get(("host1", "ether3"), [])) if x[1] not in own["host1"]]
        before = [x for x in to_secondary if start - 3 <= x[0] < start]
        shared = before[-1][1] if before else None
        in_step = [x for x in to_secondary if start <= x[0] <= end]
        own_id = first(in_step, lambda x: x[1] != shared, start) if shared else None
        back = first(in_step, lambda x: x[1] == shared, own_id[0]) if own_id else None
        primary = [x for x in lacpdus(caps.get(("host1", "ether2"), [])) if x[1] not in own["host1"] and start - 2 <= x[0] <= end]
        quiet = next((a for a, b in zip(primary, primary[1:]) if b[0] - a[0] >= QUIET), None)
        carrying = lambda x: x[2] & COLLECTING and x[2] & DISTRIBUTING
        p_in = first(primary, carrying, quiet[0] + QUIET) if quiet else None
        h1_to_primary = [x for x in lacpdus(caps.get(("host1", "ether2"), [])) if x[1] in own["host1"] and start <= x[0] <= end]
        h_out = first(h1_to_primary, lambda x: not carrying(x), start)
        h_in = first(h1_to_primary, carrying, h_out[0]) if h_out else None
        hosts = []
        for h in HOST_IP:
            mine = [x for x in lacpdus(caps.get((h, "ether3"), [])) if x[1] in own[h] and start <= x[0] <= end]
            out = first(mine, lambda x: not x[2] & SYNC, start)
            back_in = first(mine, lambda x: x[2] & COLLECTING and x[2] & DISTRIBUTING, out[0]) if out else None
            hosts.append(f"{rel(out)}/{rel(back_in)}")
        rows.append({
            "step": "hang" if s["name"].startswith("hung") else "reboot",
            "path": (s.get("path") or {}).get("txSwitch", "?"),
            "gap": f"{s['longestGapMs'] / 1000:.1f}",
            "quiet": rel(quiet),
            "own": rel(own_id),
            "shared": rel(back),
            "hosts": hosts,
            "rejoin": f"{rel(p_in)}/{rel(h_in)}",
        })
    return record, rows


def variant(o):
    v = [f for f, on in (("--lacp-strict", o.get("lacpStrict")), ("--no-lacp-fallback", o.get("noLacpFallback"))) if on]
    return " ".join(v) or "defaults"


print("| Run | Build | Variant | Step | Stream via | Gap, s | Primary quiet | Own ID | Shared again | host1 out/in | host2 out/in | Rejoin: primary/host1 |")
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
