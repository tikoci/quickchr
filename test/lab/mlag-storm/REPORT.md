# One MAC on two MLAG bonds: the sync storm on 7.24.8, 7.25.3 and 7.26rc4

Issue: [#466](https://github.com/tikoci/quickchr/issues/466). Forum reports
([274744 #118, #121–#123, #128](https://forum.mikrotik.com/t/ros-mlag-use-cases-known-issues-and-fixes/274744/121))
and [narrowin's finding](https://github.com/narrowin/mikrotik-mlag-testsuite/blob/main/docs/findings/one-mac-on-two-mlag-bonds.md)
say that when one MAC shows up on two MLAG bonds for a few seconds, the two peers can keep
re-announcing it to each other on the peer link (ethertype `0x88B5`) after the cause is gone.
Our labs never put one MAC on two bonds and never counted those frames, so they would have
passed through a storm that lost no pings.

## What it found

**It reproduces on 7.25.3 and on 7.26rc4.** These are the runs on KVM with spanning tree off.
"Stormed" means over 300 sync frames in some 10 s *after* the last duplicate frame; a settled lab
carries 40–56.

| Build | Duplicate | Afterwards the MAC is | Stormed | Still running 60 s after | Still running at 90 s |
| --- | --- | --- | --- | --- | --- |
| 7.25.3 | none (control) | – | 0 of 5 | 0 of 5 | 0 of 5 |
| 7.25.3 | 1 s, 100 frames | in use | 2 of 8 | 2 of 8 | 2 of 8 |
| 7.25.3 | 1 s, 100 frames | silent | 2 of 5 | 2 of 5 | 2 of 5 |
| 7.25.3 | 14 s, 1400 frames | in use | 6 of 8 | 6 of 8 | 6 of 8 |
| 7.25.3 | 14 s, 1400 frames | silent | 5 of 5 | 5 of 5 | 5 of 5 |
| 7.26rc4 | none (control) | – | 0 of 5 | 0 of 5 | 0 of 5 |
| 7.26rc4 | 1 s, 100 frames | in use | 2 of 8 | 2 of 8 | 1 of 8 |
| 7.26rc4 | 1 s, 100 frames | silent | 1 of 5 | 0 of 5 | 0 of 5 |
| 7.26rc4 | 14 s, 1400 frames | in use | 8 of 8 | 8 of 8 | 7 of 8 |
| 7.26rc4 | 14 s, 1400 frames | silent | 5 of 5 | 4 of 5 | 3 of 5 |
| 7.24.8 | 14 s, 1400 frames | either | 0 of 6 | 0 of 6 | 0 of 6 |

1. **7.26rc4 is not fixed.** It starts to storm about as readily as 7.25.3, whether the MAC goes
   silent or stays in use.
2. **On 7.26rc4 some storms end, because the session is reset.** Counting every set below but
   `fallback`, 12 of its 34 storms ended during the watch. Each time a heartbeat timeout had made
   the peers open a new session. None of 7.25.3's 31 storms ended, and there a heartbeat timeout did
   not reset the session. Two 7.25.3 storms watched for 10 minutes were still running, with 2 and 16
   timeouts logged. **The reset is deliberate, and not new in 7.26rc4:** MikroTik says a timeout only
   logged a warning before 7.26rc1 and has torn the session down since (274744 #127). It is not a fix
   for the storm. This lab ran only 7.24.8, 7.25.3 and 7.26rc4, so it doesn't show how 7.26beta or
   7.26rc1 storms.
3. **Rebooting one peer cleared every storm it was tried on**: 31 of 31 on 7.25.3, 18 of 18 on
   7.26rc4, the primary (6) as well as the secondary (43).
4. **Bouncing a bond rarely did.** Disabling a bond on switch1 for 3 s, host1's and then host2's,
   cleared 0 of 31 storms on 7.25.3 and 3 of 21 on 7.26rc4. One more, on 7.26rc4, can't be judged: it
   ended at a session reset 2 s before the second bounce's 10 s reading was over. The reboot that
   followed found no storm and isn't counted. (The lab now reads again in such a case.)
5. **RSTP makes no difference to whether it happens**, in a smaller set (three runs a cell).
6. **With `mlag-lacp-fallback=yes` on 7.26rc4, the reset that ends a storm also costs the other
   hosts.** In all 4 storms that a reset ended, switch2 changed its LACP system ID for about a second
   and host2 lost pings. With `no`, neither happened in 5 of 5.
   [The fallback setting](#the-fallback-setting-on-726rc4).
7. **On 7.24.8 the loop started in 6 of 6 runs but died within 13.1 s**, before the
   14 s duplicate had ended. The hardware reports have it getting stuck.

### What it costs

- **The MAC's own traffic.** In every storm where host1 kept using its MAC it kept losing pings
  after the duplicate had stopped: 0.4–18 %. host2, pinging from another MAC across the same
  switches, lost none of 150,181 over all runs, controls included. (The `fallback` set isn't in that
  count: there host2 [did lose a few](#the-fallback-setting-on-726rc4).)
- **CPU.** In the `kvm` set, a run without a storm peaked at 0–3 %. In a storm the busier switch
  peaked at 10–100 %, with a median of 68 % on 7.25.3 (22 storms) and 60.5 % on 7.26rc4 (24).
  These are one-vCPU guests.

### The fallback setting on 7.26rc4

7.26rc4 defaults to `mlag-lacp-fallback=no`, so the runs above all had it off on that build. These 32
set it by hand, with a 14 s duplicate and the rest of the lab as in the `kvm` set:

| Fallback | Afterwards the MAC is | Stormed | Still at 60 s | Still at 90 s | Ended by itself, each at a session reset | Of those: LACP system ID changed | Of those: host2 lost pings |
| --- | --- | --- | --- | --- | --- | --- | --- |
| no | in use | 6 of 8 | 6 of 8 | 5 of 8 | 1 | 0 | 0 |
| no | silent | 8 of 8 | 6 of 8 | 4 of 8 | 4 | 0 | 0 |
| yes | in use | 7 of 8 | 6 of 8 | 5 of 8 | 2 | 2 | 2 |
| yes | silent | 8 of 8 | 6 of 8 | 6 of 8 | 2 | 2 | 2 |

- **When the reset comes with fallback on, switch2 (the secondary) gives the hosts an LACP system ID
  of its own** in its LACPDUs, and goes back to the pair's about a second later. host2, whose MAC has
  nothing to do with the storm, lost 1–5 pings each time, with a longest gap of 0.2–0.5 s.
- **With fallback off, the ID never changed and host2 lost nothing during the watch**, in any of the 16 runs.
- In runs without a reset during the watch, fallback on or off, the ID stayed and host2 lost nothing.
  So here the setting mattered only when the session went. It makes no visible difference to whether a storm
  starts or how long it lasts, though eight runs a cell would not show a small one.
- The rows with `no` repeat two cells of the `kvm` set, where 8 of 8 (in use) and 5 of 5 (silent) stormed.
- host2 has a one-second LACP rate and pings through a software bridge. What the ID change costs a real
  host was not measured.

### What keeps it going

A sync frame turns out to be a **TCP segment without an IP header** (decoded from the captures,
unofficial; the layout is in [`sync.ts`](sync.ts)). The payload is a stream of short messages, and
one type says "this MAC, on this VLAN, is on this mlag-id". A normal move takes two: the switch
that sees it tells its peer, and the peer sends the same update back.

- **Every storm began the same way.** In 65 of 65, one switch sent the MAC's move to the other
  bond before the peer had acknowledged its previous move. No control run and no other quiet run
  did that, except 10 that did and didn't storm: the six on 7.24.8 and two each on 7.25.3 and
  7.26rc4 (three of those four looped for under a second, one never looped).
- So with two opposite moves on the way at once, each side seems to answer each with its echo, and
  the echoes are again two opposite moves. That is an inference from the frames. It fits the counts:
  in the last 10 s of every lasting storm the updates for the two mlag-ids were equal in number, within 1 %.
- **It needs no traffic from the MAC.** It ran on with host1 silent.
- **Both moves in one frame is common, not required.** The first pair shared a frame in 35 storms and
  came in two frames, up to 1.2 ms apart, in 30. Since the peers speak TCP, that is only where the
  segments were cut. One 7.26rc4 storm restarted after a session reset and then ran at 29,000 frames per 10 s
  with no frame holding both moves. That is the "second form" of #122.
- **A session reset came with every storm that ended by itself (12, all on 7.26rc4) and with every
  reboot that cleared one (49).** It is not a sure cure: on 7.26rc4 one storm restarted at once after
  a reset, another needed two, and one ran on through a reset that came during a bond bounce. Nor is
  it the only way out: of the three bounces that cleared a storm, two did it with no reset.

### Against the forum reports

| Claim | Here |
| --- | --- |
| #121: 96 frames in 1 s start a storm on 7.25.3 (4 of 5 there, 7 of 9 in the finding) | **Yes, less often**: 4 of 13 on KVM, 6 of 10 emulated, 1 of 1 on macOS |
| The finding: also on 7.26rc4 (1 of 3) | **Yes**: 3 of 13 on KVM, 7 of 10 emulated, 1 of 2 on macOS |
| #121: it starts when both frames reach one switch within milliseconds | **Fits.** In every storm here the second move overtook the peer's answer to the first. Ten runs had that and no storm |
| #121: it does not end by itself | **On 7.25.3, yes** (10 minutes). On 7.26rc4 a third ended within the watch |
| #121: `heartbeat timeout` in 3 of 4 storms | Rare within 90 s on 7.25.3, in both 10-minute storms |
| #122: 7.26rc4 recovers from a 5 s loop (0 of 6 stuck) | Not tested |
| #128: on 7.26rc4, 14 s of the duplicate storms only when both senders' frames enter the same switch (storming about 15 s after it: 12 of 20, against 0 of 10 with one switch each) | **Fits, but only half tested**: both always entered switch1, the primary. In the 10 s up to about 15 s after it: 41 of 45 with spanning tree off, 5 of 6 with RSTP |
| #128: there, both through the primary, MAC in use: 1 of 5 still storming about 75 s after (#122 had 0 of 5, entry switch not recorded) | **It lasts far more often here**. Spanning tree off: 20 of 24 at 60 s, 17 of 24 at 90 s. RSTP: 2 of 3 at both |
| #128: the same, MAC silent: 3 of 5 (#122 too had 3 of 5) | **Yes**. Spanning tree off: 16 of 21 at 60 s, 13 of 21 at 90 s. RSTP: 2 of 3 at both |
| #122: on 7.25.3 a bond bounce never clears it (0 of 5), a reboot of either peer does | **Yes**, both |
| #122: 7.24.8 gets stuck too (11 of 14, after a 5 s loop) | **Not here**: 0 of 6 |

The three #128 rows count the 7.26rc4 runs with a 14 s duplicate. "Spanning tree off" is the `kvm` and
`fallback` sets together, "RSTP" the RSTP runs in `kvm`. #128 had RSTP on, and doesn't say how it counted a
storm, so read these side by side, not as one measure.

The two that differ, how long a storm lasts with the MAC in use and 7.24.8, compare CHRs with CRS318
switches. For 7.24.8 the trigger there was also a real loop. The entry switch doesn't explain the first,
as both senders entered the primary in both. This lab can't say what the reason is.

## Setup

| | |
| --- | --- |
| Lab | [`storm.ts`](storm.ts): five x86_64 CHRs. switch1 (primary) and switch2 are the MLAG pair; host1, host2 and host3 each have an LACP bond with one leg to each switch |
| Traffic | host1 and host2 each ping host3 every 100 ms |
| Trigger | host2 sends a frame to host3 every 10 ms from a macvlan on its bond that has host1's MAC. In a control run the macvlan has a MAC of its own, and nothing else differs |
| Quiet hosts | Fixed MACs and ARP entries, no discovery, no IPv6, so no host sends a stray frame from the shared MAC |
| Timing | 60 s to settle after setup, 30 s as the "before", the burst, then a 90 s watch (600 s in `long-watch`). If it still storms: bounce host1's bond, bounce host2's, reboot a switch |
| Settings | `lacp-rate=1sec`, spanning tree off unless said. `mlag-lacp-fallback` at the build's default: `yes` on 7.25.3, `no` on 7.26rc4, except in the `fallback` set |
| Measured | From switch1's capture of the peer link, both directions, and both switches' captures of the host cables. Each switch's captures have a clock of their own; the frames both saw on the peer link line them up |

**The trigger worked in every run.** All 100 or 1400 burst frames left host2 on its leg to switch1,
the leg host1's pings use. On host3's cable they came out interleaved with host1's frames,
the closest pair 0–2.1 ms apart. (One macOS control run used switch2's leg, before the control's
MAC was changed to hash like host1's.)

**Why "after the last duplicate".** A flat limit of 300 frames per 10 s false-alarms on the
duplicate itself: 14 s of it made up to 820 frames in 10 s with no loop at all. Setup
peaked at 72–108 in the 27 control runs, though `examples/mlag` has reached 315 in setup.

### Run sets

| Set | Runs | Where |
| --- | --- | --- |
| [`runs/kvm.jsonl`](runs/kvm.jsonl) | 98 | `lab.yml` on GitHub-hosted runners, one lab per runner, KVM: runs [52197850096](https://github.com/tikoci/quickchr/actions/runs/52197850096), [52197853568](https://github.com/tikoci/quickchr/actions/runs/52197853568), [52197856460](https://github.com/tikoci/quickchr/actions/runs/52197856460), [52201569735](https://github.com/tikoci/quickchr/actions/runs/52201569735), [52201692430](https://github.com/tikoci/quickchr/actions/runs/52201692430) |
| [`runs/fallback.jsonl`](runs/fallback.jsonl) | 32 | The same as `kvm`, 7.26rc4 with `--fallback yes` and `no`: [52376548465](https://github.com/tikoci/quickchr/actions/runs/52376548465) |
| [`runs/long-watch.jsonl`](runs/long-watch.jsonl) | 4 | The same, with a 600 s watch: [52201569538](https://github.com/tikoci/quickchr/actions/runs/52201569538) |
| [`runs/emulated.jsonl`](runs/emulated.jsonl) | 30 | The same without KVM, because the job didn't enable it yet: [52196801027](https://github.com/tikoci/quickchr/actions/runs/52196801027). Slower guests, and more storms |
| [`runs/macos.jsonl`](runs/macos.jsonl) | 4 | An Intel Mac, HVF, QEMU 11.1.1 |

Two early dispatches gave no data and are not counted: a two-run test whose way of silencing host1
failed, and runs cancelled when a mistake in the lab was fixed.

Ten later runs, made to check changes to the lab, are not counted either (all KVM, 14 s, MAC in use):

- [52206177185](https://github.com/tikoci/quickchr/actions/runs/52206177185), one per build: 7.25.3 did
  not storm; 7.26rc4 did, was still running at 90 s, and ended at the first bounce, with a session reset.
- [52214023171](https://github.com/tikoci/quickchr/actions/runs/52214023171), two per build: all four
  stormed and were still running at 90 s, neither bounce cleared any, and the reboot cleared all.
- [52236035806](https://github.com/tikoci/quickchr/actions/runs/52236035806), two per build: all four
  stormed. On 7.25.3 both were still running at 90 s, and only the reboot cleared them. On 7.26rc4 one
  ended by itself 78 s after the burst began, and one at the first bounce, both with a session reset.

## Results

From `bun run test/lab/mlag-storm/analyze.ts test/lab/mlag-storm/runs/<set>.jsonl`, which also
prints a row per run. A set holds one run record per line.

RSTP, KVM, 90 s watch:

| Build | Duplicate | Afterwards | Stormed | Still at 60 s | Still at 90 s |
| --- | --- | --- | --- | --- | --- |
| 7.25.3 | none | – | 0 of 3 | 0 of 3 | 0 of 3 |
| 7.25.3 | 1 s | in use | 1 of 3 | 1 of 3 | 1 of 3 |
| 7.25.3 | 1 s | silent | 1 of 3 | 1 of 3 | 1 of 3 |
| 7.25.3 | 14 s | in use | 2 of 3 | 2 of 3 | 2 of 3 |
| 7.25.3 | 14 s | silent | 3 of 3 | 3 of 3 | 3 of 3 |
| 7.26rc4 | none | – | 0 of 3 | 0 of 3 | 0 of 3 |
| 7.26rc4 | 1 s | in use | 0 of 3 | 0 of 3 | 0 of 3 |
| 7.26rc4 | 1 s | silent | 2 of 3 | 1 of 3 | 1 of 3 |
| 7.26rc4 | 14 s | in use | 3 of 3 | 2 of 3 | 2 of 3 |
| 7.26rc4 | 14 s | silent | 3 of 3 | 2 of 3 | 2 of 3 |

Emulated, spanning tree off, 1 s duplicate:

| Build | Afterwards | Stormed | Still at 60 s | Still at 90 s |
| --- | --- | --- | --- | --- |
| 7.25.3 | control | 0 of 5 | 0 of 5 | 0 of 5 |
| 7.25.3 | in use | 2 of 5 | 2 of 5 | 2 of 5 |
| 7.25.3 | silent | 4 of 5 | 4 of 5 | 4 of 5 |
| 7.26rc4 | control | 0 of 5 | 0 of 5 | 0 of 5 |
| 7.26rc4 | in use | 4 of 5 | 4 of 5 | 3 of 5 |
| 7.26rc4 | silent | 3 of 5 | 2 of 5 | 2 of 5 |

`long-watch` (spanning tree off, 14 s, MAC in use): both 7.25.3 storms were still running after 600 s, at 3,806
and 2,471 frames per 10 s. The 7.26rc4 ones ended at session resets 58 s and 264 s after the
burst began. The second had survived a reset at 218 s.

## Limits

- CHRs only: one vCPU, a software bridge, no switch chip. The rates and CPU load say nothing about a CRS.
- Five to eight runs a cell, three with RSTP. Differences between the 1 s cells of the two builds are not
  significant, and "about as readily" is no more than that.
- One pair, and both senders always enter through switch1, the primary. By #128 that case storms on
  hardware, so the rates here are for it, not for any duplicate MAC. Senders on different switches or
  both on the secondary, two pairs, a real loop, MSTP, `lacp-strict` and other builds were not tested.
- The bounces were on switch1 only, one bond after the other, so a reboot was never tried on a storm
  that hadn't been bounced first. Taking a bond down on both peers at once was not tried.
- How long a 7.25.3 storm lasts beyond 10 minutes is unknown.
- `mlag-lacp-fallback` differs between the builds, as their defaults do. It was set by hand only in the `fallback` set.

## Reproduce

```sh
bun run test/lab/mlag-storm/storm.ts --version 7.26rc4 --burst 14 --out <dir>                  # 6 min
bun run test/lab/mlag-storm/storm.ts --version 7.25.3 --burst 14 --ending silent --out <dir>
bun run test/lab/mlag-storm/storm.ts --version 7.25.3 --control --out <dir>
bun run test/lab/mlag-storm/storm.ts --version 7.26rc4 --burst 14 --fallback yes --out <dir>
bun run test/lab/mlag-storm/analyze.ts <parent of the dirs>

# On GitHub, one runner per run (the defaults are the 1 s cells and their control, five runs each):
gh workflow run lab.yml -f lab=mlag-storm
gh workflow run lab.yml -f lab=mlag-storm -f 'mlag-storm-cells=["--ending use --burst 14", "--ending silent --burst 14"]'
```
