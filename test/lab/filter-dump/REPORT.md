# QEMU `filter-dump`: a pcap of what crosses a quickchr NIC

Issue: [#338](https://github.com/tikoci/quickchr/issues/338). Found during `examples/mlag`
(#333): the containerlab MLAG suite it is compared with judges every outage from captures at
both ends of a stream, and quickchr had no capture of its own.

## Verdict

**YES, with two caveats a product surface has to handle.** `-object filter-dump` attached to a
quickchr netdev writes a valid libpcap file (`tcpdump -r` decodes it, LACP included) on the
`dgram`, `listen-connect`, `mcast` and `user` transports, without root, a bridge or guest
configuration. Two platform limits come from the transports, not the filter: Windows has no
`dgram` (no AF_UNIX `SOCK_DGRAM`), and QEMU can't start an `mcast` netdev there (#344), so a
filter on Windows covers `listen-connect` and `user`. It can be added and removed on a running machine, or created at boot and switched
on and off. LACP, LLDP, CDP and MNDP frames are in it in both directions.

The caveats:

1. **Timestamps have the wrong base.** They have microsecond resolution, and within one file
   the 100 ms ping spacing reads 83–138 ms across the local and CI runs. Against the host clock, a filter is ahead by the
   host's standard-time UTC offset (QEMU passes a UTC date to `mktime()`), and a filter added
   at run time is also off by the whole seconds since the boot filter was created. Running QEMU
   with `TZ=UTC` and switching a boot-time filter with `status` both helped in the cases tested
   (see "Timestamps").
2. **`queue=` is named from the netdev's side.** `queue=rx` holds the guest's *outgoing* frames
   and `queue=tx` the frames delivered *to* the guest. A product option has to name directions
   from the guest's side.

Cost is per frame. For a bulk download through `user` networking, a full-frame capture cost
about 10 % of throughput on the ubuntu-latest and windows-latest runners and about 37 % on
macos-latest (all TCG, small samples), and much more writing to btrfs on the local host (see
"Cost"). Lab traffic rates weren't measured.

## Setup

| | |
| --- | --- |
| Host | one x86_64 Linux host (8 cores), KVM; captures on btrfs under `~/.cache` |
| QEMU | 11.1.2 (distribution package) |
| Bun | 1.4.5 |
| Guest | CHR 7.25.2 x86, 256 MiB, 1 vCPU; each VM's own `info kvm` says `enabled` locally |
| Harness | `probe.ts` in this directory (phases `transports`, `lacp`, `toggle`, `clock`, `cost`), `pcap.ts` (its own reader, so the Windows runner needs no tshark) |
| CI | `lab.yml` job `filter-dump` on ubuntu-latest, macos-latest and windows-latest, all TCG — see "CI" |
| Date | 2026-11-30 |

A filter is QEMU's own object: `-object filter-dump,id=<id>,netdev=net<N>,file=<path>[,maxlen=<bytes>][,queue=all|rx|tx][,status=on|off]`.
quickchr's `etherN` is `net<N-1>`. The probe passes it at boot through `qemuArgs`, and at run time
through the monitor (`object_add …`, `object_del <id>`, `qom-set /objects/<id> status on|off`).

How the probe tells what it measured:

- **Ping blocks are picked by sequence number.** RouterOS's `/ping` keeps one ICMP identifier
  and one sequence counter across calls, so a block is the next N sequence numbers after the
  highest one in the capture when it starts. The capture is written unbuffered, so that
  reading is current. B's reply is matched to A's request by the same number.
- **A run-time filter is compared with the boot filter on the same NIC** through frames both
  files hold (the same bytes), not through elapsed time.
- **It fails loudly.** An HMP mutation that answers with any text, a ping block short of
  replies, a capture missing its block, or a cost arm that wrote no frames is an unexpected
  failure, and the probe exits 1 after writing `results.json`. A transport failure is expected
  only for `mcast` on Windows and macOS, or when named with `--expect-fail` (used locally, see
  below). Machines and links are owned by name before they start, removed per phase and again
  at the end, and on SIGINT/SIGTERM after any start in flight has settled. Anything left is
  named, and the probe exits 1.

## Results

Local run `review-local` (all phases, `--expect-fail mcast`): exit 0, no unexpected failures,
nothing left over.

### Every transport: boot-time and run-time capture (`transports`)

Two CHRs on one named link, `10.99.0.1` ↔ `10.99.0.2` on `ether2`. A boot-time filter on each
end. Then a 20-ping block at 100 ms, a run-time filter on A around a 10-ping block, 10 more
pings after `object_del`, and 5 pings under two `queue=` filters.

| Transport | Replies (20/10/10/5) | 20-ping block in the boot captures (A / B) | Run-time capture | Notes |
| --- | --- | --- | --- | --- |
| `dgram` | all | A: 20 requests out, 20 replies in; B: 20 in, 20 out | exactly sequences 22–31, its block | `info network` lists the filter |
| `listen-connect` | all | same | same | same |
| `mcast` | none: no first ping in 60 s | each end captured only its own frames: A 44 ARP, 11 MNDP, 6 CDP, 5 LLDP, 8 IPv6 out, nothing in | — | the cause wasn't located; this host runs ufw, and quickchr documents `mcast` as failing silently wherever UDP is filtered |
| `user` | — | 254 frames: TCP (REST) both ways, ARP, slirp's DHCP/ICMP | 55 frames, every one also in the boot capture | the management NIC (`net0`) |

The `mcast` row is a finding in itself: a filter makes quickchr's one silent transport failure
visible. **A capture shows what the NIC handed to the backend, not what reached the far end.**

### LACP and link-local frames, `link()`, power cut (`lacp`)

Two CHRs joined by two `dgram` links (`ether2`, `ether3`, 10G full duplex), an 802.3ad bond
over both (`lacp-rate=1sec`), and a boot-time filter on all four ends. Each machine's files are
calibrated on one ping matched by sequence number. LACPDU counts (out / in):

| Window | A `ether2` | A `ether3` | B `ether2` | B `ether3` |
| --- | --- | --- | --- | --- |
| idle, 12 s | 13 / 12; also LLDP, CDP, MNDP | 13 / 12 | 12 / 13 | 12 / 13 |
| A `link("ether2","down")`, 8 s | **nothing, either way** | 8 / 8 | **6 / 0** | 8 / 8 |
| after `link("ether2","up")` returned, 8 s | 8 / 7 | 7 / 7 | 7 / 8 | 7 / 7 |
| A powered off (`stop()`), 6 s | — | — | 6 / 0 | 5 / 0 |

- **A NIC that is down captures nothing.** QEMU drops a frame at a down NIC before its
  filters see it, in both directions. So a silent member is seen from the far end: B's LACPDUs
  keep going out into a cable nobody reads. In the first local run B's own LACP went out every
  0.99–1.32 s straight through A's down window, while A's frames stopped and resumed with it.
- **After `stop()`, A's files ended on a whole record** (0 trailing bytes), here and on all
  three CI legs. That's an observation, not a guarantee: QEMU writes each record with one
  `writev()` and checks for a short write, which a kill mid-write could leave.
- `tcpdump -r` decodes the frames as LACPv1, actor key 15 on the 10G full-duplex port.

### Direction (`queue=`)

Run-time filters on A's `net1` around a 5-ping block:

| Filter | Captured |
| --- | --- |
| `queue=rx` | 5 echo requests, all *from* A |
| `queue=tx` | 5 echo replies, all *to* A (on `mcast`, also A's own 5 requests coming back) |
| `queue=all` (default) | both |

QEMU's docs say `rx` "receive[s] packets sent to the netdev". From the netdev's side that is the
guest's own transmit. Where a guest hears its own frames (`mcast`), a source MAC doesn't say
direction; the queue does.

### Switching a boot-time filter (`toggle`)

A filter created at boot, set `status off` once the guest was up, then on and off around two
5-ping blocks: 0 requests captured while off, 5 while on, 0 after switching off again
(`qom-set /objects/boot0 status on|off`), locally and on all three CI legs. A run can therefore
keep one file per NIC and capture only around a fault, with the boot-time timestamp base.
Creating the filter with `status=off` still opens, and truncates, its file.

### Timestamps

From QEMU's `net/dump.c` (master, 2026-11-30): each record's time is `QEMU_CLOCK_VIRTUAL`
(µs since the VM started, frozen while it is paused) plus `start_ts`, in whole seconds, set when
the filter is created: `mktime()` of `qemu_get_timedate()`, which is the guest RTC's date. The
RTC is UTC by default, and the date has daylight saving off, so `mktime()` reads UTC as local
standard time: a filter is ahead of host time by the host's standard-time offset west of UTC
(8 h here, PST and PDT alike).

Measured (pcap time − host time of the ping that sent it, standard-time offset removed, so the
REST call's latency to the first ping is included):

| | Local (KVM) | CI (TCG, runners on UTC) |
| --- | --- | --- |
| boot-time filter | A / B: −525 / −335 ms (`dgram`), −552 / −363 ms (`listen-connect`), −618 / −426 ms (LACP); `toggle` −863 ms | −1016 to −33 ms across 21 filters on the three legs |
| boot-time filter, QEMU run with `TZ=UTC` | −285 ms (no offset to remove) | — |
| run-time filter vs the boot filter on that NIC | +51 000, +52 000 ms (`dgram`, `listen-connect`); +24 000 ms (`user`) | +56 000 to +64 000 ms; `user` +26 000 to +29 000 ms |
| quickchr's launch time at `object_add` (for scale) | 51.6 s; 23.8 s | 56.6 to 76.6 s |

- **The run-time filter's shift is whole seconds**, because both filters share the virtual
  clock and differ only in `start_ts`. It's the wall time between creating the boot filter
  and the run-time one, including any time the VM was paused (the default RTC follows the
  host clock), rounded by the two whole-second `start_ts` values. quickchr's launch time is
  only a rough scale for it: it counts from before QEMU starts, and the rounding can put the
  shift on either side of it (51.6 s against 52 s for `listen-connect`).
- **Boot-time filters were behind host time by 0.03–1.02 s** in these runs, never ahead. The
  whole-second `start_ts` accounts for up to 1 s; the slower TCG legs reached 1.02 s. That's
  the observed range, not a bound.
- **`TZ=UTC` removed the UTC part** in the one case tested: Linux, an unpaused VM, the default
  RTC.
- **Two machines' files disagree by a different fraction of a second each**, so aligning both
  ends of a link needs a frame both captured (A's out is B's in), not the timestamps alone.
- While a VM is paused its virtual clock stops, so the times of a paused span collapse. R2
  below measured it.

### R1: `TZ=UTC` on non-UTC hosts (`lab.yml` job `filter-dump-tz`)

Run [46650718836](https://github.com/tikoci/quickchr/actions/runs/46650718836), on
`feat/338-capture`. Each runner's system timezone was moved to US Pacific (480 min west of
UTC, checked before the probe), then the `toggle` phase ran twice: with `TZ` unset and with
`TZ=UTC`. "pcap − host" is the first captured ping's pcap time minus the host time it was
sent, in ms; 8 h is the standard-time offset.

| Runner | QEMU | `TZ` unset: pcap − host | `TZ=UTC`: pcap − host |
| --- | --- | --- | --- |
| ubuntu-latest | 10.2.1 (Debian) | 8 h − 896 | −116 |
| macos-latest | 11.1.3 | 8 h − 553 | −482 |
| windows-latest | 11.1.0 | 8 h − 517 | −889 |

- Without `TZ=UTC` the offset is there on all three, as on Linux before.
- With it, it's gone on all three; what's left is the sub-second lag already measured.
- These arms ran on `feat/338-capture` before quickchr itself set `TZ=UTC` on QEMU's spawn.
  Since then every quickchr-started QEMU is on UTC whatever the probe's environment, so
  re-running the job shows no offset in either arm, and the probe no longer subtracts one.
- Here `TZ=UTC` was set for the whole probe, Bun included. quickchr sets it only on QEMU's
  spawn, and `mktime()` reads only QEMU's own environment, so that is the same test from
  QEMU's side. `test/integration/capture.test.ts` checks the product path on a US Pacific
  host: a capture within ±3 s of host UTC.

### R2: frozen starts, pauses and snapshots (`clock`)

One CHR on `user` networking with a qcow2 boot disk, started frozen (`frozen: true`, QEMU
`-S`), with a boot-time filter on `net0`. The guest pings slirp's gateway, and each block's
first echo request is timed against the host clock just before the exec that sent it
(standard-time offset removed; the exec's ~0.4 s REST latency is in every figure, so the
**shifts** between steps are the result). Blocks are told apart by record position, not
ICMP sequence: `loadvm` rewinds the guest, and its ping counter with it. Each step held the
VM 20 s (`--clock-hold 20`).

| Step | Local KVM (QEMU 11.1.2) | ubuntu-latest TCG (10.2.1) | windows-latest TCG (11.1.0) | macos-latest TCG, arm64 (11.1.3) |
| --- | --- | --- | --- | --- |
| after the frozen start: pcap − host | −22 127 ms | −21 908 ms | −22 271 ms | −21 975 ms |
| monitor `stop`, 20.0 s, `cont`: shift | −20 043 ms | −20 011 ms | −20 005 ms | −20 009 ms |
| `savevm` (took 1395 / 634 / 1068 / 221 ms): shift | −1 366 ms | −626 ms | −1 036 ms | −199 ms |
| 20 s running: shift | +1 ms | −1 ms | +18 ms | +27 ms |
| `loadvm` 20.8–21.0 s after the save (took 261 / 122 / 268 / 141 ms): shift | −21 107 ms | −20 983 ms | −21 210 ms | −21 131 ms |
| records whose time is earlier than the one before | 1 (−20.8 s) | 1 (−20.9 s) | 1 (−20.9 s) | 1 (−21.0 s) |

CI: lab.yml run [46687635023](https://github.com/tikoci/quickchr/actions/runs/46687635023)
(`filter-dump-phases=clock`; the macOS leg is attempt 2, after attempt 1 never got a runner).
Every leg exited 0 with nothing left over.

- **A frozen start is behind by the time from QEMU's start to `cont`.** The filter's
  `start_ts` is set when QEMU creates it, and the virtual clock starts at `cont`. Here that
  is the 20 s hold plus the ~2 s between QEMU's start and `start()` returning.
- **A pause is behind by exactly its length**, to within the 50 ms the measurement can see.
- **`savevm` pauses the VM while it writes**, so it adds its own duration.
- **`loadvm` restores the virtual clock saved with the snapshot.** Records after it are
  behind by the time since the save plus the load, and the file's times go backwards once,
  at the load.
- Nothing in QEMU re-bases a filter after creation. Re-creating it (`object_add` at `cont`)
  would align a frozen start, but would also truncate its file and change D2 (a filter from
  boot), so quickchr documents this as a limit instead. A reader aligning two ends uses a
  frame both captured, which these shifts don't affect.

### Cost (`cost`)

One CHR downloads through user-mode NAT (`/tool/fetch … output=none`) from a host server, which
times the transfer from the first chunk it hands over to the last. RouterOS's own fetch time is
whole seconds, so it isn't used. Arms alternate in the same VM. Rates in Mbit/s (10⁶ bits).

| Arm | Local KVM, btrfs, 256 MiB ×3 | Local KVM, tmpfs, 128 MiB ×2 | Local TCG, btrfs, 32 MiB ×2 |
| --- | --- | --- | --- |
| no filter | 643 / 755 / 783 | 1492 / 701 | 527 / 510 |
| filter → `/dev/null` | 343 / 358 / 296 | 396 / 344 | 475 / 460 |
| `maxlen=128` → file | 113 / 113 / 109 | 277 / 320 | 403 / 416 |
| full frames → file | 86 / 84 / 91 | 198 / 214 | 372 / 318 |

These three local sets came from the probe before the review fixes. Its cost phase differed only
in the unit: it counted MiB × 8 per second as Mbit/s, about 4.9 % low, and the figures above are
converted. The #343 sweep was running on the same host during the KVM sets. The fixed probe's
local 64 MiB run (nothing else running) put the capture arms in the same order with higher
figures (full 106–114, `maxlen=128` 137–148, `/dev/null` 324–507 Mbit/s), but timed the
no-filter arm at 5.8 Gbit/s, which the host-side timing can't support for a transfer that fast,
so that run's baseline is left out.

- **The filter path alone cost about half the throughput under KVM**, and writing to btrfs cost
  2–4× more on top. `maxlen=128` writes 10× fewer bytes and was only about 30 % faster, so the
  cost is mostly per frame.
- **tmpfs ran about 2× faster than btrfs here**, but those sets differ in size (128 vs 256 MiB)
  and in what else the host was running, so how much of that is the filesystem wasn't
  isolated.
- On the CI runners (see "CI"), all TCG, a full-frame capture cost about 10 % on ubuntu-latest
  and windows-latest and about 37 % on macos-latest, from two 16 MiB repetitions each.
- `maxlen` defaults to 65536. 128 bytes keeps LACP (124 bytes) and most IPv4/TCP headers, but
  Ethernet plus a maximal IPv4 header and a maximal TCP header is 134 bytes. Full frames suit
  a lab; any snap length is a trade the caller chooses.

## Compared with `examples/cmr --sniff` (TZSP from the guest)

| | `filter-dump` | RouterOS sniffer → TZSP |
| --- | --- | --- |
| Where | QEMU, between the NIC and its backend | inside RouterOS, on an interface it names |
| Sees | the wire of one NIC: link-local frames, LACP, frames sent toward a down port's far end | what RouterOS sees: bridge, VLAN and bond interfaces, its own filters |
| Needs | nothing in the guest; works while the guest is broken, booting or its peer is powered off | a working guest, configuration, and a host listener |
| Misses | anything internal to RouterOS (which bond member a frame took inside the bridge) | frames RouterOS never hands to the sniffer; a down NIC |
| Cost | QEMU's main loop | guest CPU, and the stream leaves on a NIC (with a free license, presumably under its 1 Mbit/s upload cap — not measured) |

They're complementary. For a fault lab, `filter-dump` is the one that still works when the thing
under test stops working.

## What this settled, and what's still open

The maintainer settled the product design on 2026-11-30, from this report. **#338 holds the
implementation contract, and it supersedes the recommendations this section first made.**
In short:

- a per-NIC `capture: true | { start?: "on" | "off"; dir?: string }`, persisted with the
  machine, with the filter always created at boot;
- run-time `chr.capture(port, "on" | "off")` through `qom-set … status`, refused on a NIC
  without `capture`;
- files in `<machineDir>/captures/` by default, or a caller's `dir`, one per NIC per start,
  never overwritten;
- full frames in both directions, with no `maxlen` or direction option in v1;
- `TZ=UTC` for every QEMU spawn;
- analysis in `tikoci/tzsp-sniff`.

**R1 and R2 are done** (sections above): `TZ=UTC` works on all three platforms, and paused
spans and snapshot loads shift a capture's times as QEMU's source says, which quickchr
documents rather than corrects.

Two points from these results that the contract also relies on:

- **Aligning both ends** of a link belongs in whatever reads the files: match a frame both
  captured.
- **`examples/mlag`** should capture both ends of every cable from boot, switched on around
  each fault, and keep the files on `--keep` (#346).

## CI

lab.yml run [46500649806](https://github.com/tikoci/quickchr/actions/runs/46500649806), probe at
`7fa8ee3` (after the review fixes). Every leg exited 0 with no unexpected failures and nothing
left over. Each VM's `info kvm` reported `disabled` (ubuntu) or `not compiled` (macOS,
Windows), and quickchr chose TCG on all three: this job doesn't set up `/dev/kvm` the way
`integration.yml` does. The runners' timezone is UTC.

| | ubuntu-latest | windows-latest | macos-latest |
| --- | --- | --- | --- |
| QEMU | 10.2.1 (Ubuntu) | 11.1.0 (choco) | 11.1.3 (Homebrew), arm64 CHR |
| `dgram` | all replies; 20-ping block, run-time block (22–31) and `queue=` as on the local host | — (no AF_UNIX `SOCK_DGRAM`) | same as ubuntu |
| `listen-connect` | same | same; `object_add` with a Windows path works | same |
| `mcast` | works, but **each guest hears its own frames**: A's capture holds each of its 20 block requests twice, and its `queue=tx` file holds its own 5 requests | **QEMU does not start**: `can't bind ip=230.0.0.1 to socket` (#344) | no first ping in 60 s (#167); each end captured only its own frames |
| `user` | 222 frames at boot, 50 in the run-time file, all shared | 237 / 59, all shared | 220 / 50, all shared |
| LACP bond, idle 12 s | 11 LACPDUs each way on all four ends | same (over `listen-connect`) | 9–10 each way |
| one-ended `link()` down | that end empty; far end 7 out, 0 in | same | that end empty; far end 6 out, 0 in |
| power cut | files end on a whole record; far ends 7 and 6 out | same; 6 and 6 out | same; 5 and 6 out |
| `toggle` (off / on / off) | 0 / 5 / 0 | 0 / 5 / 0 | 0 / 5 / 0 |
| cost, 16 MiB ×2 (Mbit/s): none / `/dev/null` / `maxlen=128` / full | 918, 979 / 898, 859 / 944, 948 / 886, 842 | 645, 684 / 598, 672 / 589, 625 / 590, 607 | 1113, 1154 / 862, 949 / 912, 854 / 750, 676 |

- `mcast`'s self-echo comes from QEMU itself: `net/socket.c` sets `IP_MULTICAST_LOOP=1`
  ("Force mcast msgs to loopback (eg. several QEMUs in same host)"), so the sender is one of
  the receivers. The local run couldn't show it because its `mcast` link carried nothing.
- A re-run at `f88ee6c` ([46516635707](https://github.com/tikoci/quickchr/actions/runs/46516635707)),
  after the final review, checks every sequence of every block in the boot, run-time and queue
  captures. All three legs passed with nothing left over. On ubuntu's `mcast` each of the 20
  block requests is one sequence with two records (the echo), and per-sequence spacing reads
  94–106 ms; across legs it read 83–136 ms.
- An earlier dispatch (run 46483604730, probe `e069852`) agreed on every capture result. Its
  clock and cost figures came from the probe's calibration and unit bugs and are superseded.

## Not covered

- `stream` (socket_vmnet, macOS) and `tap` NICs: they need a daemon or a pre-created TAP. The
  filter attaches to any netdev in QEMU's generic net layer, so they're expected to behave like
  the others. Not measured.
- `vhost-net`: quickchr doesn't use it, and with vhost the data path bypasses QEMU's filters.
- Versions: `filter-dump` and `queue=` first appear in QEMU v2.5.0, and the filter `status`
  property in v2.6.0 (read from QEMU's tagged `net/dump.c` and `net/filter.c`; no binary that old
  was run). The oldest QEMU actually run is ubuntu-latest's 10.2.1.
- KVM on CI, and lab-rate cost.

## Reproduce

```sh
# every phase, Linux/macOS (Windows: --transports listen-connect,mcast,user)
bun run test/lab/filter-dump/probe.ts --phase all --version 7.25.2
# where mcast is known not to carry traffic on this host
bun run test/lab/filter-dump/probe.ts --phase all --version 7.25.2 --expect-fail mcast
# one phase
bun run test/lab/filter-dump/probe.ts --phase lacp
TZ=UTC bun run test/lab/filter-dump/probe.ts --phase toggle
bun run test/lab/filter-dump/probe.ts --phase clock --clock-hold 20   # R2
gh workflow run lab.yml -f lab=filter-dump -f filter-dump-phases=clock
QUICKCHR_ACCEL=tcg bun run test/lab/filter-dump/probe.ts --phase cost --cost-mb 32 --cost-reps 2
```

Captures and `results.json` go to `~/.cache/quickchr-lab/filter-dump/<stamp>/` (not `/tmp`). The
probe prints `teardown: clean` when it removed everything, and exits 1 on any unexpected
failure.
