# Link impairment with QEMU netfilters (#339)

Question: can QEMU's own network filters, alone or combined, delay, jitter, drop or
rate-limit frames on a quickchr NIC, with no root, on Linux, macOS and Windows?

Scope: candidate 1 of #339 only. A quickchr-owned relay (candidate 2) is out of scope for
quickchr, and host `tc netem` (candidate 3) is deferred.

## Verdict

The surveyed QEMU netfilters, netdevs and virtio-net properties provide **no configurable
per-frame random loss, fixed per-frame delay or jitter**. The filters have no random-loss
control, and the native timers batch traffic rather than delay each frame independently.
Three things do work without root, in core QEMU code:

1. **A one-direction blackhole: `filter-redirector` with only an `outdev` on a `null`
   chardev.** It drops every frame in one direction (`queue=rx`, the guest's sends, or
   `queue=tx`, frames to the guest). Carrier stays up on both ends, QEMU logs nothing, and
   `qom-set … status` and `… queue` switch it at run time. This is the useful native piece:
   a silent one-way cable failure, which `set_link` can't make (`set_link` drops carrier).
   On an 802.3ad member it took the port out of the bond like 100 % loss.
2. **`filter-buffer`**: a free-running timer that releases everything it holds at each tick.
   It adds a delay of (0, interval], decided by the frame's phase against the timer rather
   than at random, and request/response traffic locks onto the timer. It isn't a cable
   delay, and isn't worth an API.
3. **virtio-net `tx=timer` / `x-txtimer` / `x-txburst`**: a boot-time, egress-only batcher
   that gives a fixed delay to sparse traffic and a frame-rate cap. It is unstable (`x-`),
   can't be changed on a running VM, and reaches ether1 too when set with `-global`. Lab
   use only.

**Per-frame loss, delay, jitter and rate need a process outside QEMU.** The hook is a
`filter-redirector` loop: `outdev` hands each frame to a socket, and `indev` takes frames
back. The lab's `relay.ts` on that loop hit every target (below). But that
process is the impairment engine, so this is candidate 2 relocated, and it adds two hazards
of QEMU's own. If the process stops reading, it freezes QEMU's main loop (the monitor
stops answering), on every host tested. If it exits, every frame is dropped and logged.
A restarted process reconnects only on QEMU ≥ 11.0.

**Recommendation:**

- **Do** expose the blackhole as a quickchr API. It is native, needs no root, works on every
  host, is switchable at run time, and fails visibly (a missing filter is an HMP error).
- **Don't** expose `filter-buffer` or `tx=timer` as delay or rate.
- If per-frame impairment is wanted later, quickchr's part is only a generic "redirect this
  NIC direction to a chardev" seam. The engine lives elsewhere, as the maintainer decided for
  candidate 2.

The API shape is under [Recommendation](#recommendation).

## Matrix

| mechanism | delay | jitter | loss | rate | run-time change | needs | platforms |
|---|---|---|---|---|---|---|---|
| `filter-buffer interval=` | (0, interval], by phase; 1–2 × interval RTT with `queue=all` | no (phase, not random) | no (incidental only) | no | `interval`, `queue`, `status`, add/del (`interval` immediate from 11.0) | nothing | Linux, macOS, Windows (measured) |
| `filter-redirector` → `null` chardev | — | — | **100 % one direction** | — | `status`, `queue`, add/del | nothing | Linux, macOS, Windows (measured) |
| `filter-redirector` loop + external process | **any, per frame** | **any** | **any, per frame** | **any** | the process's own; filter add/del | a process that never stalls (reconnect needs QEMU ≥ 11.0) | Linux, macOS (unix), Windows (TCP) (measured) |
| `filter-mirror` | — | — | — | — | — | — | copy only |
| `filter-rewriter`, `filter-replay`, `colo-compare` | — | — | — | — | — | COLO / `-icount` | not usable |
| `filter-dump` | — | — | — | — | — | — | capture only (#338) |
| virtio-net `tx=timer`, `x-txtimer`, `x-txburst` | fixed for sparse egress, batched under load | no | no | frames per tick, egress | **no** (refused after realize) | boot-time `-global` | Linux, macOS, Windows (measured) |
| netdev options (`user`, `socket`, `dgram`, `stream`, `tap`) | none | none | none | none | — | — | — |

The filters are core QEMU code with no host-specific path. "Measured" means local KVM plus
the three CI legs: ubuntu QEMU 10.2.1, macOS 11.1.3 and Windows 11.1.0.

## What QEMU's source says

Read at QEMU master `fae886567b` (2026-11-30) and the installed 11.1.2 (`v11.1.2`,
`ceaea6cb3e`). Between the two, `net/filter*.c`, `net/dump.c` and `net/colo-compare.c`
differ only in QOM property registration (type-info arguments), not behaviour.

### The filter chain (`net/filter.c`)

- Every netfilter has `netdev`, `queue` (`all`/`rx`/`tx`), `status` (`on`/`off`),
  `position` (`head`/`tail`/`id=<filter>`) and `insert` (`before`/`behind`).
- `queue` is named from the netdev's side, as `filter-dump` found (#338): `rx` holds the
  guest's outgoing frames, and `tx` holds frames delivered to the guest.
- `qemu_netfilter_receive()` reads `nf->on` and `nf->direction` for every frame, so
  `qom-set … status` and `qom-set … queue` act at once. The lab confirmed both.
- `position` and `insert` are used only in `netfilter_complete()`.
- A filter returns 0 to pass a frame on, or the frame's size to consume it. A consumed frame
  is later handed on with `qemu_netfilter_pass_to_next()`, from that filter's position. TX
  walks the chain forward and RX backward.
- `netfilter_complete()` refuses a vhost netdev ("Vhost is not supported") and a
  multiqueue one.

### `filter-buffer` (`net/filter-buffer.c`)

- One knob, `interval` (µs, `uint32`, must be > 0). Every frame is appended to a private
  queue and the sender is told it was sent.
- A `QEMU_CLOCK_VIRTUAL` timer fires every `interval` and flushes the whole queue. The
  timer is free-running, not anchored to the frame, so a frame waits until the next tick.
  The clock is virtual, so it stops while the VM is paused.
- Loss is only incidental. The queue is a `NetQueue` with QEMU's fixed 10 000-frame limit
  (`net/queue.c`), and a flush the next hop can't take is purged (the source's own TODO).
- At run time, `interval` is re-armed immediately from QEMU 11.0 (commit `60a8b9b75a`). In
  earlier versions the old period runs out first.
- `status off` deletes the timer and flushes. `object_del` flushes.

### `filter-mirror` and `filter-redirector` (`net/filter-mirror.c`)

- **mirror**: `outdev` (chardev) and `vnet_hdr_support`. It writes a copy of each frame
  (4-byte big-endian length, then the frame) and returns 0, so the original goes on
  unchanged and it can't impair anything.
- **redirector**: `indev`, `outdev` and `vnet_hdr_support`.
  - With `outdev`, each frame is written to the chardev and **consumed**: the frame's size
    is returned, or the negative write error.
  - With `indev`, frames read from the chardev are sent on from this filter's position, via
    `redirector_to_filter()`. With `queue=all` each injected frame is sent in **both**
    directions, so a loop needs one redirector per direction (`queue=rx` or `queue=tx`).
  - `indev` and `outdev` must name different chardevs. From QEMU 11.0 (`5193528b9f`),
    `status` also detaches the `indev` read handler.
- **The write is synchronous.** `filter_send()` runs the write in a coroutine and spins
  `aio_poll()` on the main context until it completes. `qemu_chr_fe_write_all()` retries
  `EAGAIN` every 100 µs, so a peer that stops reading holds QEMU's main loop.
- `qemu_chr_fe_backend_connected()` only says the chardev exists. A socket chardev that has
  lost its peer fails the write (`EIO`), and the redirector returns -1. QEMU then logs
  `filter redirector send failed(Operation not permitted)`: `strerror(1)`, because
  `_filter_send()` returns the raw -1, not `-errno`. The frame is gone.
- A `null` chardev's write returns the length (`null_chr_write()` in `chardev/char.c`), so
  an `outdev`-only redirector into one consumes frames silently. That is the blackhole.

### The other filters and objects

- **`filter-rewriter`** (`net/filter-rewriter.c`, knob `vnet_hdr_support`): COLO's TCP
  sequence-number fix-up. It always returns 0 and can't drop or delay anything.
- **`filter-replay`** (`net/filter-replay.c`, no knobs): under `-icount` record it consumes
  the frame into the replay log; under replay it drops all live frames; otherwise it passes
  everything. Only usable with record/replay.
- **`colo-compare`** (`net/colo-compare.c`) is not a netfilter. It compares a primary and a
  secondary stream from chardevs and releases a primary packet when the secondary matches.
  An unmatched packet older than `compare_timeout` (default 3000 ms, scanned every
  `expired_scan_cycle`, default 1000 ms) only *notifies* a COLO checkpoint. It is never
  released by time, so outside COLO it never comes out. It is not a delay line.
- **`filter-dump`** (`net/dump.c`): capture only. See #338.

### Netdev and NIC options

- No netdev in `qapi/net.json` has a rate, delay or loss option. The closest is `tap`'s
  `sndbuf`.
- virtio-net (`hw/net/virtio-net.c`) has these TX scheduling properties: `tx=timer|bh`
  (default `bh`), `x-txtimer` (ns, default 150 000) and `x-txburst` (default 256).
  - With `tx=timer`, a guest kick arms the timer and turns kicks off. When it fires, up to
    `x-txburst` frames are flushed; if that is a full burst, it re-arms.
  - So a lone frame waits exactly `x-txtimer`, frames that arrive during the wait leave
    with it, and a saturated NIC is capped at `x-txburst` frames per `x-txtimer`.
  - These are device properties, so they are fixed once the device is realized.
- `rss`, `hash` and `ebpf-rss-fds` are receive-queue steering for multiqueue TAP (eBPF RSS
  is Linux-only). They are not a frame-level hook, and filters refuse multiqueue anyway.
  `speed`/`duplex` only report (#335).

### Upstream

- QEMU master has no netem-like filter. `git log` over `net/`, `hw/net/` and
  `qapi/net.json` has no commit matching netem, packet loss, drop rate or rate limit.
- The filter changes since 2024 are in 11.0 (`filter-buffer` interval takes effect
  immediately; `filter-redirector` status switching) and 11.1 (property setters free old
  values).
- A search of the list found no posted netem-like filter patch. A 2026 qemu-devel series
  that has filters cache packets across migration switchover ([thread][mig]) is not an
  impairment feature.

[mig]: https://ratatoskr.run/qemu-devel/2026/01/14421602/t

### `filter-redirector` loop vs candidate 2

The loop *is* a userspace relay. What changes is where it sits:

| | redirector loop | candidate 2 (relay between the netdevs) |
|---|---|---|
| attached to | one NIC's filter chain, one direction per redirector | the link: both endpoints of a named socket |
| link transport | unchanged (`dgram` / `listen-connect` keep their semantics and failure visibility) | replaced by relay ↔ QEMU sockets |
| added and removed | at run time with `chardev-add` + `object_add`, no reboot | at link creation |
| impairs | one machine's view, so a one-ended fault is natural | both directions centrally |
| failure modes | a stalled relay **freezes that QEMU's main loop**; an exited one drops every frame and logs per frame | a dead relay is a dead link; QEMU stays responsive |
| framing | 4-byte BE length + frame (the `stream` framing) | whatever the netdev speaks (`dgram` is one frame per datagram) |

The redirector seam is attractive because it touches neither the link nor its slots, and it
can be added to a running machine. The main-loop freeze is the price.

## Measured

Local runs on `orca`: Linux x86_64, KVM, QEMU 11.1.2, Bun 1.4.5, CHR 7.25.2, a `dgram`
named link with 10G full-duplex NICs, unix-socket chardevs. Machine A pings B over ether2,
and every filter sits on A.

- **Run 1**: all phases except `blackhole`, which was added afterward
  (`~/.cache/quickchr-lab/link-impairment/run-linux-kvm-1/`).
- **Run 2**: `blackhole` and `lacp` (`run-linux-kvm-2/`).
- **Dev runs**: earlier runs of single phases. Where a number here differs from a dev run, both
  are given.

RTTs are RouterOS `/ping` times in ms.

### filter-buffer (run 1)

One filter, created once, then changed with `qom-set` between rows (`queue` first, then
`interval`). Ping intervals: 97 ms, and 293 ms for the 100 ms rows.

| config | replies | min | p50 | p90 | max |
|---|---|---|---|---|---|
| none | 60/60 | 0.34 | 0.60 | 0.71 | 0.81 |
| `queue=rx` 5 ms | 60/60 | 0.42 | 2.59 | 3.73 | 5.45 |
| `queue=rx` 20 ms | 60/60 | 9.01 | 10.41 | 20.62 | 20.90 |
| `queue=rx` 100 ms | 60/60 | 99.01 | 99.87 | 100.14 | 100.31 |
| `queue=tx` 5 ms | 60/60 | 0.47 | 3.33 | 5.00 | 5.49 |
| `queue=tx` 20 ms | 60/60 | 9.58 | 19.60 | 20.52 | 20.75 |
| `queue=tx` 100 ms | 60/60 | 9.31 | 99.53 | 100.19 | 100.48 |
| `queue=all` 5 ms | 60/60 | 5.48 | 8.08 | 8.62 | 10.22 |
| `queue=all` 20 ms | 60/60 | 29.64 | 30.44 | 40.34 | 40.76 |
| `queue=all` 100 ms | 60/60 | 109.62 | 199.84 | 200.18 | 200.58 |
| `status off` | 60/60 | 0.39 | 0.59 | 0.65 | 0.70 |
| `status on` again (`all`, 100 ms) | 20/20 | 198.79 | 199.77 | 199.85 | 199.90 |
| `object_del` | 20/20 | 0.45 | 0.57 | 0.68 | 0.73 |

- **The spread is phase, not jitter.** At 100 ms the RTT sits at one interval: RouterOS
  schedules its next request from the last reply, which the tick released, so every request
  meets the timer at the same phase. At 5–20 ms the phase drifts and the RTT spreads over
  (0, interval].
- **A dev run with a 37 ms ping interval** gave `queue=rx` 20 ms → 9.7–11.3 ms: different
  traffic, different delay.
- **`queue=all`** holds the request, and then holds the reply until the next tick. That gives
  between one and two intervals; at 100 ms it locked to two.
- **All three run-time changes took effect at once.** `qom-set` of `queue` (rows differ by
  queue), of `interval`, and of `status`.

### virtio-net tx=timer (run 1)

Boot-time `-global virtio-net-pci.tx=timer` plus the listed properties, on A only. Ping
interval 197 ms. The UDP bandwidth test is A→B for 8 s. It is capped by CHR's free license
at 1 Mbit/s and varied between runs (609 vs 923 kbit/s for the same baseline), so treat it
as a scale.

| A's virtio-net | replies | min | p50 | p90 | max | UDP A→B |
|---|---|---|---|---|---|---|
| default (`tx=bh`) | 60/60 | 0.21 | 0.61 | 0.70 | 0.74 | 609 kbit/s |
| `x-txtimer=20000000` (20 ms) | 60/60 | 20.55 | 20.80 | 20.92 | 20.99 | 502 kbit/s |
| `x-txtimer=40000000`, `x-txburst=1` | 60/60 | 40.25 | 40.78 | 40.98 | 41.07 | 283 kbit/s |

- **Sparse traffic gets exactly `x-txtimer`.**
- **`x-txburst=1` caps A at one frame per 40 ms**: 25 frames/s, which is ≈ 290 kbit/s at
  1470-byte frames.
- **`qom-set … x-txtimer` on the running VM is refused**: `Attempt to set property
  'x-txtimer' on anonymous device (type 'virtio-net-device') after it was realized`.

### filter-redirector loop through `relay.ts` (run 1)

One relay on A's ether2 egress (`queue=rx`), with its parameters changed over stdin between
rows. "Both" rows add a second relay on `queue=tx`. Loss rows use 400 pings at 23 ms.

| relay setting | replies | min | p50 | p90 | max | loss |
|---|---|---|---|---|---|---|
| none (no filter) | 60/60 | 0.30 | 0.52 | 0.67 | 0.73 | 0 % |
| passthrough | 60/60 | 1.40 | 1.96 | 2.11 | 2.37 | 0 % |
| delay 50 ms | 60/60 | 50.38 | 51.19 | 51.42 | 51.62 | 0 % |
| delay 50 ± 10 ms (order kept) | 60/60 | 43.18 | 53.21 | 58.32 | 61.32 | 0 % |
| delay 50 ± 10 ms (reorder allowed) | 60/60 | 40.95 | 52.19 | 60.20 | 61.38 | 0 % |
| delay 200 ms | 30/30 | 200.59 | 201.25 | 201.50 | 201.75 | 0 % |
| loss 10 % egress | 355/400 | | 1.97 | | | 11.25 % |
| loss 30 % egress | 305/400 | | 1.95 | | | 23.75 % |
| loss 10 % each way | 327/400 | | 3.27 | | | 18.25 % (expect 19 %) |
| delay 25 ms each way | 60/60 | 50.55 | 51.65 | 52.04 | 52.53 | 0 % |
| relay detached (`object_del`) | 60/60 | 0.47 | 0.60 | 0.71 | 0.80 | 0 % |

- **The loop adds about 1.4 ms** per traversal: a unix-socket round trip and a Bun timer.
- **Ping loss equals the relay's own drop count exactly** (45 of 406 frames, and 95 of 400),
  so these samples showed no additional loss in the loop. The 23.75 % result is about 2.7 standard deviations below 30 % at
  n=400. It is consistent with a finite random sample, but does not validate the loss
  distribution; a dev run gave 33.25 %.
- **Rate**: at 256 kbit/s with a 100-frame queue, the UDP test measured **247 kbit/s**. The
  relay tail-dropped 56 of 1 924 frames.
- **CPU** (`/proc`, a 10 s UDP test):
  - QEMU used 1.35 s with the relay passing everything and 1.28 s with it detached.
  - The relay used 0.05 s for 605 frames: 82 µs per frame, Bun included.
  - The test's own throughput differed (495 vs 926 kbit/s); bandwidth-test's UDP rate
    control reacts to the extra latency, and this lab didn't separate that out.

### When the relay misbehaves (run 1; TCP from a dev run)

| event | result |
|---|---|
| relay stops reading (unix chardev), 100 pps of 1400-byte pings | after 8 s the monitor **never answered** (`info status` timed out at 5 s: no prompt), and the guest's pings failed with `105 (No buffer space available)`; it recovered when the relay read again |
| same, TCP chardev on loopback | monitor still answered after 8 s: a bigger socket buffer only delays the block |
| relay exits, chardev without `reconnect-ms` | 0/10 replies; 12 `filter redirector send failed(Operation not permitted)` lines in `qemu.log`; chardev `disconnected` |
| `object_del` + `chardev-remove` afterward | link back (4/10 right after removal in run 1, 10/10 in both dev runs; not investigated) |
| relay exits, chardevs with `reconnect-ms=500` | 0/10 while down; restarted on the same paths, the 30 ms delay was back (31.3 ms) within 2 s, with no HMP call |

### Blackhole: `filter-redirector` → `null` chardev (run 2)

`chardev-add null,id=sink`, then
`object_add filter-redirector,id=bh,netdev=net1,queue=rx,outdev=sink` on A, then:

| step | A pings B | B pings A | `running` on A, B | new `qemu.log` lines |
|---|---|---|---|---|
| filter on, `queue=rx` | 0/20 | | yes, yes | 0 |
| `qom-set … status off` | 20/20 (p50 0.56 ms) | | | 0 |
| `qom-set … status on` | 0/20 | | | 0 |
| `qom-set … queue tx` (B's requests never reach A) | | 0/20 | | 0 |
| `object_del` + `chardev-remove` | 20/20 (p50 0.65 ms) | | | 0 |

- Carrier stayed up on both ends throughout. `set_link off` can't do that: it takes the
  carrier down on the end it is applied to (#334).
- Every switch took effect between two pings, with no reboot and no external process.

### LACP with one member impaired one way (runs 1 and 2)

- **Setup:** an 802.3ad bond on A and B (`lacp-rate=1sec`, ether2 + ether3, 10G full).
  Every impairment is on A's ether3 egress (A→B).
- **Sampling:** both ends' `active-ports` every 2 s for 40 s.
- **Capture:** a `filter-dump` on B's ether3 (`queue=tx`) counts the LACPDUs B was handed,
  and the gaps between them.
- RouterOS logs nothing when a member leaves or rejoins.

| impairment (run 1) | ether3 active on both ends | LACPDUs at B (40 s) | longest gap | gaps > 3 s |
|---|---|---|---|---|
| relay, 0 % loss | 100 % | 37 | 1.32 s | 0 |
| relay, 30 % loss | 100 % | 28 | 3.63 s | 1 |
| relay, 50 % loss | 100 % | 20 | 5.61 s | 4 |
| relay, 70 % loss | 100 % | 12 | 5.61 s | 4 |
| relay, 100 % loss | 15 % | 0 | — | — |
| `filter-buffer` 2 s | 100 % | 36 | 2 s | — |
| `filter-buffer` 4 s | 100 % | 47 | 4 s | — |
| `filter-buffer` 8 s | 85 % | 50 | 8 s | — |

| impairment (run 2) | ether3 active on both ends | LACPDUs at B (40 s) | longest gap |
|---|---|---|---|
| relay, 0 / 30 / 50 / 70 % loss | 100 / 100 / 100 / 90 % | 37 / 25 / 20 / 12 | 1.32 / 3.3 / 3.63 / 6.6 s |
| relay, 100 % loss | 0 % | 0 | — |
| **blackhole** (`null` redirector) | **0 %** | **0** | — |
| blackhole `status off` (20 s) | 90 % (both back by the 2 s sample) | | |
| `filter-buffer` 2 / 4 / 8 s | 100 / 100 / 85 % | 37 / 47 / 51 | 2 / 4 / 8 s |

- **Under a one-way cut, A wavers.** B keeps ether3 out the whole time. A's side comes back
  for a few samples now and then; the blackhole run went `0:-- 2:A- … 8:A- 10:-- … 34:-- 36:A-`.
  RouterOS shows A's member as active while B shows it out.
- **At 100 % one-way loss** B dropped ether3 between 4 and 6 s. A followed between 10 and
  12 s, because B's LACPDUs then told it the partner was out of sync. Every 2 s sample:
  `0:AB 2:AB 4:AB 6:A- 8:A- 10:A- 12:-- … 36:-- 38:A-`. Clearing the loss brought both back
  within 2 s.
- **Gaps of up to 5.6 s between LACPDUs never took the member out.** An 8 s gap did, for one
  sample at a time (`6:A-`, `24:A-`, `32:A-`). In run 2, a 6.6 s gap at 70 % loss took B's
  side out for the last two samples. A dev run agreed: 4.95 s held, and 7.6 s dropped one
  sample.
- So RouterOS 7.25.2 removes a member only after about 6 s without an LACPDU, not after the
  3 s short timeout. That fits 802.1AX's two steps: 3 s to EXPIRED, then 3 s more to
  DEFAULTED. It's an inference from timing; RouterOS doesn't log it.
- For a lab, that means sustained partial loss (even 70 %) does **not** reproduce a timed-out
  member on RouterOS. A one-way 100 % cut (the blackhole) does.

### CI legs

Two dispatches of `lab.yml`'s `link-impairment` job, each with 40 samples per delay row and
300 per loss row:

- [46706004204](https://github.com/tikoci/quickchr/actions/runs/46706004204): all phases;
- [46711114783](https://github.com/tikoci/quickchr/actions/runs/46711114783): `txtimer`,
  `blackhole` and `failure` again, after fixing the probe.

Every CHR ran under TCG: GitHub's ubuntu runner had no KVM for quickchr, and macOS ran an
arm64 CHR.

| | ubuntu-latest | macos-latest | windows-latest |
|---|---|---|---|
| QEMU, accel | 10.2.1 (Ubuntu), TCG | 11.1.3 (brew), arm64 TCG | 11.1.0 (choco), TCG |
| link, relay chardev | `dgram`, unix | `dgram`, unix | `listen-connect`, TCP |
| baseline RTT p50 | 1.3 ms | 2.7–3.2 ms | 1.7–1.8 ms |
| `filter-buffer` rx 100 ms p50 / `all` 100 ms p50 | 96.4 / 196.4 ms | 74.2 / 176.5 ms (wide spread) | 77.2 / 188.8 ms |
| `tx=timer` 20 ms / 40 ms + burst 1, p50 | 20.5 / 40.5 ms | 34.2 / 51.6 ms | 22.6 / 42.7 ms |
| `x-txburst=1` UDP cap | 294 / 283 kbit/s | 259 kbit/s | 283 kbit/s |
| relay delay 50 ms p50 | 51.8 ms | 58.1 ms | 53.1 ms |
| relay loss 10 % / 30 % / 10 % each way | 7.3 / 31.0 / 18.3 % | 11.7 / 31.7 / 21.0 % | 10.3 / 28.7 / 17.7 % |
| relay rate 256 kbit/s | 247 kbit/s | 252 kbit/s | 247 kbit/s |
| blackhole one way, carrier up, no log | yes | yes | yes |
| first pings after blackhole removal | 12/20, then 20/20 | 20/20 | 14/20, then `xxxxx` + 15 |
| stalled relay | monitor timed out | monitor timed out | monitor timed out (TCP) |
| relay exits | link cut, logged per frame | same | same |
| relay restarted, `reconnect-ms` | **link stays cut** (10.2: `indev` not re-armed) | recovered | recovered |
| LACP, 100 % one-way loss and blackhole: B drops ether3 / A follows | 6–8 s / 10–12 s | 6–8 s / 12–14 s | 4–8 s / 10–12 s |
| LACP, 0–70 % loss; `filter-buffer` 2/4/8 s | ether3 kept (≥ 95 %) | kept | kept |

- **Every mechanism works on all three hosts.** The filters are core QEMU code, and the
  redirector loop ran over unix sockets (Linux, macOS) and TCP (Windows).
- **TCG widens every timing.** `filter-buffer`'s phase-locking (ubuntu, Windows) gives way to
  a wide spread on macOS's cross-arch TCG. That isn't jitter you can choose.
- **The leading losses after removing a `queue=tx` blackhole are ARP.** While A dropped
  everything delivered to it, B's ARP requests for A went unanswered: before removal, B's
  entry for A was `failed` (ubuntu) or `incomplete` (Windows). B answers again once it has
  re-resolved A. Locally and on macOS the entry was still `reachable`, and nothing was lost.
- **The LACP timing holds on every host.** B dropped the member 4–8 s after its last
  LACPDU, and 70 % loss and 8 s batches didn't time it out. (Local KVM: B at 4–6 s, A at
  10–12 s.)

## What QEMU can't do natively

- **Random loss below 100 %.** No filter has a probability. The blackhole is all or nothing,
  and toggling it from the host gives timed outages, not per-frame loss.
- **A fixed per-frame delay.** `filter-buffer` waits for the next tick, and `x-txtimer`
  delays only the first frame after idle.
- **Configurable per-frame jitter, reordering, duplication or corruption.** The surveyed
  netfilters and virtio-net properties provide no impairment controls for these.
- **A bit-rate limit.** `x-txburst` caps frames per tick, not bits, and only on egress, set
  at boot.
- **Run-time change of NIC properties.** `qom-set` is refused once the device is realized.

## Recommendation

**1. The blackhole as a link-fault API (worth doing).** A per-port, per-direction drop that
keeps carrier up, next to `link()` (#334):

```ts
await chr.fault("ether3", { drop: "egress" });  // A→peer frames vanish; carrier up both ends
await chr.fault("ether3", { drop: "ingress" }); // peer→A frames vanish
await chr.fault("ether3", { drop: "both" });
await chr.fault("ether3", null);                 // clear
```

```sh
quickchr set lab-a --fault ether3=egress   # cleared with --fault ether3=none
```

- **How:** one null chardev **per filter**, with matching unique ids: e.g.
  `chardev-add null,id=qc-sink-net1-rx`, then
  `object_add filter-redirector,id=qc-drop-net1-rx,netdev=net1,queue=rx,outdev=qc-sink-net1-rx`.
  A chardev can have only one frontend. Use `queue=tx` and a separate sink for ingress;
  `both` can use one `queue=all` filter and one sink per port. Clear each filter with
  `object_del`, then remove its sink with `chardev-remove`; undo partial setup on error.
- **State:** a new QEMU process starts clean, like `set_link` (#334). Don't persist it unless
  asked.
- **Reads back:** `qom-list /objects` names the filters, so `link status` can show "up,
  dropping egress".
- **Fails visibly:** an unknown netdev or a duplicate id is an HMP error, and the call
  throws.
- **Use:** the narrowin `cable-packet-loss` case at 100 %, one-way failure, and the "silent
  member" LACP tests. A bond member's LACP timeout fires (B out at 4–8 s on every host),
  while `running=yes` stays on both ends.
- **Document:** after an `ingress` or `both` drop is cleared, the first few frames can still
  be lost while the peer re-resolves ARP. Its requests went unanswered during the drop
  (CI: 5 of 20 pings on Windows).

**2. Don't build delay or rate on `filter-buffer` or `tx=timer`.** `filter-buffer`'s delay
depends on the traffic's phase against its timer. `tx=timer` is boot-only, egress-only,
unstable (`x-`), and applied with `-global` it also slows ether1.

**3. For per-frame impairment, at most a generic seam, not an engine:**
`chr.redirect(port, direction, { out: chardevSpec, in: chardevSpec })`. This is
`chardev-add` + `filter-redirector` with `reconnect-ms`, plus removal. The engine (this lab's
`relay.ts` grown up) would be its own repo, per the maintainer's call on candidate 2.

If that seam ships, it must document that a stalled peer freezes the VM's main loop and an
exited peer cuts the link. While frozen, the monitor can't remove the filter, so recovery is
on the peer's side. Killing it should fail QEMU's write and free the loop (read from
source, not measured; the lab only resumed the peer). quickchr would need to
own (or at least watch) that process, which is the supervision question candidate 2 raised
(#336, #337). It also requires QEMU ≥ 11.0 for a restarted peer to reconnect. Until someone
needs per-frame loss on a quickchr link, this is not worth building.

## Running it

```sh
bun run test/lab/link-impairment/probe.ts [--phase buffer,txtimer,relay,blackhole,failure,lacp|all] \
  [--version 7.25.2] [--samples 60] [--loss-samples 400] [--mode dgram|listen-connect] \
  [--chardev unix|tcp] [--work <dir>]
```

- Results go to `~/.cache/quickchr-lab/link-impairment/<stamp>/`: one `<phase>.json` per
  phase and `results.json`. QEMU logs are copied per phase and machine before teardown,
  including failed starts, and CI uploads them. Unix relay sockets use a separate short
  directory under the OS temp directory, removed after the relay processes exit.
- Machines, links and relay processes are owned and removed at the end of each phase, on
  failure and on SIGINT/SIGTERM.
- A failed check exits 1. The 10 % random-loss check uses a sample-size-dependent
  four-standard-deviation band; it is a regression guard, not a distribution test.
- CI: `gh workflow run lab.yml -f lab=link-impairment` (dispatch only; ubuntu, macOS and
  Windows).

## Review verification (2026-12-01)

The review fixes were checked with `bun run check`, the full unit suite (2,095 pass,
25 existing skips), and both live credential CLI integration tests. The inherited
credential findings are fixed alongside the research changes.

A blocked-peer relay exercise offered 16,000 frames with a pending limit of 10. The
combined delay/write queues stayed at 10; after the peer resumed, all 2,888 forwarded
frames parsed intact and pending reached zero. A separate live QEMU check accepted
independent sinks on two NICs (including `queue=all`), rejected reuse of one sink, and
removed both filters and sinks successfully.

The first five mechanism phases passed on QEMU 11.1.2/KVM with CHR 7.25.2. The LACP
phase then passed separately with spaces and a comma in its results directory, after
correcting `object_add` argument syntax. Its native blackhole delivered no LACPDUs to B,
and ether3 was active on both ends in only the initial 20 % of samples.

An injected after-boot phase failure exited 1, copied both QEMU logs before removal,
and left no machines or links. An immediate QEMU spawn rejection also exited 1 and
preserved the invalid-option diagnostic. The probe creates each machine before launching
it so the library cannot remove the directory before the probe copies that log. Direct HMP checks accepted Unix socket and capture paths
containing spaces, commas, quotes and backslashes. The command grammars differ:
`chardev-add` takes one parsed string (`s`), so quote the whole options argument;
`object_add` takes the raw remainder (`S`), so outer quotes become part of `qom-type`.
Both still need doubled commas inside QEMU option values.

Notes for whoever extends it:

- **RouterOS `/ping` counts a late reply as lost.** A reply that arrives after the next
  request has gone out is reported `timeout` (7.25.2: behind a 100 ms `filter-buffer`, 6/6
  replies at a 250 ms interval, 3/6 at 150 ms). Keep the ping interval above the largest
  RTT; the probe does.
- **CHR's free license caps each port at 1 Mbit/s**, so rate tests stay below that.
- `start({ qemuArgs: [] })` on an existing machine boots with its **stored** `qemuArgs`. An
  empty session list counts as none (`opts.qemuArgs?.length`, `src/lib/quickchr.ts`), so
  there's no way to boot once without them. To get the defaults back, pass a harmless
  argument; the probe passes `-global virtio-net-pci.tx=bh`.
