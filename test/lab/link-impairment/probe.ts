#!/usr/bin/env bun
/**
 * link-impairment lab (#339): can QEMU's own network filters delay, jitter, drop or
 * rate-limit frames on a quickchr NIC, without root, on every host platform?
 *
 *   bun run test/lab/link-impairment/probe.ts [--phase buffer,txtimer,relay,blackhole,failure,lacp|all]
 *       [--version 7.25.2] [--work <dir>] [--samples 60] [--loss-samples 400] [--mode dgram|listen-connect]
 *       [--chardev unix|tcp]
 *
 * Mechanisms measured (REPORT.md has the source reading behind each):
 * - buffer:  `filter-buffer interval=` per `queue=`, changed at run time with qom-set.
 * - txtimer: virtio-net `tx=timer` with `x-txtimer`/`x-txburst` (boot-time `-global`).
 * - relay:   `filter-redirector` with `outdev`/`indev` socket chardevs looped through an
 *            external process (`relay.ts`) that drops, delays and rate-limits per frame.
 * - blackhole: `filter-redirector` with only `outdev` on a `null` chardev: one direction
 *            dropped in QEMU, carrier up, no external process, switched with `status`.
 * - failure: what the redirector loop does when that process stops reading or exits.
 * - lacp:    an 802.3ad bond with one member impaired one-way (loss and buffering).
 *
 * Machines are `lab-li-<unique>-*`, links likewise; relays are child processes. Each is owned
 * before it starts and removed at the end of its phase, on failure, and on SIGINT/SIGTERM;
 * anything left over is named and the probe exits 1. A check that fails is an unexpected
 * failure (exit 1, after results.json is written). Results go to --work (default
 * ~/.cache/quickchr-lab/link-impairment/<stamp>), not /tmp.
 */
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { arch, homedir, platform, tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { Subprocess } from "bun";
import {
	type ChrInstance,
	createNamedSocket,
	detectAccel,
	hostChrArch,
	QuickCHR,
	removeNamedSocket,
	type SocketMode,
} from "../../../src/index.ts";
import { getMachineDir } from "../../../src/lib/state.ts";
import { readPcap } from "../filter-dump/pcap.ts";

const { values: opt } = parseArgs({
	options: {
		phase: { type: "string", default: "all" },
		version: { type: "string" },
		work: { type: "string" },
		samples: { type: "string", default: "60" },
		"loss-samples": { type: "string", default: "400" },
		mode: { type: "string" },
		chardev: { type: "string" },
	},
});

const uid = `${process.pid.toString(36)}${crypto.randomUUID().slice(0, 4)}`;
const work = opt.work ?? join(homedir(), ".cache", "quickchr-lab", "link-impairment", new Date().toISOString().replace(/[:.]/g, "-"));
mkdirSync(work, { recursive: true });
const ALL_PHASES = ["buffer", "txtimer", "relay", "blackhole", "failure", "lacp"];
const phases = (opt.phase ?? "all") === "all" ? ALL_PHASES : (opt.phase ?? "").split(",");
const unknownPhases = phases.filter(p => !ALL_PHASES.includes(p));
if (phases.length === 0 || unknownPhases.length > 0) {
	console.error(`--phase: unknown ${JSON.stringify(unknownPhases)}; use all or a comma list of ${ALL_PHASES.join(", ")}`);
	process.exit(2);
}
for (const flag of ["samples", "loss-samples"] as const) {
	const v = Number(opt[flag]);
	if (!Number.isInteger(v) || v < 10) {
		console.error(`--${flag} must be an integer ≥ 10, got ${opt[flag]}`);
		process.exit(2);
	}
}
const SAMPLES = Number(opt.samples);
const LOSS_SAMPLES = Number(opt["loss-samples"]);
// `dgram` doesn't exist on Windows.
const MODE = (opt.mode ?? (platform() === "win32" ? "listen-connect" : "dgram")) as SocketMode;
if (!["dgram", "listen-connect"].includes(MODE)) {
	console.error(`--mode must be dgram or listen-connect, got ${MODE}`);
	process.exit(2);
}
// How QEMU reaches the relay. Bun's unix listener on Windows is untested here, so TCP there.
const CHARDEV = opt.chardev ?? (platform() === "win32" ? "tcp" : "unix");
if (!["unix", "tcp"].includes(CHARDEV)) {
	console.error(`--chardev must be unix or tcp, got ${CHARDEV}`);
	process.exit(2);
}
const FD10G = { speed: 10000, duplex: "full" } as const;
const RELAY = join(import.meta.dir, "relay.ts");

const failures: string[] = [];
const results: Record<string, unknown> = {
	host: { platform: platform(), arch: arch(), accelEnv: process.env.QUICKCHR_ACCEL ?? "auto", bun: Bun.version },
	work,
	mode: MODE,
	chardev: CHARDEV,
};

// ── Ownership and teardown ──────────────────────────────────────────────────────────────

const ownedMachines = new Set<string>();
const ownedLinks = new Set<string>();
const ownedRelays = new Set<Relay>();
let socketDir: string | undefined;
let currentPhase = "setup";
// Keep timed-out starts available until this probe has copied their QEMU log.
process.env.QUICKCHR_PRESERVE_ON_FAILURE = "1";

function preserveLogs(phase: string): void {
	for (const name of ownedMachines) {
		try {
			copyFileSync(join(getMachineDir(name), "qemu.log"), join(work, `${phase}-${name}-qemu.log`));
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.error(`Could not preserve ${name} QEMU log: ${e}`);
		}
	}
}

async function teardown(): Promise<string[]> {
	const problems: string[] = [];
	preserveLogs(currentPhase);
	for (const r of [...ownedRelays]) {
		await r.kill();
	}
	for (const name of [...ownedMachines].reverse()) {
		try {
			const chr = QuickCHR.get(name);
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
	if (socketDir) {
		rmSync(socketDir, { recursive: true, force: true });
		socketDir = undefined;
	}
	return problems;
}

async function phaseTeardown(phase: string): Promise<void> {
	for (const p of await teardown()) failures.push(`${phase} teardown: ${p}`);
}

let inflight: Promise<unknown> | null = null;
let stopping = false;
function leftOverHint(): void {
	console.error(`Left over: machines ${[...ownedMachines].join(", ") || "none"}; links ${[...ownedLinks].join(", ") || "none"}.`);
	console.error("Clear with 'quickchr remove <machine>', then 'quickchr networks sockets remove <link>'.");
}
for (const sig of ["SIGINT", "SIGTERM"] as const) {
	process.on(sig, () => {
		if (stopping) {
			console.error(`\n${sig} again: exiting without waiting.`);
			for (const r of ownedRelays) r.kill();
			leftOverHint();
			process.exit(130);
		}
		stopping = true;
		console.error(`\n${sig}: waiting for a start in progress, then removing the lab's machines, links and relays (signal again to exit now)…`);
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

function createLink(name: string): void {
	if (stopping) throw new Error("stopping");
	ownedLinks.add(name);
	createNamedSocket(name, { mode: MODE });
}

/** Quote one complete HMP string argument. */
function hmpArg(value: string): string {
	return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

/** A comma inside a QEMU option value is written twice. */
function qemuPath(path: string): string {
	return path.replaceAll(",", ",,");
}

type Nets = NonNullable<NonNullable<Parameters<typeof QuickCHR.start>[0]>["networks"]>;

async function boot(role: string, networks: Nets, qemuArgs: string[] = []): Promise<ChrInstance> {
	const name = `lab-li-${uid}-${role}`;
	ownedMachines.add(name);
	const started = Date.now();
	if (stopping) throw new Error("stopping");
	// Create first so an early QEMU spawn failure leaves its log for our teardown.
	// start() on a new name may remove the directory before returning an error.
	const starting = (async () => {
		await QuickCHR.add({
			name,
			...(opt.version ? { version: opt.version } : { channel: "stable" as const }),
			mem: 256,
			networks,
			qemuArgs,
			onProgress: () => {},
		});
		if (stopping) throw new Error("stopping");
		return QuickCHR.start({ name, onProgress: () => {} });
	})();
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

/** An HMP command. A mutation answers with nothing on success, so output is its error and
 *  throws (unless `query`). */
async function hmp(chr: ChrInstance, cmd: string, query = false): Promise<string> {
	const out = (await chr.monitor(cmd)).trim();
	console.log(`    [hmp ${chr.name.slice(-6)}] ${cmd}${out ? ` → ${out.split("\n")[0]}` : " → (ok)"}`);
	if (!query && out) throw new Error(`${chr.name}: HMP ${cmd}: ${out}`);
	return out;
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

function check(cond: unknown, what: string): void {
	if (!cond) {
		console.log(`    CHECK FAILED: ${what}`);
		failures.push(what);
	}
}

/** RouterOS prints a ping time as e.g. `639us`, `9ms714us`, `1s2ms`. */
function parseTime(t: string): number | null {
	const m = /^(?:(\d+)s)?(?:(\d+)ms)?(?:(\d+)us)?$/.exec(t);
	if (!m || t === "") return null;
	return Number(m[1] ?? 0) * 1000 + Number(m[2] ?? 0) + Number(m[3] ?? 0) / 1000;
}

type RttStats = { sent: number; received: number; lossPct: number; pattern: string; n: number; min: number; p10: number; p50: number; p90: number; max: number; mean: number; sd: number };

function rttStats(out: string): RttStats & { samples: number[] } {
	const samples: number[] = [];
	// One character per sequence, in order: `.` a reply, `x` a timeout or error.
	let pattern = "";
	for (const line of out.split("\n")) {
		const m = /^\s*\d+\s+\S+\s+\d+\s+\d+\s+(\S+)/.exec(line);
		const v = m?.[1] ? parseTime(m[1]) : null;
		if (v !== null) {
			samples.push(v);
			pattern += ".";
		} else if (/^\s*\d+\s+\S+\s+/.test(line) && !/sent=/.test(line)) pattern += "x";
	}
	const tot = [...out.matchAll(/sent=(\d+) received=(\d+)/g)].at(-1);
	const sent = Number(tot?.[1] ?? 0);
	const received = Number(tot?.[2] ?? 0);
	const s = [...samples].sort((a, b) => a - b);
	const q = (p: number) => +(s[Math.min(s.length - 1, Math.floor(p * s.length))] ?? Number.NaN).toFixed(2);
	const mean = s.reduce((a, b) => a + b, 0) / (s.length || 1);
	const sd = Math.sqrt(s.reduce((a, b) => a + (b - mean) ** 2, 0) / (s.length || 1));
	return {
		sent,
		received,
		lossPct: sent ? +((100 * (sent - received)) / sent).toFixed(2) : Number.NaN,
		pattern,
		n: s.length,
		min: q(0),
		p10: q(0.1),
		p50: q(0.5),
		p90: q(0.9),
		max: q(1),
		mean: +mean.toFixed(2),
		sd: +sd.toFixed(2),
		samples: samples.map(v => +v.toFixed(3)),
	};
}

/**
 * RouterOS `/ping` reports a reply as `timeout` once its next request has gone out (7.25.2:
 * behind a 100 ms filter-buffer, 6/6 at a 250 ms interval, 3/6 at 150 ms; REPORT.md), so the
 * interval must exceed the largest RTT expected. Intervals are odd so they don't phase-lock with a
 * filter-buffer period.
 */
async function ping(chr: ChrInstance, to: string, count: number, intervalMs: number, size = 56): Promise<RttStats & { samples: number[]; intervalMs: number }> {
	const out = await run(chr, `/ping ${to} count=${count} interval=${intervalMs}ms size=${size}`, count * intervalMs + 60_000);
	const st = rttStats(out);
	console.log(`    ping ${count}×${intervalMs}ms: rx ${st.received}/${st.sent}, rtt min/p50/p90/max ${st.min}/${st.p50}/${st.p90}/${st.max} ms`);
	return { ...st, intervalMs };
}

/** Strip the per-sample array for the console. */
function brief<T extends { samples?: unknown }>(x: T): Omit<T, "samples"> {
	const { samples: _s, ...rest } = x;
	return rest;
}

/** CPU seconds a process has used, from /proc (Linux only; null elsewhere). */
async function cpuSeconds(pid: number | undefined): Promise<number | null> {
	if (!pid || platform() !== "linux") return null;
	try {
		const f = (await Bun.file(`/proc/${pid}/stat`).text()).split(") ")[1]?.split(" ") ?? [];
		return (Number(f[11]) + Number(f[12])) / 100; // utime + stime, in clock ticks (USER_HZ = 100)
	} catch {
		return null;
	}
}

// ── The relay child process ─────────────────────────────────────────────────────────────

class Relay {
	proc: Subprocess<"pipe", "pipe", "inherit">;
	lines: string[] = [];
	waiters: Array<(l: string) => void> = [];
	/** Replies still owed to callers that timed out. The relay answers in order, so the
	 *  next lines that arrive are theirs and are dropped, not handed to a later caller. */
	late = 0;
	readonly name: string;
	/** A unix socket path, or `tcp:<port>` (`tcp:0` until {@link ready} names the port). */
	outSpec: string;
	inSpec: string;
	constructor(name: string, outSpec: string, inSpec: string) {
		this.name = name;
		this.outSpec = outSpec;
		this.inSpec = inSpec;
		const proc = Bun.spawn(["bun", RELAY, "--out", outSpec, "--in", inSpec], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
		this.proc = proc;
		ownedRelays.add(this);
		(async () => {
			const dec = new TextDecoder();
			let buf = "";
			for await (const c of proc.stdout) {
				buf += dec.decode(c, { stream: true });
				let nl = buf.indexOf("\n");
				while (nl >= 0) {
					const l = buf.slice(0, nl);
					buf = buf.slice(nl + 1);
					nl = buf.indexOf("\n");
					if (this.late > 0) {
						this.late--;
						continue;
					}
					const w = this.waiters.shift();
					if (w) w(l);
					else this.lines.push(l);
				}
			}
		})();
	}
	next(timeoutMs = 5000): Promise<Record<string, unknown>> {
		const parse = (line: string): Record<string, unknown> => {
			try {
				return JSON.parse(line);
			} catch {
				throw new Error(`relay ${this.name}: unparseable reply ${JSON.stringify(line)}`);
			}
		};
		const l = this.lines.shift();
		if (l !== undefined) {
			try {
				return Promise.resolve(parse(l));
			} catch (e) {
				return Promise.reject(e);
			}
		}
		return new Promise((res, rej) => {
			const waiter = (line: string) => {
				clearTimeout(t);
				try {
					res(parse(line));
				} catch (e) {
					rej(e);
				}
			};
			// A timed-out waiter leaves the queue, and its reply, if it ever arrives, is
			// dropped (`late`): neither a rejected promise nor the next caller consumes it.
			const t = setTimeout(() => {
				const i = this.waiters.indexOf(waiter);
				if (i >= 0) {
					this.waiters.splice(i, 1);
					this.late++;
				}
				rej(new Error(`relay ${this.name}: no reply in ${timeoutMs} ms`));
			}, timeoutMs);
			this.waiters.push(waiter);
		});
	}
	async send(msg: unknown): Promise<Record<string, unknown>> {
		this.proc.stdin.write(`${JSON.stringify(msg)}\n`);
		this.proc.stdin.flush();
		return this.next();
	}
	/** Wait for the ready line; a TCP spec gets its listening port. */
	async ready(): Promise<void> {
		const r = await this.next(10_000);
		if (!r.ready) throw new Error(`relay ${this.name}: ${JSON.stringify(r)}`);
		if (typeof r.outPort === "number") this.outSpec = `tcp:${r.outPort}`;
		if (typeof r.inPort === "number") this.inSpec = `tcp:${r.inPort}`;
	}
	set(p: Record<string, number | boolean>) {
		return this.send({ set: p });
	}
	async stats(): Promise<Record<string, number>> {
		return (await this.send({ stats: true })).stats as Record<string, number>;
	}
	async kill(): Promise<void> {
		try {
			this.proc.kill("SIGKILL");
		} catch {
			/* gone */
		}
		await this.proc.exited;
		ownedRelays.delete(this);
	}
}

let relaySeq = 0;
/** Start a relay and wire it into `netdev`'s `queue` on `chr` with a redirector. */
async function attachRelay(chr: ChrInstance, netdev: string, queue: "rx" | "tx", opts: { reconnectMs?: number } = {}): Promise<{ relay: Relay; id: string }> {
	const id = `imp${relaySeq++}`;
	if (CHARDEV === "unix") socketDir ??= mkdtempSync(join(tmpdir(), "quickchr-tmp-li-"));
	const sockets = socketDir ?? "";
	const relay = CHARDEV === "tcp" ? new Relay(id, "tcp:0", "tcp:0") : new Relay(id, join(sockets, `${id}-o.sock`), join(sockets, `${id}-i.sock`));
	await relay.ready();
	const rc = opts.reconnectMs ? `,reconnect-ms=${opts.reconnectMs}` : "";
	const addr = (spec: string) => (spec.startsWith("tcp:") ? `host=127.0.0.1,port=${spec.slice(4)}` : `path=${qemuPath(spec)}`);
	await hmp(chr, `chardev-add ${hmpArg(`socket,id=${id}o,${addr(relay.outSpec)},server=off${rc}`)}`);
	await hmp(chr, `chardev-add ${hmpArg(`socket,id=${id}i,${addr(relay.inSpec)},server=off${rc}`)}`);
	await hmp(chr, `object_add filter-redirector,id=${id},netdev=${netdev},queue=${queue},outdev=${id}o,indev=${id}i`);
	return { relay, id };
}

async function detachRelay(chr: ChrInstance, r: { relay: Relay; id: string }): Promise<void> {
	await hmp(chr, `object_del ${r.id}`);
	await hmp(chr, `chardev-remove ${r.id}o`);
	await hmp(chr, `chardev-remove ${r.id}i`);
	await r.relay.kill();
}

async function pair(tag: string, aArgs: string[] = [], bArgs: string[] = []): Promise<{ a: ChrInstance; b: ChrInstance; link: string }> {
	const link = `lab-li-${uid}-${tag}`;
	createLink(link);
	const nets: Nets = ["user", { type: "socket", name: link, ...FD10G }];
	const a = await boot(`${tag}-a`, nets, aArgs);
	const b = await boot(`${tag}-b`, nets, bArgs);
	await run(a, "/ip/address/add address=10.99.0.1/24 interface=ether2");
	await run(b, "/ip/address/add address=10.99.0.2/24 interface=ether2");
	await until("first ping", async () => rttStats(await run(a, "/ping 10.99.0.2 count=1")).received === 1, 60_000);
	return { a, b, link };
}

// ── Phase: filter-buffer ────────────────────────────────────────────────────────────────

async function bufferCase(): Promise<Record<string, unknown>> {
	const { a } = await pair("buf");
	const out: Record<string, unknown> = {};
	const base = await ping(a, "10.99.0.2", SAMPLES, 97);
	out.baseline = base;
	// One filter, created once, then changed at run time: interval with qom-set, queue too.
	await hmp(a, "object_add filter-buffer,id=fb,netdev=net1,interval=5000,queue=rx");
	for (const queue of ["rx", "tx", "all"] as const) {
		await hmp(a, `qom-set /objects/fb queue ${queue}`);
		for (const ms of [5, 20, 100]) {
			await hmp(a, `qom-set /objects/fb interval ${ms * 1000}`);
			const iv = ms === 100 ? 293 : 97; // > the largest RTT (2 × interval for queue=all)
			const st = await ping(a, "10.99.0.2", SAMPLES, iv);
			out[`${queue}-${ms}ms`] = st;
			check(st.lossPct === 0, `buffer ${queue} ${ms} ms: ${st.lossPct}% loss`);
			// One traversal of the held direction waits for the next tick: at most one interval.
			// p90, not max: a single slow sample on a loaded CI host isn't the filter (ubuntu-latest: one 77 ms of 60).
			if (queue !== "all") check(st.p90 <= ms + base.p90 * 2 + 5, `buffer ${queue} ${ms} ms: RTT p90 ${st.p90} over one interval (+ baseline p90 ${base.p90})`);
		}
	}
	// Status off → frames are no longer held (and the held ones are flushed).
	await hmp(a, "qom-set /objects/fb status off");
	out.statusOff = await ping(a, "10.99.0.2", SAMPLES, 97);
	await hmp(a, "qom-set /objects/fb status on");
	out.statusOnAgain = await ping(a, "10.99.0.2", 20, 293);
	await hmp(a, "object_del fb");
	out.deleted = await ping(a, "10.99.0.2", 20, 97);
	await phaseTeardown("buffer");
	return out;
}

// ── Phase: virtio-net tx=timer ──────────────────────────────────────────────────────────

async function txtimerCase(): Promise<Record<string, unknown>> {
	const out: Record<string, unknown> = {};
	// -global reaches every virtio-net-pci device that doesn't set the property itself;
	// quickchr sets neither, so ether1 (user, REST) is timed too.
	const variants: Array<[string, string[]]> = [
		["txtimer-20ms", ["-global", "virtio-net-pci.tx=timer", "-global", "virtio-net-pci.x-txtimer=20000000"]],
		["txtimer-40ms-burst1", ["-global", "virtio-net-pci.tx=timer", "-global", "virtio-net-pci.x-txtimer=40000000", "-global", "virtio-net-pci.x-txburst=1"]],
	];
	// The timed machine is B, which restarts between variants: on listen-connect B is the
	// connector. This also works on QEMU < 8.0, whose legacy socket backend cannot reconnect.
	let first = true;
	let a: ChrInstance | undefined;
	let b: ChrInstance | undefined;
	for (const [label, args] of variants) {
		if (first) {
			({ a: b, b: a } = await pair("txt", [], args));
			first = false;
		} else if (a) {
			await a.stop();
			inflight = QuickCHR.start({ name: a.name, qemuArgs: args, onProgress: () => {} });
			a = (await inflight.finally(() => (inflight = null))) as ChrInstance;
			await until("ping after restart", async () => rttStats(await run(a as ChrInstance, "/ping 10.99.0.1 count=1")).received === 1, 60_000);
		}
		if (!a || !b) throw new Error("txtimer: no pair");
		const row: Record<string, unknown> = {};
		row.qtree = (await hmp(a, "info qtree", true)).split("\n").filter(l => /x-txtimer|x-txburst|\btx = /.test(l)).map(l => l.trim());
		row.sparse = await ping(a, "10.99.0.1", SAMPLES, 197);
		// Is it changeable on a running VM? Try qom-set on the first anonymous virtio-net-pci.
		const dev = /\/(device\[\d+\]) \(virtio-net-pci\)/.exec(await hmp(a, "info qom-tree", true))?.[1];
		row.qomSetTxtimer = dev ? await hmp(a, `qom-set /machine/peripheral-anon/${dev} x-txtimer 1000000`, true) : "no anonymous virtio-net-pci found";
		// A UDP bandwidth test from the timed machine: x-txburst=1 caps A's NIC at one frame per x-txtimer.
		const bt = await run(a, `/tool/bandwidth-test address=10.99.0.1 protocol=udp direction=transmit duration=8s user=admin password=""`, 60_000);
		row.btest = [...bt.matchAll(/tx-total-average: (\S+)/g)].at(-1)?.[1];
		out[label] = row;
	}
	if (a) {
		// The same test without the timer, for scale (CHR's free license caps a port at 1 Mbit/s).
		await a.stop();
		// An empty qemuArgs doesn't replace the stored ones (the first variant's), so name the default.
		inflight = QuickCHR.start({ name: a.name, qemuArgs: ["-global", "virtio-net-pci.tx=bh"], onProgress: () => {} });
		a = (await inflight.finally(() => (inflight = null))) as ChrInstance;
		await until("ping after restart", async () => rttStats(await run(a as ChrInstance, "/ping 10.99.0.1 count=1")).received === 1, 60_000);
		const bt = await run(a, `/tool/bandwidth-test address=10.99.0.1 protocol=udp direction=transmit duration=8s user=admin password=""`, 60_000);
		out.baseline = { sparse: await ping(a, "10.99.0.1", SAMPLES, 197), btest: [...bt.matchAll(/tx-total-average: (\S+)/g)].at(-1)?.[1] };
	}
	await phaseTeardown("txtimer");
	return out;
}

// ── Phase: filter-redirector through an external relay ─────────────────────────────────

async function relayCase(): Promise<Record<string, unknown>> {
	const { a } = await pair("relay");
	const out: Record<string, unknown> = {};
	const qemuPid = a.state.pid;
	const cpu0 = await cpuSeconds(qemuPid);
	const base = await ping(a, "10.99.0.2", SAMPLES, 97);
	out.baseline = base;
	// Loss runs ping fast, but must stay above the largest RTT (see ping()).
	const lossIv = Math.max(23, Math.ceil(base.max * 2) + 7);
	const cpu1 = await cpuSeconds(qemuPid);
	const egress = await attachRelay(a, "net1", "rx");
	out.passthrough = await ping(a, "10.99.0.2", SAMPLES, 97);
	const cpu2 = await cpuSeconds(qemuPid);
	const st0 = await egress.relay.stats();
	out.cpu = { qemuBaselineS: cpu0 !== null && cpu1 !== null ? +(cpu1 - cpu0).toFixed(2) : null, qemuWithRelayS: cpu1 !== null && cpu2 !== null ? +(cpu2 - cpu1).toFixed(2) : null, relayAfterPassthrough: st0 };

	const cases: Array<[string, Record<string, number | boolean>, number, number]> = [
		// label, params, count, interval
		["delay50", { delayMs: 50, jitterMs: 0 }, SAMPLES, 97],
		["delay50-jitter10", { delayMs: 50, jitterMs: 10 }, SAMPLES, 97],
		["delay50-jitter10-reorder", { delayMs: 50, jitterMs: 10, reorder: true }, SAMPLES, 97],
		["delay200", { delayMs: 200, jitterMs: 0 }, Math.ceil(SAMPLES / 2), 293],
		["loss10-egress", { delayMs: 0, jitterMs: 0, reorder: false, loss: 0.1 }, LOSS_SAMPLES, lossIv],
		["loss30-egress", { loss: 0.3 }, LOSS_SAMPLES, lossIv],
	];
	for (const [label, p, count, iv] of cases) {
		await egress.relay.set(p);
		const s0 = await egress.relay.stats();
		const st = await ping(a, "10.99.0.2", count, iv);
		const s1 = await egress.relay.stats();
		out[label] = { ...st, relayLost: (s1.lost ?? 0) - (s0.lost ?? 0), relayIn: (s1.framesIn ?? 0) - (s0.framesIn ?? 0) };
	}
	const d50 = out.delay50 as RttStats;
	check(d50.p50 >= 50 && d50.p50 <= 55 + base.p50 * 2, `relay delay50: p50 ${d50.p50} ms (baseline p50 ${base.p50})`);
	const l10 = out["loss10-egress"] as RttStats;
	// A fixed 5–15 % band is inappropriate for the accepted small sample counts.
	const lossBand = 4 * Math.sqrt(0.1 * 0.9 / l10.sent) * 100;
	check(l10.sent > 0 && Math.abs(l10.lossPct - 10) <= lossBand, `relay loss10: ${l10.lossPct}% ping loss (${l10.sent} samples, expected 10 ± ${lossBand.toFixed(1)}%)`);

	// Both directions: a second relay on the frames delivered to A (queue=tx).
	await egress.relay.set({ loss: 0.1 });
	const ingress = await attachRelay(a, "net1", "tx");
	await ingress.relay.set({ loss: 0.1 });
	out["loss10-both"] = await ping(a, "10.99.0.2", LOSS_SAMPLES, lossIv);
	await ingress.relay.set({ loss: 0, delayMs: 25 });
	await egress.relay.set({ loss: 0, delayMs: 25 });
	out["delay25-each-way"] = await ping(a, "10.99.0.2", SAMPLES, 97);
	await detachRelay(a, ingress);

	// Rate: 256 kbit/s on A's egress, under the CHR free license's 1 Mbit/s.
	await egress.relay.set({ loss: 0, delayMs: 0, rateKbit: 256, limit: 100 });
	const bt = await run(a, `/tool/bandwidth-test address=10.99.0.2 protocol=udp direction=transmit duration=10s user=admin password=""`, 60_000);
	const sr = await egress.relay.stats();
	out.rate256 = { btest: [...bt.matchAll(/tx-total-average: (\S+)/g)].at(-1)?.[1], relay: sr };
	// CPU at the same offered load (a 10 s UDP bandwidth test, license-capped), relay
	// attached and passing everything, then detached. QEMU's from /proc (Linux only).
	const btest = async () => {
		const q0 = await cpuSeconds(qemuPid);
		const t0 = performance.now();
		const o = await run(a, `/tool/bandwidth-test address=10.99.0.2 protocol=udp direction=transmit duration=10s user=admin password=""`, 60_000);
		const q1 = await cpuSeconds(qemuPid);
		return { btest: [...o.matchAll(/tx-total-average: (\S+)/g)].at(-1)?.[1], seconds: +((performance.now() - t0) / 1000).toFixed(1), qemuCpuS: q0 !== null && q1 !== null ? +(q1 - q0).toFixed(2) : null };
	};
	await egress.relay.set({ rateKbit: 0, limit: 1000 });
	const rs0 = await egress.relay.stats();
	const withRelay = await btest();
	const rs1 = await egress.relay.stats();
	const relayCpuUs = (rs1.cpuUserUs ?? 0) + (rs1.cpuSystemUs ?? 0) - (rs0.cpuUserUs ?? 0) - (rs0.cpuSystemUs ?? 0);
	const frames = (rs1.framesIn ?? 0) - (rs0.framesIn ?? 0);
	out.rateNone = { ...withRelay, relayFrames: frames, relayCpuS: +(relayCpuUs / 1e6).toFixed(2), relayCpuUsPerFrame: frames ? Math.round(relayCpuUs / frames) : null };

	// Run-time detach: the link is back to its baseline.
	await detachRelay(a, egress);
	out.detached = await ping(a, "10.99.0.2", SAMPLES, 97);
	out.btestDetached = await btest();
	check((out.detached as RttStats).lossPct === 0, "relay: loss after detach");
	await phaseTeardown("relay");
	return out;
}

// ── Phase: a one-direction blackhole inside QEMU ────────────────────────────────────────

async function blackholeCase(): Promise<Record<string, unknown>> {
	const { a, b } = await pair("bh");
	const out: Record<string, unknown> = {};
	const log = join(a.state.machineDir, "qemu.log");
	const logLen = async () => (await Bun.file(log).text().catch(() => "")).split("\n").filter(Boolean).length;
	const running = async (chr: ChrInstance) => /running=yes|running: yes|\btrue\b/.test(await run(chr, ":put [/interface/get ether2 running]"));
	const l0 = await logLen();
	await hmp(a, "chardev-add null,id=sink");
	// Only `outdev`: the frame is written to the sink and consumed; nothing comes back.
	await hmp(a, "object_add filter-redirector,id=bh,netdev=net1,queue=rx,outdev=sink");
	out.egressDropped = { ...brief(await ping(a, "10.99.0.2", 20, 97)), aRunning: await running(a), bRunning: await running(b) };
	await hmp(a, "qom-set /objects/bh status off");
	out.statusOff = brief(await ping(a, "10.99.0.2", 20, 97));
	await hmp(a, "qom-set /objects/bh status on");
	out.statusOnAgain = brief(await ping(a, "10.99.0.2", 20, 97));
	// The other direction: B's requests reach A, A's replies are delivered to... nothing on B's side.
	await hmp(a, "qom-set /objects/bh queue tx");
	out.ingressDropped = brief(await ping(b, "10.99.0.1", 20, 97));
	// Both ends' view of the other's address before the filter goes (CI lost the first few
	// pings after removal on ubuntu and Windows).
	out.arpBeforeRemoval = {
		a: (await run(a, "/ip/arp/print detail where address=10.99.0.2")).trim(),
		b: (await run(b, "/ip/arp/print detail where address=10.99.0.1")).trim(),
	};
	await hmp(a, "object_del bh");
	await hmp(a, "chardev-remove sink");
	out.deleted = brief(await ping(a, "10.99.0.2", 20, 97));
	out.qemuLogNewLines = (await logLen()) - l0;
	const e = out.egressDropped as RttStats & { aRunning: boolean; bRunning: boolean };
	check(e.received === 0 && e.aRunning && e.bRunning, `blackhole: egress ${e.received}/20 replies, running a=${e.aRunning} b=${e.bRunning}`);
	check((out.statusOff as RttStats).received === 20, "blackhole: status off didn't restore the link");
	check((out.statusOnAgain as RttStats).received === 0, "blackhole: status on didn't reapply the drop");
	check((out.ingressDropped as RttStats).received === 0, "blackhole: queue=tx let replies through");
	// Recovered: the last five pings all answered (the first few may go to ARP re-resolution).
	const del = out.deleted as RttStats;
	check(del.pattern.endsWith("....."), `blackhole: object_del didn't restore the link (${del.pattern})`);
	check(out.qemuLogNewLines === 0, `blackhole: QEMU logged ${out.qemuLogNewLines} lines`);
	await phaseTeardown("blackhole");
	return out;
}

// ── Phase: the redirector loop when the relay stalls or exits ──────────────────────────

async function failureCase(): Promise<Record<string, unknown>> {
	const { a } = await pair("fail");
	const out: Record<string, unknown> = {};
	const log = join(a.state.machineDir, "qemu.log");
	const logLines = async () => (await Bun.file(log).text().catch(() => "")).split("\n");

	// 1. Stalled relay: connected, not reading. QEMU's redirector write is synchronous.
	const r1 = await attachRelay(a, "net1", "rx");
	await r1.relay.send({ pause: true });
	// Enough traffic to fill the socket buffer.
	const flood = run(a, "/ping 10.99.0.2 count=600 interval=10ms size=1400", 120_000).catch(e => `error: ${(e as Error).message}`);
	await Bun.sleep(8000);
	const t0 = Date.now();
	let monitorWhileStalled: string;
	try {
		monitorWhileStalled = `answered: ${(await a.monitor("info status")).trim()}`;
	} catch (e) {
		monitorWhileStalled = `error: ${(e as Error).message.split(" — ")[0]}`;
	}
	out.stall = { monitorWhileStalled, monitorMs: Date.now() - t0 };
	await r1.relay.send({ pause: false });
	const floodOut = await flood;
	out.stall = { ...(out.stall as object), floodAfterResume: typeof floodOut === "string" ? brief(rttStats(floodOut)) : floodOut };
	out.monitorAfterResume = (await a.monitor("info status")).trim();
	check(/running/.test(String(out.monitorAfterResume)), "failure: monitor didn't come back after the relay resumed");

	// 2. Relay exits (no reconnect-ms): does the link pass frames or drop them?
	const before = (await logLines()).length;
	await r1.relay.kill();
	await Bun.sleep(500);
	out.exitNoReconnect = await ping(a, "10.99.0.2", 10, 197);
	const after = await logLines();
	out.exitLog = { newLines: after.slice(before - 1).filter(Boolean).length, sample: after.slice(before - 1).filter(Boolean).slice(0, 3) };
	out.chardevAfterExit = (await hmp(a, "info chardev", true)).split("\n").filter(l => l.startsWith(r1.id));
	await hmp(a, `object_del ${r1.id}`);
	await hmp(a, `chardev-remove ${r1.id}o`);
	await hmp(a, `chardev-remove ${r1.id}i`);
	out.afterCleanup = await ping(a, "10.99.0.2", 10, 97);

	// 3. Relay exits and restarts on the same paths, chardevs with reconnect-ms.
	const r2 = await attachRelay(a, "net1", "rx", { reconnectMs: 500 });
	await r2.relay.set({ delayMs: 30 });
	out.reconnectBefore = await ping(a, "10.99.0.2", 10, 197);
	await r2.relay.kill();
	await Bun.sleep(300);
	out.reconnectWhileDown = await ping(a, "10.99.0.2", 10, 197);
	const r3 = new Relay(`${r2.id}-again`, r2.relay.outSpec, r2.relay.inSpec);
	await r3.ready();
	await r3.set({ delayMs: 30 });
	await Bun.sleep(2000);
	out.reconnectAfterRestart = await ping(a, "10.99.0.2", 10, 197);
	out.reconnectRelayStats = await r3.stats();
	await phaseTeardown("failure");
	return out;
}

// ── Phase: LACP with one member impaired one-way ────────────────────────────────────────

async function lacpCase(): Promise<Record<string, unknown>> {
	const l2 = `lab-li-${uid}-l2`;
	const l3 = `lab-li-${uid}-l3`;
	createLink(l2);
	createLink(l3);
	const nets: Nets = ["user", { type: "socket", name: l2, ...FD10G }, { type: "socket", name: l3, ...FD10G }];
	const a = await boot("lacp-a", nets);
	const b = await boot("lacp-b", nets);
	for (const [chr, ip] of [[a, "10.98.0.1"], [b, "10.98.0.2"]] as const) {
		await run(chr, "/interface/bonding/add name=bond0 mode=802.3ad lacp-rate=1sec slaves=ether2,ether3");
		await run(chr, `/ip/address/add address=${ip}/24 interface=bond0`);
	}
	await until("bond ping", async () => rttStats(await run(a, "/ping 10.98.0.2 count=1")).received === 1, 90_000);

	const ports = async (chr: ChrInstance) => {
		const o = await run(chr, "/interface/bonding/monitor bond0 once");
		// A list value continues on indented lines with no key: `active-ports: ether2` / `ether3`.
		const get = (k: string) => {
			const lines = o.split("\n");
			const i = lines.findIndex(l => new RegExp(`^\\s*${k}:`).test(l));
			if (i < 0) return "";
			const vals = [(lines[i] ?? "").split(":").slice(1).join(":").trim()];
			for (const l of lines.slice(i + 1)) {
				if (/^\s*[\w-]+:/.test(l)) break;
				vals.push(l.trim());
			}
			return vals.filter(Boolean).join(",");
		};
		return { active: get("active-ports"), inactive: get("inactive-ports") };
	};
	/** Sample both ends' active ports every 2 s for `seconds`. */
	const watch = async (seconds: number) => {
		const samples: Array<{ t: number; a: string; b: string }> = [];
		const t0 = Date.now();
		while (Date.now() - t0 < seconds * 1000) {
			const [pa, pb] = await Promise.all([ports(a), ports(b)]);
			samples.push({ t: Math.round((Date.now() - t0) / 1000), a: pa.active, b: pb.active });
			await Bun.sleep(2000);
		}
		const both = (s: { a: string; b: string }) => /ether3/.test(s.a) && /ether3/.test(s.b);
		return { ether3ActiveBothFraction: +(samples.filter(both).length / samples.length).toFixed(2), samples };
	};
	const out: Record<string, unknown> = {};
	await until("both members active", async () => {
		const [pa, pb] = await Promise.all([ports(a), ports(b)]);
		return /ether2/.test(pa.active) && /ether3/.test(pa.active) && /ether2/.test(pb.active) && /ether3/.test(pb.active);
	}, 60_000);
	out.steady = await watch(12);

	// What B's ether3 is handed: LACPDUs from A's ether3 and the gaps between them, from a
	// filter-dump on B (queue=tx: frames delivered to the guest).
	const aE3 = (a.state.networks?.[2]?.mac ?? "").toLowerCase();
	let dumpSeq = 0;
	const lacpArrivals = async <T>(fn: () => Promise<T>): Promise<T & { lacpdusAtB: number; maxGapS: number | null; gapsOver3s: number }> => {
		const file = join(work, `lacp-b-e3-${dumpSeq++}.pcap`);
		// object_add uses HMP's raw-rest (S) parser; outer quotes become part of qom-type.
		await hmp(b, `object_add filter-dump,id=ld,netdev=net2,queue=tx,file=${qemuPath(file)}`);
		const r = await fn();
		await hmp(b, "object_del ld");
		const ts = (await readPcap(file)).frames.filter(f => f.kind === "lacp" && f.src === aE3).map(f => f.tsMs);
		const gaps = ts.slice(1).map((t, i) => (t - (ts[i] ?? t)) / 1000);
		return { ...r, lacpdusAtB: ts.length, maxGapS: gaps.length ? +Math.max(...gaps).toFixed(2) : null, gapsOver3s: gaps.filter(g => g > 3).length };
	};

	// A's ether3 egress only (A→B): what B hears from A's member.
	const r = await attachRelay(a, "net2", "rx");
	for (const loss of [0, 0.3, 0.5, 0.7, 1]) {
		await r.relay.set({ loss });
		const s0 = await r.relay.stats();
		const w = await lacpArrivals(() => watch(40));
		const s1 = await r.relay.stats();
		out[`loss${Math.round(loss * 100)}`] = { ...w, framesIn: (s1.framesIn ?? 0) - (s0.framesIn ?? 0), lost: (s1.lost ?? 0) - (s0.lost ?? 0) };
		console.log(`    loss ${loss}: ether3 active on both ends ${(w.ether3ActiveBothFraction * 100).toFixed(0)} % of samples; ${w.lacpdusAtB} LACPDUs at B, max gap ${w.maxGapS} s, ${w.gapsOver3s} gaps > 3 s`);
	}
	await r.relay.set({ loss: 0 });
	out.recovered = await watch(20);
	await detachRelay(a, r);

	// The same one-way cut with no relay: a redirector into a null chardev.
	await hmp(a, "chardev-add null,id=sink");
	await hmp(a, "object_add filter-redirector,id=bh,netdev=net2,queue=rx,outdev=sink");
	const bh = await lacpArrivals(() => watch(40));
	out.blackhole = bh;
	console.log(`    blackhole: ether3 active on both ends ${(bh.ether3ActiveBothFraction * 100).toFixed(0)} % of samples; ${bh.lacpdusAtB} LACPDUs at B`);
	await hmp(a, "qom-set /objects/bh status off");
	out.blackholeOff = await watch(20);
	await hmp(a, "object_del bh");
	await hmp(a, "chardev-remove sink");

	// filter-buffer on the same member: a batch release slower than LACP's 3 s timeout.
	for (const s of [2, 4, 8]) {
		await hmp(a, `object_add filter-buffer,id=lb,netdev=net2,queue=rx,interval=${s * 1_000_000}`);
		const w = await lacpArrivals(() => watch(40));
		out[`buffer${s}s`] = w;
		console.log(`    buffer ${s} s: ether3 active on both ends ${(w.ether3ActiveBothFraction * 100).toFixed(0)} % of samples; ${w.lacpdusAtB} LACPDUs at B, max gap ${w.maxGapS} s`);
		await hmp(a, "object_del lb");
		await watch(10);
	}
	// What RouterOS logged about the members, both ends.
	for (const [who, chr] of [["a", a], ["b", b]] as const) {
		out[`log${who.toUpperCase()}`] = (await run(chr, "/log/print")).split("\n").filter(l => /ether[23]|bond/i.test(l)).map(l => l.trim());
	}
	const l0 = out.loss0 as { ether3ActiveBothFraction: number };
	const l100 = out.loss100 as { ether3ActiveBothFraction: number };
	check(l0.ether3ActiveBothFraction >= 0.9, `lacp: relay at 0 % loss kept ether3 active only ${l0.ether3ActiveBothFraction}`);
	check(bh.ether3ActiveBothFraction <= 0.2, `lacp: native blackhole left ether3 active ${bh.ether3ActiveBothFraction}`);
	check(l100.ether3ActiveBothFraction <= 0.2, `lacp: 100 % one-way loss left ether3 active ${l100.ether3ActiveBothFraction}`);
	await phaseTeardown("lacp");
	return out;
}

async function main(): Promise<void> {
	const qemuBin = process.platform === "win32" ? "qemu-system-x86_64.exe" : arch() === "arm64" ? "qemu-system-aarch64" : "qemu-system-x86_64";
	const qemuVersion = (await new Response(Bun.spawn([qemuBin, "--version"]).stdout).text()).split("\n")[0]?.trim();
	Object.assign(results.host as Record<string, unknown>, { qemu: qemuVersion, quickchrAccel: await detectAccel(hostChrArch()) });
	console.log(`link-impairment lab: ${platform()}/${arch()}, ${qemuVersion}, mode=${MODE}, work=${work}`);
	const phaseRunners: Record<string, () => Promise<Record<string, unknown>>> = {
		buffer: bufferCase,
		txtimer: txtimerCase,
		relay: relayCase,
		blackhole: blackholeCase,
		failure: failureCase,
		lacp: lacpCase,
	};
	try {
		for (const name of ALL_PHASES) {
			if (!phases.includes(name)) continue;
			const fn = phaseRunners[name];
			if (!fn) continue;
			currentPhase = name;
			console.log(`\n── ${name}`);
			try {
				results[name] = await fn();
				await Bun.write(join(work, `${name}.json`), JSON.stringify(results[name], null, 2));
			} catch (e) {
				results[name] = { error: (e as Error).message };
				failures.push(`${name}: ${(e as Error).message.split("\n")[0]}`);
				console.log(`    ERROR: ${(e as Error).message}`);
				await phaseTeardown(name);
			}
		}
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
