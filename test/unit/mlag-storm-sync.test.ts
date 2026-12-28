import { describe, expect, test } from "bun:test";
import { longestGap, onStormAt, openings, verdictAt } from "../lab/mlag-storm/sync.ts";

const A = "020000000101";
const B = "020000000202";
const [SYN, SYN_ACK, ACK, RST, RST_ACK] = [0x02, 0x12, 0x10, 0x04, 0x14];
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
	test("only the ACK that continues the handshake completes it", () => {
		const asked = [frame(1, A, 10, 0, SYN), frame(2, B, 50, 11, SYN_ACK)];
		expect(openings([...asked, frame(3, A, 999, 51, ACK), frame(4, A, 11, 40, ACK)])).toEqual([]);
		expect(openings([...asked, frame(3, A, 11, 51, RST_ACK), frame(4, A, 11, 51, ACK)])).toEqual([]);
		expect(openings([frame(1, A, 10, 0, SYN), frame(2, B, 0, 11, RST_ACK), frame(3, B, 50, 11, SYN_ACK), frame(4, A, 11, 51, ACK)])).toEqual([]);
		expect(openings([...asked, frame(3, B, 51, 0, RST), frame(4, A, 11, 51, ACK)])).toEqual([]);
	});
	test("a reset of the old session leaves the new handshake alone", () => {
		expect(openings([frame(1, A, 10, 0, SYN), frame(2, A, 7000, 0, RST), frame(3, B, 50, 11, SYN_ACK), frame(4, A, 11, 51, ACK)])).toEqual([4]);
	});
	test("a new SYN drops the answer to the one before it", () => {
		expect(openings([frame(1, A, 10, 0, SYN), frame(2, B, 50, 11, SYN_ACK), frame(3, A, 30, 0, SYN), frame(4, A, 11, 51, ACK)])).toEqual([]);
	});
});

describe("mlag-storm: whether a storm still runs", () => {
	const now = 100_000;
	/** 100 frames a second from `from` to `to`, both before `now`, ms. */
	const storm = (from: number, to: number) => Array.from({ length: (from - to) / 10 }, (_, i) => frame(now - from + i * 10, A, 7, 7, ACK));
	const reopening = (ago: number) => [frame(now - ago, A, 10, 0, SYN), frame(now - ago + 1, B, 50, 11, SYN_ACK), frame(now - ago + 2, A, 11, 51, ACK)];
	test("running up to now, or quiet", () => {
		expect(verdictAt(storm(20_000, 0), now)).toBe("running");
		expect(verdictAt(storm(40_000, 12_000), now)).toBe("quiet");
	});
	test("unclear when it stopped inside the reading, and quiet 10 s later", () => {
		expect(verdictAt(storm(20_000, 4000), now)).toBe("unclear");
		expect(verdictAt(storm(20_000, 4000), now + 10_000)).toBe("quiet");
	});
	test("unclear when the peers opened a session inside the reading, however busy the link", () => {
		expect(verdictAt([...storm(20_000, 3000), ...reopening(3000), ...storm(2990, 0)], now)).toBe("unclear");
		expect(verdictAt([...storm(20_000, 15_000), ...reopening(15_000), ...storm(14_990, 0)], now)).toBe("running");
	});
	test("unclear from the reset on, though the new session opens only 1 s later", () => {
		// As captured: the storm stops at the reset, and the last second read still holds its frames.
		for (const ago of [0, 100, 900, 1500, 10_900]) {
			const sync = [...storm(20_000, ago), frame(now - ago, A, 7000, 0, RST)];
			expect([ago, verdictAt(sync, now)]).toEqual([ago, ago > 10_000 ? "quiet" : "unclear"]);
			expect(verdictAt(sync, now + 10_000)).toBe("quiet");
		}
		expect(verdictAt([...storm(20_000, 900), frame(now - 900, A, 7000, 0, RST), ...storm(890, 0)], now)).toBe("unclear");
		expect(verdictAt([...storm(20_000, 900), frame(now - 900, A, 7000, 0, RST), ...storm(890, -10_200)], now + 10_200)).toBe("running");
	});
	test("an attempt counts only on a storm whose session held until it could act", () => {
		const reset = (ago: number) => [...storm(20_000, ago), frame(now - ago, A, 7000, 0, RST)];
		expect(onStormAt(storm(20_000, 0), now, 0)).toBe(true);
		expect(onStormAt(reset(900), now, 0)).toBe(false);
		// A reboot acts 1 s after it is asked for. One that did clear the storm resets the session only seconds later.
		expect(onStormAt(reset(-500), now, 1000)).toBe(false);
		expect(onStormAt(reset(-5000), now, 1000)).toBe(true);
		// Stopped without a reset.
		expect(onStormAt(storm(20_000, 3000), now, 0)).toBe(false);
	});
});

describe("mlag-storm: the longest time without a reply", () => {
	const every100 = (from: number, to: number, lost: (at: number) => boolean) =>
		Array.from({ length: (to - from) / 100 }, (_, i) => from + i * 100).map(sent => ({ sent, answered: lost(sent) ? null : sent + 1 }));
	test("nothing lost is no gap", () => expect(longestGap(every100(0, 5000, () => false), 0, 5000, 9000)).toBe(0));
	test("it runs from the last reply to the next", () => expect(longestGap(every100(0, 5000, at => at === 2000 || at === 2100), 0, 5000, 9000)).toBe(300));
	test("a loss at the end counts, up to the end", () => expect(longestGap(every100(0, 5000, at => at >= 4500), 0, 5000, 9000)).toBe(599));
	test("so does a stream that stops being sent", () => expect(longestGap(every100(0, 2000, () => false), 0, 5000, 9000)).toBe(3099));
	test("a stream that stops, then a ping still waiting, counts the stop", () => {
		expect(longestGap([...every100(0, 1000, () => false), { sent: 3000, answered: null }], 0, 5000, 3100)).toBe(2199);
	});
	test("a ping still waiting for its reply when the capture ends is no loss", () => {
		expect(longestGap(every100(0, 5000, at => at >= 4500), 0, 5000, 5000)).toBe(0);
		expect(longestGap(every100(0, 5000, at => at >= 3500), 0, 5000, 5000)).toBe(1599);
		// The same when the capture ends before the watch does.
		for (const captured of [1800, 1850]) expect(longestGap(every100(0, 1900, at => at >= 900).filter(p => p.sent <= captured), 0, 2000, captured)).toBe(0);
		expect(longestGap(every100(0, 1900, at => at >= 900), 0, 2000, 1950)).toBe(1149);
	});
});
