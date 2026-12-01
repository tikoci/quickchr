/**
 * #352: a named socket can list a member whose machine no longer exists at all — a start
 * killed before #351's fix, or a machine directory deleted outside quickchr. That member
 * made `networks sockets remove` refuse forever and held an end of a two-member link no
 * machine could ever release.
 *
 * The rule under test: a member is dead only when its machine directory does not exist.
 * A directory without `machine.json` is never pruned (it may be a start in progress).
 * Pruning happens on removal and on a join into a full link, nowhere else.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertNamedSocketsHaveRoom, QuickCHR, registerAndResolveNetworks } from "../../src/lib/quickchr.ts";
import { createLogger } from "../../src/lib/log.ts";
import {
	_resetSocketCache,
	addSocketMember,
	createNamedSocket,
	findSocketMemberIssues,
	getNamedSocket,
	getSocketRegistryDir,
	joinNamedSocket,
	listNamedSockets,
	pruneDeadMembers,
	removeNamedSocket,
	staleMemberMessage,
} from "../../src/lib/socket-registry.ts";
import { getMachineDir } from "../../src/lib/state.ts";

const CLI = join(import.meta.dir, "../../src/cli/index.ts");
const origDataDir = process.env.QUICKCHR_DATA_DIR;
let root: string;
let dataDir: string;

/** A machine directory, as `start()` creates before it joins a link. */
function live(...names: string[]): void {
	for (const name of names) mkdirSync(getMachineDir(name), { recursive: true });
}

/** A machine directory with a readable machine.json: a machine `list` shows. */
function saved(name: string): void {
	const machineDir = getMachineDir(name);
	mkdirSync(machineDir, { recursive: true });
	writeFileSync(join(machineDir, "machine.json"), JSON.stringify({
		name, version: "7.22.1", arch: "x86", status: "stopped", machineDir,
		portBase: 9100, ports: {}, packages: [], networks: [],
	}));
}

/** Rewrite a link's file by hand, to set up a state no public call produces. */
function editRegistry(link: string, edit: (raw: { members: string[]; endpoints: (string | null)[] }) => void, pretty = false): void {
	const path = join(getSocketRegistryDir(), `${link}.json`);
	const raw = JSON.parse(readFileSync(path, "utf-8"));
	edit(raw);
	writeFileSync(path, pretty ? `${JSON.stringify(raw, null, "\t")}\n` : JSON.stringify(raw));
	_resetSocketCache();
}

function registryBytes(link: string): string {
	return readFileSync(join(getSocketRegistryDir(), `${link}.json`), "utf-8");
}

function errorOf(fn: () => unknown): { code?: string; message: string } {
	try {
		fn();
	} catch (e) {
		return e as { code?: string; message: string };
	}
	throw new Error("expected a throw");
}

/** Warnings a logger received. */
function capture() {
	const warnings: string[] = [];
	const logger = { ...createLogger(() => {}), warn: (m: string) => { warnings.push(m); } };
	return { logger, warnings };
}

async function runCli(args: string[]) {
	const proc = Bun.spawn(["bun", CLI, ...args], {
		env: { ...process.env, QUICKCHR_DATA_DIR: dataDir, NO_COLOR: "1", QUICKCHR_NO_PROMPT: "1", QUICKCHR_NO_TIPS: "1" },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { stdout, stderr, exitCode };
}

beforeEach(() => {
	// Short base: a dgram endpoint path has to fit sun_path.
	root = mkdtempSync(join(tmpdir(), "qchr-352-"));
	dataDir = join(root, "d");
	process.env.QUICKCHR_DATA_DIR = dataDir;
	mkdirSync(dataDir, { recursive: true });
	_resetSocketCache();
});

afterEach(() => {
	_resetSocketCache();
	if (origDataDir === undefined) delete process.env.QUICKCHR_DATA_DIR;
	else process.env.QUICKCHR_DATA_DIR = origDataDir;
	rmSync(root, { recursive: true, force: true });
});

describe("removeNamedSocket drops dead members (#352)", () => {
	test("a link whose only member is dead is removed, and the prune names it", () => {
		createNamedSocket("lab", { mode: "dgram" });
		addSocketMember("lab", "gone");

		expect(pruneDeadMembers("lab")).toEqual(["gone"]);
		expect(getNamedSocket("lab")?.members).toEqual([]);
		expect(getNamedSocket("lab")?.endpoints).toEqual([null, null]);
		expect(removeNamedSocket("lab")).toBe(true);
		expect(getNamedSocket("lab")).toBeUndefined();
	});

	test("removeNamedSocket alone prunes too: the library needs no extra call", () => {
		createNamedSocket("lab", { mode: "listen-connect" });
		addSocketMember("lab", "gone-a");
		addSocketMember("lab", "gone-b");
		expect(removeNamedSocket("lab")).toBe(true);
		expect(existsSync(join(getSocketRegistryDir(), "lab.json"))).toBe(false);
	});

	test("a live member plus a dead one refuses, and names only the live one", () => {
		createNamedSocket("lab", { mode: "dgram" });
		live("alive");
		addSocketMember("lab", "alive");
		addSocketMember("lab", "gone");

		const err = errorOf(() => removeNamedSocket("lab"));
		expect(err.code).toBe("STATE_ERROR");
		expect(err.message).toContain("in use by alive —");
		expect(err.message).not.toContain("gone");

		// The prune is kept: the dead member's end is free for the next machine.
		_resetSocketCache();
		expect(getNamedSocket("lab")?.members).toEqual(["alive"]);
		expect(getNamedSocket("lab")?.endpoints).toEqual(["alive", null]);
	});

	test("a member whose directory has no machine.json is not dead: removal still refuses", () => {
		// start() creates the directory and holds its lock before it joins, so this may be
		// a start in progress. `quickchr remove <name>` clears it (#351).
		createNamedSocket("lab", { mode: "dgram" });
		live("starting");
		addSocketMember("lab", "starting");

		expect(pruneDeadMembers("lab")).toEqual([]);
		expect(errorOf(() => removeNamedSocket("lab")).message).toContain("in use by starting");
		expect(getNamedSocket("lab")?.members).toEqual(["starting"]);
	});

	test("a dead endpoint holder that is no longer in members is cleared as well", () => {
		createNamedSocket("lab", { mode: "dgram" });
		live("alive");
		addSocketMember("lab", "alive");
		editRegistry("lab", (raw) => { raw.endpoints = ["alive", "gone"]; });

		expect(pruneDeadMembers("lab")).toEqual(["gone"]);
		expect(getNamedSocket("lab")?.endpoints).toEqual(["alive", null]);
	});
});

describe("joinNamedSocket drops dead holders of a full link (#352)", () => {
	test("a join into a full link whose holder is dead takes the slot", () => {
		createNamedSocket("pair", { mode: "dgram" });
		live("alive", "newcomer");
		addSocketMember("pair", "gone");
		addSocketMember("pair", "alive");

		const pruned: string[] = [];
		const entry = joinNamedSocket("pair", "newcomer", { onPrune: (m) => pruned.push(m) });
		expect(pruned).toEqual(["gone"]);
		// The freed slot, not a shifted one: alive keeps endpoint 1.
		expect(entry.endpoints).toEqual(["newcomer", "alive"]);
		_resetSocketCache();
		expect(getNamedSocket("pair")?.members).toEqual(["alive", "newcomer"]);
	});

	test("a join into a full link with two live holders refuses as today", () => {
		createNamedSocket("pair", { mode: "dgram" });
		live("alpha", "beta", "gamma");
		addSocketMember("pair", "alpha");
		addSocketMember("pair", "beta");
		const before = registryBytes("pair");

		const err = errorOf(() => joinNamedSocket("pair", "gamma"));
		expect(err.code).toBe("NETWORK_UNAVAILABLE");
		expect(err.message).toContain("alpha and beta already hold both ends");
		expect(registryBytes("pair")).toBe(before);
	});

	test("a join into a link with a free end never prunes", () => {
		createNamedSocket("pair", { mode: "dgram" });
		live("newcomer");
		addSocketMember("pair", "gone");

		const pruned: string[] = [];
		joinNamedSocket("pair", "newcomer", { onPrune: (m) => pruned.push(m) });
		expect(pruned).toEqual([]);
		expect(getNamedSocket("pair")?.members).toEqual(["gone", "newcomer"]);
	});

	test("a start prints the dropped member to its logger's warnings", () => {
		createNamedSocket("pair", { mode: "dgram" });
		live("alive");
		addSocketMember("pair", "gone");
		addSocketMember("pair", "alive");

		const state = {
			name: "chr1",
			networks: [{ specifier: { type: "socket" as const, name: "pair" }, id: "net0" }],
		} as unknown as Parameters<typeof registerAndResolveNetworks>[0];
		live("chr1");
		const { logger, warnings } = capture();
		registerAndResolveNetworks(state, {
			platform: { os: "linux", hostArch: "x64", packageManager: "apt", accelAvailable: [] } as never,
			qemuVersion: "9.0.0",
		}, "", logger);

		expect(warnings).toEqual([staleMemberMessage("gone")]);
		expect(warnings[0]).toBe("dropped stale member gone (machine no longer exists)");
		expect(getNamedSocket("pair")?.endpoints).toEqual(["chr1", "alive"]);
	});

	test("start's pre-flight room check lets a dead holder through, without pruning", () => {
		createNamedSocket("pair", { mode: "dgram" });
		live("alive", "beta");
		addSocketMember("pair", "gone");
		addSocketMember("pair", "alive");
		const before = registryBytes("pair");

		const { logger } = capture();
		expect(() => assertNamedSocketsHaveRoom({ name: "chr1", networks: [{ type: "socket", name: "pair" }] }, logger)).not.toThrow();
		expect(registryBytes("pair")).toBe(before);

		// Two live holders: refused, naming them.
		editRegistry("pair", (raw) => {
			raw.members = ["beta", "alive"];
			raw.endpoints = ["beta", "alive"];
		});
		const err = errorOf(() => assertNamedSocketsHaveRoom({ name: "chr1", networks: [{ type: "socket", name: "pair" }] }, logger));
		expect(err.code).toBe("NETWORK_UNAVAILABLE");
		expect(err.message).toContain("beta and alive already hold both ends");
	});
});

describe("a link with no dead members is left exactly as it is (#352)", () => {
	test("pruning, a refused removal and list reads leave its file byte for byte", () => {
		createNamedSocket("pair", { mode: "dgram" });
		live("alpha", "beta");
		addSocketMember("pair", "alpha");
		addSocketMember("pair", "beta");
		const before = registryBytes("pair");

		expect(pruneDeadMembers("pair")).toEqual([]);
		expect(() => removeNamedSocket("pair")).toThrow(/in use by alpha and beta/);
		listNamedSockets();
		expect(registryBytes("pair")).toBe(before);
	});

	test("an empty auto-created link survives a prune unchanged", () => {
		live("chr-a");
		joinNamedSocket("auto", "chr-a", { autoCreated: true });
		// What a member's release leaves when it races a prune: empty, still on disk.
		editRegistry("auto", (raw) => {
			raw.members = [];
			raw.endpoints = [null, null];
		}, true);
		const before = registryBytes("auto");

		expect(pruneDeadMembers("auto")).toEqual([]);
		expect(registryBytes("auto")).toBe(before);
	});

	test("reads never prune: get and list still show a dead member", () => {
		createNamedSocket("lab", { mode: "dgram" });
		addSocketMember("lab", "gone");
		const before = registryBytes("lab");
		_resetSocketCache();
		expect(getNamedSocket("lab")?.members).toEqual(["gone"]);
		expect(listNamedSockets().find((e) => e.name === "lab")?.members).toEqual(["gone"]);
		expect(registryBytes("lab")).toBe(before);
	});
});

describe("doctor reports dead and orphan socket members (#352)", () => {
	test("findSocketMemberIssues names both kinds and is empty when consistent", () => {
		createNamedSocket("lab", { mode: "mcast" });
		expect(findSocketMemberIssues()).toEqual([]);

		saved("alive");
		addSocketMember("lab", "alive");
		expect(findSocketMemberIssues()).toEqual([]);

		live("orphan"); // a directory with no machine.json
		addSocketMember("lab", "gone");
		addSocketMember("lab", "orphan");
		const before = registryBytes("lab");

		const issues = findSocketMemberIssues();
		expect(issues).toContainEqual({ link: "lab", member: "gone", kind: "dead" });
		expect(issues).toContainEqual({ link: "lab", member: "orphan", kind: "orphan" });
		expect(issues.map((i) => i.member)).not.toContain("alive");
		// Read-only.
		expect(registryBytes("lab")).toBe(before);
	});

	test("the doctor row is a warning naming the fix, and absent when consistent", async () => {
		createNamedSocket("lab", { mode: "mcast" });
		const quiet = await QuickCHR.doctor();
		expect(quiet.checks.find((c) => c.label === "Named sockets")).toBeUndefined();

		live("orphan");
		addSocketMember("lab", "gone");
		addSocketMember("lab", "orphan");
		const before = registryBytes("lab");

		const result = await QuickCHR.doctor();
		const row = result.checks.find((c) => c.label === "Named sockets");
		expect(row?.status).toBe("warn");
		expect(row?.detail).toContain("socket::lab: member gone no longer exists");
		expect(row?.detail).toContain("quickchr networks sockets remove lab");
		expect(row?.detail).toContain("socket::lab: member orphan has no readable machine.json");
		expect(row?.detail).toContain("quickchr remove orphan");
		expect(registryBytes("lab")).toBe(before);
	}, 30_000);
});

describe("CLI networks sockets remove (#352)", () => {
	test("prints each dropped member to stderr, then removes the link", async () => {
		createNamedSocket("lab", { mode: "dgram" });
		addSocketMember("lab", "gone");

		const { stdout, stderr, exitCode } = await runCli(["networks", "sockets", "remove", "lab"]);
		expect(exitCode).toBe(0);
		expect(stderr).toContain("dropped stale member gone (machine no longer exists)");
		expect(stdout).toContain("Removed named socket: lab");
		expect(stdout).not.toContain("dropped stale member");
		expect(existsSync(join(getSocketRegistryDir(), "lab.json"))).toBe(false);
	}, 30_000);
});
