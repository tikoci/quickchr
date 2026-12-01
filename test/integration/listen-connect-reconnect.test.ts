import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createNamedSocket, getNamedSocket, removeNamedSocket } from "../../src/index.ts";
import { _resetSocketCache, addSocketMember, getSocketSlot, removeSocketMember } from "../../src/lib/socket-registry.ts";
import * as channels from "../../src/lib/channels.ts";
import * as network from "../../src/lib/network.ts";
import * as qemu from "../../src/lib/qemu.ts";
import { pidLiveness } from "../../src/lib/pid.ts";
import { listenConnectBackend } from "../../src/lib/network.ts";
import { findQemuBinary, getQemuVersion, hostChrArch } from "../../src/lib/platform.ts";
import { getMachineDir, loadMachine } from "../../src/lib/state.ts";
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
 *   4. a listener with no peer yet starts, and its port takes a connection;
 *   5. a listening port something else holds fails the start, before the spawn and,
 *      when that check is bypassed, after it, with "QEMU could not listen". QEMU's stream
 *      listener records a failed bind in `info network` and keeps running, where the
 *      legacy one exited, but only until the guest (or its firmware) first transmits on
 *      that NIC: then QEMU segfaults (8.0 through 11.1). When is boot timing, so the
 *      error must be the same whether quickchr reads the status first or finds QEMU gone.
 *      Every spawned QEMU has exited, no slot is held, and a new machine is gone while an
 *      existing one is left stopped;
 *   6. a monitor that never answers fails the start at the confirm deadline, the same way;
 *   7. a QEMU that won't stop after a failed check stays recorded as running.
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
	const EXISTING = "integration-lc-reconnect-existing";
	const EXISTING_LINK = "integration-lc-reconnect-existing-link";
	const MUTE = "integration-lc-reconnect-mute";
	const MUTE_LINK = "integration-lc-reconnect-mute-link";
	const STUCK = "integration-lc-reconnect-stuck";
	const STUCK_LINK = "integration-lc-reconnect-stuck-link";
	const all = [LISTENER, CONNECTOR, MIXED_LISTENER, MIXED_CONNECTOR, BUSY, ALONE, EXISTING, MUTE, STUCK];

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
		for (const link of [LINK, MIXED_LINK, BUSY_LINK, ALONE_LINK, EXISTING_LINK, MUTE_LINK, STUCK_LINK]) {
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

	/** Record the pid of every QEMU quickchr spawns until `restore()`, so a test can check
	 *  each one is gone on every platform. */
	function trackSpawns(): { pids: number[]; earlyExits: qemu.QemuEarlyExitError[]; restore: () => void } {
		const pids: number[] = [];
		const earlyExits: qemu.QemuEarlyExitError[] = [];
		const original = qemu.spawnQemu;
		const spy = spyOn(qemu, "spawnQemu").mockImplementation(async (...args: Parameters<typeof qemu.spawnQemu>) => {
			try {
				const spawned = await original(...args);
				pids.push(spawned.pid);
				return spawned;
			} catch (error) {
				if (error instanceof qemu.QemuEarlyExitError) {
					pids.push(error.spawned.pid);
					earlyExits.push(error);
				}
				throw error;
			}
		});
		return { pids, earlyExits, restore: () => spy.mockRestore() };
	}

	function expectAllExited(pids: number[]): void {
		for (const pid of pids) expect(pidLiveness(pid), `QEMU pid ${pid}`).toBe("dead");
	}

	// The post-spawn check must accept a listener with no peer yet. QEMU 8.x prints no
	// status for one (9.0+ prints `listening`), so reading that as "not bound" would fail
	// every listener-first start on 8.x after the confirm deadline.
	test("a listener with no peer yet starts, and its port accepts a connection", async () => {
		const { QuickCHR } = await import("../../src/lib/quickchr.ts");
		const port = freeTcpPort();
		try {
			createNamedSocket(ALONE_LINK, { mode: "listen-connect", port });
			// On a misread status the start would throw at the confirm deadline.
			const alone = await QuickCHR.start({
				...imageTarget(),
				background: true,
				wait: false,
				name: ALONE,
				networks: ["user", { type: "socket", name: ALONE_LINK }],
			});
			expect(await alone.monitor("info network")).toMatch(/type=stream(,listening|,?\r?$)/m);
			// The status can't prove the bind on 8.x; a TCP connection to the port can.
			const peer = await Bun.connect({ hostname: "127.0.0.1", port, socket: { data() {} } });
			peer.end();
		} finally {
			await cleanupMachine(ALONE);
			removeNamedSocket(ALONE_LINK);
		}
	}, bootTestTimeout({ boots: 1 }));

	for (const bypassPreflight of [false, true]) {
		const when = bypassPreflight ? "after the spawn (pre-spawn check bypassed)" : "before the spawn";
		test(`a listening port in use fails a new machine's start ${when}, leaving nothing behind`, async () => {
			const { QuickCHR } = await import("../../src/lib/quickchr.ts");
			const holder = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
			const spawns = trackSpawns();
			const preflight = bypassPreflight
				? spyOn(network, "assertStreamListenPortsFree").mockImplementation(() => {})
				: undefined;
			try {
				createNamedSocket(BUSY_LINK, { mode: "listen-connect", port: holder.port });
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
				expect(spawns.pids).toHaveLength(bypassPreflight ? 1 : 0);
				expectAllExited(spawns.pids);
				expect(QuickCHR.get(BUSY)).toBeNull();
				expect(getNamedSocket(BUSY_LINK)?.members).toEqual([]);
			} finally {
				preflight?.mockRestore();
				spawns.restore();
				holder.stop(true);
				await cleanupMachine(BUSY);
				removeNamedSocket(BUSY_LINK);
			}
		}, bootTestTimeout({ boots: 1 }));
	}

	// A child can die inside spawnQemu's initial wait, before its handle is returned.
	// SIGKILL makes that order deterministic on every platform without waiting for a core
	// dump. The occupied port represents the same bind race as the real busy-port test.
	for (const scenario of ["new busy listener", "existing busy listener", "free listener"] as const) {
		test(`an exit during the initial spawn wait diagnoses the ${scenario}`, async () => {
			const { QuickCHR } = await import("../../src/lib/quickchr.ts");
			const busy = scenario !== "free listener";
			const existing = scenario === "existing busy listener";
			const holder = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
			const port = holder.port;
			if (!busy) holder.stop(true);
			const spawns = trackSpawns();
			const preflight = spyOn(network, "assertStreamListenPortsFree").mockImplementation(() => {});
			const originalSleep = Bun.sleep;
			let ended = false;
			const sleep = spyOn(Bun, "sleep").mockImplementation((ms) => {
				if (ms === 1500 && !ended) {
					const pid = Number(readFileSync(join(getMachineDir(BUSY), "qemu.pid"), "utf-8"));
					process.kill(pid, "SIGKILL");
					ended = true;
				}
				return originalSleep(ms);
			});
			try {
				createNamedSocket(BUSY_LINK, { mode: "listen-connect", port });
				if (existing) {
					await QuickCHR.add({ ...imageTarget(), name: BUSY, networks: ["user", { type: "socket", name: BUSY_LINK }] });
					writeFileSync(join(getMachineDir(BUSY), "qemu.log"), "stale output from an earlier launch\n");
				}
				let failure: unknown;
				try {
					await QuickCHR.start({
						...imageTarget(), background: true, name: BUSY,
						networks: ["user", { type: "socket", name: BUSY_LINK }],
					});
				} catch (error) { failure = error; }
				expect(ended).toBe(true);
				expect(spawns.earlyExits).toHaveLength(1);
				if (busy) {
					expect(failure).toBeInstanceOf(Error);
					expect(failure).toHaveProperty("code", "NETWORK_UNAVAILABLE");
					expect((failure as Error).message).toContain(`QEMU could not listen on 127.0.0.1:${port}`);
					expect((failure as Error).message).not.toContain("stale output from an earlier launch");
					if (process.platform !== "win32") expect((failure as Error).message).toContain("SIGKILL");
				} else {
					// No bind conflict: preserve the original early-exit diagnostic.
					expect(failure).toBe(spawns.earlyExits[0]);
					expect(failure).toMatchObject({ code: "SPAWN_FAILED" });
				}
				expect(spawns.pids).toHaveLength(1);
				expectAllExited(spawns.pids);
				if (existing) {
					const stopped = loadMachine(BUSY);
					expect(stopped?.status).toBe("stopped");
					expect(stopped?.pid).toBeUndefined();
				} else expect(QuickCHR.get(BUSY)).toBeNull();
				expect(getNamedSocket(BUSY_LINK)?.members).toEqual([]);
			} finally {
				sleep.mockRestore();
				preflight.mockRestore();
				spawns.restore();
				holder.stop(true);
				await cleanupMachine(BUSY);
				removeNamedSocket(BUSY_LINK);
			}
		}, bootTestTimeout({ boots: 1 }));
	}

	test("an unrelated early QEMU argument error on a free listener keeps its original diagnosis", async () => {
		const { QuickCHR } = await import("../../src/lib/quickchr.ts");
		const spawns = trackSpawns();
		try {
			createNamedSocket(BUSY_LINK, { mode: "listen-connect", port: freeTcpPort() });
			let failure: unknown;
			try {
				await QuickCHR.start({
					...imageTarget(), background: true, name: BUSY,
					networks: ["user", { type: "socket", name: BUSY_LINK }],
					qemuArgs: ["--bogus-quickchr-test-flag"],
				});
			} catch (error) { failure = error; }
			expect(spawns.earlyExits).toHaveLength(1);
			expect(failure).toBe(spawns.earlyExits[0]);
			expect(failure).toMatchObject({ code: "SPAWN_FAILED", message: expect.stringContaining("--bogus-quickchr-test-flag") });
			expectAllExited(spawns.pids);
			expect(QuickCHR.get(BUSY)).toBeNull();
			expect(getNamedSocket(BUSY_LINK)?.members).toEqual([]);
		} finally {
			spawns.restore();
			await cleanupMachine(BUSY);
			removeNamedSocket(BUSY_LINK);
		}
	}, bootTestTimeout({ boots: 1 }));

	// The order a slow guest's QEMU doesn't hit but a fast firmware's does (linux arm64 on
	// QEMU 8.2): the failed bind crashes QEMU before quickchr first reads `info network`.
	// The crash is forced here by signalling QEMU when that read is attempted; the start
	// must fail with the same "could not listen" error, at once, not at the confirm deadline.
	test("a QEMU that crashes on a failed bind before the check reads it fails the start the same way", async () => {
		const { QuickCHR } = await import("../../src/lib/quickchr.ts");
		const holder = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
		const spawns = trackSpawns();
		const preflight = spyOn(network, "assertStreamListenPortsFree").mockImplementation(() => {});
		const original = channels.monitorCommand;
		const crash = spyOn(channels, "monitorCommand").mockImplementation(
			async (machineDir: string, command: string, ...rest: unknown[]) => {
				if (command !== "info network") return (original as (...a: unknown[]) => Promise<string>)(machineDir, command, ...rest);
				for (const pid of spawns.pids) {
					// Windows can only terminate a process, not deliver a signal to it.
					try { process.kill(pid, process.platform === "win32" ? "SIGKILL" : "SIGSEGV"); } catch { /* already gone */ }
					const until = Date.now() + 5000;
					while (pidLiveness(pid) !== "dead" && Date.now() < until) await Bun.sleep(50);
				}
				throw new Error("simulated: QEMU crashed before answering");
			},
		);
		try {
			createNamedSocket(BUSY_LINK, { mode: "listen-connect", port: holder.port });
			const started = Date.now();
			await expect(QuickCHR.start({
				...imageTarget(),
				background: true,
				name: BUSY,
				networks: ["user", { type: "socket", name: BUSY_LINK }],
			})).rejects.toThrow(new RegExp(`QEMU could not listen on 127\\.0\\.0\\.1:${holder.port} \\(the port is in use`));
			expect(crash).toHaveBeenCalled();
			// Not the 10 s confirm deadline: a QEMU that is gone is reported at once.
			expect(Date.now() - started).toBeLessThan(9000);
			expect(spawns.pids).toHaveLength(1);
			expectAllExited(spawns.pids);
			expect(QuickCHR.get(BUSY)).toBeNull();
			expect(getNamedSocket(BUSY_LINK)?.members).toEqual([]);
		} finally {
			crash.mockRestore();
			preflight.mockRestore();
			spawns.restore();
			holder.stop(true);
			await cleanupMachine(BUSY);
			removeNamedSocket(BUSY_LINK);
		}
	}, bootTestTimeout({ boots: 1 }));

	test("a listening port in use fails an existing machine's start, which is left stopped with no pid", async () => {
		const { QuickCHR } = await import("../../src/lib/quickchr.ts");
		const holder = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
		const spawns = trackSpawns();
		const preflight = spyOn(network, "assertStreamListenPortsFree").mockImplementation(() => {});
		try {
			createNamedSocket(EXISTING_LINK, { mode: "listen-connect", port: holder.port });
			await QuickCHR.add({ ...imageTarget(), name: EXISTING, networks: ["user", { type: "socket", name: EXISTING_LINK }] });
			await expect(QuickCHR.start({ background: true, name: EXISTING }))
				.rejects.toThrow(new RegExp(`QEMU could not listen on 127\\.0\\.0\\.1:${holder.port}`));
			expect(spawns.pids).toHaveLength(1);
			expectAllExited(spawns.pids);
			// The machine stays (it existed before), stopped and with no pid on record.
			const after = loadMachine(EXISTING);
			expect(after?.status).toBe("stopped");
			expect(after?.pid).toBeUndefined();
			expect(getNamedSocket(EXISTING_LINK)?.members).toEqual([]);
		} finally {
			preflight.mockRestore();
			spawns.restore();
			holder.stop(true);
			await cleanupMachine(EXISTING);
			removeNamedSocket(EXISTING_LINK);
		}
	}, bootTestTimeout({ boots: 1 }));

	test("a monitor that never answers fails the start at the confirm deadline, leaving nothing behind", async () => {
		const { QuickCHR } = await import("../../src/lib/quickchr.ts");
		const spawns = trackSpawns();
		const original = channels.monitorCommand;
		const mute = spyOn(channels, "monitorCommand").mockImplementation(
			(machineDir: string, command: string, ...rest: unknown[]) => command === "info network"
				? Promise.reject(new Error("simulated: monitor not answering"))
				: (original as (...a: unknown[]) => Promise<string>)(machineDir, command, ...rest),
		);
		try {
			createNamedSocket(MUTE_LINK, { mode: "listen-connect", port: freeTcpPort() });
			await expect(QuickCHR.start({
				...imageTarget(),
				background: true,
				name: MUTE,
				networks: ["user", { type: "socket", name: MUTE_LINK }],
			})).rejects.toThrow(/QEMU monitor did not answer within 10 s \(simulated: monitor not answering\)/);
			expect(spawns.pids).toHaveLength(1);
			expectAllExited(spawns.pids);
			expect(QuickCHR.get(MUTE)).toBeNull();
			expect(getNamedSocket(MUTE_LINK)?.members).toEqual([]);
		} finally {
			mute.mockRestore();
			spawns.restore();
			await cleanupMachine(MUTE);
			removeNamedSocket(MUTE_LINK);
		}
	}, bootTestTimeout({ boots: 1, extraMs: 15_000 }));

	// A failed check whose QEMU won't exit must not record that QEMU as stopped or free its
	// slot: status, stop and remove still have to find it. stopQemu is made a no-op here, so
	// the spawned QEMU outlives the exit wait the way a stuck one would. The failure is a
	// status read as failed, on a port QEMU really binds: a real failed bind would crash
	// this QEMU as soon as the guest transmits on the NIC (see 5 above), which on a fast
	// host happens inside the exit wait or just after it, and then it is not stuck.
	test("a QEMU that won't stop after a failed check stays recorded as running, slot held", async () => {
		const { QuickCHR } = await import("../../src/lib/quickchr.ts");
		const spawns = trackSpawns();
		const original = network.streamListenerStates;
		const failed = spyOn(network, "streamListenerStates").mockImplementation((info, networks) =>
			original(info, networks).map((s) => ({ ...s, state: "failed" as const, detail: "simulated bind failure" })));
		const noStop = spyOn(qemu, "stopQemu").mockImplementation(async () => true);
		try {
			createNamedSocket(STUCK_LINK, { mode: "listen-connect", port: freeTcpPort() });
			await expect(QuickCHR.start({
				...imageTarget(),
				background: true,
				name: STUCK,
				networks: ["user", { type: "socket", name: STUCK_LINK }],
			})).rejects.toThrow(/QEMU could not listen on 127\.0\.0\.1:\d+ \(simulated bind failure\).*was stopped but has not exited/);
			expect(failed).toHaveBeenCalled();
			expect(spawns.pids).toHaveLength(1);
			const pid = spawns.pids[0];
			expect(pid === undefined ? "none" : pidLiveness(pid)).toBe("alive");
			const recorded = loadMachine(STUCK);
			expect(recorded?.status).toBe("running");
			expect(recorded?.pid).toBe(pid);
			expect(getNamedSocket(STUCK_LINK)?.members).toEqual([STUCK]);
		} finally {
			noStop.mockRestore();
			failed.mockRestore();
			spawns.restore();
			// The real stop now: the recorded pid is what lets remove() end that QEMU.
			const problem = await cleanupMachine(STUCK);
			expect(problem).toBeUndefined();
			expectAllExited(spawns.pids);
			removeNamedSocket(STUCK_LINK);
		}
	}, bootTestTimeout({ boots: 1, extraMs: 15_000 }));
});
