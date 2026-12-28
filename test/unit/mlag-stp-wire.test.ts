import { describe, expect, test } from "bun:test";
import { bpduSilence, bpduTimeline, firstArpFor, icmpStreams } from "../lab/mlag-stp/wire.ts";

// Captured between two 7.26rc4 CHRs in one MSTP region ("lab", revision 1, VLAN 10 in MSTI 1, VLAN
// 20 in MSTI 2). A is the root of the CIST and of MSTI 1, B of MSTI 2.
const A = "0x1000.02:7A:9C:99:D5:46";
const B = "0x8000.02:10:72:92:9B:83";
const REGION = `6c6162${"00".repeat(29)}00019357ebb7a8d74dd5fef4f2bab50531aa`;
const FROM_A = `0180c2000000027a9c99d5460089424203000003023d1000027a9c99d546000000001000027a9c99d54680010000140002000f0000006000${REGION}000000001000027a9c99d546143d1001027a9c99d54600000000108014791002021072929b8300004e20808013`;
const FROM_B = `0180c2000000021072929b83008942420300000302791000027a9c99d546000000001000027a9c99d54680010000140002000f0000006000${REGION}00004e208000021072929b8313791001027a9c99d54600004e208080133d1002021072929b8300000000108014`;
/** An RSTP root port's BPDU, laid out by the standard: B's, with A as root. */
const RSTP_FROM_B = "0180c2000000021072929b83002742420300000202781000027a9c99d54600004e208000021072929b8380010100140002000f0000";
const at = (ms: number, hex: string) => ({ at: ms, data: Buffer.from(hex.padEnd(120, "0"), "hex") });

describe("mlag-stp: who sent a BPDU", () => {
	test("an MSTP BPDU's sender is its CIST bridge ID, not the regional root an RSTP one has there", () => {
		const [a, b] = [bpduTimeline([at(0, FROM_A)], 0, 10), bpduTimeline([at(0, FROM_B)], 0, 10)];
		expect([a[0]?.bridge, a[0]?.root, a[0]?.role]).toEqual([A, A, "designated"]);
		expect([b[0]?.bridge, b[0]?.root, b[0]?.role, b[0]?.flags]).toEqual([B, A, "root", "tc,learning,forwarding,agreement"]);
		expect(b[0]?.mstp).toEqual({
			region: "lab/1/9357ebb7a8d74dd5fef4f2bab50531aa", regionalRoot: A, internalCost: 20000,
			mstis: [
				{ id: 1, root: "0x1001.02:7A:9C:99:D5:46", cost: 20000, role: "root", flags: "tc,learning,forwarding,agreement" },
				{ id: 2, root: "0x1002.02:10:72:92:9B:83", cost: 0, role: "designated", flags: "tc,learning,forwarding" },
			],
		});
	});
	test("RSTP is read as before", () => {
		const [b] = bpduTimeline([at(0, RSTP_FROM_B)], 0, 10);
		expect([b?.bridge, b?.root, b?.cost, b?.port, b?.role, b?.mstp]).toEqual([B, A, 20000, "0x8001", "root", undefined]);
	});
	test("the silence leaves out only the bridge's own BPDUs", () => {
		const cable = [at(1000, FROM_A), at(1100, FROM_B), at(3000, FROM_A), at(3100, FROM_B), at(9000, FROM_A)];
		expect(bpduSilence([cable], B, 0, 10_000)).toBe(6000);
		expect(bpduSilence([cable], A, 0, 10_000)).toBe(6900);
	});
	test("a change in one MSTI alone ends a run", () => {
		const changed = FROM_A.replace("791002021072929b83", "7d1002021072929b83");
		expect(bpduTimeline([at(0, FROM_A), at(2000, FROM_A), at(4000, changed)], 0, 5000).map(r => r.count)).toEqual([2, 1]);
	});
});

test("mlag-stp: pings and ARP requests are read through a VLAN tag", () => {
	const macs = "020000000001020000000002";
	const ip = (type: string, from: string, to: string) => `4500001c000000004001 0000${from}${to}${type}0000000001 0001`.replaceAll(" ", "");
	const [one, two] = ["0a000b01", "0a000b02"];
	const frames = (tag: string) => [at(0, `${macs}${tag}0800${ip("08", two, one)}`), at(5, `${macs}${tag}0800${ip("00", one, two)}`)];
	const expected = [{ stream: "10.0.11.2", probes: [{ sent: 0, answered: 5 }] }];
	expect(icmpStreams(frames(""))).toEqual(expected);
	expect(icmpStreams(frames("8100000a"))).toEqual(expected);
	const arp = `${macs}8100000a08060001080006040001${"020000000002"}${two}${"000000000000"}0a000bc9`;
	expect(firstArpFor([at(7, arp)], "10.0.11.201")).toBe(7);
});
