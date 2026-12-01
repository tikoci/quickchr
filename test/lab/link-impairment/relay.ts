#!/usr/bin/env bun
/**
 * Lab relay for a QEMU `filter-redirector` loop (#339). One relay is one direction of one NIC.
 *
 *   bun run test/lab/link-impairment/relay.ts --out <path|tcp:port> --in <path|tcp:port>
 *
 * It listens on two sockets, unix or TCP on 127.0.0.1 (`tcp:0` picks a free port; the ready
 * line names the ports). QEMU connects a socket chardev to each: the redirector's
 * `outdev` writes frames to `--out`, and its `indev` reads frames from `--in`. A frame is
 * QEMU's stream framing: a 4-byte big-endian length, then the Ethernet frame
 * (`vnet_hdr_support` off). Each frame read from `--out` is dropped, delayed or rate-limited,
 * then written to `--in`, where QEMU passes it on as if the filter had never held it.
 *
 * Control: one JSON object per stdin line.
 *   {"set": {"delayMs": 50, "jitterMs": 10, "loss": 0.1, "rateKbit": 256, "limit": 1000, "reorder": false}}
 *   {"stats": true}        → one JSON line on stdout
 *   {"pause": true|false}  → stop reading `--out` (the socket fills, QEMU's write blocks)
 * Every reply is one JSON line on stdout; a line it can't parse is an error reply.
 *
 * Semantics, close to netem's: a frame is lost with probability `loss`; otherwise it leaves at
 * now + delay + uniform(−jitter, +jitter), after the rate limiter (`rateKbit`, serialization on
 * a single queue) when set. Frames keep their order unless `reorder` is true. More than `limit`
 * frames waiting is a tail drop.
 */
import type { Socket, SocketHandler } from "bun";
import { rmSync } from "node:fs";
import { parseArgs } from "node:util";

const { values: opt } = parseArgs({ options: { out: { type: "string" }, in: { type: "string" } } });
if (!opt.out || !opt.in) {
	console.error("usage: relay.ts --out <unix path|tcp:port> --in <unix path|tcp:port>");
	process.exit(2);
}

type Params = { delayMs: number; jitterMs: number; loss: number; rateKbit: number; limit: number; reorder: boolean };
const params: Params = { delayMs: 0, jitterMs: 0, loss: 0, rateKbit: 0, limit: 1000, reorder: false };
const stats = { framesIn: 0, bytesIn: 0, lost: 0, tailDropped: 0, framesOut: 0, noIn: 0, outConnects: 0, inConnects: 0, maxQueued: 0 };

type Pending = { due: number; frame: Uint8Array };
const queue: Pending[] = [];
let lastDue = 0;
let busyUntil = 0;
let timer: Timer | null = null;
let inSock: Socket<undefined> | null = null;
let outSock: Socket<undefined> | null = null;
let paused = false;
/** One entry per framed packet; the first may be a partially written packet. */
let inBacklog: Uint8Array[] = [];

function writeIn(buf: Uint8Array): void {
	if (!inSock) {
		stats.noIn++;
		return;
	}
	if (inBacklog.length) {
		inBacklog.push(buf);
		return;
	}
	const n = inSock.write(buf);
	if (n < buf.length) inBacklog.push(buf.subarray(Math.max(0, n)));
	else stats.framesOut++;
}

function release(): void {
	timer = null;
	const now = performance.now();
	while (queue.length && (queue[0]?.due ?? Infinity) <= now) {
		const p = queue.shift();
		if (!p) break;
		const packet = new Uint8Array(4 + p.frame.length);
		new DataView(packet.buffer).setUint32(0, p.frame.length);
		packet.set(p.frame, 4);
		writeIn(packet);
	}
	arm();
}

function arm(): void {
	if (timer || !queue.length) return;
	timer = setTimeout(release, Math.max(0, (queue[0]?.due ?? 0) - performance.now()));
}

function admit(frame: Uint8Array): void {
	stats.framesIn++;
	stats.bytesIn += frame.length;
	if (params.loss > 0 && Math.random() < params.loss) {
		stats.lost++;
		return;
	}
	if (queue.length + inBacklog.length >= params.limit) {
		stats.tailDropped++;
		return;
	}
	const now = performance.now();
	let start = now;
	if (params.rateKbit > 0) {
		// Serialization on one queue: the frame starts when the previous one has left.
		start = Math.max(now, busyUntil);
		busyUntil = start + (frame.length * 8) / params.rateKbit; // bits / (kbit/s) = ms
	}
	let due = (params.rateKbit > 0 ? busyUntil : start) + params.delayMs + (params.jitterMs ? (Math.random() * 2 - 1) * params.jitterMs : 0);
	if (!params.reorder) due = Math.max(due, lastDue);
	lastDue = Math.max(lastDue, due);
	if (params.reorder) {
		let i = queue.length;
		while (i > 0 && (queue[i - 1]?.due ?? 0) > due) i--;
		queue.splice(i, 0, { due, frame });
	} else queue.push({ due, frame });
	stats.maxQueued = Math.max(stats.maxQueued, queue.length + inBacklog.length);
	if (timer && queue[0]?.due === due) {
		clearTimeout(timer);
		timer = null;
	}
	arm();
}

// ── `--out`: QEMU writes [len][frame]… ────────────────────────────────────────────────
let acc = new Uint8Array(0);
function onOutData(chunk: Uint8Array): void {
	const merged = new Uint8Array(acc.length + chunk.length);
	merged.set(acc);
	merged.set(chunk, acc.length);
	let off = 0;
	while (merged.length - off >= 4) {
		const len = new DataView(merged.buffer, merged.byteOffset + off).getUint32(0);
		if (merged.length - off - 4 < len) break;
		admit(merged.slice(off + 4, off + 4 + len));
		off += 4 + len;
	}
	acc = merged.slice(off);
}

const unixPaths = [opt.out, opt.in].filter(e => !e.startsWith("tcp:"));
for (const p of unixPaths) rmSync(p, { force: true });
type Handlers = SocketHandler<undefined>;
/** Listen on `tcp:<port>` (loopback) or, for anything else, a unix socket path. */
function listen(spec: string, socket: Handlers): { port?: number; stop(closeActive?: boolean): void } {
	if (spec.startsWith("tcp:")) return Bun.listen<undefined>({ hostname: "127.0.0.1", port: Number(spec.slice(4)), socket });
	return Bun.listen<undefined>({ unix: spec, socket });
}
const outServer = listen(opt.out, {
	open(s) {
		outSock = s;
		stats.outConnects++;
		acc = new Uint8Array(0);
		if (paused) s.pause();
	},
	data(_s, d) {
		onOutData(d);
	},
	close() {
		outSock = null;
	},
});
const inServer = listen(opt.in, {
	open(s) {
		inSock = s;
		inBacklog = [];
		stats.inConnects++;
	},
	data() {},
	drain(s) {
		while (inBacklog.length) {
			const b = inBacklog[0];
			if (!b) break;
			const n = s.write(b);
			if (n < b.length) {
				inBacklog[0] = b.subarray(Math.max(0, n));
				return;
			}
			inBacklog.shift();
			stats.framesOut++;
		}
	},
	close() {
		stats.noIn += inBacklog.length;
		inBacklog = [];
		inSock = null;
	},
});

function reply(o: unknown): void {
	process.stdout.write(`${JSON.stringify(o)}\n`);
}

const portOf = (srv: { port?: number }, spec: string) => (spec.startsWith("tcp:") ? srv.port : undefined);
reply({ ready: true, pid: process.pid, out: opt.out, in: opt.in, outPort: portOf(outServer, opt.out), inPort: portOf(inServer, opt.in) });

let line = "";
const dec = new TextDecoder();
for await (const chunk of Bun.stdin.stream()) {
	line += dec.decode(chunk, { stream: true });
	let nl = line.indexOf("\n");
	while (nl >= 0) {
		const text = line.slice(0, nl).trim();
		line = line.slice(nl + 1);
		nl = line.indexOf("\n");
		if (!text) continue;
		try {
			const msg = JSON.parse(text) as { set?: Partial<Params>; stats?: boolean; pause?: boolean };
			if (msg.set) {
				Object.assign(params, msg.set);
				reply({ params });
			} else if (msg.stats) {
				const cpu = process.cpuUsage();
				reply({ stats: { ...stats, queued: queue.length + inBacklog.length, cpuUserUs: cpu.user, cpuSystemUs: cpu.system }, params });
			} else if (msg.pause !== undefined) {
				paused = msg.pause;
				const s = outSock as Socket<undefined> | null;
				if (paused) s?.pause();
				else s?.resume();
				reply({ paused });
			} else reply({ error: `unknown command: ${text}` });
		} catch (e) {
			reply({ error: (e as Error).message });
		}
	}
}
// stdin closed: the probe is gone, so is the relay.
outServer.stop(true);
inServer.stop(true);
for (const p of unixPaths) rmSync(p, { force: true });
process.exit(0);
