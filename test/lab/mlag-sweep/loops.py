# Frames looped back to a dual-connected bond, from examples/mlag --capture runs (#345, #387).
#
# A host's bond sends each frame on one member only, so the same frame seen on BOTH of a host's
# cable captures within WINDOW means a switch delivered a second copy:
#   - "back at sender": a frame the host sent (its own source MAC) came back on its other member;
#   - "twice at a host": a frame from anyone else reached the host on both members.
# That is narrowin's Finding 1 ("an MLAG peer sends frames from the peer link back out a
# dual-connected MLAG bond"). Each copy is traced to the switch that sent it and, where the
# peer-link capture has it, to the peer-link crossing (VLAN 10 tagged, so compared untagged).
#
# Usage: python3 -I loops.py [--tsv | --json] <run dir>...   (a dir with mlag.json and pcap/, as uploaded by CI)
# Prints one line per run and one per event, with the step the event fell in. --tsv prints one
# row per run instead (loops.tsv), its last column "step: back at sender + twice at a host".
# --json prints one document per run, for session/measure.ts: every event with its time on the
# host's capture clock, and the flood streams' counts.
import glob, json, os, re, struct, sys
from datetime import datetime, timezone

WINDOW = 0.05  # s: a copy that comes back later than this is not counted as the same frame
# Capture clocks: each NIC's pcap is stamped by its own QEMU, and the repo measured boot-time
# captures lagging host time by up to about 1 s, so an event this close to a step boundary may
# belong to the step on the other side of it.
BOUNDARY = 1.5
# Each host's addresses (examples/mlag): host1 also has alt1..alt3 (10.0.10.4-6) in --two-pair.
HOST_OF_IP = {1: "host1", 2: "host2", 4: "host1", 5: "host1", 6: "host1"}
# host1's --flood streams: broadcast and unknown-unicast pings.
FLOOD_DST = {bytes([10, 0, 10, 255]), bytes([10, 0, 10, 99])}
SKIP_TYPES = {0x8809, 0x88CC}  # LACP and LLDP are per-port, never forwarded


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


def ethertype(frame):
    t = struct.unpack(">H", frame[12:14])[0]
    return struct.unpack(">H", frame[16:18])[0] if t == 0x8100 else t


def untag(frame):
    return frame[:12] + frame[16:] if struct.unpack(">H", frame[12:14])[0] == 0x8100 else frame


def mac(b):
    return ":".join(f"{x:02x}" for x in b)


def describe(frame):
    t = ethertype(frame)
    body = untag(frame)[14:]
    if t == 0x0806:
        return "ARP " + ("request" if body[7] == 1 else "reply")
    if t == 0x0800:
        proto = body[9]
        src = ".".join(map(str, body[12:16]))
        dst = ".".join(map(str, body[16:20]))
        if proto == 1:
            kind = {8: "echo request", 0: "echo reply"}.get(body[(body[0] & 15) * 4], "ICMP")
            return f"ICMP {kind} {src}>{dst}"
        if proto == 17:
            port = struct.unpack(">H", body[(body[0] & 15) * 4 + 2:(body[0] & 15) * 4 + 4])[0]
            return f"UDP {src}>{dst}:{port}" + (" (MNDP)" if port == 5678 else "")
        return f"IPv4 proto {proto} {src}>{dst}"
    if t == 0x86DD:
        return "IPv6 " + ("multicast" if frame[0] & 1 else "unicast")
    if t < 0x600:
        return "802.3 (CDP)" if frame[0:6] == bytes.fromhex("01000ccccccc") else "802.3"
    return f"ethertype 0x{t:04x}"


def run(path):
    with open(os.path.join(path, "mlag.json")) as fh:
        record = json.load(fh)
    caps = {}
    for f in sorted(glob.glob(os.path.join(path, "pcap", "*.pcap"))):
        m = re.search(r"-(switch\d|switch-[ab]\d|host\d)-(ether\d)-\d{8}T\d{6}Z\.pcap$", f)
        if not m:
            continue  # not one of the lab's capture files
        caps.setdefault((m[1], m[2]), []).extend(frames(f))
    # A host's own MACs: the source of every IPv4 frame from one of its addresses, seen on its
    # own cables. That is the bond MAC, each member's port MAC (RouterOS sends discovery, MNDP
    # and CDP, on each member) and host1's alt sources.
    host_macs = {}
    for host in ("host1", "host2"):
        for t, fr in caps.get((host, "ether2"), []) + caps.get((host, "ether3"), []):
            u = untag(fr)
            if ethertype(fr) == 0x0800 and len(u) >= 30 and u[26:29] == bytes([10, 0, 10]) and HOST_OF_IP.get(u[29]) == host:
                host_macs.setdefault(host, set()).add(fr[6:12])
    # Which switch is at the far end of each host cable (examples/mlag CABLES).
    if record["options"].get("twoPair"):
        switch_of = {("host1", "ether2"): "switch-a1", ("host1", "ether3"): "switch-a2",
                     ("host2", "ether2"): "switch-b1", ("host2", "ether3"): "switch-b2"}
    else:
        switch_of = {(h, "ether2"): "switch1" for h in ("host1", "host2")} | {(h, "ether3"): "switch2" for h in ("host1", "host2")}
    steps = [(datetime.fromisoformat(s["startedAt"].replace("Z", "+00:00")).timestamp(), s) for s in record["steps"]]

    def step_at(t):
        name = "setup"
        for start, s in steps:
            if t >= start:
                name = s["name"] if t <= start + s["windowMs"] / 1000 + 1 else f"after: {s['name']}"
        near = any(abs(t - start) < BOUNDARY or abs(t - (start + s["windowMs"] / 1000)) < BOUNDARY for start, s in steps)
        return f"{name} (within {BOUNDARY} s of a step boundary)" if near else name

    events = []
    for host in ("host1", "host2"):
        a = caps.get((host, "ether2"), [])
        b = caps.get((host, "ether3"), [])
        # Pair each copy on ether2 with at most one copy on ether3 (the nearest unused one within
        # WINDOW), so a frame repeated on one member counts once per extra copy, not per pair.
        index = {}
        for t, fr in b:
            if ethertype(fr) in SKIP_TYPES:
                continue
            index.setdefault(fr, []).append(t)
        used = set()
        for t, fr in a:
            if ethertype(fr) in SKIP_TYPES or fr not in index:
                continue
            candidates = [(abs(t2 - t), i, t2) for i, t2 in enumerate(index[fr]) if (fr, i) not in used and abs(t2 - t) <= WINDOW]
            if candidates:
                _, i, t2 = min(candidates)
                used.add((fr, i))
                first, second = ("ether2", "ether3") if t <= t2 else ("ether3", "ether2")
                own = fr[6:12] in host_macs.get(host, set())
                events.append({
                    "t": min(t, t2),
                    "host": host,
                    "kind": "back at sender" if own else "twice at a host",
                    "what": describe(fr),
                    "src": mac(fr[6:12]),
                    "dst": mac(fr[0:6]),
                    # Back at sender: the later copy is the return. Twice: either copy may be the extra.
                    "returnedVia": switch_of[(host, second)] if own else None,
                    # Between the two copies at the host; says nothing about the peer link.
                    "lagMs": round(abs(t2 - t) * 1000, 1),
                    "frame": untag(fr),
                })
    # Whether the frame crossed a peer link: the same untagged bytes in a switch's ether2
    # capture. Matched on content, not time: a switch's capture clock falls behind across a
    # pause (the hang step) and lags at boot. So only a frame whose bytes are unique on the
    # host's cables (two copies: the event itself) is attributed; a repeated frame (CDP's
    # content doesn't change) could match a crossing from another time and is "ambiguous".
    peer = {}
    for (sw, port), captured in caps.items():
        if not sw.startswith("switch") or port != "ether2":
            continue
        for t, fr in captured:
            peer.setdefault(untag(fr), set()).add(sw)
    seen = {}
    for host in ("host1", "host2"):
        for port in ("ether2", "ether3"):
            for t, fr in caps.get((host, port), []):
                seen.setdefault((host, untag(fr)), 0)
                seen[(host, untag(fr))] += 1
    for e in events:
        e["peerLink"] = sorted(peer.get(e["frame"], ())) if seen.get((e["host"], e["frame"]), 0) <= 2 else ["ambiguous"]
    # Coverage: the frames each host sent that a switch floods (broadcast or multicast, not
    # LACP/LLDP, and --flood's unknown-unicast pings), per step. A loop needs one: the ping
    # stream is known unicast and is never flooded. Counted once per distinct frame, so a copy
    # that came back on the other member isn't counted as a second send.
    floods = {}
    counted = set()
    for host in ("host1", "host2"):
        for port in ("ether2", "ether3"):
            for t, fr in sorted(caps.get((host, port), []), key=lambda x: x[0]):
                if fr[6:12] not in host_macs.get(host, set()) or ethertype(fr) in SKIP_TYPES:
                    continue
                u = untag(fr)
                flooded = fr[0] & 1 or (ethertype(fr) == 0x0800 and len(u) >= 34 and u[30:34] in FLOOD_DST)
                if not flooded or (host, u) in counted:
                    continue
                counted.add((host, u))
                step = re.sub(r" \(within .*\)$", "", step_at(t))
                floods[step] = floods.get(step, 0) + 1
    # --flood's two streams as they reached the wire: distinct ICMP echo requests from host1 to
    # each flood address. A stream that never got out (a ping sent through an interface with no
    # ARP entry for .99 sends ARP requests instead) shows as 0, and the run had one stream only.
    streams = {".255": 0, ".99": 0}
    for u in {untag(fr) for _, fr in caps.get(("host1", "ether2"), []) + caps.get(("host1", "ether3"), [])}:
        if ethertype(u) == 0x0800 and len(u) >= 35 and u[23] == 1 and u[34] == 8 and u[30:34] in FLOOD_DST:
            streams["." + str(u[33])] += 1
    return record, events, floods, step_at, streams


def main():
    if "--json" in sys.argv[1:]:
        for path in [a for a in sys.argv[1:] if a != "--json"]:
            _, events, _, _, streams = run(path)
            print(json.dumps({"events": [{k: v for k, v in e.items() if k != "frame"} for e in events], "streams": streams}))
        return
    tsv = "--tsv" in sys.argv[1:]
    if tsv:
        print("run", "build", "options", "back at sender", "twice at a host", "broadcast pings", "unknown-unicast pings", "where", sep="\t")
    total = {}
    flood_total = {}
    for path in [a for a in sys.argv[1:] if a != "--tsv"]:
        record, events, floods, step_at, streams = run(path)
        opts = record["options"]
        variant = " ".join(filter(None, [
            "--two-pair" if opts.get("twoPair") else "",
            "--flood" if opts.get("flood") else "",
            "--lacp-strict" if opts["lacpStrict"] else "",
            "--lacp-fallback" if opts.get("lacpFallback") else "",
            "--no-lacp-fallback" if opts["noLacpFallback"] else "",
            f"--mlag-init-delay {opts['mlagInitDelaySeconds']}s" if opts["mlagInitDelaySeconds"] else "",
        ])) or "defaults"
        build = (record["routeros"] or "?").split(" ")[0]
        if tsv:
            where = {}
            for e in sorted(events, key=lambda e: e["t"]):
                step = re.sub(r" \(within .*\)$", "", step_at(e["t"]))
                where.setdefault(step, {"back at sender": 0, "twice at a host": 0})[e["kind"]] += 1
            kinds = [e["kind"] for e in events]
            print(path, build, variant, kinds.count("back at sender"), kinds.count("twice at a host"),
                  *(streams.values() if opts.get("flood") else ("-", "-")),
                  "; ".join(f"{step}: {n['back at sender']}+{n['twice at a host']}" for step, n in where.items()) or "-", sep="\t")
            continue
        # Any reboot step (single pair: "reboot of the primary"; two pairs: each pair-A reboot)
        # whose lab was not whole at its deadline, or whose stream was still down.
        broken = any(s.get("settled") is False or not s.get("recovered")
                     for s in record["steps"] if s["name"].startswith("reboot of"))
        total.setdefault((build, variant), []).append(len(events))
        for step, n in floods.items():
            flood_total.setdefault(build, {}).setdefault(re.sub(r"\b(switch\d|primary|secondary)\b", "X", step), []).append(n)
        wire = f", flood on the wire: {streams['.255']} broadcast, {streams['.99']} unknown-unicast" if opts.get("flood") else ""
        print(f"## {path}: {build} {variant}, reboot {'BROKEN' if broken else 'whole'}, {len(events)} event(s){wire}")
        for e in sorted(events, key=lambda e: e["t"]):
            print(f"  {datetime.fromtimestamp(e['t'], timezone.utc).strftime('%H:%M:%S.%f')[:-3]} {e['host']} {e['kind']:15} {e['what']:34} "
                  f"src {e['src']} via {e['returnedVia'] or '-':7} +{e['lagMs']} ms peer link {'+'.join(e['peerLink']) or 'not seen'}  [{step_at(e['t'])}]")
    if tsv:
        return
    print("\n## Events per run")
    for (build, variant), counts in sorted(total.items()):
        print(f"  {build:10} {variant:28} {counts}")
    print("\n## Flood frames the hosts sent, per step (sum over runs, runs)")
    for build, steps in sorted(flood_total.items()):
        print(f"  {build}")
        for step, counts in steps.items():
            print(f"    {step:48} {sum(counts):5} in {len(counts)} runs")


if __name__ == "__main__":
    main()
