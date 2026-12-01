# TCP pair recovery: `-netdev stream` with `reconnect-ms`

Issue: [#337](https://github.com/tikoci/quickchr/issues/337). Can a TCP named pair (`listen-connect`)
survive either end restarting, without a daemon and without restarting the surviving VM?

## Verdict

**YES on every QEMU build tested (8.2.2 to 11.1.3), and recovery depends only on the
connector.** A connector built as `-netdev stream,server=off,…` with a reconnect option
reattached to a restarted listener with its QEMU process unchanged. Where each part was
measured:

- **Connection, bare QEMU** (`mechanics.ts`): QEMU 8.2.2 and 10.2.1 on Linux, 11.1.3 on macOS
  arm64, 11.1.0 on Windows, 11.1.2 locally. With `reconnect-ms=200` (10.2.1 and 11.x) both ends
  reported the connection 0.1–0.3 s after the restarted listener's monitor first answered. With
  `reconnect=1` (8.2.2) it took 0.8–1.4 s, since that option retries in whole seconds.
- **Frames, two CHRs** (`guest.ts`): Linux (KVM, QEMU 11.1.2) and Windows (TCG, 11.1.0) only.
  After the restarted listener's `start()` returned (its REST answering, 14 s after the start
  on Linux and 24 s on Windows), the survivor's first ping was answered 5 ms later on Linux and
  35 ms later on Windows.
- **Version bands** (8.0–9.1 take `reconnect=`, 9.2+ take `reconnect-ms`, 10.2 removed
  `reconnect=`) come from QEMU's schema; only the builds above were run.

Today's legacy connector (`socket,connect=`) never reattaches: it stays disconnected for good.
At the connection level the listener's backend doesn't matter: a stream connector reported a
connection to a restarted legacy listener too, and a legacy connector never did to a stream
one. Frames over such a mixed pair were not tested; that they flow is an expectation, not a
measurement.

So `listen-connect` can switch its connector, and its listener with it, to `stream` behind the
existing persisted mode. The reconnect spelling is chosen by QEMU version: QEMU 10.2 removed
`reconnect=`, and QEMU before 9.2 lacks `reconnect-ms`. It needs no new mode, no registry change,
no daemon, and no device-layout change.

Three related findings:

- **A dead TCP pair is not loss of carrier.** While its peer was gone, the survivor's `ether2`
  stayed `running` on both backends (guest probe, Linux and Windows). The guest sees silence, not a link going down. That's the
  same as today, and why `examples/mlag` drops the far end's carrier itself.
- **A manual `set_link off` survives a reconnect.** The stream backend reattaching didn't
  override a fault applied to the connector's NIC (#334). Only that case was run: a fault on a
  listener, or on a legacy backend, is expected to behave the same but was not tested.
- **Today's legacy listener binds every interface.** `listen=:<port>` listens on `0.0.0.0`, not
  loopback, so a TCP named link can be reached from the local network (see "Listener bind
  address").

## Setup

| | |
| --- | --- |
| Local host | one x86_64 Linux host (8 cores), KVM, QEMU 11.1.2, Bun 1.4.5 |
| CI | ubuntu-24.04 (QEMU 8.2.2), ubuntu-latest (10.2.1), macos-latest (11.1.3, arm64), windows-latest (11.1.0) |
| Guest | CHR 7.25.2 x86, 256 MiB; `ether2` is the pair, built with `qemuArgs` (`-netdev …` + `-device virtio-net-pci,netdev=lab,mac=…,speed=10000,duplex=full`), so quickchr's own NIC builder isn't involved |
| Harness | `mechanics.ts` (bare QEMUs: `-machine none`, no guest, TCP monitors) and `guest.ts` (two CHRs) in this directory |
| Date | 2026-12-01 |

The two netdev shapes compared:

| | listener (slot 0) | connector (slot 1) |
| --- | --- | --- |
| legacy (today) | `socket,id=…,listen=:<port>` | `socket,id=…,connect=127.0.0.1:<port>` |
| stream (candidate) | `stream,id=…,server=on,addr.type=inet,addr.host=127.0.0.1,addr.port=<port>` | `stream,id=…,server=off,addr.type=inet,addr.host=127.0.0.1,addr.port=<port>,reconnect-ms=200` |

## Results

### QEMU mechanics (`mechanics.ts`)

Bare QEMUs, no guest. A connection is judged from QEMU's own `info network` text **at both ends**:

- a connected stream end shows its peer's address (`tcp:127.0.0.1:47301`). A disconnected one
  shows `connecting` (client) or `listening` (server) on 10.2.1 and 11.x; on 8.2.2 it shows
  nothing, and a client started before any listener shows `connection error`;
- a connected legacy end shows `socket: connect to …` or `socket: connection from …`, and a
  disconnected one shows nothing.

Both ends count because one alone can mislead: on Windows a legacy connector shows `socket: connect
to …` while its connect is still pending, before any listener exists. Times run from when the
started or restarted QEMU's monitor first answers until both ends report the connection, polled
about every 0.1 s, 3 restarts each. They measure QEMU reconnecting, not guest traffic. Final CI run
[46579731054](https://github.com/tikoci/quickchr/actions/runs/46579731054) (the fail-closed probe at `4305c06`):

| Pair (listener ↔ connector) | ubuntu-24.04, QEMU 8.2.2 (`reconnect=1`) | ubuntu-latest, 10.2.1 | macos-latest, 11.1.3 | windows-latest, 11.1.0 |
| --- | --- | --- | --- | --- |
| **stream ↔ stream**, listener restarts | 995, 814, 811 ms | 265, 264, 264 ms | 218, 109, 212 ms | 104, 105, 103 ms |
| stream ↔ stream, connector restarts | 82 ms each | 82–83 ms | 1–5 ms | 1–2 ms |
| stream ↔ stream, connector starts 3 s first | 811 ms | 82 ms | 109 ms | 103 ms |
| **legacy ↔ legacy**, listener restarts | **never** | **never** | **never** | **never** |
| legacy ↔ legacy, connector restarts | 82 ms each | 82 ms each | 1–2 ms | 1 ms each |
| legacy ↔ legacy, connector starts first | **never** | **never** | **never** | **never** |
| legacy listener ↔ stream connector, listener restarts | 1356, 811, 810 ms | 264 ms each | 213–215 ms | 103–104 ms |
| stream listener ↔ legacy connector, listener restarts | **never** | **never** | **never** | **never** |

In every "listener restarts" row the connector's QEMU process was the same before and after. The
pattern is the same on every OS and QEMU build run. A connector with a reconnect option
reconnects, whatever the listener runs. A legacy connector never does. The 8.2 times are whole-second retries.

### Guest proof (`guest.ts`)

Two CHRs, `10.96.0.1` ↔ `10.96.0.2` on `ether2`. "Proof" is 5 pings from the survivor plus 32 s
of the survivor's NIC captured with `filter-dump` (a run-time filter). It must hold the peer's ICMP
replies and its neighbor-discovery frames, which RouterOS sends about every 30 s. Local run
`local-4` (KVM, the fail-closed probe at `4305c06`): exit 0, no unexpected results, nothing left
over. An earlier run of the first probe (`local-2`) gave the same results. The legacy "never" is
49 pings that ran and got no reply, and a connector restart then restored the link. The
windows-latest legs (TCG) agreed; see "CI".

| | stream | legacy |
| --- | --- | --- |
| baseline | 5/5 pings; 5 ICMP replies and 7 discovery frames from the peer | 5/5; 5 and 7 |
| listener restarts | connector's QEMU PID unchanged; first ping **5 ms** after the listener's REST was ready; proof 5/5 pings, 5 replies, 7 discovery frames | **no ping in 60 s** after the listener was ready; connector's QEMU PID unchanged |
| connector restarts | listener's QEMU PID unchanged; first ping 16 ms after ready; proof 5/5, 5 replies, 8 discovery frames | (restarting the connector is what restores a dead legacy link: first ping 16 ms after ready) |
| survivor's `ether2` while its peer is stopped | `running` | `running` |

### Carrier and manual faults (stream)

| Step | survivor (`C`) `ether2` | ping C → L |
| --- | --- | --- |
| `set_link lab off` on C | `running: false` | — |
| L restarts and reattaches (8 s after L ready) | still `running: false` | 0/3 |
| `set_link lab on` on C | `running: true` | first reply after 1.5 s |

The stream backend reattaching left C's manual fault in place, consistent with QEMU keeping link
state on the NIC rather than the connection. Combined with the previous table: a TCP link going
dead is invisible as carrier, and a fault on the connector's NIC is not undone by a reconnect.
Faults on the listener's NIC, and on a legacy pair, were not run; QEMU keeping link state on
the NIC predicts the same, so `link()` (#334) is expected, not shown, to behave the same on
every backend.

### Version boundary

QEMU's own schema (`qapi/net.json`, `NetdevStreamOptions`, at each release tag), and what the CI
legs accepted:

| QEMU | `stream` netdev | `reconnect=<seconds>` | `reconnect-ms=<ms>` | measured |
| --- | --- | --- | --- | --- |
| 7.2 | yes | — | — | not run |
| 8.0–9.1 | yes | yes | — | 8.2.2: `reconnect-ms` rejected (`Parameter 'reconnect-ms' is unexpected`), `reconnect=1` accepted and recovers |
| 9.2–10.1 | yes | yes | yes | not run |
| 10.2+ | yes | **removed** | yes | 10.2.1, 11.1.0–11.1.3: `reconnect=` rejected (`Parameter 'reconnect' is unexpected`), `reconnect-ms` accepted |

So the spelling has to be chosen by version: `reconnect-ms` from 9.2, `reconnect` from 8.0 to 9.1.
QEMU 7.2's stream netdev can't reconnect at all, so 7.2 keeps the legacy backend, with no
recovery, as today.

### Listener bind address

| netdev | listens on |
| --- | --- |
| legacy `socket,listen=:<port>` (quickchr today) | **every interface**: `0.0.0.0` on Linux (`ss`) and Windows (`netstat`), `*` on macOS (`netstat`), on every QEMU run |
| legacy `socket,listen=127.0.0.1:<port>` | loopback; `guest.ts` ran its legacy pair this way, and frames flowed |
| stream `server=on,addr.host=127.0.0.1` | loopback |

A legacy listener accepts a new peer whenever it has none, as the "connector restarts" rows show.
Bound to every interface, another host on the network can connect while the real peer is down and
become the guest's L2 neighbor on that link. quickchr's own connector always connects to
`127.0.0.1`, so a loopback bind loses nothing.

## Registry audit (for the implementation)

Read from `src/lib/quickchr.ts` and `src/lib/socket-registry.ts` at `e1ceff8`:

- **Claim:** `registerSocketMembers()` joins each named link before networks resolve
  (`registerAndResolveNetworks()`), taking the first free endpoint slot. Slot 0 listens, slot 1
  connects.
- **Release:** these paths give a machine's slot back:
  - `stop()` (`finalizeStoppedState`), `remove()`, `clean()`;
  - a foreground QEMU exiting;
  - a failed launch (`unpersistedSocketClaim`);
  - after #351, removing a half-created machine.

  One doesn't: a background QEMU that dies on its own is only noticed by a status refresh
  (`markMachineStopped()`), which marks the machine stopped but keeps its slot claim. The
  machine's next start takes the same slot back (it is still listed as the holder), and its
  `stop()`/`remove()` releases it, but until then the slot is held for it.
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
   - QEMU 8.0–9.1: the same, with `reconnect=1` on the connector.
   - QEMU 7.2: today's legacy pair, with the listener bound to `127.0.0.1`.

   No new mode, no persisted change, no device-layout change (#257).
2. **Bind the legacy listener to loopback now** (`listen=127.0.0.1:<port>`), independent of the
   above. One line, and it removes the network exposure for QEMU versions that keep the legacy
   backend.
3. **Keep the "connector restarts" boot order in `examples/mlag`** until the new backend ships.
   After that it is needed only where quickchr still builds the legacy pair (QEMU 7.2, or a
   version it can't read), so the example and `qemu.instructions.md` should keep it for that
   fallback rather than drop it.
4. **Document** that a dead pair doesn't drop carrier and that a manual fault survives a reconnect.

## CI

Four dispatches of the `lab.yml` job `tcp-pair-recovery`. All legs passed, and every guest proof
ended with nothing left over.

- **[46549626357](https://github.com/tikoci/quickchr/actions/runs/46549626357)** found two probe
  bugs, both fixed:
  - **Windows false positive:** it judged connections from the connector alone, so a pending
    Windows legacy connect read as connected.
  - **QEMU 8.2:** it gave the stream client `reconnect-ms`, which QEMU 8.2 rejects.
- **[46551489685](https://github.com/tikoci/quickchr/actions/runs/46551489685)** found a third,
  also fixed. On ubuntu-latest one QEMU never answered its fixed monitor port, and the probe
  recorded that as "never connects". Ports now come from the OS, and a QEMU that doesn't answer
  its monitor fails the run.
- **[46553437944](https://github.com/tikoci/quickchr/actions/runs/46553437944)** (probe at
  `06a8e90`): no harness failures on any leg, and the same pattern as the final run.
- **[46579731054](https://github.com/tikoci/quickchr/actions/runs/46579731054)** (final, the
  fail-closed probe at `4305c06`, after review): no failures on any leg, and nothing left over.
  Its mechanics are the table above. Here a baseline that never connects, a listener that
  failed to bind, or any unexpected outcome would have failed the leg, and a QEMU still running
  after the probe would have failed the job.

The Windows guest proof (TCG, QEMU 11.1.0, CHR 7.25.2) gave the same result in all four runs. In
the final one:

| | stream | legacy |
| --- | --- | --- |
| baseline | 5/5 pings; 5 ICMP replies, 7 discovery frames from the peer | same |
| listener restarts | connector's QEMU PID unchanged; first ping 35 ms after the listener's REST was ready (24 s after the start); proof 5/5, 5 replies, 7 discovery frames | no reply in 60 s: 49 pings ran, none answered; connector's QEMU PID unchanged |
| connector restarts | listener's QEMU PID unchanged; first ping 199 ms after ready; proof 5/5, 5 replies, 8 discovery frames | (restores the dead link: first ping 106 ms after ready) |
| survivor's `ether2` while its peer is stopped | `running` | `running` |
| manual `set_link off` across a reconnect | kept (0/3 pings); `set_link on` restored traffic in 1.55 s | — |

## Not covered

- QEMU 7.2, and 9.2–10.1. Their behaviour is from the schema; 8.2.2, 10.2.1, 11.1.0, 11.1.2 and
  11.1.3 were run.
- Guest frames on macOS, on QEMU 8.x and on 10.2.1: only the bare-QEMU connection was measured
  there.
- Frames over a mixed pair (legacy listener with a stream connector, or the reverse).
- A manual fault on the listener's NIC, or on a legacy pair.
- `stream` over AF_UNIX for named links. socket_vmnet already uses it on macOS (`qemu.instructions.md`); the issue scopes this to TCP.
- More than two members: a TCP pair stays a pair; N-way segments are #167.

## Reproduce

```sh
bun run test/lab/tcp-pair-recovery/mechanics.ts --restarts 3      # bare QEMUs, about 2 min
bun run test/lab/tcp-pair-recovery/guest.ts --version 7.25.2      # two CHRs, about 12 min
```

Each probe stops and awaits its QEMU processes, and `guest.ts` removes its machines, including on
SIGINT/SIGTERM.
