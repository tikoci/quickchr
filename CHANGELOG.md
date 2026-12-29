# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
While 0.x, a breaking API or CLI change bumps the minor version. npm dist-tags, not
version parity, mark the channel: a release is published to `next` first and promoted to
`latest` once QA passes, and `next` is never older than `latest`. (Through 0.5.0 an
odd/even-minor scheme chose the tag; it was retired in 0.5.1.)

## [Unreleased]

### Added

- `test/lab/networka/`: [Networka](https://github.com/narrowin/networka) 0.10.1 against RouterOS 7.24.8,
  7.25.3 and 7.26rc4, without containerlab. `nw intent`, `nw backup` and `nw firmware` do what they say.
  `nw run` hangs on a command that ends in a space or wraps right after one (libscrapli), and exits 0 for
  many RouterOS errors. RouterOS itself refuses password logins for a while after about ten quick ones;
  bursts of 60 key logins were fine with its default settings. (#473)
- `examples/mlag --lacp-fallback` sets `mlag-lacp-fallback=yes`, next to the existing
  `--no-lacp-fallback`. RouterOS 7.26rc4 changed the default to `no` for new bridges, so a run
  with neither option no longer measures the same setting on every build. (#432)
- `test/lab/mlag-stp/`: an MLAG pair running RSTP with an access switch below it, which reads
  the BPDUs on the wire. 7.26rc4's three MLAG STP fixes show on CHR against 7.26rc2: the pair
  answers a root access switch, its port ID no longer changes, and a primary reboot that drops
  its ports costs 0.0–1.5 s instead of 5.6–9.5 s. With fallback on and carrier kept, the access
  switch still takes root for 2–3 s. (#432)
- `test/lab/mlag-stp/stp.ts --protocol rstp|mstp|mstp2` runs the same lab with MSTP, with or without
  MSTIs, and `--lab plain` runs it without MLAG. 7.26rc4's three MLAG STP fixes cover MSTP too, and
  the baseline without MLAG recovers as fast with MSTP as with RSTP. (#432)
- `test/lab/mlag-sweep/session/`: when frames loop back to MLAG hosts. On 7.25.3, 7.26beta8,
  7.26rc1 and 7.26rc4 without `lacp-strict`, 24–51 came back in every reboot that left the switch's
  ports up for about 5 s or more without a peer session, and 0–14 in those with about 1.4 s or less. 7.25.3
  and 7.26beta8 reconnect in about 1 s unless the session is held down; 7.26rc1 and 7.26rc4 wait 15 s
  after a reboot notice. `mlag-storm/storm.ts --fallback yes|no` sets `mlag-lacp-fallback`: with it on,
  the session reset that ends a storm changes the LACP system ID and costs the other hosts pings. (#469)
- `examples/cmr/ --study selection`: what a multi-client `/cmr/device/run-script` does with
  a client it cannot use. A paired client that is offline gets a `skipped`, `disconnected`
  row. One that lost its pairing or was never approved is left out with no row and no
  error, even when named with `numbers=`. (#464)
- `examples/networka/`: quickchr's `descriptor()` as the inventory of
  [Networka](https://github.com/narrowin/networka), a fleet tool. One `nw run` on two linked CHRs, and one
  `nw intent` check that passes, fails after the example takes the cable out, and passes again. Linux and
  Apple Silicon only; opt-in smoke test. (#473)

### Changed

- `examples/cmr/` now defaults to RouterOS 7.26rc4 (rc3 was never published). Every study
  except `isolated` was re-run. Pairing outcomes match 7.26rc2 (no half-pair in 90 tries).
  A credentialed `pair` whose last row is not `paired` can settle up to 8.2 s later (4 of
  24 wire trials), and one of six fresh boots connected at once instead of after 85 s. (#464)
- `examples/cmr/ --study policy` leaves each of `read`, `write`, `test` and `reboot` out of
  one controller login, and also tries `pair`, `upgrade`, `upgrade/trigger` and `reboot`
  against the real client. All of them, `run-script` and `alert/test` need all four
  policies. MikroTik's manual now documents that a CMR script runs with `policy` and
  `sensitive`, which settles support report 6. (#464)
- `examples/cmr/` was first re-grounded on RouterOS 7.26rc2 (7.26beta8 and 7.26rc1 came out in
  between). Every study except the `isolated` control was re-run on it, and `FINDINGS.md` has an
  rc2 column. **The half-pair has not recurred since 7.26beta8**, whose changelog has "fix
  password pairing getting stuck without completing": the single credentialed
  `/cmr/device/pair` settled `paired` in all 90 rc2 tries across the pairing, repair,
  transport and wire studies (the 18 restart-tested ones were committed), and committed 6
  of 6 on beta8. Unchanged from beta7: import after export still fails with
  `duplicate ids`, a `run-script` line still exceeds the policies the manual listed then, and a fresh
  client's first connect still takes 85 s. The `/cmr` command tree matches beta7's line
  for line; the walks are saved as `evidence/<build>/cmr-tree.txt`.
  `pairClient()` keeps its half-pair repair for older builds.
- `examples/cmr/` `--study repair` records each try's verdict, so a build that never
  half-pairs shows what it reached instead.
- `examples/cmr/README.md` has a "Checking that a client is paired" section: read the
  controller's row and require `run-script` selection, rather than trusting the `pair`
  output or the client's status alone. The commands were run as written on 7.26rc2 and
  their output captured.

### Fixed

- `quickchr exec --help` now lists `console` (serial console transport, works without REST; cannot
  run interactive views — use `once` or `count=`), and `quickchr exec` now rejects unknown `--via`
  values with `INVALID_ARGUMENT` naming the valid transports (`auto, rest, console, qga, ssh`)
  before connecting. (#459)
- Ctrl-C on `quickchr start` just after QEMU launched left a VM that `stop` and `remove` reported as
  gone while it kept running. A machine is now recorded as running as soon as its QEMU exists.
  `stop`, `shutdown`, `clean` and `remove` (and `--all`) also find a QEMU the record misses, such as one
  left by 0.10.0: they stop it, or refuse with `MACHINE_RUNNING` if they can't confirm that it is this
  machine's. The shell examples now show
  a cleanup that failed. (#480)

## [0.10.0] — 2026-12-11

### Breaking (0.10.0)

0.10.0 goes to npm `next` first. This section is what to check when upgrading from 0.9.x.
The item here is a full entry; the last list points at caller-visible changes whose
full entries are under Added, Changed and Fixed.

- **New machines with `user` plus a real network get a DHCP client on the real NIC,
  and it becomes the default route.** At first boot, quickchr adds a RouterOS DHCP
  client to every `shared`, `bridged`, `vmnet-shared` and `vmnet-bridged` NIC, at
  route distance 1, 2, … in NIC order, and moves `ether1`'s (the `user` NIC's) to
  distance 100. Before, only `ether1` had a client and the real NIC got no address.
  REST and SSH through the `user` NIC's forwards keep working. The client is added
  after license and package work, and `start` reports the lease (or warns while the
  client is still searching) without waiting for it. The plan is fixed when the
  machine is created and saved in `machine.json`; machines created earlier boot as
  before. This makes the first boot of such a machine a provisioning run, so it also
  sets the identity, and `--no-wait` or `--frozen` on that first boot is refused:
  add `,dhcp=off` to the NIC to boot as before. A `user` NIC that is not listed first
  is now refused when the start waits for the boot (it used to time out). `/app`
  ports forwarded through the `user` NIC have not been checked on such a machine: if
  one stops answering, `,dhcp=off` on each real NIC restores 0.9's routing (#436). (#258)
- **Also caller-visible** (full entries below):
  - `--add-user <u> --secure-login` at first boot now also creates `quickchr`, and
    `quickchr` becomes the stored login instead of `<u>`. (#280, Changed)
  - After `set --secure-login` on an `--add-user` machine, quickchr keeps only a hash of
    that user's password; the stored login is `quickchr`. (#280, Added)
  - `add --no-secure-login` now wins over the `secure-login` setting on the first
    start. (#439, Fixed)
  - `exec --via=console` on a command that opens an interactive view is now
    `EXEC_FAILED`, where it returned the view's first screen. (#321, Fixed)
  - A `start` that waited out a concurrent `clean` of the same machine now fails with
    `MACHINE_LOCKED`, where it booted without the first-boot setup. (#447, Fixed)

### Added

- **NIC options for the DHCP client: `,dhcp=on|off`, `,route-distance=<1-255>` and
  `,default-route=yes|no`** (library `dhcp`, `routeDistance`, `defaultRoute`).
  `dhcp=on` gives a `socket` or `tap` NIC a client, a route option implies it, and
  `user,route-distance=1` keeps user mode as the default route. `list` and `status`
  show the plan in the same form. RouterOS 6 and 7.x before 7.20.8 skip the automatic
  clients with a warning and refuse an explicit option. (#258)
- **NIC option `,address=<ip>/<prefix>`: a static IPv4 address at first boot**
  (library `address`), e.g. `--add-network socket::lab,address=10.58.0.1/24`. It adds
  the `/ip/address` entry only, with no route. It turns that NIC's automatic DHCP
  client off. It's refused on `user`, next to `dhcp=on` or a route option, inside
  user mode's `10.0.2.0/24` (a host in it, or a `/24` or longer inside it), and on
  a subnet that overlaps another NIC's. It's saved in `machine.json`, shown by
  `list`/`status`, and re-added after `clean`. Like the DHCP plan it needs `user`
  first, refuses `--no-wait`/`--frozen` on the first boot, and is refused on
  RouterOS 6 and 7.x before 7.20.8. (#448)
- **`quickchr set <name> --add-network <spec>` / `--remove-network <etherN|spec>`:
  change a stopped machine's NICs without recreating it** (library
  `instance.changeNetworks()`, `addNetwork()`, `removeNetwork()`). Existing NICs keep
  their MACs, PCI slots and first-boot setup, and disks keep their names; a new NIC
  goes last. Before the first boot (or after `clean`) the new NIC gets the DHCP client
  and `address=` that `add` would plan. On a booted machine those options are refused,
  and `set` prints the `/ip/dhcp-client` commands to run instead. Only the last NICs
  can be removed, the `user` NIC never is, and machines from before fixed PCI slots
  are refused. (#408)
- **`quickchr set <name> --secure-login` adds the managed login to a running machine**
  (`instance.setSecureLogin()`). A machine created without `--secure-login` gets the
  `quickchr` user and its batch-verified SSH key without being recreated, so
  `descriptor()` advertises `private-key` auth with `privateKeyPath` and centrs can use
  `--via ssh`. It acts as the machine's stored login and refuses (naming the user) if
  RouterOS rejects it; it never tries `admin` with an empty password instead. It
  refuses on a stopped machine, and when a `quickchr` user already exists that
  quickchr has no password for. Only `quickchr` gets a key, because a key turns off
  SSH password login for its user. Once the batch login verifies, the stored login
  becomes `quickchr`; on an `--add-user` machine that user keeps its password, but
  quickchr no longer stores it (only a hash, so repeating `start --add-user` with the
  same credentials stays a no-op). A run that stops part-way is finished by running it
  again; on a machine with a verified key it only re-checks. A key that fails the batch
  login switches nothing and exits non-zero. `start --secure-login` on a booted machine
  now names this route. (#280)
- **`examples/mlag` reports the MLAG control plane and both stream paths**, as MikroTik
  asked in the forum thread (274744 #67). From the peer-link steps on, each switch's
  `mlag-state` and `mlag-active-role` are read every second, and each step prints when the
  pair left `connected` against when traffic came back; the switches' log lines go into
  the `--json` record. Each of the primary's faults runs a second stream aimed around the
  primary while the first goes through it (host1 gets seven macvlan sources to aim with).
  A new last step reboots the primary with its ports going down, as a hardware switch's
  do. The record also keeps each switch's bridge `mlag-*` settings as read back, and every
  gap of each step. `test/lab/mlag-sweep/control-plane.ts` tabulates these. (#442, #443)

### Changed

- **`--add-user <u> --secure-login` at first boot creates both users.** `<u>` is created
  as asked, `quickchr` is created next to it with the managed key, and `quickchr` is the
  stored login. Before this, `--secure-login` was ignored without a warning when a user
  was given. `--add-user quickchr --secure-login` is refused. (#280)

### Fixed

- **A `dgram` link whose socket path is exactly 104 bytes is now refused when it is
  created.** On macOS, QEMU accepts at most 103 bytes for a dgram socket path, but the
  check let 104 through, so that one length failed later, when the machine started,
  with `UNIX socket path '...' is too long`. quickchr applies the macOS limit on every
  host, so on Linux it also refuses a few lengths QEMU would accept there. (#454)
- **A console exec that times out no longer leaves the serial console stuck**
  (`exec --via=console`, `exec(…, { via: "console" })`). A command that runs until
  interrupted and shows no `-- [Q quit|…` footer (`/ping` without `count=`,
  `print follow`) kept running on the guest after the timeout, and every later
  console exec on the machine failed with `login timed out` until it restarted. On
  timeout quickchr now sends Ctrl-C and waits up to 5 s for the prompt. The error
  says whether the console came back, didn't, or couldn't be confirmed (the
  connection closed or the guest stopped reading), and names the finite form (`count=`, no `follow`). A console
  `exec` whose login gets no answer also sends Ctrl-C once, so a console left in such
  a command by something else (a killed `exec`) usually recovers on the next one.
  Diagnostic reads (the guest snapshot) don't interrupt at login, so they can't cancel
  a command an operator started. Library: `consoleExec()` takes an optional
  `ConsoleExecOptions` (`recoverStuckConsole`, `deadline`). (#450)
- **`start <name> --fg` on a machine whose first boot provisions now opens the
  console.** For an `add`-created or `clean`ed machine with recorded provisioning, the
  guest booted in the background to provision and `start` returned "session ended"
  with no console; it now stops and relaunches in the foreground, as a new machine
  does. (#258 review)
- **The first-boot serial-console fallback could report success without a user.** It
  ignored the reply to `/user add`, did not escape the values it typed, and installed
  the managed key as `admin` after `--disable-admin` had already disabled it. (#280)
- `descriptor()` no longer advertises a managed SSH key whose private key file has been
  deleted from the host or replaced by a different key, and `set --secure-login`
  records such a key as unverified before it repairs it. SSH names the same login REST
  and the native API resolve. A key
  already on the guest is recognized by its fingerprint, so an edited `.pub` comment no
  longer adds it twice. A `.pub` that cannot be checked against its private key is never
  added to the guest. (#280)
- **`add --no-secure-login` now holds on the machine's first start when the
  `secure-login` setting is on.** `start` (and `start --all`) used to apply the setting
  anyway, creating the managed `quickchr` user and making it the stored login. A
  `--no-secure-login` given at `add` now counts as the explicit flag it is; an explicit
  `start --secure-login` still turns it on. (#439)
- **A `start` that waited out a concurrent `clean` (or another start's failed first
  boot) of the same machine no longer boots it without its first-boot setup.** It used to boot the factory disk without the saved
  packages, device-mode, license or DHCP plan (or the `secure-login` setting), and mark
  the first boot done. It now fails with `MACHINE_LOCKED` before starting anything;
  running `start` again applies the setup. (#447)
- **`exec --via=console` fails clearly on commands that open an interactive view**
  (`exec(…, { via: "console" })` in the library). The line quickchr types after the
  command to mark the end of the reply was read as keystrokes, and its `Q` quit the
  view, so `monitor` without `once`, `monitor-traffic` or `/cmr/device/pair` returned
  its first screen plus `expected command name` as if that were the result. A reply
  with the view's `-- [Q quit|…` footer, and no end-of-reply marker, is now
  `EXEC_FAILED`, naming `once`. Commands with no footer that run until interrupted (`/ping` without
  `count=`, `print follow`) time out, and are interrupted (#450). (#321)

### Documentation

- MANUAL.md's DHCP section says that `/app` ports forwarded through `user` are not yet
  verified on a machine whose LAN is the default route, and that `,dhcp=off` restores
  0.9's routing (#436). Its "first boot only" note now mentions `set --add-network`
  before the first boot.

## [0.9.0] — 2026-12-07

### Breaking (0.9.0)

0.9.0 goes to npm `next` first. This section is what to check when upgrading from 0.8.x.
The items here are full entries; the last list points at caller-visible changes whose
full entries are under Changed and Fixed.

- **MikroTik.com license credentials no longer use the OS keychain.** quickchr no
  longer calls Bun's `secrets` API (macOS Keychain, libsecret, Windows Credential
  Manager), so a license lookup can't hang an agent, CI job or library caller on an
  authorization or unlock dialog. Resolution is now explicit flags / `LicenseOptions`,
  then both `MIKROTIK_WEB_ACCOUNT` + `MIKROTIK_WEB_PASSWORD` (or `_FILE` forms), then
  `~/.config/quickchr/com.quickchr.mikrotik-web.json` (0600). The wizard and
  `set --license` save to that file. **Credentials saved in the keychain by an earlier
  version are not read or migrated:** save them again once with
  `quickchr set <name> --license --level <level>` on a terminal, against a running
  machine, with the `MIKROTIK_WEB_*` inputs unset and any stale
  `com.quickchr.mikrotik-web.json` moved aside. Otherwise the command uses those
  silently and never prompts. It also renews the license at `<level>`, so a machine at
  the free level gets that trial. MANUAL.md ("Moving off the OS keychain") has the full
  steps and how to delete the old entry. `credentialStorageLabel()` now names the file. (#410, #283)
- **New machines no longer start at port 9100.** On an empty host the first machine
  gets 8810 (REST on 8810, SSH on 8812, and so on). Blocks come from an ordered list
  of IANA-unregistered ranges (8810–8872, 8504–8553, 8616–8664, 9451–9499, 9763–9799,
  9701–9746, 6717–6766), then 10000–32759 upward. 5915–5962 (QEMU VNC) and 98xx
  (tikoci `/app` containers) are never used. Existing machines keep their saved ports,
  and their 9100-range blocks still count as taken. Anything that hard-codes 9100
  breaks: read the port from `quickchr list --json`, `quickchr inspect` or
  `ChrInstance.ports`. An explicit `--port-base` / `portBase` is still used as given, but
  a block that would run past 65535 (or a base that is not a whole number) is now
  `INVALID_ARGUMENT`, and extra blocks for further forwards are still allocated. (#407, #56)
- **Auto-placed forwards moved off +6..+8.** A `--forward` / `extraPorts` entry without
  a host port now goes to +9 of the block, and further ones go to a second whole block
  the machine also takes (its +0..+5 and +9), instead of +6, +7, +8, … Before this, on Windows
  the first such forward landed on QEMU's monitor port and never reached RouterOS.
  +6..+8 are now reserved on every OS, in every block. An explicit host port there is
  `PORT_CONFLICT`. Existing machines keep their saved forwards. (#407, #57)
- **Machine and named-socket names are case-insensitive on every OS.** `start lab` now
  starts a saved `Lab` on Linux too, `socket::LAB` joins the link `lab`, and `add` or
  `networks sockets create` of a name that differs only in case from an existing one is
  refused (`MACHINE_EXISTS` / `STATE_ERROR`). On macOS and Windows, `add lab` next to a
  saved `Lab` used to create into Lab's own directory, and `start lab` ran the new-machine
  checks against it. Two Linux names that differ only in case are each still reachable by
  exact spelling, any other spelling is `STATE_ERROR`, and `doctor` warns about them.
  A machine with two NICs on one named pair link (`socket::SW` + `socket::sw`, or the
  same spelling twice) is now refused with `INVALID_NETWORK`, since both would bind the
  machine's one end of the link; remove one of them. mcast links are exempt. (#417)
- **Multicast links join and send on loopback.** An `mcast` named socket and a raw
  `socket:mcast:<group>:<port>` now pass `localaddr=127.0.0.1` to QEMU, so the group is
  joined and sent on `lo` instead of the LAN NIC, and on Linux a host firewall no
  longer drops the frames as inbound traffic. This confines quickchr's joins and sends,
  not every receive: on Linux, while any process on this host has the same group joined
  on the NIC (another program, or a member still running from an older quickchr), LAN
  frames for that group still reach the members, and restarting quickchr's members does
  not remove that other process's membership. A host-side listener should join the
  group on `127.0.0.1` explicitly; quickchr no longer joins it on the NIC. Stop every
  member of an existing mcast link and start them together. On macOS,
  `networks sockets create --mode mcast`, and the wizard when it joins an mcast link,
  now warn that mcast carries no frames there, not even between two machines: QEMU's
  socket can't send on macOS (#167). On Windows mcast is now refused, naming
  `listen-connect`, instead of QEMU exiting with `can't bind ip=…`: `networks sockets
  create --mode mcast`, `createNamedSocket()`, and `add`/a new `start` (or its
  `--dry-run`) with an mcast NIC, raw or a named link that is already mcast, fail with
  `INVALID_NETWORK` before writing or downloading anything; starting a machine already
  saved with an mcast NIC fails with `NETWORK_UNAVAILABLE` before QEMU runs. UDP multicast
  works on Linux only. (#409, #344)
- **Also caller-visible** (full entries below):
  - New x86 machines no longer fall through to iPXE network boot when the disk fails to
    boot. Restore it with `--qemu-arg=-global
    --qemu-arg=virtio-net-pci.romfile=efi-virtio.rom`. (#327, Changed)
  - Tables are borderless with upper-case headers; scripts matching `│`/`┼` or `Name`
    break. Use `--json`. (#405, Changed)
  - `stop`, `remove`, `clean` and `shutdown()` can now fail with `PROCESS_FAILED` when
    QEMU survives SIGKILL, where they used to report success; `shutdown()` passes that
    error through instead of `STATE_ERROR`. (#145, Fixed)
  - `listNamedSockets()` throws `STATE_ERROR` on an unusable registry entry instead of
    returning a list without it, and `networks sockets remove` refuses such an entry.
    (#418, Fixed)

### Added

- **`--json` on the remaining read commands.** `disk <name>`, `networks`, `networks
  interfaces` and `networks sockets` (list, `create`, `remove`) print one JSON document,
  like `list`, `get` and `networks status`. `snapshot load`/`delete` and `settings
  set`/`reset` now print a document under `--json` too, instead of nothing or text.
  See MANUAL §3 for each shape. (#403)
- **`list --stats`.** Adds the host CPU% and RSS of each running QEMU as table columns,
  a detail-view line, and a `stats` key in `--json`; `-` / `null` for a stopped machine.
  One `ps` call (PowerShell on Windows), only with the flag. (#405)

### Changed

- **New machines boot without QEMU's iPXE network ROM, so they don't need
  `ipxe-qemu`.** Every `virtio-net-pci` NIC gets an empty `romfile`, recorded as
  `nicOptionRom: false` in machine.json. A normal boot is unchanged. On x86, a disk that
  fails to boot no longer falls through to network boot. Existing machines keep the ROM,
  because a VM snapshot taken with it won't load without it, so they still need
  `ipxe-qemu` installed. Recreate a machine to drop it. To put the ROM back, add
  `--qemu-arg=-global --qemu-arg=virtio-net-pci.romfile=efi-virtio.rom`. On x86 that
  restores iPXE network boot. On arm64 the ROM plays no part in network boot (EDK2
  does its own), and quickchr's TCG CPU runs none. (#327)

- **Tables are borderless.** `list`, `networks interfaces`, `networks sockets`, `disk`,
  `cache list` and the machine picker shown by `stop`/`start`/`remove`/… with no name
  all use aligned columns with upper-case headers and no `│`/`┼` characters. A script
  that matched the old box drawing or mixed-case headers (`Name`, `Transport`) needs
  updating; prefer `--json`. Stopped rows show `-` rather than `—`. (#405)

- The port allocator skips used or reserved blocks without probing them, and gives up
  (`PORT_CONFLICT`, suggesting `--port-base`) only after 40 probed blocks or when every
  range is exhausted (the 40 count every distinct block probed, free ones included). It
  used to stop after 20 attempts. When the base is allocated automatically, a busy fixed
  TCP `--forward` host port is now reported by name at once. On Windows the probe also checks the block's
  +6..+8, which QEMU binds there. A requested `portBase` whose block would run past
  65535 (or that is not a whole number) is now `INVALID_ARGUMENT` instead of a forward
  that cannot bind. A machine's extra blocks are
  saved as `extraPortBases` in `machine.json` and treated like its `portBase` by every
  port check, then freed by `remove`. (#407)

### Fixed

- **`stop`, `remove`, `clean` and the device-mode power-cycle wait for QEMU to exit.**
  After a SIGKILL they used to carry on straight away, so they could delete or reset a
  disk, or relaunch on it, while QEMU still held it; on Windows the process keeps its
  file handles until it is fully gone. A QEMU still running 5 s after the SIGKILL is now
  a `PROCESS_FAILED` error, and the machine is not marked stopped; `stop --all`,
  `remove --all` and `clean --all` report it, go on to the other machines, and exit
  nonzero. `shutdown()` passes that error through instead of a generic `STATE_ERROR`. The boot retry no longer respawns over a QEMU
  that would not stop, and a start whose first save failed keeps the directory of a
  QEMU it could not stop. On Linux, a QEMU left as a zombie (exited, not yet reaped by its parent) counts as exited.
  (#145)
- **Device-mode waits longer before the power cut, so a slow TCG guest is less likely
  to lose the change.** quickchr took a request still open after 2 s as RouterOS waiting
  for the power-cycle and killed QEMU. On a slow guest that could be before RouterOS had
  committed the change. It now watches the request for 4 s, or 8 s when the VM runs under
  TCG, and handles any answer inside that window. The result is still checked after the
  reboot. (#421)
- **`snapshot load` no longer reports success when QEMU rejected the snapshot.** The
  check read only the first line of QEMU's reply, and `loadvm` can put the reason
  first and `Error:` on the next line (for example `Unknown ramblock` when the NIC
  option ROM setting differs from the one the snapshot was taken with). `snapshot save`
  and `snapshot delete` now check every line too. (#327)

- **`quickchr networks --json` and `networks sockets --json` no longer fail as an unknown
  subcommand.** The subcommand is now the first positional argument, not the first
  argument.
- **The machine picker no longer writes ANSI escapes into a pipe.** `quickchr stop`,
  `disk`, `remove`… with no name printed a dimmed header with raw escape codes even
  with `NO_COLOR` set or stdout redirected.

- A named-socket registry file that exists but can't be used (unreadable, not JSON, not a
  named-socket record, a record with no port or group to launch, a directory at
  `networks/<link>.json`, or a symlink to a missing file) no longer reads as a missing
  link. A lookup, a start or a `create` on that link is now `STATE_ERROR` naming the file
  and the fix. Before, `networks sockets create` or a start's auto-create silently wrote
  over the file, and `networks sockets remove` deleted it even when its endpoints still
  named running machines. `networks sockets` lists it as `unreadable` with the fix, and
  `remove` refuses it. The library's `listNamedSockets()` throws `STATE_ERROR` instead of
  leaving it out. `doctor` reports an unreadable registry directory or entry as an error
  instead of `ok`. (#418)

### Documentation

- README caught up with 0.8.0: a "Lab Controls" section (`pause` / `continue` / `reset`,
  `set --link` / `--fault` / `--capture`), NIC options on `--add-network`
  (`speed`, `duplex`, `capture`), the missing start flags (`--receive`, `--frozen`,
  `--accel`, `--qemu-arg`, `--no-identity`, credential `--…-file` flags) and
  `MIKROTIK_WEB_*_FILE` env vars. `quickchr license` examples now use
  `quickchr set <name> --license`, the "Use in Tests" snippet type-checks, and the examples
  list includes `mlag/`, `cmr/` and `trial-license/`.
- README corrections: the named-socket examples add the `user` NIC that `start`'s boot
  wait needs (without it they fail with `INVALID_NETWORK`), the `qga` example notes it
  is x86-under-KVM only, `--mem` notes its 1024 MiB cross-arch default, and the agent
  skill is now named `routeros-tikoci-quickchr` (also in MANUAL.md).
- `examples/mlag` lists 7.26rc1 under "Validated against", with a results summary: a
  reboot of the primary costs more on 7.26rc1 (13.5–13.6 s with the defaults when the
  stream crossed it, against 3.1–3.2 s on 7.26beta8), and the heartbeat fix shows in the
  captures. The full numbers are in `test/lab/mlag-sweep/REPORT.md`. (#431)
- MANUAL.md no longer states Bun's HTTP connection-pool stale-response bug as fact: a
  re-test on Bun 1.3.11 through 1.4.6-canary.1 never reproduced it. (#402)

## [0.8.0] — 2026-12-04

### Breaking (0.8.0)

0.8.0 goes to npm `next` first. Each item is described in full in its entry below;
this list is what to check when upgrading from 0.7.x.

- **Half a license credential pair is refused.** `start({ license: { level, account } })`
  without a password (or the reverse) throws `INVALID_ARGUMENT` unless the env vars (or
  their `_FILE` forms) supply the other half. It used to take the missing half from the OS
  secret store. (#323)
- **`--add-network` refuses a comma in the base specifier**, since a comma now starts NIC
  options. The socket forms also refuse extra colon fields (`socket:listen:5201:typo`). (#335)
- **Named TCP links and `socket-listen` listen on `127.0.0.1` only.** A peer on another
  host can no longer connect. Use `tap`/bridged networking or your own tunnel for
  cross-host L2. (#355)
- **Instance credentials are keyed by data directory and machine name.** Pending users
  and machines in a custom data tree must supply their credentials again. `start --fg`
  refuses provisioning changes on a running guest. (#368)

### Added

- `examples/mlag --two-pair` (#345): six CHRs, two MLAG pairs joined by one LACP bond with
  a host on each, after narrowin's two-pair lab and the forum's UC3. Faults on pair A: a
  hang, a reboot of the primary and of the secondary, and an in-place power cycle with
  `pause()` and `reset()` (no QEMU restart, so no link reconnects). Each step times how long
  every leg of the inter-pair bond was out of its bond, and aims the ping stream at the
  faulted switch. `--flood` adds a broadcast and an unknown-unicast stream from host1, and
  `test/lab/mlag-sweep/loops.py` finds frames looped back to a bond in the `--capture`
  files and counts each flood stream it saw. The single-pair path probe now counts bytes of a 1400-byte burst. Results from 26
  CI runs (7.24.7, 7.25.2, 7.26beta8), the looped-frame check of #380's captures and a
  static `lacp-system-id` probe (`test/lab/mlag-sweep/lacp-system-id.ts`) are in
  `test/lab/mlag-sweep/REPORT.md`.

- Pause and in-place reset (#375): `chr.pause()` / `quickchr pause <name>` holds the
  guest (QEMU monitor `stop`) while QEMU, its sockets and every NIC's carrier stay up —
  a hung switch, not a pulled cable. The guest clock stops too, so RouterOS never sees
  the hang. `continue()` / `quickchr continue` resumes it. A new `paused` marker in
  machine state (not `frozen`) shows in `list` (`(paused)`), the detail view and
  `--json`, and is cleared by `continue`, `reset` and `stop`. While it is set,
  `rest()`, `exec()` and `qga()` fail at once with the new `MACHINE_PAUSED` code, and
  `shutdown` power-cuts immediately. `chr.reset()` / `quickchr reset <name>
  [--no-wait] [-T <s>]` is an in-place power cycle (`system_reset`): same QEMU PID and
  sockets, RouterOS cold-boots, REST-ready by default; a paused or frozen guest is
  resumed by it. Known limitation: on macOS/HVF (x86), the first pause after a boot
  that lasts 20 s or more makes the guest reboot on `continue` (#377).

- One-way drop on a NIC that keeps carrier (#369): `chr.fault("ether3", { drop:
  "egress" | "ingress" | "both" })`, `null` to clear (and a batch form), and `quickchr
  set <m> --fault etherN=egress|ingress|both|none`. Every frame in that direction is
  dropped while both ends keep `running=yes`, as with a half-failed optic. `link()`
  can't make that fault. QEMU's `filter-redirector` into a `null` chardev is added
  and removed at run time, with no root, helper process or reboot, and nothing is
  persisted. `chr.faults()`, `list <m>` and `list <m> --json` (`faults`) read the
  faults in place back from QEMU. A capture on the same NIC shows the guest's side of
  the drop.

- Per-NIC packet capture (#338) with QEMU's `filter-dump`: a NIC option
  `capture: true | { start?: "on" | "off"; dir?: string }` (CLI `--add-network
  <spec>,capture=on|off,capture-dir=<path>`), set at creation and persisted. Every QEMU
  start writes a new pcap per capturing NIC, to `<machineDir>/captures/<port>-<stamp>.pcap`
  or `<machine>-<port>-<stamp>.pcap` in the chosen directory, never overwriting a file.
  `chr.capture(port, "on" | "off")` (and a batch form) / `quickchr set <m> --capture
  etherN=on|off` switch it at run time; `chr.captureFiles()`, `list --json` and `list <m> --json`
  (`captures`), and `get` show the current files.

- Credential files (#323): `MIKROTIK_WEB_ACCOUNT_FILE` / `MIKROTIK_WEB_PASSWORD_FILE`,
  `start --license-account-file` / `--license-password-file`, and
  `set --license --account-file` / `--password-file` (also on the deprecated `license`
  command). Custom users accept `--add-user <name> --add-user-password-file <path>` on
  `add` and first `start`. Files preserve whitespace except one final line ending (and a
  leading byte-order mark).
  Pending inline and file-sourced user passwords now live in the existing instance
  credential store from `add`, with only a placeholder in `machine.json`; the source
  file is unnecessary on a later plain `start`. Failed provisioning preserves the
  original pending credential for retry. A separate marker distinguishes stored passwords
  from user data, including a password equal to the display placeholder. Shared credential
  updates are serialized and published atomically, and orphan cleanup handles case aliases.
  Dry-run output redacts user/license passwords and the license account.

- Named-socket lifecycle in the library (#336): `createNamedSocket(name, { mode, port,
  mcastGroup })`, `getNamedSocket`, `listNamedSockets` and `removeNamedSocket` are exported from
  the package root, with the `NamedSocketOptions`, `SocketEntry` and `SocketMode` types — the
  library form of `quickchr networks sockets create|remove`. A link created this way belongs to
  the caller: stopping or removing every machine on it leaves it in place, and the caller removes
  it, after those machines (removal still refuses a link in use). Links that `start()` creates
  for an unknown `socket::<name>` still go with their last machine. The library checks options
  at runtime, before anything is written, so a JavaScript caller gets the same refusals as the
  CLI for an unknown mode, a port outside 1–65535 or on `dgram`, and a group that is not IPv4
  multicast or not on `mcast` (a host name is still passed to QEMU to resolve); it also refuses
  an unknown option key, `autoCreated` included.
  Lookups read the registry from disk and return copies, so a link another process removed no
  longer shows up in a long-running caller.
  `examples/mlag --socket-mode` creates and removes its links through it in library mode.

- Link state by port name (#334): `chr.link("ether2", "down")`, the batch form
  `chr.link({ ether2: "down", ether3: "up" })`, and `quickchr set <m> --link ether2=down`
  (repeatable; the last value per port wins). It drops or restores carrier on the machine's own
  NIC through QEMU's `set_link`, so cable faults no longer need a raw `monitor()` call or the
  QEMU netdev id. `etherN` is the NIC's default RouterOS name, also after the guest renames it.
  Only that end changes: the far end of a socket link keeps carrier, so a cable pull is a call on
  both machines. Nothing is saved, and a new QEMU launch brings every NIC up. The whole batch is
  validated first; if QEMU refuses a port, the error names the ports already applied. `--link`
  can't be combined with the other `set` flags. `examples/mlag` uses it in both drivers.

- Per-NIC link speed and duplex (#335). `--add-network socket::bond-a,speed=10000,duplex=full`
  or `networks: [{ type: "socket", name: "bond-a", speed: 10000, duplex: "full" }]` sets what
  RouterOS reports as the port's rate and duplex. An LACP bond member needs both: with neither
  set, RouterOS shows `full-duplex: no` and gives the member LACP key 0. The comma options work
  after every specifier (`user,speed=1000`), and the string shorthands gain object forms
  (`{ type: "user", speed: 1000 }`) under the new `NetworkInput` type. Both values are optional
  and independent; they're stored at creation and reused on every boot, and `list`/`status` show
  them. Omitted values emit the same QEMU arguments as before, so existing machines are unchanged.
  Speed and duplex are fixed at creation, so `start` on an existing machine refuses values that
  differ from the stored ones instead of dropping them. Restating the stored values is accepted.

- `examples/mlag/`: an MLAG switch pair and two LACP-bonded hosts on named socket links.
  While host1 pings host2 every 100 ms it pulls cables, silences one end of the cable the
  stream uses, and cuts and restores the MLAG primary's power, then reports the longest gap
  of each step. `--lacp-strict` and `--no-lacp-fallback` try fixes from the MikroTik forum's
  MLAG known-issues thread. On 7.25.2 and 7.26beta7 it reproduces a CHR report from that
  thread: with a member silent at the host's end, the stream did not come back for the rest
  of the step (about 10 s of probing), locally and on all four CI platforms; with
  `--lacp-strict` it came back in about 2.5 s. LACP also needs every cable NIC to report
  full duplex, which the example sets with the new per-NIC `speed`/`duplex` options; with
  virtio-net's default (speed and duplex unspecified) RouterOS shows `full-duplex: no` and
  gives a bond member LACP key 0.
  It also drops one direction of a bond member with `fault()` (carrier kept), pulls the peer
  link, hangs the primary with `pause()`, and reboots it with `/system/reboot` (#346).
  `--mlag-init-delay` sets that bridge option, and `--capture <dir>` keeps a pcap of every
  cable end. On 7.25.2 a one-way drop kept the stream down for the whole 20 s step, in
  either direction, and it came back about 19 s after clearing was requested. The captures
  show the switch forwarding into a member it had already expired.
  `--json <file>` writes the run as one record: the options, the build, each machine's
  accelerator and boot time, and one entry per step with its gap, lost/sent probes, recovery,
  time to first reply, time until the lab was whole again, and which cables the stream used
  (#380). The examples smoke harness passes `EXAMPLE_ARGS` to the lab and writes that record
  under `EXAMPLE_OUTPUT_DIR`; `integration.yml` has a matching `example-args` dispatch input and
  uploads the record and any `--capture` pcaps as a `-results-` artifact. The lab now refuses
  an unknown, repeated or `--name=value` option before it boots, instead of ignoring it.
  Keep `--mlag-init-delay` at 3m or less: above that the reboot step outlasts its 4 min
  deadline and its end isn't measured reliably (examples/mlag/README.md).

### Changed

- QEMU now runs with `TZ=UTC` in its environment on every platform (#338), so capture
  timestamps are host UTC instead of ahead by the host's UTC offset. Nothing else quickchr
  gives QEMU depends on the host time zone.

- A named `listen-connect` link (the Windows default) now survives either end restarting
  (#356). With QEMU 8.0 or newer quickchr builds it as a `-netdev stream` pair whose
  connecting end retries (`reconnect-ms=200` on 9.2+, `reconnect=1` on 8.0–9.1), so either
  machine may start first, and a listening machine that stops and starts gets its peer back
  with the peer's QEMU untouched. Before, the listener had to start first, and restarting it
  left the link down until the other machine restarted too. QEMU 7.2, or a QEMU whose version
  quickchr can't read, keeps the old `socket` pair and its start order. The persisted mode,
  slots and port are unchanged, and a peer started by an older quickchr still links. A
  connecting machine that an older quickchr started keeps its non-retrying netdev until it
  next starts, so restart it once to get the recovery.
  A listening port something else holds is refused at start (`NETWORK_UNAVAILABLE`): QEMU's
  stream listener doesn't exit on a failed bind (it segfaults later, when the guest first
  sends on that NIC), so quickchr checks the port before the spawn and, for a background
  start (every spawn, including the hardware-accel boot retry and the device-mode power
  cycle), waits up to 10 s for QEMU to report the listener bound. On an error, or no
  confirmation, it stops QEMU, waits for it to exit, and fails the start; a QEMU that has
  already crashed fails it at once with the same "could not listen" error. A
  foreground start gets the port check only, and on QEMU 8.x, whose status can't tell bound
  from still binding, the second check is best effort. quickchr now reads QEMU's version only
  from a line starting `QEMU emulator version`, so a wrapper's banner can't pick the wrong
  backend.
  `examples/mlag` keeps booting the restarted switch last, so it still runs on QEMU 7.2.

- License credentials passed to the library as half a pair (#323): `start({ license: { level,
  account } })` without a password, or the reverse, used to take the missing half from the OS
  secret store, which can hold a different account. The missing half now comes only from
  `MIKROTIK_WEB_ACCOUNT` / `MIKROTIK_WEB_PASSWORD` or their `_FILE` forms; otherwise `start()`
  throws `INVALID_ARGUMENT`. Pass both, or neither to use the stored pair.

- `--add-network` refuses a comma in the base specifier (#335), because a comma now starts the
  NIC options. A TAP name with a QEMU-escaped comma (`tap:nic,,review`) can no longer be given on
  the CLI; the library's `{ type: "tap", ifname: "nic,,review" }` still works. The socket forms
  also refuse extra colon fields: `socket:listen:5201:typo` used to read as port 5201.

- `examples/cmr/` now defaults to RouterOS 7.26beta7 (beta6 was never published).
  Every study was re-run on it; `FINDINGS.md` has a beta7 column. The half-pair is
  unchanged: one credentialed `/cmr/device/pair` half-paired 7 of 9 times, as on
  beta5. Of the three beta7 changelog lines, client VRF and the same-version upgrade
  work; importing an export back onto the same controller still fails with
  `duplicate ids`.
- `examples/cmr/` has three new studies. `--study beta7` checks those changelog lines
  on any build. `--study isolated` and `--study transport` are controls for the
  half-pair: it still happens with the controller's `pair` typed on the serial
  console and `ether1` (user-mode networking) down on both routers, and over
  `/rest/execute`, a direct `POST /rest/cmr/device/pair`, or with `duration=30s`, so
  it is RouterOS behaviour, not the lab's. `exec(…, { via: "console" })` cannot run
  that control: its typed-ahead sentinel quits interactive views (#321).

### Fixed

- **Adding a NIC no longer renames a machine's extra disks** (#257). RouterOS names a disk
  by its PCI address, and on x86 quickchr's `-drive if=virtio` disks landed after every
  NIC, so each added NIC moved them and RouterOS gave the data disk a new `pcieN` name.
  That broke `/app` and container settings that named the disk. New machines now put
  every disk, NIC and the QGA channel at a fixed PCI slot, recorded as `pciLayout: 1` in
  `machine.json`: adding or removing a NIC leaves disk names alone, and adding a disk
  leaves interface names and MACs alone. Such a machine can have at most 8 extra disks
  and 16 NICs, and slot `0x1e` is kept free for a PCI bridge added with `--qemu-arg`.
  Machines created before this keep their old placement, and the old behavior with it;
  recreate one to get fixed slots.

- quickchr's `qemu-system-* --version` probe now times out after 10 s (#383). It had no
  limit, so a QEMU that cannot start could hang `doctor` and every command that reads the
  version. That happened with Chocolatey's QEMU 2026.12.2 (11.2.0-rc1), which was built
  without two DLLs it needs. `doctor` now reports a QEMU binary that is found but does not
  run as an error, naming the cause: the full timeout passed, or it exited non-zero. On
  Windows, Bun reports only the low byte of the exit status, so a missing DLL
  (`0xC0000135`) arrives as 53; `doctor` says what that byte may mean. A version line
  quickchr cannot parse, or a run that ends early with no exit code (a known Windows
  `spawnSync` anomaly), still reads as "version unknown".

- Instance credentials are isolated by data directory and machine name (#368), including
  pending passwords. Legacy name-only entries remain readable for booted guests in the
  default tree; pending users and custom trees must supply them again (see MANUAL.md). A failed credential-store lock
  release can be retried by the next write in the same process. `start --fg` refuses
  provisioning changes on a running guest before attaching, instead of discarding them.

- Named TCP links (`listen-connect`, the default named-link transport on Windows) and the
  low-level `socket-listen` specifier now listen on `127.0.0.1` only. They bound every interface,
  so while a link's peer wasn't connected, another host on the network could connect and exchange
  frames with the guest. This is a deliberate behaviour change: quickchr's own connectors always
  dialled `127.0.0.1` and keep working, but a peer on another host can no longer reach a
  `socket-listen` port, which was documented as binding `0.0.0.0`. For a cross-host L2 segment use
  `tap`/bridged networking or your own tunnel (#355).
- `quickchr remove` of a half-created machine (a directory with no `machine.json`, left by a
  `start()` killed before its first save) now also releases that machine's place on every named
  socket it had joined. Before, the link kept listing the removed machine as a member, and
  `quickchr networks sockets remove` refused it with "in use by …" forever (#350). If a
  named-socket registry file can't be read or isn't valid, the removal now stops with
  `STATE_ERROR` naming the file and keeps the machine directory, instead of leaving a link
  stuck. On a case-insensitive filesystem, a claim made under another spelling of the same
  machine is released too. A link
  already stuck this way by an earlier release is cleared by `quickchr networks sockets remove`
  (#352, below).
- A named socket that lists a member whose machine no longer exists (its machine directory is
  gone: a start killed on an earlier release, or a directory deleted by hand) no longer blocks
  the link (#352). `quickchr networks sockets remove <link>` and the library's
  `removeNamedSocket()` drop such members, then refuse only while a member is still listed; the
  CLI prints `dropped stale member <name> (machine no longer exists)` to stderr for each. A start
  into a two-member link whose ends are both taken drops a dead holder and takes its end, with
  the same line, instead of failing with `NETWORK_UNAVAILABLE`. A member whose directory exists
  without a readable `machine.json` is never dropped (it may be a start in progress);
  `quickchr remove <name>` clears it. `quickchr doctor` has a new **Named sockets** warning,
  shown only when a link lists either kind, naming the command that clears each. Nothing else
  prunes: `list` and the library lookups only read.
- A named socket created with an omitted port after one at port 65535 was given port 65536.
  Allocation now takes the lowest free port from 4000 once it passes 65535 (#336).
- QGA works again: `quickchr exec --via=qga` and the library's QGA calls no longer
  time out against a running guest agent. The `0xFF` byte RouterOS sends before the
  sync reply was decoded as UTF-8 before it was stripped, so the reply never parsed and
  every call failed with a misleading "requires KVM" timeout (#324).
- The QGA sync handshake now drops stale bytes before RouterOS's `0xFF` marker and
  waits for the reply with its own ID, so leftover output from an earlier session no
  longer stalls or misleads it. A `ÿ` in a QGA reply is no longer deleted.

## [0.7.0] — 2026-11-24

### Breaking (0.7.0)

0.7.0 goes to npm `next` first. Each item is described in full in its entry below;
this list is what to check when upgrading from 0.6.x.

- **Provisioning now sets `/system/identity` to the machine name**, for library
  callers as well as the CLI. Pass `--no-identity` (`StartOptions.identity: false`) to
  keep the current identity. A machine name over 64 bytes, possible only from an older
  release, fails the step. (#265)
- **`--no-network` / `networks: []` means no NICs at all.** It used to fall back to the
  default user NIC. Such a machine can't be waited on or provisioned, so a waiting
  `start` and `add()` with provisioning options are refused. `--no-network` with
  `--add-network` is an error: drop `--no-network`. (#287)
- **The default guest arch under Rosetta is arm64.** An x64 Bun on Apple Silicon used
  to pick an x86 guest and image when no `arch` was given. Pass `--arch x86`
  (`arch: "x86"`) to keep that. (#293)
- **`remove` / `removeOrphan()` refuse with `MACHINE_RUNNING`** when the directory's
  QEMU is still alive, where they used to delete the directory. (#294)

### Added

- **Provisioned machines are named after themselves.** When quickchr provisions a
  machine (packages, device-mode, license, `--add-user`, `--disable-admin` or
  `--secure-login`, including the `secure-login` setting), it now also sets
  `/system/identity` to the machine name, so machines are told apart in WinBox, MNDP
  neighbor lists, the console prompt and `/app` container host names. A boot-only
  start leaves the current identity in place, and `set` never renames. Opt out with
  `--no-identity` on `add`/`start` (`StartOptions.identity: false`); the opt-out is
  kept as intent, so `clean()` and a plain `start` replay it. **Library callers that
  provision get this by default too.** The step is recorded as `identity` in
  `machine.json`'s `provisioning.steps`. RouterOS caps an identity at 64 bytes: every
  name quickchr creates now fits, but a longer name from an older release fails the
  step; start that machine with `--no-identity`. (#265)
- **Receive ports for traffic the guest sends** (TZSP, syslog, NetFlow).
  `quickchr add lab --receive tzsp` reserves a named port: the guest sends to
  `10.0.2.2:37008` and a host listener binds `127.0.0.1:37008`, unconnected. SLIRP
  hides which machine sent a datagram, so the port is the label, and it is unique
  across machines; a clash names the next free port (`--receive tzsp:37009`).
  Known names fill the port: `tzsp` 37008, `netflow` 2055, `ipfix` 4739, `syslog`
  5514. `quickchr set <name> --receive …` / `--no-receive <name>` work on a running
  machine with no restart, since quickchr only reserves the port and adds no forward.
  Library: `StartOptions.receivePorts`, `parseReceiveSpec`, `WELL_KNOWN_RECEIVE_PORTS`,
  `ChrInstance.receive`, `addReceivePort()`, `removeReceivePort()`. `--forward tzsp`
  now says to use `--receive`. (#299)
- `quickchr inspect` / `descriptor()` add `hostGateway` (`{ address: "10.0.2.2",
  captureInterface }`, or `null` when the machine has no user-mode NIC) and
  `receive` (receive ports keyed by name). Additive: `descriptorVersion` stays 1.
  `quickchr list <name> --json` adds `receivePorts`. (#299)
- `ChrInstance.changeReceivePorts({ remove, add })` applies a receive change as one
  validated step; `set --no-receive x --receive x:<port>` uses it, so a refused move
  keeps the old slot. (#299)

### Changed

- `examples/cmr/` has a new `--study repair`. It half-pairs a fresh client,
  then tries a controller CMR restart, a client reboot or a controller reboot.
  On 7.26beta5 none of them fixed it: each left the client pending (18 of 18).
  One bare `/cmr/device/pair` did, and every repaired pairing survived a
  controller CMR restart. `FINDINGS.md` also gains the `--probe` demo from an
  Intel Mac (HVF), corrects why the 85 s first connect times out (every lab
  router's user-mode NIC is 10.0.2.15), and takes the MNDP TTL (TLV 19) and
  header counter from m2ir's grounding.

### Fixed

- **`--no-network` / `networks: []` now gives a machine no NICs, as documented.**
  An empty list used to fall through to the default user NIC, and even with no
  network options QEMU adds its own default NIC; quickchr now passes `-nic none`.
  Such a start is refused unless it doesn't wait for boot (`--no-wait`, `--fg`),
  since quickchr reaches the guest through the user NIC, and `add()` refuses
  provisioning options on a machine with no user NIC (it could never apply them).
  `--no-network` together with `--add-network` is now an error; to use only the
  networks you list, pass `--add-network` alone. If you relied on the old behaviour,
  drop `--no-network`. `descriptor()` on a machine with no user NIC now reports
  `rest-api`, `native-api` and `ssh` as unavailable and lists no `customForwards`,
  since QEMU forwards host ports only through the user NIC. (#287)
- **`QuickCHR.add({ onProgress })` no longer prints image lines to stdout.** `add()`
  dropped its logger on the way to the image cache, so `Using cached image…` and the
  download lines went to `console.log` even with a progress callback. (#290)
- **`quickchr remove` / `removeOrphan()` no longer deletes a directory whose QEMU is
  still running.** A start killed after spawning QEMU but before saving `machine.json`
  leaves a live VM behind an unreadable directory; removing it used to strand that VM
  untracked. quickchr now writes `qemu.pid` immediately after spawning (it used to wait
  out a 1.5 s startup check) and removes it once a stopped QEMU has exited. A removal
  refuses with `MACHINE_RUNNING` and deletes nothing when that pid is alive and its
  command line names a file in the directory (compared by canonical path, so a
  symlinked data dir matches), with a `kill` hint. When the identity cannot be checked
  (Windows, another user's process on macOS), it still refuses, without a kill hint,
  and says to delete `qemu.pid` if the process is not this machine's QEMU. With no
  usable `qemu.pid` (an older release wrote it late), Linux and macOS look for a
  `qemu-system-*` process with a file in the directory and refuse the same way. (#294)
- **The default guest arch is arm64 on Apple Silicon, even for an x64 Bun under
  Rosetta.** With no `arch` (or `"auto"`), `add()`/`start()`, `cacheKey()`/`cacheAdd()`
  and the setup wizard read `process.arch`, which is `x64` under Rosetta. They picked an
  x86 guest, which then ran under cross-arch TCG with the 15× budget, and the cache
  helpers keyed the x86 image. They now use the physical host's arch, read from
  `hw.optional.arm64`. The new `hostChrArch()` export tells a consumer which arch the
  default will be. Precedence: the CLI uses the `default-arch` setting when `--arch`
  is omitted; an explicit `--arch auto`, or an omitted `arch` in the library API,
  selects the physical host's arch. `quickchr doctor` now treats a missing QEMU (or
  UEFI firmware) as an error only for that default arch, and `QuickCHR.doctor(arch?)`
  takes it. (#293)
- **Windows: boot-failure reports listed no forwards with a hex socket handle.** QEMU on
  Windows prints `info usernet`'s FD column as a hex socket handle (`41c`), and the
  parser accepted digits only, so it dropped those rows — the forward outcomes in a
  Windows boot-failure report could miss forwards that were in fact bound. Found by the
  new #57 CI probe (#304).
- **Windows: commands that look up a binary are faster.** quickchr resolved each command
  on PATH by spawning `where.exe`, about 75 ms per lookup on a GitHub windows-latest
  runner, and `quickchr doctor` made nine of them (~0.7 s). On Windows, lookups now happen
  in process and follow `where.exe`'s order: the current directory, then each PATH entry,
  trying `PATHEXT` extensions in order. `doctor --json` went from ~765 ms to ~170 ms
  there. Linux and macOS still use `which`. (#269)
- A library `start({ dryRun: true })` naming an existing, stopped machine launched
  it. It now returns a preview handle without spawning QEMU. (#303 review)
- Port allocation now sees stopped machines' explicit forwards and in-flight creations'
  resolved forward ports, so an explicit `portBase` or `--forward` can no longer land on
  a port another machine holds. `machine.json` is written atomically (temp file +
  rename), explicit forwards are checked against other machines' whole port blocks,
  and `list`/`get` refreshing a dead machine's status take the machine lock and patch
  only the status fields instead of rewriting a possibly stale record; a `start` that
  meets such a refresh waits for it instead of failing. Replacing `machine.json` keeps
  its file mode. If Windows still refuses the replacement after the retries, the save
  fails with `STATE_ERROR` and leaves the old file instead of writing it in place.
  (#303 review)
- `license()` ran without the machine lock, so a concurrent `set --receive` could save an
  older copy of `machine.json` over the license, and a `clean` could reset the disk after
  the guest verified the level, leaving the record claiming a license the fresh disk did
  not have. The renew, its verification and the record now all happen under the lock.
  (#303 review)
- If saving `machine.json` fails right after QEMU spawns, the new QEMU is stopped instead
  of being left running with nothing recording it. A status refresh in `list`/`get`
  whose save fails no longer fails the call. `start --dry-run --receive` now checks the
  slot (user NIC, port conflicts) as a real start does. (#303 review)
- **`timeoutExtra` now applies when `start()` boots a machine that already exists**:
  one `add()` made, or one that has booted before. Only a new machine's start used to
  add it. On the CLI, `quickchr start <name> --timeout-extra` and the `timeout-extra`
  setting now apply to every start, as MANUAL §10 says. (#291)

### Documentation

- MANUAL §4 has a new section, "Using quickchr in another project's tests": download
  the image first with `cacheAdd()`, then create and boot with one `start()`, keep
  stdout clean with `onProgress`, size the test hook's timeout from
  `defaultBootTimeout`, and remove the machine in teardown. (#296)

## [0.6.0] — 2026-11-19

### Breaking (0.6.0)

0.6.0 goes to npm `next` first. Each item is described in full in its entry below;
this list is what to check when upgrading from 0.5.x.

- **macOS `shared` / `bridged:<iface>` no longer fall back to native vmnet** when no
  socket_vmnet daemon is serving. They fail with `NETWORK_UNAVAILABLE` naming
  `quickchr networks create <net>`, a one-time sudo step. Running quickchr as root keeps
  the native path. QEMU older than 7.2 is refused for these networks. (#256)
- **A waiting `start` with no `user` NIC is refused** with `INVALID_NETWORK`. Any
  `--add-network` replaces the default NIC, so add `--add-network user` or pass
  `--no-wait`. (#268)
- **A relative `QUICKCHR_DATA_DIR` is refused** with `STATE_ERROR`. (#276)
- **Library types**: `LicenseLevel` is `"p1" | "p10" | "p-unlimited"` (inputs take
  `LicenseLevelInput`, which still accepts `"unlimited"`); `ResolvedNetwork.wrapper` is
  removed; `PlatformInfo.socketVmnet.client` is optional. Under
  `exactOptionalPropertyTypes`, widened output properties such as `MachineState.pid`
  can be present and `undefined`. (#261, #262, #256, #285)
- **New error code** `PERMISSION_DENIED`: `stop`, `shutdown`, `remove`, `clean` and
  `set --device-mode` refuse a machine whose QEMU another user owns. (#259)

### Added

- Library: `defaultBootTimeout(arch, withPackages?, accel?)`, `accelTimeoutFactor` and
  `detectAccel` are exported, so a caller can derive its own timeouts (a test's, a
  job's) from the boot budget `start()` uses instead of copying it. The budget is per
  boot attempt: under `kvm`/`hvf` a fresh `start()` may respawn QEMU once and wait it
  again, and provisioning waits on top. `accel` defaults to `tcg`, the slowest case;
  `StartOptions.timeoutExtra` is not included. (#285)
- `quickchr networks create | status | restart | remove <net>` manage macOS host
  networks. `<net>` is `shared` or `bridged:<iface>`, the same specifier machines
  use. `create` installs lima-vm's upstream socket_vmnet (pinned version and
  sha256, not Homebrew) and one LaunchDaemon per network, after showing everything
  it will install; that one step needs sudo, and machines then attach without it.
  `status` needs no sudo and tells "service not loaded", "service not running" and
  "socket not accepting" apart. `remove` warns that the service is host-wide and
  its confirm defaults to no. (#256)
- `quickchr networks status --json`: one object per managed network (launchd state,
  pid, socket probe, plist/socket/log paths), with the same exit status as the text
  form. (#270)

### Changed

- `examples/cmr/` is now the CMR grounding lab and defaults to RouterOS
  7.26beta5 (`--version` or `QUICKCHR_CMR_VERSION` selects another build).
  `FINDINGS.md` records CMR behaviour per build, with its source. The new
  `--study pairing|policy|recheck` modes each boot a two-CHR lab, answer one
  question and write raw evidence with `--report`. Curated reports are in
  `evidence/<build>/`. Labs pair clients with `pairClient()` in
  `tool/pairing.ts`. It approves the controller side first and requires
  `run-script` to select the client: on 7.26beta5 the manual's single
  credentialed `pair` left 7 of 9 fresh clients half-paired. Teardown is by
  machine-name prefix, and a failed removal is reported.
- `examples/cmr/` can record its links: `--sniff` streams every router's
  RouterOS sniffer to the host over TZSP. The report gains a `wire` section
  (MNDP announcements, TCP/54321 segments, lab events on one clock). A new
  `--study wire` times the first connect and the half-pair by discovery method.
  On 7.26beta5, MNDP TLV 18 flags a CMR controller (`running=cmr`). The 85 s
  first connect is a SYN sourced from the management NIC. The half-pair
  matched the client's fourth pairing message in every trial, and both
  discovery methods committed 3 of 16. The TZSP/MNDP decoder (`tool/tzsp.ts`) has no quickchr imports, so
  it can move to a shared package.
- A `networks create` or `restart` whose service does not come up now prints the
  end of the helper's log, which is world-readable, instead of a `sudo tail` hint,
  and names both `restart` and `remove` as the way out. (#270)
- On macOS, `shared` or `bridged:<iface>` with no socket_vmnet daemon now fails with
  `NETWORK_UNAVAILABLE` naming `quickchr networks create <net>`, instead of falling
  back to native vmnet, which only works with QEMU as root. Running quickchr as root
  keeps the native path. (#256)
- macOS `shared` and `bridged:<iface>` networks served by a socket_vmnet daemon
  now attach with QEMU's `-netdev stream` (QEMU 7.2+) instead of wrapping QEMU in
  `socket_vmnet_client`. A machine can have **more than one** socket_vmnet network
  (for example shared and bridged), where before it failed with "only one wrapper is
  supported". On QEMU 9.2+ each such NIC carries `reconnect-ms`, so restarting the
  daemon no longer leaves the VM's network down until the VM restarts. QEMU older
  than 7.2 is refused for these networks with `NETWORK_UNAVAILABLE`. Before booting,
  `start` connects to each socket_vmnet socket and fails with `NETWORK_UNAVAILABLE`
  when it is missing, stale or not permitted, instead of booting with that link down.
  Boot retries recheck the socket. A failed first-boot retry rolls back the new
  machine so the original provisioning request can be repeated (unless
  `QUICKCHR_PRESERVE_ON_FAILURE=1` retains it for diagnosis). A failed device-mode
  restart leaves the existing machine stopped with its old PID cleared.
  Machines already running under `socket_vmnet_client` need a restart to switch.
  Library: the
  optional `ResolvedNetwork.wrapper` field is gone, since nothing sets it. (#256)
- macOS socket_vmnet networks are found by their **socket**, not by the
  `socket_vmnet_client` binary, so a daemon installed without Homebrew works.
  `quickchr networks` and `doctor` now connect to each socket and report it as
  accepting, stale, missing or not permitted. The wizard checks the same way for
  `shared` and `bridged:<iface>`, and offers `shared` even before it exists, with the
  `networks create` step to run.
  Library: in `PlatformInfo.socketVmnet`, `client` is now optional and `daemon` is
  new. (#262)
- `bridged:auto` prefers a port with link: an unplugged Ethernet adapter no longer
  wins over working Wi-Fi. Every wired adapter counts, including USB and dock
  adapters named by chip or vendor ("USB 10/100/1000 LAN"). With no link anywhere it
  keeps the Ethernet-first order.
  `networks interfaces` shows a Link column. (#256)

### Fixed

- `start` refuses a machine with no `user` NIC when it would wait for the boot,
  instead of sitting silent until the boot timeout (and a boot retry). Any
  `--add-network` replaces the default NIC list, so `--add-network bridged:en0`
  alone left no port forward for the REST wait to reach. The refusal is
  `INVALID_NETWORK`, raised before anything is downloaded or spawned, and its hint
  names `--add-network user --add-network <spec>` or `--no-wait`. `--no-wait`,
  `--fg` and `frozen` starts are unaffected. Provisioning without a `user` NIC
  (`NETWORK_UNAVAILABLE`) is now refused before the image download, including
  first-boot provisioning recorded by `add` (it used to boot and time out). A
  waiting `continue` on such a machine is refused before it resumes the guest. (#268)
- The data dir can no longer resolve relative to the working directory. With `HOME`
  unset or empty it fell back to `.local/share/quickchr` under the current directory,
  while the config dir used the real home. The data dir, config dir and completion
  paths now share one rule (`HOME`, then `USERPROFILE`, then the OS account's home
  directory), and a relative `QUICKCHR_DATA_DIR` is refused with `STATE_ERROR`. On
  Windows a drive-relative path (`\quickchr`) counts as relative. (#276)
- `snapshot list` on a running machine no longer lists partial snapshots (present on
  some disks only), which `load` cannot restore. Its dates and ids now come from the
  qcow2 metadata, as on a stopped machine: the monitor prints host local time, which
  was labeled UTC, and `--` for the id. When that metadata is readable, a running and
  a stopped `list` give the same ids and dates. A stopped `list` reads `boot.qcow2`
  only, so it can still show a partial snapshot. Docs: `snapshot --help` and MANUAL say a
  snapshot covers the boot disk and every `--add-disk` disk, MANUAL no longer claims
  `delete` works on a stopped machine, and extra disks are named as RouterOS shows
  them (`/disk` slots `pcie1`, `pcie2`, unformatted). (#266)
- A project whose tsconfig sets `exactOptionalPropertyTypes`, as the tikoci house
  tsconfig does, can import the library. quickchr ships its TypeScript source, so the
  consumer's `tsc` checked it under the consumer's flags and reported 84 errors that
  `skipLibCheck` does not skip. quickchr now builds under the house tsconfig itself, and
  `bun run check` type-checks the packed package as such a consumer. Library: optional
  properties that take a forwarded `undefined` are typed `x?: T | undefined`, so inputs
  accept what they accepted before. For a consumer with `exactOptionalPropertyTypes`,
  a widened output property (such as `MachineState.pid`) can be present and
  `undefined`, so check the value rather than only `"pid" in state`. `typescript` moved from
  `dependencies` to `devDependencies` (and to 7.0.2), so installing quickchr no longer
  installs TypeScript. (#285, #278)
- Trial licenses (#261). `--license-level unlimited` (and `--level unlimited` on
  `set --license` and `license`) failed with HTTP 400: RouterOS spells it
  `p-unlimited`. quickchr now sends `p1`, `p10` or `p-unlimited` and still accepts
  `unlimited` as `p-unlimited`. An unknown level is refused before any download.
  Help and the wizard now list `p-unlimited`. `start --license-level` no longer
  requires `--license-account`/`--license-password` or the env vars: like
  `set --license`, it falls back to the stored credential, and it refuses before
  booting when no credential is found anywhere. `add` now takes `--license-level`.
  It records only the level, never the credentials, and the first `start` applies
  it. A level given on that first `start` replaces the recorded one, and a
  `start` that names credentials but no level uses the recorded level. `clean`
  keeps that level, like other provisioning intent. `set --license --level` (and
  `instance.license()`) now follows the same rule, as `set --device-mode` does.
  `clean` replays the level, and a later `start` with the same level counts as
  already applied instead of being refused. The
  provisioning-window refusal now names the level in its
  `quickchr set <name> --license --level <level>` route. Library: `LicenseLevel` is
  `"p1" | "p10" | "p-unlimited"`. Inputs take `LicenseLevelInput`, which also
  allows `"unlimited"`. `MachineState.license` records the requested level, and
  `normalizeLicenseLevel` is exported.
- A machine whose QEMU belongs to another user (for example one started with
  `sudo quickchr start` for native vmnet) is no longer read as dead. `list` used to
  save it as `stopped`; after that `stop` claimed success, `shutdown` said "already
  stopped" while QEMU kept running, and a later `start` could launch a second QEMU on
  the same disk. It now stays `running`, `list` marks it `(other user)` (and
  `foreign: true` in `--json`), and `stop`/`shutdown`/`remove`/`clean` refuse with
  the new `PERMISSION_DENIED` code and a hint that runs the command as the owner
  against the same data dir (`sudo env QUICKCHR_DATA_DIR=… quickchr <action> <name>`),
  as does `set --device-mode`, whose power-cycle would otherwise have launched a
  replacement QEMU beside the live one. A machine an older version already saved as
  `stopped` has lost its pid and cannot be detected: stop that QEMU (as root) before
  running `start`, `remove` or `clean` on it.
  `stop --all` reports such a machine, stops the rest, and exits 1. (#259)
- `quickchr networks` no longer reports a dead socket_vmnet daemon as running. The
  old check took any `socket_vmnet` process as proof, so a leftover Homebrew socket
  read as running while only a bridged daemon was up. (#262)

## [0.5.6] — 2026-11-07

First `latest` release since 0.5.4, so upgrading from `latest` also brings in
everything in [0.5.5](https://github.com/tikoci/quickchr/releases/tag/v0.5.5), including the Bun >= 1.4.3 minimum.

### Fixed

- arm64 machines find UEFI firmware that lives beside the QEMU quickchr runs,
  not only at the standard install paths. When no standard path has it,
  quickchr asks `qemu-system-aarch64 -L help` for that QEMU's data dirs and
  looks for the same firmware layouts there. A QEMU installed under another
  prefix, or relocated by a wrapper that passes `-L`, no longer fails with
  `MISSING_FIRMWARE`. (#254)

## [0.5.5] — 2026-11-02

### Added

- `quickchr set <name> --package <pkg>[,<pkg>...]` installs extra packages on a
  running machine: SCP upload, reboot to activate, wait for REST. Repeatable and
  comma-separated like `--add-package`. The `PROVISIONING_WINDOW_CLOSED` refusal
  for `--add-package` now names this command instead of the library API. (#24)
- `doctor` reports the configured HTTPS egress proxy (`HTTPS_PROXY`/`https_proxy`,
  `ALL_PROXY`/`all_proxy`, credentials redacted) or direct egress, and warns when
  acceleration is TCG-only. (#210)

### Changed

- The documented minimum Bun version is 1.4.3 (README, MANUAL, CONTRIBUTING,
  and `engines.bun` in `package.json`, which Bun does not enforce). Bun 1.4.2
  and older return proxy CONNECT refusals as plain HTTP responses, and the
  proxy diagnostics are verified only on 1.4.3 and newer. The docs said
  Bun 1.1. (#232)

### Fixed

- The hedged "HTTP 403 via the egress proxy" error names the right Bun version.
  It said proxy CONNECT refusals arrive as responses on Bun older than 1.4.4.
  Checked against a live refusing proxy, Bun 1.4.3 already throws
  `ERR_PROXY_TUNNEL`, and only 1.4.2 and older return the proxy's 403 as a
  response, so the message now says "older than 1.4.3". (#232)
- `upload()`, `download()`, `installPackage()` and `quickchr set --package` work
  on `--secure-login` machines. They failed with `Permission denied (publickey)`:
  RouterOS refuses password login for a user that has an SSH key, and SCP never
  offered the managed `quickchr` key. It now does, and still falls back to the
  password for users without a key. (#229)
- Repeated `--flag=value` options are no longer silently dropped:
  `--package=a --package=b`, and mixed forms like `--add-network user
  --add-network=socket::lab`, keep every value, as the space form always did.
  A single-value flag given twice now takes the last value; `--name a --name b`
  used to discard both and auto-generate a name. (#231)
- `exec`'s default `auto` transport now retries refused/unreachable REST
  connections (up to 3 retries, 2 s apart), then falls back to the serial
  console. Resets, timeouts, unknown errors and HTTP failures surface without
  replay: the command may already have executed. Explicit `--via=rest` still
  sends exactly once. Previously wrapped transport errors prevented any
  console fallback. Console execution and fallback also resolve stored machine
  credentials so reloaded provisioned machines can authenticate. (#135)
- `installPackage()` enforces the post-boot preconditions instead of failing
  mid-operation: a stopped machine is refused with `MACHINE_STOPPED`, a machine
  with no user-mode NIC with `NETWORK_UNAVAILABLE`, and a machine whose REST API
  does not answer with `BOOT_TIMEOUT` — before anything is uploaded. It also
  throws when the guest rejects the activating reboot (`PROCESS_FAILED` on
  401/403, `REBOOT_FAILED` otherwise), when the guest never goes down for it,
  and when the guest does not come back afterwards (all three used to report
  success) — always before anything is recorded, so a failed install never
  reads as applied later. It uploads over SSH with the machine's own
  credentials instead of factory `admin:` (so `--disable-admin` machines work),
  and records the `packages` provisioning step so a later `start` with the same
  packages is a no-op. (#24)
- SCP transfers with a non-empty password (`upload()`, `download()`,
  `installPackage()` on a machine with a provisioned user) failed with
  "Permission denied": `SSH_ASKPASS_REQUIRE=prefer` skips askpass when DISPLAY
  is empty, so ssh fell back to stdin and submitted an empty password. Now
  `force`, which runs askpass regardless of DISPLAY.
- In sandboxed cloud sessions whose egress proxy refuses a MikroTik host,
  downloads and channel resolution fail fast naming the refused host and the
  allowlist fix, instead of retrying or blaming the network. (#210)
- A proxy 407 (missing credentials) gets its own hint; a proxy 5xx keeps its
  retries as the transient failure it is. (#210)
- HTTP 403 verdicts blame the egress proxy only when a proxy is actually
  configured for the URL; direct 403s keep the generic origin verdict. (#210)
- `cache key` rethrows proxy-attributed channel-resolution failures with their
  remediation hint instead of returning the `unresolved` sentinel. (#210)

## [0.5.4] — 2026-10-29

### Fixed

- `start <name>` on an existing machine no longer resolves the stable channel over
  the network first — it boots the machine's recorded version, so restarting works
  offline and no longer hangs when `upgrade.mikrotik.com` is slow. (#233)
- Snapshot operations use operation-sized QEMU monitor budgets (savevm/loadvm
  120 s, delvm 60 s) instead of inheriting the 5 s fast-query default, fixing
  intermittent `savevm` timeouts on loaded hosts. (#80)

### Documentation

- MANUAL: new "Claude Code cloud sessions and other proxied sandboxes" section,
  covering the environment network access to allow, a setup script that installs
  QEMU and pre-fetches a CHR image, and measured TCG boot times. (#210)
- MANUAL: `exec` output uses CRLF line endings (RouterOS console style); strip
  `\r` before hashing or diffing. (#212)

## [0.5.3] — 2026-10-28

### Added

- **`add`/`start --qemu-arg <argv-element>` passthrough.** Repeatable, one QEMU
  argv element per occurrence (space form only), appended verbatim after
  quickchr's own args — a lab escape hatch for QEMU surface quickchr does not
  model, e.g. `-M pc,pcspk-audiodev=cap -audiodev wav,id=cap,path=...` to
  capture the CHR PC speaker on x86. `add` records the args to `machine.json`
  for every boot; `start` takes session args that replace the stored ones for
  that boot only. Library: `StartOptions.qemuArgs`. (#213)
- **`start --frozen` + `quickchr continue` for pre-init lab workflows.**
  `--frozen` boots held at reset (`-S`) with a gdbstub on
  `<machineDir>/gdb.sock`, skipping the boot wait; `continue` resumes with one
  monitor `cont` and waits for REST-ready by default (`--no-wait` to return
  immediately, `--timeout-extra` to extend the wait). Frozen is per-boot
  intent, not config — `stop` clears it and `list` marks frozen machines.
  `set` can replace or clear recorded `--qemu-arg` passthrough on a stopped
  machine. Library: `StartOptions.frozen`, `instance.continue()`. (#214)

## [0.5.2] — 2026-10-23

### Fixed

- Setup refuses a missing `qemu-img` before prompting or downloading, with the host
  install remedy, instead of skipping disk prompts and then failing to create the
  default qcow2 disk. (#208)
- Correct disk defaults and prerequisites, storage paths, help for generated names
  and fresh starts, managed-login flags, and manual image links. (#206)

### Changed

- Pin the tested Bun runtime to 1.4.4. `doctor` reports the tested pin and warns
  when the running Bun is older; the pin ships with the npm package. (#207)

## [0.5.1] — 2026-10-22

Prerelease for QA on npm `next`; `latest` stays on 0.4.8 until QA passes, and 0.5.1 may
then be promoted to `latest`.

### Changed

- **Release channels are npm dist-tags, not odd/even minors.** `release.yml` takes an
  `npm-tag` input (`next` by default, or `latest`); a `latest` release also moves `next`,
  and a version older than the registry's `latest` is refused. `scripts/release-prep.ts`
  no longer infers the tag from the version.
- **`start --install-deps` is now an error.** It was accepted but nothing ever read it, so
  it never installed anything. The error points to `quickchr doctor`, which lists missing
  host dependencies and how to install them. `StartOptions.installDeps` is deprecated and
  ignored, and will be removed in a later minor. (#193)
- **The 10 GiB free-space floor is gone.** Creating a machine or filling the cache now
  needs what the operation writes plus a 2 GiB reserve, on each filesystem it writes
  to, less what other quickchr operations in progress have claimed there. About 2.2 GiB free is enough
  for a create from a warm cache, and about 2.6 GiB for a cold one with packages. The
  reserve is the new `storage-reserve` setting (`QUICKCHR_STORAGE_RESERVE`). When space
  is short, quickchr first evicts what the cache can spare, measures again, and only
  then refuses. The `INSUFFICIENT_DISK_SPACE` message now says what was needed, what
  was evicted and what was kept. `doctor` measures the data dir's filesystem and warns
  below reserve + 2 GiB. (#199)
- **The cache cap now counts package archives and interrupted downloads.** Only images
  were counted before, so a cache could sit well over `cache-max-size` (one host: 3.4 GiB
  against the 2 GiB cap, 1.3 GiB of it packages). Expect the first automatic prune after
  upgrading to evict more than usual. An all-packages ZIP and its extraction are one
  entry. Stale `.part` downloads are pruned first. Eviction never removes an entry an
  operation in progress is reading (a short-lived lock and per-operation leases),
  and automatic eviction also skips anything used in the last 30 minutes. A cache hit counts as a use, so `cache prune --max-age`
  now means "not used for". Files quickchr didn't write are listed and never deleted.
  `cache list --json` entries gain `kind` and `paths`. (#199)
- **qcow2 machines no longer keep a raw copy of the image.** A new qcow2 machine (the
  CLI default) used to hold both `disk.img` and `boot.qcow2`; only `boot.qcow2` is ever
  booted. The qcow2 is now converted straight from the cached image, saving 128 MiB per
  x86 machine. It is written to a temporary file and checked before it replaces
  anything, so an interrupted conversion is not mistaken for a disk. `clean` removes the
  leftover `disk.img` from older qcow2 machines; nothing else deletes it. (#199)
- **`start <name>` says when it created the machine.** A name no machine has (a typo,
  or a machine removed earlier) boots a fresh factory CHR, and the output used to read
  the same as resuming one. It now prints `<name> created and started`, or
  `created — not waiting for RouterOS` with `--no-wait`. A machine that already
  existed, including one from `add`, still prints `started`. (#194)

### Fixed

- **Examples no longer hide a failed teardown.** `runExample()` in `examples/lib.ts`
  used to drop any `remove()` error, so a leaked machine showed up only as a leftover
  later. It now prints the machine name and the error, still removes the other
  machines, and exits 1 even when the example itself passed. The example's own error
  is printed first. (#145)
- Docs: `exec --help`, the MANUAL and the `ExecResult` TSDoc say that exit 0 means
  the command was delivered, not that RouterOS accepted it: `/rest/execute` answers
  HTTP 200 with the rejection text. For a pass/fail exit code they point to
  `centrs execute --quickchr <name> --yes <command>`. quickchr does not parse RouterOS error
  text. (#142)
- **Cache deletes report failures.** `cache prune`/`clear` and the automatic prune
  used to count a file as freed even when deleting it failed. Failures are now listed,
  are not counted as freed, and make `cache prune`/`clear` exit 1. (#199)
- **Windows: cache publishes retry a sharing violation.** Publishing a download,
  extraction or boot disk by rename could fail with `EPERM` while Defender or the
  indexer still had the fresh file open. It now retries `EPERM`/`EACCES`/`EBUSY` for up
  to about 1.6 s before failing. (#202)
- **A qcow2 machine restarts without `disk.img`.** Restart used to refuse with
  `MACHINE_NOT_FOUND` when the unused raw copy was missing. (#200)
- **A booted machine's missing disk is an error, not a factory reset.** If `boot.qcow2`
  or an extra disk went missing, restart rebuilt it, from the raw copy or blank, and
  booted a factory router under the configured machine's name. It now refuses with
  `MACHINE_NOT_FOUND` and points to `quickchr clean`. A machine that has never booted
  still gets its disks built. (#200)
- Root `--help` now lists `qga`. (#193)
- Docs: the MANUAL `StartOptions` table no longer calls `version` and `channel`
  mutually exclusive; `version` wins and passing both warns. README no longer says `stop`
  shuts a machine down cleanly; it points to `shutdown`. The MANUAL also covers
  `cache list`/`prune`/`clear` and their flags, `start --all` handling of
  `--secure-login`, `--no-device-mode`, and why the CLI and library default
  `bootDiskFormat` differently. (#193)

## [0.5.0] — 2026-10-22

### Breaking (0.5.0)

0.5.0 is a pre-release (npm `next`), and the clean break where the CHR and
provisioning quirks agents work around get fixed.

- **Removed `ChrInstance.tzspGatewayIp`**, the alias deprecated in 0.4.8. Use
  `hostGatewayIp` — the same value, `"10.0.2.2"`. Migration is a rename at the call site.
  A unit test now asserts the property is gone. (#186)
- **`start --bg` / `--background` are deprecated and do nothing.** Background was
  already the default, and the flag never made `start` return early — it only chose where
  the serial console went. It is still accepted, and warns on stderr. Use `--no-wait`.
  `--fg` and its `--no-bg` / `--no-background` spellings are unchanged. (#159)
- **A first-boot `BOOT_TIMEOUT` on a machine `add` created resets it instead of removing
  it**: disk back to the factory image, `machine.json` back to the record `add` wrote, so
  the retry is `quickchr start <name>` again. A machine `start` created in the same call is
  still removed. (#182)

### Fixed

- A restart `BOOT_TIMEOUT` stops and preserves previously booted machines, including
  configured boot/extra disks, stored credentials and diagnostics. Retry with `start`
  or explicitly `remove`; preservation no longer requires an environment override.
  New machines still clean up automatically and existing first boots still reset. (#189)

- Stop help and API documentation now describe QEMU SIGTERM/SIGKILL accurately;
  the manual previously called it a graceful guest shutdown. (#143)

- `start --all` refuses options it cannot apply, including provisioning flags and
  foreground mode, instead of silently dropping them on a `--no-wait` start.
- Restarting an existing machine uses its recorded architecture for the RouterOS 6
  image restriction, so creation defaults cannot reject an existing x86 guest.

- A `BOOT_TIMEOUT` that removes a new machine or resets an existing first boot names
  `QUICKCHR_PRESERVE_ON_FAILURE=1`. The auto-removal that hid #182's report gave no hint
  that it could be turned off. A previously booted machine is preserved without the
  flag (#189). (#182)

- `start` refuses a provisioning option on an unsupported RouterOS version before
  booting an existing machine, and before the provisioning-window check. It used to boot
  first and refuse afterwards, or point at a `quickchr clean` that only led to a second
  refusal. `start` also checks for QEMU only once nothing else refuses, so a request that
  cannot succeed says why first. (#182)

- The setup wizard's "Background — returns immediately" hint was false: a background
  start waits for RouterOS. It now says so. (#159)

- Machines started concurrently get distinct port blocks. Two auto-allocated starts,
  from one `Promise.all` or from two `quickchr start` processes, both probed the same
  free ports and picked the same block, and one QEMU then failed with `SPAWN_FAILED`
  (`Could not set up host forwarding rule`). Creation now picks its block and NIC MACs
  under a data-dir-wide lock and reserves them until `machine.json` is written. A
  crashed creator's reservation is dropped with its pid. The allocator also no longer
  steps from a busy block onto one a stopped machine owns: it skipped a port that
  something was listening on by moving to the next block without checking it. (#140)

- `stop()`, `clean()` and `remove()` take the machine lock that starts take, so they no
  longer race a start or relaunch in progress. Before, a `stop` landing mid-relaunch
  could leave a live QEMU recorded as stopped, a `clean` could replace the disk under a
  booting guest, and a `remove` could delete the directory a spawn was writing to. They
  now wait for the operation in progress, up to the machine's boot timeout, then act on
  the state it left. (#181)

- A relaunch re-reads `machine.json` once it holds the lock, instead of acting on the
  state read before it, so `state.pid` cannot be stale. If another start got the machine
  running in between, `start()` returns that machine instead of booting a second QEMU
  on the same disk. (#180)

- `quickchr add --install-all-packages` (or `--disable-admin`) followed by a plain
  `quickchr start <name>` now provisions what `add` recorded. The CLI sent `false` for
  every boolean flag that was absent, and `false` overrode the stored intent, so the
  first boot ran without it, at normal speed and with no warning. An absent flag now
  leaves the `add`-time value in place; `--no-install-all-packages` / `--no-disable-admin`
  still override it. `add` also prints `--install-all-packages` and the login options in
  its summary, which previously showed only `--add-package`. (#185)

- `quickchr start --add-package a,b` splits on commas, as `add` always has. It passed
  the single package name `a,b`.

- A `start` whose first-boot provisioning fails is rolled back, so the retry is the same
  command again. The failure used to leave a running, half-provisioned machine whose
  next `start` was refused with `PROVISIONING_WINDOW_CLOSED`. A machine `start` created
  is now removed, as a boot timeout removes it. A machine created by `add` has its disk
  reset to the factory image and its `add`-time options kept. `QUICKCHR_PRESERVE_ON_FAILURE=1`
  keeps the half-provisioned machine for inspection instead. (#176)

- Repeating `quickchr start --name <n> --install-all-packages` on a machine that
  `start` created and provisioned is reported as already applied. `start` never recorded
  the install-all intent, so the repeat was refused with `PROVISIONING_WINDOW_CLOSED`.

- Passing both `version` and `channel` to `start()`/`add()` now warns that `channel`
  was ignored, instead of dropping it silently. The CLI and the wizard no longer pass
  the default channel alongside an explicit version. The `StartOptions.version` TSDoc
  claimed the two were "mutually exclusive"; it now documents that `version` wins. (#178)

- The `secureLogin` TSDoc said it "defaults to true". It does not: only an explicit
  `true` creates the managed `quickchr` account, and unset means the factory `admin`
  login with an empty password. `MANUAL.md` was already right; the hover text a library
  consumer reads was not. (#178)

- `quickchr get <name> device-mode` lists the enabled and disabled features. RouterOS
  reports them as strings (`"container": "true"`), and the check was `value === true`,
  so no feature line ever printed however many were on — the read-back for a
  device-mode change showed only the bare mode.

- Provisioning options are no longer silently dropped on a machine that has already
  booted. `quickchr start <name> --device-mode-enable container` (and `--add-package`,
  `--add-user`, `--disable-admin`, `--license-*`, `--install-all-packages`,
  `--secure-login`) were parsed, accepted and discarded — no warning, no error, normal
  boot time, and the only way to find out was to read the value back. They now refuse
  with `PROVISIONING_WINDOW_CLOSED`, naming each option and where the change can still
  be made. An option machine state already records is reported as already applied
  instead of failing, so passing the same flags on every start still works. (#176)

- `clean()` clears `licenseLevel`, which was a read-back of the license the erased disk
  held rather than an intent quickchr can replay. (#176)

- `clean()` reopens the provisioning window. It resets the disk to the factory image,
  but the gate that decides whether provisioning may run survived the reset, so a
  factory-fresh machine could never be provisioned again — the account `clean()` erased
  was never recreated. `clean()` now clears that gate along with the credential facts it
  already cleared, and the next `start()` re-applies the machine's retained provisioning
  intent. Budget for it: that start costs what a first boot costs. (#176)

### Added

- `quickchr shutdown <name>` / `ChrInstance.shutdown()` requests guest shutdown
  over REST, waits up to 10 seconds by default, and reports a forced power cut if
  needed. CLI `--timeout` / `QUICKCHR_SHUTDOWN_TIMEOUT` use seconds; library
  `timeoutMs` uses milliseconds. Disks, credentials and restart configuration
  survive. `stop()` remains the normal power-cut teardown primitive. (#143)

- `quickchr start --no-wait` (`StartOptions.wait: false`) returns as soon as QEMU is
  running (past the existing early-exit check, with state and ports persisted) and
  leaves readiness to the caller — a tip names
  `centrs retrieve --quickchr <name> /system/resource --wait 5m`. Combining it with any
  provisioning flag, including first-boot options `add` recorded, is an
  `INVALID_ARGUMENT` error rather than a silent skip, as is `--no-wait --fg`. The library
  default is unchanged: `start()` resolves ready. (#159)

- RouterOS 6 as a best-effort, boot-only target (CLI only, x86 only), so v6→v7
  migration tooling has a disposable 6.x router (tikoci/centrs#386). Readiness is a
  native-API `/login` on 8728 — a new, general probe (`waitForApiReady()`) — so a 6.49
  CHR is ready in ~25 s under HVF instead of timing out against a REST API it does not
  have. Every provisioning option and post-boot `set` route is refused
  (`PROVISIONING_VERSION_UNSUPPORTED`, before download where possible), as is
  `--arch arm64`. REST operations (`exec`, `get`'s live groups, `ChrInstance.rest()`) fail
  with the new `REST_UNAVAILABLE` code and say "RouterOS 6: not available" instead of
  timing out; `inspect` reports `rest-api` unavailable. The wizard keeps refusing 6.x —
  before, it accepted a 6.x version and failed later. (#182)

- `examples/cmr/` (beta lab, work in progress): four socket-linked RouterOS
  7.26beta1 CHRs with OSPF, CMR pairing, topology, fleet scripts, alerts and HTTP
  webhooks. Includes library and CLI drivers, a WinBox inspection mode, a
  topology diagram and rechecked beta findings for MikroTik (`SUPPORT-REPORTS.md`).

- `MachineState.provisioning` — when provisioning last completed on the current disk and
  which steps ran. An option counts as already applied only when its step is in that
  record: most of the fields it would otherwise be compared against are written at
  `add()` as desired config, so a first boot that threw half-way through would have read
  as "already applied" and dropped the retry. It replaces `lastStartedAt` as the "already provisioned" gate, which
  never meant that: `lastStartedAt` is stamped before the guest has booted and before
  provisioning runs. Machines created before this field keep their current behaviour.
  `MachineState.cleanedAt` records the last `clean()`. (#176)

- `quickchr add --help` lists `--device-mode-enable` / `--device-mode-disable` /
  `--no-device-mode`, which `add` has always accepted, and both `add --help` and
  `start --help` now say that provisioning flags apply on a machine's first boot. (#176)

- `quickchr set <name> --device-mode <m> [--device-mode-enable f,…] [--device-mode-disable f,…]`
  — device-mode on a machine that has already booted, power cycle included. It is the
  route `PROVISIONING_WINDOW_CLOSED` now names, printed with the flags that were asked
  for so it can be run as given. Device-mode is a capability flag: it gates whether a
  feature *can* run and describes nothing about how the guest is configured, so applying
  it later cannot clobber working config. It belongs in quickchr because RouterOS only
  applies the change across a power cycle, and the same request issued from inside the
  guest never returns — it is waiting for a power cycle it cannot perform on itself.
  `--add-user` / `--disable-admin` / `--secure-login` deliberately have no `set` route.
  (#176)

- `quickchr get <name>` and `quickchr set <name>` complete in bash, zsh and fish,
  including machine names. Neither verb was in the completion tables at all.

### Changed

- An explicit `portBase` that overlaps another machine's 10-port block, whether that
  machine is persisted or still being created, is refused with `PORT_CONFLICT`. Before,
  it was accepted and the overlap surfaced later as a QEMU bind failure, or never if the
  two machines did not run together. It is still never remapped. (#140)

- The per-machine lock is now `machines/<name>/.lock/`, not `.start-lock`, and
  `MACHINE_LOCKED` names the operation holding it, its pid and how long it has held the
  lock ("locked by `start` (pid 4242) since 12s"), not "already being started". For
  this release a live `.start-lock` written by an older quickchr is still respected,
  and a stale one is ignored. An operation that waited out a `remove` fails with
  `MACHINE_NOT_FOUND`. `remove` moves the machine directory aside in one step before
  deleting it. If something holds the directory open past a short retry, `remove` fails
  with `STATE_ERROR` and leaves it in place, instead of deleting it piece by piece. A
  machine started in the foreground holds the lock until its
  VM exits, and nothing waits for it. (#181)

- `quickchr set <name> --device-mode…` and `setDeviceMode()` print every setting that
  will move — `mode: advanced -> rose`, `container: no -> yes` — before spending the
  power cycle, and skip the restart when the guest already matches. Enabling a feature
  without naming a mode resolves the mode to `rose`, so the mode moves too; that is now
  announced rather than discovered afterwards.

- `setDeviceMode()` folds the applied selection into `state.deviceMode` instead of
  overwriting it, and records `deviceMode` in `provisioning.steps`. A device-mode update
  moves only the settings it names, so overwriting left `machine.json` claiming an
  earlier feature had never been asked for while the guest still had it; and without the
  step record a later `start` passing the same device-mode was refused rather than
  recognised as already applied. (#176)

- `setDeviceMode()` uses the machine's own credentials. The device-mode REST helpers
  hard-coded `Basic admin:`, which was correct while device-mode only ran during
  first-boot provisioning — it is step 2 and the user step is step 4, so factory admin
  was the only credential that existed. As a post-boot route it meant
  `quickchr set <name> --device-mode…` failed with `HTTP 401` on any machine
  provisioned with `--disable-admin`, which is a machine shape the route exists for.
  The first-boot path still passes factory admin explicitly, because `state.user` is
  written at `add()` and names an account that does not exist yet. (#176)

- `--no-device-mode` skips device-mode on `start` even when the machine was created
  with device-mode flags. It parsed to "the user said nothing", which `start()` resolves
  against stored intent — so `add --device-mode-enable container` followed by
  `start --no-device-mode` provisioned container anyway, power cycle included (measured:
  48 s, `container=yes`, from a flag documented as skipping the step). (#176)

- A device-mode update RouterOS rejects fails with RouterOS's own error instead of five
  retries. `quickchr set <name> --device-mode-enable <unknown>` spent ~33 s and then
  reported a mismatch, while RouterOS had answered `HTTP 400 — unknown parameter …` on
  the first attempt; RouterOS also counts update attempts, so the retries spent a budget
  that was not quickchr's to spend. Now 0.2 s and the actual complaint. (#176)

- Device-mode readiness waits for device-mode data, not for any 2xx. RouterOS can answer
  a non-resource endpoint with resource-shaped data briefly after boot, which the next
  call rejects outright — so a guest that came back mid-race failed the operation a
  second before it would have succeeded. (#176)

- Commands quickchr prints for you to run are shell-quoted. Machine names are only
  validated at creation — a lookup keeps older, looser names addressable — so a machine
  called `lab old` was advertised as `quickchr set lab old …`, which addresses a machine
  called `lab`. Device-mode values are quoted for the same reason: unknown modes and
  features are passed through on purpose, so one with a space in it reached the printed
  command intact. Ordinary names and values are left unquoted. (#176)

- The commands `PROVISIONING_WINDOW_CLOSED` names can be pasted into a shell. Their
  caveats were parenthetical prose appended to the command, and `(` opens a subshell, so
  `quickchr set lab … (power-cycles the machine)` was a bash syntax error and
  `quickchr clean lab (resets the disk), …` failed in zsh. Each route is now one
  runnable line with its caveat as a trailing comment. (#176)

- A device-mode option a machine already has is recognised as applied even when the
  record has grown since. The comparison required the stored record to equal the
  request, but the record is cumulative and a request is not: a machine that took
  `--device-mode-enable container` and later `--device-mode-disable smb` then refused
  the `--device-mode-enable container` a script had been passing on every start, and
  pointed at a `quickchr set` command that would have done nothing. Every setting the
  request names is checked; the ones it does not name are not compared. (#176)

- `setDeviceMode()` re-reads `machine.json` under the lock. A `ChrInstance` closes over
  the state it was created with, so a handle held across another process's stop/start
  carried a stale `pid` — a false `MACHINE_STOPPED`, or a power cycle aimed at whatever
  the OS had since given that pid to. (#176)

- `setDeviceMode()` holds the machine lock for the whole operation. It terminates QEMU,
  spawns a replacement and rewrites `machine.json` — a relaunch, and previously the
  only one that did not take the lock, so a concurrent `start` could spawn a second
  QEMU into the power-cycle window. (#176)

- `quickchr set --name <machine> …` resolves the machine. `set` listed `--name` among
  its flags but read only the positional, so the flag was accepted and ignored — while
  `quickchr license --name <machine>` had always worked.

- `setDeviceMode()` refuses a stopped machine (`MACHINE_STOPPED`, naming
  `quickchr start`) and one with no user-mode NIC (`NETWORK_UNAVAILABLE`). Both were
  undocumented preconditions that previously surfaced as a 60 s REST timeout. (#176)

- `--no-device-mode` behaves the same on `add` as on `start`. `add` had its own copy of
  the device-mode flag reader that did not honour it, so
  `quickchr add --no-device-mode --device-mode-enable container` enabled container while
  the identical flags on `start` skipped device-mode with a warning. One reader now
  serves `add`, `start` and `set`. (#176)

- The `secure-login` *setting* applies on a machine's first boot, not on a start whose
  provisioning window has closed. It is a creation default; carrying it into a restart turned a plain
  `quickchr start <name>` — and every machine in `start --all` — into a request to
  provision a booted guest. A machine that was `add`ed and never started still gets it.
  An explicit `--secure-login` flag is unchanged. (#176)

## [0.4.8] — 2026-09-21

### Added

- `ChrInstance.hostGatewayIp` — the QEMU user-mode (SLIRP) gateway `10.0.2.2`, the
  host's address as seen from inside the guest. Same value the instance has always
  carried; the point is the name. (#26)

- Tips: a one-line pointer on stderr at the moment a better-suited tool applies,
  suppressible with `QUICKCHR_NO_TIPS=1`. `exec --help` and a bare `quickchr exec`
  now name `centrs retrieve|execute --quickchr <name>`, which validates a
  RouterOS-shaped command before running it and has per-verb help — `quickchr exec`
  is a raw `/rest/execute` pipe and always was. Tips go to stderr, never stdout,
  so `--json` output stays parseable.

- `QuickCHR.listOrphans()` and `QuickCHR.removeOrphan(name)` — half-created machine
  directories are now addressable from the public API, not just by `rm -rf` on the
  data dir.

- `QuickCHR.listUnreadable()` — the machines `list()` skipped, each with the reason it
  could not be loaded: the file would not read, the JSON is invalid, or it parsed into
  something that is not machine state. `list()` no longer aborts on a corrupt
  `machine.json`, so this is where what it skipped stays visible. (#165)

- `quickchr cache add` and the public `cacheAdd()` API resolve and prefetch one
  CHR image without requiring QEMU or creating a machine. `quickchr cache key`
  and `cacheKey()` expose the actual cache directory, concrete architecture,
  and resolved version; pinned versions skip the network and offline channel
  resolution degrades to the documented `unresolved` sentinel.

- `quickchr networks sockets create` takes `--mode dgram|listen-connect|mcast`,
  `--port` and `--group`. The registry has always modelled more than one transport;
  until now the CLI could only reach UDP multicast. Creating an `mcast` link prints
  the caveat that it is broken on macOS and in UDP-blocked sandboxes, and that it
  fails silently in both. (#158)

- `quickchr start` names the transport each named socket resolved to, and
  `quickchr networks sockets` lists it. Nothing about a named socket now requires
  opening a file under the data dir. (#158)

- `bun run check` parses every `--add-network` specifier printed in the docs through
  `parseNetworkSpecifier`, so a spelling the CLI does not accept fails lint. A block
  documenting syntax that does not exist yet opts out with
  `<!-- specifier-lint: skip — reason -->`, and the reason is required. (#157)

### Changed

- **A named socket now defaults to a pair of unix datagram sockets** (`--mode dgram`)
  on macOS and Linux, and to a TCP pair (`--mode listen-connect`) on Windows, which
  has no AF_UNIX datagram socket. The previous default, UDP multicast, is the only
  N-way transport but fails *silently* on macOS and wherever UDP is blocked —
  interfaces up, addresses assigned, 100% packet loss, nothing logged. `dgram` needs
  no host port and no UDP syscall, and either machine may start first. Use
  `--mode mcast` for more than two machines on one segment. Requires QEMU 7.2+, which
  is checked before spawn, and Windows is checked too — a `dgram` entry carried over
  from a POSIX host is refused there with the command to recreate it.

  A named socket you created yourself keeps the mode recorded in its
  `networks/<name>.json` and is unaffected. One that `start` auto-created for you is
  removed when its last member stops, as it always has been, so it comes back with
  the new default the next time — and `start` now names the transport, so the change
  is visible rather than silent. (#158)

- A third machine joining a two-machine named socket is refused, naming the machines
  that hold the ends and pointing at `--mode mcast`. It is checked before any image
  download. This is not a cosmetic cap: a second QEMU binding the same unix path
  unlinks the first's socket and takes the link over with nothing logged on either
  side, and a third peer on a TCP pair connects successfully and then receives
  nothing. (#158)

- `createNamedSocket()` rejects an `mcastGroup` on a non-`mcast` link, and a `port` on
  a `dgram` link, rather than dropping either silently. A `dgram` entry now carries no
  `port` at all — it addresses its ends by filesystem path, so a number there was a
  field that looked meaningful and was not. (#158)

- A named-socket option given without its value (`--mode`, `--port`, `--group` with
  nothing after it) is rejected instead of silently taking the default, and a `--port`
  with trailing characters (`4000abc`) is rejected instead of parsing as `4000`. (#158)

- A machine that is not running no longer holds an end of a named link. A foreground
  run that has exited, and `clean()`, both reached "stopped" without going through
  `stop()`, so they kept their endpoint and could block a third machine or the link's
  removal. (#158)

- Automatic socket port allocation is serialized registry-wide. It reads every entry to
  pick `max + 1`, so a per-entry lock did not help when the contenders were different
  names: three `mcast` links created at once all took port 4000, silently collapsing
  three segments into one shared group. Allocation also reads the registry from disk
  and unions it with the in-memory cache, so a link another process has changed since
  this one cached it cannot be handed out twice. (#158)

- `quickchr networks sockets remove` refuses a link its machines are still using.
  Removing the entry also unlinks the endpoint sockets, so the peer's `remote.path`
  stops naming anything and a running link dies silently. (#158)

- Joining a named socket is serialized with a registry lock and written atomically.
  Two machines started concurrently (`quickchr start a & quickchr start b &`) both read
  the same free endpoint and one overwrote the other, handing both QEMUs the same
  socket path — which on a `dgram` link means the second silently takes the link over.
  A truncating write could also leave a concurrent reader seeing invalid JSON and
  reporting the socket as missing. A start that claims one link and then fails on a
  second, full one releases the first claim too. (#158)

- `createUser()` now resolves only once the credentials it created are actually
  accepted, instead of once the user record is visible in `/rest/user`. Callers
  that use a new user immediately — which is every caller — were relying on the
  stronger fact while the function only promised the weaker one. A new
  `waitForAuth()` in `src/lib/provision.ts` polls for the stronger one — a
  module export alongside `createUser()`, not part of the `@tikoci/quickchr`
  barrel — and reports
  `{ attempts, elapsedMs }`; `QUICKCHR_DEBUG=1` logs one line per created user.
  Hardening for #69, not a proven fix for it: the Windows 401 that prompted this
  did not reproduce locally, where every fresh user was accepted on the first
  attempt under both TCG and HVF. The wait applies to the `full` group only:
  RouterOS separates authentication from authorization, and a valid user in a
  limited group answers the probe with 401 (no `rest-api`) or HTTP 500 (no
  `read`/`web`), so gating those would fail a correctly created user.

- CI owners now prefetch and verify a declared image-and-package manifest in a
  named, separately timed step, then save the immutable v5 cache before tests.
  Restore-key extras are reconciled away so old targets cannot accumulate until
  auto-prune evicts fixed fixtures. Product-test failures no longer leave a
  platform cold, and declared external downloads no longer inflate per-file
  timing. Raw images are checked against their partition extents, package sets
  carry an atomic extraction manifest, and each leg boots the exact version
  named by its cache key.

- **`npm i @tikoci/quickchr@next` no longer serves an old package.** A stable release
  now also moves the `next` dist-tag onto itself. There is no separately maintained
  pre-release line — a quickchr bug is fixed on `main` and ships in the next stable — so
  `next` had sat at `0.3.1` while `latest` advanced through all of `0.4.x`. A
  pre-release still publishes to `next` only and never becomes `latest`.

- **The tested Bun runtime is pinned.** `.bun-version` (currently `1.4.2`) is the single
  source of truth, and every workflow installs Bun through
  `setup-bun`'s `bun-version-file`. `bun run check` fails if a `setup-bun` step
  omits it or if the pin is not an exact `x.y.z`. Previously each CI run installed
  whatever Bun was newest, so a runtime upgrade could land — and break the build —
  without any repository change to review (#148).

### Deprecated

- `ChrInstance.tzspGatewayIp` — renamed to `hostGatewayIp`. The value was never
  TZSP-specific: it is the host as seen from the guest, and it carries any guest→host
  UDP (remote syslog, NetFlow, a plain socket) with no forward and no extra NIC. The old
  name invited readers to assume a sniffer-only primitive and skip the recipe that
  covers their case. The alias is still populated with the identical value — a unit test
  asserts the two cannot drift — and will be removed no earlier than `0.5.0`.
  Migration is a rename at the call site. (#26)

### Removed

- `--vmnet-shared` and `--vmnet-bridge <iface>` are gone from `add` and `start`. Both
  were exactly expressible as `--add-network shared` / `--add-network bridged:<iface>`,
  and both were broken: `--vmnet-shared` alone applied no network at all (it was read
  with `flag()`, which returns `undefined` for a boolean), and `--vmnet-shared lab`
  "worked" only by eating the machine name. Typing either now fails with
  `INVALID_ARGUMENT` naming the replacement, rather than being silently ignored. The
  `vmnet-shared` *netdev* and the legacy `machine.json` migration keep the name and are
  untouched — only the CLI flag was removed. (#164)

### Fixed

- **A backgrounded QEMU now leaves the caller's process group on macOS and Linux**, so
  it survives a signal aimed at the CLI rather than the VM. `spawnQemu()` called
  `unref()` on the POSIX path, which lets the parent exit *voluntarily* — QEMU is
  adopted by init/launchd — but left QEMU in the caller's process group, where a group
  signal reaches it: Ctrl-C in the terminal, a shell `timeout`, a CI step teardown, an
  agent harness killing a stuck command. A multi-CHR lab hit exactly this and worked
  around it by wrapping every start in `nohup`. Windows already spawned with
  `detached: true` for its own reason (escaping the Job Object), with a comment
  describing this hazard; both platforms now take that one path. Killing a run's VMs
  deliberately is by QEMU process name, not by group, so nothing that intends to sweep
  QEMU loses its reach. (#159)

  `start` still waits for REST readiness before it returns — `--bg` has always been the
  default and only controls where the serial console goes, never whether the CLI blocks.
  An opt-out (`--no-wait`) is the other half of #159 and is not in this release.

- `quickchr list` survives one corrupt `machine.json`. `loadMachine()` parsed with no
  guard, so a single truncated file — the realistic outcome of a disk-full or power
  loss during `saveMachine()` — aborted the whole listing with a raw parse trace and
  took every healthy machine's state with it. The enumeration now skips what it cannot
  read — a failed read, invalid JSON, or valid JSON that is not machine state — and
  shows it as a row instead: named, marked `unreadable`, with
  `quickchr remove <name>` attached, and exit 0 because the listing succeeded. Nothing
  is hidden — a machine that vanished from `list` is exactly the failure that does not
  look like one. `QuickCHR.get(name)` still throws for that machine, because a lookup
  by name is not an enumeration, and it now throws `STATE_ERROR` naming the file and
  the remedy rather than a `SyntaxError`. (#165)

- A boolean flag no longer swallows the argument after it. `parseFlags` had no notion
  of arity and guessed from the shape of the next argument — *if it does not start with
  `--`, consume it* — so `quickchr start --vmnet-shared lab` set `vmnet-shared="lab"`
  and lost the machine name. Arity now comes from the flag registry
  (`src/cli/flags.ts`), and a test checks every flag read in the CLI against it — the
  helpers and direct `flags[...]` access both — so the audit that found this one is no
  longer someone's eyesight. That test immediately caught `quickchr cache prune
  --older-than` / `--max-age` / `--max-size`, whose values the arity change would
  otherwise have started dropping. (#164)

- `--help` is handled before any side effect, for every subcommand. `quickchr add --help`
  used to generate a machine name and download 43 MB while printing nothing, and
  `quickchr networks sockets create --help` used to persist a named socket called
  `--help` on the default start port. The guard lives in the dispatcher, so a new
  subcommand cannot miss it; everything after a bare `--` is left alone as the
  caller's payload. (#156)

- `quickchr add` and `quickchr start` reject an unrecognised flag instead of
  ignoring it, with a "did you mean" suggestion for a near miss. A typo that
  downloads 43 MB and creates a machine is not a good default. (#156)

- `quickchr remove ..` deleted the entire data directory — every machine, the image
  cache and the socket registry — and reported success. `join(machinesDir, "..")`
  normalizes to the data dir, which exists and holds no `machine.json`, so the orphan
  check took it for a half-created machine. Names that are not usable path segments
  (empty, `.`, `..`, or containing a separator) are now rejected before any path is
  derived from them, at every site that deletes. Introduced with the orphan recovery
  below and caught in review before release.

- `quickchr networks sockets remove ../<name>` deleted a `.json` file outside the
  socket registry, and a longer prefix reached outside the data dir entirely. The
  traversal guard now sits in `socketPath()`, the one place a named socket becomes a
  path. Pre-existing; found while auditing the deletion paths after the `remove ..`
  fix above.

- A known flag given without its value is an error rather than a silent default, in
  both spellings: `quickchr add --name --version 7.24.3` parsed `--name` as `true` and
  `quickchr add --no-name` parsed it as `false`, and either way the machine got an
  auto-generated name. `--no-device-mode` remains a supported negation. (#156)

- `quickchr remove` no longer deletes a machine directory whose create is still in
  flight. Between `ensureDir()` and `saveMachine()` an active `add`/`start` looks
  exactly like an orphan, so removal now takes the same start-lock: a live creator
  makes it fail with `MACHINE_LOCKED`, while a lock whose owner is gone is still
  recoverable.

- Machine and named-socket names are validated before anything is written: no
  leading `-`, and letters, digits, dot, underscore and hyphen only. Both become a
  path segment under the data dir, so this also closes a path-traversal hole in
  `socket::<name>`. Existing machines created under the older, looser rules stay
  able to start. (#156)

- A failed `quickchr add` no longer leaves a machine directory behind. One with no
  readable `machine.json` was invisible to `list`, unremovable by `remove`, and
  still blocked re-add with `MACHINE_EXISTS` — recoverable only by knowing the data
  dir exists. `add` now removes the directory it created when it fails, `remove`
  clears a stranded one, `MACHINE_EXISTS` says which case it is, and `doctor` points
  at `quickchr remove <name>` rather than `rm -rf`. (#155)

- A named socket in `listen-connect` mode is no longer a guaranteed dead link. The
  listener role came from `members.length === 0` at resolve time, but members are
  registered *before* networks are resolved, so the starting machine had always added
  itself and `isFirst` was never true — every member resolved to `connect=` and nobody
  listened. The two ends are now held in persisted slots, so the role survives a stop
  and start instead of silently demoting the listener to a second connector. (#158)

- `quickchr list` and `quickchr info` print `socket::<name>` for a named socket
  instead of the raw specifier object. `format.ts` tested for a `socket-named` type
  the parser never emits, so the branch could not match. (#158)

- The `MANUAL.md` and `docs/networking-recipes.md` specifier tables listed
  `socket-listen:<port>` / `socket-connect:<port>` / `socket-mcast:<group>:<port>`.
  Those are the internal `NetworkSpecifier` type names; the CLI takes
  `socket:listen:<port>`. Both now show the CLI spelling, with the TypeScript form
  noted beside it. (#157)

- Every NIC now carries a stable, locally-administered MAC (`02:` plus five
  octets derived from the machine name and NIC index) instead of QEMU's default
  `52:54:00:12:34:56` sequence. That default is per-NIC-index within a guest, so
  NIC *N* held the same address in every machine — invisible with `user`-only
  NICs, but two machines sharing an L2 segment (named socket, listen/connect
  pair, TAP, or a RouterOS bridge on a hub VM) collided, and the resulting
  half-broken forwarding read as a RouterOS or overlay fault rather than a
  launcher one. Addresses are persisted in `machine.json` and derived rather than
  randomized, so a lab rebuilt under the same names presents the same addresses.
  **Machines created before this release keep QEMU's defaults and must be
  recreated to get a stable address** — a MAC is assigned at creation only and is
  never changed on an existing machine, because RouterOS ties its persisted
  interface identity to it and a changed address leaves the guest with no IP.
  (#154)

- **Green unit gates on Bun 1.4.** Two tests pinned runtime-synthesized HTTP behavior
  rather than quickchr's own, and went red when CI moved from Bun 1.3.14 to 1.4.2:
  a bodyless `DELETE` no longer asserts a `Content-Length: 0` that quickchr never set
  (verified against live CHR 7.24.2: RouterOS accepts the absent header, returning `204`),
  and the malformed-`content-length` test now asserts quickchr's invariants —
  `DOWNLOAD_FAILED`, nothing published, no bogus size in the diagnostic — instead of a
  message string Bun 1.4 produces at a different layer. No production behavior changed (#148).

## [0.4.7] — 2026-08-04

### Added

- **Boot-failure reports.** A `BOOT_TIMEOUT` now writes a self-contained
  `boot-failure-<machine>-<timestamp>.json` under `<dataDir>/failures/`, holding the
  REST-probe tally, a TCP probe of the forwarded port, QEMU monitor `info status` /
  `info block`, process liveness, the QEMU argv, the machine-dir listing, and the full
  `qemu.log` / `serial.log` text. It is written outside the machine directory so
  cleanup cannot delete the evidence, and a condensed version is appended to the thrown
  error message. `serial.log` is deliberately **not** inlined into that message — only
  into the report — because the message reaches console and CI job logs and the log can
  carry provisioning credentials. The directory keeps the 20 newest reports.
- **`QUICKCHR_SERIAL_LOG=1`** tees the guest serial console to
  `<machineDir>/serial.log`. Opt-in by design: serial-console provisioning types the
  generated password in cleartext, so the log is secret-bearing. Off by default.
- **`QUICKCHR_PRESERVE_ON_FAILURE=1`** keeps a failed machine's directory instead of
  removing it (QEMU is still stopped, so the port block is released). Off by default —
  a failed `start()` still cleans up. Mainly useful locally; the failure report itself
  survives cleanup without it.
- **Boot-failure reports now localize the drop, not just record it.** Three additions
  (#105): a `forwardProbe` table classifying every forwarded TCP port as
  `served`/`refused`/`dropped`/`not-forwarded` from slirp's own `info usernet` view —
  all ports dropped points at the guest RX path, one dropped port at that service; a
  read-only `guest` snapshot taken over the serial console, which stays reachable while
  REST is dead (`/log`, `/ip/address`, `/ip/service`, `/ip/firewall/filter`,
  `/interface` stats, connection tracking, `/system/resource`); and an opt-in
  `countingRule` probe that says whether the guest received the packets at all. Guest
  payloads stay in the report — only credential-free shapes reach the thrown error.
- **`QUICKCHR_DEEP_BOOT_DIAGNOSTICS=1`** allows the counting-rule probe, the one
  capture that writes to the guest (a mangle `passthrough` rule plus a burst of host
  probes). Off by default, on in CI, and always skipped when
  `QUICKCHR_PRESERVE_ON_FAILURE=1` asks for the failure state to be left untouched.
- **Post-readiness failure reports.** A request that fails *after* a machine has been
  declared REST-ready now gets the same instrument set as a boot timeout, written as
  `post-readiness-failure-<machine>-<timestamp>.json` in the same `<dataDir>/failures/`
  directory and under the same 20-report cap. The machine is left running and untouched.
  Because a boot that worked explains nothing on its own, these reports lead with a
  `trigger` block naming the failed operation, the error with its `code`/`errno`, the
  time since REST-ready, and the credential transition that preceded the request — the
  #69 signature, which until now surfaced as a single line of `ECONNRESET`.

### Changed

- CI: the CHR image cache is keyed by the **resolved** RouterOS version, and exactly one
  configuration writes it. The `plan` job resolves each channel target to a concrete
  version once per dispatch (`scripts/ci-cache-key.ts`, shared with the library's own
  `resolveVersion()`), so the key is `chr-images-v3-{platform}-{version}` — no run id,
  no channel alias — and an exact hit correctly means the entry already holds what the
  leg needs. Only a full unfiltered integration leg writes; filtered/smoke legs and the
  examples-smoke job restore read-only, because an entry's content must stay a function
  of its key. The previous per-run rotation wrote a fresh 250-520 MB entry on every leg
  of every run (~1 GB per push to main, 11.49 GB against a 10 GB quota, #104) and left
  cold download an uncontrolled variable in every timing measurement (#106). Each leg
  logs `Cache OWNER`/`Cache READER` with its key.
- CI: the integration test step now carries its own `timeout-minutes`, 10 minutes under
  the job budget. A *job* timeout tears the runner down before any `if: always()` step
  runs, so the artifact upload is skipped and the leg produces no evidence at all — the
  reason the `macos-x86` leg resisted diagnosis for weeks (#76). A *step* timeout leaves
  the job alive to reap QEMU, assemble metrics, and upload its logs.
- CI: corrected the `macos-x86` accelerator classification. `macos-15-intel` is a
  bare-metal Intel runner where `detectAccel()` returns **hvf**, but the platform table
  hardcoded `tcg`, and the "Accel hint" summary line printed that hardcoded value one
  row below the `detectAccel` line contradicting it. The table now records the expected
  accelerator separately from the empirical run-time budget, the summary reports the
  *detected* accelerator, and a mismatch raises a `::warning::` so the table cannot
  drift silently again. No leg's timeout or smoke eligibility changes.
- `BOOT_TIMEOUT` messages now report *what the REST probe saw* rather than only that it
  gave up — connection refusals, resets, and hung connections are counted separately,
  and the report adds QEMU's `info usernet` so a guest that booted but is unreachable
  is distinguishable from one that never booted. (Under the default `user`/slirp
  network mode the host port accepts regardless of guest state, so the probe tally and
  the slirp connection table — not a live host port — are what carry the answer.)
  `ChrInstance.waitForBoot()` takes an optional second argument to collect that tally;
  existing calls are unaffected.
- `Monitor command timed out` now names the command and reports where the round-trip
  stalled — connect / first byte / prompt / command written / response first byte, plus
  bytes received — instead of failing with no detail.
- Integration tests derive their own timeout from `defaultBootTimeout()` via
  `bootTestTimeout()` instead of hardcoding it. Hardcoded literals were *shorter* than
  the same-arch TCG boot budget (300 s vs 480 s), so on TCG legs bun killed the test
  before `waitForBoot()` gave up and the boot-failure report was never written — the
  reason several #79 reproductions carried no evidence. The budget itself is unchanged;
  retuning it is #106.
- Integration tests reach CHR's REST API through one client — `test/integration/chr-rest.ts`,
  wrapping the same `src/lib/rest.ts` (`node:http`, `agent: false`, `Connection: close`)
  the library itself uses. Bun `fetch()` and, in `anchor.test.ts`, a hand-rolled
  `node:http` copy of `restGet` are both gone. This removes a confound rather than
  fixing anything: run 30507484030 reset through `restGet` too, and `test/lab/bun-pool/`
  never reproduced the pooling bug (#69).

### Fixed

- **One refused connection to `upgrade.mikrotik.com` failed a whole `quickchr start`**
  (#121). `resolveVersion()` had no retry at all: `fetchResilient()` is one attempt per
  transport (system resolver, then a public-DNS IPv4 fallback), and if the fallback also
  threw, the error propagated. #116/#119 gave the *download* path a retry policy and left
  version resolution — which sits on the critical path of `start()`, the wizard and the
  CLI — with a single shot. Observed on a `platforms=all` run: `Integration
  (windows/x86_64 · testing)` went red on one `ConnectionRefused`, on a leg where nothing
  about RouterOS, QEMU or the platform was involved. `resolveVersion()` now retries a
  connection-class failure up to 3 times with the same backoff shape as `downloadToFile`,
  and reports the attempt count plus the host when it exhausts them. An HTTP status is
  still terminal on the first attempt — a 404 for a bad channel stays fast.
- **The version-resolution error named an IP address nobody configured** (#121).
  `fetchResilient()` discarded the direct attempt's error whenever the IPv4 fallback
  itself threw, so the surfaced message read `path: "https://159.148.147.251/routeros/…"`
  with no hostname — leaving "the system resolver was broken", "the host refused us" and
  "public DNS handed back a bad address" indistinguishable, which is exactly the question
  the log has to answer. That fallback fires routinely on hosted runners (their stub
  resolver fails slowly, 2–26 s), so its error was often the only one visible. Both
  failures are now raised together as a `ResilientFetchError` naming the URL, each
  transport's error, the address the fallback used and which resolvers produced it, with
  the direct failure kept as `cause`.
- **Every PowerShell example was a silent false green** (#102). A `ParserError` in
  `examples/common.ps1` took out the entire file — PowerShell parses `$LASTEXITCODE:` as
  a scope-qualified variable reference — so every helper it defines was undefined for the
  caller and `quickstart.ps1` ran no quickchr command at all. It exited 0 having printed
  one line, and the smoke harness (`code === 0` and `out.length > 0`) reported `(pass)`
  for months. The parse itself was fixed in #101; the false-green *class* is closed here:
  the smoke harness now asserts per-example output markers — substrings only a working
  run produces, including one from the end of the script and one the CLI itself emitted —
  and each `.ps1` sets `$ErrorActionPreference = 'Stop'` **before** dot-sourcing
  `common.ps1`, so a `common.ps1` that fails to load can no longer leave the example
  running past it. Reproduced locally against the real files (pwsh 7.4.6, Intel macOS):
  with #102's defect reinstated, rc=0 unguarded and rc=1 guarded. `validate-examples`
  enforces the guard.
- **`examples/mndp/mndp.py` exited 0 when no MNDP announcement arrived.** The failure
  branch used a bare `return`, which leaves `main()` through the `finally` and never
  reaches the trailing `sys.exit(rc)` — the same false green as #102, in a different
  language. It now raises `SystemExit`; cleanup still runs. Measured with the identity
  match forced to fail: rc=0 before, rc=1 after.
- **A healthy large download was reported as a timeout** (#116). Both download paths
  bounded a transfer by *total duration*: `images.ts` aborted at a flat 120 s per
  attempt and retried three times, `packages.ts` had no deadline and no retries at all.
  A total-duration deadline cannot tell "slow" from "stuck" — it fires on a healthy
  transfer whose only sin is being large, and the retry then re-downloads from zero,
  turning one slow transfer into three. The old deadline sat *inside* the natural
  variance of a healthy transfer, which is why it was intermittent: measured locally
  against `download.mikrotik.com`, the same 52.2 MB all-packages zip took **118.4 s,
  94.2 s, 123.5 s and 82.2 s** on four consecutive attempts over the same link (and
  129.4 s on a fifth). All completed, but **one in four exceeded the flat 120 s** and
  another cleared it by 1.6 s — so an unchanged healthy download passed or failed on
  link jitter alone. CI's cold ~0.35 MB/s sits below that entire range, which is why a
  hosted runner hit it far more often. A transfer
  is now bounded by two deadlines and reports which one ended it — a **resettable stall
  deadline** (30 s of silence, reset on every chunk, so a moving transfer is never
  aborted for being slow) and an **outer transfer budget** derived from `content-length`
  and a named floor throughput of 120 000 B/s (so a trickle still terminates; 465 s for
  that same zip). Both paths now share one helper with one retry policy. Two new error
  codes carry bytes/expected/elapsed/throughput: `DOWNLOAD_STALLED` (retriable — a
  wedged socket usually moves on the next attempt) and `DOWNLOAD_TOO_SLOW` (terminal by
  design — the budget is already ~3× the slowest throughput ever measured, so retrying
  just spends it again on a link known to be slower than the floor). Downloads stream to
  `<dest>.part` and are renamed only after a length-verified transfer, so an interrupted
  download can no longer leave a truncated file that a later run treats as cached.
- **The guest snapshot in a failure report could never log in.** Its per-query budget
  was sized on the ~0.3 s cost of a command on an already-open serial session, leaving
  the ~11.4 s RouterOS login unbudgeted — and the executor then divided that budget
  across credential candidates, so no attempt could finish one. No credential was ever
  marked working, every later query repeated the same split, and the snapshot burned
  its full 60 s to report `console unreachable` about guests that were answering serial
  in 10 ms. It read as a broken console, which is why it survived on the boot path,
  where the guest usually *is* unreachable. Queries now carry a login allowance until
  one of them answers. Measured locally: a capture went from 61.1 s with 0 of 7 queries answered to
  14.4 s with 7 of 7. The 60 s snapshot budget and the 180 s forensics budget are
  unchanged, so no test timeout moves (#69).
- **`clean()` left credentials naming an erased user** (#79). `clean()` replaces the
  disk with a fresh image, but `machine.json` kept `user`, `managedSshKey`, and
  `disableAdmin` from the machine that disk used to hold — and nothing recreates
  them, because a post-`clean()` `start()` does not re-provision. Credential
  resolution kept preferring `state.user`, so every subsequent `rest()`, `exec()`,
  and SCP authenticated as a user RouterOS had deleted, and `inspect` advertised
  that dead account as the machine's login. Those three fields are now cleared with
  the disk, along with the stored instance credentials (already) and the managed
  keypair under `<machineDir>/ssh/`, leaving resolution on the factory fallback a
  fresh image actually answers to — `admin` with an empty password. Provisioning
  *intent* (`packages`, `deviceMode`, `secureLogin`) is not guest state and
  survives.
- **Serial console: large replies could come back empty** (#109). `consoleExec`
  ended a reply at the first prompt that had been followed by 150 ms of quiet, but
  RouterOS repaints prompt+command *before* emitting output — so on a guest that
  paused before the payload, the **redraw** terminated the read and the output was
  sliced away. It hit the biggest replies only: in the #79 forensics the `/log` and
  `/ip/service` queries returned `empty console reply` while the five smaller ones
  succeeded, blanking the field that investigation needed. Each command is now
  framed by a nonce sentinel the guest assembles itself
  (`:put ("QCHR" . "<nonce>" . "END")`), sent as its own console line so it still
  runs when the command fails — a `;` chain aborts and never reaches it. The prompt
  heuristic survives only as a fallback, and now requires the prompt to be
  *trailing* as well as stable, which rejects a redraw regardless of timing.
  `consoleExec` returns `framed`, so an empty reply that was framed ("RouterOS
  printed nothing") is no longer indistinguishable from one the reader lost.
- Serial console: output from a **long** command leaked its own echo. RouterOS
  scrolls a long input line horizontally instead of wrapping it, so the redraw does
  not contain the start of the command and the text-matching echo stripper gave up
  early. Echo removal is now structural.
- Boot forensics: the counting-rule probe discarded its own answer. A `packetsAfter`
  above zero proves the guest received the SYNs — the rule is created seconds
  earlier, so its counter necessarily starts at 0 — but an unreadable *pre*-probe
  reading forced the verdict to `inconclusive` anyway.
- CI: the CHR image cache never re-saved. `actions/cache` skips its post-job save on an
  exact key hit, so the static `chr-images-{OS}-{arch}-v1` key meant any RouterOS
  version resolved after the cache was first populated re-downloaded on *every* run.
  (The first fix rotated the key per run; see the cache-key entry under Changed for
  what replaced that.)
- CI: the examples smoke harness buffered child output until exit, so an example that
  hung until the per-test timeout produced no output at all. Output now streams with a
  per-example prefix, and both streams are printed on a non-zero exit.
- CI: every Linux and macOS integration artifact had been silently dropping
  `boot-log.ndjson`, `machine.json` and `qemu.log`. The POSIX data root lives under
  `~/.local/share/quickchr`, and `actions/upload-artifact` excludes hidden paths unless
  `include-hidden-files` is set — while the four non-hidden `~/*.txt` files kept
  matching, so `if-no-files-found: warn` never fired and the artifact looked healthy.

## [0.4.6] — 2026-07-27

> **Apple Silicon users: we would like your help confirming this.** The arm64 HVF
> panic below is grounded in a reporter's M4 diagnostics plus QEMU/Linux source, but
> nobody has reproduced it on a physical Apple Silicon Mac we control, and CI cannot
> — hosted macOS runners report `kern.hv_support=0` and never exercise HVF at all.
> `quickchr start --arch arm64 --accel hvf` is the one-command check. Whether it
> panics with `No working init found` **or boots**, please say so on
> [#97](https://github.com/tikoci/quickchr/issues/97) — a successful boot would be
> just as valuable, and would mean this fallback is scoped too broadly.

### Added

- **`--accel <auto|tcg|hvf|kvm>` on `start`/`add`, plus a matching `accel` setting
  and `QUICKCHR_ACCEL` env var.** Anything other than `auto` (the default) is passed
  to QEMU verbatim and bypasses accelerator detection entirely — including the
  arm64-on-Apple-Silicon TCG fallback below. Precedence follows the usual chain:
  flag > env > `quickchr.env` > built-in. This is the escape hatch for testing HVF
  against a future AArch64-only arm64 CHR image without a code change; forcing
  `--accel hvf` for an arm64 guest on Apple Silicon still prints the panic caveat.
  Issue #97.

### Fixed

- **arm64 CHR no longer kernel-panics on Apple Silicon** — `detectAccel("arm64")` now
  returns `tcg` on **every** Apple Silicon generation, and a one-line note at launch
  explains why. The cause is the shipped CHR image, not the accelerator: arm64 CHR
  (7.20.8 – 7.23beta5 verified) pairs an AArch64 kernel with a **32-bit ARM userspace**
  — the appended initramfs `/init` is `ELF 32-bit LSB ARM, EABI5`, and the 7.22.1
  `system` package holds 101 more ARM32 executables. Apple Silicon implements no
  AArch32 at any exception level and HVF passes the hardware `ID_AA64PFR0_EL1` through
  unmodified, so the guest kernel never sets `ARM64_HAS_32BIT_EL0`, `execve("/init")`
  returns `-ENOEXEC`, and Linux panics at t≈0.076 s with `No working init found`.
  TCG's emulated models do provide AArch32 EL0, so the same image boots.

  This **supersedes and widens** the unreleased `FEAT_SSBS`-based fallback: SSBS was a
  coincident marker of the M4 host that first reported the panic, not the mechanism
  (Linux 5.6 treats SSBS as optional and boots without it). That predicate left
  M1/M2/M3 on HVF and panicking. Because no macOS VMM can present a feature the
  silicon lacks, a QEMU-version floor is not a valid restore signal either — the
  restore signal is a future arm64 CHR image whose required userspace is AArch64
  throughout. Root-cause chain in `docs/m4-hvf-arm64-investigation.md`; originally
  reported in tikoci/mikropkl#11. Issue #97.

- **x86 CHR now also auto-selects TCG on Apple Silicon**, including when quickchr
  runs under Rosetta. HVF cannot virtualize an x86 guest on a physical arm64 host;
  `sysctl.proc_translated` distinguishes Rosetta from an Intel Mac. Explicit
  accelerator overrides still bypass this policy.

## [0.4.5] — 2026-07-18

### Changed

- Release CI now publishes from the committed `package.json` version instead of
  bumping `package.json`/`CHANGELOG.md` and pushing a release commit to protected
  `main` (issue #94). Maintainers promote the changelog and version before
  dispatching `release.yml`; the workflow gates that state, creates the GitHub
  Release/tag, and publishes npm.

### Fixed

- **Descriptor v1 now advertises the plain forwards (plain-first), not the TLS ones**
  (issue #95). 0.4.4's secure-preferred order pointed `services["rest-api"]` /
  `services["native-api"]` at endpoints that are not dialable on a stock CHR:
  `www-ssl` is disabled by default and `api-ssl` is certificate-less (TLS handshake
  alert 40; grounded on CHR 7.23.2). The descriptor now picks `http`/`api` — the same
  ports `restUrl` has always used — falling back to `https`/`api-ssl` (with
  `tls: true`) only when the plain forward is excluded. First surfaced by the first
  real consumer, `tikoci/centrs#134` `--quickchr` CHR acceptance.

## [0.4.4] — 2026-07-18

### Added

- Provisioning now verifies the managed SSH key with a real host-OpenSSH batch login
  (`BatchMode=yes`, `PasswordAuthentication=no`) and persists the result on the machine
  as `managedSshKey` (`{ privateKeyPath, algorithm, batchVerified }`). Best-effort: a
  failed verification never aborts provisioning. Settles the managed-key algorithm as
  `ed25519` (grounded from RouterOS 7.12+; issue #74).

### Changed

- **`ChrInstance.descriptor()` / `quickchr inspect` restructured to descriptor v1**
  (issue #71) — **breaking change** to the `MachineDescriptor` public type, accepted
  pre-1.0 since no external consumers depend on the old shape yet. The flat
  `ports`/`urls`/`auth`/`env` blob is replaced by `Descriptor`: a versioned
  (`descriptorVersion: 1`), per-service `services` map (`rest-api`, `native-api`, `ssh`)
  with `tls`, availability, and provenance, plus optional `customForwards` (e.g.
  `winbox`) and topology-only `networks`. This is the structured contract
  `tikoci/centrs#134` (`--quickchr <name>`) resolves connection facts through — full
  shape and mapping rules in [`docs/centrs-interface.md`](docs/centrs-interface.md).
  The `env` field is dropped from the descriptor entirely: `quickchr env` now calls
  `ChrInstance.subprocessEnv()` directly instead of reading `descriptor().env`
  (`subprocessEnv()` itself is unchanged).
- `installSshKey` failures now surface RouterOS's console rejection output and throw a
  typed `QuickCHRError` instead of a plain `Error`.
- Managed SSH key verification now matches the generated key's RouterOS row by
  comment/fingerprint and runs OpenSSH with `IdentitiesOnly=yes` plus an ignored
  ssh_config (`-F` to the platform null device), preventing older user keys or
  agent/config identities from producing a false verified result.

### Fixed

- Linux/arm64 TCG managed SSH key provisioning no longer reports a false install
  failure when the first `/rest/user/ssh-keys` listing takes longer than 5 seconds.
  The listing check now has one 30-second convergence budget and reports its attempt
  count and elapsed time when the cold path is slow.
- Windows: the managed SSH key's batch-login verification (`batchVerified`) no longer
  fails 100% of the time. `ssh -F <null-device>`, used to suppress `ssh_config`,
  isn't honored by Win32-OpenSSH's config-file loader (`Can't open user config file
  NUL`); it now points `-F` at a real empty file instead, which works identically on
  every platform. The failed probe's `ssh` output is also now logged instead of
  collapsing to a bare `false` (issue #87).

## [0.4.3] — 2026-07-06

### Added

- **Boot-history log + boot timing fields** (issue #30) — every successful boot appends
  `{ts, name, version, arch, accel, bootMs, host}` to `<dataDir>/boot-log.ndjson`
  (rotated at 1000→500 lines), and `machine.json` gains `lastAccel`/`lastBootMs`.
  Feeds the CI metrics scheme (`ci-data` branch); locally useful to answer
  "how slow are my boots" per accel/version.
- **`quickchr settings` command** (issue #46) — a small user-scoped settings framework for 5
  previously-hardcoded defaults: `default-channel`, `default-arch`, `cache-max-size`,
  `timeout-extra`, `secure-login`. Stored in `~/.config/quickchr/quickchr.env` (dotenv-style).
  Precedence: CLI flag > `QUICKCHR_<KEY>` env var > `quickchr.env` > built-in default.
  `add`/`start`, the setup wizard's channel/arch selection, and the post-boot cache
  auto-prune cap all now consult these. Never mutates `machine.json`; refuses to hold
  credential-shaped values (mirrors `tikoci/centrs`'s `settings` precedent). New
  `quickchr settings print|get|set|reset` verbs; see MANUAL.md §3/§11/§14.
- **`routeros-quickchr` agent skill** (in `tikoci/routeros-skills`) — a pointer-heavy guide for
  AI agents (and anyone) on grounding RouterOS config/scripts/API against a real router with
  quickchr: the apply→read-back loop, the by-goal networking decision table, the harness
  connection-surface, and grounding gotchas. Cross-linked from `routeros-qemu-chr`.
- **Three runnable examples** — `examples/grounding/` (apply config via `exec()` → read back via
  `rest()` → assert; re-run-safe via a per-run nonce), `examples/harness/` (drive an external
  child process against a live CHR via `subprocessEnv()`/`descriptor()`), and `examples/dude/`
  (install the `dude` package and ground its config, x86). All verified on real CHR (7.23.1).
- **UDP port-range forwarding** (issue #18) — `--forward name:hostStart-hostEnd[:guestStart-guestEnd][/proto]`
  expands to one `hostfwd` per port, for L3 peers with dynamic data ports (e.g. btest).
  New `expandForwardSpec()` export (range-aware; `parseForwardSpec()` stays single-port)
  plus `FORWARD_RANGE_MAX`. Host range is required and capped at 64 ports.
- **Networking recipes guide** (`docs/networking-recipes.md`) — a "which mechanism for
  which traffic shape" decision table, linked from README/MANUAL and surfaced in JSDoc.
- **Guest→host UDP gateway recipe** — receiving UDP a CHR *sends* (syslog, NetFlow, TZSP,
  or a server reply) needs no forward: the guest targets `10.0.2.2` and the host binds an
  *unconnected* loopback socket. Verified end-to-end (`test/lab/gateway-udp/REPORT.md`),
  with a runnable example (`examples/udp-gateway/`). Generalizes the existing
  `ChrInstance.tzspGatewayIp` primitive beyond TZSP.

### Changed

- **CI system refactored end-to-end** (issue #29) — one reusable integration workflow
  (`integration.yml`, dispatchable per platform × RouterOS target × test filter) replaces
  the old `verify-extended.yml`/`publish.yml` duplication. Integration tests moved off
  PRs onto every push to `main`, with a required PR "Integration freshness" gate; weekly
  all-platform sweep; daily new-RouterOS-version check that auto-tests never-seen
  versions; boot/test timing collected to the `ci-data` branch; releases are now a
  one-click `release.yml` dispatch (replacing `bun run release`/`scripts/release.ts` —
  the `release` package script is gone). Repo is squash-merge-only. Contributor-facing:
  see CONTRIBUTING.md "Pull Requests & Merging" and "Releasing".
  Follow-up round: TCG platforms (windows-x86, macos-x86) now run the **full suite by
  default** on dispatches — `platforms=all` really means everything (the old implicit
  anchor-smoke narrowing reported green on ~2-minute legs); smoke is opt-in via the new
  `tcg-smoke` input (the weekly sweep uses it to cap cost). `tested-versions.json` now
  credits exactly a run's target version — never versions booted incidentally by
  upgrade/pinned-channel tests — and `ci-metrics refold` rebuilds the rollup from the
  per-run files. Manual dispatches collect metrics by default.
- **Wizard channel default** (issue #46) now resolves the same way `add`/`start` do (`stable`
  when not configured, or the `default-channel` setting) instead of a hardcoded `long-term`,
  fixing a pre-existing inconsistency between the two entry points. The "recommended for
  provisioning" hint on `long-term` is unchanged. The wizard's architecture prompt and login
  prompt now similarly reflect the `default-arch`/`secure-login` settings.
- **`quickchr start --timeout-extra 0`** is now honored as an explicit zero instead of being
  silently treated as if the flag were omitted (incidental fix while wiring the new
  `timeout-extra` setting; issue #46).
- **`DESIGN.md`/`MANUAL.md`** storage-layout diagrams corrected: the documented-but-never-
  implemented `$QUICKCHR_DATA_DIR/quickchr/config.json` is replaced with the real
  `~/.config/quickchr/quickchr.env` (issue #46).
- **JSDoc parity** on the networking option types (`StartOptions.networks`/`extraPorts`,
  `NetworkSpecifier`, `PortMapping`, `tzspGatewayIp`) — maps specifiers to goals, documents
  UDP/range forwards, and notes the CLI↔library equivalence, so consumers don't have to read
  `network.ts` to discover capabilities (issue #18).
- Tightened `qemu-args` anchor assertions (single `-M`, `-m`/`-smp` values, `-drive` +
  headless `-display none`, indexed `-netdev`/`-drive` lookup, TCG-branch coverage) and added
  an empty-body `resolveVersion` → `INVALID_VERSION` case. Folds in the sound parts of the
  closed AI-findings PRs (#6/#8/#9).

### Fixed

- **arm64 snapshots never worked — savevm failed silently, loadvm wedged the guest**
  (issue #31). QEMU refuses `savevm` while the EFI-vars pflash is a writable raw file;
  the per-machine vars are now a qcow2 pflash (legacy machines migrate in place, NVRAM
  preserved), so `snapshot.save()/load()` genuinely work on arm64. Three masking layers
  fixed alongside: monitor responses are cleaned of command echo/ANSI so `Error:` lines
  reach the error checks, `snapshot.save()` throws instead of fabricating an entry when
  the snapshot is absent from `info snapshots`, and a failed `loadvm` issues `cont` so
  the guest is never stranded in `paused (restore-vm)`. Full evidence chain in
  `test/lab/arm64-rollback/REPORT.md`.
- **`secureLogin` was silently dropped when starting an already-`add()`-created machine**
  (issue #46) — `QuickCHR.start()`'s "first boot of an add()-created machine" path computed
  its own `hasPending` provisioning check without `secureLogin`, and didn't fall back to the
  value stored in `machine.json` the way sibling fields (`user`, `disableAdmin`, etc.) already
  did. This meant `--secure-login` (and the new `secure-login` setting/`QUICKCHR_SECURE_LOGIN`
  env var) had no effect at all for the standard `add` then `start <name>` workflow — only a
  single combined `add --secure-login` immediately followed by boot worked. Found via the new
  `secure-login` setting's integration test; fixed by including `secureLogin === true` in the
  pending-provisioning check and adding the missing `?? existing.secureLogin` fallback.
- **Wizard "quickchr managed login" never actually provisioned the managed account**
  (issue #46) — the wizard's `userChoice === "managed"` branch only set `disableAdmin: true`,
  never `secureLogin: true`, and `provision()` only auto-creates the replacement `quickchr`
  account when `secureLogin` is explicitly `true`. Choosing the recommended "managed login"
  option in the wizard could disable the default admin account with no replacement login
  provisioned at all. Fixed by setting both fields together; the decision logic is now a pure,
  directly unit-tested `resolveUserChoiceOptions()` export in `src/cli/wizard.ts`.
- **`quickchr start --all` ignored `timeout-extra`/`secure-login` entirely** (issue #46) — the
  bulk-restart path called `QuickCHR.start({ name, background: true })` directly, bypassing
  the settings/env/flag resolution the single-target path used. Both bulk and single-target
  restarts now share the same `resolveTimeoutExtraMs()`/`resolveSecureLoginFlag()` helpers.
- **An invalid `--timeout-extra` value silently became `NaN`** (issue #46) — e.g.
  `--timeout-extra abc` flowed through as `StartOptions.timeoutExtra: NaN`, serializing as
  `null` in `--dry-run` output and potentially causing an immediate boot-timeout cleanup on a
  real start. The flag is now validated with the same non-negative-integer rule the
  `timeout-extra` setting itself uses (shared `parseTimeoutExtraSeconds()`), while an explicit
  `--timeout-extra 0` is still correctly honored as zero, not "omitted."
- **`-T` (the documented short alias for `--timeout-extra`) never actually worked** (issue #46,
  found while adding test coverage for the previous fix) — `parseFlags()` only recognizes `--`
  prefixed flags; a bare `-T 15` fell through entirely into positional args and was silently
  ignored. Fixed with a small `applyTimeoutExtraShortFlag()` helper (same pattern `cmdLogs`
  already uses for its own `-f`/`-n` single-dash aliases), with unit coverage.
- **`quickchr settings print` crashed on a single malformed value** instead of showing the rest
  of the table (issue #46) — the all-keys path resolved each key with the strict
  `resolveSetting()` rather than the already-tested tolerant `settingsPrint()` helper. Now uses
  `settingsPrint()`, with CLI-level regression coverage (`test/unit/cli-settings.test.ts`).
- **`cache-max-size`/`timeout-extra` settings metadata contradicted their own documented
  defaults** (issue #46) — `quickchr settings print` showed `(unset)` for both even though
  MANUAL.md and the CLI's own help text documented concrete defaults (`2G`/`0`). Both now have
  a real `builtinDefault` (`DEFAULT_CACHE_MAX_BYTES` / `0`) — every consumer already treated
  "unset" and these exact values identically, so this is display-only, not a behavior change.
  `secure-login` intentionally keeps no `builtinDefault`: the wizard needs to distinguish "not
  configured" from "explicitly false" to know whether to still recommend managed login.

### Security

- All workflows now declare least-privilege `permissions: contents: read`
  (`ci.yml`, `publish.yml`, `verify-extended.yml`); the publish job keeps its per-job
  `id-token: write`. Clears the CodeQL `actions/missing-workflow-permissions` findings.
- The `test/lab/mndp/*` probes no longer pass network-derived data (`srcMac(frame)`) as a
  `console.log` format string (CodeQL `js/tainted-format-string`), and `ethToUdpPayload` now
  guards `udpLen >= 8`.

## [0.4.2] — 2026-06-21

### Added

- Public version/channel API for CI consumers (issue #3). The package entry
  (`@tikoci/quickchr`) now re-exports `resolveVersion`, `resolveAllVersions`,
  `parseVersionParts`, `compareRouterOsVersion`, `isValidVersion`,
  `isProvisioningSupportedVersion`, `CHANNELS`, and the `Channel` type — no more
  blocked deep `src/lib/...` imports.
- Recency-aware channel API: `resolveChannelStatuses()` / `classifyChannels()`
  classify each channel by `maturity` (`released` | `prerelease`) and
  `aheadOfStable`; `resolveActiveChannels()` / `selectActiveChannels()` return the
  channels currently worth booting — every released channel plus any pre-release at
  or ahead of a reference channel (default `stable`). The pure `classifyChannels` /
  `selectActiveChannels` take a `Record<Channel, string>` for network-free use.
  This answers "what's worth booting," never "what must pass" — gate policy stays
  with the consumer.
- `quickchr version --json` emits a `{ channel: version }` object (offline → `{}`).
- `quickchr doctor --json` emits `{ ok, checks, staleImages }`; exit code still
  reflects `ok`.

### Fixed

- `compareRouterOsVersion` now orders RouterOS pre-release suffixes:
  `7.24beta2` < `7.24rc1` < `7.24` < `7.24.1` (previously the `beta`/`rc` suffix was
  stripped, so those compared **equal**). **Behavior change** for callers that
  compared pre-release versions; release-vs-release comparisons (cache-prune,
  doctor stale-image check) are unaffected.

## [0.4.1] — 2026-06-17

### Fixed

- Downloads now resolve MikroTik's `upgrade`/`download` hosts via public DNS
  and connect over IPv4, so `resolveVersion()` and image/package downloads work
  on GitHub-hosted CI runners. Those runners' system resolver returns
  `ESERVFAIL` (slowly, 2–26 s) for `*.mikrotik.com` via both `getaddrinfo` and
  c-ares-over-`resolv.conf`, which made a plain `fetch` time out or fail with
  `errno: 0` before any CHR booted. New `fetchResilient()` (`src/lib/net.ts`)
  queries `1.1.1.1`/`8.8.8.8` directly (3 s timeout), connects to the IPv4
  literal with `Host` + TLS SNI preserved, and falls back to a normal `fetch`
  when public DNS is blocked. Consuming projects (e.g. centrs) need no
  `/etc/hosts` workaround. See DESIGN.md decision #9.

## [0.4.0] — 2026-06-07

First stable release on the `latest` track since 0.2.0 — rolls up the 0.3.x
pre-release line (`waitFor`, `captureInterface`, `tzspGatewayIp`, `portBase`)
plus the changes below.

### Added

- `StartOptions.noAuth` — convenience alias for `secureLogin: false`. Skip the
  managed `quickchr` user provisioning and leave admin password-less. Self-
  documenting alternative for callers who found `secureLogin: false` cryptic.
  When both are set, an explicit `secureLogin` value wins.
- `MachineState.secureLogin` is now persisted (was silently dropped in
  `start()` and add() state construction). Pre-0.3.1 machines are unaffected
  — the field is optional and defaults to undefined on read.
- `ChrInstance.exec()` JSDoc — documents the single-command-per-call rule
  (`/rest/execute` runs the input as one statement; multi-line `\n` strings
  may execute only the first line) and the soft-error pattern (RouterOS may
  return HTTP 200 with an error string in `output`, e.g. `/dude/agent/add`).
- `MANUAL.md` — new "ChrInstance at a glance" table grouping every method
  by purpose (identity, capture, lifecycle, comms, provisioning, files,
  snapshots, diagnostics). The reference block also now lists `portBase`,
  `captureInterface`, `tzspGatewayIp`, `waitFor()`, `upload()`, `download()`
  which had been added without a docs update.

### Changed

- `QuickCHR.start()` / `QuickCHR.add()` now warn (via the progress logger)
  when a channel name (`"stable"`, `"long-term"`, `"testing"`, `"development"`)
  is passed in the `version` field. Behavior is unchanged — the value still
  resolves as a channel — but the warning steers callers toward the
  self-documenting `channel:` field. JSDoc on `StartOptions.version` updated
  to call out the lenient acceptance.

## [0.3.0] — 2026-04-23

### Added

- `ChrInstance.waitFor(condition, timeoutMs?)` — polling helper that calls an
  async condition every 2 s, swallows errors, and resolves `true` when the
  condition passes or `false` on timeout. Replaces ad-hoc polling loops in lab
  scripts.
- `ChrInstance.captureInterface` — `"lo0"` on macOS, `"any"` on Linux; the
  correct `-i` value for `tshark` when capturing TZSP in QEMU user-mode
  networking. Previously callers had to hardcode the platform-specific value.
- `ChrInstance.tzspGatewayIp` — always `"10.0.2.2"` (QEMU slirp host gateway);
  the correct target for RouterOS `/tool/sniffer` streaming and RouterOS
  routing-server addresses to reach the host.
- `ChrInstance.portBase` — convenience alias for `state.portBase`, exposing the
  instance's collision-free port block base without requiring callers to access
  `state` internals.

## [0.2.0]

- Shell completions for bash, zsh, and fish (`quickchr completions`)
- Snapshot support: save, load, delete, list (`quickchr snapshot`)
- Disk management: `--boot-size`, `--add-disk`, `quickchr disk`
- Multi-NIC networking: `--add-network user|shared|bridged:<iface>|socket::<name>|tap:<iface>`
- Named virtual sockets for L2 inter-VM tunnels (`quickchr networks sockets`)
- `quickchr exec` — run RouterOS CLI commands via REST, QGA, or serial console
- `quickchr console` — attach to serial console of a running instance
- `quickchr get` — query live machine config (license, device-mode, credentials)
- `quickchr logs` — tail QEMU log with optional `--follow`
- Device-mode provisioning (`--device-mode`, `--device-mode-enable`, `--device-mode-disable`)
- CHR trial license provisioning (`--license-level`)
- Managed login with auto-generated credentials (`--no-secure-login` to opt out)
- Package install from `all_packages.zip` (`--add-package`, `--install-all-packages`)
- Provisioning version guardrails: post-boot provisioning requires RouterOS ≥ 7.20.8
- `quickchr clean` — reset disk to fresh image
- `quickchr status` — detailed instance info with credentials and connection tips
- CI: Linux x86_64 + aarch64 integration tests, macOS runners via dispatch
- CI: Windows unit tests on `windows-latest`
- CI: coverage enforcement (75% functions / 60% lines, warn-only)
- Library API: `QuickCHR.start()`, `ChrInstance` with `stop/remove/rest/exec/qga/snapshot/serial`
- `ChrInstance.upload()` / `.download()` — first-class SCP push/pull to a running CHR (uses instance credentials, no `sshpass` needed)
- `StartOptions.arch` now accepts `"auto"` as an explicit synonym for omission — both resolve to `hostArchToChr()`

### Fixed

- `arch: "auto"` silently falling through to arm64 (qemu-binary selector is a two-way switch). `resolveArch()` now normalizes `"auto"` and `undefined` to the host arch; agents no longer hit 480s TCG boot timeouts when they spell out the default.
- Bun connection pool stale-response bugs (all CHR REST now uses `node:http` + `agent: false`)
- Bun `req.destroy()` not emitting error event (timeout pattern with `done` flag)
- License error classification: `"ERROR: ..."` in HTTP 200 body now throws immediately
- Boot timeout auto-cleanup: failed boots remove QEMU process + state automatically
- `secureLogin` default changed to `false` (explicit opt-in, not surprise provisioning)

## [0.1.1] - 2026-04-20

- First GitHub release as `tikoci/quickchr`. Pre-release per the odd/even
  policy then in force: GitHub Actions CI has not yet run end-to-end against the
  hosted repo. Promote to `0.2.0` only after a green CI run on `main`.
- Not yet published to npm. Install from the GitHub repo (`bun add github:tikoci/quickchr`)
  or by cloning. The npm publish workflow exists (`.github/workflows/publish.yml`)
  but is gated on tagging `v0.2.0`.
