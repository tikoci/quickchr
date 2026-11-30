# quickchr's MLAG lab against the forum's MLAG research

Issue: [#343](https://github.com/tikoci/quickchr/issues/343). This report uses the
`examples/mlag` lab (#333) unchanged, as a research instrument. The example stays a
copy-and-run example; this file holds what it found and how its approach compares.

The research it adds to:

- [MLAG CHR test lab](https://forum.mikrotik.com/t/mlag-chr-test-lab/274679), mischa01101's
  containerlab suite [narrowin/mikrotik-mlag-testsuite](https://github.com/narrowin/mikrotik-mlag-testsuite)
  (read at its 2026-11-28 commit), with Larsa's review.
- [RouterOS MLAG: use cases, known issues and fixes](https://forum.mikrotik.com/t/routeros-mlag-use-cases-known-issues-and-fixes/274744),
  Larsa's UC1–UC10 catalogue and changelog map.

## What quickchr adds

1. **Nothing in these faults changed from 7.24.7 to 7.26beta8.** The same lab on five builds
   (7.24.7 long-term, 7.25.2 stable, 7.26beta7, 7.26beta8) gave the same outage for every
   fault, within the lab's 100 ms cadence and run-to-run spread. narrowin tests only
   7.26beta7, by policy (its ADR 0005), and Larsa asked which cases need 7.25 or later. For
   these faults, none does. Only the two options the later builds add change the outcome.
2. **An independent reproduction of narrowin's main finding.** A bond member that goes silent
   at the host's end (the switch keeps carrier, the host sends nothing on it) cut the stream
   for the rest of the step on every build: still down after 11.2–11.3 s. The switch showed
   that member as `ATGS--F-` with no partner. narrowin explains it as "an MLAG bond whose bond
   member has no LACP partner keeps forwarding". This lab got there with different tooling
   (QEMU socket links, not veth+tc), different hosts (RouterOS bonds, not Linux bonds), and on
   x86 as well as their arm64.
3. **The data point narrowin lacks.** Its silent-bond-member page lists "whether
   `lacp-strict=yes` changes the behaviour on this path" as not verified. It does: with
   `lacp-strict=yes min-links=1` on the switches' host bonds, the same fault cost 3.0 s on
   7.26beta7 and on 7.26beta8 (2.2–2.6 s in #333's runs on 7.26beta7), and its return cost
   nothing. `lacp-strict` also removed the ~2.7 s a returning member costs.
4. **`mlag-lacp-fallback=no` is what keeps the LACP system ID through a primary power loss.**
   Without it, both hosts saw a new partner ID after the primary lost power, on every build
   and with `lacp-strict`, and stayed changed until the primary returned. With it (7.25.2), the
   ID stayed the same in all four runs: this sweep, a 30 s poll, and #333's two. Larsa's UC5
   reports third-party switches dropping the port-channel over that change.

## Setup

| | |
| --- | --- |
| Lab | `examples/mlag/mlag.ts` at `a88f7b4` (main after #336), unchanged: two MLAG switches, two hosts each bonded to both, `lacp-rate=1sec`, spanning tree off; ten faults while host1 pings host2 every 100 ms (see the example's README for how each fault and gap is made and measured) |
| Host | one x86_64 Linux host under KVM, QEMU 11.1.2, `dgram` socket links |
| Runs | one per cell, back to back, on 2026-11-30, plus two partner-ID poll runs; logs in `runs/` (socket paths and account lines removed) |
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

- **A "back" of 0.0 means the stream wasn't on that cable.** The LACP hash puts host1's
  stream on one cable per run, so only one of the two "cable back" rows measures a returning
  member: 2.7–2.9 s without `lacp-strict`, 0.0–0.3 s with it. The silent faults are aimed at
  the stream's cable, so their rows always measure it.
- **The host-end silent member is the one fault that never recovered without `lacp-strict`.**
  Each run printed the switch's view of that member: `flags ATGS--F-, key 15, partner none`
  (defaulted, not distributing). The switch went on sending host2's replies down it anyway.
- **The switch-end silent member costs about three missed LACP messages (2.8–3.1 s)**, with or
  without `lacp-strict`, because host1 keeps carrier and only the LACP timeout catches it.
- **Power faults cost at most 0.5 s.** A power cut drops every neighbor's carrier at once.

### Partner ID over time

A single read can't tell "unchanged" from "changes later", so two more 7.25.2 runs polled both
hosts' partner ID every 0.5 s for 30 s, starting where the script reads it, 7.2 s after the power
cut (`runs/pid-poll.patch`, a research-only change, not in the example):

| Run | 7.2 s after the cut | through 37.2 s |
| --- | --- | --- |
| default | both changed | stayed changed (no further change) |
| `--no-lacp-fallback` | both the same | stayed the same |

So it's a lasting difference, not a matter of when the script looks. Both IDs returned to the
originals once the primary was back, in every run. With `mlag-lacp-fallback=no` that's four
runs out of four without a change (the sweep, this poll and #333's two), and the default changed
in every run. The window before 7.2 s wasn't sampled.

## Against narrowin and the forum

Numbers from other labs, with how each was measured. narrowin bounds an outage from numbered
pings captured at both ends (a range). This lab reports the gap between answered pings on the
host's clock, to 100 ms.

| Fault | This lab (all builds) | narrowin Small, 7.26beta7, CHR | Forum |
| --- | --- | --- | --- |
| cable down | 0–0.2 s | within its 1 s limit | Sledge, CRS326, 7.24.7/7.25.2: 0.5–0.75 s at a 250 ms cadence |
| cable back | 2.7–2.9 s | 2.29–2.51 s | Sledge: "always about 2.5 s, with or without MLAG" |
| cable back, `lacp-strict` | 0–0.3 s | Small strict's worst step was a reboot, 0.93–1.14 s | — |
| host-end silent member | still down at 11.3 s | `cable-packet-loss` (one-way 100 % loss, carrier kept): ≥ 39.4 s, did not recover | Larsa UC9: CHR 7.22.3 and 7.24rc3 |
| primary power loss | 0–0.3 s | 0.33–0.59 s (old suite) | — |
| primary reboot | not tested | 2.71–2.93 s (old suite); 2–3 s per the thread | Larsa UC1 |

The faults aren't identical. narrowin's `cable-packet-loss` drops one direction with carrier on
both ends, so host1 still hears the switch's LACP. This lab's host-end silent member drops both
directions and host1 loses carrier. Both leave the switch with a member that has carrier and no
partner, and both lose the stream until something else intervenes.

## How the two approaches compare

| | containerlab (narrowin) | quickchr |
| --- | --- | --- |
| Host | Linux with Docker and sudo; macOS through a Linux VM (OrbStack) or Codespaces | Linux, macOS and Windows natively, no root |
| CHR | containerlab's `mikrotik_chr` kind, through narrowin's own checksum-pinned containerlab client (the CHR support comes from containerlab PR #3636), and narrowin's CHR image with `tc` added (the official image has none) | stock CHR images of any version, cached by quickchr |
| Links | veth pairs with `tc` redirects into each CHR's tap (no Linux bridge, which would eat LACP frames) | QEMU socket links (`dgram`, or TCP on Windows): no bridge in the path |
| Port speed and duplex | forced to 10G full duplex by their containerlab change | `speed`/`duplex` per NIC (#335) |
| Hosts | Linux containers with Linux bonding | CHRs with RouterOS bonding |
| Faults | cable down/up, reboot, power loss (pause + carrier withdrawn), netem delay and loss | `link()` per end (#334), power cut; no impairment yet (#339) |
| Measurement | numbered pings every 100 ms, captured at both ends, judged by Networka and replayed from the saved evidence; syslog collected | single-ping REST calls every 100 ms, timed by the host; no captures yet (#338 found `filter-dump` works) |
| Versions | one pinned build (7.26beta7), by policy | any; this sweep was seven 4-minute runs |
| Platforms | arm64 qualified | CI on linux-x86, linux-arm64, macos-arm64, windows-x86 (#333) |

Neither is the better lab overall. narrowin's measurement is stronger today: captures at both
ends say which direction lost a ping, and a run can be judged again from its evidence. quickchr
reaches further for less: any version, any desktop OS, no root, no forked tooling. That reach
is what made this version sweep cheap. #338 (capture) and #339 (impairment) close most of the
measurement gap.

Both share the CHR's limits. Forwarding happens in the software bridge, not a CRS switch chip
(Larsa's UC9 and narrowin's ADR 0007 both say so). Spanning-tree costs follow the virtual NIC's
reported speed. A free CHR's upload is capped at 1 Mbps per interface. Results here hold for
RouterOS on CHR, not for offloaded hardware.

## What the threads asked that this answers

- **Which cases need 7.25 or later?** (Larsa, thread 274679.) None of these ten faults. Only the
  options do: `mlag-lacp-fallback` is 7.25+ and `lacp-strict` is 7.26beta4+.
- **Does `lacp-strict` change the silent-member path?** (narrowin, "not verified".) Yes: 3.0 s
  instead of no recovery, on two builds.
- **Is the CHR result an artifact of containerlab?** No. The same behaviour shows with QEMU
  socket links and RouterOS hosts.

## What is still open, and where it goes

| Gap | Raised by | Route |
| --- | --- | --- |
| One-way loss with carrier kept (narrowin's `cable-packet-loss`), delay | narrowin | #339 |
| Captures at both ends of the faulted cable | narrowin ADR 0009 | #338 — `filter-dump` works; then #346 |
| Reboot vs power loss: a CHR reboot keeps carrier | Larsa (#16 in 274679); narrowin ADR 0015 | a reboot step in `examples/mlag` (#346) |
| Two MLAG pairs: a primary reboot stops traffic 17–23 s (narrowin Finding 2); power loss there is unverified | narrowin | a new `examples/mlag-two-pair` (#345) |
| Hung switch: guest frozen, carrier up | narrowin (reproduces Finding 2) | #337's in-process power cycle case; a pause primitive; then #345, #346 |
| Peer-link loss | thread 274744 | a step in `examples/mlag` (#346) |
| `mlag-init-delay` and the 90 s rejoin sirbryan saw on 7.25.2 | thread 274744 | an option in `examples/mlag` (#346) |
| A TCP link whose listener restarts | #333 | #337 |
| Spanning tree (RSTP/MSTP, edge) | both threads | out of scope: narrowin covers it, and STP costs differ on hardware |

## Limits

- One run per cell, one host, KVM, x86. #333's CI runs cover 7.25.2 on four platforms with the
  same script. Treat a cell that differs by a few hundred ms as noise.
- The hosts are CHRs. Linux bonding may behave differently on the host side, which narrowin
  covers.
- Gaps are at 100 ms resolution, from REST probes. RouterOS answers REST one request at a time,
  so a slow read during a step can stretch a gap. The script fails a step it can't cover rather
  than report it short.
- The host-end silent step ends at about 11 s, so "still down" means at least that long, not
  forever. narrowin's version of the fault was still down at 39 s.

## Reproduce

```sh
for v in 7.24.7 7.25.2 7.26beta7 7.26beta8; do bun run examples/mlag/mlag.ts --version "$v"; done
bun run examples/mlag/mlag.ts --version 7.25.2 --no-lacp-fallback
bun run examples/mlag/mlag.ts --version 7.26beta8 --lacp-strict
```

About 4 minutes each under KVM.
