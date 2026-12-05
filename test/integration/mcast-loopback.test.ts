import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { readFileSync } from "node:fs";
import { createNamedSocket, getNamedSocket, removeNamedSocket } from "../../src/index.ts";
import { _resetSocketCache } from "../../src/lib/socket-registry.ts";
import { imageTarget } from "./image-target.ts";
import { bootTestTimeout } from "./timeouts.ts";

/**
 * Integration test — an `mcast` named socket is a working N-way segment confined to
 * loopback (#409).
 *
 * Requires QEMU installed. Skipped unless QUICKCHR_INTEGRATION=1, and Linux only:
 * macOS mcast does not carry frames between machines (#167) and Winsock refuses the
 * bind outright, so there is no arm on either to assert against.
 *
 * The unit tier proves `localaddr=127.0.0.1` is in the argv. It cannot prove the two
 * things the change rests on, both of which live in the host kernel:
 *
 *   1. three CHRs on one group still reach each other with the group pinned to `lo` —
 *      the lab that found #409 saw zero frames with it on the LAN NIC, because the host
 *      firewall dropped the looped-back multicast as inbound traffic;
 *   2. the membership really is on `lo` and nowhere else, which is the LAN leak itself.
 */

const SKIP = !process.env.QUICKCHR_INTEGRATION || process.platform !== "linux";

const MACHINES = ["integration-mcast-a", "integration-mcast-b", "integration-mcast-c"] as const;
const LINK = "integration-mcast-link";
/** Administratively scoped and not the default `230.0.0.1`, so a developer's own mcast
 *  lab on this host can't share the segment while the test runs. */
const GROUP = "239.74.9.9";

const PING_CONVERGENCE_MS = 60_000;

/** A UDP port nothing on this host is bound to right now (#332: live tests use ports
 *  that are actually free, not the registry's next number). */
async function freeUdpPort(): Promise<number> {
	const probe = await Bun.udpSocket({ hostname: "127.0.0.1", port: 0 });
	const { port } = probe;
	probe.close();
	return port;
}

/** Interfaces that hold a membership in `group`, read from `/proc/net/igmp`. The group
 *  column is the address as a little-endian hex word. */
function igmpInterfacesFor(group: string): string[] {
	const hex = group.split(".").reverse().map((o) => Number(o).toString(16).padStart(2, "0")).join("").toUpperCase();
	const found: string[] = [];
	let device: string | undefined;
	for (const line of readFileSync("/proc/net/igmp", "utf8").split("\n").slice(1)) {
		const header = /^\d+\s+(\S+)\s*:/.exec(line);
		if (header) { device = header[1]; continue; }
		if (device && line.trim().split(/\s+/)[0]?.toUpperCase() === hex) found.push(device);
	}
	return found;
}

async function cleanupMachine(name: string): Promise<void> {
	const { QuickCHR } = await import("../../src/lib/quickchr.ts");
	const existing = QuickCHR.get(name);
	if (!existing) return;
	try { await existing.stop(); } catch { /* ignore */ }
	try { await existing.remove(); } catch { /* ignore */ }
}

describe.skipIf(SKIP)("mcast named socket on loopback", () => {
	beforeAll(async () => {
		for (const m of MACHINES) await cleanupMachine(m);
		_resetSocketCache();
		removeNamedSocket(LINK);
	});

	afterAll(async () => {
		for (const m of MACHINES) await cleanupMachine(m);
		removeNamedSocket(LINK);
	});

	test("three CHRs on one mcast link reach each other, and the group is joined on lo only", async () => {
		const { QuickCHR } = await import("../../src/lib/quickchr.ts");
		type Instance = Awaited<ReturnType<typeof QuickCHR.start>>;

		const created = createNamedSocket(LINK, { mode: "mcast", mcastGroup: GROUP, port: await freeUdpPort() });
		expect(created.mode).toBe("mcast");

		try {
			const chrs: Instance[] = [];
			for (const name of MACHINES) {
				chrs.push(await QuickCHR.start({
					...imageTarget(),
					background: true,
					name,
					networks: ["user", { type: "socket", name: LINK }],
				}));
			}
			expect(getNamedSocket(LINK)?.members.length).toBe(3);

			// 2. Confinement: every QEMU joined on loopback, none on the LAN NIC. Three
			//    sockets on one interface share one kernel membership entry.
			expect(igmpInterfacesFor(GROUP)).toEqual(["lo"]);

			// 1. Delivery. ether1 is the SLIRP management NIC; ether2 is the mcast link.
			const addr = (i: number) => `10.76.0.${i + 1}`;
			for (const [i, chr] of chrs.entries()) {
				await chr.exec(`/ip/address/add interface=ether2 address=${addr(i)}/24`);
			}

			// Every ordered pair: an N-way segment that only carries some of its pairs would
			// still look healthy from the pair that works.
			for (const [i, from] of chrs.entries()) {
				for (const j of chrs.keys()) {
					if (i === j) continue;
					const converged = await from.waitFor(async () => {
						const probe = await from.exec(`/ping ${addr(j)} count=1`);
						return probe.output.includes("packet-loss=0%");
					}, PING_CONVERGENCE_MS);
					expect({ from: MACHINES[i], to: addr(j), converged }).toEqual({ from: MACHINES[i], to: addr(j), converged: true });
					expect((await from.exec(`/ping ${addr(j)} count=3`)).output).toContain("packet-loss=0%");
				}
			}
		} finally {
			for (const m of MACHINES) await cleanupMachine(m);
			removeNamedSocket(LINK);
		}
		expect(getNamedSocket(LINK)).toBeUndefined();
	}, bootTestTimeout({ boots: 3, extraMs: 6 * PING_CONVERGENCE_MS }));
});
