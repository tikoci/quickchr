# `mlag` — an MLAG switch pair and LACP-bonded hosts on socket links

**Status:** ⚠ Lab · four CHRs, six with `--two-pair` · opt-in in CI (`example-filter=mlag`), not in the default smoke subset

**Validated against:** RouterOS 7.24.7, 7.25.2, 7.26beta7, 7.26beta8, 7.26rc1, 7.26rc2 and 7.26rc4, x86 CHR under KVM
([version sweep](../../test/lab/mlag-approaches/REPORT.md), [7.26rc1](../../test/lab/mlag-sweep/REPORT.md#726rc1-431),
[MLAG state and ports-down reboot](../../test/lab/mlag-sweep/REPORT.md#mikrotiks-questions-on-the-726rc1-report-442-443)); 7.25.2 in CI on
linux-x86, linux-arm64 and macos-arm64 (library) and windows-x86 (`mlag.ps1`). `--version` runs
another build; `--lacp-strict` needs 7.26beta4+ and `--lacp-fallback`
and `--no-lacp-fallback` need 7.25+.

## What it does

It boots four CHRs and wires them with quickchr named socket links:

| Cable | One end | Other end |
|---|---|---|
| peer link | switch1 `ether2` | switch2 `ether2` |
| host1 → switch1 | host1 `ether2` | switch1 `ether3` |
| host1 → switch2 | host1 `ether3` | switch2 `ether3` |
| host2 → switch1 | host2 `ether2` | switch1 `ether4` |
| host2 → switch2 | host2 `ether3` | switch2 `ether4` |

`switch1` and `switch2` run MLAG with spanning tree off. `host1` and `host2` each bond one
cable to each switch with LACP (802.3ad, `lacp-rate=1sec`) and sit in VLAN 10
(`10.0.10.0/24`). Each machine's `ether1` is a user-mode NIC that only quickchr uses. Its
forwards are reachable from the host's network, so every machine gets a quickchr-managed
login and the factory `admin` account is disabled.

`switch1` is the MLAG primary (`mlag-priority=64`; the lower value wins, default 128).

The script checks that the lab came up, then runs nineteen fault steps while `host1` pings `host2`
every 100 ms. Each fault reports the longest run of lost pings:

| Fault | How the lab makes it |
|---|---|
| Cable down, cable back (to the primary, then the secondary) | `link(port, "down")` (`quickchr set <m> --link etherN=down`) on **both** ends of the socket link |
| Silent member at the switch's end: host1 keeps carrier, the switch hears nothing | `link(…, "down")` on the switch's end only, on the cable host1 sends on |
| Silent member at host1's end: the switch keeps carrier, host1 hears nothing | `link(…, "down")` on host1's end only, on the cable the replies come back on |
| One-way loss, host1 → switch, and back | `fault(port, { drop: "egress" })` (`quickchr set <m> --fault etherN=egress`) on host1's end of the cable its pings leave on; both ends keep carrier, so only LACP can notice. Held 20 s from when quickchr confirmed it, then cleared; probing goes on until MLAG is connected and both bonds are whole, then 10 s |
| One-way loss, switch → host1, and back | the same on the switch's end of the cable the replies come back on |
| Peer link down, peer link back | `link(…, "down")` on both ends of the peer link; every host cable stays up. Back: probing goes on until MLAG has reconnected and both host bonds are whole, then 30 s |
| Hung primary | `pause()` (`quickchr pause`) for 20 s, then `continue()`: the guest stops and every cable keeps carrier. Probing goes on until MLAG is connected and both bonds are whole, then 15 s |
| Reboot of the primary | `/system/reboot`: RouterOS restarts inside the same QEMU, so every cable keeps carrier; probed like power back, except that a lab still not whole, or a stream still down, 4 min after switch1 answers again is reported and the run goes on (a lab whose state can't be read then fails as inconclusive) (on 7.24.7 the rebooted primary kept offering the hosts its own LACP system ID in three runs of four, #380). The power loss after such a reboot has no lead-in check: it is measured as the way back |
| Power loss on the primary | `stop()` (QEMU power cut), then `link(…, "down")` on the far end of each of its cables |
| Power back on the primary | start it again and give its neighbors carrier; probing goes on until MLAG has reconnected and both host bonds are whole, then through an observation period 15 s longer than `mlag-init-delay` (75 s by default) that restarts if that stops holding |
| Ports-down reboot of the primary | `/system/reboot` as a hardware switch takes it: once REST stops answering (two reads in a row that fail, or one left unanswered for 1.5 s; reads start 1 s after the request, once the reboot has run), `link(…, "down")` on **both** ends of every switch1 cable, the peer link included; `link(…, "up")` once switch1 answers again with a lower uptime and the read the lab gave up on has settled (up to rest()'s 10 s timeout, so the ports can stay down a few seconds past switch1's return; the record keeps when they came up). If the lab misses the shutdown (switch1 already back, or still answering 15 s on), the ports never go down and the step fails rather than measure a CHR reboot under this name. REST going quiet only triggers the cut: the step's stream, which must cross switch1 at least one way, must already have lost a probe (come back failed) when the cut begins, in a gap still open then, or the step fails (`portsDownCheck` in the record says what was checked). Probed like the reboot. Last, so it always starts from a whole pair; a pair still broken 4 min later fails the run (#443) |

How each step is measured:

- **Probes.** host1 pings host2 once per REST call (`/ping count=1`), every 100 ms, and this
  script timestamps each call. An answered ping returns in a few ms and a lost one after its
  100 ms interval, so every probe's time is known to within its own call. A call is sent once;
  only a refused connection (which never reached RouterOS) is retried at once, and the retry
  counts toward the coverage bound below. The windows-x86 CI runner refused one now and then;
  the step's line reports how many were retried.
- **Lead-in.** Ten probes run before the fault, and all must be answered — except in the step
  that undoes a host-end silent fault, which may still be holding the stream down. So probing
  is running when the fault is applied.
- **Window.** Probing goes on until the fault has returned and a settle time has passed, and
  stops only after a probe sent at or past the end of the window, so the end is probed too. For
  power back it goes on until MLAG has reconnected and both bonds are whole, then for a 75 s
  observation period. Readiness is polled throughout; if it stops holding, the period starts
  over, and it must still hold when probing ends. 75 s is longer than the default
  `mlag-init-delay` (1 min from reboot, per the RouterOS 7.25 [bridge reference](https://manual.mikrotik.com/docs/7.25/cli-reference/interface/bridge/#mlag-init-delay), ending early
  once the peers have synchronized system IDs). No rejoin within 4 min of the restart and
  carrier returning fails the step as inconclusive. The reboot step reports that instead,
  with the MLAG and bond state it last read, and the run goes on to the power steps.
- **Coverage.** From one probe's request to the next probe's response may take at most 1 s
  (normally ~110 ms), on a monotonic clock. Otherwise an outage could have fit between them
  unseen, and the step is inconclusive and fails.
- **Gap.** The longest time without a reply, from those timestamps: between two answers with
  lost probes in between, from the start of the step when it began down, and to the end when
  it ended down. 0.0 s means no probe was lost at this cadence. For the step that undoes a
  host-end silent fault, the time from when the restore was requested to the first reply is
  printed too.
- **Pass.** The last three probes and at least eight of the last ten came back: up to two
  drops among the first seven of the last ten (adjacent or not), which still count toward the
  gap — except the host-end silent step, which reports a stream that is still down instead of
  failing.

RouterOS answers REST requests one at a time (see `routeros-rest.instructions.md`). Each probe
is one short call, so a read of host1's state during a step (the power-back readiness check)
typically waits one probe (~100 ms). If a read and a probe queue behind each other long enough
to stretch two adjacent probes past 1 s, the step is inconclusive rather than wrong.

The LACP hash picks a cable per MAC pair on each side, so the path changes from run to run.
Right before each silent fault, the script counts packets on host1's two ports during a ping
burst to find the cable its pings leave on and the one the replies come back on, and aims the
fault there. It stops if the counters do not single out one cable. A silent member on a cable the stream does not use costs nothing and shows nothing.

### The primary's faults: two streams and the MLAG state (#442, #443)

MikroTik asked for two things in the forum thread
([274744 #67](https://forum.mikrotik.com/t/ros-mlag-use-cases-known-issues-and-fixes/274744/67)):
the cost of a reboot split by whether the stream crossed the rebooted switch, and the pair's
MLAG state through the fault, not only the ping gaps. From the peer-link steps on:

- **Two streams.** Before the hung primary, host1 gets seven macvlan sources on its bond, each
  with its own MAC (`alt1`…`alt7`, `10.0.10.4`–`10.0.10.10`), so the LACP hashes on host1 and
  host2 send each one's pings and replies its own way. Before each of the primary's faults
  the script path-probes the sources (the last picks first) for one whose pings and replies
  both go through switch1 — the step's own stream — and one whose pings and replies both go
  through switch2, a **second stream** probed alongside it every 100 ms. The second stream is
  only recorded: it doesn't decide when the window ends and can't fail the step. Its lead-in is
  checked like the step's own, and a loss there (or probes more than 1 s apart) marks it
  inconclusive: its gap is still printed and recorded, with the reason (`second.inconclusive`),
  but it is not a measurement, and `control-plane.ts` leaves it out. When no source goes through switch1 both ways, the
  step's stream takes one that does either way, else another source than the second's; when
  none avoids switch1, there is no second stream. The line before each step says which sources
  were picked, and the record keeps each stream's path with its age at the fault. Power back
  keeps the power cut's streams: with switch1 off both ran through switch2, and the one aimed
  at switch1 goes back to it as switch1 rejoins. After a reboot that left the pair broken, the
  power cut keeps the reboot's streams too. Such a step's record names where its paths came
  from (`pathsFrom`), since a fault came between the probe and the step.
- **MLAG state.** Through the peer-link steps and each of the primary's faults, each switch's
  `mlag-state` and `mlag-active-role` (`/interface/bridge/monitor once`) are read about once a
  second, each switch on its own loop, one read at a time. A read unanswered after 2 s
  (rebooting, paused, off) is recorded as `unreadable`, and the next read waits until it
  settles. Its answer, if one comes, is dropped: it could reflect the state at any point since
  it was sent. A "neither switch left connected" answer counts only readings answered within
  500 ms, needs one of them during the gap itself, and a reading other than `connected` sent
  before traffic came back but answered after it makes the order unknown. Each step prints the changes per switch, then EdPa's check: the first reading at or
  after the fault that was not `connected`, which switch gave it, whether it came before
  traffic came back (the end of the step's longest gap), and whether both switches read
  `connected` at the end. "Neither switch left connected before traffic came back" needs a
  switch read at least every 2.5 s from the fault until then, and speaks for the switches
  that answered: the one rebooting, paused or off can't report anything, and the line names
  the switches read throughout. With none, the answer is unknown, and so is the end state
  when a switch's last read went unanswered (or was still out when probing ended). Steps that
  undo a fault (peer link back, power back, and a power cut after a broken reboot) start with
  the pair apart, so only the readings and the end state apply. It is reported,
  never failed: on a build where nothing ends the MLAG session during a CHR reboot, "neither
  switch left connected" is the finding. The record keeps every reading (sent, answered,
  state, role).
- **Logs.** The switches' memory log is raised to 10,000 lines (every REST call logs a login).
  The log is read right before each of these steps and again after it, and the lines each
  switch logged in between, without the logins, go into the record; the `bridge` ones (MLAG logs on `bridge,info` and `bridge,warning`) are
  printed. A rebooted switch's memory log starts again from its boot, so it has nothing from
  before its reboot. A switch whose log couldn't be read before the step gets an `unreadable`
  line instead, since its new lines can't be told from earlier ones.

The lab is a cut-down copy of the **Small** lab in
[narrowin/mikrotik-mlag-testsuite](https://github.com/narrowin/mikrotik-mlag-testsuite)
(Apache-2.0), which runs the same design in containerlab. The switch configuration is adapted
from its `tests/small/lab/switch.rsc`, and the reference limits in the report come from its
`bond-member-loss` and `switch-reboot` tests. It keeps two hosts instead of three and leaves
out the syslog collector, the spanning tree variants and the packet-loss and delay tests.
The silent faults, the power-back step and the two options follow the CHR cases in Larsa's
forum thread
[RouterOS MLAG: use cases, known issues and fixes](https://forum.mikrotik.com/t/routeros-mlag-use-cases-known-issues-and-fixes/274744)
(UC1 and UC9 are this design).

## What it shows

- **LACP crosses a quickchr socket link.** A socket link is two QEMU processes exchanging
  frames directly: over a unix datagram socket (`dgram`, the default on Linux and macOS) or a
  TCP connection (`listen-connect`, the default on Windows). No Linux bridge is in the path, so
  nothing has to be told to pass link-local frames. A Linux bridge keeps the LACP address `01:80:C2:00:00:02` to
  itself unless the port has a per-port `group_fwd_mask` that allows it; the narrowin suite's
  containerlab CHR nodes avoid the bridge with `tc` redirects between the veth and the tap.
- **A CHR port needs to report full duplex, or LACP never starts.** QEMU's virtio-net leaves
  speed and duplex unspecified by default; RouterOS then shows the port with no rate and
  `full-duplex: no`, and gives the bond member LACP key 0. The bond never forms. The lab gives
  every cable NIC `speed: 10000, duplex: "full"` (on the CLI,
  `--add-network socket::<link>,speed=10000,duplex=full`), so every cable port reports
  `10Gbps` full duplex. The narrowin suite
  hit the same wall in containerlab
  ([ADR 0008](https://github.com/narrowin/mikrotik-mlag-testsuite/blob/main/docs/adr/0008-labs-need-containerlab-with-native-chr-support-and-the-qemu-wrapper-is-retired.md)).
- **MLAG makes two switches one LACP partner.** The script checks that both of a host's bond
  members report the same `partner-sys-id`.
- **`link()` only drops carrier on one end.** It is QEMU's `set_link` on one machine's own
  NIC, and a socket link has no shared wire, so the far end keeps `link-ok`. A cable pull is
  `link()` on both ends (the script makes the two calls in parallel, in `--cli` mode too); one
  end alone is a silent failure that only the LACP timeout can catch.

## Run it

```sh
# Library API:
bun run mlag.ts
bun run mlag.ts --version 7.26beta7   # pin a build
bun run mlag.ts --channel long-term   # or the latest build of a channel
bun run mlag.ts --version 7.26beta7 --lacp-strict   # lacp-strict=yes min-links=1 on the switches' host bonds (7.26beta4+)
bun run mlag.ts --lacp-fallback       # mlag-lacp-fallback=yes on both switches (7.25+)
bun run mlag.ts --no-lacp-fallback    # …or no. Neither: the build's default, yes before 7.26rc4 and no from it
bun run mlag.ts --socket-mode listen-connect   # the links Windows gets, on any host
bun run mlag.ts --mlag-init-delay 2m  # mlag-init-delay on both switches (7.25.2: 1m to 1h, default 1m)
bun run mlag.ts --capture ./caps      # a pcap of every cable NIC from boot, kept in ./caps
bun run mlag.ts --json run.json       # the run as JSON: options, build, one record per step
bun run mlag.ts --keep                # leave the lab running after a successful run
bun run mlag.ts --two-pair            # two MLAG pairs joined by one bond, six CHRs (see "Two pairs")
bun run mlag.ts --flood --capture ./caps   # plus a broadcast and an unknown-unicast stream from host1
# Each option once, its value as the next argument; anything else is refused before boot.

# CLI (boots, configures and power-cycles through `quickchr start` / `exec` / `stop`):
sh mlag.sh
# Windows:
pwsh mlag.ps1
```

Expected time: about 11 minutes with KVM (library, `dgram` links), most of it the two reboot
and power-back windows; each minute of `--mlag-init-delay` over the default adds three. Each
CHR gets 256 MiB. Ctrl-C removes the lab.

Keep `--mlag-init-delay` at 3m or less. Above that, the reboot step's observation period (the
delay plus 15 s) runs past its 4 min deadline, and the step's end is no longer measured
reliably: a single lost ping or failed REST read at the end can record a stream that came back
as not recovered, or a whole lab as not whole. The outage gaps themselves are still measured.
The sweep's 5m runs (#380) passed, but read such results against the step's probes.

With `--capture <dir>`, every cable NIC is created with `capture=on` and a `capture-dir`, so
QEMU's `filter-dump` writes a pcap of each cable end from boot: ten files, and three more each
time switch1's QEMU restarts. They stay in `<dir>` after the lab is removed, and each step
prints its window in host UTC (`pcap window …`) to find it in them. A capture's timestamps
follow its VM's clock, which stops while the VM is paused, so after the hung-primary step
switch1's files run about 21 s behind until its QEMU restarts: align two ends on frames both
captured. Capture is from the guest's
side of the NIC: with a one-way fault on the same NIC it shows what the guest sent, dropped or
not, so read the far end to see what crossed.

With `--flood`, host1 also sends two streams the switches must flood, 10 frames a second each,
for the whole run: a ping to the subnet broadcast address, and a ping to `10.0.10.99`, whose
static ARP entry names a MAC no port has (unknown unicast). They are narrowin's flood streams.
Without them the only flooded frames are discovery (MNDP, CDP) every 30 s, too sparse to show
a copy looped back for a second or two. `test/lab/mlag-sweep/loops.py` reads the captures of
such a run and lists every frame a host got twice, or got back after sending it (#345). The
path probes count bytes of a 1400-byte burst, so the streams don't confuse them.

With `--json <file>`, the run is also written as one JSON document: the options, the build
read back over REST, each machine's accelerator and boot time, and one record per step. A step
record has the longest gap and the lost/sent probes, whether the stream recovered, the time
from the fault to the first reply, how long the fault itself took (a reboot or power back is
the boot), and, for steps that wait for MLAG and both bonds, the time from the fault until that
held. It also has which of host1's cables the stream used at the last path probe before the
step, with that probe's age, and what the lab reported after it (MLAG states, the bond member
a switch saw, partner IDs, uptimes). Each step also has every gap (`gaps`, from and to, in ms
from the fault; `to` is null for a gap still open when probing ended), and per gap when its
first lost probe came back failed (`gapFirstLossMs`). The primary's faults and the peer-link steps add `observed.mlag` (each
switch's MLAG state changes), `observed.mlagVerdict` and `observed.log`, and the primary's
faults the `second` stream with its own path, gaps and gap; the ports-down reboot keeps when its
ports went down and came back (`portsDownAfterMs`, `portsUpAfterMs`). The run's `bridges` has
each switch's `protocol-mode` and `mlag-*` settings as RouterOS reports them after
configuration, so a build whose defaults change shows it. `test/lab/mlag-sweep/control-plane.ts`
prints these as tables. The file is rewritten after every step and gets
`"outcome": "passed"`, `"failed"` (with the error) or `"interrupted"` at the end, so a run that
dies keeps what it measured. Times are milliseconds on the host's monotonic clock. A sweep
across builds reads these files instead of the console text (#380).

On Windows quickchr's named links are TCP pairs (`listen-connect`): a link's first machine
listens and its second connects. With QEMU 8.0 or newer the connecting end retries, so the
order doesn't matter and either end can restart. With QEMU 7.2 a connector must start after
its listener, and a listener that restarts strands its connectors. So with these links the lab
boots one machine at a time, switch1 last, which makes switch1 (the machine the power faults
restart) the connector on every link and keeps the lab working on QEMU 7.2.
`--socket-mode listen-connect` runs the same transport on Linux or macOS.

## Two pairs (`--two-pair`)

`--two-pair` boots six CHRs instead of four: two MLAG pairs joined by one LACP bond, after
narrowin's two-pair lab (its Finding 2) and the forum thread's UC3 ("stacked or interconnected
pairs"). It is the same script, the same README and the same `example-filter=mlag` in CI.

| Cable | One end | Other end |
|---|---|---|
| pair A's peer link | switch-a1 `ether2` | switch-a2 `ether2` |
| pair B's peer link | switch-b1 `ether2` | switch-b2 `ether2` |
| inter-pair leg `ab1` | switch-a1 `ether3` | switch-b1 `ether3` |
| inter-pair leg `ab2` | switch-a2 `ether3` | switch-b2 `ether3` |
| host1 → pair A | host1 `ether2`, `ether3` | switch-a1 `ether4`, switch-a2 `ether4` |
| host2 → pair B | host2 `ether2`, `ether3` | switch-b1 `ether4`, switch-b2 `ether4` |

Each pair is configured like the single pair (STP off, the `1` switch primary by
`mlag-priority=64`). Its two legs form one MLAG bond, `inter-pair` (`mlag-id` 10 on pair A, 20
on pair B, untagged in VLAN 10), so each pair is one LACP partner to the other. The bonds are
created before MLAG is set on the bridge, as in the single pair. `--lacp-strict` goes on the
inter-pair bond here, as in narrowin's two-pair-strict lab, not on the host bonds.

The faults are all on pair A, with host1 pinging host2 every 100 ms as in the single pair:

| Fault | How the lab makes it |
|---|---|
| Hung primary of pair A | `pause()` switch-a1 for 20 s, then `continue()`; every cable keeps carrier |
| Reboot of pair A's primary | `/system/reboot` of switch-a1: carrier kept on every cable (Finding 2's case) |
| Power loss on pair A's primary | `pause()` switch-a1, then `link(…, "down")` on the far end of each of its cables; held 15 s |
| Power back on pair A's primary | `reset()` switch-a1 (an in-place cold boot, #375), then the far ends get carrier back |
| Reboot of pair A's secondary | `/system/reboot` of switch-a2. The last fault: the run fails unless the lab is whole and host1 reaches host2 again |

**The power cut is different from the single pair's.** The four-CHR lab cuts power with
`stop()` and restores it with `start()`: a new QEMU process. Here the guest is paused and
cold-booted in place with `reset()`, so QEMU and every socket stay up and no link has to
reconnect, on any transport and in any boot order. The far ends' carrier is dropped around it
in both. Between them the lab covers both ways of making a power cut.

**The stream is aimed at the faulted switch.** Every bond hashes on MACs (layer 2, the
default), so the stream takes one member at each end for the whole run, and a fault on a switch
it doesn't cross costs it nothing. So host1 gets three more sources, `alt1` to `alt3`:
macvlan interfaces on its bond whose MACs differ from the bond's in the last byte, with `10.0.10.4` to
`10.0.10.6`. Pinging host2 from one changes the hash at host1 (requests) and at host2
(replies). Before each fault the script probes the sources in turn (host1's and the four
switches' byte counters across a 1400-byte ping burst). It pings from the first source whose
requests and replies both cross the switch it is about to fault, and both cross that switch's
inter-pair leg. One extra source was not enough: RouterOS's hash is not a plain XOR of the MACs' last
bytes, and in about a third of the first CI runs both sources took the same switch. The step's
record has the path; when no source crosses it, the step says so.

**Each leg of the inter-pair bond is timed.** While a step runs, every switch's member of the
`inter-pair` bond is read once a second, and the step reports when it was out of the bond (not
collecting and distributing), from the start of the fault: sirbryan's "each core leg of bond
109 was down about 90 s per office-switch reboot" (274744 #32), seen from the far pair. A
switch that is rebooting or paused can't be read; that time is reported as unreadable and never counted as out.

The `--json` record keeps, per step, the stream's path including the inter-pair leg each way
(`path.legs`), and each switch's leg in `observed.legs`. Every step also reads all four
switches' MLAG state and keeps their log lines, as the single pair's switch faults do (#442).
`--flood` and `--capture` work as in the single pair: sixteen capture files, none added by the
power cycle.

```sh
bun run mlag.ts --two-pair --version 7.25.2
bun run mlag.ts --two-pair --version 7.26beta8 --lacp-strict   # lacp-strict on the inter-pair bond
bun run mlag.ts --two-pair --flood --capture ./caps --json run.json
```

About 7–11 minutes with KVM (the lab itself, in the CI runs and locally); each CHR gets 256 MiB (1.5 GiB in all).

## Results

**7.26rc4 (#432)**: 32 local KVM runs on 23 December 2026 against 7.26rc2. With
`mlag-lacp-fallback` set the same, the two builds measure broadly alike in this lab, with one
pair and two. The one cell whose ranges don't overlap has three runs a build, too few to call a
difference. 7.26rc4 changes that setting's default to `no`, so a plain run now measures what
`--no-lacp-fallback` did before. Its three STP fixes don't show here, as this lab runs with
spanning tree off: [`test/lab/mlag-stp`](../../test/lab/mlag-stp/REPORT.md) covers them, with an
access switch below the pair. Details in
[`test/lab/mlag-sweep/REPORT.md`](../../test/lab/mlag-sweep/REPORT.md#726rc4-with-spanning-tree-off-432).

**MLAG state and the ports-down reboot (#442, #443)**: 18 CI runs on 8 December 2026: 7.25.2,
7.26beta8 and 7.26rc1, defaults and `--no-lacp-fallback`, three runs each. During a carrier-kept
reboot, the survivor read `connected` throughout on 7.25.2 and 7.26beta8 (12 of 12). On
7.26rc1 it read `connecting` at 1.1 s (6 of 6), and the pair reconnected 15 s after the notice
in every 7.26rc1 reboot. With the ports down, the reboot cost what the lab took to drop them
(1.6–1.7 s through switch1) on every build. The exception was 7.26rc1 with fallback on: there
both streams lost 1.8–2.2 s. With the ports kept up and fallback on, 7.26rc1 cost both streams
13–14 s in these runs, and 6–7 s in an earlier sweep, depending on a race the captures show.
Details in
[`test/lab/mlag-sweep/REPORT.md`](../../test/lab/mlag-sweep/REPORT.md#mikrotiks-questions-on-the-726rc1-report-442-443).

**7.26rc1 (#431)**: 18 CI runs on 7 December 2026, three per cell. Only the single pair with
defaults had a same-day 7.26beta8 control; the two-pair 7.26beta8 numbers are from the earlier
runs, on older lab code. A primary reboot costs more on 7.26rc1:

| Reboot of the primary | 7.26beta8 defaults | 7.26rc1 defaults | 7.26rc1 `--no-lacp-fallback` | 7.26rc1 `--lacp-strict` |
|---|---|---|---|---|
| single pair, stream crossed it | 3.1–3.2 s | 13.5–13.6 s | 6.2–7.2 s | 14.2 s |
| single pair, stream did not | 0.0 s | 6.6 s | 0.0 s | 12.6–14.9 s |
| two pairs | 7.5–7.6 s | 13.6–14.8 s | not run | 6.7–6.8 s (2.1–2.9 s on 7.26beta8) |

With `mlag-lacp-fallback=yes` (the default until 7.26rc4), the captures show the secondary offering the hosts
its own LACP ID within about a second of the reboot request, while the rebooting CHR keeps
carrier. In every variant, the rebooted switch took 8.2–8.6 s from its first LACPDU to
advertising Collecting and Distributing, against 2.3 s on 7.26beta8. A hung primary cost
about the same as before; the heartbeat fix shows in the captures. The other steps measured
within the ranges seen before. The details, the per-run LACP timeline and the caveats are in
[`test/lab/mlag-sweep/REPORT.md`](../../test/lab/mlag-sweep/REPORT.md#726rc1-431).

**Two pairs (`--two-pair`, #345)**: 26 CI runs on 7.24.7, 7.25.2 and 7.26beta8, from
3 December 2026. The full tables and the capture analysis are in
[`test/lab/mlag-sweep/REPORT.md`](../../test/lab/mlag-sweep/REPORT.md#two-pairs-345). The table
counts runs whose stream crossed the faulted switch, on 7.25.2 and 7.26beta8, all on Linux
x86 with KVM; `--lacp-strict` has 4 such runs per primary fault and 5 for the secondary reboot.
A 0.0 s gap means no 100 ms probe went unanswered. Later validation runs on the reviewed code
stayed in these ranges except 3.2 s (hang) and 3.3 s (primary reboot) with `--lacp-strict`,
so read that column as about 3 s, and 6.7 s for one secondary reboot.

| Fault on pair A | Two pairs | With `--lacp-strict` (7.26beta8) | Single pair (#380) |
|---|---|---|---|
| Hung primary, 20 s | **20.1–21.1 s**, the whole hang | 2.0–3.1 s | 2.3–3.4 s |
| Reboot of the primary | **6.8–17.2 s** | 2.1–2.9 s | 2.4–3.2 s |
| Reboot of the secondary | **6.8–11.5 s** | 2.3–3.1 s | not run |
| Power loss on the primary | 0.0–0.5 s | 0.0–0.5 s | 0.0–0.5 s |
| Power back | 2.5–2.7 s | 0.2–0.4 s | 0.0–0.5 s |

- In the hang, the far pair's switch-b1 kept sending host2's replies down its leg into the
  paused switch-a1, though it showed that leg out of its bond. That is narrowin's Finding 2.
  `lacp-strict` on the inter-pair bond withdraws the leg after LACP's ~3 s timeout, and the
  replies cross on the other one.
- After a reboot, the far end of the rebooted switch's leg was out of its bond for 4–14 s (LACP
  state read about once a second); the other leg stayed in. That held with `mlag-init-delay`
  unset and set to 1m, which is its default.
- On 7.24.7 every primary reboot (5 of 5) came back with a random LACP ID. At the 4 min deadline
  pair B's bond was split between it and the real one, and the stream was still down in 4 of 5
  runs.
- `--flood`'s unknown-unicast stream ran in only 12 of these 26 runs (it left through an alt
  source with no ARP entry, and at most 3 pings got out); the broadcast stream ran in all of them. The lab
  now pins both streams to host1's bond, and `loops.py` prints each stream's count per run.

The rest of this section is the single pair.

**Local, the steps added in #346** (one x86 Linux host under KVM, RouterOS 7.25.2, 2 December
2026; five runs: four library runs on `dgram` links with default options, three of them
complete, and one complete `mlag.sh` run on `listen-connect` links with
`--mlag-init-delay 2m`). The earlier steps stayed in their ranges below, except the host-end
silent member's return, which cost 4.5 s in the CLI run.

| Fault | Longest gap | Notes |
|---|---|---|
| One-way loss, host1 → switch | **19.2–20.2 s, still down when the step ended** | every run, through either switch. The last run held the drop 20 s from when quickchr confirmed it (20.2 s); the earlier ones 20 s from the start of the step, lead-in and fault call included |
| …cleared | 19.8–21.0 s; first reply 19.3–19.9 s after clearing was requested | |
| One-way loss, switch → host1 | **19.3–20.2 s, still down when the step ended** | |
| …cleared | 19.4–20.1 s; first reply 18.6–18.7 s after | |
| Peer link down | 0 s | both switches report `peer port not running` |
| Peer link back | 0 s | |
| Hung primary, 20 s | 2.5–3.0 s | the stream crossed switch1 in these runs; uptime checked: no reboot during the hang |
| Reboot of the primary | 2.9–3.2 s (three runs) | carrier kept; narrowin Small limit ≤ 4 s |

**CI, the #346 steps** (integration.yml on the branch at `263baa8`, RouterOS 7.25.2, library
driver, default options; linux-x86 under KVM, the arm64 legs under TCG). All three passed, in
8.8, 10.0 and 10.3 min. The windows-x86 leg (`mlag.ps1`, `listen-connect` links, TCG) first
hung in its QEMU install step ([#383](https://github.com/tikoci/quickchr/issues/383)); after the
Chocolatey QEMU pin it passed at `c1174ba` in a 14.3 min job
([run 47008256205](https://github.com/tikoci/quickchr/actions/runs/47008256205)).

| Fault | linux-x86 | linux-arm64 | macos-arm64 | windows-x86 |
|---|---|---|---|---|
| One-way loss, host1 → switch (still down at the end) | 20.1 s | 20.2 s | 20.3 s | 20.1 s |
| …cleared | 19.6 s | 19.8 s | 22.6 s | 19.9 s |
| One-way loss, switch → host1 (still down at the end) | 20.1 s | 20.2 s | 20.3 s | 20.2 s |
| …cleared | 19.4 s | 19.8 s | 20.6 s | 19.6 s |
| Peer link down / back | 0 / 0 s | 0 / 0.4 s | 0.4 / 0.4 s | 0 / 0 s |
| Hung primary, 20 s | 3.2 s | 0 s | 0 s | 3.2 s |
| Reboot of the primary | 3.1 s | 0.7 s | 0.7 s | 3.2 s |

On windows-x86 the script printed, right before the hang and the reboot, that the stream
crossed switch1. The other three legs ran at `263baa8`, before the script printed that: they
sampled the path only before the one-way faults and before power loss. There, linux-x86's
stream crossed switch1 and both arm64 legs' ran through switch2, which fits the hang and the
reboot costing little or nothing on arm64, but a path change between those samples would not
show. The script now prints which way the stream
went before each of those steps, as it does for the power faults.

What the captures (`--capture`) showed for the one-way loss, host1 → switch1 (a run on
7.25.2; switch1's and host1's ends of the cable, aligned on the LACPDUs both saw):

- **The switch keeps forwarding into a member it has expired.** About 3 s into the drop,
  switch1's LACPDUs on the member report it `Expired` and no longer collecting or
  distributing, and host1 defaults the member about 9 s later and moves its own traffic to
  the other cable. Yet for the rest of the drop switch1 kept sending host2's replies down that
  member, where host1 discarded them. That is narrowin's main finding ("an MLAG bond whose
  bond member has no LACP partner keeps forwarding"), here with RouterOS hosts and a one-way
  fault that keeps carrier, which is narrowin's `cable-packet-loss`.
- **Recovery waits for the slow LACP timer.** Once both ends had defaulted the member, both
  stopped sending LACPDUs on it at the fast rate: none crossed the cable for about 30 s. So
  clearing the drop changed nothing until the next LACPDU, about 19 s later in each run. That
  fits 802.1AX, whose periodic machine sends at the slow 30 s rate to a defaulted partner
  (which carries the default long timeout), but it is inferred from the timing. A cable that
  comes back with carrier cost about 3 s instead.
- **A hung primary is not Finding 2's 17–23 s outage on one pair.** With the guest stopped and
  carrier kept, the stream lost 2.5–3.2 s when it crossed the primary, about LACP's timeout
  on the hosts, and nothing when it didn't. narrowin
  reproduces Finding 2 by freezing a node in its two-pair lab, which is #345.
- **Peer-link loss cost nothing here.** Every host bond is dual-attached, and both switches
  kept forwarding on their own members.

**CI, before the #346 steps** (integration.yml dispatched on the branch at `8d2b337`, RouterOS
7.25.2, default options). All four platforms passed:

| Platform | Driver | Accelerator | Time |
|---|---|---|---|
| linux-x86 | library | KVM | 4.0 min |
| linux-arm64 | library | TCG, arm64 CHR | 4.8 min |
| macos-arm64 | library | TCG, arm64 CHR | 4.9 min |
| windows-x86 | `mlag.ps1`, `listen-connect` links | TCG | 7.9 min |

| Fault | Across the four platforms | narrowin Small limit |
|---|---|---|
| Cable down | 0–0.2 s (2.9 s once in an earlier macos-arm64 run) | ≤ 1 s |
| Cable back, on the cable carrying the stream | 2.6–2.9 s | ≤ 4 s |
| Silent member at the switch's end | 2.6–3.1 s | ≤ 4 s |
| …back | 2.6–2.9 s | ≤ 4 s |
| Silent member at host1's end | **still down after 11.2–11.3 s** | ≤ 4 s |
| …back: longest gap (from the step's start, stream already down) | 3.5–5.1 s (5.1 s on macos-arm64, over the limit) | ≤ 4 s |
| …back: first reply after the restore was requested | 2.5–3.5 s | — |
| Power loss on the primary | 0–0.5 s | ≤ 4 s |
| Power back on the primary (probed past readiness) | 0 s | ≤ 4 s |

windows-x86 retried one refused probe connection during power back; it stayed inside the
coverage bound.

To run it there:
`gh workflow run integration.yml --ref <branch> -f platforms=linux-x86,linux-arm64,macos-arm64 -f run-integration=false -f example-filter=mlag`,
and `-f platforms=windows-x86 -f example-filter=mlag-ps1` for the PowerShell driver (one lab per
leg keeps a TCG leg inside the job budget).

**Local, options compared** (one x86 Linux host under KVM, 29 November 2026, with the
script's earlier 5 s ping calls; same faults). `--lacp-strict` was run on 7.26beta7 twice and
`--no-lacp-fallback` on 7.25.2 twice; the default runs were 7.25.2 and 7.26beta7:

| Fault | Default | `--lacp-strict` |
|---|---|---|
| Cable back, on the cable carrying the stream | 2.5–2.6 s | 0–0.1 s |
| Silent member at the switch's end, back | 2.5–2.6 s | 0–0.1 s |
| Silent member at host1's end | **still down at the end of the step** | 2.2–2.6 s |
| …back | 2.9–3.6 s | 0.2 s |

What the runs showed, local and CI together (RouterOS behavior in a VM, not on switch hardware):

- **A member silent at the host's end was not caught without `lacp-strict`.** The switch
  keeps carrier, and `monitor-slaves` shows its member defaulted and not distributing
  (`ATGS--F-`), yet in every run without `lacp-strict` (seven local runs on 7.25.2, one on
  7.26beta7, and every CI run; through either switch) the replies did not reach host1 for
  the rest of the step (11.2–11.3 s in the latest CI run). Once host1's end came back, the first
  reply took 2.5–3.7 s. That matches
  the forum thread's UC9 report (CHR 7.22.3 and 7.24rc3). With
  `lacp-strict=yes min-links=1` on the switches' host bonds the stream came back in 2.2–2.6 s.
  The script reports this step instead of failing on it.
- **A returning member cost about 2.5 s without `lacp-strict` (0.7–2.9 s), and 0–0.1 s with it.** The
  thread reports the same 2.5 s for CHR with spanning tree off and attributes it to RouterOS
  sending on the member before LACP lets it carry traffic; these runs show the gap, not its
  cause.
- **A silent member at the switch's end cost 2.1–3.4 s**, about three missed 1 s LACP
  messages, because host1 never loses carrier. A cable pull with carrier loss cost at most
  0.2 s, except under TCG: 2.0 s once on linux-arm64 and 2.9 s once on macos-arm64.
- **After the primary loses power, the survivor presents a different LACP system ID** (the
  thread's UC5 says this is by design). It changed in every run without
  `--no-lacp-fallback` and stayed the same in both runs with it, and returned when the primary
  came back. Here it cost at most 0.5 s; the thread reports Cisco Catalyst dropping the
  port-channel over it.
- **Power back cost at most 0.9 s,** where the thread's CHR report has 2 to 3 s for a peer
  *reboot* with spanning tree off. A reboot keeps carrier up through the restart; this power
  cycle does not, so the two are not the same fault. The reboot step (#346) cost 0.7–3.2 s:
  2.9–3.2 s in the local runs and on linux-x86 and windows-x86 CI, close to the thread's 2 to
  3 s, and 0.7 s on both arm64 CI legs. The stream crossed the primary on windows-x86, printed
  right before the step; on linux-x86 that it crossed the primary, and on arm64 that it ran
  through switch2, is inferred from earlier path samples.

Not covered, from the thread: spanning tree (RSTP/MSTP with the pair as root is where its
10 to 23 s outages are), access switches or a second MLAG pair below the pair, VRRP on or
behind the peers, and `edge`/`bpdu-guard` settings. A second MLAG pair is #345.

## If you copied only this directory

The script imports quickchr from the repo (`../../src/index.ts`) and helpers from `../lib.ts`.
As an external consumer:

- Replace `../../src/index.ts` with `@tikoci/quickchr` (`bun add @tikoci/quickchr`).
- Copy `../lib.ts` alongside, or inline `runExample`, `exampleMachineName` and `check`.
- The CLI scripts also need `../common.sh` (`mlag.sh`) and `../common.ps1` (`mlag.ps1`); copy
  them alongside.
- The CLI scripts resolve quickchr through `$QUICKCHR` (default: the repo source CLI); set
  `QUICKCHR=quickchr` to use an installed binary.

## Friction found

- ~~No CLI for link state.~~ Resolved by
  [#334](https://github.com/tikoci/quickchr/issues/334): `chr.link("ether2", "down")` and
  `quickchr set <m> --link ether2=down` name the port, and the `--cli` driver uses the CLI.
- **A power cut does not drop the far end's carrier.** On a socket link the neighbors keep
  `link-ok` after `stop()`, so the lab drops their carrier itself to match hardware.
  ([#334](https://github.com/tikoci/quickchr/issues/334))
- ~~No library call creates a named link in a chosen mode.~~ Resolved by
  [#336](https://github.com/tikoci/quickchr/issues/336): with `--socket-mode`, the library
  driver creates the links with `createNamedSocket(link, { mode })` from the package root and
  removes them with `removeNamedSocket()` after the machines; the `--cli` driver still uses
  `quickchr networks sockets create --mode` / `remove`.
- ~~A TCP link does not survive its listener restarting.~~ Resolved for QEMU 8.0 and newer by
  [#356](https://github.com/tikoci/quickchr/issues/356) (research in
  [#337](https://github.com/tikoci/quickchr/issues/337)): quickchr builds `listen-connect` as a
  `-netdev stream` pair whose connector retries. On QEMU 7.2 it still builds the old pair, where
  the restarting end must be the link's connector, so the lab keeps booting switch1 last on
  every QEMU. Booting switch1 first where the connector retries would show that recovery, but
  the example can't tell which pair quickchr built
  ([#381](https://github.com/tikoci/quickchr/issues/381)).
- **Measurement goes through the library.** In `--cli` mode the probes still use `exec()`:
  a CLI process per 100 ms probe would be far too slow, and leave unmeasured time.

## See also

- [`test/lab/mlag-approaches/REPORT.md`](../../test/lab/mlag-approaches/REPORT.md) — this lab
  on 7.24.7 through 7.26beta8, compared with the containerlab suite and the forum's MLAG
  research (#343).
- [`test/lab/mlag-sweep/REPORT.md`](../../test/lab/mlag-sweep/REPORT.md) — three runs per
  cell on the same builds and four option variants, from CI (#380): on 7.24.7 a reboot of the
  primary left the pair broken in 5 of 8 runs.
- [`../cmr/`](../cmr/) — another four-CHR socket-link lab (OSPF and CMR).
- [`../COVERAGE.md`](../COVERAGE.md) — which capability each example grounds.
- [MikroTik MLAG manual](https://manual.mikrotik.com/docs/high-availability-solutions/multi-chassis-link-aggregation-group/)
