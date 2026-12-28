/**
 * Reads the mlag-storm lab's captures: the MLAG sync frames (ethertype 0x88B5) on the peer link,
 * the burst and the pings on the host cables.
 *
 * What a sync frame is, read off the wire (unofficial): a TCP segment without an IP header.
 *   0  dst, src MAC, 88b5          14  length, incl. these 2 bytes    16  four zero bytes
 *   20 TCP seq, ack                28  data offset, flags, window     32  four zero bytes    36  payload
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
/** Sync frames in 10 s, both directions, above which it is a storm (narrowin's limit). Judged only after the burst's last
 *  frame: the moves of a 14 s burst alone were up to 820 frames in 10 s, with no storm. */
export const STORM = 300;
/** How long the lab's reboot command waits before it reboots, s. */
export const REBOOT_DELAY_S = 1;

export interface Marks { burst: number; watchEnd: number; attempts: { name: string; at: number; done: number; end: number; cleared: boolean }[] }
export interface Captures { sync: Frame[]; cable: (role: "switch1" | "switch2", host: 1 | 2 | 3) => Frame[] }

/** How far switch2's clock is behind switch1's, ms: both record the peer link, so the same frame gives it. */
function clockGap(sync1: Frame[], sync2: Frame[]): number {
	const once = (frames: Frame[]) => {
		const seen = new Map<string, number | null>();
		for (const { at, data } of frames) { const key = data.toString("latin1"); seen.set(key, seen.has(key) ? null : at); }
		return seen;
	};
	const there = once(sync2);
	const gaps = [...once(sync1)].flatMap(([key, at]) => { const other = there.get(key); return at === null || other === undefined || other === null ? [] : [at - other]; }).sort((a, b) => a - b);
	if (gaps.length < 10) throw new Error(`only ${gaps.length} peer-link frames are in both switches' captures`);
	return gaps[gaps.length >> 1] as number;
}

/** Every time is on the clock of switch1's captures. Each QEMU's captures have a clock of their own, up to a second
 *  behind the host's (../mlag-stp/stp.ts, calibrate()), so switch2's are moved to match. */
export function readCaptures(dir: string): Captures {
	const read = (role: string, ether: number) => {
		const file = readdirSync(dir).find(f => f.includes(`-${role}-ether${ether}-`));
		if (!file) throw new Error(`${dir}: no capture of ${role} ether${ether}`);
		return readPcap(readFileSync(join(dir, file)));
	};
	const syncOf = (role: string) => read(role, 2).filter(({ data }) => data.length >= 36 && data.readUInt16BE(12) === 0x88b5);
	const sync = syncOf("switch1");
	let gap: number | undefined;
	return {
		sync,
		cable: (role, host) => {
			if (role === "switch1") return read(role, host + 2);
			gap ??= clockGap(sync, syncOf("switch2"));
			const ahead = gap;
			return read(role, host + 2).map(({ at, data }) => ({ at: at + ahead, data }));
		},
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
/** Frames in 10 s, up to `now` on the host's clock. The window ends 1 s earlier, since the capture's clock runs up to that far behind. */
export function rateAt(sync: Frame[], now: number): number {
	return between(sync, now - 11_000, now - 1000).length;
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
	/** Over STORM in some 10 s after the burst's last frame. */
	stormed: boolean;
	/** From the burst to the watch's end: frames with a complete update for the burst's MAC, and those that hold it on two mlag-ids. */
	frames: { withMac: number; bothIds: number; firstBothMs: number | null };
	/** The first time one switch sent the MAC's opposite move before the peer had acknowledged its last one: s after
	 *  the burst's first frame, ms between the two, and whether they shared a frame. Null: every move was answered first. */
	overlap: { atS: number; gapMs: number; sameFrame: boolean } | null;
	/** The same in the watch's last 10 s, and the updates seen there per MAC and mlag-id. */
	lateFrames: { withMac: number; bothIds: number };
	lateUpdates: Record<string, number>;
	/** Pings per sender: in the 30 s before the burst, from its start to 1 s after its last frame, and from then to the watch's end. */
	pings: Record<"host1" | "host2", { before: Loss; during: Loss; after: Loss }>;
	/** The LACP system IDs each switch gave the hosts from the burst to the watch's end: the ones in use at the burst, then each
	 *  change, s after the burst's first frame. Absent in records from before --fallback. */
	systemIds?: Record<"switch1" | "switch2", { atS: number; host: number; id: string }[]>;
	/** The longest time a sender got no reply from the burst's start to the watch's end, ms (0: none lost). Absent as above. */
	longestGapMs?: Record<"host1" | "host2", number>;
	/** Each time the peers opened their TCP session again before anything was tried, s after the burst's first frame. */
	sessionResets: number[];
	/** The last sync frame that held the MAC on two mlag-ids before the watch's end, s after the burst's first frame. */
	lastBothS: number | null;
	/** What was tried on a storm, whether it still ran just before (`onStormAt`), the sync frames in the last 10 s of each
	 *  wait, and whether the session was reset in it. */
	attempts: { name: string; onStorm: boolean; seconds: number; lastRate: number; cleared: boolean; sessionReset: boolean }[];
}

function firstOverlap(sync: Frame[], mac: string, t0: number): Result["overlap"] {
	const lastMove = new Map<string, { id: number; at: number; frame: Frame }>();
	const answered = new Map<string, number>();
	for (const frame of sync) {
		const from = macAt(frame.data, 6);
		for (const { mlagId } of updatesIn(frame.data).filter(u => u.mac === mac)) {
			const last = lastMove.get(from);
			const peerAck = [...answered].find(([sender]) => sender !== from)?.[1] ?? 0;
			if (last && last.id !== mlagId && last.frame.data.readUInt32BE(20) >= peerAck) {
				return { atS: Number(((frame.at - t0) / 1000).toFixed(2)), gapMs: Number((frame.at - last.at).toFixed(2)), sameFrame: last.frame === frame };
			}
			lastMove.set(from, { id: mlagId, at: frame.at, frame });
		}
		answered.set(from, frame.data.readUInt32BE(24));
	}
	return null;
}

/** When the peers opened a TCP session: the ACK that completes a handshake. A SYN nobody answered opens nothing, and two peers that both sent one open one. */
export function openings(sync: Frame[]): number[] {
	const found: number[] = [];
	/** Per sender of a SYN, the sequence number it goes on from, and once it is answered the acknowledgement it owes. */
	const pending = new Map<string, { next: number; owes: number | null }>();
	for (const { at, data } of sync) {
		const from = macAt(data, 6);
		const seq = data.readUInt32BE(20);
		const ack = data.readUInt32BE(24);
		const flags = data[29] ?? 0;
		const [syn, rst, acks] = [flags & 0x02, flags & 0x04, flags & 0x10];
		const own = pending.get(from);
		// The frames go to a multicast address, so the peer is whoever else sent a SYN.
		const [peer, theirs] = [...pending].find(([sender]) => sender !== from) ?? [];
		if (rst) {
			// A reset ends the handshake it names, not one that follows a reset of the old session.
			if (own?.next === seq) pending.delete(from);
			// The peer's: it refuses the SYN, or takes back its own answer to it.
			if (peer && ((acks && theirs?.next === ack) || theirs?.owes === seq)) pending.delete(peer);
		} else if (syn && !acks) {
			// The same SYN again changes nothing; another one starts over.
			if (own?.next !== (seq + 1) >>> 0) pending.set(from, { next: (seq + 1) >>> 0, owes: null });
		} else if (syn) {
			if (theirs?.next === ack) theirs.owes = (seq + 1) >>> 0;
		} else if (acks && own && own.next === seq && own.owes === ack) {
			found.push(at);
			pending.clear();
		}
	}
	return found;
}

/** Whether the peers' session ended or a new one opened in [from, to). A storm can end there, and the new session opens only
 *  about 1 s after the reset, so the reset alone has to count. */
function sessionBroke(sync: Frame[], from: number, to: number): boolean {
	return between(sync, from, to).some(({ data }) => ((data[29] ?? 0) & 0x04) !== 0)
		|| openings(between(sync, from - 10_000, to)).some(at => at >= from);
}
/** Whether a storm runs at `now`, on the host's clock. "unclear": the last 10 s hold a storm's frames, but it stopped in them
 *  or the peers' session broke, so only a fresh reading tells whether it goes on. */
export function verdictAt(sync: Frame[], now: number): "running" | "quiet" | "unclear" {
	if (rateAt(sync, now) <= STORM) return "quiet";
	return sessionBroke(sync, now - 11_000, Number.POSITIVE_INFINITY) || !activeAt(sync, now - 1000) ? "unclear" : "running";
}
/** Whether an attempt was made on a running storm: one that still ran just before it could act, on a session that had held for
 *  10 s. `at` is its start on the capture's clock, up to 1 s late, so a storm is looked for 1 s earlier. */
export function onStormAt(sync: Frame[], at: number, delay: number): boolean {
	return activeAt(sync, at + delay - 1000) && !sessionBroke(sync, at - 10_000, at + delay);
}
/** At least a storm's rate in the second before `at`, on the capture's clock. */
const activeAt = (sync: Frame[], at: number) => between(sync, at - 1000, at).length > STORM / 10;

/** The system IDs in a switch's LACPDUs on one host cable: the one at `from`, then each change before `to`. LACPDUs from the host carry its own MAC. */
export function systemIds(frames: Frame[], hostMac: string, from: number, to: number): { at: number; id: string }[] {
	const seen: { at: number; id: string }[] = [];
	for (const { at, data } of frames) {
		if (at >= to || data.length < 60 || data.readUInt16BE(12) !== 0x8809 || data[14] !== 1) continue;
		const id = macAt(data, 20);
		if (id === hostMac || seen.at(-1)?.id === id) continue;
		if (at < from) seen.length = 0;
		seen.push({ at: Math.max(at, from), id });
	}
	return seen;
}

function loss(probes: PingProbe[], from: number, to: number): Loss {
	const inside = probes.filter(p => p.sent >= from && p.sent < to);
	return { sent: inside.length, lost: inside.filter(p => p.answered === null || p.answered - p.sent >= 1000).length };
}

/**
 * The longest time without a reply that a lost or missing ping shows, ms, cut off at `to` or where the
 * capture ended, at `captured`. A ping whose reply could still have come after that isn't lost.
 */
export function longestGap(probes: PingProbe[], from: number, to: number, captured: number): number {
	const end = Math.min(to, captured);
	const answer = (p: PingProbe) => p.answered !== null && p.answered - p.sent < 1000 ? p.answered : null;
	// `last` is the last reply; `alive` also moves on with a ping still waiting for one.
	let [last, alive, lost, longest] = [from, from, false, 0];
	for (const p of probes.filter(p => p.sent >= from && p.sent < end)) {
		const answered = answer(p);
		const pending = p.answered === null && captured - p.sent < 1000;
		lost ||= p.sent - alive > 1000 || (answered === null && !pending);
		alive = answered ?? p.sent;
		if (answered === null) continue;
		if (lost) longest = Math.max(longest, Math.min(answered, end) - last);
		[last, lost] = [answered, false];
	}
	return Math.round(lost || end - alive > 1000 ? Math.max(longest, end - last) : longest);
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
		return { before: loss(probes, t0 - 30_000, t0), during: loss(probes, t0, last.at + 1000), after: loss(probes, last.at + 1000, end), gapMs: longestGap(probes, t0, end, frames.at(-1)?.at ?? end), last: probes.findLast(p => p.sent < end)?.sent };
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
	const seconds = (at: number) => Number(((at - t0) / 1000).toFixed(1));
	const opened = openings(sync.filter(f => f.at >= t0));
	const tried = marks.attempts[0] ? onWire(marks.attempts[0].at) : Number.POSITIVE_INFINITY;
	const idsFrom = (role: "switch1" | "switch2") => ([1, 2, 3] as const).flatMap(host => systemIds(cable(role, host), `02:00:00:00:00:0${host}`, t0, end).map(({ at, id }) => ({ atS: Number(((at - t0) / 1000).toFixed(1)), host, id })));
	return {
		burst: { switch1: legs[0]?.length ?? 0, switch2: legs[1]?.length ?? 0, mac, seconds: Number(((last.at - t0) / 1000).toFixed(2)) },
		interleaved: { changes: changes.length, closestMs: changes.length ? Number(Math.min(...changes).toFixed(1)) : null },
		host1LastS: ping1.last === undefined ? null : Number(((ping1.last - last.at) / 1000).toFixed(1)),
		before: peak(sync, t0 - 30_000, t0),
		after: windows,
		at60: between(sync, last.at + 60_000, last.at + 70_000).length,
		atEnd: late.length,
		stormed: peak(sync, last.at, end) > STORM,
		frames: { withMac: all.length, bothIds: both.length, firstBothMs: both[0] ? Number((both[0].at - t0).toFixed(1)) : null },
		overlap: firstOverlap(after, mac, t0),
		lateFrames: { withMac: lateCarriers.length, bothIds: lateCarriers.filter(f => f.ids.size > 1).length },
		lateUpdates,
		pings: { host1: { before: ping1.before, during: ping1.during, after: ping1.after }, host2: { before: ping2.before, during: ping2.during, after: ping2.after } },
		systemIds: { switch1: idsFrom("switch1"), switch2: idsFrom("switch2") },
		longestGapMs: { host1: ping1.gapMs, host2: ping2.gapMs },
		sessionResets: opened.filter(at => at < tried).map(at => Math.round((at - t0) / 1000)),
		lastBothS: both.length ? seconds((both.at(-1) as { at: number }).at) : null,
		attempts: marks.attempts.map(a => ({ name: a.name, onStorm: onStormAt(sync, onWire(a.at), a.name.startsWith("reboot") ? REBOOT_DELAY_S * 1000 : 0), seconds: Math.round((a.end - a.at) / 1000), lastRate: between(sync, onWire(a.end) - 10_000, onWire(a.end)).length, cleared: a.cleared, sessionReset: opened.some(at => at >= onWire(a.at) && at < onWire(a.end)) })),
	};
}
