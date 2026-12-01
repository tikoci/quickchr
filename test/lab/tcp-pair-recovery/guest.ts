#!/usr/bin/env bun
/**
 * TCP pair recovery, guest proof (#337). Two CHRs whose ether2 is a TCP pair built with
 * qemuArgs (quickchr's own NIC builder is not involved): L listens, C connects. For each
 * backend it proves frames, not just a connection: bidirectional ping, plus the peer's
 * neighbor-discovery frames captured on the survivor's NIC with filter-dump, before and
 * after each end restarts. It also records the survivor's carrier while its peer is gone,
 * and whether a manual `set_link off` on the survivor survives the peer reconnecting.
 *
 *   bun run test/lab/tcp-pair-recovery/guest.ts [--backends stream,legacy] [--version 7.25.2]
 *       [--work <dir>]
 *
 * Machines are `lab-tcp-<unique>-*`, owned by name before they start and removed in
 * finally and on SIGINT/SIGTERM (after any start in flight settles). Exits 1 on any
 * unexpected result; the legacy listener-restart failure is the expected negative control.
 */
import { mkdirSync } from "node:fs";
import { createServer } from "node:net";
import { arch, homedir, platform } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { type ChrInstance, QuickCHR } from "../../../src/index.ts";
import { readPcap, tally } from "../filter-dump/pcap.ts";

const { values: opt } = parseArgs({
	options: { backends: { type: "string", default: "stream,legacy" }, version: { type: "string" }, work: { type: "string" } },
});
const backends = (opt.backends ?? "").split(",");
for (const b of backends) {
	if (b !== "stream" && b !== "legacy") {
		console.error(`--backends: unknown ${b}`);
		process.exit(2);
	}
}
const uid = `${process.pid.toString(36)}${crypto.randomUUID().slice(0, 4)}`;
const work = opt.work ?? join(homedir(), ".cache", "quickchr-lab", "tcp-pair-recovery", new Date().toISOString().replace(/[:.]/g, "-"));
mkdirSync(work, { recursive: true });
const failures: string[] = [];
const check = (cond: unknown, what: string) => {
	if (!cond) failures.push(what);
};

// ── Ownership, teardown, signals (as in ../filter-dump/probe.ts) ─────────────────────────

const owned = new Set<string>();
let inflight: Promise<unknown> | null = null;
let stopping = false;
/** The bare QEMU chooseClientReconnect() runs, if one is running: a Bun.spawn() child
 *  outlives a parent killed by a signal, so the handler stops it. */
let probeProc: ReturnType<typeof Bun.spawn> | null = null;
async function teardown(): Promise<string[]> {
	const problems: string[] = [];
	for (const name of [...owned].reverse()) {
		try {
			const chr = QuickCHR.get(name);
			if (chr) await chr.remove();
			else QuickCHR.removeOrphan(name);
			owned.delete(name);
		} catch (e) {
			problems.push(`${name}: ${(e as Error).message}`);
		}
	}
	return problems;
}
for (const sig of ["SIGINT", "SIGTERM"] as const) {
	process.on(sig, () => {
		if (stopping) process.exit(130);
		stopping = true;
		console.error(`\n${sig}: waiting for a start in progress, then removing the lab's machines…`);
		probeProc?.kill();
		(inflight ? inflight.catch(() => {}) : Promise.resolve())
			.then(() => teardown())
			.then(left => {
				if (left.length) console.error(`TEARDOWN PROBLEMS: ${left.join("; ")}; left: ${[...owned].join(", ")}`);
				process.exit(130);
			});
	});
}

function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const srv = createServer();
		srv.listen(0, "127.0.0.1", () => {
			const a = srv.address();
			const port = typeof a === "object" && a ? a.port : 0;
			srv.close(() => resolve(port));
		});
		srv.on("error", reject);
	});
}

const NETDEV = "lab";
/** The reconnect option this QEMU accepts on a stream client: `reconnect-ms` from 9.2,
 *  `reconnect=<s>` from 8.0 until 10.1 removed it (see REPORT.md). Chosen by starting a bare
 *  QEMU with each, as mechanics.ts does. */
let clientReconnect = "reconnect-ms=200";
async function chooseClientReconnect(): Promise<string> {
	const bin = platform() === "win32" ? "qemu-system-x86_64.exe" : arch() === "arm64" ? "qemu-system-aarch64" : "qemu-system-x86_64";
	const port = await freePort();
	for (const option of ["reconnect-ms=200", "reconnect=1"]) {
		if (stopping) throw new Error("stopping");
		const proc = Bun.spawn([bin, "-machine", "none", "-nodefaults", "-display", "none", "-netdev", `stream,id=n,server=off,addr.type=inet,addr.host=127.0.0.1,addr.port=${port},${option}`], { stdout: "ignore", stderr: "ignore" });
		probeProc = proc;
		try {
			const exited = await Promise.race([proc.exited.then(() => true), Bun.sleep(1500).then(() => false)]);
			if (!exited) return option;
		} finally {
			if (proc.exitCode === null) proc.kill();
			await proc.exited;
			probeProc = null;
		}
	}
	throw new Error(`${bin} accepts neither reconnect-ms nor reconnect on a stream netdev (QEMU 7.2?)`);
}

function netdevArg(backend: string, role: "L" | "C", port: number): string {
	if (backend === "stream") {
		return role === "L"
			? `stream,id=${NETDEV},server=on,addr.type=inet,addr.host=127.0.0.1,addr.port=${port}`
			: `stream,id=${NETDEV},server=off,addr.type=inet,addr.host=127.0.0.1,addr.port=${port},${clientReconnect}`;
	}
	return role === "L" ? `socket,id=${NETDEV},listen=127.0.0.1:${port}` : `socket,id=${NETDEV},connect=127.0.0.1:${port}`;
}
const macOf = (role: "L" | "C") => (role === "L" ? "02:00:00:33:7a:01" : "02:00:00:33:7a:02");

/** Run one lifecycle step as the operation a signal waits for. Refuses to begin once a
 *  signal arrived, so teardown never races a start it didn't see. */
async function lifecycle<T>(op: () => Promise<T>): Promise<T> {
	if (stopping) throw new Error("stopping");
	const running = op();
	inflight = running;
	try {
		return await running;
	} finally {
		if (inflight === running) inflight = null;
	}
}

async function boot(backend: string, role: "L" | "C", port: number): Promise<ChrInstance> {
	const name = `lab-tcp-${uid}-${backend}-${role}`;
	const qemuArgs = ["-netdev", netdevArg(backend, role, port), "-device", `virtio-net-pci,netdev=${NETDEV},mac=${macOf(role)},speed=10000,duplex=full`];
	const t = Date.now();
	const chr = await lifecycle(() => {
		owned.add(name);
		return QuickCHR.start({ name, ...(opt.version ? { version: opt.version } : { channel: "stable" as const }), mem: 256, networks: ["user"], qemuArgs, onProgress: () => {} });
	});
	console.log(`  booted ${name} (${((Date.now() - t) / 1000).toFixed(0)} s)`);
	return chr;
}

/** Stop and start again (stored qemuArgs reused), as one operation a signal waits for, with
 *  no start once a signal arrived during the stop. Returns ms from start() to REST-ready. */
function restart(chr: ChrInstance): Promise<{ chr: ChrInstance; readyMs: number }> {
	return lifecycle(async () => {
		await chr.stop();
		if (stopping) throw new Error("stopping");
		const t = Date.now();
		const next = await QuickCHR.start({ name: chr.name, onProgress: () => {} });
		return { chr: next, readyMs: Date.now() - t };
	});
}

const REJECTED = /^(failure:|syntax error|bad command name|expected |input does not match|no such item|invalid value)/m;
async function run(chr: ChrInstance, cmd: string): Promise<string> {
	const { output } = await chr.exec(cmd, { timeout: 30_000 });
	if (REJECTED.test(output)) throw new Error(`${chr.name}: ${cmd}\n${output}`);
	return output;
}
async function hmp(chr: ChrInstance, cmd: string): Promise<string> {
	const out = (await chr.monitor(cmd)).trim();
	if (out && !cmd.startsWith("info")) throw new Error(`${chr.name}: HMP ${cmd}: ${out}`);
	return out;
}
/** Replies from a RouterOS `/ping` summary, or null when the output has none (a ping that
 *  didn't run is not a ping that got no reply). */
function received(out: string): number | null {
	const m = [...out.matchAll(/received=(\d+)/g)].at(-1);
	return m ? Number(m[1]) : null;
}
/** `received()` for a ping that must have run. */
async function pings(from: ChrInstance, cmd: string): Promise<number> {
	const out = await run(from, cmd);
	const n = received(out);
	if (n === null) throw new Error(`${from.name}: ${cmd}: no ping summary in ${JSON.stringify(out.slice(-200))}`);
	return n;
}
/** ether2's `running` flag, as RouterOS reports it. */
async function running(chr: ChrInstance): Promise<boolean | null> {
	const rows = (await chr.rest("/interface?name=ether2")) as Array<Record<string, string>>;
	const r = rows[0]?.running;
	return r === undefined ? null : r === "true";
}

/** Poll a 1-ping until it answers. `ms` until the first answer, or null after `limitMs`.
 *  `completed` counts pings that ran and printed a summary with no reply; `errors` counts
 *  attempts that failed to run at all. A "never" is evidence only when pings completed. */
type Recovery = { ms: number | null; completed: number; errors: number; lastError?: string };
async function pingRecovers(from: ChrInstance, to: string, limitMs: number): Promise<Recovery> {
	const t = Date.now();
	const r: Recovery = { ms: null, completed: 0, errors: 0 };
	while (Date.now() - t < limitMs) {
		try {
			const n = await pings(from, `/ping ${to} count=1`);
			if (n === 1) return { ...r, ms: Date.now() - t };
			r.completed++;
		} catch (e) {
			r.errors++;
			r.lastError = (e as Error).message.split("\n")[0] ?? "";
		}
		await Bun.sleep(500);
	}
	return r;
}

/** Proof of frames both ways: 5 pings, and 32 s of the survivor's NIC captured (run-time
 *  filter) holding ICMP and the peer's neighbor-discovery frames. RouterOS sends those
 *  about every 30 s, so a shorter window can miss them (a 12 s one did). */
async function proof(survivor: ChrInstance, peerIp: string, peerMac: string, label: string): Promise<Record<string, unknown>> {
	const file = join(work, `${survivor.name.slice(-8)}-${label}.pcap`);
	await hmp(survivor, `object_add filter-dump,id=pf,netdev=${NETDEV},file=${file.replaceAll(",", ",,")}`);
	const replies = await pings(survivor, `/ping ${peerIp} count=5 interval=200ms`);
	await Bun.sleep(32_000);
	await hmp(survivor, "object_del pf");
	const frames = (await readPcap(file)).frames;
	const fromPeer = frames.filter(f => f.src === peerMac);
	const kinds = tally(fromPeer, peerMac);
	const discovery = ["lldp", "cdp", "mndp"].reduce((n, k) => n + (kinds[k]?.tx ?? 0), 0);
	return { pings: replies, framesFromPeer: fromPeer.length, discoveryFromPeer: discovery, icmpRepliesFromPeer: kinds["icmp-reply"]?.tx ?? 0 };
}

async function backendCase(backend: string): Promise<Record<string, unknown>> {
	console.log(`\n== ${backend}`);
	const port = await freePort();
	let L = await boot(backend, "L", port);
	let C = await boot(backend, "C", port);
	await run(L, "/ip/address/add address=10.96.0.1/24 interface=ether2");
	await run(C, "/ip/address/add address=10.96.0.2/24 interface=ether2");
	const rec: Record<string, unknown> = { backend, port };
	rec.firstPing = (await pingRecovers(C, "10.96.0.1", 60_000)).ms;
	rec.baseline = await proof(C, "10.96.0.1", macOf("L"), "baseline");
	console.log("baseline:", JSON.stringify(rec.baseline));

	// Listener restarts; the connector's QEMU keeps running.
	{
		const cPid = C.state.pid;
		await L.stop();
		await Bun.sleep(2000);
		const cRunningWhileDown = await running(C);
		const r = await restart(L);
		L = r.chr;
		const recovery = await pingRecovers(C, "10.96.0.1", 60_000);
		const recoverMs = recovery.ms;
		const p = recoverMs === null ? null : await proof(C, "10.96.0.1", macOf("L"), "after-L-restart");
		const cPidAfter = QuickCHR.get(C.name)?.state.pid;
		rec.listenerRestart = { cRunningWhileDown, cRunningAfter: await running(C), listenerReadyMs: r.readyMs, pingRecoveredMsAfterReady: recoverMs, recovery, connectorPidUnchanged: cPid === cPidAfter, proof: p };
		console.log("listener restart:", JSON.stringify(rec.listenerRestart));
	}
	// Connector restarts; the listener keeps running. (Skipped if the link is already dead.)
	if (backend === "stream" || (rec.listenerRestart as { pingRecoveredMsAfterReady: number | null }).pingRecoveredMsAfterReady !== null) {
		const lPid = L.state.pid;
		await C.stop();
		await Bun.sleep(2000);
		const lRunningWhileDown = await running(L);
		const r = await restart(C);
		C = r.chr;
		const recoverMs = (await pingRecovers(C, "10.96.0.1", 60_000)).ms;
		const p = recoverMs === null ? null : await proof(L, "10.96.0.2", macOf("C"), "after-C-restart");
		rec.connectorRestart = {
			lRunningWhileDown,
			lRunningAfter: await running(L),
			connectorReadyMs: r.readyMs,
			pingRecoveredMsAfterReady: recoverMs,
			listenerPidUnchanged: lPid === QuickCHR.get(L.name)?.state.pid,
			proof: p,
		};
		console.log("connector restart:", JSON.stringify(rec.connectorRestart));
	} else {
		// Restore the link for the record: restart the connector after the listener.
		const r = await restart(C);
		C = r.chr;
		rec.connectorRestartAfterDeadLink = { pingRecoveredMsAfterReady: (await pingRecovers(C, "10.96.0.1", 60_000)).ms };
		console.log("legacy: connector restarted to restore the link:", JSON.stringify(rec.connectorRestartAfterDeadLink));
	}

	// A manual fault on the survivor (C) across the peer (L) reconnecting.
	if (backend === "stream") {
		await hmp(C, `set_link ${NETDEV} off`);
		await Bun.sleep(1000);
		const cRunningFaulted = await running(C);
		await restart(L);
		await Bun.sleep(8000);
		const cRunningAfterReconnect = await running(C);
		const pingWhileFaulted = await pings(C, "/ping 10.96.0.1 count=3 interval=200ms");
		const infoNetwork = await hmp(C, "info network");
		await hmp(C, `set_link ${NETDEV} on`);
		const recoverMs = (await pingRecovers(C, "10.96.0.1", 30_000)).ms;
		rec.manualFault = { cRunningFaulted, cRunningAfterReconnect, pingWhileFaulted, pingRecoveredMsAfterSetLinkOn: recoverMs, infoNetwork };
		console.log("manual fault:", JSON.stringify(rec.manualFault));
	}
	return rec;
}

function judge(r: Record<string, unknown>): void {
	const b = r.backend as string;
	const base = r.baseline as { pings: number; discoveryFromPeer: number; icmpRepliesFromPeer: number };
	check(r.firstPing !== null && base.pings === 5 && base.discoveryFromPeer > 0 && base.icmpRepliesFromPeer >= 5, `${b}: baseline frames missing ${JSON.stringify(base)}`);
	type Proof = { pings: number; discoveryFromPeer: number; icmpRepliesFromPeer: number };
	const framesBack = (p: Proof | null) => p !== null && p.pings === 5 && p.discoveryFromPeer > 0 && p.icmpRepliesFromPeer >= 5;
	const lr = r.listenerRestart as { cRunningWhileDown: boolean | null; pingRecoveredMsAfterReady: number | null; recovery: Recovery; connectorPidUnchanged: boolean; proof: Proof | null };
	check(lr.connectorPidUnchanged, `${b}: the connector's QEMU changed during the listener restart`);
	// The report says a dead pair isn't loss of carrier; that has to be what was measured.
	check(lr.cRunningWhileDown === true, `${b}: the survivor's ether2 wasn't running while its peer was stopped ${JSON.stringify(lr)}`);
	if (b === "stream") {
		check(lr.pingRecoveredMsAfterReady !== null && framesBack(lr.proof), `${b}: no frames after the listener restarted ${JSON.stringify(lr)}`);
		const cr = r.connectorRestart as { lRunningWhileDown: boolean | null; pingRecoveredMsAfterReady: number | null; listenerPidUnchanged: boolean; proof: Proof | null };
		check(cr.listenerPidUnchanged && cr.pingRecoveredMsAfterReady !== null && framesBack(cr.proof), `${b}: no frames after the connector restarted ${JSON.stringify(cr)}`);
		check(cr.lRunningWhileDown === true, `${b}: the listener's ether2 wasn't running while the connector was stopped ${JSON.stringify(cr)}`);
		// A manual fault on the survivor holds across the peer reconnecting, and lifts on demand.
		const mf = r.manualFault as { cRunningFaulted: boolean | null; cRunningAfterReconnect: boolean | null; pingWhileFaulted: number; pingRecoveredMsAfterSetLinkOn: number | null };
		check(mf.cRunningFaulted === false && mf.cRunningAfterReconnect === false, `${b}: the survivor's carrier came back while faulted ${JSON.stringify(mf)}`);
		check(mf.pingWhileFaulted === 0, `${b}: pings crossed a faulted link ${JSON.stringify(mf)}`);
		check(mf.pingRecoveredMsAfterSetLinkOn !== null, `${b}: traffic didn't return after set_link on ${JSON.stringify(mf)}`);
	} else {
		// The negative control: a legacy connector never reconnects to a restarted listener. It
		// counts only if pings really ran and got nothing (not if they failed to run), and if
		// restarting the connector then restores traffic, so the listener was really there.
		check(lr.pingRecoveredMsAfterReady === null, `legacy: the connector recovered after a listener restart (expected not to): ${JSON.stringify(lr)}`);
		check(lr.recovery.completed >= 10 && lr.recovery.errors <= 2, `legacy: the negative control's pings didn't run cleanly ${JSON.stringify(lr.recovery)}`);
		const restored = r.connectorRestartAfterDeadLink as { pingRecoveredMsAfterReady: number | null } | undefined;
		check(restored?.pingRecoveredMsAfterReady != null, `legacy: restarting the connector didn't restore the dead link ${JSON.stringify(restored)}`);
	}
}

async function main() {
	clientReconnect = await chooseClientReconnect();
	console.log(`TCP pair guest proof: ${platform()}/${arch()}, stream client ${clientReconnect}, work=${work}`);
	const results: Record<string, unknown> = { host: { platform: platform(), arch: arch(), bun: Bun.version, clientReconnect } };
	try {
		for (const b of backends) {
			try {
				const r = await backendCase(b);
				results[b] = r;
				judge(r);
			} catch (e) {
				results[b] = { error: (e as Error).message };
				failures.push(`${b}: ${(e as Error).message.split("\n")[0]}`);
			}
			for (const p of await teardown()) failures.push(`teardown: ${p}`);
		}
	} finally {
		for (const p of await teardown()) failures.push(`final teardown: ${p}`);
		results.failures = failures;
		results.leftOver = [...owned];
		await Bun.write(join(work, "results.json"), JSON.stringify(results, null, 2));
		console.log(`\nresults: ${join(work, "results.json")}\n${owned.size ? `LEFT OVER: ${[...owned].join(", ")}` : "teardown: clean"}`);
		if (failures.length) {
			console.log(`UNEXPECTED (${failures.length}):\n  ${failures.join("\n  ")}`);
			process.exitCode = 1;
		}
	}
}

if (import.meta.main) await main();
