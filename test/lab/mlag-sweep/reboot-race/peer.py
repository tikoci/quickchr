# The MLAG exchange on switch1's peer port right after each reboot, from a reboot-race run
# directory (race.json plus caps/): every frame that is not the 36-byte acknowledgement.
# Usage: python3 -I peer.py <run dir>...
import json, re, subprocess, sys, glob
from datetime import datetime
for run in sys.argv[1:]:
    with open(f"{run}/race.json") as fh:
        race = json.load(fh)
    owner = {v.lower(): r for r, d in race["base"]["macs"].items() for v in d.values()}
    pk = []
    for path in sorted(glob.glob(f"{run}/caps/*-switch1-ether2-*.pcap")):
        out = subprocess.run(["tcpdump", "-nn", "-tt", "-e", "-r", path, "ether proto 0x88b5"], capture_output=True, text=True).stdout
        for line in out.splitlines():
            m = re.match(r"^(\d+\.\d+) (\S+) > .*length (\d+)", line)
            if m: pk.append((float(m[1]), owner.get(m[2].lower(), m[2]), int(m[3])))
    pk.sort()
    print(f"## {run}")
    for r in race["races"]:
        t0 = datetime.fromisoformat(r["startedAt"].replace("Z", "+00:00")).timestamp()
        # The session resumes at switch1's first frame after the reboot request that follows
        # more than 2 s of silence from switch1 (startedAt is logged just before the request,
        # and switch1 keeps sending until it shuts down, about a second later).
        after = [p for p in pk if p[0] > t0]
        s1 = [p[0] for p in pk if p[1] == "switch1"]
        resume = next((t for k, t in enumerate(s1) if t > t0 and k > 0 and t - s1[k - 1] > 2), None)
        if resume is None: print(f"  reboot {r['i']}: no resume found"); continue
        burst = [f"{'s1' if w=='switch1' else 's2'}:{n}" for t, w, n in after if resume - 0.3 <= t <= resume + 2 and n != 36]
        print(f"  reboot {r['i']:2} {'BROKEN' if r['broken'] else 'ok    '} stream={'y' if r['stream'] else 'n'}  resumed {resume - t0:5.1f}s  {' '.join(burst)}")
