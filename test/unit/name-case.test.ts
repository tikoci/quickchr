/**
 * #417: machine and named-socket names are case-insensitive on every OS. `lab` finds a
 * saved `Lab`; creating `lab` beside `Lab` is refused; two saved names that differ only in
 * case (possible only on a case-sensitive filesystem) are reached only by exact spelling,
 * and doctor names them.
 *
 * These run the same code path on every host: resolution reads the directory listing, so
 * a Linux run with a directory spelled `Lab` is the macOS/Windows case.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalName, caseCollisions } from "../../src/lib/names.ts";
import { claimNewMachine, QuickCHR, registerAndResolveNetworks } from "../../src/lib/quickchr.ts";
import { deleteInstanceCredentials, getInstanceCredentials, saveInstanceCredentials, snapshotInstanceCredentials } from "../../src/lib/credentials.ts";
import { assertNicPropertiesUnchanged } from "../../src/lib/network.ts";
import { createLogger } from "../../src/lib/log.ts";
import {
	_resetSocketCache,
	_setMcastHostPlatform,
	_setOwnWriteGraceMs,
	createNamedSocket,
	getNamedSocket,
	getSocketSlot,
	joinNamedSocket,
	removeNamedSocket,
	removeSocketMember,
	resolveSocketName,
} from "../../src/lib/socket-registry.ts";
import * as registry from "../../src/lib/socket-registry.ts";
import { secretGetSync, secretNamesSync } from "../../src/lib/secrets.ts";
import { resolveMachineName } from "../../src/lib/state.ts";
import { PCI_LAYOUT_VERSION } from "../../src/lib/pci-layout.ts";
import { QuickCHRError, type MachineState } from "../../src/lib/types.ts";
import { generateMachineName } from "../../src/lib/versions.ts";

const origDataDir = process.env.QUICKCHR_DATA_DIR;
let dataDir: string;

beforeEach(() => {
	dataDir = mkdtempSync(join(tmpdir(), "qchr-417-"));
	process.env.QUICKCHR_DATA_DIR = dataDir;
	_resetSocketCache();
});

afterEach(() => {
	// Back to the preload's "linux", not the real platform: later files on Windows create
	// mcast fixtures and rely on it.
	_setMcastHostPlatform("linux");
	rmSync(dataDir, { recursive: true, force: true });
	if (origDataDir !== undefined) process.env.QUICKCHR_DATA_DIR = origDataDir;
	else delete process.env.QUICKCHR_DATA_DIR;
	_resetSocketCache();
});

/** A saved, stopped machine spelled exactly `name` on disk. */
function saved(name: string, portBase = 19300): MachineState {
	const machineDir = join(dataDir, "machines", name);
	const state: MachineState = {
		name, version: "7.22.1", arch: "x86", cpu: 1, mem: 256,
		networks: [{ specifier: "user", id: "net0", mac: "02:00:00:00:00:01" }],
		ports: { http: { name: "http", host: portBase, guest: 80, proto: "tcp" } },
		packages: [], portBase, excludePorts: [], extraPorts: [],
		createdAt: "2026-12-01T00:00:00.000Z", status: "stopped", machineDir,
		pciLayout: PCI_LAYOUT_VERSION,
	};
	mkdirSync(machineDir, { recursive: true });
	writeFileSync(join(machineDir, "machine.json"), JSON.stringify(state, null, "\t"));
	writeFileSync(join(machineDir, "disk.img"), "");
	return state;
}

/** Whether the test's filesystem folds case (macOS, Windows): there `Lab` and `lab` are
 *  one directory, so a fixture with both can't exist. */
let _caseInsensitive: boolean | undefined;
function caseInsensitiveFs(): boolean {
	if (_caseInsensitive === undefined) {
		const dir = mkdtempSync(join(tmpdir(), "qchr-case-"));
		try {
			writeFileSync(join(dir, "a"), "");
			_caseInsensitive = existsSync(join(dir, "A"));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
	return _caseInsensitive;
}

const registryFiles = () => readdirSync(join(dataDir, "networks")).filter((f) => f.endsWith(".json"));

function caught(fn: () => unknown): QuickCHRError {
	try {
		fn();
	} catch (e) {
		expect(e).toBeInstanceOf(QuickCHRError);
		return e as QuickCHRError;
	}
	throw new Error("expected a QuickCHRError, nothing was thrown");
}

describe("canonicalName (#417)", () => {
	test("exact match wins, one case-insensitive match resolves, none is a new name", () => {
		expect(canonicalName("lab", ["Lab", "lab"], "machine")).toBe("lab");
		expect(canonicalName("LAB", ["Lab", "other"], "machine")).toBe("Lab");
		expect(canonicalName("new", ["Lab"], "machine")).toBe("new");
	});

	test("two case-insensitive matches and no exact one is STATE_ERROR naming both", () => {
		const err = caught(() => canonicalName("LAB", ["Lab", "lab"], "machine"));
		expect(err.code).toBe("STATE_ERROR");
		expect(err.message).toContain('"Lab" and "lab"');
		expect(err.message).toContain("case-insensitive");
	});

	test("caseCollisions groups names that differ only in case", () => {
		expect(caseCollisions(["Lab", "x", "lab", "LAB", "y"])).toEqual([["LAB", "Lab", "lab"]]);
		expect(caseCollisions(["a", "b"])).toEqual([]);
	});

	test("generated names skip a slot taken in another case", () => {
		expect(generateMachineName("7.22.1", "x86", ["7.22.1-X86-1"])).toBe("7.22.1-x86-2");
	});
});

describe("machine names (#417)", () => {
	test("get and resolveMachineName find the saved spelling", () => {
		saved("Lab");
		expect(resolveMachineName("lab")).toBe("Lab");
		expect(QuickCHR.get("lab")?.state.name).toBe("Lab");
		expect(QuickCHR.get("LAB")?.state.name).toBe("Lab");
	});

	test("add refuses a name that differs only in case, before writing anything", async () => {
		saved("Lab");
		await expect(QuickCHR.add({ name: "lab", version: "7.22.1", arch: "x86" })).rejects.toMatchObject({
			code: "MACHINE_EXISTS",
			message: expect.stringContaining('already exists as "Lab"'),
		});
		expect(readdirSync(join(dataDir, "machines"))).toEqual(["Lab"]);
	});

	test("start of `lab` is the saved `Lab`, not a new machine", async () => {
		saved("Lab");
		const instance = await QuickCHR.start({ name: "lab", dryRun: true });
		expect(instance.state.name).toBe("Lab");
		expect(readdirSync(join(dataDir, "machines"))).toEqual(["Lab"]);
	});

	test("remove lab removes the saved Lab", async () => {
		saved("Lab");
		const instance = QuickCHR.get("lab");
		expect(instance?.state.name).toBe("Lab");
		await instance?.remove();
		expect(readdirSync(join(dataDir, "machines"))).toEqual([]);
	});

	test("removing a leftover directory finds it in another case", () => {
		mkdirSync(join(dataDir, "machines", "Lab"), { recursive: true });
		expect(QuickCHR.removeOrphan("lab")).toBe(true);
		expect(readdirSync(join(dataDir, "machines"))).toEqual([]);
	});

	test("the #416 report: Windows' mcast refusal for a new machine doesn't hit a saved one", async () => {
		// `start --name lab --add-network socket:mcast:…` with a saved `Lab` (no mcast NIC)
		// used to take the new-machine path and be refused with INVALID_NETWORK.
		saved("Lab");
		_setMcastHostPlatform("win32");
		const instance = await QuickCHR.start({
			name: "lab",
			dryRun: true,
			networks: [{ type: "socket-mcast", group: "230.0.0.1", port: 4001 }],
		});
		expect(instance.state.name).toBe("Lab");
	});

	test.skipIf(caseInsensitiveFs())("an ambiguous name is refused; each exact spelling still works", () => {
		saved("Lab", 19300);
		saved("lab", 19310);
		expect(caught(() => QuickCHR.get("LAB")).code).toBe("STATE_ERROR");
		expect(QuickCHR.get("Lab")?.state.name).toBe("Lab");
		expect(QuickCHR.get("lab")?.state.name).toBe("lab");
	});

	test.skipIf(caseInsensitiveFs())("doctor names machines that differ only in case", async () => {
		saved("Lab", 19300);
		saved("lab", 19310);
		const result = await QuickCHR.doctor();
		const row = result.checks.find((c) => c.label === "Names that differ only in case");
		expect(row?.status).toBe("warn");
		expect(row?.detail).toContain('machines "Lab" and "lab"');
	}, 30_000);
});

describe("named socket names (#417)", () => {
	test("lookups resolve to the registry's spelling", () => {
		createNamedSocket("Sw", { mode: "listen-connect" });
		expect(resolveSocketName("sw")).toBe("Sw");
		expect(getNamedSocket("SW")?.name).toBe("Sw");
	});

	test("create refuses a name that differs only in case and leaves no second file", () => {
		createNamedSocket("Sw", { mode: "listen-connect" });
		const err = caught(() => createNamedSocket("sw", { mode: "listen-connect" }));
		expect(err.code).toBe("STATE_ERROR");
		expect(err.message).toContain('already exists as "Sw"');
		expect(readdirSync(join(dataDir, "networks")).filter((f) => f.endsWith(".json"))).toEqual(["Sw.json"]);
	});

	test("machines on socket::SW and socket::sw share one link and one set of ends", () => {
		createNamedSocket("Sw", { mode: "listen-connect" });
		mkdirSync(join(dataDir, "machines", "a"), { recursive: true });
		mkdirSync(join(dataDir, "machines", "b"), { recursive: true });
		joinNamedSocket("SW", "a");
		const entry = joinNamedSocket("sw", "b");
		expect(entry.name).toBe("Sw");
		expect(entry.endpoints).toEqual(["a", "b"]);
		expect(registryFiles()).toEqual(["Sw.json"]);
		removeSocketMember("sW", "a");
		expect(getNamedSocket("Sw")?.endpoints).toEqual([null, "b"]);
		removeSocketMember("SW", "b");
		expect(removeNamedSocket("SW")).toBe(true);
		expect(registryFiles()).toEqual([]);
	});

	test.skipIf(caseInsensitiveFs())("doctor names links that differ only in case", async () => {
		createNamedSocket("Sw", { mode: "listen-connect" });
		// A case-sensitive filesystem can hold a second spelling written before #417.
		const second = JSON.stringify({ name: "sw", mode: "listen-connect", port: 4999, createdAt: "2026-12-01T00:00:00.000Z", members: [] });
		writeFileSync(join(dataDir, "networks", "sw.json"), second);
		_resetSocketCache();
		expect(caught(() => getNamedSocket("SW")).code).toBe("STATE_ERROR");
		const result = await QuickCHR.doctor();
		const row = result.checks.find((c) => c.label === "Names that differ only in case");
		expect(row?.detail).toContain('named sockets "Sw" and "sw"');
	}, 30_000);
});

describe("review findings (#417)", () => {
	/** Another process holds the folded lock, creates `Sw` meanwhile, then releases it.
	 *  The child starts its hold only once this process has seen the lock and said so, so a
	 *  slow runner can't see the lock released before the competing call takes its turn. */
	async function otherProcessCreatesWhileLocked(): Promise<Bun.Subprocess> {
		const lockPath = join(dataDir, "networks", "sw.json.lock");
		const readyPath = join(dataDir, "parent-ready");
		const record = JSON.stringify({ name: "Sw", mode: "listen-connect", port: 4500, createdAt: "2026-12-01T00:00:00.000Z", members: [], endpoints: [null, null] });
		const script = `
			const fs = require("node:fs");
			fs.mkdirSync(${JSON.stringify(join(dataDir, "networks"))}, { recursive: true });
			const fd = fs.openSync(${JSON.stringify(lockPath)}, "wx"); fs.writeSync(fd, String(process.pid)); fs.closeSync(fd);
			for (let i = 0; i < 2000 && !fs.existsSync(${JSON.stringify(readyPath)}); i++) await Bun.sleep(5);
			await Bun.sleep(400);
			fs.writeFileSync(${JSON.stringify(join(dataDir, "networks", "Sw.json"))}, ${JSON.stringify(record)});
			fs.writeFileSync(${JSON.stringify(join(dataDir, "released-at"))}, String(Date.now()));
			fs.rmSync(${JSON.stringify(lockPath)});
		`;
		const child = Bun.spawn([process.execPath, "-e", script], { stdout: "ignore", stderr: "inherit" });
		for (let i = 0; i < 2000 && !existsSync(lockPath); i++) await Bun.sleep(5);
		expect(existsSync(lockPath)).toBe(true);
		writeFileSync(readyPath, "");
		return child;
	}

	/** Run `contend` while the other process holds the lock, and prove it did: a runner that
	 *  stalls past the hold would otherwise pass without testing the lock at all. */
	async function whileLocked<T>(contend: () => T): Promise<T> {
		const child = await otherProcessCreatesWhileLocked();
		try {
			const startedAt = Date.now();
			const result = contend();
			await child.exited;
			const releasedAt = Number(readFileSync(join(dataDir, "released-at"), "utf8"));
			expect(startedAt).toBeLessThan(releasedAt);
			return result;
		} finally {
			child.kill();
			await child.exited;
		}
	}

	test("a create that waited on another spelling's lock is refused, not a second link", async () => {
		// A third spelling: only a lock keyed by the folded name makes it wait.
		const err = await whileLocked(() => caught(() => createNamedSocket("SW", { mode: "listen-connect" })));
		expect(err.code).toBe("STATE_ERROR");
		expect(err.message).toContain('already exists as "Sw"');
		expect(registryFiles()).toEqual(["Sw.json"]);
	});

	test("a first join that waited on another spelling's lock joins that link", async () => {
		mkdirSync(join(dataDir, "machines", "a"), { recursive: true });
		const entry = await whileLocked(() => joinNamedSocket("SW", "a", { autoCreated: true }));
		expect(entry.name).toBe("Sw");
		expect(registryFiles()).toEqual(["Sw.json"]);
	});

	test("a create racing another spelling of a machine is refused under the allocation lock", async () => {
		saved("Lab");
		await expect(claimNewMachine("lab", "add", {})).rejects.toMatchObject({
			code: "MACHINE_EXISTS",
			message: expect.stringContaining('already exists as "Lab"'),
		});
	});

	test("an older spelling of this machine still holds its end, and is rewritten to the saved one", () => {
		saved("Lab");
		mkdirSync(join(dataDir, "machines", "Peer"), { recursive: true });
		mkdirSync(join(dataDir, "networks"), { recursive: true });
		const legacy = { name: "pair", mode: "listen-connect", port: 4600, createdAt: "2026-12-01T00:00:00.000Z", members: ["lab", "Peer"], endpoints: ["lab", "Peer"] };
		writeFileSync(join(dataDir, "networks", "pair.json"), JSON.stringify(legacy));
		_resetSocketCache();
		const entry = getNamedSocket("pair");
		expect(entry && getSocketSlot(entry, "Lab")).toBe(0);
		const joined = joinNamedSocket("pair", "Lab");
		expect(joined.endpoints).toEqual(["Lab", "Peer"]);
		expect(joined.members).toEqual(["Lab", "Peer"]);
		removeSocketMember("pair", "Lab");
		expect(getNamedSocket("pair")?.endpoints).toEqual([null, "Peer"]);
	});

	test.skipIf(caseInsensitiveFs())("a member spelled like another saved machine is that machine's, not this one's", () => {
		saved("Lab", 19300);
		saved("lab", 19310);
		mkdirSync(join(dataDir, "networks"), { recursive: true });
		const record = { name: "pair", mode: "listen-connect", port: 4600, createdAt: "2026-12-01T00:00:00.000Z", members: ["lab"], endpoints: ["lab", null] };
		writeFileSync(join(dataDir, "networks", "pair.json"), JSON.stringify(record));
		_resetSocketCache();
		const entry = getNamedSocket("pair");
		expect(entry && getSocketSlot(entry, "Lab")).toBeUndefined();
		expect(joinNamedSocket("pair", "Lab").endpoints).toEqual(["lab", "Lab"]);
	});

	test("two NICs on one pair link in different spellings are refused", () => {
		createNamedSocket("Sw", { mode: "listen-connect" });
		mkdirSync(join(dataDir, "machines", "m"), { recursive: true });
		const state = {
			name: "m",
			networks: [
				{ specifier: { type: "socket" as const, name: "SW" }, id: "net0" },
				{ specifier: { type: "socket" as const, name: "sw" }, id: "net1" },
			],
		} as unknown as Parameters<typeof registerAndResolveNetworks>[0];
		const err = caught(() => registerAndResolveNetworks(state, {
			platform: { os: "linux", hostArch: "x64", packageManager: "apt", accelAvailable: [] } as never,
			qemuVersion: "9.0.0",
		}, "", createLogger(() => {})));
		expect(err.code).toBe("INVALID_NETWORK");
		expect(err.message).toContain("two NICs on named socket");
		expect(getNamedSocket("Sw")?.members).toEqual([]);
	});

	test.skipIf(caseInsensitiveFs())("two legacy links that differ only in case stay two links", () => {
		createNamedSocket("Sw", { mode: "listen-connect" });
		const second = { name: "sw", mode: "listen-connect", port: 4999, createdAt: "2026-12-01T00:00:00.000Z", members: [], endpoints: [null, null] };
		writeFileSync(join(dataDir, "networks", "sw.json"), JSON.stringify(second));
		_resetSocketCache();
		mkdirSync(join(dataDir, "machines", "m"), { recursive: true });
		const state = {
			name: "m",
			networks: [
				{ specifier: { type: "socket" as const, name: "Sw" }, id: "net0" },
				{ specifier: { type: "socket" as const, name: "sw" }, id: "net1" },
			],
		} as unknown as Parameters<typeof registerAndResolveNetworks>[0];
		// One NIC on each is not one link twice.
		registerAndResolveNetworks(state, {
			platform: { os: "linux", hostArch: "x64", packageManager: "apt", accelAvailable: [] } as never,
			qemuVersion: "9.0.0",
		}, "", createLogger(() => {}));
		expect(getNamedSocket("Sw")?.members).toEqual(["m"]);
		expect(getNamedSocket("sw")?.members).toEqual(["m"]);
		// And a restatement naming the other one is a different transport, not the same NIC.
		const savedNetworks = [{ specifier: { type: "socket" as const, name: "Sw" }, id: "net0", speed: 1000 }];
		expect(caught(() => assertNicPropertiesUnchanged([{ type: "socket", name: "sw", speed: 1000 }] as never, savedNetworks as never, "m")).code).toBe("INVALID_NETWORK");
		// So is a third spelling, which names neither: the resolver refuses it as ambiguous.
		expect(caught(() => assertNicPropertiesUnchanged([{ type: "socket", name: "SW", speed: 1000 }] as never, savedNetworks as never, "m")).code).toBe("INVALID_NETWORK");
	});

	test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"with the registry unlisted, only an exact spelling restates a NIC",
		() => {
			createNamedSocket("Sw", { mode: "listen-connect" });
			const savedNetworks = [{ specifier: { type: "socket" as const, name: "Sw" }, id: "net0", speed: 1000 }];
			const networks = join(dataDir, "networks");
			chmodSync(networks, 0o300); // traversable, not listable
			try {
				expect(caught(() => assertNicPropertiesUnchanged([{ type: "socket", name: "sw", speed: 1000 }] as never, savedNetworks as never, "m")).code).toBe("INVALID_NETWORK");
				expect(() => assertNicPropertiesUnchanged([{ type: "socket", name: "Sw", speed: 1000 }] as never, savedNetworks as never, "m")).not.toThrow();
			} finally {
				chmodSync(networks, 0o755);
			}
		},
	);

	test.skipIf(caseInsensitiveFs() || process.platform === "win32" || process.getuid?.() === 0)(
		"with the machines directory unlisted, a case-variant member is left alone",
		() => {
			saved("Lab", 19300);
			saved("lab", 19310);
			mkdirSync(join(dataDir, "networks"), { recursive: true });
			const record = { name: "pair", mode: "listen-connect", port: 4600, createdAt: "2026-12-01T00:00:00.000Z", members: ["Lab", "lab"], endpoints: ["Lab", "lab"], autoCreated: true };
			writeFileSync(join(dataDir, "networks", "pair.json"), JSON.stringify(record));
			_resetSocketCache();
			const machines = join(dataDir, "machines");
			chmodSync(machines, 0o300); // traversable, not listable
			try {
				removeSocketMember("pair", "Lab");
			} finally {
				chmodSync(machines, 0o755);
			}
			const entry = getNamedSocket("pair");
			expect(entry?.members).toEqual(["lab"]);
			expect(entry?.endpoints).toEqual([null, "lab"]);
		},
	);

	test.skipIf(caseInsensitiveFs())("a member spelled like two saved machines is neither one's", () => {
		saved("Lab", 19300);
		saved("lab", 19310);
		mkdirSync(join(dataDir, "networks"), { recursive: true });
		const record = { name: "pair", mode: "listen-connect", port: 4600, createdAt: "2026-12-01T00:00:00.000Z", members: ["LAB"], endpoints: ["LAB", null], autoCreated: true };
		writeFileSync(join(dataDir, "networks", "pair.json"), JSON.stringify(record));
		_resetSocketCache();
		removeSocketMember("pair", "lab");
		expect(getNamedSocket("pair")?.members).toEqual(["LAB"]);
		const entry = getNamedSocket("pair");
		expect(entry && getSocketSlot(entry, "Lab")).toBeUndefined();
	});

	test.skipIf(caseInsensitiveFs())("a legacy link removed between the check and the joins can't give one link two NICs", () => {
		createNamedSocket("Sw", { mode: "listen-connect" });
		const second = { name: "sw", mode: "listen-connect", port: 4999, createdAt: "2026-12-01T00:00:00.000Z", members: [], endpoints: [null, null] };
		writeFileSync(join(dataDir, "networks", "sw.json"), JSON.stringify(second));
		_resetSocketCache();
		mkdirSync(join(dataDir, "machines", "m"), { recursive: true });
		const state = {
			name: "m",
			networks: [
				{ specifier: { type: "socket" as const, name: "Sw" }, id: "net0" },
				{ specifier: { type: "socket" as const, name: "sw" }, id: "net1" },
			],
		} as unknown as Parameters<typeof registerAndResolveNetworks>[0];
		// Another process removes `sw` once the first join is done.
		const join_ = registry.joinNamedSocket;
		const spy = spyOn(registry, "joinNamedSocket").mockImplementation((name, machine, opts) => {
			const entry = join_(name, machine, opts);
			if (name === "Sw") rmSync(join(dataDir, "networks", "sw.json"));
			return entry;
		});
		try {
			const err = caught(() => registerAndResolveNetworks(state, {
				platform: { os: "linux", hostArch: "x64", packageManager: "apt", accelAvailable: [] } as never,
				qemuVersion: "9.0.0",
			}, "", createLogger(() => {})));
			expect(err.code).toBe("INVALID_NETWORK");
			expect(err.message).toContain("two NICs on named socket");
		} finally {
			spy.mockRestore();
		}
		expect(getNamedSocket("Sw")?.members).toEqual([]);
	});

	test("restating a NIC property with another spelling of its link is the same NIC", () => {
		const savedNetworks = [{ specifier: { type: "socket" as const, name: "Sw" }, id: "net0", speed: 1000 }];
		expect(() => assertNicPropertiesUnchanged([{ type: "socket", name: "sw", speed: 1000 }] as never, savedNetworks as never, "m")).not.toThrow();
	});

	test("instance credentials are keyed by the saved spelling", () => {
		const home = process.env.HOME;
		process.env.HOME = join(dataDir, "home");
		try {
			saved("Lab");
			saveInstanceCredentials("lab", "admin", "secret");
			expect(getInstanceCredentials("Lab")).toEqual({ user: "admin", password: "secret" });
			expect(getInstanceCredentials("LAB")).toEqual({ user: "admin", password: "secret" });
		} finally {
			if (home === undefined) delete process.env.HOME;
			else process.env.HOME = home;
		}
	});

	test("credentials saved under another spelling before #417 are found by the saved one", () => {
		const home = process.env.HOME;
		process.env.HOME = join(dataDir, "home");
		try {
			// Saved under `lab` while no machine had that name: the key is the typed spelling.
			saveInstanceCredentials("lab", "admin", "secret");
			saved("Lab");
			// quickchr itself passes the saved spelling (`state.name`).
			expect(getInstanceCredentials("Lab")).toEqual({ user: "admin", password: "secret" });
			expect(getInstanceCredentials("lab")).toEqual({ user: "admin", password: "secret" });
			// A save under the saved spelling wins over the old entry.
			saveInstanceCredentials("Lab", "admin", "newer");
			expect(getInstanceCredentials("lab")).toEqual({ user: "admin", password: "newer" });
			// Deleting by the saved spelling leaves nothing behind.
			deleteInstanceCredentials("Lab");
			expect(getInstanceCredentials("lab")).toBeNull();
		} finally {
			if (home === undefined) delete process.env.HOME;
			else process.env.HOME = home;
		}
	});

	test("old spellings holding different credentials answer nothing, and a delete removes them", () => {
		const home = process.env.HOME;
		process.env.HOME = join(dataDir, "home");
		try {
			saveInstanceCredentials("lab", "admin", "one");
			saveInstanceCredentials("LAB", "admin", "two");
			saved("Lab");
			expect(getInstanceCredentials("Lab")).toBeNull();
			deleteInstanceCredentials("Lab");
			expect(secretNamesSync("com.quickchr.instance")).toEqual([]);
		} finally {
			if (home === undefined) delete process.env.HOME;
			else process.env.HOME = home;
		}
	});

	test("a failed reset or removal puts every entry back as it was, conflicting spellings included", () => {
		const home = process.env.HOME;
		process.env.HOME = join(dataDir, "home");
		try {
			saveInstanceCredentials("lab", "admin", "old");
			saved("Lab");
			saveInstanceCredentials("Lab", "admin", "new");
			const store = () => Object.fromEntries(secretNamesSync("com.quickchr.instance").sort().map((k) => [k, secretGetSync("com.quickchr.instance", k)]));
			const before = store();
			expect(Object.keys(before)).toHaveLength(2);
			// What removeUnderLock() and resetGuestToFactory() do around the step that fails.
			const restore = snapshotInstanceCredentials("Lab");
			deleteInstanceCredentials("Lab");
			expect(getInstanceCredentials("Lab")).toBeNull();
			saveInstanceCredentials("Lab", "admin", "written-since");
			restore();
			expect(store()).toEqual(before);
			expect(getInstanceCredentials("Lab")).toEqual({ user: "admin", password: "new" });
		} finally {
			if (home === undefined) delete process.env.HOME;
			else process.env.HOME = home;
		}
	});

	test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"remove() that fails keeps both logins as they were; one that succeeds deletes both",
		async () => {
			const home = process.env.HOME;
			process.env.HOME = join(dataDir, "home");
			const trashDir = join(dataDir, ".removing");
			try {
				saveInstanceCredentials("lab", "admin", "old");
				saved("Lab");
				saveInstanceCredentials("Lab", "admin", "new");
				const store = () => Object.fromEntries(secretNamesSync("com.quickchr.instance").sort().map((k) => [k, secretGetSync("com.quickchr.instance", k)]));
				const before = store();
				expect(Object.keys(before)).toHaveLength(2);
				// The removal's rename into .removing fails, as in machine-lock-concurrency.test.ts.
				mkdirSync(trashDir, { recursive: true });
				chmodSync(trashDir, 0o500);
				try {
					await QuickCHR.get("lab")?.remove();
					expect.unreachable("the removal should have failed");
				} catch (e) {
					expect((e as QuickCHRError).code).toBe("STATE_ERROR");
				} finally {
					chmodSync(trashDir, 0o700);
				}
				expect(store()).toEqual(before);
				await QuickCHR.get("lab")?.remove();
				expect(readdirSync(join(dataDir, "machines"))).toEqual([]);
				expect(store()).toEqual({});
			} finally {
				if (home === undefined) delete process.env.HOME;
				else process.env.HOME = home;
			}
		},
		15_000,
	);

	describe("the Windows own-write cache", () => {
		beforeEach(() => _setOwnWriteGraceMs(60_000));
		afterEach(() => _setOwnWriteGraceMs(undefined));
		const portOnDisk = (dir: string, port: number) => {
			const path = join(dir, "networks", "Sw.json");
			const entry = JSON.parse(readFileSync(path, "utf8"));
			writeFileSync(path, JSON.stringify({ ...entry, port }));
		};

		test("a stale read under the link's lock doesn't replace this process's fresh write", () => {
			const written = createNamedSocket("Sw", { mode: "listen-connect" });
			portOnDisk(dataDir, 4999); // what a stale Windows read could return
			removeSocketMember("Sw", "nobody"); // a locked reload that writes nothing
			expect(getNamedSocket("Sw")?.port).toBe(written.port);
		});

		test("a read in another data directory doesn't come back as this one's own write", () => {
			const written = createNamedSocket("Sw", { mode: "listen-connect" });
			const other = mkdtempSync(join(tmpdir(), "qchr-417-other-"));
			try {
				process.env.QUICKCHR_DATA_DIR = other;
				mkdirSync(join(other, "networks"), { recursive: true });
				writeFileSync(join(other, "networks", "Sw.json"), JSON.stringify({ name: "Sw", mode: "listen-connect", port: 4999, createdAt: "2026-12-01T00:00:00.000Z", members: [], endpoints: [null, null] }));
				expect(getNamedSocket("Sw")?.port).toBe(4999);
			} finally {
				process.env.QUICKCHR_DATA_DIR = dataDir;
				rmSync(other, { recursive: true, force: true });
			}
			expect(getNamedSocket("Sw")?.port).toBe(written.port);
		});
	});
});
