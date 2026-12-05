/**
 * #418: a named-socket registry file that exists but can't be used — unreadable, not JSON,
 * not a named-socket record, or a directory at `<link>.json` — used to read as "no such
 * link". `listNamedSockets()` dropped it, a create or a start's auto-create wrote over it,
 * and `doctor` reported an unreadable registry as empty.
 *
 * The rule under test: only `ENOENT` means missing. A lookup of such a file is
 * `STATE_ERROR` naming the file and a fix; a listing names it; nothing writes over it;
 * `doctor` reports it as an error; `networks sockets remove` clears a regular file.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QuickCHR } from "../../src/lib/quickchr.ts";
import {
	_resetSocketCache,
	createNamedSocket,
	findSocketRegistryProblems,
	getNamedSocket,
	joinNamedSocket,
	listNamedSockets,
	removeNamedSocket,
	removeNamedSocketPruning,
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
		// A regular file can be cleared by quickchr; a directory is not quickchr's to delete.
		expect(problems.a?.fix).toContain("quickchr networks sockets remove a");
		expect(problems.c?.fix).toContain("isn't a regular file");
	});
});

describe("nothing writes over an unusable entry (#418)", () => {
	test("create refuses it and leaves the file as it was", () => {
		breakEntry("bad", "json");
		stateError(() => createNamedSocket("bad", { mode: "listen-connect" }));
		expect(readFileSync(entryPath("bad"), "utf-8")).toBe("{ not json");
	});

	test("a start's auto-create (joinNamedSocket) refuses it too", () => {
		breakEntry("bad", "record");
		const before = readFileSync(entryPath("bad"), "utf-8");
		mkdirSync(getMachineDir("m1"), { recursive: true });
		stateError(() => joinNamedSocket("bad", "m1", { autoCreated: true }));
		expect(readFileSync(entryPath("bad"), "utf-8")).toBe(before);
	});
});

describe("removing an unusable entry (#418)", () => {
	test("a regular file is cleared, and says so", () => {
		breakEntry("bad", "json");
		const seen: string[] = [];
		expect(removeNamedSocketPruning("bad", undefined, (p) => seen.push(p))).toBe(true);
		expect(seen).toEqual(["isn't valid JSON"]);
		expect(existsSync(entryPath("bad"))).toBe(false);
		expect(listNamedSockets()).toEqual([]);
	});

	test("a directory at the path is refused and left alone", () => {
		breakEntry("bad", "dir");
		stateError(() => removeNamedSocket("bad"));
		expect(existsSync(entryPath("bad"))).toBe(true);
	});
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
		expect(result.stdout).toContain("quickchr networks sockets remove bad");
		expect(result.stdout).not.toContain("No named sockets");
	}, 30_000);

	test("remove clears it and the listing is clean again", async () => {
		breakEntry("bad", "json");
		const removed = await runCli(["networks", "sockets", "remove", "bad"]);
		expect(removed.exitCode).toBe(0);
		expect(removed.stderr).toContain("isn't valid JSON");
		const listed = await runCli(["networks", "sockets"]);
		expect(listed.stdout).toContain("No named sockets");
	}, 30_000);
});
