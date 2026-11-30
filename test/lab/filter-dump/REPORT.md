# QEMU `filter-dump`: a pcap of what crosses a quickchr NIC

Issue: [#338](https://github.com/tikoci/quickchr/issues/338). Found during `examples/mlag`
(#333): the containerlab MLAG suite it is compared with judges every outage from captures at
both ends of a stream, and quickchr had no capture of its own.

## Verdict

**YES, with two caveats a product surface has to handle.** `-object filter-dump` attached to a
quickchr netdev writes a valid libpcap file (`tcpdump -r` decodes it, LACP included) on every
transport we could test, without root, a bridge or guest configuration. It can be added and
removed on a running machine, or created at boot and switched on and off. LACP, LLDP, CDP and
MNDP frames are in it in both directions.

The caveats:

1. **Timestamps are wrong in absolute terms.** Within one file they are good to the
   microsecond. Across files, and against the host clock, they're off by the host's UTC offset
   (QEMU passes a UTC date to `mktime()`). A filter added at run time is also off by the VM's age
   when it was added. Both are fixable from outside QEMU (see "Timestamps").
2. **`queue=` is named from the netdev's side.** `queue=rx` holds the guest's *outgoing* frames
   and `queue=tx` the frames delivered *to* the guest. A product option has to name directions
   from the guest's side.

Cost is per frame, not per byte. It is invisible at lab rates. For bulk traffic a full-frame
capture cost about 20 % of throughput on the CI runners and about 85 % writing to btrfs locally
(see "Cost").

## Setup

| | |
| --- | --- |
| Host | orca: Linux x86_64 (Arch), 8 cores, KVM; captures on btrfs under `~/.cache` |
| QEMU | 11.1.2 (Arch package) |
| Bun | 1.4.4 |
| Guest | CHR 7.25.2 x86, 256 MiB, 1 vCPU, KVM unless stated |
| Harness | `probe.ts` in this directory (phases `transports`, `lacp`, `toggle`, `cost`), `pcap.ts` (its own reader, so the Windows runner needs no tshark) |
| CI | `lab.yml` job `filter-dump` on ubuntu-latest (Ubuntu's QEMU 10.2.1), macos-latest and windows-latest (QEMU 11.1.0) — see "CI" |
| Date | 2026-11-30 |

A filter is QEMU's own object: `-object filter-dump,id=<id>,netdev=net<N>,file=<path>[,maxlen=<bytes>][,queue=all|rx|tx][,status=on|off]`.
quickchr's `etherN` is `net<N-1>`. The probe passes it at boot through `qemuArgs`, and at run time
through the monitor (`object_add …`, `object_del <id>`, `qom-set /objects/<id> status on|off`).

## Results

### Every transport: boot-time and run-time capture (`transports`)

Two CHRs on one named link, `10.99.0.1` ↔ `10.99.0.2` on `ether2`. A boot-time filter on each
end. Then a 20-ping block at 100 ms, a run-time filter on A around a 10-ping block, and 10 more
pings after `object_del`.

| Transport | Pings | Boot capture, 20-ping window (A / B) | Run-time capture | Notes |
| --- | --- | --- | --- | --- |
| `dgram` | 40/40 | A: 22 req out, 22 rep in; B: 22 req in, 22 rep out | exactly the 10 req + 10 rep of its window | `info network` lists the filter |
| `listen-connect` | 40/40 | same | same | same |
| `mcast` | **0** (no first ping in 60 s) | each end sees only its own frames: A 45 ARP out, nothing in | — | ufw is active on this host; quickchr already documents `mcast` as broken where UDP is filtered |
| `user` | — | 254 frames: TCP (REST) both ways, ARP, slirp's DHCP/ICMP | 55 TCP frames, all inside its window | the management NIC (`net0`) |

The 20-ping block shows 22 of each: the window includes the two `until` readiness pings that
landed within 50 ms of it on the host clock. `stream` (socket_vmnet) and `tap` are not covered
(see "Not covered").

The `mcast` row is a finding in itself: a filter makes quickchr's one silent transport failure
visible. Each end captured only its own frames. **A capture shows what the NIC handed to the
backend, not what reached the far end.**

### LACP and link-local frames, `link()`, power cut (`lacp`)

Two CHRs joined by two `dgram` links (`ether2`, `ether3`, 10G full duplex), an 802.3ad bond
over both (`lacp-rate=1sec`), and a boot-time filter on all four ends.

| Window | A `ether2` | A `ether3` | B `ether2` | B `ether3` |
| --- | --- | --- | --- | --- |
| idle 12 s | LACP 13 out / 12 in; LLDP, CDP, MNDP in | LACP 13 / 12 | LACP 12 / 13; LLDP, CDP, MNDP out | LACP 12 / 13 |
| A `link("ether2","down")`, 8 s | **nothing, either way** | LACP 8 / 8 | **LACP 6 out, 0 in** | LACP 8 / 8 |
| back up, 8 s | LACP 8 / 7 | 7 / 7 | 7 / 8 | 7 / 7 |
| A powered off (`stop()`), 6 s | — | — | LACP 7 out, 0 in | LACP 5 out, 0 in |

- **A NIC that is down captures nothing.** QEMU drops a frame at a down NIC before its
  filters see it, in both directions. So a silent member is seen from the far end: B's frames
  keep going out into a cable nobody reads. B's own LACP went out every 0.99–1.32 s straight
  through A's down window, while A's frames stopped at 13.2 s and resumed at 22.1 s.
- **A power cut leaves a whole file.** A's captures ended on a complete record (0 trailing
  bytes) after `stop()`. QEMU writes each record with one `writev()` and no buffering, so a
  file is readable while QEMU runs.
- `tcpdump -r` decodes the frames as LACPv1, actor key 15 on the 10G full-duplex port.

### Direction (`queue=`)

Run-time filters on A's `net1` around a 5-ping block:

| Filter | Captured |
| --- | --- |
| `queue=rx` | 5 echo requests, all *from* A |
| `queue=tx` | 5 echo replies, all *to* A |
| `queue=all` (default) | both |

QEMU's docs say `rx` "receive[s] packets sent to the netdev". From the netdev's side that is the
guest's own transmit.

### Switching a boot-time filter (`toggle`)

A filter created at boot, set `status off` once the guest was up, then on and off around two
5-ping blocks: 0 requests captured while off, 5 while on, 0 after switching off again
(`qom-set /objects/boot0 status on|off`). A run can therefore keep one file per NIC and capture
only around a fault, with the boot-time timestamp base (next section).

### Timestamps

From QEMU's `net/dump.c` (master, 2026-11-30): each record's time is
`QEMU_CLOCK_VIRTUAL` (µs since the VM started, frozen while it is paused) plus `start_ts`, and
`start_ts = mktime(qemu_get_timedate())` taken when the filter is created. `qemu_get_timedate()`
returns the guest RTC's date, which is UTC by default, and `mktime()` reads it as local time.
`start_ts` is whole seconds.

Measured offset (pcap time − host time), with the host's UTC offset already removed (PST: the
raw offset was +8 h):

| Filter | Offset | |
| --- | --- | --- |
| boot-time, A / B (`dgram`) | −179 ms / +22 ms | one run; another −446 / −796 ms |
| boot-time, QEMU spawned with `TZ=UTC` | −543 ms | no UTC offset to remove: `TZ=UTC` fixes it |
| run-time, added at VM age 49.1 s / 51.6 s | +48.6 s / +51.3 s | ≈ the VM's age when it was added |

- **Within one file, timing is exact.** The 20 requests sent 100 ms apart are recorded 91–101 ms
  apart.
- **Against the host clock**, a boot-time filter is off by the UTC offset plus up to about 1 s
  (whole-second `start_ts`, and when QEMU starts). Spawning QEMU with `TZ=UTC` removes the UTC
  part. The rest is a fixed offset per QEMU process, not drift.
- **A run-time filter is also off by the VM's age at `object_add`**, because the virtual clock
  counts from VM start but `start_ts` is taken at `object_add`. A boot-time filter switched with
  `status` avoids this.
- **Two machines' files can disagree by up to about 1 s.** Aligning both ends of a link needs a
  frame seen in both (A's out = B's in, µs apart), not the timestamps alone.
- While a VM is paused its virtual clock stops, so the times of a paused span collapse (from
  the source; not exercised).

### Cost (`cost`)

One CHR downloads through user-mode NAT (`/tool/fetch … output=none`) from a host server, which
times the transfer from its first chunk to its last. RouterOS's own fetch time is whole seconds,
so it isn't used. Arms alternate in the same VM. The sweep in #343 was running on the same host
during the KVM runs, so treat these as rough.

| Arm (Mbit/s) | KVM, btrfs, 256 MB ×3 | KVM, tmpfs, 128 MB ×2 | TCG, btrfs, 32 MB ×2 |
| --- | --- | --- | --- |
| no filter | 613 / 721 / 747 | 1423 / 668 | 503 / 487 |
| filter → `/dev/null` | 327 / 341 / 282 | 378 / 328 | 453 / 439 |
| `maxlen=128` → file | 108 / 107 / 104 | 264 / 305 | 385 / 397 |
| full frames → file | 82 / 80 / 87 | 189 / 204 | 355 / 304 |

- The filter path alone roughly halves bulk throughput under KVM. Writing a file costs a further
  2–4×, mostly per frame: `maxlen=128` writes 10× fewer bytes and is only about 30 % faster. Each
  frame is one synchronous `writev()` on QEMU's main loop.
- The filesystem matters most. Locally btrfs was about 2× slower than tmpfs, and on the CI
  runners (see "CI") a full-frame capture cost only about 20 %.
- Under TCG the guest is the bottleneck, and the filter costs 20–40 %.
- None of this shows at lab rates. A free CHR's upload is capped at 1 Mbit/s, and the MLAG lab
  sends 10 pings a second plus LACP. A 4-minute MLAG run would make a few hundred KB of pcap per
  NIC.
- `maxlen` default is 65536. 128 bytes keeps every header up to L4 and all of LACP (124 bytes),
  but full frames are cheap at lab rates, so no default snap length is needed.

## Compared with `examples/cmr --sniff` (TZSP from the guest)

| | `filter-dump` | RouterOS sniffer → TZSP |
| --- | --- | --- |
| Where | QEMU, between the NIC and its backend | inside RouterOS, on an interface it names |
| Sees | the wire of one NIC: link-local frames, LACP, frames to a down port's far end | what RouterOS sees: bridge, VLAN and bond interfaces, its own filters |
| Needs | nothing in the guest; works while the guest is broken, booting or powered off at the far end | a working guest, configuration, and a host listener |
| Misses | anything internal to RouterOS (which bond member a frame took inside the bridge) | frames RouterOS never hands to the sniffer; a down NIC |
| Cost | QEMU's main loop | guest CPU, and the stream leaves on a NIC (with a free license, presumably under its 1 Mbit/s upload cap — not measured) |

They're complementary. For a fault lab, `filter-dump` is the one that still works when the thing
under test stops working.

## Recommendation (for the implementation issue)

- **Per-NIC option at start:** `capture: true | { file?, maxlen?, direction?: "both" | "out" | "in" }`,
  plus a CLI suffix (`socket::x,capture=…`) parsed alongside #335's options. quickchr emits
  `-object filter-dump` for it, with `out`/`in` mapped to QEMU's `rx`/`tx`.
- **Run-time switching through the boot-time filter:** `chr.capture("ether2", "on" | "off")`
  via `qom-set … status`, not `object_add`, so the timestamps keep one base. A NIC with
  no boot-time filter would need `object_add`, and its offset then has to be stated.
- **Spawn QEMU with `TZ=UTC`** (or correct the offset when reading) so pcap times are host UTC
  to within about 1 s. Check that nothing else in quickchr's QEMU use depends on the host TZ
  first: the guest RTC defaults to UTC and doesn't.
- **Files:** under the machine dir, one per NIC per QEMU run. QEMU opens with `O_TRUNC`, so
  quickchr must name a file per start (for example `captures/ether2-<start>.pcap`), or the
  next boot erases the last one. Remove them with the machine unless the caller gave a path.
- **Aligning both ends** belongs in whatever reads the files: match a frame both captured.
  Analysis code goes in `tikoci/tzsp-sniff`, the intended home for tikoci's pcap and sniffing
  code, not in quickchr.
- **`examples/mlag`:** capture both ends of every cable from boot, switched on around each
  fault, and keep the files on `--keep`. That turns "these runs show the gap, not its cause"
  into evidence.

## CI

lab.yml run [46483604730](https://github.com/tikoci/quickchr/actions/runs/46483604730), probe at
`e069852` (before the `toggle` phase was added). Every leg removed its machines and links.

| | ubuntu-latest | windows-latest | macos-latest |
| --- | --- | --- | --- |
| QEMU, accel | 10.2.1 (Ubuntu), KVM | 11.1.0 (choco), TCG | 11.1.3 (Homebrew), TCG, arm64 CHR |
| `dgram` | 40/40 pings; boot, run-time and `queue=` captures as on the local host | — (no AF_UNIX `SOCK_DGRAM`) | 40/40 pings; captures as on Linux |
| `listen-connect` | same | same; `object_add` with a Windows path works | same |
| `mcast` | works, but **each guest hears its own frames**: A's capture holds each request twice, and its inbound queue holds its own requests | **QEMU does not start**: `can't bind ip=230.0.0.1 to socket` (#344) | no first ping in 60 s (known: #167); each end captured only its own frames (A 45 ARP out, nothing in), as on the local host behind its firewall |
| `user` | 224 frames at boot, 58 in the run-time window | 227 / 58 | 235 / 50 |
| LACP bond, idle | ~1 LACPDU/s each way on all four ends | same (over `listen-connect`) | ~1 LACPDU/s each way |
| one-ended `link()` down | that end empty; far end 7 out, 0 in | same | that end empty; far end 5 out, 0 in |
| power cut | files end on a whole record; far ends 6 out each | same; far ends 5 and 6 out | files end on a whole record; far ends 5 out each |
| boot-filter offset (runner TZ is UTC) | −123 / +254 ms; −214 / +89 ms | +316 / +142 ms | +13 / +89 ms; +74 / +416 ms |
| run-time filter offset vs VM age | 62.4 s / 67.4 s; 63.3 s / 64.0 s | 60.8 s / 74.3 s | 73.5 s / 79.8 s; 73.5 s / 75.4 s |
| cost, 16 MB ×2 (Mbit/s): none / `/dev/null` / `maxlen=128` / full | 694, 669 / 578, 617 / 602, 560 / 580, 527 | 492, 509 / 517, 511 / 445, 443 / 392, 406 | 719, 379 / 462, 329 / 567, 463 / 534, 441 (TCG noise exceeds the filter's cost) |

- The runners' timezone is UTC, so their boot-time filters are within the ±1 s that
  whole-second `start_ts` allows, with no offset to remove. The run-time offset tracks the VM's
  age as it did locally (TCG guests take longer to boot, hence the larger gap).
- `mcast`'s self-echo comes from QEMU itself: `net/socket.c` sets `IP_MULTICAST_LOOP=1`
  ("Force mcast msgs to loopback (eg. several QEMUs in same host)"), so the sender is one of
  the receivers. Local runs couldn't show it because this host's firewall blocks the group.
  Its clock offsets in `results.json` are wrong for the same reason (the duplicates throw off
  the calibration's request count) and are left out above.

## Not covered

- `stream` (socket_vmnet, macOS) and `tap` NICs: they need a daemon or a pre-created TAP. The
  filter attaches to any netdev in QEMU's generic net layer, so they're expected to behave like
  the others. Not measured.
- `vhost-net`: quickchr doesn't use it, and with vhost the data path bypasses QEMU's filters.
- Versions: `filter-dump` and `queue=` first appear in QEMU v2.5.0, and the filter `status`
  property in v2.6.0 (read from QEMU's tagged `net/dump.c` and `net/filter.c`; no binary that old
  was run). The oldest QEMU actually run is ubuntu-latest's 10.2.1.
- Paused-VM timestamps and a filter surviving `stop()`/`start()` (it can't: `qemuArgs` re-create
  it, and `O_TRUNC` empties the file).

## Reproduce

```sh
# every phase, Linux/macOS (Windows: --transports listen-connect,mcast,user)
bun run test/lab/filter-dump/probe.ts --phase all --version 7.25.2
# one phase
bun run test/lab/filter-dump/probe.ts --phase lacp
TZ=UTC bun run test/lab/filter-dump/probe.ts --phase toggle
QUICKCHR_ACCEL=tcg bun run test/lab/filter-dump/probe.ts --phase cost --cost-mb 32 --cost-reps 2
```

Captures and `results.json` go to `~/.cache/quickchr-lab/filter-dump/<stamp>/` (not `/tmp`). The
probe removes its machines and links in `finally` and prints `teardown: clean`.
