/**
 * #418: a named-socket registry file that exists but can't be used — unreadable, not JSON,
 * not a named-socket record, or a directory at `<link>.json` — used to read as "no such
 * link". `listNamedSockets()` dropped it, a create or a start's auto-create wrote over it,
 * and `doctor` reported an unreadable registry as empty.
 *
 * The rule under test: only `ENOENT` means missing. A lookup of such a file is
 * `STATE_ERROR` naming the file and a fix; a listing names it; nothing writes over or
 * deletes it (its holders can't be read, so removing it could cut a running link); and
 * `doctor` reports it as an error.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QuickCHR } from "../../src/lib/quickchr.ts";
import {
	_resetSocketCache,
	createNamedSocket,
	findSocketRegistryProblems,
	findSocketMemberIssues,
	getNamedSocket,
	joinNamedSocket,
	listNamedSockets,
	removeNamedSocket,
	scanNamedSockets,
} from "../../src/lib/socket-registry.ts";
import { QuickCHRError } from "../../src/lib/types.ts";
import { getMachineDir } from "../../src/lib/state.ts";

const CLI = join(import.meta.dir, "../../src/cli/index.ts");
const origDataDir = process.env.QUICKCHR_DATA_DIR;
let dataDir: string;

beforeEach(() => {
	// Short base: a dgram endpoint path has to fit sun_path.
	dataDir = mkdtempSync(join(tmpdir(), "qchr-418-"));
	process.env.QUICKCHR_DATA_DIR = dataDir;
	_resetSocketCache();
});

afterEach(() => {
	rmSync(dataDir, { recursive: true, force: true });
	if (origDataDir !== undefined) process.env.QUICKCHR_DATA_DIR = origDataDir;
	else delete process.env.QUICKCHR_DATA_DIR;
	_resetSocketCache();
});

const networks = () => join(dataDir, "networks");
const entryPath = (link: string) => join(networks(), `${link}.json`);

/** Put something unusable at `<link>.json`. */
function breakEntry(link: string, kind: "json" | "record" | "dir"): void {
	mkdirSync(networks(), { recursive: true });
	if (kind === "dir") mkdirSync(entryPath(link));
	else writeFileSync(entryPath(link), kind === "json" ? "{ not json" : JSON.stringify({ name: link }));
	_resetSocketCache();
}

function stateError(fn: () => unknown): QuickCHRError {
	let error: unknown;
	try { fn(); } catch (e) { error = e; }
	expect(error).toBeInstanceOf(QuickCHRError);
	expect((error as QuickCHRError).code).toBe("STATE_ERROR");
	return error as QuickCHRError;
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

describe("an unusable entry is never read as a missing link (#418)", () => {
	for (const kind of ["json", "record", "dir"] as const) {
		test(`${kind}: lookups refuse it, naming the file`, () => {
			createNamedSocket("good", { mode: "listen-connect" });
			breakEntry("bad", kind);

			const lookup = stateError(() => getNamedSocket("bad"));
			expect(lookup.message).toContain(entryPath("bad"));
			expect(lookup.installHint).toBeTruthy();

			const list = stateError(() => listNamedSockets());
			expect(list.message).toContain(entryPath("bad"));

			// The working link is still there for a caller that wants the rest.
			const scan = scanNamedSockets();
			expect(scan.sockets.map((s) => s.name)).toEqual(["good"]);
			expect(scan.unreadable.map((u) => u.name)).toEqual(["bad"]);
			expect(getNamedSocket("good")?.name).toBe("good");
		});
	}

	test("the problem says what is wrong with each kind", () => {
		breakEntry("a", "json");
		breakEntry("b", "record");
		breakEntry("c", "dir");
		const problems = Object.fromEntries(scanNamedSockets().unreadable.map((u) => [u.name, u]));
		expect(problems.a?.problem).toBe("isn't valid JSON");
		expect(problems.b?.problem).toBe("isn't a named-socket record");
		expect(problems.c?.problem).toMatch(/^can't be read/);
		expect(problems.a?.fix).toContain("stop the machines that use socket::a");
	});

	test("a record a start couldn't launch is unusable too", () => {
		mkdirSync(networks(), { recursive: true });
		const now = new Date().toISOString();
		writeFileSync(entryPath("lc"), JSON.stringify({ name: "lc", mode: "listen-connect", createdAt: now, members: [] }));
		writeFileSync(entryPath("mc"), JSON.stringify({ name: "mc", mode: "mcast", port: 4000, createdAt: now, members: [] }));
		writeFileSync(entryPath("dg"), JSON.stringify({ name: "dg", mode: "dgram", createdAt: now, members: [] }));
		_resetSocketCache();
		const problems = Object.fromEntries(scanNamedSockets().unreadable.map((u) => [u.name, u.problem]));
		expect(problems).toEqual({
			lc: "is a listen-connect link with no valid port",
			mc: "is an mcast link with no multicast group",
		});
		// A dgram link has no port, and that is fine.
		expect(getNamedSocket("dg")?.mode).toBe("dgram");
		expect(findSocketRegistryProblems().map((p) => p.detail)).toContain(`${entryPath("lc")} is a listen-connect link with no valid port`);
	});

	test("a dangling symlink is something at the path, not a missing link", () => {
		mkdirSync(networks(), { recursive: true });
		symlinkSync(join(dataDir, "nowhere.json"), entryPath("ghost"));
		stateError(() => getNamedSocket("ghost"));
		expect(scanNamedSockets().unreadable.map((u) => [u.name, u.problem])).toEqual([["ghost", "is a link to a missing file"]]);
		stateError(() => createNamedSocket("ghost", { mode: "listen-connect" }));
		mkdirSync(getMachineDir("m1"), { recursive: true });
		stateError(() => joinNamedSocket("ghost", "m1", { autoCreated: true }));
		expect(lstatSync(entryPath("ghost")).isSymbolicLink()).toBe(true);
		expect(readlinkSync(entryPath("ghost"))).toBe(join(dataDir, "nowhere.json"));
	});
});

describe("an unusable entry keeps its port reserved (#418 review)", () => {
	test("a doctor scan doesn't free the cached port for the next allocation", () => {
		const first = createNamedSocket("one", { mode: "listen-connect" });
		writeFileSync(entryPath("one"), "{ damaged");
		findSocketRegistryProblems();
		const second = createNamedSocket("two", { mode: "listen-connect" });
		expect(second.port).not.toBe(first.port);
	});

	test("a doctor scan doesn't replace this process's cached entry with what the disk shows", () => {
		// Stands in for a stale Windows read: the disk shows an older port than this process
		// wrote, then the file vanishes from view. The scan must not have cached the old port.
		const first = createNamedSocket("one", { mode: "listen-connect" });
		const older = JSON.parse(readFileSync(entryPath("one"), "utf-8"));
		writeFileSync(entryPath("one"), JSON.stringify({ ...older, port: 3000 }));
		findSocketRegistryProblems();
		rmSync(entryPath("one"));
		const second = createNamedSocket("two", { mode: "listen-connect" });
		expect(second.port).toBeGreaterThan(first.port as number);
	});
});

describe("doctor's member advice skips records the lookups refuse (#418 review)", () => {
	test("an unusable record gets the registry row, not 'remove will drop gone'", () => {
		mkdirSync(networks(), { recursive: true });
		const record = { name: "pair", mode: "dgram", createdAt: new Date().toISOString(), members: null, endpoints: ["gone", null] };
		writeFileSync(entryPath("pair"), JSON.stringify(record));
		_resetSocketCache();
		expect(findSocketMemberIssues()).toEqual([]);
		expect(findSocketRegistryProblems().map((p) => p.detail)).toEqual([`${entryPath("pair")} isn't a named-socket record`]);
	});
});

describe("nothing writes over an unusable entry (#418)", () => {
	test("create refuses it and leaves the file as it was", () => {
		breakEntry("bad", "json");
		stateError(() => createNamedSocket("bad", { mode: "listen-connect" }));
		expect(readFileSync(entryPath("bad"), "utf-8")).toBe("{ not json");
	});

	for (const kind of ["json", "record"] as const) {
		test(`${kind}: a start's auto-create (joinNamedSocket) refuses it too`, () => {
			// Invalid JSON is the case that used to be auto-created over; a bad record used to
			// be rewritten as an existing link.
			breakEntry("bad", kind);
			const before = readFileSync(entryPath("bad"), "utf-8");
			mkdirSync(getMachineDir("m1"), { recursive: true });
			stateError(() => joinNamedSocket("bad", "m1", { autoCreated: true }));
			expect(readFileSync(entryPath("bad"), "utf-8")).toBe(before);
		});
	}
});

describe("removing an unusable entry is refused (#418 review)", () => {
	test("a damaged record that still names running holders is not deleted", () => {
		// `members: null` makes it unusable, but `endpoints` still says r1 and r2 hold the
		// link: deleting it would unlink their sockets under them.
		mkdirSync(networks(), { recursive: true });
		const record = { name: "pair", mode: "dgram", createdAt: new Date().toISOString(), members: null, endpoints: ["r1", "r2"] };
		writeFileSync(entryPath("pair"), JSON.stringify(record));
		writeFileSync(join(networks(), "pair.0.sock"), "");
		_resetSocketCache();
		const error = stateError(() => removeNamedSocket("pair"));
		expect(error.installHint).toContain("stop the machines that use socket::pair");
		expect(existsSync(entryPath("pair"))).toBe(true);
		expect(existsSync(join(networks(), "pair.0.sock"))).toBe(true);
	});

	for (const kind of ["json", "dir"] as const) {
		test(`${kind}: refused and left alone`, () => {
			breakEntry("bad", kind);
			stateError(() => removeNamedSocket("bad"));
			expect(existsSync(entryPath("bad"))).toBe(true);
		});
	}
});

describe("doctor reports an unusable registry (#418)", () => {
	test("findSocketRegistryProblems: empty when fine, names entries and the directory", () => {
		expect(findSocketRegistryProblems()).toEqual([]);
		createNamedSocket("good", { mode: "listen-connect" });
		expect(findSocketRegistryProblems()).toEqual([]);

		breakEntry("bad", "dir");
		const [entry] = findSocketRegistryProblems();
		expect(entry?.detail).toContain(entryPath("bad"));

		rmSync(networks(), { recursive: true, force: true });
		writeFileSync(networks(), "not a directory");
		_resetSocketCache();
		const [dir] = findSocketRegistryProblems();
		expect(dir?.detail).toContain(networks());
		expect(dir?.fix).toBeTruthy();
	});

	test("a regular file at networks/ is an error row, and the rest of the report stays", async () => {
		writeFileSync(networks(), "not a directory");
		const result = await QuickCHR.doctor();
		const row = result.checks.find((c) => c.label === "Named socket registry");
		expect(row?.status).toBe("error");
		expect(row?.detail).toContain(networks());
		expect(result.ok).toBe(false);
		expect(result.checks.length).toBeGreaterThan(1);
	}, 30_000);
});

describe("networks sockets CLI (#418)", () => {
	test("the listing names the broken entry with its fix, exit 0", async () => {
		createNamedSocket("good", { mode: "listen-connect" });
		breakEntry("bad", "json");
		const result = await runCli(["networks", "sockets"]);
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain("good");
		expect(result.stdout).toContain("unreadable");
		expect(result.stdout).toContain(`Fix ${entryPath("bad")}`);
		expect(result.stdout).not.toContain("No named sockets");
	}, 30_000);

	test("remove refuses it with the file and the fix, exit 1", async () => {
		breakEntry("bad", "json");
		const removed = await runCli(["networks", "sockets", "remove", "bad"]);
		expect(removed.exitCode).toBe(1);
		expect(removed.stderr).toContain("STATE_ERROR");
		expect(removed.stderr).toContain("isn't valid JSON");
		expect(existsSync(entryPath("bad"))).toBe(true);
	}, 30_000);
});
