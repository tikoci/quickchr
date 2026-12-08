import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { firstBootProvisioning, hasProvisioningRequest, pendingProvisioningFor } from "../../src/lib/provisioning-window.ts";
import { QuickCHR } from "../../src/lib/quickchr.ts";
import type { MachineState, StartOptions } from "../../src/lib/types.ts";
import { resolveStartNetworks } from "../../src/lib/network.ts";

/** How start()/add() treat the first-boot DHCP plan (#258). Dry runs and refusals only. */

const TEST_DIR = join(import.meta.dir, ".tmp-dhcp-start");
let dataDirBefore: string | undefined;

beforeEach(() => {
	dataDirBefore = process.env.QUICKCHR_DATA_DIR;
	rmSync(TEST_DIR, { recursive: true, force: true });
	mkdirSync(TEST_DIR, { recursive: true });
	process.env.QUICKCHR_DATA_DIR = TEST_DIR;
});

afterEach(() => {
	rmSync(TEST_DIR, { recursive: true, force: true });
	if (dataDirBefore === undefined) delete process.env.QUICKCHR_DATA_DIR;
	else process.env.QUICKCHR_DATA_DIR = dataDirBefore;
});

async function dryRun(opts: StartOptions) {
	return QuickCHR.start({ name: "dhcp", version: "7.24.5", arch: "x86", dryRun: true, ...opts });
}

async function refusal(opts: StartOptions): Promise<{ code?: string; message: string }> {
	try {
		await dryRun(opts);
	} catch (e) {
		return e as { code?: string; message: string };
	}
	throw new Error("expected a refusal");
}

describe("start: the plan is persisted on the NICs", () => {
	test("user + shared", async () => {
		const instance = await dryRun({ networks: ["user", "shared"] });
		expect(instance.state.networks.map((n) => n.dhcpClient)).toEqual([
			{ distance: 100, defaultRoute: true },
			{ distance: 1, defaultRoute: true },
		]);
	});

	test("user only is untouched", async () => {
		const instance = await dryRun({});
		expect(instance.state.networks[0]?.dhcpClient).toBeUndefined();
	});
});

describe("start: --no-wait and --frozen", () => {
	test("--no-wait with a plan is refused, naming dhcp=off", async () => {
		const err = await refusal({ networks: ["user", "shared"], wait: false });
		expect(err.code).toBe("INVALID_ARGUMENT");
		expect(err.message).toContain("configure DHCP clients");
		expect(err.message).toContain(",dhcp=off");
	});

	test("--no-wait with dhcp=off is fine", async () => {
		const instance = await dryRun({ networks: ["user", { type: "shared", dhcp: false }], wait: false });
		expect(instance.state.networks.every((n) => n.dhcpClient === undefined)).toBe(true);
	});

	test("--no-wait without a user NIC has no plan", async () => {
		const instance = await dryRun({ networks: ["shared"], wait: false });
		expect(instance.state.networks[0]?.dhcpClient).toBeUndefined();
	});

	test("--frozen with a plan is refused", async () => {
		const err = await refusal({ networks: ["user", "shared"], frozen: true });
		expect(err.code).toBe("INVALID_ARGUMENT");
		expect(err.message).toContain(",dhcp=off");
	});
});

describe("start: a user NIC that isn't ether1", () => {
	test("is refused when the start waits", async () => {
		const err = await refusal({ networks: [{ type: "shared", dhcp: false }, "user"] });
		expect(err.code).toBe("INVALID_NETWORK");
		expect(err.message).toContain("ether2, not ether1");
	});

	test("is refused when a plan exists, even with --no-wait", async () => {
		const err = await refusal({ networks: [{ type: "tap", ifname: "tap0" }, "user", "shared"], wait: false });
		expect(err.code).toBe("INVALID_NETWORK");
	});

	test("still works with --no-wait and no plan", async () => {
		const instance = await dryRun({ networks: [{ type: "tap", ifname: "tap0" }, "user"], wait: false });
		expect(instance.state.networks).toHaveLength(2);
	});
});

describe("start: versions that take no provisioning", () => {
	for (const [version, label] of [["6.49.23", "RouterOS 6"], ["7.10.0", "7.x below the floor"]] as const) {
		test(`${label}: the automatic plan is dropped with a warning`, async () => {
			const warn = spyOn(console, "warn").mockImplementation(() => {});
			try {
				const instance = await dryRun({ version, networks: ["user", "shared"], secureLogin: false });
				expect(instance.state.networks.every((n) => n.dhcpClient === undefined)).toBe(true);
				expect(warn.mock.calls.flat().join("\n")).toContain("adds no DHCP clients");
			} finally {
				warn.mockRestore();
			}
		});

		test(`${label}: an explicit client option is refused`, async () => {
			const err = await refusal({ version, networks: ["user", { type: "shared", routeDistance: 2 }], secureLogin: false });
			expect(err.code).toBe("PROVISIONING_VERSION_UNSUPPORTED");
			expect(err.message).toContain("configure DHCP clients");
		});
	}
});

describe("first boot of an add()-created machine", () => {
	const state = (networks: MachineState["networks"]) => ({ name: "lab", packages: [], networks }) as unknown as MachineState;

	test("a stored plan is pending provisioning", () => {
		const pending = pendingProvisioningFor(state(resolveStartNetworks(["user", "shared"])), {});
		expect(pending.dhcpClients).toBe(true);
		expect(hasProvisioningRequest(pending)).toBe(true);
		expect(firstBootProvisioning(state(resolveStartNetworks(["user", "shared"])), {})).toBeDefined();
	});

	test("no plan, no provisioning", () => {
		expect(firstBootProvisioning(state([{ specifier: "user", id: "net0" }, { specifier: "shared", id: "net1" }]), {})).toBeUndefined();
	});
});
