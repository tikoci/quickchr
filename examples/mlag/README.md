# `mlag` — an MLAG switch pair and LACP-bonded hosts on socket links

**Status:** ⚠ Lab · manual only · not part of the CI smoke subset (four CHRs)

**Validated against:** RouterOS 7.25.2 and 7.26beta7, x86 CHR under KVM. `--version` runs
another build; `--lacp-strict` needs 7.26beta4+ and `--no-lacp-fallback` 7.25+.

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
(`10.0.10.0/24`). Each machine's `ether1` is a user-mode NIC that only quickchr uses.

`switch1` is the MLAG primary (`mlag-priority=64`; the lower value wins, default 128).

The script checks that the lab came up, then runs ten faults while `host1` pings `host2`
every 100 ms. Each fault reports the longest run of lost pings:

| Fault | How the lab makes it |
|---|---|
| Cable down, cable back (to the primary, then the secondary) | QEMU monitor `set_link … off` on **both** ends of the socket link |
| Silent member at the switch's end: host1 keeps carrier, the switch hears nothing | `set_link … off` on the switch's end only, on the cable host1 sends on |
| Silent member at host1's end: the switch keeps carrier, host1 hears nothing | `set_link … off` on host1's end only, on the cable the replies come back on |
| Power loss on the primary | `stop()` (QEMU power cut), then `set_link off` on the far end of each of its cables |
| Power back on the primary | start it again and give its neighbors carrier; a 100 s window covers boot, `mlag-init-delay` and LACP |

The LACP hash picks a cable per MAC pair on each side, so the path changes from run to run.
Before the silent faults, the script counts packets on host1's two ports during a ping burst
to find the cable its pings leave on and the one the replies come back on, and aims each fault
there. A silent member on a cable the stream does not use costs nothing and shows nothing.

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
  frames over a unix datagram socket, with no Linux bridge in the path, so nothing has to be
  told to pass link-local frames. A Linux bridge keeps the LACP address `01:80:C2:00:00:02` to
  itself unless the port has a per-port `group_fwd_mask` that allows it; the narrowin suite's
  containerlab CHR nodes avoid the bridge with `tc` redirects between the veth and the tap.
- **A CHR port needs to report full duplex, or LACP never starts.** QEMU's virtio-net reports
  no speed and half duplex by default, and RouterOS then gives the bond member LACP key 0. The
  bond never forms. The lab passes
  `-global virtio-net-pci.speed=10000 -global virtio-net-pci.duplex=full` through
  `qemuArgs` / `--qemu-arg`, so every port reports `10Gbps` full duplex. The narrowin suite
  hit the same wall in containerlab
  ([ADR 0008](https://github.com/narrowin/mikrotik-mlag-testsuite/blob/main/docs/adr/0008-labs-need-containerlab-with-native-chr-support-and-the-qemu-wrapper-is-retired.md)).
- **MLAG makes two switches one LACP partner.** The script checks that both of a host's bond
  members report the same `partner-sys-id`.
- **`set_link` only drops carrier on one end.** A socket link has no shared wire, so the far
  end keeps `link-ok`. A cable pull is `set_link` on both ends; one end alone is a silent
  failure that only the LACP timeout can catch.

## Run it

```sh
# Library API:
bun run mlag.ts
bun run mlag.ts --version 7.26beta7   # pin a build
bun run mlag.ts --lacp-strict         # lacp-strict=yes min-links=1 on the switches' host bonds (7.26beta4+)
bun run mlag.ts --no-lacp-fallback    # mlag-lacp-fallback=no on both switches (7.25+)
bun run mlag.ts --keep                # leave the lab running afterwards

# CLI (boots, configures and power-cycles through `quickchr start` / `exec` / `stop`):
sh mlag.sh
# Windows:
pwsh mlag.ps1
```

Expected time: about 3.5 minutes with KVM, most of it the power-back window. Each CHR gets
256 MiB.

## Results

Runs on one x86 Linux host under KVM, 29 November 2026. Gaps are the longest run of lost
100 ms pings, so they are accurate to about 0.1 s. "Default" is three runs: RouterOS 7.25.2
(library), 7.25.2 (CLI driver, with `--no-lacp-fallback`) and 7.26beta7. `--lacp-strict` is
one 7.26beta7 run.

| Fault | Default | `--lacp-strict` | narrowin Small limit |
|---|---|---|---|
| Cable down, either switch | 0 s | 0–0.1 s | ≤ 1 s |
| Cable back, on the cable carrying the stream | 2.5–2.6 s | 0.1 s | ≤ 4 s |
| Cable back, on the other cable | 0 s | 0 s | ≤ 4 s |
| Silent member at the switch's end | 2.3–2.9 s | 2.7 s | ≤ 4 s |
| …back | 2.6 s | 0.1 s | ≤ 4 s |
| Silent member at host1's end | **never recovered** (9 s window) | 2.2 s | ≤ 4 s |
| …back | 3.5–3.6 s | 0.2 s | ≤ 4 s |
| Power loss on the primary | 0 s (0.1–0.3 s when the stream crossed it) | 0.2 s | ≤ 4 s |
| Power back on the primary | 0 s | 0 s | ≤ 4 s |

What the runs showed (RouterOS behavior in a VM, not on switch hardware):

- **A silent member at the host's end is never caught without `lacp-strict`.** The switch
  keeps carrier, its LACP times out and `monitor-slaves` shows the member defaulted and not
  distributing (`ATGS--F-`), yet the replies never reach host1 until the link comes back. This
  is the forum thread's UC9 report (CHR 7.22.3 and 7.24rc3), reproduced on 7.25.2 and
  7.26beta7. With `lacp-strict=yes min-links=1` on the switches' host bonds, the stream came
  back in 2.2 s. The script reports this step instead of failing on it.
- **A returning member costs about 2.5 s without `lacp-strict`,** as the thread reports for
  CHR with spanning tree off ("RouterOS sends on it before LACP lets it carry traffic"). With
  `lacp-strict` it cost 0.1–0.2 s.
- **A silent member at the switch's end costs about 3 s**: three missed 1 s LACP messages,
  because host1 never loses carrier. A cable pull with carrier loss costs nothing.
- **After the primary loses power, the survivor presents its own LACP system ID** (thread
  UC5: by design). Every default run changed both hosts' partner ID; both
  `--no-lacp-fallback` runs kept it. The ID returned when the primary came back. On this lab
  the change cost at most 0.3 s; the thread reports Cisco Catalyst dropping the port-channel
  over it.
- **Power back cost nothing,** where the thread's CHR report has 2 to 3 s for a peer
  *reboot* with spanning tree off. A reboot keeps carrier up through the restart; this power
  cycle does not.

Not covered, from the thread: spanning tree (RSTP/MSTP with the pair as root is where its
10 to 23 s outages are), access switches or a second MLAG pair below the pair, VRRP on or
behind the peers, peer-link loss, and `edge`/`bpdu-guard` settings.

## If you copied only this directory

The script imports quickchr from the repo (`../../src/index.ts`) and helpers from `../lib.ts`.
As an external consumer:

- Replace `../../src/index.ts` with `@tikoci/quickchr` (`bun add @tikoci/quickchr`).
- Copy `../lib.ts` alongside, or inline `runExample`, `exampleMachineName` and `check`.
- The CLI scripts resolve quickchr through `$QUICKCHR` (default: the repo source CLI); set
  `QUICKCHR=quickchr` to use an installed binary.

## Friction found

- **No CLI for link state.** A cable pull needs the QEMU monitor, which only the library
  exposes (`monitor("set_link net1 off")`), so the `--cli` driver still uses the library for
  cable faults. The caller also has to know that `ether<N>` is netdev `net<N-1>`.
- **A restarted machine needs a new handle.** The handle from the first boot keeps the old
  QEMU PID, so the lab looks machines up by name after the power-back step and for teardown.
- **NIC speed and duplex go through a raw QEMU passthrough.** `-global` works because it
  sets defaults for every `virtio-net-pci` device; quickchr has no per-NIC option.
- **A power cut does not drop the far end's carrier.** On a socket link the neighbors keep
  `link-ok` after `stop()`, so the lab drops their carrier itself to match hardware.

## See also

- [`../cmr/`](../cmr/) — another four-CHR socket-link lab (OSPF and CMR).
- [`../COVERAGE.md`](../COVERAGE.md) — which capability each example grounds.
- [MikroTik MLAG manual](https://manual.mikrotik.com/docs/high-availability-solutions/multi-chassis-link-aggregation-group/)
