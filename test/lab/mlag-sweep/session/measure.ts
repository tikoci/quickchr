/**
 * Reads a session.ts run's captures. Each QEMU stamps its captures with a clock of its own, up to a
 * second behind the host's (../../mlag-stp/stp.ts, calibrate()), so everything is put on the host's
 * clock: host1 by the marker ARP requests, the others by the frames both ends of a cable recorded.
 * Times in a Result are ms from the reboot request.
 *
 *   bun run test/lab/mlag-sweep/session/measure.ts <run dir>...   reads the captures again and rewrites each mlag.json
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { firstArpFor, gapsOf, icmpStreams, readPcap, untag, type Frame, type PingProbe } from "../../mlag-stp/wire.ts";
import { openings } from "../../mlag-storm/sync.ts";

/** Addresses nobody has. */
export const MARKERS = [201, 202, 203, 204, 205].map(n => `10.0.10.${n}`);
/** host1's addresses that ping host2: its bond's, then the macvlans'. ../loops.py knows them too. */
export const SOURCES = ["10.0.10.1", "10.0.10.4", "10.0.10.5", "10.0.10.6"];
/** One of host1's ping streams to host2. */
export interface Stream {
	source: string;
	/** The cables its pings and their replies took in the 3 s before the request, in CABLES' order. */
	requests: string; replies: string;
	/** Whether either crossed switch-a2. */
	crossesA2: boolean;
	gaps: { from: number; to: number | null; ms: number }[];
	/** Lost pings by which message went missing and every cable it was seen on. `from` and `to` are when the pings were sent;
	 *  a group ends at allBackMs(), so each is wholly before or after that. */
	lost: { what: "request" | "reply"; seenOn: string; pings: number; from: number; to: number }[];
}
export interface Change { at: number; value: string }
/** Looped frames of one kind, none more than FOLD_MS after the last: `via` is the switch that sent the copy back to its sender. */
export interface Loop { from: number; to: number; frames: number; host: string; kind: "back at sender" | "twice at a host"; via: string | null }
const FOLD_MS = 350;
/** A bond member as its LACPDUs show it: the sender's system ID and whether it collects and distributes. */
export interface Lacp { ms: number; id: string; state: string }
export interface Result {
	/** When the pair's TCP session opened (its handshake on the peer link). */
	sessionOpenMs: number[];
	/** How long the peer link was up with switch-a2's port open and no session: [from, to]. Equal when the session was there first. */
	noSessionMs: [number, number | null] | null;
	/** What switch-a2 and host1 said to each other on their cable, each change. */
	lacp: { switchA2: Lacp[]; host1: Lacp[] };
	/** Every looped frame ../loops.py counts. */
	loops: Loop[];
	/** Of each flood stream, the pings that reached the wire in the step. */
	flood: { broadcast: number; unknownUnicast: number };
	/** Every ping stream from host1 to host2. Absent before the macvlans were added. */
	streams?: Stream[];
	/** host1's pings to host2 from its bond: every stretch without a reply. */
	gaps: { from: number; to: number | null; ms: number }[];
}
export interface Step {
	name: string; kind: string; startedAt: string; windowMs: number; settled: boolean; recovered: boolean;
	/** From the request: the guest's reset, the peer link's cut and return, and each port's opening by RouterOS. */
	resetMs: number | null; peerDownMs: number | null; peerUpMs: number | null; portsMs: Record<string, number>;
	/** When each cable that was cut came back, by switch-a2's port. Absent in the first records, which had one ping stream. */
	cablesUpMs?: Record<string, number>;
	/** held: when switch-a1 could hear its peer again. */
	heldUntilMs?: number;
	/** mlag-state, read every 250 ms. */
	mlag: Record<string, Change[]>;
	result?: Result;
}
export interface Record_ {
	schema: 1; example: string; outcome: string; error?: string; startedAt: string; host: string; routeros: string;
	options: { version: string; twoPair: true; flood: true; lacpStrict: boolean; lacpFallback: boolean; noLacpFallback: boolean; mlagInitDelaySeconds: null };
	markers: { address: string; at: number }[]; steps: Step[];
}

/** How far `other` is behind `reference`, ms, from the frames that are once in both. */
export function clockShift(reference: Frame[], other: Frame[]): number {
	const once = (frames: Frame[]) => {
		const seen = new Map<string, number | null>();
		for (const { at, data } of frames) { const key = data.toString("latin1"); seen.set(key, seen.has(key) ? null : at); }
		return seen;
	};
	const there = once(other);
	const shifts = [...once(reference)].flatMap(([key, at]) => { const o = there.get(key); return at === null || o === undefined || o === null ? [] : [at - o]; }).sort((a, b) => a - b);
	if (shifts.length < 10) throw new Error(`only ${shifts.length} frames are in both captures of a cable`);
	return shifts[shifts.length >> 1] as number;
}

const mac = (data: Buffer, at: number) => [...data.subarray(at, at + 6)].map(b => b.toString(16).padStart(2, "0")).join(":");
const isPing = (data: Buffer) => data.length >= 42 && data.readUInt16BE(12) === 0x0800 && data[23] === 1;
function lacpFrom(frames: Frame[], isSender: (systemId: string) => boolean): Lacp[] {
	const said: Lacp[] = [];
	for (const { at, data } of frames) {
		if (data.length < 60 || data.readUInt16BE(12) !== 0x8809 || data[14] !== 1 || !isSender(mac(data, 20))) continue;
		const bits = data[32] ?? 0;
		const state = [[0x08, "S"], [0x10, "C"], [0x20, "D"]].map(([bit, name]) => bits & (bit as number) ? name : "-").join("");
		const id = mac(data, 20);
		if (said.at(-1)?.id !== id || said.at(-1)?.state !== state) said.push({ ms: at, id, state });
	}
	return said;
}

function fold(loops: Loop[]): Loop[] {
	const folded: Loop[] = [];
	for (const l of loops) {
		const last = folded.findLast(f => f.host === l.host && f.kind === l.kind && f.via === l.via);
		if (last && l.from - last.to <= FOLD_MS) { last.to = l.to; last.frames++; } else folded.push(l);
	}
	return folded;
}

/** When switch-a2 had all its ports open and every cut cable back, or null. `noSessionMs` starts at the peer link's alone. */
export const allBackMs = (s: Step): number | null => Object.keys(s.portsMs).length < 3 ? null : Math.max(...Object.values(s.portsMs), ...Object.values(s.cablesUpMs ?? {}));
/** Where each cable is captured, in the order a ping from host1 meets them. */
const CABLES = [["h1-a1", "host1", 2], ["h1-a2", "host1", 3], ["peer-a", "switch-a1", 2], ["ab1", "switch-b1", 3], ["ab2", "switch-b2", 3], ["peer-b", "switch-b1", 2], ["h2-b1", "host2", 2], ["h2-b2", "host2", 3]] as const;
const isLost = (p: PingProbe) => p.answered === null || p.answered - p.sent >= 1000;
/** Every cable each ping between host1 and host2 was seen on, by source address, ICMP type and ICMP tag. */
function sightings(read: (role: string, ether: number) => Frame[]): (source: string, type: 0 | 8, tag: number) => string[] {
	const seen = new Map<string, Set<string>>();
	for (const [cable, role, ether] of CABLES) for (const { data: raw } of read(role, ether)) {
		const data = untag(raw);
		if (!isPing(data) || (data[33] !== 2 && data[29] !== 2)) continue;
		const type = data[34] as number;
		const key = `10.0.10.${type === 8 ? data[29] : data[33]} ${type} ${data.readUInt32BE(38)}`;
		seen.set(key, (seen.get(key) ?? new Set()).add(cable));
	}
	return (source, type, tag) => [...seen.get(`${source} ${type} ${tag}`) ?? []];
}

interface LoopEvents { events: { t: number; host: "host1" | "host2"; kind: Loop["kind"]; what: string; returnedVia: string | null }[] }

async function measure(dir: string, record: Record_): Promise<Result[]> {
	const files = readdirSync(join(dir, "pcap"));
	const read = (role: string, ether: number, shift = 0) => {
		// A boot that quickchr had to retry leaves the failed attempt's captures too: the last one, by the time in its name.
		const file = files.filter(f => f.includes(`-${role}-ether${ether}-`)).sort().at(-1);
		if (!file) throw new Error(`${dir}: no capture of ${role} ether${ether}`);
		return readPcap(readFileSync(join(dir, "pcap", file)), shift);
	};
	const raw1 = read("host1", 2).concat(read("host1", 3));
	const marks = record.markers.flatMap(({ address, at }) => { const seen = firstArpFor(raw1, address); return seen === null ? [] : [at - seen]; });
	if (marks.length < 3) throw new Error(`only ${marks.length} clock markers in host1's captures`);
	const host1Shift = Math.max(...marks);
	const toA1 = read("host1", 2, host1Shift);
	const toA2 = read("host1", 3, host1Shift);
	const a1Shift = clockShift(toA1, read("switch-a1", 4));
	const b1Shift = clockShift(read("switch-a1", 3, a1Shift), read("switch-b1", 3));
	const host2Shift = clockShift(read("switch-b1", 4, b1Shift), read("host2", 2));
	const sync = read("switch-a1", 2, a1Shift).filter(({ data }) => data.length >= 36 && data.readUInt16BE(12) === 0x88b5);
	const opened = openings(sync);

	const counted = Bun.spawnSync(["python3", "-I", join(import.meta.dir, "../loops.py"), "--json", dir]);
	if (!counted.success) throw new Error(`loops.py: ${counted.stderr}`);
	const { events } = JSON.parse(counted.stdout.toString()) as LoopEvents;
	const looped = events.map(e => ({ at: e.t * 1000 + (e.host === "host1" ? host1Shift : host2Shift), e })).sort((a, b) => a.at - b.at);

	// host1 and switch-a2 name themselves in their LACPDUs: host1's actor system ID is its bond's MAC.
	const bond = toA1.find(({ data }) => isPing(data) && data[29] === 1)?.data.subarray(6, 12);
	if (!bond) throw new Error("host1 sent no ping");
	const [fromHost1, fromA2] = [lacpFrom(toA2, id => id === mac(bond, 0)), lacpFrom(toA2, id => id !== mac(bond, 0))];
	const both = toA1.concat(toA2).sort((a, b) => a.at - b.at);
	const flooded = (target: number) => {
		const seen = new Set<string>();
		return both.filter(({ data }) => {
			if (!isPing(data) || data[34] !== 8 || data[33] !== target) return false;
			const key = data.toString("latin1");
			return !seen.has(key) && !!seen.add(key);
		});
	};
	const [broadcast, unknown] = [flooded(255), flooded(99)];
	// icmpStreams() groups by source only, so it gets the frames to and from host2 alone.
	const pings = icmpStreams(both.filter(({ data }) => isPing(data) && (data[33] === 2 || data[29] === 2)));
	const probesOf = (source: string) => pings.find(p => p.stream === source)?.probes ?? [];
	const seen = sightings(read);
	const tags = new Map(both.filter(({ data }) => isPing(data) && data[34] === 8 && data[33] === 2).map(({ at, data }) => [`10.0.10.${data[29]} ${at}`, data.readUInt32BE(38)]));
	const seenOn = (source: string, type: 0 | 8, p: PingProbe) => seen(source, type, tags.get(`${source} ${p.sent}`) as number);
	const streamOf = (source: string, t0: number, end: number, up: number | null): Stream => {
		const probes = probesOf(source);
		const before = probes.filter(p => p.sent >= t0 - 3000 && p.sent < t0 - 100 && !isLost(p));
		if (before.length < 20) throw new Error(`${source}: only ${before.length} answered pings in the 3 s before a step`);
		const path = (type: 0 | 8) => [...new Set(before.map(p => seenOn(source, type, p).join(" ")))].join(" or ");
		const [requests, replies] = [path(8), path(0)];
		const lost: Stream["lost"] = [];
		for (const p of probes.filter(p => p.sent >= t0 && p.sent < end - 1000 && isLost(p))) {
			const reply = seenOn(source, 0, p);
			const [what, where] = reply.length > 0 ? ["reply" as const, reply.join(" ")] : ["request" as const, seenOn(source, 8, p).join(" ")];
			const at = Math.round(p.sent - t0);
			const same = lost.findLast(l => l.what === what && l.seenOn === where);
			if (same && at - same.to < 1000 && (up === null || same.from >= up || at < up)) { same.pings++; same.to = at; } else lost.push({ what, seenOn: where, pings: 1, from: at, to: at });
		}
		return { source, requests, replies, crossesA2: /h1-a2|ab2/.test(`${requests} ${replies}`), gaps: gapsOf(probes, t0, end).gaps, lost };
	};

	return record.steps.map(s => {
		const t0 = Date.parse(s.startedAt);
		const end = t0 + s.windowMs;
		const inside = (at: number) => at >= t0 && at <= end;
		const ms = (at: number) => Math.round(at - t0);
		// The state at the request, then the changes.
		const during = (list: Lacp[]) => [...list.filter(l => l.ms < t0).slice(-1), ...list.filter(l => inside(l.ms))].map(l => ({ ...l, ms: ms(l.ms) }));
		const sessionOpenMs = opened.filter(inside).map(ms);
		const opening = sessionOpenMs.find(at => at >= (s.resetMs ?? 0));
		const up = s.portsMs.ether2 === undefined ? null : Math.max(s.portsMs.ether2, s.peerUpMs ?? 0);
		return {
			sessionOpenMs,
			noSessionMs: up === null ? null : [up, opening === undefined ? null : Math.max(up, opening)] as [number, number | null],
			lacp: { switchA2: during(fromA2), host1: during(fromHost1) },
			loops: fold(looped.filter(l => inside(l.at)).map(({ at, e }) => ({ from: ms(at), to: ms(at), frames: 1, host: e.host, kind: e.kind, via: e.returnedVia }))),
			flood: { broadcast: broadcast.filter(f => inside(f.at)).length, unknownUnicast: unknown.filter(f => inside(f.at)).length },
			...(s.cablesUpMs ? { streams: SOURCES.map(source => streamOf(source, t0, end, allBackMs(s))) } : {}),
			gaps: gapsOf(probesOf("10.0.10.1"), t0, end).gaps,
		};
	});
}

/** Puts each step's result in the record; the record is saved by the caller. */
export async function addResults(dir: string, record: Record_): Promise<void> {
	for (const [i, result] of (await measure(dir, record)).entries()) {
		const step = record.steps[i] as Step;
		step.result = result;
		step.recovered = (result.streams ?? [result]).every(s => s.gaps.every(g => g.to !== null));
	}
}

if (import.meta.main) for (const dir of process.argv.slice(2)) {
	const file = join(dir, "mlag.json");
	const record = JSON.parse(readFileSync(file, "utf8")) as Record_;
	await addResults(dir, record);
	writeFileSync(file, `${JSON.stringify(record, null, "\t")}\n`);
}
