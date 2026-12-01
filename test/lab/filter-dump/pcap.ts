/**
 * Minimal libpcap reader for the filter-dump lab (#338). No tshark on the Windows runner,
 * so the probe classifies frames itself: enough Ethernet/IPv4/IPv6 to tell ICMP echo, TCP,
 * MNDP, LACP, LLDP and CDP apart. Research-only: pcap code for products belongs in
 * tikoci/tzsp-sniff.
 */

export interface PcapFrame {
	/** Capture time in ms since the epoch, from the record header. */
	tsMs: number;
	/** Bytes stored in the file (≤ maxlen). */
	inclLen: number;
	/** Bytes on the wire. */
	origLen: number;
	src: string;
	dst: string;
	kind: FrameKind;
	/** ICMP echo sequence, read little-endian: RouterOS's `/ping` writes its counter that way
	 *  and keeps one counter (and one identifier) across calls. Absent for other frames. */
	icmpSeq?: number;
	/** A hash of the stored bytes, to find the same frame in two captures of one NIC. */
	hash: string;
}

export type FrameKind =
	| "icmp-request"
	| "icmp-reply"
	| "icmp-other"
	| "tcp"
	| "udp"
	| "mndp"
	| "arp"
	| "lacp"
	| "slow-other"
	| "lldp"
	| "cdp"
	| "ipv6"
	| "other";

export interface PcapFile {
	linktype: number;
	snaplen: number;
	nanosecond: boolean;
	frames: PcapFrame[];
	/** Bytes after the last whole record (a record cut off by a kill, or 0). */
	trailingBytes: number;
}

const mac = (b: Uint8Array, at: number): string =>
	Array.from(b.subarray(at, at + 6), x => x.toString(16).padStart(2, "0")).join(":");

type Classified = { src: string; dst: string; kind: FrameKind; icmpSeq?: number };

function classify(b: Uint8Array): Classified {
	if (b.length < 14) return { src: "", dst: "", kind: "other" };
	const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
	const u8 = (at: number) => (at < b.length ? dv.getUint8(at) : -1);
	const u16 = (at: number) => (at + 1 < b.length ? dv.getUint16(at) : -1);
	const dst = mac(b, 0);
	const src = mac(b, 6);
	let off = 12;
	let type = u16(off);
	while (type === 0x8100) {
		off += 4;
		type = u16(off);
	}
	off += 2;
	if (type >= 0 && type < 0x600) {
		return { src, dst, kind: dst === "01:00:0c:cc:cc:cc" ? "cdp" : "other" };
	}
	switch (type) {
		case 0x0806:
			return { src, dst, kind: "arp" };
		case 0x86dd: {
			// No extension headers from RouterOS here; next header 17 is UDP at +40.
			if (u8(off + 6) === 17 && (u16(off + 40) === 5678 || u16(off + 42) === 5678)) return { src, dst, kind: "mndp" };
			return { src, dst, kind: "ipv6" };
		}
		case 0x88cc:
			return { src, dst, kind: "lldp" };
		case 0x8809:
			return { src, dst, kind: u8(off) === 0x01 ? "lacp" : "slow-other" };
		case 0x0800: {
			const l4 = off + (u8(off) & 0x0f) * 4;
			const proto = u8(off + 9);
			if (proto === 1) {
				const t = u8(l4);
				const icmpSeq = l4 + 7 < b.length ? dv.getUint16(l4 + 6, true) : undefined;
				const kind: FrameKind = t === 8 ? "icmp-request" : t === 0 ? "icmp-reply" : "icmp-other";
				return icmpSeq === undefined ? { src, dst, kind } : { src, dst, kind, icmpSeq };
			}
			if (proto === 6) return { src, dst, kind: "tcp" };
			if (proto === 17) {
				return { src, dst, kind: u16(l4) === 5678 || u16(l4 + 2) === 5678 ? "mndp" : "udp" };
			}
			return { src, dst, kind: "other" };
		}
		default:
			return { src, dst, kind: "other" };
	}
}

export function parsePcap(bytes: Uint8Array): PcapFile {
	if (bytes.length < 24) throw new Error(`pcap: ${bytes.length} bytes, shorter than the 24-byte global header`);
	const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const magicLE = dv.getUint32(0, true);
	let le: boolean;
	let nanosecond: boolean;
	if (magicLE === 0xa1b2c3d4 || magicLE === 0xa1b23c4d) {
		le = true;
		nanosecond = magicLE === 0xa1b23c4d;
	} else {
		const magicBE = dv.getUint32(0, false);
		if (magicBE !== 0xa1b2c3d4 && magicBE !== 0xa1b23c4d) {
			throw new Error(`pcap: bad magic 0x${magicLE.toString(16)}`);
		}
		le = false;
		nanosecond = magicBE === 0xa1b23c4d;
	}
	const snaplen = dv.getUint32(16, le);
	const linktype = dv.getUint32(20, le);
	const frames: PcapFrame[] = [];
	let at = 24;
	while (at + 16 <= bytes.length) {
		const sec = dv.getUint32(at, le);
		const frac = dv.getUint32(at + 4, le);
		const inclLen = dv.getUint32(at + 8, le);
		const origLen = dv.getUint32(at + 12, le);
		if (at + 16 + inclLen > bytes.length) break;
		const data = bytes.subarray(at + 16, at + 16 + inclLen);
		frames.push({
			tsMs: sec * 1000 + (nanosecond ? frac / 1e6 : frac / 1e3),
			inclLen,
			origLen,
			hash: Bun.hash(data).toString(16),
			...classify(data),
		});
		at += 16 + inclLen;
	}
	return { linktype, snaplen, nanosecond, frames, trailingBytes: bytes.length - at };
}

export async function readPcap(path: string): Promise<PcapFile> {
	return parsePcap(new Uint8Array(await Bun.file(path).arrayBuffer()));
}

/** Frame counts by kind, split by source MAC: `tx` = from `ownMac`, `rx` = from anyone else.
 *  That is direction only on a NIC that never receives its own frames back; an `mcast` member
 *  does (IP_MULTICAST_LOOP), so there `tx` counts its own frames in either direction. */
export function tally(frames: PcapFrame[], ownMac: string): Record<string, { tx: number; rx: number }> {
	const out: Record<string, { tx: number; rx: number }> = {};
	for (const f of frames) {
		const slot = out[f.kind] ?? { tx: 0, rx: 0 };
		out[f.kind] = slot;
		if (f.src === ownMac.toLowerCase()) slot.tx++;
		else slot.rx++;
	}
	return out;
}

export function between(frames: PcapFrame[], fromMs: number, toMs: number): PcapFrame[] {
	return frames.filter(f => f.tsMs >= fromMs && f.tsMs < toMs);
}
