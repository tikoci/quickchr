import { describe, test, expect, beforeEach, afterEach, mock, spyOn } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { saveMachine } from "../../src/lib/state.ts";
import type { MachineState } from "../../src/lib/types.ts";

/**
 * `quickchr pause` / `quickchr reset` and the `(paused)` list marker (#375),
 * without a guest. A fixture whose pid is this test process reads as running.
 */

const TEST_DIR = join(import.meta.dir, ".tmp-cli-pause-reset");
const CLI = join(import.meta.dir, "../../src/cli/index.ts");

async function runQuickchr(args: string[]) {
	const proc = Bun.spawn([process.execPath, CLI, ...args], {
		env: {
			...process.env,
			QUICKCHR_DATA_DIR: TEST_DIR,
			HOME: join(TEST_DIR, "home"),
			NO_COLOR: "1",
			QUICKCHR_NO_PROMPT: "1",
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

function pausedMachine(): MachineState {
	return {
		name: "hung",
		version: "7.24.5",
		arch: "x86",
		cpu: 1,
		mem: 512,
		networks: [{ specifier: "user", id: "net0" }],
		ports: {},
		packages: [],
		portBase: 9130,
		excludePorts: [],
		extraPorts: [],
		createdAt: "2026-01-01T00:00:00.000Z",
		status: "running",
		pid: process.pid,
		paused: true,
		machineDir: join(TEST_DIR, "machines", "hung"),
	};
}

beforeEach(() => {
	rmSync(TEST_DIR, { recursive: true, force: true });
	mkdirSync(TEST_DIR, { recursive: true });
	process.env.QUICKCHR_DATA_DIR = TEST_DIR;
	saveMachine(pausedMachine());
	writeFileSync(join(TEST_DIR, "machines", "hung", "monitor.sock"), "");
});

afterEach(() => {
	rmSync(TEST_DIR, { recursive: true, force: true });
	delete process.env.QUICKCHR_DATA_DIR;
});

describe("list paused markers", () => {
	test("table row carries (paused), not (frozen)", async () => {
		const result = await runQuickchr(["list"]);
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain("hung (paused)");
		expect(result.stdout).not.toContain("(frozen)");
	});

	test("detail view shows a Paused line and no GDB line", async () => {
		const result = await runQuickchr(["list", "hung"]);
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain("Paused:     yes");
		expect(result.stdout).toContain("endpoints answer after 'quickchr continue hung'");
		expect(result.stdout).not.toContain("gdb.sock");
	});

	test("--json carries paused next to frozen", async () => {
		const one = JSON.parse((await runQuickchr(["list", "hung", "--json"])).stdout) as Record<string, unknown>;
		expect(one["paused"]).toBe(true);
		expect(one["frozen"]).toBe(false);
		const all = JSON.parse((await runQuickchr(["list", "--json"])).stdout) as Array<Record<string, unknown>>;
		expect(all.find((m) => m["name"] === "hung")?.["paused"]).toBe(true);
	});
});

describe("pause / reset argument handling", () => {
	test("pause with no name is a usage error", async () => {
		const result = await runQuickchr(["pause"]);
		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain("Usage: quickchr pause <name>");
	});

	test("pause takes no flags", async () => {
		const result = await runQuickchr(["pause", "hung", "--no-wait"]);
		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain("pause accepts only <name>");
	});

	test("reset rejects flags other than --no-wait/--timeout-extra", async () => {
		const result = await runQuickchr(["reset", "hung", "--force"]);
		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain("reset accepts only");
	});

	test("on a missing machine both name it", async () => {
		for (const cmd of ["pause", "reset"]) {
			const result = await runQuickchr([cmd, "nope"]);
			expect(result.exitCode).toBe(1);
			expect(result.stderr).toContain("nope");
		}
	});

	test("exec on a paused machine fails fast with MACHINE_PAUSED", async () => {
		const result = await runQuickchr(["exec", "hung", ":put 1"]);
		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain("MACHINE_PAUSED");
	});

	test("qga on a paused machine fails fast with MACHINE_PAUSED", async () => {
		const started = Date.now();
		const result = await runQuickchr(["qga", "hung", "ping", "--timeout", "5"]);
		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain("MACHINE_PAUSED");
		expect(Date.now() - started).toBeLessThan(4_000);
	});

	test("get reports the pause instead of attempting live reads", async () => {
		const started = Date.now();
		const json = JSON.parse((await runQuickchr(["get", "hung", "--json"])).stdout) as Record<string, unknown>;
		expect(json["paused"]).toBe(true);
		expect(String(json["note"])).toContain("quickchr continue hung");
		const text = await runQuickchr(["get", "hung"]);
		expect(text.exitCode).toBe(0);
		expect(text.stdout).toContain("(running, paused)");
		expect(Date.now() - started).toBeLessThan(4_000);
	});

	test("a missing --timeout-extra / -T value is refused before anything is reset", async () => {
		for (const args of [["reset", "hung", "--no-wait", "--timeout-extra"], ["reset", "hung", "-T"], ["reset", "hung", "-T", "--no-wait"], ["continue", "hung", "-T"]]) {
			const result = await runQuickchr(args);
			expect({ args, exitCode: result.exitCode }).toEqual({ args, exitCode: 1 });
			expect(result.stderr).toContain("needs a value");
		}
	});

	test("help documents the verbs and continue names pause", async () => {
		expect((await runQuickchr(["pause", "--help"])).stdout).toContain("quickchr continue");
		expect((await runQuickchr(["reset", "--help"])).stdout).toContain("system_reset");
		expect((await runQuickchr(["continue", "--help"])).stdout).toContain("quickchr pause");
		const top = (await runQuickchr(["--help"])).stdout;
		expect(top).toContain("pause <name>");
		expect(top).toContain("reset <name>");
	});
});

describe("reset options (mocked QuickCHR boundary)", () => {
	let lines: string[];

	beforeEach(() => {
		lines = [];
		process.env.NO_COLOR = "1";
		process.env.QUICKCHR_NO_TIPS = "1";
		spyOn(console, "log").mockImplementation((...args: unknown[]) => {
			lines.push(args.map(String).join(" "));
		});
		spyOn(console, "error").mockImplementation(() => {});
	});

	afterEach(() => {
		mock.restore();
		delete process.env.NO_COLOR;
		delete process.env.QUICKCHR_NO_TIPS;
	});

	test("reset forwards --no-wait and -T to instance.reset", async () => {
		const { QuickCHR } = await import("../../src/lib/quickchr.ts");
		const { cmdReset } = await import("../../src/cli/index.ts");
		const seen: unknown[] = [];
		spyOn(QuickCHR, "get").mockImplementation(() => ({
			name: "lab",
			state: { name: "lab", version: "7.24.5", arch: "x86", status: "running", pid: 4242 },
			reset: async (opts: unknown) => { seen.push(opts); },
		}) as never);
		const origTimeoutExtra = process.env.QUICKCHR_TIMEOUT_EXTRA;
		process.env.QUICKCHR_TIMEOUT_EXTRA = "0";
		try {
			await cmdReset(["lab", "-T", "15"]);
			await cmdReset(["lab", "--no-wait"]);
		} finally {
			if (origTimeoutExtra === undefined) delete process.env.QUICKCHR_TIMEOUT_EXTRA;
			else process.env.QUICKCHR_TIMEOUT_EXTRA = origTimeoutExtra;
		}
		expect(seen).toEqual([{ wait: true, timeoutExtra: 15_000 }, { wait: false, timeoutExtra: 0 }]);
		let called = false;
		spyOn(QuickCHR, "get").mockImplementation(() => ({ name: "lab", state: { name: "lab" }, reset: async () => { called = true; } }) as never);
		await expect(cmdReset(["lab", "--timeout-extra"])).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
		expect(called).toBe(false);
		expect(lines[0]).toContain("PID 4242");
	});

	test("pause calls instance.pause once", async () => {
		const { QuickCHR } = await import("../../src/lib/quickchr.ts");
		const { cmdPause } = await import("../../src/cli/index.ts");
		let calls = 0;
		spyOn(QuickCHR, "get").mockImplementation(() => ({
			name: "lab",
			state: { name: "lab", version: "7.24.5", arch: "x86", status: "running" },
			pause: async () => { calls++; },
		}) as never);
		await cmdPause(["lab"]);
		expect(calls).toBe(1);
		expect(lines[0]).toContain("quickchr continue lab");
	});
});
