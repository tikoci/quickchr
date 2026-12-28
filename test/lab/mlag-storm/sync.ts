/**
 * Reads the mlag-storm lab's captures: the MLAG sync frames (ethertype 0x88B5) on the peer link,
 * the burst and the pings on the host cables.
 *
 * What a sync frame is, read off the wire (unofficial): a TCP segment without an IP header.
 *   0  dst, src MAC, 88b5          14  length, incl. these 2 bytes    16  four zero bytes
 *   20 TCP seq, ack                28  data offset, flags, window, checksum, urgent       36  payload
 * An empty segment (length 20) is a TCP acknowledgement. The payload is a byte stream of messages,
 * each a 2-byte length and MikroTik's M2 encoding ("M2", then 3-byte key, type, value). Key 1 is the
 * message type: 6 is the heartbeat, 3 is a host-table update with the mlag-id (key 2), MAC (3),
 * VLAN (4), and key 5, always 2 for these. A message can straddle two segments; those are not counted.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { icmpStreams, readPcap, type Frame, type PingProbe } from "../mlag-stp/wire.ts";

export const HOST1 = "02:00:00:00:00:01";
/** The burst's own MAC in a control run. Odd like host1's, so host2's layer-2 hash picks the same leg. */
export const SPARE = "02:00:00:00:00:11";
/** Sync frames in 10 s, both directions, above which it is a storm (narrowin's limit). Only judged once the lab has settled. */
export const STORM = 300;

export interface Marks { burst: number; watchEnd: number; attempts: { name: string; at: number; done: number; end: number; cleared: boolean }[] }
export interface Captures { sync: Frame[]; cable: (role: "switch1" | "switch2", host: 1 | 2 | 3) => Frame[] }

/** Times are the capture's own, which run up to a second behind the host's clock (../mlag-stp/stp.ts, calibrate()). */
export function readCaptures(dir: string): Captures {
	const read = (role: string, ether: number) => {
		const file = readdirSync(dir).find(f => f.includes(`-${role}-ether${ether}-`));
		if (!file) throw new Error(`${dir}: no capture of ${role} ether${ether}`);
		return readPcap(readFileSync(join(dir, file)));
	};
	return {
		sync: read("switch1", 2).filter(({ data }) => data.length >= 36 && data.readUInt16BE(12) === 0x88b5),
		cable: (role, host) => read(role, host + 2),
	};
}

export interface Update { mac: string; vlan: number; mlagId: number }
/** The complete host-table updates in one sync frame. */
export function updatesIn(data: Buffer): Update[] {
	const updates: Update[] = [];
	const end = Math.min(data.length, 14 + data.readUInt16BE(14) + 2);
	for (let at = data.indexOf("M2", 36, "latin1"); at >= 0; at = data.indexOf("M2", at + 2, "latin1")) {
		if (at < 38) continue;
		const stop = at + data.readUInt16BE(at - 2);
		if (stop > end) continue;
		const values = new Map<number, number | string>();
		for (let p = at + 2; p + 5 <= stop;) {
			const key = data.readUIntLE(p, 3);
			const type = data[p + 3];
			if (type === 0x09) { values.set(key, data[p + 4] ?? 0); p += 5; }
			else if (type === 0x08) { values.set(key, data.readUInt32LE(p + 4)); p += 8; }
			else if (type === 0x31) { const length = data[p + 4] ?? 0; values.set(key, data.subarray(p + 5, p + 5 + length).toString("hex")); p += 5 + length; }
			else break;
		}
		const mac = values.get(3);
		if (values.get(1) === 3 && typeof mac === "string") updates.push({ mac: mac.replace(/(..)(?=.)/g, "$1:"), vlan: Number(values.get(4) ?? 0), mlagId: Number(values.get(2) ?? 0) });
	}
	return updates;
}

const between = (frames: Frame[], from: number, to: number) => frames.filter(f => f.at >= from && f.at < to);
/** Frames in the capture's last 10 s. */
export function lastRate(sync: Frame[]): number {
	const end = sync.at(-1)?.at ?? 0;
	return between(sync, end - 10_000, end + 1).length;
}
/** The most frames in any 10 s inside [from, to). */
function peak(sync: Frame[], from: number, to: number): number {
	const inside = between(sync, from, to);
	let most = 0;
	for (let first = 0, last = 0; last < inside.length; last++) {
		while ((inside[last] as Frame).at - (inside[first] as Frame).at >= 10_000) first++;
		most = Math.max(most, last - first + 1);
	}
	return most;
}
const echoTo = (data: Buffer, address: string) => data.length >= 42 && data.readUInt16BE(12) === 0x0800 && data[23] === 1 && data[34] === 8 && [...data.subarray(30, 34)].join(".") === address;
const echoFrom = (data: Buffer, address: string) => data.length >= 42 && data.readUInt16BE(12) === 0x0800 && data[23] === 1 && data[34] === 8 && [...data.subarray(26, 30)].join(".") === address;
const macAt = (data: Buffer, at: number) => data.subarray(at, at + 6).toString("hex").replace(/(..)(?=.)/g, "$1:");

export interface Loss { sent: number; lost: number }
export interface Result {
	/** The trigger, from host2's cables: frames in the burst, which leg they took, their MAC, how long they ran. */
	burst: { switch1: number; switch2: number; mac: string; seconds: number };
	/** On host3's cable to the switch the burst used, where both senders come out in order on one clock: how often
	 *  the sender changed between host1 and the burst, and the least time between the two, ms. */
	interleaved: { changes: number; closestMs: number | null };
	/** host1's last ping after the burst's last frame, s (silent runs: how long the MAC stayed in use). */
	host1LastS: number | null;
	/** Sync frames per 10 s: the most in any 10 s of the last 30 s before, then each 10 s from the burst's first frame on. */
	before: number;
	after: number[];
	/** The 10 s that start 60 s after the burst's last frame, and the watch's last 10 s. */
	at60: number;
	atEnd: number;
	stormed: boolean;
	/** From the burst to the watch's end: frames with a complete update for the burst's MAC, and those that hold it on two mlag-ids. */
	frames: { withMac: number; bothIds: number; firstBothMs: number | null };
	/** The same in the watch's last 10 s, and the updates seen there per MAC and mlag-id. */
	lateFrames: { withMac: number; bothIds: number };
	lateUpdates: Record<string, number>;
	/** Pings per sender: before the burst, within 10 s of its start, and from then to the watch's end. */
	pings: Record<"host1" | "host2", { before: Loss; first10: Loss; rest: Loss }>;
	/** What was tried on a storm, and the sync frames in the last 10 s of each wait. */
	attempts: { name: string; seconds: number; lastRate: number; cleared: boolean }[];
}

function loss(probes: PingProbe[], from: number, to: number): Loss {
	const inside = probes.filter(p => p.sent >= from && p.sent < to);
	return { sent: inside.length, lost: inside.filter(p => p.answered === null || p.answered - p.sent >= 1000).length };
}

export function measure(captures: Captures, marks: Marks, control: boolean): Result {
	const { sync, cable } = captures;
	const legs = [cable("switch1", 2), cable("switch2", 2)].map(frames => frames.filter(({ data }) => echoTo(data, "10.0.20.3")));
	const sent = legs.flat().sort((a, b) => a.at - b.at);
	const [first, last] = [sent[0], sent.at(-1)];
	if (!first || !last) throw new Error("no burst frame left host2");
	const mac = macAt(first.data, 6);
	if ((mac === HOST1) === control) throw new Error(`the burst left with ${mac}`);
	const t0 = first.at;
	// The host's marks on the capture's clock. The offset includes the time RouterOS took to start the burst.
	const onWire = (host: number) => host - marks.burst + t0;
	const end = onWire(marks.watchEnd);

	const via = cable((legs[0]?.length ?? 0) >= (legs[1]?.length ?? 0) ? "switch1" : "switch2", 3)
		.filter(({ data }) => echoTo(data, "10.0.20.3") || echoFrom(data, "10.0.10.1")).map(({ at, data }) => ({ at, burst: echoTo(data, "10.0.20.3") }));
	const changes = via.slice(1).flatMap((f, i) => { const p = via[i]; return p && p.burst !== f.burst ? [f.at - p.at] : []; });

	const pingsOf = (host: 1 | 2) => {
		const frames = [...cable("switch1", host), ...cable("switch2", host)].sort((a, b) => a.at - b.at);
		const probes = icmpStreams(frames).find(s => s.stream === `10.0.10.${host}`)?.probes ?? [];
		return { before: loss(probes, t0 - 30_000, t0), first10: loss(probes, t0, t0 + 10_000), rest: loss(probes, t0 + 10_000, end), last: probes.findLast(p => p.sent < end)?.sent };
	};
	const [ping1, ping2] = [pingsOf(1), pingsOf(2)];

	const windows: number[] = [];
	for (let at = t0; at + 10_000 <= end; at += 10_000) windows.push(between(sync, at, at + 10_000).length);
	const after = between(sync, t0, end);
	const idsOf = (frame: Frame) => new Set(updatesIn(frame.data).filter(u => u.mac === mac).map(u => u.mlagId));
	const carriers = (frames: Frame[]) => frames.map(f => ({ at: f.at, ids: idsOf(f) })).filter(f => f.ids.size > 0);
	const all = carriers(after);
	const late = between(sync, end - 10_000, end);
	const lateUpdates: Record<string, number> = {};
	for (const u of late.flatMap(f => updatesIn(f.data))) { const key = `${u.mac} vlan ${u.vlan} mlag-id ${u.mlagId}`; lateUpdates[key] = (lateUpdates[key] ?? 0) + 1; }
	const lateCarriers = carriers(late);
	const both = all.filter(f => f.ids.size > 1);
	return {
		burst: { switch1: legs[0]?.length ?? 0, switch2: legs[1]?.length ?? 0, mac, seconds: Number(((last.at - t0) / 1000).toFixed(2)) },
		interleaved: { changes: changes.length, closestMs: changes.length ? Number(Math.min(...changes).toFixed(1)) : null },
		host1LastS: ping1.last === undefined ? null : Number(((ping1.last - last.at) / 1000).toFixed(1)),
		before: peak(sync, t0 - 30_000, t0),
		after: windows,
		at60: between(sync, last.at + 60_000, last.at + 70_000).length,
		atEnd: late.length,
		stormed: peak(sync, t0, end) > STORM,
		frames: { withMac: all.length, bothIds: both.length, firstBothMs: both[0] ? Number((both[0].at - t0).toFixed(1)) : null },
		lateFrames: { withMac: lateCarriers.length, bothIds: lateCarriers.filter(f => f.ids.size > 1).length },
		lateUpdates,
		pings: { host1: { before: ping1.before, first10: ping1.first10, rest: ping1.rest }, host2: { before: ping2.before, first10: ping2.first10, rest: ping2.rest } },
		attempts: marks.attempts.map(a => ({ name: a.name, seconds: Math.round((a.end - a.at) / 1000), lastRate: between(sync, onWire(a.end) - 10_000, onWire(a.end)).length, cleared: a.cleared })),
	};
}
