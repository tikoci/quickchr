import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { existsSync } from "node:fs";
import { _resetSocketCache, removeNamedSocket, socketEndpointPath } from "../../src/lib/socket-registry.ts";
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

type Port = { ether: string; rate: string; fullDuplex: string };

/** ether1 is the user NIC with nothing set; ether2.. follow LINKS. */
const OMITTED: Port = { ether: "ether1", rate: "", fullDuplex: "false" };
const MATRIX: Array<Port & { input: NetworkInput }> = [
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
	let removeError: unknown;
	if (existing) {
		// stop() may refuse a machine that is already stopped; remove() is what must succeed.
		try { await existing.stop(); } catch { /* already stopped */ }
		try { await existing.remove(); } catch (e) { removeError = e; }
	}
	_resetSocketCache();
	// A link that was never created returns false; anything that throws is a leak.
	const socketErrors: unknown[] = [];
	for (const link of LINKS) {
		try { removeNamedSocket(link); } catch (e) { socketErrors.push(e); }
		// Removal swallows a failed endpoint unlink, so check the files themselves.
		for (const slot of [0, 1]) {
			const path = socketEndpointPath(link, slot);
			if (existsSync(path)) socketErrors.push(new Error(`cleanup left socket endpoint ${path} behind`));
		}
	}
	// Every link is attempted either way; a machine or link left behind fails the run.
	const leaks: unknown[] = [...socketErrors];
	if (QuickCHR.get(NAME)) leaks.unshift(new Error(`cleanup left machine ${NAME} behind`, { cause: removeError }));
	if (leaks.length > 0) throw new AggregateError(leaks, `cleanup of ${NAME} left resources behind`);
}

type Guest = { exec(command: string): Promise<{ output: string }> };

/** How long a port may take to answer the monitor after boot. On linux-arm64 TCG, an
 *  `exec` in the first moments after `start()` returns can return empty output (CI run
 *  46342122782) or fail with HTTP 400 `Session closed` (run 46773876279, attempts 1 and 2;
 *  #374). Both came about 35 s into the test, right after boot. The value under test is
 *  what the port reports once it answers, so wait for an answer. The monitor is a
 *  read-only command, so repeating it is safe. quickchr's own `exec` deliberately does
 *  not retry (#374). */
const MONITOR_READY_MS = 60_000;

/** The post-boot `/rest/execute` refusal seen on linux-arm64 TCG (#374). */
const SESSION_CLOSED = /exec failed \(HTTP 400\):.*Session closed/;

/** What RouterOS reports for one port: its rate (empty when it has none) and full-duplex. */
async function reported(chr: Guest, ether: string): Promise<{ rate: string; fullDuplex: string }> {
	const deadline = Date.now() + MONITOR_READY_MS;
	let last = "";
	for (;;) {
		try {
			const { output } = await chr.exec(
				`:local m [/interface/ethernet/monitor ${ether} once as-value]; :put ("rate=" . ($m->"rate") . ";full-duplex=" . ($m->"full-duplex"))`,
			);
			const match = /rate=([^;\n]*);full-duplex=(true|false)\b/.exec(output);
			if (match) return { rate: match[1] ?? "", fullDuplex: match[2] ?? "" };
			last = `output ${JSON.stringify(output)}`;
		} catch (e) {
			const message = e instanceof Error ? e.message : String(e);
			if (!SESSION_CLOSED.test(message)) throw e;
			last = `error ${JSON.stringify(message)}`;
			console.warn(`  ${ether}: ${message} — retrying until the monitor answers (#374)`);
		}
		if (Date.now() > deadline) break;
		await Bun.sleep(1000);
	}
	throw new Error(`no monitor answer for ${ether} within ${MONITOR_READY_MS / 1000} s; last ${last}`);
}

async function assertPorts(chr: Guest, when: string, ports: Port[]): Promise<void> {
	for (const port of ports) {
		const got = await reported(chr, port.ether);
		expect({ when, ether: port.ether, ...got }).toEqual({ when, ether: port.ether, rate: port.rate, fullDuplex: port.fullDuplex });
	}
}

/** The restart's `-global` defaults: 100Mbps half duplex for any property a NIC omits. */
const GLOBAL_100_HALF = ["-global", "virtio-net-pci.speed=100", "-global", "virtio-net-pci.duplex=half"];
/** With them, a NIC's own value still wins; only the omitted properties take the global. */
const UNDER_GLOBAL: Port[] = [
	{ ether: "ether1", rate: "100Mbps", fullDuplex: "false" },
	{ ether: "ether2", rate: "1Gbps", fullDuplex: "true" },
	{ ether: "ether3", rate: "10Gbps", fullDuplex: "true" },
	{ ether: "ether4", rate: "1Gbps", fullDuplex: "false" },
	{ ether: "ether5", rate: "10Gbps", fullDuplex: "false" },
	{ ether: "ether6", rate: "100Mbps", fullDuplex: "true" },
];

describe.skipIf(SKIP)("NIC speed and duplex reach RouterOS (#335)", () => {
	beforeAll(cleanup);
	afterAll(cleanup);

	test("each NIC reports what it was given, after a restart too, and beats a -global", async () => {
		const { QuickCHR } = await import("../../src/lib/quickchr.ts");
		const { loadMachine } = await import("../../src/lib/state.ts");

		const chr = await QuickCHR.start({
			...imageTarget(),
			background: true,
			name: NAME,
			networks: ["user", ...MATRIX.map((r) => r.input)],
		});
		await assertPorts(chr, "first boot", [OMITTED, ...MATRIX]);

		expect(loadMachine(NAME)?.networks.map((n) => [n.speed ?? null, n.duplex ?? null])).toEqual([
			[null, null], [1000, "full"], [10000, "full"], [1000, "half"], [10000, null], [null, "full"],
		]);

		// No `networks` on the restarts: the properties must come from machine.json.
		await chr.stop();
		const again = await QuickCHR.start({ ...imageTarget(), background: true, name: NAME });
		await assertPorts(again, "after restart", [OMITTED, ...MATRIX]);

		// qemuArgs passthrough precedence: a start-time value applies to this boot only.
		await again.stop();
		const global = await QuickCHR.start({ ...imageTarget(), background: true, name: NAME, qemuArgs: GLOBAL_100_HALF });
		await assertPorts(global, "under -global 100/half", UNDER_GLOBAL);
	}, bootTestTimeout({ boots: 3 }));
});
