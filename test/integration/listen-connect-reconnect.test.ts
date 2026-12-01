import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { createNamedSocket, getNamedSocket, removeNamedSocket } from "../../src/index.ts";
import { _resetSocketCache, addSocketMember, getSocketSlot, removeSocketMember } from "../../src/lib/socket-registry.ts";
import * as network from "../../src/lib/network.ts";
import { listenConnectBackend } from "../../src/lib/network.ts";
import { findQemuBinary, getQemuVersion, hostChrArch } from "../../src/lib/platform.ts";
import { loadMachine } from "../../src/lib/state.ts";
import type { ChrInstance } from "../../src/lib/types.ts";
import { imageTarget } from "./image-target.ts";
import { bootTestTimeout } from "./timeouts.ts";

/**
 * Integration test: a named `listen-connect` link survives its listener restarting (#356).
 *
 * Requires QEMU installed. Skipped unless QUICKCHR_INTEGRATION=1, and on a QEMU older
 * than 8.0, where quickchr builds the legacy pair, which has no reconnect. That skip is
 * decided from QEMU's version read here, not by quickchr's parser or backend selector:
 * a regression in either must fail these tests, not skip them. A QEMU that is missing or
 * whose version can't be read fails too.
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
 *      #337 measured that pair's connection only, not frames;
 *   4. a listening port something else holds fails the start, before the spawn and,
 *      when that check is bypassed, after it: QEMU's stream listener keeps running on a
 *      failed bind, where the legacy one exited. No machine, QEMU or slot is left.
 */

const INTEGRATION = !!process.env.QUICKCHR_INTEGRATION;

/** QEMU's binary and version, read without quickchr's version parser. */
function probeQemu(): { bin?: string; version?: [number, number]; banner: string } {
	const bin = findQemuBinary(hostChrArch());
	if (!bin) return { banner: "no QEMU binary found" };
	const out = Bun.spawnSync([bin, "--version"], { stdout: "pipe", stderr: "pipe" });
	// The whole output, not its first line: a wrapper may print its own banner first.
	const output = new TextDecoder().decode(out.stdout);
	const match = output.match(/^QEMU emulator version (\d+)\.(\d+)[^\r\n]*/m);
	if (!match) return { bin, banner: output.split("\n")[0]?.trim() || "no --version output" };
	return { bin, version: [Number(match[1]), Number(match[2])], banner: match[0].trim() };
}

const QEMU = INTEGRATION ? probeQemu() : undefined;
/** Below 8.0 quickchr builds the legacy pair by design, and these cases can't pass. */
const LEGACY_QEMU = QEMU?.version !== undefined && QEMU.version[0] < 8;

const PING_CONVERGENCE_MS = 60_000;

/** Remove a machine this file owns. Returns a problem instead of hiding one: a machine
 *  that is still there afterwards may have a QEMU running. */
async function cleanupMachine(name: string): Promise<string | undefined> {
	const { QuickCHR } = await import("../../src/lib/quickchr.ts");
	const existing = QuickCHR.get(name);
	if (!existing) return undefined;
	try { await existing.stop(); } catch { /* remove() below stops it too, or reports why not */ }
	try {
		await existing.remove();
	} catch (e) {
		return `${name}: remove failed: ${(e as Error).message}`;
	}
	return QuickCHR.get(name) ? `${name}: still present after remove()` : undefined;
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

describe.skipIf(!INTEGRATION || LEGACY_QEMU)(`listen-connect reconnect (${QEMU?.banner ?? "QEMU not probed"})`, () => {
	const LISTENER = "integration-lc-reconnect-listener";
	const CONNECTOR = "integration-lc-reconnect-connector";
	const LINK = "integration-lc-reconnect-link";
	const MIXED_LISTENER = "integration-lc-reconnect-legacy-listener";
	const MIXED_CONNECTOR = "integration-lc-reconnect-stream-connector";
	const MIXED_LINK = "integration-lc-reconnect-mixed-link";
	const BUSY = "integration-lc-reconnect-busy";
	const BUSY_LINK = "integration-lc-reconnect-busy-link";
	const ALONE = "integration-lc-reconnect-alone";
	const ALONE_LINK = "integration-lc-reconnect-alone-link";
	const all = [LISTENER, CONNECTOR, MIXED_LISTENER, MIXED_CONNECTOR, BUSY, ALONE];

	/** Machines first, then the links. A slot claimed by hand is released only once its
	 *  machine is gone, and a link is removed only when nothing holds it, so a machine
	 *  that failed to go away keeps its link and is reported, never hidden. */
	async function cleanupAll(): Promise<void> {
		const { QuickCHR } = await import("../../src/lib/quickchr.ts");
		const problems: string[] = [];
		for (const name of all) {
			const problem = await cleanupMachine(name);
			if (problem) problems.push(problem);
		}
		_resetSocketCache();
		for (const link of [LINK, MIXED_LINK, BUSY_LINK, ALONE_LINK]) {
			for (const member of getNamedSocket(link)?.members ?? []) {
				if (all.includes(member) && !QuickCHR.get(member)) removeSocketMember(link, member);
			}
			const left = getNamedSocket(link)?.members ?? [];
			if (left.length > 0) problems.push(`link ${link} still held by ${left.join(", ")}`);
			else removeNamedSocket(link);
		}
		if (problems.length > 0) throw new Error(`cleanup: ${problems.join("; ")}`);
	}

	beforeAll(cleanupAll);
	afterAll(cleanupAll);

	test("QEMU is present, and quickchr builds the stream pair for it", () => {
		expect(QEMU?.bin, QEMU?.banner).toBeDefined();
		expect(QEMU?.version, `unreadable QEMU version: ${QEMU?.banner}`).toBeDefined();
		expect(listenConnectBackend(getQemuVersion(QEMU?.bin ?? ""))).not.toBe("legacy");
	});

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

	/** No QEMU still has this machine's directory on its command line (POSIX only). */
	function qemuStillRunning(name: string): boolean {
		if (process.platform === "win32") return false;
		const out = Bun.spawnSync(["pgrep", "-f", `qemu-system.*${name}`], { stdout: "pipe" });
		return out.exitCode === 0;
	}

	// The post-spawn check must accept a listener with no peer yet. QEMU 8.x prints no
	// status for one (9.0+ prints `listening`), so reading that as "not bound" would fail
	// every listener-first start on 8.x after the confirm deadline.
	test("a listener with no peer yet starts", async () => {
		const { QuickCHR } = await import("../../src/lib/quickchr.ts");
		createNamedSocket(ALONE_LINK, { mode: "listen-connect", port: freeTcpPort() });
		try {
			// Resolving is the assertion: on a misread status the start would throw at the
			// confirm deadline.
			const alone = await QuickCHR.start({
				...imageTarget(),
				background: true,
				wait: false,
				name: ALONE,
				networks: ["user", { type: "socket", name: ALONE_LINK }],
			});
			expect(await alone.monitor("info network")).toMatch(/type=stream(,listening|,?\r?$)/m);
		} finally {
			await cleanupMachine(ALONE);
			removeNamedSocket(ALONE_LINK);
		}
	}, bootTestTimeout({ boots: 1 }));

	for (const bypassPreflight of [false, true]) {
		const when = bypassPreflight ? "after the spawn (pre-spawn check bypassed)" : "before the spawn";
		test(`a listening port in use fails the start ${when}, leaving nothing behind`, async () => {
			const { QuickCHR } = await import("../../src/lib/quickchr.ts");
			const holder = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
			const preflight = bypassPreflight
				? spyOn(network, "assertStreamListenPortsFree").mockImplementation(() => {})
				: undefined;
			createNamedSocket(BUSY_LINK, { mode: "listen-connect", port: holder.port });
			try {
				const start = QuickCHR.start({
					...imageTarget(),
					background: true,
					name: BUSY,
					networks: ["user", { type: "socket", name: BUSY_LINK }],
				});
				await expect(start).rejects.toThrow(bypassPreflight
					? new RegExp(`QEMU could not listen on 127\\.0\\.0\\.1:${holder.port}`)
					: new RegExp(`127\\.0\\.0\\.1:${holder.port}, and that port is in use`));
				if (bypassPreflight) expect(preflight).toHaveBeenCalled();
				expect(QuickCHR.get(BUSY)).toBeNull();
				expect(getNamedSocket(BUSY_LINK)?.members).toEqual([]);
				expect(qemuStillRunning(BUSY)).toBe(false);
			} finally {
				preflight?.mockRestore();
				holder.stop(true);
				await cleanupMachine(BUSY);
				removeNamedSocket(BUSY_LINK);
			}
		}, bootTestTimeout({ boots: 1 }));
	}
});
