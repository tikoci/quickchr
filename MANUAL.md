# quickchr Manual

> Audit-style reference for what quickchr actually does today. README is the
> elevator pitch and quickstart; DESIGN.md is the architecture rationale;
> this MANUAL is the complete, source-checked map of every CLI command,
> library API, and provisioning step.

## Table of Contents

1. [What quickchr is](#1-what-quickchr-is)
2. [Install & doctor](#2-install--doctor)
3. [CLI command reference](#3-cli-command-reference)
4. [Library API reference](#4-library-api-reference)
5. [Provisioning pipeline](#5-provisioning-pipeline)
6. [Channels — REST, monitor, serial, QGA, console](#6-channels--rest-monitor-serial-qga-console)
7. [Networking](#7-networking)
8. [Storage layout](#8-storage-layout)
9. [Port layout](#9-port-layout)
10. [Acceleration & timeouts](#10-acceleration--timeouts)
11. [Auth, secrets, environment variables](#11-auth-secrets-environment-variables)
12. [Exec — running RouterOS commands](#12-exec--running-routeros-commands)
13. [Disks & snapshots](#13-disks--snapshots)
14. [Errors & recovery](#14-errors--recovery)
15. [Cross-references](#15-cross-references)

---

## 1. What quickchr is

A **CLI plus importable library** for managing MikroTik CHR (Cloud Hosted
Router) virtual machines on macOS, Linux, and (experimentally) Windows.
quickchr wraps QEMU directly — it is **not** an orchestrator. Each
invocation manages one CHR instance; multi-router topologies are composed
by the user (or their AI agent) using `quickchr` as a building block.

**Scope boundary** (see DESIGN.md §Scope Boundary):

- ✅ Download CHR images, manage QEMU lifecycle, expose REST/SSH/WinBox
  ports, persist machine state, run RouterOS CLI commands, install
  packages, apply trial licenses, switch device-mode.
- ❌ Multi-router topology orchestration, test-matrix runners,
  configuration-as-code DSLs. Use `examples/` as references and compose
  yourself.
- ⚠️ **RouterOS 6** is a best-effort, boot-only target (x86, CLI only): quickchr
  downloads, boots and tracks a 6.x CHR, and does nothing else to it. It exists so
  v6→v7 migration tooling has a disposable 6.x router to test against — it is not
  RouterOS 6 support. See [RouterOS 6](#routeros-6-boot-only) below.

**Two ways to use it:**

- `quickchr <command>` — the CLI. Git-style subcommands plus an interactive
  setup wizard (`quickchr setup`).
- `import { QuickCHR } from "@tikoci/quickchr"` — the library. Returns
  `ChrInstance` handles for programmatic control.

---

## 2. Install & doctor

### Prerequisites

| Component | Required for | Install |
|---|---|---|
| Bun ≥ 1.4.3 | runtime | macOS/Linux: `curl -fsSL https://bun.sh/install \| bash` · Windows: `powershell -c "irm bun.sh/install.ps1 \| iex"` (or `winget install Oven-sh.Bun`) |
| `qemu-system-x86_64` | x86 CHR | brew/apt/dnf/pacman · Windows: `winget install SoftwareFreedomConservancy.QEMU` |
| `qemu-system-aarch64` | arm64 CHR | brew/apt/dnf/pacman · Windows: bundled in the SFC QEMU package above |
| `qemu-img` | Default qcow2 creation, setup wizard, `--boot-size`, `--add-disk`, snapshots | included in all standard QEMU packages (brew, apt, dnf, SFC installer) |
| UEFI firmware (edk2) | arm64 CHR | `qemu-efi-aarch64` (apt), `edk2-aarch64` (dnf), bundled with `qemu` (brew) |
| `socket_vmnet` (optional) | rootless `shared`/`bridged` networking on macOS | `brew install socket_vmnet` |
| `socat` (optional) | piping serial console externally | brew/apt |
| `sshpass` (optional) | future SSH exec transport | brew/apt |

### Install quickchr

Install the stable npm channel:

```bash
bun install -g @tikoci/quickchr
bun add @tikoci/quickchr
```

For prerelease QA, use `@next` for the current candidate, or pin an exact version
(`@0.10.0`). A release is published to `next` first and promoted to `latest` once QA
passes; `next` is never older than `latest`. The quickchr package channel is
independent of `--channel`, which selects a RouterOS firmware channel.

```bash
bun install -g @tikoci/quickchr@next
bun add @tikoci/quickchr@0.10.0
quickchr --version
```

To run an unpublished checkout:

```bash
git clone https://github.com/tikoci/quickchr
cd quickchr
bun install
bun run dev -- doctor
```

### `quickchr doctor`

Reports prerequisite status, accelerator availability, image cache
size, machine count, free disk space, and shell-completion install
state. The disk check measures the data dir's filesystem and warns when free
space is under `storage-reserve` + 2 GiB. Exit code is `0` when no checks return
`error` (warnings are OK). A missing QEMU binary (or UEFI firmware) is an `error`
only for the default guest arch, the `default-arch` setting or else the physical
host's; for the other arch it is a warning. The library's `QuickCHR.doctor(arch)`
takes that arch, and defaults to the physical host's.

```bash
quickchr doctor              # human-readable
quickchr doctor --json       # { ok, checks, staleImages } for CI
```

The `--json` form emits `{ ok, checks, staleImages }`, where `checks` is an
array of `{ label, status, detail }` and `staleImages` lists cached images older
than the current long-term release. The exit code still reflects `ok`.

`doctor` reports the tested Bun pin and warns when the running runtime is older.

A **Named sockets** warning appears only when a link lists a member with no machine
behind it, and names the fix for each. A member whose machine directory is gone is
dropped by the next `quickchr networks sockets remove <link>`, or by a start that needs
its end of the link. A member whose directory has no readable `machine.json` is never
dropped (it may be a start in progress); `quickchr remove <name>` clears the directory
and its memberships. The check only reads.

![quickchr doctor output](./docs/images/doctor-demo.gif)

Use this whenever a `start` fails — the diagnostic almost always points
at a missing dependency, missing firmware, or insufficient disk.

### Claude Code cloud sessions and other proxied sandboxes

quickchr runs in a Claude Code cloud session (claude.ai/code, the Claude app's
cloud environments), but the defaults need two changes. The constraints there are
typical of CI sandboxes generally:

| Constraint | Effect on quickchr |
|---|---|
| No `/dev/kvm` | TCG only. `detectAccel()` picks it automatically; no `QUICKCHR_ACCEL` needed |
| All egress goes through an HTTPS proxy (`HTTPS_PROXY`) | Bun's `fetch` honours it. Image downloads work only if the proxy allows the MikroTik hosts |
| Default "Trusted" network policy | `download.mikrotik.com` and `upgrade.mikrotik.com` are refused: the proxy answers `403` to CONNECT. quickchr fails at once with `DOWNLOAD_FAILED`, names the refused host and hints to allow `*.mikrotik.com` |
| QEMU not preinstalled | Ubuntu mirrors are allowed even on "Trusted", so `apt-get` works |
| CHR guest uses user-mode NAT, which bypasses the proxy | The CHR itself has no internet: no package downloads, container pulls or online catalogs from inside RouterOS. Host ↔ guest traffic (port forwards, and the guest reaching the host at `10.0.2.2`) still works |

**1. Network access.** Network policy belongs to the *environment*. To change it,
open the environment menu in the session's title bar, choose **Edit**, then
**Network access**, and pick either:

- **Full**, or
- **Custom**: keep "include default list of package managers" ticked and add
  `*.mikrotik.com` and `mikrotik.com`.

The claude.ai *Settings → Capabilities → Code execution* domain allowlist is a
different setting: it governs the claude.ai chat sandbox only and has no effect on
Claude Code cloud sessions. A policy change applies to new sessions only, not a
running one.

**2. Setup script.** The same **Edit** dialog has a **Setup script** field. It runs
before the session starts and cannot read the environment's variables or secrets.
Keep each step non-fatal, so a blocked host doesn't break the session:

```bash
#!/bin/bash
set -u
export DEBIAN_FRONTEND=noninteractive PATH="$HOME/.bun/bin:$PATH"

# QEMU for quickchr; openssh-client for SSH/SFTP-based tools such as centrs
apt-get update -q && apt-get install -y -q --no-install-recommends \
  qemu-system-x86 qemu-system-arm qemu-efi-aarch64 qemu-utils socat openssh-client \
  || echo "WARN: package install failed"

# Pre-fetch a CHR image (needs *.mikrotik.com allowed)
bunx @tikoci/quickchr@latest cache add --channel stable --arch x86 \
  || echo "WARN: CHR prefetch failed (is *.mikrotik.com allowed?)"
```

**3. Environment variables.** None are needed.

Measured in a cloud session (4 vCPU, 15 GiB RAM, no KVM, "Full" network, Ubuntu
24.04, QEMU 8.2.2, Bun 1.4.4):

| Step | Time |
|---|---|
| `apt-get install` QEMU + socat | 20 s |
| `quickchr cache add --channel stable --arch x86` (7.25, 43 MB) | 8 s |
| `quickchr start --arch x86` to REST ready, default timeouts | 35 s |
| `quickchr start --arch arm64` (cross-arch TCG) to REST ready, including the 18 MB image download | 45 s |

`quickchr doctor` flags both constraints as warnings, with any credentials in the
proxy URL removed:

```text
⚠ Acceleration: tcg (host: x64) — TCG software emulation only (no KVM/HVF); expect slow boots
⚠ HTTPS proxy: http://127.0.0.1:40231 — egress via proxy; downloads need *.mikrotik.com allowed
```

The proxy address varies by session. On "Trusted", `cache add` (or `start`)
then fails in under a second, without retrying:

```text
Error [DOWNLOAD_FAILED]: Failed to fetch version for channel "stable": the egress proxy refused upgrade.mikrotik.com (Proxy refused to open a tunnel: 403 Forbidden)
  Hint: Allow *.mikrotik.com in the proxy or sandbox allowed-domains list (or switch to full network access), then retry in a new session — allowlist changes do not apply to a running session.
```

---

## 3. CLI command reference

The dispatcher lives in `src/cli/index.ts`. Help text is
available for every command via `quickchr help <command>`.

Value flags take `--flag value` or `--flag=value`, and the two can be mixed. A
repeatable flag keeps every occurrence in either form; a single-value flag given
twice takes the last one.

### Lifecycle

#### `add [name]`

Create a machine without starting it. Materializes the machine
directory, downloads the RouterOS image (cached), and writes
`machine.json` with all provisioning options stored for later.

| Flag | Default | Notes |
|---|---|---|
| `--name <s>` | auto | `version-arch-N` if omitted |
| `--version <ver>` | latest in channel | e.g., `7.22.1` |
| `--channel <ch>` | `stable` | `stable`, `long-term`, `testing`, `development` |
| `--arch <a>` | host native | `arm64`, `x86`, or `auto` |
| `--cpu <n>` | `1` | vCPU count |
| `--mem <mb>` | `512` | RAM (cross-arch TCG bumps to `1024`) |
| `--boot-disk-format <f>` | `qcow2` | `qcow2` or `raw` |
| `--boot-size <size>` | — | Resize qcow2 boot disk; needs `qemu-img`; explicit raw is refused |
| `--add-disk <size>` | — | Extra blank qcow2 disk; repeatable |
| `--forward <spec>` | — | Extra hostfwd port or built-in service host-port pin; repeatable. See §Custom port forwards. |
| `--receive <spec>` | — | Guest→host receive port (`name[:port][/proto]`, e.g. `tzsp`); repeatable. See §7 "Receive slots". |
| `--add-package <pkg>` | — | Provisioning, repeatable, ≥ 7.20.8 |
| `--install-all-packages` | false | Provisioning, ≥ 7.20.8 |
| `--add-user <user:pass>` | — | Provisioning, ≥ 7.20.8 |
| `--add-user-password-file <path>` | — | Read the custom-user password from a file; pair with `--add-user <name>` (no colon). Read when `add`/`start` runs; see credential files below |
| `--disable-admin` | false | Provisioning, ≥ 7.20.8 |
| `--secure-login` / `--no-secure-login` | unset | Provisioning, ≥ 7.20.8. Gives the machine the managed SSH key that centrs and other descriptor consumers need for SSH/SFTP: it creates the `quickchr` account with a batch-verified key. With `--add-user <u>`, both `<u>` and `quickchr` are created, only `quickchr` gets the key, and `quickchr` is the stored login (#280); `--add-user quickchr` with it is refused. On a machine that has already booted, use `quickchr set <name> --secure-login` |
| `--no-identity` | — | Leave `/system/identity` as it is. By default, when quickchr provisions (any option above or below marked Provisioning), it also sets the identity to the machine name (#265). `--identity <x>` is refused: the identity is the machine name |
| `--license-level <l>` | — | `p1`, `p10`, `p-unlimited` (`unlimited` is accepted as `p-unlimited`), ≥ 7.20.8. On `add` only the level is recorded; credentials are resolved at the first `start` |
| `--license-account <a>` | — | `start` only. MikroTik.com email. Without it: env `MIKROTIK_WEB_ACCOUNT`, then the saved credential file |
| `--license-account-file <path>` / `--license-password-file <path>` | — | `start` only. File forms of the corresponding credential flags |
| `--license-password <p>` | — | `start` only. Pairs with `--license-account`; if you give one of the two, the other comes from its env var (never from the saved credential file). Without either, `start` refuses before booting when no credential is found |
| `--device-mode <m>` | — | `rose`, `advanced`, `basic`, `home`, `auto`, `skip`, ≥ 7.20.8 |
| `--device-mode-enable <f,...>` | — | Repeatable, comma-separated |
| `--device-mode-disable <f,...>` | — | Repeatable, comma-separated |
| `--no-device-mode` | — | Skip device-mode provisioning entirely |
| `--add-network <spec>` | `user` | See §7. Repeatable. |
| `--no-network` | false | Headless, no NICs |
| `--no-winbox` | false | Exclude WinBox port |
| `--no-api-ssl` | false | Exclude API-SSL port |
| `--port-base <n>` | auto from 8810 | First port of the 10-port block |
| `--qemu-arg <arg>` | — | Extra QEMU argv element, repeatable. Recorded and reused every boot. See Extra QEMU arguments below. |

`--vmnet-shared` and `--vmnet-bridge <iface>` have been removed. Use
`--add-network shared` and `--add-network bridged:<iface>`; either old spelling is
an error naming its replacement, not a silently ignored flag.

#### `start [name]`

Boot a stopped machine, or create-and-boot in one command. Blocks until
RouterOS is ready (REST answers; on 6.x, a native-API login), or attaches QEMU
stdio to your terminal (`--fg`). Accepts the same provisioning flags as `add`.
QEMU runs detached in its own session either way, so it survives a signal to the
shell that started it.

When `<name>` matches no machine (a typo, or one removed earlier), `start` creates a
factory CHR under that name and says so: `<name> created and started`, or
`created — not waiting for RouterOS` with `--no-wait`. A machine that already
existed, including one made by `add`, prints `started`.

Additional flags:

| Flag | Notes |
|---|---|
| `--all` | Start every stopped machine in background; accepts readiness, acceleration, timeout, secure-login and `--no-identity` options only. Other options are refused rather than ignored. `--secure-login` is resolved per machine: one that has never booted creates the managed login; one that already booted accepts it as a no-op only if it already has one, and is refused otherwise. With `--no-wait`, a never-booted machine refuses it (provisioning needs the wait). Machines start one at a time, so a refusal stops the batch after the earlier machines have started |
| `--no-wait` | Return as soon as QEMU is running (past the 1.5 s early-exit check), with state and ports persisted; do not wait for RouterOS. Refused with any provisioning flag, including first-boot options `add` recorded, and with `--fg` |
| `--fg` / `--foreground` (alias `--no-bg`, `--no-background`) | Serial console on stdio |
| `--bg` / `--background` | **Deprecated, does nothing.** Background is the default, and the flag never made `start` return early — it only ever chose where the serial console went. Prints a warning; use `--no-wait` |
| `--timeout-extra <s>` / `-T <s>` | Add extra seconds to computed boot timeout |
| `--dry-run` | Print the resolved start options as JSON (including `qemuArgs`/`frozen`) and exit — not the final QEMU argv |
| `--qemu-arg <arg>` | Extra QEMU argv element, repeatable. Recorded when creating; on an existing machine it replaces recorded args for this boot only. Refused with `--all`. |
| `--frozen` | Boot frozen at reset (`-S`) with a gdbstub; resume with `continue`. Refused with `--fg`, provisioning, and `--all` |

After `--no-wait`, readiness is yours. centrs (0.1.8+) waits for it in one command:

```sh
quickchr start lab --no-wait
centrs retrieve --quickchr lab /system/resource --wait 5m
# RouterOS 6: centrs validates against the 7.x command tree, so skip validation
centrs retrieve --quickchr lab6 /system/resource --via native-api --no-validate --wait 5m
```

Foreground mode shortcuts (QEMU mux):

| Key | Action |
|---|---|
| `Ctrl-A X` | Quit QEMU |
| `Ctrl-A C` | Toggle monitor (`quit` to force-stop from monitor) |
| `Ctrl-A H` | Help |

When `--fg` is combined with provisioning options, quickchr boots
**background** first, runs provisioning, then **stops** and re-launches
foreground with stdio attached. This is observable as a brief stop in
machine state.

**Extra QEMU arguments (`--qemu-arg`).** One argv element per occurrence,
appended verbatim (no splitting, no validation) after quickchr's own args.
The space and `=` forms accumulate alike and can be mixed. Values beginning
with `--` need the `--qemu-arg=<arg>` form (one element per flag).

Passthrough runs with your privileges and is replayed every boot: it can
touch any path you can (`-drive`, `-audiodev`) or open QEMU-side listeners,
so treat recorded args like config you own. A bad recorded arg fails every
start; recover with a session override (`start <name> --qemu-arg …`) and then
persist the fix with `set <name> --qemu-arg …` (or `--clear-qemu-args`) while
stopped.
Ordering is load-bearing — passthrough goes last, so a conflicting option
resolves last-wins (a duplicate `-M pc,...` merges over quickchr's `-M pc`;
measured on QEMU 11.1.2). A bad element surfaces as `SPAWN_FAILED` with the
QEMU log tail. A `-global` you pass overrides quickchr's own: a new machine's
NICs have no iPXE option ROM (#327), and
`--qemu-arg=-global --qemu-arg=virtio-net-pci.romfile=efi-virtio.rom` restores
it (needs `ipxe-qemu` on Debian/Ubuntu). A snapshot taken with the ROM restored loads
only while the override is in place; without it `snapshot load` fails with
`Unknown ramblock "…virtio-net-pci.rom"`. Lab escape hatch for QEMU surface quickchr does not model —
e.g. capturing the CHR PC speaker (x86 only) to a WAV file:

```sh
quickchr start beep-lab --version 7.25 --arch x86 \
  --qemu-arg -M --qemu-arg pc,pcspk-audiodev=cap \
  --qemu-arg -audiodev --qemu-arg wav,id=cap,path=$PWD/cap.wav
# cap.wav is created at spawn (0 bytes while running); QEMU flushes the
# 44-byte RIFF header on exit. Capturing actual beeps also needs the
# --frozen RAM-patch workflow below: stock CHR skips :beep under a
# hypervisor, so an unpatched guest never emits audio.
```

#### `continue <name> [--no-wait] [--timeout-extra <s>]`

Resume a machine paused with `pause`, or started with `start --frozen` (held
at reset with a gdbstub). Clears both markers. Sends one monitor `cont`, then waits for RouterOS to become
ready — the same promise `start` makes. `--no-wait` returns right after
resuming; `--timeout-extra`/`-T` extends the resume timeout like `start`. Idempotent: when the guest is already running (e.g. gdb
continued it), this just clears the marker. A machine that never
reaches readiness is a `BOOT_TIMEOUT`; it is stopped and preserved. A
machine with no `user` NIC has no REST forward to wait on, so a waiting
`continue` is refused (`INVALID_NETWORK`) before it resumes anything; use
`--no-wait`.

`--frozen` exists for harnesses that must touch the guest before RouterOS
init runs — e.g. patching guest RAM via gdb, then resuming:

```sh
quickchr start beep-lab --version 7.25 --arch x86 --frozen
# frozen at reset; gdb at <machineDir>/gdb.sock (see 'quickchr list beep-lab')
gdb -ex "target remote /path/to/machines/beep-lab/gdb.sock" \
    -ex "set *(char *)0xADDR = 0x.." -ex detach -ex quit
quickchr continue beep-lab
# resumed, REST-ready
```

Frozen is per-boot intent, not config: `stop` clears it and a later plain
`start` boots normally. `list` marks frozen machines (`(frozen)` in the
table, a `Frozen:` line plus the gdb socket path in the detail view).
Note the vocabulary overlap: this `frozen` (QEMU held at reset) is a
different domain from QGA `fsfreeze-status` (guest filesystems frozen for
snapshots).

#### `pause <name>`

Pause a running guest in place (QEMU monitor `stop`) and mark it `paused`. QEMU,
its sockets and every NIC's carrier stay up, so a link peer sees a hung box, not a
pulled cable — the hung-switch fault. Resume with `continue`, which waits for REST
like it does after `--frozen` (a paused guest answers within a moment of resuming).
Pausing a paused guest only sets the marker.

`paused` is not `frozen`: a frozen guest never booted and its QEMU carries `-S`
and a gdbstub; a paused guest was running RouterOS. `status` stays `running`;
`list` marks it `(paused)`, the detail view adds a `Paused:` line, and
`list --json` carries `paused`. `stop` and `reset` work on a paused machine and
clear the marker. While it is set, guest requests — `exec`, `qga`, and `rest()` /
`exec()` / `qga()` in the library — fail at once with `MACHINE_PAUSED` instead of
waiting out their timeout (the QGA socket belongs to QEMU and still accepts a
connection, but the agent inside the guest cannot answer). `get` prints what it
knows locally with a `paused` note instead of its live reads, `shutdown`
power-cuts immediately (the guest cannot act on `/system/shutdown`) and reports
`forced`, and a failed `snapshot load` leaves the guest paused.

What a paused guest and its peers see (grounded on Linux/KVM, RouterOS 7.25.2,
QEMU 11.1.2, #364 and #375; macOS/HVF on an Intel Mac in #375):

- **The guest clock stops too.** Uptime excludes the pause, and the guest's
  clock falls behind by its length (51 s after a 50 s pause) until NTP corrects
  it. On Linux/KVM RouterOS never sees the hang: no reboot at 20, 30, 50 or 60 s,
  including a 30 s pause right after boot.
- **macOS/HVF (x86): keep the first pause after a boot under 10 s.** On HVF the
  guest sees the whole length of the *first* pause after each boot pass at once
  when it resumes. 3 and 10 s were harmless; at 20 and 30 s the guest kernel
  failed on `continue` and RouterOS rebooted inside the same QEMU process (same
  PID, `kernel failure in previous boot` in `/log`). `continue` still returns
  success, after the reboot's REST wait. Every later pause in the same boot froze
  the clock as on KVM (five 30 s pauses, no reboot). A short first pause (say
  `pause`, then `continue` after a second) avoids it; follow-up in #377.
- **A real hang does not stop the clock.** SIGSTOP of the QEMU process stands in
  for one, and with RouterOS's default `/system/watchdog watchdog-timer=yes`, a
  20 s SIGSTOP made RouterOS reboot on resume (`kernel failure in previous boot`);
  5 s did not. `pause` does not trigger this on Linux/KVM; see the HVF caveat
  above. (SIGSTOP also freezes the monitor and
  QGA, and Windows has no equivalent; quickchr does not offer it.)
- **Backpressure onto the peer.** On `dgram` and `listen-connect` links, the
  peer's NIC toward the paused machine stops transmitting once the socket buffer
  fills — about 100 frames on `dgram`, about 2 MB on `listen-connect` (TCP) — and
  the peer's guest then drops at its queue (`tx-queue-drop`). Everything else on
  the peer (its other links, monitor, QGA) keeps working. After `continue` the
  backlog arrives within about 0.6 s and the link works again.

```sh
quickchr pause sw1          # sw1 hangs; its neighbors keep carrier
sleep 20
quickchr continue sw1       # REST-ready again
```

#### `reset <name> [--no-wait] [--timeout-extra <s>]`

In-place power cycle (QEMU monitor `system_reset`): the same QEMU process, PID and
sockets stay up and RouterOS cold-boots, so nothing is respawned and no socket
link is re-established. Waits for RouterOS to become ready again, like
`continue`; `--no-wait` returns right after the reset, and `--timeout-extra`/`-T`
extends the wait. A machine with no `user` NIC needs `--no-wait`
(`INVALID_NETWORK`), as for `continue`. A wait that never reaches readiness is a
`BOOT_TIMEOUT` with the usual failure report, but unlike `continue`, QEMU is left
running: stopping it would pull every link the reset kept. Wait longer, reset
again, or `stop` it.

A reset always ends with RouterOS booting: a paused or frozen guest is reset,
then resumed (QEMU leaves a held guest in `paused (prelaunch)` after
`system_reset`), and both markers are cleared. RAM state goes with the reboot;
the disk is untouched.

The far end of each link keeps carrier through the reset; quickchr does not drop
it. To make a neighbor see the power cut as a cable drop, bracket the reset with
`set --link` on the peers, as `examples/mlag`'s power-cut step does:

```sh
quickchr set sw2 --link ether2=down
quickchr reset sw1
quickchr set sw2 --link ether2=up
```

#### `stop [name | --all]`

Power cut: sends SIGTERM to QEMU, waits up to 5 seconds, then SIGKILL if
needed, and returns once QEMU has exited. A QEMU still running 5 seconds
after the SIGKILL fails the stop with `PROCESS_FAILED`, and the machine is
not marked stopped. This does not request a guest shutdown; pending RouterOS changes
may be lost. Updates `state.status = "stopped"` and unregisters socket-named
networks. Listing-mode if no name and not `--all`.

Use `stop` for normal teardown and device-mode power-cycle confirmation.
Use `shutdown` when the caller wants to request a guest shutdown first.

#### `shutdown <name> [--timeout <seconds>]`

Sends `/system/shutdown` once through REST, independently waits for QEMU to
exit, then falls back to a power cut if it remains running. Default grace
budget: **10 seconds**. `--timeout` takes positive integer seconds and
overrides `QUICKCHR_SHUTDOWN_TIMEOUT`. Neither changes the boot timeout.
The maximum is 2,147,483 seconds (the HTTP timer's limit).

```bash
quickchr shutdown lab
quickchr shutdown lab --timeout 20
QUICKCHR_SHUTDOWN_TIMEOUT=20 quickchr shutdown lab
```

The CLI reports `guest exited`, `already stopped`, or **forced power cut —
guest shutdown not confirmed**. Forced fallback exits successfully if QEMU
is confirmed gone; invalid input, lock failure, or inability to stop QEMU
is an error. Disks, credentials and restart configuration survive.

The guest request and exit observation share one grace budget. Lifecycle
lock acquisition, the existing SIGTERM/SIGKILL escalation, and final exit
verification have separate bounded waits. A 10-second grace budget does
not bound the entire CLI invocation to 10 seconds.

An HTTP error does not establish failure: on CHR 7.24.5, both x86/HVF and
arm64/TCG returned HTTP 400 `interrupted`, then exited. Shutdown uses
process exit as its completion signal. Observed exit does not guarantee
application or storage durability. Unavailable REST (including RouterOS 6),
failed authentication and a guest that does not halt all use the same
explicit hard-stop fallback; no console/QGA/ACPI replay is attempted.

```ts
const result = await chr.shutdown({ timeoutMs: 20_000 });
// outcome: "guest-exited" | "forced" | "already-stopped"
// requestError can accompany guest-exited (e.g. HTTP 400 interrupted).
console.log(result.outcome);
```

Library `timeoutMs` values are positive integer milliseconds, maximum
2,147,483,647, with a 10,000 ms default. Library callers supply options
explicitly; the CLI environment override is not read by `shutdown()`.

For consumers of an older quickchr version, the manual workaround needs
both request-error handling and independent exit observation:

```ts
const pid = chr.state.pid;
if (pid) {
  try { await chr.exec("/system/shutdown", { via: "rest", timeout: 10_000 }); }
  catch { /* HTTP 400 interrupted may accompany successful guest shutdown. */ }
  const exited = await chr.waitFor(async () => {
    try { process.kill(pid, 0); return false; } catch { return true; }
  }, 10_000);
  if (!exited) console.warn("Guest shutdown not confirmed; forcing a power cut");
}
await chr.stop(); // reconcile state/network membership, or hard-stop if still alive
```

This older-version workaround has separate request and wait budgets;
`shutdown()` provides one shared budget and structured fallback reporting.

#### `remove [name | --all]` (alias `rm`)

Stops if running, deletes the machine directory, and clears per-instance
credentials from the credential store.

#### `clean <name>`

Resets the machine to a fresh image: stops QEMU, re-copies the boot
image from cache, recreates extra disks per the saved config, and clears
every credential the old disk held — the per-instance secret-store entry,
the provisioned `user`, the managed SSH keypair, and the `disableAdmin`
flag. The next `start` therefore logs in as factory `admin` with an empty
password. EFI vars are deliberately **kept** (they store boot order, not
guest state; wiping them costs an arm64 device rescan).

`clean` itself never provisions — it only resets the disk. What it does do is
**reopen the provisioning window** (#176), so the *next* `start` re-applies the
provisioning intent `machine.json` still holds: `packages`, `deviceMode`,
`secureLogin`, and the requested `license` level (never its credentials). Budget for that start accordingly; it costs what a first boot costs,
not what a restart costs.

What does **not** come back on its own is anything `clean` had to clear because it
described the erased guest rather than an intent — `user`, `disableAdmin`,
`licenseLevel` — and any option from a request that was *refused*, since a refused
request is never persisted. Pass those flags again, which is why the refusal says to
repeat the original command rather than to run a bare `start`.

### Inspection

#### `list [name] [--json] [--stats]` (alias `ls`, `status`)

Without a name: tabular summary of every machine. With a name: detailed
view including credentials and connection tips. `--json` for
machine-readable output.

`--stats` adds the host CPU% and resident memory (RSS) of each running QEMU, as `CPU` and
`RSS` columns in the table, a `Host use:` line in the detail view, and a `stats` key in
`--json` (`{ "cpuPercent", "rssBytes" }`, or `null` for a machine that is not running).
It costs one `ps` call for all rows (PowerShell's `Get-Process` on Windows), and only
when the flag is given. CPU% is of one core, so a busy multi-vCPU machine can pass 100.
It is the lifetime average on Linux and Windows, and `ps`'s recent average on macOS.

Tables throughout the CLI are aligned columns with upper-case headers and no border
characters, so they copy, `grep` and `awk` cleanly and fit a narrow terminal. A machine held by `start --frozen` shows
`(frozen)` in the table and a `Frozen:` line with its gdb socket path in
the detail view; single-machine `--json` carries `frozen` (and the recorded
`qemuArgs`) alongside the other fields.

A machine whose `machine.json` cannot be read — unreadable on disk, not valid JSON, or
valid JSON that is not usable machine state — still appears, as a row marked
`unreadable` followed by `quickchr remove <name>`. A `saveMachine()` interrupted by a
disk-full or a power loss is the usual cause. The listing exits 0: it succeeded, and the
broken entry is named rather than silently dropped. In `--json` that entry is
`{"name": …, "status": "unreadable", "error": …}` with no machine fields.

Naming that machine in a command that has to *use* its state — `list <name>`, `stop`,
`clean`, `env` — fails with `STATE_ERROR` naming the file, because a lookup you asked
for by name is not an enumeration. `quickchr remove <name>` is the exception, and has to
be: it is the command whose job is to clear that state, so it treats an unreadable
machine as a directory to delete rather than state to load.

#### `get <name> [license | device-mode | admin] [--json]`

Live REST query. Hits the running CHR and returns the requested group
(or all if no group specified). Requires the machine to be running.

`device-mode` lists the mode plus every feature RouterOS reports, split into
enabled and disabled — the read-back for `quickchr set <name> --device-mode…`.

#### `inspect <name> [--json]`

Stable, versioned (`descriptorVersion: 1`) connection descriptor for a
**running** CHR — the quickchr ↔ centrs interface contract (issue #71,
[`docs/centrs-interface.md`](docs/centrs-interface.md)). Machine identity
(name, version, arch, cpu, mem, pid, machineDir, timestamps) plus a
per-service `services` map (`rest-api`, `native-api`, `ssh`), each entry
giving its host, port, transport, `tls` flag, availability, and auth; plus
optional `customForwards` (e.g. `winbox`) and topology-only `networks`.
`--json` is accepted for symmetry with other read commands; output is
always JSON. Does not include subprocess env vars — use `quickchr env` for
those.

Stopped machines fail with `MACHINE_STOPPED` instead of returning stale
connection details. Use `quickchr start <name>` first.

#### `env <name> [--json]`

Print the subprocess environment for a **running** CHR. By default it emits
shell-ready `KEY=value` lines; with `--json` it emits just the env map as
JSON. This is CLI parity with `ChrInstance.subprocessEnv()`.

The env map includes credentials (`QUICKCHR_AUTH`, `BASICAUTH`) so subprocesses
can connect without reading quickchr's credential store. Treat `quickchr env` and
`quickchr inspect` output like password material: avoid commits, public issue
comments, and unredacted CI logs.

#### `disk [name] [--json]`

Shows stored disk layout. With `qemu-img` installed, also reports
virtual + actual sizes for each disk.

`--json` (with a name) prints one object:
`{ "name", "qemuImg", "disks": [{ "id", "format", "path", "exists", "virtualSize", "actualSize" }] }`.
`id` is `boot`, then `disk1`, `disk2`… for `--add-disk` disks. Sizes are bytes, or `null`
without `qemu-img` or before the disk file exists (extra disks are created at first
start). Without a name, `--json` prints the machine list as
`[{ "name", "status", "version", "arch" }]`, the same rows the text form offers to pick from.

#### `logs <name> [--follow] [-n N]`

Tail the per-machine `qemu.log`. `--follow` streams new output;
`-n` limits to last N lines.

#### `networks` (alias `net`)

`networks` enumerates host interfaces and their alias resolution
(`wifi`, `ethernet`, `auto`). `networks sockets` lists registered
named L2 sockets and the transport each one uses; `networks sockets create <name>`
registers a new link, taking `--mode` to pick that transport (the default needs no
port at all). The library form is `createNamedSocket()` / `removeNamedSocket()` from the
package root — see §7 "Named L2 sockets".

`--json` works on `networks`, `networks interfaces` and all three `networks sockets` forms,
and prints one document on stdout, with the same exit code as the text form:

| Command | `--json` output |
|---|---|
| `networks` | `{ platform, socketVmnet, interfaces, specifiers, sockets }`. `socketVmnet` is `null` off macOS or when it is not installed. `specifiers` lists each form with `available`; on macOS each managed `bridged:<iface>` socket is its own entry, and the generic `bridged:<iface>` is available only as root (native vmnet) |
| `networks interfaces` | array of `{ device, name, mac?, alias?, active? }` |
| `networks sockets` | array of registry entries, each with `transport`. An entry that cannot be used is `{ name, status: "unreadable", path, problem, fix }`, as in `list --json` |
| `networks sockets create <n>` | the new entry, with `transport` (the macOS mcast warning goes to stderr) |
| `networks sockets remove <n>` | `{ name, removed: true }`; exit 1 and empty stdout when not found |

**Managed host networks (macOS).** `shared` and `bridged:<iface>` need a root network
service. quickchr installs one per network, and only that step needs sudo:

| Command | Needs sudo | Does |
|---|---|---|
| `networks status [<net>] [--json]` | no | service state (launchd) and whether its socket accepts; exits 1 if any is not serving |
| `networks create <net>` | once | installs the pinned helper and a LaunchDaemon, starts it |
| `networks restart <net>` | yes | `launchctl kickstart -k`; machines on QEMU 9.2+ re-attach by themselves |
| `networks remove <net>` | yes | unloads and deletes the service (refuses while machines on it run, unless `--force`) |

The `remove` guard only sees **your** machines, the ones in the quickchr data dir you
are running with. A network service is host-wide: any local user (group `staff`), another
`QUICKCHR_DATA_DIR`, or a QEMU started outside quickchr can be attached to it too, and
`remove` disconnects them without warning.

`<net>` is the specifier machines use: `shared` or `bridged:<iface>` (`wifi`,
`ethernet` and `auto` resolve to a device at create time). Before it asks, `create`
shows the socket_vmnet version, release URL, tarball and binary sha256, and every
path it writes. The helper is lima-vm's upstream release, not Homebrew.
`--dry-run` prints the root script and stops; `--yes` skips the question (sudo
still asks for the password). Without a terminal, `--yes` runs the root step under
`sudo -n`, so a script or CI job needs passwordless sudo (or a cached `sudo -v`).
If the service does not come up, `create` and `restart` print the end of its log
(`/var/log/quickchr/net-<slug>.log`, readable without sudo); the service stays
installed until `remove`.

```bash
quickchr networks create bridged:en0      # one sudo step
quickchr add lab --add-network user --add-network bridged:en0 # no sudo; user first, for REST/SSH
quickchr networks status
```

A service with the same label made by hand before (Morpheus's bridged-en0) is
replaced in place, keeping its `--vmnet-interface-id` so the host-side vmnet MAC
does not change. Machines attached to the old socket need a `stop`/`start`.

#### `version [--json]`

Print quickchr version (matches `package.json`) plus the latest RouterOS
version per channel. `--json` emits just the channel map for CI consumers:

```bash
quickchr version --json
# {"stable":"7.23.1","long-term":"7.21.4","testing":"7.23rc4","development":"7.24beta2"}
```

Offline, `--json` emits `{}`. For the "which channels are worth booting right
now" smarts (recency-aware active channels), import `resolveActiveChannels` /
`resolveChannelStatuses` from the library — see *Version & channel helpers* under
the Library API reference.

### Interaction

#### `exec <name> <command> [--via=auto|rest|qga|console|ssh] [--user u] [--password p] [--timeout=ms]`

Run a RouterOS CLI command. See §12 for transport details and JSON
output trick. Exit 0 means the command was delivered, not that RouterOS
accepted it — see §12 "Exit status" for the pass/fail route.

#### `console <name>`

Attach to the QEMU serial socket. Exit with `Ctrl-A X` (or `Ctrl-]` if
the underlying transport is socat). Requires the machine to be running.

#### `qga <name> <subcommand> [args...]`

Direct QEMU Guest Agent commands (`ping`, `info`, `osinfo`, `hostname`,
`time`, `timezone`, `network-interfaces`, `fsfreeze-status`, `exec`,
`file-read`, `file-write`, `shutdown`).

QGA is **x86 only and KVM only**. ARM64 CHR doesn't ship the agent;
macOS HVF and any TCG fallback don't initialize the virtio channel
(see `docs/qga-x86-macos-qemu10-investigation.md` for the QEMU bug).

### Configuration

#### `license <name> [--level p1|p10|p-unlimited]`

Apply or renew a CHR trial license on a running instance. Resolves
MikroTik.com credentials from `--account`/`--password` (or `--account-file`/`--password-file`),
the env vars, or the saved credential file (§Credentials). The `start` forms have the `--license-` prefix. Requires RouterOS ≥ 7.20.8.
`--level` takes RouterOS's spelling — `p1`, `p10`, `p-unlimited` — and
`unlimited` is accepted as `p-unlimited`; RouterOS itself rejects `unlimited` (#261).

#### `set <name> [--license | --package <p>] [--device-mode <m>] [--device-mode-enable <f>] [--device-mode-disable <f>] [--secure-login]`

Change a property on a machine that has **already booted** — the post-boot half
of the provisioning flags. `add`/`start` apply them at first boot; `set` applies
them now. It is the route `PROVISIONING_WINDOW_CLOSED` names, printed with the
flags that were asked for so it can be run as given.

| flag | what it does |
|---|---|
| `--license` | Apply or renew a CHR trial license (§ `license` above for credential resolution). |
| `--package <p,…>` | Install one or more extra packages. Repeatable, comma-separated. Reboots to activate. |
| `--device-mode <m>` | `rose`, `advanced`, `basic`, `home`, `auto`. |
| `--device-mode-enable <f,…>` | Set one or more device-mode flags to yes. Repeatable, comma-separated. |
| `--device-mode-disable <f,…>` | Set one or more to no. |
| `--qemu-arg <arg>` | Replace the recorded QEMU passthrough args (repeatable, space-form only). Stopped only; takes effect on the next start. |
| `--clear-qemu-args` | Drop the recorded QEMU passthrough args. Stopped only. |
| `--receive <spec>` | Reserve a guest→host receive port (repeatable). Running or stopped; no restart. §7 "Receive slots". |
| `--no-receive <name>` | Drop a receive slot by name (repeatable). Applied before `--receive`. |
| `--secure-login` | Add the managed login a running machine was not created with: the `quickchr` user and its batch-verified SSH key (#280). See "Adding the managed login" below. |
| `--link <etherN>=up\|down` | Drop or restore carrier on this machine's own NIC (repeatable). Running only; not combinable with the other flags. §7 "Link state". |
| `--capture <etherN>=on\|off` | Switch packet capture on a NIC created with `capture` (repeatable). Running only; not combinable with the other flags. §7 "Packet capture". |
| `--fault <etherN>=egress\|ingress\|both\|none` | Drop every frame one way (or both) on this machine's NIC, with carrier kept up; `none` clears it (repeatable). Running only; not combinable with the other flags. §7 "Faults that keep carrier". |
| `--add-network <spec>` | Add a NIC after the existing ones, with `add`'s specifiers and options (repeatable). Stopped only; takes effect on the next start. Not combinable with the other flags. §7 "Changing a machine's NICs". |
| `--remove-network <etherN\|spec>` | Remove a NIC by port (`ether3`, or `3`) or by a transport that names one NIC (repeatable; runs before `--add-network`). Stopped only. §7 "Changing a machine's NICs". |

**Device-mode restarts the machine.** RouterOS only applies a device-mode change
across a power cycle, and quickchr owns the power button — which is why this lives
here rather than in a tool that reaches a router over the network: the same request
issued from inside the guest never returns, because it is waiting for a power cycle
it cannot perform on itself. quickchr prints every setting that will move before it
restarts, and skips the restart entirely when the guest already matches.

Naming a feature without a mode resolves the mode to `rose` — so
`set lab --device-mode-enable container` moves `mode` as well. That move is printed
before it happens, not discovered afterwards.

Preconditions: the machine must be **running** and have a **user-mode NIC**
(device-mode goes over localhost REST; packages over localhost SSH and REST), on
RouterOS ≥ 7.20.8. Those three are named refusals (`MACHINE_STOPPED`,
`NETWORK_UNAVAILABLE`, `PROVISIONING_VERSION_UNSUPPORTED`). Package installs
additionally probe that REST answers before uploading, and that the guest comes
back after the activating reboot — those two surface as `BOOT_TIMEOUT`, since a
guest that never answers is a timeout whatever the cause.

Names missing from all_packages are skipped with a warning (the CLI errors when
*none* match), without probing the guest: REST is only contacted once something
would be uploaded. A reboot the guest rejects throws before anything is
recorded, so a failed install never reads as applied later.

The change is folded into `machine.json` rather than overwriting it — device-mode
updates move only the settings they name, installed packages merge into the
package list — and recorded in `provisioning.steps`, which makes a later `start`
passing the same device-mode or packages a recognised no-op instead of a refusal.

**Package installs always reboot.** Unlike device-mode, `set --package` does not
read the guest back to skip work it already did: every invocation re-uploads the
packages and reboots to activate them, even when the guest already has them. A
guest read-back that skips redundant installs is follow-up work.

**Adding the managed login (`--secure-login`, #280).** A machine created without
`--secure-login` has no managed SSH key, so `descriptor()` advertises no batch
`private-key` auth and centrs cannot use `--via ssh`/`sftp` against it.
`quickchr set <name> --secure-login` makes the running machine look as if it had
been created with the flag:

1. It checks that the machine's **stored login** works over REST. If RouterOS
   rejects it, `set` refuses (`STATE_ERROR`) and names the user. quickchr never
   tries `admin` with an empty password in its place; a machine with nothing stored
   is on the factory login, which is what every other command uses too, unless
   quickchr disabled admin, and then it refuses.
2. It creates the `quickchr` user (group `full`) as that login, if it is missing.
   The generated password is staged in `<machineDir>/ssh/pending-login.json` (0600)
   **before** the user is created, so a run that stops part-way never leaves a user
   quickchr has no password for. If a `quickchr` user already exists that neither the
   stored login nor a staged password opens, it refuses (`STATE_ERROR`): quickchr does
   not reset the password of a user it did not create. An `--add-user quickchr` login
   is refused too, since keying it would turn off its SSH password login.
3. It installs the managed key (`<machineDir>/ssh/id_ed25519`) for `quickchr` only and
   checks a host-OpenSSH `BatchMode=yes` login with it. **Only then** does it switch
   the stored login to `quickchr` and record `managedSshKey`, `secureLogin: true` and
   the `secureLogin` provisioning step, all together. A key that fails the batch login
   switches nothing and exits non-zero (`EXEC_FAILED`); run the command again.

The stored login becomes `quickchr`, since the descriptor advertises one SSH username
and the key belongs to it. **Only `quickchr` gets a key**: with RouterOS's default
`/ip/ssh password-authentication=yes-if-no-key`, a key turns off that user's SSH
password login, so keying `admin` or an `--add-user` user would change how they sign
in. On an `--add-user` machine, that user keeps the password you gave it, but quickchr
no longer stores it (every stored copy is replaced). The credential store keeps only a
hash of it, so a later `start --add-user` with the same credentials is still
recognized as already applied, and a different password is still refused.

Run again on a machine that already has a verified key, it only re-checks the batch
login; a failed re-check is recorded (the key stops being advertised) and the next run
reinstalls it. Loading a snapshot taken before `set --secure-login` puts the guest back
on its old logins while quickchr keeps the new one, as with any login change made after
a snapshot; run `set --secure-login` again only after restoring a login quickchr can use.
A run that stops part-way is finished by running the same command again. Preconditions: running, a user-mode NIC,
an SSH port forward, and RouterOS ≥ 7.20.8. The serial console must be free (not
attached with `quickchr console`), because the key is added over it.

**Not available here:** `--add-user`, `--disable-admin`. Those rewrite working config
rather than unlock a capability, and they are the steps that drift; their route stays
`quickchr clean <name>` followed by the original command.
`set` also never changes `/system/identity` (#265).

#### `snapshot <name> <list | save [snapname] | load <snapname> | delete <snapname>>` (alias `snap`)

Internal qcow2 snapshots of the boot disk **and every `--add-disk` disk**
(see §13). `save`, `load` and `delete` require the machine running (they go
through the QEMU monitor's `savevm`/`loadvm`/`delvm`). `list` works in either
state (uses `qemu-img info` on `boot.qcow2` when stopped). Requires
`bootDiskFormat: qcow2`. With `--json`, `list` prints the snapshot array, `save` the new
snapshot, and `load`/`delete` `{ machine, snapshot, action: "loaded" | "deleted" }`.

### Meta

#### `setup`

Interactive wizard (`@clack/prompts`) that walks through all machine creation
options and starts the CHR. Triggered by `quickchr setup` or automatically
when `quickchr` is run with no subcommand on a TTY.

![quickchr setup wizard walkthrough](./docs/images/wizard-demo.gif)

**First-run detection**: if no machines exist yet, the wizard opens with a
welcome message before the first prompt.

**Setup menu loop**: when running via `quickchr setup` (not the bare `quickchr`
shortcut), a main menu appears after each machine starts, offering to create
another machine, view status, or quit.

**Wizard steps** (all traced from `src/cli/wizard.ts`):

| Step | Prompt | Default | Corresponding flag |
|---|---|---|---|
| 1 | Version source: channel or specific | channel | `--channel` / `--version` |
| 2 | Channel (if channel chosen) | `stable` (or the `default-channel` setting) | `--channel` |
| 3 | Architecture | host native (or the `default-arch` setting) | `--arch` |
| 4 | Instance name | auto-generated | `--name` |
| 5 | CPU cores | 1 | `--cpu` |
| 6 | Memory | 256 MB | `--mem` |
| 7 | Boot disk format (qcow2 / raw) | qcow2 | `--boot-disk-format` |
| 8 | Boot disk resize (optional, qcow2 only) | no resize | `--boot-size` |
| 9 | Extra blank disks (repeatable) | none | `--add-disk` |
| 10 | Additional networks (macOS/Linux) | user-mode only | `--add-network` |
| 11 | Provisioning (packages, device-mode, user, license) | optional | various |
| 12 | Run mode: background / foreground | background | (default) / `--fg` |
| 13 | Final confirmation | — | — |

The wizard requires `qemu-img` and refuses before any prompts or image downloads
when it is absent, showing the install remedy. For a raw x86 boot without `qemu-img`,
use `quickchr add --arch x86 --boot-disk-format raw` to create a stopped machine,
then `quickchr start <name>` with the returned name to boot it. Step 10
only appears when the platform supports networks beyond user-mode (macOS or
Linux). The provisioning gate (step 11) only appears for RouterOS ≥ 7.20.8;
older versions show an upgrade prompt.

**Provisioning sub-steps** (within step 11):

| Sub-step | Options |
|---|---|
| Packages | No extra / All packages / Choose (multiselect per arch) |
| Device-mode | no / yes → profile (rose/advanced/basic/home) + extra feature flags |
| Login | quickchr managed (recommended) / custom user+pass / keep admin no-password |
| License | no / yes → level (p1/p10/p-unlimited) + credentials (stored or entered) |

**Post-start**: after a successful background boot, the wizard shows port
details (REST URL, SSH, WinBox), login credentials, and optionally installs
shell completions if not yet configured.

**Notes**:

- "Managed login" sets both `disableAdmin: true` and `secureLogin: true` —
  the provisioning step only auto-creates the `quickchr` managed account when
  `secureLogin` is explicitly `true`, so both fields must be set together or
  admin would be disabled with no replacement login provisioned.
- Set `QUICKCHR_NO_PROMPT=1` to suppress all wizard flows (useful in scripts
  and CI pipelines).
- `Ctrl-C` at any prompt cleanly cancels with no partial machine left behind.

#### `completions [bash|zsh|fish]`

Print or install shell completions. With no arg, detects current shell.

#### `cache [add|key|list|prune|clear]`

Manage downloaded CHR images. `cache add` resolves and downloads an image only;
it does not check QEMU, create a machine, or boot RouterOS. A cache hit is an
idempotent success.

```bash
quickchr cache add --channel stable --arch x86
quickchr cache add --version 7.24.4 --arch arm64 --json
quickchr cache key --channel stable --arch x86
# dir=/Users/me/.local/share/quickchr/cache
# version=7.24.4
# arch=x86
quickchr cache key --version 7.24.4 --arch x86 --json
# {"dir":".../quickchr/cache","version":"7.24.4","arch":"x86"}
```

`--channel` and `--version` are mutually exclusive. When neither is supplied,
`default-channel` applies; both subcommands use `default-arch`. A pinned
version makes no network request in `cache key`. If channel resolution is
offline, `cache key` prints the stable `unresolved` sentinel and exits 0 so a CI
cache lookup cannot red the job. Proxy-attributed `DOWNLOAD_FAILED` errors are
re-thrown with their remediation hint instead. `cache add` fails because it
cannot download an unknown image. Without `--json`, `cache key` emits `key=value`
lines that can be
appended directly to `$GITHUB_OUTPUT`.

```yaml
- id: chr-cache
  run: quickchr cache key --channel stable --arch x86 >> "$GITHUB_OUTPUT"
- uses: actions/cache/restore@v5
  with:
    path: ${{ steps.chr-cache.outputs.dir }}
    key: chr-${{ runner.os }}-${{ steps.chr-cache.outputs.version }}
```

`--json` intentionally emits one JSON object for programmatic parsing; use the
default output form when writing step outputs directly.

`cache list [--json]` shows each cache entry with its version, arch, size, age
(time since it was cached or last used) and whether it is in use. Entries are:

- **images** (`chr-<ver>[-arm64].img`, and a `.img.zip` not yet extracted). An
  image is **in use** while any machine, running or stopped, was created from
  that version and arch: `clean` and a failed first boot rebuild from it.
- **package archives** (`packages-<arch>-<ver>`): the `all_packages` ZIP and its
  extraction, sized and deleted together, since the extraction is only a cache
  hit while its ZIP is there. In use while a machine that asks for packages has
  not finished its first boot.
- **partial** entries: an interrupted download (`*.<pid>-<id>.part`) or
  extraction (`.quickchr-image-*`, `.quickchr-packages-*`). In use while the
  process that wrote it is alive (an extraction: for 30 minutes after its last
  write). `prune` removes stale ones before anything else.

`cache list --json` prints an array of entry objects, including `kind` (`image`, `image-zip`,
`packages` or `partial`) and `paths` (every file deleting the entry removes).
Files in the cache that quickchr did not write are reported as "Other files"
and never deleted. `prune` and `clear` never delete an in-use entry.

```bash
quickchr cache list
quickchr cache prune --older-than 7.22 --dry-run   # versions below 7.22
quickchr cache prune --max-age 30d                 # not used for more than 30 days
quickchr cache prune --max-size 2G                 # oldest versions first, until <= 2 GiB
quickchr cache clear --all                         # every entry not in use
```

`prune` needs at least one of `--older-than <ver>`, `--max-age <dur>` or
`--max-size <size>`, and applies them in that order when combined. `--max-size`
evicts the oldest RouterOS version first (oldest cache time breaks ties) until
the total, in-use entries included, fits. Durations are `<N>(s|m|h|d|w)`; sizes
are `<N>(K|M|G|T)` with an optional `i`/`B`, read as IEC binary. `--dry-run`
lists what `prune` or `clear` would delete without deleting it. `clear` refuses
without `--all`. A delete that fails is listed on stderr, is not counted as
freed, and makes the command exit 1. A cache hit counts as a use, so `--max-age`
measures time since an entry was last used.

Separately, a successful `start` prunes to the `cache-max-size` setting (default
`2G`; see `settings` below). That automatic prune, and the one below, skip any
entry used in the last 30 minutes, which another create may be reading.

**Disk space.** Creating a machine (`add`, or `start` with a new name) and
filling the cache (an image or package download) are admitted when each
filesystem the operation writes to has room for what it writes there plus the
`storage-reserve` setting (default `2G`), less what other quickchr operations
in progress have already claimed. The estimate is the boot disk
(192 MiB), plus an image download (256 MiB) and a package download (192 MiB)
when those are not cached yet, so a cold create needs about 2.6 GiB free and a
warm one about 2.2 GiB. When there is not enough, quickchr first evicts what the
cache can spare on that filesystem (oldest version first; never entries a
machine or an operation in progress needs, nor recently used ones), measures
again until there is room or nothing more can go, and only then refuses with `INSUFFICIENT_DISK_SPACE`,
naming the free space, what it needed, what it evicted and what it kept.
Restarting an existing machine, `stop`, `remove` and read-only commands are
never gated. The estimate covers creation, not a guest that later fills its
disk: extra disks and `--boot-size` are sparse and grow as the guest writes.

#### `settings [print|get|set|reset] [key] [value] [--json]`

Manage quickchr's own global preferences — repeated flags/defaults that
previously had no persisted home. Stored in `~/.config/quickchr/quickchr.env`
(dotenv-style: `QUICKCHR_KEY=value` lines). See §8 (Storage layout) and §11
(Environment variables) for the file format and full env var list.

Precedence per key (highest wins): CLI flag > `QUICKCHR_<KEY>` env var >
`quickchr.env` > built-in default.

| Key | Consumed by | Type | Built-in default |
|---|---|---|---|
| `default-channel` | `add`/`start`'s `--channel`, wizard's channel prompt | `stable`\|`long-term`\|`testing`\|`development` | `stable` |
| `default-arch` | `add`/`start`'s `--arch`, wizard's arch prompt, `doctor`'s QEMU checks | `arm64`\|`x86`\|`auto` | `auto` (host native) |
| `accel` | `add`/`start`'s `--accel`; every `detectAccel()` call in the run | `auto`\|`tcg`\|`hvf`\|`kvm` | `auto` (detect) |
| `cache-max-size` | Auto-prune cap applied after each successful `start` | size string (e.g. `2G`, `512M`) | `2G` |
| `storage-reserve` | Free space creating a machine or filling the cache must leave, beyond what it writes | size string | `2G` |
| `timeout-extra` | `start`'s `--timeout-extra`/`-T` when omitted | non-negative integer seconds | `0` |
| `secure-login` | `add`/`start`'s `--secure-login` when neither `--secure-login` nor `--no-secure-login` is passed, and the machine has no `--no-secure-login` recorded from its `add` | boolean | `unset` (reported as `(unset)` — see note) |

Anything other than `auto` for `accel` is handed to QEMU verbatim and **skips detection
entirely**, including the arm64-on-Apple-Silicon TCG fallback (§Platform notes) and the
availability checks — force `kvm` on macOS and QEMU itself reports the error. That is
deliberate: the override exists to test an accelerator the detector currently refuses.

`secure-login` is the one key `settings print`/`get` report as `(unset)` rather than a
concrete `false`, unlike the others: the setup wizard's login prompt needs to tell
"not configured" apart from "explicitly set to false" (it only pre-highlights "Keep
admin with no password" when the setting is concretely `false`; leaving it unset keeps
the wizard's own recommended "managed login" highlighted). Giving it a real
`builtinDefault` would collapse that distinction. Every *consumer* still treats
"unset" and "false" identically — `add`/`start` never force `secureLogin: true` unless
the setting resolves to exactly `true`.

```bash
quickchr settings print                       # all 7 keys, resolved value + source
quickchr settings set default-channel testing # write one key to quickchr.env
quickchr settings get default-arch            # print one key's resolved value
quickchr settings reset default-channel       # delete one managed line
quickchr settings reset                       # clear all managed lines
```

Every subcommand takes `--json`: `print` gives `{ file, settings }`, `get` one entry,
`set` `{ key, previous, value }` (`previous` is `null` when the key was not in the file),
and `reset` `{ cleared: [keys] }`.

Credentials (`--add-user`, `MIKROTIK_WEB_ACCOUNT`/`MIKROTIK_WEB_PASSWORD`) are
never stored here — `settings` only manages the 7 keys above, and does not
mutate any machine's `machine.json`.

### Global behavior

| Env var | Effect |
|---|---|
| `QUICKCHR_DATA_DIR` | Override the data root (defaults to `~/.local/share/quickchr` on POSIX or the Windows path — see §8). Must be an absolute path |
| `QUICKCHR_NO_PROMPT` | Force non-interactive mode (skips all wizards) |
| `QUICKCHR_DEBUG` | Emit `[debug]` lines from the progress logger |
| `QUICKCHR_INTEGRATION` | Required to run `test/integration/` |
| `QUICKCHR_PRESERVE_ON_FAILURE` | `=1` skips removal/reset after a first-boot timeout or failed first-boot provisioning run (QEMU is still stopped). Previously booted machines always survive a restart timeout |
| `QUICKCHR_SERIAL_LOG` | `=1` tees the guest serial console to `<machineDir>/serial.log`. **Secret-bearing** — serial provisioning types the generated password in cleartext |
| `QUICKCHR_DEEP_BOOT_DIAGNOSTICS` | `=1` lets a boot-timeout capture write to the guest (a mangle counting rule + host probes) to localize a silent packet drop. Skipped when `QUICKCHR_PRESERVE_ON_FAILURE=1` |
| `MIKROTIK_WEB_ACCOUNT`, `MIKROTIK_WEB_PASSWORD` | License credentials fallback |
| `QUICKCHR_NO_TIPS` | `=1` suppresses the dim `tip:` lines quickchr prints on stderr |
| `NO_COLOR` | Disable ANSI styling |

`--json` is honored on `list`, `status`, `get`, `env`, `snapshot`, and a
few others; `inspect` is always JSON and accepts `--json` for parity. Check
`quickchr help <command>`. Errors are caught at the top level and exit `1`
with a `[code] message` line plus the install hint when present.

**Help.** `--help` / `-h` on any subcommand prints that subcommand's help, exits `0`,
and touches no state — including `quickchr add --help`, which is a machine-creating
command. Anything after a bare `--` is your payload and is never scanned for flags:

```bash
quickchr exec my-chr -- ":put [/system/resource/get version]"
```

**Unknown flags.** `add` and `start` reject a flag they do not know rather than
ignoring it, and suggest the closest match. The read-only commands still tolerate
stray arguments.

**Names.** Machine and named-socket names may contain letters, digits, `.`, `_`
and `-`, must start with a letter or digit, and are capped at 64 characters. Both
become a directory or file name under the data dir (§8).

Names are **case-insensitive** on every OS (#417). `quickchr start lab` starts a saved
`Lab`, `socket::LAB` joins a link created as `lab`, and creating `lab` next to an
existing `Lab` is refused (`MACHINE_EXISTS`, or `STATE_ERROR` for a named socket). The
saved spelling is what `list` and the library show. On Linux, two names that differ only
in case may still exist from before 0.9. Each is then reached only by its exact
spelling, any other spelling is `STATE_ERROR`, and `quickchr doctor` names them.

**Tips.** quickchr prints an occasional one-line `tip:` on **stderr** pointing at a
better-suited command or tool. They never go to stdout, so piping `--json` output is
unaffected. `QUICKCHR_NO_TIPS=1` turns them off.

---

## 4. Library API reference

Public exports are in `src/index.ts`. The two surfaces you use are the
`QuickCHR` class (machine lifecycle) and the `ChrInstance` interface
(per-instance operations).

### Static methods on `QuickCHR`

```ts
QuickCHR.start(opts?: StartOptions): Promise<ChrInstance>
QuickCHR.add(opts?: StartOptions): Promise<MachineState>
QuickCHR.list(): MachineState[]
QuickCHR.get(name: string): ChrInstance | null
QuickCHR.listUnreadable(): Array<{ name: string; error: string }>
QuickCHR.listOrphans(): string[]
QuickCHR.removeOrphan(name: string): boolean
QuickCHR.doctor(arch?: Arch | "auto"): Promise<DoctorResult>
QuickCHR.resolveVersion(channel: Channel): Promise<string>
```

`start()` creates the machine if needed, downloads the image, allocates
a port block, spawns QEMU, waits for readiness (REST on 7.x, a native-API
`/login` on RouterOS 6), and runs all provisioning steps before returning.
With `wait: false` (`--no-wait`) it returns once QEMU is running and leaves
readiness to the caller; provisioning options are refused in that mode.
On a boot timeout it stops QEMU, then removes a machine this call created,
resets an existing never-booted machine to its factory disk, and preserves a
previously booted one — see [Auto-cleanup on boot timeout](#auto-cleanup-on-boot-timeout).

**Concurrency.** Machines may be created and started in parallel, from one
`Promise.all` or from separate processes. Each creation chooses its port
block and NIC MACs under a data-dir-wide allocation lock and reserves them
until `machine.json` is written, so concurrent auto-allocated machines never
share a block. An explicit `portBase` is never moved: one that overlaps
another machine's block fails with `PORT_CONFLICT`. Per machine, every
lifecycle operation takes the machine lock (`machines/<name>/.lock/`):

- `stop()`, `clean()` and `remove()` **wait** for an operation already in
  progress (up to the machine's boot timeout), then act on the state it left.
- A second `start()` of the same machine, `setDeviceMode()` and removing a
  leftover directory **fail at once** with `MACHINE_LOCKED`, naming the
  operation, pid and age of the holder.
- A machine running in the **foreground** holds the lock until its VM exits.
  Nothing waits for it. Quit it from its console.

`add()` is the same minus the QEMU spawn — useful when you want to
materialize a machine and start it later (or hand the config to another
process). To create and boot in one go — for example in a test — call `start()`
on the new name instead; see
[Using quickchr in another project's tests](#using-quickchr-in-another-projects-tests).

`get()` returns `null` if the machine doesn't exist; otherwise it
loads `machine.json`, refreshes PID liveness, and returns a runtime
handle. `list()` is `get()` for everything in `machines/`.

`listOrphans()` / `removeOrphan()` cover the gap between the two: a directory under
`machines/` with no readable `machine.json`, left by a create that a crash or a
SIGKILL interrupted. It still occupies the name, so `add()` refuses it, but no
machine answers to it.

How `get()` and `list()` behave depends on *why* the state is unreadable, and the
two differ — a targeted lookup fails, an enumeration does not:

| State | `get(name)` | `list()` |
|---|---|---|
| `machine.json` missing | `null` | omits it |
| `machine.json` present but unreadable (read error, invalid JSON, or valid JSON that is not machine state) | **throws** `STATE_ERROR`, naming the file and `quickchr remove <name>` | skips it; `listUnreadable()` names it, and `quickchr list` shows it as a row |

`listUnreadable()` returns `{ name, error }` for every machine in the second row — the
file is present but cannot be turned into state, whether because the read failed, the
JSON is invalid, or the parsed value is not a machine — so nothing is dropped without
being reported somewhere. A
directory with *no* `machine.json` is not in it; that is a create that never finished,
and `listOrphans()` covers it.

`listOrphans()` and `removeOrphan()` treat both the same — unreadable is unreadable —
so `quickchr remove <name>` clears either. `removeOrphan()` returns `false` for a real
machine (use `get(name)?.remove()` for those) and for a name that does not exist, and
throws `INVALID_NAME` for a name that is not a usable path segment. It throws
`MACHINE_RUNNING` and deletes nothing when the directory's QEMU may still be running:
its `qemu.pid` names a live process whose command line names a file in that directory
(by canonical path). It suggests a kill only for a `qemu-system-*` process that is bound
to that directory's monitor socket. Where the command line cannot be read (Windows,
another user's process on macOS), any live pid there counts, and the error says so
instead (#294).

### `ChrInstance`

**At a glance** — every method on a running instance:

| Group | Member | Purpose |
|---|---|---|
| Identity | `name`, `state`, `ports`, `restUrl`, `sshPort`, `portBase` | Static metadata persisted in `machine.json` |
| Capture | `captureInterface`, `hostGatewayIp` | Platform-correct values for TZSP capture (`tshark -i …`) and the guest→host address any UDP emitter targets |
| Lifecycle | `waitForBoot()`, `waitFor(fn, ms?)`, `stop()`, `shutdown(opts?)`, `continue(opts?)`, `pause()`, `reset(opts?)`, `remove()`, `clean()`, `destroy()` | Boot readiness, custom polling, power-cut or guest-shutdown teardown, pause/resume, in-place power cycle |
| Comms | `rest()`, `exec()`, `monitor()`, `serial()`, `qga()` | REST, RouterOS CLI, QEMU monitor, serial console, QGA (x86 only) |
| Provisioning | `license()`, `setDeviceMode()`, `setSecureLogin()`, `availablePackages()`, `installPackage()` | Post-boot configuration |
| Networks | `changeNetworks()`, `addNetwork()`, `removeNetwork()` | Add or remove NICs on a stopped machine (§7 "Changing a machine's NICs") |
| Files | `upload()`, `download()` | SCP transfer to/from the CHR |
| Snapshots | `snapshot.{list,save,load,delete}()` | qcow2 savevm/loadvm |
| Diagnostics | `queryLoad()`, `subprocessEnv()`, `descriptor()` | Live CPU/mem sample, env vars/descriptor for child processes |

```ts
interface ChrInstance {
  name: string;
  state: MachineState;        // full persisted config
  ports: ChrPorts;            // {http, https, ssh, api, apiSsl, winbox, ...}
  restUrl: string;            // http://127.0.0.1:{ports.http}
  sshPort: number;
  portBase: number;           // start of this instance's reserved port block
  captureInterface: string;   // "lo0" on macOS, "any" on Linux — for TZSP capture
  hostGatewayIp: string;      // "10.0.2.2" — the host, as seen from inside the guest

  waitForBoot(timeoutMs?: number): Promise<boolean>;
  waitFor(condition: () => Promise<boolean>, timeoutMs?: number): Promise<boolean>;
  stop(): Promise<void>;      // power cut: SIGTERM, then SIGKILL
  shutdown(opts?: ShutdownOptions): Promise<ShutdownResult>; // /system/shutdown, bounded fallback
  continue(opts?: ContinueOptions): Promise<void>; // resume a paused or frozen guest, REST-ready by default
  pause(): Promise<void>;     // monitor `stop`: guest held, NICs keep carrier; sets state.paused
  reset(opts?: ResetOptions): Promise<void>; // monitor `system_reset`: same QEMU/PID, RouterOS cold-boots
  remove(): Promise<void>;
  clean(): Promise<void>;
  destroy(): Promise<void>;   // stop + remove

  rest(path: string, opts?: RequestInit): Promise<unknown>;
  exec(cmd: string, opts?: ExecOptions): Promise<ExecResult>;

  monitor(cmd: string): Promise<string>;
  serial(): { readable: ReadableStream; writable: WritableStream };
  qga(cmd: QgaCommand, args?: object): Promise<unknown>;

  license(opts: LicenseOptions): Promise<void>;
  setDeviceMode(opts: DeviceModeOptions, log?: ProgressLogger): Promise<void>;
  setSecureLogin(log?: ProgressLogger): Promise<SecureLoginResult>; // quickchr user + verified key on a running machine (#280)
  changeNetworks(change: NetworkChange): Promise<NetworkChangeResult>; // add/remove NICs on a stopped machine (#408)
  addNetwork(network: NetworkInput): Promise<NetworkChangeResult>;
  removeNetwork(nic: string | NetworkSpecifier): Promise<NetworkChangeResult>; // "etherN" or a specifier
  availablePackages(): Promise<string[]>;
  installPackage(pkgs: string | string[]): Promise<string[]>;

  upload(localPath: string, remotePath?: string): Promise<void>;
  download(remotePath: string, localPath: string): Promise<void>;

  snapshot: {
    list(): Promise<SnapshotInfo[]>;
    save(name?: string): Promise<SnapshotInfo>;
    load(name: string): Promise<void>;
    delete(name: string): Promise<void>;
  };

  queryLoad(): Promise<ChrLoadSample | null>;
  subprocessEnv(): Promise<Record<string, string>>;
  descriptor(): Promise<Descriptor>;
}
```

`rest()` retries up to 3 times with 2s backoff on `ECONNRESET` (RouterOS
transiently resets connections post-boot/reboot). HTTP errors and
`QuickCHRError` from the REST layer are NOT retried.

`subprocessEnv()` returns env-var keys (`QUICKCHR_NAME`,
`QUICKCHR_REST_URL`, `QUICKCHR_REST_BASE`, `QUICKCHR_SSH_PORT`,
`QUICKCHR_AUTH`, plus legacy `URLBASE`/`BASICAUTH`) so child processes
can hit the CHR without re-resolving auth.

`descriptor()` returns the stable, versioned JSON shape used by `quickchr
inspect` — the quickchr ↔ centrs interface contract (issue #71,
[`docs/centrs-interface.md`](docs/centrs-interface.md)): machine identity,
status, a per-service `services` map (`rest-api`, `native-api`, `ssh` — each
with host/port/transport/`tls`/availability/auth), optional
`customForwards`/`networks`, `hostGateway` (`null` without a user-mode NIC),
optional `receive`, and timestamps. It is intentionally
**running-only** and throws `MACHINE_STOPPED` for stopped machines. It has
no `env` field — use `subprocessEnv()` for env-var-shaped connection facts.

Both `subprocessEnv()` and `descriptor()` expose auth material by design —
`subprocessEnv()`'s `QUICKCHR_AUTH`/`BASICAUTH` env vars, and `descriptor()`'s
own per-service auth fields (`services["rest-api"].auth.password`/`.basic`/
`.header`; `services["native-api"].auth.password`, no basic/header;
`services.ssh.auth.privateKeyPath`). Treat their output as credentials and
redact before logging or attaching to bug reports.

### `StartOptions` (selected)

| Field | Type | Default | Notes |
|---|---|---|---|
| `name` | string | auto | Must not start with `-` |
| `version` | string | — | Wins over `channel`: passing both warns and uses `version` |
| `channel` | Channel | `"stable"` | |
| `arch` | `"arm64" \| "x86"` | host | |
| `cpu` | number | `1` | |
| `mem` | number | `512` (1024 cross-arch TCG) | MiB |
| `background` | boolean | `true` | Where the serial console goes — not whether `start()` waits |
| `wait` | boolean | `true` | `false` resolves once QEMU is running and leaves readiness to the caller (`instance.waitForBoot()`); refused with provisioning or `background: false` (`INVALID_ARGUMENT`) |
| `bootDiskFormat` | `"raw" \| "qcow2"` | `"raw"` (auto-`qcow2` if `bootSize`) | The CLI always passes a format, defaulting to `qcow2`; the `"raw"` default applies to library callers only |
| `bootSize` | string | — | e.g., `"512M"`, `"2G"`. Needs `qemu-img` |
| `extraDisks` | string[] | `[]` | Each entry is a size string |
| `networks` | NetworkSpecifier[] | `["user"]` | See §7 |
| `portBase` | number | auto | First of 10 ports |
| `excludePorts` | ServiceName[] | `[]` | e.g., `["winbox"]` |
| `extraPorts` | PortMapping[] | `[]` | Custom forwards |
| `receivePorts` | ReceivePort[] | `[]` | Guest→host receive slots (§7); needs a `user` NIC |
| `packages` | string[] | `[]` | Provisioning |
| `installAllPackages` | boolean | `false` | Provisioning |
| `user` | `{ name, password }` | — | Provisioning |
| `disableAdmin` | boolean | `false` | Provisioning |
| `secureLogin` | boolean | `false` | **`true` is the explicit trigger** for managed-account creation, including the batch-verified SSH key that `descriptor()` advertises. With `user`, `quickchr` is created next to it and becomes the stored login. A booted machine takes it through `setSecureLogin()` (#280) |
| `identity` | boolean | default on | When provisioning runs, set `/system/identity` to the machine name. **Only `false` has an effect** (skip it); it never triggers provisioning by itself. Recorded as intent, and an explicit `true` overrides a recorded `false` (#265) |
| `license` | `LicenseInput` | — | `"p1"` / `"p10"` / `"p-unlimited"` (`"unlimited"` is normalized to `"p-unlimited"`) or `LicenseOptions`. Only the level is recorded in `machine.json` (`license`); credentials are resolved from env vars / the saved credential file (never the OS keychain), and `start()` refuses before booting when none are found |
| `deviceMode` | `DeviceModeOptions` | — | `{mode?, enable?[], disable?[]}` |
| `installDeps` | boolean | — | **Deprecated, ignored.** Never installed anything; run `quickchr doctor` for install hints |
| `dryRun` | boolean | `false` | Print QEMU command and exit |
| `timeoutExtra` | number | `0` | Extra **milliseconds** added to boot timeout |
| `qemuArgs` | string[] | — | Extra QEMU argv elements, one entry each, appended verbatim last. Recorded by `add()`; a `start()` value replaces stored args for that boot only. `[]` means not given, so the stored args are used; `set --clear-qemu-args` drops them (#370) |
| `frozen` | boolean | `false` | Boot frozen at reset with a gdbstub; resume with `continue()`. Refused with provisioning or `background: false` |
| `onProgress` | `(msg) => void` | `console.log` | `[debug]` lines only when `QUICKCHR_DEBUG=1` |

Provisioning fields trigger a version check at the top of `start()` /
`add()`: any provisioning option on RouterOS < 7.20.8 throws
`PROVISIONING_VERSION_UNSUPPORTED`.

See `src/lib/types.ts` for the full type surface (ChrPorts, MachineState,
NetworkConfig, NetworkSpecifier, PortMapping, ExecOptions, ExecResult,
DeviceModeOptions, LicenseInput/Level/Options, DoctorResult,
SnapshotInfo, ChrLoadSample, ErrorCode, plus QGA result types).

The barrel also re-exports utility functions from `auth.ts`, `disk.ts`,
`exec.ts`, `qga.ts`, `console.ts`, `license.ts`, `credentials.ts`,
`packages.ts`, `network.ts`, `log.ts`, `versions.ts`. Use them when the
high-level class doesn't fit (typically not needed).

### Programmatic networking

The CLI's `--add-network` and `--forward` flags are just `StartOptions.networks`
and `StartOptions.extraPorts`. Full decision guide:
[`docs/networking-recipes.md`](docs/networking-recipes.md).

```ts
import { QuickCHR, expandForwardSpec } from "@tikoci/quickchr";

const chr = await QuickCHR.start({
  // ether1 = user (REST/mgmt + hostfwd); ether2 = L2 frames streamed to a host
  // TCP server on `port` (e.g. to receive MNDP — see examples/mndp/).
  networks: ["user", { type: "socket-connect", port }],

  // host→guest forwards; UDP supported. Build PortMappings by hand…
  extraPorts: [
    { name: "snmp", host: 9161, guest: 161, proto: "udp" },
    // …or parse CLI-style spec strings, including a UDP range:
    ...expandForwardSpec("btest:9200-9210:2000-2010/udp"),
  ],
});
```

To **receive** UDP a guest sends, no forward is needed — bind an *unconnected*
host socket and have the guest send to `chr.hostGatewayIp` (`10.0.2.2`); see
[`docs/networking-recipes.md`](docs/networking-recipes.md) §2 and
[`examples/udp-gateway/`](examples/udp-gateway/). To give that port a name that is
unique across machines and shows up in `descriptor()`, use `receivePorts`
(`ReceivePort[]`, built with `parseReceiveSpec("tzsp")`), or on an existing handle
`addReceivePort()` / `removeReceivePort()`; `chr.receive.<name>` gives
`{ transport, host, hostPort, guestHost, guestPort }`. See §7 "Receive slots".

A named link between machines (`{ type: "socket", name }`) is created and removed with
`createNamedSocket(name, { mode, port, mcastGroup })` and `removeNamedSocket(name)`, and
read with `getNamedSocket` / `listNamedSockets` — the library form of `networks sockets`.
Both throw `STATE_ERROR` for a registry file that exists but can't be used, rather than
reporting the link as missing.
Ownership and cleanup order are in §7 "Named L2 sockets".

### Version & channel helpers

For tools that pick which CHRs to boot (e.g. CI matrices), the barrel exports
the RouterOS version facts and a recency classifier:

```ts
import {
  resolveAllVersions, compareRouterOsVersion,
  resolveChannelStatuses, resolveActiveChannels,
  classifyChannels, selectActiveChannels, channelMaturity,
  CHANNELS, type Channel, type ChannelStatus,
} from "@tikoci/quickchr";

await resolveAllVersions();
// { stable: "7.23.1", "long-term": "7.21.4", testing: "7.23rc4", development: "7.24beta2" }

compareRouterOsVersion("7.24beta2", "7.24rc1"); // < 0  (beta < rc < release < patch)

await resolveActiveChannels();
// ["stable", "long-term", "development"]  — released channels always, plus any
// pre-release at or ahead of stable (here testing 7.23rc4 is behind 7.23.1, excluded)
```

`resolveChannelStatuses()` returns `ChannelStatus[]`
(`{ channel, version, maturity, aheadOfStable }`); `resolveActiveChannels({ aheadOf })`
lets you measure pre-release recency against a channel other than `stable`. The pure
`classifyChannels(versions)` / `selectActiveChannels(versions, opts)` take a
`Record<Channel, string>` so you can classify without a network round-trip.

These answer **"what's worth booting,"** never "what must pass" — keep merge-gating
policy in the consumer.

The entry also re-exports the lower-level version helpers for pre-flight checks:
`resolveVersion`, `parseVersionParts`, `isValidVersion`, and
`isProvisioningSupportedVersion` (validate a version against the provisioning floor
before calling `start()`).

### Cache helpers

`cacheKey()` and `cacheAdd()` are the library equivalents of the CLI cache
subcommands:

```ts
import { cacheAdd, cacheKey, CACHE_VERSION_UNRESOLVED } from "@tikoci/quickchr";

const { dir, version, arch } = await cacheKey({ channel: "stable", arch: "x86" });
if (version !== CACHE_VERSION_UNRESOLVED) {
  await cacheAdd({ version, arch });
}
```

`cacheKey({ version })` validates the pin without resolving a channel.
`cacheAdd()` returns `{ dir, version, arch, path, cacheHit }`; it only downloads
and extracts the image and never creates or boots a machine.

### Using quickchr in another project's tests

The pattern for a project that boots CHRs from its own integration tests:
download the image first, create and boot with one `start()`, remove in teardown.
centrs works this way (`test/integration/preload.ts` and `chr.ts` in tikoci/centrs).

```ts
import { cacheAdd, createLogger, defaultBootTimeout, QuickCHR, type ChrInstance } from "@tikoci/quickchr";
import { randomBytes } from "node:crypto";

const arch = "x86";
const timeoutExtra = Number(process.env.QUICKCHR_TIMEOUT_EXTRA ?? 0) * 1000;
const onProgress = (msg: string) => console.error(`quickchr: ${msg}`);

// 1. Outside every test timeout: a bunfig.toml preload, or a CI step (`quickchr cache add`).
const { version } = await cacheAdd({ channel: "stable", arch, logger: createLogger(onProgress) });

// 2. In beforeAll: one call creates, boots and waits for REST.
let chr: ChrInstance | undefined;
beforeAll(async () => {
  const name = `myapp-it-${randomBytes(4).toString("hex")}`;
  console.error(`machine: ${name}`); // so a killed run says what it left
  chr = await QuickCHR.start({ name, version, arch, onProgress, timeoutExtra });
}, defaultBootTimeout(arch, false, "tcg") + 2 * timeoutExtra + 300_000);

// 3. In afterAll: remove the machine this run made.
afterAll(async () => { await chr?.remove(); });
```

- **Download first, then boot the version you downloaded.** A cold-cache download
  inside a test's timeout looks like a hang. Pass the resolved `version` to `start()`,
  not the channel, so a channel that moves between the two steps cannot start a second
  download inside the test.
- **Create with `start()`, not `add()` then `start({ name })`.** On a name that does
  not exist, `start()` claims it as `add()` does (allocation lock, then the machine
  lock, which fails at once with `MACHINE_LOCKED` against a concurrent create of the
  same name), removes the machine again if its first boot times out, and returns the
  handle. Its `state.createdAt` tells this machine apart from a later one of the same
  name. `add()` is for a machine you configure now and boot later or from another
  process.
- **A random name is enough ownership** when the run shares the developer's data
  directory. A test never needs to start or remove a machine it did not create. In CI,
  point `QUICKCHR_DATA_DIR` at the runner's temp directory and cache
  `<data dir>/cache` between runs.
- **Keep stdout yours.** With `onProgress` on `add()` and `start()` and a logger on
  `cacheAdd()`, quickchr prints nothing to stdout (#290).
- **Make the hook's timeout outlive quickchr's own waits**, so a slow boot fails
  inside quickchr with its `BOOT_TIMEOUT` report rather than being cut off by the test
  runner. With the image already cached, `start()` can wait for: the port allocation
  lock (up to 60 s); the boot itself, `defaultBootTimeout(arch, withPackages, accel)`
  plus `timeoutExtra`; on KVM or HVF, a second boot of the same length, because a boot
  that misses REST is respawned once; and, after a timeout, the failure report (up to
  180 s, bounded inside quickchr) and the stop (up to 5 s before SIGKILL, and up to 5 s
  more for QEMU to exit). On KVM or HVF the respawn first stops the wedged QEMU the
  same way. The `"tcg"` budget is at least two KVM or HVF boots, so the timeout above
  covers every accelerator: `timeoutExtra` counted twice for the respawn, and 300 s for
  the lock, the report and both stops.
  `remove()` waits up to the boot budget for an operation already in progress, then
  stops QEMU.
- **Pass `arch`, or ask `hostChrArch()`,** when your timeouts depend on it. The default
  is the physical host's architecture, so `arm64` on Apple Silicon even for an x64 Bun
  under Rosetta (#293).
- **Print the name before calling `start()`** (to stderr), so a run that is killed
  before teardown says what it left behind. Once the boot has begun, the machine has a
  readable `machine.json` and a detached QEMU: `quickchr list <name>` shows it and
  `quickchr remove <name>` (or `QuickCHR.get(name)?.remove()`) stops and removes it.
  A run killed earlier, while the machine was still being created, can leave a
  directory with no readable `machine.json` instead, which `QuickCHR.listOrphans()`
  names. `start()` writes `machine.json` right after spawning QEMU (#480), so in rare
  cases that QEMU may still be running. `QuickCHR.removeOrphan(name)` then refuses with `MACHINE_RUNNING`,
  naming the pid from `qemu.pid`, and deletes nothing (#294). If its message says the
  process is this machine's QEMU, stop it and call again. If it says quickchr could not
  confirm that, check the pid first: stop it only if it is this machine's QEMU, and
  otherwise delete the stale `qemu.pid` before calling again. On a
  throwaway CI runner with its own `QUICKCHR_DATA_DIR`, both kinds go away with the
  runner.

---

## 5. Provisioning pipeline

Everything below the boot wait runs in **background** mode regardless of
the user's `--fg` choice; if foreground was requested, quickchr stops
QEMU after provisioning and re-launches with stdio attached.

**Version gate:** RouterOS ≥ 7.20.8 (first long-term baseline). Any
provisioning option on an older image throws
`PROVISIONING_VERSION_UNSUPPORTED` upfront. Boot, disk, networking, and
port mappings work on any 7.x.

**Order of operations** (`_provisionInstance` in `src/lib/quickchr.ts`):

0. **Identity** — sets `/system/identity` to the machine name, so machines are
   told apart in WinBox, MNDP neighbor lists, the console prompt and `/app`
   container host names (#265). It runs first, with the factory `admin` login, and
   only when another step below runs: a boot-only start leaves the current identity
   in place (on a fresh disk, `CHR` on current images, `MikroTik` on older ones).
   `identity: false` (`--no-identity`) skips it. `set` never renames. Recorded as the
   `identity` step. A `set` the guest answers with another menu's data (the post-boot
   REST race) is sent again; a RouterOS refusal (4xx) on the set or the read-back
   fails the step at once.

   **Intent.** `add --no-identity` is recorded in `machine.json`, and so is the
   identity choice of the first-boot `start` that provisions, so `clean()` followed
   by a plain `start` replays it with the rest of the stored intent. An explicit
   `identity: true` overrides a stored `false`; omitting it inherits the stored value.

   **Length.** RouterOS takes identities up to 64 bytes (`failure: could not change
   identity: too long` above that). Every name quickchr creates now fits; a machine
   named by an older release can be longer. If RouterOS refuses such a name, the
   step fails and the first boot rolls back: start it with `--no-identity`.
1. **Packages** — `installAllPackages` or `packages[]` triggers SCP
   upload of `.npk` files to the SSH port, then `/system/reboot`.
   quickchr waits 2× the normal boot timeout (package init takes
   longer). Persists the installed list to `state.packages`.
2. **Device-mode** — applies `deviceMode.mode` / `enable[]` / `disable[]`
   via REST. RouterOS requires a hard power-cycle to confirm; quickchr
   kills QEMU and restarts it. The blocking REST call returns
   ECONNRESET when QEMU is killed — this is suppressed and treated as
   success after the verification read-back. Persisted to
   `state.deviceMode`.
3. **License** — `/system/license/renew` with `account`, `password`,
   `level`, `duration=10s` so the server-side wait fits in a single
   call. Read-back confirms the actual applied level and persists it
   to `state.licenseLevel`. Errors come back inside HTTP 200 bodies as
   `status: "ERROR: …"` strings — quickchr classifies these as
   immediate failures (no retry).
4. **User & admin** — only runs when `user` is set OR `disableAdmin` is
   true OR `secureLogin === true`. Creates the custom user and/or the
   auto-generated `quickchr` managed account, optionally disables admin,
   stores the password in the per-instance secret file, and writes the
   user's name to `machine.json` (real password is NEVER written there).
   Disabling admin **does not** lock the REST API — RouterOS's `expired`
   flag only gates CLI/SSH/Winbox login, not REST.

A failure in any step fails the whole first boot, and quickchr rolls it back
rather than leave a half-provisioned guest: a machine `start` created in that
call is removed (as a boot timeout removes it), and a machine created by `add`
has its disk reset to the factory image and `machine.json` restored to what
`add` recorded. Either way the retry is **the same command again**. With
`QUICKCHR_PRESERVE_ON_FAILURE=1` the half-provisioned machine is kept, stopped,
for inspection — `quickchr clean <name>` then resets it.

On the first `start` of a machine created by `add`, a provisioning option you
leave out keeps what `add` recorded, and an explicit negation
(`--no-install-all-packages`, `--no-disable-admin`, `--no-secure-login`,
`--no-device-mode`, `--no-identity`) overrides it.

**The provisioning window closes at the machine's first boot** — not at
`add`. A machine created with no provisioning options can still take them
on its first `start`, which is where they are applied from `machine.json`.
After that boot the guest may hold configuration quickchr did not put
there, so provisioning cannot run against it: an option passed anyway is
**refused**, never ignored, with `PROVISIONING_WINDOW_CLOSED` naming where
the change can still be made. An option `machine.json` already records is
reported as already applied rather than failing, so passing the same flags
on every start is fine.

Routes that still work after the window has closed:

| change | route |
|---|---|
| license | `quickchr set <name> --license --level <level>` |
| device-mode | `quickchr set <name> --device-mode…` / `instance.setDeviceMode()` (power-cycles the VM) |
| packages | `quickchr set <name> --package …` / `instance.installPackage()` (reboots the guest) |
| managed login | `quickchr set <name> --secure-login` / `instance.setSecureLogin()` (creates `quickchr` and its key; no reboot) |
| anything else | `quickchr clean <name>` resets the disk to the factory image and reopens the window, at first-boot cost |

`clean()` retains provisioning *intent* — packages, device-mode, managed login, license level — so the
next `start` re-applies those on its own. It clears `user`, `disableAdmin` and
`licenseLevel`, which are facts about the erased guest rather than intent, and a refused
request is never persisted. **Repeat the original command after the reset** rather than
a bare `quickchr start <name>`, or those options are silently left out.

**Always read back what we wrote.** This catches version-specific drift
in REST responses and surfaces actionable errors instead of silent
state corruption.

The post-boot REST race (early endpoints can return wrong/empty bodies
even after `waitForBoot` returns) is handled per-endpoint: license,
device-mode, identity, and user reads each poll for field presence
with 15–30s deadlines. `waitForBoot` itself uses a two-consecutive-OK
guard on `/system/resource`.

---

## 6. Channels — REST, monitor, serial, QGA, console

Every running instance exposes five host-facing channels. Names map to
absolute file paths under `<machineDir>/`; on Windows they are named
pipes (`\\.\pipe\…`).

| Channel | Purpose | Transport (POSIX) | Transport (Windows) |
|---|---|---|---|
| REST | RouterOS HTTP API | TCP `127.0.0.1:{ports.http}` | same |
| QEMU monitor | `info cpus`, `quit`, `savevm`, etc. | Unix socket `monitor.sock` | named pipe |
| Serial | RouterOS serial console | Unix socket `serial.sock` | named pipe |
| QGA (x86 only) | guest agent commands | Unix socket `qga.sock` | named pipe |
| QEMU log | stdout/stderr of QEMU itself | file `qemu.log` | same |

**REST** is what `chr.rest()` and `chr.exec({via: "rest"})` use. It
goes through `src/lib/rest.ts` (`node:http` with `agent: false`, one
connection per request), so every REST call shares one client's timeouts and
connection handling. See `.github/instructions/bun-http.instructions.md`.

**Monitor** is for QEMU itself, not RouterOS. `instance.monitor("info
cpus")` returns the raw text. quickchr uses it internally for
`stop()`, `snapshot.save/load/delete`, and `queryLoad()`.

**Serial** is a bidirectional byte stream to the RouterOS console. Both
`chr.serial()` (returns streams) and `quickchr console <name>` (attaches
stdio) use it. Serial-based `exec` (`--via=console`) does prompt
detection plus buffer-offset tracking; works in restricted environments
where REST is unavailable, slower than REST.

**QGA** uses a JSON-line protocol (`guest-sync-delimited` first, then
`guest-exec`, etc.). Available **only** on x86 CHR running under KVM.
ARM64 CHR doesn't ship the agent; macOS HVF (and any TCG run) don't
initialize the virtio-serial channel correctly — that's a QEMU 10.x
behavior documented in `docs/qga-x86-macos-qemu10-investigation.md`.

**QEMU log** captures everything QEMU itself writes, including boot
panics, EFI errors, and signal traces. `quickchr logs <name>` tails it.

---

## 7. Networking

Each `--add-network <spec>` adds one NIC. Without any flag, you get a
single user-mode NIC (SLiRP) on `ether1`. Order matters: `user` should
always be `ether1` because RouterOS auto-creates a DHCP client only on
the first interface, and SLiRP's built-in DHCP needs the
`10.0.2.15` address to make `hostfwd` work (see DESIGN.md
§SLiRP-must-be-ether1 and `test/lab/slirp-hostfwd/`). A `start` that waits
for the boot refuses a `user` NIC listed later. quickchr adds DHCP clients to
the NICs after `ether1` itself (see
[DHCP clients and the default route](#dhcp-clients-and-the-default-route-dhcp-route-distance)).

Any `--add-network` **replaces** the default list, so `user` is present only
if you list it: `--add-network user --add-network bridged:en0`. quickchr
reaches REST and SSH through the `user` NIC's port forwards, so a `start` that
would wait for the boot refuses a machine without one (`INVALID_NETWORK`,
before anything is downloaded or spawned). Pass `--no-wait` or `--fg` to boot
such a machine anyway. Provisioning always needs the `user` NIC
(`NETWORK_UNAVAILABLE`, also before the download). Likewise `continue` or
`reset` on a machine without one needs `--no-wait`.

### Which mechanism? (by traffic shape)

Picking among the specifiers/forwards by *goal* — full guide with recipes in
[`docs/networking-recipes.md`](docs/networking-recipes.md):

| You want… | Reach for |
|---|---|
| Reach a guest TCP/UDP service (REST, SSH, SNMP, container port) | `user` NIC + `--forward`/`extraPorts` (`hostfwd`) |
| Reach a guest on many/dynamic ports | `--forward name:9200-9210:2000-2010/udp` (range) |
| Receive UDP the **guest sends** (syslog, NetFlow, TZSP, a reply) | gateway path — guest → `10.0.2.2:<port>`, host binds an **unconnected** socket; **no forward**. `--receive` names the port per machine |
| Receive guest L2 frames/broadcasts (MNDP, MAC-Telnet) | `socket-connect` NIC ([`docs/mndp.md`](docs/mndp.md)) |
| L2 link between two VMs | `socket::<name>` |
| Real LAN presence / DHCP from host | `shared` / `bridged:<iface>` |

### Specifiers

| Spec | What it does | Root needed? | Cross-VM? | Host-visible? |
|---|---|---|---|---|
| `user` | SLiRP user-mode NAT, hostfwd port mapping | no | no | via hostfwd ports only |
| `socket::<name>` | L2 socket pair between two VMs sharing the name | no | yes | no |
| `socket:listen:<port>` / `socket:connect:<port>` / `socket:mcast:<group>:<port>` | low-level QEMU socket netdevs | no | yes | no |
| `shared` | NAT'd L3 with DHCP from the host | yes (or `socket_vmnet` rootless) | yes | yes |
| `bridged:<iface>` | L2 bridged onto host iface | yes (or `socket_vmnet` rootless) | yes | yes |
| `tap:<iface>` | pre-created TAP, no quickchr setup | depends | yes | yes |
| `wifi`, `ethernet`, `auto` (alias) | resolves to detected host iface; `auto` takes Ethernet before Wi-Fi, but a port with link before one without | as above | | |

Resolution chains:

- **`shared`** on macOS: socket_vmnet daemon → vmnet-shared only when quickchr itself runs as root; otherwise `NETWORK_UNAVAILABLE` naming `quickchr networks create shared`. On Linux: pre-created TAP owned by the user, else root-created TAP+bridge.
- **`bridged:<iface>`** on macOS: socket_vmnet bridged → vmnet-bridged only as root; otherwise `NETWORK_UNAVAILABLE` naming `quickchr networks create bridged:<iface>`. On Linux: TAP attached to a bridge containing the named iface.

**socket_vmnet networks (macOS).** When a socket_vmnet daemon serves `shared` or
`bridged:<iface>`, QEMU attaches to its socket directly with `-netdev stream`:

- **QEMU 7.2 or newer is required.** Older QEMU is refused with `NETWORK_UNAVAILABLE`.
- **One machine can have several socket_vmnet networks**, for example
  `--add-network shared --add-network bridged:en0`.
- **Daemon restarts:** on **QEMU 9.2+** each such NIC re-attaches by itself, with no
  VM restart. On 7.2–9.1, or when quickchr cannot read the QEMU version, the NIC stays
  down after a daemon restart until the machine restarts.
- **A daemon is found by its socket**: first a quickchr-managed
  `/var/run/quickchr-net-<shared|bridged-<iface>>.sock`, then `socket_vmnet` (shared) or
  `socket_vmnet.bridged.<iface>` in `/usr/local/var/run`, `/opt/homebrew/var/run` or
  `/var/run`. Neither `socket_vmnet_client` nor Homebrew is needed.
- **The socket is checked before boot.** `start` connects to each socket first and
  fails with `NETWORK_UNAVAILABLE` when the socket is missing, stale (its daemon is
  gone) or not permitted. QEMU itself would boot with the link down instead.
  `quickchr networks` and `doctor` make the same connection and report each socket
  as accepting, stale, missing or not permitted.
- **Machines started by quickchr 0.5.6 or earlier** still run under
  `socket_vmnet_client` and do not re-attach. Restart them (`stop`/`start`) to pick up
  the new attachment.

> The table lists the strings the **CLI** takes. The library's equivalents are the
> `NetworkSpecifier` type names, which are spelled with a dash rather than a colon:
> `socket:listen:5000` on the command line is `{ type: "socket-listen", port: 5000 }`
> in TypeScript.

### NIC speed and duplex (`,speed=…,duplex=…`)

A NIC can report a link speed and duplex to RouterOS. Put them after the
specifier, each after a comma:

```sh
quickchr start lab --add-network user \
  --add-network socket::bond-a,speed=10000,duplex=full \
  --add-network socket::bond-b,speed=10000,duplex=full
```

**An 802.3ad (LACP) bond member needs both.** With neither set, the NIC reports
no rate and `full-duplex: no`, RouterOS gives the bond member LACP key 0, and
the bond never forms.

- `speed=<Mbps>` is a whole number from 1 to 2147483647 (QEMU's own limit), so
  `10000` is 10 Gbit/s. `duplex=` is `full` or `half`.
- **Each option is independent**, and the options work after any specifier
  (`user,speed=1000`, `socket:mcast:230.0.0.1:4001,duplex=full`). The first comma
  ends the specifier. Unknown or repeated options, an empty segment and a
  malformed value are refused before anything is created.
- **Omitted means what it always did.** QEMU's default is no rate and duplex
  unknown, and quickchr changes neither default.
- **These are values the NIC reports, not shaping.** Traffic does not slow down
  to the speed, and the speed doesn't change the CHR license's rate limit. They
  do feed what RouterOS derives from the rate, such as STP path cost.
- **They're fixed at creation**, saved in `machine.json` and used on every
  boot. `list` and `status` show them in the same `,speed=…,duplex=…` form.
- **A `--qemu-arg=-global --qemu-arg=virtio-net-pci.speed=…` still works**, but
  it only fills NICs that don't set the option themselves: a per-NIC value
  always wins (checked on QEMU 11.1.2).

In the library, the object forms take `speed` and `duplex` directly:
`{ type: "socket", name: "bond-a", speed: 10000, duplex: "full" }`. The string
shorthands have object equivalents for this, `{ type: "user", speed: 1000 }`
and likewise `shared` and `vmnet-shared`. The plain string `"user"` stays valid.
The type is `NetworkInput` (`StartOptions.networks`). `examples/mlag/` uses
both forms.

### DHCP clients and the default route (`,dhcp=…`, `,route-distance=…`)

RouterOS gives a DHCP client to `ether1` only. So that a real network behind
`ether2`+ gets an address and becomes the default route, quickchr adds clients at
the machine's **first boot**, over REST through the `user` NIC:

```sh
quickchr start lab --add-network user --add-network shared
# ether1 (user): RouterOS's own client, moved to route distance 100
# ether2 (shared): a new client at distance 1, so the LAN is the default route
```

- **Which NICs get one:** `shared`, `bridged:<iface>`, `vmnet-shared` and
  `vmnet-bridged:<iface>`. `socket*` and `tap` NICs don't, because they're often
  plain L2 links with no DHCP server.
- **Distances follow NIC order:** the NICs with a client get 1, 2, 3, … in
  `--add-network` order. The `user` NIC moves to **100** (above the 16-NIC
  maximum, so it never ties with a real NIC) when at least one other NIC gets a
  client. A machine with only `user` is untouched.
- **REST and SSH keep working** through the `user` NIC's port forwards. Their
  replies use the connected `10.0.2.0/24` route, not the default route.
- **The client is added after license and package work,** which reaches the
  internet through user mode. A LAN gateway with no upstream takes the default
  route, and RouterOS doesn't fall back to user mode.
- **`start` doesn't wait for the lease.** It polls for about 10 s and prints the
  address, or a warning if the client is still searching. The client stays
  configured and binds when a server answers. Until then the `user` NIC's route
  at 100 carries traffic.
- **`/app` ports forwarded through `user` are unverified here.** RouterOS builds
  `/app` redirects against its `assumed-router-ip`, and how it picks that address
  once a LAN is the default route isn't known yet
  ([#436](https://github.com/tikoci/quickchr/issues/436)). If a forwarded `/app`
  port stops answering, `,dhcp=off` on each real NIC boots the machine with 0.9's
  routing.

Options per NIC, after a comma like `speed=`:

| Option | Meaning |
|---|---|
| `dhcp=on\|off` | Override the automatic choice. `dhcp=on` gives a `socket` or `tap` NIC a client. `dhcp=off` is refused on `user`. |
| `route-distance=<1-255>` | The client's `default-route-distance`, in place of its position. Implies `dhcp=on`. |
| `default-route=yes\|no` | `no` gets an address without a default route (RouterOS `add-default-route=no`). Implies `dhcp=on`. `route-distance=` is refused with it, since there's no route to apply it to. |

`user` takes `route-distance=` and `default-route=` too. For example,
`--add-network user,route-distance=1 --add-network shared,route-distance=2` keeps
user mode as the default route. A NIC with `default-route=no` still takes its
position, so adding one never renumbers the others.

- **First boot only.** The clients are guest configuration, so they're added in
  the provisioning window, never on a machine that has booted (`set
  --add-network` before the first boot plans one, as `add` would; see "Changing a
  machine's NICs"). The plan is computed when the machine is created and saved in
  `machine.json` (`dhcpClient` on each of `networks`). `list` and `status` show it in the `,route-distance=…` form.
  `clean` re-applies it on the next start. A later `start` that names different
  options is refused.
- **`--no-wait` and `--frozen` are refused** when a NIC has a planned client, as
  for any provisioning. To boot a new machine without waiting, set `dhcp=off` on
  each NIC that gets a client: add `,dhcp=off` to a NIC with no `dhcp=` option, or
  change `dhcp=on` to `dhcp=off` (a key given twice is refused). Drop any
  `route-distance=`/`default-route=` options too (on `user` those are the whole
  plan, and `user` can't take `dhcp=off`). The refusal applies only to the first
  boot, which is a machine that was `add`ed but never started, or one reset by
  `clean`. Either keeps the plan it was created with, so remove it and add it
  again with those options; its disk is the factory image, so nothing on it is
  lost. Otherwise, start it once without `--no-wait`. Any later start can use
  `--no-wait`.
- **`user` must come first** (`ether1`). A `user` NIC listed later is refused
  when the start waits for the boot, when any NIC has a planned client, or when it
  has `dhcp=on` itself (only `ether1` has RouterOS's own client). That start used to
  time out. `--dry-run` refuses the same things the start would.
- **Without a `user` NIC** quickchr can't reach the guest, so it adds no clients.
  An option that asks for one is refused.
- **RouterOS 6, and 7.x before 7.20.8,** take no provisioning. An automatic client
  is skipped with a warning, and an explicit option is refused.

In the library, the object forms take `dhcp`, `routeDistance` and `defaultRoute`:
`{ type: "bridged", iface: "en0", routeDistance: 2 }`,
`{ type: "socket", name: "lab", dhcp: true }`.

### Static addresses (`,address=…`)

`address=<ip>/<prefix>` gives a NIC a static IPv4 address at the machine's
**first boot**, so a lab link comes up addressed without a manual
`/ip/address/add`:

```sh
quickchr start r1 --add-network user --add-network socket::lab,address=10.58.0.1/24
quickchr start r2 --add-network user --add-network socket::lab,address=10.58.0.2/24
# r1 and r2 can ping each other over ether2 as soon as start returns
```

- **An address only.** quickchr adds an `/ip/address` entry and no default route
  or gateway: routing on `socket::` links, `tap` and lab segments is yours to
  configure. For a default route from a real network, use the DHCP client above.
- **One per NIC, IPv4 only.** The value is an IPv4 address with its prefix
  length, prefix 1 to 32. The subnet's network and broadcast addresses are
  refused (except on `/31` and `/32`, which have neither), as are `0.x`, `127.x`
  and `224.0.0.0` and up.
- **It replaces DHCP on that NIC.** A `shared` or `bridged` NIC with `address=`
  gets no automatic client, and the other NICs keep their numbering.
  `address=` with `dhcp=on`, `route-distance=` or `default-route=` is refused.
- **Not on `user`.** QEMU user mode gives `ether1` `10.0.2.15` already. On
  another NIC, a host inside `10.0.2.0/24`, or a prefix of `/24` or longer inside
  it, is refused too, since the port forwards would stop answering. A broader
  prefix around it (`10.58.0.1/8`) is fine: ether1's `/24` route still wins.
- **One subnet per NIC.** Two NICs of one machine with overlapping subnets are
  refused. RouterOS would accept them and then route oddly.
- **The same rules as the DHCP plan otherwise:** it's applied over REST through
  the `user` NIC, so a machine with no `user` NIC, or with `user` not listed
  first, is refused. `--no-wait` and `--frozen` are refused on the first boot (drop
  `address=` to boot without waiting; on a `shared` or `bridged` NIC put `dhcp=off`
  in its place, or that NIC gets a DHCP client instead). RouterOS 6, and 7.x before 7.20.8, refuse
  it. `--dry-run` refuses the same things the start would.
- **First boot only.** The address is saved in `machine.json` (`staticAddress` on
  each of `networks`), shown by `list` and `status` as `,address=…`, and re-added
  by `clean`. It's never added to a machine that has booted. A later `start` that
  names a different address is refused, not dropped.

In the library, the object forms take `address`:
`{ type: "socket", name: "lab", address: "10.58.0.1/24" }`.

### Changing a machine's NICs (`set --add-network`, `--remove-network`)

A stopped machine can gain or lose a NIC without being recreated:

```sh
quickchr stop lab
quickchr set lab --add-network socket::core         # becomes ether3
quickchr start lab
# later
quickchr stop lab && quickchr set lab --remove-network ether3 && quickchr start lab
```

- **Stopped only.** A NIC is a QEMU device, so a running machine is refused
  (`MACHINE_RUNNING`). The change takes effect on the next start. A `start` that
  was already waiting when the NICs changed is refused, and the next one plans from
  the new list.
- **Nothing else moves.** Existing NICs keep their MAC, PCI slot, options and
  first-boot setup, and the disks keep their names in RouterOS. A new NIC goes
  last, takes the next PCI slot and gets its own MAC. Removing the NIC you just
  added puts the NIC list back as it was.
- **Only the NIC flags.** `--add-network` and `--remove-network` can't be combined
  with any other flag (`--dry-run` included): the call only changes the NIC list.
- **Same specifiers and options as `add`.** `--add-network` takes everything
  `add --add-network` does, `speed=`, `capture=` and the rest included, with the
  same checks (16 NICs at most, two NICs on one pair link, capture directories).
- **What can be removed.** Name the NIC by port (`ether3`, or just `3`) or by a
  transport that matches exactly one NIC (`socket::core`). Only the last NICs can
  go: a NIC's PCI slot and `etherN` are its position, so removing one from the
  middle would move the ones after it (and on a booted machine RouterOS keeps its
  names by MAC, so the two numberings would disagree). Remove from the end, or
  recreate the machine. The `user` NIC is never removed: it's how quickchr reaches
  the machine. A new `user` NIC is accepted only as the first, on a machine with
  none. A removed `socket::` NIC gives up its end of the link. A NIC re-added on
  the same position usually gets the same MAC back (it is derived from the machine
  name and position), and on a booted machine RouterOS then treats it as the old
  interface, with its config.
- **Machines from before fixed PCI slots** (created before quickchr 0.8.0, #257)
  are refused: there QEMU places the devices, and a NIC change renames the disks.
  Recreate them.

**DHCP clients and addresses for the new NIC** follow the provisioning window:

- **Before the first boot** (a machine from `add` that never started, or one reset
  by `clean`), the new NIC is planned exactly as `add` would: an automatic DHCP
  client on `shared`, `bridged` and `vmnet-*` at the distance its position gives
  it, `ether1` moved to 100 when the first such NIC arrives (and back when the last
  one goes), and the `dhcp=`, `route-distance=`, `default-route=` and `address=`
  options. The other NICs keep their plans, and so does a `user` NIC created with an
  explicit `route-distance=`, except that a stored `route-distance=100` can't be told
  from the automatic one and goes back with the last DHCP NIC. `set` prints the plan, and the first
  start applies it. The refusals from `add` apply (no `user` NIC, `user` not
  first, RouterOS below 7.20.8).
- **On a booted machine** quickchr sets up nothing in the guest. Those options are
  refused rather than dropped, and the refusal names the RouterOS commands to use
  instead. For a NIC that would have had an automatic client, `set` prints the
  commands to run after the next start:

  ```text
  /ip/dhcp-client/set [find interface=ether1 default-route-distance=1] default-route-distance=100
  /ip/dhcp-client/add interface=ether2 default-route-distance=1
  ```

  The first line moves `ether1`'s client only while it is still at RouterOS's
  default distance, and is left out when `ether1` was created with its own
  `route-distance=` (a tie with it is warned about). Without it, user mode and the
  LAN share the default route (ECMP).

In the library: `instance.changeNetworks({ remove: ["ether3"], add: [{ type: "socket", name: "core" }] })`,
or `addNetwork()` / `removeNetwork()`. The result lists the NICs afterwards, what
was added and removed, whether the plans apply at the next start (`firstBoot`), and
the RouterOS commands for a booted machine (`guestCommands`).

### Packet capture (`,capture=…`, `set --capture`)

A NIC can write a pcap of every frame that crosses it, in both directions, using
QEMU's own `filter-dump`. It needs no root, bridge, host tool or guest
configuration, and it keeps working while the guest is broken or its peer is
powered off. Turn it on with a NIC option when the machine is created:

```sh
quickchr start sw1 --add-network user \
  --add-network socket::cable1,speed=10000,duplex=full,capture=off,capture-dir=./caps
quickchr set sw1 --capture ether2=on       # around the fault
quickchr set sw1 --capture ether2=off
quickchr list sw1 --json | jq .captures    # { "ether2": "/…/caps/sw1-ether2-20261201T160641Z.pcap" }
```

- **`capture=on|off`** creates the NIC's filter at every boot, recording (`on`) or
  paused (`off`). **`capture-dir=<path>`** writes the files there instead of the
  machine directory, and on its own means `capture=on`. The path can't contain a
  comma (it ends the option); the library option can.
- **One file per NIC per QEMU start**, so a restart or a device-mode power cycle
  starts a new file and keeps the old one. In the machine directory the file is
  `captures/<port>-<UTC stamp>.pcap`, and `remove` deletes it with the machine.
  In a `capture-dir` it is `<machine>-<port>-<UTC stamp>.pcap`, so both ends of a
  link can share one directory, and quickchr never deletes or overwrites anything
  there: a name that exists gets a `-2`, `-3`, … suffix. A `capture-dir` inside
  quickchr's data directory is refused, since `remove` deletes machine directories
  whole. Files are created readable by you only (mode 0600 on Linux and macOS): a
  management NIC's capture includes the REST login.
- **`set <m> --capture etherN=on|off`** switches the filter on a running machine
  (repeatable, like `--link`; library `chr.capture("ether2", "on")` or
  `chr.capture({ ether2: "on", ether3: "off" })`). Nothing is recorded: the next
  start applies `capture=` again. A NIC created without `capture` has no filter to
  switch, and the call is refused; quickchr never adds one at run time, because a
  filter added later has a different time base.
- **The current file per NIC** is in `list <m> --json` (`captures`, and
  `captureFile` on each of `networks`), in `get <m>`, and on the instance as
  `chr.captureFiles()`. It stays recorded after the machine stops.
- **Fixed at creation**, like speed and duplex: a later `start` that names a
  different `capture` for a NIC is refused.

What a capture shows, and doesn't:

- **A NIC with a fault (`--fault`) captures from the guest's side of it**: what
  the guest sent, dropped or not, and only what actually reached it. Capture the
  far end to see what crossed.
- **A NIC whose link is down captures nothing**, in either direction: QEMU drops
  the frame before the filter. A silent member (`set --link etherN=down`) shows
  in its far end's capture, where its peer's frames keep going out.
- **On `mcast` a guest also captures its own frames** coming back from the group.
- **A `user` NIC's capture includes quickchr's own REST traffic** when it is the
  management NIC.
- **Windows**: only `listen-connect` and `user` NICs, since `dgram` doesn't exist
  there and `mcast` is refused.
- **Timestamps** are host UTC to within about a second (quickchr runs QEMU with
  `TZ=UTC`), and each machine's files are off by a different fraction, so align
  two ends on a frame both captured. They come from the VM's virtual clock, which
  stops whenever the VM is paused: a `--frozen` start, a monitor `stop`, and the
  pause during `snapshot save` each put every later record behind host time by
  that long, and `snapshot load` rewinds it to the snapshot's time, so the file's
  times step backwards there.
- **Cost is per frame**: a full-frame capture of a bulk download cost about 10 % of
  throughput on Linux and Windows CI runners and about 37 % on macOS ones, more on a
  slow filesystem. Capture `off` costs nothing per frame.

Parsing and aligning captures is not quickchr's job: `tikoci/tzsp-sniff`, Wireshark
and `tcpdump -r` read the files.

### Receive slots (`--receive`)

A **receive slot** names a port for traffic the *guest sends* to the host (TZSP
sniffer streaming, mangle `sniff-tzsp`, remote syslog, NetFlow/IPFIX). The guest
sends to the user-mode gateway `10.0.2.2:<port>`; SLIRP delivers it to host loopback
`<port>` (the port is not translated). SLIRP rewrites the source to
`127.0.0.1:<ephemeral>`, so the port is the only way to tell machines apart — each
slot's port is unique across quickchr machines. The `user` NIC has to be ether1 (listed
first): RouterOS adds a DHCP client only there.

```sh
quickchr add lab --receive tzsp                  # 37008/udp
quickchr add lab2 --receive tzsp:37009           # second machine
quickchr set lab --receive myapp:9400/udp        # running or stopped, no restart
quickchr set lab --no-receive myapp
quickchr list lab --json | jq .receivePorts      # any status: [{ name, port, proto }]
quickchr start lab && quickchr inspect lab | jq .receive   # running only: { "tzsp": { hostPort, guestHost, guestPort, … } }
```

- Spec `name[:port][/proto]`. Registry defaults (`WELL_KNOWN_RECEIVE_PORTS`): `tzsp`
  37008, `netflow`/`traffic-flow` 2055, `ipfix` 4739, `syslog` 5514 (an unprivileged
  stand-in for 514). Other names need a port. Proto defaults to `udp`.
- quickchr **reserves** the port and never binds it — no `hostfwd`. Bind the listener
  on `127.0.0.1:<port>`, **unconnected**.
- A port another machine forwards or receives on, one this machine forwards, or one
  inside any machine's 10-port blocks (including +6..+8, reserved for QEMU's
  monitor/serial/QGA) is `PORT_CONFLICT`, and the message names the next free port.
  The same name with a different port is `INVALID_RECEIVE_SPEC` unless the same call
  removes it: `set lab --no-receive syslog --receive syslog:5515` moves it as one
  change (library: `changeReceivePorts({ remove, add })`), and a refused move keeps
  the old slot.
- `start` on an existing machine (including `--fg` attaching to a running one) records
  `--receive` slots it does not have yet instead of ignoring them. A library
  `dryRun` previews them without saving.
- Needs a `user` NIC; refused otherwise.
- A foreground session (`start --fg`) holds the machine lock until QEMU exits, so
  `set --receive` from another shell is refused with `MACHINE_LOCKED` while it runs.
  Add slots before a foreground boot (`start <name> --fg --receive …` records them),
  or run in the background.
- `--forward tzsp` is refused with a pointer to `--receive`: a forward is host→guest.

### Link state (`set --link`, `link()`)

Drop or restore carrier on a running machine's own NIC, for cable-pull and
silent-member faults. It is QEMU's `set_link`, addressed by port name:

```sh
quickchr set lab --link ether2=down                   # one port
quickchr set lab --link ether2=down --link ether3=up  # several; the last value per port wins
```

```ts
await chr.link("ether2", "down");
await chr.link({ ether2: "up", ether3: "down" });
```

- **`etherN` is the NIC's default RouterOS name**: ether1 is the first
  `--add-network`. It still means that NIC after the guest renames it. Bridge,
  bond and guest-chosen names are not looked up, and `--qemu-arg` passthrough NICs
  are not addressable. A port past the last quickchr NIC is refused.
- **Only this machine's end changes.** A socket link has no shared wire, so the far
  end keeps carrier. One end down is a *silent member*: the peer still has link and
  only its protocol timeouts notice. A *cable pull* is a `--link …=down` on both
  machines. `stop()` is a power cut and does not change the far end either.
- **Runtime only.** Nothing is saved. A new QEMU launch (`start`, or a
  device-mode power cycle) brings every NIC up. A guest reboot inside the same
  QEMU, such as a package install's activation reboot, is not a new launch.
  Repeating a state is a no-op.
- **RouterOS config is not touched.** The port stays enabled (`disabled=no`); it
  loses carrier (`running=no`), as with an unplugged cable.
- **Validated first, then applied in order.** Every port and state is checked before
  any changes. QEMU applies each port on its own, so if one fails the error names
  the ports already changed and those not attempted; nothing is rolled back.
- **Running only** (`MACHINE_STOPPED` otherwise). `set --link` can't be combined with
  the other `set` flags, so a runtime fault isn't mixed with a reboot or a
  stopped-only change in one call. A foreground
  session (`start --fg`) holds the machine lock, as for `--receive`.

`examples/mlag/` uses both forms for its cable pulls and silent members.

### Faults that keep carrier (`set --fault`, `fault()`)

Drop every frame one way, or both ways, on a running machine's own NIC while
carrier stays up on both ends: a half-failed optic or SFP. `--link` can't make
that fault, because it drops carrier. It is QEMU's `filter-redirector` into a
`null` chardev, added and removed over the monitor, with no root, helper
process or reboot:

```sh
quickchr set lab-a --fault ether3=egress                  # frames lab-a sends on ether3 vanish
quickchr list lab-a                                       # Fault: ether3 dropping egress (carrier untouched)
quickchr set lab-a --fault ether3=both --fault ether2=ingress
quickchr set lab-a --fault ether3=none --fault ether2=none  # clear
```

```ts
await chr.fault("ether3", { drop: "egress" });
await chr.fault({ ether3: { drop: "both" }, ether2: null }); // null clears
await chr.faults();                                       // { ether3: { drop: "both" } }
```

- **Directions are named from the guest.** `egress` is what this machine sends
  on the port, `ingress` what is delivered to it, `both` is both. Ports are
  `etherN`, as for `--link`.
- **Nothing tells either end.** Both keep `running=yes`, RouterOS logs nothing,
  and only protocol timeouts notice. With an egress drop on one member of an
  802.3ad bond (`lacp-rate=1sec`), the far end took the member out of its bond
  within 3–8 s (local KVM and CI runners), and the near end followed a few seconds
  later once the far end's LACPDUs reported it out of sync. Clearing the drop
  brought both back within about 2 s.
- **All or nothing.** Every frame in that direction is dropped. QEMU can't drop
  a percentage, delay or rate-limit frames on its own (`test/lab/link-impairment/REPORT.md`).
- **After an `ingress` or `both` drop is cleared**, the first few frames can
  still be lost while the peer re-resolves ARP: its requests went unanswered
  during the drop.
- **Changes are in place.** Setting a port to what it has is a no-op, and a
  change of direction switches the same filter, so frames don't get through in
  between. `list <m>` (and `faults` in `list <m> --json`) reads them back from QEMU.
- **Runtime only.** Nothing is saved. A new QEMU launch (`start`, or a
  device-mode power cycle) starts with no fault; a guest reboot inside the same
  QEMU keeps it. `--fault` can't be combined with the other `set` flags.
- **A capture on the same NIC shows the guest's side** (§ "Packet capture"):
  what the guest sent, dropped or not, and only what reached it.
- **`fault<N>` and `fault<N>-sink` are quickchr's names** for the filter and the
  sink chardev on the N+1th NIC (`ether2` is `fault1`). Don't give `--qemu-arg`
  objects or chardevs those ids: a filter, or a non-null or in-use chardev, holding
  one is refused, but an unused `null` chardev named `fault<N>-sink` is taken for a
  sink left behind and removed.
- **Don't switch a fault filter off through `monitor()`** (`qom-set … status off`).
  quickchr then neither reports nor changes it, and on Windows QEMU's monitor stopped
  answering after it while the link carried traffic. Clear a fault with `--fault …=none`.
- **A foreground session (`start --fg`) holds the machine lock**, as for `--link`,
  so `--fault` from another shell is refused with `MACHINE_LOCKED` while it runs.
- **Validated first, then applied in order**, under the machine lock, like
  `--link`. A failure stops the batch and names the ports already changed. If
  QEMU refuses part of one port's setup, quickchr tries to undo the rest. If QEMU
  refuses that too, the error names what was left, and the next `--fault` on that
  port tries to remove it again.

### Named L2 sockets

`quickchr networks sockets create lab-sw1` registers a link in
`<dataDir>/networks/lab-sw1.json`, and two machines using
`--add-network socket::lab-sw1` join it. A link carries a **transport**, fixed when
the name is created and printed by `start`, `networks sockets` and `create` itself —
you never have to open a file under the data dir to find out what your link is.

| `--mode` | Transport | Machines | Start order | Notes |
|---|---|---|---|---|
| `dgram` (default on macOS/Linux) | a pair of unix datagram sockets | 2 | either first | no host port, no UDP syscalls; needs QEMU 7.2+ |
| `listen-connect` (default on Windows) | TCP pair on loopback | 2 | either first (QEMU 8.0+); the listening end first (QEMU 7.2) | the first machine to *start* takes the listening end and holds it until it stops; on QEMU 8.0+ the connecting end retries, so either end may restart |
| `mcast` | UDP multicast on `230.0.0.1`, joined and sent on loopback | any number | any | the only N-way segment — **Linux only, and the only one that fails silently** |

`mcast` works on Linux only. On Windows, QEMU binds its multicast socket to the group
address and Winsock refuses that bind outright, so QEMU could not start. quickchr refuses
it first. Creating an mcast link, or adding or starting a *new* machine with an mcast NIC
(raw, or a named link that already exists as mcast, say one made on Linux in a shared
data dir), is `INVALID_NETWORK`, before anything is written. Starting a machine already
saved with an mcast NIC is `NETWORK_UNAVAILABLE`, before QEMU runs. Everywhere else it is worth the note it prints at create time. Two separate
hazards, both with the same signature — interfaces up, addresses assigned, 100% packet
loss, nothing logged:

- **It does not work on macOS at all**, not even between two machines, and `create`
  warns there. QEMU binds its multicast socket to the group address, and macOS refuses
  every send from such a socket (`EADDRNOTAVAIL`) (#167).
- **It is refused where unconnected UDP sends are blocked** — seccomp-filtered sandboxes
  and some CI containers, including on Linux. The group still joins cleanly; only the
  send is denied.

quickchr joins and sends the group on loopback: it passes `localaddr=127.0.0.1`, so it
never joins or sends on your LAN NIC (#409). Machines on this host that share a group
and port share the segment, and a host-side listener should join the group on
`127.0.0.1` explicitly. On Linux,
the segment also receives the group from the LAN while anything else on this host is
joined to it there, for example a QEMU an older quickchr started. After upgrading, stop
every member of an mcast link and start them again together.

Use it when you genuinely need more than two machines on one segment, give it a group of
its own, and check the link before you trust it. For two machines, `dgram` is both
confined to the filesystem and able to refuse a bad configuration up front.

The two-machine modes hold their ends in numbered slots. A running machine holds its
slot; a stopped one gives it up, and a start takes the first free slot. So a machine that
stops and starts again while its peer is running gets its own end back, which is what makes
a restart safe. If both machines stop, the ends are handed out again in the order they next
start: for `listen-connect`, the first to start listens.

With QEMU 8.0 or newer quickchr builds a `listen-connect` link as a `-netdev stream` pair
whose connecting end retries (every 200 ms on QEMU 9.2+, every second on 8.0–9.1), so
either end may start first, and either may stop and start again while the other keeps
running. A machine keeps the netdev it was started with: a connecting end that an older
quickchr started doesn't retry until it is stopped and started with this one. With QEMU 7.2,
or a QEMU whose version quickchr can't read, it builds the older
`socket` pair, where `connect=` fails silently and never retries: the listening end has to
be running before the connecting one starts, and if the listening machine restarts under a
running peer, the link stays down until the peer restarts too. On QEMU 8.0+ a listening
port that something else holds is refused at start (`NETWORK_UNAVAILABLE`); the older pair
fails the same way when QEMU starts. quickchr checks the port before starting QEMU, and for a
background start also waits for QEMU to report the listener bound. A foreground start gets the
first check only, and QEMU 8.x can't report "bound" apart from "still binding", so there the
second check catches only a bind that has already failed. `dgram` has no ordering constraint — either end may
start first, every time. A third machine is refused, with a pointer
to `--mode mcast`:

```console
$ quickchr start --name chr3 --add-network socket::lab-sw1
Error [NETWORK_UNAVAILABLE]: Named socket "lab-sw1" is a dgram link and carries 2
machines; chr1 and chr2 already hold both ends. Stop one of them, or on a Linux host
create an N-way segment with 'quickchr networks sockets create <name> --mode mcast'.
```

quickchr unregisters socket members on `stop`/`remove`/`clean`, which frees the end
for another machine. `networks sockets remove` refuses a link that still has members (or a machine holding one of its ends) —
removing it unlinks the endpoint sockets, which would kill a running link without
saying so.

A member whose machine directory no longer exists (left by a start that was killed, on
a release before the #351 fix, or by a directory deleted by hand) can't be stopped, so
it doesn't count. `networks sockets remove` drops such members first, one stderr line each, then
applies the rule above to the members left:

```console
$ quickchr networks sockets remove lab-sw1
dropped stale member chr9 (machine no longer exists)
Removed named socket: lab-sw1
```

A start into a link whose two ends are taken does the same before it refuses, and
prints the same line; if both ends are still held, the error names only the live
holders. A member whose directory exists without a readable `machine.json` is never
dropped, since it may be a start in progress: `quickchr remove <name>` clears it.
`quickchr doctor` lists both kinds, with the commands that clear them. Nothing else
prunes dead members (`stop`, `remove` and `clean` still release their own machine's
membership as usual): `list` and the library lookups only read.

A registry file that exists but can't be used (not JSON, say, a record with no port, or
a directory at `networks/<link>.json`) is never treated as a missing link.
`networks sockets` shows it as `unreadable` with its fix. A start on that link, a
`create` of the same name, and `networks sockets remove` all fail with `STATE_ERROR` and
leave the file alone, and `quickchr doctor` reports it as an error. quickchr can't tell
which machines are on such a link, so it won't delete it: fix the file, or stop the
machines that use the link and delete the file yourself.

Joining a link takes a registry lock, so `quickchr start a & quickchr start b &` is
safe: without it both machines claim the same endpoint and are handed the same socket
path.

**Who owns a link.** A link made with `networks sockets create` (or the library call
below) is **explicit**: it stays when every machine on it stops or is removed, until you
remove it. A `socket::<name>` that does not exist yet when a machine starts is
**auto-created** in the platform's default mode, and goes with its last machine. The
`autoCreated` field of a listed link says which kind it is.

**From the library.** The same lifecycle is on the package root —
`createNamedSocket(name, opts?)`, `getNamedSocket(name)`, `listNamedSockets()`,
`removeNamedSocket(name)`, with the `NamedSocketOptions`, `SocketEntry` and `SocketMode`
types. `NamedSocketOptions` is `{ mode?, port?, mcastGroup? }`, the CLI's `--mode`,
`--port` and `--group`; an omitted mode is the platform default, and the resolved mode is
what is stored. A created link is explicit, so remove it yourself, after the machines:

```ts
import { QuickCHR, createNamedSocket, removeNamedSocket } from "@tikoci/quickchr";

createNamedSocket("lab-switch");   // the platform default; or { mode: "listen-connect" }, …
const mine: string[] = [];          // only machines this code created
try {
  // add() refuses a name that exists (MACHINE_EXISTS), so cleanup below never removes a
  // machine that was someone else's.
  for (const name of ["r1", "r2"]) {
    await QuickCHR.add({ name, networks: ["user", { type: "socket", name: "lab-switch" }] });
    mine.push(name);
  }
  // One at a time: on QEMU 7.2, Windows' default (listen-connect) needs the listener first.
  for (const name of mine) await QuickCHR.start({ name });
  // … use the link …
} finally {
  // Each machine on its own, so one failure does not strand the others — then the link,
  // which is yours to remove and refuses while a machine is still on it.
  for (const name of mine) {
    await QuickCHR.get(name)?.remove().catch((e) => console.error(`remove ${name}:`, e));
  }
  removeNamedSocket("lab-switch");
}
```

`createNamedSocket` throws `STATE_ERROR` for a name that exists (it never adopts or
reconfigures a link) and `INVALID_NETWORK` for an option that is unknown, out of range or
does not apply to the mode — checked at runtime, before anything is written, so a
JavaScript caller gets the same refusals as the CLI. `removeNamedSocket` returns `false`
for a name that does not exist; it drops members whose machine no longer exists, then
throws `STATE_ERROR` while any member is still listed.
The returned entries describe the registry; they are copies, and changing one changes
nothing.

For platform internals (vmnet quirks, TAP creation, bridged-mode
restrictions, half-open SLiRP under TCG), see `docs/networking.md`.

---

## 8. Storage layout

### macOS / Linux

```text
~/.local/share/quickchr/
├── .allocate.lock/              held while a new machine picks its ports/MACs
├── cache/                       Downloaded RouterOS images
│   ├── chr-7.22.1.img.zip
│   ├── chr-7.22.1.img
│   └── chr-7.22.1-arm64.img
├── machines/
│   └── <name>/
│       ├── machine.json         Persisted MachineState
│       ├── boot.qcow2 | disk.img  boot disk: qcow2 (CLI default) or raw — one, not both
│       ├── disk<N>.qcow2        extra disks
│       ├── efi-vars.fd          arm64 only (UEFI vars)
│       ├── monitor.sock         QEMU monitor
│       ├── serial.sock          serial console
│       ├── qga.sock             QGA (x86 only)
│       ├── qemu.pid
│       ├── qemu.log
│       ├── .lock/               lifecycle lock + in-flight port/MAC reservation
│       └── ssh/id_ed25519[.pub] SSH key (if managed user provisioned)
└── networks/                     Named L2 socket reservations
    └── <name>.json
```

The data root is `~/.local/share/quickchr/`; `XDG_DATA_HOME` does not
change it. Override the whole tree with `QUICKCHR_DATA_DIR=/some/path`, which
must be absolute (a relative value is refused with `STATE_ERROR`). `~` is `HOME`,
then `USERPROFILE`, then the OS account's home directory, so the data and config
trees agree even when `HOME` is unset (launchd, cron, a minimal-env child).

**Global settings** live separately, under the XDG **config** tier, not this
data tree: `~/.config/quickchr/quickchr.env` (dotenv-style). See §3's
`settings` command (under Meta) for the command surface and §11 for the env
var list.

### Windows

```text
%LOCALAPPDATA%\quickchr\
├── cache\
├── machines\<name>\
│   ├── machine.json
│   ├── boot.qcow2 | disk.img
│   ├── (monitor, serial, QGA: TCP 127.0.0.1:portBase+6..+8, no on-disk file)
│   └── …
└── …
```

Falls back to `%USERPROFILE%\AppData\Local\quickchr\` if `LOCALAPPDATA`
is unset.

### Credentials (separate from data dir)

- **Per-instance CHR credentials**: file in the user config dir
  (`~/.config/quickchr/com.quickchr.instance.json`, 0600).
  Entries are keyed by the absolute data directory and machine name, so the same name
  in two data trees has independent credentials. Legacy name-only entries remain readable
  for booted guests in the default tree. Re-supply any legacy pending user with
  `start --add-user`; for a booted guest under `QUICKCHR_DATA_DIR`, use
  `saveInstanceCredentials()` with its existing login. Pending provisioning and custom
  data trees never borrow a legacy entry of unknown origin.
- **MikroTik.com web account** (for license operations), highest priority first:
  1. explicit flags (`--license-account`/`--license-password` on `start`,
     `--account`/`--password` on `set --license`, or their `-file` forms) or
     `LicenseOptions` `account`/`password`;
  2. both `MIKROTIK_WEB_ACCOUNT` and `MIKROTIK_WEB_PASSWORD` (or their `_FILE` forms);
  3. the saved credential file `~/.config/quickchr/com.quickchr.mikrotik-web.json`
     (0600). The interactive `set --license` prompt and the wizard write it when you
     choose to save. The file holds the password in plain text, protected only by its
     permissions, as the per-instance file does.

  quickchr never reads the OS keychain (macOS Keychain, libsecret, Windows Credential
  Manager). Before this release it stored the MikroTik.com pair there whenever Bun
  provided a keychain. See [Moving off the OS keychain](#moving-off-the-os-keychain).

Both honor explicit CLI flags / env vars first.

**Unattended use (agents, CI).** No credential lookup can wait on a dialog: every
source is a flag, an env var or a file. Set both `MIKROTIK_WEB_*` env vars (or their
`_FILE` forms), or pass `--license-account`/`--license-password`, so a run doesn't
depend on what is saved in the home directory. One of the two plain env vars alone is
not a pair: the saved file is used as a whole instead. One `_FILE` variable without the
other value is refused (`INVALID_ARGUMENT`) before the saved file is read: a selected
file must be part of a complete pair. `add` never resolves credentials. A
`start` with a license level resolves them once, before the boot, and refuses before
booting when none are found.

#### Moving off the OS keychain

Credentials an earlier quickchr saved to the OS keychain are no longer read, and are not
migrated. Save them again once, on a terminal. Saving happens at the credential prompt
of `set --license`, which renews a license on a **running** machine. A machine that is
stopped and was added with `--license-level` needs credentials to start: start it with
`--license-account`/`--license-password` (not saved), or use any other running machine.
The `quickchr` wizard's license step also offers to save, when it creates a machine.

1. In that shell, unset `MIKROTIK_WEB_ACCOUNT`, `MIKROTIK_WEB_PASSWORD`,
   `MIKROTIK_WEB_ACCOUNT_FILE` and `MIKROTIK_WEB_PASSWORD_FILE`. A complete env pair is
   used silently, with no prompt and nothing saved.
2. If `~/.config/quickchr/com.quickchr.mikrotik-web.json` exists, an earlier version
   wrote it when the keychain was unavailable, and its pair may be older than the one in
   the keychain. If you aren't sure it is current, move it aside. Otherwise
   `set --license` prints `Using stored credentials (config file …)` and uses it without
   prompting.
3. Run `quickchr set <name> --license --level <level>`, type the account and password,
   and accept the offer to save them. The command also renews the license at `<level>`,
   so on a licensed machine use the level it has now: `p1`, `p10` or `p-unlimited`.
   Without `--level`, it requests `p1`. There is no `--level free`: a machine at the
   free level gets the trial level you name (for example `p1`). That changes its
   license, so use a disposable or already-licensed machine if that matters.

After that, delete the old keychain entry
(service `com.quickchr.mikrotik-web`, names `account` and `password`) if you want it
gone; quickchr neither reads nor removes it:

```sh
# macOS
security delete-generic-password -s com.quickchr.mikrotik-web -a account
security delete-generic-password -s com.quickchr.mikrotik-web -a password
# Linux (libsecret; unlock the keyring first, since only unlocked items are cleared)
secret-tool clear service com.quickchr.mikrotik-web
# Windows: open Credential Manager → Windows Credentials and remove the
# entries that name com.quickchr.mikrotik-web (cmdkey /list shows them).
```

### Credential files

For first-boot custom users, pass the username separately from the password file:

```sh
quickchr add lab --add-user ops --add-user-password-file /run/secrets/router-password --disable-admin
quickchr start lab
```

The file is read by `add`, and the pending password goes into the existing per-instance
credential file immediately. The later `start` does not need the source file. Direct
`start lab --add-user ops --add-user-password-file <path>` also works. Inline
`--add-user ops:password` uses the same storage: `machine.json` contains a placeholder and `user.passwordStored: true`,
including before first boot; older inline records are moved to the credential store on
their next state save. A provisioning rollback retains the original pending credential
for retry. If the pending credential is missing, start refuses before launching: supply
`--add-user` again. `remove` deletes it; `clean` drops the custom-user intent as before.
File input does not change the plaintext-at-rest policy of the per-instance store.
The stored-password marker is metadata, so a chosen password equal to the display
placeholder is still supported. Credential-file updates share a config-directory lock
across machine names and data directories and publish by atomic replacement. Orphan
removal matches credential keys by directory identity, including case aliases.

These remain first-boot options. They do not change the existing `admin` password or
rotate a running machine's login. A custom user never receives the managed SSH key:
combined with `--secure-login`, the key goes to the `quickchr` user created next to it,
and `quickchr` becomes the stored login (#280). Dry-run output redacts passwords;
the license account is also redacted in dry runs. Normal credential-bearing
`inspect`/`env` output retains its existing behavior.

For licensing, use a complete pair of values/files:

```sh
export MIKROTIK_WEB_ACCOUNT=operator@example.com
export MIKROTIK_WEB_PASSWORD_FILE=/run/secrets/mikrotik-password
quickchr start lab --license-level p1
# Or, on a running machine:
quickchr set lab --license --account-file /run/secrets/mikrotik-account --password-file /run/secrets/mikrotik-password
```

`MIKROTIK_WEB_ACCOUNT_FILE` is also supported. `start` accepts
`--license-account-file`/`--license-password-file`; `set --license` and the deprecated
`license` command accept `--account-file`/`--password-file`. License files are read per
operation, take precedence over the saved credential file when the pair is complete, and
are not implicitly saved.
`add --license-level` still records only the level and resolves credentials at first start.

An explicit flag overrides its corresponding env source. A partially supplied explicit
pair must be completed by env values/files, never a different account in the store.
A file-selected env pair must also be complete. Existing value-only partial env pairs
retain their whole-pair store fallback. Setting both `X` and `X_FILE`, or both inline and
file flags for a value, is an error. A selected bad file fails instead of falling back;
an explicit flag can replace an unavailable env file for that same value.

Files must be readable UTF-8 regular files without NUL bytes. One trailing LF or CRLF is
removed, as is a leading UTF-8 byte-order mark (some Windows editors add one);
other whitespace and colons are preserved. License values must be nonempty;
a custom-user file may be empty, as an inline empty password may be. Files are never
rewritten or deleted. Errors name the path without printing contents. `exec --password`
has no file form; it normally uses the stored instance login.

---

## 9. Port layout

Each instance reserves a contiguous **block of 10 ports** starting at
`portBase`. On an empty host the first machine gets `8810`; the allocator
scans existing machines and TCP-probes for a free block.

| Offset | Service | Guest port |
|---|---|---|
| +0 | HTTP / REST / Webfig | 80 |
| +1 | HTTPS | 443 |
| +2 | SSH | 22 |
| +3 | API | 8728 |
| +4 | API-SSL | 8729 |
| +5 | WinBox | 8291 |
| +6 | reserved — QEMU monitor (TCP on Windows) | — |
| +7 | reserved — QEMU serial console (TCP on Windows) | — |
| +8 | reserved — QEMU guest agent (TCP on Windows) | — |
| +9 | first auto-placed `--forward` / `extraPorts` | as given |

+6..+8 are reserved on every OS. Windows uses them for QEMU's monitor, serial and
guest-agent connections; Linux and macOS use Unix sockets and leave them unbound.
They are never given to a forward, so a machine's ports don't depend on the host it
was made on.

Receive slots (§7) are not part of the block: their ports are explicit or registry
defaults, outside the block allocator, and never a `hostfwd`. The allocator still
steps past a block that holds another machine's receive port.

Defaults map the first six offsets. `--no-winbox`, `--no-api-ssl`, and
`excludePorts: ["…"]` skip individual mappings. `extraPorts:
[{name,host,guest,proto}]` (CLI `--forward`) adds custom forwards. One with
no host port is placed automatically: the first at +9, the rest in a **second
whole block** the machine also takes, at its +0..+5 and +9 (and a third after
seven more). +6..+8 are left unused in every block.
The extra blocks are recorded as `extraPortBases` in `machine.json` and freed by
`remove`. An explicit host port on +6..+8 of any of the machine's blocks is a `PORT_CONFLICT`.
If an extra mapping reuses a built-in service name such as `winbox`, it
pins/replaces that service's host port rather than creating a second
`ports.winbox` entry.

Blocks come from these IANA-unregistered ranges, in order, whole blocks only:
8810–8872, 8504–8553, 8616–8664, 9451–9499, 9763–9799, 9701–9746, 6717–6766. After
those, the allocator scans 10000–32759 upward. Each new machine takes the first free
block in that order: usually `8820` when `8810` is taken, but a block already used for
another machine's extra forwards, or busy on the host, is skipped. Don't hard-code a port: read it from `quickchr list`,
`quickchr list <name> --json`, `quickchr inspect <name>` or `ChrInstance.ports`.

Machines created before 0.9 keep their saved blocks (9100-range or custom) and their
extras at +6 onward; those blocks still count as taken. Concurrent creations get distinct blocks
(see **Concurrency** under [Static methods on `QuickCHR`](#static-methods-on-quickchr)).
Manual override via `--port-base`, which is never remapped: a base that overlaps
another machine's block is a `PORT_CONFLICT`. `PORT_CONFLICT` also comes when every
range is taken or one allocation has probed 40 distinct blocks (free ones included,
so a machine that also needs an extra block shares that budget); pass `--port-base`
then.

---

## 10. Acceleration & timeouts

`detectAccel()` selects the fastest available accelerator for each
arch:

| Host | Guest | Accel |
|---|---|---|
| macOS x86_64 | x86 (default) | HVF |
| macOS x86_64 | arm64 | TCG |
| macOS arm64 (native bun) | arm64 (default) | TCG |
| macOS arm64 (native bun) | x86 | TCG |
| macOS arm64 (Rosetta bun) | arm64 (default) | TCG |
| macOS arm64 (Rosetta bun) | x86 | TCG |
| Linux x86_64 + `/dev/kvm` writable | x86 | KVM |
| Linux aarch64 + `/dev/kvm` writable | arm64 | KVM |
| any other combo | any | TCG |

`(default)` marks the guest arch quickchr picks when none is given (see below).
`Bun` running under Rosetta on Apple Silicon reports `process.arch ===
"x64"`, so quickchr reads `hw.optional.arm64` (1 on Apple Silicon, even under
Rosetta) to identify the physical arm64 host. Auto-selection uses TCG for both guest architectures there: HVF
cannot virtualize x86 across architectures, and current arm64 CHR images need
AArch32 userspace support that Apple Silicon does not provide. Use `--accel`
(or `QUICKCHR_ACCEL` / the `accel` setting) only to override this deliberately.

The same check sets the **default guest arch**, the physical host's, which
`hostChrArch()` returns. Under Rosetta that is `arm64`, so the default guest is
same-arch TCG rather than x86 under cross-arch TCG (#293). Precedence:

- **CLI:** `--arch` when given. Without it, the `default-arch` setting; its built-in
  value `auto` means the physical host's arch. An explicit `--arch auto` always
  selects the physical host's arch, whatever `default-arch` says.
- **Library:** `arch` when given; omitting it, or passing `"auto"`, selects the
  physical host's arch. The library does not read the `default-arch` setting.

Machine creation, `cacheKey()`/`cacheAdd()`, the setup wizard and `doctor` all
follow this.

### Boot timeout

```text
base = ceil(120s × accelTimeoutFactor(accel, isCrossArch))
withPackages ? base × 2 : base
final = base + (timeoutExtra ms)
```

Native (HVF/KVM): factor ~1 → 120s base.
Cross-arch TCG: factor ~15 → up to 1800s.
Package install adds a 2× multiplier (extra reboot cycle).

If boot times out, QEMU is stopped. A previously booted machine is **preserved**
with its disks, credentials and configuration; retry with `quickchr start <name>`
or explicitly remove it. A machine created by this `start()` is removed, and an
existing never-booted machine is reset to its factory disk and pre-launch record.
`QUICKCHR_PRESERVE_ON_FAILURE=1` skips removal/reset for those first-boot cases.
See the [cleanup table](#auto-cleanup-on-boot-timeout) for all three cases. Use `--timeout-extra` to add a buffer if you know your host is slow, or
persist a default via `quickchr settings set timeout-extra <seconds>` so
every `start` picks it up without repeating the flag.

---

## 11. Auth, secrets, environment variables

**Threat model:** quickchr is a test/dev harness. The privilege boundary
is "any process running as the user that owns the data dir." We protect
against:

- Off-box access via bridged/NAT'd interfaces (RouterOS ships with empty
  admin password by default; managed login mitigates this).
- Accidental credential leakage in commits, CI logs, CLI output.

We **don't** protect against same-user code reading
the `~/.config/quickchr/*.json` credential files, `ps`-visible CLI args, or memory
inspection.

### Auth resolution (`resolveAuth`)

Priority order, used by `chr.rest()`, `chr.exec()`, and
`subprocessEnv()`:

1. Explicit `--user` / `--password` (or `opts.user` / `opts.password`).
2. `state.user.name` from `machine.json` + password from the per-instance credential file.
3. CHR default `admin` with empty password.

`disableAdmin: true` does NOT block REST API access — the `expired`
flag only gates CLI/SSH/Winbox login (and even there it's bypassable
with Ctrl-C). Don't add workarounds for the "expired admin" myth.

### Secret stores

- **Per-instance CHR creds**: `~/.config/quickchr/com.quickchr.instance.json` (0600).
- **MikroTik.com creds**: `~/.config/quickchr/com.quickchr.mikrotik-web.json` (0600),
  after explicit flags and the `MIKROTIK_WEB_*` env vars.

Neither uses the OS keychain: a keychain read can wait without bound on an
authorization or unlock dialog (§Credentials).

### Settings file (`quickchr.env`)

`~/.config/quickchr/quickchr.env` — user-scoped global preferences, separate
from the credential files above. Dotenv-style (`QUICKCHR_KEY=value` lines),
managed via `quickchr settings get|set|print|reset` (§3, Meta). Atomic writes
(temp file + `fsync` + rename); `set`/`reset` touch only the matching line and
preserve every other line (comments, blank lines, foreign vars) byte-for-byte.
`reset <key>` deletes the line entirely rather than blanking it, since a blank
`KEY=` line is still "set" to a bash-sourced file. Never stores credentials —
the 7 managed keys are all structural preferences, not secrets.

### Environment variables consumed

| Var | Where |
|---|---|
| `QUICKCHR_DATA_DIR` | `state.ts` — overrides data root |
| `QUICKCHR_NO_PROMPT` | CLI dispatcher — forces non-interactive mode |
| `QUICKCHR_DEBUG` | progress logger — emits `[debug]` lines |
| `QUICKCHR_INTEGRATION` | `bun:test` gate for `test/integration/` |
| `QUICKCHR_PRESERVE_ON_FAILURE` | `quickchr.ts` — skip `remove()` on `BOOT_TIMEOUT`, and the rollback of a failed provisioning run, so the machine dir survives for diagnosis |
| `QUICKCHR_SERIAL_LOG` | `qemu.ts` — adds `logfile=` to the serial chardev (writes cleartext provisioning passwords) |
| `QUICKCHR_DEEP_BOOT_DIAGNOSTICS` | `guest-snapshot.ts` — allows the guest-mutating counting-rule probe during boot-failure capture |
| `QUICKCHR_DEFAULT_CHANNEL` | `settings.ts` — env tier for the `default-channel` setting |
| `QUICKCHR_DEFAULT_ARCH` | `settings.ts` — env tier for the `default-arch` setting |
| `QUICKCHR_ACCEL` | `settings.ts` / `platform.ts` — env tier for the `accel` setting; forces `-accel` and bypasses detection |
| `QUICKCHR_CACHE_MAX_SIZE` | `settings.ts` — env tier for the `cache-max-size` setting |
| `QUICKCHR_STORAGE_RESERVE` | `settings.ts` — env tier for the `storage-reserve` setting |
| `QUICKCHR_SHUTDOWN_TIMEOUT` | CLI `shutdown` grace budget in positive integer seconds; default 10, overridden by `--timeout` |
| `QUICKCHR_TIMEOUT_EXTRA` | `settings.ts` — env tier for the `timeout-extra` setting |
| `QUICKCHR_SECURE_LOGIN` | `settings.ts` — env tier for the `secure-login` setting |
| `MIKROTIK_WEB_ACCOUNT` | license-renewal account (fallback) |
| `MIKROTIK_WEB_PASSWORD` | license-renewal password (fallback) |
| `MIKROTIK_WEB_ACCOUNT_FILE`, `MIKROTIK_WEB_PASSWORD_FILE` | license credential file paths; conflict with their corresponding value variables |
| `NO_COLOR` | disable ANSI styling |
| `LOCALAPPDATA`, `USERPROFILE`, `HOME` | data-dir base resolution |

### Environment variables `subprocessEnv()` sets

For child processes you want to point at the CHR:

```text
QUICKCHR_NAME       machine name
QUICKCHR_REST_URL   http://127.0.0.1:{ports.http}
QUICKCHR_REST_BASE  same plus /rest
QUICKCHR_SSH_PORT   ports.ssh
QUICKCHR_AUTH       user:password
URLBASE             legacy alias for QUICKCHR_REST_BASE
BASICAUTH           legacy user:password value
```

These values are connection secrets. `QUICKCHR_AUTH` and `BASICAUTH` contain
`user:password` credentials; `quickchr inspect` additionally exposes the
derived Basic auth header. Do not commit or publicly log these values.

---

## 12. Exec — running RouterOS commands

`quickchr exec <name> <command>` and `chr.exec(command, opts)` both
funnel through the same transport selector.

> **`exec` does not validate your command.** It is a pipe: whatever you pass is what
> RouterOS is asked to run, and a malformed command comes back as RouterOS's own
> rejection. For anything beyond a one-liner, use
> [centrs](https://github.com/tikoci/centrs), which checks a command against the
> device's own command tree *before* running it and has per-path help:
>
> ```bash
> centrs retrieve --quickchr my-chr /system/resource   # read state
> centrs execute  --quickchr my-chr <command>          # read/write command
> centrs explain  <command>                            # analyze without running
> ```
>
> centrs resolves the machine's live connection facts through `quickchr inspect`
> (see [`docs/centrs-interface.md`](./docs/centrs-interface.md)) — it never reads
> `machine.json`, and neither should you.

### Exit status

`quickchr exec` exits 0 when the command was **delivered**, not when RouterOS
accepted it. `/rest/execute` returns HTTP 200 with the rejection text in the same
envelope as a success, so a refused command looks like this:

```console
$ quickchr exec my-chr "/user/add name=-2 group=read password=x"; echo "rc=$?"
failure: invalid user name (/user/add; line 1)
rc=0
```

The library is the same: `chr.exec()` resolves, and `ExecResult` has no failure
field. quickchr does not pattern-match RouterOS error text, whose wording changes
between versions (#142). When a script needs a pass/fail exit code, run the
command through centrs, which validates it first and exits non-zero on a rejection.
A write command needs `--yes` outside a TTY; without it centrs refuses with
`usage/confirmation-required` (also exit 1) and sends nothing:

```bash
centrs execute --quickchr my-chr --yes "/user/add name=-2 group=read password=x"
```

### Transports

| `--via` | Source | Notes |
|---|---|---|
| `auto` (default) | tries REST, then **console** only for refused/unreachable connections | Retries connection establishment up to 3 times, 2 s apart, before fallback. Resets, timeouts, unknown errors and HTTP errors fail without replay because a command may already have executed. |
| `rest` | `POST /rest/execute` with `{"script": "…", "as-string": true}` | RouterOS 7.1+. Synchronous (any value for `as-string` enables sync mode; presence is what counts). 60s server-side timeout. |
| `console` | serial socket with prompt detection + buffer offset tracking | Fallback for restricted environments. Uses `\r` (not `\r\n`) on PTY. Commands that open an interactive view with a `-- [Q quit\|…` footer (`monitor` without `once`, `monitor-traffic`) fail with `EXEC_FAILED` rather than return their first screen; use `once`. REST can't run such commands either, so give them a finite form. Commands that run until interrupted with no footer (`/ping` without `count=`, `print follow`) time out; quickchr then sends Ctrl-C and waits up to 5 s for the prompt, and the error says whether the console came back (#450). Give them `count=`, or drop `follow`. A console left in such a command by something else (a killed `exec`) gets one Ctrl-C from the next console `exec` if its login gets no answer. |
| `qga` | QGA `guest-exec` | x86 + KVM only. Throws `QGA_UNSUPPORTED` on ARM64. |
| `ssh` | reserved | Currently throws `EXEC_FAILED`; planned. |

### Output formatting

`exec` does NOT have a `--json` flag. Use the RouterOS-native trick:

```bash
quickchr exec my-chr ":put [:serialize to=json [/ip/address/print detail as-value]]"
```

`:serialize` accepts `json` and `dsv` to output structure data from an array. The exec result body is the
literal stdout — no quickchr processing.

Line endings are CRLF (RouterOS console style): multi-line output joins lines
with `\r\n`, so strip `\r` (e.g. `tr -d '\r'`) before hashing or diffing.  

| Command         | Syntax     | Description          | Example                |
|:--|:--|:--|:--|
| **serialize**   | `:serialize [<value>] to=[arg]` | Serialize specified value/array to JSON or dsv (delimiter separated values) format.  **`value`** specifies which values to process.  **`to`** specifies the format - *json, dsv*  **`delimiter`** sets the "separator".  **`order`** specifies the order for variables.  **`options`** specifies additional options*:* json.pretty  - makes the JSON output more visually appealing;json.no-string-conversion - prevents implicit conversions from console string type to json number type;dsv.wrap-strings - wraps string values inside quotation marks;dsv.ignore-size - if array values have different sizes, e.g. `a=(1,2);b=(3,4);c=(5,6,7)`, this option will work around `array size mismatch` error and set "empty" values in those slots.dsv.remap - merges array of dictionaries into a single dictionary (useful when working with "`print as-value`") **file-name** enables the option to generate command's output into a file (available for download in the "/files" section). | `:put [:serialize value=a,b,c to=json]``["a","b","c"]``:local test {a=(1,2,3);b=(4,5,6);c=(7,"text",9)}; :put [ :serialize to=dsv delimiter=";" value=$test order=("c","a","b") ]``c;a;b``7;1;4``text;2;5``9;3;6``:global var ({ "string"="1234"; "number"=1234 });:put [ :serialize to=json value=$var ]``{"number":1234,"string":1234.000000}``:put [ :serialize to=json value=$var options=json.no-string-conversion  ]``{"number":1234,"string":"1234"}``:put [:serialize to=dsv options=dsv.remap delimiter="#" [/ip/address/print as-value]]``.id#address#comment#interface#network``*1#192.168.88.1/24#defconf#bridge#192.168.88.0``*2#192.168.69.190/24##ether1#192.168.69.0`|

_Source: <https://manual.mikrotik.com/docs/developer-guides/scripting/index.md>
> Note: `:serialize` expects an array, so a `/print` *without* `as-value` arg will return nothing when serialized using `to=json` or `to=dsv`.

### Authentication

Same `resolveAuth()` chain as REST. Override on the CLI with
`--user u --password p`, or in the library with `{user, password}` in
`ExecOptions`.

### Timeouts

`opts.timeout` defaults to 30s for QGA/console and 10s for REST when
running under `auto`. A timeout fails without retry or console fallback: the
guest may still be executing the script. Increase `opts.timeout` for long commands.
On explicit `--via=rest`, the 60s server-side `as-string` cap is the
ceiling.

---

## 13. Disks & snapshots

### Boot disk

The CLI and wizard default to **qcow2**, converted from the raw MikroTik
image before first boot. Creating qcow2 requires `qemu-img` even without resize.
`--boot-size` resizes qcow2 to the requested size; explicitly selecting raw
with a boot size is refused. Without `--boot-size`, qcow2 keeps the original
image size and enables snapshots.

Library callers default to **raw** unless `bootSize` implies qcow2. CLI users
can select raw explicitly with `--boot-disk-format raw`. On x86, this permits
creation without `qemu-img` when no resize or extra disks are requested. ARM64
also needs `qemu-img` for its writable UEFI firmware disk.

### Extra disks

`--add-disk <size>` (repeatable) creates blank qcow2 images and attaches
them as additional virtio-blk-pci devices. RouterOS lists them in `/disk` as
slots `pcie1`, `pcie2`, … (serial `vdb`, `vdc`, …; grounded on 7.25.1 x86).
They arrive unformatted (`fs=-`): run `/disk format pcie1 file-system=ext4`
first, after which the disk is mounted at `pcie1/`. RouterOS ties each name to
the disk's PCI address, so quickchr puts every disk and NIC at a fixed PCI slot:
adding or removing a NIC keeps the disk names, and adding a disk keeps the
interface names and MACs (#257). Under this layout (`pciLayout: 1` in
`machine.json`) a machine can have at most 8 extra disks and 16 NICs, checked
when it is created and whenever a stopped machine is started. PCI slot `0x1e` is left free for a bridge
added with `--qemu-arg`. Machines created by an earlier quickchr have no
`pciLayout`: they keep their old placement and no limit, and adding a NIC on x86
still renumbers their extra disks (`pcie1` becomes `pcie2`); recreate such a
machine to get fixed slots.
`quickchr disk <name>` shows the layout; with `qemu-img` it also reports
virtual + actual sizes.

### Custom port forwards and service port pinning

`--forward <spec>` (repeatable on `add` and `start`) adds a QEMU SLiRP
`hostfwd` mapping. Spec grammar is `name[:host[:guest]][/proto]`.
When `name` matches a key or alias in the built-in
`WELL_KNOWN_GUEST_PORTS` registry (e.g. `smb`/`cifs`, `winbox`, `mqtt`,
`http-alt`, `dns`, `snmp`, …), the `guest` port and `proto` are filled
in for you; otherwise both must be supplied. Omitting `host` (or passing
`0`) auto-allocates a free host port, mirroring the default service-port
behaviour.

Reusing a built-in service name pins that service's host port. This is
useful for legacy clients that assume a fixed local port. For example,
the Windows Dude client's reliable Wine command-line login path connects
to `127.0.0.1:8291`, so a fresh lab machine can be created with WinBox
pinned directly to that host port:

```bash
quickchr add my-chr --forward smb                  # host auto, guest 445/tcp
quickchr add dude-lab --forward winbox:8291        # host 8291, guest 8291/tcp
quickchr add my-chr --forward winbox:9300          # host pinned, guest 8291/tcp
quickchr add my-chr --forward myapp:9200:7777/udp  # fully explicit
```

**Port ranges.** For L3 peer protocols with dynamic data ports (e.g. RouterOS
bandwidth-test allocates UDP ports at runtime), a range spec
`name:hostStart-hostEnd[:guestStart-guestEnd][/proto]` expands to one `hostfwd`
per port (QEMU has no native range):

```bash
quickchr add btest-lab --forward btest:9200-9210:2000-2010/udp
```

Rules: the host range is **required** (ranges are not auto-allocated), the guest
range defaults to the host numbers when omitted and must be the same length, and a
range may span at most 64 ports. Programmatically, `expandForwardSpec(spec)`
returns the `PortMapping[]` for an `extraPorts` array; `parseForwardSpec(spec)`
remains the single-port form. To *receive* guest-originated UDP with no forward at
all, see §7 (the gateway path) and `docs/networking-recipes.md`.

Port maps are part of `machine.json`. Once a machine exists, `quickchr
start <name>` uses the stored mapping; create a new machine (or edit the
state deliberately) if a built-in service needs a different host port.

### `clean`

`quickchr clean <name>` re-copies the boot image from cache and
recreates extra disks per `machine.json`. Snapshots are gone (they live
inside the qcow2 file). Every credential the old disk held is wiped —
stored instance credentials, `state.user`, the managed SSH keypair under
`<machineDir>/ssh/`, and `disableAdmin` — because the accounts they named
went with the disk. The machine comes back as a factory CHR: `admin` with
an empty password, which is what `rest()`, `exec()`, and `inspect` resolve
to afterwards.

`clean()` performs no provisioning of its own, but it does reopen the provisioning
window: the next `start` re-applies the retained intent (`packages`, `deviceMode`,
`secureLogin`) as a first boot would. The credential facts above are cleared rather
than retained, so an explicit `--add-user` / `--disable-admin` — and anything from a
request that was refused, which is never persisted — has to be passed again.

### Snapshots

Use the QEMU monitor via `instance.snapshot`:

```ts
await chr.snapshot.save("before-upgrade");
await chr.snapshot.load("before-upgrade");
await chr.snapshot.list();
await chr.snapshot.delete("before-upgrade");
```

CLI:

```bash
quickchr snapshot my-chr save before-upgrade
quickchr snapshot my-chr list
```

**A snapshot covers every disk.** QEMU's `savevm` writes the snapshot into each
writable qcow2 drive: the VM state goes into `boot.qcow2`, and each `diskN.qcow2`
gets a disk-only entry under the same tag. `loadvm` reverts all of them and
`delvm` removes the tag from all of them, so data on an `--add-disk` disk (for
example RouterOS `/app` storage) rolls back with the boot disk. quickchr fixes
the disk set at `add`, so the disks never disagree about which snapshots exist.

Constraints:

- Boot disk must be qcow2.
- `save`, `load` and `delete` need the machine running (`savevm`/`loadvm`/`delvm`
  through the QEMU monitor). `delete` on a stopped machine fails with
  `MACHINE_STOPPED`.
- `list` works either way. When stopped it reads `boot.qcow2` with `qemu-img info`.
- On a running machine, `list` asks the QEMU monitor, which leaves out a snapshot
  that is partial (missing from one of the disks, e.g. after a hand-run
  `qemu-img snapshot -d`), since `loadvm` cannot load it. Dates and ids come from
  the qcow2 metadata. A stopped `list` (or a running one whose monitor query
  fails) reads `boot.qcow2` only, so it can still show a tag that is missing from
  an extra disk. `delete` removes what is left of a partial snapshot.
- Snapshots live inside the qcow2 files, so `remove` and `clean` delete them all.
- QEMU's practical cap is 16 snapshots per disk.

To copy a machine's disk files offline instead (a backup that survives
`remove`/`clean`, or one kept on another volume), stop it with `quickchr shutdown`,
not `quickchr stop`. `stop` kills QEMU without a guest flush, and files written just
before it can come back empty. A snapshot does not have this problem, because it
includes the guest's RAM.

---

## 14. Errors & recovery

Every library throw is `QuickCHRError(code, message, installHint?)`.
The CLI catches it and prints `[code] message` plus the install hint if
present, then exits `1`.

### Codes

| Code | Likely cause | First check |
|---|---|---|
| `MISSING_QEMU` | host arch QEMU binary not on PATH | `quickchr doctor` |
| `MISSING_FIRMWARE` | edk2 UEFI firmware not installed (arm64) | install `qemu-efi-aarch64` / `edk2-aarch64` |
| `MISSING_UNZIP` | image extraction needs `unzip` | install OS package |
| `PORT_CONFLICT` | no free 10-port block | stop a machine or set `--port-base` |
| `BOOT_TIMEOUT` | CHR didn't respond within timeout | check `qemu.log`; under TCG, raise `--timeout-extra`; previously booted machines are **preserved**; new machines are removed, existing first boots reset, unless `QUICKCHR_PRESERVE_ON_FAILURE=1` |
| `DOWNLOAD_FAILED` | image fetch failed | retry; check connectivity to MikroTik download server |
| `INVALID_VERSION` / `INVALID_ARCH` / `INVALID_NAME` / `INVALID_DISK_SIZE` | argument parse | fix the value |
| `MACHINE_EXISTS` | name already in `machines/` | choose another name or `QuickCHR.get(name)` |
| `MACHINE_NOT_FOUND` | name not in `machines/`, or a booted machine's disk file is missing | `quickchr list`; for a missing disk, restore it or `quickchr clean <name>` |
| `MACHINE_RUNNING` / `MACHINE_STOPPED` | wrong lifecycle state | `start` or `stop` first |
| `MACHINE_PAUSED` | `exec`/`qga` (library: `rest()`/`exec()`/`qga()`) on a machine `pause` paused | `quickchr continue <name>` first |
| `PERMISSION_DENIED` | `stop`/`shutdown`/`remove`/`clean`/`set --device-mode` (library: also `destroy()`) on a machine whose QEMU another user owns (e.g. started with `sudo quickchr start`); `list` shows it as `(other user)` | run the command as that user, pinned to the same data dir (`sudo` may reset `HOME`): `sudo env QUICKCHR_DATA_DIR=<data dir> quickchr stop <name>`. The error's hint prints that command for the refused operation; if your original command asked for more (say `set --device-mode … --package …`), rerun all of it that way |
| `MACHINE_LOCKED` | another operation holds the machine (the message names it, its pid and age) | wait for it; a `foreground` holder must be quit from its console |
| `EXEC_FAILED` | RouterOS rejected the command (auth, syntax) | check creds, command syntax |
| `PROCESS_FAILED` | QEMU spawn / reboot / verify failed; or `stop`/`shutdown`/`remove`/`clean` could not terminate QEMU (still running 5 s after SIGKILL, or the signal was refused) | check `qemu.log`, host resources; for a QEMU that will not die, look for a stuck process (`ps -o stat= -p <pid>` showing `D`) and retry the stop |
| `SPAWN_FAILED` | exec/spawn of host binary failed | check binary exists + executable |
| `QGA_UNSUPPORTED` | QGA on ARM64 | use `--via=rest` or `--via=console` |
| `QGA_TIMEOUT` | QGA daemon unreachable | KVM-only; not on macOS HVF or TCG |
| `NETWORK_UNAVAILABLE` | provisioning needs `user` NIC, none present | add `--add-network user` |
| `INVALID_NETWORK` | unknown alias / unresolvable iface / dead socket daemon; or a waiting `start` on a machine with no `user` NIC | `quickchr networks`; for no `user` NIC: add `--add-network user`, or `--no-wait` |
| `PROVISIONING_VERSION_UNSUPPORTED` | provisioning option on RouterOS < 7.20.8 (including any 6.x) | use `--channel long-term` or pin a `7.20.8+` version |
| `REST_UNAVAILABLE` | REST operation (`exec`, `get`, `rest()`) on a RouterOS 6 machine | use the native API — `centrs … --via native-api --no-validate` |
| `INVALID_ARGUMENT` | a flag combination quickchr will not honour — e.g. `--no-wait` with provisioning | drop one of the two |
| `INSUFFICIENT_DISK_SPACE` | data dir's filesystem has less than the operation's estimate plus `storage-reserve`, even after evicting what the cache could spare | free space, remove machines, lower `storage-reserve`, or move via `QUICKCHR_DATA_DIR` |
| `STATE_ERROR` | snapshot on raw boot disk; relative `QUICKCHR_DATA_DIR`; no home directory found | recreate with `--boot-disk-format=qcow2`; use an absolute `QUICKCHR_DATA_DIR` or set `HOME` |
| `INVALID_SIZE_STRING` | invalid cache/settings size string | use size syntax like `512M`, `2G`, or `1.5G` |
| `INVALID_SETTING_KEY` | `settings get`/`set`/`reset` received an unrecognized key | `quickchr settings print` to see the managed keys |
| `INVALID_SETTING_VALUE` | `settings set` (or a `QUICKCHR_*` env var / `quickchr.env` line) failed validation for a recognized key | `quickchr help settings` for the expected type/enum per key |

### Auto-cleanup on boot timeout

If `start()` hits `BOOT_TIMEOUT`, quickchr stops the failing instance and then:

| Machine at launch entry | Timeout cleanup | Recovery |
| --- | --- | --- |
| Created by this `start()` call | Remove automatically | Repeat the original command |
| Existing, never booted, provisioning window open | Reset factory disk and restore the pre-launch record, window open | `quickchr start <name>` |
| Existing, provisioning window already closed | Preserve disks, credentials and persistent configuration; clear PID and release socket memberships | `quickchr start <name>`, or explicit `quickchr remove <name>` |

`QUICKCHR_PRESERVE_ON_FAILURE=1` skips removal/reset for the first two cases and
keeps the machine as it failed. Previously booted machines survive without the
flag, including older records whose only boot-history marker is `lastStartedAt`.
The diagnostic report is written outside the machine directory before cleanup;
QEMU logs in a preserved machine also remain available. A configured guest does
not need `clean` to retry: that command deliberately erases its configuration.

### RouterOS 6 (boot-only)

A best-effort target for v6→v7 migration testing (tikoci/centrs#386), CLI only —
the setup wizard does not offer it.

```sh
quickchr add --name lab6 --version 6.49.23 --arch x86
quickchr start lab6
centrs retrieve --quickchr lab6 /system/resource --via native-api --no-validate
```

- **x86 only.** MikroTik publishes no arm64 CHR for 6.x; `--arch arm64` is refused
  before download (`INVALID_ARCH`).
- **Readiness is a native-API `/login`** on guest port 8728 (two consecutive
  answers), since 6.x has no REST. A 6.49.23 guest is ready in ~25 s under HVF.
- **No provisioning.** Every provisioning flag, and the post-boot `set` routes, are
  refused before download where possible (`PROVISIONING_VERSION_UNSUPPORTED`). The
  `secure-login` setting is a default, not a request, so it does not apply to 6.x.
- **No REST.** `exec` (REST/auto transport), `get`'s live groups and
  `ChrInstance.rest()` fail with `REST_UNAVAILABLE` rather than time out.
  `inspect` reports `rest-api` unavailable and `native-api` available.
- `list`, `inspect`, `stop`, `remove` and `start --no-wait` work as for 7.x
  (checked live on 6.49.23).

### Where to look

1. `quickchr doctor` — prerequisites, accelerator, disk space.
2. `quickchr logs <name>` — QEMU's own stderr/stdout, including boot
   panics, EFI errors, signal traces.
3. `<machineDir>/machine.json` — last-known state, ports, options.
4. `bun run check` — type/lint regressions if you've been editing.
5. `.github/instructions/` — agent-facing rules with deeper
   troubleshooting matrices for QEMU, RouterOS REST, provisioning,
   testing, CI, and Bun HTTP quirks.

---

## 15. Cross-references

- **README.md** — quickstart, install, simple examples.
- **DESIGN.md** — architecture, layers, port/storage tables, design
  principles (scope boundary, networking philosophy, SLiRP-must-be-ether1,
  exec transport design, examples philosophy).
- **CHANGELOG.md** — release history; `[Unreleased]` is the working
  set, `[0.1.1]` is the first GitHub release.
- **CONTRIBUTING.md** — dev setup and `bun run check`.
- **docs/networking-recipes.md** — "which mechanism for which traffic
  shape" decision guide (hostfwd, the guest→host gateway path, L2 capture,
  VM↔VM links, LAN). Start here when picking a networking approach.
- **docs/networking.md** — platform-specific QEMU networking
  internals (vmnet, TAP, socket netdevs).
- **docs/mndp.md** — worked recipe for receiving guest L2 broadcasts
  (MNDP) on the host via a `socket-connect` NIC.
- **docs/qga-x86-macos-qemu10-investigation.md** — root cause for the
  QGA-on-macOS-arm64 limitation.
- **docs/m4-hvf-arm64-investigation.md** — **open** investigation into why arm64
  CHR panics under HVF on Apple M4 (why arm64 falls back to TCG there); evidence
  ledger, competing theories, and the test plan to settle them.
- **`.github/instructions/`** — agent-facing rules (testing, qemu,
  routeros-rest, provisioning, ci, bun-http, general).
- **`examples/`** — runnable scripts (`bun run`): `quickstart` (single-CHR smoke),
  `grounding` (apply config → read back — the one `bun:test`), `harness` (drive an
  external tool via `subprocessEnv()`/`descriptor()`), `dude` (install a package),
  `rollback`/`service-forward`/`file-transfer`/`device-mode`/`trial-license`,
  `version-matrix` (parallel matrix), `mndp`/`udp-gateway` (networking). Coverage
  map: `examples/COVERAGE.md`; convention: `.github/instructions/examples.instructions.md`.
- **`routeros-tikoci-quickchr` skill** (in
  [tikoci/routeros-skills](https://github.com/tikoci/routeros-skills)) —
  agent-facing guide to grounding RouterOS against a real router with quickchr
  (the apply→read-back loop, networking recipes, harness patterns).
- **BACKLOG.md** — a map of how work is tracked. Open work lives in GitHub
  Issues; see CONTRIBUTING.md "Tracking work".
