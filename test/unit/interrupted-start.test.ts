/**
 * #480: a `start` killed in the 1.5 s after QEMU launched left a VM that `stop` and
 * `remove` did not know. They reported success, and it kept running. The record now names
 * the QEMU as soon as it exists, and stop/shutdown/clean/remove look for one it misses.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { QuickCHR, saveSpawnedState } from "../../src/lib/quickchr.ts";
import { acquireLockNow, launchInProgress, machineLockPath } from "../../src/lib/lock.ts";
import { findQemuBinary } from "../../src/lib/platform.ts";
import { getInstanceCredentials } from "../../src/lib/credentials.ts";
import { pidLiveness } from "../../src/lib/pid.ts";
import { getMachineDir, loadMachine, saveMachine } from "../../src/lib/state.ts";
import type { MachineState } from "../../src/lib/types.ts";

const saved = { QUICKCHR_DATA_DIR: process.env.QUICKCHR_DATA_DIR, HOME: process.env.HOME };
let root: string;
const children: Array<ReturnType<typeof Bun.spawn>> = [];
const pids: number[] = [];

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "quickchr-interrupted-"));
	process.env.QUICKCHR_DATA_DIR = join(root, "data");
	process.env.HOME = join(root, "home");
	mkdirSync(join(root, "data"), { recursive: true });
	mkdirSync(join(root, "bin"));
});

afterEach(async () => {
	for (const child of children.splice(0)) {
		child.kill();
		await child.exited;
	}
	for (const pid of pids.splice(0)) {
		try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
	}
	for (const [key, value] of Object.entries(saved)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(root, { recursive: true, force: true });
});

function machine(name: string, extra: Partial<MachineState> = {}): MachineState {
	const machineDir = getMachineDir(name);
	mkdirSync(machineDir, { recursive: true });
	return {
		name, version: "7.25.3", arch: "x86", cpu: 1, mem: 256, networks: [], ports: {}, packages: [],
		portBase: 9100, excludePorts: [], extraPorts: [], createdAt: "2026-12-29T00:00:00.000Z",
		status: "stopped", machineDir, ...extra,
	} as MachineState;
}

/** A live process with `arg` on its command line, recorded in the machine's qemu.pid only.
 *  Its program is named `qemu-system-*` (Bun under a symlink) unless `program` says otherwise. */
async function unrecordedProcess(name: string, arg: string, program = join(root, "bin", "qemu-system-x86_64")): Promise<number> {
	if (!existsSync(program)) symlinkSync(process.execPath, program);
	const child = Bun.spawn([program, "-e", "console.log('up'); await Bun.sleep(60_000)", arg], { stdout: "pipe", stderr: "ignore" });
	children.push(child);
	await child.stdout.getReader().read(); // exec'd, so its command line is its own
	writeFileSync(join(getMachineDir(name), "qemu.pid"), String(child.pid));
	return child.pid;
}

const monitor = (dir: string) => `socket,id=monitor0,path=${join(dir, "monitor.sock")},server=on,wait=off`;

function instance(name: string) {
	const found = QuickCHR.get(name);
	if (!found) throw new Error(`no machine ${name}`);
	return found;
}

// Windows can't read the stand-in's command line, and can't run the shell script below.
describe.skipIf(process.platform === "win32")("a QEMU the record does not name (#480)", () => {
	test("stop and shutdown stop it", async () => {
		for (const op of ["stop", "shutdown"] as const) {
			const state = machine(`unrecorded-${op}`);
			saveMachine(state);
			const pid = await unrecordedProcess(state.name, monitor(state.machineDir));
			await instance(state.name)[op]();
			expect(pidLiveness(pid)).toBe("dead");
			expect(loadMachine(state.name)?.status).toBe("stopped");
			expect(existsSync(join(state.machineDir, "qemu.pid"))).toBe(false);
		}
	}, 60_000);

	test("remove stops it before the directory goes", async () => {
		const state = machine("unrecorded-remove");
		saveMachine(state);
		const pid = await unrecordedProcess(state.name, monitor(state.machineDir));
		await instance(state.name).remove();
		expect(pidLiveness(pid)).toBe("dead");
		expect(existsSync(state.machineDir)).toBe(false);
	}, 30_000);

	test("a process that can't be confirmed is neither stopped nor ignored", async () => {
		const state = machine("unconfirmed");
		saveMachine(state);
		// A reused pid: something that reads this machine's log.
		const pid = await unrecordedProcess(state.name, join(state.machineDir, "qemu.log"), process.execPath);
		for (const op of ["stop", "shutdown", "clean", "remove"] as const) {
			const error = await instance(state.name)[op]().then(() => undefined, (e: unknown) => e as { code: string; message: string });
			expect(error?.code).toBe("MACHINE_RUNNING");
			expect(error?.message).toContain(String(pid));
		}
		expect(pidLiveness(pid)).toBe("alive");
		expect(loadMachine(state.name)?.status).toBe("stopped");
	});

	test("stop --all stops it too, and reports one it can't confirm", async () => {
		const [unsure, ours] = [machine("all-a-unsure"), machine("all-b-ours")];
		saveMachine(unsure);
		saveMachine(ours);
		const other = await unrecordedProcess(unsure.name, join(unsure.machineDir, "qemu.log"), process.execPath);
		const pid = await unrecordedProcess(ours.name, monitor(ours.machineDir));
		const r = Bun.spawnSync([process.execPath, "run", join(import.meta.dir, "../../src/cli/index.ts"), "stop", "--all"], {
			env: { ...process.env }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 20_000,
		});
		expect(r.exitCode).toBe(1);
		expect(r.stderr.toString()).toContain(`process ${other}`);
		expect(r.stdout.toString()).toContain("all-b-ours stopped");
		expect(pidLiveness(pid)).toBe("dead");
		expect(pidLiveness(other)).toBe("alive");
	}, 30_000);
});

test("clean clears a dead QEMU's pid file", async () => {
	const gone = Bun.spawn([process.execPath, "-e", ""], { stdout: "ignore", stderr: "ignore" });
	await gone.exited;
	const state = machine("cleaned", { status: "running", pid: gone.pid });
	saveMachine(state);
	writeFileSync(join(state.machineDir, "qemu.pid"), String(gone.pid));
	// Its image isn't cached here, so the reset after that may fail; the file goes first.
	mkdirSync(join(root, "data", "cache"), { recursive: true });
	await instance(state.name).clean().catch(() => {});
	expect(existsSync(join(state.machineDir, "qemu.pid"))).toBe(false);
});

describe("a second start during the startup check (#480)", () => {
	test("sees a launch in progress only while its launcher holds the lock", () => {
		const state = machine("launching", { status: "running", pid: process.pid, launching: true });
		expect(launchInProgress(state)).toBe(false);
		const lock = acquireLockNow(machineLockPath(state.machineDir), "start");
		try {
			expect(launchInProgress(state)).toBe(true);
			expect(launchInProgress({ ...state, launching: undefined })).toBe(false);
		} finally {
			lock.release();
		}
		expect(launchInProgress(state)).toBe(false);
	});

	// start() looks for QEMU before it takes the lock.
	test.skipIf(!findQemuBinary("x86"))("is refused as locked, then gets the running machine", async () => {
		const state = machine("second", {
			status: "running", pid: process.pid, launching: true, lastStartedAt: "2026-12-29T00:00:00.000Z",
			networks: [{ specifier: "user", id: "net0" }],
		});
		saveMachine(state);
		const lock = acquireLockNow(machineLockPath(state.machineDir), "start");
		try {
			await expect(QuickCHR.start({ name: state.name, background: true })).rejects.toMatchObject({ code: "MACHINE_LOCKED" });
		} finally {
			lock.release();
		}
		expect((await QuickCHR.start({ name: state.name, background: true })).state.pid).toBe(process.pid);
	});
});

describe.skipIf(process.platform === "win32")("the record during the startup check (#480)", () => {
	/** Launch `state` in a process of its own, with a stand-in QEMU that runs `script`. */
	function launch(state: MachineState, script: string) {
		const bin = join(root, "bin", "qemu-system-x86_64");
		writeFileSync(bin, `#!/bin/sh\n${script}\n`);
		chmodSync(bin, 0o755);
		const worker = Bun.spawn([process.execPath, "run", join(import.meta.dir, "helpers/launch-worker.ts"), JSON.stringify(state)], {
			env: { ...process.env, PATH: `${join(root, "bin")}${delimiter}${process.env.PATH ?? ""}` },
			stdout: "ignore", stderr: "ignore", timeout: 20_000,
		});
		children.push(worker);
		return worker;
	}
	/** The first record that names a pid, or undefined if the launcher ends without one. */
	async function recordedBy(worker: ReturnType<typeof launch>, name: string): Promise<MachineState | undefined> {
		while (worker.exitCode === null) {
			const record = loadMachine(name);
			if (record?.pid) return record;
			await Bun.sleep(5);
		}
		return undefined;
	}

	for (const existing of [false, true]) {
		test(`a launcher killed in the check leaves a machine that remove ends (${existing ? "existing" : "new"})`, async () => {
			const state = machine("killed");
			if (existing) saveMachine(state);
			const worker = launch(state, "exec sleep 60");
			const record = await recordedBy(worker, state.name);
			worker.kill("SIGKILL");
			await worker.exited;
			const pid = Number(readFileSync(join(state.machineDir, "qemu.pid"), "utf8"));
			pids.push(pid);
			expect(record).toMatchObject({ pid, status: "running", launching: true, lastAccel: "tcg" });
			expect(record?.lastStartedAt).toBeDefined();
			expect(pidLiveness(pid)).toBe("alive");
			await instance(state.name).remove();
			expect(pidLiveness(pid)).toBe("dead");
		}, 30_000);
	}

	test("a QEMU that exits in the check leaves what was there before it", async () => {
		const fresh = machine("fails-new", { user: { name: "quickchr", password: "not-kept" } });
		const first = launch(fresh, "sleep 1; exit 1");
		expect((await recordedBy(first, fresh.name))?.status).toBe("running");
		expect(await first.exited).not.toBe(0);
		// No record, so start()'s cleanup still sees a half-made directory; and no login.
		expect(existsSync(join(fresh.machineDir, "machine.json"))).toBe(false);
		expect(getInstanceCredentials(fresh.name)).toBeNull();

		const known = machine("fails-known");
		saveMachine(known);
		const before = readFileSync(join(known.machineDir, "machine.json"), "utf8");
		const second = launch(known, "sleep 1; exit 1");
		expect((await recordedBy(second, known.name))?.status).toBe("running");
		expect(await second.exited).not.toBe(0);
		expect(readFileSync(join(known.machineDir, "machine.json"), "utf8")).toBe(before);
	}, 30_000);

	test("a failed save after the check undoes the record once QEMU is gone, and not before", async () => {
		const state = machine("save-fails");
		const blocker = join(root, "not-a-dir");
		writeFileSync(blocker, "");
		const child = Bun.spawn(["sleep", "30"]);
		children.push(child);
		const seen: string[] = [];
		await expect(saveSpawnedState({ ...state, machineDir: join(blocker, "x"), pid: child.pid }, child.pid, () => seen.push(pidLiveness(child.pid)))).rejects.toBeDefined();
		expect(seen).toEqual(["dead"]);
	}, 15_000);
});
