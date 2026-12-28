# MLAG with RSTP or MSTP and an access switch: 7.26rc2 against 7.26rc4

Issue: [#432](https://github.com/tikoci/quickchr/issues/432). `examples/mlag` runs with spanning
tree off, so it can't see an STP fix. 7.26rc4 (2026-12-22) has three, plus a new default
([274744 #114](https://forum.mikrotik.com/t/ros-mlag-use-cases-known-issues-and-fixes/274744/114)).
This lab puts an access switch below the pair and reads the BPDUs on its uplink cables. The first runs
used RSTP; [the same with MSTP](#mstp) followed.

The baseline is 7.26rc2: 7.26rc3 is not on MikroTik's download server. The same change's effect
with spanning tree off is in
[`../mlag-sweep/REPORT.md`](../mlag-sweep/REPORT.md#726rc4-with-spanning-tree-off-432).

## What it found

| MikroTik's summary | 7.26rc2 | 7.26rc4 | Verdict |
| --- | --- | --- | --- |
| The pair never agreed to a root access switch, so its uplink stayed `designated-port forwarding=false` | Not forwarding in the 45 s after MLAG connected, 6 of 6 | Forwards, 6 of 6 | **Fixed** |
| The pair's STP port ID changed across teardown and rejoin | Changed in all 12 primary reboots; uplink blocked 5.5–18.5 s | One ID (`0x8402`) in all 24 reboots; uplink never blocked | **Fixed** |
| The survivor dropped the pair's ID and advertised itself as root while the primary rebooted | With fallback on, 6 of 6 | None of 12 | **Fixed** |
| `mlag-lacp-fallback` now defaults to `no` for new bridges; old ones keep `yes`, now shown in the export | `yes` | As described | **Confirmed** |

"Reboots" are the pair-as-root steps: two kinds, both fallback settings, three runs each.

The table is for RSTP. **[With MSTP](#mstp) all three STP fixes hold too**, with and without MSTIs.

1. **With the access switch as root, the pair now answers.** On 7.26rc2 the access switch sent
   27–28 proposals while the lab was set up and the pair sent no agreement. On 7.26rc4 it
   sent 2, got 2–3 agreements, and forwarded. After the access switch rebooted, and after both uplink
   cables were pulled and put back, 7.26rc2 still had the uplink blocked when the step gave up
   (75–79 s of readings, 12 of 12). On 7.26rc4 traffic was back about 3.5 s after the cables (3.4–4.3 s,
   but for one stream in one run at 0.1 s). On 7.26rc2 pulling and
   returning one of the two cables did unblock the uplink (6 of 6: three at the pull, three
   after the cable was back). That fits sirbryan's hardware result (#97, test 4), where a member
   flap cleared it.
2. **With the pair as root, the primary's return no longer blocks the uplink.** With the ports
   dropped the way hardware drops them, 7.26rc2 lost 5.6–9.5 s. In five of the six runs that was
   when MLAG reconnected, about 16 s after the request, and the pair's port ID on the wire went
   to `0x87d1`–`0x87d3`. In the sixth it was at the reboot itself. On 7.26rc4 the same reboot
   lost 0.0–1.5 s. This is the fault from sirbryan's CRS318 test 3 and mischa01101's CHR
   version of it (#84).
3. **A secondary reboot improved too**, though no summary names it. With ports dropped: 0.4–10.5 s
   on 7.26rc2, 0.0–0.4 s on 7.26rc4. With carrier kept: 6.3–12.2 s against 0.3–3.1 s.

### Still there on 7.26rc4

- **With `mlag-lacp-fallback=yes` and carrier kept, the access switch still makes itself root**
  for 2–3 s, about 6–9 s after the primary's reboot request, 3 of 3. The survivor never advertises
  another root; it stops sending BPDUs. The uplink stays forwarding, but traffic is out for
  6.5–7.3 s. From the captures ([`lacp-primary-carrier.txt`](lacp-primary-carrier.txt), read by
  [`lacp.ts`](lacp.ts)), in s from the request:
  - 1.2: the survivor's LACPDUs change from the pair's system ID to its own, and within 0.1 s the
    access switch clears Sync, Collecting and Distributing on that link.
  - 7.5–8.1: both ends have them set again. The access switch sets its own in the same instant that
    it gives the primary's dead link up as defaulted, so the wait may be for that timeout. That
    part is inferred.
  - 9.0–9.2: the survivor's first BPDU since 1.0, and the access switch reads the pair as root
    again. The rebooting primary sent one at 7.9–8.3, on the link not yet in the bond, without
    that effect. So neither cable carried a BPDU for 6.9–7.3 s, longer than three 2 s hellos.
  - 16.1–16.3: the survivor returns to the pair's system ID, and some streams lose another
    0.5–1.7 s.

  With fallback off, the ID never changed, the link stayed in the bond, and BPDUs continued on it
  every 2 s (3 of 3). MikroTik's summaries say the pair stays root "for both fallback values", and
  that the survivor announces it "as long as it still has a dual-connected link up"; this may be
  that exception. It didn't happen when the ports dropped (0 of 3), so hardware may not show it.
- **The rebooted primary's slow LACP rejoin** (first seen on 7.26rc1, #431) is not an STP
  fault, and it remains. With fallback off and carrier kept, two of three runs lost about 6 s at
  10–16 s with the uplink forwarding throughout.
- **After the access switch itself reboots, traffic takes 8.5–9.6 s to return for good** once
  its ports are up. In four of the six runs one to three streams came back after about 2 s and were
  lost again for 6.1–6.2 s. The pair reads itself as root again for 2–3 s in this window. It
  does so on 7.26rc2 too, so that part is not new.
- **A rebooted secondary still advertises its own bridge as root** for up to 2 s before MLAG
  reconnects, with carrier kept (6 of 6). The access switch kept the pair as root and the uplink
  forwarding each time.

## MSTP

Do 7.26rc4's STP fixes cover MSTP? **Yes, all three**, on this lab. RSTP ran beside it as a control,
with the same VLANs on the same host. "MSTP" has one region and no MSTI, so the CIST alone. "MSTP, 2 MSTIs"
adds one MSTI for each of two VLANs, with all three roots on the same switch.

| MikroTik's summary | Build | RSTP | MSTP | MSTP, 2 MSTIs | Covers MSTP? |
| --- | --- | --- | --- | --- | --- |
| The pair never agreed to a root access switch: uplink not forwarding in the 45 s after MLAG connected | 7.26rc2 | 3 of 3 | 3 of 3 | 3 of 3 | |
| | 7.26rc4 | 0 of 9 | 0 of 3 | 0 of 9 | **Yes** |
| The pair's STP port ID changed in a primary reboot | 7.26rc2 | 5 of 6 | 5 of 6 | 5 of 6 | |
| | 7.26rc4 | 0 of 12 | 0 of 12 | 0 of 12 | **Yes** |
| The survivor advertised itself as root while the primary rebooted, with fallback on | 7.26rc2 | 6 of 6 | 6 of 6 | 6 of 6 | |
| | 7.26rc4 | 0 of 6 | 0 of 6 | 0 of 6 | **Yes** |

- **MSTP is as good as RSTP on 7.26rc4.** With MLAG, every range overlaps RSTP's. With the pair as root, no reboot
  blocked the uplink in any protocol (0 of 72).
- **The baseline without MLAG is clean.** Three switches in a triangle, no MLAG and no bonds between them:
  MSTP recovered from every fault as fast as RSTP (table below).
- **The MSTIs always went the way of the CIST.** On the wire, their roots were the CIST root's in every
  BPDU, and the access switch read the same uplink state in all three, but for up to 1.7 s as it went
  down for its own reboot and up to 0.4 s as its cables came back. So nothing here is a fault of a single MSTI.
- **What remains on 7.26rc4 with RSTP remains with MSTP**: with fallback on and carrier kept, the access
  switch makes itself root, 9 of 9. **How long that costs depends on how fast the primary boots**, in every
  protocol. When it answered REST again 6.8–8.6 s after the request, traffic was out for 14.3–16.1 s (7 of 7).
  When it took 10.3–12.1 s, 6.2–7.3 s (5 of 5, the three RSTP runs on KVM below among them). That is the race
  [`mlag-sweep`](../mlag-sweep/REPORT.md#the-carrier-kept-reboot-on-726rc1-67-s-or-1314-s) found without
  spanning tree on 7.26rc1. With fallback off, the new default, the access switch never made itself root.
- **After the access switch's own reboot the uplink usually forwarded at once, but not always.** In 2 of 21 runs
  on 7.26rc4, one with RSTP and one with two MSTIs, the access switch read it as blocked for 8.0–8.5 s after it
  came up. In both it sent one proposal as its port opened, then no BPDU for about 10 s, while the pair kept
  proposing itself as root. Traffic was back for good 8.6–11.0 s after its ports opened, in these two and in the other 19.

**Against narrowin's numbers** (274744 #57, 7.26beta8 CHR): MSTP reboots cost 15–22 s there. On 7.26rc4
a primary reboot cost 0.5–1.9 s when the ports drop, and 2.9–8.5 s with carrier kept and fallback off,
the new default. The labs differ, so this is not a measured improvement. On 7.26rc2 MSTP cost
about what RSTP did, but for one stream in one run that was still down when the step ended (27.9 s).

### Pair as root, 7.26rc4

Worst gap of three runs, s. Fallback off / on:

| Step | RSTP | MSTP | MSTP, 2 MSTIs |
| --- | --- | --- | --- |
| primary-ports | 0.7–1.0 / 0.8–1.6 | 0.6–1.0 / 0.5–0.9 | 0.6–1.9 / 0.5–1.0 |
| primary-carrier | 4.6–8.4 / 6.2–15.3 | 2.9–8.4 / 14.8–15.6 | 3.0–8.5 / 7.0–16.1 |
| secondary-ports | 0.3 / 0.2–0.3 | 0.2–0.3 / 0.0–0.3 | 0.3 / 0.2–0.3 |
| secondary-carrier | 3.0–3.4 / 0.2–3.1 | 3.0–3.4 / 0.0–3.0 | 2.9–3.0 / 0.4–3.1 |

On 7.26rc2, with fallback on, the same steps cost, in this order:

| Step | RSTP | MSTP | MSTP, 2 MSTIs |
| --- | --- | --- | --- |
| primary-ports | 7.3–10.7 | 6.1–8.3 | 7.2–10.7 |
| primary-carrier | 14.8–15.6 | 14.1–17.5 | 14.1–27.9 |
| secondary-ports | 8.3–10.3 | 10.0–10.8 | 6.8–10.4 |
| secondary-carrier | 6.4–12.1 | 9.5–10.8 | 6.2–11.0 |

### Access switch as root, fallback off

Worst gap, s. "stuck": the uplink still blocked when the step gave up, after 75–80 s.

| Step | Build | RSTP | MSTP | MSTP, 2 MSTIs |
| --- | --- | --- | --- | --- |
| access-reboot | 7.26rc2 | stuck, 3 of 3 | stuck, 3 of 3 | stuck, 3 of 3 |
| | 7.26rc4 | 12.9–20.1 | 13.7–15.8 | 13.5–27.4 |
| uplink-replug, 8 s out | 7.26rc2 | stuck, 3 of 3 | stuck, 3 of 3 | stuck, 3 of 3 |
| | 7.26rc4 | 11.8–12.6 | 11.9–12.7 | 10.8–13.1 |
| cable-replug, 8 s out | 7.26rc2 | 25.7–26.3 | 26.3–27.0 | 17.5–25.4 |
| | 7.26rc4 | 2.5–2.9 | 2.6–2.7 | 0.0–4.8 |
| primary-ports | 7.26rc2 | 1.4–2.3 | 1.9–2.3 | 1.8–2.0 |
| | 7.26rc4 | 0.2–0.3 | 0.2–0.3 | 0.0–0.4 |

On 7.26rc2 `cable-replug` and `primary-ports` start with traffic already down, in 9 of 9 runs each, because the
step before left the uplink blocked. Their gaps count from the step's start, so they are the time until traffic
came back, not an outage the step caused, and they don't compare with 7.26rc4's.

### Without MLAG, 7.26rc4

`--lab plain`: the same machines, cables and VLANs, and no MLAG or bonds on the switches. switch1 is the root,
switch2 the next, and access has its cable to switch2 blocked. Worst gap of three runs, s:

| Step | RSTP | MSTP | MSTP, 2 MSTIs |
| --- | --- | --- | --- |
| Reboot of the root, ports drop | 0.3–0.7 | 0.3–0.4 | 0.3–1.2 |
| Reboot of the root, carrier kept | 4.1–5.6 | 4.3–5.7 | 4.6–5.0 |
| Pulling the root cable for 8 s and returning it | 0.5–0.6 | 0.2–0.4 | 0.0–0.4 |

With carrier kept, the others can only tell from missing hellos, which take 6 s to expire.

### The MSTP runs

| | |
| --- | --- |
| Configuration | Region `lab`, revision 1, VLAN 10 in MSTI 1 and VLAN 20 in MSTI 2. All three switches showed one region digest on the wire in every run. VLANs 10 and 20 are tagged on every cable, in the RSTP runs too, with two ping streams in each |
| Runs | 66 on 2026-12-28, all completed. 7.26rc4: plain, and MLAG with the pair as root (both fallback settings) and with the access switch as root (fallback off). 7.26rc2: pair as root with fallback on, access switch as root with fallback off. Three runs for each protocol, and six more on 7.26rc4 with the access switch as root for RSTP and for MSTP with two MSTIs |
| Host | One Intel Mac, HVF, QEMU 11.1.1, two to four labs at once. Compare with the RSTP cells of this section, not with the KVM runs below |
| Records | With MLAG: `mstp-runs/<round>-<root>-<fallback>-<protocol>-<build>/run.json`. Without: `mstp-runs/<round>-plain-<protocol>-<build>/run.json` |

Not run, as nothing above gave a reason to: MSTIs with roots on different switches, regions that don't match,
`lacp-strict` and two pairs. So MSTP's load sharing between MSTIs is untested.

```sh
bun run test/lab/mlag-stp/stp.ts --version 7.26rc4 --root pair --fallback no --protocol mstp2 --out <dir>
bun run test/lab/mlag-stp/stp.ts --version 7.26rc4 --lab plain --protocol mstp --out <dir>
bun run test/lab/mlag-stp/analyze.ts test/lab/mlag-stp/mstp-runs
```

## Setup

The runs with RSTP alone, on KVM:

| | |
| --- | --- |
| Lab | [`stp.ts`](stp.ts): five x86_64 CHRs. switch1 (primary) and switch2 are the MLAG pair, access has an LACP uplink to both, host1 bonds to both, host2 is behind access |
| STP | RSTP on the three switches. The switch-to-switch link is `edge=no point-to-point=auto` at both ends; host ports are `edge=yes`. The intended root has priority `0x1000`, the other side `0x8000` |
| LACP | `lacp-rate=1sec` everywhere, no `lacp-strict`. `mlag-lacp-fallback` is always set, because its default differs between the two builds |
| Runs | 24 on 2026-12-23: 2 builds × 2 roots × 2 fallback settings × 3. All completed |
| Host | One 8-core Linux x86_64 workstation, KVM, QEMU 11.1.2. Up to nine labs ran at once, builds side by side. Load averages of 1.8–11.5 were logged as runs ended |
| Traffic | Four 100 ms ping streams from host2 to host1 from four MACs, so both legs carry some |
| Records | `runs/<round>-<root>-<fallback>-<build>/run.json`. Their streams and BPDUs were recomputed from the pcaps after the review of PR #462 fixed `wire.ts`. The pcaps and STP logs were not kept in the repo |

**Two reboots.** `carrier` is a CHR's own `/system/reboot`, which keeps every cable's carrier.
`ports` drops the switch's cables at both ends when the guest resets (about 1.4 s after the
request) and raises each when RouterOS opens that port (7–11 s, and 17.2 s once). mischa01101 introduced that
sequence (#84). It is closer to hardware than the ports-down step in `examples/mlag`, which waits
for REST to fail. A real switch boots slower and holds its ports up for longer first.

**Clocks.** Gaps and BPDUs come from captures on the access switch, all from one QEMU. Its
`filter-dump` counts from a whole second, so the lab finds the offset with marker ARP frames.
The root and forwarding columns are readings every 250 ms. Time the access switch could not be
read (its own reboot) is not counted as blocked.

## Results

From `bun run test/lab/mlag-stp/analyze.ts test/lab/mlag-stp/runs`, which also prints a row per
run. Three runs per cell. "Worst gap" is the longest on any stream.

### Pair as root

| Step | Fallback | Build | Worst gap, s | Uplink blocked, s | Access switch reads itself as root, s from the request | Either switch sent another root | Port ID changed |
| --- | --- | --- | --- | --- | --- | --- | --- |
| primary-carrier | no | 7.26rc2 | 13.7, 12.3, 23.5 | 7.5, 7.0, 18.5 | no; no; 7.0–8.0 | 0/3 | 3/3 |
| primary-carrier | no | 7.26rc4 | 6.0, 0.0, 5.9 | 0.0, 0.0, 0.0 | no; no; no | 0/3 | 0/3 |
| primary-carrier | yes | 7.26rc2 | 7.7, 5.8, 8.2 | 7.3, 5.7, 8.0 | 6.8–9.8, 21.8–23.3; 6.8–7.8, 20.8–21.8; 7.0–9.0 | 3/3 | 3/3 |
| primary-carrier | yes | 7.26rc4 | 6.5, 6.8, 7.3 | 0.0, 0.0, 0.0 | 7.0–9.0; 6.3–9.3; 7.0–9.0 | 0/3 | 0/3 |
| primary-ports | no | 7.26rc2 | 6.2, 6.3, 7.4 | 6.0, 6.2, 7.5 | no; no; no | 0/3 | 3/3 |
| primary-ports | no | 7.26rc4 | 1.0, 0.0, 0.6 | 0.0, 0.0, 0.0 | no; no; no | 0/3 | 0/3 |
| primary-ports | yes | 7.26rc2 | 5.6, 7.3, 9.5 | 5.5, 7.0, 9.5 | 20.5–21.5; no; no | 3/3 | 3/3 |
| primary-ports | yes | 7.26rc4 | 1.5, 0.9, 0.6 | 0.0, 0.0, 0.0 | no; no; no | 0/3 | 0/3 |
| secondary-carrier | no | 7.26rc2 | 12.2, 6.8, 10.1 | 12.0, 6.3, 10.0 | 6.3–7.3; no; 6.8–7.3 | 3/3 | 3/3 |
| secondary-carrier | no | 7.26rc4 | 3.0, 3.1, 2.9 | 0.0, 0.0, 0.0 | no; no; no | 3/3 | 0/3 |
| secondary-carrier | yes | 7.26rc2 | 10.2, 10.3, 6.3 | 10.0, 10.0, 6.3 | 6.8–7.3; 6.3–7.3; no | 3/3 | 3/3 |
| secondary-carrier | yes | 7.26rc4 | 0.3, 2.8, 2.5 | 0.0, 0.0, 0.0 | no; no; no | 3/3 | 0/3 |
| secondary-ports | no | 7.26rc2 | 0.4, 6.0, 5.7 | 0.0, 5.8, 5.5 | no; no; no | 0/3 | 2/3 |
| secondary-ports | no | 7.26rc4 | 0.4, 0.4, 0.4 | 0.0, 0.0, 0.0 | no; no; no | 0/3 | 0/3 |
| secondary-ports | yes | 7.26rc2 | 10.5, 8.8, 7.7 | 9.8, 8.0, 7.5 | 7.1–8.8; 6.5–6.8; no | 3/3 | 1/3 |
| secondary-ports | yes | 7.26rc4 | 0.4, 0.0, 0.4 | 0.0, 0.0, 0.0 | no; no; no | 0/3 | 0/3 |

### Access switch as root

| Step | Fallback | Build | Worst gap, s | Uplink blocked, s | Proposals to / agreements from the pair |
| --- | --- | --- | --- | --- | --- |
| access-reboot | no | 7.26rc2 | no traffic, no traffic, no traffic | 77.5, 78.4, 78.9 | 36, 36, 36 / 0, 0, 0 |
| access-reboot | no | 7.26rc4 | 15.5, 16.4, 25.6 | 0.0, 0.0, 0.0 | 3, 3, 2 / 5, 5, 6 |
| access-reboot | yes | 7.26rc2 | no traffic, no traffic, no traffic | 77.5, 78.5, 77.9 | 35, 39, 36 / 0, 0, 0 |
| access-reboot | yes | 7.26rc4 | 15.4, 16.1, 15.3 | 0.7, 0.0, 0.2 | 2, 2, 3 / 6, 6, 5 |
| cable-replug | no | 7.26rc2 | 12.7, 14.9, 12.3 | 11.8, 2.5, 11.5 | 6, 12, 5 / 7, 0, 4 |
| cable-replug | no | 7.26rc4 | 0.0, 2.8, 2.5 | 0.0, 0.0, 0.0 | 0, 0, 0 / 5, 4, 4 |
| cable-replug | yes | 7.26rc2 | 2.8, 15.1, 11.9 | 2.5, 2.5, 11.5 | 7, 12, 5 / 7, 0, 4 |
| cable-replug | yes | 7.26rc4 | 2.8, 2.9, 2.7 | 0.0, 0.0, 0.0 | 0, 0, 0 / 4, 4, 3 |
| primary-ports | no | 7.26rc2 | 2.1, 2.3, 2.4 | 1.0, 1.0, 1.0 | 0, 3, 0 / 3, 3, 3 |
| primary-ports | no | 7.26rc4 | 0.0, 0.5, 0.4 | 0.0, 0.0, 0.0 | 0, 0, 0 / 4, 5, 5 |
| primary-ports | yes | 7.26rc2 | 2.7, 2.4, 2.7 | 1.0, 1.0, 1.3 | 0, 3, 0 / 3, 3, 3 |
| primary-ports | yes | 7.26rc4 | 0.5, 0.7, 0.6 | 0.0, 0.0, 0.0 | 0, 0, 0 / 4, 4, 5 |
| uplink-replug | no | 7.26rc2 | 83.2, 83.2, 83.1 | 74.7, 74.7, 74.7 | 37, 37, 37 / 0, 0, 0 |
| uplink-replug | no | 7.26rc4 | 11.8, 11.8, 12.0 | 3.3, 3.5, 0.0 | 2, 2, 1 / 2, 3, 4 |
| uplink-replug | yes | 7.26rc2 | 83.3, 83.1, 83.0 | 74.7, 74.7, 75.0 | 37, 36, 36 / 0, 0, 0 |
| uplink-replug | yes | 7.26rc4 | 11.8, 12.4, 11.6 | 3.5, 3.3, 3.3 | 2, 1, 2 / 3, 3, 2 |

- "no traffic": the uplink had not forwarded since setup, so host2 never resolved host1.
- `cable-replug` and `uplink-replug` hold the cables down for 8 s, inside the gap.
- `access-reboot` includes the access switch's own boot, as host2 is behind it. One 7.26rc4 run
  (25.6 s) had a slow boot: its ports opened at 17.2 s.
- On 7.26rc2 `cable-replug` and `primary-ports` start with the uplink blocked and no traffic, so
  their gaps count from the step's start and don't compare with 7.26rc4's. In two of the six
  `cable-replug` runs some streams stopped when the cable came back and were still down 15 s later.

### The new default

[`fallback-upgrade.ts`](fallback-upgrade.ts), one run, 7.26rc2 upgraded in place to 7.26rc4:

| Bridge | 7.26rc2: value, export | 7.26rc4: value, export |
| --- | --- | --- |
| made on 7.26rc2, left at the default | `yes`, not shown | `yes`, **`mlag-lacp-fallback=yes`** |
| made on 7.26rc2, set to `yes` | `yes`, not shown | `yes`, `mlag-lacp-fallback=yes` |
| made on 7.26rc2, set to `no` | `no`, `mlag-lacp-fallback=no` | `no`, not shown |
| made on 7.26rc4 | – | **`no`**, not shown |

An export doesn't show a default, so one taken on an older build and imported on 7.26rc4
turns an unset `yes` into `no`. That follows from the table; the import itself was not run.

## Limits

- CHRs only: a software bridge, no switch chip, and no hardware port-state timing.
- Three runs a cell. The before-and-after differences above don't overlap; ranges that do are
  not called different.
- One pair, `point-to-point=auto`. Two pairs with STP, `point-to-point=no` and `lacp-strict` were not run,
  so #432's `lacp-strict` case is still open. MSTP's own limits are in [its section](#the-mstp-runs).
- All five machines run the same build, so a run can't say which side of a link changed.

## Reproduce

```sh
bun run test/lab/mlag-stp/stp.ts --version 7.26rc4 --root pair --fallback no --out <dir>    # 3.5 min
bun run test/lab/mlag-stp/stp.ts --version 7.26rc2 --root access --fallback no --out <dir>  # 5.5 min
bun run test/lab/mlag-stp/analyze.ts <parent of the dirs>
bun run test/lab/mlag-stp/fallback-upgrade.ts --from 7.26rc2 --to 7.26rc4    # while testing offers 7.26rc4
```
