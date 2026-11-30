/**
 * #350: a start() killed after it joined a named socket but before it saved
 * machine.json leaves a directory with no machine.json whose name is still in that
 * link's `members` and `endpoints`. Removing the leftover directory has to release
 * that membership too, or the link can never be removed.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QuickCHR } from "../../src/lib/quickchr.ts";
import {
	_resetSocketCache,
	addSocketMember,
	createNamedSocket,
	getNamedSocket,
	getSocketRegistryDir,
	joinNamedSocket,
	releaseSocketMemberships,
	removeNamedSocket,
} from "../../src/lib/socket-registry.ts";
import { getMachineDir } from "../../src/lib/state.ts";

const origDataDir = process.env.QUICKCHR_DATA_DIR;
const isWindows = process.platform === "win32";
let root: string;
const children: Array<ReturnType<typeof Bun.spawn>> = [];

/** A live stand-in for QEMU with `args` on its command line. Bun itself, so it exists
 *  on every platform. */
function spawnIdle(...args: string[]) {
	const child = Bun.spawn([process.execPath, "-e", "await Bun.sleep(60_000)", ...args], { stdout: "ignore", stderr: "ignore" });
	children.push(child);
	waitForArgv(child.pid);
	return child;
}

/** Until the child has exec'd its command line is not its own yet; see
 *  remove-orphan-live-qemu.test.ts. */
function waitForArgv(pid: number): void {
	if (isWindows) return;
	const read = () => process.platform === "linux"
		? (() => { try { return readFileSync(`/proc/${pid}/cmdline`, "utf8"); } catch { return ""; } })()
		: Bun.spawnSync(["/bin/ps", "-ww", "-o", "command=", "-p", String(pid)], { stdout: "pipe" }).stdout.toString();
	const deadline = Date.now() + 5000;
	while (!read().includes("Bun.sleep(60_000)") && Date.now() < deadline) Bun.sleepSync(10);
}

/** What a start killed after registerSocketMembers() but before its first
 *  saveMachine() leaves: a machine directory with no machine.json, and its name in
 *  each link it joined. */
function halfStarted(name: string, links: string[], pid?: number): string {
	const dir = getMachineDir(name);
	mkdirSync(dir, { recursive: true });
	if (pid !== undefined) writeFileSync(join(dir, "qemu.pid"), String(pid));
	for (const link of links) joinNamedSocket(link, name, { autoCreated: true });
	return dir;
}

function errorOf(fn: () => unknown): { code?: string; message: string } {
	try {
		fn();
	} catch (e) {
		return e as { code?: string; message: string };
	}
	throw new Error("expected a throw");
}

beforeEach(() => {
	// Short base: a dgram endpoint path has to fit sun_path.
	root = mkdtempSync(join(tmpdir(), "qchr-350-"));
	process.env.QUICKCHR_DATA_DIR = join(root, "d");
	mkdirSync(process.env.QUICKCHR_DATA_DIR, { recursive: true });
	_resetSocketCache();
});

afterEach(async () => {
	try {
		for (const child of children.splice(0)) {
			child.kill();
			await child.exited;
		}
	} finally {
		_resetSocketCache();
		if (origDataDir === undefined) delete process.env.QUICKCHR_DATA_DIR;
		else process.env.QUICKCHR_DATA_DIR = origDataDir;
		rmSync(root, { recursive: true, force: true });
	}
});

describe("removeOrphan releases named-socket membership (#350)", () => {
	test("clears the directory and the membership, and the link can then be removed", () => {
		createNamedSocket("lab", { mode: "dgram" });
		addSocketMember("lab", "lab-a");
		const dir = halfStarted("lab-b", ["lab"]);
		expect(getNamedSocket("lab")?.members).toEqual(["lab-a", "lab-b"]);
		expect(getNamedSocket("lab")?.endpoints).toEqual(["lab-a", "lab-b"]);

		expect(QuickCHR.removeOrphan("lab-b")).toBe(true);

		expect(existsSync(dir)).toBe(false);
		const entry = getNamedSocket("lab");
		expect(entry?.members).toEqual(["lab-a"]);
		// The slot is freed, not shifted: lab-a keeps endpoint 0.
		expect(entry?.endpoints).toEqual(["lab-a", null]);

		// The issue's repro: once the other member has gone the normal way, removal
		// succeeds instead of naming the removed machine forever.
		_resetSocketCache();
		expect(() => removeNamedSocket("lab")).toThrow(/in use by lab-a —/);
		releaseSocketMemberships("lab-a");
		expect(removeNamedSocket("lab")).toBe(true);
		expect(getNamedSocket("lab")).toBeUndefined();
	});

	test("an explicit link whose only member was the orphan becomes removable", () => {
		createNamedSocket("solo", { mode: "dgram" });
		halfStarted("solo-b", ["solo"]);

		expect(errorOf(() => removeNamedSocket("solo")).message).toContain("in use by solo-b");
		expect(QuickCHR.removeOrphan("solo-b")).toBe(true);

		// Explicit links outlive their members; the caller removes them.
		expect(getNamedSocket("solo")?.members).toEqual([]);
		expect(removeNamedSocket("solo")).toBe(true);
	});

	test("releases every link the orphan joined, and an auto-created link left empty goes with it", () => {
		createNamedSocket("segment", { mode: "mcast" });
		addSocketMember("segment", "other");
		halfStarted("multi", ["segment", "auto-link"]);
		expect(getNamedSocket("auto-link")?.autoCreated).toBe(true);

		expect(QuickCHR.removeOrphan("multi")).toBe(true);

		expect(getNamedSocket("segment")?.members).toEqual(["other"]);
		// Same rule as the normal remove path: an auto-created link with no members left
		// is removed with its last member.
		expect(getNamedSocket("auto-link")).toBeUndefined();
	});

	test("a link the orphan never joined is left alone", () => {
		createNamedSocket("unrelated", { mode: "dgram" });
		addSocketMember("unrelated", "x");
		addSocketMember("unrelated", "y");
		const before = readFileSync(join(process.env.QUICKCHR_DATA_DIR as string, "networks", "unrelated.json"), "utf-8");
		halfStarted("loner", []);

		expect(QuickCHR.removeOrphan("loner")).toBe(true);
		expect(readFileSync(join(process.env.QUICKCHR_DATA_DIR as string, "networks", "unrelated.json"), "utf-8")).toBe(before);
	});

	test("refusing over a live QEMU (#294) leaves membership untouched", () => {
		createNamedSocket("busy", { mode: "dgram" });
		addSocketMember("busy", "busy-a");
		const dir = getMachineDir("busy-b");
		const child = spawnIdle(`file=${join(dir, "boot.qcow2")},format=qcow2,if=virtio`);
		halfStarted("busy-b", ["busy"], child.pid);

		expect(errorOf(() => QuickCHR.removeOrphan("busy-b")).code).toBe("MACHINE_RUNNING");

		expect(existsSync(dir)).toBe(true);
		_resetSocketCache();
		expect(getNamedSocket("busy")?.members).toEqual(["busy-a", "busy-b"]);
		expect(getNamedSocket("busy")?.endpoints).toEqual(["busy-a", "busy-b"]);
	});
});

describe("releaseSocketMemberships", () => {
	test("returns the links it changed and is a no-op for a name on none", () => {
		createNamedSocket("one", { mode: "dgram" });
		createNamedSocket("two", { mode: "mcast" });
		addSocketMember("one", "m");
		addSocketMember("two", "m");
		addSocketMember("two", "n");

		expect(releaseSocketMemberships("m").sort()).toEqual(["one", "two"]);
		expect(getNamedSocket("one")?.endpoints).toEqual([null, null]);
		expect(getNamedSocket("two")?.members).toEqual(["n"]);
		expect(releaseSocketMemberships("m")).toEqual([]);
		expect(releaseSocketMemberships("nobody")).toEqual([]);
	});

	test("decides from the link as stored, not this process's recent copy of it", () => {
		// This process writes the link, then another writer adds the orphan to the stored
		// entry. On Windows the listing would return this process's own copy for a second
		// after its write (OWN_WRITE_GRACE_MS), which doesn't hold the orphan's name.
		createNamedSocket("shared", { mode: "dgram" });
		addSocketMember("shared", "live");
		const file = join(getSocketRegistryDir(), "shared.json");
		const stored = JSON.parse(readFileSync(file, "utf8")) as { members: string[]; endpoints: Array<string | null> };
		stored.members.push("orphan");
		stored.endpoints = ["live", "orphan"];
		writeFileSync(file, JSON.stringify(stored, null, "\t"));

		expect(releaseSocketMemberships("orphan")).toEqual(["shared"]);
		_resetSocketCache();
		expect(getNamedSocket("shared")?.members).toEqual(["live"]);
		expect(getNamedSocket("shared")?.endpoints).toEqual(["live", null]);
	});

	test("leaves a link that doesn't hold the name untouched, even an empty auto-created one", () => {
		mkdirSync(getSocketRegistryDir(), { recursive: true });
		const file = join(getSocketRegistryDir(), "idle.json");
		const idle = { name: "idle", mode: "dgram", createdAt: new Date().toISOString(), members: [], endpoints: [null, null], autoCreated: true };
		writeFileSync(file, JSON.stringify(idle, null, "\t"));
		const before = readFileSync(file, "utf8");

		expect(releaseSocketMemberships("orphan")).toEqual([]);
		expect(existsSync(file)).toBe(true);
		expect(readFileSync(file, "utf8")).toBe(before);
	});
});
