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
   stream crossed it (7.25.2 and later; no 7.24.7 reboot that came back whole had the stream
   through the primary) and 0–0.6 s when it did not. The lab was whole again 0–1 s
   after the rebooted switch answered REST (0–2 s with `mlag-lacp-fallback=no`), and 3 s after
   a power-cycled one finished booting, with `mlag-init-delay` unset (1m, the default), set to
   1m and set to 5m alike (the option was accepted on
   7.25.2 and later; 7.24.7 has no such option). The RouterOS 7.25 [bridge reference](https://manual.mikrotik.com/docs/7.25/cli-reference/interface/bridge/#mlag-init-delay) says the
   delay ends early once the peers have synchronized system IDs, which fits. Two differences
   from sirbryan's case remained: hardware (see 1, still untested), and which device rebooted.
   His "office switch" is a member of another MLAG pair bonded to the core pair (274744 #15),
   which is UC3: the two-pair runs in finding 7 cover it, and didn't reproduce it either.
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
7. **(#345) Two pairs (UC3): a primary reboot cost 6.8–17.2 s and a hung primary the whole hang**
   on 7.25.2 and 7.26beta8. The captures show narrowin's Finding 2 mechanism: the far pair
   keeps sending into the hung switch's leg. `lacp-strict` on the inter-pair bond cut every
   fault to about 3 s or less (7.26beta8, 4–5 aimed runs per fault, 2.0–3.1 s; a validation
   run later measured 3.2 s and 3.3 s). A power cut cost 0.5 s at
   most. The far end of the faulted switch's leg was out of its bond 4–14 s per reboot; the
   other leg never left. That is nowhere near sirbryan's 90 s. 7.24.7 broke on every primary
   reboot. [Two pairs](#two-pairs-345).
8. **(#345) Looped-back frames:**
   - **7.24.7:** a reboot loops broadcasts back to the hosts (single pair) and floods (two pairs).
   - **7.25.2 to 7.26beta8:** nothing looped in 44 single-pair runs, which had only the hosts'
     discovery broadcasts every 30 s to loop. With a flood stream (two pairs), one to three
     frames came back on the other member as the faulted switch came back from a reboot or
     power cut, in 8 of 21 runs.
   - **7.26rc1 and later: more frames, from an older fault.** With two pairs and the flood stream,
     7.26rc1 looped 122–203 frames a run and 7.26beta8 0 or 1, six runs each on the same day and
     lab code. Frames loop while the rebooted switch has its ports up and no MLAG session. In runs
     that dropped the peer link at most, 0–14 came back in steps where that lasted up to 1.4 s, 24–51
     where it lasted 5 s or more. With all three of its cables dropped, none came back at the rejoin in
     four reboots of 7.26rc4 with 10.5–10.8 s of it
     ([all cables down](#all-cables-down-at-the-reboot)). 7.25.3 and
     7.26beta8 loop just as much when the session is held off that long, but by themselves they
     reconnect in about 1 s. Since 7.26rc1 a peer that was told of a
     reboot reconnects only 15 s later. [Session or build?](#does-the-loop-follow-the-session-or-the-build-469)

   [Looped-back frames](#looped-back-frames-in-the-sweeps-captures-345).
9. **(#345) host1 never reported a static `lacp-system-id` set on an MLAG bond**, on 7.24.7, 7.25.2
   or 7.26beta8: bonds created before or after MLAG during setup, bonds created or the ID set
   on a pair already connected, and across a 7.24.7 → 7.25.2 upgrade. Without MLAG it does.
   [Static ID](#a-static-lacp-system-id-on-both-peers-345).
10. **(#431) On 7.26rc1 a primary reboot costs more than on 7.26beta8.** With the defaults
    it cost 13.5–13.6 s when the stream crossed the primary and 6.6 s when it did not: 10.4 s
    and 6.6 s more than the same-day 7.26beta8 control (3.1–3.2 s and 0.0 s). With
    `--lacp-strict` it cost 12.6–14.9 s whichever switch the stream used (2.5–3.1 s crossing
    on 7.26beta8 in the earlier sweep). With `--no-lacp-fallback`, 6.2–7.2 s crossing and 0.0 s
    not, where the earlier sweep had no crossing 7.26beta8 run to compare with. With two pairs,
    13.6–14.8 s (7.5–7.6 s on 7.26beta8, older lab code) and 6.7–6.8 s with `--lacp-strict`
    (2.1–2.9 s). Two changes show in the captures. The secondary moves to its own LACP ID within
    about a second of the reboot request, with fallback on. The hosts drop their member to it
    until it moves back about 15 s later; in one run they rejoined on its own ID at 7.8–8.1 s
    instead. The rebooted switch also comes back with its members held out of collecting 5–8 s
    longer than on 7.26beta8 (its first LACPDU to its first Collecting and Distributing: 8.2–8.6 s
    against 2.3 s). Read these as the cost of what 7.26rc1 does on purpose, not as failover that got
    worse: MikroTik says 7.26rc1 tells the peer about a reboot and drops the session (274744 #127), and
    in this lab's reboots 7.26beta8 never left `connected`, so it never fell back at all. A hung primary costs about the same as before: rc1's heartbeat fix shows in
    the captures. Where the stream avoided the hung switch with fallback on, it added a 0.4–0.5 s
    gap in two of three runs (0.0 s in the third and on 7.26beta8).
    [7.26rc1](#726rc1-431).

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

## Looped-back frames in the sweep's captures (#345)

The forum thread (274744) lists a 7.25.2 and 7.26beta7 fix, "packets looped back to a
dual-connected bond", and narrowin's Finding 1 says it doesn't fully hold on CHR. The sweep
captured every cable in every run, so `loops.py` reads those captures. A host's bond sends
each frame on one member only, so a frame seen on both of a host's cables within 50 ms is a
second copy some switch delivered. It counts two kinds:

- **back at sender:** a frame from the host itself (its own source MAC) came back on its other cable;
- **twice at a host:** a frame from someone else reached the host on both cables.

The sweep ran no flood stream: the ping stream is unicast to a learned MAC. So the frames
that could loop were the hosts' own MNDP and CDP broadcasts, every 30 s. A loop shorter than
30 s can be missed, and so can a second copy more than 50 ms after the first.

| Build | Runs with captures | Runs with looped frames | Where |
| --- | --- | --- | --- |
| 7.24.7 | 5 | 3 | all in the reboot of the primary, in the 3 reboots that came back with the pair's real LACP ID |
| 7.25.2 | 14 | 0 | |
| 7.26beta7 | 15 | 0 | |
| 7.26beta8 | 15 | 0 | |

**On 7.24.7 the rebooted primary sent the peer link's broadcasts back out the hosts' bonds.**
In each of the 3 runs, from about 17 s after the reboot (once switch1 was back) until the
power cut about 75 s later, every MNDP and CDP broadcast from either host came back:

- to its sender, through switch1;
- to the other host, on both its cables.

The second copy came 0.0–0.7 ms after the first. The MNDP frames, whose content is unique,
also appear in both switches' peer-link captures. CDP repeats the same bytes every time, so
its copies can't be traced to one crossing. No event fell within 1.5 s of a step boundary,
where capture-clock lag could put it in the wrong step.

That is 24 events per run, 8 per 30 s cycle, and none in any other step. In the 2 reboots
that came back with a random LACP ID (finding 1), no frame looped. So on 7.24.7 a reboot of
the primary either breaks the LACP ID or loops the broadcasts.

**7.25.2, 7.26beta7 and 7.26beta8 looped nothing in 44 runs, in every variant.** That covers
the hosts' discovery broadcasts every 30 s, matched within 50 ms: no loop that lasted 30 s,
like 7.24.7's. A shorter one could fall between them. The two-pair runs add a flood stream
(10 pings a second), which catches short loops. Their results are in [Two pairs](#two-pairs-345).

```sh
python3 -I test/lab/mlag-sweep/loops.py <run dir>...   # a dir with mlag.json and pcap/
```

## A static `lacp-system-id` on both peers (#345)

sirbryan (274744 #19 and #32) set the same `lacp-system-id` on both peers' MLAG bonds. The
neighbors kept seeing the pair's own ID: on 7.24.7, and on 7.25.2 for bonds made before the
upgrade. `lacp-system-id.ts` boots switch1 and switch2 (MLAG, STP off, switch1 primary) and
host1, bonded to both. For each case it sets `02:00:00:00:AA:01` on both switches' host1 bonds
and reads the partner system ID on host1's two members. That ID is the actor system ID in the
switches' LACPDUs.

| Case | 7.24.7 (3 runs) | 7.24.7 → 7.25.2 upgrade | 7.25.2 | 7.26beta8 |
| --- | --- | --- | --- | --- |
| `before`: bonds with the ID, then MLAG on the bridge (this lab's order) | switch1's bond MAC | switch1's bond MAC, after the upgrade and after a further reboot | switch1's bond MAC | switch1's bond MAC |
| `after`: MLAG bridge first, then the bonds with the ID, during setup | switch1's bond MAC | switch1's bond MAC | switch1's bond MAC | switch1's bond MAC |
| `after-connected`: peer link only; once MLAG is connected, the bonds with the ID | switch1's bond MAC | switch1's bond MAC | switch1's bond MAC | switch1's bond MAC |
| `set-later`: bonds without the ID; once MLAG is connected, `set` it on both | switch1's bond MAC in 2 runs; **in 1, no verdict** (below) | switch1's bond MAC | switch1's bond MAC | switch1's bond MAC |
| `none`: no ID (control) | switch1's bond MAC (2 runs) | switch1's bond MAC | switch1's bond MAC | switch1's bond MAC |
| `no-mlag`: the ID, no `mlag-id`, no MLAG on the bridge | **the static ID** (2 runs) | **the static ID** | **the static ID** | **the static ID** |

**With MLAG on the bridge host1 never reported the static ID**: on each build tested
(7.24.7, 7.25.2, 7.26beta8) and across the upgrade, whether the bonds and ID were set during
setup, before or after MLAG, or on a pair already connected. RouterOS kept the setting on
both bonds (`print` shows it) and offered the primary's bond MAC instead, the same as with no
ID. Without MLAG the same setting is used. So the 7.25.2 fix for bonds created before MLAG
doesn't change this: RouterOS ignores a static `lacp-system-id` on an MLAG bond. That matches
sirbryan, and the 7.24.7 → 7.25.2 upgrade didn't change it either. Each reading is host1's
view once its bond is whole, at least 5 s after the change; what the switches sent in
between isn't read.

**On 7.24.7, setting the ID on a running pair once split host1's bond** (1 of 3 runs): host1's
member to switch1 saw a random system ID (`DE:35:0B:AA:BC:A4`), the other member the pair's
real one, and the bond was still split 60 s later, so the case has no verdict. That run
stopped there (the probe now records such a case and goes on), so its `none` and `no-mlag`
come from the other two runs. It looks like the 7.24.7 reboot race (finding 1). The other
builds' `set-later` stayed whole: 7.25.2 twice (its own run and the upgrade's second half),
7.26beta8 once.

The upgrade column configures `before` on 7.24.7, upgrades both switches in place with
`/system/package/update` (which needs internet through the management NIC), reads host1
again, reboots and reads again, then runs the other cases on the upgraded install. Records:
`runs/lacp-system-id/<build>.json` (7.24.7: `7.24.7.json`, `-run2`, `-run3`), all from
the probe as of PR #389's final review: it checks both switches' builds and gives a case
whose host bond never aggregates no verdict instead of "no". Every other reading had host1's
bond whole on both members.

```sh
bun run test/lab/mlag-sweep/lacp-system-id.ts --version 7.25.2 [--upgrade stable] [--json <file>]
```

## Two pairs (#345)

[#345](https://github.com/tikoci/quickchr/issues/345) adds `examples/mlag --two-pair`: six
CHRs, two MLAG pairs (switch-a1/a2 and switch-b1/b2, the `1` switch primary) joined by one
MLAG bond, `inter-pair`, with legs `ab1` (switch-a1–switch-b1) and `ab2` (switch-a2–switch-b2).
host1 is on pair A, host2 on pair B. It follows narrowin's two-pair lab and is the forum's UC3.
Spanning tree is off. Every fault is on pair A; before each one the lab aims host1's stream so
that both directions cross the switch it is about to fault (see the example's README). Each
step also reads every switch's `inter-pair` member once a second, to time how long each leg is
out of the bond.

| | |
| --- | --- |
| Lab | `examples/mlag/mlag.ts --two-pair --flood --capture`, PR for #345 (rounds 1–3 at `72ae303`, rounds 4–5 at `e9f0d03`, which aims from three extra sources instead of one) |
| Host | GitHub `ubuntu-latest`, KVM, as above |
| Runs | 13 `integration.yml` dispatches on 2026-12-03 (`two-pair/dispatches.tsv`): 26 legs, all passed. Defaults on 7.24.7, 7.25.2 and 7.26beta8 (5 runs each); `--mlag-init-delay 1m` on 7.25.2 and 7.26beta8 (3 each); `--lacp-strict` on 7.26beta8 (5) |
| Records | `two-pair/runs/<run-id>/<build>.json`; tables from `bun run test/lab/mlag-sweep/two-pair/analyze.ts test/lab/mlag-sweep/two-pair/runs` |
| Validation | PR #389's reviewed code (`e6404e1`), one run each, not in the tables: runs 47215039496 (defaults on 7.24.7, 7.25.2, 7.26beta8) and 47215054579 (`--lacp-strict`, 7.26beta8), all passed and aimed, except 7.24.7's power steps after its broken primary reboot (path record stale, as in the archived 7.24.7 runs). Gaps, hang / primary reboot / power loss / power back / secondary reboot: 7.25.2 20.3 / 9.6 / 0.5 / 2.5 / 9.5 s, 7.26beta8 20.7 / 7.1 / 0.2 / 2.6 / 7.1 s, `lacp-strict` 3.2 / 3.3 / 0.0 / 0.2 / 3.0 s; 7.24.7's primary reboot broke again, and its secondary reboot cost 13.6 s, below the archived 7.24.7 range (20.4–53.2 s). Far legs out 4–7 s per reboot. Unknown-unicast stream: none on the wire in any of the four (the fix pinning it to the bond came after). Run 47215070237 checked the single pair on 7.25.2 and 7.26beta8. Run 47218757802 checked the flood fix (`fe8de17`, defaults, 7.25.2 and 7.26beta8): both streams ran (4,415/4,415 and 4,092/4,094 pings on the wire); gaps 20.3 / 7.0 / 0.0 / 2.5 / 6.7 s and 20.8 / 8.1 / 0.0 / 2.7 / 8.2 s; far legs out 3–6 s per reboot; one looped broadcast ping at 7.26beta8's secondary reboot. Looped frames on the five newer-build validation legs (`loops.py` on their captures): 47215039496 none; 47215054579 (`lacp-strict`) two at power back, an ARP request and a broadcast ping back at host1 via switch-a1; 47218757802 the one above. Across these runs, values outside the tables' ranges: `lacp-strict` 3.2 and 3.3 s, the 6.7 s secondary reboot, a 3 s far leg, and 7.24.7's 13.6 s |

In rounds 1–3 (18 legs) the single extra source missed the faulted switch in 7 legs: 19 "not
crossed" entries. 4 of those legs are on 7.25.2 or 7.26beta8 and missed the primary's four
steps; one 7.25.2 leg and two 7.24.7 legs missed only the secondary reboot. Power back is classed by the power cut's path, taken
before the cut. With three extra sources (rounds 4–5, 8 legs) no step missed. 10 entries on
7.24.7 are "unknown": the power cut and power back after a broken reboot, whose path record is
minutes old.

PR #389's review changed the lab after these runs, without touching what a step measures:

- `aimAt()` also requires the inter-pair legs to match, and every crossing step here passes that test.
- The leg watcher stamps a reading when it is answered, and no longer counts unreadable time as out.
- A secondary reboot that leaves the lab broken now fails the run.

The far pair's legs, the only ones tabulated, were readable in every step of every run. These
runs' watcher stamped each reading when its request went out, a second at most from when it
was answered, so leg times are to about 1 s. Every number in this section comes from these
26 runs on Linux x86 with KVM. The runs on PR #389's final code are validation only (see
Runs).

### What it found

1. **A primary reboot costs more with two pairs, but less than narrowin measured.** On 7.25.2
   and 7.26beta8 (13 runs that crossed the rebooted switch, default and 1m `mlag-init-delay`)
   it cost 6.8–17.2 s, median about 7.5 s. A single pair costs 2.4–3.2 s. narrowin's Finding 2
   is 19.7–23 s with STP off (7.26beta7, containerlab). A reboot of the **secondary** cost
   about the same, 6.8–11.5 s (15 runs). Sledge's ≤ 1 s for a secondary reboot (hardware,
   RSTP) doesn't hold here.
2. **A hung primary takes the stream down for the whole hang: Finding 2's mechanism.** With
   switch-a1 paused for 20 s, the stream was down 20.1–21.1 s in all 13 crossing runs on 7.25.2
   and 7.26beta8 (0 when the stream didn't cross it). A single pair costs 2.3–3.4 s. The
   captures show why. host1 moved its requests to switch-a2 after about 3 s, but host2's replies
   still reached switch-b1, and switch-b1 kept sending them down `ab1` into the paused switch
   for the whole hang. Its own `monitor-slaves` had shown that leg out of the bond since about 3
   s. That is narrowin's "MLAG bond without an LACP partner keeps forwarding".
3. **`lacp-strict=yes min-links=1` on the inter-pair bond fixes it here** (7.26beta8, 5 runs;
   aimed at the faulted switch in 4 for the primary's faults and 5 for the secondary reboot).
   Hang 2.0–3.1 s, primary reboot 2.1–2.9 s, secondary reboot 2.3–3.1 s, power loss
   0.0–0.5 s, power back 0.2–0.4 s. The validation run on the reviewed code measured 3.2 s
   and 3.3 s for the first two, so "about 3 s" is the safer summary. During the hang the captures show the replies crossing
   on `ab2` from about 3 s in (LACP's timeout), and none going down `ab1` after that.
   This disagrees with narrowin's two-pair strict lab, which measured 19.2–19.4 s for a primary
   reboot (its 28 November run, 7.26beta7). The build, the harness (containerlab), the hosts
   (Linux) and the platform all differ from this lab, so this doesn't say which is right.
4. **Power loss avoids it.** A power cut (guest paused, the far ends' carrier dropped) cost
   0.0–0.5 s on 7.25.2 and 7.26beta8 in every variant (0.2–1.4 s on 7.24.7), and power back 2.5–2.7 s when the stream crossed the
   switch (0.2–0.4 s with `lacp-strict`). narrowin lists power loss on two pairs as not
   verified. Power back costs more than in the single pair (0.0–0.5 s). These runs don't
   separate two causes: the second pair, and the way power returns (an in-place `reset()`
   here, a QEMU restart there).
5. **sirbryan's 90 s vs 40 s per leg is not reproduced.** After a primary reboot the far end of
   the rebooted switch's leg (switch-b1's member) was out of its bond 4–14 s, and switch-b2's
   member after a secondary reboot 4–9 s, on 7.25.2 and 7.26beta8 (21 runs each). The far
   end of the other leg never left the bond. With `mlag-init-delay` 1m it was 4–9 s. After
   power back the far leg returned 12–20 s after the reset. None of these come near 40 or
   90 s. This is LACP's view, read about once a second (collecting and distributing), not
   forwarding: the stream's gaps are in finding 1. The rebooted switch's own leg isn't
   measured: it can't be read while that switch reboots.
6. **`mlag-init-delay` 1m measured the same as leaving it unset** (7.25.2 and 7.26beta8, 3
   runs each). 1m is RouterOS's default, so these runs repeat the default with the setting
   explicit; they compare no two delays. The single pair's 5m runs are the comparison, and
   they measured no difference either.
7. **On 7.24.7 a primary reboot broke the lab in 5 of 5 runs** (single pair: 5 of 8). Each
   time switch-a1 came back offering a random LACP system ID. In 4 runs host1 left its member to
   switch-a1 out of the bond. In the fifth (the 14.5 s one) host1 bonded to the random ID and
   left its member to switch-a2 out. Pair B did worse: at the deadline switch-b1 was bonded to
   the random ID while switch-b2 was on pair A's real one, so pair B's `inter-pair` bond had two
   partners (in one run switch-b2 saw a different ID for a while first). The stream stayed down to
   the 4 min deadline in 4 of 5 runs (14.5 s in the fifth), and the flood stream looped (see 8).
   The power cycle that follows restored the lab every time. A secondary reboot on 7.24.7 cost
   20.4–53.2 s when the stream crossed it and 30.0–37.1 s when it didn't. The race doesn't block
   the run, but every 7.24.7 cell after a reboot is about the race, not about two pairs.
8. **Looped-back frames, with a flood stream from host1.** `--flood` meant two streams of 10
   pings a second, broadcast and unknown unicast, but the unknown-unicast one ran as a stream
   in only 12 of the 26 runs (7.24.7 1 of 5, 7.25.2 3 of 8, 7.26beta8 8 of 13). In 4 others
   1–3 of its pings got out first; in 10, none. It left through one of host1's alt sources,
   which had no ARP entry for its target, and went out as about one ARP request a second
   instead (also broadcast). The broadcast stream ran in
   all 26. `loops.py` now prints both streams' counts per run, and the lab pins both to the
   bond. An "event" below is one second copy at one host; a frame that comes back to its sender
   and reaches the other host twice is two.
   - **7.24.7:** every run looped the flood for most of at least one reboot step, 1,762–5,222
     events per run, mostly host1's flood frames. In 4 runs
     the primary reboot looped from 7–20 s after the reboot to the end of the 4 min step; in
     the fifth it looped only the hosts' discovery frames (16 events), and the secondary
     reboot looped the flood (1,746). Every secondary reboot looped (90–1,752 events), ending
     0–27 s before its step did.
   - **7.25.2:** 1 event in 8 runs.
   - **7.26beta8:** events in 7 of 13 runs, 1–6 each, in one step per run except one
     `lacp-strict` run (power back and the secondary reboot). They came as the faulted switch
     came back: 6.5–8.8 s into a reboot step, 12.8–13.5 s into power back (7.25.2's one event
     too). Six runs looped one or both flood frames due at that
     instant, a broadcast and an unknown unicast; one looped only host2's discovery frames
     (IPv6, MNDP, CDP: six events from three frames). The second copy came 0.3–2.2 ms after the
     first, and the flood frames, whose content is unique, also appear in the peer-link
     captures. None fell within 1.5 s of a step boundary.

   Events came in 7 of the 11 newer-build runs with both streams, and in 1 of the 10 where
   the unknown-unicast stream was missing or got out only 1–3 pings. So the 7.25.2/7.26beta7 fix holds, except for a
   frame or two during a peer's recovery, and the count depends on how much was flooding.
   That is up to 7.26beta8: [7.26rc1 loops far more](#looped-frames-since-726rc1).

### Tables

Cells are "median (min–max) n" for the runs whose stream crossed the faulted switch (host1's
cables and both inter-pair legs). "not crossed" lists the runs whose path record says
otherwise, "unknown" those whose record is missing or stale. `k*`: still down (gap) or still
out (legs) when the step ended. `k†`: lab not whole at the 4 min deadline. `k‡`: steps the
lab could not measure (`inconclusive` or `error` in the record), which give no number; none
of these runs has one.

#### Runs

| variant | build | runs | outcome |
| --- | --- | --- | --- |
| --lacp-strict | 7.26beta8 | 5 | passed |
| --mlag-init-delay 1m | 7.25.2 | 3 | passed |
| --mlag-init-delay 1m | 7.26beta8 | 3 | passed |
| defaults | 7.24.7 | 5 | passed |
| defaults | 7.25.2 | 5 | passed |
| defaults | 7.26beta8 | 5 | passed |

#### Longest gap in host1's stream, s (stream through the faulted switch)

| variant | build | hung primary (20 s) | reboot of the primary | power loss on the primary | power back on the primary | reboot of the secondary |
| --- | --- | --- | --- | --- | --- | --- |
| --lacp-strict | 7.26beta8 | 3.0 (2.0–3.1) n=4; not crossed 0.0 n=1 | 2.8 (2.1–2.9) n=4; not crossed 0.0 n=1 | 0.4 (0.0–0.5) n=4; not crossed 0.5 n=1 | 0.3 (0.2–0.4) n=4; not crossed 0.0 n=1 | 2.7 (2.3–3.1) n=5 |
| --mlag-init-delay 1m | 7.25.2 | 20.1 (20.1–21.1) n=3 | 7.7 (7.3–7.8) n=3 | 0.0 (0.0–0.2) n=3 | 2.6 (2.5–2.7) n=3 | 7.4 (6.9–7.6) n=3 |
| --mlag-init-delay 1m | 7.26beta8 | 20.3 (20.1–20.3) n=3 | 6.8 (6.8–11.6) n=3 | 0.0 (0.0–0.5) n=3 | 2.6 (2.5–2.7) n=3 | 8.3 (6.8–11.5) n=3 |
| defaults | 7.24.7 | 20.6 (20.1–21.3) n=5 | 252.6 (14.5–263.1) n=5 4* 5† | —; unknown 0.9 (0.2–1.4) n=5 | —; unknown 2.6 (2.5–2.7) n=5 | 47.0 (20.4–53.2) n=3; not crossed 33.5 (30.0–37.1) n=2 |
| defaults | 7.25.2 | 20.5 (20.1–20.9) n=4; not crossed 0.0 n=1 | 9.3 (7.4–17.2) n=4; not crossed 0.0 n=1 | 0.1 (0.0–0.5) n=4; not crossed 0.0 n=1 | 2.6 (2.5–2.6) n=4; not crossed 0.0 n=1 | 7.4 (6.8–7.6) n=4; not crossed 0.0 n=1 |
| defaults | 7.26beta8 | 20.2 (20.2–20.4) n=3; not crossed 0.0 (0.0–0.0) n=2 | 7.5 (7.5–7.6) n=3; not crossed 0.0 (0.0–0.0) n=2 | 0.0 (0.0–0.4) n=3; not crossed 0.2 (0.0–0.4) n=2 | 2.5 (2.5–2.6) n=3; not crossed 0.0 (0.0–0.0) n=2 | 8.4 (7.3–9.7) n=5 |

#### The far pair's leg out of its inter-pair bond, s (switch-b1 for primary faults, switch-b2 for the secondary)

| variant | build | hung primary (20 s) | reboot of the primary | power loss on the primary | power back on the primary | reboot of the secondary |
| --- | --- | --- | --- | --- | --- | --- |
| --lacp-strict | 7.26beta8 | 18.0 (17.0–18.0) n=4; not crossed 17.0 n=1 | 5.5 (5.0–9.0) n=4; not crossed 6.0 n=1 | 14.0 (13.0–14.0) n=4 4*; not crossed 14.0 n=1 1* | 17.6 (15.1–20.1) n=4; not crossed 15.1 n=1 | 6.0 (5.0–8.0) n=5 |
| --mlag-init-delay 1m | 7.25.2 | 18.0 (17.0–19.0) n=3 | 5.0 (5.0–5.0) n=3 | 14.0 (13.0–14.0) n=3 3* | 15.1 (12.1–15.1) n=3 | 4.0 (4.0–5.0) n=3 |
| --mlag-init-delay 1m | 7.26beta8 | 17.0 (17.0–18.0) n=3 | 6.0 (4.0–9.0) n=3 | 14.0 (14.0–14.0) n=3 3* | 15.1 (15.1–20.1) n=3 | 6.0 (4.0–9.0) n=3 |
| defaults | 7.24.7 | 18.0 (17.0–18.0) n=5 | 6.0 (5.0–18.0) n=5 | —; unknown 14.0 (14.0–14.0) n=5 5* | —; unknown 15.1 (15.1–25.1) n=5 | 7.0 (6.0–10.0) n=3; not crossed 5.0 (5.0–5.0) n=2 |
| defaults | 7.25.2 | 17.5 (17.0–18.0) n=4; not crossed 19.0 n=1 | 7.0 (4.0–14.0) n=4; not crossed 5.0 n=1 | 14.0 (14.0–14.0) n=4 4*; not crossed 14.0 n=1 1* | 15.1 (15.1–20.1) n=4; not crossed 15.1 n=1 | 4.5 (4.0–5.0) n=4; not crossed 8.0 n=1 |
| defaults | 7.26beta8 | 18.0 (18.0–18.0) n=3; not crossed 17.0 (17.0–17.0) n=2 | 5.0 (5.0–5.0) n=3; not crossed 5.5 (5.0–6.0) n=2 | 14.0 (13.0–14.0) n=3 3*; not crossed 14.0 (14.0–14.0) n=2 2* | 15.1 (15.1–15.1) n=3; not crossed 15.1 (15.1–15.1) n=2 | 6.0 (4.0–7.0) n=5 |

`*` in the leg table: still out when the step ended (power loss: the switch is still off). Power back counts from the reset to the leg's return (the leg was already out since the power cut); a leg not back by the end has no value, only its `*`.

```sh
# two pairs, one variant across builds, one CI dispatch (a round)
gh workflow run integration.yml --ref main -f platforms=linux-x86 \
  -f run-integration=false -f example-filter=mlag \
  -f routeros-targets=7.24.7,7.25.2,7.26beta8 \
  -f example-args="--two-pair --flood --capture {output}/pcap"
bun run test/lab/mlag-sweep/two-pair/analyze.ts test/lab/mlag-sweep/two-pair/runs
python3 -I test/lab/mlag-sweep/loops.py <run dir>...
```

## 7.26rc1 (#431)

Two lines in the 7.26rc1 changelog (2026-12-04) act on steps this lab already has:

- `bridge - notify the MLAG peer when the device is about to reboot or shut down`: the
  primary-reboot step;
- `bridge - fix the MLAG session staying connected when the peer stops sending heartbeats`:
  the hung-primary step (guest paused, carrier kept).

| | |
| --- | --- |
| Lab | `examples/mlag/mlag.ts` at `85cb54a` (main). The earlier single-pair sweep ran at `b8e22e7` and the two-pair runs at `72ae303` and `e9f0d03`; the lab's stream aiming and flood streams changed after those, so the earlier 7.26beta8 cells are from older lab code |
| Host | GitHub `ubuntu-latest`, KVM, `dgram` socket links, `--capture` on every run (as above) |
| Runs | 15 `integration.yml` dispatches on 2026-12-07, one per variant and round ([`rc1/dispatches.tsv`](rc1/dispatches.tsv)): 18 legs, all passed, three runs per cell. Single pair: defaults on 7.26beta8 and 7.26rc1, `--no-lacp-fallback` and `--lacp-strict` on 7.26rc1. Two pairs with `--flood`: defaults and `--lacp-strict` on 7.26rc1. **The same-day 7.26beta8 control covers the single pair with defaults only**; every other 7.26beta8 comparison is with the earlier runs |
| Records | `rc1/runs/single/<run-id>/<build>.json` and `rc1/runs/two-pair/<run-id>/<build>.json`. `rc1/runs/local/` holds the five local KVM runs that found this; they are not in the tables. Their primary reboots go the same way as the CI runs' but don't all fall in the CI ranges. 7.26beta8 crossing cost 3.2 s (CI 3.1–3.2 s). 7.26rc1 with defaults cost 14.4 s crossing (CI 13.5–13.6 s) and 14.5 s not crossing (CI 6.6 s, n=1), so the CI run's 6.6 s, where the hosts rejoined the secondary early, may be the exception. `--no-lacp-fallback` crossing cost 5.6 s (CI 6.2–7.2 s). The two-pair one ran without `--flood`, and its secondary reboot (14.1 s) is outside the CI range (6.5–7.1 s). Captures were uploaded as the runs' `integration-results-*` artifacts (30-day retention) |

Capture times below are in seconds from the step's start, on each capture's own clock (the
QEMU of the host whose NIC it is). The reboot is requested after a lead-in of ten 100 ms probes,
about 1 s, and the guest runs it after a short delay of its own, so "after the request" is
approximate. Different hosts' captures can be a few hundred ms apart for the same moment: in
run 47833496694, host2's capture runs 0.7 s behind host1's on the same ICMP frames.

### What it found

1. **With the default `mlag-lacp-fallback=yes`, a primary reboot cost 10.4 s more on 7.26rc1
   when the stream crossed the primary, and 6.6 s more when it did not.** It cost 13.5–13.6 s
   (n=2) and 6.6 s (n=1), against 3.1–3.2 s and 0.0 s for the same-day 7.26beta8 control. The
   captures show the same order of events in all six 7.26rc1 runs with fallback on (defaults and
   `--lacp-strict`):
   - At 1.2–2.0 s on host1's capture, the secondary starts offering the hosts **its own LACP
     system ID** instead of the pair's shared one. That is within about a second of the reboot
     request, which fits the new reboot notice. On 7.26beta8 it kept the shared ID through every
     reboot.
   - Each host takes its member to the secondary out of sync at its first LACPDU with the new
     ID. Its other member, to the rebooting primary, still holds the shared ID until LACP's
     timeout, so the host stays with that aggregator.
   - The secondary moves back to the shared ID at 16.1–16.9 s, and the hosts' members to it
     rejoin at once. In one run (47833359533, stream not crossing) both hosts rejoined on the
     secondary's own ID at 7.8–8.1 s instead, which is the 6.6 s.

   So the notice reaches the secondary while every host still sees the primary as current. A
   CHR keeps carrier while it reboots (finding 1 of the sweep). A switch that drops its ports
   early in a reboot might not show this: the hosts would see carrier loss and move to the new
   ID at once, as they do after a power cut here (0.0–0.5 s).
2. **The rebooted switch rejoins later on 7.26rc1, in every variant.** From its first LACPDU
   after the reboot to its first that advertises Collecting and Distributing took 8.2–8.6 s
   (nine runs), against 2.3 s on 7.26beta8 (three runs). In eight of the nine, host1 advertised
   Collecting and Distributing on its member to the primary first, 6.0–6.3 s earlier; on
   7.26beta8 host1 followed the primary by 0.2–0.3 s. These are advertised LACP states. The
   traffic shows the effect in the two `--no-lacp-fallback` runs whose stream crossed the
   primary (6.2–7.2 s). Their first gap is the usual ~3 s cut-over to the secondary. Their
   second starts within 0.3 s of host1 advertising Collecting and Distributing to the
   returning primary (replies stop at 8.5 s and 8.7 s). It ends on that cable around when the
   primary advertises them at 14.7 s and 15.0 s (replies return at 15.7 s and 15.0 s). In the other runs the packets don't separate it: with
   fallback on, the hosts' members to the secondary were out until about 16 s anyway, and in
   the run whose stream avoided the primary, the traffic stayed on the secondary. The lab was
   whole again 3–9 s after switch1 answered REST on 7.26rc1, against 0–1 s on 7.26beta8. The
   hosts run 7.26rc1 too, so these runs can't say whether the switch side or the host side
   changed. (Later runs show a rebooted *secondary* rejoining when the MLAG session is back:
   [Session or build?](#does-the-loop-follow-the-session-or-the-build-469)) No power-back step showed it (0.0–0.5 s).
3. **`--lacp-strict` doesn't help with the reboot** (12.6–14.9 s, n=3, whichever switch the
   stream used): the secondary changed its ID in all three runs. The earlier sweep's 7.26beta8
   runs cost 2.5–3.1 s, all crossing. One other step differed from those runs: one-way loss,
   switch → host1, cost 5.5–9.7 s (median 9.5) against 5.6–7.4 s (median 5.7). With three
   runs each from different lab code, that is a lead, not a result. A returning member cost
   0.2–0.4 s, as before.
4. **The heartbeat fix shows in the captures.** In a 20 s hang the secondary moved to its own
   ID 11.2–12.3 s into the step (about 10–11 s into the hang) in all six 7.26rc1 runs with
   fallback on, and back to the shared ID at 21.1–21.9 s, after the primary resumed. On
   7.26beta8 it kept the shared ID for the whole hang. A stream that crossed the hung primary
   cost the same as before, 2.8–3.2 s: the hosts had already dropped their members to the hung
   switch, and their members to the secondary stayed in sync. **A stream that avoided it lost
   0.4–0.5 s in two of the three runs with fallback on** (47833359533, 47833278929), in gaps that
   spanned the secondary's moves to its own ID and back. The others (one run with fallback on,
   one with `--no-lacp-fallback`, and the 7.26beta8 control) lost nothing.
5. **Two pairs: the hang still costs the whole hang** (20.2–21.0 s, n=3; narrowin's Finding 2).
   A primary reboot cost 13.6–14.8 s, and the secondary's 6.5–7.1 s. The earlier 7.26beta8 runs,
   on older lab code, cost 7.5–7.6 s and 7.3–9.7 s. With `--lacp-strict`, which held every fault
   to about 3 s on 7.26beta8, the hang cost 2.3–2.9 s. A primary reboot cost 6.7–6.8 s
   (2.1–2.9 s) and a secondary reboot 3.9–6.2 s (2.3–3.1 s). In one `--lacp-strict` run's
   captures (47833326890), switch-a2 offered its own ID on the inter-pair leg 1.5 s into the
   primary's reboot, and pair B kept that leg in the bond. In the same run both reboots also
   left a second gap, 4.8 s and 3.9 s, when the rebooted switch's leg came back. Pair B's end of
   it advertised Collecting and Distributing while the rebooted switch's end did not yet, as in
   finding 2.
6. **The other steps measured within about the same ranges as 7.26beta8**: cable,
   silent-member, peer-link and power steps, single pair and two pairs. Clearing a one-way loss
   switch → host1 took 19.8–19.9 s with the defaults, against 18.8–19.7 s for the same-day
   control (18.7–20.4 s across builds in the earlier sweep). With three runs a cell, that is
   within the spread seen before. As before, power loss changed both hosts' partner IDs in every
   run with fallback on, and none with `--no-lacp-fallback`. All were back to the originals
   after power back.

### Tables

`bun run test/lab/mlag-sweep/analyze.ts test/lab/mlag-sweep/rc1/runs single` prints every
step; the primary's faults are below. Longest gap, s; "crossed" means the stream used the
primary. Only the first column is a same-day control. The earlier sweep's 7.26beta8 runs
(older lab code) cost 2.5–3.1 s for a crossing reboot with `--lacp-strict` (none not crossing),
and 0.0 s for a reboot not crossing with `--no-lacp-fallback` (none crossing).

| Fault | 7.26beta8 defaults | 7.26rc1 defaults | 7.26rc1 `--no-lacp-fallback` | 7.26rc1 `--lacp-strict` |
| --- | --- | --- | --- | --- |
| hung primary (20 s), crossed | 3.0 (2.7–3.2) n=2 | 3.0 (3.0–3.0) n=2 | 2.8 (2.8–2.9) n=2 | 3.2 n=1 |
| hung primary (20 s), not crossed | 0.0 n=1 | 0.4 n=1 | 0.0 n=1 | 0.3 (0.0–0.5) n=2 |
| reboot of the primary, crossed | 3.2 (3.1–3.2) n=2 | **13.6 (13.5–13.6) n=2** | **6.7 (6.2–7.2) n=2** | **14.2 n=1** |
| reboot of the primary, not crossed | 0.0 n=1 | **6.6 n=1** | 0.0 n=1 | **13.8 (12.6–14.9) n=2** |
| power loss on the primary, crossed | 0.2 (0.2–0.2) n=2 | 0.4 (0.2–0.5) n=2 | 0.2 (0.2–0.2) n=2 | 0.2 n=1 |
| power loss on the primary, not crossed | 0.4 n=1 | 0.0 n=1 | 0.0 n=1 | 0.0 (0.0–0.0) n=2 |
| power back on the primary, crossed | 0.0 (0.0–0.0) n=2 | 0.0 (0.0–0.0) n=2 | 0.0 (0.0–0.0) n=2 | 0.4 n=1 |
| power back on the primary, not crossed | 0.0 n=1 | 0.5 n=1 | 0.0 n=1 | 0.2 (0.0–0.4) n=2 |

Each reboot's LACP timeline, from `python3 -I test/lab/mlag-sweep/fallback-ids.py <run dir>...`
on the CI artifacts. Times as above: capture-relative, from the step's start. "Own ID": the
secondary's first LACPDU on host1's cable with an ID other than the shared one, and its first
with the shared one again. "Out / in": the host's member to the secondary leaving sync, and
advertising Collecting and Distributing again; host2's column is on host2's capture clock.
"Rejoin": on host1's cable to the primary, the primary's first LACPDU after its silence, its
first advertising Collecting and Distributing, and host1's first doing so after it had cleared
them. These are the first of each, not a held state.

| Run | Build | Variant | Stream | Gap | Own ID / shared again | host1 out / in | host2 out / in | Rejoin: primary back / C+D / host1 C+D |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 47833237200 | 7.26beta8 | defaults | switch1 | 3.1 | – | – | – | 6.6 / 8.9 / 9.2 |
| 47833359533 | 7.26beta8 | defaults | switch1 | 3.2 | – | – | – | 6.8 / 9.1 / 9.4 |
| 47833496694 | 7.26beta8 | defaults | switch2 | 0.0 | – | – | – | 7.2 / 9.5 / 9.7 |
| 47833237200 | 7.26rc1 | defaults | switch1 | 13.6 | 1.8 / 16.6 | 1.9 / 16.8 | 1.8 / 16.6 | 6.8 / 15.4 / 9.2 |
| 47833359533 | 7.26rc1 | defaults | switch2 | 6.6 | 1.7 / 16.8 | 1.8 / 8.1 | 1.9 / 7.8 | 8.9 / 17.1 / 17.0 |
| 47833496694 | 7.26rc1 | defaults | switch1 | 13.5 | 2.0 / 16.9 | 2.2 / 17.0 | 1.5 / 16.3 | 6.8 / 15.4 / 9.4 |
| 47833260933 | 7.26rc1 | `--no-lacp-fallback` | switch1 | 7.2 | – | – | – | 6.2 / 14.7 / 8.5 |
| 47833385647 | 7.26rc1 | `--no-lacp-fallback` | switch2 | 0.0 | – | – | – | 7.6 / 16.2 / 10.1 |
| 47833585211 | 7.26rc1 | `--no-lacp-fallback` | switch1 | 6.2 | – | – | – | 6.4 / 15.0 / 9.0 |
| 47833278929 | 7.26rc1 | `--lacp-strict` | switch2 | 12.6 | 1.2 / 16.1 | 1.3 / 16.2 | 1.4 / 16.3 | 5.1 / 13.7 / 7.6 |
| 47833418622 | 7.26rc1 | `--lacp-strict` | switch2 | 14.9 | 1.6 / 16.8 | 1.8 / 17.0 | 1.6 / 16.5 | 7.6 / 16.1 / 10.0 |
| 47833611391 | 7.26rc1 | `--lacp-strict` | switch1 | 14.2 | 1.8 / 16.7 | 2.0 / 16.8 | 1.8 / 16.7 | 6.9 / 15.5 / 9.2 |

In run 47833359533 (7.26rc1) host1's member to switch1 had left the bond with the aggregator,
and it came back with the secondary's member (17.0 s).

Two pairs, from `bun run test/lab/mlag-sweep/two-pair/analyze.ts test/lab/mlag-sweep/rc1/runs/two-pair`
(stream through the faulted switch in every run). The 7.26beta8 cells are from the
[two-pair tables](#tables) above, run on older lab code (`72ae303` and `e9f0d03`).

| Variant | Build | hung primary (20 s) | reboot of the primary | power loss | power back | reboot of the secondary |
| --- | --- | --- | --- | --- | --- | --- |
| defaults | 7.26beta8 | 20.2 (20.2–20.4) n=3 | 7.5 (7.5–7.6) n=3 | 0.0 (0.0–0.4) n=3 | 2.5 (2.5–2.6) n=3 | 8.4 (7.3–9.7) n=5 |
| defaults | 7.26rc1 | 20.9 (20.2–21.0) n=3 | **14.8 (13.6–14.8) n=3** | 0.0 (0.0–0.2) n=3 | 2.5 (2.5–2.6) n=3 | 7.0 (6.5–7.1) n=3 |
| `--lacp-strict` | 7.26beta8 | 3.0 (2.0–3.1) n=4 | 2.8 (2.1–2.9) n=4 | 0.4 (0.0–0.5) n=4 | 0.3 (0.2–0.4) n=4 | 2.7 (2.3–3.1) n=5 |
| `--lacp-strict` | 7.26rc1 | 2.5 (2.3–2.9) n=3 | **6.8 (6.7–6.8) n=3** | 0.0 (0.0–0.5) n=3 | 0.3 (0.0–0.3) n=3 | **5.6 (3.9–6.2) n=3** |

The far pair's leg was out of its bond 4–10 s per reboot on 7.26rc1, as on 7.26beta8 (4–9 s).

### Open

- **Hardware.** Whether a hardware switch that reboots drops its ports before the secondary
  acts on the notice. If it does, the hosts move to the secondary's own ID at once, as after a
  power cut here.
- **Which side holds the rejoin.** The hosts and switches run the same build. A lab with
  7.26beta8 hosts and 7.26rc1 switches would show whether the switch or the host side changed.
  `examples/mlag` takes one `--version` for all machines.
- **Hosts other than RouterOS.** A Linux bond with `ad_select=stable` would probably also stay
  with the aggregator it has. That is not tested here.
- **The `--lacp-strict` and `--no-lacp-fallback` baselines.** Only the defaults had a same-day
  7.26beta8 control; the others compare with the earlier sweep's runs on older lab code.

## MikroTik's questions on the 7.26rc1 report (#442, #443)

MikroTik (EdPa, [274744 #67](https://forum.mikrotik.com/t/ros-mlag-use-cases-known-issues-and-fixes/274744/67))
answered the 7.26rc1 section above with four questions and a check. PR #444 changed
`examples/mlag` so the runs could answer them:

- **The MLAG state.** From the peer-link steps on, both switches' `mlag-state` and
  `mlag-active-role` are read from `/interface/bridge/monitor` about once a second. Each step
  keeps the readings, the switches' new log lines, and EdPa's check: did the pair leave
  `connected` before traffic came back, and was it `connected` again at the end? Every run
  records `mlag-lacp-fallback` as read back from the bridge.
- **Two streams.** For the primary's faults, the step's stream goes through switch1 both ways,
  and a second, recorded-only stream goes through switch2 both ways. Each is aimed by its source
  address and checked by a path probe before the step.
- **A ports-down reboot.** Same `/system/reboot`, but once REST stops answering, the lab takes
  every switch1 cable down at both ends, the peer link included. They come back once switch1
  answers again with a lower uptime and the REST read the lab gave up on has settled. In this
  sweep that was 7.3–11.3 s after the request, mostly 11.2 s: that read held the ports down
  for up to 10 s (rest()'s timeout), 2–3 s past switch1 answering. This is the lab's stand-in
  for a hardware switch that drops its ports in a reboot.

| | |
| --- | --- |
| Lab | `examples/mlag/mlag.ts` at `3b84d8d` (PR #444) |
| Host | GitHub `ubuntu-latest`, KVM, `dgram` socket links, `--capture` on every run |
| Runs | 6 `integration.yml` dispatches on 2026-12-08, defaults and `--no-lacp-fallback`, three rounds ([`control/dispatches.tsv`](control/dispatches.tsv)). Each dispatch ran 7.25.2, 7.26beta8 and 7.26rc1: 18 legs, all passed, three runs per cell |
| Records | `control/runs/<run-id>/<build>.json`. `control/earlier/` holds the 7.26rc1 defaults records from an earlier sweep of the same lab at `9389ee7`. That commit predates two Codex fixes to the verdict, which don't change the gaps. Those runs are used only for the reboot timeline below |
| Verdicts | Each record's `mlagVerdict` is from the rules at `3b84d8d`. The PR then tightened them (late answers dropped, coverage only from readings answered within 500 ms with one during the gap, a reading that straddles traffic coming back is unknown). Re-deriving the 126 verdicts from the recorded readings changes three, none quoted here: one peer-link-down and two power-loss "after" verdicts become unknown |
| Tables | `bun run test/lab/mlag-sweep/control-plane.ts test/lab/mlag-sweep/control/runs`; LACP timelines from `python3 -I test/lab/mlag-sweep/fallback-ids.py <run dir>...` on the CI artifacts |

Times are in seconds from the fault, except the capture times in the 6–7 s or 13–14 s list
below. For both reboots, the fault is the request, and the switch starts rebooting about 1 s
later: in every reboot, the step's own stream had its last reply before the gap at 1.1 s
(1.085–1.095 s). Where the around stream lost probes at the reboot notice (7.26rc1 with
fallback on), its last reply came at 1.0–1.1 s. A gap's first lost probe followed within
100 ms. MLAG readings are about 1 s apart, so a state change is known to within a second.

### Answers

1. **Do reboots cause link downs in the CHR lab?** No. A CHR `/system/reboot` keeps carrier on
   every cable, as the sweep found. The new ports-down step is the lab's version of a reboot
   that drops the ports.
2. **What is `mlag-state` on 7.26beta8 and 7.26rc1 during a peer reboot?**
   - **7.25.2 and 7.26beta8: the survivor read `connected` throughout, 12 of 12 reboots.** Its
     log shows `peer disconnected`, `peer link down`, `peer link up` and `peer connected` in
     the same second, when the rebooted switch came back. The rebooted switch read `connected`
     at its first answered MLAG reading (8.9–14.1 s).
   - **7.26rc1: the survivor logged `peer rebooted` and read `connecting` at 1.1 s, 6 of 6.**
     In all 12 7.26rc1 reboots (both kinds, both variants), the survivor logged `peer link up`
     and `peer connected` exactly 15 s after `peer rebooted`, to the log's 1 s resolution. It read
     `connected` again at 16.1 s, and switch1 at 16.0–17.0 s. switch1 was answering REST again
     by 7.9–9.5 s (the earlier of the lab's uptime check and its MLAG reads), 6.6–8.2 s before
     that, so the pair waits on something other than the rebooted switch being up.
   - **Hang (20 s).** On the older builds the survivor logged `MLAG: remote heartbeat timeout`
     twice, 5 s apart, and still read `connected`, 12 of 12. On 7.26rc1 it read `connecting` at
     9.1–14.1 s and `connected` again at 21.1 s, 6 of 6. That is the heartbeat fix.
   - So EdPa's check (the pair must leave `connected` before traffic comes back) passed on every
     7.26rc1 reboot and failed on every 7.25.2 and 7.26beta8 one.
3. **Is there any difference between `mlag-lacp-fallback=no` and `=yes` on 7.26beta8 or
   older?** On 7.25.2 and 7.26beta8, the fallback ID can only have come into play when the
   survivor left `connected`. In a hang or a CHR reboot it never did. In the captures, the
   secondary never offered its own LACP ID in those steps, 6 of 6 runs with the default `yes`.
   The gaps are the same either way: a reboot cost 2.4–3.3 s through switch1 and 0.0 s around
   it, a hang 2.6–3.3 s and 0.0 s. Power loss and the ports-down reboot took the survivor to
   `peer port not running` (1.1 s and 3.1–4.1 s). Those cost the same with either setting:
   0.2–0.4 s and 1.6–1.7 s through switch1, and 0.0–0.5 s around it. The bridges read back
   `mlag-lacp-fallback=true` with the defaults on all three builds.
4. **Do the hosts load-balance the pings over both bond legs?** Not per stream. The hosts' bonds
   use the default layer-2 hash, and one source/destination pair takes one leg each way. That is
   why the primary's faults now run two streams, one through each switch. In all 18 runs, the
   four with their own path probe (hang, reboot, power loss, ports-down reboot) had both,
   checked before the fault: the through stream on switch1 both ways, and the around stream on
   switch2 both ways. Power back keeps the power cut's streams; the other steps run one.

### The ports-down reboot

| Build | Variant | Through switch1 | Around it | Survivor left `connected` | Before traffic back? |
| --- | --- | --- | --- | --- | --- |
| 7.25.2 | defaults | 1.7 (1.6–1.7) | 0.5 (0.0–0.5) | `peer port not running`, 3.1–4.1 s | no, 3/3 |
| 7.25.2 | `--no-lacp-fallback` | 1.7 (1.6–1.7) | 0.0 (0.0–0.5) | `peer port not running`, 3.1–4.1 s | no, 3/3 |
| 7.26beta8 | defaults | 1.7 (1.6–1.7) | 0.4 (0.0–0.5) | `peer port not running`, 3.1–4.1 s | no, 3/3 |
| 7.26beta8 | `--no-lacp-fallback` | 1.7 (1.6–1.7) | 0.0 | `peer port not running`, 3.1–4.1 s | no, 3/3 |
| 7.26rc1 | defaults | **1.9 (1.8–2.2)** | **1.9 (1.8–2.2)** | `connecting`, 1.1 s | yes, 3/3 |
| 7.26rc1 | `--no-lacp-fallback` | 1.7 (1.6–1.7) | 0.0 | `connecting`, 1.1 s | yes, 3/3 |

Longest gap in s, median (range), three runs a cell.

- **The through gap is mostly the lab's own delay.** The lab takes the ports down 2.7 s after
  the request, 1.6 s after switch1 stopped forwarding (the last reply at 1.1 s). That is how
  long the lab needs to tell that REST stopped answering. In all 18 runs, the through stream's
  last reply before the gap came at 1.1 s. In 15 of them it was back within 0.05 s of the ports going down. A hardware
  switch that drops its ports sooner would lose less, and one that drops them later would lose
  more. The step can't say which a CRS does.
- **The exception is 7.26rc1 with the default `mlag-lacp-fallback=yes`.** Both streams had
  their last reply at 1.1 s, when the survivor got the reboot notice. They came back together 0.2–0.6 s
  after the ports went down. So the stream that avoided the rebooting switch was also down for
  as long as that switch kept its ports up. With `--no-lacp-fallback`, the around stream lost
  nothing.
- **This supports EdPa's account.** Once the ports drop, the 7.26rc1 reboot is no longer the
  13–14 s of the carrier-kept case.
- On 7.25.2 and 7.26beta8, the survivor moved to `peer port not running` 0.4–1.4 s after the
  ports went down, and after traffic had come back. That is why the check reads "no" there.
  Carrier loss had already moved the hosts, before MLAG noticed.

### The carrier-kept reboot on 7.26rc1: 6–7 s or 13–14 s

| Build | Variant | Through switch1 | Around it |
| --- | --- | --- | --- |
| 7.25.2 | defaults / `--no-lacp-fallback` | 3.1 (2.7–3.2) / 3.0 (2.4–3.1) | 0.0 / 0.0 |
| 7.26beta8 | defaults / `--no-lacp-fallback` | 2.9 (2.7–3.2) / 3.0 (2.8–3.3) | 0.0 / 0.0 |
| 7.26rc1 | defaults | **13.4 (13.0–14.4)** | **13.8 (13.7–14.4)** |
| 7.26rc1 | `--no-lacp-fallback` | 6.2 (5.4–6.6) | 0.0 |

With the defaults, both streams on 7.26rc1 lost the same 13–14 s in these runs. In the earlier
sweep of this lab (`control/earlier/`), they lost 6.2–7.4 s, and so did the one 6.6 s run in the
7.26rc1 section. The captures show two orders of events, and which one a run took fits a race.
The times in this list are `fallback-ids.py`'s: from the step's start, which is about 1 s
before the fault (the lead-in), and on each host's own capture clock.

- In every run, the secondary offers its own ID at 1.2–2.0 s. Both hosts take their member to it
  out of sync at once (1.3–2.2 s).
- **6–7 s (4 runs):** both hosts brought that member back on the secondary's own ID at
  6.9–8.5 s, 5.2–6.3 s after taking it out. In all four, that was before the rebooted primary
  sent its first LACPDU (7.7–9.2 s).
- **13–14 s (8 runs: this sweep's three, and five in the 7.26rc1 section, three of them with
  `--lacp-strict`):** the primary's first LACPDU came first, at 5.1–7.6 s. Every host kept its
  member to the secondary out and stayed with the shared ID's aggregator, now the primary's.
  The primary first advertised Collecting and Distributing at 13.7–16.2 s, 8.5–8.6 s after its
  first LACPDU (finding 2 of the 7.26rc1 section). In this sweep's three runs, traffic came
  back through the primary around then (in run 48090161847, the through stream's first reply
  on host1's cable to the primary came at 14.46 s, and the primary's first LACPDU advertising
  Collecting and Distributing at 14.52 s), before the secondary returned to the shared ID
  (16.3–16.7 s). The hosts' members to the secondary came back with that
  return, which came with the MLAG reconnect: MLAG read `connecting` at about 15.1 s from the
  fault and `connected` at 16.1 s, 15 s after `peer rebooted`.

So with fallback on, a 7.26rc1 reboot that keeps carrier costs about 6–7 s if the rebooting
switch is slow to come back, and 13–14 s if it is fast. It costs both streams the same. On CI
runners that varies from run to run. With `--no-lacp-fallback`, the around stream lost nothing,
and the through stream lost 5.4–6.6 s. In each of those three runs the longest gap was the
second one, as in finding 2 of the 7.26rc1 section, and it ended at 15.0–16.1 s, around when
the primary first advertised Collecting and Distributing on that cable (in run 48090178755,
the first reply at 16.26 s and that LACPDU at 16.42 s, on host1's capture clock from the
step's start).

### Both settings on 7.26rc1, and the final lab code

Five more dispatches ran on `85e7263`, the PR's final code, on 2026-12-08
([`control/final/`](control/final/dispatches.tsv)). Two repeat the sweep's variants on all
three builds as a check of that code: every leg passed, and every step was in the sweep's
ranges except one. The 7.26rc1 carrier-kept reboot with the defaults cost 6.7 s, the faster of
the two orders above, as in the earlier sweep. One ports-down reboot brought the ports back at 22.2 s, because switch1 first
answered REST at about 19 s; its gaps were 1.9 s, as in the sweep.

The other three ran 7.26rc1 with `--lacp-strict --no-lacp-fallback`, a combination the sweeps had
not run. Longest gap in s, three runs, every step recovered:

| Step | Through switch1 | Around it |
| --- | --- | --- |
| Reboot of the primary | 3.1, 5.8, 6.3 | 0.0 |
| Ports-down reboot | 1.7 | 0.0 |
| Hung primary (20 s) | 3.0–3.2 | 0.0 |
| Power loss / power back | 0.2 / 0.0–0.4 | 0.0 / 0.0 |
| One-way loss host1 → switch1 / switch1 → host1 | 8.4–8.6 / 5.5 | – |
| Clearing it | 0.0 / 0.4 | – |
| Silent member at switch1's end / at host1's end | 2.7–2.8 / 3.0–3.2 | – |
| Its return | 0.2–0.3 / 0.0–0.2 | – |
| A cable to the primary back | 0.2–0.3 | – |

Each setting kept what it gave alone. The around stream lost nothing in either reboot, as
with `--no-lacp-fallback`. The one-way loss came back within the 20 s hold and the silent
host-end member recovered, as with `--lacp-strict` (finding 4, and finding 3 of the 7.26rc1
section). The reboot through switch1 cost 3.1–6.3 s, against 5.4–6.6 s with
`--no-lacp-fallback` alone. With three runs, that is not a difference. The MLAG verdicts
matched the sweep's 7.26rc1 rows: the survivor read `connecting` at 1.1 s in both reboots,
before traffic came back.

### Open

- **The ports-down timing.** The lab takes the ports down 1.6 s after switch1 stops
  forwarding. A hardware switch's own delay is the number that matters, and only hardware has
  it.
- **The 7.26rc1 rejoin.** The rebooted primary took 7.8–8.6 s from its first LACPDU to
  Collecting and Distributing in this sweep's six 7.26rc1 carrier-kept reboots, both variants (2.3 s on
  7.26beta8), and with fallback on and carrier kept,
  the 13–14 s case waits for it. Separately, the pair reconnected exactly 15 s after
  `peer rebooted` in every 7.26rc1 reboot, though the rebooted switch answered REST again by
  7.9–9.5 s. Whether either is a fixed timer, and whether they are linked, is MikroTik's to say. A rebooted
  *secondary* does rejoin with the session, 0.3–0.6 s after it opens
  ([Session or build?](#does-the-loop-follow-the-session-or-the-build-469)). The primary didn't wait for
  it: in run 48090161847 it advertised Collecting and Distributing about 13.5 s after the fault
  (capture clock, good to about 1 s), and the pair was `connected` at 16.1 s.
- **Which side holds the 7.26rc1 rejoin, and hosts other than RouterOS.** These are still open,
  as in the 7.26rc1 section.

## 7.26rc4 with spanning tree off (#432)

7.26rc4's MLAG lines are three STP fixes, which this lab can't show
(see [`../mlag-stp/REPORT.md`](../mlag-stp/REPORT.md)), and `mlag-lacp-fallback` now defaulting
to `no`. These runs ask what the build changes with STP off, once that setting is held equal.

**Name the setting when comparing across 7.26rc4.** The "defaults" runs in the sections above
all had fallback on. A "defaults" run on 7.26rc4 has it off. `examples/mlag` now has
`--lacp-fallback` as well as `--no-lacp-fallback`, and every run here used one of them.

| | |
| --- | --- |
| Lab | `examples/mlag` with `--lacp-fallback` added, `--capture`; two pairs with `--flood` |
| Host | One Linux x86_64 workstation, local KVM, QEMU 11.1.2, several labs at once. Not a CI runner, so compare within this section |
| Runs | 32 on 2026-12-23, all passed: 12 single pair (three per cell), 20 two pairs (five per cell) |
| Records | `rc4/runs/single/<round>-<setting>/<build>.json`, `rc4/runs/two-pair/…`. Captures were not kept; what the scripts read from them is in [`rc4/lacp-timeline.md`](rc4/lacp-timeline.md) and [`rc4/loops.tsv`](rc4/loops.tsv) |

**With the setting equal, 7.26rc4 and 7.26rc2 measure broadly alike.** One cell doesn't overlap:
with fallback off, the stream through a rebooting primary lost 4.8–5.6 s on 7.26rc4 and 5.7–9.9 s
on 7.26rc2. With three runs a build that is a lead, not a measured difference. Longest gap, s,
median (range):

| Single pair, three runs | 7.26rc2 on | 7.26rc4 on | 7.26rc2 off | 7.26rc4 off |
| --- | --- | --- | --- | --- |
| reboot of the primary, through it | 6.4 (6.1–6.5) | 6.2 (6.1–6.6) | 6.2 (5.7–9.9) | 5.4 (4.8–5.6) |
| reboot of the primary, around it | 6.2 (6.2–7.1) | 6.1 (6.0–6.6) | 0.0 (0.0–9.9) | 0.0 |
| ports-down reboot, through / around | 1.9 / 1.9 | 2.1 / 2.1 | 1.7 / 0.0 | 1.7 / 0.0 |
| hung primary (20 s), through / around | 3.0 / 0.0 | 2.6 / 0.4 | 3.2 / 0.0 | 2.9 / 0.0 |

| Two pairs, five runs | 7.26rc2 on | 7.26rc4 on | 7.26rc2 off | 7.26rc4 off |
| --- | --- | --- | --- | --- |
| hung primary (20 s) | 26.2 (20.1–39.2) | 20.6 (20.1–40.4) | 20.2 (20.1–31.8) | 29.1 (20.5–31.4) |
| reboot of the primary | 7.0 (6.9–14.5) | 7.1 (6.9–14.5) | 11.3 (6.8–24.1) | 7.1 (6.5–14.3) |
| reboot of the secondary | 8.2 (6.7–14.4) | 9.4 (6.8–14.4) | 6.7 (6.5–14.4) | 7.4 (6.6–19.1) |

- **What the new default changes** is what fallback off already did on 7.26rc1: the stream
  around the rebooting primary lost nothing on 7.26rc4 (3 of 3, both kinds of reboot), and the
  hosts' partner IDs survived a power loss (6 of 6 with it off, 0 of 6 with it on).
- **It doesn't help two pairs.** mischa01101 found the same on 7.26rc1 (274744 #83).
- **The late rejoin remains.** The rebooted primary took 7.2–8.5 s from its first LACPDU to
  Collecting and Distributing on 7.26rc4 (2.3 s on 7.26beta8).
- **Looped frames remain.** Two pairs with `--flood`: 44–117 of a host's own frames came back to
  it per run on 7.26rc4, 62–119 on 7.26rc2. MikroTik says this is still open (274744 #114).
  On 7.26rc1 and 7.26rc4 an ordinary reboot usually shows it. Older builds loop 0–4 frames
  then, and showed a large burst only when the session was kept down:
  [the next section](#looped-frames-since-726rc1).
- One 7.26rc2 run with fallback off lost 9.9 s on both streams in the primary's reboot. It was
  not looked into.
- In the first three two-pair rounds the builds didn't always share the host's load, and the
  reboot gap depends on how fast the switch boots. Rounds 4 and 5 ran all four cells at once.

## Looped frames since 7.26rc1

**7.26rc1 loops more frames back to the hosts than 7.26beta8 does in this lab's reboots, and its
pair spends longer without a session in them.** The loop itself is older: 7.25.3 and 7.26beta8 have it too
([below](#does-the-loop-follow-the-session-or-the-build-469)). The changelogs list "packets looped back
to a dual-connected bond" as fixed in 7.25.2 and 7.26beta7, and up to 7.26beta8 that seemed to hold but
for a frame or two. No build between 7.26beta8 and 7.26rc1 was tested.

| | |
| --- | --- |
| Lab | `examples/mlag --two-pair --flood --capture` at `9501b85` (main), counted by `loops.py` |
| Runs | 6 `integration.yml` dispatches on 2026-12-28, defaults and `--lacp-strict`, three rounds ([`loops/dispatches.tsv`](loops/dispatches.tsv)). Each ran 7.26beta8 and 7.26rc1: 12 legs, all passed. Fallback was on in all of them, the default on both builds |
| Records | `loops/runs/<run-id>/<build>.json`, and [`loops/loops.tsv`](loops/loops.tsv): the counts per run and step, for these 12 runs and for the 116 earlier CI runs whose captures still existed. The artifacts expire: the earlier runs' from 2027-01-02 |

Looped frames per run, two pairs with the flood stream. "Back at sender" and "twice at a host"
are as [defined above](#looped-back-frames-in-the-sweeps-captures-345):

| Build | Runs | Lab code | Back at sender | Twice at a host | Together |
| --- | --- | --- | --- | --- | --- |
| **7.26beta8** | 6 | `9501b85` | 0–1 | 0 | **0–1** |
| **7.26rc1** | 6 | `9501b85` | 40–99 | 33–145 | **122–203** |
| 7.25.2 | 8 | older, 2026-12-03 | 0–1 | 0 | 0–1 |
| 7.26beta8 | 13 | older, 2026-12-03 | 0–4 | 0–3 | 0–6 |
| 7.26rc1 | 6 | `85cb54a`, 2026-12-07 | 52–92 | 23–202 | 104–254 |
| 7.26rc2 | 10 | 7.26rc4's section, another host | 62–119 | 107–236 | 196–355 |
| 7.26rc4 | 10 | the same | 44–117 | 66–212 | 110–307 |

Compare builds in the first two rows. The older 7.26beta8 runs had older lab code, and in 5 of
the 13 the unknown-unicast stream was missing or got out 1–3 pings. The 8 that had both streams
looped 0–4 frames. In the new runs both streams ran in full on both builds.

**When it loops on 7.26rc1**, in all 12 runs, both sets:

- **As a rebooted secondary came back:** host1 got its own flood pings back on its other cable for
  1.3–2.2 s, starting 6.8–11.1 s into the step.
- **As a rebooted primary came back:** the same for 1.4–2.1 s in 5 of the 6 `--lacp-strict` runs,
  and in none of the 6 with the defaults.
- **About when a reboot was requested:** a ping or two of each stream, in all 24 reboots.
- **As a hung primary resumed:** host1 got 1–5 pings of each stream back, and host2 got 7–41 of
  them twice, within about a second. That is more than the 10 a second sent, so some had been held up.

7.26beta8 looped one ping in 2 of its 6 new runs, 1 frame each, as the primary came back.

**A single pair without a flood stream shows it too, less often.** Only the hosts' discovery
broadcasts, ARP and an occasional ping could loop there. Frames looped in 8 of 20 runs on 7.26rc1
(1–10 frames; 6 of the 7 with `--no-lacp-fallback`), against 0 of 26 on 7.26beta8, 0 of 15 on
7.26beta7 and 0 of 20 on 7.25.2.

**What MikroTik says** (274744 #127, not measured here): before 7.26rc1 a heartbeat timeout only logged
a warning, and since then it tears down the session, on purpose. Up to 7.26beta8 CHR pairs stayed
"connected" through a reboot because a CHR's peer port is always running. Since 7.26rc1 the rebooting
switch says goodbye and the peer falls back, so a CHR now behaves more like hardware.

**The records of these 12 runs agree.** The surviving switch's `mlag-state`, read once a second:

| Step | 7.26beta8, six runs | 7.26rc1, six runs |
| --- | --- | --- |
| Reboot of the secondary | `connected` throughout | `connecting`, 1.1–16.1 s |
| Hung primary (20 s) | `connected` throughout | `connecting` from 11–14 s until 21 s |
| Power back on the primary | left `connected` | left `connected` |

So for a reboot that keeps carrier, or a hang, 7.26beta8 and 7.25.x are not a fair baseline: their
survivor never noticed, so MLAG had nothing to fall back from. The next section compares the
builds with the session lost on all of them.

The new runs also give the two-pair reboots a same-day 7.26beta8 comparison. With the defaults, a
reboot of the primary cost 13.1–17.9 s on 7.26rc1 and 6.6–8.1 s on 7.26beta8. With `--lacp-strict`
it cost 6.1–14.7 s against 3.0–3.2 s.

```sh
gh workflow run integration.yml --ref main -f platforms=linux-x86 \
  -f run-integration=false -f example-filter=mlag -f routeros-targets=7.26beta8,7.26rc1 \
  -f example-args="--two-pair --flood --capture {output}/pcap"
python3 -I test/lab/mlag-sweep/loops.py --tsv <run dir>...   # a row per run; without --tsv, every event
bun run test/lab/mlag-sweep/two-pair/analyze.ts test/lab/mlag-sweep/loops/runs
```

### Does the loop follow the session or the build? (#469)

**Every long time without a session came with the loop, on all four builds.** These runs dropped the peer link at
most. With all three of the rebooted switch's cables dropped, 7.26rc4 looped nothing at the rejoin
([below](#all-cables-down-at-the-reboot)). When the rebooted switch had
its ports up without one for about 5 s or more, 24–51 frames came back to their sender in each of
41 steps. With about 1.4 s or less it was 0–14, in 67 steps. These are the runs without `lacp-strict`. Every
reboot of pair A's secondary in them, whatever the kind of step, by how long that was:

| Without a session | Build | Steps | Back at sender, frames | Twice at a host, frames | Rejoin, s |
| --- | --- | --- | --- | --- | --- |
| **0.0–1.4 s** | 7.25.3 | 24 | 0–2 | 0–2 | 2.2–2.5 |
| | 7.26beta8 | 25 | 0–4 | 0–3 | 2.2–2.4 |
| | 7.26rc1 | 5 | 0–14 | 0–14 | 2.2–2.3 |
| | 7.26rc4 | 13 | 0–10 | 0–8 | 2.2–2.4 |
| **5.0–11.2 s** | 7.25.3 | 8 | **24–30** | **24–50** | 5.2–11.1 |
| | 7.26beta8 | 7 | **24–29** | **27–52** | 5.2–11.2 |
| | 7.26rc1 | 7 | **26–51** | **4–30** | 9.2–10.2 |
| | 7.26rc4 | 19 | **25–46** | **11–61** | 7.2–10.5 |

**What this doesn't show** is that the time alone is the cause, or that the build has no effect of
its own. The steps were not matched for duration across builds, and 7.25.3 and 7.26beta8 only stayed without
a session that long when a filter held it down, which also dropped peer data ("held" below).

No step of these runs fell in between; the times are rounded. "Rejoin" is switch-a2's first LACPDU to host1 after the reboot until its first
with Collecting and Distributing. Frames are counted from switch-a2's ports opening.

**How each build gets there.** Four runs a build and fallback setting, eight steps a cell. 7.26rc1, with
fallback on and three runs, behaved as 7.26rc4 does:

| How switch-a2 went away | 7.25.3 | 7.26beta8 | 7.26rc4 |
| --- | --- | --- | --- |
| **Peer link only** drops, as on hardware | Survivor left `connected` 8 of 8. Session back within 1.3 s, 0–1 frames back | 8 of 8, within 1.4 s, 0–4 frames | 8 of 8. Session back 16.0–16.6 s after the request, 25–40 frames in 7 of 8 (the eighth booted slowly) |
| **Carrier kept**, as a CHR reboots | Never left `connected`. New session within 0.7 s, 0 frames | Never, within 1.4 s, 0–2 | 8 of 8 left it. 16.0 s, 30–46 frames in 5 of 8 (the other three booted slowly) |
| **Hard reset**, so no goodbye; peer link drops | 8 of 8, within 1.2 s, 0–2 | 8 of 8, within 1.2 s, 0–2 | 8 of 8, **within 1.3 s, 0–2** |
| **Held**: as the first, and switch-a1 hears nothing on the peer link until 16 s | 8 of 8, 5.0–11.0 s without a session, **24–30 frames in 8 of 8** | 8 of 8, 5.0–11.2 s in 7 of 8, **24–29 in those 7** | 8 of 8, 7.0–10.3 s in 7 of 8, 25–28 in those 7 |

- **Older builds loop too.** Kept without a session for as long, 7.25.3 and 7.26beta8 looped in all 15
  steps, 24–30 frames each, where 7.26rc4 looped 25–28 in the same kind of step.
- **Losing the session is not enough.** In the peer-only and hard-reset rows the older builds did lose
  it, and looped 0–4 frames, because they had a new one about 1 s after the ports opened.
- **What 7.26rc1 and 7.26rc4 add is a 15 s wait after the goodbye.** The survivor logs `peer rebooted`, and
  `peer link up` exactly 15 s later, however soon the switch is back. Without the goodbye (hard reset)
  it reconnects in about 1 s like the others, and loops 0–2 frames.
- **Five 7.26rc4 steps lost their goodbye wait to a slow boot**, by chance, and say the same. switch-a2's
  ports opened 15 s or more after the request, so the session was back within 1.2 s of that. They looped
  0, 2, 2, 4 and 10 frames.
- **Fallback made no difference** to the loop on 7.25.3, 7.26beta8 and 7.26rc4. 7.26rc1 ran with it on only.
- **The secondary's late rejoin went with the session too.** switch-a2 took 2.2–2.5 s to rejoin when the session was quickly
  back, on every build, and otherwise until 0.3–0.6 s after the session opened. 7.26beta8's 2.3 s in the
  sections above is therefore not only an effect of a session that never dropped: it is as short in a
  peer-only reboot, where it did drop. This is about a rebooted secondary. On 7.26rc1 a rebooted *primary* also rejoined
  late, but before the session was back ([Open](#open-1)), so its cause is still open.

**When it loops**, in the 41 steps with 5 s or more without a session:

1. From about 1.0 s after switch-a2's ports open to 2.2–2.4 s (from 0.0–0.1 s in some carrier-kept reboots),
   host1 gets its own flood pings back, through switch-a2. This ended 0.2–0.3 s before switch-a2's first
   LACPDU to host1 with Synchronization. In some steps host2 got the same pings twice.
2. From 8.7–8.8 s after the ports open until the session does, host2 gets flood pings twice.

A session that opens within about 1 s comes before both. On 7.26rc1 and 7.26rc4 there is also a ping or two of each
stream at the goodbye, 0.9–1.2 s after the request, which the hard reset doesn't show.

**`lacp-strict=yes min-links=1` on every MLAG bond stops the first kind, not the second.** None of
host1's frames came back at the rejoin in 28 steps of 1.6–10.4 s without a session (21 on 7.26rc4 with
either fallback setting, 7 on 7.26rc1). host2 still got 0–32 frames twice. The runs of the section above
did loop with `--lacp-strict`: with two pairs, `examples/mlag` sets it only on the bond between the pairs,
not on the hosts' bonds, and it is host1's bond that the frames come back through.

That fits a switch that sends frames out of a bond member before LACP has a partner on it: `lacp-strict`
forbids that, and without it the first kind ends as LACP comes up. It is an inference; the captures
show the frames, not the reason.

**Against MikroTik's explanation:** it holds that 7.26rc1 behaves differently on purpose, and that a CHR
pair used to stay connected through a reboot. It doesn't cover all of the difference. Dropping the peer
link as hardware does made 7.25.3 and 7.26beta8 loop no more than 0–4 frames. On 7.26rc4 the large bursts
came with the 15 s wait, and a hard reset, which skips it, looped 0–2 frames. MikroTik has since called what follows from
the wait [not expected](#all-cables-down-at-the-reboot).

| | |
| --- | --- |
| Lab | [`session/session.ts`](session/session.ts): `examples/mlag`'s two pairs and flood streams, rebooting pair A's secondary four times a run. [`session/measure.ts`](session/measure.ts) reads the captures |
| Session down | Peer link taken down at the guest's reset and brought back when RouterOS opens the port. The hard reset is QEMU's `system_reset`. "Held" drops what arrives at switch-a1's peer port with a QEMU filter |
| Runs | 37 on 2026-12-28, all passed, on one Intel Mac (HVF, QEMU 11.1.1), three labs at a time, some beside other labs. 7.25.3, 7.26beta8 and 7.26rc4 four times with each fallback setting, the order of the steps rotated by round; 7.26rc1 three times with fallback on. With `lacp-strict`: 7.26rc4 with fallback off (4) and on (3), 7.26rc1 with it on (3) |
| Records | `session/runs/<round>-<fallback>-<build>/mlag.json`, with `strict` for `lacp-strict`. Captures were not kept |

"Without a session" is measured on the peer link: from the moment it is up at both ends with switch-a2's port
open, until the pair's TCP handshake. In the "held" steps the filter also drops data that switch-a1
should have had over the peer link, so their stream gaps mean nothing and aren't given.

```sh
bun run test/lab/mlag-sweep/session/session.ts --version 7.26rc4 --fallback no --out <dir>   # 5 min, six CHRs
bun run test/lab/mlag-sweep/session/analyze.ts test/lab/mlag-sweep/session/runs
```

### All cables down at the reboot

**On 7.26rc4 a rebooted secondary cuts traffic a second time, for 10.8–13.9 s, from the moment its cables
come back.** That is with every cable dropped at both ends when the guest resets, which MikroTik asked for to
rule out boot time and carrier (274744 #130). narrowin measured the same: 9.5–10.2 s in two runs (#131).
MikroTik's answer (#133): it is "not expected behavior and introduced since 7.26rc1", but "should only affect RouterOS
installs that boots quicker than 15s, basically CHR only". That fits the long cut. Without the wait a shorter one is left, 0.9–3.3 s in
all, and 7.25.3 has it too.

Streams from host1 to host2 that cross switch-a2, two in each step, so eight a row:

| How switch-a2 went away, all cables down | Build | `lacp-strict` | Cables back, s | Session back, s | Lost at the reboot, s | **Lost after the cables are back, s** |
| --- | --- | --- | --- | --- | --- | --- |
| **Reboot** | 7.26rc4 | no | 5.2–5.5 | **16.0** | 0.3 | **10.8–13.9** |
| | 7.26rc4 | yes | 5.1–5.4 | **16.0** | 0.3–0.4 | 0.0–0.2 |
| | 7.25.3 | – | 5.1–15.1 | 6.1–16.1 | 0.3–0.4 | 2.3–2.4 |
| **Hard reset**, so no goodbye | 7.26rc4 | no | 4.0–5.3 | 5.0–6.2 | 0.0–0.2 | 2.2–2.3 |
| | 7.26rc4 | yes | 3.8–5.1 | 4.8–6.0 | 0.0–0.1 | 0.0–0.3 |
| | 7.25.3 | – | 3.7–3.9 | 4.7–4.9 | 0.0–0.1 | 2.3–3.3 |
| **Reboot, cables held down until 25 s** | 7.26rc4 | no | 25.0 | 25.3–26.0 | 0.3–0.5 | 0.9–2.1 |
| | 7.26rc4 | yes | 25.0 | 25.5–25.6 | 0.2–0.3 | 0.0–0.2 |
| | 7.25.3 | – | 25.0 | 25.4–25.9 | 0.2–0.4 | 1.0–2.2 |

- **It isn't boot time.** The ports were open at 5.2–5.5 s and the session came at 16.0 s, 15 s after the goodbye.
  Without the goodbye the same switch on the same build had it back 0.9–1.0 s after its cables, and so did
  7.25.3 either way.
- **Cables that come back after the 15 s don't pay for them.** Held down until 25 s, with switch-a2 itself booted
  long before, the session opened 0.3–0.9 s after they came back. A boot that really takes that long wasn't
  tested here for traffic; in the five slow boots of the section above the session was back within 1.2 s of the ports.
  sirbryan's CRS318s had theirs back 58–66 s after the reboot (#76). That their second cut is then short is a
  prediction, not a measurement, and it doesn't explain the 21–29 s that two pairs
  of hardware lost as a primary rejoined (#81), with RSTP on.
- **The streams through the primaries lost nothing** at the rejoin in the reboot and hard-reset rows, and at
  most 0.4 s in the held one.
- **The cut at the reboot isn't always 0.3 s.** One more reboot on 7.26rc4, run afterwards to check the lab and not in
  the table, lost 1.2 s on all four streams: switch-a1 passed on nothing from host1 for about 1.1 s after the goodbye.
  Its second cut was 10.4 s, as above.

**Where the traffic goes.** The captures show two things, each reasonable alone, that overlap until the session is back:

1. **switch-a2 has its link up but says no LACP.** Its first LACPDU to pair B came 0.01–0.23 s after the session
   opened, in all 36 steps. The manual says as much: a rejoining node's MLAG ports stay out of their bond until the
   pair has synchronized its system ID (or `mlag-init-delay` has passed).
2. **switch-b2 uses that link anyway.** Its LACPDUs say it has no partner there (Defaulted), but the link is the only member it
   has of the bond between the pairs, and without `lacp-strict` a bond counts a link without a partner. So it sends
   host2's replies into it instead of over its own peer link.

In the 24 steps without `lacp-strict` all of those replies reached switch-a2 and none left it, 72–174 of them in
each reboot step on 7.26rc4 ([`session/cables/rejoin.txt`](session/cables/rejoin.txt)). With `lacp-strict=yes min-links=1`
on the switches' MLAG bonds, switch-b2 sent none, and the second cut was gone. host1 has a second member with
a partner, and kept to it: its requests were not lost this way.

**The short cut is two gaps.** This is about the 20 steps without `lacp-strict` that had no 15 s wait to sit out: all three kinds on
7.25.3, and on 7.26rc4 the hard resets and the reboots with cables held down. Two streams in each. A gap runs from the last good reply to the next:

1. **From the cables' return to the session**, as above. The 15 s wait stretches this one.
2. **From 1.3–2.0 s after the session, usually to 2.5–2.7 s.** Replies pass for a while first, still over the cable between
   the pairs. Then 364 of the 383 pings lost here are replies that reach switch-b2, which puts them on no cable at all:
   neither that one nor its peer link.

The second gap goes with LACP on the cable between switch-a2 and switch-b2. The last good reply is 2.3–2.5 s after the *cables* are back,
and up to 0.3 s before switch-b2's first LACPDU with Synchronization there. The first ping without a reply was sent on either
side of that LACPDU. In 37 of the 40 streams replies resume within about 0.2 s of both ends saying Collecting and Distributing. That is timing, not a cause:

- Synchronization alone doesn't do it. In the four long reboots switch-b2 said it 8 s before the session,
  still without a partner, and kept sending into the cable throughout. The two streams that came back with the session
  then lost one more ping each, as LACP came up.
- With `lacp-strict` the same LACP exchange takes as long, but switch-b2 sends the replies over its peer link while the session is
  down, and moves back to the direct cable as LACP comes up. What is left is 0–0.3 s.

**Some cuts end with an ARP reply.** Six of the eight streams in the first row stayed down until 2.5–3.2 s after the session. In all six
host1 had stopped pinging and was asking for host2's address again. Two or three answers were on its cable from switch-a2 from
0.1 s after the session on, and it kept asking. It resumed with one that came at 2.5–3.2 s, about when LACP came up on that cable or up to 0.8 s later.
The captures don't show how it handled the earlier ones. Three streams on 7.25.3 after a hard reset got their next replies
3.4–3.7 s after the session. In one, host1 resumed pinging after an ARP reply. The other two kept pinging: one got its first
reply during an ARP exchange that host1 started, the other just after one that host2 started.

**The long bursts of looped frames were gone with all three cables dropped.** In the four reboots with everything down, 7.26rc4 spent
10.5–10.8 s without a session and no frame came back at the rejoin. In the same runs, dropping only the peer
link looped 28–29 (#469's kind of step). Which of the other two cables makes the difference wasn't tested. The two at the goodbye, before any cable
drops, are still there.
narrowin saw 16 of each stream with the cables up and 1–2 with them down.

**One outlier, with only the peer link down:** in one of four such reboots with `lacp-strict`, all four streams stayed dead for
14.8 s after the session was back. Both switches of pair B received the pings and host2 got none. It wasn't looked into.

| | |
| --- | --- |
| Runs | 12 on 2026-12-29, all passed: 7.25.3, 7.26rc4, and 7.26rc4 with `lacp-strict`, four each. Same host as above, two labs at a time. Fallback off in all of them. 7.25.3 has no `lacp-strict` |
| Steps | `all`, `all-reset`, `all-late` and `peer`, the order rotated by round. Each cable comes back when RouterOS opens its port |
| Streams | host1 also pings from three macvlans, so that some streams cross switch-a2 and some don't, checked in the captures |
| Records | `session/cables/<round>-no-<build>/mlag.json`. Captures were not kept |

```sh
bun run test/lab/mlag-sweep/session/session.ts --version 7.26rc4 --fallback no --steps all,all-reset,all-late,peer --out <dir>
bun run test/lab/mlag-sweep/session/analyze.ts test/lab/mlag-sweep/session/cables
python3 -I test/lab/mlag-sweep/session/rejoin.py <dir>   # needs the captures; prints what rejoin.txt has
```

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
- Two pairs: five runs per default cell and five with `lacp-strict`, three with
  `mlag-init-delay` 1m. `lacp-strict` ran on 7.26beta8 only. The two-pair power cut pauses the
  guest instead of stopping QEMU; the far ends lose carrier the same way.
- Two pairs' loop counts: the unknown-unicast flood stream ran in 12 of the 26 runs, the broadcast stream in all (finding 8 of [Two pairs](#two-pairs-345)). A run with
  fewer flooded frames has fewer chances to show a loop, so the counts are what was observed,
  not rates. Copies more than 50 ms apart are not matched.
- Whether the loop follows the session (#469) was tested on one host, for a reboot of the secondary only, on
  four builds and three or four runs a cell. The other steps that loop on 7.26rc1, a hung primary resuming and a
  rebooted primary, were not repeated with the session held down. No capture shows a switch's own
  forwarding decision, only what it sent.
- All cables down was tested for a reboot of the secondary only, with fallback off and spanning tree off. Its two streams
  through switch-a2 share their path, so four steps a row is the number of independent measurements.
- Leg times are LACP's state read about once a second, and stream gaps are from 100 ms
  probes; neither is the switch's own forwarding table.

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
