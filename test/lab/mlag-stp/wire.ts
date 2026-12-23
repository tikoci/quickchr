/**
 * Reads the mlag-stp lab's captures: ping streams from the ICMP frames, and what each switch's
 * BPDUs said. Times are ms on the host's clock once readPcap() is given the capture's offset
 * (stp.ts's calibrate()).
 */
export interface Frame { at: number; data: Buffer }

/** A classic pcap file, which may still be written to: a partial last record is dropped.
 *  `offset` (ms) is added to every time. */
export function readPcap(file: Buffer, offset = 0): Frame[] {
	const frames: Frame[] = [];
	if (file.length < 24) return frames;
	if (file.readUInt32LE(0) !== 0xa1b2c3d4) throw new Error("not a little-endian microsecond pcap");
	for (let at = 24; at + 16 <= file.length;) {
		const length = file.readUInt32LE(at + 8);
		if (at + 16 + length > file.length) break;
		frames.push({ at: file.readUInt32LE(at) * 1000 + file.readUInt32LE(at + 4) / 1000 + offset, data: file.subarray(at + 16, at + 16 + length) });
		at += 16 + length;
	}
	return frames;
}

/** When the first ARP request for `address` was seen, or null. */
export function firstArpFor(frames: Frame[], address: string): number | null {
	const target = Buffer.from(address.split(".").map(Number));
	return frames.find(({ data }) => data.length >= 42 && data.readUInt16BE(12) === 0x0806 && data.readUInt16BE(20) === 1 && data.subarray(38, 42).equals(target))?.at ?? null;
}

export interface PingProbe { sent: number; answered: number | null }

/** Echo requests by source address, each with the time of its reply (same ID and sequence). */
export function icmpStreams(frames: Frame[]): { stream: string; probes: PingProbe[] }[] {
	const streams = new Map<string, PingProbe[]>();
	const open = new Map<string, PingProbe>();
	for (const { at, data } of frames) {
		if (data.length < 42 || data.readUInt16BE(12) !== 0x0800 || data[23] !== 1) continue;
		const icmp = 14 + ((data[14] ?? 0) & 0xf) * 4;
		if (data.length < icmp + 8) continue;
		const ip = (offset: number) => [...data.subarray(offset, offset + 4)].join(".");
		const tag = data.readUInt32BE(icmp + 4);
		if (data[icmp] === 8) {
			const key = `${ip(26)} ${tag}`;
			// The same request seen twice is a looped or duplicated frame, not a new probe, answered or not.
			if (at - (open.get(key)?.sent ?? Number.NEGATIVE_INFINITY) < 1000) continue;
			const probe: PingProbe = { sent: at, answered: null };
			open.set(key, probe);
			const list = streams.get(ip(26)) ?? [];
			list.push(probe);
			streams.set(ip(26), list);
		} else if (data[icmp] === 0) {
			const probe = open.get(`${ip(30)} ${tag}`);
			if (probe && probe.answered === null) probe.answered = at;
		}
	}
	return [...streams].map(([stream, probes]) => ({ stream, probes })).sort((a, b) => a.stream.localeCompare(b.stream));
}

/** A stretch without a reply: from the last reply before it to the first after it (null: still down), ms from the origin. */
export interface Gap { from: number; to: number | null; ms: number }

/** A probe counts as lost when no reply came within a second. A single lost probe is a gap of about 0.2 s. */
export function gapsOf(probes: PingProbe[], started: number, ended: number): { gaps: Gap[]; sent: number; lost: number; upAtEnd: boolean } {
	const answered = (p: PingProbe) => p.answered !== null && p.answered - p.sent < 1000;
	// An unanswered probe sent in the window's last second may still get its reply: not judged.
	const inside = probes.filter(p => p.sent >= started - 1000 && p.sent < (answered(p) ? ended : ended - 1000));
	const gaps: Gap[] = [];
	// A stream whose first probe comes late was down until then.
	let last = inside[0] && answered(inside[0]) && inside[0].sent - started <= 1000 ? inside[0].answered as number : started;
	let lost = 0;
	let open = false;
	for (const p of inside) {
		// RouterOS sends no request while it can't resolve ARP, and a port that is down captures
		// none, so an outage can also show as missing requests.
		if (p.sent - last > 1000) open = true;
		if (!answered(p)) { open = true; if (p.sent >= started) lost++; continue; }
		// The second before the fault is there for a gap that crosses it, not for one that ended before it.
		if (open && (p.answered as number) >= started) gaps.push({ from: Math.round(last - started), to: Math.round((p.answered as number) - started), ms: Math.round((p.answered as number) - last) });
		last = p.answered as number;
		open = false;
	}
	const down = open || inside.length === 0 || ended - last > 3000;
	if (down) gaps.push({ from: Math.round(last - started), to: null, ms: Math.round(ended - last) });
	return { gaps, sent: inside.filter(p => p.sent >= started).length, lost, upAtEnd: !down };
}

/** A run of BPDUs on one cable that say the same thing. */
export interface Bpdu {
	from: number;
	to: number;
	count: number;
	/** The longest time between two BPDUs of this sender on this cable, up to the end of this run. */
	silence: number;
	root: string;
	bridge: string;
	port: string;
	cost: number;
	role: string;
	flags: string;
}

const id = (data: Buffer, at: number) => `0x${data.subarray(at, at + 2).toString("hex").toUpperCase()}.${[...data.subarray(at + 2, at + 8)].map(b => b.toString(16).padStart(2, "0").toUpperCase()).join(":")}`;

/** 802.3 length, LLC 42 42 03, protocol 0, version, type 2 (RST) or 0 (configuration). */
const isBpdu = (data: Buffer) => data.length >= 52 && data.readUInt16BE(12) <= 1500 && data[14] === 0x42 && data[15] === 0x42 && (data[20] === 2 || data[20] === 0);

/** The longest time (ms) in the window with no BPDU on any of `cables` from a bridge other than `own`.
 *  Counts from the last one before the window, and up to its end. */
export function bpduSilence(cables: Frame[][], own: string, started: number, ended: number): number {
	const sends = cables.flat().filter(({ at, data }) => at <= ended && isBpdu(data) && id(data, 34) !== own).map(f => f.at).sort((a, b) => a - b);
	const before = sends.findLast(at => at < started) ?? started;
	const times = [before, ...sends.filter(at => at >= started), ended];
	return Math.round(Math.max(...times.slice(1).map((at, i) => at - (times[i] as number))));
}

/** Every (R)STP BPDU on a cable in the window, consecutive equal ones of one sending bridge folded together. */
export function bpduTimeline(frames: Frame[], started: number, ended: number): Bpdu[] {
	const runs: Bpdu[] = [];
	const lastOf = new Map<string, { run: Bpdu; at: number }>();
	for (const { at, data } of frames) {
		if (at < started - 5000 || at > ended || !isBpdu(data)) continue;
		const bits = data[21] ?? 0;
		const flags = [[0x01, "tc"], [0x02, "proposal"], [0x10, "learning"], [0x20, "forwarding"], [0x40, "agreement"]]
			.filter(([bit]) => bits & (bit as number)).map(([, name]) => name).join(",");
		const role = ["unknown", "alternate/backup", "root", "designated"][(bits >> 2) & 3] as string;
		const said = { root: id(data, 22), cost: data.readUInt32BE(30), bridge: id(data, 34), port: `0x${data.readUInt16BE(42).toString(16).padStart(4, "0")}`, role, flags };
		const ms = Math.round(at - started);
		const sender = data.subarray(6, 12).toString("hex");
		const last = lastOf.get(sender);
		const silence = last ? Math.round(at - last.at) : 0;
		if (last && last.run.root === said.root && last.run.bridge === said.bridge && last.run.port === said.port && last.run.cost === said.cost && last.run.role === said.role && last.run.flags === said.flags) {
			last.run.to = ms;
			last.run.count++;
			last.run.silence = Math.max(last.run.silence, silence);
			last.at = at;
		} else {
			const run: Bpdu = { from: ms, to: ms, count: 1, silence, ...said };
			runs.push(run);
			lastOf.set(sender, { run, at });
		}
	}
	return runs;
}
