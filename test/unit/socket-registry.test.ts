import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync, readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	createNamedSocket,
	getNamedSocket,
	listNamedSockets,
	removeNamedSocket,
	addSocketMember,
	removeSocketMember,
	joinNamedSocket,
	getSocketRegistryDir,
	getSocketSlot,
	socketEndpointPath,
	defaultSocketMode,
	_resetSocketCache,
	_setAllocatorPortRange,
} from "../../src/lib/socket-registry.ts";
import { QuickCHRError } from "../../src/lib/types.ts";
import { getMachineDir } from "../../src/lib/state.ts";

/** Give a member a machine directory, as `start()` does before it joins a link. A member
 *  with none is dead and is pruned on removal and on a full join (#352). */
function liveMachine(...names: string[]): void {
	for (const name of names) mkdirSync(getMachineDir(name), { recursive: true });
}

const REGISTRY_MODULE = join(import.meta.dir, "../../src/lib/socket-registry.ts");

/** Run one registry call in a separate Bun process against this test's data dir. */
function inOtherProcess(call: string): void {
	const script = `import * as r from ${JSON.stringify(REGISTRY_MODULE)}; r.${call};`;
	const child = Bun.spawnSync([process.execPath, "-e", script], {
		env: { ...process.env, QUICKCHR_DATA_DIR: TEST_DIR },
		stdout: "pipe",
		stderr: "pipe",
	});
	if (child.exitCode !== 0) throw new Error(`other process failed: ${child.stderr.toString()}`);
}

/** A short base, not `import.meta.dir`: a `dgram` endpoint path is
 *  `<dir>/networks/<name>.<slot>.sock`, and the whole thing has to fit `sun_path`'s
 *  104 bytes. Under the repo it depends on how deep the checkout is, so these tests
 *  would pass here and fail on a longer path — which is exactly how the limit was
 *  found in the first place. `tmpdir()` by convention, unless it is longer than
 *  {@link TMPDIR_ROOM} bytes, as a sandboxed or per-session `TMPDIR` (~90 bytes) can be:
 *  then `/tmp`, which only that case needs to be writable. */
const TMPDIR_ROOM = 60; // the longest TMPDIR this file passed under on macOS; 65 failed 7 tests
const TMP_BASE = resolve(tmpdir()); // a relative TMPDIR would make a relative QUICKCHR_DATA_DIR, which quickchr refuses
const TEST_DIR = mkdtempSync(join(
	process.platform !== "win32" && Buffer.byteLength(TMP_BASE) > TMPDIR_ROOM ? "/tmp" : TMP_BASE,
	"qchr-test-",
));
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
});

describe("getSocketRegistryDir", () => {
	test("returns networks dir and creates it", () => {
		const dir = getSocketRegistryDir();
		expect(dir).toEndWith("networks");
		expect(Bun.file(dir).size).toBeDefined(); // dir exists
	});
});

describe("createNamedSocket", () => {
	// The default changed from `mcast` to `dgram` in #158. mcast was the only
	// transport reachable from the CLI, and it fails *silently* on macOS and in
	// UDP-blocked sandboxes — interfaces up, addresses assigned, 100% loss, nothing
	// logged. See DESIGN.md for the evidence behind the flip.
	test("creates a socket with the platform default transport", () => {
		const entry = createNamedSocket("link1");
		expect(entry.name).toBe("link1");
		expect(entry.mode).toBe(defaultSocketMode());
		expect(entry.members).toEqual([]);
		expect(entry.endpoints).toEqual([null, null]);
		expect(entry.createdAt).toBeTruthy();
	});

	test("the default transport is dgram on POSIX and listen-connect on Windows", () => {
		// Windows' AF_UNIX has no SOCK_DGRAM, so it cannot have the unix-datagram pair.
		expect(defaultSocketMode("darwin")).toBe("dgram");
		expect(defaultSocketMode("linux")).toBe("dgram");
		expect(defaultSocketMode("win32")).toBe("listen-connect");
	});

	test("an explicit mcast socket still gets the documented group and port", () => {
		const entry = createNamedSocket("link1", { mode: "mcast" });
		expect(entry.mcastGroup).toBe("230.0.0.1");
		expect(entry.port).toBe(4000);
		expect(entry.endpoints).toBeUndefined();
	});

	test("creates a listen-connect socket without mcastGroup", () => {
		const entry = createNamedSocket("lc1", { mode: "listen-connect", port: 5000 });
		expect(entry.mode).toBe("listen-connect");
		expect(entry.mcastGroup).toBeUndefined();
		expect(entry.port).toBe(5000);
	});

	test("throws STATE_ERROR on duplicate name", () => {
		createNamedSocket("dup");
		expect(() => createNamedSocket("dup")).toThrow(QuickCHRError);
		try {
			createNamedSocket("dup");
		} catch (e) {
			expect((e as QuickCHRError).code).toBe("STATE_ERROR");
		}
	});

	test("uses custom mcast group", () => {
		const entry = createNamedSocket("custom", { mode: "mcast", mcastGroup: "230.1.2.3" });
		expect(entry.mcastGroup).toBe("230.1.2.3");
	});

	test("a group on a non-mcast socket is an error, not a silently dropped option", () => {
		expect(() => createNamedSocket("x", { mode: "dgram", mcastGroup: "230.1.2.3" }))
			.toThrow(/only applies to mode "mcast"/);
	});
});

describe("port auto-allocation", () => {
	// Only the port-using transports allocate one; a `dgram` link addresses its ends by
	// path and carries no port at all.
	test("starts at 4000 when no sockets exist", () => {
		const entry = createNamedSocket("first", { mode: "mcast" });
		expect(entry.port).toBe(4000);
	});

	test("increments from highest used port", () => {
		createNamedSocket("a", { mode: "mcast", port: 4000 });
		createNamedSocket("b", { mode: "listen-connect", port: 4005 });
		const c = createNamedSocket("c", { mode: "mcast" });
		expect(c.port).toBe(4006);
	});

	test("allocation sees another process's change to a link this one has cached", () => {
		// listNamedSockets() seeds from the in-memory cache and only reads disk for names
		// it does not already hold, so a cached entry whose on-disk port has since changed
		// was never re-read — and the next allocation could hand out a port that is taken.
		const x = createNamedSocket("x", { mode: "mcast" });
		expect(x.port).toBe(4000);

		// Another quickchr process moves x to a different port. Written directly: the
		// point is that this process's cache never learns about it.
		const path = join(getSocketRegistryDir(), "x.json");
		const onDisk = JSON.parse(readFileSync(path, "utf-8"));
		onDisk.port = 4001;
		writeFileSync(path, JSON.stringify(onDisk, null, "\t") + "\n");

		expect(createNamedSocket("y", { mode: "mcast" }).port).toBe(4002);
	});

	test("a link this process just wrote still counts, even if a disk read misses it", () => {
		// The mirror case, and why the fix unions disk with the cache rather than
		// replacing it: the cache exists because Bun on Windows can return stale data
		// from a read that follows a write, so a fresh scan can miss this process's own
		// entries. Simulated by removing the file while the cache still holds it.
		const a = createNamedSocket("a", { mode: "mcast" });
		expect(a.port).toBe(4000);
		rmSync(join(getSocketRegistryDir(), "a.json"));

		expect(createNamedSocket("b", { mode: "mcast" }).port).toBe(4001);
	});

	test("a dgram link carries no port, and portless entries do not disturb allocation", () => {
		createNamedSocket("path-only", { mode: "dgram" });
		expect(getNamedSocket("path-only")?.port).toBeUndefined();
		expect(createNamedSocket("ported", { mode: "mcast" }).port).toBe(4000);
	});
});

describe("getNamedSocket", () => {
	test("returns entry by name", () => {
		createNamedSocket("findme");
		const found = getNamedSocket("findme");
		expect(found).toBeDefined();
		expect(found?.name).toBe("findme");
	});

	test("returns undefined for non-existent", () => {
		expect(getNamedSocket("nope")).toBeUndefined();
	});
});

describe("listNamedSockets", () => {
	test("returns empty array initially", () => {
		expect(listNamedSockets()).toEqual([]);
	});

	test("returns all sockets", () => {
		createNamedSocket("x");
		createNamedSocket("y");
		const names = listNamedSockets().map((e) => e.name).sort();
		expect(names).toEqual(["x", "y"]);
	});
});

describe("removeNamedSocket", () => {
	test("deletes existing socket and returns true", () => {
		createNamedSocket("rm-me");
		expect(removeNamedSocket("rm-me")).toBe(true);
		expect(getNamedSocket("rm-me")).toBeUndefined();
	});

	test("returns false for non-existent", () => {
		expect(removeNamedSocket("ghost")).toBe(false);
	});
});

describe("member management", () => {
	test("addSocketMember adds a machine", () => {
		createNamedSocket("net1");
		addSocketMember("net1", "chr-1");
		const entry = getNamedSocket("net1");
		expect(entry?.members).toEqual(["chr-1"]);
	});

	test("addSocketMember is idempotent", () => {
		createNamedSocket("net2");
		addSocketMember("net2", "chr-1");
		addSocketMember("net2", "chr-1");
		expect(getNamedSocket("net2")?.members).toEqual(["chr-1"]);
	});

	test("addSocketMember throws for non-existent socket", () => {
		expect(() => addSocketMember("nonet", "chr-1")).toThrow(QuickCHRError);
	});

	test("removeSocketMember removes a machine", () => {
		createNamedSocket("net3");
		addSocketMember("net3", "chr-1");
		addSocketMember("net3", "chr-2");
		removeSocketMember("net3", "chr-1");
		expect(getNamedSocket("net3")?.members).toEqual(["chr-2"]);
	});

	test("removeSocketMember auto-deletes socket when last member removed (autoCreated)", () => {
		// start()'s path: create-on-join, which is the only way to get an auto-created link.
		joinNamedSocket("net4", "chr-1", { autoCreated: true });
		removeSocketMember("net4", "chr-1");
		expect(getNamedSocket("net4")).toBeUndefined();
	});

	test("removeSocketMember preserves user-created socket when last member removed", () => {
		createNamedSocket("user-net");
		addSocketMember("user-net", "chr-1");
		removeSocketMember("user-net", "chr-1");
		const entry = getNamedSocket("user-net");
		expect(entry).toBeDefined();
		expect(entry?.members).toEqual([]);
		expect(entry?.autoCreated).toBe(false);
	});

	test("removeSocketMember on shared auto-created socket only deletes after last member", () => {
		joinNamedSocket("shared", "chr-a", { autoCreated: true });
		joinNamedSocket("shared", "chr-b", { autoCreated: true });
		removeSocketMember("shared", "chr-a");
		expect(getNamedSocket("shared")?.members).toEqual(["chr-b"]);
		removeSocketMember("shared", "chr-b");
		expect(getNamedSocket("shared")).toBeUndefined();
	});

	test("removeSocketMember is a no-op for non-existent socket", () => {
		expect(() => removeSocketMember("ghost", "chr-1")).not.toThrow();
	});
});

describe("backward compatibility", () => {
	test("loads legacy JSON without autoCreated field as autoCreated:false", () => {
		const dir = getSocketRegistryDir();
		const legacy = {
			name: "legacy",
			mode: "mcast",
			mcastGroup: "230.0.0.1",
			port: 4000,
			createdAt: "2024-01-01T00:00:00.000Z",
			members: ["chr-old"],
		};
		writeFileSync(join(dir, "legacy.json"), JSON.stringify(legacy, null, "\t") + "\n");
		_resetSocketCache();
		const entry = getNamedSocket("legacy");
		expect(entry).toBeDefined();
		expect(entry?.autoCreated).toBe(false);
		expect(entry?.members).toEqual(["chr-old"]);
	});
});


describe("endpoint slots (#158)", () => {
	test("the two ends of a pair link are handed out in join order", () => {
		createNamedSocket("pair", { mode: "dgram" });
		addSocketMember("pair", "alpha");
		addSocketMember("pair", "beta");

		const entry = getNamedSocket("pair");
		if (!entry) throw new Error("entry missing");
		expect(entry.endpoints).toEqual(["alpha", "beta"]);
		expect(getSocketSlot(entry, "alpha")).toBe(0);
		expect(getSocketSlot(entry, "beta")).toBe(1);
	});

	test("a machine keeps its slot across a stop and start", () => {
		// The bug this replaces: the role was derived from `members.length` at resolve
		// time, so a listener that stopped and restarted came back as a *second*
		// connector and the link silently went dead.
		createNamedSocket("pair", { mode: "listen-connect" });
		addSocketMember("pair", "listener");
		addSocketMember("pair", "connector");

		removeSocketMember("pair", "listener");
		expect(getNamedSocket("pair")?.endpoints).toEqual([null, "connector"]);

		addSocketMember("pair", "listener");
		const entry = getNamedSocket("pair");
		if (!entry) throw new Error("entry missing");
		expect(getSocketSlot(entry, "listener")).toBe(0);
		expect(getSocketSlot(entry, "connector")).toBe(1);
	});

	test("a third machine on a pair link is refused, and names the N-way alternative", () => {
		// Not a cosmetic cap: on a dgram link a second machine binding the same path
		// unlinks the first one's socket and steals the link with nothing logged, and on
		// listen-connect QEMU stops accepting after one peer while the port stays open.
		createNamedSocket("pair", { mode: "dgram" });
		addSocketMember("pair", "alpha");
		addSocketMember("pair", "beta");

		expect(() => addSocketMember("pair", "gamma")).toThrow(QuickCHRError);
		try {
			addSocketMember("pair", "gamma");
		} catch (e) {
			expect((e as QuickCHRError).code).toBe("NETWORK_UNAVAILABLE");
			expect((e as Error).message).toContain("alpha and beta");
			expect((e as Error).message).toContain("--mode mcast");
		}
		expect(getNamedSocket("pair")?.members).toEqual(["alpha", "beta"]);
	});

	test("re-adding a machine already holding an end is a no-op", () => {
		createNamedSocket("pair", { mode: "dgram" });
		addSocketMember("pair", "alpha");
		addSocketMember("pair", "alpha");
		expect(getNamedSocket("pair")?.endpoints).toEqual(["alpha", null]);
		expect(getNamedSocket("pair")?.members).toEqual(["alpha"]);
	});

	test("mcast has no slots and no member cap", () => {
		createNamedSocket("segment", { mode: "mcast" });
		for (const m of ["a", "b", "c", "d"]) addSocketMember("segment", m);
		const entry = getNamedSocket("segment");
		if (!entry) throw new Error("entry missing");
		expect(entry.endpoints).toBeUndefined();
		expect(entry.members).toEqual(["a", "b", "c", "d"]);
		expect(getSocketSlot(entry, "a")).toBeUndefined();
	});

	test("endpoint paths are keyed by slot, not by machine name", () => {
		// The first machine to start has to name its peer's path before that peer
		// exists, so a slot is the only thing both ends can agree on in advance.
		expect(socketEndpointPath("lab", 0)).toEndWith("lab.0.sock");
		expect(socketEndpointPath("lab", 1)).toEndWith("lab.1.sock");
	});

	test("a dgram path over the sun_path limit fails at create, naming the limit", () => {
		// QEMU otherwise reports `UNIX socket path '...' is too long` at spawn, against
		// a path the caller never chose.
		const deep = join(TEST_DIR, "d".repeat(60), "e".repeat(60));
		mkdirSync(deep, { recursive: true });
		process.env.QUICKCHR_DATA_DIR = deep;
		try {
			expect(() => createNamedSocket("lab", { mode: "dgram" })).toThrow(/QEMU accepts at most 103/);
		} finally {
			process.env.QUICKCHR_DATA_DIR = TEST_DIR;
		}
	});

	test("the dgram limit is QEMU's: a 103-byte endpoint path is accepted, 104 is refused", () => {
		// QEMU 11.1.1 on macOS binds a 103-byte dgram `local.path` and rejects 104 with
		// `UNIX socket path '...' is too long` (#454). The check used to let 104 through.
		// Pad the data dir so the names come out near 40 characters on any host. Under a
		// short TMPDIR (Linux `/tmp`) the names alone would have to reach 103 bytes, past
		// the 64-character name limit, and the create would fail on the name instead.
		const overheadIn = () => Buffer.byteLength(socketEndpointPath("x", 0)) - 1;
		const pad = 103 - 40 - overheadIn() - 1;
		const dataDir = pad > 0 ? join(TEST_DIR, "p".repeat(pad)) : TEST_DIR;
		mkdirSync(dataDir, { recursive: true });
		process.env.QUICKCHR_DATA_DIR = dataDir;
		try {
			const overhead = overheadIn();
			const fits = "a".repeat(103 - overhead);
			expect(Buffer.byteLength(socketEndpointPath(fits, 0))).toBe(103);
			expect(createNamedSocket(fits, { mode: "dgram" }).name).toBe(fits);
			expect(() => createNamedSocket("b".repeat(104 - overhead), { mode: "dgram" })).toThrow(/is 104 bytes; QEMU accepts at most 103/);
		} finally {
			process.env.QUICKCHR_DATA_DIR = TEST_DIR;
		}
	});
});

describe("review findings — legacy entries, in-use links, inapplicable options", () => {
	test("a pair entry written before slots existed still starts", () => {
		// `listen-connect` was reachable from the library API before the CLI could spell
		// it, so entries with `mode` and `members` but no `endpoints` exist in the wild.
		// Without a migration every member resolves to "holds no endpoint" and the link
		// cannot start at all.
		writeFileSync(
			join(getSocketRegistryDir(), "legacy.json"),
			JSON.stringify({
				name: "legacy",
				mode: "listen-connect",
				port: 4000,
				createdAt: new Date().toISOString(),
				members: [],
				autoCreated: false,
			}),
		);
		_resetSocketCache();

		expect(getNamedSocket("legacy")?.endpoints).toEqual([null, null]);
		addSocketMember("legacy", "chr1");
		const entry = getNamedSocket("legacy");
		if (!entry) throw new Error("entry missing");
		expect(getSocketSlot(entry, "chr1")).toBe(0);
	});

	test("a legacy mcast entry keeps no slots", () => {
		writeFileSync(
			join(getSocketRegistryDir(), "old-segment.json"),
			JSON.stringify({
				name: "old-segment",
				mode: "mcast",
				mcastGroup: "230.0.0.1",
				port: 4000,
				createdAt: new Date().toISOString(),
				members: [],
				autoCreated: false,
			}),
		);
		_resetSocketCache();
		expect(getNamedSocket("old-segment")?.endpoints).toBeUndefined();
	});

	test("a link its machines are still using cannot be removed", () => {
		// Removing the entry unlinks the endpoint sockets, and the peer's `remote.path`
		// then names nothing — so this would break a running link silently.
		createNamedSocket("live", { mode: "dgram" });
		liveMachine("chr-a", "chr-b");
		addSocketMember("live", "chr-a");
		addSocketMember("live", "chr-b");

		expect(() => removeNamedSocket("live")).toThrow(/in use by chr-a and chr-b/);
		expect(getNamedSocket("live")).toBeDefined();

		removeSocketMember("live", "chr-a");
		removeSocketMember("live", "chr-b");
		expect(removeNamedSocket("live")).toBe(true);
	});

	test("a port on a dgram link is an error in the library, not only in the CLI", () => {
		expect(() => createNamedSocket("ported", { mode: "dgram", port: 4321 }))
			.toThrow(/uses no port/);
		expect(getNamedSocket("ported")).toBeUndefined();
	});
});

describe("public lifecycle API (#336)", () => {
	test("the package root exports the lifecycle and these are the registry's own functions", async () => {
		const root = await import("../../src/index.ts");
		expect(root.createNamedSocket).toBe(createNamedSocket);
		expect(root.getNamedSocket).toBe(getNamedSocket);
		expect(root.listNamedSockets).toBe(listNamedSockets);
		expect(root.removeNamedSocket).toBe(removeNamedSocket);
		// Internal: endpoint claiming, the lock and the cache stay off the public surface.
		const exported = root as Record<string, unknown>;
		for (const internal of ["joinNamedSocket", "addSocketMember", "removeSocketMember", "_resetSocketCache", "socketEndpointPath"]) {
			expect({ internal, exported: internal in exported }).toEqual({ internal, exported: false });
		}
	});

	test("an explicit link is the caller's: it outlives its last machine", () => {
		const entry = createNamedSocket("owned");
		expect(entry.autoCreated).toBe(false);
		joinNamedSocket("owned", "chr-a");
		removeSocketMember("owned", "chr-a");
		expect(getNamedSocket("owned")?.autoCreated).toBe(false);
		expect(removeNamedSocket("owned")).toBe(true);
	});

	test("the resolved default mode is persisted, not re-derived on read", () => {
		createNamedSocket("defaulted");
		_resetSocketCache();
		const onDisk = JSON.parse(readFileSync(join(getSocketRegistryDir(), "defaulted.json"), "utf-8"));
		expect(onDisk.mode).toBe(defaultSocketMode());
	});

	test("autoCreated is not a creation option, even from JavaScript", () => {
		const untyped = createNamedSocket as (name: string, opts?: unknown) => unknown;
		expect(() => untyped("sneaky", { autoCreated: true })).toThrow(/Unknown option "autoCreated"/);
		expect(getNamedSocket("sneaky")).toBeUndefined();
	});

	test("invalid JavaScript input fails before anything is written", () => {
		const untyped = createNamedSocket as (name: unknown, opts?: unknown) => unknown;
		const cases: [string, unknown, RegExp][] = [
			["bad-mode", { mode: "tcp" }, /Unknown mode "tcp"/],
			["bad-mode-null", { mode: null }, /Unknown mode null/],
			["port-string", { mode: "mcast", port: "4000" }, /integer between 1 and 65535/],
			["port-zero", { mode: "listen-connect", port: 0 }, /integer between 1 and 65535/],
			["port-high", { mode: "listen-connect", port: 65536 }, /integer between 1 and 65535/],
			["port-frac", { mode: "listen-connect", port: 4000.5 }, /integer between 1 and 65535/],
			["port-nan", { mode: "listen-connect", port: Number.NaN }, /integer between 1 and 65535/],
			["group-unicast", { mode: "mcast", mcastGroup: "10.0.0.1" }, /IPv4 multicast/],
			["group-junk", { mode: "mcast", mcastGroup: "230.0.0.256" }, /IPv4 multicast/],
			["group-inject", { mode: "mcast", mcastGroup: "230.0.0.1,localaddr=1.2.3.4" }, /IPv4 multicast/],
			// inet_aton reads a leading zero as octal: 10.001.1.1 is 10.1.1.1, still unicast.
			["group-zeros", { mode: "mcast", mcastGroup: "10.001.1.1" }, /IPv4 multicast/],
			["group-octal", { mode: "mcast", mcastGroup: "0300.0.0.1" }, /IPv4 multicast/],
			["group-bad-octal", { mode: "mcast", mcastGroup: "230.08.0.1" }, /IPv4 multicast/],
			["group-port", { mode: "mcast", mcastGroup: "230.0.0.1:5000" }, /IPv4 multicast/],
			["group-empty", { mode: "mcast", mcastGroup: "" }, /IPv4 multicast/],
			["group-number", { mode: "mcast", mcastGroup: 230 }, /IPv4 multicast/],
			["typo", { group: "230.1.1.1" }, /Unknown option "group"/],
			["not-object", "dgram", /must be an object/],
			["null-opts", null, /must be an object/],
		];
		for (const [name, opts, message] of cases) {
			let error: unknown;
			try { untyped(name, opts); } catch (e) { error = e; }
			expect({ name, code: (error as QuickCHRError | undefined)?.code }).toEqual({ name, code: "INVALID_NETWORK" });
			expect((error as Error).message).toMatch(message);
		}
		expect(() => untyped(42)).toThrow(/must be a string/);
		_resetSocketCache();
		expect(listNamedSockets()).toEqual([]);
	});

	test("a host name or shorthand address is a valid group: QEMU resolves it, as the CLI always allowed", () => {
		expect(createNamedSocket("named-group", { mode: "mcast", mcastGroup: "lab-mcast" }).mcastGroup).toBe("lab-mcast");
		// inet_aton shorthand: QEMU reads 230.1 as 230.0.0.1.
		expect(createNamedSocket("short-group", { mode: "mcast", mcastGroup: "230.1" }).mcastGroup).toBe("230.1");
		// Four-part, read as inet_aton does: 0346 is octal 230, 0xe6 is hex 230.
		expect(createNamedSocket("octal-group", { mode: "mcast", mcastGroup: "0346.0.0.1" }).mcastGroup).toBe("0346.0.0.1");
		expect(createNamedSocket("hex-group", { mode: "mcast", mcastGroup: "0xe6.0.0.1" }).mcastGroup).toBe("0xe6.0.0.1");
	});

	test("a valid explicit port and group are kept", () => {
		const entry = createNamedSocket("segment", { mode: "mcast", port: 65535, mcastGroup: "239.255.0.1" });
		expect(entry.port).toBe(65535);
		expect(entry.mcastGroup).toBe("239.255.0.1");
	});

	test("an existing link is refused, not adopted or reconfigured", () => {
		createNamedSocket("taken", { mode: "listen-connect", port: 4100 });
		expect(() => createNamedSocket("taken", { mode: "mcast" })).toThrow(/already exists/);
		expect(getNamedSocket("taken")?.mode).toBe("listen-connect");
		expect(getNamedSocket("taken")?.port).toBe(4100);
	});

	test("returned entries are copies: mutating one leaves the registry alone", () => {
		const created = createNamedSocket("guarded", { mode: "listen-connect", port: 4200 });
		created.members.push("intruder");
		created.endpoints?.splice(0, 2, "intruder", "intruder");
		created.mode = "mcast";

		const fetched = getNamedSocket("guarded");
		if (!fetched) throw new Error("entry missing");
		expect(fetched.members).toEqual([]);
		expect(fetched.endpoints).toEqual([null, null]);
		expect(fetched.mode).toBe("listen-connect");

		fetched.members.push("intruder");
		const listed = listNamedSockets().find((e) => e.name === "guarded");
		expect(listed?.members).toEqual([]);
		listed?.members.push("intruder");

		// The in-use guard reads the registry, not the caller's copy.
		expect(removeNamedSocket("guarded")).toBe(true);
	});
});

describe("review findings (#336) — cross-process reads, port range, validation edges", () => {
	test("a link another process removes is gone here too", () => {
		inOtherProcess(`createNamedSocket("elsewhere", { mode: "listen-connect", port: 4300 })`);
		expect(getNamedSocket("elsewhere")?.port).toBe(4300);
		expect(listNamedSockets().map((e) => e.name)).toContain("elsewhere");

		inOtherProcess(`removeNamedSocket("elsewhere")`);
		expect(getNamedSocket("elsewhere")).toBeUndefined();
		expect(listNamedSockets().map((e) => e.name)).not.toContain("elsewhere");
		expect(removeNamedSocket("elsewhere")).toBe(false);
	});

	test("a link another process changes is read as it now is", () => {
		inOtherProcess(`createNamedSocket("moving", { mode: "dgram" })`);
		expect(getNamedSocket("moving")?.members).toEqual([]);
		inOtherProcess(`addSocketMember("moving", "chr-x")`);
		expect(getNamedSocket("moving")?.members).toEqual(["chr-x"]);
		expect(listNamedSockets().find((e) => e.name === "moving")?.members).toEqual(["chr-x"]);
	});

	test.skipIf(process.platform === "win32")("on POSIX the disk always wins, even right after this process's own write", () => {
		createNamedSocket("just-mine", { mode: "dgram" });
		inOtherProcess(`removeNamedSocket("just-mine")`);
		expect(getNamedSocket("just-mine")).toBeUndefined();
		expect(listNamedSockets()).toEqual([]);
		expect(removeNamedSocket("just-mine")).toBe(false);
	});

	// Windows only: there a read straight after this process's own write can be stale. The
	// file is deleted to stand in for that stale read.
	test.skipIf(process.platform !== "win32")("a duplicate create right after this process's own write is refused, not an overwrite", () => {
		createNamedSocket("fresh-dup", { mode: "listen-connect", port: 4400 });
		rmSync(join(getSocketRegistryDir(), "fresh-dup.json"));
		expect(() => createNamedSocket("fresh-dup", { mode: "listen-connect", port: 4401 })).toThrow(/already exists/);
	});

	test("this process's own write only outranks the disk briefly", async () => {
		createNamedSocket("mine", { mode: "dgram" });
		inOtherProcess(`removeNamedSocket("mine")`);
		// Past the window that covers Bun-on-Windows' stale read-after-write.
		await Bun.sleep(1_100);
		expect(getNamedSocket("mine")).toBeUndefined();
		expect(listNamedSockets()).toEqual([]);
	});

	// POSIX only: on Windows this process's last second of writes still counts as its own,
	// so the cached ports below stay claimed.
	test.skipIf(process.platform === "win32")("a range full only of links another process removed is not reported as exhausted", () => {
		// Fill the allocation range as cached, explicit-port entries, then delete their files
		// the way another process's removal would; only the top port stays on disk. Narrowed
		// to 4000–4010: filling the real 4000–65535 took ~60 s of file I/O on an Intel Mac (#454).
		_setAllocatorPortRange(4000, 4010);
		try {
			const dir = getSocketRegistryDir();
			createNamedSocket("keep", { mode: "listen-connect", port: 4010 });
			for (let port = 4000; port < 4010; port += 1) {
				createNamedSocket(`gone-${port}`, { mode: "listen-connect", port });
				rmSync(join(dir, `gone-${port}.json`));
			}
			expect(createNamedSocket("fresh", { mode: "listen-connect" }).port).toBe(4000);
		} finally {
			_setAllocatorPortRange();
		}
	});

	test("a range that really is full is refused, naming the range", () => {
		// The counterpart to the test above: entries still on disk are not stale cache.
		_setAllocatorPortRange(4000, 4002);
		try {
			for (let port = 4000; port <= 4002; port += 1) {
				createNamedSocket(`held-${port}`, { mode: "listen-connect", port });
			}
			let error: unknown;
			try { createNamedSocket("one-too-many", { mode: "listen-connect" }); } catch (e) { error = e; }
			expect((error as QuickCHRError).code).toBe("NETWORK_UNAVAILABLE");
			expect((error as Error).message).toContain("every port from 4000 to 4002");
		} finally {
			_setAllocatorPortRange();
		}
	});

	test("automatic allocation never persists a port past 65535", () => {
		createNamedSocket("top", { mode: "listen-connect", port: 65535 });
		const next = createNamedSocket("after-top", { mode: "listen-connect" });
		expect(next.port).toBe(4000);
		const mcast = createNamedSocket("after-top-mcast", { mode: "mcast" });
		expect(mcast.port).toBe(4001);
	});

	test("odd JavaScript values are refused with the registry's error, not a TypeError", () => {
		const untyped = createNamedSocket as (name: string, opts?: unknown) => unknown;
		const cases: [unknown, RegExp][] = [
			[{ mode: 1n }, /Unknown mode 1n/],
			[{ port: 4000n }, /got 4000n/],
			[{ mode: "mcast", mcastGroup: Symbol("g") }, /got Symbol\(g\)/],
			[{ [Symbol("autoCreated")]: true }, /Unknown option Symbol\(autoCreated\)/],
			[{ mode: { toString: () => "dgram" } }, /Unknown mode an object/],
		];
		for (const [opts, message] of cases) {
			let error: unknown;
			try { untyped("odd", opts); } catch (e) { error = e; }
			expect(error).toBeInstanceOf(QuickCHRError);
			expect((error as QuickCHRError).code).toBe("INVALID_NETWORK");
			expect((error as Error).message).toMatch(message);
		}
		expect(getNamedSocket("odd")).toBeUndefined();
	});

	test("an option that cannot apply is refused before the registry is touched", () => {
		const networks = join(TEST_DIR, "networks");
		rmSync(networks, { recursive: true, force: true });
		expect(() => createNamedSocket("early", { mode: "dgram", port: 4000 })).toThrow(/uses no port/);
		expect(() => createNamedSocket("early", { mcastGroup: "230.1.1.1", mode: "listen-connect" })).toThrow(/only applies/);
		expect(() => createNamedSocket("../early")).toThrow(QuickCHRError);
		expect(existsSync(networks)).toBe(false);
	});
});
