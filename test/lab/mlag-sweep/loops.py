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
# Usage: python3 -I loops.py <run dir>...   (a dir with mlag.json and pcap/, as uploaded by CI)
# Prints one line per run and one per event, with the step the event fell in.
import glob, json, os, re, struct, sys
from datetime import datetime, timezone

WINDOW = 0.05  # s: a copy that comes back later than this is not counted as the same frame
SKIP_TYPES = {0x8809, 0x88CC}  # LACP and LLDP are per-port, never forwarded


def frames(path):
    with open(path, "rb") as fh:
        data = fh.read()
    if len(data) < 24:
        return
    magic = struct.unpack("<I", data[:4])[0]
    endian = "<" if magic in (0xA1B2C3D4, 0xA1B23C4D) else ">"
    nano = magic in (0xA1B23C4D, 0x4D3CB2A1)
    off = 24
    while off + 16 <= len(data):
        sec, frac, incl, _ = struct.unpack(endian + "IIII", data[off:off + 16])
        off += 16
        yield sec + frac / (1e9 if nano else 1e6), data[off:off + incl]
        off += incl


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
    record = json.load(open(os.path.join(path, "mlag.json")))
    caps = {}
    for f in sorted(glob.glob(os.path.join(path, "pcap", "*.pcap"))):
        m = re.search(r"-(switch\d|switch-[ab]\d|host\d)-(ether\d)-\d{8}T\d{6}Z\.pcap$", f)
        caps.setdefault((m[1], m[2]), []).extend(frames(f))
    # A host's own MACs: the source of every IPv4 frame from its address. That is the bond MAC
    # and each member's port MAC, since RouterOS sends discovery (MNDP, CDP) on each member.
    host_macs = {}
    for n in (1, 2):
        for t, fr in caps.get((f"host{n}", "ether2"), []) + caps.get((f"host{n}", "ether3"), []):
            if ethertype(fr) == 0x0800 and untag(fr)[26:30] == bytes([10, 0, 10, n]):
                host_macs.setdefault(f"host{n}", set()).add(fr[6:12])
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
        return name

    events = []
    for host in ("host1", "host2"):
        a = caps.get((host, "ether2"), [])
        b = caps.get((host, "ether3"), [])
        index = {}
        for t, fr in b:
            if ethertype(fr) in SKIP_TYPES:
                continue
            index.setdefault(fr, []).append(t)
        for t, fr in a:
            if ethertype(fr) in SKIP_TYPES or fr not in index:
                continue
            for t2 in index[fr]:
                if abs(t2 - t) <= WINDOW:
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
                        "lagMs": round(abs(t2 - t) * 1000, 1),
                        "frame": untag(fr),
                    })
    # Trace each copy across the peer link: the untagged bytes on either switch's ether2. Matched
    # on content only: switch1's capture clock runs behind after the hung-primary step.
    peer = {}
    for (sw, port), captured in caps.items():
        if not sw.startswith("switch") or port != "ether2":
            continue
        for t, fr in captured:
            peer.setdefault(untag(fr), set()).add(sw)
    for e in events:
        e["peerLink"] = sorted(peer.get(e["frame"], ()))
    # Coverage: the flood frames (broadcast or multicast, not LACP/LLDP) each host sent per step.
    # A loop needs one: the ping stream is known unicast and is never flooded.
    floods = {}
    for host in ("host1", "host2"):
        for port in ("ether2", "ether3"):
            for t, fr in caps.get((host, port), []):
                if fr[0] & 1 and fr[6:12] in host_macs.get(host, set()) and ethertype(fr) not in SKIP_TYPES:
                    floods[step_at(t)] = floods.get(step_at(t), 0) + 1
    return record, events, floods, step_at


def main():
    total = {}
    flood_total = {}
    for path in sys.argv[1:]:
        record, events, floods, step_at = run(path)
        opts = record["options"]
        variant = " ".join(filter(None, [
            "--two-pair" if opts.get("twoPair") else "",
            "--flood" if opts.get("flood") else "",
            "--lacp-strict" if opts["lacpStrict"] else "",
            "--no-lacp-fallback" if opts["noLacpFallback"] else "",
            f"--mlag-init-delay {opts['mlagInitDelaySeconds']}s" if opts["mlagInitDelaySeconds"] else "",
        ])) or "defaults"
        build = (record["routeros"] or "?").split(" ")[0]
        reboot = next((s for s in record["steps"] if s["name"] == "reboot of the primary"), None)
        broken = reboot is not None and (reboot.get("settled") is False or not reboot.get("recovered"))
        total.setdefault((build, variant), []).append(len(events))
        for step, n in floods.items():
            flood_total.setdefault(build, {}).setdefault(re.sub(r"\b(switch\d|primary|secondary)\b", "X", step), []).append(n)
        print(f"## {path}: {build} {variant}, reboot {'BROKEN' if broken else 'whole'}, {len(events)} event(s)")
        for e in sorted(events, key=lambda e: e["t"]):
            print(f"  {datetime.fromtimestamp(e['t'], timezone.utc).strftime('%H:%M:%S.%f')[:-3]} {e['host']} {e['kind']:15} {e['what']:34} "
                  f"src {e['src']} via {e['returnedVia'] or '-':7} +{e['lagMs']} ms peer link {'+'.join(e['peerLink']) or 'not seen'}  [{step_at(e['t'])}]")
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
