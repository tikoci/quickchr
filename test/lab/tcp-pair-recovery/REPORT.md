# TCP pair recovery: `-netdev stream` with `reconnect-ms`

Issue: [#337](https://github.com/tikoci/quickchr/issues/337). Can a TCP named pair (`listen-connect`)
survive either end restarting, without a daemon and without restarting the surviving VM?

## Verdict

**YES on the connector side, with QEMU 9.2 or newer: recovery depends only on the connector.** A
connector built as `-netdev stream,server=off,…,reconnect-ms=200` reattached to a restarted
listener with its QEMU process unchanged. The guests exchanged frames again within milliseconds
of the restarted machine's REST coming up. Today's legacy connector (`socket,connect=`) never
does: it stays disconnected for good. The listener's backend doesn't matter. A stream connector
recovers against a legacy listener too, and a legacy connector fails against a stream listener.

So `listen-connect` can switch its connector, and its listener with it, to `stream` behind the
existing persisted mode, chosen by QEMU version. It needs no new mode, no registry change, no
daemon, and no device-layout change.

Three related findings:

- **A dead TCP pair is not loss of carrier.** While its peer was gone, the survivor's `ether2`
  stayed `running` on both backends. The guest sees silence, not a link going down. That's the
  same as today, and why `examples/mlag` drops the far end's carrier itself.
- **A manual `set_link off` survives a reconnect.** The stream backend reattaching doesn't
  override a fault quickchr applied (#334).
- **Today's legacy listener binds every interface.** `listen=:<port>` listens on `0.0.0.0`, not
  loopback, so a TCP named link can be reached from the local network (see "Listener bind
  address").

## Setup

| | |
| --- | --- |
| Local host | one x86_64 Linux host (8 cores), KVM, QEMU 11.1.2, Bun 1.4.5 |
| Guest | CHR 7.25.2 x86, 256 MiB; `ether2` is the pair, built with `qemuArgs` (`-netdev …` + `-device virtio-net-pci,netdev=lab,mac=…,speed=10000,duplex=full`), so quickchr's own NIC builder isn't involved |
| Harness | `mechanics.ts` (bare QEMUs: `-machine none`, no guest, TCP monitors) and `guest.ts` (two CHRs) in this directory |
| CI | `lab.yml` job `tcp-pair-recovery` — see "CI" |
| Date | 2026-12-01 |

The two netdev shapes compared:

| | listener (slot 0) | connector (slot 1) |
| --- | --- | --- |
| legacy (today) | `socket,id=…,listen=:<port>` | `socket,id=…,connect=127.0.0.1:<port>` |
| stream (candidate) | `stream,id=…,server=on,addr.type=inet,addr.host=127.0.0.1,addr.port=<port>` | `stream,id=…,server=off,addr.type=inet,addr.host=127.0.0.1,addr.port=<port>,reconnect-ms=200` |

## Results

### QEMU mechanics (`mechanics.ts`)

Bare QEMUs, no guest. A connection is judged from QEMU's own `info network` text. A connected
stream end shows its peer's address (`tcp:127.0.0.1:47301`); a disconnected client shows
`connecting` and a disconnected server `listening`. A connected legacy end shows
`socket: connect to …` or `socket: connection from …`; a disconnected one shows nothing. Times are
from starting the restarted end until the connector reported connected, polled every 100 ms,
3 restarts each (QEMU 11.1.2):

| Pair (listener ↔ connector) | listener first | listener restarts (connector QEMU kept) | connector restarts (listener kept) | connector starts 3 s before the listener |
| --- | --- | --- | --- | --- |
| stream ↔ stream | 148 ms | 326, 326, 325 ms | 143, 143, 143 ms | connects 326 ms after the listener |
| legacy ↔ legacy | 143 ms | **never** | 143, 143, 144 ms | **never** |
| legacy listener ↔ stream connector | 142 ms | 327, 326, 326 ms | 142, 143, 143 ms | 325 ms |
| stream listener ↔ legacy connector | 142 ms | **never** | 142, 141, 143 ms | **never** |

`reconnect-ms=200` puts a restarted listener's peer back in about 0.33 s. A connector that
restarts reconnects at once on either backend, which matches #333's experience.

### Guest proof (`guest.ts`)

Two CHRs, `10.96.0.1` ↔ `10.96.0.2` on `ether2`. "Proof" is 5 pings from the survivor plus 32 s
of the survivor's NIC captured with `filter-dump` (a run-time filter). It must hold the peer's ICMP
replies and its neighbor-discovery frames, which RouterOS sends about every 30 s. Local run
`local-2`: exit 0, no unexpected results, nothing left over.

| | stream | legacy |
| --- | --- | --- |
| baseline | 5/5 pings; 5 ICMP replies and 7 discovery frames from the peer | 5/5; 5 and 7 |
| listener restarts | connector's QEMU PID unchanged; first ping **5 ms** after the listener's REST was ready; proof 5/5 pings, 5 replies, 7 discovery frames | **no ping in 60 s** after the listener was ready; connector's QEMU PID unchanged |
| connector restarts | listener's QEMU PID unchanged; first ping 22 ms after ready; proof 5/5, 5 replies, 8 discovery frames | (restarting the connector is what restores a dead legacy link: first ping 18 ms after ready) |
| survivor's `ether2` while its peer is stopped | `running` | `running` |

### Carrier and manual faults (stream)

| Step | survivor (`C`) `ether2` | ping C → L |
| --- | --- | --- |
| `set_link lab off` on C | `running: false` | — |
| L restarts and reattaches (8 s after L ready) | still `running: false` | 0/3 |
| `set_link lab on` on C | `running: true` | first reply after 1.5 s |

The stream backend reattaching left C's manual fault in place, consistent with QEMU keeping link
state on the NIC rather than the connection. Combined with the previous table: a TCP link going dead is invisible as
carrier, and a manual fault is not undone by a reconnect. `link()` (#334) behaves the same over
a stream pair as over a legacy one.

### Version boundary

| QEMU | stream client `reconnect-ms=200` | stream client `reconnect=1` (the old seconds form) |
| --- | --- | --- |
| 11.1.2 (local) | accepted | **rejected**: `Parameter 'reconnect' is unexpected` |
| 8.2 (ubuntu-24.04) | _pending CI_ | _pending CI_ |

QEMU's QAPI dates `reconnect-ms` to 9.2, and current QEMU no longer accepts `reconnect=` at all.
So the spelling must be chosen by version, and a QEMU without `reconnect-ms` keeps the legacy
backend (no recovery, as today).

### Listener bind address

| netdev | listens on |
| --- | --- |
| legacy `socket,listen=:<port>` (quickchr today) | **`0.0.0.0:<port>`** (`ss --listening --tcp --numeric`, QEMU 11.1.2) |
| legacy `socket,listen=127.0.0.1:<port>` | loopback; `guest.ts` ran its legacy pair this way, and frames flowed |
| stream `server=on,addr.host=127.0.0.1` | loopback |

A legacy listener accepts exactly one peer. Bound to every interface, another host on the network
can connect first, or after the real peer drops, and exchange frames with the guest.

## Registry audit (for the implementation)

Read from `src/lib/quickchr.ts` and `src/lib/socket-registry.ts` at `e1ceff8`:

- **Claim:** `registerSocketMembers()` joins each named link before networks resolve
  (`registerAndResolveNetworks()`), taking the first free endpoint slot. Slot 0 listens, slot 1
  connects.
- **Release:** every path that ends a machine's run gives its slot back:
  - `stop()` (`finalizeStoppedState`), `remove()`, `clean()`;
  - a foreground QEMU exiting;
  - a failed launch (`unpersistedSocketClaim`);
  - after #351, removing a half-created machine.
- **A restart keeps its role.** A machine that restarts while its peer runs gets the only free
  slot, its own, so a restarted listener comes back as the listener. Roles can swap only when
  both ends were stopped and come back in the other order. With a stream connector that is
  harmless, because a connector may start first.
- **Mixed versions.** The registry persists the mode (`listen-connect`), not the backend. Picking
  the backend at resolve time by QEMU version therefore needs no state change, and machines from
  an older quickchr keep working:
  - a new stream connector against an old legacy listener recovers;
  - an old legacy connector against a new stream listener behaves exactly as today.
- **Auto-created links** are deleted when their last member leaves (`removeSocketMember`). Nothing
  here changes that.

## Recommendation (for maintainer approval)

1. **Replace the backend under the existing `listen-connect` mode, by QEMU version.**
   - QEMU ≥ 9.2: listener `stream,server=on,addr.host=127.0.0.1`, connector
     `stream,server=off,…,reconnect-ms=200`.
   - Older: today's legacy pair, with the listener bound to `127.0.0.1`.

   No new mode, no persisted change, no device-layout change (#257).
2. **Bind the legacy listener to loopback now** (`listen=127.0.0.1:<port>`), independent of the
   above. One line, and it removes the network exposure for QEMU versions that keep the legacy
   backend.
3. **Keep the "connector restarts" boot order in `examples/mlag`** until the new backend ships,
   then remove it there and in `qemu.instructions.md`.
4. **Document** that a dead pair doesn't drop carrier and that a manual fault survives a reconnect.

## CI

_Pending: lab.yml run [46549626357](https://github.com/tikoci/quickchr/actions/runs/46549626357)._

## Not covered

- An older QEMU between 8.2 and 9.2. The 8.2 data point is the CI leg.
- `stream` over AF_UNIX for named links. socket_vmnet already uses it on macOS (`qemu.instructions.md`); the issue scopes this to TCP.
- More than two members: a TCP pair stays a pair; N-way segments are #167.

## Reproduce

```sh
bun run test/lab/tcp-pair-recovery/mechanics.ts --restarts 3      # bare QEMUs, about 2 min
bun run test/lab/tcp-pair-recovery/guest.ts --version 7.25.2      # two CHRs, about 12 min
```

Each probe stops and awaits its QEMU processes, and `guest.ts` removes its machines, including on
SIGINT/SIGTERM.
