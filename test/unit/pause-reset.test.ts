import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:net";
import { buildAndSpawnQemu, QuickCHR } from "../../src/lib/quickchr.ts";
import { loadMachine, saveMachine } from "../../src/lib/state.ts";
import type { MachineState } from "../../src/lib/types.ts";

/**
 * `pause()` / `reset()` and the `paused` marker (#375) without a guest. A fake
 * QEMU monitor models the run state (`running` / `paused` / `prelaunch`) so the
 * marker lifecycle can be checked: pause sets it, continue/reset/stop clear it,
 * and it never touches `frozen`. The live paths (carrier kept, REST-ready after
 * continue, same PID across reset) are in test/integration/pause-reset.test.ts.
 *
 * The monitor mock binds a Unix socket, so socket tests skip on Windows (same
 * rule as continue.test.ts).
 */

// Under tmpdir(): the fake monitor binds a Unix socket, which FUSE checkouts reject.
const TEST_DIR = join(tmpdir(), "quickchr-tmp-pause-reset");
const origDataDir = process.env.QUICKCHR_DATA_DIR;
const POSIX = process.platform !== "win32";

function machine(name: string, overrides: Partial<MachineState> = {}): MachineState {
	return {
		name,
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
		// process.pid is alive, so the dead-pid branches cannot trigger.
		pid: process.pid,
		machineDir: join(TEST_DIR, "machines", name),
		...overrides,
	};
}

beforeEach(() => {
	rmSync(TEST_DIR, { recursive: true, force: true });
	mkdirSync(TEST_DIR, { recursive: true });
	process.env.QUICKCHR_DATA_DIR = TEST_DIR;
});

afterEach(() => {
	rmSync(TEST_DIR, { recursive: true, force: true });
	if (origDataDir === undefined) delete process.env.QUICKCHR_DATA_DIR;
	else process.env.QUICKCHR_DATA_DIR = origDataDir;
});

type RunState = "running" | "paused" | "prelaunch";

/** Reply override that closes the socket after the command, before QEMU's prompt. */
const CLOSE = "__close__";

/** A QEMU monitor stand-in that tracks the guest's run state the way HMP does. */
async function fakeMonitor(machineDir: string, initial: RunState, overrides: Record<string, string> = {}) {
	const vm = { state: initial, commands: [] as string[] };
	const server = createServer((sock) => {
		sock.write("(qemu) ");
		sock.on("data", (data) => {
			const command = data.toString().trim();
			vm.commands.push(command);
			let reply = overrides[command];
			if (reply === CLOSE) {
				sock.end(`${command}\n`);
				return;
			}
			if (reply === undefined) {
				reply = "";
				if (command === "info status") reply = vm.state === "running" ? "VM status: running" : vm.state === "paused" ? "VM status: paused" : "VM status: paused (prelaunch)";
				else if (command === "stop") vm.state = "paused";
				else if (command === "cont") vm.state = "running";
				// #364: a reset of a held guest leaves it in prelaunch.
				else if (command === "system_reset" && vm.state !== "running") vm.state = "prelaunch";
			}
			sock.write(`${command}\n${reply}\n(qemu) `);
		});
	});
	await new Promise<void>((resolve) => server.listen(join(machineDir, "monitor.sock"), resolve));
	return { vm, server };
}

async function closeServer(server: Server): Promise<void> {
	await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
}

function get(name: string) {
	const instance = QuickCHR.get(name);
	if (!instance) throw new Error("seeded machine did not load");
	return instance;
}

describe("pause()", () => {
	test.skipIf(!POSIX)("pauses a running guest and sets the marker, leaving frozen alone", async () => {
		saveMachine(machine("p-run"));
		const { vm, server } = await fakeMonitor(join(TEST_DIR, "machines", "p-run"), "running");
		try {
			const instance = get("p-run");
			await instance.pause();
			expect(vm.commands).toContain("stop");
			expect(vm.state).toBe("paused");
			expect(instance.state.paused).toBe(true);
			expect(loadMachine("p-run")?.paused).toBe(true);
			expect(loadMachine("p-run")?.frozen).toBeUndefined();
			expect(loadMachine("p-run")?.status).toBe("running");
		} finally {
			await closeServer(server);
		}
	});

	test.skipIf(!POSIX)("an already-held guest only gets the marker; a frozen marker survives", async () => {
		saveMachine(machine("p-held", { frozen: true }));
		const { vm, server } = await fakeMonitor(join(TEST_DIR, "machines", "p-held"), "prelaunch");
		try {
			await get("p-held").pause();
			expect(vm.commands).not.toContain("stop");
			expect(loadMachine("p-held")?.paused).toBe(true);
			expect(loadMachine("p-held")?.frozen).toBe(true);
		} finally {
			await closeServer(server);
		}
	});

	test.skipIf(!POSIX)("a QEMU-level stop error is PROCESS_FAILED and sets no marker", async () => {
		saveMachine(machine("p-err"));
		const { server } = await fakeMonitor(join(TEST_DIR, "machines", "p-err"), "running", { stop: "Error: cannot stop" });
		try {
			await expect(get("p-err").pause()).rejects.toMatchObject({ code: "PROCESS_FAILED", message: expect.stringContaining("pause failed") });
			expect(loadMachine("p-err")?.paused).toBeUndefined();
		} finally {
			await closeServer(server);
		}
	});

	for (const [label, overrides] of [
		["a monitor that closes before answering stop", { stop: CLOSE }],
		["an unrecognised info status reply", { "info status": "Error: unavailable" }],
		["an ERROR… reply without a colon", { stop: "ERROR_REJECTED" }],
	] as const) {
		test.skipIf(!POSIX)(`${label} is PROCESS_FAILED and sets no marker`, async () => {
			saveMachine(machine("p-strict"));
			const { server } = await fakeMonitor(join(TEST_DIR, "machines", "p-strict"), "running", overrides);
			try {
				await expect(get("p-strict").pause()).rejects.toMatchObject({ code: "PROCESS_FAILED" });
				expect(loadMachine("p-strict")?.paused).toBeUndefined();
			} finally {
				await closeServer(server);
			}
		});
	}

	test.skipIf(!POSIX)("a stop QEMU acknowledges but does not apply sets no marker", async () => {
		saveMachine(machine("p-ignored"));
		// `stop` answers with the prompt, but the guest keeps running.
		const { server } = await fakeMonitor(join(TEST_DIR, "machines", "p-ignored"), "running", { stop: "" });
		try {
			await expect(get("p-ignored").pause()).rejects.toMatchObject({ code: "PROCESS_FAILED", message: expect.stringContaining("still reports") });
			expect(loadMachine("p-ignored")?.paused).toBeUndefined();
		} finally {
			await closeServer(server);
		}
	});

	test("a dead pid is MACHINE_STOPPED and leaves clean state", async () => {
		saveMachine(machine("p-dead", { pid: 999_999_999, paused: true }));
		await expect(get("p-dead").pause()).rejects.toMatchObject({ code: "MACHINE_STOPPED" });
		const after = loadMachine("p-dead");
		expect(after?.status).toBe("stopped");
		expect(after?.pid).toBeUndefined();
		expect(after?.paused).toBeUndefined();
	});
});

describe("continue() after pause()", () => {
	test.skipIf(!POSIX)("resumes and clears the paused marker", async () => {
		saveMachine(machine("c-paused"));
		const { vm, server } = await fakeMonitor(join(TEST_DIR, "machines", "c-paused"), "running");
		try {
			const instance = get("c-paused");
			await instance.pause();
			await instance.continue({ wait: false });
			expect(vm.state).toBe("running");
			expect(instance.state.paused).toBeUndefined();
			expect(loadMachine("c-paused")?.paused).toBeUndefined();
		} finally {
			await closeServer(server);
		}
	});

	test.skipIf(!POSIX)("a handle made before pause sees the marker on disk and continue clears it", async () => {
		saveMachine(machine("c-stale"));
		const { server } = await fakeMonitor(join(TEST_DIR, "machines", "c-stale"), "running");
		try {
			const stale = get("c-stale");
			await get("c-stale").pause();
			await expect(stale.rest("/system/resource")).rejects.toMatchObject({ code: "MACHINE_PAUSED" });
			await stale.continue({ wait: false });
			expect(loadMachine("c-stale")?.paused).toBeUndefined();

			// Reverse: a handle that saw the marker must not keep refusing once
			// another handle has resumed the machine.
			const sawPaused = get("c-stale");
			await sawPaused.pause();
			expect(sawPaused.state.paused).toBe(true);
			await get("c-stale").continue({ wait: false });
			const err = await sawPaused.qga("guest-ping").then(() => undefined, (e: unknown) => e);
			expect((err as { code?: string } | undefined)?.code).not.toBe("MACHINE_PAUSED");
		} finally {
			await closeServer(server);
		}
	});
});

describe("guest requests on a paused machine", () => {
	test("rest(), exec() and qga() fail fast with MACHINE_PAUSED", async () => {
		saveMachine(machine("g-paused", { paused: true }));
		const instance = get("g-paused");
		const started = Date.now();
		await expect(instance.rest("/system/resource")).rejects.toMatchObject({ code: "MACHINE_PAUSED", message: expect.stringContaining("quickchr continue g-paused") });
		await expect(instance.exec(":put 1")).rejects.toMatchObject({ code: "MACHINE_PAUSED" });
		await expect(instance.exec(":put 1", { via: "console" })).rejects.toMatchObject({ code: "MACHINE_PAUSED" });
		await expect(instance.qga("guest-ping")).rejects.toMatchObject({ code: "MACHINE_PAUSED" });
		expect(Date.now() - started).toBeLessThan(2_000);
	});
});

describe("reset()", () => {
	test.skipIf(!POSIX)("a running guest gets system_reset and no cont", async () => {
		saveMachine(machine("r-run"));
		const { vm, server } = await fakeMonitor(join(TEST_DIR, "machines", "r-run"), "running");
		try {
			await get("r-run").reset({ wait: false });
			expect(vm.commands).toEqual(["system_reset", "info status"]);
			expect(vm.state).toBe("running");
			expect(loadMachine("r-run")?.pid).toBe(process.pid);
		} finally {
			await closeServer(server);
		}
	});

	test.skipIf(!POSIX)("a paused guest is reset, resumed, and both markers are cleared", async () => {
		saveMachine(machine("r-paused", { paused: true, frozen: true }));
		const { vm, server } = await fakeMonitor(join(TEST_DIR, "machines", "r-paused"), "paused");
		try {
			const instance = get("r-paused");
			await instance.reset({ wait: false });
			expect(vm.commands).toEqual(["system_reset", "info status", "cont"]);
			expect(vm.state).toBe("running");
			expect(instance.state.paused).toBeUndefined();
			expect(instance.state.frozen).toBeUndefined();
			expect(loadMachine("r-paused")?.paused).toBeUndefined();
			expect(loadMachine("r-paused")?.frozen).toBeUndefined();
		} finally {
			await closeServer(server);
		}
	});

	test.skipIf(!POSIX)("a QEMU-level system_reset error is PROCESS_FAILED and keeps the marker", async () => {
		saveMachine(machine("r-err", { paused: true }));
		const { server } = await fakeMonitor(join(TEST_DIR, "machines", "r-err"), "paused", { system_reset: "Error: reset refused" });
		try {
			await expect(get("r-err").reset({ wait: false })).rejects.toMatchObject({ code: "PROCESS_FAILED", message: expect.stringContaining("reset failed") });
			expect(loadMachine("r-err")?.paused).toBe(true);
		} finally {
			await closeServer(server);
		}
	});

	test("a dead pid is MACHINE_STOPPED and leaves clean state", async () => {
		saveMachine(machine("r-dead", { pid: 999_999_999, paused: true }));
		await expect(get("r-dead").reset({ wait: false })).rejects.toMatchObject({ code: "MACHINE_STOPPED" });
		expect(loadMachine("r-dead")?.status).toBe("stopped");
		expect(loadMachine("r-dead")?.paused).toBeUndefined();
	});

	test("a waiting reset of a machine with no user NIC is refused before it resets", async () => {
		saveMachine(machine("r-no-user-nic", { networks: [{ specifier: { type: "socket", name: "lab" }, id: "net0" }], paused: true }));
		await expect(get("r-no-user-nic").reset()).rejects.toMatchObject({ code: "INVALID_NETWORK" });
		expect(loadMachine("r-no-user-nic")?.paused).toBe(true);
	});
});

describe("stopping clears the paused marker", () => {
	test.skipIf(!POSIX)("stop() on a paused machine", async () => {
		const child = Bun.spawn(["sleep", "60"]);
		try {
			saveMachine(machine("s-paused", { pid: child.pid, paused: true }));
			const instance = get("s-paused");
			await instance.stop();
			expect(instance.state.paused).toBeUndefined();
			expect(loadMachine("s-paused")?.paused).toBeUndefined();
			expect(loadMachine("s-paused")?.status).toBe("stopped");
		} finally {
			child.kill();
		}
	});

	test.skipIf(!POSIX)("shutdown() of a paused machine power-cuts at once instead of waiting its timeout", async () => {
		const child = Bun.spawn(["sleep", "60"]);
		try {
			saveMachine(machine("sd-paused", { pid: child.pid, paused: true }));
			const started = Date.now();
			const result = await get("sd-paused").shutdown({ timeoutMs: 30_000 });
			expect(Date.now() - started).toBeLessThan(10_000);
			expect(result.outcome).toBe("forced");
			expect(result.requestError).toContain("paused");
			expect(loadMachine("sd-paused")?.paused).toBeUndefined();
		} finally {
			child.kill();
		}
	});

	test("a status refresh that finds QEMU gone drops the marker", () => {
		saveMachine(machine("s-gone", { pid: 999_999_999, paused: true }));
		const instance = get("s-gone");
		expect(instance.state.status).toBe("stopped");
		expect(loadMachine("s-gone")?.paused).toBeUndefined();
	});
});

describe("snapshot.load() on a paused machine", () => {
	test.skipIf(!POSIX)("a failed loadvm leaves a paused guest paused and its marker set", async () => {
		saveMachine(machine("snap-paused", { bootDiskFormat: "qcow2", paused: true }));
		const { vm, server } = await fakeMonitor(join(TEST_DIR, "machines", "snap-paused"), "paused", {
			"loadvm nope": "Error: Snapshot 'nope' does not exist",
		});
		try {
			await expect(get("snap-paused").snapshot.load("nope")).rejects.toMatchObject({ code: "PROCESS_FAILED" });
			expect(vm.commands).not.toContain("cont");
			expect(vm.state).toBe("paused");
			expect(loadMachine("snap-paused")?.paused).toBe(true);
		} finally {
			await closeServer(server);
		}
	});

	test.skipIf(!POSIX)("a failed loadvm on a running guest still resumes it", async () => {
		saveMachine(machine("snap-running", { bootDiskFormat: "qcow2" }));
		const { vm, server } = await fakeMonitor(join(TEST_DIR, "machines", "snap-running"), "running", {
			"loadvm nope": "Error: Snapshot 'nope' does not exist",
		});
		try {
			await expect(get("snap-running").snapshot.load("nope")).rejects.toMatchObject({ code: "PROCESS_FAILED" });
			expect(vm.commands).toContain("cont");
		} finally {
			await closeServer(server);
		}
	});
});

describe("a new QEMU spawn starts with fresh run markers", () => {
	test("the previous process's markers are gone even when the spawn fails early", async () => {
		const state = machine("spawn-fresh", { paused: true, frozen: true });
		// A capture directory inside the data dir is refused before anything spawns.
		const networks = [{ specifier: "user" as const, id: "net0", capture: { start: "on" as const, dir: join(TEST_DIR, "inside") } }];
		state.networks = networks;
		const err = await buildAndSpawnQemu(state, {
			arch: "x86", machineDir: state.machineDir, bootDisk: { path: join(state.machineDir, "disk.img"), format: "raw" }, mem: 256, cpu: 1,
			pciLayout: undefined,
			nicOptionRom: undefined,
			ports: {}, networks: networks.map((n) => ({ ...n })), background: false, portBase: state.portBase, accel: "tcg",
		}).then(() => undefined, (e: unknown) => e);
		expect((err as { code?: string }).code).toBe("INVALID_NETWORK");
		expect(state.paused).toBeUndefined();
		expect(state.frozen).toBeUndefined();
	});

	test("a frozen launch records frozen, never paused", async () => {
		const state = machine("spawn-frozen", { paused: true });
		const networks = [{ specifier: "user" as const, id: "net0", capture: { start: "on" as const, dir: join(TEST_DIR, "inside") } }];
		state.networks = networks;
		await buildAndSpawnQemu(state, {
			arch: "x86", machineDir: state.machineDir, bootDisk: { path: join(state.machineDir, "disk.img"), format: "raw" }, mem: 256, cpu: 1,
			pciLayout: undefined,
			nicOptionRom: undefined,
			ports: {}, networks: networks.map((n) => ({ ...n })), background: true, portBase: state.portBase, accel: "tcg", frozen: true,
		}).catch(() => undefined);
		expect(state.paused).toBeUndefined();
		expect(state.frozen).toBe(true);
	});
});
