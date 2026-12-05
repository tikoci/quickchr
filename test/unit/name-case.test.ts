/**
 * #417: machine and named-socket names are case-insensitive on every OS. `lab` finds a
 * saved `Lab`; creating `lab` beside `Lab` is refused; two saved names that differ only in
 * case (possible only on a case-sensitive filesystem) are reached only by exact spelling,
 * and doctor names them.
 *
 * These run the same code path on every host: resolution reads the directory listing, so
 * a Linux run with a directory spelled `Lab` is the macOS/Windows case.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalName, caseCollisions } from "../../src/lib/names.ts";
import { QuickCHR } from "../../src/lib/quickchr.ts";
import {
	_resetSocketCache,
	_setMcastHostPlatform,
	createNamedSocket,
	getNamedSocket,
	joinNamedSocket,
	removeNamedSocket,
	removeSocketMember,
	resolveSocketName,
} from "../../src/lib/socket-registry.ts";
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
	_setMcastHostPlatform(undefined);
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

	test("an ambiguous name is refused; each exact spelling still works", () => {
		saved("Lab", 19300);
		saved("lab", 19310);
		expect(caught(() => QuickCHR.get("LAB")).code).toBe("STATE_ERROR");
		expect(QuickCHR.get("Lab")?.state.name).toBe("Lab");
		expect(QuickCHR.get("lab")?.state.name).toBe("lab");
	});

	test("doctor names machines that differ only in case", async () => {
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
		expect(existsSync(join(dataDir, "networks", "sw.json"))).toBe(false);
		removeSocketMember("sW", "a");
		expect(getNamedSocket("Sw")?.endpoints).toEqual([null, "b"]);
		removeSocketMember("SW", "b");
		expect(removeNamedSocket("SW")).toBe(true);
		expect(existsSync(join(dataDir, "networks", "Sw.json"))).toBe(false);
	});

	test("doctor names links that differ only in case", async () => {
		createNamedSocket("Sw", { mode: "listen-connect" });
		// A case-sensitive filesystem can hold a second spelling written before #417.
		const second = JSON.stringify({ name: "sw", mode: "listen-connect", port: 4999, createdAt: "2026-12-01T00:00:00.000Z", members: [] });
		writeFileSync(join(dataDir, "networks", "sw.json"), second);
		_resetSocketCache();
		if (readdirSync(join(dataDir, "networks")).filter((f) => f.endsWith(".json")).length < 2) return; // case-insensitive host
		expect(caught(() => getNamedSocket("SW")).code).toBe("STATE_ERROR");
		const result = await QuickCHR.doctor();
		const row = result.checks.find((c) => c.label === "Names that differ only in case");
		expect(row?.detail).toContain('named sockets "Sw" and "sw"');
	}, 30_000);
});
