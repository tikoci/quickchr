#!/usr/bin/env bun
/**
 * filter-dump lab (#338): does QEMU's `-object filter-dump` give a usable pcap of what crosses
 * a quickchr NIC, on every transport quickchr creates, at run time, and at what cost?
 *
 *   bun run test/lab/filter-dump/probe.ts [--phase transports|lacp|cost|all]
 *       [--transports dgram,listen-connect,mcast,user] [--version 7.25.2] [--work <dir>]
 *       [--cost-mb 64] [--cost-reps 3] [--lacp-mode dgram|listen-connect]
 *
 * Machines are `lab-fd-<unique>-*` and every one is stopped and removed in `finally`, with its
 * links. Captures go to --work (default ~/.cache/quickchr-lab/filter-dump/<stamp>), not /tmp.
 * See REPORT.md for what each phase established.
 */
import { mkdirSync } from "node:fs";
import { homedir, platform, arch } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { type ChrInstance, createNamedSocket, QuickCHR, removeNamedSocket, type SocketMode } from "../../../src/index.ts";
import { between, type PcapFrame, readPcap, tally } from "./pcap.ts";

const { values: opt } = parseArgs({
	options: {
		phase: { type: "string", default: "all" },
		transports: { type: "string" },
		version: { type: "string" },
		work: { type: "string" },
		"cost-mb": { type: "string", default: "64" },
		"cost-reps": { type: "string", default: "3" },
		"lacp-mode": { type: "string" },
	},
});

const uid = `${process.pid.toString(36)}${crypto.randomUUID().slice(0, 4)}`;
const work = opt.work ?? join(homedir(), ".cache", "quickchr-lab", "filter-dump", new Date().toISOString().replace(/[:.]/g, "-"));
mkdirSync(work, { recursive: true });
const defaultModes: string[] = platform() === "win32" ? ["listen-connect", "mcast", "user"] : ["dgram", "listen-connect", "mcast", "user"];
const transports = opt.transports ? opt.transports.split(",") : defaultModes;
const phases = opt.phase === "all" ? ["transports", "lacp", "cost"] : (opt.phase ?? "all").split(",");
const FD10G = { speed: 10000, duplex: "full" } as const;

const machines: ChrInstance[] = [];
const links: string[] = [];
const results: Record<string, unknown> = {
	host: { platform: platform(), arch: arch(), accel: process.env.QUICKCHR_ACCEL ?? "auto", bun: Bun.version },
	work,
};

const REJECTED = /^(failure:|syntax error|bad command name|expected |input does not match|no such item|invalid value|value of \S+ out of range)/m;

async function run(chr: ChrInstance, cmd: string, timeoutMs = 30_000): Promise<string> {
	const { output } = await chr.exec(cmd, { timeout: timeoutMs });
	if (REJECTED.test(output)) throw new Error(`${chr.name}: ${cmd}\n${output}`);
	return output;
}

async function hmp(chr: ChrInstance, cmd: string): Promise<string> {
	const out = (await chr.monitor(cmd)).trim();
	console.log(`    [hmp ${chr.name.slice(-6)}] ${cmd}${out ? ` → ${out.split("\n")[0]}` : " → (ok)"}`);
	return out;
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

type Nets = NonNullable<NonNullable<Parameters<typeof QuickCHR.start>[0]>["networks"]>;
const spawnedAt = new Map<string, number>();

async function boot(role: string, networks: Nets, dumps: Array<[netdev: string, file: string]>): Promise<ChrInstance> {
	const qemuArgs = dumps.flatMap(([netdev, file], i) => ["-object", `filter-dump,id=boot${i},netdev=${netdev},file=${file}`]);
	const started = Date.now();
	const chr = await QuickCHR.start({
		name: `lab-fd-${uid}-${role}`,
		...(opt.version ? { version: opt.version } : { channel: "stable" as const }),
		mem: 256,
		networks,
		qemuArgs,
		onProgress: () => {},
	});
	machines.push(chr);
	spawnedAt.set(chr.name, started);
	console.log(`  booted ${chr.name} (${((Date.now() - started) / 1000).toFixed(0)} s)`);
	return chr;
}

/** What QEMU adds by passing a UTC date to `mktime()`: the host is west of UTC by this many ms (PST: +8 h). */
const tzOffsetMs = new Date().getTimezoneOffset() * 60_000;

/** Shift frame times by `offsetMs` (pcap time − host time), so they can be windowed on the host clock. */
function onHostClock(frames: PcapFrame[], offsetMs: number): PcapFrame[] {
	return frames.map(f => ({ ...f, tsMs: f.tsMs - offsetMs }));
}

async function teardown(): Promise<string[]> {
	const problems: string[] = [];
	for (const chr of machines.splice(0).reverse()) {
		try {
			await chr.remove();
		} catch (e) {
			problems.push(`${chr.name}: ${(e as Error).message}`);
		}
	}
	for (const link of links.splice(0)) {
		try {
			removeNamedSocket(link);
		} catch (e) {
			problems.push(`${link}: ${(e as Error).message}`);
		}
	}
	return problems;
}

// ── Phase 1: every transport, boot-time and run-time capture ────────────────────────────

async function transportCase(mode: string): Promise<Record<string, unknown>> {
	const file = (n: string) => join(work, `${mode}-${n}.pcap`);
	if (mode === "user") {
		const chr = await boot("user", ["user"], [["net0", file("boot")]]);
		const own = macOf(chr, 0);
		const t0 = Date.now();
		for (let i = 0; i < 5; i++) await run(chr, ":put ok");
		await hmp(chr, `object_add filter-dump,id=rt,netdev=net0,file=${file("rt")}`);
		const r0 = Date.now();
		for (let i = 0; i < 5; i++) await run(chr, ":put ok");
		const r1 = Date.now();
		await hmp(chr, "object_del rt");
		for (let i = 0; i < 5; i++) await run(chr, ":put ok");
		const t1 = Date.now();
		const infoNetwork = await hmp(chr, "info network");
		const bootCap = await readPcap(file("boot"));
		const rtCap = await readPcap(file("rt"));
		const row = {
			linktype: bootCap.linktype,
			snaplen: bootCap.snaplen,
			bootFrames: bootCap.frames.length,
			bootInWindow: tally(between(bootCap.frames, t0 - 50, t1 + 50), own),
			rtFrames: rtCap.frames.length,
			rtOutsideItsWindow: rtCap.frames.filter(f => f.tsMs < r0 - 200 || f.tsMs > r1 + 1000).length,
			rtTally: tally(rtCap.frames, own),
			infoNetworkListsFilter: /boot0|filter-dump/.test(infoNetwork),
			infoNetwork,
		};
		await teardown();
		return row;
	}

	const link = `lab-fd-${uid}-${mode}`;
	createNamedSocket(link, { mode: mode as SocketMode });
	links.push(link);
	const nets = ["user" as const, { type: "socket" as const, name: link }];
	// listen-connect: the first machine listens, so it starts first.
	const a = await boot(`${mode}-a`, nets, [["net1", file("a-boot")]]);
	const b = await boot(`${mode}-b`, nets, [["net1", file("b-boot")]]);
	await run(a, "/ip/address/add address=10.99.0.1/24 interface=ether2");
	await run(b, "/ip/address/add address=10.99.0.2/24 interface=ether2");
	await until("first ping", async () => pingStats(await run(a, "/ping 10.99.0.2 count=1")).received === 1, 60_000);

	const t0 = Date.now();
	const main = pingStats(await run(a, "/ping 10.99.0.2 count=20 interval=100ms"));
	const t1 = Date.now();
	await hmp(a, `object_add filter-dump,id=rt,netdev=net1,file=${file("a-rt")}`);
	const r0 = Date.now();
	const during = pingStats(await run(a, "/ping 10.99.0.2 count=10 interval=100ms"));
	const r1 = Date.now();
	await hmp(a, "object_del rt");
	const after = pingStats(await run(a, "/ping 10.99.0.2 count=10 interval=100ms"));
	// QEMU names `queue=` from the netdev's side. Which one holds the guest's own frames?
	await hmp(a, `object_add filter-dump,id=rx,netdev=net1,queue=rx,file=${file("a-queue-rx")}`);
	await hmp(a, `object_add filter-dump,id=tx,netdev=net1,queue=tx,file=${file("a-queue-tx")}`);
	await run(a, "/ping 10.99.0.2 count=5 interval=100ms");
	await hmp(a, "object_del rx");
	await hmp(a, "object_del tx");
	const infoNetwork = await hmp(a, "info network");

	const ownA = macOf(a, 1);
	const ownB = macOf(b, 1);
	const aCap = await readPcap(file("a-boot"));
	const bCap = await readPcap(file("b-boot"));
	const rtCap = await readPcap(file("a-rt"));
	// Calibrate each file on a host-timed event: the first request of the 20-ping block is
	// the 40th-from-last request a sent (20 + 10 + 10 follow the readiness pings), and b's
	// reply to it is b's 40th-from-last reply.
	const aRequests = aCap.frames.filter(f => f.kind === "icmp-request" && f.src === ownA);
	const bReplies = bCap.frames.filter(f => f.kind === "icmp-reply" && f.src === ownB);
	const rtRequestFrames = rtCap.frames.filter(f => f.kind === "icmp-request");
	const offA = (aRequests.at(-40)?.tsMs ?? Number.NaN) - t0;
	const offB = (bReplies.at(-40)?.tsMs ?? Number.NaN) - t0;
	const offRt = (rtRequestFrames[0]?.tsMs ?? Number.NaN) - r0;
	const ageAtAdd = r0 - (spawnedAt.get(a.name) ?? r0);
	const row = {
		pings: { main, during, after },
		linktype: aCap.linktype,
		snaplen: aCap.snaplen,
		aBoot: tally(between(onHostClock(aCap.frames, offA), t0 - 50, t1 + 50), ownA),
		bBoot: tally(between(onHostClock(bCap.frames, offB), t0 - 50, t1 + 50), ownB),
		// pcap time − host time, ms. A boot-time filter: ≈ the host's UTC offset. A run-time
		// filter: that plus the VM's age when it was added (QEMU_CLOCK_VIRTUAL + start_ts).
		clock: {
			tzOffsetMs,
			aBootOffsetMinusTzMs: Math.round(offA - tzOffsetMs),
			bBootOffsetMinusTzMs: Math.round(offB - tzOffsetMs),
			rtOffsetMinusTzMs: Math.round(offRt - tzOffsetMs),
			aAgeAtObjectAddMs: ageAtAdd,
			// Spacing of the 20 requests sent 100 ms apart, as the file records it.
			aRequestSpacingMs: aRequests.slice(-40, -20).map((f, i, all) => (i === 0 ? 0 : Math.round(f.tsMs - (all[i - 1]?.tsMs ?? f.tsMs)))).slice(1),
		},
		rt: tally(rtCap.frames, ownA),
		rtRequests: rtRequestFrames.length,
		// queue=rx: frames the netdev receives from the guest NIC (guest tx); queue=tx: the reverse.
		queueRx: tally((await readPcap(file("a-queue-rx"))).frames, ownA),
		queueTx: tally((await readPcap(file("a-queue-tx"))).frames, ownA),
		rtWindowMs: r1 - r0,
		totalFrames: { a: aCap.frames.length, b: bCap.frames.length, rt: rtCap.frames.length },
		kindsSeenA: tally(aCap.frames, ownA),
		infoNetworkListsFilter: /boot0|filter-dump/.test(infoNetwork),
		infoNetwork,
	};
	await teardown();
	return row;
}

// ── Phase 2: LACP and link-local frames, one-ended set_link, power cut ─────────────────

async function lacpCase(): Promise<Record<string, unknown>> {
	const mode = (opt["lacp-mode"] ?? (platform() === "win32" ? "listen-connect" : "dgram")) as SocketMode;
	const l2 = `lab-fd-${uid}-l2`;
	const l3 = `lab-fd-${uid}-l3`;
	for (const l of [l2, l3]) {
		createNamedSocket(l, { mode });
		links.push(l);
	}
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
	// Calibrate each machine's files on one host-timed ping: a's request and b's reply are
	// the last of their kind in that machine's two files.
	const c0 = Date.now();
	await run(a, "/ping 10.98.0.2 count=1");
	const lastOf = async (paths: string[], kind: string, own: string[]) => {
		const all = (await Promise.all(paths.map(readPcap))).flatMap(c => c.frames);
		return Math.max(...all.filter(x => x.kind === kind && own.includes(x.src)).map(x => x.tsMs));
	};
	const offA = (await lastOf([files.aE2, files.aE3], "icmp-request", [owns.aE2, owns.aE3])) - c0;
	const offB = (await lastOf([files.bE2, files.bE3], "icmp-reply", [owns.bE2, owns.bE3])) - c0;
	const offsetOf = (k: string) => (k.startsWith("a") ? offA : offB);
	const window = async (from: number, to: number) => {
		const out: Record<string, unknown> = {};
		for (const [k, path] of Object.entries(files)) {
			const frames = onHostClock((await readPcap(path)).frames, offsetOf(k));
			out[k] = tally(between(frames, from, to), owns[k as keyof typeof owns]);
		}
		return out;
	};

	// Steady state: 12 s of an idle bond.
	const s0 = Date.now();
	await Bun.sleep(12_000);
	const s1 = Date.now();
	const steady = await window(s0, s1);

	// One-ended set_link: a's ether2 only.
	await a.link("ether2", "down");
	const d0 = Date.now();
	await Bun.sleep(8_000);
	const d1 = Date.now();
	await a.link("ether2", "up");
	await Bun.sleep(8_000);
	const u1 = Date.now();
	const linkDown = await window(d0 + 100, d1);
	const linkUp = await window(d1 + 100, u1);

	// Power cut on a: its captures must still parse, and b keeps sending into the dead cable.
	const p0 = Date.now();
	await a.stop();
	const p1 = Date.now();
	await Bun.sleep(6_000);
	const p2 = Date.now();
	const aE2 = await readPcap(files.aE2);
	const powerCut = {
		stopMs: p1 - p0,
		aTrailingBytes: { e2: aE2.trailingBytes, e3: (await readPcap(files.aE3)).trailingBytes },
		aLastFrameAfterStopMs: Math.round((aE2.frames.at(-1)?.tsMs ?? 0) - offA - p0),
		bWhileADown: await window(p1, p2),
	};
	await teardown();
	return { mode, steady, steadySeconds: (s1 - s0) / 1000, linkDown, linkUp, powerCut };
}

// ── Phase 2b: a boot-time filter created off and switched with qom-set ───────────────

async function toggleCase(): Promise<Record<string, unknown>> {
	const mode = (platform() === "win32" ? "listen-connect" : "dgram") as SocketMode;
	const link = `lab-fd-${uid}-toggle`;
	createNamedSocket(link, { mode });
	links.push(link);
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
	const age = t0 - (spawnedAt.get(a.name) ?? t0);
	const row = {
		mode,
		requestsWhileOffBefore: offBefore,
		requestsWhileOn: on.length,
		requestsAfterOffAgain: offAfter - on.length,
		// A boot-time filter: ≈ 0 once the host's UTC offset is taken out (none with TZ=UTC).
		offsetMinusTzMs: Math.round((on[0]?.tsMs ?? Number.NaN) - t0 - tzOffsetMs),
		vmAgeAtFirstOnMs: age,
		tzEnv: process.env.TZ ?? null,
	};
	await teardown();
	return row;
}

// ── Phase 3: cost — guest download through user-mode NAT with and without a dump ──────

async function costCase(): Promise<Record<string, unknown>> {
	const mb = Number(opt["cost-mb"]);
	const reps = Number(opt["cost-reps"]);
	const chunk = new Uint8Array(256 * 1024);
	crypto.getRandomValues(chunk.subarray(0, 65536));
	const chunks = (mb * 1024 * 1024) / chunk.length;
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
				{ headers: { "content-length": String(mb * 1024 * 1024) } },
			);
		},
	});
	try {
		const chr = await boot("cost", ["user"], []);
		const url = `http://${chr.hostGatewayIp}:${server.port}/blob`;
		await run(chr, `/tool/fetch url=${url} output=none`, 600_000); // warm-up
		const nul = platform() === "win32" ? "NUL" : "/dev/null";
		const arms: Record<string, [file: string | null, extra: string]> = {
			none: [null, ""],
			full: ["file", ""],
			snap128: ["file", ",maxlen=128"],
			discard: [nul, ""],
		};
		const samples: Record<string, Array<{ hostSeconds: number; mbps: number; execSeconds: number; pcapBytes: number }>> = {};
		for (let r = 0; r < reps; r++) {
			for (const [arm, [target, extra]] of Object.entries(arms)) {
				const file = target === "file" ? join(work, `cost-${arm}-${r}.pcap`) : target;
				if (file) await hmp(chr, `object_add filter-dump,id=c,netdev=net0,file=${file}${extra}`);
				const t = performance.now();
				await run(chr, `/tool/fetch url=${url} output=none`, 600_000);
				const execSeconds = (performance.now() - t) / 1000;
				if (file) await hmp(chr, "object_del c");
				const hostSeconds = (span.last - span.first) / 1000;
				const pcapBytes = target === "file" && file ? Bun.file(file).size : 0;
				const mbps = +((mb * 8) / hostSeconds).toFixed(1);
				samples[arm] ??= [];
				samples[arm].push({ hostSeconds: +hostSeconds.toFixed(3), mbps, execSeconds: +execSeconds.toFixed(2), pcapBytes });
				console.log(`    ${arm.padEnd(8)} rep ${r}: ${hostSeconds.toFixed(3)} s (exec ${execSeconds.toFixed(2)} s), ${mbps} Mbit/s, pcap ${pcapBytes} B`);
			}
		}
		await teardown();
		return { mb, reps, samples };
	} finally {
		server.stop(true);
	}
}

async function main(): Promise<void> {
	const qemuVersion = (await new Response(Bun.spawn([process.platform === "win32" ? "qemu-system-x86_64.exe" : arch() === "arm64" ? "qemu-system-aarch64" : "qemu-system-x86_64", "--version"]).stdout).text()).split("\n")[0];
	(results.host as Record<string, unknown>).qemu = qemuVersion;
	console.log(`filter-dump lab: ${platform()}/${arch()}, ${qemuVersion}, work=${work}`);
	try {
		if (phases.includes("transports")) {
			const rows: Record<string, unknown> = {};
			for (const mode of transports) {
				console.log(`\n── transport ${mode}`);
				try {
					rows[mode] = await transportCase(mode);
				} catch (e) {
					rows[mode] = { error: (e as Error).message };
					const left = await teardown();
					if (left.length) rows[`${mode}-teardown`] = left;
				}
				console.log(JSON.stringify(rows[mode], null, 1).replace(/"infoNetwork": "[^"]*"/, '"infoNetwork": "…"'));
			}
			results.transports = rows;
		}
		if (phases.includes("lacp")) {
			console.log("\n── LACP / set_link / power cut");
			results.lacp = await lacpCase();
			console.log(JSON.stringify(results.lacp, null, 1));
		}
		if (phases.includes("toggle")) {
			console.log("\n── status=off filter switched with qom-set");
			results.toggle = await toggleCase();
			console.log(JSON.stringify(results.toggle));
		}
		if (phases.includes("cost")) {
			console.log("\n── cost");
			results.cost = await costCase();
		}
	} finally {
		const left = await teardown();
		results.teardownProblems = left;
		await Bun.write(join(work, "results.json"), JSON.stringify(results, null, 2));
		console.log(`\nresults: ${join(work, "results.json")}${left.length ? `\nTEARDOWN PROBLEMS: ${left.join("; ")}` : "\nteardown: clean"}`);
	}
}

if (import.meta.main) {
	main().catch(e => {
		console.error(e);
		process.exitCode = 1;
	});
}
