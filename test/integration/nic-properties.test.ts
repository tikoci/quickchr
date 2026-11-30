import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { _resetSocketCache, removeNamedSocket } from "../../src/lib/socket-registry.ts";
import type { NetworkInput } from "../../src/lib/types.ts";
import { imageTarget } from "./image-target.ts";
import { bootTestTimeout } from "./timeouts.ts";

/**
 * Integration test — per-NIC reported speed and duplex (#335).
 *
 * The unit tier proves the argv. This proves what RouterOS reads from it, because the
 * reason the option exists is a guest behavior: a virtio NIC with neither property set
 * shows no rate and `full-duplex: no`, and an 802.3ad bond then gives the port LACP key
 * 0. One machine carries the whole matrix (one boot), and a restart proves the values
 * come back from machine.json rather than only from the first start's options.
 *
 * The LACP bond itself is exercised by `examples/mlag` (the reference consumer), which
 * forms MLAG bonds on these options.
 */

const SKIP = !process.env.QUICKCHR_INTEGRATION;
const NAME = "integration-nic-props";
const LINKS = ["g-full", "x-full", "g-half", "x-only", "full-only"].map((l) => `${NAME}-${l}`);

/** ether1 is the user NIC with nothing set; ether2.. follow LINKS. */
const MATRIX: Array<{ ether: string; input: NetworkInput; rate: string; fullDuplex: string }> = [
	{ ether: "ether2", input: { type: "socket", name: LINKS[0] ?? "", speed: 1000, duplex: "full" }, rate: "1Gbps", fullDuplex: "true" },
	{ ether: "ether3", input: { type: "socket", name: LINKS[1] ?? "", speed: 10000, duplex: "full" }, rate: "10Gbps", fullDuplex: "true" },
	{ ether: "ether4", input: { type: "socket", name: LINKS[2] ?? "", speed: 1000, duplex: "half" }, rate: "1Gbps", fullDuplex: "false" },
	// Independently optional: one set, the other left to QEMU's default.
	{ ether: "ether5", input: { type: "socket", name: LINKS[3] ?? "", speed: 10000 }, rate: "10Gbps", fullDuplex: "false" },
	{ ether: "ether6", input: { type: "socket", name: LINKS[4] ?? "", duplex: "full" }, rate: "", fullDuplex: "true" },
];

async function cleanup(): Promise<void> {
	const { QuickCHR } = await import("../../src/lib/quickchr.ts");
	const existing = QuickCHR.get(NAME);
	if (existing) {
		try { await existing.stop(); } catch { /* ignore */ }
		try { await existing.remove(); } catch { /* ignore */ }
	}
	_resetSocketCache();
	for (const link of LINKS) {
		try { removeNamedSocket(link); } catch { /* not created */ }
	}
}

type Guest = { exec(command: string): Promise<{ output: string }> };

/** What RouterOS reports for one port: its rate (empty when it has none) and full-duplex. */
async function reported(chr: Guest, ether: string): Promise<{ rate: string; fullDuplex: string }> {
	const { output } = await chr.exec(
		`:local m [/interface/ethernet/monitor ${ether} once as-value]; :put ("rate=" . ($m->"rate") . ";full-duplex=" . ($m->"full-duplex"))`,
	);
	const match = /rate=([^;\n]*);full-duplex=(\S*)/.exec(output);
	if (!match) throw new Error(`unexpected monitor output for ${ether}: ${JSON.stringify(output)}`);
	return { rate: match[1] ?? "", fullDuplex: match[2] ?? "" };
}

async function assertMatrix(chr: Guest, when: string): Promise<void> {
	const omitted = await reported(chr, "ether1");
	expect({ when, ether: "ether1", ...omitted }).toEqual({ when, ether: "ether1", rate: "", fullDuplex: "false" });
	for (const row of MATRIX) {
		const got = await reported(chr, row.ether);
		expect({ when, ether: row.ether, ...got }).toEqual({ when, ether: row.ether, rate: row.rate, fullDuplex: row.fullDuplex });
	}
}

describe.skipIf(SKIP)("NIC speed and duplex reach RouterOS (#335)", () => {
	beforeAll(cleanup);
	afterAll(cleanup);

	test("each NIC reports exactly what it was given, before and after a restart", async () => {
		const { QuickCHR } = await import("../../src/lib/quickchr.ts");
		const { loadMachine } = await import("../../src/lib/state.ts");

		const chr = await QuickCHR.start({
			...imageTarget(),
			background: true,
			name: NAME,
			networks: ["user", ...MATRIX.map((r) => r.input)],
		});
		await assertMatrix(chr, "first boot");

		expect(loadMachine(NAME)?.networks.map((n) => [n.speed ?? null, n.duplex ?? null])).toEqual([
			[null, null], [1000, "full"], [10000, "full"], [1000, "half"], [10000, null], [null, "full"],
		]);

		// No `networks` on the restart: the properties must come from machine.json.
		await chr.stop();
		const again = await QuickCHR.start({ ...imageTarget(), background: true, name: NAME });
		await assertMatrix(again, "after restart");
	}, bootTestTimeout({ boots: 2 }));
});
