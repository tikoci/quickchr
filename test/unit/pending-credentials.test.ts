import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deleteInstanceCredentials, getInstanceCredentials, saveInstanceCredentials, STORED_IN_SECRETS_PASSWORD } from "../../src/lib/credentials.ts";
import { quickchrConfigDir } from "../../src/lib/paths.ts";
import { pendingProvisioningFor } from "../../src/lib/provisioning-window.ts";
import { getCacheDir, getMachineDir, loadMachine, saveMachine } from "../../src/lib/state.ts";
import { bootFailureGuestExec, QuickCHR } from "../../src/lib/quickchr.ts";
import { channelPath } from "../../src/lib/channels.ts";
import { resolveDisplayCredentials } from "../../src/cli/format.ts";
import type { MachineState } from "../../src/lib/types.ts";

const TMP = join(import.meta.dir, ".tmp-pending-credentials");
const saved = { HOME: process.env.HOME, QUICKCHR_DATA_DIR: process.env.QUICKCHR_DATA_DIR };
beforeEach(() => {
	mkdirSync(TMP, { recursive: true });
	process.env.HOME = join(TMP, "home");
	process.env.QUICKCHR_DATA_DIR = TMP;
});
afterEach(() => {
	for (const [key, value] of Object.entries(saved)) {
		if (value === undefined) delete process.env[key]; else process.env[key] = value;
	}
	rmSync(TMP, { recursive: true, force: true });
});
function state(): MachineState {
	return {
		name: "pending-user", version: "7.25.2", arch: "x86", cpu: 1, mem: 512,
		networks: [{ specifier: "user", id: "net0" }], ports: {}, packages: [], portBase: 9100,
		excludePorts: [], extraPorts: [], createdAt: new Date().toISOString(), status: "stopped", machineDir: getMachineDir("pending-user"),
		user: { name: "ops", password: " a:b secret " },
	};
}
describe("pending custom-user credentials (#323)", () => {
	test("same names under one HOME keep independent pending passwords and cleanup", () => {
		process.env.QUICKCHR_DATA_DIR = join(TMP, "tree-a");
		const pendingUser = (name: string) => {
			const stored = loadMachine(name);
			if (!stored) throw new Error("Missing fixture machine");
			return pendingProvisioningFor(stored, {}).user;
		};
		const a = state();
		saveMachine(a);
		process.env.QUICKCHR_DATA_DIR = join(TMP, "tree-b");
		const b = { ...state(), user: { name: "ops", password: "tree-b-password" } };
		saveMachine(b);
		expect(pendingUser(b.name)).toEqual(b.user);
		process.env.QUICKCHR_DATA_DIR = join(TMP, "tree-a");
		expect(pendingUser(a.name)).toEqual(a.user);
		deleteInstanceCredentials(a.name);
		process.env.QUICKCHR_DATA_DIR = join(TMP, "tree-b");
		expect(pendingUser(b.name)).toEqual(b.user);
	});

	test("every state save stores credentials separately, including a never-booted machine", () => {
		const original = state();
		saveMachine(original);
		const json = readFileSync(join(original.machineDir, "machine.json"), "utf8");
		expect(json).not.toContain(" a:b secret ");
		expect(getInstanceCredentials(original.name)).toEqual({ user: "ops", password: " a:b secret " });
		const stored = loadMachine(original.name);
		if (!stored) throw new Error("Missing test machine");
		expect(stored.user?.password).toBe(STORED_IN_SECRETS_PASSWORD);
		expect(pendingProvisioningFor(stored, {}).user).toEqual(original.user);
	});
	test("the display placeholder is a valid chosen password, even over a stale credential", () => {
		const original = state();
		const user = { name: "ops", password: STORED_IN_SECRETS_PASSWORD };
		saveInstanceCredentials(original.name, "stale", "wrong-password");
		saveMachine({ ...original, user });
		const stored = loadMachine(original.name);
		if (!stored) throw new Error("Missing test machine");
		expect(stored.user?.passwordStored).toBe(true);
		expect(getInstanceCredentials(original.name)).toEqual({ user: "ops", password: STORED_IN_SECRETS_PASSWORD });
		expect(pendingProvisioningFor(stored, {}).user).toEqual(user);
	});

	test("a failed state replacement restores the earlier credential pair", () => {
		const original = state();
		saveMachine(original);
		const priorJson = readFileSync(join(original.machineDir, "machine.json"), "utf8");
		expect(() => saveMachine({ ...original, user: { name: "override", password: "replacement" } }, {
			rename: () => { throw Object.assign(new Error("fixture refusal"), { code: "EPERM" }); }, platform: "win32", sleep: () => {},
		})).toThrow(/Could not replace/);
		expect(readFileSync(join(original.machineDir, "machine.json"), "utf8")).toBe(priorJson);
		expect(getInstanceCredentials(original.name)).toEqual({ user: "ops", password: " a:b secret " });
	});
	test("a failed restore keeps the commit error and says the restore failed", () => {
		const original = state();
		saveMachine(original);
		const err = (() => {
			try {
				saveMachine({ ...original, user: { name: "override", password: "replacement" } }, {
					rename: () => {
						// The new pair is stored by now; corrupt the store so the restore fails.
						writeFileSync(join(quickchrConfigDir(), "com.quickchr.instance.json"), "not json");
						throw Object.assign(new Error("fixture refusal"), { code: "EPERM" });
					},
					platform: "win32", sleep: () => {},
				});
			} catch (e) { return e as Error; }
			throw new Error("saveMachine did not throw");
		})();
		expect(err.message).toMatch(/^Could not replace /);
		expect(err.message).toContain(`Restoring the earlier stored login for machine "${original.name}" also failed (Cannot update credential store`);
	});
	test("orphan removal clears credentials stranded before a state commit", () => {
		const original = state();
		saveMachine(original);
		rmSync(join(original.machineDir, "machine.json"));
		expect(QuickCHR.removeOrphan(original.name)).toBe(true);
		expect(getInstanceCredentials(original.name)).toBeNull();
	});

	test("orphan cleanup removes all directory aliases and keeps unrelated credentials", () => {
		const original = "LAB-B";
		const alias = "lab-b";
		const path = getMachineDir(original);
		mkdirSync(path, { recursive: true });
		// Native case aliases on macOS/Windows; a directory alias on case-sensitive hosts.
		if (!existsSync(getMachineDir(alias))) symlinkSync(path, getMachineDir(alias), process.platform === "win32" ? "junction" : "dir");
		saveInstanceCredentials(original, "ops", "original");
		saveInstanceCredentials(alias, "ops", "alias");
		saveInstanceCredentials("unrelated", "ops", "keep");
		expect(QuickCHR.removeOrphan(alias)).toBe(true);
		expect(getInstanceCredentials(original)).toBeNull();
		expect(getInstanceCredentials(alias)).toBeNull();
		expect(getInstanceCredentials("unrelated")).toEqual({ user: "ops", password: "keep" });
	});

	test("missing pending credentials fail before a launch, and an explicit replacement can recover", async () => {
		const original = state();
		saveMachine(original);
		deleteInstanceCredentials(original.name);
		await expect(QuickCHR.start({ name: original.name })).rejects.toMatchObject({ code: "STATE_ERROR", message: expect.stringContaining("Missing stored password") });
		const stored = loadMachine(original.name);
		if (!stored) throw new Error("Missing test machine");
		expect(stored.lastStartedAt).toBeUndefined();
		expect(pendingProvisioningFor(stored, { user: { name: "ops", password: "replacement" } }).user?.password).toBe("replacement");
	});

	test("boot forensics try factory admin before a pending user that is not on the guest yet", () => {
		const original = state();
		saveMachine(original);
		const pending = loadMachine(original.name);
		if (!pending) throw new Error("Missing test machine");
		// POSIX needs a serial socket file to exist; on Windows the channel is a named
		// pipe, which channelFileExists() always treats as present.
		if (process.platform !== "win32") writeFileSync(channelPath(pending.machineDir, "serial"), "");
		expect(bootFailureGuestExec(pending)?.users).toEqual(["admin", "ops"]);
		// Once provisioning has landed, the stored login is the evidence and leads.
		const provisioned = { ...pending, provisioning: { at: new Date().toISOString(), steps: ["user" as const] } };
		expect(bootFailureGuestExec(provisioned)?.users).toEqual(["ops", "admin"]);
	});

	test("a failed remove keeps the pending password with the machine it leaves", async () => {
		const original = state();
		saveMachine(original);
		// A file where the trash directory goes makes the move aside fail.
		writeFileSync(join(TMP, ".removing"), "not a directory");
		const instance = QuickCHR.get(original.name);
		if (!instance) throw new Error("Missing test machine");
		await expect(instance.remove()).rejects.toThrow();
		expect(loadMachine(original.name)?.user?.passwordStored).toBe(true);
		expect(getInstanceCredentials(original.name)).toEqual({ user: "ops", password: " a:b secret " });
	});

	test("clean refuses a credential store it cannot update before touching the disk", async () => {
		const original = state();
		saveMachine({ ...original, lastStartedAt: new Date().toISOString(), disableAdmin: true });
		mkdirSync(getCacheDir(), { recursive: true });
		writeFileSync(join(getCacheDir(), "chr-7.25.2.img"), "factory image");
		writeFileSync(join(original.machineDir, "disk.img"), "provisioned disk");
		writeFileSync(join(quickchrConfigDir(), "com.quickchr.instance.json"), "not json");
		const instance = QuickCHR.get(original.name);
		if (!instance) throw new Error("Missing test machine");
		await expect(instance.clean()).rejects.toMatchObject({ code: "STATE_ERROR" });
		expect(readFileSync(join(original.machineDir, "disk.img"), "utf8")).toBe("provisioned disk");
		const after = loadMachine(original.name);
		expect(after?.user?.name).toBe("ops");
		expect(after?.disableAdmin).toBe(true);
	});

	test("clean keeps the login when the disk reset fails", async () => {
		const original = state();
		saveMachine({ ...original, lastStartedAt: new Date().toISOString(), disableAdmin: true });
		// The cached image exists but cannot be copied: a directory in its place.
		mkdirSync(join(getCacheDir(), "chr-7.25.2.img"), { recursive: true });
		writeFileSync(join(original.machineDir, "disk.img"), "provisioned disk");
		const instance = QuickCHR.get(original.name);
		if (!instance) throw new Error("Missing test machine");
		await expect(instance.clean()).rejects.toThrow();
		expect(getInstanceCredentials(original.name)).toEqual({ user: "ops", password: " a:b secret " });
	});

	test("clean keeps the login when a qcow2 boot disk survives a failed reset", async () => {
		const original = state();
		saveMachine({ ...original, bootDiskFormat: "qcow2", lastStartedAt: new Date().toISOString() });
		mkdirSync(getCacheDir(), { recursive: true });
		writeFileSync(join(getCacheDir(), "chr-7.25.2.img"), "factory image");
		// cleanDiskFiles() ignores a failed unlink: a non-empty directory in the boot
		// disk's place survives it, and the rebuild then fails.
		mkdirSync(join(original.machineDir, "boot.qcow2", "keep"), { recursive: true });
		const instance = QuickCHR.get(original.name);
		if (!instance) throw new Error("Missing test machine");
		await expect(instance.clean()).rejects.toThrow();
		expect(existsSync(join(original.machineDir, "boot.qcow2", "keep"))).toBe(true);
		expect(getInstanceCredentials(original.name)).toEqual({ user: "ops", password: " a:b secret " });
	});

	test("display credentials use the marker, not the placeholder text", async () => {
		const user = { name: "ops", password: STORED_IN_SECRETS_PASSWORD };
		expect(await resolveDisplayCredentials({ name: "never-stored", user })).toEqual({ user: "ops", password: STORED_IN_SECRETS_PASSWORD });
		expect(await resolveDisplayCredentials({ name: "never-stored", user: { ...user, passwordStored: true } })).toEqual({ user: "ops", password: "" });
	});
});


async function untilExists(path: string): Promise<void> {
	const deadline = Date.now() + 5_000;
	while (!existsSync(path)) {
		if (Date.now() >= deadline) throw new Error("Test barrier timed out");
		await Bun.sleep(5);
	}
}
function worker(...args: string[]) {
	return Bun.spawn([process.execPath, join(import.meta.dir, "helpers/credential-store-worker.ts"), ...args], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
}
async function exited(child: ReturnType<typeof worker>): Promise<number> {
	const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
	expect(code, stderr).toBe(0);
	return code;
}
describe("shared instance credential store serialization", () => {
	test("a failed release is retried before the next store acquisition", async () => {
		const child = Bun.spawn([process.execPath, join(import.meta.dir, "helpers/credential-release-worker.ts")], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
		await exited(child);
	});

	// ulimit -f makes the store write come up short (EFBIG with SIGXFSZ ignored).
	test.skipIf(process.platform === "win32")("a short write fails the save and keeps the published store", async () => {
		saveInstanceCredentials("prior", "ops", "prior-password");
		const script = `trap '' XFSZ; ulimit -f 4; exec "$0" "$1" big short`;
		const child = Bun.spawn(["sh", "-c", script, process.execPath, join(import.meta.dir, "helpers/credential-store-worker.ts")], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
		const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
		expect(code).not.toBe(0);
		expect(stderr).toContain("EFBIG");
		expect(getInstanceCredentials("prior")).toEqual({ user: "ops", password: "prior-password" });
		expect(getInstanceCredentials("short-big")).toBeNull();
	});

	test("a writer waits for another process holding the store lock", async () => {
		const ready = join(TMP, "holder-ready");
		const release = join(TMP, "release");
		const writerReady = join(TMP, "writer-ready");
		saveInstanceCredentials("prior", "ops", "prior-password");
		const holder = worker("hold", "holder", ready, release);
		let writer: ReturnType<typeof worker> | undefined;
		try {
			await untilExists(ready);
			writer = worker("set", "later", writerReady);
			await untilExists(writerReady);
			expect(await Promise.race([writer.exited.then(() => true), Bun.sleep(100).then(() => false)])).toBe(false);
			writeFileSync(release, "release");
			await Promise.all([exited(holder), exited(writer)]);
			expect(getInstanceCredentials("prior")).toEqual({ user: "ops", password: "prior-password" });
			process.env.QUICKCHR_DATA_DIR = join(TMP, "later");
			expect(getInstanceCredentials("later-0")).toEqual({ user: "ops", password: "password-0" });
		} finally {
			holder.kill(); writer?.kill();
			await Promise.all([holder.exited, writer?.exited]);
		}
	});
	test("concurrent processes retain every entry while adding and deleting other keys", async () => {
		const release = join(TMP, "writers-release");
		const children = Array.from({ length: 8 }, (_, i) => worker("mixed", `writer-${i}`, join(TMP, `ready-${i}`), release, "8"));
		try {
			await Promise.all(children.map((_, i) => untilExists(join(TMP, `ready-${i}`))));
			writeFileSync(release, "release");
			let writing = true;
			const writers = Promise.all(children.map(exited)).finally(() => { writing = false; });
			const reader = (async () => {
				const path = join(TMP, "home", ".config", "quickchr", "com.quickchr.instance.json");
				while (writing) {
					if (existsSync(path)) {
						const map = JSON.parse(readFileSync(path, "utf8"));
						expect(Object.values(map).every((value) => typeof value === "string")).toBe(true);
					}
					await Bun.sleep(1);
				}
			})();
			await Promise.all([writers, reader]);
			for (let i = 0; i < 8; i++) for (let n = 0; n < 8; n++) {
				process.env.QUICKCHR_DATA_DIR = join(TMP, `writer-${i}`);
				expect(getInstanceCredentials(`writer-${i}-${n}`)).toEqual({ user: "ops", password: `password-${n}` });
				expect(getInstanceCredentials(`writer-${i}-deleted-${n}`)).toBeNull();
			}
		} finally {
			for (const child of children) child.kill();
			await Promise.all(children.map((child) => child.exited));
		}
	}, 15_000);
});
