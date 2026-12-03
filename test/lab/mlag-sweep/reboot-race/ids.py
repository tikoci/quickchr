# Per reboot, from a reboot-race run directory (race.json plus caps/): every LACP actor system ID
# switch1 sent the hosts and every ID in its per-bond records on the peer link (TLV 0x0024,
# "...3106 <mac>") until the next reboot, flagging any that is not one of its bond MACs.
# Usage: python3 -I ids.py <run dir>...
import json, re, subprocess, sys, glob
from datetime import datetime
for run in sys.argv[1:]:
    with open(f"{run}/race.json") as fh:
        race = json.load(fh)
    m1 = {k: v.lower() for k, v in race["base"]["macs"]["switch1"].items()}
    real = {m1["host1"], m1["host2"]}
    def dump(port, expr, as_hex=False):
        out = []
        for path in sorted(glob.glob(f"{run}/caps/*-switch1-{port}-*.pcap")):
            args = ["tcpdump", "-nn", "-tt", "-e", "-r", path, expr] + (["-x"] if as_hex else ["-v"])
            out.append(subprocess.run(args, capture_output=True, text=True).stdout)
        return "\n".join(out)
    lacp = []  # (t, actor)
    for port in ("ether3", "ether4"):
        cur = None
        for line in dump(port, f"ether proto 0x8809 and ether src {m1[port]}").splitlines():
            m = re.match(r"^(\d+\.\d+) ", line)
            if m: cur = float(m[1]); continue
            s = re.search(r"Actor Information|System (\S+),", line)
            if cur is not None and s and s[1]:
                lacp.append((cur, s[1].lower())); cur = None
    peer = []  # (t, hex payload)
    t = None; buf = ""
    for line in dump("ether2", f"ether proto 0x88b5 and ether src {m1['bridge']}", True).splitlines() + ["9.9 end"]:
        m = re.match(r"^(\d+\.\d+) ", line)
        if m:
            if t is not None: peer.append((t, buf))
            t = float(m[1]); buf = ""
        elif t is not None: buf += "".join(line.split()[1:])
    print(f"## {run} ({race['routeros']}); real bond IDs {', '.join(sorted(real))}")
    starts = [datetime.fromisoformat(r["startedAt"].replace("Z", "+00:00")).timestamp() for r in race["races"]]
    for k, r in enumerate(race["races"]):
        t0 = starts[k]
        # up to the next reboot request (after a broken one that includes its power cycle)
        end = starts[k + 1] if k + 1 < len(starts) else t0 + 600
        ids = sorted({a for ts, a in lacp if t0 < ts < end})
        recs = sorted({":".join(h[i:i+2] for i in range(0, 12, 2)) for ts, p in peer if t0 < ts < end
                       for h in re.findall(r"00244d32[0-9a-f]{0,80}?3106([0-9a-f]{12})", p)})
        odd = [x for x in ids + recs if x not in real]
        print(f"  reboot {r['i']:2} {'BROKEN' if r['broken'] else 'ok    '} LACP actor IDs: {' '.join(ids) or '-'} | peer ID records: {' '.join(recs) or '-'}{'  <-- not a bond MAC: ' + ' '.join(sorted(set(odd))) if odd else ''}")
