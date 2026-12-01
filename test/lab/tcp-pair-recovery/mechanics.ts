#!/usr/bin/env bun
/**
 * TCP pair recovery, QEMU mechanics (#337). Two bare QEMUs (`-machine none`, no guest), each
 * with one netdev and a TCP monitor. Records what QEMU reports (`info network`) as the pair
 * connects and as each end restarts, for:
 *
 *   stream/stream   -netdev stream server=on  ↔ stream server=off,reconnect-ms
 *   legacy/legacy   -netdev socket listen=    ↔ socket connect=       (today's listen-connect)
 *   legacy→stream   socket listen=            ↔ stream server=off,reconnect-ms
 *   stream→legacy   stream server=on          ↔ socket connect=
 *
 * A connection here is not packet proof; guest.ts checks frames. Usage:
 *   bun run test/lab/tcp-pair-recovery/mechanics.ts [--cases all|stream,legacy,mixed] [--restarts 3]
 */
import { connect, createServer } from "node:net";
import { arch, platform } from "node:os";
import { parseArgs } from "node:util";

const { values: opt } = parseArgs({
	options: { cases: { type: "string", default: "all" }, restarts: { type: "string", default: "3" } },
});
const restarts = Number(opt.restarts);
const qemuBin = platform() === "win32" ? "qemu-system-x86_64.exe" : arch() === "arm64" ? "qemu-system-aarch64" : "qemu-system-x86_64";

type Q = { label: string; proc: ReturnType<typeof Bun.spawn>; mon: number };
const live = new Set<Q>();
const failures: string[] = [];

/** A port the OS just reported free on loopback (fixed ports collided on a CI runner). */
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

/** Start a QEMU and wait until its monitor answers. A QEMU that exits or never answers is
 *  an error naming its stderr, never a state: an unanswered monitor once read as "never
 *  connects" (#337, ubuntu-latest). */
async function spawnReady(label: string, netdev: string): Promise<Q> {
	const q = spawn(label, await freePort(), netdev);
	const t0 = performance.now();
	while (performance.now() - t0 < 5000) {
		if (q.proc.exitCode !== null) break;
		try {
			await hmp(q.mon, "info version", 1000);
			return q;
		} catch {
			await Bun.sleep(100);
		}
	}
	const exited = q.proc.exitCode;
	if (exited === null) q.proc.kill();
	await q.proc.exited;
	live.delete(q);
	const err = (await new Response(q.proc.stderr as ReadableStream).text()).trim().split("\n")[0] ?? "";
	throw new Error(`${label} (${netdev}): QEMU ${exited === null ? "never answered its monitor" : `exited ${exited}`}${err ? `: ${err}` : ""}`);
}

function spawn(label: string, mon: number, netdev: string): Q {
	const proc = Bun.spawn([qemuBin, "-machine", "none", "-nodefaults", "-display", "none", "-monitor", `tcp:127.0.0.1:${mon},server=on,wait=off`, "-netdev", netdev], {
		stdout: "ignore",
		stderr: "pipe",
	});
	const q = { label, proc, mon };
	live.add(q);
	return q;
}

async function stop(q: Q): Promise<void> {
	q.proc.kill();
	await q.proc.exited;
	live.delete(q);
}

/** One HMP command over the TCP monitor: wait for the banner's prompt, send, read to the next prompt. */
function hmp(mon: number, cmd: string, timeoutMs = 3000): Promise<string> {
	return new Promise((resolve, reject) => {
		const sock = connect(mon, "127.0.0.1");
		let buf = "";
		let sent = false;
		const timer = setTimeout(() => {
			sock.destroy();
			reject(new Error(`hmp ${mon} ${cmd}: timeout; got ${JSON.stringify(buf)}`));
		}, timeoutMs);
		sock.on("data", d => {
			buf += d.toString();
			const prompts = buf.split("(qemu) ").length - 1;
			if (!sent && prompts >= 1) {
				sent = true;
				sock.write(`${cmd}\n`);
			} else if (sent && prompts >= 2) {
				clearTimeout(timer);
				sock.destroy();
				const after = buf.slice(buf.indexOf("(qemu) ") + 7);
				resolve(after.slice(after.indexOf("\n") + 1, after.lastIndexOf("(qemu) ")).replace(/\r/g, "").trim());
			}
		});
		sock.on("error", e => {
			clearTimeout(timer);
			reject(e);
		});
	});
}

/** QEMU's own description of netdev `n` (the info_str after "n: index=0,type=…,"). */
async function state(q: Q): Promise<string> {
	for (let i = 0; i < 30; i++) {
		try {
			const out = await hmp(q.mon, "info network");
			const line = out.split("\n").find(l => /^\s*\\?\s*n:/.test(l)) ?? out;
			return line.replace(/^\s*\\?\s*n:\s*index=\d+,type=\w+,?/, "").trim();
		} catch {
			await Bun.sleep(100);
		}
	}
	throw new Error(`${q.label}: monitor on ${q.mon} stopped answering`);
}

/** Poll until `pred(state)` holds or `ms` passes. Returns the elapsed ms, or null on timeout. */
/** Poll both ends until each reports the connection, or `ms` passes. Returns the elapsed ms
 *  (null on timeout) and both ends' last text. Both, because one end's text can be wrong
 *  alone: on Windows a legacy connector reports `socket: connect to …` while its connect is
 *  still pending, before any listener exists. */
async function untilBoth(L: Q, C: Q, ms: number): Promise<{ ms: number | null; l: string; c: string }> {
	const t0 = performance.now();
	let l = "";
	let c = "";
	while (performance.now() - t0 < ms) {
		[l, c] = [await state(L), await state(C)];
		if (connected(l) && connected(c)) return { ms: Math.round(performance.now() - t0), l, c };
		await Bun.sleep(100);
	}
	return { ms: null, l, c };
}


let clientReconnect = "reconnect-ms=200";

const kinds = {
	streamServer: (p: number) => `stream,id=n,server=on,addr.type=inet,addr.host=127.0.0.1,addr.port=${p}`,
	// The reconnect spelling this QEMU accepts: reconnect-ms (9.2+), else reconnect=1 (seconds,
	// which current QEMU rejects). Set from optionSupport() before any case runs.
	streamClient: (p: number) => `stream,id=n,server=off,addr.type=inet,addr.host=127.0.0.1,addr.port=${p}${clientReconnect ? `,${clientReconnect}` : ""}`,
	legacyListen: (p: number) => `socket,id=n,listen=:${p}`,
	legacyConnect: (p: number) => `socket,id=n,connect=127.0.0.1:${p}`,
};

/** A connected end, from QEMU's own text (QEMU 11.1.2; see REPORT.md). stream: the peer's
 *  address (`tcp:127.0.0.1:47301`), else `connecting` (client) or `listening` (server).
 *  socket: `socket: connect to …` / `socket: connection from …`, else empty. */
const connected = (s: string) => /^tcp:\S+:\d+$/.test(s) || /^socket: (connect to|connection from) /.test(s);

async function pairCase(name: string, listenKind: keyof typeof kinds, connectKind: keyof typeof kinds) {
	const port = await freePort();
	console.log(`\n== ${name}: ${listenKind} ↔ ${connectKind}`);
	const rec: Record<string, unknown> = { listenKind, connectKind, port };
	// 1. listener first
	let L = await spawnReady("L", kinds[listenKind](port));
	await Bun.sleep(300);
	let C = await spawnReady("C", kinds[connectKind](port));
	const first = await untilBoth(L, C, 3000);
	rec.listenerFirst = first;
	console.log("listener first:", JSON.stringify(rec.listenerFirst));
	// 2. listener restarts, connector kept
	const lr: unknown[] = [];
	for (let i = 0; i < restarts; i++) {
		const cPid = C.proc.pid;
		await stop(L);
		const down = await state(C);
		L = await spawnReady("L", kinds[listenKind](port));
		const back = await untilBoth(L, C, 5000);
		lr.push({ ms: back.ms, connectorPidUnchanged: C.proc.pid === cPid && C.proc.exitCode === null, cWhileDown: down, c: back.c, l: back.l });
	}
	rec.listenerRestarts = lr;
	console.log("listener restarts:", JSON.stringify(lr));
	// 3. connector restarts, listener kept
	const cr: unknown[] = [];
	for (let i = 0; i < restarts; i++) {
		const lPid = L.proc.pid;
		await stop(C);
		const down = await state(L);
		C = await spawnReady("C", kinds[connectKind](port));
		const back = await untilBoth(L, C, 5000);
		cr.push({ ms: back.ms, listenerPidUnchanged: L.proc.pid === lPid && L.proc.exitCode === null, lWhileDown: down, c: back.c, l: back.l });
	}
	rec.connectorRestarts = cr;
	console.log("connector restarts:", JSON.stringify(cr));
	await stop(C);
	await stop(L);
	// 4. connector first, listener 3 s later
	C = await spawnReady("C", kinds[connectKind](port));
	await Bun.sleep(3000);
	const before = await state(C);
	L = await spawnReady("L", kinds[listenKind](port));
	const late = await untilBoth(L, C, 5000);
	rec.connectorFirst = { ms: late.ms, cBeforeListener: before, c: late.c, l: late.l };
	console.log("connector first:", JSON.stringify(rec.connectorFirst));
	await stop(C);
	await stop(L);
	return rec;
}

/** Which reconnect spelling this QEMU accepts on a stream client: start a bare QEMU for
 *  1.5 s and record whether it was still running, or what it printed when it exited. */
async function optionSupport(): Promise<Record<string, string>> {
	const port = await freePort();
	const out: Record<string, string> = {};
	const base = `stream,id=n,server=off,addr.type=inet,addr.host=127.0.0.1,addr.port=${port}`;
	for (const [label, extra] of [["reconnect-ms=200", ",reconnect-ms=200"], ["reconnect=1", ",reconnect=1"], ["none", ""]] as const) {
		const q = spawn(label, await freePort(), base + extra);
		const exited = await Promise.race([q.proc.exited.then(() => true), Bun.sleep(1500).then(() => false)]);
		if (exited) {
			const err = (await new Response(q.proc.stderr as ReadableStream).text()).trim().split("\n")[0] ?? "";
			out[label] = `exited ${q.proc.exitCode}: ${err}`;
			live.delete(q);
		} else {
			out[label] = "accepted (running)";
			await stop(q);
		}
	}
	return out;
}

/** Where `listen=:port` binds: the listening socket's local address, from the OS. */
async function legacyBindAddress(): Promise<string> {
	const port = await freePort();
	const L = await spawnReady("bind", kinds.legacyListen(port));
	await Bun.sleep(500);
	let out = "";
	if (platform() === "win32") out = await new Response(Bun.spawn(["netstat", "-an", "-p", "TCP"]).stdout).text();
	else if (platform() === "darwin") out = await new Response(Bun.spawn(["netstat", "-an", "-p", "tcp"]).stdout).text();
	else out = await new Response(Bun.spawn(["ss", "--listening", "--tcp", "--numeric"]).stdout).text();
	await stop(L);
	return out.split("\n").filter(l => l.includes(String(port)) && /LISTEN/i.test(l)).map(l => l.trim().replace(/\s+/g, " ")).join(" | ");
}

async function main() {
	const version = (await new Response(Bun.spawn([qemuBin, "--version"]).stdout).text()).split("\n")[0]?.trim();
	console.log(`TCP pair mechanics: ${platform()}/${arch()}, ${version}`);
	const results: Record<string, unknown> = { host: { platform: platform(), arch: arch(), qemu: version, bun: Bun.version } };
	const want = (k: string) => opt.cases === "all" || (opt.cases ?? "").split(",").includes(k);
	for (const c of (opt.cases ?? "").split(",")) {
		if (c !== "all" && !["stream", "legacy", "mixed", "none"].includes(c)) {
			console.error(`--cases: unknown ${c}`);
			process.exit(2);
		}
	}
	try {
		results.optionSupport = await optionSupport();
		console.log("stream client reconnect options:", JSON.stringify(results.optionSupport));
		const support = results.optionSupport as Record<string, string>;
		clientReconnect = support["reconnect-ms=200"]?.startsWith("accepted") ? "reconnect-ms=200" : support["reconnect=1"]?.startsWith("accepted") ? "reconnect=1" : "";
		results.clientReconnect = clientReconnect || "(none accepted)";
		console.log(`stream client uses: ${results.clientReconnect}`);
		const cases: Array<[string, string, keyof typeof kinds, keyof typeof kinds, string]> = [
			["streamStream", "stream/stream", "streamServer", "streamClient", "stream"],
			["legacyLegacy", "legacy/legacy", "legacyListen", "legacyConnect", "legacy"],
			["legacyListenStreamConnect", "legacy→stream", "legacyListen", "streamClient", "mixed"],
			["streamListenLegacyConnect", "stream→legacy", "streamServer", "legacyConnect", "mixed"],
		];
		for (const [key, name, l, c, group] of cases) {
			if (!want(group)) continue;
			try {
				results[key] = await pairCase(name, l, c);
			} catch (e) {
				results[key] = { error: (e as Error).message };
				failures.push(`${name}: ${(e as Error).message}`);
				for (const q of [...live]) await stop(q);
			}
		}
		results.legacyListenBind = await legacyBindAddress();
		console.log("\nlegacy listen= binds:", results.legacyListenBind);
	} finally {
		for (const q of [...live]) await stop(q);
	}
	results.failures = failures;
	await Bun.write("mechanics-results.json", JSON.stringify(results, null, 2));
	console.log("\nwrote mechanics-results.json");
	if (failures.length) {
		console.log(`HARNESS FAILURES (${failures.length}):\n  ${failures.join("\n  ")}`);
		process.exitCode = 1;
	}
}

if (import.meta.main) await main();
