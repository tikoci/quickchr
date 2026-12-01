# quickchr's MLAG lab against the forum's MLAG research

Issue: [#343](https://github.com/tikoci/quickchr/issues/343). This report uses the
`examples/mlag` lab (#333) unchanged, as a research instrument. The example stays a
copy-and-run example; this file holds what it found and how its approach compares.

The research it adds to:

- [MLAG CHR test lab](https://forum.mikrotik.com/t/mlag-chr-test-lab/274679), mischa01101's
  containerlab suite [narrowin/mikrotik-mlag-testsuite](https://github.com/narrowin/mikrotik-mlag-testsuite)
  (read at commit `6ca1677`, 2026-11-28), with Larsa's review.
- [RouterOS MLAG: use cases, known issues and fixes](https://forum.mikrotik.com/t/routeros-mlag-use-cases-known-issues-and-fixes/274744),
  Larsa's UC1–UC10 catalogue and changelog map.

## What quickchr adds

1. **The same pattern on every build from 7.24.7 to 7.26beta8.** One default run on each of
   four builds (7.24.7 long-term, 7.25.2 stable, 7.26beta7, 7.26beta8) showed the same pattern
   for every fault: which faults cost about 3 s, which cost nothing, and which never
   recovered. The largest difference between the four builds' default runs: on 7.26beta8 the
   host-end silent member's return cost 4.2 s (first reply 3.2 s after the restore), against
   3.6 s (2.6 s) on the other three. The rest stayed within 0.3 s of each other (switch-end
   silence 2.8–3.1 s, power back 0.2–0.5 s). One run per build can't say whether any of that
   is the build or run-to-run spread, and it covers these four builds only. narrowin tests only 7.26beta7, by policy (its ADR 0005), and Larsa asked which
   cases need 7.25 or later. In these runs, the outcome changed with the two options the later
   builds add, not with the build.
2. **The same symptom as narrowin's main finding, with different tooling.** With default
   settings (no `lacp-strict`), a bond member that goes silent at the host's end (the switch
   keeps carrier, the host sends nothing on it) cut the stream for the rest of the step on
   every build: no reply in the last 11.2–11.3 s of the step, when it ended. The switch showed
   that member as `ATGS--F-` with no partner. narrowin's captures show what happens on such a
   member ("an MLAG bond whose bond member has no LACP partner keeps forwarding"). This lab has
   no captures, so it shows the outage and the bond state, not the forwarding. It got there
   with QEMU socket links instead of veth+tc, RouterOS bonds on the hosts instead of Linux
   bonds, and on x86 as well as narrowin's arm64.
3. **`lacp-strict` on the two-way host-end fault, with RouterOS hosts.** narrowin's Small
   strict lab already tested `lacp-strict=yes min-links=1` against its one-way loss
   (`cable-packet-loss`), with `coupled_control off` on the Linux host bonds as well: the
   loss step cost 2.83–3.04 s, and 3 of 5 rounds passed (the other two met the loss limit but
   missed the 15 s recovery deadline). Its silent-bond-member page's "not verified" note is
   about the older Linux-side bond-member-down test. This lab adds the two-way host-end fault
   with RouterOS hosts and no host-side setting: with `lacp-strict=yes min-links=1` on the
   switches' host bonds, it cost 3.0 s on 7.26beta7 and on 7.26beta8 (2.2–2.6 s in #333's
   runs on 7.26beta7), and its return cost nothing. `lacp-strict` also cut a returning
   member's cost from about 2.7 s to 0.2–0.3 s.
4. **With `mlag-lacp-fallback=no`, every sampled partner ID after a primary power loss was
   the original one.** Without it, both hosts saw a new partner ID after the primary lost power, on
   every build and with `lacp-strict`, and it was back to the original after the primary
   returned. With it (7.25.2), every sample showed the original ID: one read in this sweep,
   about 30 s of polling in another run, and #333's two runs. Larsa's UC5 reports a Cisco
   Catalyst dropping its port-channel when the ID changed after a primary *reboot* (a Nexus
   kept its port-channel up).

## Setup

| | |
| --- | --- |
| Lab | `examples/mlag/mlag.ts` at `a88f7b4` (main after #336), unchanged: two MLAG switches, two hosts each bonded to both, `lacp-rate=1sec`, spanning tree off; ten faults while host1 pings host2 every 100 ms (see the example's README for how each fault and gap is made and measured) |
| Host | one x86_64 Linux host under KVM, QEMU 11.1.2, `dgram` socket links |
| Runs | one per cell, back to back, on 2026-11-30, plus two partner-ID poll runs; logs in `runs/` (socket paths and account lines removed). One run per cell: a difference of a few hundred ms between cells is within what one run can't separate from noise |
| Cleanup | every run exited 0 and left no `examples-mlag-*` machine or link |

## Results

Longest gap in the 100 ms pings, in seconds. `*` = still down at the end of the step.

| Fault | 7.24.7 | 7.25.2 | 7.25.2 `--no-lacp-fallback` | 7.26beta7 | 7.26beta7 `--lacp-strict` | 7.26beta8 | 7.26beta8 `--lacp-strict` |
| --- | --- | --- | --- | --- | --- | --- | --- |
| cable host1–primary down | 0.0 | 0.0 | 0.0 | 0.0 | 0.2 | 0.0 | 0.0 |
| cable host1–primary back | 2.7 | 0.0 | 0.0 | 2.9 | 0.2 | 2.9 | 0.0 |
| cable host1–secondary down | 0.0 | 0.2 | 0.2 | 0.0 | 0.0 | 0.0 | 0.0 |
| cable host1–secondary back | 0.0 | 2.7 | 2.7 | 0.0 | 0.0 | 0.0 | 0.3 |
| silent member, switch's end | 3.1 | 2.8 | 2.8 | 3.0 | 3.0 | 3.0 | 2.8 |
| …back | 2.7 | 2.6 | 2.5 | 2.7 | 0.2 | 2.7 | 0.0 |
| silent member, host1's end | 11.3\* | 11.3\* | 11.3\* | 11.3\* | 3.0 | 11.2\* | 3.0 |
| …back | 3.6 | 3.6 | 3.6 | 3.6 | 0.0 | 4.2 | 0.0 |
| power loss on the primary | 0.2 | 0.0 | 0.0 | 0.2 | 0.3 | 0.2 | 0.0 |
| power back on the primary | 0.5 | 0.4 | 0.0 | 0.2 | 0.0 | 0.2 | 0.4 |
| partner ID after power loss | changed | changed | **same** | changed | changed | changed | changed |

How to read it:

- **Only one of the two "cable back" rows measures the stream's cable, and which one is
  inferred.** A 0.0 gap only says no ping was lost at this cadence. The LACP hash puts host1's
  stream on one cable per run, and the script finds that cable from packet counters just
  before the silent faults, after the cable steps. Reading the cable-back rows by that later
  path, a returning member on the stream's cable cost 2.7–2.9 s without `lacp-strict` and
  0.2–0.3 s with it. The silent faults are aimed at the stream's cables by that same reading.
- **The host-end silent member is the one fault that didn't recover within the step without
  `lacp-strict`.** Each run printed the switch's view of that member: `flags ATGS--F-, key 15,
  partner none` (defaulted, not distributing). Whether the switch kept sending host2's replies
  down it, as narrowin's captures show in its version, would take a capture here (#338).
- **The switch-end silent member costs about three missed LACP messages (2.8–3.1 s)**, with or
  without `lacp-strict`, because host1 keeps carrier and only the LACP timeout catches it.
- **A power cut cost 0.2–0.3 s when the stream crossed the primary** (four runs) and nothing
  when it didn't (three runs). The script stops the primary's QEMU, then drops carrier on the
  far end of each of its cables. Power back cost at most 0.5 s.

### Partner ID over time

A single read can't tell "unchanged" from "changes later", so two more 7.25.2 runs polled both
hosts' partner ID for about 30 s, starting where the script reads it, 7.2 s after the power cut:
one REST read, then a 0.5 s sleep, repeated (`runs/pid-poll.patch`, a research-only change, not
in the example):

| Run | first sample, 7.2 s after the cut | later samples (~30 s) |
| --- | --- | --- |
| default | both changed | no further change |
| `--no-lacp-fallback` | both the original | no change |

In every sample taken, the default had the new ID and `mlag-lacp-fallback=no` the original. Both
IDs were back to the originals once the primary had returned, in every run. With
`mlag-lacp-fallback=no` that's four runs out of four with no change seen (the sweep, this poll
and #333's two), and the default changed in every run. Nothing before 7.2 s was sampled.

## Against narrowin and the forum

Numbers from other labs, with how each was measured. narrowin bounds an outage from numbered
pings captured at both ends (a range). This lab reports the gap between answered pings on the
host's clock, to 100 ms.

narrowin's figures are from its 2026-11-28 runs (round 1, 7.26beta7, arm64 CHR) unless marked
"old suite" (its 2026-11-24 runs). The forum figures are hardware.

| Fault | This lab (all builds) | narrowin Small / Small strict | Forum |
| --- | --- | --- | --- |
| cable down | 0–0.2 s | within its 1 s limit | [Sledge](https://forum.mikrotik.com/t/274744/16), CRS326-24G-2S+ pair with hEX hosts, pings every 250 ms, 7.24.7 and 7.25.2: 0.5–0.75 s on the more sensitive cable |
| cable back | 2.7–2.9 s | 2.29–2.51 s | Sledge: "always 2,5 sec drop when the cable is plugged in", also on a cable that bypasses the MLAG pair |
| cable back, `lacp-strict` | 0.2–0.3 s | 0.107–0.315 s (Small strict) | — |
| host-end silent member, default | no reply in the last 11.2–11.3 s, when the step ended | one-way 100 % loss, carrier kept (`cable-packet-loss`): at least 37.08 s, fail | Larsa UC9: CHR 7.22.3 and 7.24rc3 |
| the same, `lacp-strict` | 3.0 s | one-way loss, with `coupled_control off` on the Linux hosts: 2.83–3.04 s | — |
| primary power loss | 0.2–0.3 s if the stream crossed the primary, 0 if not | 0.33–0.59 s (old suite) | — |
| primary reboot | not tested | 0.40–0.61 s; 2.71–2.93 s (old suite) | Larsa UC1: 2–3 s for the CHR lab |

The faults aren't identical. narrowin's `cable-packet-loss` drops one direction with carrier on
both ends, so host1 still hears the switch's LACP. This lab's host-end silent member drops both
directions and host1 loses carrier. Both leave the switch with a member that has carrier and no
partner, and in both the stream stayed down by default for as long as the step ran.

## How the two approaches compare

| | containerlab (narrowin) | quickchr |
| --- | --- | --- |
| Host | Linux with Docker and sudo; macOS through a Linux VM (OrbStack) or Codespaces | Linux, macOS and Windows natively, no root |
| CHR | containerlab's `mikrotik_chr` kind, through narrowin's own checksum-pinned containerlab client (the CHR support comes from containerlab PR #3636), and narrowin's CHR image with `tc` added (the official image has none) | stock CHR images, cached by quickchr: any RouterOS 7 build with this lab's REST and MLAG settings (quickchr boots RouterOS 6 but can't drive it over REST) |
| Links | veth pairs with `tc` redirects into each CHR's tap (no Linux bridge, which would eat LACP frames) | QEMU socket links (`dgram`, or TCP on Windows): no bridge in the path |
| Port speed and duplex | forced to 10G full duplex by their containerlab change | `speed`/`duplex` per NIC (#335) |
| Hosts | Linux containers with Linux bonding | CHRs with RouterOS bonding |
| Faults | cable down/up, reboot, power loss (pause + carrier withdrawn), netem delay and loss | `link()` per end (#334), power cut; no impairment yet (#339) |
| Measurement | numbered pings every 100 ms, captured at both ends, judged by Networka and replayed from the saved evidence; syslog collected | single-ping REST calls every 100 ms, timed by the host; no captures yet (#338; the `filter-dump` lab in PR #347 found QEMU can capture each NIC) |
| Versions | one pinned build (7.26beta7), by policy | any RouterOS 7 build the lab's settings exist on; this sweep was seven 4-minute runs |
| Platforms | deployment qualified on arm64 and amd64; the published outage results are from arm64 | CI on linux-x86, linux-arm64, macos-arm64, windows-x86 (#333) |

Neither is the better lab overall. narrowin's measurement is stronger today: captures at both
ends say which direction lost a ping, and a run can be judged again from its evidence. quickchr
reaches further for less: any RouterOS 7 build, any desktop OS, no root, no forked tooling. That reach
is what made this version sweep cheap. #338 (capture) and #339 (impairment) close most of the
measurement gap.

Both share the CHR's limits. Forwarding happens in the software bridge, not a CRS switch chip
(Larsa's UC9 and narrowin's ADR 0007 both say so). Spanning-tree costs follow the virtual NIC's
reported speed. A free CHR's upload is capped at 1 Mbps per interface. Results here hold for
RouterOS on CHR, not for offloaded hardware.

## What the threads asked that this answers

- **Which cases need 7.25 or later?** (Larsa, thread 274679.) In one default run per build,
  none of these ten faults changed its pattern between 7.24.7 and 7.26beta8. The options did:
  `mlag-lacp-fallback` is 7.25+ and `lacp-strict` is 7.26beta4+.
- **Does `lacp-strict` help a silent member?** narrowin showed it does for one-way loss with
  Linux hosts (with `coupled_control off`). This lab adds the two-way host-end fault with
  RouterOS hosts: 3.0 s instead of no recovery within the step, on two builds.
- **Is the CHR result an artifact of containerlab?** Not as far as these runs go. The same
  outage and bond state show with QEMU socket links and RouterOS hosts.

## What is still open, and where it goes

| Gap | Raised by | Route |
| --- | --- | --- |
| One-way loss with carrier kept (narrowin's `cable-packet-loss`), delay | narrowin | #339 |
| Captures at both ends of the faulted cable | narrowin ADR 0009 | #338 (the `filter-dump` lab, PR #347, found it works); then #346 |
| Reboot vs power loss: a CHR reboot keeps carrier | Larsa (#16 in 274679); narrowin ADR 0015 | a reboot step in `examples/mlag` (#346) |
| Two MLAG pairs: a primary reboot stops traffic between the pairs. narrowin's 2026-11-28 results table gives worst outages of 16.6–16.8 s (two-pair), 19.2–19.4 s (two-pair strict) and 22.8–23.0 s (two-pair RSTP); Finding 2 cites selected earlier runs at 18.1–19.7 s and 25.7–25.9 s (RSTP), and the old suite 19.7–23.3 s. Power loss there is unverified | narrowin | a new `examples/mlag-two-pair` (#345) |
| Hung switch: guest frozen, carrier up | narrowin (reproduces Finding 2) | #337's in-process power cycle case; a pause primitive; then #345, #346 |
| Peer-link loss | thread 274744 | a step in `examples/mlag` (#346) |
| `mlag-init-delay`: sirbryan saw each core leg down about 90 s while its office switch rebooted on 7.25.2 (about 40 s on 7.24.7), and suspects `mlag-init-delay=1m` | thread 274744 | an option in `examples/mlag` (#346) |
| A TCP link whose listener restarts | #333 | #337 |
| Spanning tree (RSTP/MSTP, edge) | both threads | out of scope: narrowin covers it, and STP costs differ on hardware |

## Limits

- One run per cell, one host, KVM, x86. #333's CI runs cover 7.25.2 on four platforms with the
  same script. A cell that differs by a few hundred ms can't be told from noise.
- The hosts are CHRs. Linux bonding may behave differently on the host side, which narrowin
  covers.
- Gaps are at 100 ms resolution, from REST probes. RouterOS answers REST one request at a time,
  so a slow read during a step can stretch a gap. The script fails a step it can't cover rather
  than report it short.
- The host-end silent step ends at about 11 s, so "still down" means at least that long, not
  forever. narrowin's version of the fault was still down at 37 s.

## Reproduce

```sh
for v in 7.24.7 7.25.2 7.26beta7 7.26beta8; do bun run examples/mlag/mlag.ts --version "$v"; done
bun run examples/mlag/mlag.ts --version 7.25.2 --no-lacp-fallback
bun run examples/mlag/mlag.ts --version 7.26beta7 --lacp-strict
bun run examples/mlag/mlag.ts --version 7.26beta8 --lacp-strict

# the two partner-ID poll runs (research-only patch, reverted afterwards)
git apply -p0 test/lab/mlag-approaches/runs/pid-poll.patch
bun run examples/mlag/mlag.ts --version 7.25.2
bun run examples/mlag/mlag.ts --version 7.25.2 --no-lacp-fallback
git apply -p0 -R test/lab/mlag-approaches/runs/pid-poll.patch   # reverses only this patch
```

About 4 minutes each under KVM.
