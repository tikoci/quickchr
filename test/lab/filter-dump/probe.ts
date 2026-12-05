#!/usr/bin/env bun
/**
 * filter-dump lab (#338): does QEMU's `-object filter-dump` give a usable pcap of what crosses
 * a quickchr NIC, on the transports quickchr creates, at run time, and at what cost?
 *
 *   bun run test/lab/filter-dump/probe.ts [--phase transports,lacp,toggle,clock,cost|all]
 *       [--transports dgram,listen-connect,mcast,user] [--version 7.25.2] [--work <dir>]
 *       [--cost-mb 64] [--cost-reps 3] [--lacp-mode dgram|listen-connect]
 *       [--expect-fail mcast]
 *
 * Machines are `lab-fd-<unique>-*`. Each is tracked by name before it starts and removed,
 * with its links, at the end of its phase, on failure, and on SIGINT/SIGTERM; anything left
 * over is named and the probe exits 1. A transport that fails is an unexpected failure (exit
 * 1) unless it's a known platform limitation (mcast on Windows and macOS) or named in
 * --expect-fail. Captures go to --work (default ~/.cache/quickchr-lab/filter-dump/<stamp>),
 * not /tmp. See REPORT.md for what each phase established.
 */
import { mkdirSync } from "node:fs";
import { arch, homedir, platform } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
	type ChrInstance,
	createNamedSocket,
	detectAccel,
	hostChrArch,
	QuickCHR,
	removeNamedSocket,
	type SocketMode,
} from "../../../src/index.ts";
import { between, type PcapFile, type PcapFrame, readPcap, tally } from "./pcap.ts";

const { values: opt } = parseArgs({
	options: {
		phase: { type: "string", default: "all" },
		transports: { type: "string" },
		version: { type: "string" },
		work: { type: "string" },
		"cost-mb": { type: "string", default: "64" },
		"cost-reps": { type: "string", default: "3" },
		"lacp-mode": { type: "string" },
		"expect-fail": { type: "string" },
		"clock-hold": { type: "string", default: "20" },
	},
});

const uid = `${process.pid.toString(36)}${crypto.randomUUID().slice(0, 4)}`;
const work = opt.work ?? join(homedir(), ".cache", "quickchr-lab", "filter-dump", new Date().toISOString().replace(/[:.]/g, "-"));
mkdirSync(work, { recursive: true });
const defaultModes: string[] = platform() === "win32" ? ["listen-connect", "mcast", "user"] : ["dgram", "listen-connect", "mcast", "user"];
const transports = opt.transports ? opt.transports.split(",") : defaultModes;
const ALL_PHASES = ["transports", "lacp", "toggle", "clock", "cost"];
const phases = (opt.phase ?? "all") === "all" ? ALL_PHASES : (opt.phase ?? "").split(",");
const unknownPhases = phases.filter(p => !ALL_PHASES.includes(p));
if (phases.length === 0 || unknownPhases.length > 0) {
	console.error(`--phase: unknown ${JSON.stringify(unknownPhases)}; use all or a comma list of ${ALL_PHASES.join(", ")}`);
	process.exit(2);
}
const unknownTransports = (opt.transports ?? "").split(",").filter(t => t && !["dgram", "listen-connect", "mcast", "user"].includes(t));
if (unknownTransports.length > 0) {
	console.error(`--transports: unknown ${JSON.stringify(unknownTransports)}`);
	process.exit(2);
}
// The cost server streams 256 KiB chunks and stops at an exact count, so a size must be whole MiB.
for (const flag of ["cost-mb", "cost-reps", "clock-hold"] as const) {
	const v = Number(opt[flag]);
	if (!Number.isInteger(v) || v < 1) {
		console.error(`--${flag} must be a positive integer, got ${opt[flag]}`);
		process.exit(2);
	}
}
const FD10G = { speed: 10000, duplex: "full" } as const;

/** Known transport failures, matched by platform and error, so they don't fail the probe. */
const KNOWN_FAILURES: Record<string, RegExp> =
	platform() === "win32" ? { mcast: /cannot be an mcast link here\. QEMU cannot open UDP multicast on Windows/ } : platform() === "darwin" ? { mcast: /timed out waiting for first ping/ } : {};
const expectFail = new Set((opt["expect-fail"] ?? "").split(",").filter(Boolean));

/** Unexpected failures; any entry makes the probe exit 1 after writing results.json. */
const failures: string[] = [];
const results: Record<string, unknown> = {
	host: { platform: platform(), arch: arch(), accelEnv: process.env.QUICKCHR_ACCEL ?? "auto", bun: Bun.version },
	work,
};

// ── Ownership and teardown ──────────────────────────────────────────────────────────────

const ownedMachines = new Set<string>();
const ownedLinks = new Set<string>();

/** Remove every owned machine and link. A failed removal stays owned for the next attempt. */
async function teardown(): Promise<string[]> {
	const problems: string[] = [];
	for (const name of [...ownedMachines].reverse()) {
		try {
			const chr = QuickCHR.get(name);
			// No machine.json: a start that never finished. removeOrphan() clears the
			// directory, or refuses (naming the PID) while its QEMU still runs (#294).
			if (chr) await chr.remove();
			else QuickCHR.removeOrphan(name);
			ownedMachines.delete(name);
		} catch (e) {
			problems.push(`${name}: ${(e as Error).message}`);
		}
	}
	for (const link of [...ownedLinks]) {
		try {
			removeNamedSocket(link);
			ownedLinks.delete(link);
		} catch (e) {
			problems.push(`${link}: ${(e as Error).message}`);
		}
	}
	return problems;
}

/** Tear down between phases; a problem is an unexpected failure, and the final pass retries. */
async function phaseTeardown(phase: string): Promise<void> {
	for (const p of await teardown()) failures.push(`${phase} teardown: ${p}`);
}

/** The `QuickCHR.start()` in flight, if any. A signal waits for it to settle, so the machine
 *  it is creating is either finished (and removable) or failed, not half-made with QEMU
 *  running. No cap of our own: start() is bounded by quickchr's boot budget (several minutes
 *  under TCG), and a shorter cap would strand exactly the QEMU this waits for. A second
 *  signal exits at once and names what is left. */
let inflight: Promise<unknown> | null = null;
let stopping = false;
function leftOverHint(): void {
	console.error(`Left over: machines ${[...ownedMachines].join(", ") || "none"}; links ${[...ownedLinks].join(", ") || "none"}.`);
	console.error("Clear with 'quickchr remove <machine>' (after the kill it names), then 'quickchr networks sockets remove <link>'.");
}
for (const sig of ["SIGINT", "SIGTERM"] as const) {
	process.on(sig, () => {
		if (stopping) {
			console.error(`\n${sig} again: exiting without waiting.`);
			leftOverHint();
			process.exit(130);
		}
		stopping = true;
		console.error(`\n${sig}: waiting for a start in progress, then removing the lab's machines and links (signal again to exit now)…`);
		(inflight ? inflight.catch(() => {}) : Promise.resolve())
			.then(() => teardown())
			.then(left => {
				if (left.length) {
					console.error(`TEARDOWN PROBLEMS: ${left.join("; ")}`);
					leftOverHint();
				}
				process.exit(130);
			});
	});
}

function createLink(name: string, mode: SocketMode): void {
	// Like boot(): nothing new after a signal. A create is synchronous, so one that began
	// before the signal is already owned when the handler takes its snapshot.
	if (stopping) throw new Error("stopping");
	// Owned only once it exists: mcast on Windows is refused at create (#344), and
	// teardown would report a link that was never made as one left behind.
	createNamedSocket(name, { mode });
	ownedLinks.add(name);
}

/** A path as a QEMU option value: a comma inside a value is written twice (`a,,b`). */
function qemuPath(path: string): string {
	return path.replaceAll(",", ",,");
}

type Nets = NonNullable<NonNullable<Parameters<typeof QuickCHR.start>[0]>["networks"]>;
/** When `boot()` called `QuickCHR.start()`: launcher time, which includes setup before QEMU runs. */
const startCalledAt = new Map<string, number>();

type StartExtra = Pick<NonNullable<Parameters<typeof QuickCHR.start>[0]>, "frozen" | "bootDiskFormat">;

async function boot(role: string, networks: Nets, dumps: Array<[netdev: string, file: string]>, extra: StartExtra = {}): Promise<ChrInstance> {
	const name = `lab-fd-${uid}-${role}`;
	const qemuArgs = dumps.flatMap(([netdev, file], i) => ["-object", `filter-dump,id=boot${i},netdev=${netdev},file=${qemuPath(file)}`]);
	ownedMachines.add(name);
	const started = Date.now();
	startCalledAt.set(name, started);
	if (stopping) throw new Error("stopping");
	const starting = QuickCHR.start({
		name,
		...(opt.version ? { version: opt.version } : { channel: "stable" as const }),
		mem: 256,
		networks,
		qemuArgs,
		...extra,
		onProgress: () => {},
	});
	inflight = starting;
	const chr = await starting.finally(() => {
		inflight = null;
	});
	console.log(`  booted ${chr.name} (${((Date.now() - started) / 1000).toFixed(0)} s)`);
	return chr;
}

// ── Guest and monitor helpers ───────────────────────────────────────────────────────────

const REJECTED = /^(failure:|syntax error|bad command name|expected |input does not match|no such item|invalid value|value of \S+ out of range)/m;

async function run(chr: ChrInstance, cmd: string, timeoutMs = 30_000): Promise<string> {
	const { output } = await chr.exec(cmd, { timeout: timeoutMs });
	if (REJECTED.test(output)) throw new Error(`${chr.name}: ${cmd}\n${output}`);
	return output;
}

/** An HMP command. A mutation (`object_add`, `object_del`, `qom-set`) answers with nothing on
 *  success, so any output is its error and throws; `query` returns the text. */
async function hmp(chr: ChrInstance, cmd: string, query = false): Promise<string> {
	const out = (await chr.monitor(cmd)).trim();
	console.log(`    [hmp ${chr.name.slice(-6)}] ${cmd}${out ? ` → ${out.split("\n")[0]}` : " → (ok)"}`);
	if (!query && out) throw new Error(`${chr.name}: HMP ${cmd}: ${out}`);
	return out;
}

/** Whether the launched VM runs under KVM, from its own monitor (`info kvm`). */
async function kvmOf(chr: ChrInstance): Promise<string> {
	return (await hmp(chr, "info kvm", true)).replace(/^kvm support:\s*/i, "");
}

function pingStats(out: string): { sent: number; received: number } {
	const m = [...out.matchAll(/sent=(\d+) received=(\d+)/g)].at(-1);
	return { sent: Number(m?.[1] ?? 0), received: Number(m?.[2] ?? 0) };
}

async function until(what: string, fn: () => Promise<boolean>, timeoutMs = 120_000): Promise<void> {
	const end = Date.now() + timeoutMs;
	while (Date.now() < end) {
		try {
			if (await fn()) return;
		} catch {
			/* retry */
		}
		await Bun.sleep(1000);
	}
	throw new Error(`timed out waiting for ${what}`);
}

function macOf(chr: ChrInstance, nic: number): string {
	const mac = chr.state.networks?.[nic]?.mac;
	if (!mac) throw new Error(`${chr.name}: NIC ${nic} has no persisted MAC`);
	return mac.toLowerCase();
}

function check(cond: unknown, what: string): void {
	if (!cond) failures.push(what);
}

// ── Clock helpers ───────────────────────────────────────────────────────────────────────

/** How far a capture's clock is ahead of host time for timezone reasons. QEMU's `start_ts` is
 *  `mktime()` of a UTC date with daylight saving off, which put a pcap ahead by the host's
 *  standard-time offset west of UTC (PST and PDT alike: +8 h) — until #338, after which quickchr
 *  starts every QEMU with `TZ=UTC`, so there is none to remove. The R1 arms in REPORT.md
 *  (`TZ` unset vs `TZ=UTC`) ran before that; re-running them through quickchr would show no
 *  offset in either. Kept as a field so results.json and lab.yml's summary keep their shape. */
const stdOffsetMs = 0;

/** Shift frame times by `offsetMs` (pcap time − host time), so they can be windowed on the host clock. */
function onHostClock(frames: PcapFrame[], offsetMs: number): PcapFrame[] {
	return frames.map(f => ({ ...f, tsMs: f.tsMs - offsetMs }));
}

/** Highest RouterOS ping sequence `own` has sent in these captures (0 if none). The files are
 *  written unbuffered, so this is current as soon as the ping that sent it has returned. */
async function maxSeq(paths: string[], own: string[]): Promise<number> {
	let max = 0;
	for (const path of paths) {
		for (const f of (await readPcap(path)).frames) {
			if (f.kind === "icmp-request" && own.includes(f.src) && (f.icmpSeq ?? 0) > max) max = f.icmpSeq ?? 0;
		}
	}
	return max;
}

/** The first frame of `kind` from one of `own` carrying `seq`. */
function frameWithSeq(caps: PcapFile[], kind: string, own: string[], seq: number): PcapFrame | undefined {
	return caps
		.flatMap(c => c.frames)
		.filter(f => f.kind === kind && own.includes(f.src) && f.icmpSeq === seq)
		.sort((x, y) => x.tsMs - y.tsMs)[0];
}

/** Time-base difference between two captures of one NIC, from frames both hold (same bytes). */
function baseShift(earlier: PcapFile, later: PcapFile): { matched: number; medianMs: number; minMs: number; maxMs: number } | null {
	// Only frames whose bytes occur once in each file: a periodic frame that repeats with
	// identical bytes (LLDP, CDP, LACP) would pair with the wrong repetition.
	const once = (cap: PcapFile) => {
		const seen = new Map<string, number | null>();
		for (const f of cap.frames) seen.set(f.hash, seen.has(f.hash) ? null : f.tsMs);
		return seen;
	};
	const a = once(earlier);
	const d: number[] = [];
	for (const [hash, t] of once(later)) {
		const t0 = a.get(hash);
		if (t !== null && t0 !== null && t0 !== undefined) d.push(t - t0);
	}
	if (d.length === 0) return null;
	d.sort((x, y) => x - y);
	return { matched: d.length, medianMs: Math.round(d[Math.floor(d.length / 2)] ?? 0), minMs: Math.round(d[0] ?? 0), maxMs: Math.round(d.at(-1) ?? 0) };
}

// ── Phase 1: every transport, boot-time and run-time capture ────────────────────────────

async function transportCase(mode: string): Promise<Record<string, unknown>> {
	const file = (n: string) => join(work, `${mode}-${n}.pcap`);
	if (mode === "user") {
		const chr = await boot("user", ["user"], [["net0", file("boot")]]);
		const kvm = await kvmOf(chr);
		for (let i = 0; i < 5; i++) await run(chr, ":put ok");
		const addAt = Date.now();
		await hmp(chr, `object_add filter-dump,id=rt,netdev=net0,file=${qemuPath(file("rt"))}`);
		for (let i = 0; i < 5; i++) await run(chr, ":put ok");
		await hmp(chr, "object_del rt");
		for (let i = 0; i < 5; i++) await run(chr, ":put ok");
		const infoNetwork = await hmp(chr, "info network", true);
		const bootCap = await readPcap(file("boot"));
		const rtCap = await readPcap(file("rt"));
		const shift = baseShift(bootCap, rtCap);
		check(rtCap.frames.length > 0, "user: run-time capture is empty");
		check(shift && shift.matched === rtCap.frames.length, "user: not every run-time frame is in the boot capture");
		const row = {
			kvm,
			linktype: bootCap.linktype,
			snaplen: bootCap.snaplen,
			bootFrames: bootCap.frames.length,
			rtFrames: rtCap.frames.length,
			rtTally: tally(rtCap.frames, macOf(chr, 0)),
			// Same frames in both files: how far the run-time filter's time base is from the boot one.
			rtVsBootShift: shift,
			launcherElapsedAtObjectAddMs: addAt - (startCalledAt.get(chr.name) ?? addAt),
			infoNetworkListsFilter: /boot0|filter-dump/.test(infoNetwork),
		};
		await phaseTeardown(`transport ${mode}`);
		return row;
	}

	const link = `lab-fd-${uid}-${mode}`;
	createLink(link, mode as SocketMode);
	const nets = ["user" as const, { type: "socket" as const, name: link }];
	// listen-connect: the first machine listens, so it starts first.
	const a = await boot(`${mode}-a`, nets, [["net1", file("a-boot")]]);
	const b = await boot(`${mode}-b`, nets, [["net1", file("b-boot")]]);
	const kvm = await kvmOf(a);
	const ownA = macOf(a, 1);
	const ownB = macOf(b, 1);
	await run(a, "/ip/address/add address=10.99.0.1/24 interface=ether2");
	await run(b, "/ip/address/add address=10.99.0.2/24 interface=ether2");
	await until("first ping", async () => pingStats(await run(a, "/ping 10.99.0.2 count=1")).received === 1, 60_000);

	// Each block's requests are the next `count` sequence numbers after the highest one in
	// the capture when it starts (RouterOS keeps one counter across /ping calls).
	const block = async (count: number) => {
		const first = (await maxSeq([file("a-boot")], [ownA])) + 1;
		const t0 = Date.now();
		const stats = pingStats(await run(a, `/ping 10.99.0.2 count=${count} interval=100ms`));
		return { stats, t0, t1: Date.now(), first, last: first + count - 1 };
	};
	const main = await block(20);
	await hmp(a, `object_add filter-dump,id=rt,netdev=net1,file=${qemuPath(file("a-rt"))}`);
	const addAt = Date.now();
	const during = await block(10);
	await hmp(a, "object_del rt");
	const after = await block(10);
	// QEMU names `queue=` from the netdev's side. Which one holds the guest's own frames?
	await hmp(a, `object_add filter-dump,id=rx,netdev=net1,queue=rx,file=${qemuPath(file("a-queue-rx"))}`);
	await hmp(a, `object_add filter-dump,id=tx,netdev=net1,queue=tx,file=${qemuPath(file("a-queue-tx"))}`);
	const queued = await block(5);
	await hmp(a, "object_del rx");
	await hmp(a, "object_del tx");
	const infoNetwork = await hmp(a, "info network", true);

	for (const [what, blk, n] of [["main", main, 20], ["during", during, 10], ["after", after, 10], ["queue", queued, 5]] as const) {
		check(blk.stats.received === n, `${mode}: ${what} block got ${blk.stats.received}/${n} replies`);
	}
	const aCap = await readPcap(file("a-boot"));
	const bCap = await readPcap(file("b-boot"));
	const rtCap = await readPcap(file("a-rt"));
	type Block = { first: number; last: number };
	const inBlock = (cap: PcapFile, kind: string, own: string, blk: Block) =>
		cap.frames.filter(f => f.kind === kind && f.src === own && (f.icmpSeq ?? -1) >= blk.first && (f.icmpSeq ?? -1) <= blk.last);
	/** Records and distinct sequence numbers of `kind` from `own` in a block. On `mcast` a
	 *  guest hears its own frames, so one sequence can appear as two records. */
	const count = (cap: PcapFile, kind: string, own: string, blk: Block) => {
		const fs = inBlock(cap, kind, own, blk);
		return { records: fs.length, sequences: new Set(fs.map(f => f.icmpSeq)).size };
	};
	/** The block's every sequence number is present, and nothing of `kind` from `own` outside it. */
	const complete = (where: string, cap: PcapFile, kind: string, own: string, blk: Block) => {
		const n = blk.last - blk.first + 1;
		const c = count(cap, kind, own, blk);
		const outside = cap.frames.filter(f => f.kind === kind && f.src === own && ((f.icmpSeq ?? -1) < blk.first || (f.icmpSeq ?? -1) > blk.last)).length;
		check(c.sequences === n, `${mode}: ${where} holds ${c.sequences}/${n} ${kind} sequences of block ${blk.first}–${blk.last}`);
		return { ...c, outside };
	};
	const qRx = await readPcap(file("a-queue-rx"));
	const qTx = await readPcap(file("a-queue-tx"));
	const checks = {
		aBootRequests: complete("A's boot capture", aCap, "icmp-request", ownA, main),
		aBootReplies: complete("A's boot capture", aCap, "icmp-reply", ownB, main),
		bBootRequests: complete("B's boot capture", bCap, "icmp-request", ownA, main),
		bBootReplies: complete("B's boot capture", bCap, "icmp-reply", ownB, main),
		rtRequests: complete("the run-time capture", rtCap, "icmp-request", ownA, during),
		rtReplies: complete("the run-time capture", rtCap, "icmp-reply", ownB, during),
		queueRxRequests: complete("queue=rx", qRx, "icmp-request", ownA, queued),
		queueTxReplies: complete("queue=tx", qTx, "icmp-reply", ownB, queued),
	};
	check(checks.rtRequests.outside === 0 && checks.rtReplies.outside === 0, `${mode}: the run-time capture holds pings outside its block`);
	check(qRx.frames.filter(f => f.kind === "icmp-reply").length === 0, `${mode}: queue=rx holds replies (expected the guest's outgoing frames only)`);
	const ownInTx = qTx.frames.filter(f => f.kind === "icmp-request" && f.src === ownA).length;
	check(mode === "mcast" ? ownInTx === 5 : ownInTx === 0, `${mode}: queue=tx holds ${ownInTx} of A's own requests`);

	// Clock: the first record of each sequence (on mcast the later copy is the echo).
	const firstPerSeq = (fs: PcapFrame[]) => {
		const m = new Map<number, PcapFrame>();
		for (const f of fs) if (f.icmpSeq !== undefined && !m.has(f.icmpSeq)) m.set(f.icmpSeq, f);
		return [...m.values()].sort((x, y) => (x.icmpSeq ?? 0) - (y.icmpSeq ?? 0));
	};
	const aMainReq = firstPerSeq(inBlock(aCap, "icmp-request", ownA, main));
	const firstReq = frameWithSeq([aCap], "icmp-request", [ownA], main.first);
	const firstRep = frameWithSeq([bCap], "icmp-reply", [ownB], main.first);
	check(firstReq && firstRep, `${mode}: the main block's first request/reply pair is missing from the captures`);
	const offA = (firstReq?.tsMs ?? Number.NaN) - main.t0;
	const offB = (firstRep?.tsMs ?? Number.NaN) - main.t0;
	const shift = baseShift(aCap, rtCap);
	const row = {
		kvm,
		pings: { main: main.stats, during: during.stats, after: after.stats, queue: queued.stats },
		linktype: aCap.linktype,
		snaplen: aCap.snaplen,
		// Records and distinct sequences per capture and block, picked by sequence number.
		blocks: { main: `${main.first}–${main.last}`, during: `${during.first}–${during.last}`, queue: `${queued.first}–${queued.last}`, ...checks },
		// pcap time − host time for the block's first request (A) and its reply (B), with the
		// standard-time UTC offset removed. Includes the REST call's latency to the first ping.
		clock: {
			stdOffsetMs,
			aBootOffsetMs: Math.round(offA - stdOffsetMs),
			bBootOffsetMs: Math.round(offB - stdOffsetMs),
			// Between consecutive sequence numbers, first record of each.
			requestSpacingMs: aMainReq.slice(1).map((f, i) => Math.round(f.tsMs - (aMainReq[i]?.tsMs ?? f.tsMs))),
			// The run-time filter's base against the boot filter's, from frames in both files.
			rtVsBootShift: shift,
			launcherElapsedAtObjectAddMs: addAt - (startCalledAt.get(a.name) ?? addAt),
		},
		rtTally: tally(rtCap.frames, ownA),
		// Source-MAC tallies: in a queue file the queue is the direction; the MAC says whose frame.
		queueRx: tally(qRx.frames, ownA),
		queueTx: tally(qTx.frames, ownA),
		totalFrames: { a: aCap.frames.length, b: bCap.frames.length, rt: rtCap.frames.length },
		kindsSeenA: tally(aCap.frames, ownA),
		infoNetworkListsFilter: /boot0|filter-dump/.test(infoNetwork),
	};
	await phaseTeardown(`transport ${mode}`);
	return row;
}

/** What a failed transport's captures hold, if it got far enough to write any. */
async function failedCaptures(mode: string): Promise<Record<string, unknown>> {
	const out: Record<string, unknown> = {};
	for (const who of ["a", "b"]) {
		const path = join(work, `${mode}-${who}-boot.pcap`);
		if (!(await Bun.file(path).exists())) continue;
		let cap: PcapFile;
		try {
			cap = await readPcap(path);
		} catch (e) {
			out[who] = { unreadable: (e as Error).message };
			continue;
		}
		const bySrc: Record<string, Record<string, number>> = {};
		for (const f of cap.frames) {
			const k = bySrc[f.src] ?? {};
			bySrc[f.src] = k;
			k[f.kind] = (k[f.kind] ?? 0) + 1;
		}
		out[who] = { frames: cap.frames.length, bySource: bySrc };
	}
	return out;
}

// ── Phase 2: LACP and link-local frames, one-ended set_link, power cut ─────────────────

async function lacpCase(): Promise<Record<string, unknown>> {
	const mode = (opt["lacp-mode"] ?? (platform() === "win32" ? "listen-connect" : "dgram")) as SocketMode;
	const l2 = `lab-fd-${uid}-l2`;
	const l3 = `lab-fd-${uid}-l3`;
	createLink(l2, mode);
	createLink(l3, mode);
	const nets = ["user" as const, { type: "socket" as const, name: l2, ...FD10G }, { type: "socket" as const, name: l3, ...FD10G }];
	const f = (who: string, port: string) => join(work, `lacp-${who}-${port}.pcap`);
	const a = await boot("lacp-a", nets, [["net1", f("a", "ether2")], ["net2", f("a", "ether3")]]);
	const b = await boot("lacp-b", nets, [["net1", f("b", "ether2")], ["net2", f("b", "ether3")]]);
	for (const [chr, ip] of [[a, "10.98.0.1"], [b, "10.98.0.2"]] as const) {
		await run(chr, "/interface/bonding/add name=bond0 mode=802.3ad lacp-rate=1sec slaves=ether2,ether3");
		await run(chr, `/ip/address/add address=${ip}/24 interface=bond0`);
	}
	await until("bond ping", async () => pingStats(await run(a, "/ping 10.98.0.2 count=1")).received === 1, 90_000);

	const files = { aE2: f("a", "ether2"), aE3: f("a", "ether3"), bE2: f("b", "ether2"), bE3: f("b", "ether3") };
	const owns = { aE2: macOf(a, 1), aE3: macOf(a, 2), bE2: macOf(b, 1), bE3: macOf(b, 2) };
	const ownA = [owns.aE2, owns.aE3];
	const ownB = [owns.bE2, owns.bE3];
	// Calibrate each machine's files on one host-timed ping, matched by sequence number:
	// a's request and b's reply to it, on whichever member the hash picked.
	const seq = (await maxSeq([files.aE2, files.aE3], ownA)) + 1;
	const c0 = Date.now();
	const calibration = pingStats(await run(a, "/ping 10.98.0.2 count=1"));
	// The request went out somewhere in [c0, c1], and offA/offB pin it to c0, so a frame can
	// read up to c1 − c0 early on the host clock. Window ends are trimmed by that much.
	const slackMs = Date.now() - c0;
	if (calibration.received !== 1) throw new Error("lacp: the calibration ping got no reply");
	const caps = async (paths: string[]) => Promise.all(paths.map(readPcap));
	const req = frameWithSeq(await caps([files.aE2, files.aE3]), "icmp-request", ownA, seq);
	const rep = frameWithSeq(await caps([files.bE2, files.bE3]), "icmp-reply", ownB, seq);
	if (!req || !rep) throw new Error(`lacp: calibration ping ${seq} is missing from the captures`);
	const offA = req.tsMs - c0;
	const offB = rep.tsMs - c0;
	const offsetOf = (k: string) => (k.startsWith("a") ? offA : offB);
	const window = async (from: number, to: number) => {
		const out: Record<string, ReturnType<typeof tally>> = {};
		for (const [k, path] of Object.entries(files)) {
			const frames = onHostClock((await readPcap(path)).frames, offsetOf(k));
			out[k] = tally(between(frames, from, to), owns[k as keyof typeof owns]);
		}
		return out;
	};

	// Steady state: 12 s of an idle bond.
	const s0 = Date.now();
	await Bun.sleep(12_000);
	const steady = await window(s0, Date.now());
	for (const [k, t] of Object.entries(steady)) {
		check((t.lacp?.tx ?? 0) >= 8 && (t.lacp?.rx ?? 0) >= 8, `lacp: ${k} idle window has ${JSON.stringify(t.lacp)} LACPDUs`);
	}

	// One-ended set_link: a's ether2 only. Windows start after each call has returned.
	await a.link("ether2", "down");
	const d0 = Date.now();
	await Bun.sleep(8_000);
	const d1 = Date.now();
	await a.link("ether2", "up");
	const u0 = Date.now();
	await Bun.sleep(8_000);
	const linkDown = await window(d0, d1 - slackMs);
	const linkUp = await window(u0, Date.now());
	check(Object.keys(linkDown.aE2 ?? {}).length === 0, `lacp: a's down end captured ${JSON.stringify(linkDown.aE2)}`);
	check((linkDown.bE2?.lacp?.tx ?? 0) > 0 && (linkDown.bE2?.lacp?.rx ?? 0) === 0, `lacp: b's far end during the down window: ${JSON.stringify(linkDown.bE2)}`);

	// Power cut on a: whether its captures end on a whole record, and what b sends meanwhile.
	const p0 = Date.now();
	await a.stop();
	const p1 = Date.now();
	await Bun.sleep(6_000);
	const bWhileADown = await window(p1, Date.now());
	const aE2 = await readPcap(files.aE2);
	const powerCut = {
		stopMs: p1 - p0,
		aTrailingBytes: { e2: aE2.trailingBytes, e3: (await readPcap(files.aE3)).trailingBytes },
		bWhileADown,
	};
	await phaseTeardown("lacp");
	return { mode, kvm: "see transports", calibration: { seq, slackMs, offAMs: Math.round(offA - stdOffsetMs), offBMs: Math.round(offB - stdOffsetMs) }, steady, linkDown, linkUp, powerCut };
}

// ── Phase 2b: a boot-time filter switched off and on with qom-set ──────────────────────

async function toggleCase(): Promise<Record<string, unknown>> {
	const mode = (platform() === "win32" ? "listen-connect" : "dgram") as SocketMode;
	const link = `lab-fd-${uid}-toggle`;
	createLink(link, mode);
	const file = join(work, "toggle-a.pcap");
	const nets = ["user" as const, { type: "socket" as const, name: link }];
	// A boot-time filter (boot() names it boot0), switched off once the guest is up.
	const a = await boot("toggle-a", nets, [["net1", file]]);
	await hmp(a, "qom-set /objects/boot0 status off");
	const b = await boot("toggle-b", nets, []);
	await run(a, "/ip/address/add address=10.97.0.1/24 interface=ether2");
	await run(b, "/ip/address/add address=10.97.0.2/24 interface=ether2");
	await until("first ping", async () => pingStats(await run(a, "/ping 10.97.0.2 count=1")).received === 1, 60_000);
	const own = macOf(a, 1);
	const requests = async () => (await readPcap(file)).frames.filter(f => f.kind === "icmp-request" && f.src === own);
	const offBefore = (await requests()).length;
	await hmp(a, "qom-set /objects/boot0 status on");
	const t0 = Date.now();
	await run(a, "/ping 10.97.0.2 count=5 interval=100ms");
	const on = await requests();
	await hmp(a, "qom-set /objects/boot0 status off");
	await run(a, "/ping 10.97.0.2 count=5 interval=100ms");
	const offAfter = (await requests()).length;
	check(offBefore === 0 && on.length === 5 && offAfter === 5, `toggle: requests captured off/on/off = ${offBefore}/${on.length}/${offAfter - on.length}`);
	const row = {
		mode,
		requestsWhileOffBefore: offBefore,
		requestsWhileOn: on.length,
		requestsAfterOffAgain: offAfter - on.length,
		// A boot-time filter: ≈ 0 once the standard-time UTC offset is taken out (none with TZ=UTC).
		offsetMs: Math.round((on[0]?.tsMs ?? Number.NaN) - t0 - stdOffsetMs),
		launcherElapsedMs: t0 - (startCalledAt.get(a.name) ?? t0),
		tzEnv: process.env.TZ ?? null,
	};
	await phaseTeardown("toggle");
	return row;
}

// ── Phase 2c: the capture clock across a frozen start, a pause, and savevm/loadvm (R2) ──

/** One CHR on `user` networking, a qcow2 boot disk (savevm needs it), started frozen, with a
 *  boot-time filter on net0. The guest pings slirp's gateway; each block's first echo request
 *  is timed against the host clock just before the exec that sent it. Blocks are told apart
 *  by record position, not ICMP sequence: loadvm rewinds the guest, and its ping counter
 *  with it. Each step holds the VM still for --clock-hold seconds. */
async function clockCase(): Promise<Record<string, unknown>> {
	const holdMs = Number(opt["clock-hold"]) * 1000;
	const file = join(work, "clock-a.pcap");
	const a = await boot("clock-a", ["user"], [["net0", file]], { frozen: true, bootDiskFormat: "qcow2" });
	const own = macOf(a, 0);
	const kvm = await kvmOf(a);
	const steps: Array<Record<string, unknown>> = [];
	let recordsSeen = 0;
	/** Ping block: offset of its first request (pcap − host, standard-time offset removed). */
	const block = async (label: string): Promise<number> => {
		const t0 = Date.now();
		await run(a, "/ping 10.0.2.2 count=3 interval=200ms");
		const execMs = Date.now() - t0;
		const frames = (await readPcap(file)).frames;
		const fresh = frames.slice(recordsSeen).filter(f => f.kind === "icmp-request" && f.src === own);
		recordsSeen = frames.length;
		check(fresh.length === 3, `clock ${label}: ${fresh.length} echo requests captured, expected 3`);
		const offsetMs = Math.round((fresh[0]?.tsMs ?? Number.NaN) - t0 - stdOffsetMs);
		steps.push({ label, offsetMs, execMs, requests: fresh.length });
		console.log(`    ${label.padEnd(22)} pcap − host ${offsetMs} ms (exec ${execMs} ms)`);
		return offsetMs;
	};
	const timed = async (what: string, fn: () => Promise<unknown>): Promise<number> => {
		const t = Date.now();
		await fn();
		const ms = Date.now() - t;
		console.log(`    ${what}: ${ms} ms`);
		return ms;
	};

	// 1. Frozen start: QEMU (and the filter, whose start_ts is set at creation) is up, but the
	//    virtual clock doesn't run until `cont`.
	const frozenAt = Date.now();
	await Bun.sleep(holdMs);
	const heldFrozenMs = Date.now() - frozenAt;
	const continueMs = await timed("continue() (cont, then REST ready)", () => a.continue());
	// Guest gets its DHCP lease from slirp after boot; wait for the gateway to answer.
	await until("gateway ping", async () => pingStats(await run(a, "/ping 10.0.2.2 count=1")).received === 1, 60_000);
	recordsSeen = (await readPcap(file)).frames.length;
	const afterFrozen = await block("after frozen start");
	const launcherToFrozenSpawnMs = frozenAt - (startCalledAt.get(a.name) ?? frozenAt);

	// 2. Pause and resume (monitor stop / cont), as #364's hung machine would.
	await hmp(a, "stop");
	const pausedAt = Date.now();
	await Bun.sleep(holdMs);
	await hmp(a, "cont");
	const pausedMs = Date.now() - pausedAt;
	await until("guest after cont", async () => pingStats(await run(a, "/ping 10.0.2.2 count=1")).received === 1, 60_000);
	recordsSeen = (await readPcap(file)).frames.length;
	const afterPause = await block("after stop/cont");

	// 3. savevm (stops the VM while it writes), then run on, then loadvm (restores the
	//    virtual clock saved with the snapshot).
	const savevmMs = await timed("savevm", () => a.snapshot.save("r2"));
	const savedAt = Date.now();
	const afterSave = await block("after savevm");
	await Bun.sleep(holdMs);
	const beforeLoad = await block("before loadvm");
	const loadStartedAt = Date.now();
	const loadvmMs = await timed("loadvm", () => a.snapshot.load("r2"));
	const sinceSaveMs = loadStartedAt - savedAt;
	await until("guest after loadvm", async () => pingStats(await run(a, "/ping 10.0.2.2 count=1")).received === 1, 60_000);
	recordsSeen = (await readPcap(file)).frames.length;
	const afterLoad = await block("after loadvm");

	// Time going backwards inside the file: how many records are earlier than the one before.
	const all = (await readPcap(file)).frames;
	let backSteps = 0;
	let largestBackMs = 0;
	for (let i = 1; i < all.length; i++) {
		const d = (all[i]?.tsMs ?? 0) - (all[i - 1]?.tsMs ?? 0);
		if (d < 0) {
			backSteps++;
			largestBackMs = Math.min(largestBackMs, d);
		}
	}
	const row = {
		kvm,
		holdMs,
		// Expect offsetMs ≈ −(start() return → cont): heldFrozenMs plus launcherToFrozenSpawnMs at most.
		frozen: { heldFrozenMs, continueMs, launcherToFrozenSpawnMs, offsetMs: afterFrozen },
		pause: { pausedMs, offsetMs: afterPause, shiftMs: afterPause - afterFrozen },
		savevm: { savevmMs, offsetMs: afterSave, shiftMs: afterSave - afterPause },
		runOn: { offsetMs: beforeLoad, shiftMs: beforeLoad - afterSave },
		loadvm: { loadvmMs, sinceSaveMs, offsetMs: afterLoad, shiftMs: afterLoad - beforeLoad },
		file: { records: all.length, backSteps, largestBackMs: Math.round(largestBackMs) },
		steps,
		tzEnv: process.env.TZ ?? null,
	};
	await phaseTeardown("clock");
	return row;
}

// ── Phase 3: cost — guest download through user-mode NAT with and without a dump ──────

async function costCase(): Promise<Record<string, unknown>> {
	const mb = Number(opt["cost-mb"]);
	const reps = Number(opt["cost-reps"]);
	const bytes = mb * 1024 * 1024;
	const chunk = new Uint8Array(256 * 1024);
	crypto.getRandomValues(chunk.subarray(0, 65536));
	const chunks = bytes / chunk.length;
	// The host times the transfer: from the first chunk pulled to the last. RouterOS's
	// /tool/fetch only reports whole seconds, and its exec returns on a 1 s status tick.
	let span = { first: 0, last: 0 };
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () => {
			let sent = 0;
			span = { first: 0, last: 0 };
			return new Response(
				new ReadableStream({
					pull(ctrl) {
						if (sent === 0) span.first = performance.now();
						ctrl.enqueue(chunk);
						if (++sent === chunks) {
							span.last = performance.now();
							ctrl.close();
						}
					},
				}),
				{ headers: { "content-length": String(bytes) } },
			);
		},
	});
	try {
		const chr = await boot("cost", ["user"], []);
		const kvm = await kvmOf(chr);
		const url = `http://${chr.hostGatewayIp}:${server.port}/blob`;
		await run(chr, `/tool/fetch url=${url} output=none`, 600_000); // warm-up
		const nul = platform() === "win32" ? "NUL" : "/dev/null";
		const arms: Record<string, [file: string | null, extra: string]> = {
			none: [null, ""],
			full: ["file", ""],
			snap128: ["file", ",maxlen=128"],
			discard: [nul, ""],
		};
		const samples: Record<string, Array<{ hostSeconds: number; mbitPerS: number; execSeconds: number; pcapBytes: number }>> = {};
		for (let r = 0; r < reps; r++) {
			for (const [arm, [target, extra]] of Object.entries(arms)) {
				const file = target === "file" ? join(work, `cost-${arm}-${r}.pcap`) : target;
				if (file) await hmp(chr, `object_add filter-dump,id=c,netdev=net0,file=${qemuPath(file)}${extra}`);
				const t = performance.now();
				await run(chr, `/tool/fetch url=${url} output=none`, 600_000);
				const execSeconds = (performance.now() - t) / 1000;
				if (file) await hmp(chr, "object_del c");
				const hostSeconds = (span.last - span.first) / 1000;
				const pcapBytes = target === "file" && file ? Bun.file(file).size : 0;
				// A file arm counts only if it captured the whole transfer. QEMU stops a dump on a
				// short write (logging "network dump write error") and keeps forwarding, so a
				// partial capture would understate the cost and still look like a sample.
				if (target === "file" && file) {
					const log = await Bun.file(join(chr.state.machineDir, "qemu.log")).text().catch(() => "");
					check(!/network dump write error/.test(log), `cost: ${arm} rep ${r}: QEMU stopped the dump on a write error`);
					const wire = (await readPcap(file)).frames.filter(f => f.kind === "tcp").reduce((n, f) => n + f.origLen, 0);
					check(wire >= bytes, `cost: ${arm} rep ${r}: the capture's TCP frames total ${wire} bytes on the wire, less than the ${bytes} transferred`);
				}
				const mbitPerS = +((bytes * 8) / 1e6 / hostSeconds).toFixed(1);
				samples[arm] ??= [];
				samples[arm].push({ hostSeconds: +hostSeconds.toFixed(3), mbitPerS, execSeconds: +execSeconds.toFixed(2), pcapBytes });
				console.log(`    ${arm.padEnd(8)} rep ${r}: ${hostSeconds.toFixed(3)} s (exec ${execSeconds.toFixed(2)} s), ${mbitPerS} Mbit/s, pcap ${pcapBytes} B`);
			}
		}
		await phaseTeardown("cost");
		return { kvm, mib: mb, reps, samples };
	} finally {
		server.stop(true);
	}
}

async function main(): Promise<void> {
	const qemuBin = process.platform === "win32" ? "qemu-system-x86_64.exe" : arch() === "arm64" ? "qemu-system-aarch64" : "qemu-system-x86_64";
	const qemuVersion = (await new Response(Bun.spawn([qemuBin, "--version"]).stdout).text()).split("\n")[0]?.trim();
	Object.assign(results.host as Record<string, unknown>, { qemu: qemuVersion, quickchrAccel: await detectAccel(hostChrArch()), stdOffsetMs });
	console.log(`filter-dump lab: ${platform()}/${arch()}, ${qemuVersion}, work=${work}`);
	try {
		if (phases.includes("transports")) {
			const rows: Record<string, unknown> = {};
			for (const mode of transports) {
				console.log(`\n── transport ${mode}`);
				try {
					rows[mode] = await transportCase(mode);
				} catch (e) {
					const msg = (e as Error).message;
					const known = KNOWN_FAILURES[mode]?.test(msg) || expectFail.has(mode);
					rows[mode] = { error: msg, expected: known, captures: await failedCaptures(mode) };
					if (!known) failures.push(`transport ${mode}: ${msg.split("\n")[0]}`);
					await phaseTeardown(`transport ${mode}`);
				}
				console.log(JSON.stringify(rows[mode]));
			}
			results.transports = rows;
		}
		const phase = async (name: string, fn: () => Promise<Record<string, unknown>>) => {
			if (!phases.includes(name)) return;
			console.log(`\n── ${name}`);
			try {
				results[name] = await fn();
				console.log(JSON.stringify(results[name]));
			} catch (e) {
				results[name] = { error: (e as Error).message };
				failures.push(`${name}: ${(e as Error).message.split("\n")[0]}`);
				await phaseTeardown(name);
			}
		};
		await phase("lacp", lacpCase);
		await phase("toggle", toggleCase);
		await phase("clock", clockCase);
		await phase("cost", costCase);
	} finally {
		const left = await teardown();
		for (const p of left) failures.push(`final teardown: ${p}`);
		results.failures = failures;
		results.leftOver = { machines: [...ownedMachines], links: [...ownedLinks] };
		await Bun.write(join(work, "results.json"), JSON.stringify(results, null, 2));
		console.log(`\nresults: ${join(work, "results.json")}`);
		if (left.length) console.log(`TEARDOWN PROBLEMS: ${left.join("; ")}`);
		else console.log("teardown: clean");
		if (failures.length) {
			console.log(`UNEXPECTED FAILURES (${failures.length}):\n  ${failures.join("\n  ")}`);
			process.exitCode = 1;
		}
	}
}

if (import.meta.main) {
	main().catch(e => {
		console.error(e);
		process.exitCode = 1;
	});
}
