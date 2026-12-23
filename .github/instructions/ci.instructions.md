---
applyTo: ".github/workflows/**"
---

# CI System — quickchr

## One CI run is a signal, not a fact

A red job tells you *something changed*, not *what is true*. Before acting on it:

- **Reproduce locally.** We run QEMU here (x86 under HVF, arm64 under TCG — slow but
  real). A failure seen only in CI is a lead to investigate, not a proven limitation.
- **Don't let one run cascade.** A single unverified failure is not license to sweep
  doc/code/skill edits. Above all, never `skip`/`os`-gate/`arch`-gate a failing test or
  example to green the pipeline before the behavior is reproduced and root-caused — that
  masks the bug (see `testing.instructions.md` and `examples.instructions.md`).

## Operating rules for CI failure work

These came from the CI reliability program,
[#110](https://github.com/tikoci/quickchr/issues/110), now closed. Code and this file cite them as
"#110 rule N", so keep the numbering.

1. **Classify by exact signature.** `runner lost communication`, `ECONNRESET`, `BOOT_TIMEOUT`,
   monitor-command timeout, console-reader truncation and cold-download timeout stay separate
   until a controlled repro proves they share a mechanism.
2. **Preserve evidence before tuning behaviour.** A run that dies without a last-known file,
   resource state or terminal classification can't yet drive a product fix.
3. **Use each workflow for its job.** `main.yml` is the release gate. `sweep.yml` finds
   cross-platform failures. A targeted `integration.yml` dispatch varies one factor. `test/lab/`
   records RouterOS/QEMU behaviour that needs a real repro.
4. **Budgets come from reviewed data, never from live runs.** Check in deterministic caps derived
   from a named ci-data window. A hang or a slow run must not raise its own future allowance.
5. **Timeouts nest.** An inner operation finishes or classifies before its enclosing
   test/file/step/runner boundary, with time reserved for cleanup and forensics. Lowering an outer
   envelope while an inner deadline stays unsafe is not a fix. The nesting is a set of
   path-specific partial orders, not one chain (see
   [#106](https://github.com/tikoci/quickchr/issues/106)).
6. **One run is a signal, not a fact** (section above). One green run is weaker still: it shows an
   intermittent didn't fire, not that it's fixed.
7. **An instrument is not a diagnosis.** A capture, watchdog or ledger counts as progress only once
   the work that consumes its output exists.

## The Bun runtime is pinned (`.bun-version`)

Every workflow installs Bun via `oven-sh/setup-bun` with **`bun-version-file: .bun-version`**.
That file holds one exact `x.y.z` and is the single source of truth for the tested runtime.
`bun run check` enforces both halves via `scripts/check-bun-pin.ts`: the pin must be exact
(no `latest`/`canary`/ranges), and every `setup-bun` step must read it rather than inline a
`bun-version:` that would drift.

**Why (#148).** Previously no call site set a version, so each run silently installed
whatever Bun was newest. Between 2026-08-05 and 2026-09-17 there were no `ci.yml` runs;
Bun 1.4.0 shipped in that gap, and the next run moved 1.3.14 → 1.4.2 on its own. Two HTTP
tests went red with **no repository change to point at** — the diff under review was
innocent, which is the expensive part. A runtime upgrade is a toolchain change and must
arrive as a reviewable diff whose compatibility results are visible in the same PR.

**To upgrade Bun:** edit `.bun-version` in its own PR and let the full matrix run. If it
goes red, that PR owns the incompatibility. Do not pin backwards to dodge a failure — an
old runtime is a debt that compounds silently, which is how #148 happened.

### Bun installs: no cache where the workspace drive varies

`setup-bun` caches the Bun install (`~/.bun`) through `actions/cache`, which stores the
path relative to the workspace. Restored on a runner whose workspace is on a different drive,
it unpacks beside that drive's workspace, and `setup-bun` then fails with `Unable to locate
executable file: C:\Users\runneradmin\.bun\bin\bun.exe` before any step of ours runs.

From 2026-11-30 the `windows-11-arm` pool has handed out runners with the workspace on `C:`
and on `D:`, same image version (20261123.225.2). The cached Bun had been written on a `C:`
runner, so the lab job `windows-arm64-qemu` failed on every `D:` runner (6 of 9 runs that day)
and passed on every `C:` one. That job sets `no-cache: true`; Bun is downloaded each run.

`windows-latest` jobs, including the required `Unit Tests (windows-latest)`, have had their
workspace on `D:` every time, matching their cache, so they keep it. If that pool starts
mixing drives too, the symptom is the same error, and the fix is the same `no-cache: true`.

## Action refs are pinned to SHAs (except the toolchain)

Every third-party `uses:` ref is pinned to an immutable commit SHA with the release version
in a trailing comment — `actions/checkout@<sha> # v7.0.1`, the form Dependabot writes —
following the pre-existing `oven-sh/setup-bun` style (#103, #118). A mutable `@v5` tag can be repointed after review,
and these workflows hold `contents: write` plus secrets, so action updates must arrive as
reviewable diffs. Dependabot (`github-actions` ecosystem, weekly) files the pin-update PRs,
so pinned refs still track latest instead of rotting.

**Toolchain exception.** `actions/setup-node` (2 refs in `release.yml`) intentionally stays
floating (`@v5`) — maintainer decision on PR #223, so the Node toolchain tracks latest
directly rather than through pin-update PRs. `oven-sh/setup-bun` stays pinned (10 refs,
untouched by #103); the Bun *version it installs* is managed separately via `.bun-version`
(see above).

**zizmor is not a CI gate.** A default zizmor run reports ~33 findings — 31 pre-existing
(template-injection, artipacked, and others out of scope for #103) plus the 2 intentional
setup-node floats — so gating was deferred pending triage (#228). Do not re-litigate
adoption until that triage lands.

## Workflow Overview

The repo has several workflows, each with a distinct purpose:

| Workflow | File | Trigger | Purpose |
|----------|------|---------|---------|
| **CI** | `ci.yml` | push/PR to `main`, `workflow_dispatch` | Fast quality gate (~3-5 min, no QEMU): lint, unit, Windows unit, PR freshness gate |
| **Main Integration** | `main.yml` | push to `main` (except docs-only — `paths-ignore`), `workflow_dispatch` | The continuous integration-test signal: full suite on linux/x86_64 + linux/aarch64 |
| **Main metrics → ci-data** | `main-metrics.yml` | `workflow_run` (each completed `main.yml` run), `workflow_dispatch` (`run-id`, backfill) | Folds a `main.yml` run's metrics into `ci-data` in a run nothing cancels (#279) |
| **ci-data push** | `ci-data.yml` | `workflow_call` only | The one fold-and-push of an integration run's metrics; called by `integration.yml`'s `aggregate` and by `main-metrics.yml` |
| **Weekly Sweep** | `sweep.yml` | schedule (Mon 05:37 UTC), `workflow_dispatch` | `all` platforms (linux-x86, linux-arm64, macos-arm64, windows-x86) + examples smoke. Windows runs the integration smoke subset. macos-x86 runs by explicit integration dispatch (#305). |
| **Integration** | `integration.yml` | `workflow_dispatch`, `workflow_call` | THE reusable integration unit — any platform × RouterOS target × test filter |
| **PowerShell Lint** | `lint-powershell.yml` | push/PR touching `examples/**/*.ps1` or `PSScriptAnalyzerSettings.psd1`, `workflow_call` | PSScriptAnalyzer over the `.ps1` example mirrors |
| **Release** | `release.yml` | `workflow_dispatch` only | One-click gate → tag/GitHub Release → npm publish from committed `package.json` |
| **RouterOS Versions** | `ros-versions.yml` | schedule (daily 04:17 UTC), `workflow_dispatch` | New-version check → dispatches integration on never-tested versions |
| **Lab** | `lab.yml` | `workflow_dispatch` (pick a lab or `all`), push touching `lab.yml`, `test/lab/doctor-timing/**` or `test/lab/windows-arm64-qemu/**` (not `.md`) | One job per `test/lab/*` grounding experiment that needs a real CI toolchain (e.g. host-OS OpenSSH/OpenSSL defaults). **Non-gating, must NOT be a required check** — findings go to the job summary + artifact and are written up in the lab's REPORT.md. Add a lab job per the framework header in the file. A lab that downloads from a third party (`download-origin`, #146) runs only when dispatched by name: not on push, not in `all` |

### CI pipeline (ci.yml)

```text
lint ∥ unit-tests (coverage) ∥ windows-unit-tests ∥ integration-freshness (PR only)
```

All four jobs run **in parallel** — nothing boots QEMU, so PR feedback lands in ~3-5 min.
Integration tests do NOT run on PRs; they run on every push to `main` except
docs-only pushes, which produce no run (see below).

### Main Integration (main.yml) + the PR freshness gate

`main.yml` runs the **full integration suite + examples smoke (+ PowerShell lint) on
linux/x86_64 + linux/aarch64** (the release bar) on every push to `main`, delegating to
`integration.yml`. Examples are part of the per-push flow, not a weekly extra. Superseded pushes are
cancelled (their signal is stale by definition — a cancelled run never counts as red).
That is allowed only because `main.yml` is **test-only** (house rule, `tikoci-ci`: data and
history-writing jobs never cancel). Its `ci-data` push used to run inside it, where a newer push
could cancel it mid-flight; it now runs in **`main-metrics.yml`**, a `workflow_run` follower with
`cancel-in-progress: false` + `queue: max` (#279). A `main.yml` run that was itself cancelled
records nothing — its cancelled legs would assemble a `fail` suite record.
Pushes touching only docs (`**.md`, `LICENSE` via `paths-ignore`) produce no run at
all — docs are validated by `ci.yml` on the PR instead (#218).

The **`integration-freshness`** job in `ci.yml` (PR-only, a required branch-protection
check) is the honesty contract for that arrangement — the `main`-health check. It reads the
latest completed run on `main` of **both** `main.yml` (integration) **and** `ci.yml` (lint,
unit, Windows unit), skipping cancelled/skipped runs and `pull_request` runs, and

- **PASSES** when both are green — with a note if `main`'s tip is newer than a run (a
  newer run in flight, or a docs-only push that produced no `main.yml` run);
- **FAILS** when either is red, naming the workflow and the run URL. A red `main` therefore
  visibly blocks ALL PRs until someone fixes it — the failure cannot rot quietly in the
  Actions list.

`ci.yml` was added in #397: `main` once stayed red on `ci.yml` for six weeks over one cspell
word because the gate read only the green `main.yml`. `ci.yml` cancels superseded runs on every
ref, which the house rule allows because this check skips cancelled runs. A red that is a
flake clears by re-running the failed job on `main` (the run's conclusion updates).

Verdict logic lives in `scripts/ci-freshness.ts` (unit-tested in
`test/unit/ci-freshness.test.ts`). **Override path** when the gate blocks you: fix `main`
first (usual case), or — if your PR *is* the fix — validate it (its own `ci.yml` run for a
fast-gate fix; an `integration.yml` dispatch on your branch for an integration fix), then
merge with an admin override; the next `main` push turns the gate green again.

**The check is a snapshot.** It reads `main` when the PR's `ci.yml` job runs, and branch
protection does not require PRs to be up to date (`strict: false`), so nothing re-runs it when
`main` changes. A PR checked while `main` was green stays green after `main` goes red, and a PR
checked while `main` was red stays red after `main` recovers. Once `main` is green again,
re-run the PR's `Integration freshness` job (`gh run rerun <run-id> --failed`, or push) before
merging. It scans up to 250 recent completed runs per workflow for one that isn't cancelled
or skipped, so a busy day of superseded pushes can't hide the last real verdict. Never "fix" the gate by weakening the verdict logic.

### Weekly Sweep (sweep.yml)

Monday 05:37 UTC (or `gh workflow run sweep.yml`): the four `all` platforms — linux-x86,
linux-arm64, macos-arm64, windows-x86 — + the examples smoke harness, via `integration.yml`
with `platforms=all` and `tcg-smoke: true`. macos-x86 is not in `all` (#305) and runs only
on an explicit `integration.yml` dispatch that names it. The weekly
cadence bounds the windows-x86 TCG leg to the smoke subset — `anchor.test.ts`, `receive-ports.test.ts`,
`forward-cli.test.ts` — to cap cost; the full-suite-on-TCG "find
out" path is a manual `integration.yml` dispatch, where `tcg-smoke` defaults OFF.
Deliberately a separate workflow from `main.yml` so a red TCG leg **never** trips the PR
freshness gate — but a red sweep is still a real failure to investigate, never green-washed.

### Release pipeline (release.yml)

One-click `workflow_dispatch` after the version/changelog commit has already landed on
`main` — no tag pushing by hand, no suite re-run, and no CI push back to `main`:

```text
prepare (gate: main-only + Integration freshness green
         + package.json version has a non-empty CHANGELOG section
         + tag/GitHub Release/npm version unused
         → unit re-check → tag+GitHub Release)
  → publish (npm publish --provenance, dist-tag from the dispatch `npm-tag` input,
    then trailing tags moved forward)
```

The integration bar is the freshness gate: the latest completed `main.yml` run on `main`
(and, since #397, the latest `ci.yml` run on `main`) must be green — the same full x86+arm64 suite the old publish pipeline re-ran, but paid
continuously on every push (except docs-only pushes, which produce no run) instead of
at release time (arm64 gate lineage: #15/#16).

`package.json` is the source of truth. CI reads it, extracts release notes from the
matching `CHANGELOG.md` section via `scripts/release-prep.ts --from-package`, and never
updates tracked files. For a bugfix release, bump `package.json` and promote
`CHANGELOG.md` in the PR before dispatching `release.yml`.

### Integration (integration.yml)

The single owner of integration-test execution ([#29](https://github.com/tikoci/quickchr/issues/29)) — no other workflow defines its own CHR runner logic. Two faces: `workflow_call` for wrapper workflows, and `workflow_dispatch` as the manual/lab face. **One dispatch runs a full platforms × targets matrix**: `platforms` (comma list or `gating`/`all` alias) crossed with `routeros-targets` (comma list of channels and/or pinned versions) — e.g. `platforms=gating` + `routeros-targets=stable,long-term,7.24rc1` is nine legs in one run, no wrapper jobs or repeat dispatches. `run-integration`/`run-examples` choose what runs (examples default **ON** — they are part of the flow); the ref in the "Run workflow" dropdown chooses the branch. Use `test-filter`/`example-filter` to narrow.

**Agents: dispatch this to ground a hypothesis on a platform you don't have locally**, instead of guessing from training data or waiting for a full verification cycle:

```bash
gh workflow run integration.yml --ref <branch> \
  -f platforms=macos-arm64 -f test-filter=exec.test.ts \
  -f routeros-targets=7.24beta2 -f run-examples=false
gh run list --workflow integration.yml --limit 1   # grab the run id
gh run watch <run-id> --exit-status                # wait for the verdict
```

A `plan` job resolves `platforms` × `routeros-targets` into one cross-OS matrix job (unknown platform ids, malformed targets, or two targets resolving to one version on one platform **fail the plan** — a typo never produces an empty green run, and a dispatch that cannot produce attributable results never runs). **There is no `continue-on-error` anywhere**, and **no implicit narrowing either**: every platform, including the slow ones (macos-x86, windows-x86), runs the full suite by default; a `platforms=all` dispatch means every platform in the alias, full set. **`all` is `linux-x86,linux-arm64,macos-arm64,windows-x86`** (#305): `macos-x86` runs only when named, because GitHub is retiring the Intel macOS runners. The extended-budget legs (`macos-x86`, `windows-x86`) are slow (a 290-minute test step on the full suite; see the platform table) — pass `tcg-smoke=true` to bound them to the curated smoke subset when you only need a boot+REST pulse (the weekly sweep does): `anchor.test.ts`, plus `receive-ports.test.ts` and `forward-cli.test.ts` — host networking that behaves differently on Windows, where QEMU's IPC sockets sit on the port block's +6..+8 (#57; automatic forwards stay off them since #407, and `forward-cli.test.ts` checks it). Those two added ~1.5 min to windows-x86. **Examples are held to the same bar as the code** — a broken example REDS the workflow on every platform it ran on. `lint-powershell` (PSScriptAnalyzer, gating) runs whenever `run-examples` is on — it `uses:` the reusable `lint-powershell.yml`, which **also runs on its own** for any push/PR touching `examples/**/*.ps1` or `examples/PSScriptAnalyzerSettings.psd1` ([#28](https://github.com/tikoci/quickchr/issues/28)).

Every integration job records per-file wall-clock timing to `integration-timing.txt` and assembles `metrics.ndjson` (both in the artifact) — see "CI metrics (ci-data)" below ([#30](https://github.com/tikoci/quickchr/issues/30)).

#### Per-file watchdog

Each file in the sequential loop runs under `scripts/ci-file-watchdog.ts`, not under `bun test`
directly ([#77](https://github.com/tikoci/quickchr/issues/77), B4 of #110). The step cap added in
#108 is 10 minutes under the job budget — 290 minutes on the extended-budget platforms — which is
far too coarse to say *which file* wedged. This puts the bound at file granularity, where the
answer is.

**A file is bounded twice**, by whichever is smaller (#110 rule 5 — timeouts nest):

```text
file cap  +  reap/forensics reserve (300 s)  <  remaining step budget
```

so the reap, metrics, summary and upload steps always still run.

**The caps are checked in, never derived at runtime** — a runtime lookup would let a hang inflate
its own next deadline (#110 rule 4). `OBSERVED_MAX_S` in that script holds the worst healthy
duration per file over a **named** window: runs
[30657533896](https://github.com/tikoci/quickchr/actions/runs/30657533896) and
[30665449265](https://github.com/tikoci/quickchr/actions/runs/30665449265), both at `2899be4` — 14
legs, 168 `test-file` records. The cap is `clamp(observed × 2, 840 s, 1200 s)`. The 840 s floor is
not observed: it is one single-boot test's own timeout on a same-arch TCG leg
(`bootTestTimeoutFor(native, "tcg")` = 480 s boot + 180 s forensics + 180 s body), so a boot that
times out on windows-x86 or macos-arm64 still gets its `captureBootFailure()` report written before
the watchdog can fire. A unit test pins the floor to that function. It was 600 s until #304, which
killed such a file mid-forensics. Re-derive the observed column with:

```sh
git fetch origin ci-data
git show origin/ci-data:runs/<run_id>-<platform>-<target>.ndjson \
  | jq -r 'select(.kind=="test-file")|"\(.file) \(.duration_s)s \(.outcome // .status)"'
```

Filter to `pass` when refreshing `OBSERVED_MAX_S` — a file killed by the watchdog or cut short by
the deadline reports its cap, not its cost, and folding that back in would let the caps ratchet
upward off their own timeouts.

Two things about that window matter when refreshing it. It must be drawn **after `2899be4`**
(#116), or file durations carry download-retry inflation rather than cost — B7 measured
`provisioning.test.ts` at 992 s of which 619 s had no QEMU alive at all. And **`macos-x86` is
absent from it**, because it has never completed a full suite (#76); the caps are deliberately
generous rather than tight so the watchdog cannot become a masking device on the one platform
under investigation. The tightest cap is 1.83× its worst observed run.

B8a of #110 has since measured `macos-x86` per-file cost in **bounded groups** (never a full
suite): every file came in **at or below** the window above — `provisioning` 589 s, `start-stop`
363 s, `device-mode` 283 s, `exec` 136 s, `anchor` 127 s, `disk` 75–80 s, `license` 63 s,
`settings-secure-login-cli` 52 s, `forward-cli` 38 s, `file-transfer` 34 s, `library-api` 1 s.
Do **not** fold these into `OBSERVED_MAX_S` as a `macos-x86` row: they are group runs, and the
caps are meant to stay generous on this platform. #76 was closed unexplained once #305 took
`macos-x86` off the default path; an explicit dispatch should keep that headroom. They are cited here because
they answer a different question — the suite's own cost is **~30 min**, not the 62–65 min that
`completed_at` reports, which is what made a mid-suite wedge the leading hypothesis.

B8b then confirmed that hypothesis and dated it. Three full-suite `macos-x86 · stable` legs all
wedged in **`provisioning.test.ts`** — file 10 of the alphabetical glob — after nine files in
**772.9 s and 745.4 s (~12.5 min)**; those are the *two* legs whose records survived, the third
having been zeroed by #128 below. A live capture of the streaming log put the freeze a further
3.5–7.6 min *inside* that file, at its 5th/6th test. So the useful diagnostic boundary for #76 is
**~16–20 min, not an hour**, and on this platform **`completed_at` runs ~40 min behind the actual
freeze**. Two consequences for anyone reading a lost leg: never quote `job_elapsed_s` as a wedge
time — take `last_checkpoint_ts` from the ledger, and treat it as the **file boundary before** the
wedge, not the wedge itself — and expect a targeted #76 repro to be cheap, because the leg dies
long before the budget does. The runner also stops reporting *inside* the wedged file's own
watchdog window, with 12–16 min of the 1200 s cap unspent and no `file-watchdog-timeout` row on any
leg, which is the concrete demonstration that nothing in-job can bound a lost runner.

**The host snapshot samples at *file* boundaries only** — B8a's "111 GB free, `qemuCount` 0" is a
boundary reading from files that completed, and never covered the inside of `provisioning.test.ts`.
**B8d closed that with the in-file heartbeat, and the answer is that the host is fine.** Three
full-sequence legs on `bbadc9c` wedged 3/3 (position 10 now stands at **7/7**), and the last sample
before each went silent reads:

| leg | in-file | free mem | **mem free %** | **swap** | **free data-disk** | load (4 cores) | qemu |
|---|---|---|---|---|---|---|---|
| [30858745297](https://github.com/tikoci/quickchr/actions/runs/30858745297) | 234 s | 4681 MiB | 89 | **0** | **110828 MiB** | 6.10 | 1 |
| [30858737759](https://github.com/tikoci/quickchr/actions/runs/30858737759) | 308 s | 4798 MiB | 89 | **0** | **110888 MiB** | 1.62 | 1 |
| [30858752349](https://github.com/tikoci/quickchr/actions/runs/30858752349) | 531 s | 4850 MiB | 89 | **0** | **110874 MiB** | 2.22 | 1 |

So **disk exhaustion and memory exhaustion are both refuted**, measured rather than inferred: ~108 GB
free throughout, kernel memory pressure flat at 89% free, zero swap, one QEMU process, and the leg
dies *during* a VM's life. Three further things follow, and all three retire assumptions this program
was carrying:

- **"~16–20 min" is a range, not a deadline.** `hostUptimeS` makes three independent clocks
  checkable and none is constant at the freeze — test-step elapsed **16.8 / 19.9 / 24.6 min**, host
  uptime **29.5 / 33.9 / 55.1 min**, in-file **234 / 308 / 531 s**, absolute wall-clock unaligned. No
  undocumented runner-side timer fires here; do not go looking for one.
- **Suite growth is why legs *reach* position 10, not why they die there.** On `1fe3a9c`,
  `windows-x86` (TCG) completed 12/12 in ~28.5 min of test step and `macos-arm64` in ~22.7 min — both
  *longer* than `macos-x86` survives, same commit, same day. The condition is specific to
  `macos-15-intel`/HVF, not to elapsed length.
- **A load precursor does not replicate.** One leg climbed 1.38 → 6.31 over the four minutes before
  freezing; the other two froze flat at 1.62 and 2.22. Recorded because opening a single wedged leg
  makes that climb look like the answer.

**Runner age is now measurable and is not the gate.** `hostUptimeS` at test-step start exposes how long
the machine ran *before* the job (4.9 / 17.1 / 35.1 min across the three legs — the older ones had done
~30 min of unrelated work first). The essentially-fresh runner wedged too. Weakly, it lasted longest
(531 s vs 234/308 s in-file), which is n=3 and an observation, not a finding. B8b cannot be
retro-checked against this: its legs' checkpoint payloads read `(no payload)` — the #128 corruption,
fixed by #132 one run too late, which is the concrete cost of that defect.

**What this means for the next instrument.** All five quantities #77 named are now sampled inside the
fatal window and the host looks ordinary in every one of them 30 s before it stops talking, so **more
host-level sampling will not find this**. The open direction is per-process detail (top-N by CPU *and*
state, `R` vs uninterruptible `D`) — the one host-level reading that would show a hypervisor call
blocked. Per operating rule 7, the bite that *consumes* such a sample must exist before it is added.

### The accelerator is the variable — TCG completes what HVF never has

A one-factor contrast on `04b9be4`: three `macos-x86 · stable` legs identical to the B8d dispatch
except **`accel=tcg`**. [30861486665](https://github.com/tikoci/quickchr/actions/runs/30861486665)
**completed 12/12, all `pass`, in 1939 s** — the first recorded full-suite completion on this platform —
with `provisioning.test.ts` passing **at position 10** in **604 s**, and a second leg passing the same
file at the same position in 810 s. Ordinary durations, not watchdog kills (cap 1200 s).
**HVF 0/7 through position 10, TCG 3/3** — Fisher exact two-sided **p = 0.0083**. All three TCG legs
completed **12/12 with job conclusion `success`** (1939 / 2263 / 1862 s; `provisioning.test.ts` at
604 / 810 / 644 s), and `ci-data/tested-versions.json` gained **`macos-x86: pass` for 7.23.3 — the
first row this platform has ever had**. The fold accepts only `scope:"full"` records, which is
precisely why it was absent across all ten versions: every prior `macos-x86` ndjson is
`scope:"filtered"` because no full suite had ever finished.

**The speed confound does not apply, and that is what makes the contrast usable.** Per-file cost under
TCG is within noise of HVF here — nine files cumulative **910 s vs 769 / 883 / 937 s** — because CHR
boot and this suite are **not CPU-bound**; they are dominated by I/O and RouterOS's own startup waits,
so full emulation costs about 7%. Do not assume TCG is slow on this workload without measuring: the
TCG legs reproduced the elapsed-load condition and performed the same ten in-file VM boots, so the
condition was held constant and only the accelerator changed. (The pin is real, not a relabelling:
`QUICKCHR_ACCEL=tcg` → `detectAccel()` → `qemu.ts` emits `-accel tcg,tb-size=256`, and the check run
reports the *detected* value.)

**Triangulated against B7, which bounds the claim:**

| accelerator | host | result |
|---|---|---|
| HVF | maintainer's Intel Mac, 8c / 64 GiB (B7) | **12/12 pass, 1818 s** |
| HVF | hosted `macos-15-intel`, 4c / 14 GiB | **0/7 — runner lost at position 10** |
| TCG | hosted `macos-15-intel` | **12/12 pass, 1939 s** |

So this is **not "HVF is broken"** and not a defect Intel Mac users hit — real Intel hardware runs the
same suite under HVF to completion. It is **HVF on the hosted runner**. (1818 s vs 1939 s independently
confirms the ~7% emulation cost.)

**Do not pin `accel=tcg` on `macos-x86` to green the platform.** It would delete the only reproduction
of a real host-level defect — the same move this file already forbids for quarantining
`provisioning.test.ts`, arriving through a different door — and it costs the project its only HVF
coverage. If that trade is ever taken it is a maintainer decision recorded as a **deliberate loss of
coverage**, not a fix.

**What it unlocks.** B8c could not separate *elapsed load* from *predecessor residue*, because running
the file alone removed both at once. `accel` can now be varied against a fixed position-10 condition,
so that separation is a two-arm experiment rather than a one-arm observation.

**`provisioning.test.ts` is not itself the defect — it passes in isolation, and every known wedge
is at position 10 (B8c).**
Three concurrent `macos-x86 · stable` dispatches of that file *alone* on `main` @ `1fe3a9c`
([30844433241](https://github.com/tikoci/quickchr/actions/runs/30844433241),
[30844443047](https://github.com/tikoci/quickchr/actions/runs/30844443047),
[30844453803](https://github.com/tikoci/quickchr/actions/runs/30844453803)) passed **3/3** in
**769 s / 774 s / 666 s**. The durations are the point: each ran well past the 3.5–7.6 min *inside*
the file where B8b's live capture placed the freeze, and completed all ten of the file's VM boots.
With B8a's position-1 green that is **4/4 green outside position 10 against 4/4 wedged at it**
(Fisher exact p ≈ 0.029 two-sided — small n, quoted as a number rather than as "conclusive"). An
*unconditioned* fatal intermittent fits that badly, since it predicts failures at every position; a
fatal intermittent whose rate is conditioned on position is position-sensitivity under another
name. Neither reading is established as the *cause* — what the runs show is an association between
the wedge and the full-suite position-10 condition. **Practical consequence:** do not quarantine,
`skip` or reorder this file to green the platform — it is where a host-level condition becomes
visible, and it is the only reliable reproduction #76 has.

**What B8c could not separate**, because running the file alone removes both candidates at once: the
*elapsed load* before position 10, and the *residue of the nine specific predecessors*. That needs
the same file at position 10 behind a different predecessor set reaching comparable elapsed time.

**First within-file trend on record** (one leg, ten boots, solo): 30.6, 30.8, 31.1, 31.4, 33.9,
38.8, 39.0, 38.9, 38.9, 35.6 s — boot cost drifts up ~27% across the file, then eases. **Not a
mechanism claim**; it is boot time, not the resource snapshot the blind spot above describes, and
the file completed. It is recorded because it is the only in-file trend anyone has, and because a
27% drift in isolation is the kind of thing that could compound behind nine prior files — whether
it persists or compounds under suite load is unverified. Note these rows are assembled and pushed
*post-hoc*, so they do **not** survive a wedge — closing the blind
spot needs a sampler that PATCHes server-side while the file runs, the channel B5 proved survives.

**Outcomes** are written to `integration-timing.txt` as `<file> <seconds>s <outcome>` and folded
into `metrics.ndjson` by `scripts/ci-metrics.ts`. B4 owns only what the watchdog observes
first-hand: `pass`, `test-failure`, `file-watchdog-timeout`, `not-run`. `runner-lost` and
`attempted-incomplete` are **not** watchdog outcomes and never appear in `integration-timing.txt` —
they are ledger verdicts about a leg, reached by the aggregate job after the fact (see
"Incomplete-leg ledger" below). Records carry both `outcome` and the original binary `status`, so
`tested-versions.json` and historical `runs/*.ndjson` stay comparable across the vocabulary change.

The watchdog also writes `~/watchdog-last-file.json` after **every** file — a sidecar the loop
hands to `ci-leg-checkpoint mark`. It exists so the outcome vocabulary keeps exactly one producer:
the timing line's format is frozen (`ci-metrics.ts` parses it, and every historical
`runs/*.ndjson` is built on it), so the cap cannot be added to it, and re-deriving the outcome in
the workflow's shell loop would create a second definition free to drift.

**On expiry** the watchdog SIGTERMs then SIGKILLs the test process, reaps QEMU children, counts
them again to verify, and writes `~/watchdog-<file>.json` (cap, elapsed, cap source, QEMU counts
before/after, host memory/load/disk) into the artifact and the job summary. Killing `bun` alone
does **not** stop QEMU — it is spawned detached, verified locally: 1 process alive after the test
process died, 0 after the reap. Exit codes drive the loop: `0` pass, `1` test failure, `2` timed
out but reaped clean (keep going, leg red), `3` timed out with QEMU surviving, `4` budget spent.
**3 and 4 stop the loop** — running on through a possibly poisoned environment turns one root
cause into a string of misleading failures (#77 §2).

**What it does not do.** It does not make a lost runner diagnosable. #76's `macos-x86` legs die at
~62 min holding a 290-minute step budget; nothing running inside the job survives that, this
script included. That is the ledger below — do not read a green watchdog as progress on #76.

#### Incomplete-leg ledger

A leg whose runner stops talking used to leave **nothing**: no artifact, no metrics record, no row
anywhere. The 2026-07-31 sweep planned 15 integration legs and `ci-data` received 12 ndjson files,
with no marker for the missing three. B5 of #110 gives that silence a name.

**Two instruments, and the artifact outranks both.**

1. `scripts/ci-leg-checkpoint.ts` opens a **check run** per leg and PATCHes it after every file,
   carrying the last completed file, what it is running now, outcome/duration/cap, and a resource
   sample (free memory, load, free disk, live QEMU count). A leg that dies leaves it un-closed —
   *the absence of a terminal is the signal*.
2. The **jobs API** is the free half: a vanished leg still records its test step as `in_progress`
   with a start time and every later step as `pending`. Verified against run 30665449265, and
   replayed as an anchor test from a checked-in fixture of those real job records.
3. `scripts/ci-leg-ledger.ts build` runs in the `aggregate` job, compares `plan`'s matrix against
   the legs that actually reached `ci-data/runs/`, and writes `ci-data/attempted-legs.json`.

**A leg is `complete` because it produced a metrics record — never because a check run says so.**
The checkpoint is best-effort (it warns and exits 0 on any API failure, so a fork PR's read-only
token or a dropped PATCH cannot red a leg), which means trusting it first would let instrument
failure fabricate a `runner-lost` for a leg that finished cleanly. The check run and the jobs API
are consulted **only** to explain legs that produced no record. There is an anchor test for exactly
this.

Verdicts: `complete`, `runner-lost` (a step left running while the job is over — or a check run
never closed **and no job that contradicts it**), `attempted-incomplete` (reached a terminal and
still left no record), `not-started` (no job, no checkpoint).

**When the two instruments disagree, the jobs API wins.** An un-closed check run on a job whose
steps all reached a terminal state is a *failed `close` PATCH*, not a lost runner — the checkpoint
posts best-effort and tolerates its own failures, while the jobs API is server-side and
unconditional. Reading that as runner loss would be an API hiccup wearing #76's clothes.

**`build` must stay idempotent, and it is guarded (#128, fixed).** `integration.yml` runs `build`
**twice** — once at the ledger step, again inside the refold-retry push path — so anything the
first build mutates, the second one re-reads. Finalizing a check run used to PATCH `output`
without `text`, which destroyed the checkpoint payload the aggregate had just read; the second
build then wrote a zeroed entry over the good one, and a leg whose push conflicted (i.e. under
concurrent legs, which is every sweep) landed in `attempted-legs.json` with `files_planned: 0` and
**no `last_checkpoint_ts`** while its check run still showed the real numbers. B8b lost one leg of
three that way. The close now carries `output.text` through verbatim, and the round-trip
(build → close → re-read → build) is an anchor test in `test/unit/ci-leg-ledger.test.ts`.
**If you add anything to the close path, that test is the contract** — the double build is
structural, not incidental.

**Reading records written before the fix:** `files_planned` separates the two ways a timestamp
goes missing, so do not read a bare absent `last_checkpoint_ts` either way. `open` writes the
planned list before the first file runs and `buildEntry` takes `files_planned` from it, so a leg
that genuinely died before completing its first file reports `files_planned: 12,
files_reported: 0` — while the #128 corruption dropped the payload wholesale and reported **both**
as `0`. On such an entry the check run is the better record and the ledger's silence is instrument
loss.

`not-started` is not in #77's original vocabulary and is deliberate —
without it, a leg that died in `Install QEMU` would be indistinguishable from one whose runner
vanished mid-suite, and mislabelling a setup failure as `runner-lost` sends #76 chasing a mechanism
that was never involved.

**Why not `tested-versions.json`** (maintainer decision, 2026-08-02): the version scheduler reads
that file as a *presence* test (`ros-versions.yml:99`), so writing `incomplete` into `conclusion`
would make an aborted run look tested and silently stop rescheduling that version — forever, with
no error. Today's `macos-x86` case would not trip it (the scheduler only reads `linux-x86`), but the
contract is one platform away from breaking. The ledger is therefore a **separate file**, and that
jq is untouched.

**Permissions.** The integration job needs `checks: write`; the aggregate job (`ci-data.yml`) needs
`checks: write` plus `actions: read`. Reusable-workflow permissions are capped by the calling job, so
`main.yml`, `main-metrics.yml` and `sweep.yml` grant both — a caller that forgets them gets warnings and an empty ledger, not a red run.

**Job-name coupling.** The jobs API exposes no matrix values, so matching a job to a planned leg
goes through the display-name string. `integrationJobName()` in `ci-leg-ledger.ts` is its one home,
asserted against production job names by a unit test. If `integration.yml`'s `name:` is edited,
update that function or every ledger entry silently degrades to `job_matched: false`.
That display name carries the dispatch **label** (`stable`), while reconciliation keys carry the
**resolved** version (`7.25`) — every data source (suite record, checkpoint external_id, ndjson
filename) derives from `QUICKCHR_TEST_TARGET`, which is `matrix.resolved` (#245). Joining
plan-on-label against data-on-resolved silently strands every channel leg at `not-started`;
`plannedLegKey()` is the one home of the resolved-shaped key. Wrapper runs (`main.yml`,
`sweep.yml` → reusable `integration.yml`) additionally prefix the display name with each calling
job, and nested reusable calls stack further segments, so the join matches a ` / `-anchored
suffix, never an exact name.

**`watchdog-cap` dispatch input** is an experiment lever that forces the cap to N seconds so the
timeout path itself can be exercised on a real runner without committing a test that hangs on
purpose. It can only **shorten** a cap — a value at or above the checked-in one is ignored — so it
cannot be used to buy a hang more rope. The `plan` job validates it and emits a `::warning::` when
it is set; no normal run sets it.

#### In-file heartbeat (`heartbeat-interval`)

The checkpoint above marks **file boundaries**. That is what named #76's wedge — every known leg dies
in `provisioning.test.ts` — and it is structurally unable to describe it, because the freeze is
3.5–7.6 min *inside* that file. Free disk, free memory, load and `qemuCount` had therefore never been
read anywhere in the window the leg actually dies in; B8a's reassuring "111 GB free, `qemuCount` 0" is
a boundary reading from a leg that never reached position 10. `scripts/ci-leg-heartbeat.ts` (B8d)
closes that: with `heartbeat-interval=N` set, each leg samples the host every N seconds and posts a
trailing window to a check run of its own, attributing every sample to the file the leg is inside and
how deep into it the reading is.

- **It is a second check run, not an extra row on the checkpoint's.** Two read-modify-write writers of
  one payload would open a race whose worst case is a stale PATCH dropping the newest file record —
  the durable evidence B5 exists to preserve, lost exactly when the runner dies. The heartbeat never
  writes the checkpoint's state; it only reads it.
- Its `external_id` carries a fifth segment (`…/hb`), and `parseExternalId` takes exactly four, so the
  ledger skips heartbeats with no special case and can never build a `runner-lost` out of one.
- Same best-effort contract as the checkpoint: every API failure is a `::warning::` and exit 0, and
  failed posts are counted into the check's own summary so a gap in the series is attributable to the
  instrument rather than misread as the host going quiet.
- **It is opt-in and capped at 3 legs, and that is a budget decision, not caution.** `GITHUB_TOKEN`
  allows **1000 requests/hour/repository**, shared with the checkpoint and the aggregate. At 30 s a leg
  posts 120 writes/hour: fine for the 1–3 leg dispatches that chase #76 (every known wedge is bounded
  to ~16–20 min, so those are cheap), and ~1800/hour across a 15-leg sweep — which would throttle the
  durable record to feed a diagnostic. The `plan` job **errors** rather than warns above 3 legs.
- Samples also land in `~/heartbeat-samples.ndjson` in the leg's artifact, which is the readable copy
  for a leg that *finishes*. For one that does not, the check run is the only copy — that is the point.
- macOS legs additionally carry `memFreePct` (`memory_pressure -Q`) and `swapUsedMiB`
  (`vm.swapusage`). `os.freemem()` alone cannot separate "gigabytes of purgeable cache" from "swapping
  to death"; both report a small number. #77's checkpoint list said "free memory / memory pressure" and
  only the first half had ever been built.

```bash
# One full-sequence macos-x86 leg, sampled every 30 s from inside every file.
gh workflow run integration.yml -f platforms=macos-x86 -f routeros-targets=stable \
  -f run-examples=false -f heartbeat-interval=30
```

## CI metrics (ci-data)

CHR boot timing and test outcomes are collected as a **byproduct** of integration runs —
never a second run, never affecting pass/fail:

1. The **library** appends every successful boot to `<dataDir>/boot-log.ndjson`
   (`{ts, name, version, arch, accel, bootMs, host}`, rotated at 1000→500 lines) and stamps
   `lastAccel`/`lastBootMs` into `machine.json`. This survives test cleanup — machine dirs
   are removed by tests, so machine.json alone cannot carry timing to CI.
2. Each integration job runs `bun scripts/ci-metrics.ts assemble` (always, even on failure):
   boot-log + `integration-timing.txt` → `metrics.ndjson` (boot / test-file / suite records)
   + a boot-timing table in the job summary.
3. When `collect-metrics` is on (default for dispatches; sweep.yml and ros-versions
   dispatches pass it explicitly), the `aggregate` job pushes each platform's
   `metrics.ndjson` to the **`ci-data` orphan branch** as `runs/<run_id>-<platform>-<target>.ndjson`
   and folds suite records into `tested-versions.json`
   (`{version: {platform: {run_id, date, conclusion}}}`). Only `scope=full` runs mark a
   version tested, and a run marks **exactly its target's resolved version** — never
   versions booted incidentally by upgrade/pinned-channel tests (crediting those would
   suppress the scheduler for versions no full suite ever targeted). Fails are recorded so
   the scheduler re-flags them. After a fold-logic change, rebuild the rollup from the
   per-run files (they are the source of truth):
   `git worktree add /tmp/ci-data ci-data && bun scripts/ci-metrics.ts refold --data /tmp/ci-data`
   — then commit/push the regenerated `tested-versions.json` on `ci-data`. Callers must grant `contents: write` (reusable-workflow permissions are
   capped by the calling job). The fold and push live in the reusable **`ci-data.yml`**:
   `integration.yml`'s `aggregate` job calls it in-run, and **`main-metrics.yml`** calls it
   for `main.yml`, which passes `collect-metrics: false` because it cancels superseded pushes
   and a data push must not be cancellable (#279). (`main.yml` still grants `contents: write`:
   GitHub checks a nested job's requested permissions against the caller's grant even when
   that job will be skipped, and rejects the whole run otherwise.) The follower downloads the
   source run's `<prefix>-logs-*` artifacts and its `<prefix>-plan` artifact (the plan job's
   matrix; the in-run call also receives the matrix as an input, so a failed best-effort plan
   upload costs nothing there), and `ci-leg-ledger.ts` reads the source run from
   `SOURCE_RUN_ID`/`SOURCE_RUN_ATTEMPT`/`SOURCE_SHA`/`SOURCE_EVENT`. The follower holds a
   write token, so it folds only `main.yml` runs on `main` in this repository (push or
   dispatch), only the attempt that completed (a rerun that already started folds on its own
   completion), and `ci-metrics.ts` refuses a record whose `run_id` isn't the folded run or
   whose `run_id`/`platform` couldn't be a filename (`metricsFileName`). Backfill a run whose
   fold failed with `gh workflow run main-metrics.yml -f run-id=<main.yml run id>`. Re-folding
   never duplicates a record (everything is keyed by leg, version/platform or run id), but it
   rewrites that run's ledger entry with a new `ts`, so it can make a new commit.
   **The aggregate job is best-effort by contract**: a
   fold/push failure emits a `::warning::` and the job stays green — the one deliberate
   exception to "red is red", because a metrics hiccup redding main.yml would make the
   PR freshness gate block every PR over side-band data. The raw metrics remain in the
   run's artifacts either way.

4. The same job then writes `attempted-legs.json` — planned-vs-completed for the run, keyed by
   run id (see "Incomplete-leg ledger"). Completed legs are **counted, not listed**: they are
   already in `runs/*.ndjson` in full, and repeating every green leg would grow a permanent file
   without adding a fact. A run with no `incomplete` map had every planned leg finish.

5. **The push retry refolds; it never rebases** ([#126](https://github.com/tikoci/quickchr/issues/126)).
   `runs/*.ndjson` is unique per leg and cannot conflict, but `tested-versions.json` and
   `attempted-legs.json` are shared rollups that every concurrent run rewrites — so runs landing
   together **do** hit a content conflict. The loop therefore resets the `ci-data` worktree to the
   freshly fetched head and re-runs the fold, rather than merging two versions of a rollup
   textually. That is correct only because both writers are read-modify-write keyed by identity
   (`foldLedgerInto` by run id, `ci-metrics` by version/platform), which
   `test/unit/ci-leg-ledger.test.ts` pins with anchor tests. **If you add another shared file to
   this push, it must fold the same way** — a writer that replaces rather than merges would make
   the retry destroy the other run's data. The old `git pull --rebase … || true` left a conflicted
   rebase in place, so every later attempt died on "Pulling is not possible because you have
   unmerged files" and all four burned in ~1 s; run 30760428239 lost a cleanly completed leg's
   metrics that way.

The ci-data branch README documents the schema + `gh`/jq/SQLite query recipes. Agents
debugging "why is this platform slow" should read `tested-versions.json` and the recent
`runs/*.ndjson` before theorizing — and check `attempted-legs.json` before concluding a platform
"has no data", which for `macos-x86` has always meant *the legs died*, not *the legs never ran*.

For a combined cross-platform view (every platform × accel × RouterOS version in one table,
not just the single-platform "Boot timing" table each job's own summary writes), use
`scripts/ci-boot-report.ts` against a `ci-data` checkout:
`git worktree add /tmp/ci-data ci-data && bun scripts/ci-boot-report.ts --data /tmp/ci-data --trim-outliers`
(`--format json`, `--run-id`, `--since` narrow it; `--trim-outliers` drops boots over 2x a
group's median — the occasional wedged-runner stall, not the routine cache-hit/cache-miss
spread, see the script's header for why a plain IQR fence was rejected).

## Release Process

```bash
gh workflow run release.yml -f dry-run=true            # preview package.json version
gh workflow run release.yml                            # publish package.json version to `next`
gh workflow run release.yml -f npm-tag=latest          # ...or straight to `latest`
```

`release.yml` (`workflow_dispatch` only, main-only) publishes the committed version:
1. **Gates**: latest `main.yml` integration run and latest `ci.yml` run on `main` green
   (freshness — no suite re-run) and
   `CHANGELOG.md` has a non-empty `## [X.Y.Z]` section matching `package.json`. Plus a
   quick `bun test test/unit/` and checks that the tag, GitHub Release, and npm version
   are unused.
2. **Tag/release**: create `vX.Y.Z` and the GitHub Release from the current main commit
   (notes = the changelog section).
3. **Publish**: `npm publish --provenance` from the tag, then `npm dist-tag add` for
   any trailing tag (see below).

**Versioning and channels.** Normal semver; while 0.x, a breaking API or CLI change bumps
the minor. The npm channel is an explicit dispatch choice (`npm-tag` input, default
`next`), never inferred from the version number — the old odd/even-minor scheme was
retired in 0.5.1. A `next` release is marked a GitHub pre-release. The usual path is to
publish to `next`, QA it (e.g. agent runs), then promote the same version:

```bash
npm dist-tag add @tikoci/quickchr@X.Y.Z latest
gh release edit vX.Y.Z --prerelease=false --latest
```

**`next` never lags `latest`.** A `latest` release is also tagged `next`
(`extraNpmTags()` in `scripts/release-prep.ts`; the "Move trailing dist-tags" step in
`release.yml`), and promoting by hand must keep that true (`npm dist-tag add ... next`
too if it was behind). `release-prep.ts --current-latest` refuses a version older than the
registry's `latest`. There is no separately maintained pre-release line — a quickchr bug
is fixed on `main` and ships in the next release — so a `next` left behind silently serves
`@next` consumers an old package.

**If the tag move fails after a successful publish**, the release is complete and correct
— only the tag is outstanding — but nothing in CI can repair it: the version now exists,
so a re-dispatch dies on the "already published" gate and re-running the publish job
re-runs `npm publish` first. The step retries 3× and then prints the repair in the job
summary. Run it from a shell with npm publish rights; `dist-tag add` is idempotent:

```bash
npm dist-tag add @tikoci/quickchr@X.Y.Z next
npm view @tikoci/quickchr dist-tags
```

**Dry run** (`dry-run: true`): every gate and the version/notes computation run; nothing
is tagged or published.

**Required secret**: `NPM_TOKEN` — npm automation token with publish access to `@tikoci/quickchr`.

**Main is always release-able**: that is the point of the freshness gate + squash-only
PRs. If the gate blocks a release, fix `main` — do not bypass the gate. Release CI must
not bump versions or push to protected `main`.

## RouterOS Version Scheduler (ros-versions.yml)

Daily (04:17 UTC) or `gh workflow run ros-versions.yml`: fetches the newest version per
release channel from `upgrade.mikrotik.com/routeros/NEWESTa7.<channel>`, checks each
against `ci-data/tested-versions.json`, and fires **one** integration dispatch covering
**all** versions with no linux-x86 record (they ride the `routeros-targets` matrix of a
single run, `collect-metrics: true`).

- A version that ran and **failed is not re-dispatched** — the fail is recorded in
  tested-versions.json and the red run stays visible. After investigating/fixing, re-run
  manually: `gh workflow run integration.yml -f platforms=linux-x86 -f routeros-targets=<version> -f collect-metrics=true`
- Known-broken betas: `-f skip-versions=7.24beta3,...` on a manual dispatch.
- **A record the check can't read fails the check** (#284). The step reads `ci-data`'s
  root tree (branch → tree SHA → that tree) rather than the contents API, because a
  contents 404 looks the same whether the file is absent or the API hiccuped. Only a
  complete (`truncated: false`) tree with no `tested-versions.json` entry reads as `{}`
  (the bootstrap case). Otherwise the entry must be a regular-file blob, fetched by SHA and
  checked against `git hash-object`, and the content must be exactly one JSON object in
  the shape `scripts/ci-metrics.ts` writes: version → platform id → `{ run_id, date,
  conclusion }`, with conclusion `pass` or `fail`. The empty object `{}` is valid.
  A 5xx is retried twice per request. Exhausted retries and other errors (such as a
  404 or permission failure) fail the `check` job with `gh`'s output in the log.
  The scheduler dispatches only after a successful check. Reading an
  unreadable record as empty would re-dispatch every version, including the ones that
  already failed. Changing the record's shape in `ci-metrics.ts` means changing that jq
  filter too.
- Successful dispatched runs fold into tested-versions.json via the normal aggregate
  path, so the next day's check is a no-op for that version.

## Windows Unit Tests

The `windows-unit-tests` job runs `bun test test/unit/` on `windows-latest`. Windows-only tests (`describe.skipIf(process.platform !== "win32")`) in:

- `test/unit/windows-paths.test.ts` — `getDataDir()` (`LOCALAPPDATA`/`USERPROFILE`), `getMachinesDir()`, `getCacheDir()`, `findCommandOnPath()` resolves in process (not a `where.exe` spawn, which cost ~75 ms per lookup on windows-latest, #269) and must agree with `where.exe`'s first result for `cmd`, `bun` and `git`, `detectPackageManager()` returns `"winget"`
- `test/unit/windows-channels.test.ts` — on Windows, `buildQemuArgs` produces TCP-localhost chardev paths (`host=127.0.0.1,port=portBase+N`: monitor +6, serial +7, qga +8), because QEMU's Winsock `bind()` cannot handle `\\.\pipe\` paths; `monitorCommand`/`serialStreams` throw `MACHINE_STOPPED` when the TCP port is not listening; `stopMachineByName` handles no `.sock` files
- `test/unit/windows-spawn.test.ts` — `spawnQemu` uses `node:child_process.spawn` with `detached: true` + `windowsHide: true`; calls `child.unref()`. The spawn path is shared with POSIX since #159; the non-Windows half is `test/unit/posix-detach.test.ts`, which signals a real process group and is skipped on Windows (no process groups to signal)

**Windows integration tests** run via `platforms=windows-x86` on `integration.yml` —
TCG-only, full suite by default (290-min test step); a red job is a real failure
(no `continue-on-error`). Narrow with `test-filter`, or pass `tcg-smoke=true` for
the smoke subset: the anchor boot+REST pulse plus receive slots and the #57 forward
probe. On Windows that probe asserts the *known* collision (QEMU's monitor greets on the
first automatic forward at +6), so it goes red when #57 is fixed — delete its Windows
branch then.
QEMU is installed with `choco install qemu` and runs under TCG (no HVF/WHPX on GitHub
Windows runners).

**Windows QEMU is pinned (`CHOCO_QEMU_VERSION`, #383) — review the pin when a QEMU
release ships.** Pins are a choice made reluctantly: they let CI test stale code, and
the package users install is the unpinned one. It is pinned anyway because Chocolatey's
`qemu` package republishes every [qemu.weilnetz.de](https://qemu.weilnetz.de/w64/) build,
release candidates included, as an approved non-prerelease `latest` (choco version = the
installer date). Unpinned CI therefore tested whatever QEMU snapshot was newest, and the
Windows legs were early testers of QEMU release candidates — not what they are for. On 2026-12-02,
2026.12.2 (QEMU 11.2.0-rc1) shipped without `libcrypto-3-x64.dll`/`libssl-3-x64.dll`.
MSYS2 had moved to OpenSSL 4, but `libspice-server-1.dll` and `libu2f-emu-0.dll`, which
`qemu-system-*.exe` imports directly, still link OpenSSL 3. `qemu-system-x86_64.exe --version`
then never returned on the runner, and every Windows leg ran to its 60-minute limit
(run 46973245579). The pin is in one top-level `env:` per workflow (`integration.yml`,
`lab.yml`). Move it to a **release** build (choco version → QEMU version: unpack the
installer and read `strings qemu-system-x86_64.exe | grep 'QEMU emulator version'`, or
read the weilnetz.de changelog), never to an `-rc`. 2026.8.11 is QEMU 11.1.0. Each
install step also has `timeout-minutes: 20`, and the final `--version` runs under
`/usr/bin/timeout 120`. Use that path: in Git Bash a bare `timeout` can resolve to
Windows' own `timeout.exe`. A QEMU that cannot start fails there as infrastructure instead of
hanging the leg. quickchr's own `--version` probe is bounded too (`probeQemuVersion`,
10 s), and `doctor` reports a found-but-not-running binary as an error.

**`choco install` exits 0 when it installs nothing, so the step must verify, not trust.**
On 2026-08-03 (run [30798858483](https://github.com/tikoci/quickchr/actions/runs/30798858483))
a 504 from `community.chocolatey.org` produced `Chocolatey installed 0/0 packages` and a
**green** install step; the leg then failed two minutes later inside `anchor.test.ts` with
`MISSING_QEMU`, and the leg ledger recorded `outcome: test-failure` for a leg that never had
QEMU on it. A misattributed infra failure is worse than a loud one — it pollutes exactly the
per-platform rollups #106/#110 read. The step therefore retries the install 3× (the 504 is
transient — the 2026-07-27 sweep installed 1/1 from the same feed) and then **asserts
`qemu-system-x86_64.exe` and `qemu-img.exe` exist**, failing with `::error::` naming it
infrastructure if they do not. It is written in `bash`, not `pwsh`: the rest of the job is
bash, and #102 is this repo's precedent for an inline PowerShell block that no linter covers
failing silently. Same reasoning as `not-started` in the B5 ledger — a setup failure must never
masquerade as something that ran.

**Result (2026-06-07, run 27097457831): the full suite passed on
windows-latest/TCG — 56 pass / 0 fail / 3 skip.** Validated end-to-end: CHR boot, monitor
(+6) and serial (+7) channels, SLiRP networking + port-forward, REST
exec/license/device-mode/anchor, and **scp upload/download — which works on Windows
*without* `sshpass`**. So "standard Windows paths work" is settled — `sshpass` is a non-issue.
Remaining Windows gaps (still unvalidated, not blockers): QGA (+8, KVM-gated, skipped under
TCG), named-socket/`socat` networking (no `socat` on Windows), TAP-Windows setup, and
snapshot smoke — listed in `BACKLOG.md`. TCG boots are slow; start narrow with
`test-filter` (e.g. `start-stop.test.ts`) when iterating on a single failure.
To run locally on Windows: `bun test test/unit/`

## Integration — Dispatch Inputs

Inputs split into **platforms** (where), **targets** (which RouterOS), **modes** (what to run), and **scope**. The matrix is platforms × targets; each leg runs integration (if `run-integration`) and/or the examples smoke harness (if `run-examples`). (Windows **unit** tests aren't here; they run on every push in the main CI pipeline.)

| Input | Type | Default | Effect |
|-------|------|---------|--------|
| `platforms` | string | `linux-x86` | Comma-separated platform ids, or alias `gating` (= linux-x86,linux-arm64,macos-arm64) / `all` (= gating + windows-x86; macos-x86 only by name, #305). Unknown ids fail the plan job. |
| `run-integration` | boolean | **true** | Run `test/integration/` on each selected platform. |
| `run-examples` | boolean | **true** | Run the examples smoke harness on each matrix leg + `lint-powershell`. Default ON — pass `false` for narrow/lab dispatches. |
| `test-filter` | string | "" | Integration: comma-separated test file names — e.g. `"exec.test.ts,anchor.test.ts"`; empty = all files |
| `tcg-smoke` | boolean | false | Bound the extended-budget platforms (macos-x86, windows-x86) to the smoke subset (`anchor.test.ts`, `receive-ports.test.ts`, `forward-cli.test.ts`) when `test-filter` is empty. Off = full suite everywhere. |
| `example-filter` | string | "" | Examples: comma-separated example names — e.g. `"quickstart,rollback"`; empty = curated subset. A typo fails fast (the harness validates against known names). |
| `example-args` | string | "" | Examples: options appended to the MLAG lab's command line (`mlag`, `mlag-ps1`; `EXAMPLE_ARGS` in the harness), split on whitespace. `{output}` stands for the leg's results directory, e.g. `--lacp-strict --capture {output}/pcap`. The lab writes its `--json` record there too; both go up as the `-results-` artifact. Set with no lab selected, the harness fails. See "MLAG sweep dispatches" below. |
| `routeros-targets` | string | "" | Comma-separated RouterOS targets — channels (`stable`/`long-term`/`testing`/`development`) and/or pinned versions (`7.22.1`, `7.24beta2`). **Each target crosses with each platform** (matrix legs). Empty = stable. Feeds both integration and examples. |
| `collect-metrics` | boolean | **true** (dispatch) | Push this run's boot/test timing to the `ci-data` branch. Default ON for dispatches — a run without recorded results is a wasted run. (`workflow_call` default is false; wrappers opt in explicitly.) |
| `qemu-version` | string | "" | **Experiment lever, Linux only.** Build that upstream QEMU from source and put it first on `PATH` instead of the distro package. Empty = distro. See "Experiment levers" below. |
| `accel` | string | "" | **Experiment lever.** Pin `QUICKCHR_ACCEL` (`tcg`/`kvm`/`hvf`/`auto`) instead of letting `detectAccel()` choose. Empty = auto-detect. |
| `watchdog-cap` | string | "" | **Experiment lever.** Force the per-file watchdog cap to N seconds. **Shortens only** — a value at or above the checked-in cap is ignored. Empty = the checked-in table. See "Per-file watchdog" above. |
| `heartbeat-interval` | string | "" | **Experiment lever.** Sample host state every N seconds from *inside* the running test file to a check run that survives runner loss (#76). Empty = off. **Errors above 3 legs** — it spends a repository-wide API budget shared with the leg checkpoint. See "In-file heartbeat" above. |

(`workflow_call` adds `artifact-prefix` so parallel callers don't collide on artifact names.)

**Platform table** (one row per matrix leg; the `plan` job owns this mapping):

| Platform id | Runner | CHR arch | Accel | Test step / base job, full suite | Filtered or smoke |
|-------------|--------|----------|-------|----------------------------------|-------------------|
| `linux-x86` | ubuntu-latest | x86 | KVM | 75 / 85 min | 50 / 60 min |
| `linux-arm64` | ubuntu-24.04-arm | arm64 | **TCG** (no usable `/dev/kvm` in practice) | 100 / 110 min | 100 / 110 min |
| `macos-arm64` | macos-15 | arm64 | **TCG** | 100 / 110 min | 100 / 110 min |
| `macos-x86` | macos-15-intel | x86 | **HVF** | 290 / 300 min | 80 / 90 min |
| `windows-x86` | windows-latest | x86 | TCG | 290 / 300 min | 80 / 90 min |

The job values are **base** budgets. A full-suite leg also runs the cold prefetch, so
the plan adds 60 min to its job (never to its test step), capped at GitHub's 360 min:
the emitted full-suite jobs are 145 min (`linux-x86`), 170 min (the `long` legs) and
360 min (extended). Filtered and smoke legs skip the prefetch and keep the base job.

The two bold cells read HVF and TCG respectively until 2026-07-30; both were wrong
and the `plan` job's own table already disagreed. `macos-arm64` is a hosted VM
reporting `kern.hv_support=0`, and quickchr forces TCG for both guest arches on
Apple Silicon anyway (#97) — a green `macos-arm64` leg is **not** evidence about
the HVF path. `macos-x86` is bare metal and `detectAccel()` returns `hvf` there;
its extended timeout is about #76, not about its accelerator. A source-built
QEMU (`qemu-version`) adds **+20 min** to the affected leg's job budget; the test
step's own cap is deliberately left unchanged.

**No `windows-arm64` platform yet (#305).** A first dispatch on `windows-11-arm` (run
45220931492) and the `windows-arm64-qemu` lab probe (run 45225288560) found: Bun 1.4.4 runs
natively (`process.arch=arm64`), but choco's QEMU 11.1.0 is an x64 build
(`PE32+ … x86-64`) running under Windows' x64 emulation. `qemu-system-aarch64 --version`
and `-M none` worked. Every TCG machine (`-M virt` and `qemu-system-x86_64 -M pc`)
exited within a second without output. Bun reported 255, the low byte of the Windows
exit status. The .NET helper captured the full status, **`0xC00000FF`**
(`STATUS_BAD_FUNCTION_TABLE`), for all seven TCG cases. Both Chocolatey binaries
were x64 PE files. A possible cause is the unwind information for TCG's
runtime-generated code under x64 emulation. [Lab run 45269622496](https://github.com/tikoci/quickchr/actions/runs/45269622496).
A native arm64 build is now available, and quickchr boots an arm64 CHR with it (below).
What remains before the id comes back is the `integration.yml` wiring (#392). Re-run the lab
(`gh workflow run lab.yml -f lab=windows-arm64-qemu`) before adding it.

**A native arm64 QEMU exists, and its TCG machines start (#390).** qemu.weilnetz.de also
publishes an arm64 build (`/aarch64/<year>/qemu-arm-setup-<date>.exe`). Choco never installs
it, but winget's `SoftwareFreedomConservancy.QEMU` manifest maps `arm64` to it. With 11.1.0
from that build (both binaries `PE32+ … ARM64`), all seven TCG cases in the probe were still
running at the 8 s deadline, where the x64 build had exited with `0xC00000FF` (the `-M none`
control ran under both builds)
([lab run 47218219282](https://github.com/tikoci/quickchr/actions/runs/47218219282)).
The job's second step (`test/lab/windows-arm64-qemu/boot.ts`) goes through quickchr itself.
`QuickCHR.start()` booted a stable 7.25.2 arm64 CHR to REST in 34.9 s under TCG, using the
edk2 firmware from `C:\Program Files\qemu\share`. `/system/resource` reported
`architecture-name=arm64`
([lab run 47229566191](https://github.com/tikoci/quickchr/actions/runs/47229566191)).
The lab job now installs this build:
`QEMU_ARM64_URL` and `QEMU_ARM64_SHA256` in `lab.yml` are the manifest's arm64 entry, so
move them together with `CHOCO_QEMU_VERSION`. **winget is not on PATH on `windows-11-arm`
runners** (image 20261123.225.2), so the job downloads the installer with Bun, checks the
hash, and runs it with `/S`. Bun is used because it carries its own root store. From
2026-12-03 the runner's Windows TLS stack failed to verify qemu.weilnetz.de's new
Let's Encrypt Gen Y certificate chain (`YE2` → `Root YE` → `ISRG Root X2`): every choco
download there failed with "Could not establish trust relationship". A later Windows
PowerShell 5.1 `HEAD` request succeeded but took about 2.5 minutes. The x64
`windows-latest` image was not affected.

**`linux-arm64` is a TCG leg.** It read "KVM if available" until 2026-10-22, but every
`main.yml` run from 2026-09-20 on detected `tcg` (12 of 12). Its `long` budget class
(now 110 min job / 100 min test step) exists because the full TCG suite outgrew the 50 min
standard step once #189 added `restart-timeout.test.ts`: the last file, `start-stop`,
needs about 488 s and was cut to a 457 s cap (#151). `long` is a measured size, not
headroom for hangs. Re-measure before adding another slow file to the suite, and
retune if the drift warning ever reports `kvm` on this leg.

It was 75/65 until #340 and #341 added `nic-properties` (~104 s) and `link-state`
(112–121 s) under TCG. `start-stop` still needs about 486 s (486.7, 486.6 and 485.9 s on
the three green `main` runs of 2026-11-30). Its cap fell from 693 s to 579 s and then
489 s, which passed with 3 s to spare. On the next run (`a88f7b4`, run 46474697180),
ordinary run-to-run variance left it 465 s and the watchdog killed it; every file that
ran had passed. The other files took about 3,120 s on that run, so the 75 min step leaves
`start-stop` about 1,065 s. #338 then added `capture` (three boots; 115 s under x86 TCG
on the local host, 67 s under KVM), so expect about 950 s left there; re-measure on the first
`main` run after it lands.

It was 85/75 until #374. Four files landed on 2026-12-01 without a re-measure:
`capture` (~117 s under TCG), `credential-files` (~139 s), `listen-connect-reconnect`
(~253 s) and `link-fault` (~89 s), about 10 min together. The files before `start-stop`
took 52.1 min on the green run of 2026-11-30 (`6c566d2`, run 46511352088) and 62.6 min
(3,754 s) on `caf29a1`
(run 46819777394, attempt 2). The watchdog keeps 5 min of the step back as a forensic
reserve, so `start-stop` got a 445 s cap and was killed; every file that ran had passed.
Every rerun at that commit would have failed the same way. At 90 min the same file
times leave about 1,345 s of step allowance when `start-stop` begins, so its own
1,080 s file cap binds, roughly 10 min beyond what it needs. At the
past week's rate of growth that is about a week of new files, so re-measure before
each new boot-heavy file, as the rule above says.

It was 100/90 until #440. A week later, on `32ae670` (run 47994654483), `start-stop`
got a 649 s cap against the ~486 s it needs, about 163 s spare, after #435 added
`set-secure-login`. The leg passed, but the next boot-heavy file would have cut it.
At 100 min the step leaves about 1,250 s of allowance when `start-stop` begins, so its
own 1,080 s file cap binds, about 594 s beyond what it needs.

**`linux-x86`'s `standard` full suite was 60 min step / 70 min base job** from #361
until #440 (50/60 before that). On KVM the suite took 41.5–44 min on the green `main` runs of 2026-11-30, leaving
about 6 min of a 50 min step. Run 46550903399 (`71b19a6`) ran every file 5–10% slower
than the green run before it (`nic-properties` 79 s against 47 s, `device-mode` 340 s
against 313 s), so `start-stop`, which needs about 340 s there, got a 322 s cap and the
watchdog killed it; every file that ran had passed. A filtered `linux-x86` dispatch
keeps a 50 min step / 60 min job.

It is **75 min step / 85 min base job** since #440. By 2026-12-07 the 2026-12-01 files
had used most of #361's ~16 min: the green run at `0e306a3` (run 47877908266) gave
`start-stop` a 579 s cap, about 4 min spare. On `32ae670` (run 47994654483), #435's
`set-secure-login` (~176 s) plus ~180 s of ordinary variance across files left it a
221 s cap against the ~337 s it needs, and the watchdog killed it. The files before it
took 3,079 s from step start; at 75 min that leaves about 1,121 s of allowance when
`start-stop` begins, so its own 1,080 s file cap binds, about 743 s beyond what it needs.

**Raising a cap is a stopgap.** The full suite grows by a boot-heavy file or two a
week, and each one re-opened this. Splitting the full suite across parallel jobs is
the structural fix (#106). Until then, re-measure the linux-x86 and `long` legs before
merging a file that boots a CHR, not only the TCG legs.

**`macos-arm64` moved to `long` for the same reason.** #227 added `set-package.test.ts`
(~84 s under TCG). Together with run-to-run variance (including MikroTik download
times), that pushed the full suite past the 50 min standard step: `start-stop`, last
in the file order and about 431 s on the 2026-10-30 main run, got a 392 s cap and was
killed by the watchdog (run 41124479336).

**Hosted `macos-15-intel` is 4 CPUs / 14336 MiB** — measured by B8a of #110 from
the leg checkpoint's host snapshot, across four runners. That is half the cores
and 22% of the RAM of the maintainer's Intel Mac (8 cores / 64 GiB), the machine
B7's local full-suite baseline ran on. It is nevertheless **faster per file**
than that laptop, so the size difference is not a reason to expect hosted legs to
be slower, and "no memory pressure at 64 GiB" no longer needs the untested-carry
caveat for this platform up to ~11 min of sustained load. Boot there is 29.8–40.4 s
under HVF (29 boots, mean ≈34 s).

Every platform runs the **full suite by default** — TCG legs included (that is the
"find out where windows/mac break" path). `tcg-smoke=true` is the only thing that
narrows a leg implicitly, and it is opt-in.

**`test-filter` for agent iteration**: when debugging a specific arm64 failure, dispatch `platforms=linux-arm64` with `test-filter=exec.test.ts` to skip the 40-minute full suite and get results in ~5 minutes.

**Full-platform "find out" run** (the pre-release checkpoint — where do windows/mac
stand on the whole suite?):

```bash
gh workflow run integration.yml -f platforms=all
```

That is full suite + examples + metrics on the four `all` platforms (add `macos-x86` by name); expect the TCG legs to
take hours. Red legs are the answer, not a problem with the run.

**The examples smoke harness** (`test/integration/examples-smoke.test.ts`) runs a curated subset of runnable examples end-to-end — one representative per language *for the current OS* (`.ts` everywhere; `.sh`/`.py`-via-`uv` on POSIX; `.ps1` on Windows) — plus an intentional failure-path case that asserts teardown fires on error. `trial-license` is excluded (MikroTik rate-limits). Double-gated by `QUICKCHR_INTEGRATION` + `EXAMPLES_SMOKE` so the integration jobs don't pay for example boots; the `examples-smoke` job sets both via `bun run smoke:examples`.

**MLAG sweep dispatches (#380).** One dispatch is one option variant across builds, and each
target is a parallel KVM leg of about 10 minutes:

```bash
gh workflow run integration.yml --ref main -f platforms=linux-x86 \
  -f run-integration=false -f example-filter=mlag \
  -f routeros-targets=7.26beta7,7.26beta8 \
  -f example-args="--lacp-strict"   # lacp-strict needs 7.26beta4+; --[no-]lacp-fallback 7.25+ (set one: 7.26rc4 changed the default to no)
gh run download <run-id> -p 'integration-results-*'   # one mlag.json per leg
```

The harness gives the lab `--json $EXAMPLE_OUTPUT_DIR/mlag.json` (a step env set to
`$RUNNER_TEMP/example-output`). Repeats are more dispatches; the record's `outcome` says
whether a leg's lab finished, and a leg killed mid-run keeps the steps it measured.
`--mlag-init-delay` past the 1 min default lengthens the harness's lab timeout by three times the
difference, since the two reboot steps and power back each wait it out (#443). Each selected lab's fault
windows plus that must fit the 50 min lab cap, so the harness refuses a delay above 11m (but
measure with 3m or less: examples/mlag/README.md says why); with
both mlag and mlag-ps1 selected (one Windows job) it refuses any delay above the 1m default. `--version`,
`--channel` (the leg's target) and `--json` (the harness's record) are refused in
`example-args`; `--socket-mode` there replaces the harness's default transport. mlag.ts itself
refuses an unknown, repeated or `--name=value` option before it boots, so a typo fails the leg
instead of running the defaults; the smoke summary reports a harness that failed outside a test. A passing lab must leave a record with `outcome: "passed"` and no inconclusive
step, or the smoke test fails.

**Each matrix leg's planned pin** (`matrix.resolved`) is exported as
`QUICKCHR_TEST_TARGET` and consumed by integration tests via
`test/integration/image-target.ts` as `{ version }`. `matrix.target` remains the
dispatch label and reporting identity. Empty/unset still selects `stable`, so local
runs are unchanged. Tests that deliberately pin a version (provisioning's
`7.20.7`/`7.20.8`, library-api's `7.22.1`) ignore the override. Pinning an *old* target makes
the version-gated provisioning/device-mode tests fail — expected, since channels all clear
the 7.20.8 provisioning baseline.

## Experiment levers (`qemu-version`, `accel`)

Two dispatch inputs exist so a **controlled contrast** can vary one factor and hold
everything else — same tests, same forensics, same artifacts, so two dispatches are
actually comparable. Both are inert when empty, which is every normal run; nothing in
`main.yml`, `sweep.yml` or `release.yml` sets them, and they are not part of the
release gate.

**`qemu-version`** downloads `https://download.qemu.org/qemu-<version>.tar.xz`, builds
it, and prepends `$HOME/qemu-<version>/bin` to `PATH`. What it deliberately does **not**
replace:

- **`qemu-img`** — `--disable-tools` keeps the distro one, so image tooling can never be
  blamed for a flip in the result. Only the system emulator changes.
- **UEFI firmware** — `findEfiFirmware()` reads `/usr/share`, so `qemu-efi-aarch64` stays
  the distro build.

`--enable-slirp` is mandatory, not decorative: quickchr's whole host↔guest path is SLiRP
user networking plus hostfwd, and QEMU has required external `libslirp` since 7.2. The
step verifies `-netdev help` lists `user` and **fails the leg** if it doesn't — a
slirp-less QEMU would produce a "REST never came up" failure indistinguishable from the
bug under investigation.

The build is **not** cached, and that stands after #104's key redesign. The lever is an
experiment lever: it runs a handful of times per hypothesis, so a multi-hundred-MB build
tree per QEMU version would spend quota that the CHR image entries — restored by every
leg of every run — need more. Rebuild each time.

Constraints, all enforced in the `plan` job so a mistake costs no runner minutes:

- version must look like `8.2.2` / `11.0.2` (it goes into a URL);
- Linux platforms only — accepting it on macOS/Windows would run the **distro** QEMU
  under a run labelled with a version it never used;
- `accel` must be one of `auto`/`tcg`/`hvf`/`kvm`.

**`accel`** pins `QUICKCHR_ACCEL` via `GITHUB_ENV`, not job-level `env:` — an empty
`QUICKCHR_ACCEL` is *defined* to the process and `parseAccelMode("")` throws
`INVALID_SETTING_VALUE`, so the unset default has to stay genuinely unset. Use it when a
contrast could otherwise differ in the accelerator: the Linux legs fall back to TCG
depending on whether the runner ships a writable `/dev/kvm`, which is acceptable noise
in a normal run and fatal to an experiment. When pinned, the platform log says so
explicitly instead of printing the "no writable /dev/kvm" fallback notice.

Worked example — the #79 QEMU-version contrast (B9 of #110), two dispatches differing
in one input:

```bash
# arm A — reproduce the known-failing configuration
gh workflow run integration.yml --ref <branch> \
  -f platforms=linux-arm64 -f routeros-targets=7.21.5 \
  -f test-filter=start-stop.test.ts -f run-examples=false -f accel=tcg

# arm B — same everything, newer emulator
gh workflow run integration.yml --ref <branch> \
  -f platforms=linux-arm64 -f routeros-targets=7.21.5 \
  -f test-filter=start-stop.test.ts -f run-examples=false -f accel=tcg \
  -f qemu-version=11.0.2
```

Pin the RouterOS **version**, not the channel, in any contrast that spans days —
`long-term` moves, and a moved channel silently varies a second factor.

## Integration Test Architecture Mapping

Each runner boots a CHR matching its **native architecture** — `detectAccel()` and the tests' `process.arch` check handle this automatically:

| Runner | process.arch | CHR arch | QEMU binary | Accelerator |
|--------|-------------|----------|-------------|-------------|
| ubuntu-latest (x64) | x64 | x86 | qemu-system-x86_64 | KVM (or TCG) |
| ubuntu-24.04-arm | arm64 | arm64 | qemu-system-aarch64 | KVM (or TCG) |
| macos-15 (M-series) | arm64 | arm64 | qemu-system-aarch64 | HVF (if available) |
| macos-15-intel (Intel) | x64 | x86 | qemu-system-x86_64 | HVF (if available) |
| windows-latest (x64) | x64 | x86 | qemu-system-x86_64 | TCG (no WHPX on runner) |

**x86 cross-arch on aarch64 is NOT tested** — TCG I/O port emulation makes it impractical.
aarch64 on x86_64 TCG is significantly slower than native but works.

Each matrix leg boots its target (default `stable`) for its native arch — the
target selects the RouterOS *release*, never the *architecture*.

## arm64 Status Notes

Historical arm64 issues around `clean()` second-boot timeout and suspected
`node:http` stale responses were fixed or closed after lab/CI verification.
Do not reintroduce arm64 skips for those cases without a fresh local repro and
a new tracked issue.

## Artifacts — Where to Look After a Failure

### Coverage failures
- **Artifact**: `coverage-report` (14-day retention)
  - File: `coverage-report.txt` — full per-file coverage table from `bun test --coverage`
- **Step summary**: Coverage table + threshold comparison in the job summary tab
- **Annotations**: `::warning title=Coverage::` annotations appear inline on the commit/PR
- The `Enforce coverage thresholds` step has `continue-on-error: true` — it warns but
  never blocks merges.  To silence temporarily: dispatch with `min-funcs=0 min-lines=0`.

### Example results (MLAG lab)
- **Artifact** `<prefix>-results-<platform>-<target>` (30-day retention), only when the MLAG
  lab ran: its `mlag.json` run record and any `--capture` pcaps (`example-args`). A separate
  upload from the smoke logs, because on Windows `runner.temp` (D:) and the home directory (C:)
  have no common ancestor.

### Integration test failures
- **Artifact** (7-day retention) — one per job:
  - `integration.yml` dispatches: `integration-logs-{linux-x86|linux-arm64|macos-arm64|macos-x86|windows-x86}`
  - `main.yml` runs: `main-logs-{linux-x86|linux-arm64}`; `sweep.yml` runs: `sweep-logs-<platform>` (the `artifact-prefix` call input)
  - `platform-info.txt` — matrix id, runner arch, process arch, CPU model/count, memory, QEMU versions, `/dev/kvm` state, quickchr accel detection, and Linux KVM open probe
  - `integration-output.txt` — full `bun test` output including error messages
  - `integration-timing.txt` — per-file wall-clock seconds + pass/fail (integration.yml only)
  - `issue69-*.ndjson` — only when `issue69-settling.probe.ts` is dispatched; per-iteration port probes, REST probe attempts/retries, QEMU load, and console diagnostics
  - `machines/**/*.json` — `machine.json` with last-known state, ports, config
  - `machines/**/*.log` — `qemu.log` with QEMU stdout/stderr (boot messages, panics), plus `serial.log` (the guest console tee — CI sets `QUICKCHR_SERIAL_LOG=1`)
  - **These POSIX paths only reach the artifact because the step sets `include-hidden-files: true`** — `~/.local/share/…` is a dot path and `upload-artifact` drops hidden files by default. If you add an artifact step touching the POSIX data root, set it, or the upload silently ships nothing (`if-no-files-found: warn` will not save you — the non-hidden `~/*.txt` files still match).
  - `failures/boot-failure-<machine>-<iso8601>.json` — **start here for any `BOOT_TIMEOUT`**. Self-contained: REST-probe tally, per-port slirp classification (`forwardProbe`), the guest-side serial snapshot (`guest`), the counting-rule verdict (`countingRule`, deep diagnostics only), hostfwd TCP probe, monitor `info status`/`info block`/`info usernet`, QEMU liveness + argv, machine-dir listing, and the full `qemu.log`/`serial.log` text. Written under `<dataDir>/failures/`, outside the machine dir, so the test's own `finally { cleanupMachine() }` can't delete it
- **Step summary**: `integration.yml` shows failing lines + per-file timing + boot-timing table (full log in the artifact)

### Boot failure diagnosis checklist
0. Open `failures/boot-failure-*.json` first — it answers steps 1-3 in one file. The
   decisive field is `restProbe`. Read it with the slirp caveat below in mind:
   - `probe-timeout` on every attempt + `hostfwd.tcpConnect: "accepting"` → QEMU is
     forwarding but nothing behind it answers. **Guest-side.** Read `serialLog` next.
     This is the ordinary shape of a CHR that never finished booting.
   - `refused` → QEMU itself is gone or never bound the port. Host-side; check
     `host.qemuProcess` and `qemuArgs`.
   - `reset`, or `firstHttpAtMs` set but never `ready` → the guest answered at TCP
     and then dropped or returned the wrong body. RouterOS is mid-startup; this is
     the #69 settling signature, not a dead boot.
   - `monitor["info status"]` reporting `paused` (especially `paused (io-error)`)
     is a disk/backing-file answer on its own — stop looking at timeouts.

   `forwardProbe.ports` is the decisive follow-up when the guest looks up but is
   unreachable. It probes every forwarded TCP port and classifies each from
   slirp's own table (`monitor["info usernet"]` holds the pre-probe raw dump,
   `forwardProbe.usernetAfterProbe` the one the table was read from):

   - `dropped` (`TCP[SYN_SENT]` persisting against `10.0.2.15:<port>`) → the SYNs
     are being **silently dropped**. **This does not say by whom** — measured
     locally, a guest that received all 20 SYNs and dropped them itself produced
     the same table as one that never saw them. Read `countingRule` next.
   - `refused` (no row at all) → the guest **RST'd**: nothing listening on that
     port, but the guest is alive.
   - `served` → the connection completed; that service is fine.
   - `not-forwarded` → QEMU never bound that forward. Host-side.

   **Every port `dropped` points at the guest RX path; one dropped port beside
   healthy ones is service-specific.** (#79 shows all-but-`http` healthy.)

   Then, in order:

   - `guest.consoleReachable: true` → RouterOS is alive and answering over serial
     while REST is dead. `guest.entries` carries `/log` (DHCP churn — a `lost IP
     address`/`got IP address` pair means a link flap; a single `got` means none),
     `/ip/address`, `/ip/service`, `/ip/firewall/filter` (expected `[]` on a fresh
     CHR), `/interface` stats, conntrack, `/system/resource`.
   - `countingRule.verdict` (deep diagnostics only) — `guest-received` = the SYNs
     arrive and RouterOS drops them; `not-delivered` = they never reach RouterOS,
     so the drop is in the slirp/virtio RX path.
   - a `UDP` row sourced from `10.0.2.15` (RouterOS's own MNDP on 5678) proves
     the guest has its address and its NIC is live — check for it before blaming
     DHCP. `HOST_FORWARD` rows only, with no traffic from `10.0.2.15` anywhere,
     is the shape of a guest that never took its DHCP address.

   All of these present to the REST probe identically, as `probe-timeout`.

   **slirp caveat (verified locally, 2026-07-27).** With the default `user` network
   mode, QEMU's hostfwd `listen()`s on the host port for the whole life of the
   process and accepts connections regardless of guest state — it only then tries to
   reach the guest. So a totally dead guest still shows `hostfwd: accepting`, and its
   probes classify as `probe-timeout`, never `refused`. Repro: `QuickCHR.start({ mem:
   32 })` (too little RAM for CHR) → 72/72 `probe-timeout`, `hostfwd: accepting`,
   `info status: running`, empty `serial.log`. Do **not** read "accepting" as
   evidence the guest is up.
1. Open `qemu.log` from the artifact — look for `Panic`, `Error`, `EFI` failures
2. Check `platform-info.txt` — verify runner/process arch, CPU/memory, QEMU version, `/dev/kvm`, and whether the KVM open probe failed
3. Check `machine.json` — verify `status`, `arch`, `ports`, `version`, `lastAccel`, and `lastBootMs` fields
4. Check `integration-output.txt` — find the specific test that timed out or errored
5. Look for `::notice::KVM not available` and `KVM open probe` in logs — TCG is significantly slower than KVM/HVF and per-probe HTTP timeouts may need to be larger

### Common failure signatures
| Symptom | Likely cause | Where to look |
|---------|-------------|---------------|
| `waitForBoot` timeout | TCG slowness or boot stall — check serial log to distinguish | `failures/boot-failure-*.json` → `restProbe`, then `serialLog` |
| `Monitor command timed out … connect=… prompt=… command-written=…` | Read the phase line: `prompt=never` = the monitor never greeted us; `command-written=<n>ms response-first-byte=never` = QEMU took the command and went quiet (#80) | the error message itself |
| `MISSING_FIRMWARE` on arm64 | UEFI pkg not installed | `apt-get` step logs |
| Port conflict | stale machine from prior run | `machine.json` port fields |
| `sshpass` not found | missing dep | `apt-get`/`brew install` step |
| `Prefetch CHR images and packages` is slow or red | Cold cache or external download failure. This named step owns acquisition; test-file timing has not started yet | The manifest lines and `DOWNLOAD_STALLED` / `DOWNLOAD_TOO_SLOW` detail in that step |
| `BOOT_TIMEOUT` on KVM runner | `detectAccel()` race during udevadm (fixed in cb4d505) | Check qemu.log for `-accel tcg` vs `-accel kvm` |
| `BOOT_TIMEOUT` after `respawning QEMU once` warn | Genuine boot failure — `start()` already retried a wedged nested-KVM/HVF boot once and it still didn't reach REST | `qemu.log` (both attempts appended); a *single* wedged boot is now auto-recovered, so a `BOOT_TIMEOUT` that survives the respawn is real |
| `DOWNLOAD_STALLED` | The connection went silent for 30 s — a wedged socket, not a slow link. Already retried 3× before surfacing, so this is infrastructure | The message carries bytes/expected/elapsed/throughput; compare throughput against the runner's other downloads in the same job |
| `DOWNLOAD_TOO_SLOW` | The transfer kept moving but could not finish inside `content-length ÷ 120 000 B/s`. **Terminal by design** — not retried, because the budget is already ~3× the slowest throughput on record | The message's throughput figure. Below ~0.12 MB/s means the runner's link genuinely underperformed everything measured; at or above it, the floor in `src/lib/download.ts` needs re-deriving, not the budget raising |
| A download reported as a plain test timeout, naming nothing about bytes | Pre-#116 code, or a caller not using `downloadToFile()` | Both download paths go through `src/lib/download.ts`. A bare `timed out after 120000ms` on an artifact fetch is the old flat-total defect and should not reappear |

## Integration Test Parallelism

CI runs integration files **one at a time**: `integration.yml` loops over the file
list and runs each through `scripts/ci-file-watchdog.ts` (per-file cap, reap, timing
line). Locally, `bun test test/integration/` runs files in parallel worker processes,
so several CHRs may boot at once.

**Port allocation is safe under parallelism** (#190). Machine creation chooses its
port block and NIC MACs under the data-dir-wide allocation lock
(`<dataDir>/.allocate.lock/`) and reserves them until `machine.json` is written, so
concurrent creations never pick the same block. Sequential execution is not a
workaround for port races; see DESIGN.md "Allocation lock".

**Version-specific images**: `provisioning.test.ts` boots CHR 7.20.7 and 7.20.8
in addition to the matrix target. Full cache-owner legs prefetch both fixtures
before the test loop; a download for either one inside a hosted full-suite test
is a manifest/cache-contract failure. Local and read-only filtered runs may
still acquire a missing fixture on demand.

**Integration test timeout** (`linux-x86`): a 75 min test step (85 min base job) for the
full suite, and a 50 min step (60 min job) for a filtered run. Other platforms are in the
platform table above. This covers:
- Up to 4 parallel CHR boots with KVM (~60s each)
- TCG fallback if KVM unavailable (significantly slower)

Cold image/package acquisition has its own 45-minute prefetch step and an outer
job reserve; it is not charged to this test timeout.

## Coverage Thresholds

Defaults (enforced as warnings, not hard failures):
- **Functions**: 75%
- **Lines**: 60%

Current baseline (as of main):
- Functions: 79.59% | Lines: 67.86%

Override via dispatch inputs `min-funcs` / `min-lines`.  Set to `0` to skip
enforcement entirely for a specific run.

## CI Dispatch Inputs (ci.yml)

| Input | Type | Default | Purpose |
|-------|------|---------|---------|
| `min-funcs` | string | 75 | Function coverage threshold % |
| `min-lines` | string | 60 | Line coverage threshold % |

## Local Equivalents

```bash
# What lint job runs:
bun run check

# What unit-tests job runs (with coverage):
bun test test/unit/ --coverage

# What integration job runs:
QUICKCHR_INTEGRATION=1 bun test test/integration/

# Same, but boot a specific RouterOS target (channel or pinned version) —
# mirrors the integration.yml `routeros-targets` dispatch input:
QUICKCHR_TEST_TARGET=long-term QUICKCHR_INTEGRATION=1 bun test test/integration/

# Release (one-click, runs in CI — see "Release Process"):
gh workflow run release.yml
```

## CHR Image Caching

Downloaded RouterOS images live in the quickchr cache dir (`getCacheDir()` —
`~/.local/share/quickchr/cache/`, `%LOCALAPPDATA%\quickchr\cache` on Windows).
The key is built by `scripts/ci-cache-key.ts`, not written inline in the
workflow:

```text
key           chr-images-v6-{platform-id}-{resolved-version}
restore-keys  chr-images-v6-{platform-id}-
path          getCacheDir()          # not a literal — the workflow cannot drift
```

`{resolved-version}` is a **concrete** RouterOS version. The `plan` job resolves
every channel target once per dispatch (`ci-cache-key.ts resolve`) and carries
the answer on each matrix entry as `matrix.resolved`, so the integration and
examples legs derive the same key from the same resolution and boot that exact
`matrix.resolved` pin. Channel resolution is exercised once in `plan`; it cannot
drift between cache acquisition and the test boot.

### Key ownership (#104) — who may write

| Configuration | Cache action | Writes? |
|---------------|--------------|---------|
| Integration leg, full unfiltered suite | `actions/cache` | **yes — the owner** |
| Integration leg, `test-filter` or `tcg-smoke` | `actions/cache/restore` | no |
| `examples-smoke` leg (any) | `actions/cache/restore` | no |

Ownership is decided in `plan`, not on the leg. Two targets resolving to one
version on one platform (`stable,7.25` when stable *is* 7.25) used to demote the
second leg to reader; that fixed only the cache race, while the legs stayed
indistinguishable everywhere downstream (suite record, checkpoint id, ndjson
file, ledger row) and overwrote each other's evidence — so the plan now rejects
such a matrix outright (`scripts/ci-plan.ts check`, unit-tested), and every
emitted full-suite leg owns its key. The reader's `::notice::` states which of
the two reasons applies.

Restore and save are separate steps (`actions/cache/restore` + a guarded
`actions/cache/save`), not the combined action. An owner saves only when the
restore **missed** and `scripts/ci-cache-manifest.ts` has prefetched and
verified every declared artifact. The save happens immediately after
acquisition, before tests. An exact hit is also verified before use because
GitHub cache entries are immutable: a partial exact hit cannot be repaired
under the same key.

A cache entry is only trustworthy while its required content is a **function of
its key**, which is why exactly one configuration writes. The checked-in
manifest names the resolved target image and package archive, the 7.20.7 and
7.20.8 compatibility images, the x86-only 6.49.23 readiness fixture (including
on ARM legs), and both 7.22.1 package archives used by the license tests. After a restore-key fallback, the prefetch step removes
recognized prior-target image/package paths outside that manifest; otherwise
old targets would accumulate until auto-prune evicted the fixed fixtures back
into test-time downloads. If a filtered run owned the key, its thinner content would hit
exactly on the next full run and re-download omissions forever — #91 from the
other direction. Each leg logs `Cache OWNER`/`Cache READER` with its key.

Two consequences worth knowing:

- **A later test failure does not keep a platform cold.** The cache is complete
  and saved before QEMU starts, so a red product test or a lost runner cannot
  strand `macos-x86` without an entry. Acquisition failure still reds the owner
  leg before any test runs; a failed manifest is never saved.
- **A release published mid-dispatch cannot poison the planned key.** `plan`
  fixes `matrix.resolved`; prefetch and tests both use that concrete pin. The
  immutable entry remains a complete cache for the version its key names, and
  the next dispatch resolves and populates the newer key.

Bump `CACHE_KEY_GENERATION` in `scripts/ci-cache-key.ts` (currently `v6`) when
`integrationCacheManifest()` changes or an immutable generation must be
invalidated. Old generations age out under the repo LRU cap.

**What this replaced, and why not to go back.** `-v1` was static *and*
version-blind: once populated it hit forever, so any version resolved later
re-downloaded on every run (#91). #101 fixed that by keying on
`{run_id}-{run_attempt}` plus an `{int|ex}` split, which guaranteed a miss —
and therefore a **write on every leg of every run**: 250-520 MB each, ~1 GB per
push to main, 11.49 GB against a 10 GB quota (#104), plus six byte-identical
`…-7.21.5-int-*` entries from one lab session. Rotation was the wrong knob; the
version belongs *in* the key.

**A cache miss is large enough to dominate a job, which is why acquisition is a
named, separately timed pre-test step.** Before #144, measured locally on
2026-07-31 (`test/lab/full-suite-resource-trend/REPORT.md`, B7 of #110):
`provisioning.test.ts` ran **992 s against 502 s for the same file on
`windows-x86` CI (1.98×)** purely because its version-pinned 7.20.7/7.20.8
images were uncached — **619 s of those 992 s (62%) elapsed with zero QEMU
processes running**, and both images needed two retries before succeeding.
Excluding the download leaves 373 s of VM work, 0.74×, in line with every other
file in the suite.

Two consequences:

- **Current per-file timings exclude the declared acquisition set.** Read the
  prefetch step when diagnosing network cost and the test-file rows when
  diagnosing product cost; they now have separate owners and deadlines.
- **An unexpected download inside a test is a manifest coverage finding.** Add
  the artifact to `integrationCacheManifest()` and bump the cache generation;
  do not widen a test or watchdog timeout to absorb it.

## Adding a New Runner

1. Add a row to the `plan` job's platform table in `integration.yml` (id, label, runner,
   tcg) and a conditional `Install QEMU + tools` step if the OS needs a new
   package set. Do NOT add standalone integration jobs to other workflows — `integration.yml`
   is the single owner of runner logic.
2. Install the right apt/brew packages directly in the job's `Install QEMU + tools` step.
   Required Linux apt packages by platform:
   - **x86_64**: `qemu-system-x86 qemu-utils sshpass`
   - **aarch64**: `qemu-system-arm qemu-system-x86 qemu-utils qemu-efi-aarch64 sshpass`
   - **`ipxe-qemu` is not needed** (#327). On machines created since #327, quickchr emits
     `-global virtio-net-pci.romfile=` (empty), so QEMU never looks up `efi-virtio.rom`
     (unless a `--qemu-arg` restores the ROM, or adds a `virtio-net-pci-transitional` or
     `-non-transitional` NIC, which the `-global` doesn't reach). If a job shows
     `-device virtio-net-pci,…: failed to find romfile "efi-virtio.rom"`, something added a
     NIC without it: a machine created before #327 (no `nicOptionRom` in machine.json), or
     raw QEMU in a test that left out `romfile=`. Ubuntu's `qemu-system-x86` still pulls
     `ipxe-qemu` in as a dependency, so only a job without `qemu-system-x86` (the arm64
     examples job) actually runs without it. The `lab.yml` jobs keep it: the PXE labs need it.
3. Verify `platform.ts` `EFI_CODE_PATHS` contains the firmware path for that distro/OS.
4. Decide where the new platform runs regularly: add it to `sweep.yml`'s weekly `all`
   alias coverage (automatic once it's in the plan table) and, only if it is fast and
   KVM/HVF-reliable, to `main.yml`'s per-push platform list.

## Pipefail rule (MANDATORY)

Every step that pipes `bun test` (or any failable command) into `tee` MUST start with
`set -eo pipefail`. Without it, `tee`'s success masks the upstream failure and the step
reports green even when tests fail.

CI run #1's arm64 integration job reported green despite **every** CHR test failing
with `SPAWN_FAILED` — `tee /tmp/integration-output.txt` was the actual exit code that
the runner saw. The fix is one line at the top of each piped step:

```yaml
- name: Run integration tests
  run: |
    set -eo pipefail
    QUICKCHR_INTEGRATION=1 bun test test/integration/ 2>&1 | tee /tmp/integration-output.txt
```

Coverage parsing was also moved from the test step into the `if: always()` summary step
so the coverage table still appears on the dashboard when tests fail.
