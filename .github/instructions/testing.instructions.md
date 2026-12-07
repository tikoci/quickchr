---
applyTo: "test/**"
---

# Testing Instructions

## Test Structure

- `test/unit/` — Fast, pure tests. No network, no QEMU, no disk IO beyond temp dirs.
  A CLI subprocess test whose command fetches channel versions spawns the CLI with
  `--preload test/unit/helpers/upgrade-server-preload.ts`, which answers
  upgrade.mikrotik.com locally (#316). A live fetch there can use up Bun's 5 s test
  limit on a slow runner.
- A test that spawns processes gives each spawn its own `timeout` (`Bun.spawn` /
  `Bun.spawnSync` option), set inside the test's limit, and fails with the command,
  elapsed time and output when it hits it. When Bun's test limit fires first it kills
  the child, and the test then asserts on an exit code nobody chose (143, or a
  `where.exe` "not found" that read as a quickchr bug for weeks in #358).
- `test/integration/` — Requires QEMU. Gated by `QUICKCHR_INTEGRATION=1`.

## Framework

Use `bun:test` exclusively:

```typescript
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
```

## Conventions

- Test files: `*.test.ts`
- Use `describe`/`test` (not `it`)
- Integration tests: use `describe.skipIf(!process.env.QUICKCHR_INTEGRATION)`
- Long-running tests: set timeout as second arg to `test("...", async () => {...}, 120_000)`
- Temp directories: create in `import.meta.dir`, clean up in `afterEach`
- Spawned workers need explicit `env: { ...process.env, ... }` in `Bun.spawn()`:
  without `env` the child does not see runtime `process.env` mutations (verified
  on Bun 1.4.4), so a worker silently uses the real data dir instead of the
  test's — seen as `continue-*` workers polluting `~/.local/share/quickchr` and
  colliding on their monitor socket across runs (#214 review round)
- Env names are case-insensitive on Windows (`HTTPS_PROXY` and `https_proxy` are one
  variable), and every test file shares one `process.env`. Swapping a set of variables
  in one loop — set one spelling, then delete the other — deletes what was just set.
  Clear first, then assign: proxy variables go through `test/unit/helpers/proxy-env.ts`.
  The one-loop swap failed five windows-latest tests in #226: the two proxy tests, and
  three later orphan-dir tests that passed again once only the helper was fixed.
- Port-allocator unit tests pass a stub probe (`findAvailablePortBlock(..., isFree)`),
  never the live one: fixed test ports sit inside Linux's ephemeral range, so any
  outgoing connection on the runner can hold one and move the allocator a block (#332).
  Keep one test on the default probe, via `checkPortConflicts` on a single mapping
  for a listener the test opened (a whole block near 65535 overflows).
- Unix socket tests: use `join(tmpdir(), "quickchr-tmp-<name>")` from `node:os` — FUSE mounts (e.g. Multipass) don't support Unix domain sockets
- Always clean up CHR instances in a `finally` block so failures don't leak machines
- Reach CHR's REST API only through `test/integration/chr-rest.ts` — see below.
  The one allowance, for an incidental check in a `test/lab/` probe whose subject
  is not REST, is in `bun-http.instructions.md`

## Running

```bash
bun test test/unit/                              # Fast unit tests (always)
QUICKCHR_INTEGRATION=1 bun test test/integration/  # Integration (needs QEMU)
bun test                                         # All tests
```

### Targeting a RouterOS release

Integration tests boot `stable` by default. Set `QUICKCHR_TEST_TARGET` to point CHR boots
at another release — a channel (`stable`/`long-term`/`testing`/`development`) or a pinned
version (`7.22.1`, `7.24beta2`). This is the same knob the `integration.yml`
`routeros-target` dispatch input exports; tests read it via `test/integration/image-target.ts`.

```bash
QUICKCHR_TEST_TARGET=long-term QUICKCHR_INTEGRATION=1 bun test test/integration/
QUICKCHR_TEST_TARGET=7.24beta2 QUICKCHR_INTEGRATION=1 bun test test/integration/start-stop.test.ts
```

Unset/empty → `stable` (unchanged behavior). Version-pinned tests (provisioning's
`7.20.7`/`7.20.8`, library-api's `7.22.1`) ignore the override. An *old* pinned target will
fail version-gated provisioning/device-mode tests by design.

### Talking to CHR REST from an integration test

Use `chrGet()` / `basicAuth()` from `test/integration/chr-rest.ts`. Do **not** call
`fetch()`, and do not hand-roll a `node:http` request — both were present before
#69's B10 bite, and both made "was that reset the client or the guest?"
unanswerable on every `ECONNRESET`.

```ts
import { basicAuth, chrGet } from "./chr-rest.ts";

const resp = await chrGet(instance, "/rest/system/resource", basicAuth("testuser", "TestPass1"), {
  after: "createUser(testuser) during provisioning",
});
expect(resp.status).toBe(200);
```

Two things it buys:

- **One client.** `chrGet` wraps `restGet` from `src/lib/rest.ts` — the same
  `node:http` + `agent: false` + `Connection: close` path the library itself
  uses. This is *confound removal*, not a fix: run 30507484030 reset through
  `restGet` too, and `test/lab/bun-pool/` never reproduced the pooling bug.
- **Evidence.** If the request *throws*, `chrGet` runs the full boot-failure
  instrument set against the still-running machine and writes
  `<dataDir>/failures/post-readiness-failure-<machine>-<ts>.json`. A `status` you
  did not expect is not a throw — 401 is an answer, and several tests assert it —
  so assertions on `status` stay the caller's job.

`after:` is free text naming the credential or database change immediately
preceding the request (#69's suspected precondition). State it or omit it; never
guess. It is the field that turns "a reset happened" into "a reset happened right
after this".

**Use plain `restGet` instead when the call site expects to fail** — a
field-presence polling loop, a retry-until-settled block. A capture costs up to
`BOOT_FORENSICS_BUDGET_MS` (180 s), so one per retry would blow the test's
timeout collecting reports on a condition the loop is designed to ride out.

### Managed host networks (`managed-network.test.ts`)

`quickchr networks create|status|restart|remove` installs a root service on the host,
so its test is split by what the host supports, not by where it runs (#270):

- **macOS** runs the lifecycle: `create shared` under `sudo -n`, a CHR on it, `restart`
  under the guest (new helper pid, same QEMU pid, gateway echo again), a
  `launchctl bootout` that `restart` must reload, the `remove` guard, then `remove`.
  It runs on CI (`GITHUB_ACTIONS=true`, hosted macOS has passwordless sudo) and
  locally only with `QUICKCHR_TEST_MANAGED_NETWORK=1`. Without `sudo -n` it **fails**,
  it does not skip. It refuses to touch a managed network, or a machine with one of
  its names, that it did not create; cleanup removes only what the run added (its log,
  the helper if it installed it and no network still uses one, directories once empty).
- **Every other host** asserts the refusal: each `networks` lifecycle command and any
  `shared`/`bridged:` machine fail as `NETWORK_UNAVAILABLE` with nothing created.
  When Linux gets its own sudo-installed networks (#263), it moves to a lifecycle.

`managed-network-bridged.test.ts` bridges the runner's default-route interface and runs
on **Apple Silicon only**: on hosted macos-15-intel it lost the runner 3 of 3 times. It
requires a lease and the gateway's ARP reply; the runner's NAT gateway never answers a
bridged guest's ping and answers its DNS only sometimes. The full probe, DNS and ICMP included, is
`test/lab/managed-bridged/` (its REPORT.md has the runs).

Evidence lands in `<dataDir>/test-evidence/` (uploaded by `integration.yml`): a
summary per test always, and per failed phase the plist, `launchctl print`, helper
log, ownership, QEMU argv, guest state and every CLI call. Recovery is judged by
guest traffic (a gateway echo, then the guest fetching from a listener on the host),
never by the socket accepting.

### Diagnosing a boot that never becomes REST-ready

Turn the diagnostic knobs on when chasing a `BOOT_TIMEOUT`. All three are off by
default. CI sets `QUICKCHR_SERIAL_LOG` and `QUICKCHR_DEEP_BOOT_DIAGNOSTICS` on
every leg but deliberately leaves `QUICKCHR_PRESERVE_ON_FAILURE` unset — the
report survives cleanup on its own, and stranded machines risk tripping the
storage preflight on a full matrix.

```bash
QUICKCHR_PRESERVE_ON_FAILURE=1 QUICKCHR_SERIAL_LOG=1 \
  QUICKCHR_INTEGRATION=1 bun test test/integration/start-stop.test.ts
```

- `QUICKCHR_SERIAL_LOG=1` tees the guest console to `<machineDir>/serial.log` via the
  QEMU chardev `logfile=` option. It is the only way to see what RouterOS printed:
  the serial socket keeps no history, so attaching *after* the failure shows nothing.
  **It records the generated provisioning password in cleartext** — fine for
  throwaway CI/lab machines, do not enable it against anything you care about.
- `QUICKCHR_PRESERVE_ON_FAILURE=1` skips removal on a newly created machine's boot
  timeout or reset on an existing machine's first boot (#182). Previously booted
  machines always survive a restart timeout (#189). With the flag, the
  machine dir survives as it failed (QEMU is still stopped). Note the tests' own
  `finally { cleanupMachine(name) }` still deletes it — which is exactly why the
  report itself is written to `<dataDir>/failures/boot-failure-<machine>-<ts>.json`,
  outside the machine dir, with the log contents embedded. **Read that file first**;
  its `restProbe` field says whether the forwarded port ever answered at all.
- `QUICKCHR_DEEP_BOOT_DIAGNOSTICS=1` allows the one capture that writes to the
  guest: the counting-rule probe (a mangle `passthrough` rule + a burst of host
  probes), which is what separates "RouterOS dropped it" from "it never reached
  RouterOS". Automatically skipped when `QUICKCHR_PRESERVE_ON_FAILURE=1` — that
  flag means the failure state must be left alone.

All three are plain `process.env` checks (like `QUICKCHR_DEBUG`), not managed
`settings.ts` keys — they are developer/CI knobs, not user preferences.

#### Reading the report

Two prefixes land in `<dataDir>/failures/`, and they answer different questions:

- `boot-failure-*` — the machine never became ready. Start at `restProbe`; its
  `kind: "api"` means the readiness probe was the native-API login (RouterOS 6), so
  "first API reply" replaces "first HTTP response" in its summary.
- `post-readiness-failure-*` — the machine booted fine and a later request died.
  `restProbe` is `null` here (there was no readiness probe to fail); start at
  `trigger`, which names the failed operation, the error with its `code`/`errno`,
  `sinceReadyMs`, and the credential transition that preceded it. Everything
  below describes a machine that was working, so without `trigger` the report
  reads as a healthy machine and says nothing about what broke.

Both share one 20-report cap on the directory (`MAX_BOOT_FAILURE_REPORTS`), and
pruning orders by the timestamp in the filename, not by the filename — a prefix
added to `FAILURE_REPORT_PREFIXES` without a stamp would prune first.

Then read the fields in this order — they narrow from "where" to "what":

1. **`forwardProbe.ports`** — every forwarded TCP port classified as `served` /
   `refused` / `dropped` / `not-forwarded`. **Every port `dropped` points at the
   guest RX path; one port `dropped` next to healthy ones is service-specific.**
   Ignore `hostfwd.tcpConnect`: under user-mode networking slirp accepts on the
   host side regardless of guest state, so it reads "accepting" in all cases.
2. **`guest`** — the read-only serial snapshot (`/log`, `/ip/address`,
   `/ip/service`, `/ip/firewall/filter`, `/interface` stats, conntrack,
   `/system/resource`). `consoleReachable: true` alone is a result: RouterOS is
   alive and answering while REST is dead.
3. **`countingRule`** — present only with deep diagnostics on. `verdict:
   "guest-received"` means the SYNs arrive and RouterOS drops them;
   `"not-delivered"` means they never get there.

#### Test timeouts must outlive the boot budget

Do **not** hardcode a timeout on a test that boots CHR. Use
`bootTestTimeout()` from `test/integration/timeouts.ts`, which derives it from
`defaultBootTimeout()` for this host's arch/accel plus the forensics budget:

```ts
test("start → wait for boot → stop", async () => { … }, bootTestTimeout());
test("clean() resets disk …",        async () => { … }, bootTestTimeout({ boots: 2 }));
```

A hardcoded number that is *shorter* than the boot budget silently destroys
evidence: bun kills the test before `waitForBoot()` gives up, so
`captureBootFailure()` never runs and the failure arrives bare. That is exactly
what a 300 s literal did against the 480 s same-arch TCG budget (#106) — and why
#79 went unexplained for four reproductions.

## Integration Test Requirements

**Run integration tests before every `git commit` or PR.** They exist specifically because
quickchr spins up real CHR instances — unit tests cannot catch runtime issues like package
SCP timing, boot sequence, or port mapping problems.

We have QEMU available locally. There is no excuse to skip integration tests. To run:

```bash
QUICKCHR_INTEGRATION=1 bun test test/integration/
```

## What to Test

- **versions.ts**: URL generation, version validation, machine name generation
- **network.ts**: Port allocation, mapping generation, hostfwd strings
- **state.ts**: Save/load/list/remove machines (use temp HOME)
- **platform.ts**: Package manager detection, binary finding
- **qemu.ts**: Arg builder output (skip if QEMU not installed — catch MISSING_QEMU)
- **quickchr.ts**: Dry-run start, list, get, doctor

## Every New Feature Needs a Test

New library functionality must include an integration test that:
1. Starts a real CHR instance with `background: true`
2. Exercises the feature (package install, API call, etc.)
3. Asserts the expected outcome via the REST API or state
4. Cleans up with `instance.remove()` in a `finally` block

Example: `packages` option → verify via `/rest/system/package` that the package appears
as active after `QuickCHR.start` returns.

## A stub stops modelling the object the moment the source grows a method

`mock.module("node:child_process", ...)` in `windows-spawn.test.ts` returned `{ pid, unref }`.
Adding one `child.on("error", ...)` line to `spawnQemu()` made that stub throw a `TypeError` —
which landed in the test's own `try { ... } catch { /* may throw after spawn */ }`, so `unref()`
was never reached and the assertion failed with `Expected: true, Received: false`, naming nothing
about `on`. The call under test had become a no-op that the assertions could not see.

Two rules fall out, both cheap:

- **A catch-all around the call under test hides the call disappearing.** If a test swallows
  exceptions for a legitimate reason (here: `spawnQemu` may throw `SPAWN_FAILED` after the part
  being asserted), the assertions have to prove the code *got that far* — assert on something the
  stub records, not merely on an absence of failure.
- **Grow the stub with the source.** When production code starts calling a new method on a
  mocked object, every stub of that object needs it, and the new call deserves its own assertion
  (`expect(events).toContain("error")`) so the next person changing it gets a message about the
  right thing.

Windows-only tests are `describe.skipIf(process.platform !== "win32")`, so this class of break is
invisible locally and surfaces only on the `windows-unit-tests` leg. To check one without a round
trip through CI, force the branch in a scratch file — `Object.defineProperty(process, "platform",
{ value: "win32", configurable: true })` before the call, restored in `afterEach` — which
reproduces both the failure and the fix on a POSIX host in about two seconds.

## A top-level `mock.module()` of a source module leaks into every later test file

`bun test test/unit/` runs all files in one process, and `mock.module()` replaces the module for
the whole process. `mock.restore()` does **not** undo it (Bun 1.4.4: an `afterAll(mock.restore)`
in `snapshot-budgets.test.ts` left the same 28 failures). When `snapshot-budgets.test.ts` first
stubbed `channels.ts`, 28 tests in other files failed in the full suite (consoleExec,
monitorCommand, qgaCommand, cleanMonitorResponse, …). They passed file by file, and on the PR the
unit job never ran on that head because the branch was conflicting (#224).

Either isolate the mock in a worker subprocess (`test/unit/helpers/*-worker.ts`, spawned by the
test), or snapshot the real exports before mocking and re-register them afterwards:

```ts
const real = { ...(await import("../../src/lib/channels.ts")) };
afterAll(() => { mock.module("../../src/lib/channels.ts", () => real); });
```

Before calling a change that adds a module mock done, run the **full** `bun test test/unit/`, not
just the file you changed.

## CHR-Interacting Features Must Be Integration-Tested Before "Done"

**A feature is NOT done until its integration test passes against a real running CHR.**

Unit tests and mock tests are insufficient for any feature that:
- Sends commands to or reads from RouterOS (REST calls, provisioning steps)
- Interacts with the QEMU monitor, serial, or QGA channels
- Performs a hard reboot / power-cycle sequence
- Reads or writes RouterOS state (device-mode, license, users, packages)

**Do NOT treat a feature as done — closing its GitHub issue or adding it to CHANGELOG.md — until `QUICKCHR_INTEGRATION=1 bun test test/integration/` passes with a test that exercises that feature end-to-end.**

Rationale: the RouterOS REST API has non-obvious blocking behavior (e.g. `/system/device-mode/update`
holds the HTTP connection open until power-cycle confirmation). These behaviors cannot be caught
by unit tests and have caused previously "done" features to be broken in practice.

## CI Integration

Integration tests run in CI on every **push to `main`** (`main.yml`) across two runners:
- `linux/x86_64` (ubuntu-latest) → x86 CHR, KVM if available
- `linux/aarch64` (ubuntu-24.04-arm) → arm64 CHR, KVM if available

They do **not** run on PRs — PRs carry a required `Integration freshness` check instead
(latest completed `main.yml` and `ci.yml` runs on `main` must be green; see `ci.instructions.md`). To get
integration signal for a branch before merging, dispatch the reusable unit directly:
`gh workflow run integration.yml --ref <branch> -f platforms=linux-x86 -f test-filter=<file>`.
The weekly `sweep.yml` covers macOS/Windows platforms and the examples smoke harness.

Each runner auto-selects the CHR arch from `process.arch` — no test changes needed.

If a CI integration run fails, check (in order):
1. **Step summary** — last 80 lines of test output per runner
2. **`integration-logs-{platform}` artifact** — `qemu.log` for boot errors, `integration-output.txt` for test errors, `machine.json` for state
3. **Annotations** — `::error::` lines appear inline on the commit

See `.github/instructions/ci.instructions.md` for the full artifact map and failure diagnosis guide.

## Debugging Test Failures — Diagnosis Flowchart

**Never increase a timeout as a first fix.** It masks the root cause. Follow this flowchart:

| Symptom | Likely Cause | Fix |
|---------|-------------|-----|
| Passes alone, fails in suite | Stale CHR machine on same port (beforeAll cleanup incomplete) | Add machine name to `beforeAll` cleanup list |
| Hangs forever | Promise never resolves — missing timeout or Bun.secrets Keychain dialog | Check timeout patterns, check `MIKROTIK_WEB_*` env vars |
| Wrong/stale response data | Post-boot REST race (field not yet populated) | Add field-presence polling loop with deadline |
| Times out at full timeout | CHR not booting (QEMU issue, firmware issue) | Check `qemu.log` and `machine.json` in machine dir |
| HTTP 401 on unit test | Unit test mocks `globalThis.fetch` but code uses `rest.ts` (node:http) | Use `createServer` mock pattern (see `license.test.ts`) |
| ECONNRESET noise in output | Expected on fire-and-forget calls (device-mode power-cycle) | Ensure `.catch(() => {})` attached immediately to pending promise |
| Polls for 90s then fails | Error in response body misclassified as "pending" | Check classification function — RouterOS returns errors inside HTTP 200 |

### Buffered QEMU output needs an orderly QEMU exit

The WAV audio backend creates its file at startup but finalizes the RIFF header
on orderly exit. A local QEMU 11.1.1 experiment produced 44 bytes after monitor
`quit`, but 0 after a forced kill. `stop()` sends SIGTERM; on Windows that kills
QEMU without finalizing the WAV. This caused the same audio-test assertion on
all three firmware pins in run `41025051328`.

For buffered-output assertions, send monitor `quit`, wait for the PID to exit,
then call `stop()` to persist stopped state. A monitor connection reset during
quit is acceptable only with confirmed process exit and valid output. Keep the
WAV assertions on Windows; changing the library's stop contract is unnecessary.

### A failing test is a signal — masking it is forbidden

The flowchart above bans the timeout-bump. The same logic bans **every** move that turns
a red test green without understanding why it was red:

- **`skip` / `.skipIf` / `os`- or `arch`-gating a failing test is the worst of these.** A
  bumped timeout still runs the test; a skip removes it from the suite, so the bug it
  caught silently escapes tracking. Filing an issue alongside the skip does not make it
  safe — it just makes masking look responsible. Only gate AFTER a local reproduction
  proves a genuine, unfixable platform limit, and make the gate cite that repro.
- **"It's a platform limitation" is a hypothesis, not a conclusion, until reproduced
  locally.** We have QEMU here and can boot any CHR arch — x86 under HVF, arm64 under TCG
  (slow, but real). One CI run across a few runners is not a repro. Never substitute a
  remembered "known QEMU behavior" for an actual local experiment.
- **One CI failure must not cascade.** A single unverified red run is not license to edit
  `DESIGN.md`, API docs, a scoped instruction/doc, issues, or skills. Ground first; document second.

### Experiment First, Code Second

**MANDATORY for any REST/provisioning change**: Before writing or refactoring code, run a
live experiment against a real CHR to understand the actual behavior:

```bash
# Step 1: Use curl to see what the endpoint ACTUALLY returns
curl -v -u admin: http://127.0.0.1:9100/rest/system/license/renew \
  -X POST -H "Content-Type: application/json" \
  -d '{"account":"...","password":"...","level":"p1","duration":"10s"}'

# Step 2: Check RouterOS logs for the operation
curl -s -u admin: http://127.0.0.1:9100/rest/log?=detail

# Step 3: Use our own tool to probe the state
bun run dev -- exec <machine> ":put [/system/license/get level]"
```

**Evidence that must exist before any code change:**
- Actual curl output showing the exact response shape
- The specific field/value that is wrong or missing
- A concrete hypothesis ("field X is Y, should be Z, because...")

**Red flags that indicate guessing (do NOT proceed):**
- "RouterOS is flaky" — it's not; our logic is wrong
- "Increase the timeout" — something is failing silently
- "Switch HTTP library" — prove the library bug first with a minimal repro
- "Add retry logic" — retrying a broken command doesn't fix it

### Historical lesson (sessions 008-017)

The same suspected Bun connection-pool bug was "fixed" file-by-file 7 times because:
1. No instruction file documented the symptom and the shared client
2. Each session guessed independently instead of reading prior work
3. Timeouts were increased first (masking), then node:http applied file by file

The symptoms were real (checkpoints 011, 013, 017: a POST returning in <2ms with GET data,
stale SSH key listings in an exec response), but the pool was never shown to be the cause:
`test/lab/bun-pool/` and the #402 re-test (Bun 1.3.11–1.4.6-canary) never reproduced it.
Moving every caller onto `rest.ts` removed a variable; it is not a proven fix. It took 10
sessions because nobody ran `curl` first to see what RouterOS actually returned.

### Unit Test Mock Pattern

- **CHR REST code** (uses `rest.ts` → `node:http`): Mock with `createServer` from `node:http`.
  Listen on port 0 (auto-assign), pass port to function under test, clean up in `afterEach`.
- **External URL code** (uses `fetch()` directly): Mock with `globalThis.fetch = ...`.
  Only valid for `versions.ts`, `images.ts`, `packages.ts`.
- **The storage gate** (`admitStorage`: the operation's estimate plus
  the 2 GiB `storage-reserve`, see DESIGN.md "Storage admission"): a unit test
  that reaches `add()`/`start()` must not depend on the host's free space. Unit tests
  put `QUICKCHR_DATA_DIR` in the checkout, so the gate measures the **checkout's**
  filesystem, while `test/preload.ts` measures the real data dir. With those on different
  filesystems the preload passes and the test fails with `INSUFFICIENT_DISK_SPACE`
  (#193). Stub the gate itself with `test/unit/helpers/ample-storage.ts`, not `df`.
  The gate reads `df` on POSIX and `statfsSync` on Windows, and a `df` stub leaves
  Windows measuring the real disk. Import the helper in a worker, as
  `helpers/boot-timeout-worker.ts` does, or load it into a spawned CLI with
  `bun --preload`, as `orphan-machine-dir.test.ts` does. Either way it has to run
  before `quickchr.ts` loads. To test the measurement itself (`storage.test.ts`), use
  a child process: Bun resolves a spawned command against the PATH the process
  **started** with, so setting `process.env.PATH` at runtime does not reach the gate's
  `df`. Stub `statfsSync` there too, so the expected value is exact rather than a live
  disk reading. To test admission itself (reclaim, remeasure, refusal, leases), stub
  `storageProbe.freeBytes` in-process with `spyOn` and give it a sequence of readings;
  stub `storageProbe.filesystem` to model a second filesystem. The gate is
  `admitStorage()`, and `ample-storage.ts` replaces it with a no-op lease.
  Repro: a `df` fixture that reports under the reserve only for paths inside
  the checkout, put first on PATH for `bun test test/unit/`. The preload asks for the
  reserve alone on a unit run and for reserve + 2 GiB under `QUICKCHR_INTEGRATION`, and
  never evicts (`reclaim: false`): the suite must not prune the developer's own cache.
  A host whose data dir is short of space still stops in the preload, by design.

### Assert what quickchr owns, not what the runtime synthesizes

A unit test may only pin behavior quickchr actually decides. Two tests in #148 pinned
behavior **Bun** decided, and both went red on a runtime bump with no quickchr change:

- `rest.test.ts` asserted `Content-Length: 0` on a bodyless `DELETE`. quickchr sets that
  header only when it has a body — the `0` came from Bun 1.3's `node:http`. Bun 1.4 and
  Node 26 both omit it.
- `download.test.ts` asserted the `empty transfer` message for a malformed
  `content-length`. That phrasing depended on Bun 1.3 passing the bad header through with
  an empty body; Bun 1.4 rejects the response at the transport, so quickchr never sees it.

The failures were real gate signals, not noise — but they described a stale expectation
rather than a regression. Before rewriting such a test:

1. **Re-measure the runtime behavior** instead of reasoning from the old comment. The
   measured matrix in `download.test.ts` was Bun 1.3 data presented as fact.
2. **Ground the contract against a real device** when RouterOS is on the other end. The
   bodyless-`DELETE` question was settled by deleting a real `/ip/firewall/filter` rule on
   live CHR 7.24.2 over Bun 1.4.2 — wire bytes captured through a raw TCP proxy, no
   `Content-Length`, `204` back and a `404` on the follow-up `GET`. Only then was the unit
   contract changed to the absent header.
3. **Narrow the assertion to the invariant, never to "it throws."** The malformed-length
   test now asserts `DOWNLOAD_FAILED`, no published artifact, no leftover `.part`, and that
   the diagnostic never repeats the bogus size — all true on any runtime. Replacing it with
   a bare `toThrow()` would have deleted the finding that #119 bought.

A guard that is no longer reachable through the current transport (the `isInteger/>=0`
check in `download.ts`) stays as defense in depth and is commented as such — "no test can
drive it" is not the same as dead code.

**Then check the new assertion can fail.** Write the leftover/failure state the assertion
is supposed to catch, and confirm the test goes red. Four assertions in `download.test.ts`
read `existsSync(`${dest}.part`)` while `downloadToFile` actually writes
`<dest>.<pid>-<uuid8>.part` — including one in a test named *"no .part file survives a
successful download"*. They could never fail, so they had been reporting coverage of a
leftover-artifact invariant that was never checked. They now go through `leftoverParts()`,
verified by injecting a partial and watching all four go red. An assertion nobody has seen
fail is a claim, not a test.

## Lab Tests (test/lab/)

For longer single-test explorations that don't belong in CI:
- Semi-durable scripts to collect data, validate assumptions, make decisions
- May be re-run to recheck assumptions after code changes
- NOT part of CI — `bun test` doesn't run them unless explicitly pointed at `test/lab/`
- Use for RouterOS behavioral investigation (async commands, timing, REST semantics)
