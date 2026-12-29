import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { listNamedSockets, QuickCHR, removeNamedSocket } from "../../src/index.ts";
import { defaultSocketMode } from "../../src/lib/socket-registry.ts";
import { defaultBootTimeout } from "../../src/lib/quickchr.ts";
import { runExample } from "../../examples/lib.ts";
import { detectAccel, hostChrArch } from "../../src/lib/platform.ts";
import { bootTestTimeout } from "./timeouts.ts";
import { imageTarget } from "./image-target.ts";

/**
 * examples-smoke — runs a CURATED SUBSET of the runnable examples end-to-end.
 *
 * Purpose: catch drift the cheap gate (tsc/biome/shellcheck/validate-examples)
 * can't — CLI flags, env, exit codes, cleanup — by actually executing one
 * representative of each language plus an intentional failure-path case.
 *
 * Gated by QUICKCHR_INTEGRATION (needs QEMU). In CI this runs in extended
 * verification, not the per-push pipeline. `trial-license` is intentionally
 * EXCLUDED (MikroTik rate-limits). Filter with EXAMPLE_FILTER="quickstart,rollback".
 *
 * Opt-in entries (`optIn: true`) are labs too heavy for the curated subset — they run
 * only when EXAMPLE_FILTER names them, e.g. a branch dispatch of integration.yml with
 * `-f example-filter=mlag,mlag-ps1`.
 *
 * Lab options (#380): EXAMPLE_ARGS is split on whitespace and appended to the command line of
 * every entry with `takesArgs` (the MLAG lab), e.g. `--lacp-strict --mlag-init-delay 2m`.
 * EXAMPLE_OUTPUT_DIR is where such an entry writes its results: the lab gets
 * `--json <dir>/<name>.json`, and `{output}` in EXAMPLE_ARGS stands for the directory, as in
 * `--capture {output}/pcap`. integration.yml's `example-args` input sets the first and uploads
 * the second.
 */

// Double-gated: needs QEMU (QUICKCHR_INTEGRATION) AND an explicit opt-in
// (EXAMPLES_SMOKE), so the normal/gating integration run doesn't pay for these
// extra boots. `bun run smoke:examples` and integration.yml's smoke job set both.
const SKIP = !process.env.QUICKCHR_INTEGRATION || !process.env.EXAMPLES_SMOKE;
const REPO = resolve(import.meta.dir, "..", "..");
// CLI scripts resolve $QUICKCHR — point them at THIS checkout's source CLI.
const QUICKCHR_ENV = { QUICKCHR: `bun run ${resolve(REPO, "src/cli/index.ts")}` };

// Per-test timeout must never be shorter than what QuickCHR.start() itself budgets
// for a boot (defaultBootTimeout, reused directly below to avoid drifting out of
// sync with it) — otherwise bun's own test timeout SIGTERMs the harness process
// before QuickCHR's internal BOOT_TIMEOUT + cleanup path ever runs, turning a
// diagnosable failure into a bare exit-143 and leaking the QEMU process (#89).
// Examples run the default (physical host) arch, so this never hits the (much
// larger) cross-arch TCG factor — guestArch names what defaultBootTimeout/detectAccel
// actually take. hostChrArch(), not process.arch: under Rosetta the default is arm64 (#293).
const guestArch: "x86" | "arm64" = hostChrArch();
const accel = SKIP ? "tcg" : await detectAccel(guestArch);
const bootBudgetMs = defaultBootTimeout(guestArch, false, accel);
// Floor at the prior flat constant (tuned for kvm/hvf: 180s boot + 180s of
// post-boot REST/exec headroom) so accelerated platforms are unaffected; TCG
// platforms scale up with their own larger boot budget instead of undershooting it.
const PER_TEST_TIMEOUT = Math.max(360_000, bootBudgetMs + 150_000);
// Seven boots (four, the primary's reboot, its restart after the power cut, then its ports-down reboot) plus the
// lab's fault windows (about 6 min under KVM since #346), capped under
// integration.yml's 60 min job budget so a slow TCG leg fails as a test (with forensics)
// instead of a killed runner. The cap binds once the boot budget passes ~350 s, i.e. on the
// TCG legs; the slowest so far (windows-x86) finished the lab in 8.4 min.
const OUTPUT_DIR = process.env.EXAMPLE_OUTPUT_DIR?.trim() || undefined;
const EXAMPLE_ARGS = (process.env.EXAMPLE_ARGS ?? "").split(/\s+/).filter(Boolean).map(arg => {
	if (!arg.includes("{output}")) return arg;
	if (!OUTPUT_DIR) throw new Error(`EXAMPLE_ARGS uses {output} (${arg}) but EXAMPLE_OUTPUT_DIR is not set`);
	return arg.replaceAll("{output}", OUTPUT_DIR);
});
/**
 * `--two-pair` (#345) runs the lab's six-CHR layout: nine boots (six, two reboots and an in-place
 * power cycle) instead of seven, and its own progress lines.
 */
const TWO_PAIR = EXAMPLE_ARGS.includes("--two-pair");
/**
 * The lab's observation windows (single pair: both reboots and power back, #443; two pairs: both
 * reboots and power back) each last mlag-init-delay plus 15 s, so a delay past the 1 min
 * default lengthens the run by three times the difference.
 */
const INIT_DELAY_EXTRA_MS = (() => {
	const value = EXAMPLE_ARGS[EXAMPLE_ARGS.indexOf("--mlag-init-delay") + 1];
	if (!EXAMPLE_ARGS.includes("--mlag-init-delay") || !value) return 0;
	const [, n, unit] = value.match(/^(\d+)(s|m|h)?$/) ?? [];
	const seconds = Number(n) * (unit === "h" ? 3600 : unit === "m" ? 60 : 1);
	return Number.isFinite(seconds) ? Math.max(0, seconds - 60) * 1000 * 3 : 0;
})();
/** Under integration.yml's 60 min job budget, so a slow leg fails as a test with forensics. */
const LAB_CAP_MS = 50 * 60_000;
/** The lab's own steps without boots: about 20 min at the default delay, plus a longer delay's windows. */
const LAB_WORK_MS = 1_200_000 + INIT_DELAY_EXTRA_MS;
// A delay whose windows alone outlast the cap can't finish on any platform: refuse it up front
// instead of timing out 50 minutes in.
if (!SKIP && LAB_WORK_MS > LAB_CAP_MS) {
	throw new Error(`EXAMPLE_ARGS ${EXAMPLE_ARGS.join(" ")}: the lab's steps alone need about ${Math.ceil(LAB_WORK_MS / 60_000)} min, past the ${LAB_CAP_MS / 60_000} min cap under integration.yml's job budget; use a shorter --mlag-init-delay`);
}
// Single pair: four boots, the primary's reboot, its restart after the power cut, and its
// ports-down reboot (#443).
const LAB_TIMEOUT = Math.min(bootTestTimeout({ boots: TWO_PAIR ? 9 : 7, extraMs: LAB_WORK_MS }), LAB_CAP_MS);
/** Lines only a working run prints, in the order the lab prints them. */
const LAB_MARKERS = TWO_PAIR
	? ["✓ booted RouterOS ", "MLAG connected on both pairs", "✓ switch-a1 rebooted", "LACP partner ID after power back", "✓ switch-a2 rebooted", "✓ MLAG/LACP lab complete"]
	: ["✓ booted RouterOS ", "MLAG connected, switch1 primary", "✓ switch1 rebooted", "LACP partner ID after power back", "✓ switch1 rebooted with its ports down", "✓ MLAG/LACP lab complete"];
// mlag.ts takes the first occurrence of an option, so EXAMPLE_ARGS can't follow the harness's
// own. The build is the matrix leg's (QUICKCHR_TEST_TARGET) and the results file is the
// harness's, so those are refused; a default the harness only chose (--socket-mode) is replaced.
const RESERVED = ["--version", "--channel", ...(OUTPUT_DIR ? ["--json"] : [])];
const reserved = !SKIP ? EXAMPLE_ARGS.filter(arg => RESERVED.includes(arg)) : [];
if (reserved.length > 0) {
	throw new Error(`EXAMPLE_ARGS must not set ${reserved.join(", ")}: the build comes from the leg's target and the record goes to EXAMPLE_OUTPUT_DIR`);
}
const OVERRIDABLE = ["--socket-mode"];
/** The value EXAMPLE_ARGS gives an option, or undefined. */
function argValue(option: string): string | undefined {
	const at = EXAMPLE_ARGS.indexOf(option);
	return at >= 0 ? EXAMPLE_ARGS[at + 1] : undefined;
}

interface Runnable {
	name: string;
	lang: "ts" | "sh" | "py" | "ps1";
	cmd: string[];
	env?: Record<string, string>;
	// Restrict to these platforms (process.platform). Omitted = all.
	os?: NodeJS.Platform[];
	/** Run only when EXAMPLE_FILTER names it: a lab too heavy for the curated subset. */
	optIn?: boolean;
	/** Per-test timeout override, for labs that boot several machines. */
	timeoutMs?: number;
	/** Append EXAMPLE_ARGS to the command line, and `--json <EXAMPLE_OUTPUT_DIR>/<name>.json` when set. */
	takesArgs?: boolean;
	/**
	 * Substrings that must appear in stdout for the run to count as a pass.
	 *
	 * Exit code plus non-empty output is not evidence an example worked: in #102
	 * a ParserError left every helper in `common.ps1` undefined, so
	 * `quickstart.ps1` ran no quickchr command at all — and still printed one line
	 * and exited 0, which the smoke test reported green for months.
	 *
	 * So each entry names output only a working run produces, and always includes
	 * something from the END of the script (a mid-run silent failure must not
	 * pass) and something the CLI/library itself emitted (not just the example's
	 * own `echo`). The interpolated `examples-<slug>-` machine name is deliberate:
	 * the tell in #102 was a double space where that name should have been.
	 */
	expect: string[];
	/**
	 * The example creates named links of its own: once it exits, no link whose name starts
	 * with this prefix may be left that was not there before the run.
	 */
	removesLinks?: string;
}

/** Emitted by `quickchr inspect` — proof the CLI ran, not just the example's echo. */
const INSPECT_MARKER = '"descriptorVersion": 1';

// One representative per language, selected per OS so the CLI mirror that actually
// ships for the current platform is the one exercised:
//   - .ts everywhere (cross-platform library scripts);
//   - .sh + .py on POSIX (run .py via `uv run`, the documented launcher);
//   - .ps1 on Windows (where the .sh/.py mirrors aren't the documented path).
// Kept small — each entry boots a real CHR.
// The MLAG lab boots QUICKCHR_TEST_TARGET, parsed like every other integration test: a
// channel name (local `QUICKCHR_TEST_TARGET=stable`) is passed as --channel, anything else
// (integration.yml's resolved pin) as --version, which the lab asserts against the booted build.
const LAB_TARGET = (() => {
	const target = imageTarget();
	return "version" in target ? ["--version", target.version] : ["--channel", target.channel];
})();

const RUNNABLE: Runnable[] = [
	{
		name: "quickstart",
		lang: "ts",
		cmd: ["bun", "run", "examples/quickstart/quickstart.ts"],
		expect: ["RouterOS ", 'ethernet interface(s); identity "'],
	},
	{
		name: "rollback",
		lang: "ts",
		cmd: ["bun", "run", "examples/rollback/rollback.ts"],
		expect: ['saved snapshot "baseline"', 'rolled back; identity="before-snapshot"'],
	},
	{
		name: "quickstart-sh",
		lang: "sh",
		cmd: ["sh", "examples/quickstart/quickstart.sh"],
		env: QUICKCHR_ENV,
		os: ["linux", "darwin"],
		expect: ["starting examples-quickstart-", "connection descriptor", INSPECT_MARKER],
	},
	{
		name: "mndp-py",
		lang: "py",
		cmd: ["uv", "run", "examples/mndp/mndp.py", "--timeout", "45"],
		env: QUICKCHR_ENV,
		os: ["linux", "darwin"],
		// "mndp-example" is the identity the script set on the router and then read
		// back out of a captured L2 frame — router-sourced, not the script's own echo.
		expect: ["MNDP received over L2", "mndp-example", "removed 'examples-mndp-"],
	},
	{
		name: "quickstart-ps1",
		lang: "ps1",
		cmd: ["pwsh", "examples/quickstart/quickstart.ps1"],
		env: QUICKCHR_ENV,
		os: ["win32"],
		expect: ["starting examples-quickstart-", "connection descriptor", INSPECT_MARKER],
	},
	// Opt-in: it downloads a third-party tool from PyPI, so an outage there must not turn the
	// default run red. The tool's SSH driver has wheels for Linux and Apple Silicon only
	// (examples/networka/README.md), so it can't run on an Intel Mac or Windows.
	{
		name: "networka",
		lang: "ts",
		cmd: ["bun", "run", "examples/networka/networka.ts"],
		os: process.arch === "arm64" ? ["linux", "darwin"] : ["linux"],
		optIn: true,
		timeoutMs: bootTestTimeout({ boots: 2, extraMs: 180_000 }),
		// "OK [r1]" is Networka's own line. The script prints each ✓ only after Networka's verdict.
		expect: ["OK [r1] Success", "OK [r2] Success", "✓ the check passes on a working link", "✓ the same check fails with the cable out", "✓ cable back: the check passes again"],
		removesLinks: "examples-networka-link-",
	},
	{
		name: "networka-sh",
		lang: "sh",
		cmd: ["sh", "examples/networka/networka.sh"],
		env: QUICKCHR_ENV,
		os: process.arch === "arm64" ? ["linux", "darwin"] : ["linux"],
		optIn: true,
		timeoutMs: bootTestTimeout({ boots: 2, extraMs: 180_000 }),
		expect: ["OK [r1] Success", "OK [r2] Success", "✓ the check passes on a working link", "✓ the same check fails with the cable out", "✓ cable back: the check passes again"],
		removesLinks: "examples-networka-link-",
	},
	// Four CHRs and ~4 min under KVM: opt-in only. Most of the time is the power-back step,
	// which probes until MLAG rejoins and 75 s past that, plus the fault steps; the boots and
	// MLAG convergence scale with the accelerator.
	{
		name: "mlag",
		lang: "ts",
		// An explicit --socket-mode in the platform's own transport: the links are created
		// and removed through the library (#336) instead of auto-created, on the same wire.
		cmd: ["bun", "run", "examples/mlag/mlag.ts", ...LAB_TARGET, "--socket-mode", defaultSocketMode()],
		optIn: true,
		takesArgs: true,
		timeoutMs: LAB_TIMEOUT,
		// "booted RouterOS" carries the version read back over REST; the partner IDs
		// are read from the hosts' LACP state.
		expect: LAB_MARKERS,
		removesLinks: "examples-mlag-",
	},
	{
		name: "mlag-ps1",
		lang: "ps1",
		cmd: ["pwsh", "examples/mlag/mlag.ps1", ...LAB_TARGET, "--socket-mode", "listen-connect"],
		env: QUICKCHR_ENV,
		os: ["win32"],
		optIn: true,
		takesArgs: true,
		timeoutMs: LAB_TIMEOUT,
		// The transport line follows an EXAMPLE_ARGS --socket-mode, which replaces the default.
		expect: [...LAB_MARKERS.slice(0, 1), `${argValue("--socket-mode") ?? "listen-connect"} links, CLI`, ...LAB_MARKERS.slice(2)],
		removesLinks: "examples-mlag-",
	},
];

// Known case names (every platform's representatives + the failure-path case), so a
// typo'd EXAMPLE_FILTER fails fast instead of silently matching nothing → false green.
const KNOWN = new Set<string>([...RUNNABLE.map((r) => r.name), "failure-path"]);

const FILTER = (process.env.EXAMPLE_FILTER ?? "")
	.split(",")
	.map((s) => s.trim())
	.filter(Boolean);
const unknownFilter = FILTER.filter((name) => !KNOWN.has(name));
if (!SKIP && unknownFilter.length > 0) {
	throw new Error(
		`Unknown EXAMPLE_FILTER ${unknownFilter.length === 1 ? "entry" : "entries"}: ` +
			`${unknownFilter.join(", ")}. Known: ${[...KNOWN].join(", ")}`,
	);
}

const want = (r: { name: string; optIn?: boolean }) =>
	FILTER.length === 0 ? !r.optIn : FILTER.includes(r.name);
const applies = (r: Runnable) => !r.os || r.os.includes(process.platform);

// Lab options that no selected entry takes would be dropped without a word, and the run
// would measure the defaults under a label that says otherwise.
if (!SKIP && EXAMPLE_ARGS.length > 0 && !RUNNABLE.some((r) => r.takesArgs && want(r) && applies(r))) {
	throw new Error(
		`EXAMPLE_ARGS is set (${EXAMPLE_ARGS.join(" ")}) but no selected example takes it. ` +
			`Takes it: ${RUNNABLE.filter((r) => r.takesArgs).map((r) => r.name).join(", ")}`,
	);
}

// A delay the cap would cut short fails here instead of as a killed lab with no power-back result:
// each selected lab's fault windows (20 min of budget; about 6 min under KVM) plus what the delay
// adds must fit in the cap, which allows up to 11m. The boots' share is the budget's pessimistic
// part (a KVM boot takes seconds, and #380's 5m runs finished in 18 to 23 min), so it is left to
// the cap. Two labs (mlag and mlag-ps1, one after another in one Windows job, each with its own
// cap) get no added delay at all: the job's 60 min has no room for it on a TCG runner.
const labsWithArgs = RUNNABLE.filter((r) => r.takesArgs && want(r) && applies(r)).map((r) => r.name);
if (!SKIP && labsWithArgs.length > 1 && INIT_DELAY_EXTRA_MS > 0) {
	throw new Error(`--mlag-init-delay above 1m in EXAMPLE_ARGS needs one lab, not ${labsWithArgs.join(" and ")} in one job; select one with EXAMPLE_FILTER`);
}
if (!SKIP && 1_200_000 + INIT_DELAY_EXTRA_MS > LAB_CAP_MS) {
	throw new Error(`--mlag-init-delay in EXAMPLE_ARGS adds ${INIT_DELAY_EXTRA_MS / 60_000} min, more than the lab's ${LAB_CAP_MS / 60_000} min cap can hold; use 11m or less`);
}

/** The command line, with the lab options and the results file for an entry that takes them. */
function commandOf(r: Runnable): string[] {
	if (!r.takesArgs) return r.cmd;
	// Drop a default option (and its value) that EXAMPLE_ARGS sets itself.
	const cmd = [...r.cmd];
	for (const option of OVERRIDABLE.filter(o => EXAMPLE_ARGS.includes(o))) {
		const at = cmd.indexOf(option);
		if (at >= 0) cmd.splice(at, 2);
	}
	const json = OUTPUT_DIR ? ["--json", resolve(OUTPUT_DIR, `${r.name}.json`)] : [];
	return [...cmd, ...EXAMPLE_ARGS, ...json];
}

// Live-stream when running under CI (or on demand locally). `new Response(…).text()`
// only yields once the child exits, so an example that *hangs* until bun's
// per-test timeout killed the test produced zero output — the run that lost the
// quickstart output entirely (#91). Streaming means whatever the example printed
// before it wedged is already in the job log.
const STREAM = process.env.CI === "true" || process.env.QUICKCHR_STREAM_EXAMPLES === "1";

/** Drain a stream to a string, echoing prefixed lines as they arrive. */
async function drain(stream: ReadableStream<Uint8Array>, prefix: string): Promise<string> {
	const decoder = new TextDecoder();
	let text = "";
	let pending = "";
	for await (const chunk of stream) {
		const piece = decoder.decode(chunk, { stream: true });
		text += piece;
		if (!STREAM) continue;
		pending += piece;
		const lines = pending.split("\n");
		pending = lines.pop() ?? "";
		for (const line of lines) process.stderr.write(`${prefix} ${line}\n`);
	}
	// Flush the decoder: a multi-byte UTF-8 sequence split across the last chunk
	// boundary is held back by { stream: true } and would otherwise be dropped.
	const tail = decoder.decode();
	if (tail) {
		text += tail;
		if (STREAM) pending += tail;
	}
	if (STREAM && pending) process.stderr.write(`${prefix} ${pending}\n`);
	return text;
}

async function run(cmd: string[], env: Record<string, string> = {}, label = "example") {
	const proc = Bun.spawn(cmd, {
		cwd: REPO,
		env: { ...process.env, ...env },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [out, errOut, code] = await Promise.all([
		drain(proc.stdout, `[${label}:out]`),
		drain(proc.stderr, `[${label}:err]`),
		proc.exited,
	]);
	return { code, out, errOut };
}

describe.skipIf(SKIP)("examples smoke", () => {
	afterAll(async () => {
		// Safety net: reap any example machines left behind by a failed run.
		for (const state of QuickCHR.list()) {
			if (state.name.startsWith("examples-")) {
				try {
					await QuickCHR.get(state.name)?.remove();
				} catch {
					/* ignore */
				}
			}
		}
		// Then the named links such a run created (mlag --socket-mode): after the machines,
		// because a link still in use refuses removal. A per-test leak check only runs when
		// the example passed; a failed or killed one would otherwise leave links that hold
		// ports into later runs.
		for (const link of listNamedSockets()) {
			if (!link.name.startsWith("examples-")) continue;
			try {
				removeNamedSocket(link.name);
			} catch {
				/* ignore */
			}
		}
	});

	for (const r of RUNNABLE) {
		test.skipIf(!want(r) || !applies(r))(
			`${r.name} (${r.lang}) runs clean`,
			async () => {
				const linksBefore = new Set(listNamedSockets().map((l) => l.name));
				const machinesBefore = new Set(QuickCHR.list().map((m) => m.name));
				const { code, out, errOut } = await run(commandOf(r), r.env, r.name);
				// Replay both streams only when they were NOT already streamed —
				// under STREAM (i.e. in CI) drain() has printed every line as it
				// arrived, and repeating them here doubles the job log for no gain.
				// Both streams, not just stderr: an example that fails a REST
				// assertion reports it on stdout, so stderr alone can be empty.
				if (code !== 0) {
					const detail = STREAM ? "(output streamed above)" : `stdout:\n${out}\nstderr:\n${errOut}`;
					console.error(`[${r.name}] exit ${code} ${detail}`);
				}
				expect(code).toBe(0);
				// Reported as the list of what was missing rather than one toContain per
				// marker: the failure then names every marker the run failed to produce,
				// which is what distinguishes "wrong result" from "did nothing at all".
				// Subsumes the old `out.length > 0` check, which #102 sailed through.
				expect(r.expect.filter((marker) => !out.includes(marker))).toEqual([]);
				// The run record is a contract the sweep reads (#380): it must exist and say what ran.
				if (r.takesArgs && OUTPUT_DIR) {
					const record = JSON.parse(readFileSync(resolve(OUTPUT_DIR, `${r.name}.json`), "utf8"));
					expect(record.schema).toBe(1);
					expect(record.outcome).toBe("passed");
					expect(out).toContain(`✓ booted RouterOS ${record.routeros}`);
					expect(record.steps.length).toBeGreaterThan(0);
					for (const step of record.steps) {
						expect(typeof step.name).toBe("string");
						expect(typeof step.longestGapMs).toBe("number");
						expect(step.inconclusive).toBeNull();
					}
				}
				// Here too, not only after a full run: a filtered run skips that test below.
				const machinesLeft = QuickCHR.list()
					.map((m) => m.name)
					.filter((n) => n.startsWith("examples-") && !machinesBefore.has(n));
				expect(machinesLeft).toEqual([]);
				if (r.removesLinks) {
					const prefix = r.removesLinks;
					const left = listNamedSockets()
						.map((l) => l.name)
						.filter((n) => n.startsWith(prefix) && !linksBefore.has(n));
					expect(left).toEqual([]);
				}
			},
			r.timeoutMs ?? PER_TEST_TIMEOUT,
		);
	}

	// The case that actually matters: a body that throws AFTER the VM is created
	// must still tear the machine down (runExample's finally), not strand it.
	test.skipIf(!want({ name: "failure-path" }))(
		"teardown fires even when an example throws after VM creation",
		async () => {
			const name = `examples-smoke-fail-${Date.now().toString(36)}`;
			await runExample(async (track) => {
				track(
					await QuickCHR.start({ name, channel: "stable", secureLogin: false, mem: 256 }),
				);
				throw new Error("intentional failure after VM creation");
			});
			// runExample swallowed the throw and set exitCode=1 — reset it so this
			// test's own process doesn't inherit the failure.
			expect(process.exitCode).toBe(1);
			process.exitCode = 0;

			// The machine must be gone despite the thrown error.
			expect(QuickCHR.get(name)).toBeNull();
		},
		PER_TEST_TIMEOUT,
	);

	// After the curated runs, no example machines should remain.
	test.skipIf(FILTER.length > 0)("no examples-* machines left behind", () => {
		const leftovers = QuickCHR.list()
			.map((i) => i.name)
			.filter((n) => n.startsWith("examples-"));
		expect(leftovers).toEqual([]);
	});
});
