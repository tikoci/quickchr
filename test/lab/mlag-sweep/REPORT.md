# MLAG version sweep with repeat runs

<!-- cspell:ignore ATG -->

Issue: [#380](https://github.com/tikoci/quickchr/issues/380). Follows #343's one-run-per-cell
sweep ([`../mlag-approaches/REPORT.md`](../mlag-approaches/REPORT.md)) with three runs per cell,
the steps #346 added (one-way loss, peer link, hung and rebooted primary, `mlag-init-delay`) and
captures of every cable. The lab is `examples/mlag`; each run wrote its `--json` record, and the
records are in [`runs/`](runs/). Written for the forum threads
[274679](https://forum.mikrotik.com/t/mlag-chr-test-lab/274679) and
[274744](https://forum.mikrotik.com/t/routeros-mlag-use-cases-known-issues-and-fixes/274744).

## What it found

1. **On 7.24.7 a reboot of the MLAG primary left the pair broken in 5 of 8 runs. On 7.25.2,
   7.26beta7 and 7.26beta8 it never did (0 of 45).** After `/system/reboot` the rebooted switch
   came back, and both switches reported MLAG `connected`. But it offered each host **a new,
   random LACP system ID** instead of the pair's shared one, and kept doing so for at least 4 minutes,
   when the step ended (more than 4 minutes in CI run 47030619351's captures). What the hosts
   did with that varied:
   - Usually (4 runs) each host left its member to the rebooted switch out of the bond
     (`ATG-----`, never in sync) and ran on its other cable. The stream cost 2.7–3.2 s when it
     crossed the rebooted switch, then carried on.
   - Once (local run 3) host2 bonded to the rebooted switch's own ID and dropped its synced
     member to switch2, while host1 stayed on switch2. **host1 could not reach host2 for the
     whole 246 s the step ran.**

   A power cut and restart of the same switch restored the pair in every 7.24.7 run that got
   there (5 of 5, two of them right after a broken reboot): power back cost 0.0–0.5 s and the
   original partner IDs came back.

   **Why only sometimes: a race in the rebooted switch's boot** (follow-up runs, [below](#why-the-7247-reboot-breaks-only-sometimes)).
   A CHR reboot keeps carrier on every cable, so the MLAG peer session comes up again as early
   in switch1's boot as it can. In the broken reboots switch1's MLAG bonds already carry a
   temporary random system ID at that moment, and switch1 announces it to switch2 in its first
   message of the new session; from then on it offers that ID to the hosts. In the reboots that
   came back whole, it announced its real bond MAC instead. 7.25.2 and 7.26beta8 announce the
   random IDs too, in about half their reboots, but follow with the real ones and never send the
   random IDs to the hosts. Holding switch1 off the peer link
   until it answered REST prevented it in 10 of 10 reboots, against 12 of 20 broken without.
   A power cut avoids it the same way: the cables are down while switch1 boots. A hardware
   switch usually drops its ports when it reboots, so this may not show on hardware.
2. **sirbryan's question (a leg down about 90 s on 7.25.2, about 40 s on 7.24.7): not seen
   here.** When the pair came back whole, a reboot of the primary cost 2.4–3.2 s when the
   stream crossed it and 0–0.6 s when it did not, on every build. The lab was whole again 0–2 s
   after the rebooted switch answered REST, and 3 s after a power-cycled one finished booting,
   with the default `mlag-init-delay`, with 1m and with 5m alike (the option was accepted on
   7.25.2 and later; 7.24.7 has no such option). The RouterOS 7.25 bridge reference says the
   delay ends early once the peers have synchronized system IDs, which fits. Two differences
   from sirbryan's case remain untested: hardware (see 1), and which device rebooted. This lab
   reboots an MLAG peer; if his "office switch" is a device bonded to the pair, as host1 and
   host2 are here, the lab has no step for that yet.
3. **Otherwise the four builds behaved alike, within run-to-run spread.** With default options,
   no step's range on one build was clear of the others', except the reboot in 1. #343's one
   open build difference (the host-end silent member's return cost 4.2 s on 7.26beta8, 3.6 s
   elsewhere, one run each) is spread: with default options it cost 2.5–3.4 s on every build,
   three runs each.
4. **`lacp-strict=yes min-links=1` (7.26beta7 and beta8, 3 runs each) now also covers one-way
   loss.** Without it, a member dropping one direction kept the stream down for the whole 20 s
   hold on every build (39 runs, each direction), and clearing it cost another 18.7–20.7 s. With it, the stream
   came back inside the hold: 8.4–9.5 s for host1 → switch, 5.6–10.2 s for switch → host1, and
   clearing cost 0.0–0.4 s. For switch → host1, the two builds did not overlap: 9.4–10.2 s on
   7.26beta7 and 5.6–7.4 s on 7.26beta8 (3 runs each). The rest repeats #343 with three runs: a
   returning member on the stream's cable cost 0.0–0.3 s (2.6–2.8 s without it), and the
   host-end silent member cost 2.8–3.1 s and recovered (without it, still down when the step
   ended, 11.2–11.3 s, 39 of 39 runs).
5. **`mlag-lacp-fallback=no` kept the hosts' partner ID through a primary power loss in 9 of 9
   runs** (7.25.2, 7.26beta7, 7.26beta8). Every run without it, 36 of 36, saw both hosts' IDs
   change, and all 45 were back to the originals after power back. It changed nothing else the
   lab measures.
6. **A hung primary (guest paused 20 s, carrier kept) cost 2.3–3.4 s when the stream crossed
   it, 0 when it did not**, on every build and option: three missed 1 s LACPDUs. The peer link
   going down or coming back cost at most 0.4 s, and with it down both switches reported
   `peer port not running`.

## Setup

| | |
| --- | --- |
| Lab | `examples/mlag/mlag.ts` at `b8e22e7` (PR #385): two MLAG switches (switch1 primary by `mlag-priority`), two hosts each bonded to both with `lacp-rate=1sec`, spanning tree off; 18 steps while host1 pings host2 every 100 ms (see the example's README for each fault and how a gap is measured) |
| Host | GitHub `ubuntu-latest`, KVM, QEMU 10.2.1 (Ubuntu's package), Bun 1.4.4, `dgram` socket links, `--capture` on every run |
| Runs | 15 `integration.yml` dispatches on 2026-12-03, one per variant and round (`dispatches.tsv`): 45 legs, all passed, 10–23 min each. Plus 8 verification runs of PR #385 (two CI legs each in runs 47030619351 and 47033662117, four local KVM runs) |
| Records | `runs/sweep/<run-id>/<build>.json` and `runs/verification/`; captures were uploaded as the runs' `integration-results-*` artifacts (30-day retention) |

The variants: default options on 7.24.7, 7.25.2, 7.26beta7 and 7.26beta8; `--lacp-strict` on
the two 7.26 betas (4+); `--no-lacp-fallback` and `--mlag-init-delay` 1m and 5m on 7.25.2 and
the betas.

## How to read the tables

- **Cells** are the median, the range and the number of runs; `k*` counts runs still down
  when the step ended. Gaps are the longest time without a reply, to 100 ms (0.0 means no ping
  was lost at this cadence).
- **The stream's path is fixed per run.** host1's and host2's LACP hashes put both directions
  on one switch, and no run moved it. Which switch that is changes from run to run (the MACs
  are new each run), so a fault on the primary only costs anything in the runs whose stream
  crossed it, and a cable step only on the stream's cable. The tables split those steps.
- **The reboot rows count only runs whose lab came back whole**; the broken ones are in their
  own table and in finding 1.
- **"Lab whole again" after a reboot or restart is counted from when quickchr saw switch1 up**
  (REST answering after the reboot, `start()` returning after power back). The fault's own
  duration is quantized by quickchr's boot wait (about 5 s steps: 8, 13 or 19 s), so it says
  little; what follows it is polled every second.

## Results

Generated by `bun run test/lab/mlag-sweep/analyze.ts test/lab/mlag-sweep/runs`.

### Runs

| Variant | Build | Runs (stream path) |
| --- | --- | --- |
| defaults | 7.24.7 | 47036863539 (s2), 47036908514 (s1), 47036960466 (s2) |
| defaults | 7.25.2 | 47036863539 (s1), 47036908514 (s2), 47036960466 (s2) |
| defaults | 7.26beta7 | 47036863539 (s1), 47036908514 (s1), 47036960466 (s2) |
| defaults | 7.26beta8 | 47036863539 (s1), 47036908514 (s2), 47036960466 (s1) |
| --lacp-strict | 7.26beta7 | 47036872830 (s2), 47036918242 (s1), 47036970231 (s2) |
| --lacp-strict | 7.26beta8 | 47036872830 (s1), 47036918242 (s1), 47036970231 (s1) |
| --no-lacp-fallback | 7.25.2 | 47036881360 (s2), 47036928760 (s2), 47036980688 (s2) |
| --no-lacp-fallback | 7.26beta7 | 47036881360 (s1), 47036928760 (s2), 47036980688 (s2) |
| --no-lacp-fallback | 7.26beta8 | 47036881360 (s2), 47036928760 (s2), 47036980688 (s2) |
| --mlag-init-delay 1m | 7.25.2 | 47036890058 (s2), 47036938522 (s1), 47036990466 (s1) |
| --mlag-init-delay 1m | 7.26beta7 | 47036890058 (s1), 47036938522 (s2), 47036990466 (s1) |
| --mlag-init-delay 1m | 7.26beta8 | 47036890058 (s2), 47036938522 (s2), 47036990466 (s1) |
| --mlag-init-delay 5m | 7.25.2 | 47036899391 (s2), 47036949168 (s2), 47037000728 (s1) |
| --mlag-init-delay 5m | 7.26beta7 | 47036899391 (s1), 47036949168 (s1), 47037000728 (s2) |
| --mlag-init-delay 5m | 7.26beta8 | 47036899391 (s2), 47036949168 (s1), 47037000728 (s2) |

### Reboot of the primary: was the lab whole again within 4 min?

| Build | Sweep: not whole / runs | Verification runs: not whole / runs | Not whole, by stream path (all runs) |
| --- | --- | --- | --- |
| 7.24.7 | 1/3 | 4/5 | s1: 4/4, s2: 1/4 |
| 7.25.2 | 0/12 | 0/3 | s1: 0/6, s2: 0/9 |
| 7.26beta7 | 0/15 | 0/0 | s1: 0/8, s2: 0/7 |
| 7.26beta8 | 0/15 | 0/0 | s1: 0/7, s2: 0/8 |

### Defaults: longest gap, s

| Fault | 7.24.7 | 7.25.2 | 7.26beta7 | 7.26beta8 |
| --- | --- | --- | --- | --- |
| cable down, the stream's cable | 0.0 (0.0–0.0) n=3 | 0.0 (0.0–0.0) n=3 | 0.0 (0.0–0.0) n=3 | 0.0 (0.0–0.0) n=3 |
| cable down, the other cable | 0.0 (0.0–0.0) n=3 | 0.0 (0.0–0.0) n=3 | 0.0 (0.0–0.0) n=3 | 0.0 (0.0–0.0) n=3 |
| cable back, the stream's cable | 2.7 (2.7–2.7) n=3 | 2.8 (2.6–2.8) n=3 | 2.6 (2.6–2.8) n=3 | 2.6 (2.6–2.8) n=3 |
| cable back, the other cable | 0.0 (0.0–0.0) n=3 | 0.0 (0.0–0.0) n=3 | 0.0 (0.0–0.0) n=3 | 0.0 (0.0–0.0) n=3 |
| silent member, switch's end | 2.7 (2.6–2.8) n=3 | 2.9 (2.6–2.9) n=3 | 2.8 (2.7–2.8) n=3 | 2.6 (2.5–2.9) n=3 |
| …back | 2.6 (2.5–2.7) n=3 | 2.6 (2.5–2.7) n=3 | 2.7 (2.5–2.8) n=3 | 2.5 (2.5–2.6) n=3 |
| silent member, host1's end | 11.2 (11.2–11.3) n=3 3* | 11.2 (11.2–11.3) n=3 3* | 11.3 (11.2–11.3) n=3 3* | 11.3 (11.2–11.3) n=3 3* |
| …back | 3.0 (2.6–3.3) n=3 | 2.7 (2.7–3.4) n=3 | 2.7 (2.5–2.7) n=3 | 2.7 (2.5–3.4) n=3 |
| one-way loss, host1 → switch | 20.1 (20.1–20.2) n=3 3* | 20.1 (20.1–20.1) n=3 3* | 20.2 (20.2–20.2) n=3 3* | 20.2 (20.2–20.2) n=3 3* |
| …cleared | 19.8 (19.4–19.8) n=3 | 20.0 (19.7–20.3) n=3 | 19.9 (19.9–20.2) n=3 | 19.7 (19.3–19.9) n=3 |
| one-way loss, switch → host1 | 20.2 (20.2–20.2) n=3 3* | 20.2 (20.1–20.2) n=3 3* | 20.1 (20.1–20.2) n=3 3* | 20.2 (20.1–20.2) n=3 3* |
| …cleared | 19.8 (19.2–20.4) n=3 | 19.3 (19.1–19.5) n=3 | 20.0 (19.9–20.0) n=3 | 19.2 (18.7–19.3) n=3 |
| peer link down | 0.2 (0.0–0.2) n=3 | 0.0 (0.0–0.0) n=3 | 0.0 (0.0–0.0) n=3 | 0.0 (0.0–0.2) n=3 |
| peer link back | 0.0 (0.0–0.2) n=3 | 0.3 (0.0–0.3) n=3 | 0.0 (0.0–0.3) n=3 | 0.0 (0.0–0.3) n=3 |
| hung primary (20 s), stream crossed it | 3.1 n=1 | 3.1 n=1 | 3.2 (3.2–3.3) n=2 | 2.8 (2.8–2.9) n=2 |
| hung primary (20 s), stream did not | 0.0 (0.0–0.0) n=2 | 0.0 (0.0–0.0) n=2 | 0.0 n=1 | 0.0 n=1 |
| reboot of the primary (lab whole again), stream crossed it | — | 3.2 n=1 | 2.8 (2.4–3.2) n=2 | 3.0 (2.9–3.2) n=2 |
| reboot of the primary (lab whole again), stream did not | 0.0 (0.0–0.0) n=2 | 0.2 (0.0–0.4) n=2 | 0.0 n=1 | 0.0 n=1 |
| power loss on the primary, stream crossed it | 0.0 n=1 | 0.2 n=1 | 0.3 (0.2–0.4) n=2 | 0.2 (0.2–0.2) n=2 |
| power loss on the primary, stream did not | 0.0 (0.0–0.0) n=2 | 0.2 (0.0–0.4) n=2 | 0.0 n=1 | 0.0 n=1 |
| power back on the primary, stream crossed it | 0.2 n=1 | 0.4 n=1 | 0.0 (0.0–0.0) n=2 | 0.2 (0.2–0.2) n=2 |
| power back on the primary, stream did not | 0.3 (0.0–0.5) n=2 | 0.2 (0.0–0.4) n=2 | 0.0 n=1 | 0.0 n=1 |

### --lacp-strict: longest gap, s

| Fault | 7.26beta7 | 7.26beta8 |
| --- | --- | --- |
| cable down, the stream's cable | 0.0 (0.0–0.2) n=3 | 0.0 (0.0–0.0) n=3 |
| cable down, the other cable | 0.0 (0.0–0.0) n=3 | 0.0 (0.0–0.0) n=3 |
| cable back, the stream's cable | 0.2 (0.2–0.3) n=3 | 0.2 (0.0–0.2) n=3 |
| cable back, the other cable | 0.0 (0.0–0.0) n=3 | 0.0 (0.0–0.0) n=3 |
| silent member, switch's end | 2.9 (2.8–2.9) n=3 | 2.6 (2.4–2.8) n=3 |
| …back | 0.2 (0.0–0.2) n=3 | 0.0 (0.0–0.2) n=3 |
| silent member, host1's end | 2.8 (2.8–2.8) n=3 | 2.9 (2.9–3.1) n=3 |
| …back | 0.2 (0.0–0.2) n=3 | 0.2 (0.2–0.2) n=3 |
| one-way loss, host1 → switch | 8.6 (8.6–8.6) n=3 | 8.8 (8.4–9.5) n=3 |
| …cleared | 0.3 (0.2–0.3) n=3 | 0.2 (0.0–0.3) n=3 |
| one-way loss, switch → host1 | 9.6 (9.4–10.2) n=3 | 5.7 (5.6–7.4) n=3 |
| …cleared | 0.3 (0.2–0.4) n=3 | 0.4 (0.2–0.4) n=3 |
| peer link down | 0.0 (0.0–0.3) n=3 | 0.0 (0.0–0.0) n=3 |
| peer link back | 0.3 (0.0–0.3) n=3 | 0.0 (0.0–0.0) n=3 |
| hung primary (20 s), stream crossed it | 3.0 n=1 | 3.0 (2.8–3.4) n=3 |
| hung primary (20 s), stream did not | 0.0 (0.0–0.0) n=2 | — |
| reboot of the primary (lab whole again), stream crossed it | 3.0 n=1 | 2.7 (2.5–3.1) n=3 |
| reboot of the primary (lab whole again), stream did not | 0.0 (0.0–0.0) n=2 | — |
| power loss on the primary, stream crossed it | 0.2 n=1 | 0.2 (0.2–0.2) n=3 |
| power loss on the primary, stream did not | 0.0 (0.0–0.0) n=2 | — |
| power back on the primary, stream crossed it | 0.2 n=1 | 0.4 (0.4–0.5) n=3 |
| power back on the primary, stream did not | 0.0 (0.0–0.0) n=2 | — |

### --no-lacp-fallback: longest gap, s

| Fault | 7.25.2 | 7.26beta7 | 7.26beta8 |
| --- | --- | --- | --- |
| cable down, the stream's cable | 0.2 (0.0–0.2) n=3 | 0.0 (0.0–0.0) n=3 | 0.0 (0.0–0.2) n=3 |
| cable down, the other cable | 0.0 (0.0–0.0) n=3 | 0.0 (0.0–0.0) n=3 | 0.0 (0.0–0.0) n=3 |
| cable back, the stream's cable | 2.8 (2.7–2.8) n=3 | 2.6 (2.6–2.8) n=3 | 2.8 (2.7–2.8) n=3 |
| cable back, the other cable | 0.0 (0.0–0.0) n=3 | 0.0 (0.0–0.0) n=3 | 0.0 (0.0–0.0) n=3 |
| silent member, switch's end | 2.9 (2.8–2.9) n=3 | 2.8 (2.6–2.9) n=3 | 2.9 (2.8–3.0) n=3 |
| …back | 2.7 (2.6–2.7) n=3 | 2.5 (2.5–2.6) n=3 | 2.6 (2.6–2.6) n=3 |
| silent member, host1's end | 11.3 (11.3–11.3) n=3 3* | 11.3 (11.2–11.3) n=3 3* | 11.3 (11.2–11.3) n=3 3* |
| …back | 2.7 (2.5–2.8) n=3 | 2.6 (2.5–2.7) n=3 | 3.2 (2.5–3.2) n=3 |
| one-way loss, host1 → switch | 20.2 (20.2–20.2) n=3 3* | 20.2 (20.1–20.2) n=3 3* | 20.2 (20.1–20.2) n=3 3* |
| …cleared | 19.7 (19.6–19.7) n=3 | 19.7 (19.3–20.2) n=3 | 19.6 (19.3–19.7) n=3 |
| one-way loss, switch → host1 | 20.2 (20.1–20.2) n=3 3* | 20.1 (20.1–20.1) n=3 3* | 20.1 (20.1–20.2) n=3 3* |
| …cleared | 19.5 (19.5–19.7) n=3 | 19.2 (19.2–19.7) n=3 | 19.0 (18.9–19.3) n=3 |
| peer link down | 0.0 (0.0–0.0) n=3 | 0.0 (0.0–0.0) n=3 | 0.0 (0.0–0.0) n=3 |
| peer link back | 0.0 (0.0–0.0) n=3 | 0.0 (0.0–0.0) n=3 | 0.0 (0.0–0.0) n=3 |
| hung primary (20 s), stream crossed it | — | 3.0 n=1 | — |
| hung primary (20 s), stream did not | 0.0 (0.0–0.0) n=3 | 0.0 (0.0–0.0) n=2 | 0.0 (0.0–0.0) n=3 |
| reboot of the primary (lab whole again), stream crossed it | — | 3.0 n=1 | — |
| reboot of the primary (lab whole again), stream did not | 0.0 (0.0–0.0) n=3 | 0.0 (0.0–0.0) n=2 | 0.0 (0.0–0.0) n=3 |
| power loss on the primary, stream crossed it | — | 0.3 n=1 | — |
| power loss on the primary, stream did not | 0.0 (0.0–0.0) n=3 | 0.0 (0.0–0.0) n=2 | 0.0 (0.0–0.0) n=3 |
| power back on the primary, stream crossed it | — | 0.3 n=1 | — |
| power back on the primary, stream did not | 0.0 (0.0–0.0) n=3 | 0.0 (0.0–0.0) n=2 | 0.0 (0.0–0.0) n=3 |

### --mlag-init-delay 1m: longest gap, s

| Fault | 7.25.2 | 7.26beta7 | 7.26beta8 |
| --- | --- | --- | --- |
| cable down, the stream's cable | 0.0 (0.0–0.0) n=3 | 0.0 (0.0–0.0) n=3 | 0.0 (0.0–0.2) n=3 |
| cable down, the other cable | 0.0 (0.0–0.0) n=3 | 0.0 (0.0–0.0) n=3 | 0.0 (0.0–0.0) n=3 |
| cable back, the stream's cable | 2.7 (2.7–2.8) n=3 | 2.6 (2.6–2.7) n=3 | 2.7 (2.7–2.8) n=3 |
| cable back, the other cable | 0.0 (0.0–0.0) n=3 | 0.0 (0.0–0.0) n=3 | 0.0 (0.0–0.0) n=3 |
| silent member, switch's end | 2.8 (2.4–2.9) n=3 | 2.8 (2.4–2.9) n=3 | 2.6 (2.5–2.9) n=3 |
| …back | 2.6 (2.6–2.8) n=3 | 2.6 (2.5–2.8) n=3 | 2.6 (2.5–2.7) n=3 |
| silent member, host1's end | 11.3 (11.2–11.3) n=3 3* | 11.2 (11.2–11.2) n=3 3* | 11.3 (11.2–11.3) n=3 3* |
| …back | 2.7 (2.5–3.0) n=3 | 2.7 (2.6–2.7) n=3 | 2.7 (2.5–3.4) n=3 |
| one-way loss, host1 → switch | 20.1 (20.1–20.2) n=3 3* | 20.2 (20.1–20.2) n=3 3* | 20.2 (20.1–20.2) n=3 3* |
| …cleared | 20.1 (19.4–20.7) n=3 | 19.9 (19.8–20.2) n=3 | 19.4 (19.1–20.0) n=3 |
| one-way loss, switch → host1 | 20.2 (20.1–20.2) n=3 3* | 20.2 (20.1–20.2) n=3 3* | 20.2 (20.2–20.2) n=3 3* |
| …cleared | 19.5 (19.4–19.7) n=3 | 19.4 (19.3–19.7) n=3 | 19.0 (18.9–19.4) n=3 |
| peer link down | 0.0 (0.0–0.3) n=3 | 0.0 (0.0–0.2) n=3 | 0.0 (0.0–0.4) n=3 |
| peer link back | 0.0 (0.0–0.3) n=3 | 0.0 (0.0–0.3) n=3 | 0.3 (0.0–0.3) n=3 |
| hung primary (20 s), stream crossed it | 2.6 (2.3–2.8) n=2 | 3.1 (2.8–3.3) n=2 | 3.2 n=1 |
| hung primary (20 s), stream did not | 0.0 n=1 | 0.0 n=1 | 0.0 (0.0–0.0) n=2 |
| reboot of the primary (lab whole again), stream crossed it | 2.9 (2.7–3.0) n=2 | 3.0 (2.9–3.2) n=2 | 3.0 n=1 |
| reboot of the primary (lab whole again), stream did not | 0.0 n=1 | 0.0 n=1 | 0.0 (0.0–0.0) n=2 |
| power loss on the primary, stream crossed it | 0.3 (0.2–0.3) n=2 | 0.4 (0.2–0.5) n=2 | 0.2 n=1 |
| power loss on the primary, stream did not | 0.0 n=1 | 0.4 n=1 | 0.0 (0.0–0.0) n=2 |
| power back on the primary, stream crossed it | 0.2 (0.0–0.3) n=2 | 0.1 (0.0–0.2) n=2 | 0.4 n=1 |
| power back on the primary, stream did not | 0.4 n=1 | 0.0 n=1 | 0.2 (0.0–0.4) n=2 |

### --mlag-init-delay 5m: longest gap, s

| Fault | 7.25.2 | 7.26beta7 | 7.26beta8 |
| --- | --- | --- | --- |
| cable down, the stream's cable | 0.2 (0.0–0.2) n=3 | 0.0 (0.0–0.2) n=3 | 0.0 (0.0–0.0) n=3 |
| cable down, the other cable | 0.0 (0.0–0.0) n=3 | 0.0 (0.0–0.0) n=3 | 0.0 (0.0–0.0) n=3 |
| cable back, the stream's cable | 2.8 (2.6–2.8) n=3 | 2.7 (2.6–2.7) n=3 | 2.8 (2.6–2.8) n=3 |
| cable back, the other cable | 0.0 (0.0–0.0) n=3 | 0.0 (0.0–0.0) n=3 | 0.0 (0.0–0.0) n=3 |
| silent member, switch's end | 2.9 (2.6–2.9) n=3 | 2.8 (2.5–2.9) n=3 | 2.9 (2.9–2.9) n=3 |
| …back | 2.7 (2.6–2.7) n=3 | 2.6 (2.6–2.8) n=3 | 2.5 (2.5–2.9) n=3 |
| silent member, host1's end | 11.2 (11.2–11.3) n=3 3* | 11.3 (11.2–11.3) n=3 3* | 11.3 (11.2–11.3) n=3 3* |
| …back | 2.5 (2.5–3.5) n=3 | 2.7 (2.5–3.6) n=3 | 2.8 (2.7–3.5) n=3 |
| one-way loss, host1 → switch | 20.2 (20.1–20.2) n=3 3* | 20.2 (20.2–20.2) n=3 3* | 20.2 (20.1–20.2) n=3 3* |
| …cleared | 19.8 (19.3–20.0) n=3 | 20.2 (19.2–20.3) n=3 | 19.9 (19.7–19.9) n=3 |
| one-way loss, switch → host1 | 20.1 (20.1–20.2) n=3 3* | 20.1 (20.1–20.2) n=3 3* | 20.2 (20.1–20.2) n=3 3* |
| …cleared | 19.4 (18.8–19.8) n=3 | 19.5 (19.0–19.8) n=3 | 19.6 (19.1–19.6) n=3 |
| peer link down | 0.2 (0.0–0.4) n=3 | 0.0 (0.0–0.3) n=3 | 0.3 (0.0–0.3) n=3 |
| peer link back | 0.3 (0.0–0.3) n=3 | 0.0 (0.0–0.3) n=3 | 0.3 (0.0–0.3) n=3 |
| hung primary (20 s), stream crossed it | 2.7 n=1 | 2.7 (2.3–3.1) n=2 | 2.9 n=1 |
| hung primary (20 s), stream did not | 0.0 (0.0–0.0) n=2 | 0.0 n=1 | 0.0 (0.0–0.0) n=2 |
| reboot of the primary (lab whole again), stream crossed it | 2.7 n=1 | 2.7 (2.4–3.0) n=2 | 2.9 n=1 |
| reboot of the primary (lab whole again), stream did not | 0.3 (0.0–0.6) n=2 | 0.0 n=1 | 0.0 (0.0–0.0) n=2 |
| power loss on the primary, stream crossed it | 0.2 n=1 | 0.3 (0.2–0.4) n=2 | 0.2 n=1 |
| power loss on the primary, stream did not | 0.0 (0.0–0.0) n=2 | 0.0 n=1 | 0.0 (0.0–0.0) n=2 |
| power back on the primary, stream crossed it | 0.2 n=1 | 0.2 (0.2–0.2) n=2 | 0.4 n=1 |
| power back on the primary, stream did not | 0.2 (0.0–0.4) n=2 | 0.4 n=1 | 0.0 (0.0–0.0) n=2 |

### Partner IDs after power loss on the primary (both hosts against their IDs before it)

| Variant | changed | unchanged | back to the original after power back |
| --- | --- | --- | --- |
| defaults | 12 | 0 | 12 of 12 |
| --lacp-strict | 6 | 0 | 6 of 6 |
| --no-lacp-fallback | 0 | 9 | 9 of 9 |
| --mlag-init-delay 1m | 9 | 0 | 9 of 9 |
| --mlag-init-delay 5m | 9 | 0 | 9 of 9 |

### Lab whole again after switch1 answered REST, s (reboot) / after its restart returned (power back)

| Variant | Reboot | Power back | switch1's restart (boot), power back |
| --- | --- | --- | --- |
| defaults | 0.0 (0.0–1.0) n=11 | 3.0 (3.0–3.0) n=12 | 13.6 (8.6–13.8) n=12 |
| --lacp-strict | 0.0 (0.0–1.0) n=6 | 3.0 (3.0–3.1) n=6 | 11.1 (8.6–13.7) n=6 |
| --no-lacp-fallback | 0.0 (0.0–2.0) n=9 | 3.0 (3.0–3.0) n=9 | 13.6 (8.6–13.8) n=9 |
| --mlag-init-delay 1m | 0.0 (0.0–1.0) n=9 | 3.0 (3.0–3.0) n=9 | 13.7 (8.6–13.8) n=9 |
| --mlag-init-delay 5m | 0.0 (0.0–1.0) n=9 | 3.0 (3.0–3.0) n=9 | 13.6 (8.6–13.8) n=9 |

## Why the 7.24.7 reboot breaks only sometimes

Follow-up to finding 1: one 7.24.7 lab on a local KVM host, switch1 rebooted 10 times in a row
with `/system/reboot`, every cable captured. A reboot is "broken" when the lab is not whole
120 s after it (finding 1's state); a broken one is then restored with a power cycle, which
worked every time and brought the original partner IDs back. Odd reboots ran host1's 100 ms
ping stream through the reboot, even ones ran nothing.

| Run | What switch1 heard while it booted | Broken |
|---|---|---|
| plain | everything (the lab as in the sweep) | 6 of 10 (stream 4/5, no stream 2/5) |
| host ports shielded | nothing from the hosts until it answered REST | 6 of 10 (stream 4/5, no stream 2/5) |
| peer port shielded | nothing from switch2 until it answered REST | **0 of 10** |

"Shielded" is quickchr's `fault()` dropping every frame arriving on that switch1 port, set
before the reboot request and cleared as soon as switch1 answered REST again; carrier stays up.

What the captures show:

- **The bad ID is in switch1's first message.** The peer-link protocol (ethertype 0x88b5) runs
  as a small session with sequence and acknowledgement numbers; after each reboot switch2 opens a
  new one and sends the same messages whether the reboot breaks or not. In every broken reboot
  (12 of 12) switch1 answers with a 112-byte message, 10 ms after the session opens, that names
  a system ID for each MLAG bond: the random IDs the hosts then see (`42:21:79:E5:EA:E8` and
  `DA:2A:09:B0:17:20` in plain reboot 6). No reboot that came back whole (0 of 8) has that message;
  switch1 announces its real bond MAC later in the exchange instead.
- **The bond MACs never changed.** `/interface/bonding` on switch1 showed the same MAC on each
  bond before and after every reboot, broken or not. The random ID exists only in MLAG and LACP.
- **switch1's first LACP message to each host already carries the random ID**, about 0.25 s
  after the peer session opens. It is fixed before the hosts hear anything.
- **Queued host frames are not the cause.** Because carrier stays up, the hosts' frames pile up
  in the socket while switch1 boots and arrive in one burst when its NIC comes back. Shielding the
  host ports removed that burst and changed nothing (6 of 10).

- **The newer builds have the same race but recover.** The same 10 plain reboots on 7.25.2 and
  7.26beta8 never broke, yet switch1 announced random IDs on the peer link in 5 of 10 and 6 of 10
  of them. Each time it announced its real bond MACs 30–60 ms later, and every LACP message
  it sent the hosts carried the real MAC. On 7.24.7 the order on the peer link is the same
  (random IDs, then the real ones 20 ms later), but its LACP keeps the random one.

So the outcome depends on which comes first in switch1's boot: the MLAG peer session, or the
bonds getting their final system ID. On 7.24.7, LACP keeps the ID that was announced first;
7.25.2 and later follow the correction. Holding the session back until the boot has finished (the
peer shield here, or a power cut, where the cables are down) always gave the right ID. The
reboots with the ping stream broke more often (8 of 10, against 4 of 10 without), and with the
stream switch1 took longer to answer REST; that fits a timing race, but 20 reboots don't
establish it. 7.25.2 and later never broke in the sweep (0 of 45) or in these runs (0 of 20).

The harness is `reboot-race/loop.ts.part`, spliced into mlag.ts by `reboot-race/build.ts`; the
runs' records are `reboot-race/{plain,shield-host,shield-peer}.json` (7.24.7) and
`reboot-race/plain-{7.25.2,7.26beta8}.json`. From a run directory with its captures (the
captures themselves are not committed), `reboot-race/peer.py` lists each reboot's peer-link
exchange and `reboot-race/ids.py` lists the IDs switch1 announced and sent, flagging random ones.

## The lab changes the sweep needed

The first verification dispatch (run 47030619351) failed on 7.24.7 with "the lab did not
settle within 240 s", and the failing step left no record. PR #385 changed `examples/mlag` so
that:

- a step that can't be measured is recorded before the run fails, and the message names the
  MLAG and bond state the lab last read (how finding 1 was found);
- the reboot step reports a pair still broken, or a stream still down, at its 4 min deadline
  instead of ending the run, and the power cut after such a reboot is measured without a
  lead-in, as the way back. Without that, every 7.24.7 run would have stopped before the power
  steps;
- `bad parameter` counts as a rejected command: 7.24.7 answers `mlag-init-delay` with it,
  and the lab would otherwise have run the defaults under the option's name.

## Limits

- Three runs per cell, one platform (x86, KVM), CHRs only, on hosted runners. Ranges that
  overlap are treated as the same; a non-overlapping pair of three-run ranges (finding 4's
  one-way loss on the two betas) is a lead, not a measured difference.
- The hosts are RouterOS CHRs. Forwarding is the software bridge, not a switch chip, and a
  CHR reboot keeps carrier (finding 1).
- Each step's gap comes from single REST pings timed on the host, so a step can only show
  outages longer than the probe cadence (100 ms) and fails as inconclusive if two probes are
  more than 1 s apart (none was in this sweep).
- `--mlag-init-delay` above 3m makes the reboot step's observation period outlast its 4 min
  deadline, where the lab can't measure the step's end reliably (examples/mlag/README.md).
  In all 9 of the 5m runs here the reboot and power-back steps recovered with the lab whole, so
  their results stand, but a delay above 3m is not a supported variant.
- The reboot table's 7.24.7 count mixes the sweep (3 runs) with the PR's verification runs
  (5): the same lab, with the record changes above made between them.

## Reproduce

```sh
# one variant across builds, one CI dispatch (a round); repeat for more runs
gh workflow run integration.yml --ref main -f platforms=linux-x86 \
  -f run-integration=false -f example-filter=mlag \
  -f routeros-targets=7.24.7,7.25.2,7.26beta7,7.26beta8 \
  -f example-args="--capture {output}/pcap"
gh run download <run-id> -p 'integration-results-*' -D runs/sweep/<run-id>

# or locally, one run
bun run examples/mlag/mlag.ts --version 7.24.7 --json run.json --capture ./caps

bun run test/lab/mlag-sweep/analyze.ts test/lab/mlag-sweep/runs

# the reboot race, locally (about 25 min a run on KVM)
bun run test/lab/mlag-sweep/reboot-race/build.ts
bun run .scratch/mlag-reboot-race/race.ts --version 7.24.7 --iterations 10 \
  [--shield host|peer] --capture <dir>/caps --race-json <dir>/race.json
python3 -I test/lab/mlag-sweep/reboot-race/ids.py <dir>
```

The downloaded artifacts hold `integration-results-linux-x86-<build>/mlag.json`; the records in
`runs/sweep/` are those files renamed to `<build>.json`.
