---
applyTo: "src/lib/qemu.ts,src/lib/channels.ts,src/lib/platform.ts"
---

# QEMU Domain Knowledge

## ARM64 CHR (qemu-system-aarch64)

- Machine: `-M virt`
- UEFI firmware: two pflash drives (unit=0 code readonly raw, unit=1 vars writable)
- Firmware lookup (`findEfiFirmware`): the fixed install paths first; when none
  exists, the data dirs the arm64 QEMU itself reports with `-L help` (`-L` dirs
  first), checking `<dir>/edk2-aarch64-code.fd` and the distro layouts under
  `<dir>/..` (`AAVMF/`, `edk2/aarch64/`, …). Code and vars come from one layout
  of one dir (a half-present layout is skipped).
  This finds firmware for a QEMU under another prefix, or one relocated by a
  wrapper that adds `-L` (app-t3code's `labs` payload, #254).
- **Vars pflash MUST be qcow2** (`efi-vars.qcow2`, built via `qemu-img convert`) —
  QEMU refuses `savevm`/`loadvm` while ANY writable block device is non-qcow2
  ("Device 'pflash1' is writable but does not support snapshots"), which silently
  broke all arm64 snapshots (#31, `test/lab/arm64-rollback/REPORT.md`). Legacy raw
  `efi-vars.fd` is migrated in place at next launch (NVRAM preserved).
- Disk: `-drive file=...,format=raw,if=none,id=drive0 -device virtio-blk-pci,drive=drive0,addr=0x04`
  (fixed slot; see "PCI slot layout" below)
- **NEVER use `if=virtio`** on virt — it maps to MMIO, causing silent boot failures
- CPU: `-cpu host` when using HVF, `-cpu cortex-a710` for TCG
- pflash virtual sizes must match the code ROM (pad/truncate the raw stage before converting)

## x86 CHR (qemu-system-x86_64)

- Machine: `-M pc`
- No firmware needed (SeaBIOS built in)
- Disk: same `virtio-blk-pci` at a fixed slot as arm64. Not `if=virtio`: on `pc` it maps to
  PCI, but QEMU places it after every explicit `-device`, so NICs move it (#257). Only
  machines created before the PCI layout still get `if=virtio`.
- QGA available via `virtio-serial-pci` + `virtserialport`
- **Two separate guest gates** (grounded on 7.25.2, x86, 2026-11-27):
  - QGA answers only under KVM. Under HVF and TCG, QEMU presents the port but
    the guest never opens it. Which guest-side check RouterOS uses is not
    known; faking the KVM CPUID vendor (`hv-vendor-id`) did not help
    (`docs/qga-x86-macos-qemu10-investigation.md`).
  - CHR's cloud-init followed the SMBIOS **type 0 BIOS vendor** in one A/B
    test. With `--qemu-arg=-smbios --qemu-arg=type=0,vendor=Google`, about
    10 s after DHCP CHR sent `GET http://169.254.169.254/computeMetadata/v1/instance/hostname`
    and then `…/instance/attributes/startup-script`, with
    `Metadata-Flavor: Google`. It set the identity to the hostname (logged
    with an empty user), then ran the startup script, which is plain
    RouterOS script, as the `virtualization` user. With QEMU's default
    vendor it made no request. User-mode networking NATs the request to the
    host's `169.254.169.254:80`. QGA still answered with `vendor=Google`.
    Only `Google` was tried; other vendors, every-boot vs first-boot and
    arm64 are open in #325.
- **Duplicate `-M` merges, last-wins** (measured on QEMU 11.1.2 — do not
  re-derive): `-M pc -M pc,pcspk-audiodev=cap` is accepted, qtree shows
  `audiodev = "cap"` on `isa-pcspk`, and conflicting machine props resolve to
  the last occurrence. This is what lets `--qemu-arg` passthrough (#213) go
  last with no machine-prop merging code — quickchr keeps emitting `-M pc`.

## NIC option ROM (#327)

Machines created since #327 record `nicOptionRom: false`, and `buildQemuArgs()`
emits `-global virtio-net-pci.romfile=` (`nicOptionRomArgs()`) before the NICs. No
NIC loads iPXE's `efi-virtio.rom`, so `ipxe-qemu` isn't needed and x86 SeaBIOS has no
network boot entry.

- Never put `romfile=` on the `-device` itself (`deviceArgs()`): a per-device property
  beats every `-global`, so `--qemu-arg=-global --qemu-arg=virtio-net-pci.romfile=efi-virtio.rom`
  could no longer restore the ROM. That passthrough is the only way back; there is no flag.
- The `-global` misses `virtio-net-pci-transitional`/`-non-transitional` (separate types);
  a `--qemu-arg` NIC of those types needs its own `romfile=`.
- The snapshot rule is one-way (QEMU 11.1.2). A snapshot saved **with** the ROM fails to
  load without it (`Unknown ramblock "…/virtio-net-pci.rom"`). A snapshot saved without
  the ROM loads with it. So **machines with no `nicOptionRom`** keep the ROM for their
  lifetime, and a snapshot saved under a `--qemu-arg` that restores the ROM needs that
  override at load. Check monitor responses with `monitorReportedError()`: `loadvm` puts
  the reason first and `Error:` second.
- Raw QEMU in tests and labs that adds its own `virtio-net-pci` should pass `romfile=` so
  it doesn't need `ipxe-qemu` either.
- arm64 network boot comes from EDK2, not the ROM, and needs an RNG-capable CPU. TCG's
  `cortex-a710` has none, so there's no network boot today. See DESIGN.md decision 14
  before changing the arm64 `-cpu`.

## PCI slot layout (#257)

`src/lib/pci-layout.ts` owns the table; `buildQemuArgs()` applies it when the machine
has `pciLayout: 1` in machine.json, which every machine created since #257 records.
Every device quickchr adds has a fixed `addr=` on the root bus. QEMU picks no slot itself:

| Slot | Device |
|---|---|
| `0x00`–`0x02` | QEMU's own (x86 `pc`: host bridge, PIIX, VGA) |
| `0x03` | QGA `virtio-serial-pci` (x86; free on arm64) |
| `0x04` | boot disk |
| `0x05`–`0x0c` | extra disks 1–8 (`MAX_EXTRA_DISKS`) |
| `0x0d`–`0x1c` | NICs 1–16 in `networks` order (`MAX_NIC_COUNT`) |
| `0x1d`, `0x1f` | unassigned by quickchr; usable by `--qemu-arg` devices on `pc` and `virt` (a q35 override already has its LPC at `0x1f`, and USB at `0x1d` when enabled) |
| `0x1e` | reserved for a user-added PCI bridge (`PCI_SLOT_BRIDGE`); quickchr adds none |

- The NIC `addr=` is appended in `buildNetworkArgs()` (`pinNicSlot`), not in
  `deviceArgs()`, because resolved netdev args don't know their NIC's position.
- The counts are checked before any side effect: on creation, before storage admission
  (`assertStartOptionsFitPciLayout`, on the call's own copy of the device lists); before
  a stopped machine is launched, under the lock and before disks, endpoints or a receive
  change are saved (`assertMachineFitsPciLayout`, which catches a hand-edited
  machine.json); and in both dry runs. A running machine is returned as it is, unchecked.
- **Machines with no `pciLayout`** keep QEMU's placement (`pushLegacyDiskArgs`, no
  `addr=` on NICs or QGA) for their lifetime, with no count limit. Moving them would
  rename their extra disks once, and VM snapshots taken under the old addresses would
  not load (QEMU identifies saved VirtIO devices by PCI path). Recreate to get the layout.
- A new layout (for example disks behind a bridge at `0x1e`) is a new
  `PCI_LAYOUT_VERSION`; an unknown version is refused at launch (`STATE_ERROR`).

Grounding, CHR 7.25.1 (x86 KVM, QEMU 11.1.2; arm64 TCG), one persistent boot disk
booted under successive layouts:

- **RouterOS names a disk by its PCI address.** The first address it sees becomes `pcie1`,
  each new address gets the next index, and old entries stay in `/disk` with no size. Moving
  a disk therefore always renames it, and never back to an index it had before.
- **With `-drive if=virtio` (x86 before #257)**, adding a NIC moved the data disk from slot
  6 to 7, and RouterOS named it `pcie2` instead of `pcie1`.
- **With layout 1** (CHR 7.25.2, 2026-12-03: x86 KVM, and arm64 TCG on an x86 host),
  adding or removing NICs leaves disk names alone, and adding a disk leaves ether names and
  MACs alone (`test/integration/disk-pci-slots.test.ts`; on x86 the same test failed while
  a restart still used the old argv). QGA answers at `0x03`. A `--qemu-arg`
  `pci-bridge,addr=0x1e` boots alongside it, and `info pci` shows the table as written.
  A VM snapshot (`savevm`, qcow2 boot disk, two extra disks) taken under layout 1 loads
  into a restarted QEMU on both arches, with every device at the same slot.

## Acceleration

0. An explicit override (`--accel` flag > `QUICKCHR_ACCEL` env > `accel` in `quickchr.env`) other than `auto` → used verbatim, **skipping every check below**
1. Linux + matching host/guest arch + /dev/kvm writable → `kvm`
2. macOS + `kern.hv_support=1` + **physical x86_64 host + x86 guest** → `hvf`
3. Fallback → `tcg` (software emulation, use `tb-size=256`)

macOS **arm64 guests never auto-select HVF** — see the Apple Silicon note below.

> **macOS HVF — host/guest arch determines acceleration:**
> - **x86_64 host (Intel Mac)**: `qemu-system-x86_64` uses HVF for x86 CHR — native virtualization, not Rosetta. `qemu-system-aarch64` falls back to `accel=tcg` for ARM64 CHR (cross-arch software emulation).
> - **arm64 host (Apple Silicon)**: `qemu-system-aarch64` must use `accel=tcg` for ARM64 CHR, **not HVF** — current arm64 CHR images require a 32-bit ARM userspace (the appended initramfs `/init` is `ELF 32-bit LSB ARM, EABI5`) and no Apple CPU implements AArch32 at any exception level, so an HVF guest panics at t≈0.076 s with `No working init found`. HVF passes the hardware `ID_AA64PFR0_EL1` straight through, so **no `-cpu` model changes this** and no QEMU version fixes it; the restore signal is a future AArch64-only CHR image, not a host or QEMU property. See DESIGN.md #10 and `docs/m4-hvf-arm64-investigation.md` (quickchr#97). `qemu-system-x86_64` for x86 CHR must also use `accel=tcg` (x86 software emulation on ARM). **Rosetta2 does not help**: it translates QEMU's *process binary* to run natively on arm64 but cannot provide hardware acceleration for x86 *guest instructions* inside QEMU. CHR images also have known conflicts with Apple's Virtualization Framework (separate from QEMU HVF), making QEMU the only reliable hypervisor for CHR on any Mac.
>
> Cross-arch TCG (guest arch ≠ host arch) is significantly slower than native KVM/HVF. Do not assume any specific timing — measure with your target config. The per-probe HTTP timeout in boot-wait loops is often the critical factor, not total poll duration.

## Networking

- User mode: `-netdev user,id=net0,hostfwd=...`
- Socket (inter-VM L2): `-netdev dgram,id=net1,local.type=unix,local.path=...,remote.type=unix,remote.path=...` (default), or `-netdev socket,id=net1,listen=127.0.0.1:4001` / `connect=127.0.0.1:4001` (loopback; a bare `listen=:port` binds every interface, #355), or `-netdev socket,id=net1,mcast=230.0.0.1:4001,localaddr=127.0.0.1` (always loopback — without `localaddr=` the group rides the LAN NIC, #409)
- socket_vmnet (macOS, preferred): `-netdev stream,id=net0,server=off,addr.type=unix,addr.path=<socket>[,reconnect-ms=1000]` — QEMU (7.2+) connects to the daemon socket itself; no `socket_vmnet_client` wrapper, any number of such NICs per VM. `reconnect-ms` needs 9.2+ (the seconds-based `reconnect` is removed in current QEMU). A missing socket does not fail QEMU at startup, so check the daemon before spawning. Daemon runs as root, QEMU runs unprivileged
- vmnet-shared (macOS, fallback): `-netdev vmnet-shared,id=net0` — requires entire QEMU as root
- vmnet-bridged (macOS, fallback): `-netdev vmnet-bridged,id=net0,ifname=en0` — requires root
- TAP (Linux): `-netdev tap,id=net0,ifname=tap-chr0,script=no,downscript=no` — pre-created user-owned TAP

**Resolution order for `--add-network shared`:** socket_vmnet daemon → vmnet-shared (root) → error
**Resolution order for `--add-network bridged:<iface>`:** socket_vmnet bridged → vmnet-bridged (root) → error

### Every inter-VM L2 transport fails silently — pick by which silence we can see

Measured on QEMU 11.1.1 (macOS Intel). Do not re-derive these from the QEMU docs; the
docs do not say any of it.

| | `mcast` | `listen-connect` | `dgram` over unix |
|---|---|---|---|
| start order | any | either end first (QEMU 8.0+); listener first (7.2) | either end first |
| host port | multicast group | TCP port | none |
| UDP syscalls | yes | no | no |
| machines | any | 2 | 2 |
| failure is visible to quickchr | **no** | yes | yes |

- **`connect=` to a dead port is not an error.** QEMU runs on, logs nothing, exits
  non-zero never, and does not retry when the listener appears later. Starting the
  connector first means the link never forms, in silence. This is the legacy
  `listen-connect` backend, which quickchr now emits only on QEMU 7.2 or an unreadable
  version (#356); on 8.0+ the connector is a retrying `-netdev stream` (below).
- **`listen=` accepts exactly one peer** and keeps the listening socket open, so a
  third member's TCP connect succeeds at the kernel level and then receives nothing.
- **A duplicate `dgram` `local.path` silently steals the link.** The second QEMU
  unlinks the first's socket and binds its own — the inode changes, both processes
  stay alive, neither logs anything.
- **`sun_path` is 104 bytes** (macOS; 108 on Linux), and the usable length depends on
  QEMU's code path (QEMU 11.1.1, macOS, #454). `-netdev dgram` `local.path`/`remote.path`
  takes at most **103** bytes; 104 fails at spawn with `UNIX socket path '...' is too long`.
  A `-chardev socket,server=on` path (monitor/serial/qga) binds at 104 and fails at 110
  with `Path must be less than 104 bytes`. quickchr checks dgram endpoints when the link
  is created, so the error names the data dir. Machine chardev sockets are not checked
  yet (#455).
- **`mcast` is broken on macOS** (QEMU binds its socket to the group address and macOS refuses every `sendto()` from it, `EADDRNOTAVAIL`; #409 — not the missing `SO_REUSEPORT` once blamed) and wherever UDP is
  blocked. Interfaces up, addresses assigned, 100% loss, nothing logged anywhere — and
  quickchr cannot detect it, because the failure lives in the host kernel and, for a
  sandboxed guest, is per-process.
- **`mcast` does not start on Windows, so quickchr refuses it there.** QEMU binds the
  socket to the group address, which Winsock refuses: `-netdev socket,…,mcast=230.0.0.1:4000:
  can't bind ip=230.0.0.1 to socket: Unknown error`, and QEMU exits (windows-latest, QEMU
  11.1.0, #338's lab). The bind comes before `localaddr=` is read, so #409's loopback pin
  changes nothing. Refused at three points (#344): `createNamedSocket()` / `networks
  sockets create --mode mcast` and `add()` / a fresh `start()` (and the CLI's fresh
  `--dry-run`) with an mcast NIC throw `INVALID_NETWORK` before anything is written or
  fetched (`add()` checks again after the channel lookup, in case a shared registry
  changed meanwhile); resolution at launch of a machine already saved with an mcast NIC,
  and qemu.ts's fallback netdev path, throw `NETWORK_UNAVAILABLE` before spawn, as for
  `dgram`. One host-OS seam, `mcastHostPlatform()` in
  `socket-registry.ts`, which the unit preload pins to Linux.
- **`mcast` works on Linux only.** Windows is refused (above); macOS starts and carries
  nothing (warned at create, cannot be detected).
- **An `mcast` member hears its own frames.** QEMU sets `IP_MULTICAST_LOOP=1` so that
  several QEMUs on one host can share a group, and the sender gets each frame back too: a
  capture of the guest's inbound frames holds its own requests (ubuntu-latest, QEMU 10.2.1,
  #338's lab). What RouterOS makes of its own MAC arriving on a port wasn't tested.

That asymmetry is the whole basis of the default: `dgram`/`listen-connect` failures are
member count and endpoint occupancy, both already in the registry, so they can be
refused before spawn. See DESIGN.md "A named socket says what it is".

### virtio-net speed and duplex: RouterOS LACP needs them set

virtio-net leaves speed and duplex unspecified unless `speed=`/`duplex=` are set on the
device. RouterOS (7.25.2, 7.26beta7) then shows the port with no `rate` and
`full-duplex: no` in `/interface/ethernet/monitor`, and an 802.3ad bond gives that member
LACP key 0: the bond never forms. With speed 10000 and duplex full, every port reports
`10Gbps` full duplex and LACP negotiates over named socket links (`dgram` and
`listen-connect`). The narrowin MLAG suite hit the same thing with containerlab's CHR nodes.

quickchr emits both per NIC, from `NetworkConfig.speed`/`.duplex`, in `deviceArgs()` (#335).
They're opt-in, and an omitted one emits nothing, so QEMU's default stands. On QEMU, speed
is `int32` (−1 = unknown, which is the default) and duplex is exactly `half`/`full`. Each
one is independent in the guest (7.25.2, `test/integration/nic-properties.test.ts`):

| NIC gets | RouterOS `rate` | `full-duplex` |
|---|---|---|
| neither | (none) | `false` |
| `speed=1000,duplex=full` / `speed=10000,duplex=full` | `1Gbps` / `10Gbps` | `true` |
| `speed=1000,duplex=half` | `1Gbps` | `false` |
| `speed=10000` only | `10Gbps` | `false` |
| `duplex=full` only | (none) | `true` |

A per-device property beats `-global virtio-net-pci.*` whatever the argv order, and
`-global` still fills any property the device omits (QEMU 11.1.2, `info qtree`). The
`qemuArgs` passthrough therefore can't override a NIC that sets its own value.

### `set_link` is one NIC, one end, one QEMU run

HMP `set_link <netdev> off|on` changes carrier on that QEMU's own NIC only. On a named socket
link (`dgram` and `listen-connect`) the far end keeps `running=yes`: a one-ended `off` is a
silent member, and a cable pull is `off` on both machines. RouterOS sees `running=no` with the
port still `disabled=no`. A new QEMU process starts every NIC up, and repeating a state is
accepted. A successful `set_link` answers with nothing; an unknown id answers
`Error: Device '<id>' not found` (QEMU 11.1.2, 7.25.2, `test/integration/link-state.test.ts`).
quickchr exposes it by port name as `link()` / `set --link` (#334).

### Pausing a guest: monitor `stop` keeps carrier, stops the clock, backs up the peer

HMP `stop` holds the vCPUs; QEMU, its monitor and QGA, and every NIC's carrier stay up,
so a link peer sees a hung box, not a cable pull. Grounded on Linux/KVM, RouterOS
7.25.2, QEMU 11.1.2 (#364); quickchr exposes it as `pause()` / `quickchr pause` (#375).

- **The guest clock stops with it (KVM).** Uptime excludes the pause and the guest
  clock falls behind by its length (51 s after a 50 s pause) until NTP corrects it.
  No RouterOS reboot at 20, 30, 50 or 60 s, including a 30 s pause straight after
  boot (#375).
- **HVF (x86, Intel Mac, QEMU 11.1.1): the first `stop` after a boot does not freeze
  guest time.** On the first `cont` the guest sees the whole pause at once: 3 and
  10 s were harmless, 20 and 30 s made the kernel fail and RouterOS reboot in the
  same QEMU process (same PID, `kernel failure in previous boot`). Every later
  `stop` in that boot froze the clock like KVM. Suspected: the TSC keeps counting
  across the first stop under HVF and the jump trips the soft-lockup limit;
  unconfirmed. Not tested on Apple Silicon/TCG. Follow-up: #377.
- **SIGSTOP of QEMU is a different fault.** Guest time jumps forward on SIGCONT, and
  with RouterOS's default `/system/watchdog watchdog-timer=yes` a 20 s SIGSTOP rebooted
  RouterOS (`kernel failure in previous boot`); 5 s did not, nor did 20 s with
  `watchdog-timer=no`. SIGSTOP also freezes the monitor and QGA.
- **Backpressure reaches the peer on both socket transports.** The peer's NIC toward
  the paused VM stops transmitting once the socket buffer fills: about 100 frames on
  `dgram` (unix datagram), about 2 MB on `listen-connect` (TCP). The peer's guest then
  drops at its queue (`tx-queue-drop`). Its monitor (~2 ms), QGA and other links keep
  working. After `cont` the backlog (328 frames on dgram, 1574 on TCP in the probe)
  arrives within 0.6 s.
- **The paused VM's own channels stay up, its guest does not answer.** The monitor
  works throughout, and the QGA chardev socket (QEMU's) still accepts a connection,
  but the agent inside the guest cannot reply, so a QGA call waits out its timeout.
  quickchr refuses guest requests on a paused machine instead (`MACHINE_PAUSED`).
- **A failed `loadvm` leaves the VM held** (`paused (restore-vm)`); quickchr's
  `snapshot.load()` resumes it with `cont` only if the guest was running before.
- **`system_reset` keeps the process and its sockets.** Same PID, every socket link
  kept, RouterOS ready again in 12–23 s on KVM. A reset of a held guest (`stop`, or
  `-S`) leaves it in `paused (prelaunch)`; `cont` boots it.

### Seeing a guest reset and its ports open, from QEMU

For a lab that must act at the moment a guest reboots (`test/lab/mlag-stp`, #432), add a QMP
socket (`qemuArgs: ["-qmp", "unix:<path>,server=on,wait=off"]`):

- The `RESET` event fires when RouterOS resets the machine: 1.4 s after
  `:execute {:delay 1s; /system/reboot}` on 7.26rc4 under KVM. It can fire twice.
- `query-rx-filter` shows each NIC's `multicast-table`. It is empty after a reset and fills when
  RouterOS opens the port, about 6 s later there.
- **Never read `info virtio-status` (HMP) or `x-query-virtio-status` (QMP) on a CHR's virtio-net.**
  Either one killed QEMU 11.1.2 (SIGSEGV and SIGABRT, the latter in `visit_type_VirtioDeviceFeatures`), and
  the VM with it.

### `filter-dump`: a pcap of one NIC, from QEMU

`-object filter-dump,id=<id>,netdev=net<N>,file=<path>[,maxlen=…][,queue=…][,status=on|off]`
writes every frame crossing that netdev to a libpcap file (Ethernet linktype). Grounded on
QEMU 11.1.2 (Linux), 10.2.1 (ubuntu-latest), 11.1.3 (macos-latest) and 11.1.0
(windows-latest) on `dgram`, `listen-connect`, `mcast` and `user` netdevs (not `stream` or
`tap`); on Windows only `listen-connect` and `user`, since `dgram` doesn't exist there and
`mcast` is refused (below). `test/lab/filter-dump/REPORT.md` has the runs.

- **It can be switched at run time**: `object_add filter-dump,…` / `object_del <id>`, or a
  filter created at boot and toggled with `qom-set /objects/<id> status on|off`.
- **`queue=` is named from the netdev's side**: `rx` holds the guest's *outgoing* frames
  and `tx` the frames delivered *to* the guest. The default `all` has both.
- **A NIC that is down (`set_link off`) captures nothing, in either direction.** QEMU drops
  the frame before its filters see it. Capture a silent member from its far end.
- **A capture shows what the NIC handed to the backend, not what arrived.** On a failing
  `mcast` segment each end captured only its own frames. On a working one each member also
  captures its own frames coming back (IP_MULTICAST_LOOP, below), so a source MAC isn't a
  direction there; the `queue=` is.
- **Timestamps have µs resolution and the wrong base.** From `net/dump.c`: a record's time is
  `QEMU_CLOCK_VIRTUAL` (µs since VM start, frozen while paused) plus `start_ts`, whole
  seconds, set when the filter is created from `mktime()` of the guest RTC's UTC date with
  daylight saving off. So a filter is ahead of host time by the host's *standard-time* UTC
  offset (PST and PDT alike: 8 h). A filter added with `object_add` shares the boot filter's
  virtual clock but takes its own `start_ts`, so it is a further whole number of seconds off:
  the wall time between the two filters' creation, including any time paused (with the
  default RTC, which follows the host clock). Align captures on frames they share, not on
  their timestamps.
- **`TZ=UTC` in QEMU's environment removes the UTC offset on Linux, macOS and Windows**
  (#338 R1, lab run 46650718836: runners moved to US Pacific, pcap − host 8 h − 0.5…0.9 s
  without it, −0.1…−0.9 s with it). `mktime()` reads only QEMU's own environment, so
  quickchr sets it on every spawn (`qemuEnv()` in `qemu.ts`).
- **Every paused span puts a boot filter behind host time by its length, and `loadvm`
  rewinds it** (#338 R2, probe phase `clock`; local KVM, and TCG on ubuntu-latest,
  windows-latest and macos-latest (arm64), all agreeing within 50 ms). A frozen start (`-S` until `cont`) is behind by the
  time from QEMU's start to `cont`; a 20 s monitor `stop`/`cont` moved it −20.0 s; `savevm`
  moved it by its own duration (−0.2 to −1.4 s); `loadvm` restores the virtual clock saved
  with the snapshot, moving it by the time since the save (about −21 s for a 20.8 s gap),
  and the file's times step backwards once there. `start_ts` is fixed at creation, so
  nothing corrects this short of re-creating the filter (`object_add` at `cont` would
  align a frozen start's, and truncate its file). quickchr documents it as a limit.
- **The file is opened with `O_TRUNC` when the filter is created**, `status=off` or not, so a
  filter re-created on the next boot (stored `qemuArgs`) erases the last capture. quickchr's
  `capture` NIC option (#338) avoids it: each launch first creates a new file exclusively
  (`<port>-<stamp>.pcap`, `-2`, … on a clash) and passes that path, with the comma doubled,
  as `-object filter-dump,id=cap<N>,netdev=net<N>,file=…[,status=off]` next to the NIC.
  `chr.capture()` switches it with `qom-set /objects/cap<N> status on|off` and never
  `object_add`s one.
- **Cost is per frame**: one `writev()` per frame on QEMU's main loop. For a bulk download
  through `user` networking, a full-frame capture cost about 10 % of throughput on
  ubuntu-latest and windows-latest and about 37 % on macos-latest (TCG, two small runs each),
  and far more writing to btrfs on a local host (see the report). Lab traffic rates weren't
  measured.

### Impairing a link with QEMU netfilters: what exists and what it does

QEMU has no netem. No netdev (`user`, `socket`, `dgram`, `stream`, `tap`) has a delay,
loss or rate option, and no netfilter draws a random number. What the filters can do,
from `net/filter*.c` (QEMU master and 11.1.2) and `test/lab/link-impairment/REPORT.md`
(11.1.2, KVM, CHR 7.25.2, `dgram` link):

- **Every netfilter shares `netdev`, `queue`, `status`, `position`, `insert`.** `queue` and
  `status` are read per frame, so `qom-set /objects/<id> queue rx|tx|all` and
  `… status on|off` take effect at once (measured). `position`/`insert` only matter when
  the filter is created. Filters refuse a vhost or multiqueue netdev.
- **`filter-buffer interval=<µs>` is a free-running timer, not a delay.** Every tick flushes
  everything held, so a frame waits until the next tick: anywhere in (0, interval], decided
  by phase, not at random. Request/response traffic locks to the timer: with `queue=rx` and
  100 ms, ping RTT p50 was 99.9 ms. With `queue=all` on one NIC, a reply that comes back
  inside the same tick waits for the next one, so RTT lands between one and two intervals
  (20 ms: 30–41 ms; 100 ms: 110–201 ms, p50 200). `qom-set … interval` is immediate from
  QEMU 11.0 (before: from the next tick); `status off` and `object_del` flush. Its only
  drop is incidental (a 10 000-frame queue, and a purge when the next hop can't take a
  flush).
- **`filter-redirector` with only `outdev=<null chardev>` is a one-direction blackhole.**
  `chardev-add null,id=sink` then `object_add filter-redirector,id=bh,netdev=netN,queue=rx,outdev=sink`
  drops every frame the guest sends on that NIC (`queue=tx`: every frame delivered to it).
  The guest and its peer keep carrier (`running=yes` on both ends), unlike `set_link off`,
  and QEMU logs nothing. `status` and `queue` switch it at run time. It is 100 % or nothing.
  Give each filter its own `null` chardev with a unique id: QEMU 11.1.2 refuses a second
  redirector on a chardev already in use. One port's both-ways blackhole needs only one
  filter and sink (`queue=all`). quickchr exposes it as `fault()` / `set --fault` (#369):
  `chardev-add null,id=fault<N>-sink`, then
  `object_add filter-redirector,id=fault<N>,netdev=net<N>,queue=rx|tx|all,outdev=fault<N>-sink,position=head`,
  with direction changes done by `qom-set /objects/fault<N> queue …`, and clearing by
  `object_del` and then `chardev-remove`.
- **HMP replies for the filter and chardev commands** (QEMU 11.1.2): success is an empty
  reply for `chardev-add`, `object_add`, `qom-set`, `object_del` and `chardev-remove`.
  Refusals are one `Error: …` line: a duplicate id is `attempt to add duplicate property
  '<id>' to object (type 'container')` (chardevs and objects have separate namespaces);
  an unknown netdev is `Parameter 'netdev' expects a network backend id`; removing a
  chardev a filter still uses is `Chardev '<id>' is busy`; a missing one is `Chardev
  '<id>' not found` or `object '<id>' not found`. `qom-get /objects/<id> queue` prints the
  value as JSON (`"rx"`), or `Device '/objects/<id>' not found`. `qom-list /objects`
  and `qom-list /chardevs` print `<id> (child<filter-redirector>)` /
  `<id> (child<chardev-null>)` lines. `info network` prints every property of each filter
  under its netdev's `filters:` line (`  - fault1: type=filter-redirector,vnet_hdr_support=false,indev=,outdev=fault1-sink,position=head,status=on,insert=behind,netdev=net1,queue=all`),
  so one command reads every port's state at one instant. quickchr's `fault()` and
  `faults()` use it: one monitor command can't interleave with commands from another
  connection, though a batch of several commands from another connection can be seen
  half-applied.
- **Filter order: the head is the wire side.** QEMU walks a netdev's filters head to tail
  for frames delivered to the guest and tail to head for frames the guest sends.
  `info network` lists each netdev's filters in chain order, with `position=` and
  `queue=`. Filters from `-object` exist before any `object_add`, which appends at the tail
  unless given `position=head` (or `position=id=<filter>,insert=before|behind`). Measured
  with a boot `filter-dump` and an `object_add`ed `position=head` blackhole on one NIC
  (QEMU 11.1.2, KVM, CHR 7.25.2): the capture held the LACPDUs the guest sent into an
  egress drop, and none of the peer's under an ingress drop
  (`test/integration/link-fault.test.ts`).
- **Windows: the monitor stopped answering after a raw `status off` on a live redirector.**
  On windows-latest (QEMU 11.1.0, TCG, `listen-connect` links, two CHRs with an LACP bond),
  `qom-set /objects/fault2 status off` on a `queue=all` blackhole succeeded, and so did the
  next monitor session. The connection after that was accepted but got no prompt within
  5 s, nor within 30 s, in 3 of 3 runs (46782987405, 46784568862, 46795212755). The same
  runs passed when the drop was lifted with `object_del`. A probe on an idle CHR with no
  traffic on the link saw no hang, including after `status off` (102 connections, all
  under 10 ms; run 46794639948). The mechanism is unknown. quickchr never sets `status`
  on its fault filters, and `link-fault.test.ts` skips this step on Windows.
- **`info network` doesn't show carrier.** After `set_link <id> off` its netdev line is
  unchanged (QEMU 11.1.2), so HMP has no read-back for link state.
- **A `filter-redirector` loop is QEMU's only per-frame hook.** `outdev` writes each frame to
  a socket chardev (4-byte big-endian length + frame, the `stream` netdev framing) and
  consumes it; `indev` reads frames back and sends them on from the filter's position. Use
  one redirector per direction: with `queue=all`, `indev` injects each frame into *both*
  directions. The process on the other end decides drop, delay and rate. Its hazards are
  QEMU's, not the process's:
  - **The write is synchronous on QEMU's main loop.** A process that stops reading blocks
    QEMU once the socket buffer is full: the monitor stops answering (no prompt) and the
    guest's sends fail with `No buffer space available`.
  - **A process that exits cuts the link.** The write fails, the frame is dropped, and QEMU
    logs `filter redirector send failed(Operation not permitted)` per frame (the errno is
    wrong: `strerror(-(-1))`). Chardevs added with `reconnect-ms` reconnect to a process
    restarted on the same path, and the loop works again **from QEMU 11.0**
    (commit `5193528b9f`). Before that, the redirector drops its `indev` read handler when
    the chardev closes and never re-arms it, so frames go out and never come back (Ubuntu's
    10.2.1). Without `reconnect-ms`, the chardevs stay `disconnected` until removed.
  - The stall froze the monitor on Linux (unix chardev) and Windows (TCP chardev; Windows'
    loopback buffers are small). Linux loopback TCP had not filled after 8 s.
- **`filter-mirror` copies and can't change the original**; `filter-rewriter` (COLO TCP
  sequence fix-ups) and `filter-replay` (`-icount` record/replay) pass frames unchanged
  outside their modes; `colo-compare` releases a held packet only on a match or a COLO
  checkpoint, so outside COLO it never releases.
- **virtio-net `tx=timer` is a boot-time egress batcher.** With `-global virtio-net-pci.tx=timer`
  and `x-txtimer=<ns>`, the first frame after idle waits exactly `x-txtimer` (20 ms →
  RTT 20.8 ms) and frames queued meanwhile leave with it; `x-txburst=N` caps the NIC at N
  frames per `x-txtimer` (1 per 40 ms → 283 kbit/s UDP). Egress only, `x-` (unstable), and
  `qom-set` is refused after realize. `-global` reaches every virtio-net-pci that doesn't set
  the property, including ether1.

### `listen-connect` is a reconnecting `stream` pair on QEMU 8.0+ (#356)

quickchr picks the netdev behind a named `listen-connect` link by QEMU version, in
`listenConnectNetdev()` (`network.ts`). The persisted mode, slots and port don't change.

| QEMU | listener (slot 0) | connector (slot 1) |
| --- | --- | --- |
| 9.2+ | `stream,server=on,addr.type=inet,addr.host=127.0.0.1,addr.port=<p>` | same, `server=off,reconnect-ms=200` |
| 8.0–9.1 | same | same, `server=off,reconnect=1` |
| 7.2, older, or unreadable | `socket,listen=127.0.0.1:<p>` | `socket,connect=127.0.0.1:<p>` |

On the stream pair either end may start first, and either may restart while the other keeps
running: the connector reattaches with its QEMU unchanged. On the legacy pair a restarted
connector reconnects to a live listener, but a restarted *listener* strands its connector for
good (`connect=` never retries), so the restarting end must be that link's connector (join it
last), and the listener must be up before the connector starts. A retrying stream client with
no peer writes nothing to stderr or `qemu.log` (checked on QEMU 11.1.2).

**A stream listener binds asynchronously; a failed bind leaves QEMU running until the guest
transmits, then QEMU segfaults.** A port already in use exits a legacy `socket,listen=` at
startup; a stream listener records the failure in `info network` and QEMU carries on. But
`net_stream_server_listening()` returns on the error before it sets the NIC's `link_down`
(only the success path does), and no channel exists, so the first frame the guest or its
firmware sends on that NIC calls `qio_channel_writev(NULL)`: SIGSEGV in
`qio_channel_writev_full` ← `net_stream_data_receive` (`net_stream_receive` on 8.x), with
nothing written to `qemu.log`. Same code on 8.2.2, 10.2.1, 11.1.2 and master (read from
source; crash reproduced on Linux 11.1.2, x86_64 KVM and aarch64 TCG with UEFI). When it
crashes is guest timing: on CI's x86_64 KVM (10.2.1) around 6–7 s after the spawn, sometimes
after the post-spawn check has read `error:`; on CI's linux arm64 (8.2.2, TCG, UEFI) before
the check's first `info network` read returned, after which it only ever saw a refused monitor
(run 46686607433; with the exit check, those starts fail in ~3.3 s against ~1.7 s on x86_64,
run 46719901481).

So quickchr checks the port before every spawn (`assertStreamListenPortsFree`), and after
every background spawn (first launch, the hardware-accel retry, the device-mode power cycle;
`spawnCheckedQemu()`) polls `info network` for up to 10 s, stopping QEMU on a failure or if
the listener never settles. A QEMU that has exited by then is reported at once
(`streamListenerExitFailure()`): QEMU being gone, the port is probed again, and a port still in
use gives the same "QEMU could not listen on 127.0.0.1:<port>" error as an `error:` status,
with the exit signal and anything this spawn wrote to `qemu.log`. A test that needs a QEMU to
outlive a failed check can't use a real failed bind for it. This also covers death during
`spawnQemu()`'s initial 1.5 s wait: `QemuEarlyExitError` retains the child context for the
listener diagnosis. If no listener port is occupied, the original startup error is rethrown.
The status text changed in QEMU
9.0 (`net/stream.c`):

| QEMU | binding | bound, no peer | failed | connected |
| --- | --- | --- | --- | --- |
| 9.0+ | `initializing` | `listening` | `error: <detail>` | peer address |
| 8.x | (empty) | (empty) | `connection error` | peer address |

On 8.x an empty status can't tell binding from bound, so it counts as bound; spawnQemu()'s 1.5 s
early-exit wait comes first, so the check is best effort there (a bind delayed past it that then
fails is missed). A foreground spawn blocks until QEMU exits and gets the pre-spawn check only.
On a failed check quickchr stops QEMU and waits for it to exit before marking the machine stopped
(`spawnCheckedQemu()`).

Measured by `test/lab/tcp-pair-recovery/` (bare-QEMU connections on QEMU 8.2.2 and 10.2.1 on
Linux, 11.1.3 on macOS, 11.1.0 on Windows; guest frames on Linux 11.1.2 and Windows 11.1.0):

- **Only the connector decides recovery.** A `-netdev stream,server=off,…` connector with a
  reconnect option reattaches to a restarted listener with its own QEMU unchanged. QEMU reports
  the connection whether the listener is `stream,server=on` or legacy `socket,listen=`; frames
  were proven only for a stream pair, where the survivor's first ping after the restarted
  listener's `start()` returned was answered within 5 ms (Linux) and 35 ms (Windows). A legacy
  `connect=` connector never reattaches, to either kind of listener.
- **The reconnect spelling depends on the QEMU version** (schema, `qapi/net.json`):
  `reconnect=<s>` from 8.0, `reconnect-ms=<ms>` from 9.2, and `reconnect=` removed in 10.2.
  Each is rejected at start with `Parameter '…' is unexpected` where it doesn't exist (seen on
  8.2.2, 10.2.1 and 11.x). 7.2's stream netdev has neither.
- **A dead TCP pair is not loss of carrier.** While its peer is stopped, the survivor's port stays
  `running` on either backend: the guest sees silence. A manual `set_link off` on the connector's
  NIC survives the listener reconnecting (the only fault case run).
- **`socket,listen=:<port>` binds every interface** (`0.0.0.0`, or `*` on macOS), not loopback.
  quickchr's connector always uses `127.0.0.1`, so `listen=127.0.0.1:<port>` loses nothing.

### Named socket endpoints are slots, never derived from live membership

`registerSocketMembers()` runs *before* `resolveAllNetworks()`, so a resolver asking
"am I the first member?" always gets no. That is exactly how `listen-connect` shipped
as a guaranteed dead link: `entry.members.length === 0` was never true, every member
resolved to `connect=`, and nobody listened.

The role lives in `SocketEntry.endpoints` — index is the endpoint, value is the machine
holding it. Slot 0 listens (`listen-connect`) or is endpoint A (`dgram`). Two
consequences worth keeping:

- The first machine to start must name its peer's socket path before that peer exists,
  and a slot number is the only thing both ends can agree on in advance.
- A machine that stops and starts keeps its slot, instead of coming back as a second
  connector and killing the link.

### NIC MACs Are Assigned at Creation and Never Changed

Every NIC gets a locally-administered MAC (`02:` + five octets of SHA-256 over
machine name + NIC index), persisted in `machine.json`. Without it QEMU hands every
guest the same `52:54:00:12:34:56` sequence and two machines on one L2 segment
collide — see DESIGN.md "NIC MAC Addresses" for why that reads as a RouterOS bug.

**Never change a MAC on a machine that has already booted.** RouterOS ties its
persisted interface identity to the address; a new MAC orphans the `ether1` holding
the DHCP client, the guest gets no IP, and you land in the half-open hostfwd state
below from a different cause. Verified by A/B on a live CHR (7.24.2 x86, HVF): same
disk boots with its original MAC, fails with a changed one (36 probe-timeouts over
178 s, all forwarded ports `dropped`), boots again once restored.

So `assignMacs()` is called only where a machine is created, and skips any NIC that
already has an address. Machines created before MACs existed keep QEMU's defaults
and must be recreated. `deviceArgs()` in `network.ts` is the only place a NIC
`-device` is emitted, including from `qemu.ts`'s fallback path — keep it that way.

### SLiRP hostfwd Requires a Guest IP

SLiRP `hostfwd` forwards connections to a specific guest IP (default `10.0.2.15`).
**Without that IP on the guest interface, hostfwd creates half-open connections:**
the host-side TCP connect succeeds (SLiRP accepts immediately) but the guest never
receives data. HTTP requests hang until the per-probe timeout — not ECONNREFUSED.

This means SLiRP **must** be on ether1 (RouterOS auto-creates DHCP client only on ether1;
SLiRP's built-in DHCP assigns 10.0.2.15). Multi-NIC configs: `user` first, then
shared/bridged/socket. Shared/bridged on ether2+ needs a manual DHCP client added via
REST after boot.

**TCG hazard:** Half-open connections burn the full per-probe HTTP timeout on every
`waitForBoot` probe. Under TCG where TCP round-trips are slow, this compounds badly.
Lab evidence: `test/lab/slirp-hostfwd/`.

### Reading `info usernet` — the only host-side view of the guest

The QEMU monitor's `info usernet` prints slirp's forwarding table plus live
connections. It is the **only** host-side instrument that separates "nothing is
listening" from "the packets are being silently dropped" — a host-side TCP connect
reads "accepting" in both cases (see the hostfwd note above). Measured on a healthy
7.21.5 CHR (x86/HVF), four probes per condition:

| guest condition | rows for that guest port |
|---|---|
| serving (e.g. `www` enabled) | `TIME_WAIT` / `ESTABLISHED` / `FIN_WAIT_*` |
| nothing listening (service disabled) | **none at all** — the guest RSTs and slirp discards the entry |
| silently dropped (`action=drop`) | `TCP[SYN_SENT]`, persisting |

Row format — the bracketed state can contain a space, so parse it as "anything but
`]`" (UDP rows carry a TTL):

```text
  Protocol[State]    FD  Source Address  Port   Dest. Address  Port RecvQ SendQ
  TCP[HOST_FORWARD]  21               *  9170       10.0.2.15    80     0     0
  TCP[SYN_SENT]     103       127.0.0.1  9100       10.0.2.15    80     0     0
  UDP[223 sec]      168       10.0.2.15  5678 255.255.255.255  5678     0     0
```

That last row is a useful positive: MNDP broadcasting *from* `10.0.2.15` proves the
guest holds its DHCP lease. `SYN_SENT` does **not** say *where* the drop happens —
a guest that received every SYN and dropped it itself looks identical from the
host. Localizing that needs a guest-side counter; see `src/lib/guest-snapshot.ts`
and `.github/instructions/provisioning.instructions.md`. Implementation:
`parseUsernetTable()` / `classifyForwardedPorts()` in `src/lib/diagnostics.ts`.

### Guest→host UDP via the gateway (no hostfwd)

SLIRP's gateway `10.0.2.2` **is the host** from inside the guest. A datagram the
guest sends to `10.0.2.2:<port>` is relayed to a host process bound on loopback
`<port>` — **no `hostfwd`, no extra NIC**. This is the general form of the TZSP path
(`ChrInstance.hostGatewayIp` / `captureInterface`; the old `tzspGatewayIp` alias
was removed in 0.5.0, #186); it also covers remote syslog,
NetFlow, and a guest server replying to the gateway.

**The host socket must be left unconnected** (`recvfrom`, not `connect`): SLIRP
re-emits the datagram from a rewritten loopback source (`127.0.0.1:<ephemeral>`,
not the guest's `10.0.2.15`), so a connected socket filters it out. Lab evidence:
`test/lab/gateway-udp/REPORT.md`; recipe: `docs/networking-recipes.md`. For
host→guest (incl. dynamic/range ports) use `hostfwd` (`--forward`/`extraPorts`,
range form `name:hostStart-hostEnd[:guestStart-guestEnd][/proto]`).

## Process model — QEMU outlives its parent by design

`spawnQemu()` detaches QEMU deliberately when `background: true` (`src/lib/qemu.ts`), with
`detached: true` on both platforms — `Bun.spawn` on POSIX, `node:child_process` on Windows.
That is the point: `quickchr start` must return while the VM keeps running.

**`unref()` is not detachment** (#159). It covers only a *voluntary* parent exit — QEMU is
orphaned and adopted by init/launchd — and leaves QEMU in the caller's **process group**, where
a group signal reaches it: Ctrl-C, a shell `timeout`, a CI step teardown, an agent harness
killing a stuck command. `detached: true` is `setsid()` on POSIX, which is what actually puts
QEMU out of that group; `test/unit/posix-detach.test.ts` proves it by signalling a real group.
POSIX uses `Bun.spawn` — its `detached` was verified locally on Bun 1.4.2, not taken from the
docs.

Windows keeps `node:child_process` for a **different** failure: a Job Object terminates
everything inside it when the parent goes, and `Bun.spawn().unref()` does not escape one.
Bun's `detached` claims `UV_PROCESS_DETACHED` on Windows and would likely fold the two paths
into one, but that is untested here and the Job Object escape is load-bearing — merging them
needs a Windows reproduction first, not a doc claim.

The consequence for anything that kills a quickchr process: **terminating the parent does not
stop the VM.** Killing a `bun test` run, a CLI invocation, or a CI step leaves QEMU alive,
burning CPU (100% per orphan under TCG) until something reaps it by name. Measured on both an
Intel Mac under HVF and a hosted Linux runner: one QEMU process still alive *after* the test
process died, zero after a `pkill -f 'qemu-system-(x86_64|aarch64)'`.

So a timeout/cancel path must reap explicitly and then **re-count to verify**, rather than
assume the kill cascaded. `scripts/ci-file-watchdog.ts` and the workflow's own reap step both do
this; see `ci.instructions.md` "Per-file watchdog" for the CI side.

### Returning before the guest is ready — `--no-wait` (#159)

Detachment and waiting are separate. Every background start detaches QEMU; `start`
then **waits** for readiness by default. `start --no-wait` / `wait: false` returns
right after `spawnQemu()`'s 1.5 s early-exit check, with `pid`, `status: "running"`
and ports persisted, and leaves readiness to the caller. Measured on CHR 7.24.5 under
HVF: the CLI returns in ~2 s and REST answers ~17 s later on its own. `--bg` is a
deprecated no-op: it only ever chose where the serial console went.

## Channels (background mode)

- Monitor: Unix socket, readline protocol. Wait for `(qemu)` prompt before sending commands.
- Serial: Unix socket, bidirectional byte stream.
- QGA: Unix socket, JSON protocol. Send `guest-sync-delimited` first, then commands.
  RouterOS sends a raw `0xFF` byte before the sync reply. Strip it from the
  bytes **before** decoding: a UTF-8 decode turns it into U+FFFD, the reply
  line no longer parses, and every QGA call times out (#324).

## Monitor budgets (#80)

- Fast queries (`info *`, `cont`) keep the 5 s `MONITOR_FAST_QUERY_TIMEOUT_MS` default.
- Snapshot ops pass explicit budgets: savevm/loadvm 120 s, delvm 60 s
  (`MONITOR_*_TIMEOUT_MS` in `channels.ts`; the comment there records the
  Linux/KVM timings they were sized from). Sub-second on a fast host, but
  intermittently past 5 s on loaded CI hosts (windows-x86 TCG, macos-x86 HVF)
  with a healthy channel — host disk/load stalls, not emulation speed.
- Callers needing snapshots must use the `snapshot` API, never raw `monitor()`
  with the default. Two guards: `test/integration/disk.test.ts` ("monitor
  savevm/loadvm…") covers the API path end-to-end against live CHR, while the
  mocked `test/unit/snapshot-budgets.test.ts` pins the budget wiring.

## Boot Detection

`readinessProbeFor(version)` picks the probe: REST (`waitForBoot()`) everywhere it
exists, and a native-API `/login` (`waitForApiReady()`, `src/lib/api-login.ts`) on
RouterOS 6, which has no REST (#182). The API probe is general — nothing in it is
v6-specific — so a 7.x guest without REST can use it too.

Grounded on CHR 6.49.23 x86 under HVF (2026-10-21), post-6.43 plain login on guest 8728:

| state | reply |
|---|---|
| RouterOS not up yet | slirp accepts, nothing answers — `probe-timeout` for ~20 s |
| `admin`, empty password | `!done` (7 bytes: `05 21 64 6f 6e 65 00`) |
| bad user or password | `!trap =message=invalid user name or password (6)`, then `!done`, same read |
| `/rest/system/resource` on 6.x | HTTP 404 forever — why the REST probe can never pass |

Ready is two consecutive answers; a `!trap` counts (the service is up), as a REST 401
does. Never use a bare TCP connect as readiness under user-mode networking: slirp
accepts on the host side whatever the guest is doing.

Poll `http://127.0.0.1:{http_port}/` with timeout. RouterOS REST API responds once booted.
Boot time varies significantly by acceleration mode and host hardware — do not hard-code estimates.
Under cross-arch TCG, a single HTTP round-trip through the emulated TCP stack can take many seconds;
the per-probe HTTP timeout must be long enough to actually receive a response.

### Aborting a probe damages `www` — don't do it to hurry a slow guest

`restGet()` enforces its deadline with `req.destroy()`, tearing the socket down
mid-request. Measured on RouterOS 7.21.5 (`test/lab/www-abort-damage/`):

| pattern | result |
|---|---|
| a lone aborted request, probed 0–3000 ms later | no effect, `HTTP 200` throughout |
| 2–5 aborts in a row, gaps 0–2000 ms, nothing completing between | no effect |
| **abort, then a completed request, repeated** | **`www` resets incoming connections, and a surviving one gets the ABORTED request's response** |

The third row is the damaging one and it is deterministic. Concretely: probe as a
non-existent user, abort mid-flight, then probe as `admin:` with its valid empty
password — and get `401`, the status belonging to the aborted request. Verified
with `curl` from a separate process, so it is **guest-side**, not client socket
reuse; and reproduced on **x86/HVF as well as arm64 cross-arch TCG**, so it is
not an arm64 quirk.

`waitForBoot()` emits exactly that pattern whenever a probe overruns its deadline
and the next one succeeds. Two rules follow:

- **Scale the per-probe deadline with the accel factor**, like the budget around
  it. Under TCG the honest fix for a slow answer is to wait for it.
- **Back off after consecutive aborted probes.** It is the abort/complete
  *alternation* that does the damage, not the number of aborts, so continuing to
  poll at a fixed cadence keeps re-triggering it.

Limits of the evidence: locally `www` recovers in 1.3–2.4 s, so the permanent
wedge in #79's CI forensics is **not** reproduced here, and nothing local
explains what made CI's first probe exceed 3 s (a failed login answers in
~125 ms even at `cpu-load: 100`). Treat those two as open.
