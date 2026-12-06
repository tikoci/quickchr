/** The CLI's read commands answer `--json` the same way (#403), and its tables are
 *  borderless columns with an optional host-stats column in `list` (#405).
 *
 *  Each `--json` case pins the top-level keys and that stdout is one parseable document
 *  with no ANSI; the exit code is the text mode's. */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { table } from "../../src/cli/format.ts";
import { parsePsStats, parseWindowsStats, processStats, processStatsArgv } from "../../src/lib/pid.ts";
import type { MachineState } from "../../src/lib/types.ts";

const TEST_DIR = join(import.meta.dir, ".tmp-cli-json-evenness");
const CLI = join(import.meta.dir, "../../src/cli/index.ts");
const NO_HOST_NETWORK = join(import.meta.dir, "helpers/no-host-network-preload.ts");
const ESC = "\x1b";

async function runQuickchr(args: string[], env: Record<string, string | undefined> = {}, preload: string[] = []) {
	const proc = Bun.spawn(["bun", ...preload.flatMap((p) => ["--preload", p]), CLI, ...args], {
		env: {
			...process.env,
			QUICKCHR_DATA_DIR: TEST_DIR,
			HOME: TEST_DIR,
			NO_COLOR: "1",
			QUICKCHR_NO_PROMPT: "1",
			QUICKCHR_NO_TIPS: "1",
			...env,
		},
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

/** Drop the color codes format.ts emits, so a table test means the same in a color
 *  terminal (header bolded) as in a pipe. */
function plain(text: string): string {
	return text.replaceAll(`${ESC}[1m`, "").replaceAll(`${ESC}[2m`, "").replaceAll(`${ESC}[0m`, "");
}

/** One JSON document on stdout, and nothing else in it. */
function parseDoc(stdout: string): unknown {
	expect(stdout).not.toContain(ESC);
	return JSON.parse(stdout);
}

async function stoppedMachine(name: string, extra: Partial<MachineState> = {}): Promise<void> {
	const state: MachineState = {
		name,
		version: "7.24.4",
		arch: "x86",
		cpu: 1,
		mem: 512,
		networks: [{ specifier: "user", id: "net0" }],
		ports: { http: { name: "http", host: 8810, guest: 80, proto: "tcp" } },
		packages: [],
		portBase: 8810,
		excludePorts: [],
		extraPorts: [],
		createdAt: new Date().toISOString(),
		status: "stopped",
		machineDir: join(TEST_DIR, "machines", name),
		...extra,
	};
	await Bun.write(join(state.machineDir, "machine.json"), JSON.stringify(state, null, "\t"));
}

beforeEach(() => {
	rmSync(TEST_DIR, { recursive: true, force: true });
	mkdirSync(TEST_DIR, { recursive: true });
});

afterAll(() => {
	rmSync(TEST_DIR, { recursive: true, force: true });
});

describe("table() — borderless columns (#405)", () => {
	test("no border characters, upper-case headers, two-space gaps, no trailing spaces", () => {
		const out = plain(table(["Name", "Mode", "Members"], [["lab", "dgram", "a, b"], ["longer-name", "mcast", ""]]));
		expect(out).not.toMatch(/[│┼─|]/);
		const lines = out.split("\n");
		expect(lines[0]).toBe("NAME         MODE   MEMBERS");
		expect(lines[1]).toBe("lab          dgram  a, b");
		expect(lines[2]).toBe("longer-name  mcast");
		for (const l of lines) expect(l).toBe(l.trimEnd());
	});

	test("an ANSI-colored cell does not widen its column", () => {
		const out = table(["A", "B"], [["\x1b[2mx\x1b[0m", "1"], ["yy", "2"]]);
		const rows = plain(out).split("\n").slice(1);
		expect(rows).toEqual(["x   1", "yy  2"]);
	});

	test("indent prefixes every line", () => {
		const out = plain(table(["Disk"], [["boot"]], { indent: "  " }));
		expect(out.split("\n")).toEqual(["  DISK", "  boot"]);
	});
});

describe("processStats — host CPU and RSS (#405)", () => {
	test("parses ps output, rss in KiB", () => {
		const m = parsePsStats("  123  12.5  2048\n  456   0.0 1024\ngarbage\n");
		expect(m.get(123)).toEqual({ cpuPercent: 12.5, rssBytes: 2048 * 1024 });
		expect(m.get(456)).toEqual({ cpuPercent: 0, rssBytes: 1024 * 1024 });
		expect(m.size).toBe(2);
	});

	test("parses the Windows line as lifetime CPU% of one core", () => {
		// 30 s of CPU over 60 s of life is 50%; a comma decimal (de-DE) parses too.
		const m = parseWindowsStats("4242 30 104857600 60\r\n77 1,5 1000 3\r\n");
		expect(m.get(4242)).toEqual({ cpuPercent: 50, rssBytes: 104857600 });
		expect(m.get(77)).toEqual({ cpuPercent: 50, rssBytes: 1000 });
	});

	test("no valid pid, no command to run", () => {
		expect(processStatsArgv([])).toBeNull();
		expect(processStatsArgv([0, -1, 1.5])).toBeNull();
		expect(processStatsArgv([7, 7, 9], "linux")).toEqual(["ps", "-o", "pid=,%cpu=,rss=", "-p", "7,9"]);
		expect(processStatsArgv([7], "win32")?.[0]).toBe("powershell.exe");
	});

	test.skipIf(process.platform === "win32")("a stalled tool is killed at the timeout, not waited on", async () => {
		const started = Date.now();
		const m = await processStats([1], { argv: ["sleep", "30"], timeoutMs: 200 });
		expect(m.size).toBe(0);
		expect(Date.now() - started).toBeLessThan(5_000);
	});

	// What matters is the CLI process exiting, not just the promise settling: a helper
	// that prints its row, ignores SIGTERM and stalls must not hold the parent open,
	// whether it keeps stdout open or closes it first (then the output race alone is
	// won early, and only a deadline on exit catches it). Measured on a whole `bun`
	// process, the way `list --stats` runs.
	const stalls = {
		"keeps stdout open": `trap '' TERM; echo "1 0.0 4"; exec sleep 30`,
		"closes stdout first": `trap '' TERM; echo "1 0.0 4"; exec 1>&-; exec sleep 30`,
	};
	for (const [label, stall] of Object.entries(stalls)) {
		test.skipIf(process.platform === "win32")(`a helper that prints, then stalls ignoring SIGTERM (${label}), cannot keep the process alive`, async () => {
			const pidModule = join(import.meta.dir, "../../src/lib/pid.ts");
			const script = `const { processStats } = await import(${JSON.stringify(pidModule)});
const m = await processStats([1], { argv: ["sh", "-c", ${JSON.stringify(stall)}], timeoutMs: 200 });
console.log(m.size);`;
			const started = Date.now();
			const proc = Bun.spawn(["bun", "-e", script], { stdout: "pipe", stderr: "pipe" });
			const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
			expect(code).toBe(0);
			expect(out.trim()).toBe("0");
			expect(Date.now() - started).toBeLessThan(4_000);
		}, 15_000);
	}

	// Runs on every OS, so the required Windows unit job exercises the PowerShell path.
	test("reads this process", async () => {
		const m = await processStats([process.pid]);
		const own = m.get(process.pid);
		expect(own).toBeDefined();
		expect(own?.rssBytes).toBeGreaterThan(0);
	});
});

describe("list --stats (#405)", () => {
	test("table gains CPU and RSS columns, '-' for a stopped machine, no box drawing", async () => {
		await stoppedMachine("lab1");
		const plain = await runQuickchr(["list"]);
		expect(plain.exitCode).toBe(0);
		expect(plain.stdout).not.toMatch(/[│┼]/);
		expect(plain.stdout).not.toContain("CPU");

		const r = await runQuickchr(["list", "--stats"]);
		expect(r.exitCode).toBe(0);
		const [header, row] = r.stdout.split("\n");
		expect(header).toMatch(/PID\s+CPU\s+RSS$/);
		expect(row).toMatch(/-\s+-\s+-$/);
	});

	test("a running machine gets real numbers, in the table and in --json", async () => {
		// This test process stands in for the QEMU: `list` only asks whether the pid is
		// alive, and the stats call reads it like any other (PowerShell on Windows).
		await stoppedMachine("live", { status: "running", pid: process.pid });
		const doc = parseDoc((await runQuickchr(["list", "--json", "--stats"])).stdout) as Record<string, unknown>[];
		const stats = doc[0]?.stats as { cpuPercent: number; rssBytes: number } | null;
		expect(stats).not.toBeNull();
		expect(stats?.rssBytes).toBeGreaterThan(0);
		expect(stats?.cpuPercent).toBeGreaterThanOrEqual(0);

		const r = await runQuickchr(["list", "--stats"]);
		expect(r.exitCode).toBe(0);
		expect(r.stdout.split("\n")[1]).toMatch(/\d+\.\d%\s+\d+\.\d (KB|MB|GB)$/);
	});

	test("--json carries stats only when asked", async () => {
		await stoppedMachine("lab1");
		const without = parseDoc((await runQuickchr(["list", "--json"])).stdout) as Record<string, unknown>[];
		expect(without[0]).not.toHaveProperty("stats");
		const withStats = parseDoc((await runQuickchr(["list", "--json", "--stats"])).stdout) as Record<string, unknown>[];
		expect(withStats[0]?.stats).toBeNull();
		const one = parseDoc((await runQuickchr(["list", "lab1", "--json", "--stats"])).stdout) as Record<string, unknown>;
		expect(one.stats).toBeNull();
	});
});

describe("disk --json (#403)", () => {
	test("one document: name, qemuImg, disks[]", async () => {
		await stoppedMachine("lab1", { extraDisks: ["1G"] } as Partial<MachineState>);
		const r = await runQuickchr(["disk", "lab1", "--json"]);
		expect(r.exitCode).toBe(0);
		const doc = parseDoc(r.stdout) as { name: string; qemuImg: boolean; disks: Record<string, unknown>[] };
		expect(Object.keys(doc).sort()).toEqual(["disks", "name", "qemuImg"]);
		expect(doc.name).toBe("lab1");
		expect(doc.disks.map((d) => d.id)).toEqual(["boot", "disk1"]);
		expect(Object.keys(doc.disks[0] ?? {}).sort()).toEqual(["actualSize", "exists", "format", "id", "path", "virtualSize"]);
		// Nothing on disk in this fixture: sizes are null, not 0.
		expect(doc.disks[0]?.exists).toBe(false);
		expect(doc.disks[0]?.virtualSize).toBeNull();
	});

	test("missing machine exits 1 with nothing on stdout, like the text form", async () => {
		const r = await runQuickchr(["disk", "ghost", "--json"]);
		expect(r.exitCode).toBe(1);
		expect(r.stdout).toBe("");
	});

	test("no name under --json: the picker's rows as a document, exit 0 like the text form", async () => {
		await stoppedMachine("lab1");
		const r = await runQuickchr(["disk", "--json"]);
		expect(r.exitCode).toBe(0);
		expect(parseDoc(r.stdout)).toEqual([{ name: "lab1", status: "stopped", version: "7.24.4", arch: "x86" }]);
	});

	test("the picker is plain text in a pipe even without NO_COLOR", async () => {
		await stoppedMachine("lab1");
		const r = await runQuickchr(["disk"], { NO_COLOR: undefined });
		expect(r.exitCode).toBe(0);
		expect(r.stdout).toContain("lab1");
		expect(r.stdout).not.toContain(ESC);
	});
});

describe("networks --json (#403)", () => {
	test("overview: platform, socketVmnet, interfaces, specifiers, sockets", async () => {
		const r = await runQuickchr(["networks", "--json"], {}, [NO_HOST_NETWORK]);
		expect(r.exitCode).toBe(0);
		const doc = parseDoc(r.stdout) as Record<string, unknown>;
		expect(Object.keys(doc).sort()).toEqual(["interfaces", "platform", "socketVmnet", "sockets", "specifiers"]);
		expect(Array.isArray(doc.interfaces)).toBe(true);
		expect(doc.sockets).toEqual([]);
		const specs = doc.specifiers as { specifier: string; available: boolean }[];
		expect(specs[0]).toEqual({ specifier: "user", available: true });
	});

	test("interfaces: an array", async () => {
		const r = await runQuickchr(["networks", "interfaces", "--json"], {}, [NO_HOST_NETWORK]);
		expect(r.exitCode).toBe(0);
		expect(Array.isArray(parseDoc(r.stdout))).toBe(true);
	});

	test("sockets: list, create, remove", async () => {
		const empty = await runQuickchr(["networks", "sockets", "--json"]);
		expect(empty.exitCode).toBe(0);
		expect(parseDoc(empty.stdout)).toEqual([]);

		const created = await runQuickchr(["networks", "sockets", "create", "lab", "--mode", "listen-connect", "--port", "47011", "--json"]);
		expect(created.exitCode).toBe(0);
		const entry = parseDoc(created.stdout) as Record<string, unknown>;
		expect(entry).toMatchObject({ name: "lab", mode: "listen-connect", port: 47011, members: [] });
		expect(typeof entry.transport).toBe("string");

		const listed = parseDoc((await runQuickchr(["networks", "sockets", "--json"])).stdout) as Record<string, unknown>[];
		expect(listed.map((s) => s.name)).toEqual(["lab"]);
		expect(listed[0]).toHaveProperty("transport");

		const removed = await runQuickchr(["networks", "sockets", "remove", "lab", "--json"]);
		expect(removed.exitCode).toBe(0);
		expect(parseDoc(removed.stdout)).toEqual({ name: "lab", removed: true });

		const again = await runQuickchr(["networks", "sockets", "remove", "lab", "--json"]);
		expect(again.exitCode).toBe(1);
		expect(again.stdout).toBe("");
	});

	test("an unreadable registry entry is a row, as list --json shows a bad machine.json", async () => {
		mkdirSync(join(TEST_DIR, "networks"), { recursive: true });
		writeFileSync(join(TEST_DIR, "networks", "broken.json"), "{not json");
		const r = await runQuickchr(["networks", "sockets", "--json"]);
		expect(r.exitCode).toBe(0);
		const rows = parseDoc(r.stdout) as Record<string, unknown>[];
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ name: "broken", status: "unreadable" });
		expect(Object.keys(rows[0] ?? {}).sort()).toEqual(["fix", "name", "path", "problem", "status"]);
	});
});

describe("settings set/reset --json", () => {
	test("set and reset each print one document", async () => {
		const set = await runQuickchr(["settings", "set", "default-channel", "testing", "--json"]);
		expect(set.exitCode).toBe(0);
		expect(parseDoc(set.stdout)).toEqual({ key: "default-channel", previous: null, value: "testing" });

		const reset = await runQuickchr(["settings", "reset", "default-channel", "--json"]);
		expect(reset.exitCode).toBe(0);
		expect(parseDoc(reset.stdout)).toEqual({ cleared: ["default-channel"] });
	});
});
