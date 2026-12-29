# quickchr Design

> Architecture and rationale. For the user-facing reference (every CLI
> command, every library API, provisioning, channels, networking, errors)
> see **[MANUAL.md](./MANUAL.md)**.

## Architecture

quickchr is a TypeScript/Bun CLI + importable library to manage MikroTik CHR virtual machines via QEMU.

### Layers

```text
CLI (src/cli/)          ← Arg parsing, wizard, formatting
    ↓
Library API (src/lib/quickchr.ts)  ← QuickCHR class, ChrInstance
    ↓
Modules (src/lib/)      ← qemu, images, versions, network, state, ...
```

- **CLI** — git-style subcommands + interactive wizard. Thin layer over the library.
- **Library** — `QuickCHR` class with static methods: `start()`, `add()`, `list()`, `get()`, `doctor()`. Returns `ChrInstance` handles with `stop()`, `remove()`, `rest()`, `exec()`, `monitor()`, etc.
- **Modules** — Pure functions for QEMU arg building, image download, port allocation, state persistence.

### Key Design Decisions

1. **JSON state, not SQLite** — Portable to Windows without native deps. Each machine gets a `machine.json` file in `~/.local/share/quickchr/machines/<name>/`.

2. **Port block allocation** — 10 ports per instance (base + 0-9), taken from an ordered list of IANA-unregistered ranges starting at 8810 (#407). Avoids conflicts by scanning existing machines and probing.

3. **No shell scripts** — QEMU args built entirely in TypeScript. Enables Windows support and testability.

4. **Optional qcow2** — Default boot disk uses raw `.img` (MikroTik provides them). Users can opt into `qcow2` format for boot resize and QEMU snapshot/restore support. Requires `qemu-img` when enabled.

5. **Fixed PCI slots (layout 1); `if=virtio` only where it already was** — On aarch64 `virt`, `if=virtio` maps to MMIO (silent boot failure), so arm64 never uses it. On x86 `pc` QEMU places it after every explicit `-device`, and RouterOS names disks by PCI address, so adding a NIC renamed the data disk (#257). Machines created since #257 record `pciLayout: 1`, and every disk, NIC and the QGA channel gets a fixed slot from one table (`src/lib/pci-layout.ts`; 8 extra disks, 16 NICs, `0x1e` reserved for a user-added bridge). Older machines keep QEMU's placement, x86 `if=virtio` disks included, rather than being moved; don't "fix" that path, because changing it moves their disks: a move renames their disks once and breaks VM snapshots taken under the old addresses, and most quickchr machines are short-lived. A bridge for disks was considered and set aside: it solves capacity nobody needs and adds unknowns (RouterOS names behind a bridge, booting from behind one on SeaBIOS and EDK2) to every boot. It stays open as a later layout version. Details in `qemu.instructions.md` "PCI slot layout".

6. **Class-based API** — `QuickCHR` is a class with static methods for clean namespacing. `ChrInstance` is an interface implemented as a plain object with closures.

7. **Running-only connection descriptors** — `ChrInstance.descriptor()`, `quickchr inspect`, and `quickchr env` are live connection handoff surfaces, not stale state readers. They intentionally fail with `MACHINE_STOPPED` when the VM is not running, because ports/auth/status are only safe to consume when the machine is active. Descriptor/env output includes auth material by design for subprocess handoff; callers must treat it as credential-bearing output.

8. **Boot respawn-once on hardware accel** — When `QuickCHR.start()` boots a fresh machine in background mode and `waitForBoot` exhausts its budget under `kvm`/`hvf`, it stops the QEMU process, clears its `server=on` socket files, and respawns **once** before raising `BOOT_TIMEOUT` (see `start()` in `src/lib/quickchr.ts`, gated on `accel`). This targets an observed CI flake: on GitHub's nested-KVM runner a single boot among many occasionally never reaches REST while siblings boot in ~30-45s — a *wedged* process that a longer timeout would not rescue, only a fresh one. Gated to hardware accel because TCG boots are legitimately long and doubling buys nothing.

   ⚠️ **Watch-item / scope caveat.** The root cause is **unconfirmed** — the respawn is a pragmatic mitigation that keeps CI green, not a proven diagnosis; the trigger could be something else (runner CPU-steal, a SLiRP stall, image-specific timing). Two deliberate limits to revisit if it recurs:
   - **Not applied to `_launchExisting`** (the restart-existing-machine path) — that path also spawns + `waitForBoot`s but has never been observed to flake. Extend the same respawn there only with evidence.
   - **Timeout factor left at 1.5×** (`accelTimeoutFactor`, `src/lib/platform.ts`) rather than inflated further — the respawn is the recovery mechanism, not a bigger ceiling.

   How to tell it's firing: grep CI `qemu.log`/run logs for `respawning QEMU once`. A frequent occurrence, or a `BOOT_TIMEOUT` that *survives* the respawn (or appears on the `_launchExisting` path), is the signal to stop treating it as a flake and find the real cause. Tracked as a watch-item in [#45](https://github.com/tikoci/quickchr/issues/45).

9. **Resilient downloads: normal `fetch` first, public-DNS IPv4 as a failback** — All fetches to MikroTik's `upgrade`/`download` hosts go through `fetchResilient()` (`src/lib/net.ts`), never bare `fetch()`. The intent is narrow: a **plain `fetch` is the path** — dual-stack (happy eyeballs), on par with curl/most tools, and honoring local DNS (`/etc/hosts` pins, VPN/split-horizon, mirror redirects, IPv6-only egress) — and we layer one **failback** beneath it to ride out *DNS misconfiguration somewhere in the environment*, wherever it comes from. We deliberately do **not** invert this (public-DNS+IPv4 first) — that would override local DNS on every machine and could introduce its own failures (e.g. an IPv4-only connect on an IPv6-only network). Normal first keeps us on par with most tools; the failback only adds smarts when the normal path actually breaks.

   The trigger is precise: only when the normal `fetch` throws a **connection-class error** (`isConnectionFailure()` — the `ConnectionRefused`/`FailedToOpenSocket`/`ECONNREFUSED`-family codes, or a `TypeError` carrying Bun's `errno: 0` connect-failure marker; *not* aborts or any HTTP response) does `fetchResilient` retry. It resolves the A record by querying public DNS **directly** (a `dns.Resolver` with `setServers([1.1.1.1, 8.8.8.8, 1.0.0.1])`, bounded by a 3 s timeout so a blocked resolver doesn't stall), then connects to the IPv4 literal preserving the `Host` header and TLS SNI so certificate validation still passes. If public DNS also has no answer it surfaces the original failure. HTTP responses (incl. 5xx) and aborts (`AbortError`, e.g. from `AbortSignal.timeout`) pass through unchanged, never retried; a `TypeError` retries only with Bun's `errno: 0` connect-failure marker, so an unrelated `TypeError` (a real bug) surfaces immediately.

   *Motivating incident (don't over-fit to it):* the failback was prompted by GitHub-hosted runners whose system resolver returned `ESERVFAIL` for `*.mikrotik.com` — slowly (2–26 s) — via *both* `getaddrinfo` and c-ares-over-`resolv.conf`, so a plain `fetch` either timed out resolving or (when the stub handed back only the unreachable AAAA) failed with Bun's `errno: 0` `ConnectionRefused` / `FailedToOpenSocket`; a direct public-resolver query answered in ~10 ms. That was one observed symptom of a broken resolver, and its deeper root cause is still unknown — so the design is framed as *generic resilience to a misconfigured/transient resolver*, not a CI-specific patch. The earlier "IPv6 happy-eyeballs" theory was a red herring (the symptom was DNS, not IPv6 egress). On-runner probe (2026-06-16): `lookup({family:4})` → `ESERVFAIL` ~9 s; `lookup({all})` → `ESERVFAIL`/`ETIMEOUT` 22–26 s; `resolve4` (resolv.conf) → `ESERVFAIL` 2–22 s; `Resolver([1.1.1.1,8.8.8.8]).resolve4` → OK ~10 ms.

   **Sister-project routing.** Because `fetchResilient` already absorbs a flaky resolver, a download/version-resolve failure should not be papered over downstream with `/etc/hosts` pins or IPv6 toggles in a consuming repo's workflow — fix it (or extend the failback) here in quickchr. The historical `getent ahostsv4` `/etc/hosts` workaround was both in the wrong layer and non-functional (it hit the same broken stub resolver, returning empty). The failback is best-effort, not a guarantee: it recovers connection-class DNS failures, not arbitrary network breakage. Covered by `test/unit/net.test.ts`.

10. **arm64 CHR is forced onto TCG on all Apple Silicon** — `detectAccel("arm64")` never returns `hvf` on macOS; the launch path surfaces `accelNote()` explaining why (`src/lib/platform.ts`). The cause is an **image artifact**, not an accelerator or CPU-model bug: current arm64 CHR images (7.20.8 – 7.23beta5 verified) ship an AArch64 kernel over a **32-bit ARM userspace** — the appended initramfs `/init` is `ELF 32-bit LSB ARM, EABI5, static`, and the 7.22.1 `system` package holds **101 further ARM32 executables and 18 ARM32 shared objects** (the only AArch64 executables are `kexec` and `vmcore-dmesg`). Apple Silicon implements **no AArch32 at any exception level**: `ID_AA64PFR0_EL1` reports AArch64-only for EL0/EL1, and QEMU under HVF passes that hardware register straight through (`hvf_arch_init_vcpu()` re-reads the live vCPU register and only edits the GIC bit; the `-cpu` model is inert). So the guest kernel never sets `ARM64_HAS_32BIT_EL0`, `compat_elf_check_arch()` rejects the `EM_ARM` `/init` with `-ENOEXEC`, the initramfs has no fallback init, and Linux panics at t≈0.076 s with `No working init found`. TCG's emulated models do provide AArch32 EL0, so the same unmodified image boots to `MikroTik Login:`. Grounded in the guest's own panic-time capability bitmap: the M4/HVF guest printed `0x20012,28000230` (8 caps, `ARM64_HAS_32BIT_EL0` absent) against TCG's `0x20013,28402230` (11 caps, present). Full chain in [`docs/m4-hvf-arm64-investigation.md`](docs/m4-hvf-arm64-investigation.md).

    **Scope is every Apple Silicon generation, not M4+.** The first report came from an M4 (tikoci/mikropkl#11) and the original fix keyed on `hw.optional.arm.FEAT_SSBS == 0`, which M4 is the first Apple chip to report — but SSBS was a **coincident marker of the reporting host, not the mechanism**. Linux 5.6 treats SSBS as an optional mitigation and boots fine without it (`cortex-a53`/`neoverse-n1` lack it), while *no* Apple CPU since 2020 implements AArch32. The SSBS predicate therefore left M1/M2/M3 on HVF and panicking — a live bug, not merely a narrow gate. Ordinary server ARM (Ampere, Graviton) does implement AArch32 EL0, which is why arm64 CHR runs there under KVM; this is an Apple-Silicon-and-CHR-artifact interaction, not a RouterOS-on-ARM defect.

    **No QEMU flag or version fixes this.** Apple's `Hypervisor.framework` exposes only `hv_vcpu_config_get_feature_reg()` — there is no setter — so no macOS VMM can present a feature the silicon lacks (UTM's fork behaves identically). A QEMU version floor is therefore *not* a valid restore signal, and the deferred `getQemuVersion()` guard the SSBS-era decision contemplated has been dropped. **The restore signal is the guest artifact:** a future arm64 CHR whose appended `/init` *and* required system-package executables/shared objects are all AArch64, confirmed by a real HVF boot. That check is mechanical (§"Reproduction" in the investigation doc) and could become a release-time guard.

    **Escape hatch.** Because the fallback is unconditional, `--accel <auto|tcg|hvf|kvm>` (and the `accel` setting / `QUICKCHR_ACCEL` env var) forces the accelerator verbatim and bypasses detection — so a fixed future image can be tested on HVF without a code change, and so forcing TCG stays possible for debugging elsewhere. `--accel hvf` on an arm64 guest still prints the panic caveat rather than silently obeying. This complements, and does not replace, the reactive respawn-once net in #8. Covered by `test/unit/platform.test.ts`. → [#97](https://github.com/tikoci/quickchr/issues/97)

11. **A download is bounded by whether it is *moving*, not by a flat total** — `src/lib/download.ts` is the one download path for both `images.ts` and `packages.ts`. Before it, each caller had its own bound and they disagreed: images aborted at a flat `120_000` per attempt with three retries, packages had **no** deadline and **no** retries, so its only bound was whatever the calling test imposed.

    A total-duration deadline cannot distinguish *slow* from *stuck*. It fires on a healthy transfer whose only sin is being large, and the retry path then re-downloads from zero — one slow transfer becomes three.

    **The deadline sat inside the natural variance of a healthy transfer, which is why it was intermittent.** Measured locally 2026-07-31 against `download.mikrotik.com` — same 52.2 MB `all_packages-arm64-7.22.1.zip`, same link, same client, four consecutive attempts:

    | attempt | elapsed | throughput | under the old flat 120 s? |
    |---|---|---|---|
    | 1 | 118.4 s | 0.421 MB/s | yes, by 1.6 s |
    | 2 | 94.2 s | 0.528 MB/s | yes |
    | 3 | **123.5 s** | 0.403 MB/s | **no — aborted** |
    | 4 | 82.2 s | 0.606 MB/s | yes |

    All four completed. **One in four exceeded the deadline**, and a fifth attempt through the new streaming path measured 129.4 s (0.385 MB/s) — so the range on one ordinary link is 82–129 s against a 120 s bound. The deadline was inside the distribution, and an unchanged healthy download therefore passed or failed on link jitter alone.

    That is a sharper statement of the defect than a clean abort would have been, and it is why CI saw "both images needed two retries" *sometimes* rather than always. CI's cold ~0.35 MB/s (→ ~149 s) sits **below** this whole local range, which is why a hosted runner hit it far more reliably than this laptop does — run 30606079288, and B7's local suite where `provisioning.test.ts` spent 619 s of 992 s downloading with zero QEMU processes alive.

    ⚠️ **Do not restate this as "the old code always aborted that download."** An earlier draft of this entry said so on the strength of a single 129.4 s measurement; the next attempt completed in 101.5 s and disproved it as a general claim. One measurement of an intermittent is a signal, not a fact — the same rule the CI program runs on.

    **Two deadlines, and the failure says which fired.** Neither alone is sufficient: stall detection alone would let a transfer trickling at one byte per second run forever, and a size-derived budget alone cannot fail a wedge quickly.
    - **Stall** (`DOWNLOAD_STALL_MS`, 30 s) — reset on every received chunk. Bounds *silence*, so a moving transfer is never aborted for being slow.
    - **Transfer budget** — `DOWNLOAD_BUDGET_BASE_MS` (30 s for connect/TLS/headers) plus `content-length ÷ COLD_DOWNLOAD_FLOOR_BYTES_PER_S`, a **floor** throughput of 120 000 B/s ≈ ⅓ of the slowest cold transfer ever measured. The 52.2 MB zip gets 465 s. When the server sends no `content-length` the stated `DOWNLOAD_NO_LENGTH_BUDGET_MS` (15 min) applies and the outcome says so — verified that `download.mikrotik.com` *does* send it on both image and package artifacts, so the size-derived budget is the production path.

    **Retry policy follows from that split.** `DOWNLOAD_STALLED` is retriable — a wedged socket usually moves on the next attempt. `DOWNLOAD_TOO_SLOW` is **terminal on purpose**: the budget is already ~3× the slowest throughput on record, so retrying re-downloads from zero on a link measured slower than the floor, which is the exact behavior this decision removes. It is a signal that the floor is wrong (or the link genuinely is), not something to paper over with another attempt.

    **The floor constant has one home.** It lives here and `test/integration/timeouts.ts` re-exports it; `coldDownloadTestTimeout()` is *derived from* `transferBudgetMs()` rather than recomputing it, which makes one of #106's partial orders (`download deadline < test timeout`) structural instead of coincidental. Two constants asked not to drift are how they drift.

    **Streaming also bounds memory, which the old path did not.** `await response.arrayBuffer()` held the entire artifact in RAM before writing it — 52.2 MB for the largest. Measured: a `Bun.file().writer()` sink writing 40 MiB in 1 MiB chunks keeps the file growing on disk in lockstep with flat RSS (22 MB throughout), so the transient allocation is gone. Recorded as a side effect, **not** as a claim about #76 — a 52 MB transient is not a plausible cause of a runner losing communication, and B8a/B8b should not treat this as having changed that picture.

    **Partial transfers cannot poison the cache.** Downloads stream to a **per-call** `<dest>.<pid>-<uuid>.part` and are renamed only after a verified transfer. Per-call, not a fixed `<dest>.part`, because both callers guard only with `existsSync(destPath)` — two concurrent downloads of one artifact (two `quickchr start`s, parallel tests) would otherwise interleave writes into one file, publish the corrupt result, and delete each other's in-flight file. The unique suffix removes the collision without deduplicating the work; coalescing concurrent downloads needs a lock at both call sites and is a larger change.

    Verification is two checks, because either alone leaves a hole: bytes received must equal `content-length` **when one was sent**, and a **zero-byte body is always a failure** regardless of framing. The second exists because Bun's fetch hands back an *unknown-length* response for a malformed `content-length` — measured against a raw stub, `4096.5` and `-5` are passed through as headers but deliver 0 bytes, while a blank value is stripped to `null` — and an unknown-length response has no length to verify against. Without it the empty file would be renamed into the cache and served as a complete artifact forever. No artifact quickchr downloads is empty, so this costs nothing. Both callers gate on `existsSync(zipPath)`, so a truncated file left at the destination would be served as a complete cached artifact forever. Resuming with a `Range` request would be better than either deadline (MikroTik sends `accept-ranges: bytes`) and is deliberately out of scope — this decision bounds and classifies a transfer, it does not change the transport. Covered by `test/unit/download.test.ts`. → [#116](https://github.com/tikoci/quickchr/issues/116)

    ⚠️ **Testing note.** `Bun.serve` **drops an explicit `content-length` when the body is a `ReadableStream`** and frames the response `transfer-encoding: chunked`, so a stub built on it cannot exercise the size-derived budget at all — every response looks unknown-length. The anchor tests use a raw `Bun.listen` HTTP stub for that reason.

12. **Two locks, one primitive** (`src/lib/lock.ts`; #140, #181, #180).
    - **Machine lock** — `machines/<name>/.lock/`, so it goes with the machine. One mutex for every lifecycle operation: `add`, `start`, relaunch, `setDeviceMode`, `stop`, `clean`, `remove`, orphan removal. It was `.start-lock` and taken only by starts, so `stop`/`clean`/`remove` raced every relaunch. For one release a live `.start-lock` is still honoured; a dead one is ignored, not deleted.
    - **Allocation lock** — `<dataDir>/.allocate.lock/`, held across read → probe → claim when a machine is created. Without it two creations probe the same free ports and pick the same block. The claim itself has to outlive the lock, because `start()` persists `machine.json` only after the download and the spawn, so the creator's machine lock carries `{ portBase, macs }` as a reservation and `listReservations()` reads it. A reservation ends with its lock, and dies with a crashed creator's pid.
    - **A new QEMU is recorded at once.** `spawnCheckedQemu()` saves the machine as running with its pid, marked `launching`, before the 1.5 s startup check. A `start` interrupted during the check used to leave a VM that `stop` and `remove` reported as gone (#480). If that QEMU doesn't stay, or the caller's own save fails, the previous record and login are put back; if even that fails, a warning says how to clear the record. While the launcher holds the lock, a second `start` of a `launching` machine gets `MACHINE_LOCKED` rather than a handle to a QEMU that may still be stopped.
    - **A QEMU the record misses.** For a machine with a readable record, `stop`, `shutdown`, `clean`, `remove` and the `--all` sweeps also look for a live QEMU it doesn't name (`liveQemuFor()`), as an interrupted start of 0.10.0 or older leaves. They signal it only if it is a `qemu-system-*` bound to that machine's `monitor.sock`, and otherwise refuse with `MACHINE_RUNNING`. `list` doesn't look, so it shows such a machine as stopped.
    - **Who waits.** `stop`/`clean`/`remove` wait, bounded by the machine's boot budget, so a `stop` issued during a `start` runs after it. A second `start`, `setDeviceMode` and orphan removal fail fast with `MACHINE_LOCKED`: waiting would only boot the machine twice, or wait out a create that proves the directory is not an orphan. Nobody waits for a `foreground` holder, which keeps the lock until its VM exits. `remove` has no override for a live holder: deleting a directory under a live spawn is the bug the lock exists to prevent. A broken machine has no live holder, so the lock never blocks clearing it.
    - **Not reentrant.** Two async operations in one process conflict as much as two processes do, so a lock held by this pid counts as held. Code inside a locked operation calls `stopUnderLock()`/`removeUnderLock()`/`cleanUnderLock()`, never the public `ChrInstance` methods.
    - **State is re-read under the lock.** A handle's snapshot predates whatever the previous holder did, and a stale `state.pid` is a process that has exited or one the OS has reused.
    - **An append-only log, so nothing is deleted from under a holder.** A lock is a directory of numbered records, and the highest decides the state: a live holder means held; a released marker, a dead holder's record or nothing means free. Acquiring creates record top+1 with `link()`, so exactly one contender wins and the file never exists half-written. Releasing appends a released marker, and records below the top are collected. A claim stands only if nothing higher exists and its predecessor is still there, which turns away a contender that slept through other claims, or through a remove and re-create of the machine.
    - **Why not delete a stale lock?** A path has no compare-and-delete. Every deleting recovery tried here had a window between judging a holder dead and deleting its file, in which a successor could be installed and then deleted: rename-aside-and-compare, then a reap guard recovered by age. The Codex review of #190 reproduced both. Taking over a dead holder is now just claiming the next number. A cross-process stress run (6 processes, 360 critical sections, about 15% simulated crashes taken over mid-run) showed no overlap.
    - **Records are named for the lock's incarnation, so a log can be deleted.** A machine's lock lives in `machines/<name>/` and goes with it. A machine can be removed and created again under the same name while some process is paused holding paths into the old lock, so every record is named `<id>.<gen>`, with an id published once per lock directory. A stale process cannot reach the new incarnation's records: not with a claim, a collect, a rejected-claim cleanup or a released marker. Codex reproduced two such cases while records were named by number alone: a claim matching the new record 1, and a collect run after the released marker that deleted the new holder's record. Before that, the logs were briefly pushed out to a never-deleted `locks/<name>/`, which kept a file for every name ever used.
    - **A claim stands only on what it judged, and a holder cleans up while it still holds.** After creating its record, a claimer checks three things: nothing higher exists, its predecessor is byte-for-byte the record it judged free, and its id is still the directory's incarnation. Release collects old records *before* publishing its marker, because from that moment it is no longer the holder and nothing may be deleted by path. A released lock therefore keeps two records: the last holder's record and its marker.
    - **`remove()` renames, then deletes, with no in-place fallback.** `removeMachine()` moves `machines/<name>/` to `<dataDir>/.removing/` in one step before deleting it. A recursive delete in place has a window where `.lock/` is gone but the directory is not, and a waiter or same-named create could take a fresh lock in a directory being deleted. A rename that fails is retried for about 2 s, which covers a scanner holding a handle on Windows. After that, `remove` fails with `STATE_ERROR` and leaves the directory in place, rather than falling back to the unsafe delete (Codex review of #190). Once the rename succeeds the name is free, so a failed delete only warns, giving the staged path. Each removal sweeps `.removing/` for entries left by a delete that failed or a process that stopped after its rename, skipping any whose pid is still alive in another process. A waiter never re-creates a removed machine's directory, because the lock directory is created with a non-recursive `mkdir`: it gets `MACHINE_NOT_FOUND`. `assertSameMachine()` catches one that waited out a remove and re-create.
    - **Unreadable means held.** A record or legacy `.start-lock` that cannot be read, or that does not parse and is younger than 500 ms, blocks. It is never treated as absent.

13. **The package ships source, so its tsconfig is its consumers' tsconfig** (#285). quickchr publishes `src/*.ts` (`types` and `exports` point at `src/index.ts`), as the house rule for Bun-only packages says (tikoci-toolchain). A consumer's `tsc` therefore checks quickchr's implementation under the *consumer's* flags. `skipLibCheck` skips only `.d.ts` files, so it does not help. tzsp-sniff, on the house tsconfig, hit 84 errors from `exactOptionalPropertyTypes` alone, while quickchr's own `tsc` was clean because quickchr did not set that flag.
    - **Decided: adopt the house tsconfig (tikoci-linting's template), not ship `.d.ts`.** Emitting declarations was measured and works: TS 7.0.2 emits them, and a consumer then reported 0 errors under every flag set tried: the house set plus `noPropertyAccessFromIndexSignature`, `noUnusedLocals` and `isolatedModules`, with `skipLibCheck: false`, under both `bundler` and `NodeNext` resolution. But it adds a build step and goes against the house rule, and every tikoci consumer is on the house tsconfig anyway. Revisit if a consumer outside the house, with stricter flags, needs quickchr.
    - **Widen, don't omit.** The `exactOptionalPropertyTypes` fixes widen the optional property to `x?: T | undefined`. They do not change the value to leave the key out. Widening is type-only and matches what quickchr accepted before the flag. Leaving a key out changes behaviour: `{ ...defaults, ...{ timeout: undefined } }` overwrites the default today, and omitting the key would keep it. For public option types, widening also lets strict callers forward a possibly-`undefined` value. Narrowing a property back to `x?: T` is fine where its call sites are read.
    - **`bun run lint:consumer` holds the line** (`scripts/check-consumer-types.ts`). It packs the package as `npm publish` would, installs the tarball into a throwaway consumer whose tsconfig is a **copy** of the house template, and type-checks an import of the public entry point. The copy is deliberate: loosening quickchr's own tsconfig passes quickchr's `tsc` but fails this check, which is how #285 went unnoticed. The copy is refreshed by hand when the house template changes; nothing yet compares it with the upstream template, so a stricter house flag would go unnoticed until then.
14. **No NIC option ROM on new machines, and no flag to bring it back** (#327). New machines record `nicOptionRom: false`, and `buildQemuArgs()` emits `-global virtio-net-pci.romfile=` before the NICs, so no NIC loads QEMU's iPXE `efi-virtio.rom`. That ROM was the only reason `ipxe-qemu` was a required package (QEMU exits with `failed to find romfile "efi-virtio.rom"` without it), and on x86 SeaBIOS it was the only network boot entry. CHR boots from disk, so the ROM only ever ran after a disk failed.
    - **A `-global`, not a per-device `romfile=`.** It also covers a NIC added with `--qemu-arg` as `virtio-net-pci` or `-nic …,model=virtio`. The `virtio-net-pci-transitional`/`-non-transitional` variants are separate QEMU types: they ignore it and still load the ROM, so give them their own `romfile=`. The later of two `-global`s wins (measured, QEMU 11.1.2). So `--qemu-arg=-global --qemu-arg=virtio-net-pci.romfile=efi-virtio.rom` puts the ROM back. That's why the `--allow-pxe` flag #327 proposed was not built: nothing in quickchr would use it (netinstall was declined, #396), and the escape hatch already exists.
    - **Older machines keep the ROM.** A VM snapshot taken with the ROM fails to load without it: `Unknown ramblock "0000:00:02.0/virtio-net-pci.rom", cannot accept migration` (measured, QEMU 11.1.2). The same rule as `pciLayout`: a machine with no `nicOptionRom` keeps its argv for its lifetime and still needs `ipxe-qemu`. Recreate it to drop the ROM. The same holds within a new machine: a snapshot saved while a `--qemu-arg` restored the ROM loads only with that override in place. `loadvm` reports that mismatch on its second line, which the snapshot code missed until `monitorReportedError()` (channels.ts) checked every line.
    - **No EDK2 `opt/org.tianocore/*PXESupport` switches on arm64.** The ROM never mattered there: EDK2 uses its own VirtioNetDxe, and its network stack needs `EFI_RNG_PROTOCOL`, which TCG's `-cpu cortex-a710` doesn't provide (#329). Measured with Arch EDK2 202608 and a blank disk: under `cortex-a710` it reaches "No bootable option" with no network attempt. Under `-cpu max` it runs PXEv4, PXEv6, HTTPv4 and HTTPv6 even with `romfile=` empty. The switches would remove only the PXE entries, not HTTP boot. Revisit if quickchr ever picks an RNG-capable arm64 CPU (`max`, `neoverse-n2`/`-v1`, maybe `-cpu host` on KVM).
    - **What it saves in practice.** Ubuntu's `qemu-system-x86` hard-depends on `ipxe-qemu`, so x86 hosts get it anyway. The saving is on arm64-only Linux installs (`qemu-system-arm` only recommends it), and one fewer package to list.

## Port Layout

| Offset | Service    | Guest Port |
|--------|------------|------------|
| +0     | HTTP/REST  | 80         |
| +1     | HTTPS      | 443        |
| +2     | SSH        | 22         |
| +3     | API        | 8728       |
| +4     | API-SSL    | 8729       |
| +5     | WinBox     | 8291       |
| +6     | *reserved* — QEMU monitor (TCP on Windows) | — |
| +7     | *reserved* — QEMU serial (TCP on Windows)  | — |
| +8     | *reserved* — QEMU QGA (TCP on Windows)     | — |
| +9     | First auto-placed extra forward | as given |

**+6..+8 are reserved on every OS** (#57, #407). On Windows the monitor, serial and QGA channels use TCP localhost there (Winsock can't bind `\\.\pipe\` paths). On Linux and macOS they use Unix sockets and the three ports are never bound — but they are never handed out either, so a machine's layout does not depend on the host it was made on. `IPC_BLOCK_OFFSETS` in `types.ts` is the single source for both the QEMU args and `channelEndpoint()`.

**Auto-placed extras** (`--forward` / `extraPorts` with no host port) take +9, then a **second whole block** at +0..+5 and +9, then a third, and so on (`autoExtraHosts()`, `EXTRA_BLOCK_OFFSETS`). +6..+8 stay unused in an extra block too, although QEMU binds nothing there, so every block a machine holds has the same layout. Extras with an explicit host take no slot. A machine's further blocks are saved as `MachineState.extraPortBases` (absent when it has none) and carried in the creation's lock reservation, so the registry, the receive-slot checks and the next allocation treat them exactly like a `portBase`. `remove` frees them with the machine directory. An explicit host on +6..+8 of any block the machine holds, or on one of its auto slots, is a `PORT_CONFLICT`. Ports are persisted at creation and never rebuilt, so existing machines keep their old `+6+i` extras.

### Allocation rationale

Implemented in [#407](https://github.com/tikoci/quickchr/issues/407) (0.9). The persisted port contract changed there; existing machines keep their saved blocks and ports.

1. **Where blocks come from (#56, decided 2026-11-21).** 9100 collided with JetDirect/PDL (printers) and trained agents to memorize "quickchr = 9100 for REST", which only held for the *first* instance. New machines now scan `PORT_BLOCK_RANGES` in order — 8810–8872, 8504–8553, 8616–8664, 9451–9499, 9763–9799, 9701–9746, 6717–6766 — taking whole 10-port blocks only (`candidatePortBases()`), then the overflow range 10000–32759 upward. Two ranges are deliberately excluded: 5915–5962 is QEMU's own VNC range (`-vnc :N` = 5900+N), and 98xx is reserved for tikoci `/app` container ports (rosetta 9803, app-t3code 9804). A candidate that overlaps a used block (legacy 9100-range bases and explicit ones need not be aligned) or holds a reserved port is skipped **without a probe**; only probed blocks count against `PORT_PROBE_BUDGET` (40 distinct blocks per allocation, free or busy, primary and extra blocks together; live results are cached, so an extra-block search does not re-probe or re-charge a block the primary search already tried). On Windows the primary probe also covers +6..+8, which QEMU binds there. A fixed TCP forward is probed once up front and named if busy, and no block (primary or extra) is chosen that holds a fixed forward's host. Repeated forward names are resolved once (`resolveExtraPorts()`, last wins) before slots are counted, validated or probed, and a built-in service replaced by a same-named forward is not probed at its offset. An explicit `portBase` skips the primary-block and fixed-forward probes, as before; extra blocks it needs are still searched and probed. Windows reserves ports in roughly 100-port chunks (Hyper-V, WSL, Docker), ten blocks each, so two busy chunks still leave half the budget. `PORT_CONFLICT` comes only when the budget or the overflow range runs out, and the message suggests an explicit `portBase`. **Known gap:** the live probe is a loopback *connect* (chosen for macOS `SO_REUSEADDR` semantics, see `isPortAvailable`), and nothing listens in a Windows *excluded* range, so such a block passes the probe and QEMU's `hostfwd` bind fails at launch. #56 assumed a bind probe there; a Windows-only bind check is [#415](https://github.com/tikoci/quickchr/issues/415).
2. **Layout inside a block (#57, decided 2026-12-04).** Keep base-10 blocks with +6..+8 reserved everywhere, one extra at +9, more in further whole blocks (above). Receive slots stay out of the extras pool. **Not `-chardev pipe`:** a Windows spike (2026-11-21, `test/lab/windows-pipe-chardev/REPORT.md`) found QEMU's pipe chardev serves one client per VM lifetime (0/50 reconnects on monitor, serial and QGA) and holds startup until every pipe has a client — `win_chr_pipe_init()` creates one instance and never re-arms it. **Not AF_UNIX on Windows:** socket files (`-chardev socket,path=…`) do work there, 50/50 reconnects for monitor and serial ([run 45220066588](https://github.com/tikoci/quickchr/actions/runs/45220066588)), but the usable path is 107 bytes and the default data-dir layout fits only short user + machine names. Making them fit would take Windows-only path logic (a short hashed directory, or refusing long names), testable only in CI. Windows is TCG-only with no local testing commitment (*Platform Support*), so one uniform layout wins over four extras. Before #407 an auto extra took +6 and, on Windows, lost to QEMU's monitor socket (`test/integration/forward-cli.test.ts` records what answered).

### Receive slots (guest→host, #299)

A **receive slot** is a per-machine named port for traffic the guest sends to the host (TZSP, syslog, NetFlow): the guest sends to `10.0.2.2:N`, SLIRP delivers it to host `127.0.0.1:N`. Decisions:

- **The port is the label.** SLIRP rewrites the source to `127.0.0.1:<ephemeral>`, RouterOS TZSP has no sensor ID, and QEMU `guestfwd` is TCP-only, so one port per machine, unique across quickchr, is the only general way to tell machines apart.
- **Separate from forwards.** Stored as `MachineState.receivePorts`, never in `ports`/`extraPorts`: `buildHostfwdString` would otherwise emit a `hostfwd` for it, and `PortMapping.guest` has no meaning. Because there is no QEMU side, a slot can be added or removed on a running machine (contrast #141).
- **Not in the block, for now.** Ports are explicit or registry defaults (`WELL_KNOWN_RECEIVE_PORTS`, kept apart from `WELL_KNOWN_GUEST_PORTS` so `--forward tzsp` cannot mean the wrong direction). The block has no spare offset (+6..+8 are reserved, +9 is the first auto extra), and receive slots will **not** draw from the extras pool (decided on #57): with one extra slot per block, they would mostly spill into a second block. Registry defaults below 1024 are replaced by an unprivileged stand-in (syslog → 5514) so a listener needs no root; `snmp-trap` is absent because RouterOS has no trap-port setting.
- **Collisions** are checked against every machine's port blocks (whole blocks, so the reserved +6..+8 and any extra block are covered), forwards and receive ports, and against in-flight creations: the lock reservation carries the resolved forward hosts and receive ports. Reservations are read **before** `machine.json` — a creation saves before it releases its reservation, so it cannot be missed in both — and `saveMachine()` writes a uniquely named, exclusively created temp file and renames it, so a reader never sees a truncated file; the replacement keeps the old file's mode (and owner, when root saves), and a failed write or rename removes the temp file (a Windows rename refused by a scanner holding the file is retried by `renameWithRetry` for ~1.6 s, then the save fails with `STATE_ERROR` and leaves the old file — never an in-place write, which could publish a partial record the allocator would skip). An explicit `portBase` is checked offset by offset (all ten) against held ports. Blocks ruled out by a reservation do not count against the allocator's live-probe budget. Auto extras past +9 get their own block, which goes through the same checks. Explicit forwards are checked against other machines' whole blocks. The block allocator skips a block containing any reserved port, mapped or not; an explicit `portBase` or fixed forward that clashes is a `PORT_CONFLICT`. A clash names the next free port. A change (removals + additions) is validated and saved once, under the machine lock then the allocation lock — creation takes them in the other order but never waits on an existing machine's lock, so this cannot deadlock. The change re-reads `machine.json` after the allocation-lock wait and replaces only `receivePorts`; `license()` runs entirely under the machine lock (renew, verification and record), so neither overwrites the other and a `clean` cannot reset the disk between the guest's verification and the record. Because a save can now fail (`STATE_ERROR`), the first save after a spawn stops the new QEMU on failure (`saveSpawnedState()`), and a status refresh treats its save as best effort.
- **Status refreshes patch, not rewrite.** `list`/`get` marking a dead QEMU stopped take the machine lock fail-fast, re-read `machine.json` and change only `status`/`pid`/`frozen`/`paused` (`markMachineStopped()`); if another operation holds the lock they skip the write (the holder saves its own state). In turn `acquireLockNow` waits up to 2 s for a `status` holder instead of failing a `start` that races a `list`. So they cannot write back a stale record over a receive change. `set --qemu-arg` still rewrites the whole record without the lock (stopped machines only; pre-existing).

Current consumers are all first-party tikoci projects (centrs, donny, restraml), so a port-scheme migration can be coordinated across them — but `@tikoci/quickchr` is published and public, so a change to the persisted port contract still needs an issue, a CHANGELOG/docs note, and (for the `ChrInstance`/`StartOptions` surface) a deprecation/migration path, not a silent break.

## Storage Layout

```text
~/.local/share/quickchr/
├── cache/                     # Downloaded images
│   ├── chr-7.22.1.img.zip
│   ├── chr-7.22.1.img
│   └── ...
├── machines/
│   └── 7.22.1-arm64-1/
│       ├── machine.json       # Config + state
│       ├── boot.qcow2         # Boot disk, qcow2 — or disk.img when raw (see below)
│       ├── disk<N>.qcow2      # Extra disks
│       ├── efi-vars.qcow2     # UEFI vars (arm64; qcow2 so savevm works — #31)
│       ├── monitor.sock       # QEMU monitor
│       ├── serial.sock        # Serial console
│       ├── qga.sock           # QGA (x86 only)
│       ├── qemu.pid           # PID file
│       ├── qemu.log           # Output log
│       └── serial.log         # Serial console tee (only with QUICKCHR_SERIAL_LOG=1)
└── failures/                  # Boot-failure reports (see below)
    └── boot-failure-<machine>-<iso8601>.json
```

**One boot disk per machine.** A raw machine boots `disk.img`, a copy of the cached
image. A qcow2 machine boots `boot.qcow2`, converted straight from the cached image
into a `.tmp` file, checked to be a standalone qcow2 (no backing file), then renamed
into place. Machines created before 0.5.1 also kept the raw `disk.img` the qcow2 came
from: a full-size copy (128 MiB x86) that nothing reads. Restart no longer requires it
(#200). `clean` removes it, and nothing else deletes it implicitly (#199). The shared
cache image stays: `clean` and a failed first boot's rollback rebuild from it.

A missing disk is rebuilt only while the machine has never booted. A booted machine's
disks hold guest state, so a missing `boot.qcow2`, `disk.img` or extra disk is
`MACHINE_NOT_FOUND`, never a silent rebuild from factory. The way out is to restore the
file or run `quickchr clean`.

**Storage admission (#199).** An operation that writes new data (creating a machine,
an image or package download) is admitted when **each filesystem it writes to** has
`estimate + storage-reserve` free there. It replaced a flat 10 GiB floor that refused
small hosts which had room. The operation's writes are parts with paths (boot disk →
`machines/`, downloads → the cache it writes to), grouped by `stat().dev`. The estimate
is a per-stage constant (`STORAGE_ESTIMATES` in `storage.ts`), rounded up from one
host's measurements and written down there. The reserve (default 2 GiB) absorbs the
estimate's error and keeps the host usable. Restart is never gated. Virtual disk
capacity is not charged: a sparse disk's growth is the guest's, after admission.

Under pressure, eligible cache entries are evicted, but only from a cache on the short
filesystem, and only when everything eligible could cover the gap. Free space is then
**measured again**, in passes, until the measurement admits or nothing more can be
evicted. Logical sizes are not proof of room (sparse files, APFS clones).

**Coordination** (`storage-lease.ts`, after Codex's review of #203 reproduced both
races). One data-dir lock, held for milliseconds: a check-and-record, or an eviction
pass. Under it, an operation records a **lease** naming the cache entries it is about
to read (pins) and the bytes it is about to write, per filesystem. Admission subtracts
other live leases' bytes from measured free space, so two creators cannot spend the
same bytes. Eviction skips pinned entries. A pin is recorded before the reader checks
the entry exists, so an eviction either sees it or has already finished, and then the
reader fetches the entry again. A create's lease lasts until its `machine.json` is
saved, which protects the image from then on. A download's lease lasts the download.
A dead pid's lease is ignored and deleted. A create's own downloads are checked up
front, so it refuses early, but are reserved only by the download itself, so they are
not counted twice. Automatic eviction also skips anything used in the last 30
minutes (a cache hit bumps its mtime). That rule is not what protects a reader; pins
are. It spares what a finished `cache add` fetched for a later process.

The cache cap (`cache-max-size`) is retention, separate from admission. It counts
images, package archives with their extractions (one entry: the extraction is only a
hit while its archive exists) and interrupted downloads. Files quickchr did not write
are reported and never deleted. A failed delete is reported as failed, not freed.

**Global settings** live separately, under the XDG **config** tier (not the data tree
above): `~/.config/quickchr/quickchr.env`, dotenv-style (`QUICKCHR_KEY=value` lines).
Managed via `quickchr settings get|set|print|reset`. Precedence per key: CLI flag >
`QUICKCHR_<KEY>` env var > `quickchr.env` > built-in default. The 7 managed keys:
`default-channel`, `default-arch`, `accel`, `cache-max-size`, `storage-reserve`,
`timeout-extra`, `secure-login`.
See MANUAL.md's CLI reference and environment-variables sections for the full surface.

## Platform Support

| Platform               | x86 CHR | arm64 CHR | Notes |
|------------------------|---------|-----------|-------|
| macOS x86_64           | HVF     | TCG       | Intel Mac |
| macOS arm64 (native)   | TCG     | TCG¹     | Apple Silicon, bun is arm64 |
| macOS arm64 (Rosetta)  | TCG     | TCG¹     | Apple Silicon, bun reports x86_64 |
| Linux x86_64           | KVM     | TCG       | KVM requires `/dev/kvm` writable |
| Linux aarch64          | TCG     | KVM       | x86 TCG on arm64 Linux |
| Windows x86_64         | TCG     | TCG       | TCG only; no WHPX path² |

¹ arm64 CHR is forced to **TCG on every Apple Silicon generation**: the image's required userspace is 32-bit ARM and Apple CPUs implement no AArch32, so an HVF guest panics at init (see Design Decisions #10). x86 CHR also uses TCG because HVF cannot virtualize x86 on an arm64 host. Override with `--accel hvf` to test a future AArch64-only image.

² **Windows is TCG-only by decision** (2026-12-04, #399). quickchr has no `whpx` accelerator. GitHub-hosted Windows runners don't expose WHPX, so it couldn't be tested in CI, and the project doesn't commit to testing Windows on local machines or extra runners. Revisit only if hosted runners gain WHPX.

**Acceleration detection** (`detectAccel`):
- An explicit override (`--accel` flag > `QUICKCHR_ACCEL` env > `accel` in `quickchr.env`) short-circuits detection entirely; `auto` (the default) runs the checks below.
- macOS: checks `kern.hv_support` via sysctl. Intel x86 guests get HVF; **all guests on Apple Silicon get TCG** — x86 because HVF cannot virtualize across architectures, arm64 because the CHR image needs AArch32 (Design Decisions #10). An x64 (Rosetta) process identifies the physical Apple Silicon host via `/usr/sbin/sysctl -n hw.optional.arm64`, which is 1 on Apple Silicon even under translation. Not `sysctl.proc_translated`: that describes the `sysctl` child, which macOS may launch natively (#293).
- Linux: checks `/dev/kvm` writability.
- Falling back to TCG is safe but can be significantly slower; measure with the
  target host, guest architecture, and RouterOS version.

## CI System

**Workflows**: `.github/workflows/{ci,main,sweep,integration,release,ros-versions,lint-powershell}.yml`.
Full artifact map, dispatch recipes, and failure-diagnosis guide live in
`.github/instructions/ci.instructions.md` — this section is the high-level rationale only.

**The toolchain is part of the repository (#148).** `.bun-version` pins the exact Bun that
CI, integration and release all install, enforced by `scripts/check-bun-pin.ts` in
`bun run check`. Before this, `setup-bun` was called with no version anywhere, so the tested
runtime could change between two identical commits — and did: a six-week gap with no `ci.yml`
runs spanned the Bun 1.4.0 release, and the next PR inherited a 1.3.14 → 1.4.2 jump as if it
were its own regression. Anything that can turn the build red is a dependency and belongs in
a reviewable diff; "whatever is newest at run time" is not a version. The same
`.bun-version` file ships in the npm package so `doctor` can name the tested
runtime and warn when the running Bun is older without duplicating the pin.

**The 2026-07 refactor (#29)** replaced the organically-grown scheme (integration on every
PR push, three parallel copies of the runner logic, `continue-on-error` green-washing)
with a layered design:

- **`ci.yml`** — fast PR/push gate (~3-5 min, no QEMU): lint ∥ unit+coverage ∥ Windows
  unit ∥ `Integration freshness` (PR-only, required). Integration left the PR path
  because a 25-minute CHR suite per PR push bought little signal per minute; the quality
  bar moved to main.
- **`main.yml`** — full integration suite + examples smoke (+ PowerShell lint) on
  linux/x86_64 + linux/aarch64 (KVM when available; hosted arm64 may fall back to TCG)
  on every push to `main`; examples are part of the
  default flow, not a weekly extra. The **freshness gate** (`scripts/ci-freshness.ts`) makes this honest:
  PRs merge only while the latest completed main run is green, so a red main visibly
  blocks everything instead of rotting in the Actions list. Since #397 the gate also reads
  the latest `ci.yml` run on `main`: a red fast gate on `main` once went unseen for six weeks
  because only `main.yml` was read. Superseded push runs cancel; cancelled runs carry no
  signal (the gate skips them). Cancelling is allowed only because `main.yml` is test-only:
  its `ci-data` push runs in the `main-metrics.yml` follower, which never cancels (#279,
  house rule `tikoci-ci`: data and history-writing jobs never cancel).
- **`sweep.yml`** — weekly sweep of the four `all` platforms (linux-x86, linux-arm64,
  macos-arm64, windows-x86) plus examples smoke. The sweep applies the integration
  smoke subset to windows-x86 to cap weekly cost. With `tcg-smoke: true`, that leg
  runs `anchor.test.ts`, `receive-ports.test.ts`, and `forward-cli.test.ts`.
  macos-x86 is **explicit-dispatch only** (#305) as GitHub retires its Intel runners.
  Select it in an `integration.yml` dispatch with `-f platforms=macos-x86`.
  The sweep runs separately from `main.yml` so its failures remain visible without
  blocking PRs. A manual `integration.yml` dispatch with `platforms=all` runs the
  full suite on the four members by default. The smoke subset is opt-in.
- **`integration.yml`** — the single reusable integration unit (`workflow_call` +
  `workflow_dispatch`). A plan job resolves **`platforms` × `routeros-targets`** (both
  comma lists; `gating`/`all` platform aliases) into one cross-OS matrix — one dispatch
  can cover e.g. gating platforms × three RouterOS versions, no wrapper jobs or repeat
  dispatches. `test-filter` narrows; `run-examples` defaults ON. Each runner boots its
  native CHR arch — `detectAccel()` picks KVM/HVF/TCG. Agents dispatch this to ground
  platform hypotheses without waiting for a PR cycle.
- **`release.yml`** — one-click publish from committed release state: freshness gate
  (no suite re-run — main is kept continuously release-able) + `package.json` version
  with a matching non-empty CHANGELOG section → tag + GitHub Release + `npm publish
  --provenance` under the dispatch-time `npm-tag` (default `next`; promoted to `latest`
  after QA — not derived from the version number; a `latest` release is also tagged
  `next`, since there is no separately maintained pre-release line and `next` must not
  point at something older than `latest`). CI never bumps versions or pushes
  to protected `main`.
- **`ros-versions.yml`** — daily: new RouterOS versions (per channel) with no linux-x86
  record in `ci-data/tested-versions.json` ride the `routeros-targets` matrix of a
  single integration dispatch.

**Metrics as byproduct (#30)**: the library appends every successful boot to
`<dataDir>/boot-log.ndjson` (and stamps `lastAccel`/`lastBootMs` into machine.json);
integration jobs assemble that + per-file timing into `metrics.ndjson`
(`scripts/ci-metrics.ts`); collect-metrics callers push per-run files + the
`tested-versions.json` rollup to the orphan **`ci-data`** branch. Never a second test
run; never affects pass/fail — the aggregate job is best-effort by contract (fold/push
failures warn and stay green, because a red there would trip the PR freshness gate over
side-band data). A full run marks exactly **its target's resolved version** tested —
never every version it happened to boot (upgrade/pinned-channel tests boot others
incidentally; crediting those suppressed the scheduler for versions no full suite ever
targeted). The per-run files are the source of truth; `ci-metrics refold` rebuilds the
rollup after fold-logic changes.

**What survives losing a runner (#76, #77)**: measured on run
[30665449265](https://github.com/tikoci/quickchr/actions/runs/30665449265), whose three
`macos-x86` legs stopped communicating mid-suite. This is the constraint every
lost-runner instrument has to be designed around, so it is recorded rather than
re-derived:

| Evidence | Survives? |
| --- | --- |
| Uploaded artifacts | **No** — `if: always()` steps never run |
| The archived job log | **No** — the blob returns `BlobNotFound`, even though a *normally failing* leg in the same run keeps its full log. Failure preserves the log; runner loss destroys it |
| The jobs API step ledger | **Yes** — the test step stays `in_progress` with a start time, later steps `pending`, and the job carries a `completed_at` |
| A check run PATCHed during the leg | **Yes** — it is server-side the moment it is written, and stays un-closed |

So a progress marker has to be *pushed out of the runner as it goes*; nothing collected
at the end can work. That is what `ci-leg-checkpoint.ts` (per-file check-run updates) and
`ci-leg-ledger.ts` (planned-vs-completed reconciliation into `ci-data/attempted-legs.json`)
implement. The ledger is a **separate file from `tested-versions.json` by decision**: the
version scheduler reads that file as a presence test, so recording an aborted run there
would make the version look tested and silently stop rescheduling it.

The same run also pins down #76's shape: the three legs died **62.0 / 64.1 / 65.0 minutes
into their own jobs**, staggered with their own start times across 14 minutes of
wall-clock. So the boundary is per-job elapsed, not a shared external event and not a
round 60-minute constant. Read `completed_at` as an **upper bound** on the wedge — it is
when the service gave up on a silent runner, and the interval between the runner going
quiet and that verdict is uncharacterized.

**Merge policy**: squash-only, PR title → main commit subject (write PR titles as
conventional commits), PR body → commit body, branches auto-delete. Review threads must
be resolved before merge (`required_conversation_resolution`) and automated reviews must
have actually posted — see CONTRIBUTING.md "Pull Requests & Merging".

**Coverage**: `unit-tests` parses `bun test --coverage` output and compares against thresholds
(default 75% functions, 60% lines). Failures emit `::warning::` annotations but do NOT block
merges (`continue-on-error: true`). Thresholds are overridable via dispatch inputs
`min-funcs` / `min-lines`.

**Artifacts**:
- `coverage-report` — full per-file coverage table (14 days)
- `{integration|main|sweep}-logs-<platform>` — bun test output + timing + metrics.ndjson +
  machine.json + qemu.log (7 days); durable timing lives on the `ci-data` branch

### Boot-Failure Forensics (`src/lib/diagnostics.ts`)

Discovered constraint from the `ci:slow-platform-flake` series (#76 #79 #80 #91):
**a failure that cleans up after itself is unfixable.** Both `BOOT_TIMEOUT` paths
used to `stop()` + `remove()` the machine and embed `qemu.log.slice(-1200)`, which
on every recorded CI failure contained nothing but the cleanup SIGTERM. Four rules
came out of that:

1. **`waitForBoot()` classifies, it does not just return `false`.** A boot that
   never becomes REST-ready is several different bugs wearing the same error:
   `refused` = QEMU never bound the port (host-side); `probe-timeout` = it bound
   and nothing behind it answered (guest-side); `reset`/`wrong-body` = the guest
   answered and RouterOS is still settling (the #69 shape). Collapsing all of
   them to a boolean is why #79 stayed open across two full CI runs. The tally
   rides on an optional `BootProbeStats` out-param, so normal boots pay nothing.

   **Do not read a live host port as "the guest is up."** Under the default
   `user` (slirp) network mode QEMU's hostfwd `listen()`s for the process's whole
   lifetime and accepts before it tries to reach the guest. Verified locally
   (2026-07-27) by starting CHR with `mem: 32`: 72/72 probes `probe-timeout`,
   `hostfwd: accepting`, `info status: running`, empty `serial.log`. So
   `refused` is much rarer than intuition suggests, and `probe-timeout` — not
   `refused` — is the ordinary signature of a guest that never booted.

2. **The report is written outside the machine directory**, to
   `<dataDir>/failures/`. Every integration test wraps its body in
   `finally { cleanupMachine(name) }` → `remove()`, which deletes the machine
   dir. A report written next to `qemu.log` is gone before CI can upload it,
   *regardless* of `QUICKCHR_PRESERVE_ON_FAILURE`. The report therefore embeds
   log contents rather than pointing at them, and stands alone.

3. **`QUICKCHR_SERIAL_LOG=1` is opt-in, and must stay opt-in.** It adds
   `logfile=` to the serial chardev, which is the only way to see what RouterOS
   printed on a boot that never reaches REST — the socket chardev keeps no
   history, so connecting *after* the failure shows nothing. But serial-console
   provisioning types the generated user password in cleartext, so the log is
   secret-bearing. CI turns it on because CI passwords are per-run throwaways.

4. **Timeouts report where they stalled.** `monitorCommand()` records
   connect → first byte → prompt → command written → response first byte, and
   renders them into the timeout message. "Monitor command timed out" alone
   cannot distinguish #80's hypotheses (monitor never greeted us vs. QEMU took
   the command and went quiet); the phase line can, at the cost of a few
   `Date.now()` calls on the success path.

Two more came out of #105/#106, once the reports above proved only *that* #79's
boot went silent:

5. **Evidence has to localize, so the capture is layered by invasiveness.**
   Host-side per-port classification from `info usernet` (read-only, always on)
   → read-only guest snapshot over the serial console, which stays reachable
   while REST is dead (on whenever a serial channel exists) → the counting-rule
   probe, which writes a mangle rule into the guest and is therefore opt-in via
   `QUICKCHR_DEEP_BOOT_DIAGNOSTICS=1` and skipped under
   `QUICKCHR_PRESERVE_ON_FAILURE=1`. Each layer answers a question the one
   before it cannot: `SYN_SENT` proves a silent drop but not *whose*; only a
   counter inside the guest separates "RouterOS dropped it" from "it never
   arrived". The RouterOS-side details (why mangle `passthrough` and not a
   filter `accept`, why conntrack cannot answer this) live in
   `provisioning.instructions.md`; the `info usernet` reading in
   `qemu.instructions.md`.

   The same secrecy rule as (3) applies one level up: guest payloads go to the
   JSON report, and only credential-free shapes — row counts, booleans, a
   verdict — reach the thrown error, which CI echoes into public job logs.

6. **A timeout that outlives the forensics is not optional.** Integration tests
   hardcoding `300_000` against a 480 s same-arch TCG budget meant bun killed
   the test before `waitForBoot()` gave up, so the capture above never ran —
   four #79 reproductions arrived bare for exactly this reason. Tests derive
   their timeout from `defaultBootTimeout()` plus `BOOT_FORENSICS_BUDGET_MS`
   (`test/integration/timeouts.ts`), and a unit test asserts the invariant
   across every arch/accel combination. Note this is alignment, not tuning: the
   4× same-arch TCG factor is still ~11× the measured 44 s worst case, and
   cutting it needs its own measurement of the package-install and device-mode
   paths (#106).

Corollary for CI cache keys: `actions/cache` only saves when the primary key
*missed*, so the concrete resolved RouterOS version belongs in the key (#91).
The writable owner must prefetch and verify a declared image-and-package
manifest before saving; saving opportunistic test byproducts makes a red or
lost suite permanently cold, while saving only images makes immutable entries
permanently package-incomplete. Acquisition is therefore a named pre-test step,
restore-key extras are reconciled away before save so auto-prune cannot evict
fixed fixtures later, and a manifest change bumps the cache-key generation.
Raw images must have in-bounds DOS partition extents; package directories are
published atomically with an exact filename/size manifest. Tests boot the same
concrete pin named by the immutable key rather than resolving the channel again
(#144).

7. **The boot probe can break the service it is waiting for.** `restGet()`
   implements its deadline as `req.destroy()` — a mid-flight TCP teardown. On
   its own that is harmless. But an aborted request **followed by a completed
   one** corrupts RouterOS `www`: the guest then resets incoming connections,
   and a surviving connection is answered with the status computed for the
   *aborted* request. An `admin:` probe carrying a valid empty password comes
   back `401`. `waitForBoot()` emits exactly that pattern — overrun a probe,
   then succeed on the next one 2 s later.

   Reproduced deterministically on RouterOS 7.21.5, x86/HVF **and** arm64
   cross-arch TCG, with `curl` in a separate process confirming it is
   guest-side rather than a Bun `node:http` artifact
   (`test/lab/www-abort-damage/`). Two consequences for design: a slow-but-alive
   REST layer must be **waited for** rather than aborted, and backing off after
   consecutive aborts matters because it is the abort/complete *alternation*,
   not the abort count, that does the damage. It also means a REST status
   received after any timeout in the same conversation cannot be trusted to
   belong to the request that received it — the #69 surface.

   Bounds, so this is not over-read: locally `www` recovers in 1.3–2.4 s, so the
   *permanent* wedge in #79's CI forensics is **not** reproduced, and neither is
   whatever made CI's very first probe exceed 3 s — locally a failed login
   answers in ~125 ms even at `cpu-load: 100`. Both remain open, and the entry
   point to the CI failure is still the unexplained one.

8. **Readiness is not the end of the evidence.** Items 1–7 all instrument a boot
   that never became REST-ready. #69 is the other shape: the machine boots, it
   passes `waitForBoot()`, and a *later* request is reset — so every instrument
   above was skipped and the failure arrived as one line of `ECONNRESET`.
   `captureRunningFailure()` (`quickchr.ts`) runs the same instrument set against
   a machine that is still up, and does not stop, remove, or otherwise touch it —
   the caller owns the lifecycle and may well keep testing against it.

   What that capture has to add is a `trigger` (`FailureTrigger` in
   `diagnostics.ts`): the failed operation, the error with its `code`/`errno`,
   `sinceReadyMs`, and the credential transition that preceded it. Without it the
   report is a healthy machine with no statement of what broke — a boot-failure
   report explains itself through `restProbe`, and here `restProbe` is null. The
   transition is **stated by the caller, never inferred**: the capture can see
   the auth header, but "who this request authenticates as" and "what just
   changed on the guest" are different facts, and only the caller knows the
   second. An absent field reads as "not recorded", which is true; a guessed one
   would send the next reader down a path nobody actually took.

   The two report kinds share one directory and one 20-file cap, which is why
   pruning orders by the timestamp *inside* the filename rather than by the
   filename: whole-name sort was chronological only while every report carried
   one prefix, and would now rank every `post-readiness-failure-` above every
   `boot-failure-`, deleting the newest of one kind to keep the oldest of the
   other.

   Building that capture surfaced a defect in the instrument it reuses. The
   guest snapshot's per-query budget was sized on the ~0.3 s cost of a command on
   an already-open console session, which left the **~11.4 s serial login**
   unbudgeted — and `bootFailureGuestExec()` then *divided* that budget across
   credential candidates, so no attempt could finish logging in. No credential was
   ever marked working, every later query repeated the same split, and the
   snapshot spent its full 60 s to report `consoleReachable: false` about a guest
   answering serial in 10 ms. It read as a broken console, which is why it went
   unnoticed on the boot path: there the guest usually *is* unreachable, so the
   wrong answer looked right. Queries now carry a login allowance until one of
   them answers (`GUEST_LOGIN_ALLOWANCE_MS`), with the per-candidate floor raised
   to the measured login cost; the 60 s snapshot budget and the 180 s forensics budget
   are unchanged, so no test timeout moves. Locally this took a capture from
   61.1 s / 0 of 7 queries to 14.4 s / 7 of 7.

   The general rule, since it is not obvious from the numbers: a console budget
   has two parts that differ by ~40×, and only one of them is a round-trip.
   `provisioning.instructions.md` has the phase-by-phase measurements.

   Test-side, the same finding forces a single REST client:
   `test/integration/chr-rest.ts` is the only way integration tests reach CHR.
   Tests previously used Bun `fetch()` and, in one file, a hand-rolled `node:http`
   copy of `restGet` — two extra connection-reuse policies that made "client or
   guest?" unanswerable on every reset. Collapsing them is **confound removal,
   not a fix**: run 30507484030 reset through `restGet` too, and
   `test/lab/bun-pool/` never reproduced the pooling bug it was built to catch.

## Design Principles

### Scope Boundary — QEMU Expert, Not Orchestrator

quickchr manages individual CHR instances. Multi-router topologies, test matrices, and workflow orchestration are **out of scope** for the CLI and library. Provide `examples/` as runnable scripts (a `bun run`-able `<name>.ts` plus `.sh`/`.ps1`/`.py` siblings; `grounding/` is the one `bun:test` reference) to inspire, but don't build a framework. The example convention lives in `.github/instructions/examples.instructions.md`; Python examples prefer `uv run` over a venv. Users (and their AI agents) compose quickchr instances into whatever topology they need — we give them reliable building blocks.

### Networking — Discover, Don't Configure

For advanced networking (TAP interfaces, bridges), quickchr **discovers and presents options** but does not manage OS-level network configuration. On Linux, TAP requires editing system files that vary by distro and network manager — that's the user's domain. quickchr will enumerate available interfaces, generate the correct QEMU flags, and link to tikoci docs for setup guides.

**Exception, macOS (#256):** quickchr now installs and manages one root network service
per vmnet network (`quickchr networks create`), because every vmnet mode needs root and
the Homebrew service it used to defer to kept breaking. See "Managed macOS networks"
below. Linux and Windows stay discover-only until #263 settles their equivalent.

#### SLiRP hostfwd — Why User-Mode Must Be ether1

QEMU SLiRP (`-netdev user`) hostfwd **requires** the guest to have an IP address (default `10.0.2.15`) on the SLiRP-connected interface. Without it, `hostfwd` accepts TCP connections on the host side (creating a half-open state) but the guest never receives data — HTTP requests hang until timeout.

RouterOS auto-creates a DHCP client only on ether1. SLiRP includes a DHCP server that assigns `10.0.2.15`. Therefore **SLiRP must be ether1** for zero-config provisioning. This is why `user` is always the first network in multi-NIC configurations.

Since #258, quickchr adds the clients for ether2+ itself; see "First-boot DHCP
clients and route distances" below. The grounding behind its order:

Grounding on Linux/KVM, CHR 7.25.2, QEMU 11.1.2
([lab](test/lab/dhcp-route/README.md)): changing ether1 from distance 1 to 100
and adding ether2 at 1 preserved the `10.0.2.15/24` lease and in-flight REST
and SSH connections in both step orders. Each order was repeated three times,
with 120 lease/address samples per session. Prefer **ether1 first, then the
new clients** to avoid the temporary equal-distance defaults. The observations
do not require a REST re-wait solely for the distance change; they do not rule
out events shorter than the 100 ms sampling interval.

The LAN default can be active without breaking hostfwd: its connections arrive
from `10.0.2.2`, and the connected `10.0.2.0/24` route on ether1 still handles
the replies. Guest-to-host HTTP via `10.0.2.2` also works. With no LAN lease,
the user default at 100 carries guest-initiated internet fetches. With a leased
LAN gateway that has no upstream, those fetches fail while management keeps
working: route distance alone does not detect an upstream outage or fail over
to SLiRP. Therefore **finish outbound provisioning (license/package work) before
enabling the preferred LAN clients**. A later lease can otherwise divert that
traffic onto a gateway with no internet. Fetches ground this routing rule;
actual license renewal and package installation were not exercised here.

**TCG hazard:** SLiRP half-open connections (TCP connect succeeds, data never flows) burn the full per-probe HTTP timeout in `waitForBoot`. Under cross-arch TCG where TCP round-trips are slow, this compounds badly. Lab: `test/lab/slirp-hostfwd/`.

#### First-boot DHCP clients and route distances (#258)

RouterOS's own client covers ether1 only, so quickchr adds the others as a
first-boot provisioning step (`dhcp-plan.ts` plans, `dhcp-client.ts` applies):

- **Who gets a client:** `shared`, `bridged`, `vmnet-shared`, `vmnet-bridged`
  automatically; `socket*` and `tap` only with `dhcp=on` (they are often plain L2
  links with no server). A route option (`route-distance=`, `default-route=`)
  implies `dhcp=on`, so asking for a route never needs a second option.
- **Distances follow NIC/PCI order** (#313): 1, 2, … among the NICs with a client.
  A `default-route=no` NIC keeps its position, so adding one never renumbers the
  others, and an explicit `route-distance=` replaces only its own number.
- **The user NIC moves to 100** when any other NIC has a client, and stays at
  RouterOS's default otherwise. 100 is above `MAX_NIC_COUNT` (16), so no position
  can tie with it; 10 would tie with the tenth NIC and form ECMP. The former
  distance-2 recipe kept SLiRP primary, the opposite of what a machine on a real
  LAN wants.
- **Computed at creation, persisted** on `NetworkConfig.dhcpClient`, like the MAC:
  a later rule change cannot renumber an existing machine. The options are not
  stored, only the result; `assertNicPropertiesUnchanged()` compares a restated
  option against it. A machine created before #258 has no plan and boots as before.
- **A provisioning trigger, not a passenger.** A stored plan makes the first boot
  provision (`ProvisioningRequest.dhcpClients`), so identity rides along on a
  `user` + `shared` machine, and `--no-wait`/`--frozen` are refused with `dhcp=off`
  named as the way out. Never applied after the window closes (`set` included):
  a client is working config. `clean()` replays it.
- **Step order:** after packages, device-mode and license (outbound work, see
  below), before the login step, so factory `admin:` is still valid. Within the
  step, ether1's client moves first, then the LAN clients are added. Each NIC is
  found by its persisted MAC in `/interface/ethernet`. Every attempt re-reads
  `/ip/dhcp-client` and applies the next missing change, so a lost response never
  adds a client twice.
- **The lease is reported, not awaited.** A ~10 s poll prints the address or warns.
  A slow or absent server must not fail a start whose management path works.
- **No REST path, no plan.** Without a user NIC an automatic client is skipped and
  an explicit one refused. A user NIC that is not ether1 is refused when anything
  is planned (an automatic plan only once the version is known to take provisioning,
  so a 6.x `shared,user` still boots with `--no-wait`) or the start waits (a factory disk gives it no address, so the boot
  wait could only time out). An existing machine is checked only while its window
  is open, since a booted disk may have been fixed by hand.
- **Versions without provisioning** (6.x, 7.x below 7.20.8): automatic plan dropped
  with a warning, explicit option refused.
- **Refused combinations:** `dhcp=off` with a route option; `default-route=no` with
  `route-distance=` (nothing to apply it to, so it would be stored but never sent);
  `user,dhcp=on` when user isn't ether1 (no factory client there to satisfy it).
- **`--dry-run` stays offline.** The CLI asks `start({ dryRun })` only where the
  version is already known (a saved machine, `--version`); for a channel it runs the
  offline subset (`assertNewMachinePreview()`), taking the channel to accept
  provisioning, as every channel does.
- **Saved machines are never re-planned.** Checks that run before the machine is
  loaded (the named-socket room check) read specifiers only, so a pre-#258 layout
  such as `shared,user` that was fixed by hand still starts.
- **The REST step checks the menu by row shape**: every `/ip/dhcp-client` row must
  carry `add-default-route` and every `/interface/ethernet` row `mac-address`. The
  post-boot REST race can answer with another menu's *array* (`/ip/address` rows
  have `.id` and `interface` too), and `set` on such an `.id` hits the wrong row.

For a machine whose window has closed, the manual recipe is the same order: first
set ether1's client to `default-route-distance=100`, then add the LAN client at 1.

#### First-boot static addresses (#448)

The static counterpart of the DHCP plan, built the same way piece by piece
(`static-address.ts` plans and applies; the REST plumbing both steps share is
`nic-rest.ts`). `address=<ip>/<prefix>` adds one `/ip/address` entry and **no
route**: the static path is for links where routing is the user's business
(`socket::`, `tap`, lab segments). Default-route behaviour stays with the DHCP plan.

Maintainer decisions (2026-12-08, on #448):

1. **One source of addressing per NIC.** `address=` turns the NIC's automatic DHCP
   client off, as if `dhcp=off`, so the DHCP distances number only NICs that have
   clients. With an explicit `dhcp=on`, `route-distance=` or `default-route=` it is
   refused. That is also why no 7.x grounding was needed: RouterOS never sees a
   static address next to a client quickchr added.
2. **Refused on `user`:** SLiRP gives it `10.0.2.15`. On any other NIC, a host
   inside `10.0.2.0/24`, or a connected route of `/24` or longer inside it, is
   refused as well: it would tie with or outrank ether1's route for the hostfwd
   replies to `10.0.2.2`. A broader prefix around it (`10.58.0.1/8`) loses the
   longest-prefix match to ether1's `/24`, so it is accepted (#451 review).
3. **One per NIC; IPv4 only** (IPv6 needs the `ipv6` package, which varies by
   version). Repeating `address=` later would be additive.
4. **Overlapping subnets on two NICs of one machine are refused** at creation
   (compared at the shorter prefix, so `/16` over a `/24` counts).
5. The option is `address=`, RouterOS's own term.

Otherwise it follows #258:

- **Persisted at creation** on `NetworkConfig.staticAddress`, canonical CIDR.
  `assertNicPropertiesUnchanged()` compares a restated `address=` against it, and a
  restated `dhcp=off` on such a NIC is no change.
- **A provisioning trigger** (`ProvisioningRequest.staticAddresses`, step
  `staticAddresses`), never applied after the window closes; `clean()` replays it.
  Always explicit, so a version without provisioning refuses it rather than
  dropping it as the automatic DHCP plan does.
- **Refusals:** no user NIC, a user NIC that isn't ether1 (both at planning time,
  like an explicit DHCP option), `--no-wait`/`--frozen` on the first boot, each
  naming "drop the address= options" as the way out. A `shared`/`bridged` NIC needs
  `dhcp=off` in its place, or dropping `address=` brings its automatic client back
  and the first boot still provisions. The version refusal names `address=` too.
- **Step order:** after license and packages (an address can put an upstream host
  on a link) and before the login step (factory `admin:`). It adds no route, so its
  order against the DHCP step does not matter; it runs after it.
- **REST step:** each NIC is found by MAC in `/interface/ethernet`; every attempt
  re-reads `/ip/address` (rows must carry `network`, the menu-shape check) and adds
  only what is missing, so a lost response never adds an address twice. An empty
  list is retried, never added on: REST answers through the user NIC, so its lease
  is always a row, and `[]` is another (empty) menu answering. A disabled matching
  row is enabled rather than duplicated. A 4xx fails the run.

#### Changing a stopped machine's NICs (#408)

`set --add-network` / `--remove-network` (`changeNetworks()`; `nic-change.ts` plans,
`quickchr.ts` locks and saves). What makes it safe is the fixed PCI layout (#257): disks
have slots no NIC can move, and NIC *n* always takes `0x0d + n`.

- **Pre-layout machines are refused** (maintainer, 2026-12-05): with QEMU's placement a
  NIC change renames the disks, the #257 bug. The refusal says to recreate.
- **Stopped only, one change, saved once.** Planned on the record re-read under the
  machine lock; a refusal saves nothing. New MACs are derived under the allocation lock,
  with every other machine's MACs and in-flight creations' as `taken`, the same rule as
  a creation (#140). This machine's removed NIC does not count as taken, so removing
  and re-adding a NIC usually gives it the same MAC back. Not always: a removed NIC's
  MAC is not kept anywhere, so a NIC that took a salted MAC (its derived one was taken
  at the time) or one on a renamed machine gets a fresh derivation. Keeping a
  per-position record of retired MACs was set aside (#453 re-review): the reuse is a
  side effect the maintainer accepted, not a promise.
- **A new NIC goes last; existing NICs keep their id, MAC, slot and plans.** A new id is
  `net<position>`, or the next free one. New MACs are derived for the new NICs only.
- **Only trailing NICs can be removed, booted or not** (#453 review). A NIC's slot is
  its position, and quickchr numbers NICs by position (`--link etherN`, the plans,
  `list`) while RouterOS keeps a booted interface's name by MAC. Removing a middle NIC
  would move the slots after it, against #408's "removing a NIC doesn't renumber the
  others". A persisted per-NIC slot and port name was the alternative; it is more
  machinery than the case needs. Confirmed by the maintainer (2026-12-09).
- **One user NIC, always ether1:** it is never removed (the management path), a second
  one is refused (QEMU runs one user netdev reliably, and launch refuses two), and a new
  one is accepted only as ether1. Confirmed by the maintainer (2026-12-09).
- **A start that waited is refused if the NIC list changed under it**
  (`refuseChangedNetworks()`, like #447's reopened window): it validated restated NIC
  options and planned first-boot provisioning from the old list, so launching would
  boot the new NICs without their setup and close the window. NICs are compared with
  object keys sorted and launch-only fields (`resolved`, `captureFile`) left out. The
  check runs before the "already running" return too: another start may have booted
  the changed list, which this start never checked its restated NIC options against.
  The same gap as #447 remains: a `start --receive` saves its slot under one lock and
  launches under another, so a NIC change between the two refuses the launch with the
  slot already saved. The slot is a reservation like `set --receive`'s, and a rerun of
  the start uses it.
- **A refusal changes nothing.** An unrecorded live QEMU (`liveQemuFor()`) is checked,
  and every check runs, before a stale `running` record is settled or a link released.
- **Stale records:** a record still saying `running` with a dead pid is settled as
  `stop()` would, and a live QEMU that was never recorded (`qemu.pid` or a process scan,
  `liveQemuFor()`) counts as running. The stopped fields go in the same save as the NIC
  list, and the rest of `stop()`'s cleanup (the kept links' memberships, the pidfile)
  runs only after that save, so a removal whose link release throws leaves the record
  and every link as they were (#453 Codex sweep).
- **Named sockets:** a removed `socket::` NIC gives up its end of the link (unless
  another NIC of the machine still uses it) *before* the record is saved. A failed
  release saves nothing and the call can be rerun; a saved record never names a NIC
  whose link it still holds. An added one joins at the next start like any NIC.
  "Still uses it" is decided inside `removeSocketMember()` under the registry lock, so
  legacy links that differ only in case (`Sw`, `sw`) can't be confused when one is
  deleted meanwhile. That check lists the registry itself: a registry it can't list
  keeps the membership, since `resolveSocketName()` would return each spelling as given
  and make one link look like two. The order was weighed against saving first (#453 CodeRabbit
  review): if the save fails after a release, the record still lists a NIC whose end is
  free, and a rerun of `set` finishes the removal, or a start rejoins the link. Saving
  first would instead leave a membership no record names, with no command that frees it.
- **Locks are released after the save, not thrown:** a failed release of the allocation
  lock or the machine lock after a committed change is retried once and then reported
  as a warning, since a rerun would find nothing to change. A lock is taken over once
  the holding process exits. Before the commit, a release failure is swallowed so the
  refusal or save error reaches the caller.
- **First-boot plans follow the window** (maintainer, 2026-12-08). While it is open the
  new NIC is planned by `planDhcpClients()` / `planStaticAddresses()` over the whole
  list. Existing NICs go in with their stored result spelled as explicit options (no
  plan means `dhcp=off`: since #258 every machine records its plans), so they keep it,
  and the new NIC takes the position `add` would have given it. The user NIC is
  re-planned only when the list goes from no DHCP NIC to some or back, which is the
  only time `add` would give it a different automatic distance; otherwise its stored
  plan stays. The remaining ambiguity: a stored `{100, yes}` with DHCP NICs present is
  taken as automatic when the last of them goes, since the stored plan records no
  provenance. Accepted by the maintainer (2026-12-09), as are reusing a removed NIC's
  MAC at the same position and refusing `--dry-run` on this call.
- **On a booted machine the printed commands count only recorded clients.** A NIC added
  after the first boot has no stored plan, and whether someone gave it a client by hand
  is not recorded, so a later batch numbers past it as having none and names it in a
  warning. A new user NIC's bare `default-route=yes` takes the distance `add` would plan
  (100 beside a LAN client), not RouterOS's 1.
  Once the window has closed nothing is planned: DHCP/`address=` options are refused
  (never dropped), and an automatic-DHCP NIC gets the `/ip/dhcp-client` commands
  printed. Both come from one builder (`bootedCommands()`): ether1's client is moved
  first with a guarded `[find interface=ether1 default-route-distance=1]`, only when
  ether1 has no stored plan, and a tie with an explicit ether1 distance is warned about.
- **No other flag rides along.** `set` tolerates stray flags elsewhere, but this call
  saves a change, so every other flag (`--dry-run` included) is refused, and each
  `--add-network`/`--remove-network` occurrence is read from argv so a bare one is an
  error rather than overwritten by a later one.

#### NIC MAC Addresses — Stable Per Machine, Assigned Once

QEMU's default NIC address is `52:54:00:12:34:56`, incremented per NIC **within** a
guest. NIC index *N* therefore holds the same address in *every* guest. That is
harmless while machines only have `user` NICs (each SLiRP netdev is its own
namespace and nothing is shared), and fatal the moment two machines share an L2
segment — a named socket, a `socket:listen`/`socket:connect` pair, a TAP, or a
RouterOS bridge on a hub VM. Forwarding then half-works, and every instinct points
at RouterOS or the overlay rather than at the launcher (#154).

quickchr assigns each NIC a locally-administered address: `02:` (bit 1 set =
locally administered, bit 0 clear = unicast, so it can never collide with a
vendor-assigned address) followed by five octets of a SHA-256 over the machine
name, NIC index and a collision salt. Deriving rather than randomizing means a lab
rebuilt under the same machine names presents the same addresses. The address is
persisted in `machine.json` and `deriveMac()` is consulted only when a NIC has
none, so a later change to the derivation cannot move an existing machine's
addresses.

**Assigned at creation only — never backfilled onto an existing machine.**
RouterOS ties its persisted interface identity to the MAC. Change it and the guest
treats the NIC as new: the `ether1` holding the DHCP client is orphaned, no address
is obtained, and hostfwd accepts on the host side while every guest SYN is dropped
— the same half-open signature as the SLiRP/ether1 hazard above, from a different
cause.

Grounded by A/B against a live CHR (7.24.2 x86, HVF), same machine and same disk:

| MAC | Result |
|---|---|
| original | boots, REST ready |
| changed | boot fails — 36 probe-timeouts over 178 s, all forwarded ports `dropped` |
| restored | boots, REST ready |

So a machine created before MACs existed keeps QEMU's defaults for its lifetime and
must be recreated to get a stable address. Silently rewriting a working lab's L2
identity on upgrade would be the worse trade.

`deviceArgs()` in `network.ts` is the single place a `-device virtio-net-pci` is
emitted; `qemu.ts`'s fallback path builds its own `-netdev` strings but calls into
it, so a NIC cannot reach QEMU without its address.

#### Host-Side L2 Capture (MNDP, MAC-Telnet)

A caller can receive the guest's raw Layer-2 frames — RouterOS MNDP (UDP/5678
broadcast) being the first use case — without root or a native helper, using the
TCP `socket` netdev: the host runs a TCP server, the CHR gets a `socket-connect`
NIC, and QEMU streams every guest frame to the host length-prefixed (4-byte BE
length + raw Ethernet). Loopback-only, cross-platform. Writing a frame back over
the same connection injects L2 into the guest (the MAC-Telnet primitive). Recipe:
`docs/mndp.md`; example: `examples/mndp/`.

**Discovered constraint (2026-06-06):** the `socket-mcast` netdev — the documented
multi-VM L2 path — is **broken on macOS**. Two CHRs on one group don't discover each
other and host capture gets nothing. (The cause was first put down to a missing
`SO_REUSEPORT`; #409 measured it as a refused send — see "A named socket says what it
is".) mcast still works on Linux/CI. Prefer `socket-connect` for host
capture on any platform. Evidence: `test/lab/mndp/REPORT.md`.

#### Guest→Host UDP via the Gateway — No Forward (discovered 2026-06-25)

The dual of `hostfwd`: SLIRP's gateway `10.0.2.2` *is* the host from inside the
guest, so guest-originated UDP to `10.0.2.2:<port>` reaches a host socket bound on
loopback `<port>` with **no forward and no extra NIC**. This generalizes the TZSP
path (`hostGatewayIp`/`captureInterface`) — it is not TZSP-specific and reaches an
ordinary bound socket, not just a `tshark`/pcap capture. The host socket **must be
unconnected**: SLIRP re-emits from a rewritten loopback source
(`127.0.0.1:<ephemeral>`), which a `connect()`-ed socket would filter. This closed
centrs' btest UDP-coverage gap (issue #18) with no new quickchr feature — it was a
discoverability gap. Recipe: `docs/networking-recipes.md`; evidence:
`test/lab/gateway-udp/REPORT.md`.

#### Port-Range Forwards — Explicit-Host-Only

`--forward`/`extraPorts` accept a range (`name:hostStart-hostEnd[:guest…][/proto]`)
that expands to one `PortMapping`/`hostfwd` per port — QEMU has no native range.
**Design choice:** range host ports must be *explicit*. Auto-allocation draws from
the per-instance 10-port block, which cannot guarantee a contiguous run; requiring
explicit host ports keeps the change additive (the existing
`validateExplicitExtraPorts` collision check covers them) and avoids reworking the
port-block contract. A 64-port cap bounds the generated `hostfwd` string. For
guest-chosen *unpredictable* ports, the gateway path (above) is the better fit for
the guest→host direction. `expandForwardSpec` is the range-aware entry point;
`parseForwardSpec` stays single-port for backward compatibility.

### Platform Priority

macOS → Linux → Windows. Mac and Linux share most code paths with minor `#ifdef`-style branches. Windows is tracked but lower priority — larger RouterOS admin audience there, but fewer recipes and harder to test. Windows coverage is hosted `windows-latest` CI under TCG. There's no commitment to local Windows testing or self-hosted/extra Windows runners (2026-12-04).

### CLI Design

Tighten before expanding. New subcommands (`logs`, `exec`, `console`) wait for a full command tree review. The CLI should be discoverable without paging `--help` — shell completions help more than a long command list. Use multipass and virsh as reference points for symmetry, not to copy.

**Command-surface principles** (locked — these shape every new subcommand):

- **Interactive prompts are confined to `setup`.** Every other command is non-interactive — no selectors. Without a `<name>` argument, print the list + a tip; don't prompt.
- **`start`/`stop` are pure operations** — no wizard, no creation. `add` creates; `setup` is the wizard.
- **`set`/`get` are for machine config, not re-provisioning.** After first provisioning, don't add commands that re-provision — the surface grows and each post-provision capability needs its own RouterOS edge-case testing. A drifted machine is recreated, not mutated (see *Out of Scope*).
- **`--json` on read commands only** — same content as console output (richer metadata OK), pipe-friendly for `jq`. No `--yaml`/`--serialize`/TSV/CSV; callers pipe `--json` through `jq`/`yq`. For `exec`, `--json` wraps the quickchr response — the RouterOS result stays a string (use `:serialize` in-script for structured RouterOS output).

### RouterOS Verification

Always read back what we write. One extra REST API call after a provisioning action (license, user, package) catches version-specific command drift early. Surface errors with actionable hints rather than silent failures.

### Provisioning Scope

quickchr provisions at a machine's **first boot** — see "The provisioning window"
below for why, and for what happens to an option that arrives later:
- **User creation** — create user, set password, optionally disable admin
- **Package install** — SCP `.npk` files, reboot to activate
- **License** — `/system/license/renew` for trial
- **Device-mode** — `/system/device-mode/update mode=rose container=yes ...` for restricted features (containers, traffic-gen, routerboard). Opt-in: not configured unless explicitly requested via CLI `--device-mode` or API `deviceMode` option. CHR ships with `mode=advanced` which is sufficient for most use cases. Device-mode requires a hard QEMU power-cycle to confirm changes — this is the MikroTik-mandated confirmation mechanism (physical button press on real hardware, cold reboot on VM). The wizard defaults to `rose` when the user opts in, since it enables containers. See: https://help.mikrotik.com/docs/spaces/ROS/pages/93749258/Device-mode
- **Config import** — planned: load `.rsc` or `.backup` at creation time

#### The provisioning window — and why `lastStartedAt` could not be the gate

Every provisioning step assumes the guest holds RouterOS' default configuration, so
provisioning runs in a window that closes at **first boot** — not at `add`. A machine
created with no provisioning flags can still take them on its first `start`, which is
the behaviour agents actually rely on.

The gate was `!state.lastStartedAt`, and that field does not mean what the gate needed.
It is stamped immediately after `spawnQemu`, before the guest is known to have booted
and before provisioning runs, so it records "QEMU has been launched" rather than "the
guest has been configured". The two agree most of the time, which is why the
conflation survived — and come apart in three ways, each a defect (#176):

- **`clean()`** replaces the disk with the factory image but left `lastStartedAt`
  behind, so a genuinely fresh guest could never be provisioned again. `clean()` now
  clears the gate along with the credentials it already cleared, keeping `cleanedAt`
  for the forensic clue. A cleaned machine's next start re-applies the retained
  provisioning *intent* and costs what a first boot costs.
- **Provisioning that throws after a successful boot** leaves a running,
  half-provisioned machine with the gate closed. The record is stamped only on
  success, so this case is at least *visible* now; making it retryable — re-running
  only the steps that did not land — is the remaining half of #176 and is what
  `provisioning.steps` exists to support.
- **A first start with no provisioning options** closed the gate although nothing had
  been configured.

`MachineState.provisioning` is the positive record: when provisioning last completed
and which steps ran. `isProvisioningWindowOpen()` reads it and falls back to
`lastStartedAt` for machines that predate the field, so no existing machine
re-provisions itself on its next start. This is the desired-config/runtime-state split
of #58, applied to the one field where the conflation was already producing bugs
rather than to `machine.json` wholesale.

**A window that changes while a start waits for the lock.** `start()` works out what
to provision from a snapshot read before it takes the machine lock, and
`_launchExisting()` re-reads the record once it has the lock. The window can move either
way in between. If another start booted the machine, the window closed: the planned
provisioning is checked against the record as it is now and dropped. If a concurrent
`clean()` reset the machine, the window reopened, but the caller saw it closed and
planned nothing (and the CLI resolved its defaults, such as the `secure-login` setting,
for a booted machine). That start is **refused with `MACHINE_LOCKED`** before QEMU is
spawned or the launch writes anything, whatever the record holds, and a retry plans from
the reset record (#447). Another start's failed first boot reopens the window the same
way, and is refused the same way. A `start --receive` makes the same check under the
lock that saves its slots, so it refuses before saving. Only a reset that lands between
that save and the launch's lock leaves the slots recorded. They are what the caller
asked for, and a retry with the same `--receive` keeps them unchanged. Re-planning under the lock was rejected: `_launchExisting()` can't tell
"the caller saw a closed window" from "the caller opted out" (`--no-device-mode`, an
explicit identity), so it would undo those opt-outs. Booting anyway would run a factory
disk without the setup a fresh start would apply and stamp `lastStartedAt`, which closes
the window with that setup never applied. The cost is one retry, including for a start
whose own opt-outs would have left nothing to provision.

**Nothing may drop a provisioning option in silence.** `start()` used to pass
`undefined` in place of the caller's options on every path but a first boot, so all
seven were discarded with no warning, no error and a normal-length boot — the only way
to notice was to read the value back. An option outside the window now throws
`PROVISIONING_WINDOW_CLOSED`, naming each option and the route that still works
(`quickchr set <name> --license`, `quickchr set <name> --package …`,
`quickchr set <name> --device-mode…`, `quickchr set <name> --secure-login`, or
`clean()` for anything else). An option state already records is treated as a
no-op, so passing the same flags on every start — the shape a script naturally takes —
is not an error.

#### `set --secure-login`: the one login step with a post-boot route (#280)

`set` excluded all three login steps (`--add-user`, `--disable-admin`,
`--secure-login`) because a login is working config, not a capability. The managed
login is now the exception, because centrs needs the batch-verified key for
`--via ssh` and the only other way to get it was to recreate the machine. What makes
it safe after boot is that it **adds and checks, never rewrites**:

- **It acts as the stored login, checked first.** Two REST rejections in a row
  refuse the call (`STATE_ERROR`, naming the user). It never retries as `admin` with
  an empty password. `installSshKey()` used to hard-code `admin:""` for the console
  login and the REST listing, which was only right at first boot, so it now takes the
  login as a parameter. A machine with nothing stored is on the factory login, which
  is what `resolveAuth()` returns for every other call, so that is still the login
  it uses, except when quickchr itself disabled admin.
- **It creates only `quickchr`, and keys only `quickchr`.** With RouterOS's default
  `/ip/ssh password-authentication=yes-if-no-key`, a key turns off that user's SSH
  password login, so keying `admin` or an `--add-user` user would change how it signs
  in. A `quickchr` user that exists but is not the stored login is refused: quickchr
  holds no password for it and does not reset the password of a user it did not create.
- **The stored login switches to `quickchr`.** The descriptor advertises one SSH
  username (`state.user?.name`), and the key belongs to `quickchr`. An `--add-user`
  user's password leaves the secret store, every copy of it (`replaceInstanceCredentials()`
  also drops legacy and case-alias keys); the user supplied it. The store entry keeps
  a `Bun.password` hash of it as `addedUser` (0600, not in `machine.json`, prefixed so
  an empty password hashes), because the window check compares an `--add-user`
  request against the stored password: without a verifier, a repeated
  `start --add-user <same>` would turn from a no-op into a refusal, and a name-only
  match would let a password change pass silently (#176). `clean()`/`remove()` delete
  it with the entry.
- **A stored `quickchr` login needs evidence that quickchr created it** before it is
  keyed: a staged password that matches, a key quickchr installed, or the secure-login
  step with no other user's user step on record. `secureLogin` intent alone is not
  enough: before #280, `--add-user quickchr --secure-login` kept that intent for the
  caller's own account. First boot now refuses that combination outright. The window
  check holds the recorded step to the same standard: `start --secure-login` counts as
  already applied only when the stored login is `quickchr`, since the same pre-#280
  combination recorded the step while creating only the caller's user.
- **The switch happens only after the batch login verifies.** The credential store is
  replaced in one update, then `machine.json` gets login, key fact, `secureLogin`
  intent and step in one write; a failed write restores the store. Switching earlier
  (the first draft) left a machine whose working login required a key quickchr had not
  recorded, and a failed check still marked the step applied. A crash between the two
  writes is picked up by the next run, because the staged password is cleared last.
- **It resumes instead of rolling back, and never loses a password.** The generated
  password is staged in `<machineDir>/ssh/pending-login.json` before `/user/add` is
  sent: RouterOS can commit the user and lose the response, and a password chosen but
  not stored would leave a `quickchr` user the next run must refuse. The next run opens
  an existing `quickchr` with the staged password and carries on. An existing keypair
  is reused (a missing `.pub` is derived from the private key), and not re-added when
  the guest already lists it. A listing that cannot be read stops the run rather than
  writing to the guest on a guess, and an unreadable staged password is an error, not
  "none staged". A verified key whose files are still there is re-checked with a batch
  login alone and the result recorded; only a key no longer marked verified takes the
  install path again.
- **An unverified key is a failure.** First-boot provisioning treats the batch login
  as best-effort. Here it is the reason for the call, so it switches nothing and exits
  non-zero. A machine already on the managed login records `batchVerified: false`.

First boot changed to match: `--add-user <u> --secure-login` now creates both users,
keys only `quickchr`, and stores `quickchr` as the login. `provision()` used to ignore
`--secure-login` without a warning when a user was given. `--add-user quickchr` with
`--secure-login` is refused (`INVALID_ARGUMENT`): a user the caller named is never
keyed. The serial-console fallback checks each `/user add` reply, escapes its values,
and installs the key as the managed login, since it disables admin first.

Provisioning via REST API is preferred (simple HTTP calls). Serial console provisioning (prompt detection + buffer tracking, as in chr-armed) is a fallback for locked environments. Key lessons from chr-armed serial work: use `\r` not `\r\n` on PTY; accumulate buffer with offset tracking to prevent re-matching; detect prompts dynamically, don't use fixed delays.

### Exec Transport Design

`quickchr exec` supports multiple transports via `--via=auto|ssh|rest|qga`:
- **auto** (default) — currently REST only; future: try SSH first, fall back to REST `/execute`
- **rest** (implemented) — POST to `/rest/execute` with `{"script": "<command>"}` (RouterOS 7.1+). No SSH needed. 60-second server-side timeout. Uses `resolveAuth()` for smart credential resolution.
- **ssh** (planned) — full RouterOS CLI, supports interactive commands, requires `sshpass`
- **qga** (implemented) — QEMU Guest Agent commands (x86 only today, ARM64 pending MikroTik fix)

**Credential resolution** (`src/lib/auth.ts`): Priority order is (1) explicit `--user`/`--password` override, (2) provisioned user from `machine.json` (`state.user`), (3) CHR default `admin:` (empty password). Both `exec()` and `rest()` on ChrInstance use this.

**`machine.json` holds two kinds of fact, and `clean()` is where they diverge.**
Some fields describe the *guest* — what accounts exist on the disk right now:
`user`, `managedSshKey`, `disableAdmin`, and the per-instance entry in the secret
store. Others are *intent* — what to apply the next time provisioning runs:
`packages`, `deviceMode`, `secureLogin`. `clean()` replaces the disk with a fresh
image, so every guest fact it recorded is false the moment it returns, and nothing
restores them: a post-`clean()` `start()` reaches `_launchExisting(…, undefined)`
because `lastStartedAt` is set, so the erased account is never recreated. `clean()`
therefore clears the guest facts (and deletes the managed keypair under
`<machineDir>/ssh/`) and keeps the intent. Without that, credential resolution
kept preferring `state.user` and authenticated every REST call, exec, and SCP as a
user RouterOS had deleted — the confound removed ahead of #79's QEMU-version
experiment. Priority (3) above is what a cleaned machine must land on, and it is
the truth of a fresh CHR image: `admin` with an empty password.

**SCP authenticates the managed user by key, never by password (#229).** RouterOS
refuses SSH password login for any user that has a key installed
(`always-allow-password-login=no` through 7.20, renamed
`password-authentication=yes-if-no-key` in 7.23; `test/lab/ssh-keys/REPORT.md`).
`--secure-login` installs the managed key for the `quickchr` user, so SCP that sent
only a password (`upload()`, `download()`, `installPackage()`) got `Permission
denied (publickey)` on every secure-login machine. `scpOptions()` passes
`managedSshKey.privateKeyPath` with `IdentitiesOnly=yes`, and askpass stays as the
fallback for users without a key (factory `admin`, `--add-user`).

Output formatting via `--json` flag. RouterOS trick for structured output: wrap commands in `[:serialize to=json [<routeros-cmd>]]` to get JSON from any CLI command. For REST-to-CLI mapping, see tikoci/restraml `lookup.html`.

### Examples Philosophy

`examples/` is **load-bearing agent-onboarding surface** — agents (and humans) open
it before `src/lib/`, so a *wrong* example is worse than none: it teaches the wrong
lesson and costs a later code-review to unwind. Examples are therefore held to the
same bar as the code, and a broken one **gates** extended verification.

Each `examples/<name>/` is a **runnable artifact that does something real** against a
CHR, in the canonical shape (full rules in
[`.github/instructions/examples.instructions.md`](.github/instructions/examples.instructions.md)):

- **`<name>.ts`** — the **primary**: a `bun run`-able script using the library API,
  with `runExample()` guaranteeing teardown (success *or* failure). Not a test.
- **`<name>.sh` / `<name>.ps1`** — the **CLI** mirror (POSIX `sh` + PowerShell),
  sourcing `examples/common.{sh,ps1}`. New examples ship both; existing ones add
  `.ps1` where the CLI flow is simple.
- **`<name>.py`** — optional CLI driver for a non-TS audience, run with `uv run`.
- **`grounding/` is the one `bun:test` example** — kept as a test on purpose, because
  there the *assertions are the documentation* (it's the "how to write CHR
  integration tests" reference). Everywhere else, an agent can wrap a script in
  `test()` trivially, so a runnable script is the better teaching surface.

Makefiles were the old convention and are now **disallowed** in `examples/`
(`scripts/validate-examples.ts` enforces this) — they mixed CLI orchestration with
raw `scp`/`curl`/`ssh`, the opposite of "one example teaches one capability."

Building examples early is a form of "anchor testing" for the CLI surface — it finds
ergonomic issues before we commit to new commands, and each gap surfaced gets a
"friction found" note in the example's README plus a GitHub issue rather than
being papered over (this pass surfaced the missing `quickchr cp`, #23). Coverage of
the CLI/library surface is tracked in
[`examples/COVERAGE.md`](examples/COVERAGE.md).

### Agent-Friendliness — Discoverability Over Features

A recurring lesson from downstream agents (donny, centrs, restraml): the friction is usually **finding** an existing capability, not a missing one. Issue #18 (centrs) nearly rebuilt UDP forwarding, `socket-connect` L2, and the guest→host gateway — all of which already existed — because the only way to choose among them was reading `src/lib/network.ts`. Rule: **every CLI-documented capability also needs a library-facing, by-goal surface** — JSDoc at the call site, a by-goal recipe (`docs/networking-recipes.md`), and coverage in the `routeros-tikoci-quickchr` skill — or agents won't find it. Connection handoff for harnesses goes through `ChrInstance.descriptor()` / `quickchr inspect` / `quickchr env` (credential-bearing by design), never by reading `machine.json`. The structured, versioned **descriptor v1** contract that centrs consumes for `--quickchr` targets — its shape, per-service semantics, scope boundaries, and staged implementation plan — is specified in [`docs/centrs-interface.md`](./docs/centrs-interface.md) (issue [#71](https://github.com/tikoci/quickchr/issues/71)).

### Tips — pointing at the better path without becoming chrome

`quickchr exec` is a raw `/rest/execute` pipe: whatever the caller types is what RouterOS is asked to run, and quickchr has no opinion about whether the command is well-formed. centrs does — it checks a command's shape against the device's own command tree before running it and has per-path help — so `centrs --quickchr <name> <command>` is the better path for anything more than a one-liner. An agent that does not know this reads quickchr's source to find out, which is the discoverability failure described above, one layer up.

The answer is a **tip**: one dim line, at the moment the better path applies. Three rules keep tips from turning into noise (`src/cli/tips.ts`):

1. **stderr, always.** stdout is the command's result and must stay parseable — `quickchr inspect --json | jq` cannot be made to filter advice out of its own input.
2. **A tip names a next command or a better-suited tool.** It never restates what just happened, and never appears where the command already said the thing.
3. **Suppressible via `QUICKCHR_NO_TIPS=1`, and not gated on TTY.** The audience for "you probably wanted X" is agents and first-time users, and both usually run without one.

### A mistyped or failed command leaves no state

Three CLI defects reported from one external agent's 3-CHR lab were the same defect: quickchr turned a mistake into durable state and then could not describe it.

- `--help` reached subcommands as an ordinary argument, so `add --help` created a machine and `networks sockets create --help` persisted a socket named `--help`. Help is now answered in the dispatcher, before dispatch, so a new subcommand cannot miss the guard.
- An unrecognised flag on `add`/`start` was inert, so a typo downloaded 43 MB and created a machine. Those two commands — the ones that create machines — now check their flags against a registry (`src/cli/flags.ts`) first. The read-only commands stay tolerant.
- A failure between `ensureDir()` and `saveMachine()` stranded a directory that `list` could not show, `remove` would not delete, and `add` still refused to reuse. `add` now cleans up after itself, and — because a SIGKILL still can strand one — `remove` clears a directory with no readable `machine.json`, `MACHINE_EXISTS` distinguishes the two cases, and `doctor` names `quickchr remove`, not `rm -rf`.

The rule the three share: **clearing quickchr's own mess must never require knowing that the data dir exists.** A recovery step whose only form is `rm -rf ~/.local/share/quickchr/machines/<name>` is not a recovery step; it is a leak of an internal layout into the user's hands. The same rule is why machine and socket names are validated before anything is written — both become a path segment, so "what names are legal" is a storage-layout question the user should never have to answer.

### A flag's arity is declared, not guessed

`parseFlags` had one rule for two jobs: *if the next argument does not start with `--`, consume it as this flag's value.* That is right for `--version 7.24.3` and wrong for every boolean flag, which then eats the following positional — `quickchr start --vmnet-shared lab` set `vmnet-shared="lab"` and lost the machine name (#164). Arity now comes from `VALUE_FLAGS` in `src/cli/flags.ts`; a flag absent from that table is boolean and leaves the next argument alone. A typo is boolean too, which is why a misspelled `--version` followed by `lab` can now be reported as an unknown flag *with* the machine name intact, instead of silently consuming it.

The audit matters as much as the table. `--vmnet-shared` was found by accident while fixing something else, and the only way to find its siblings was to re-read every `flag()` call site by eye. `test/unit/cli-flag-arity.test.ts` scans the CLI source for every flag read and cross-checks each name against the registry in both directions — so the next flag cannot skip the table by being forgotten, and nobody has to do that reading again. Writing it paid for itself immediately: the first version scanned only the `flag()`/`flagBool()` helpers, pronounced the registry complete, and missed three `cache prune` flags read straight off the object (`flags["older-than"]`), which the arity change had already broken. An audit is only as wide as the ways the code actually reads a flag.

`--vmnet-shared` / `--vmnet-bridge <iface>` were removed rather than repaired: they were special cases for one network type that `--add-network` already expresses in general, both were already documented as deprecated aliases, and nothing generated them. A removed name is still recognized and errors with its replacement — deleting it outright would leave the flag "unknown", and for the tolerant read-only commands, ignored again. `vmnet-shared` is simultaneously the removed flag, QEMU's own netdev name, and a legacy `machine.json` value; only the first went, and a test pins the other two because the collision makes over-deletion easy.

### An enumeration and a lookup fail differently

`loadMachine()` parsed `machine.json` with no guard, so one corrupt file — a `saveMachine()` that died mid-write — threw a raw `SyntaxError` out of `quickchr list` and destroyed the state of every healthy machine alongside it (#165). One policy was being applied to two contracts:

- **`get(name)` is a targeted lookup.** You named *that* machine, it is corrupt, and answering `null` would report a directory that exists as one that never did. It still throws — now `STATE_ERROR` naming the file and `quickchr remove <name>`, rather than a parse trace.
- **`list()` is an enumeration** — best-effort across many. One bad entry aborting it is the enumeration failing at its own job, and it costs more signal than it keeps.

Skipping alone would have traded a loud failure for a quiet one: a machine that was there yesterday just disappears, which is the shape of trouble that does *not* look like trouble. So the unreadable entry keeps its place in `list` as a row — marked, named, with the remedy attached — because it still holds a disk image and `list` is where anyone looks first. Deferring it to `doctor` assumes you already suspect something. Exit stays 0: the listing succeeded, and a non-zero exit would punish the working machines and break every script piping `list`.

"Unreadable" is not the same as "unparseable", and review caught the first version confusing them: it guarded `JSON.parse` and rejected primitives and arrays, so `{"name":"lab3"}` was still cast to `MachineState`, still enumerated, and still reached `formatPorts(m.ports)` — `Object.entries(undefined)`, the same wholesale abort with a different stack. `loadMachine()` now checks the fields callers dereference unguarded (`REQUIRED_STATE_FIELDS`). That list is deliberately not a schema: it is the set that turns a bad file into a crash somewhere else, and every field in it has been required on `MachineState` since the commit that introduced the type, so it cannot condemn state any version of quickchr wrote. `cpu`/`mem` are left out precisely because a missing one prints oddly rather than throwing.

Internally this is a three-way `tryLoadMachine()` (`ok` / `missing` / `unreadable`) that `loadMachine()` still collapses into "undefined or throw". Keeping the discriminated result unexported is the small diff; promoting it to public API is a rename if #58 lands.

### A named socket says what it is

An external agent's 3-CHR lab brought up two CHRs on `--add-network socket::skylab-mir`,
got interfaces up, addresses assigned, and 100% packet loss with no error anywhere. It
found the cause by opening `machine.json`: the link was UDP multicast, and the sandbox
denied the send.

The lab re-ran the question against its own VM on 2026-09-20, which turned the original
hand-wave ("the sandbox blocks UDP") into something exact — and narrower:

- The host is **Linux** (Ubuntu 24.04, seccomp-bpf active, `NoNewPrivs=1`, four filters).
  `iptables` and `nft` are empty, so no firewall is involved. **This lab was never on
  macOS**, which is why its finding is independent of the macOS defect below.
- The denied call is **an unconnected `sendto()`/`sendmsg()` on an `AF_INET` `SOCK_DGRAM`
  socket**, returning `EPERM` — strace-confirmed. Not "UDP". A `connect()`-ed UDP socket's
  `send()` passes the filter, as does TCP, as does `AF_UNIX` `SOCK_DGRAM`.
- `socket()`, `bind()` and `IP_ADD_MEMBERSHIP` all succeed; only the send is refused. So
  the group joins cleanly and then silently carries nothing.
- Loopback multicast fails **independently** of internet egress: `sendto()` to
  `230.0.0.1:4000` gets the same `EPERM` as `sendto()` to `8.8.8.8:53`. It is not an
  egress-only policy, which was the intuition that had to be tested rather than assumed.

That maps onto one line of QEMU, which is why `mcast` died there and `dgram` did not
(`net/socket.c`, `net_socket_receive_dgram()`):

```c
ret = RETRY_ON_EINTR(
    s->dgram_dst.sin_family != AF_UNIX ?
        sendto(s->fd, buf, size, 0, (struct sockaddr *)&s->dgram_dst, sizeof(s->dgram_dst)) :
        send(s->fd, buf, size, 0)
);
```

`mcast` takes the `AF_INET` branch — the exact call the filter denies. `dgram` over unix
takes `send()`. `EPERM` is neither `EINTR` nor `EAGAIN`, so the frame is dropped and
nothing is logged: the 100% loss, mechanically.

One thing the lab explicitly withdrew: the failed 7.24.4 image downloads in the same
session were **TCP egress-proxy stalls**, not UDP. Do not cite them as evidence here.

Three separate defects converged on that one silence.

1. **The only transport the CLI could reach was the one that fails silently.**
   `createNamedSocket()` defaulted to `mcast`, and `networks sockets create` had no flag
   to pick anything else.
2. **`listen-connect`, the alternative the registry already modelled, had never worked.**
   The role came from `entry.members.length === 0` at resolve time, but
   `registerSocketMembers()` runs *before* `resolveAllNetworks()`, so the starting
   machine had always added itself by then. `isFirst` was never true; every member
   resolved to `connect=`; nobody ever listened.
3. **Nothing printed the transport.** `start` did not name it, and `format.ts` tested
   `s.type === "socket-named"` while the parser emits `{ type: "socket" }`, so `list`
   and `info` fell through to `JSON.stringify` for every named socket.

#### What the transports actually do

Measured on QEMU 11.1.1, macOS Intel, CHR 7.24.4, rather than reasoned about — except
the `listen-connect` column, measured later on `windows-x86`/TCG, CHR 7.24.4 (see below):

| | `mcast` | `listen-connect` | `dgram` over unix |
|---|---|---|---|
| start order | any | listener first (the legacy `socket` pair measured here; on QEMU 8.0+ either end, #356) | **either end first** |
| frames verified | broken on macOS | ICMP both ways | ICMP both ways, plus MNDP and IPv6 ND |
| host ports | a multicast group | a TCP port | none |
| send call | unconnected `sendto()`, `AF_INET` | TCP `send()` | `send()`, `AF_UNIX` |
| machines | any number | 2 | 2 |
| where a failure lives | host kernel / sandbox policy | quickchr's own registry | quickchr's own registry |

`listen-connect` read `(was unreachable)` in that row until #172. It is the Windows
default, so it is the one transport whose first end-to-end proof had to come from CI:
run [35545697945](https://github.com/tikoci/quickchr/actions/runs/35545697945) created
the link with no `--mode` at all, started slot 0 and slot 1 in that order, and pinged
both ways over it. The QEMU side of the pair is not exotic — `network-mac.test.ts` had
long covered the raw `socket-listen`/`socket-connect` specifiers on Windows — but the
named-socket path around it (persisted mode, slot roles, auto-allocated port) had never
been exercised on a real boot anywhere.

The decisive point is not "TCP works on macOS" — it is **which silence quickchr can
see.** A TCP pair does not fail loudly either: `connect=` to a dead port runs on with
no error, no log and no exit, never retries when the listener appears later, and
`listen=` accepts exactly one peer while leaving the listening socket open, so a third
member's connect succeeds at the kernel level and receives nothing. But those failures
are member count and endpoint occupancy, which are already persisted. A multicast
failure lives in the host kernel, and no amount of bookkeeping can see it.

#### The decision

**A named socket defaults to `dgram` on macOS and Linux, and `listen-connect` on
Windows** (AF_UNIX there has no `SOCK_DGRAM`). `mcast` stays first-class as the only
N-way segment, and says at create time that it fails silently.

The resolved default is **persisted at creation, never re-derived**. A
`networks/<name>.json` states the transport it was made with, so one specifier never
silently means two things — the objection that ruled out a platform-sniffing default
in the first place.

Two dgram failure modes the design has to own, both found by probing rather than
reading:

- **A duplicate `local.path` silently steals the link.** A second QEMU unlinks the
  first's socket and binds its own: the inode changes, both processes stay alive, and
  neither logs anything. This is why a third machine is a refusal rather than a
  warning, and why endpoints are claimed before QEMU is spawned.
- **`sun_path` is 104 bytes, and QEMU's dgram netdev takes at most 103** (it keeps
  room for the NUL; #454). Checked at create time so the error names the data dir,
  instead of arriving later as `UNIX socket path '...' is too long` against a path the
  caller never chose.

Claiming an endpoint is a cross-process read-modify-write, so it takes a **registry
lock** and re-reads from disk inside it. Without one, `quickchr start a & quickchr start
b &` — the shape the field report actually used — has both machines read `[null, null]`,
both take slot 0, and the second write win: both QEMUs get the same `local.path`, and
the duplicate-path theft above does the rest. A two-process repro lost an endpoint on
12 of 12 rounds. Entries are also written with write-then-rename, because a truncating
write let a concurrent reader see invalid JSON and report the socket as missing.

The lock itself had the same class of bug on its first cut: a waiter that found the
lock file created but not yet written to judged it stale and deleted it, so two
processes believed they held it. A lock file whose pid is unreadable is now given a
grace period before it counts as abandoned, which still reclaims a crashed holder.

Endpoints are held in **numbered slots** rather than derived from live membership.
Slot 0 is the listener (`listen-connect`) or endpoint A (`dgram`); the first machine
to start has to name its peer's path before that peer exists, and a slot is the only
thing both ends can agree on in advance. It also fixes (2) properly: a listener that
stops and restarts comes back as the listener instead of demoting itself to a second
connector.

A consequence worth stating, because it is easy to document wrongly: the roles are
fixed when the two machines *first* join, so `listen-connect` still has a start order
afterwards — the listening machine must be up before the connecting one, since
`connect=` fails silently and never retries. `dgram` has no ordering constraint at any
point. (Since #356 that holds only for the legacy backend, which quickchr now emits on
QEMU 7.2 or an unreadable version. On QEMU 8.0+ a `listen-connect` link is a `-netdev
stream` pair whose connector retries, so it has no start order either, and a listener
that restarts gets its peer back; see `qemu.instructions.md`.) A claim is also released if the launch that made it never reaches persisted
state, so a start that fails after claiming an endpoint does not leave a link occupied
by a machine that is not running. The invariant is the plain one — **a machine that is
not running holds no endpoint** — and every path that reaches "stopped" has to honour
it, including the two that do not go through `stop()`: a foreground run whose QEMU has
exited, and `clean()`.

The registry needs a second, wider lock as well. Automatic port allocation is
`max(existing ports) + 1`, which reads *every* entry, so the per-entry lock does not
help when the contenders are different names — three `mcast` links created at once all
took port 4000 (15 of 15 rounds), silently collapsing three segments into one group.
The registry-wide lock is always taken *inside* the per-entry one, so the order is
fixed and two holders cannot deadlock.

The lock alone is not enough, though: allocation also has to *see* the current
registry. `listNamedSockets()` seeds itself from the in-memory cache and only reads
disk for names it does not already hold, so a cached entry whose on-disk port has
changed is never re-read — and the next allocation hands out a port that is taken.
Reading only from disk is not the fix either, because that cache exists to work around
Bun returning stale data from a read that follows a write on Windows. The two sources
go stale in opposite directions, so allocation takes the **union** of both: it can only
over-estimate the maximum, which wastes a port number, where trusting either one alone
under-estimates it and collides.

The acceptance bar, and the reason the visibility work is not cosmetic: **nothing about
a named socket should require opening a file under the data dir.** Every place the
field report had to read `machine.json` is a place quickchr knew the answer and did not
print it. The same reasoning applies to the CLI's own options — a `--group` that cannot
apply is an error rather than a silently dropped argument.

**The library lifecycle checks its own input (#336).** `createNamedSocket` and friends are
on the package root, so a JavaScript caller (or a value forwarded from a config file)
reaches `createEntry()` without the CLI's flag parsing in front of it. Mode, port range,
group syntax and unknown option keys are therefore checked in the registry, before the
entry lock writes anything; the CLI keeps its own flag-named messages in front of that.
`autoCreated` is deliberately not a creation option — an explicit link that deleted itself
with its last machine would remove something its owner still meant to use — and an
unknown key is refused rather than ignored, so it cannot be smuggled in. Lookups hand out
copies: the in-process cache is a write-through workaround for Bun on Windows, and a
caller mutating a cached `members` array would change what every later lookup in that
process sees.

The group check is about shape, not resolution: QEMU resolves `mcast=<group>` itself, so
a host name or an `inet_aton` shorthand (`230.1`) passes through as it always did from
`--group`. Only a four-part numeric address outside 224.0.0.0/4 — its parts read as
`inet_aton` reads them, so `010` is octal — and any `,` `:` `=` or whitespace (which would
end the value or start another netdev option), is refused. Explicit-port creates take the
registry-wide lock like allocation does, so an allocator never scans past a create that
is about to write its port.

Lookups also read the disk, not the cache. A cache that outlives the write it covers is
stale in the other direction: a long-running library caller kept listing a link another
process had removed. On POSIX the disk always wins; on Windows this process's own copy
wins for one second after it writes, the window the Bun read-after-write bug needs.
Allocation still unions disk and the whole cache (over-counting only skips a port), and
before it reports the range exhausted re-checks against the disk plus this process's
recent own writes (none on POSIX).

#### Still open

`dgram` and `listen-connect` both cap at two machines, and `mcast` — the N-way answer —
is broken on macOS. **quickchr still has no 3-node rootless L2 segment on macOS.** That
was true before this change; it is now explicit rather than presenting as a RouterOS
fault. Tracked in #167.

The in-repo alternative is a frame-repeating hub, and since `start` returns and `--bg` is
not a detach (#159), there is no process to host one — a hub is a daemon, and "no daemon"
is a standing design decision. So the work goes into making `mcast` usable instead, via
two independent defects.

**Ours — fixed (#409):** quickchr used to pass no `localaddr=`, so
`net_socket_mcast_create()` fell back to `imr_interface = INADDR_ANY` and set no
`IP_MULTICAST_IF`, and the group rode the host's default multicast interface — the LAN
NIC — rather than loopback. `IP_MULTICAST_LOOP` governs local delivery, not scoping. That
had two consequences. The LAN leak (two people on one LAN with the default group joining
each other's segments) was a reading of the code plus `netstat -gn`, never a two-host
repro. The other was demonstrated: on Linux the looped-back frames met the host firewall
as inbound traffic on the NIC and were dropped — six CHRs on one group, `/ip/neighbor`
empty, 0 frames in 70 s (tikoci/m2ir#5) — while a host-only test with `127.0.0.1` as the
interface delivered.

Every mcast netdev now carries `localaddr=127.0.0.1` (`mcastNetdev()` in `network.ts`, the
one builder for the named-socket, raw-specifier and `qemu.ts` fallback paths). Linux `lo`
has no `MULTICAST` flag and does not need one: the membership and the send both land on
it, and three CHRs on one group ping each other with the group on `lo` alone
(`test/integration/mcast-loopback.test.ts`, which also reads `/proc/net/igmp`). There is
deliberately no knob: a segment meant to reach other hosts is a bridge or a
`--qemu-arg` netdev, not a named socket. The cost is host-side capture — a listener must
now join the group on `127.0.0.1` as well.

**What it confines, exactly:** the join and the send, not the receive. Linux delivers
a group to every socket bound to `<group>:<port>` from any interface where *some* local
socket joined it — `IP_MULTICAST_ALL` defaults on and QEMU does not clear it (found in
the Codex review of #416, reproduced in a network namespace). So a member left running
from an older quickchr, still joined on the NIC, opens the segment to LAN frames for
as long as it runs. quickchr cannot set the option on QEMU's socket; the mitigation is
documented (restart every member of a link together after upgrading), not enforced.
The integration test checks membership via `/proc/net/igmp`, which proves the join is
on `lo` but not this receive path.

**Upstream — the macOS cause, corrected (#409, 2026-12-04):** this section used to say
`net_socket_mcast_create()` fails on macOS because it sets only `SO_REUSEADDR` and BSD
needs `SO_REUSEPORT` to share a multicast port. A probe on macOS 26.6.2 (Intel, HVF,
QEMU 11.1.1, CHR 7.25.2) says otherwise. QEMU **binds the socket to the group address**
and sends from it, and macOS refuses every `sendto()` from a socket bound to a multicast
address with `EADDRNOTAVAIL`. Raw sockets with QEMU's exact options: every bind
succeeded, including the second and third on one port, and every send failed, with the
membership on `lo0` or (without `localaddr=`) on `en0` alike. Adding `SO_REUSEPORT`
alone did not fix it; binding to `0.0.0.0` with both reuse options delivered to every
receiver. Real CHRs with the #409 argv: 2-node and 3-node both 100% loss in every
direction, neighbor tables empty. So this is a *send* failure, the same shape as the
sandbox one below, and it fails at two machines, not just past two. The upstream fix
is to bind `INADDR_ANY` (with `SO_REUSEPORT`) on BSD rather than the group — not just to
add the option. QEMU master `c1c18d1e640b64292859ce9f30f3c344edfb0294` (2026-09-19)
still binds the group. `test/lab/mndp/REPORT.md` saw the symptom; it did not check the
send's return value.

**quickchr cannot choose that bind.** Every multicast path in QEMU's `net/socket.c` and
`net/dgram.c` (QEMU master, read 2026-12-04) ends in `net_socket_mcast_create()` or
`net_dgram_mcast_create()`, and both bind the group:

- `-netdev socket,mcast=` and `-netdev dgram,remote.host=<group>`: create and bind
  their own socket.
- A passed fd with a multicast address (`socket,fd=…,mcast=` or `dgram,local.type=fd`
  with a multicast remote): QEMU "clones" it with the same create function and `dup2()`s
  over the caller's fd, so a socket quickchr bound to `0.0.0.0` is replaced.
- A passed fd with no multicast address: no destination is learned. `socket,fd=` sends
  to a zeroed address. `dgram,local.type=fd` uses `send()` and so needs a connected
  socket, and a UDP socket connected to the group drops every datagram whose source
  isn't the group, which is all of them.
- `socket,udp=<group>:<port>,localaddr=0.0.0.0:<port>` sends from a wildcard bind but
  never joins the group (so receives nothing on BSD) and never sets `IP_MULTICAST_IF`
  (so it sends on the LAN NIC).

So N-way rootless L2 on macOS needs a QEMU change (bind `INADDR_ANY` plus `SO_REUSEPORT`
on BSD), or a frame repeater, which is the hub-is-a-daemon question #167 already
weighs. Linux keeps the group bind on purpose: a wildcard bind would also accept
unicast UDP to the port from any interface, which is a worse leak than the one #409
closed.

**The two are independent, and it matters.** The macOS defect is QEMU's: a socket
bound to the group cannot send there, on any host. The Linux sandbox defect is the
host's: seccomp denies the send (`EPERM`) on an otherwise working QEMU. They were found in different environments by different
labs, neither reproduces the other, and fixing either leaves the other intact. Reading
"mcast is broken" as one story is how the sandbox finding ended up attached to a macOS
issue in the first place.

**Windows is a third, louder failure, and is refused.** QEMU's group bind is refused by
Winsock outright (`can't bind ip=<group> to socket`), so QEMU exits at startup rather than
running deaf. Unlike the other two it is a property of the platform alone, so it is
refused before anything is written or downloaded (#344): creating an mcast link, or
adding or freshly starting a machine with an mcast NIC (raw, or a named link that already
exists as mcast, say made on Linux in a shared data dir), is `INVALID_NETWORK` naming
`listen-connect`. A machine already saved with an mcast NIC is refused at resolution,
before spawn, exactly as `dgram` is on Windows: `NETWORK_UNAVAILABLE` instead of
`SPAWN_FAILED` quoting QEMU. Registry reads never create the `networks/` directory, so a
refused request leaves the data dir as it found it. All of these read one host
OS seam, `mcastHostPlatform()`, so the unit suite can pin it to Linux for fixtures that
create mcast links and still run on the Windows job. That leaves **Linux as the only platform where `mcast` works**; macOS cannot be
refused the same way only because nothing there fails until frames go missing, so it is
warned at create time instead.

**`mcast` stays opt-in either way.** Fixing both removes specific causes of silent failure,
but neither overturns the asymmetry that chose the `dgram` default — and the sandbox lab is
itself the cleanest evidence for that default, since `dgram` carried frames in the exact
environment where `mcast` could not send at all.

The precise form of the asymmetry, corrected: it is **not** that mcast failures are
undetectable. An active probe at create or start time — one unconnected `sendto()` to a
loopback group — catches the whole permission class cheaply, including the one that
actually bit (#169), and, if the probe socket is bound to the group the way QEMU's is,
the macOS `EADDRNOTAVAIL` too. What a probe cannot catch is the *delivery* class:
a downstream firewall, a VPN capturing the group, or another host already on it. The
durable difference is that a pair transport's misconfiguration is endpoint occupancy —
persisted, visible, and refused before spawn — whereas every mcast failure mode needs
an active measurement, and some are not reachable by one at all.

Nor is `mcast` the simpler mechanism it first appears: it removes slots, roles and start
order, but trades them for group and port allocation, which is where the
three-links-one-port collapse above came from — and a group collision merges segments
silently where a slot collision refuses.

One correction on the record, since the earlier draft of this section got it backwards.
The external lab's sandbox report was marked *unverified*, with the guess that it probably
only restricted internet-bound UDP. Both halves were wrong: the block is real, it is at the
syscall, and loopback multicast fails independently of egress. The lesson is the one this
section already argues elsewhere — the answer came from running the commands on the actual
host, not from reasoning about what a sandbox is likely to permit.

### The registry is the only record of a half-started machine's links (#350)

`start()` joins its named sockets (`registerSocketMembers()`) before its first
`saveMachine()`, because the resolver needs the slot. A start killed in that window
leaves a machine directory with no `machine.json` whose name is still in each link's
`members` and `endpoints`, and nothing else records which links those are. So
`removeOrphan()` scans the registry and drops the name from every entry that lists it
(`releaseSocketMemberships()`, each entry under its own lock, as the normal remove path
does). It runs after the #294 live-QEMU refusals, so a refused removal changes nothing,
and before `removeState()`, while the machine lock is still held: once the directory is
gone the name is free, and a new machine of the same name could join a link first and
lose its claim.

The scan is strict, because a link it can't read is a link it can't clear: deciding "this
entry doesn't list the machine" from an unreadable or invalid record, then deleting the
directory, recreates #350. So links are enumerated by filename (a record's own `name` field
is not its identity), each is read under its lock straight from disk, and a registry
directory or entry that can't be read, isn't JSON, isn't a named-socket record, has no valid
link name, or names a different link throws `STATE_ERROR` before the machine directory is
deleted. Links released before the bad entry was reached stay released. A missing registry or
a vanished entry is still benign.

Claims are matched by the directory they name, not by spelling: a registry member counts as
this machine when its machine directory is the same device and inode. On a case-insensitive
filesystem `LAB-B` and `lab-b` open one directory, and a start can claim a link under either
spelling, so both are released. On a case-sensitive one they are two directories, and the
other machine's claim is kept.

**Links already stuck** by a removal before this fix still list a machine that has no
directory at all. #352 settles that separately; see the next section.

### Dead named-socket members are pruned where membership decides something (#352, decided 2026-11-30)

A registry member is **dead** when nothing that could be its machine directory
(`getMachineDir(name)`) exists: `isDeadMember()` counts a missing path (`ENOENT`), a parent
that isn't a directory (`ENOTDIR`), and a path that is something other than a directory (a
regular file, which `quickchr remove` can't clear either). A path that can't be stat'ed for
another reason (permissions) is kept. That can only be a leftover. Every member
comes from quickchr's own `start()`, which creates the machine directory and holds its lock
before it joins; a normal removal releases memberships before it deletes the directory; and
the package root exports no way to add a member. A directory with no readable
`machine.json` is **not** dead: it may be a start in progress, or a half-created machine that
`quickchr remove` clears (with its memberships, after #351). Pruning it would take an end
out from under a start that is about to spawn QEMU on it.

A dead member does harm in exactly two places, and is pruned in exactly those two:

- **`removeNamedSocket()`** drops dead members under the entry lock, then refuses while
  any machine is left, as a member **or** as an endpoint holder: removing the entry unlinks
  the endpoint sockets, so a live holder missing from `members` still counts. The error
  names only live machines. Its signature and return value are unchanged.
- **`joinNamedSocket()` into a full two-member link** drops dead holders (never the joiner
  itself) under the same lock before refusing. A link with a free end, and `mcast`, are
  never pruned here. `start()`'s pre-flight `assertNamedSocketsHaveRoom()` runs before any
  I/O and only reads, so it doesn't count a dead holder as holding an end; the join does the
  write.

Nowhere else: `getNamedSocket()`, `listNamedSockets()` and `doctor` only read, and nothing
prunes in the background. `addSocketMember()`, an internal and test helper, doesn't prune
either. The prune shares `dropMembers()` with #351's `releaseFromEntry()`, reads the entry
fresh from disk under its lock, and writes through `saveEntry()`, so this process's own
Windows read-after-write handling (`OWN_WRITE_GRACE_MS`) still covers the result. Unlike a
release it never deletes the entry, even an auto-created one left empty: its caller is about
to join it or remove it. A link with no dead members isn't written at all. `saveEntry()`
writes to the record's own `name` while only the requested link's lock is held, so a record
whose `name` doesn't name its own file is refused with `STATE_ERROR` instead of pruned: the
write would overwrite a different link. A spelling that differs only in case counts as its
own where the filesystem folds case (`socket::LAB` reading `lab.json` on macOS or Windows),
so the lock, the write and the cleanup all land on one file. That is checked twice, on
inodes compared as bigints (OverlayFS inodes can exceed 2^53): both spellings must reach the
lock file the caller just created exclusively, and the registry file must be one regular
file with one link. A symlink, hard link or bind mount doesn't count: it has its own lock,
and a write through the record's name would land on the other entry. A `name` that isn't a
string never counts. The same refusal guards every other
write that reads a record under one name's lock: a join or `addSocketMember()` checks before
it claims an end, even when a free end means no prune; a leave checks before it drops a
machine the record lists; and a machine's removal (#351's strict read) checks too. A leave
from a link that doesn't list the machine writes nothing, so it keeps even an empty
auto-created entry. Deleting a link is not a rewrite: `networks sockets remove` deletes the
file it was asked for, whatever its record says, once nothing holds it and no dead member
needs a rewrite to drop.

A start propagates the refusal, and a registry lock timeout, as it does a full link — on an
`mcast` link too, whose membership is what keeps the link from being removed while in use —
instead of warning and spawning with no endpoint claimed. Its rollback releases only the
links it joined: a link it never reached may hold a membership from before.

The pruned names surface through internal helpers, not the package root: the CLI's
`networks sockets remove` calls `removeNamedSocketPruning(link, onPrune)`, the same
single-lock removal with a callback, and prints `staleMemberMessage()` to stderr for each
member dropped (before a refusal too, since the prune is kept); and `start()` passes an
`onPrune` callback that sends the same line to its logger's `warn`. One lock covers the
prune and the removal, so a member that dies between two passes can't be dropped unnamed. `doctor` adds a **Named sockets** warning from
`findSocketMemberIssues()`, a lock-free read that creates nothing, listing dead members
(cleared by the next remove of that link, or by a start that finds both of its ends taken;
on an `mcast` link or one with a free end, only the remove clears it) and members whose directory has no
`machine.json` (cleared by `quickchr remove <name>`). It is silent when every member is
consistent.

### An unusable registry entry is never a missing link (#418)

A registry file that exists but can't be used — unreadable, not JSON, not a named-socket
record, a record a start couldn't launch (`mcast` without its group and port,
`listen-connect` without its port), a directory at `<link>.json`, or a symlink to a missing
file (which reads as `ENOENT` but would still be replaced by a writer) — used to read as
"no such link": `reloadEntry()`
swallowed every error. `listNamedSockets()` then dropped it, `createNamedSocket()` and a
start's auto-create (`joinNamedSocket()`) found the name free and wrote over it, and
`doctor` skipped it. Only `ENOENT` means missing now. Every read goes through
`parseEntryFile()`, so the lookups and #351's strict cleanup read accept exactly the same
records. A record's shape is checked on every read, not only on cleanup. Whether its `name`
matches its file is still checked only before a write (it needs the entry lock).

What each caller does with such a file mostly follows `list` and an unreadable
`machine.json` (#165):

- **A lookup of that link** (`getNamedSocket()`, a create, a join, a leave) is
  `STATE_ERROR` naming the file, what's wrong with it and the fix. A start on such a link
  therefore fails before it spawns. A leave during `stop` only warns, as it always has.
- **The public `listNamedSockets()`** throws `STATE_ERROR` naming every such file. Its
  return type has no place for a broken entry, and a caller reading the list as "the links
  there are" would recreate one over it. `scanNamedSockets()` returns the working links
  plus the unusable files. The CLI's `networks sockets` and `networks` overview use it: they
  show each one as an `unreadable` row with its fix and exit 0, and never print
  "No named sockets." while one is there.
- **`removeNamedSocket()`** refuses it with `STATE_ERROR`, unlike `quickchr remove` for a
  machine. It can't read which machines hold the link, and deleting the entry unlinks the
  endpoint sockets: a damaged record whose `endpoints` still name two running machines
  would cut their link (found in review). The fix says to repair the file, or to stop the
  machines on the link and delete it by hand.
- **`doctor`** adds a **Named socket registry** row with status `error` (so `ok` is false)
  from `findSocketRegistryProblems()`: an unreadable registry directory, such as a regular
  file at `networks`, or each unusable entry, with its fix. The rest of the report still
  runs. It reads the disk only, ignoring this process's Windows own-write grace
  (`OWN_WRITE_GRACE_MS`), so a file damaged just after this process wrote it still shows.

A read that finds an unusable file **keeps** this process's cached copy of the entry.
`portsInUse()` counts cached ports, and evicting one let a read-only `doctor` scan free the
port of a link still in use, so the next `mcast` link got the same group and port (found in
review). Across processes, `portsInUse()` still can't learn the port of an unparseable file;
that predates #418.

### Names are case-insensitive on every OS (#417, decided 2026-12-05)

The default filesystems on macOS (APFS) and Windows fold case, so `Lab` and `lab`
open one machine directory or one registry file. quickchr compared names by exact
spelling, and that kept producing bugs seen only on those hosts. `start lab` with a saved
`Lab` took the new-machine path and ran its checks (boot-wait reachability, capture dirs,
Windows' mcast refusal) against a machine that already existed. `add lab` created into
Lab's own directory. Sites were patched one at a time (`sameMachineDir()`,
`recordNamesFile()`).

**Decision: one rule everywhere, rather than following the filesystem.** Following the
filesystem would make behaviour differ by host, and Linux CI could never catch the
macOS/Windows cases. The cost is that Linux users lose names that differ only in case.

- `canonicalName(name, existing, kind)` (`names.ts`) is the one resolver. An exact match
  wins. Otherwise the single entry that matches ignoring case is returned. Two or more such
  entries with no exact match is `STATE_ERROR` naming them. No match returns the name as
  given (it is new). Letting an exact spelling win is what keeps two legacy Linux names
  that differ only in case reachable, including by the `remove` that clears one of them.
- `resolveMachineName()` (`state.ts`, from the directory listing) and `resolveSocketName()`
  (`socket-registry.ts`, from the registry's `*.json` files, plus this process's recent
  Windows writes to the same registry directory) feed it. Every public entry point resolves once at the top: `start`, `add`,
  `get`, `removeOrphan`, and each exported registry call. After that, the code sees only
  the on-disk spelling. Named-socket endpoint paths use the link's spelling, so machines
  on `socket::LAB` and `socket::lab` share one pair of ends.
- Creation refuses a name that differs only in case from an existing one: `add` with
  `MACHINE_EXISTS` before any I/O, `createNamedSocket()` with `STATE_ERROR`. Generated
  machine names skip a slot taken in another case.
- `doctor` warns, under "Names that differ only in case", about machines or links that
  differ only in case. Only a case-sensitive filesystem can hold them.

Concurrent creates in two spellings (found in review):

- **Links:** the registry's entry lock is keyed by the case-folded name
  (`<name lowercased>.json.lock`), so `Sw`, `sw` and `SW` wait for each other. Each locked
  call re-resolves the name once it holds the lock. A create that waited while another
  spelling was created is then refused, and a first join joins that link instead of
  auto-creating a second one.
- **Machines:** `claimNewMachine()` checks for a variant in another case under the
  allocation lock, which every create holds while it makes its directory.

More consequences of one link name (also found in review):

- **One NIC per pair link.** A machine with two NICs on one pair link, such as
  `socket::SW` and `socket::sw`, is refused (`INVALID_NETWORK`), since both NICs would bind
  the machine's one endpoint. `mcast` is exempt.
- **NIC property checks.** A restated NIC property compares link names case-insensitively
  (`sameTransport()`).
- **Two legacy links stay two.** Both checks above ask `sameSocketLink()`. Spellings that
  differ only in case are one link while the registry holds at most one file spelled that
  way. A case-sensitive filesystem can keep `Sw.json` and `sw.json` from before #417, and
  each is reached by its exact spelling. A NIC on each is allowed, and a restatement naming
  the other one, or a third spelling the resolver refuses as ambiguous, is a different
  transport. A registry directory that exists but can't be listed can't tell spellings
  apart, so only an exact spelling matches. That check reads the registry before the joins, so
  `registerSocketMembers()` also checks the links the joins actually returned: if `sw` is
  removed in between, the `sw` NIC joins `Sw`, and the start is refused.

Registry members are machine names. An older start on macOS or Windows could record `lab`
for the machine saved as `Lab`, so a member counts as this machine when it matches exactly,
or when it differs only in case and is not a saved machine of its own (`memberMatcher()`).
A join rewrites such a member to the saved spelling. On a case-sensitive filesystem that
holds both `Lab` and `lab`, only an exact match counts. A case variant counts only when it
names exactly one saved machine: with `Lab` and `lab` both saved, a member `LAB` is neither
one's. If the machines directory can't be listed, only an exact match counts. A variant
might be another legacy machine's, and dropping its membership could remove an
auto-created link that machine still uses. Removal still matches by
directory identity (`sameMachineDir()`, #351).

Instance credentials are keyed by the resolved spelling. Before #417, the exported helpers
keyed by whatever spelling the caller passed. When the resolved key is missing,
`getInstanceCredentials()` falls back to keys saved under another spelling (`aliasKeys()`).
Those keys are scoped to this data directory, and old unscoped keys are used only in the
default tree. Every alias must name this machine alone. The fallback is read-only: copying
the entry to the resolved key could overwrite a newer password saved concurrently. The
next save writes the resolved key, and that key wins from then on. If alias keys hold
different credentials, nothing is returned. `deleteInstanceCredentials()` deletes the
resolved key and every alias, so no older login answers afterwards. A reset, a removal,
or a `saveMachine()` that fails puts the store back with `snapshotInstanceCredentials()`.
The snapshot records each raw entry first, and restoring it replaces them all in one
locked store update. Restoring only the one login `getInstanceCredentials()` returned
would lose an alias that holds a different login.

On Windows, the own-write cache records the registry directory of each write. A disk read
never replaces a recent own write to the same directory, because the read may be stale.
A locked read-modify-write still works from the disk copy it read, and its save replaces
both the cached copy and the marker. A read in another directory drops the marker along
with the cached copy, so `recentOwnWrite()` never returns one directory's entry as
another's. `_setOwnWriteGraceMs()` lets the unit tests exercise these paths on every OS. If the machines directory can't be listed
(search permission only), `resolveMachineName()` returns the name as given, as the lookup did
before.

### NIC link properties are opt-in and per NIC (#335, decided 2026-11-29)

`speed` and `duplex` live on each `NetworkConfig`, not in the transport specifier and not in
the named-socket registry. A link is shared by two machines, but the rate a port reports belongs
to that port, and the specifier is the transport that every resolver and `=== "user"` check
reads. So the public `NetworkInput` (a specifier, or an object form carrying the properties)
is normalized once, in `resolveStartNetworks()`, into a bare specifier plus the properties.
`{type:"user"}` collapses back to `"user"`.

**There's no default.** The maintainer chose opt-in over defaulting virtio NICs to full duplex.
A default would need a speed as well, since duplex alone still reports no rate, and RouterOS
derives STP cost from the rate, so it would change what every existing machine reports. A
future default is its own decision, made on the measured guest table in
`qemu.instructions.md`.

**CLI grammar.** The first comma ends the whole base specifier, and each later comma is one
`key=value`, split at its first `=`. The base keeps its own colon grammar, so a future
colon form (#271) composes without touching option parsing. `parseNetworkSpecifier()` now
refuses a comma rather than folding it into a name or iface. Before, `bridged:en0,speed=1`
silently became iface `en0,speed=1`. The one input this costs is a TAP name with a comma: QEMU
reads a doubled comma as a literal one, so `tap:nic,,review` used to reach QEMU as `nic,review`.
The CLI now refuses it. The library form `{type:"tap", ifname:"nic,,review"}` still passes the
escape through verbatim, while `ifname: "nic,review"` fails QEMU's option parsing. The same
change makes the socket forms count their colon fields, so `socket:listen:5201:typo` is refused
instead of reading as port 5201. The grammar is deliberately not a general
QEMU `-device` passthrough. PCI placement (`bus`/`addr`) needs whole-machine layout
validation (#257), and stays out.

### Link state is a local, runtime-only port operation (#334)

`link()` / `set --link` is a typed front for HMP `set_link`, addressed by `etherN`, which maps
to `state.networks[N-1].id`. That is the default hardware identity RouterOS assigns in NIC
order (#257 keeps that order), so a guest rename doesn't matter and quickchr never asks the
guest. Bridge, bond and renamed names, and `qemuArgs` passthrough NICs, are out of scope.

**Local only.** It changes the named machine's NIC and nothing else. There's no peer traversal:
"cable pull" (both ends) and "silent member" (one end) are different faults, and the MLAG lab
needs both, so the caller says which by naming the machines. `stop()` stays a pure power cut
(#143) and doesn't drop the far end's carrier.

**Nothing persisted.** No desired link state is stored and nothing re-applies it. A new QEMU
launch starts every NIC up. Storing it would need the desired/runtime split (#58) and a rule for
every relaunch path (start, the device-mode power cycle), all for a fault-injection primitive. A
package install's activation reboot is a guest reboot inside the same QEMU, not a relaunch.

**Batch semantics.** Every port and state is validated before any monitor call. Then each port is
one `set_link` under the machine lock (op `link`), after the usual refresh and same-machine
check. HMP has no transaction, so the first failure stops the batch, and the error names what
applied and what wasn't attempted. There's no rollback: undoing an applied `down` could fail the
same way. A monitor *error* (timeout, socket gone) says the failed port's outcome is unknown.
Any non-empty HMP reply counts as a refusal, since success is an empty reply.

**CLI isolation.** `set --link` refuses the other `set` flags. A device-mode power cycle starts a
new QEMU and would silently undo a link fault, a package install reboots the guest under it, and
`--qemu-arg` needs a stopped machine. One call stays one kind of change.

### Packet capture is a filter from boot, switched, never added (#338, decided 2026-11-30)

`capture` is a NIC option fixed at creation and persisted with speed and duplex. Every QEMU
spawn (start, restart, the device-mode power cycle) reserves a new file per capturing NIC and
emits `-object filter-dump,id=cap<N>,netdev=net<N>,…` after that NIC's args, so the NIC args
themselves don't change (#257). `capture()` / `set --capture` reuse `link()`'s shape: `etherN`
addressing, validate-all-then-apply, machine lock (op `capture`), one `qom-set … status` per port,
an empty reply is success, nothing persisted, refused next to other `set` flags.

**Never added at run time.** A filter's `start_ts` is fixed when QEMU creates it, so one added
by `object_add` is whole seconds off the boot filter on the same NIC. A NIC without `capture` is
refused with the way to get one, rather than silently given a filter with a different time base.

**Files are reserved, not named.** QEMU opens the file with `O_TRUNC`. quickchr creates each one
exclusively first (`<port>-<stamp>.pcap`, `<machine>-<port>-<stamp>.pcap` in a caller's `dir`,
then `-2`, `-3`, …) and only then passes the path, so two machines writing into one directory,
or two starts in one second, can't truncate each other. Every spawn reserves its own files
(`buildAndSpawnQemu()`), the hardware-accel boot retry included. Reservation is all or nothing,
files are mode 0600 (QEMU keeps the mode, and a management NIC's capture carries REST Basic
credentials), and a caller `dir` inside the data directory is refused, because `remove` deletes
machine directories whole. A spawn that fails before QEMU opened a file (still empty) deletes it;
a QEMU that won't exit keeps its files. A foreground spawn publishes its paths to `machine.json`
before it blocks, and a first-boot rollback carries the paths of captures QEMU wrote. The machine directory's `captures/` goes with `remove`; a
caller's directory is never touched. The latest path is persisted per NIC (`captureFile`) so
`list --json`, `get` and `captureFiles()` can name it after the machine stops.

**`TZ=UTC` on every spawn.** `start_ts` is `mktime()` of the RTC's UTC date, so it is off by
the host's offset unless QEMU's zone is UTC (R1 grounded this on all three platforms). Paused
spans and `loadvm` still shift the virtual clock (R2); that is documented, not corrected,
because the only fix is re-creating the filter, which truncates it. Analysis helpers stay out
of quickchr (`tikoci/tzsp-sniff`).

### A NIC fault is a filter added at run time, at the head of the chain (#369)

`fault()` / `set --fault` is a typed front for the blackhole that #339's research
found (`test/lab/link-impairment/REPORT.md`): a `filter-redirector` with only an
`outdev`, on a `null` chardev. It drops every frame one way and leaves carrier up on
both ends, which `link()` can't do. It follows `link()` in everything else: `etherN`
addressing, validate-all-then-apply, the machine lock (op `fault`), any HMP reply text
is a failure, the first failure stops the batch and names what applied, nothing
persisted, and refused next to other `set` flags.

**One filter and one sink per port, switched in place.** `fault<N>` on netdev `net<N>`,
with its own chardev `fault<N>-sink` (a chardev takes one frontend). The direction is
the filter's `queue` (`egress`=`rx`, `ingress`=`tx`, `both`=`all`, named from the
netdev's side), and `qom-set … queue` changes it per frame. So egress → both is one
command with no moment where frames pass, and a port never has two filters to keep
consistent. Clearing is `object_del` and then `chardev-remove`.

**State is read from QEMU, never stored.** A change starts, under the lock, from one
`info network` (every netdev's filters with type, `netdev`, `outdev` and `queue`) and one
`qom-list /chardevs` (ids with types). A `fault<N>` counts as quickchr's only if it is a
`filter-redirector` on `net<N>` writing to `fault<N>-sink` with no `indev`. Anything else
holding the id, such as a `qemuArgs` filter that happens to be named `fault1`, is refused
with `STATE_ERROR` and never reported, changed or deleted. The plan from the snapshot is
zero to three commands, so a repeat is a no-op. A sink an earlier failure left behind (a
`null` chardev no filter uses) is removed before a new one is added, and by a clear, so
retrying a clear whose `chardev-remove` failed finishes it. A filter QEMU refuses after
its sink was added gets the sink removed again. `faults()` and `list <m>` read one
`info network` and `qom-list /chardevs` too, reading the filters on both sides of the
chardevs and retrying until the two agree and every fault filter's sink is listed. QEMU
refuses to remove a chardev a filter uses, so a missing sink means the reads came from
different moments, even when a batch and its undo (A → B → A) left both filter reads
identical. That makes the pair coherent against quickchr's own writers without a lock. One `info network`
reads every port at one instant, without taking the machine lock, so a read never waits
behind a lock holder. The record is checked again afterwards, so a machine removed,
replaced or restarted during the read is an error, not a stale answer. `fault()` itself
takes the lock, so a `start --fg` session (which holds it for its whole run) refuses
`--fault` from another shell, as it does `--link`. Each operation runs over one monitor
connection (`withMonitorSession()`) with the usual 5 s per-command budget. The ids
`fault<N>` and `fault<N>-sink` are reserved; an unused `null` chardev with a sink's id is
taken for one an earlier failure left behind. A batch is applied port by port, so a read in the middle of one can show
its first ports changed and not the rest. A filter that matches but writes to a sink that
isn't a `null` chardev, or one switched off outside `fault()` (`status=off`), counts as
not quickchr's: it is refused and not reported. HMP has no read-back for carrier
(`info network` doesn't show `set_link`), so status says "carrier untouched", not "up".

**Added at run time, unlike capture.** A capture filter is never `object_add`ed
because its timestamps would take a different base (#338). A drop has no such
property, and a fault that existed from boot would need persisted desired state (#58).

**At the head of the chain, so a capture is the guest's view.** QEMU walks a netdev's
filters head to tail for frames delivered to the guest and tail to head for frames it
sends, so the head is the wire side. Boot filters (`cap<N>`) are created first, and
`object_add` appends at the tail by default, which would have put the drop between the
guest and its capture: egress drops invisible, ingress drops captured. `position=head`
puts it on the wire side. A capture then shows what the guest sent, dropped or not, and
only what reached it, like a mirror port on the guest. The far end's capture shows what
crossed. `test/integration/link-fault.test.ts` checks both directions.

**Only the blackhole.** Partial loss, delay, jitter and rate need a process outside
QEMU, which would be its own repo (decided 2026-12-01 on #369). `filter-buffer` and
virtio-net `tx=timer` were rejected in the research.

### Background is not detachment, and `--bg` never claimed to be

`spawnQemu()` backgrounds QEMU and calls `unref()`. That is enough for the parent to
*exit* — QEMU is adopted by init/launchd and runs on — and it was read as detachment for
as long as nobody sent a signal. It leaves QEMU in the caller's process group, so anything
addressed to the group takes the VM with it: Ctrl-C in the terminal, a shell `timeout`, a
CI step teardown, an agent harness killing a command it thinks is stuck. The external lab
that hit this worked around it by wrapping every start in `nohup` (#159).

Windows had the right spawn for the wrong-looking reason. A Job Object terminates
everything inside it when the parent goes, and `Bun.spawn().unref()` does not escape one,
so that branch already used `node:child_process` with `detached: true` — and carried a
comment describing precisely the hazard the POSIX branch was exposed to. The two platforms
fail differently (a Job Object on parent *exit*; a process group on a *signal*), which is
why the asymmetry survived review: the Windows comment reads as Windows trivia rather than
as the general rule. It is the general rule, and `detached: true` is now set on both.

The *spawner* still differs, and deliberately. POSIX uses `Bun.spawn`, with its
`detached` verified here on Bun 1.4.2 rather than taken from the documentation — `test/unit/posix-detach.test.ts` is that verification. Windows keeps
`node:child_process`, because its Job Object escape is load-bearing and can only be
demonstrated on Windows. Bun documents `detached` as `UV_PROCESS_DETACHED` there, which
would probably collapse the two branches into one; that is a change to make from a Windows
reproduction, not from a doc claim. The first draft of this fix did unify them on
`node:child_process`, which review correctly called out as reaching for Node where Bun has
the API — the unification was the easy half, and the wrong half to keep.

Detaching does not weaken cleanup, because nothing that sweeps QEMU sweeps by group —
`scripts/ci-file-watchdog.ts` and the integration workflow both kill by process name. That
is worth stating rather than assuming: "the child outlives its parent's signal" and "a
wedged run leaks VMs" would otherwise look like the same change.

The naming half was not fixed quietly. `--bg` is already the default and only ever meant
"serial console goes to a log file instead of stdio" — it does not make `start` return
early, because `start` waits for readiness by contract. Both an external agent and the
maintainer believed it bought them something. The repair (#159, 0.5.0) is a separate flag
rather than a redefinition of `--bg` that would change what existing scripts get:

- **`start --no-wait`** (`StartOptions.wait: false`) returns once QEMU is confirmed
  running — past `spawnQemu()`'s 1.5 s early-exit check, with state and ports persisted —
  and leaves readiness to the caller. Measured on CHR 7.24.5 under HVF: the CLI returns in
  ~2 s, REST answers ~17 s later on its own.
- **Spelled `--no-wait`, not `--detach`.** QEMU *is* detached (above), so `--detach` would
  name something every start already does. What changes is whether the CLI waits, and
  `--no-wait` is the other half of centrs' `--wait <deadline>`:
  `centrs retrieve --quickchr <name> /system/resource --wait 5m` is the documented way to
  own readiness afterwards, and the CLI prints it as a tip.
- **Provisioning is refused with `--no-wait`, never skipped.** Provisioning runs against
  the booted guest, so the pair cannot both be honoured. That includes first-boot intent
  `add` recorded, which the caller did not retype — the case where skipping would be
  silent. `--fg` is refused too: a foreground start holds the console until QEMU exits.
- **`--bg` stays accepted as a deprecated no-op** that warns on stderr, so existing scripts
  keep working and learn the flag was never doing what they thought. The library default
  is unchanged: `start()` resolves ready.

### RouterOS 6 is a boot-only target, not supported RouterOS (#182)

A 6.x CHR downloads and boots under quickchr, but the REST readiness probe can never
succeed against it (6.x has no `/rest`), so `start` ran to its 180 s timeout and then
deleted a guest that had answered www, ssh and api from 15 s in. The decision is a narrow
**"track and boot"** contract, for one consumer: centrs needs a disposable 6.x router to
test the operations an agent needs for a v6→v7 migration (tikoci/centrs#386).

- **Readiness is a native-API `/login`** on guest 8728, built as a general alternative
  probe (`waitForApiReady()`, chosen by `readinessProbeFor(version)`) rather than a v6
  special case — a 7.x guest with REST disabled has the same problem. Two consecutive
  answers; a credential `!trap` counts as an answer, as a REST 401 does. Grounded on CHR
  6.49.23 under HVF (2026-10-21): empty `admin` gets `!done`; a bad password gets
  `!trap =message=invalid user name or password (6)` then `!done`; before RouterOS is up,
  slirp accepts and the probe times out (~20 s), then ready at ~22–25 s.
- **Not a bare TCP accept.** Under user-mode networking slirp accepts on the host side
  whatever the guest is doing (see `probeTcpPort()`), so a connect proves nothing.
- **Everything else is refused loudly, before download where possible**: every
  provisioning option and the post-boot `set` routes (`PROVISIONING_VERSION_UNSUPPORTED`,
  checked before the provisioning-window refusal, whose `clean` route would only lead to a
  second refusal), `arm64` (MikroTik publishes no arm64 CHR for 6.x), and every REST
  operation (`REST_UNAVAILABLE`, instead of a request that times out). The `secure-login`
  setting is a default, not a request, so it is not applied to 6.x.
- **CLI only.** The wizard refuses 6.x — every step it offers is provisioning.

### A failed first boot resets an `add()`-created machine, whatever failed (#182)

#187 made a first boot whose *provisioning* threw reset the machine instead of removing
it: disk back to the factory image, `machine.json` back to the record `add()` wrote. A
*boot timeout* on the same first boot still called `remove()`, so the two failure modes of
one boot disagreed, and the timeout threw away the options `add` recorded. Now
`_launchExisting()` snapshots the record whenever the provisioning window is open — not
only when there are provisioning options — and a timeout resets from it. A machine
`start()` created in the same call is still removed, and one that has booted before is
unchanged. The first-boot cleanup messages name `QUICKCHR_PRESERVE_ON_FAILURE=1`, because an
auto-removed machine is what hid #182's report.

### A restart timeout preserves the configured guest (#189)

Boot-timeout cleanup carries explicit intent: remove a machine created by this
`start()`, factory-reset and restore an existing never-booted machine, or stop and
preserve an existing machine whose provisioning window was closed. `_launchExisting()`
classifies from the refreshed authoritative record under the lifecycle lock,
before launch stamps `lastStartedAt`, PID or status. Supplying a restore record
for every restart would be destructive too: that branch resets the disk.

Preservation retains disks, credentials, provisioning history and persistent
configuration, while the shared stop path clears PID/status and releases socket
memberships. Older records with only `lastStartedAt` remain outside the provisioning
window. Diagnostics survive; recovery is retry or explicit removal, never an
implicit factory reset. The environment override still suppresses destructive
first-boot cleanup. Provisioning rollback is unchanged.

Synthetic launch tests cover all three cases, the override, stale snapshots in
both directions, disk sentinels and credential retention. The focused live
`restart-timeout.test.ts` injects a zero readiness-probe budget after a real
configured boot, exercises real launch/diagnostics/cleanup, then restarts and
reads back the guest identity with retained credentials. Whole-disk equality is
only asserted using synthetic sentinels; a live guest can write during boot.

### Out of Scope (decided)

Explicitly rejected, with rationale, so they aren't re-proposed:

- **Cloud deployment** — `tikoci/chr-armed` already does OCI + AWS; revisit only once local CHR is solid and provisioning/image layers can be reused.
- **Multi-CHR orchestration** — building blocks + `examples/`, not a framework (see *Scope Boundary*). Users/agents compose topologies.
- **`quickchr upgrade <name>` / post-provisioning mutation** — replaced by a future *config audit/verify* report (flags drift; user recreates). Re-provisioning has too many failure modes (version bumps, rotated creds, changed deps).
- **Packaging (Homebrew/Deb)** and **service management (launchd/systemd)** — lower priority than core; optional later.
- **Machine templates** — CLI flags are the template, API objects are reusable, the wizard always prompts. No separate template system.
- **`--no-ansi` flag** — ANSI is fine in text output (`grep`/`jq` cope); the real discipline (separate presentation from content) belongs in a centralized error-message surface instead.
- **`machine.json` → YAML** — staying JSON (pretty-printed) for `jq` users; YAML adds complexity without a matching benefit.
- **Separate multi-version/arch matrix runner** — the CI matrix + `examples/version-matrix` cover it.
- **Splitting `machine.json` into config and runtime state** (#58, declined 2026-12-04) — it stays one record. The TikTOML inventory format it waited on was declined (centrs#137), and shared tikoci config/state directories are tikoci-home's job (#295). Status refreshes already patch only `status`/`pid` under the machine lock (`markMachineStopped()`). Revisit only if a real orphaned-machine bug traces back to hand edits.
- **Netinstall workflow** (#396, declined 2026-12-04) — running netinstall into a blank VM works (`test/lab/pxe-netinstall/REPORT.md`), but the lab's installs came up as x86/arm64 RouterOS (board name `x86`/`arm64`, 24-hour demo license), not CHR, and it needs a non-virtio disk at runtime, which doesn't fit quickchr's machine model. The lab scripts stay as the recipe. #327 then dropped the NIC option ROM without adding the `--allow-pxe` flag it had proposed (decision 14).
- **WHPX acceleration on Windows** (#399, declined 2026-12-04) — not testable on hosted CI, and no local or extra-runner Windows testing is committed. See *Platform Support*.
- **A full QEMU argv preview** (#216, declined 2026-12-04) — `--dry-run` prints the resolved start options as JSON, and that is the contract (MANUAL). The final argv needs version resolution (network), the image and QEMU/firmware, while dry-run deliberately works offline without them. A placeholder argv would be worse than the JSON.

### Document Maintenance

DESIGN.md is the living home for design decisions and rationale. At the end of any significant work session, agents should review whether new implementation details, design decisions, or discovered constraints belong here. Open/close work in **GitHub Issues** — not BACKLOG.md (see CONTRIBUTING.md "Tracking work"); record grounded RouterOS/QEMU behaviour facts in the narrowest scoped doc (`.github/instructions/*.md`, `docs/`, or `test/lab/<topic>/REPORT.md`); add a CHANGELOG.md entry for user-facing changes. Treat this as a lightweight checklist, not a gate.

## Exec fallback requires evidence of non-delivery (#135, #222)

`exec()` accepts arbitrary scripts, including non-idempotent writes. A reset or
timeout without an HTTP response cannot establish that the guest never ran the
script. Auto therefore surfaces ambiguous failures instead of replaying them,
even when a reset could also mean www is disabled. It retries and falls back to
console only for refused or unreachable connections. Unknown errors fail closed.
The existing `rest()` reset policy is independent of this script-execution contract.

The integration regression forwards a command to real CHR, waits for its response,
then resets the client connection and reads back a guest counter to prove single
execution. A separate slow script covers timeout handling. Safe console fallback
is exercised by removing QEMU's host REST listener, producing a genuine refusal.
These repair the demonstrated fallback defect; the historical arm64 failure's
root cause remains unproven.

## Explicit guest shutdown (#143)

`stop()` remains a power cut (QEMU SIGTERM, then SIGKILL), the primary teardown
primitive and the mechanism used for device-mode confirmation. `shutdown()` is a
separate bounded operation: one `/system/shutdown` via REST and independent process
exit observation share a 10-second default grace budget, followed by the existing
hard-stop escalation if needed. CLI seconds and library milliseconds are explicit;
the library does not resolve the CLI's environment override.

The HTTP result is diagnostic evidence, not the completion signal. On CHR 7.24.5,
x86/HVF and arm64/TCG returned HTTP 400 `interrupted` while successfully halting
(see `test/lab/shutdown/REPORT.md`). No QGA/ACPI/console selection framework is
needed. Request failure still waits out the grace budget and reports forced
fallback if QEMU survives. `guest-exited` means no host stop signal was required;
it does not promise ROSE, container or filesystem durability.

The entire operation holds the existing per-machine lock, refreshes the machine
before acting, and uses shared stopped-state cleanup without recursively taking
the non-reentrant stop lock. It confirms QEMU exit before clearing the PID or
releasing named-network membership. Lock wait, hard-stop escalation and final
exit verification are separate bounded phases outside the guest grace budget.

## Download origin: one documented host (#146, #243)

quickchr downloads RouterOS artifacts from `download.mikrotik.com`, the host MikroTik
documents. It does not choose between origins at runtime: there is no CDN-first mode
and no fallback from one host to another. Another origin is only ever a value the
user sets for the configurable download base URL (#243).

`cdn.mikrotik.com` is such a value. `test/lab/download-origin/REPORT.md` (2026-11-21)
found it serves byte-identical artifacts for the 12 paths sampled (CHR image and
all-packages, x86 and arm64, three versions), with the same `.sha256` files and the
same compared headers (status, size, ETag, Last-Modified, range). Channel files were
not compared across hosts. Errors, stalls and paired throughput showed no consistent
difference from `download.mikrotik.com` locally or on GitHub's Linux, macOS and
Windows runners. Both names resolve to the same MikroTik /24 in Riga, so it is not
shown to be a geographic CDN. It is undocumented for RouterOS artifacts, and its freshness at a release
boundary was not observed. The maintainer is asking MikroTik whether it is a
supported origin.

## Frozen boot + continue (#214)

Some lab workflows must touch the guest before RouterOS init runs. The driver:
CHR's `:beep` speaker driver is skipped when CPUID reports a hypervisor, and
patching the 2-byte gate in guest RAM via gdbstub before sys2 init unlocks
PC-speaker capture for acoustic testing (verified on CHR 7.25, QEMU 11.1.2).
`start --frozen` boots held at reset (`-S`) with a gdbstub; `quickchr continue`
resumes. The RAM patch itself stays in the harness, not quickchr.

The gdbstub is a unix socket (`-gdb unix:<machineDir>/gdb.sock,server=on,
wait=off`), not `-s` (TCP :1234): no port bookkeeping, no parallel-VM
collisions. `wait=off` is required so the spawn never blocks waiting for a
client. Measured: `info status` reads `paused (prelaunch)`; gdb attaches with
the CPU at the reset vector `0xfff0`. POSIX-first by scope — a Windows TCP
fallback (e.g. `portBase+9`) is parked as a follow-up, and the integration test
is gated off win32 until it lands.

`frozen` is per-boot intent, like `--no-wait`, not persisted config: stopping
clears the marker and a later plain `start` boots normally. `status` stays
`"running"` while frozen — without a third status value — so `isMachineRunning()`,
`stop`/`remove` (host-side SIGTERM works on frozen QEMU unchanged), and the
`--all` filters keep working untouched. A never-continued frozen machine can
never produce `BOOT_TIMEOUT`, by construction: the boot wait is skipped
entirely, and `start` returns after the spawn early-exit check.

`continue` is one existing primitive — `monitorCommand("cont")` — plus the
promise `start` makes: REST-ready by default, `--no-wait` to return
immediately, `--timeout-extra` extending the resume wait like `start`. It
checks `info status` first, so a guest gdb already resumed just clears the
marker (idempotent); a QEMU-level `cont` error throws `PROCESS_FAILED` before
the marker is touched (same `/^error/i` contract as savevm/loadvm); a dead pid
is `MACHINE_STOPPED`; a wait that never reaches REST is a genuine
`BOOT_TIMEOUT` with `preserve-existing` cleanup. Deliberately out: no frozen-specific hint on `exec`/`get` failures,
and no `savevm` refusal on prelaunch VMs (snapshot is already tricky business;
QEMU accepts or errors on its own).

## Pause and in-place reset (#375)

Two in-process faults for lab topologies, researched in #364: a guest that hangs
while its NICs keep carrier (a hung switch), and a power cycle that keeps QEMU.

- **`pause()` is monitor `stop`, not SIGSTOP.** `stop` freezes the guest clock, so
  on Linux/KVM RouterOS never sees the hang and its watchdog cannot reboot it (on
  macOS/HVF a long *first* pause after a boot can still reboot it on resume; see
  MANUAL.md and #377); the monitor keeps answering and the QGA chardev socket still
  accepts connections, though the paused agent cannot reply; and it works the same
  on Windows. SIGSTOP is a different
  fault (a hang the watchdog ends with a reboot) and is not offered.
- **`paused` is its own marker, not `frozen`.** `frozen` means QEMU was launched
  with `-S` and a gdbstub and the guest never booted; `paused` means a booted guest
  was held. Both are live markers cleared with the pid (`finalizeStoppedState()`,
  `markMachineStopped()`, `clean()`, a relaunch). `status` stays `"running"`, as for
  `frozen`, so every running-machine check works unchanged. `continue()` clears both.
- **Guest requests fail fast on a paused machine.** `rest()`, `exec()` (every
  transport) and `qga()` throw `MACHINE_PAUSED` instead of waiting out their own
  timeout, reading the marker from disk so a handle made before a `quickchr pause`
  in another process sees it. `shutdown()` power-cuts at once and reports `forced`:
  the guest cannot act on `/system/shutdown`. The alternative — documenting the
  wait — would make every `exec` against a hung switch in a test cost its timeout.
- **`reset()` is `system_reset` on that machine only.** QEMU, its PID and its sockets
  stay up, so no link is re-established. It never touches far-end carrier: a lab
  that wants the neighbor to see a cable drop calls `link()` on the peers, as
  `examples/mlag`'s power-cut step does. **A reset always ends with RouterOS
  booting**: QEMU leaves a held guest in `paused (prelaunch)` after `system_reset`,
  so `reset()` resumes it and clears both markers. The other choice (reset but stay
  held) has no use a `pause()` after the reset doesn't cover, and would make
  `reset()`'s REST wait impossible to keep. A reset whose REST wait times out is a
  `BOOT_TIMEOUT` with the usual report, but QEMU is left running: stopping it, as
  `continue()`'s timeout does, would pull every link the reset exists to keep.
- **Every QEMU spawn starts with fresh markers.** `buildAndSpawnQemu()` clears
  `paused` and sets `frozen` from the launch config before any path can record the
  new pid or save the record, so neither a foreground exit nor a still-running
  spawn failure can carry the previous process's marker.
- **Monitor replies are confirmed, not assumed.** `pause`, `reset` and `continue`
  read `info status` and send `stop`/`cont`/`system_reset` with the final prompt
  required; an unrecognised status, a close before the prompt, or an `error…` reply
  is `PROCESS_FAILED`, and the `paused` marker is set only after QEMU reports the
  guest held.

## Managed macOS networks (#256, decided 2026-11-11)

**Root lives in the network, once; machines stay unprivileged.** Every vmnet mode
needs root (grounded on macOS 26.6.2, see the research doc). quickchr never runs QEMU
as root for this. `quickchr networks create <net>` installs one LaunchDaemon per
network, running socket_vmnet as root, and machines attach to its socket with
`-netdev stream` as the user. Only `create`, `restart` and `remove` need sudo;
`status` does not. Every sudo step is disclosed first (`--dry-run` prints the script).

- **The network's name is the specifier machines already use**: `shared` or
  `bridged:<iface>`. No new specifier syntax and no `machine.json` change; a
  managed network only supplies the socket the resolver already looks for. The same
  `bridged:<iface>` should name the Linux/Windows equivalent when #263 lands. A
  named `shared:<name>` waits until someone needs two shared subnets.
- **The helper is the upstream lima-vm release tarball, pinned**: tarball and binary
  sha256 are in `src/lib/vmnet-service.ts`. Not Homebrew. Installed to
  `/opt/quickchr/socket_vmnet/<version>/bin/socket_vmnet` (root:wheel), so versions
  can sit side by side and a plist always names a root-owned real path, never a
  Homebrew symlink in an owner-writable prefix.
- **quickchr-owned names**: label `dev.tikoci.quickchr.net.<slug>`, plist in
  `/Library/LaunchDaemons`, socket `/var/run/quickchr-net-<slug>.sock`, log
  `/var/log/quickchr/net-<slug>.log`, where slug is `shared` or `bridged-<iface>`.
  Detection prefers these sockets over Homebrew/lima ones, so a stale Homebrew
  `socket_vmnet` file cannot shadow a live quickchr network.
- **The plist is the record.** There is no second registry: `networks status` reads
  `/Library/LaunchDaemons/dev.tikoci.quickchr.net.*.plist`, `launchctl print`
  (readable without sudo) and a connect to the socket. That separates "no service",
  "service down" and "socket dead".
- **`--vmnet-interface-id` is pinned** at first create and carried across re-creates,
  because vmnet derives the host-side interface MAC from it.
- **Root acts on nothing the user can still change.** The root script writes the plist
  itself from content embedded in the script (a staged plist could be swapped while
  sudo waits for the password), copies the staged helper to a root-owned temp file
  beside the live one, hash-checks that copy and only then renames it into place (a
  mismatch leaves the old helper running untouched; Copilot review of #264), and
  refuses if any path from `/opt` to the helper, or the log dir, is a symlink, not
  root-owned, or group/world-writable, checked both before and after `install -d`
  (which follows a symlinked directory). `restart` bootstraps an unloaded job before
  `kickstart`. (Codex review of #267.)
- **The `remove` guard is per data dir, the service is per host.** The guard reads the
  invoking user's machines only. Other users (the socket is group `staff`), other data
  dirs and QEMUs started outside quickchr are not visible to it; MANUAL says so, and
  the `remove` plan says so at the point of action, with the confirm defaulting to no.
  A machine recorded as running whose pid is gone counts as stopped (read-only, not
  saved), and an unreadable `machine.json` is named as "not checked" rather than
  failing every `networks` command. (CodeRabbit review of #264.)
- **Attachment is judged from what a VM attached to.** The `remove` guard reads a
  running VM's QEMU argv for the socket path, since `bridged:auto` re-resolves by link.
  Under `sudo -H` the data dir is root's, so `create`/`restart`/`remove` refuse unless
  `QUICKCHR_DATA_DIR` names it.
- **No socket, no root: refuse.** With no socket for `shared`/`bridged:`, the old
  resolver fell back to native vmnet, which only works with QEMU as root. A normal
  user now gets `NETWORK_UNAVAILABLE` naming `quickchr networks create <net>`;
  running quickchr as root keeps the native path.
- **Accepted on hosted macOS, refused elsewhere (#270).** `managed-network.test.ts`
  runs the `shared` lifecycle on both macOS runner arches under `sudo -n`, judging
  recovery by guest traffic, and on Linux/Windows asserts the `NETWORK_UNAVAILABLE`
  refusals. Bridged runs on arm64 only: bridging a hosted x86 runner's only uplink
  loses the runner (`test/lab/managed-bridged/REPORT.md`). `networks status --json`
  exists for scripts and that test; a service that will not serve shows its log,
  which launchd leaves world-readable.

## Managed macOS networks and services — research direction (2026-11-07)

The next avenue is quickchr-owned privileged network setup and optional persistent
machine supervision, using this Intel Mac's bridged app-t3code workload to ground
the model. Replacing Homebrew service management does not require replacing the
socket_vmnet binary. Network jobs and machine runners may share deployment code
while retaining separate lifetimes and privileges. This is research, not an
accepted CLI/state schema or a change to current network-management behavior.

See [the research direction](docs/macos-managed-services-research.md) for scope,
current host observations, alternatives, and the staged evidence needed before
product surfacing; the first direct-QEMU experiment is preserved in
[test/lab/macos-launchd/REPORT.md](test/lab/macos-launchd/REPORT.md). Linux TAP/TUN
remains a later comparison, after a working macOS model establishes the boundary.


## MikroTik.com credentials: no OS keychain (#410, #283)

MikroTik.com license credentials resolve from explicit flags / `LicenseOptions`, then
both `MIKROTIK_WEB_*` env vars (or their `_FILE` forms), then the 0600 config file
`~/.config/quickchr/com.quickchr.mikrotik-web.json`, the same store per-machine logins
use. quickchr no longer calls Bun's `secrets` API (macOS Keychain, libsecret, Windows
Credential Manager) anywhere. Until #410 it was the fallback after the env pair, with
the config file used only when the API was missing or threw.

Why (maintainer decision on #283, option D):

- **Unbounded native waits.** A keychain read can block on an authorization dialog
  (macOS), a keyring unlock prompt or missing D-Bus session (Linux), or Credential
  Manager from a service context (Windows). Nothing bounded the wait, and there was no
  interactivity check. An agent, CI job or library caller that asked for a license
  without supplying credentials could hang. A timeout wrapper wouldn't cancel the native
  call or close the dialog.
- **Untestable per platform.** Each OS backend behaves differently and none can be
  driven from unit tests or hosted CI, so any gating (TTY checks, opt-ins, timeouts)
  would ship unverified.
- **Stay basic.** Flags, env and one file are the whole model and fully testable. The
  cost is OS-level protection at rest: the password sits in a 0600 file, like the
  per-machine logins always have. Users who want more use `_FILE` env vars pointing at a
  secret mount, or a password manager that exports the env pair.

Existing keychain entries are not migrated (maintainer, 2026-12-05). There is no code
path that reads the keychain, even interactively, so there is nothing to keep gated.
Users run `quickchr set <name> --license` once to save the pair again. MANUAL.md
("Moving off the OS keychain") has the per-OS command to delete the orphaned entry.
`test/unit/license-no-keychain.test.ts` guards both the source (no reference to the
API under `src/`) and runtime (every keychain method trapped while the credential paths
run).

The public `getStoredCredentials()` / `saveCredentials()` / `deleteCredentials()` keep
their `Promise` signatures for API compatibility, though nothing in them awaits.

## Credential file inputs and pending passwords (#323)

License credentials and custom-user passwords may come from mounted secret files.
The source adapter reads a UTF-8 regular file, strips one final line ending (and a
leading byte-order mark, which TextDecoder drops by default), and passes
an ordinary value into the existing operation. It never copies or removes the source
file. Explicit sources conflict with their file counterpart, and failed selected files
do not fall through to stored credentials. A complete license pair from flags/env/files
takes precedence over the saved credential file. Partial explicit pairs never borrow a
different stored account.

Custom-user passwords need to survive `add` until first start. The maintainer chose the
existing instance credential store for both inline and file inputs, rather than keeping
plaintext in `machine.json` or persisting a source path. `saveMachine` stores the password
and serializes a placeholder with `user.passwordStored: true`, independent of the
chosen password value (even when it equals that placeholder); a failed state commit restores the previous credential.
The first boot resolves the placeholder before launch and refuses a missing credential.
Its rollback snapshot keeps the original pending value in memory, so resetting the guest
and discarding its credentials can restore the original `add` intent, also after a failed
password override. `clean` still drops custom-user intent; `remove` deletes the credential.
Instance keys encode `[absolute data directory, machine name]`, keeping same-named
machines in separate trees independent. Legacy name-only credentials can only be read in
the default tree for an already-booted login; an override must supply them again. Pending
users always require a scoped entry, because a legacy entry has no known origin.
This does not add post-boot password rotation.


Instance-store read/modify/write updates use one bounded cross-process lock beside the
config file, shared by all machine names and data directories. A 0600 temporary file
is atomically renamed into place, so lock-free readers see a complete old or new map.
A failed lock release retains its handle in process and is retried before the next
acquisition. All config-store writers and deletions use that path; invalid existing JSON refuses an
update instead of losing entries. Orphan removal deletes matching credential keys while
the directory still exists, using the same directory-identity predicate as socket cleanup.

`sudo quickchr` (native vmnet on macOS, TAP on Linux) can write the user's store as root
when `HOME` is kept. The atomic replacement is chowned back to the store's owner (the
config directory's owner for a new store), and a lock directory root has to create is
created by quickchr and handed to that owner with `lchown`. Root never chowns entries
it did not just create: the lock directory belongs to another account, and following a
link planted there would let a quickchr-only sudo rule hand out arbitrary files. Lock
records are written 0644 whatever the umask, so a record root left (also from a root
process that died holding the lock) stays readable and its holder can be judged. Not
covered: root creating `~/.config/quickchr` itself on first use, which leaves a
root-owned directory, as the in-place writer before #323 left a root-owned store
(tracked in #366).
