import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertNoMcastOnWindows } from "../../src/lib/network.ts";
import { buildNetworkArgs } from "../../src/lib/qemu.ts";
import { QuickCHR } from "../../src/lib/quickchr.ts";
import {
	_resetSocketCache,
	_setMcastHostPlatform,
	createNamedSocket,
	getNamedSocket,
	listNamedSockets,
} from "../../src/lib/socket-registry.ts";
import { QuickCHRError, type NetworkConfig } from "../../src/lib/types.ts";

/**
 * UDP multicast is refused on Windows wherever quickchr would otherwise write or spawn
 * something no Windows host can use (#344): creating a link, adding or freshly starting
 * a machine, and QEMU's fallback netdev path. Launch-time resolution has its own tests in
 * network-resolution.test.ts. The platform comes from a test seam the unit preload pins
 * to Linux, so every test here sets "win32" itself and the suite means the same thing on
 * every runner.
 */

const TEST_DIR = mkdtempSync(join(tmpdir(), "qchr-mcast-win-"));
const origDataDir = process.env.QUICKCHR_DATA_DIR;

beforeEach(() => {
	rmSync(TEST_DIR, { recursive: true, force: true });
	mkdirSync(TEST_DIR, { recursive: true });
	process.env.QUICKCHR_DATA_DIR = TEST_DIR;
	_resetSocketCache();
	_setMcastHostPlatform("win32");
});

afterEach(() => {
	_setMcastHostPlatform("linux");
	rmSync(TEST_DIR, { recursive: true, force: true });
	if (origDataDir !== undefined) process.env.QUICKCHR_DATA_DIR = origDataDir;
	else delete process.env.QUICKCHR_DATA_DIR;
	_resetSocketCache();
});

function caught(fn: () => unknown): QuickCHRError {
	try {
		fn();
	} catch (e) {
		expect(e).toBeInstanceOf(QuickCHRError);
		return e as QuickCHRError;
	}
	throw new Error("expected a QuickCHRError, nothing was thrown");
}

const raw = (group = "230.0.0.1", port = 4001): NetworkConfig =>
	({ specifier: { type: "socket-mcast", group, port }, id: "net0" });
const named = (name: string): NetworkConfig =>
	({ specifier: { type: "socket", name }, id: "net0" });

describe("creating an mcast link on Windows", () => {
	test("is INVALID_NETWORK, names listen-connect, and writes nothing", () => {
		const err = caught(() => createNamedSocket("segment", { mode: "mcast" }));
		expect(err.code).toBe("INVALID_NETWORK");
		expect(err.message).toContain("Winsock");
		expect(err.message).toContain("Linux only");
		expect(err.installHint).toContain("--mode listen-connect");
		// Not even the registry directory or its lock: the refusal comes before the lock.
		expect(existsSync(join(TEST_DIR, "networks"))).toBe(false);
		_resetSocketCache();
		expect(getNamedSocket("segment")).toBeUndefined();
	});

	test("the pair transports are still created", () => {
		expect(createNamedSocket("pair", { mode: "listen-connect" }).mode).toBe("listen-connect");
	});

	test("on Linux the same call succeeds", () => {
		_setMcastHostPlatform("linux");
		expect(createNamedSocket("segment", { mode: "mcast" }).mode).toBe("mcast");
	});
});

describe("assertNoMcastOnWindows", () => {
	test("refuses a raw socket:mcast NIC", () => {
		const err = caught(() => assertNoMcastOnWindows([raw()]));
		expect(err.code).toBe("INVALID_NETWORK");
		expect(err.message).toContain("socket:mcast:230.0.0.1:4001");
		expect(err.installHint).toContain("listen-connect");
	});

	test("refuses a named socket that already exists as an mcast link", () => {
		// A link made on Linux in a shared data dir, or by a quickchr before #344.
		_setMcastHostPlatform("linux");
		createNamedSocket("segment", { mode: "mcast" });
		_setMcastHostPlatform("win32");
		const err = caught(() => assertNoMcastOnWindows([named("segment")]));
		expect(err.code).toBe("INVALID_NETWORK");
		expect(err.message).toContain('Named socket "segment"');
		expect(err.installHint).toContain("quickchr networks sockets create segment --mode listen-connect");
	});

	test("leaves an unknown named socket and a pair link alone", () => {
		createNamedSocket("pair", { mode: "listen-connect" });
		expect(() => assertNoMcastOnWindows([named("not-yet"), named("pair"), { specifier: "user", id: "net1" }])).not.toThrow();
	});

	test("does nothing off Windows", () => {
		expect(() => assertNoMcastOnWindows([raw()], "linux")).not.toThrow();
		expect(() => assertNoMcastOnWindows([raw()], "darwin")).not.toThrow();
	});
});

describe("adding a machine with mcast on Windows", () => {
	test("is refused before the machine directory, a download or a QEMU check", async () => {
		const err = await QuickCHR.add({
			name: "win-mcast",
			version: "7.25.2",
			networks: ["user", { type: "socket-mcast", group: "230.0.0.1", port: 4001 }],
		}).then(() => undefined, (e: unknown) => e);
		expect(err).toBeInstanceOf(QuickCHRError);
		expect((err as QuickCHRError).code).toBe("INVALID_NETWORK");
		const machines = join(TEST_DIR, "machines");
		expect(existsSync(machines) ? readdirSync(machines) : []).toEqual([]);
	});
});

describe("a refused machine request touches nothing", () => {
	test("add() with no version refuses before the channel lookup", async () => {
		const realFetch = globalThis.fetch;
		let fetches = 0;
		globalThis.fetch = (async () => {
			fetches++;
			return new Response("unavailable", { status: 503 });
		}) as unknown as typeof fetch;
		try {
			const err = await QuickCHR.add({
				name: "win-mcast",
				networks: ["user", { type: "socket-mcast", group: "230.0.0.1", port: 4001 }],
			}).then(() => undefined, (e: unknown) => e);
			expect((err as QuickCHRError).code).toBe("INVALID_NETWORK");
			expect(fetches).toBe(0);
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	test("add() checks again after the channel lookup: a link that turns mcast meanwhile is refused", async () => {
		// Another process sharing the data dir creates the link while add() resolves the
		// channel. The early check saw no link; the second one must see it (#344 review).
		const realFetch = globalThis.fetch;
		globalThis.fetch = (async () => {
			_setMcastHostPlatform("linux");
			createNamedSocket("shared", { mode: "mcast" });
			_setMcastHostPlatform("win32");
			return new Response("7.25.2 1700000000\n");
		}) as unknown as typeof fetch;
		try {
			const err = await QuickCHR.add({
				name: "win-race",
				networks: ["user", { type: "socket", name: "shared" }],
			}).then(() => undefined, (e: unknown) => e);
			expect((err as QuickCHRError).code).toBe("INVALID_NETWORK");
			expect((err as QuickCHRError).message).toContain('Named socket "shared"');
			const machines = join(TEST_DIR, "machines");
			expect(existsSync(machines) ? readdirSync(machines) : []).toEqual([]);
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	// Both ways a fresh start names a channel: `channel`, and a channel name as `version`.
	for (const [label, pick] of [["channel", { channel: "stable" }], ["version", { version: "stable" }]] as const) {
		test(`a fresh start() with ${label}: "stable" checks again after the lookup, before storage or the image`, async () => {
			const realFetch = globalThis.fetch;
			let fetches = 0;
			globalThis.fetch = (async () => {
				fetches++;
				_setMcastHostPlatform("linux");
				createNamedSocket("shared", { mode: "mcast" });
				_setMcastHostPlatform("win32");
				return new Response("7.25.2 1700000000\n");
			}) as unknown as typeof fetch;
			try {
				const err = await QuickCHR.start({
					name: `win-start-race-${label}`,
					...pick,
					networks: ["user", { type: "socket", name: "shared" }],
				}).then(() => undefined, (e: unknown) => e);
				expect((err as QuickCHRError).code).toBe("INVALID_NETWORK");
				// Only the channel lookup: no image download followed it.
				expect(fetches).toBe(1);
			} finally {
				globalThis.fetch = realFetch;
			}
		});
	}

	// A named link that doesn't exist yet is looked up before the raw mcast NIC is
	// reached; the lookup must not create the registry directory (#344 review).
	for (const call of ["add", "start"] as const) {
		test(`${call}() with a new named link and an mcast NIC leaves no networks/ directory`, async () => {
			const opts = {
				name: `win-${call}`,
				version: "7.25.2",
				networks: ["user", { type: "socket", name: "new-link" }, { type: "socket-mcast", group: "230.0.0.1", port: 4001 }],
			} as Parameters<typeof QuickCHR.add>[0];
			const err = await (call === "add" ? QuickCHR.add(opts) : QuickCHR.start(opts)).then(() => undefined, (e: unknown) => e);
			expect((err as QuickCHRError).code).toBe("INVALID_NETWORK");
			expect(existsSync(join(TEST_DIR, "networks"))).toBe(false);
		});
	}
});

describe("registry reads don't create networks/", () => {
	test("a missing directory lists as empty, and stays missing", () => {
		expect(listNamedSockets()).toEqual([]);
		expect(existsSync(join(TEST_DIR, "networks"))).toBe(false);
	});

	test("a file where the directory should be is STATE_ERROR, not an empty registry", () => {
		writeFileSync(join(TEST_DIR, "networks"), "");
		const err = caught(() => listNamedSockets());
		expect(err.code).toBe("STATE_ERROR");
		expect(err.message).toContain("named socket registry");
	});
});

describe("QEMU's fallback netdev path on Windows", () => {
	test("refuses an unresolved socket-mcast NIC instead of emitting it", () => {
		const err = caught(() => buildNetworkArgs([], {}, [raw()]));
		expect(err.code).toBe("NETWORK_UNAVAILABLE");
		expect(err.message).toContain("Winsock");
	});

	test("still emits it on Linux", () => {
		_setMcastHostPlatform("linux");
		const args: string[] = [];
		buildNetworkArgs(args, {}, [raw()]);
		expect(args).toContain("socket,id=net0,mcast=230.0.0.1:4001,localaddr=127.0.0.1");
	});
});
