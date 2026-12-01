import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { deleteInstanceCredentials, getInstanceCredentials, STORED_IN_SECRETS_PASSWORD } from "../../src/lib/credentials.ts";
import { pendingProvisioningFor } from "../../src/lib/provisioning-window.ts";
import { getMachineDir, loadMachine, saveMachine } from "../../src/lib/state.ts";
import { QuickCHR } from "../../src/lib/quickchr.ts";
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
	test("orphan removal clears credentials stranded before a state commit", () => {
		const original = state();
		saveMachine(original);
		rmSync(join(original.machineDir, "machine.json"));
		expect(QuickCHR.removeOrphan(original.name)).toBe(true);
		expect(getInstanceCredentials(original.name)).toBeNull();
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
});
