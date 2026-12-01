import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createNamedSocket, getNamedSocket, removeNamedSocket } from "../../src/index.ts";
import { _resetSocketCache, addSocketMember, getSocketSlot, removeSocketMember } from "../../src/lib/socket-registry.ts";
import { listenConnectBackend } from "../../src/lib/network.ts";
import { findQemuBinary, getQemuVersion, hostChrArch } from "../../src/lib/platform.ts";
import { loadMachine } from "../../src/lib/state.ts";
import type { ChrInstance } from "../../src/lib/types.ts";
import { imageTarget } from "./image-target.ts";
import { bootTestTimeout } from "./timeouts.ts";

/**
 * Integration test: a named `listen-connect` link survives its listener restarting (#356).
 *
 * Requires QEMU installed. Skipped unless QUICKCHR_INTEGRATION=1, and where quickchr
 * builds the legacy pair (QEMU 7.2 or an unreadable version), which has no reconnect.
 *
 * On QEMU 8.0+ quickchr builds the link as a `-netdev stream` pair whose connector
 * retries. The unit tier proves the argv; this proves frames, which #337's research
 * measured only with a hand-built pair (`test/lab/tcp-pair-recovery/`):
 *
 *   1. the connector may start before its listener;
 *   2. the listener stops and starts while the connector keeps running, the connector's
 *      QEMU PID is unchanged, and traffic comes back;
 *   3. a mixed pair: a legacy `socket,listen=` listener (what a machine started by an
 *      older quickchr has) with a stream connector, across the same listener restart.
 *      #337 measured that pair's connection only, not frames.
 */

const SKIP = !process.env.QUICKCHR_INTEGRATION;
const qemuBin = findQemuBinary(hostChrArch());
const BACKEND = listenConnectBackend(qemuBin ? getQemuVersion(qemuBin) : undefined);
const NO_RECONNECT = BACKEND === "legacy";

const PING_CONVERGENCE_MS = 60_000;

async function cleanupMachine(name: string): Promise<void> {
	const { QuickCHR } = await import("../../src/lib/quickchr.ts");
	const existing = QuickCHR.get(name);
	if (!existing) return;
	try { await existing.stop(); } catch { /* ignore */ }
	try { await existing.remove(); } catch { /* ignore */ }
}

/** A loopback TCP port nothing is listening on right now (#332). */
function freeTcpPort(): number {
	const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
	const { port } = probe;
	probe.stop(true);
	return port;
}

function pingConverges(from: ChrInstance, peer: string): Promise<boolean> {
	return from.waitFor(async () => {
		const probe = await from.exec(`/ping ${peer} count=1`);
		return probe.output.includes("packet-loss=0%");
	}, PING_CONVERGENCE_MS);
}

function pidOf(name: string): number | undefined {
	return loadMachine(name)?.pid;
}

describe.skipIf(SKIP || NO_RECONNECT)(`listen-connect reconnect (${BACKEND})`, () => {
	const LISTENER = "integration-lc-reconnect-listener";
	const CONNECTOR = "integration-lc-reconnect-connector";
	const LINK = "integration-lc-reconnect-link";
	const MIXED_LISTENER = "integration-lc-reconnect-legacy-listener";
	const MIXED_CONNECTOR = "integration-lc-reconnect-stream-connector";
	const MIXED_LINK = "integration-lc-reconnect-mixed-link";
	const all = [LISTENER, CONNECTOR, MIXED_LISTENER, MIXED_CONNECTOR];

	async function cleanupAll(): Promise<void> {
		for (const name of all) await cleanupMachine(name);
		_resetSocketCache();
		for (const link of [LINK, MIXED_LINK]) {
			for (const member of getNamedSocket(link)?.members ?? []) removeSocketMember(link, member);
			removeNamedSocket(link);
		}
	}

	beforeAll(cleanupAll);
	afterAll(cleanupAll);

	test("the connector starts first, and gets its peer back after the listener restarts", async () => {
		const { QuickCHR } = await import("../../src/lib/quickchr.ts");
		createNamedSocket(LINK, { mode: "listen-connect", port: freeTcpPort() });
		try {
			// The listener holds slot 0 (add() doesn't join a link, so it is claimed by hand),
			// but the connector starts first: on the legacy pair it would never link.
			await QuickCHR.add({ ...imageTarget(), name: LISTENER, networks: ["user", { type: "socket", name: LINK }] });
			addSocketMember(LINK, LISTENER);
			const connector = await QuickCHR.start({
				...imageTarget(),
				background: true,
				name: CONNECTOR,
				networks: ["user", { type: "socket", name: LINK }],
			});
			let listener = await QuickCHR.start({ background: true, name: LISTENER });

			const entry = getNamedSocket(LINK);
			if (!entry) throw new Error("named socket vanished");
			expect(getSocketSlot(entry, LISTENER)).toBe(0);
			expect(getSocketSlot(entry, CONNECTOR)).toBe(1);
			expect(await connector.monitor("info network")).toMatch(/type=stream/);

			await listener.exec("/ip/address/add interface=ether2 address=10.76.0.1/24");
			await connector.exec("/ip/address/add interface=ether2 address=10.76.0.2/24");
			expect(await pingConverges(connector, "10.76.0.1")).toBe(true);
			expect((await listener.exec("/ping 10.76.0.2 count=3")).output).toContain("packet-loss=0%");

			// Restart the listener under a running connector: the case the legacy pair loses.
			const connectorPid = pidOf(CONNECTOR);
			expect(connectorPid).toBeDefined();
			await listener.stop();
			listener = await QuickCHR.start({ background: true, name: LISTENER });
			const after = getNamedSocket(LINK);
			if (!after) throw new Error("named socket vanished");
			expect(getSocketSlot(after, LISTENER)).toBe(0);

			// The address was set at run time and RouterOS keeps it across the stop.
			expect(await pingConverges(connector, "10.76.0.1")).toBe(true);
			expect((await listener.exec("/ping 10.76.0.2 count=3")).output).toContain("packet-loss=0%");
			expect(pidOf(CONNECTOR)).toBe(connectorPid);
		} finally {
			await cleanupMachine(LISTENER);
			await cleanupMachine(CONNECTOR);
		}
	}, bootTestTimeout({ boots: 3 }));

	test("a legacy listener with a stream connector carries traffic across the listener's restart", async () => {
		const { QuickCHR } = await import("../../src/lib/quickchr.ts");
		const port = freeTcpPort();
		createNamedSocket(MIXED_LINK, { mode: "listen-connect", port });
		try {
			// The legacy listener: an anonymous `socket-listen` NIC, which quickchr still
			// builds as `socket,listen=127.0.0.1:<port>`, the argv an older quickchr gave a
			// named link's slot 0. Holding slot 0 by hand makes the connector slot 1.
			let listener = await QuickCHR.start({
				...imageTarget(),
				background: true,
				name: MIXED_LISTENER,
				networks: ["user", { type: "socket-listen", port }],
			});
			addSocketMember(MIXED_LINK, MIXED_LISTENER);
			const connector = await QuickCHR.start({
				...imageTarget(),
				background: true,
				name: MIXED_CONNECTOR,
				networks: ["user", { type: "socket", name: MIXED_LINK }],
			});
			const mixed = getNamedSocket(MIXED_LINK);
			if (!mixed) throw new Error("named socket vanished");
			expect(getSocketSlot(mixed, MIXED_CONNECTOR)).toBe(1);
			expect(await listener.monitor("info network")).toMatch(/type=socket/);
			expect(await connector.monitor("info network")).toMatch(/type=stream/);

			await listener.exec("/ip/address/add interface=ether2 address=10.77.0.1/24");
			await connector.exec("/ip/address/add interface=ether2 address=10.77.0.2/24");
			expect(await pingConverges(connector, "10.77.0.1")).toBe(true);
			expect((await listener.exec("/ping 10.77.0.2 count=3")).output).toContain("packet-loss=0%");

			const connectorPid = pidOf(MIXED_CONNECTOR);
			await listener.stop();
			listener = await QuickCHR.start({ background: true, name: MIXED_LISTENER });

			expect(await pingConverges(connector, "10.77.0.1")).toBe(true);
			expect((await listener.exec("/ping 10.77.0.2 count=3")).output).toContain("packet-loss=0%");
			expect(pidOf(MIXED_CONNECTOR)).toBe(connectorPid);
		} finally {
			await cleanupMachine(MIXED_CONNECTOR);
			await cleanupMachine(MIXED_LISTENER);
		}
	}, bootTestTimeout({ boots: 3 }));
});
