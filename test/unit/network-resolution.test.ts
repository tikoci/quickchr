import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, rmSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	createNamedSocket,
	addSocketMember,
	socketEndpointPath,
	_resetSocketCache,
} from "../../src/lib/socket-registry.ts";

import {
	resolveNetworkConfig,
	resolveAllNetworks,
	socketVmnetNetdev,
	SOCKET_VMNET_RECONNECT_MS,
	listenConnectBackend,
	listenConnectNetdev,
	assertStreamListenPortsFree,
	streamListenerStates,
	streamListenerFailure,
	type ResolutionContext,
} from "../../src/lib/network.ts";
import type { NetworkConfig, SocketVmnetInfo } from "../../src/lib/types.ts";
import { QuickCHRError } from "../../src/lib/types.ts";

// ── Helpers ─────────────────────────────────────────────────────────

function macCtx(socketVmnet?: SocketVmnetInfo): ResolutionContext {
	return {
		platform: {
			os: "darwin",
			hostArch: "arm64",
			packageManager: "brew",
			accelAvailable: ["hvf"],
			socketVmnet,
		},
		socketVmnet,
	};
}

function linuxCtx(): ResolutionContext {
	return {
		platform: {
			os: "linux",
			hostArch: "x64",
			packageManager: "apt",
			accelAvailable: ["kvm"],
		},
	};
}

const MOCK_SVN: SocketVmnetInfo = {
	client: "/opt/homebrew/opt/socket_vmnet/bin/socket_vmnet_client",
	sharedSocket: "/opt/homebrew/var/run/socket_vmnet",
	bridgedSockets: {
		en0: "/opt/homebrew/var/run/socket_vmnet.bridged.en0",
	},
};

/** Native vmnet needs QEMU to run as root, so the no-socket fallback depends on uid. */
function asUid<T>(uid: number, fn: () => T): T {
	const original = process.getuid;
	process.getuid = () => uid;
	try {
		return fn();
	} finally {
		if (original) process.getuid = original;
		else delete process.getuid;
	}
}

function cfg(specifier: NetworkConfig["specifier"], id = "net0"): NetworkConfig {
	return { specifier, id };
}

function resolved(config: NetworkConfig) {
	expect(config.resolved).toBeDefined();
	return config.resolved as NonNullable<typeof config.resolved>;
}

// ── User mode ───────────────────────────────────────────────────────

describe("resolveNetworkConfig", () => {
	describe("user", () => {
		test("resolves on macOS", () => {
			const result = resolveNetworkConfig(cfg("user"), macCtx());
			expect(result.resolved).toBeDefined();
			expect(resolved(result).qemuNetdevArgs).toContain("-netdev");
			const netdev = resolved(result).qemuNetdevArgs[1];
			expect(netdev).toStartWith("user,id=net0");
		});

		test("resolves on Linux", () => {
			const result = resolveNetworkConfig(cfg("user"), linuxCtx());
			expect(result.resolved).toBeDefined();
			const netdev = resolved(result).qemuNetdevArgs[1];
			expect(netdev).toStartWith("user,id=net0");
		});

		test("includes hostfwd when provided", () => {
			const result = resolveNetworkConfig(
				cfg("user"),
				linuxCtx(),
				"hostfwd=tcp::9100-:80",
			);
			const netdev = resolved(result).qemuNetdevArgs[1];
			expect(netdev).toContain("hostfwd=tcp::9100-:80");
		});

		test("no trailing comma when hostfwd empty", () => {
			const result = resolveNetworkConfig(cfg("user"), linuxCtx());
			const netdev = resolved(result).qemuNetdevArgs[1];
			expect(netdev).toBe("user,id=net0");
		});
	});

	// ── Shared ────────────────────────────────────────────────────────

	describe("shared", () => {
		test("uses socket_vmnet when available on macOS", () => {
			const result = resolveNetworkConfig(cfg("shared"), macCtx(MOCK_SVN));
			const netdev = resolved(result).qemuNetdevArgs[1];
			expect(netdev).toBe(
				"stream,id=net0,server=off,addr.type=unix,addr.path=/opt/homebrew/var/run/socket_vmnet",
			);
			expect(resolved(result).downgraded).toBeUndefined();
		});

		test("as root, falls back to native vmnet-shared without socket_vmnet on macOS", () => {
			const result = asUid(0, () => resolveNetworkConfig(cfg("shared"), macCtx()));
			const netdev = resolved(result).qemuNetdevArgs[1];
			expect(netdev).toBe("vmnet-shared,id=net0");
			expect(resolved(result).downgraded).toBeDefined();
			expect(resolved(result).downgraded?.reason).toContain("root");
		});

		test("as a normal user, refuses the native fallback and names the one-sudo fix", () => {
			expect(() => asUid(501, () => resolveNetworkConfig(cfg("shared"), macCtx()))).toThrow(
				expect.objectContaining({ code: "NETWORK_UNAVAILABLE", installHint: expect.stringContaining("quickchr networks create shared") }),
			);
		});

		test("throws on Linux", () => {
			expect(() => resolveNetworkConfig(cfg("shared"), linuxCtx())).toThrow(
				QuickCHRError,
			);
		});

		test("resolves from the socket alone, with no socket_vmnet_client installed", () => {
			const clientless: SocketVmnetInfo = { daemon: "/opt/quickchr/bin/socket_vmnet", sharedSocket: "/var/run/socket_vmnet", bridgedSockets: {} };
			const result = resolveNetworkConfig(cfg("shared"), macCtx(clientless));
			expect(resolved(result).socketVmnetPath).toBe("/var/run/socket_vmnet");
			expect(resolved(result).downgraded).toBeUndefined();
		});
	});

	// ── vmnet-shared ──────────────────────────────────────────────────

	describe("vmnet-shared", () => {
		test("resolves on macOS", () => {
			const result = resolveNetworkConfig(cfg("vmnet-shared"), macCtx());
			const netdev = resolved(result).qemuNetdevArgs[1];
			expect(netdev).toBe("vmnet-shared,id=net0");
		});

		test("throws on Linux", () => {
			expect(() =>
				resolveNetworkConfig(cfg("vmnet-shared"), linuxCtx()),
			).toThrow(QuickCHRError);
			try {
				resolveNetworkConfig(cfg("vmnet-shared"), linuxCtx());
			} catch (err) {
				expect((err as QuickCHRError).code).toBe("NETWORK_UNAVAILABLE");
			}
		});
	});

	// ── Bridged ───────────────────────────────────────────────────────

	describe("bridged", () => {
		test("uses socket_vmnet when available on macOS", () => {
			const result = resolveNetworkConfig(
				cfg({ type: "bridged", iface: "en0" }),
				macCtx(MOCK_SVN),
			);
			const netdev = resolved(result).qemuNetdevArgs[1];
			expect(netdev).toBe(
				"stream,id=net0,server=off,addr.type=unix,addr.path=/opt/homebrew/var/run/socket_vmnet.bridged.en0",
			);
		});

		test("as root, falls back to native vmnet-bridged without socket_vmnet on macOS", () => {
			const result = asUid(0, () => resolveNetworkConfig(
				cfg({ type: "bridged", iface: "en0" }),
				macCtx(),
			));
			const netdev = resolved(result).qemuNetdevArgs[1];
			expect(netdev).toContain("vmnet-bridged,id=net0,ifname=en0");
			expect(resolved(result).downgraded).toBeDefined();
		});

		test("as a normal user, refuses the native fallback and names the one-sudo fix", () => {
			expect(() => asUid(501, () => resolveNetworkConfig(cfg({ type: "bridged", iface: "en0" }), macCtx()))).toThrow(
				expect.objectContaining({ installHint: expect.stringContaining("quickchr networks create bridged:en0") }),
			);
		});

		test("throws on Linux", () => {
			expect(() =>
				resolveNetworkConfig(
					cfg({ type: "bridged", iface: "en0" }),
					linuxCtx(),
				),
			).toThrow(QuickCHRError);
		});

		test("resolves from the socket alone, with no binaries found at all", () => {
			// #256's target host: a quickchr-labeled LaunchDaemon serving the socket, no Homebrew.
			const socketOnly: SocketVmnetInfo = { bridgedSockets: { en0: "/var/run/socket_vmnet.bridged.en0" } };
			const result = resolveNetworkConfig(cfg({ type: "bridged", iface: "en0" }), macCtx(socketOnly));
			expect(resolved(result).socketVmnetPath).toBe("/var/run/socket_vmnet.bridged.en0");
			expect(resolved(result).downgraded).toBeUndefined();
		});
	});

	// ── vmnet-bridged ─────────────────────────────────────────────────

	describe("vmnet-bridged", () => {
		test("resolves on macOS", () => {
			const result = resolveNetworkConfig(
				cfg({ type: "vmnet-bridged", iface: "en0" }),
				macCtx(),
			);
			const netdev = resolved(result).qemuNetdevArgs[1];
			expect(netdev).toBe("vmnet-bridged,id=net0,ifname=en0");
		});

		test("throws on Linux", () => {
			expect(() =>
				resolveNetworkConfig(
					cfg({ type: "vmnet-bridged", iface: "en0" }),
					linuxCtx(),
				),
			).toThrow(QuickCHRError);
		});
	});

	// ── Socket: named ─────────────────────────────────────────────────

	describe("socket-named", () => {
		/** A short base, not `import.meta.dir`: a `dgram` endpoint path is
 *  `<dir>/networks/<name>.<slot>.sock`, and the whole thing has to fit `sun_path`'s
 *  104 bytes. Under the repo it depends on how deep the checkout is, so these tests
 *  would pass here and fail on a longer path — which is exactly how the limit was
 *  found in the first place. */
const TEST_DIR = mkdtempSync(join(tmpdir(), "qchr-test-"));
		const origDataDir = process.env.QUICKCHR_DATA_DIR;

		beforeEach(() => {
			rmSync(TEST_DIR, { recursive: true, force: true });
			mkdirSync(TEST_DIR, { recursive: true });
			process.env.QUICKCHR_DATA_DIR = TEST_DIR;
			_resetSocketCache();
		});

		afterEach(() => {
			rmSync(TEST_DIR, { recursive: true, force: true });
			if (origDataDir !== undefined) {
				process.env.QUICKCHR_DATA_DIR = origDataDir;
			} else {
				delete process.env.QUICKCHR_DATA_DIR;
			}
			_resetSocketCache();
		});

		test("resolves mcast socket", () => {
			createNamedSocket("mylink", { mode: "mcast", port: 4000, mcastGroup: "230.0.0.1" });
			const result = resolveNetworkConfig(
				cfg({ type: "socket", name: "mylink" }),
				linuxCtx(),
			);
			const netdev = resolved(result).qemuNetdevArgs[1];
			// localaddr= pins the group to loopback rather than the LAN NIC (#409).
			expect(netdev).toBe("socket,id=net0,mcast=230.0.0.1:4000,localaddr=127.0.0.1");
		});

		test("an mcast socket with the default group is still confined to loopback", () => {
			createNamedSocket("default-group", { mode: "mcast", port: 4002 });
			const result = resolveNetworkConfig(
				cfg({ type: "socket", name: "default-group" }),
				linuxCtx(),
			);
			expect(resolved(result).qemuNetdevArgs[1]).toBe("socket,id=net0,mcast=230.0.0.1:4002,localaddr=127.0.0.1");
		});

		test("an mcast socket on Windows is refused before spawn, and names listen-connect", () => {
			// QEMU binds the group address and Winsock refuses it, so QEMU would exit at
			// startup with "can't bind ip=…" — refused here instead, as dgram is.
			createNamedSocket("win-mcast", { mode: "mcast", port: 4003 });
			expect(() =>
				resolveNetworkConfig(cfg({ type: "socket", name: "win-mcast" }), {
					platform: { os: "win32", hostArch: "x64", packageManager: "winget", accelAvailable: [] },
					machine: "chr1",
				}),
			).toThrow(/Named socket "win-mcast" is a UDP multicast link\. QEMU cannot open UDP multicast on Windows/);
			let caught: unknown;
			try {
				resolveNetworkConfig(cfg({ type: "socket", name: "win-mcast" }), {
					platform: { os: "win32", hostArch: "x64", packageManager: "winget", accelAvailable: [] },
				});
			} catch (e) {
				caught = e;
			}
			expect(caught).toBeInstanceOf(QuickCHRError);
			expect((caught as QuickCHRError).code).toBe("NETWORK_UNAVAILABLE");
			expect((caught as QuickCHRError).installHint).toContain("--mode listen-connect");
		});

		// Before #158 the role came from `entry.members.length === 0` at resolve time.
		// `registerSocketMembers()` runs *before* `resolveAllNetworks()`, so the starting
		// machine had always added itself by then and `isFirst` was never true: every
		// member resolved to `connect=`, nobody listened, and listen-connect was a dead
		// link for its whole life. The role now comes from the persisted slot.
		test("resolves listen-connect: the machine holding slot 0 listens", () => {
			createNamedSocket("mylink", { mode: "listen-connect", port: 4000 });
			addSocketMember("mylink", "chr1");
			const result = resolveNetworkConfig(
				cfg({ type: "socket", name: "mylink" }),
				{ ...linuxCtx(), machine: "chr1" },
			);
			expect(resolved(result).qemuNetdevArgs[1]).toBe("socket,id=net0,listen=127.0.0.1:4000");
		});

		test("resolves listen-connect: the machine holding slot 1 connects", () => {
			createNamedSocket("mylink", { mode: "listen-connect", port: 4000 });
			addSocketMember("mylink", "chr1");
			addSocketMember("mylink", "chr2");
			const result = resolveNetworkConfig(
				cfg({ type: "socket", name: "mylink" }),
				{ ...linuxCtx(), machine: "chr2" },
			);
			expect(resolved(result).qemuNetdevArgs[1]).toBe("socket,id=net0,connect=127.0.0.1:4000");
		});

		// #356: the netdev behind listen-connect follows the QEMU version. A stream connector
		// with a reconnect option reattaches to a restarted listener; a legacy connect= never does.
		describe("listen-connect backend by QEMU version (#356)", () => {
			beforeEach(() => {
				createNamedSocket("mylink", { mode: "listen-connect", port: 4000 });
				addSocketMember("mylink", "chr1");
				addSocketMember("mylink", "chr2");
			});
			const netdevFor = (machine: string, qemuVersion?: string) => {
				return resolved(resolveNetworkConfig(
					cfg({ type: "socket", name: "mylink" }),
					{ ...linuxCtx(), machine, qemuVersion },
				)).qemuNetdevArgs[1];
			};

			test.each(["9.2.0", "10.2.1", "11.1.2"])("QEMU %s: stream pair, connector retries with reconnect-ms", (v) => {
				expect(netdevFor("chr1", v)).toBe("stream,id=net0,server=on,addr.type=inet,addr.host=127.0.0.1,addr.port=4000");
				expect(netdevFor("chr2", v)).toBe(
					"stream,id=net0,server=off,addr.type=inet,addr.host=127.0.0.1,addr.port=4000,reconnect-ms=200",
				);
			});

			test.each(["8.0.0", "8.2.2", "9.1.3"])("QEMU %s: stream pair, connector retries with reconnect (seconds)", (v) => {
				expect(netdevFor("chr1", v)).toBe("stream,id=net0,server=on,addr.type=inet,addr.host=127.0.0.1,addr.port=4000");
				expect(netdevFor("chr2", v)).toBe(
					"stream,id=net0,server=off,addr.type=inet,addr.host=127.0.0.1,addr.port=4000,reconnect=1",
				);
			});

			test.each([["7.2.0"], ["7.1.0"], [undefined], ["garbage"]])("QEMU %s: legacy socket pair", (v) => {
				expect(netdevFor("chr1", v)).toBe("socket,id=net0,listen=127.0.0.1:4000");
				expect(netdevFor("chr2", v)).toBe("socket,id=net0,connect=127.0.0.1:4000");
			});

			test("listenConnectBackend picks the band", () => {
				expect(listenConnectBackend("11.1.2")).toBe("stream-ms");
				expect(listenConnectBackend("9.2")).toBe("stream-ms");
				expect(listenConnectBackend("9.1.9")).toBe("stream-s");
				expect(listenConnectBackend("8.0")).toBe("stream-s");
				expect(listenConnectBackend("7.2.15")).toBe("legacy");
				expect(listenConnectBackend(undefined)).toBe("legacy");
				expect(listenConnectBackend("")).toBe("legacy");
			});

			test("only a stream listener records its port for the launch checks", () => {
				const resolve = (machine: string, qemuVersion?: string) => resolved(resolveNetworkConfig(
					cfg({ type: "socket", name: "mylink" }),
					{ ...linuxCtx(), machine, qemuVersion },
				));
				expect(resolve("chr1", "11.1.2").streamListen).toEqual({ link: "mylink", port: 4000, reportsListening: true });
				expect(resolve("chr1", "9.0.0").streamListen).toEqual({ link: "mylink", port: 4000, reportsListening: true });
				expect(resolve("chr1", "8.2.2").streamListen).toEqual({ link: "mylink", port: 4000, reportsListening: false });
				expect(resolve("chr2", "11.1.2").streamListen).toBeUndefined();
				expect(resolve("chr1", "7.2.0").streamListen).toBeUndefined();
				expect(resolve("chr1").streamListen).toBeUndefined();
			});

			test("every form stays on loopback (#355)", () => {
				for (const v of ["11.1.2", "8.2.2", "7.2.0", undefined]) {
					for (const slot of [0, 1]) {
						const netdev = listenConnectNetdev("net0", 4000, slot, v);
						expect(netdev).toContain("127.0.0.1");
						expect(netdev).not.toMatch(/listen=(0\.0\.0\.0)?:4000|addr\.host=0\.0\.0\.0/);
					}
				}
			});
		});

		test("resolves dgram to a unix pair, each end pointing at the other's slot", () => {
			createNamedSocket("mylink", { mode: "dgram" });
			addSocketMember("mylink", "chr1");
			addSocketMember("mylink", "chr2");

			const first = resolveNetworkConfig(
				cfg({ type: "socket", name: "mylink" }),
				{ ...linuxCtx(), machine: "chr1" },
			);
			const second = resolveNetworkConfig(
				cfg({ type: "socket", name: "mylink" }),
				{ ...linuxCtx(), machine: "chr2" },
			);
			const a = socketEndpointPath("mylink", 0);
			const b = socketEndpointPath("mylink", 1);
			expect(resolved(first).qemuNetdevArgs[1]).toBe(
				`dgram,id=net0,local.type=unix,local.path=${a},remote.type=unix,remote.path=${b}`,
			);
			expect(resolved(second).qemuNetdevArgs[1]).toBe(
				`dgram,id=net0,local.type=unix,local.path=${b},remote.type=unix,remote.path=${a}`,
			);
		});

		test("dgram on Windows is refused, and names the transport to use instead", () => {
			createNamedSocket("mylink", { mode: "dgram" });
			addSocketMember("mylink", "chr1");
			expect(() =>
				resolveNetworkConfig(cfg({ type: "socket", name: "mylink" }), {
					platform: { os: "win32", hostArch: "x64", packageManager: "winget", accelAvailable: [] },
					machine: "chr1",
				}),
			).toThrow(/--mode listen-connect/);
		});

		test("dgram on QEMU older than 7.2 is refused before spawn", () => {
			createNamedSocket("mylink", { mode: "dgram" });
			addSocketMember("mylink", "chr1");
			expect(() =>
				resolveNetworkConfig(cfg({ type: "socket", name: "mylink" }), {
					...linuxCtx(), machine: "chr1", qemuVersion: "7.1.0",
				}),
			).toThrow(/QEMU 7.2 or newer \(found 7.1.0\)/);
		});

		test("an unknown QEMU version does not block dgram", () => {
			// Refusing to run on a QEMU we merely failed to parse is worse than the error
			// the spawn itself would give.
			createNamedSocket("mylink", { mode: "dgram" });
			addSocketMember("mylink", "chr1");
			const result = resolveNetworkConfig(
				cfg({ type: "socket", name: "mylink" }),
				{ ...linuxCtx(), machine: "chr1" },
			);
			expect(resolved(result).qemuNetdevArgs[1]).toContain("dgram,id=net0");
		});

		test("a machine holding no endpoint on a pair link is refused", () => {
			createNamedSocket("mylink", { mode: "dgram" });
			addSocketMember("mylink", "chr1");
			expect(() =>
				resolveNetworkConfig(cfg({ type: "socket", name: "mylink" }), {
					...linuxCtx(), machine: "stranger",
				}),
			).toThrow(QuickCHRError);
		});

		test("throws when socket not found", () => {
			expect(() =>
				resolveNetworkConfig(
					cfg({ type: "socket", name: "missing" }),
					linuxCtx(),
				),
			).toThrow(QuickCHRError);
		});
	});

	// ── Stream listener port checks (#356) ────────────────────────────
	// QEMU binds a stream listener asynchronously: on a port in use it keeps running and
	// reports the failure only in `info network`, where the legacy listener exited.

	describe("stream listener port checks (#356)", () => {
		const listening = (id: string, port: number, reportsListening = true): NetworkConfig => ({
			specifier: { type: "socket", name: "busy-link" },
			id,
			resolved: { qemuNetdevArgs: [], streamListen: { link: "busy-link", port, reportsListening } },
		});

		test("a port in use is refused before spawn, naming the link and port", () => {
			const holder = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
			try {
				expect(() => assertStreamListenPortsFree([listening("net1", holder.port)]))
					.toThrow(new RegExp(`"busy-link" listens on 127\\.0\\.0\\.1:${holder.port}, and that port is in use`));
			} finally {
				holder.stop(true);
			}
		});

		test("a free port passes, and NICs that don't listen are not probed", () => {
			const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
			const port = probe.port;
			probe.stop(true);
			expect(() => assertStreamListenPortsFree([listening("net1", port), cfg("user")])).not.toThrow();
		});

		test("info network: a failed bind (QEMU 9.0+ text) is reported for that listener only", () => {
			// Captured from QEMU 11.1.2 with a NIC attached to each netdev.
			const info = [
				"virtio-net-pci.0: index=0,type=nic,model=virtio-net-pci,macaddr=02:00:00:00:00:01\r",
				" \\ net0: index=0,type=user,net=10.0.2.0,restrict=off\r",
				"virtio-net-pci.1: index=0,type=nic,model=virtio-net-pci,macaddr=02:00:00:00:00:02\r",
				" \\ net1: index=0,type=stream,error: Failed to find an available port: Address already in use\r",
				"virtio-net-pci.2: index=0,type=nic,model=virtio-net-pci,macaddr=02:00:00:00:00:03\r",
				" \\ net2: index=0,type=stream,listening\r",
			].join("\n");
			const states = streamListenerStates(info, [cfg("user", "net0"), listening("net1", 4100), listening("net2", 4101)]);
			expect(states.map((s) => [s.net.id, s.state, s.detail])).toEqual([
				["net1", "failed", "Failed to find an available port: Address already in use"],
				["net2", "listening", "listening"],
			]);
			const failed = states[0];
			if (!failed) throw new Error("no state");
			const error = streamListenerFailure(failed);
			expect(error.code).toBe("NETWORK_UNAVAILABLE");
			expect(error.message).toContain('"busy-link": QEMU could not listen on 127.0.0.1:4100 (Failed to find an available port');
		});

		test("info network: QEMU 8.x's bare 'connection error' is a failed bind", () => {
			const states = streamListenerStates(" \\ net1: index=0,type=stream,connection error\r", [listening("net1", 4100, false)]);
			expect(states.map((s) => [s.state, s.detail])).toEqual([["failed", "connection error"]]);
		});

		test("info network: QEMU 8.x's empty status is a bound listener, on 9.0+ it is pending", () => {
			// QEMU 8.x (net/stream.c before 9.0) sets no status for a bound listener with no
			// peer; 9.0 added `initializing` and `listening`. test/lab/tcp-pair-recovery saw
			// the empty status on 8.2.2.
			for (const info of [" \\ net1: index=0,type=stream,\r", " \\ net1: index=0,type=stream\r"]) {
				expect(streamListenerStates(info, [listening("net1", 4100, false)])[0]?.state).toBe("listening");
				expect(streamListenerStates(info, [listening("net1", 4100, true)])[0]?.state).toBe("pending");
			}
			// A missing line is pending on either.
			expect(streamListenerStates("", [listening("net1", 4100, false)])[0]?.state).toBe("pending");
		});

		test("info network: initializing, or no line yet, is pending", () => {
			expect(streamListenerStates(" \\ net1: index=0,type=stream,initializing\r", [listening("net1", 4100)])[0]?.state).toBe("pending");
			expect(streamListenerStates("", [listening("net1", 4100)])[0]?.state).toBe("pending");
			const pending = streamListenerStates("", [listening("net1", 4100)])[0];
			if (!pending) throw new Error("no state");
			expect(streamListenerFailure(pending).message).toContain("did not confirm it is listening on 127.0.0.1:4100");
		});

		test("info network: a connected listener is settled, and a similar netdev id is not matched", () => {
			const info = " \\ net1: index=0,type=stream,tcp:127.0.0.1:4100\r\n \\ net10: index=0,type=stream,error: x\r";
			expect(streamListenerStates(info, [listening("net1", 4100)]).map((s) => s.state)).toEqual(["listening"]);
		});
	});

	// ── Socket: listen/connect/mcast ──────────────────────────────────

	describe("socket-listen", () => {
		test("resolves direct listen", () => {
			const result = resolveNetworkConfig(
				cfg({ type: "socket-listen", port: 4001 }),
				linuxCtx(),
			);
			const netdev = resolved(result).qemuNetdevArgs[1];
			expect(netdev).toBe("socket,id=net0,listen=127.0.0.1:4001");
		});
	});

	describe("socket-connect", () => {
		test("resolves direct connect", () => {
			const result = resolveNetworkConfig(
				cfg({ type: "socket-connect", port: 4001 }),
				linuxCtx(),
			);
			const netdev = resolved(result).qemuNetdevArgs[1];
			expect(netdev).toBe("socket,id=net0,connect=127.0.0.1:4001");
		});
	});

	describe("socket-mcast", () => {
		test("resolves direct mcast", () => {
			const result = resolveNetworkConfig(
				cfg({ type: "socket-mcast", group: "230.0.0.1", port: 4001 }),
				macCtx(),
			);
			const netdev = resolved(result).qemuNetdevArgs[1];
			expect(netdev).toBe("socket,id=net0,mcast=230.0.0.1:4001,localaddr=127.0.0.1");
		});

		test("direct mcast on Windows is refused before spawn", () => {
			expect(() =>
				resolveNetworkConfig(cfg({ type: "socket-mcast", group: "230.0.0.1", port: 4001 }), {
					platform: { os: "win32", hostArch: "x64", packageManager: "winget", accelAvailable: [] },
				}),
			).toThrow(/socket:mcast:230\.0\.0\.1:4001 is UDP multicast\. QEMU cannot open UDP multicast on Windows/);
		});
	});

	// ── TAP ───────────────────────────────────────────────────────────

	describe("tap", () => {
		test("resolves on Linux", () => {
			const result = resolveNetworkConfig(
				cfg({ type: "tap", ifname: "tap-chr0" }),
				linuxCtx(),
			);
			const netdev = resolved(result).qemuNetdevArgs[1];
			expect(netdev).toBe(
				"tap,id=net0,ifname=tap-chr0,script=no,downscript=no",
			);
		});

		test("throws on macOS", () => {
			expect(() =>
				resolveNetworkConfig(
					cfg({ type: "tap", ifname: "tap-chr0" }),
					macCtx(),
				),
			).toThrow(QuickCHRError);
		});
	});

	// ── Device args ───────────────────────────────────────────────────

	describe("device args", () => {
		test("always includes virtio-net-pci device", () => {
			const result = resolveNetworkConfig(cfg("user"), linuxCtx());
			const args = resolved(result).qemuNetdevArgs;
			expect(args).toContain("-device");
			expect(args).toContain("virtio-net-pci,netdev=net0");
		});

		test("uses correct id in device arg", () => {
			const result = resolveNetworkConfig(cfg("user", "net2"), linuxCtx());
			expect(resolved(result).qemuNetdevArgs).toContain(
				"virtio-net-pci,netdev=net2",
			);
		});
	});
});

// ── Batch resolver ──────────────────────────────────────────────────

describe("resolveAllNetworks", () => {
	test("resolves multiple configs", () => {
		const configs = [
			cfg("user", "net0"),
			cfg({ type: "socket-listen", port: 4001 }, "net1"),
		];
		const results = resolveAllNetworks(configs, linuxCtx());
		expect(results).toHaveLength(2);
		expect(results[0]?.resolved).toBeDefined();
		expect(results[1]?.resolved).toBeDefined();
	});

	test("throws on multiple user-mode NICs", () => {
		const configs = [
			cfg("user", "net0"),
			cfg("user", "net1"),
		];
		expect(() => resolveAllNetworks(configs, linuxCtx())).toThrow(
			QuickCHRError,
		);
	});

	test("emits one -netdev stream per socket_vmnet network (reconnect-ms on 9.2+); argv only", () => {
		const configs = [
			cfg("user", "net0"),
			cfg("shared", "net1"),
			cfg({ type: "bridged", iface: "en0" }, "net2"),
		];
		const ctx = { ...macCtx(MOCK_SVN), qemuVersion: "11.1.1" };
		const netdevs = resolveAllNetworks(configs, ctx).map((c) => resolved(c).qemuNetdevArgs[1]);
		expect(netdevs[1]).toBe(
			`stream,id=net1,server=off,addr.type=unix,addr.path=/opt/homebrew/var/run/socket_vmnet,reconnect-ms=${SOCKET_VMNET_RECONNECT_MS}`,
		);
		expect(netdevs[2]).toBe(
			`stream,id=net2,server=off,addr.type=unix,addr.path=/opt/homebrew/var/run/socket_vmnet.bridged.en0,reconnect-ms=${SOCKET_VMNET_RECONNECT_MS}`,
		);
	});

	test("records each socket_vmnet socket so launch can probe it before spawning", () => {
		const configs = [
			cfg("user", "net0"),
			cfg("shared", "net1"),
			cfg({ type: "bridged", iface: "en0" }, "net2"),
		];
		const paths = resolveAllNetworks(configs, macCtx(MOCK_SVN)).map((c) => resolved(c).socketVmnetPath);
		expect(paths).toEqual([
			undefined,
			"/opt/homebrew/var/run/socket_vmnet",
			"/opt/homebrew/var/run/socket_vmnet.bridged.en0",
		]);
	});

	test("preserves original config fields", () => {
		const original = cfg("user", "net0");
		const results = resolveAllNetworks([original], linuxCtx());
		expect(results[0]?.specifier).toBe("user");
		expect(results[0]?.id).toBe("net0");
	});
});

describe("socketVmnetNetdev", () => {
	const sock = "/var/run/socket_vmnet.bridged.en0";
	const plain = `stream,id=net1,server=off,addr.type=unix,addr.path=${sock}`;

	test("refuses QEMU older than 7.2 (no -netdev stream)", () => {
		expect(() => socketVmnetNetdev("net1", sock, "7.1.0")).toThrow(/QEMU 7\.2 or newer/);
	});

	test("QEMU 7.2 through 9.1 attach without reconnect-ms", () => {
		expect(socketVmnetNetdev("net1", sock, "7.2.0")).toBe(plain);
		expect(socketVmnetNetdev("net1", sock, "9.1.3")).toBe(plain);
	});

	test("QEMU 9.2+ re-attaches after a daemon restart", () => {
		const withReconnect = `${plain},reconnect-ms=${SOCKET_VMNET_RECONNECT_MS}`;
		expect(socketVmnetNetdev("net1", sock, "9.2.0")).toBe(withReconnect);
		expect(socketVmnetNetdev("net1", sock, "11.1.1")).toBe(withReconnect);
	});

	test("an unknown QEMU version gets the plain form rather than an error", () => {
		expect(socketVmnetNetdev("net1", sock)).toBe(plain);
	});
});
