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
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
	removeNamedSocket,
	removeNamedSocketPruning,
	removeSocketMember,
	staleMemberMessage,
} from "../../src/lib/socket-registry.ts";
import { getMachineDir, getMachinesDir } from "../../src/lib/state.ts";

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

/** Rewrite a link's file by hand, to set up a state no public call produces. Written
 *  compact, never in the registry writer's own tab-indented format, so a test comparing
 *  bytes catches an unconditional rewrite. */
function editRegistry(link: string, edit: (raw: { name: string; members: string[]; endpoints: (string | null)[] }) => void): void {
	const path = join(getSocketRegistryDir(), `${link}.json`);
	const raw = JSON.parse(readFileSync(path, "utf-8"));
	edit(raw);
	writeFileSync(path, JSON.stringify(raw));
	_resetSocketCache();
}

/** Re-save a link's file in a format the registry writer never produces. */
function reformat(link: string): void {
	editRegistry(link, () => {});
}

/** A removal that records what it pruned. */
function removeReporting(link: string): { pruned: string[]; result?: boolean; error?: { code?: string; message: string } } {
	const pruned: string[] = [];
	try {
		return { pruned, result: removeNamedSocketPruning(link, (m) => pruned.push(m)) };
	} catch (e) {
		return { pruned, error: e as { code?: string; message: string } };
	}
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

/** Whether the test's filesystem folds case, probed once: `A` is found as `a`. */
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

		expect(removeReporting("lab")).toEqual({ pruned: ["gone"], result: true });
		expect(getNamedSocket("lab")).toBeUndefined();
	});

	test("a regular file where the machine directory belongs counts as dead", () => {
		// No quickchr command could clear it: `quickchr remove` fails with ENOTDIR.
		createNamedSocket("lab", { mode: "dgram" });
		addSocketMember("lab", "gone");
		mkdirSync(getMachinesDir(), { recursive: true });
		writeFileSync(getMachineDir("gone"), "not a machine");

		expect(findSocketMemberIssues()).toEqual([{ link: "lab", member: "gone", kind: "dead" }]);
		expect(removeReporting("lab")).toEqual({ pruned: ["gone"], result: true });
	});

	test("a live endpoint holder missing from members still refuses removal", () => {
		createNamedSocket("lab", { mode: "dgram" });
		live("alive");
		addSocketMember("lab", "gone");
		editRegistry("lab", (raw) => {
			raw.members = ["gone"];
			raw.endpoints = ["gone", "alive"];
		});

		const { pruned, error } = removeReporting("lab");
		expect(pruned).toEqual(["gone"]);
		expect(error?.code).toBe("STATE_ERROR");
		expect(error?.message).toContain("in use by alive —");
		_resetSocketCache();
		expect(getNamedSocket("lab")?.endpoints).toEqual([null, "alive"]);
	});

	test("a record named for another link is refused, not pruned into that link", () => {
		// saveEntry() writes to the record's own name, under only the requested link's lock.
		createNamedSocket("target", { mode: "dgram" });
		live("peer", "newcomer");
		addSocketMember("target", "peer");
		createNamedSocket("stale", { mode: "dgram" });
		addSocketMember("stale", "gone");
		addSocketMember("stale", "other-gone");
		editRegistry("stale", (raw) => { raw.name = "target"; });
		const target = registryBytes("target");
		const stale = registryBytes("stale");

		const removal = removeReporting("stale");
		expect(removal.pruned).toEqual([]);
		expect(removal.error?.code).toBe("STATE_ERROR");
		expect(removal.error?.message).toContain('names the link "target", not "stale"');

		const join = errorOf(() => joinNamedSocket("stale", "newcomer"));
		expect(join.code).toBe("STATE_ERROR");

		expect(registryBytes("target")).toBe(target);
		expect(registryBytes("stale")).toBe(stale);
	});

	test("a record named for another link is refused before a join, add or leave writes anything", () => {
		// The prune check alone is not enough: with a free end, a join skips the prune and
		// claimEndpoint() would write the record — to target.json.
		createNamedSocket("target", { mode: "dgram" });
		live("peer", "newcomer", "chr1");
		addSocketMember("target", "peer");
		createNamedSocket("stale", { mode: "dgram" });
		addSocketMember("stale", "member");
		editRegistry("stale", (raw) => { raw.name = "target"; });
		const target = registryBytes("target");
		const stale = registryBytes("stale");

		for (const write of [
			() => joinNamedSocket("stale", "newcomer"),
			() => addSocketMember("stale", "newcomer"),
			() => removeSocketMember("stale", "member"),
		]) {
			const err = errorOf(write);
			expect(err.code).toBe("STATE_ERROR");
			expect(err.message).toContain('names the link "target", not "stale"');
		}

		// A start refuses instead of warning and spawning with no endpoint claimed.
		const state = {
			name: "chr1",
			networks: [{ specifier: { type: "socket" as const, name: "stale" }, id: "net0" }],
		} as unknown as Parameters<typeof registerAndResolveNetworks>[0];
		const { logger } = capture();
		const start = errorOf(() => registerAndResolveNetworks(state, {
			platform: { os: "linux", hostArch: "x64", packageManager: "apt", accelAvailable: [] } as never,
			qemuVersion: "9.0.0",
		}, "", logger));
		expect(start.code).toBe("STATE_ERROR");

		expect(registryBytes("target")).toBe(target);
		expect(registryBytes("stale")).toBe(stale);
	});

	// macOS and Windows: `LAB.json` is `lab.json`, one directory entry.
	test.skipIf(!caseInsensitiveFs())("a case-only spelling of the same file is the same link", () => {
		createNamedSocket("lab", { mode: "dgram" });
		live("newcomer");

		joinNamedSocket("LAB", "newcomer");
		_resetSocketCache();
		expect(getNamedSocket("lab")?.members).toEqual(["newcomer"]);
		removeSocketMember("LAB", "newcomer");
		_resetSocketCache();
		expect(getNamedSocket("lab")?.members).toEqual([]);
	});

	// A symlink or hard link is a second entry with its own lock path: two starts could
	// each hold one lock and overwrite each other's claim. Case-sensitive filesystems only,
	// where `LAB.json` can be a separate entry at all.
	test.skipIf(caseInsensitiveFs() || process.platform === "win32")("a symlink or hard link to another spelling is refused", () => {
		// Separate targets: a hard link to the symlink's target would raise its link
		// count and refuse the symlink for the wrong reason.
		createNamedSocket("lab", { mode: "dgram" });
		createNamedSocket("net", { mode: "dgram" });
		live("newcomer");
		symlinkSync(join(getSocketRegistryDir(), "lab.json"), join(getSocketRegistryDir(), "LAB.json"));
		linkSync(join(getSocketRegistryDir(), "net.json"), join(getSocketRegistryDir(), "Net.json"));
		_resetSocketCache();
		const before = { lab: registryBytes("lab"), net: registryBytes("net") };

		for (const [alias, record] of [["LAB", "lab"], ["Net", "net"]] as const) {
			const err = errorOf(() => joinNamedSocket(alias, "newcomer"));
			expect(err.code).toBe("STATE_ERROR");
			expect(err.message).toContain(`names the link "${record}", not "${alias}"`);
		}
		expect({ lab: registryBytes("lab"), net: registryBytes("net") }).toEqual(before);
	});

	test("a failed start releases only the links it joined, and warns about none", () => {
		createNamedSocket("first", { mode: "dgram" });
		createNamedSocket("target", { mode: "dgram" });
		createNamedSocket("stale", { mode: "dgram" });
		live("chr1");
		// Listed already, so a rollback that touched this link would warn about it.
		addSocketMember("stale", "chr1");
		editRegistry("stale", (raw) => { raw.name = "target"; });
		createNamedSocket("third", { mode: "mcast" });
		// A membership from before this start, on a link the start never reaches.
		addSocketMember("third", "chr1");
		const stale = registryBytes("stale");

		const state = {
			name: "chr1",
			networks: ["first", "stale", "third"].map((name, i) => ({ specifier: { type: "socket" as const, name }, id: `net${i}` })),
		} as unknown as Parameters<typeof registerAndResolveNetworks>[0];
		const { logger } = capture();
		const warned: string[] = [];
		const warn = console.warn;
		console.warn = (...args: unknown[]) => { warned.push(args.join(" ")); };
		let start: { code?: string; message: string };
		try {
			start = errorOf(() => registerAndResolveNetworks(state, {
				platform: { os: "linux", hostArch: "x64", packageManager: "apt", accelAvailable: [] } as never,
				qemuVersion: "9.0.0",
			}, "", logger));
		} finally {
			console.warn = warn;
		}
		expect(start.code).toBe("STATE_ERROR");
		expect(warned).toEqual([]);
		_resetSocketCache();
		expect(getNamedSocket("first")?.members).toEqual([]);
		expect(getNamedSocket("third")?.members).toEqual(["chr1"]);
		expect(registryBytes("stale")).toBe(stale);
	});

	test("a record whose name isn't a string refuses a start, even on an mcast link", () => {
		createNamedSocket("group", { mode: "mcast" });
		live("chr1");
		const path = join(getSocketRegistryDir(), "group.json");
		const raw = JSON.parse(readFileSync(path, "utf-8"));
		raw.name = { toString: "broken" };
		writeFileSync(path, JSON.stringify(raw));
		_resetSocketCache();

		const state = {
			name: "chr1",
			networks: [{ specifier: { type: "socket" as const, name: "group" }, id: "net0" }],
		} as unknown as Parameters<typeof registerAndResolveNetworks>[0];
		const { logger } = capture();
		const start = errorOf(() => registerAndResolveNetworks(state, {
			platform: { os: "linux", hostArch: "x64", packageManager: "apt", accelAvailable: [] } as never,
			qemuVersion: "9.0.0",
		}, "", logger));
		expect(start.code).toBe("STATE_ERROR");
		// Since #418 every read checks the record's shape, so this is caught as an unusable
		// entry before the write-back's name check would see it.
		expect(start.message).toContain("isn't a named-socket record");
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

		const { pruned, error } = removeReporting("lab");
		expect(pruned).toEqual([]);
		expect(error?.message).toContain("in use by starting");
		expect(getNamedSocket("lab")?.members).toEqual(["starting"]);
	});

	test("a dead endpoint holder that is no longer in members is cleared as well", () => {
		createNamedSocket("lab", { mode: "dgram" });
		live("alive");
		addSocketMember("lab", "alive");
		editRegistry("lab", (raw) => { raw.endpoints = ["alive", "gone"]; });

		expect(removeReporting("lab").pruned).toEqual(["gone"]);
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
		reformat("pair");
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
		reformat("pair");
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
	test("a refused removal, a refused join and list reads leave its file byte for byte", () => {
		createNamedSocket("pair", { mode: "dgram" });
		live("alpha", "beta", "gamma");
		addSocketMember("pair", "alpha");
		addSocketMember("pair", "beta");
		reformat("pair");
		const before = registryBytes("pair");

		const { pruned, error } = removeReporting("pair");
		expect(pruned).toEqual([]);
		expect(error?.message).toMatch(/in use by alpha and beta/);
		expect(() => joinNamedSocket("pair", "gamma")).toThrow(/already hold both ends/);
		listNamedSockets();
		expect(registryBytes("pair")).toBe(before);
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

	test("the doctor's commands quote legacy names, so they address the right resource", async () => {
		// Older machines and links keep the permissive naming rules; "quickchr remove lab old"
		// would remove "lab".
		createNamedSocket("lab", { mode: "mcast" });
		live("lab", "lab old");
		addSocketMember("lab", "lab old");
		addSocketMember("lab", "gone");
		editRegistry("lab", (raw) => { raw.name = "old lab"; });
		const { renameSync } = await import("node:fs");
		renameSync(join(getSocketRegistryDir(), "lab.json"), join(getSocketRegistryDir(), "old lab.json"));
		_resetSocketCache();

		const result = await QuickCHR.doctor();
		const row = result.checks.find((c) => c.label === "Named sockets");
		expect(row?.detail).toContain("clear both with: quickchr remove 'lab old'");
		expect(row?.detail).toContain("'quickchr networks sockets remove 'old lab''");
		const orphans = result.checks.find((c) => c.label === "Orphaned machine dirs");
		expect(orphans?.detail).toContain("  quickchr remove 'lab old'");
		expect(orphans?.detail).toMatch(/^ {2}quickchr remove lab$/m);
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

	test("names what it dropped even when a live endpoint holder refuses the removal", async () => {
		createNamedSocket("lab", { mode: "dgram" });
		live("alive");
		addSocketMember("lab", "gone");
		editRegistry("lab", (raw) => {
			raw.members = ["gone"];
			raw.endpoints = ["gone", "alive"];
		});

		const { stdout, stderr, exitCode } = await runCli(["networks", "sockets", "remove", "lab"]);
		expect(exitCode).not.toBe(0);
		expect(stderr).toContain("dropped stale member gone (machine no longer exists)");
		expect(stderr).toContain("in use by alive");
		expect(stdout).not.toContain("Removed named socket");
		expect(existsSync(join(getSocketRegistryDir(), "lab.json"))).toBe(true);
	}, 30_000);

	test("refuses a record named for another link without touching either file", async () => {
		createNamedSocket("target", { mode: "dgram" });
		live("peer");
		addSocketMember("target", "peer");
		createNamedSocket("stale", { mode: "dgram" });
		addSocketMember("stale", "gone");
		editRegistry("stale", (raw) => { raw.name = "target"; });
		const target = registryBytes("target");

		const { stderr, exitCode } = await runCli(["networks", "sockets", "remove", "stale"]);
		expect(exitCode).not.toBe(0);
		expect(stderr).toContain('names the link "target", not "stale"');
		expect(registryBytes("target")).toBe(target);
	}, 30_000);
});
