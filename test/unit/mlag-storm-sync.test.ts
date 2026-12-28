import { describe, expect, test } from "bun:test";
import { openings } from "../lab/mlag-storm/sync.ts";

const A = "020000000101";
const B = "020000000202";
const [SYN, SYN_ACK, ACK] = [0x02, 0x12, 0x10];
/** A sync frame's headers. As on the wire, it goes to a multicast address, never to the peer's own. */
function frame(at: number, from: string, seq: number, ack: number, flags: number) {
	const data = Buffer.alloc(36);
	data.write(`0180c200000e${from}88b5`, "hex");
	data.writeUInt32BE(seq, 20);
	data.writeUInt32BE(ack, 24);
	data[29] = flags;
	return { at, data };
}

describe("mlag-storm: when the peers opened a TCP session", () => {
	test("a handshake opens one session, at its last ACK, also with the SYN or the SYN-ACK sent twice", () => {
		expect(openings([
			frame(1, A, 10, 0, SYN), frame(2, A, 10, 0, SYN), frame(3, B, 50, 11, SYN_ACK), frame(4, A, 11, 51, ACK),
			frame(5, B, 50, 11, SYN_ACK), frame(6, A, 11, 51, ACK),
		])).toEqual([4]);
	});
	test("SYNs from both peers open one session", () => {
		expect(openings([frame(1, A, 10, 0, SYN), frame(2, B, 90, 0, SYN), frame(3, B, 50, 11, SYN_ACK), frame(4, A, 11, 51, ACK)])).toEqual([4]);
		expect(openings([
			frame(1, A, 10, 0, SYN), frame(2, B, 50, 0, SYN), frame(3, A, 10, 51, SYN_ACK), frame(4, B, 50, 11, SYN_ACK),
			frame(5, A, 11, 51, ACK), frame(6, B, 51, 11, ACK),
		])).toEqual([5]);
	});
	test("an unanswered SYN opens nothing and doesn't hide the next one", () => {
		expect(openings([frame(1, A, 10, 0, SYN), frame(2, B, 9, 8, ACK)])).toEqual([]);
		expect(openings([frame(1, A, 10, 0, SYN), frame(6, A, 30, 0, SYN), frame(7, B, 50, 31, SYN_ACK), frame(8, A, 31, 51, ACK)])).toEqual([8]);
	});
	test("a SYN-ACK that is never acknowledged opens nothing", () => {
		expect(openings([frame(1, A, 10, 0, SYN), frame(2, B, 50, 11, SYN_ACK)])).toEqual([]);
	});
	test("two sessions, either peer first, across a sequence wrap", () => {
		expect(openings([
			frame(1, A, 0xffffffff, 0, SYN), frame(2, B, 50, 0, SYN_ACK), frame(3, A, 0, 51, ACK),
			frame(9, B, 70, 0, SYN), frame(10, A, 80, 71, SYN_ACK), frame(11, B, 71, 81, ACK),
		])).toEqual([3, 11]);
	});
});
