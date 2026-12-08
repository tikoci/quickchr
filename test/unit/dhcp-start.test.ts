import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { firstBootProvisioning, hasProvisioningRequest, pendingProvisioningFor } from "../../src/lib/provisioning-window.ts";
import { QuickCHR } from "../../src/lib/quickchr.ts";
import type { MachineState, StartOptions } from "../../src/lib/types.ts";
import { resolveStartNetworks } from "../../src/lib/network.ts";
import { assertNamedSocketsHaveRoom, assertNewMachinePreview } from "../../src/lib/quickchr.ts";
import { createLogger } from "../../src/lib/log.ts";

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
	test("RouterOS 6: shared,user with --no-wait boots as before (no plan to refuse)", async () => {
		const warn = spyOn(console, "warn").mockImplementation(() => {});
		try {
			const instance = await dryRun({ version: "6.49.23", networks: ["shared", "user"], wait: false, secureLogin: false });
			expect(instance.state.networks.every((n) => n.dhcpClient === undefined)).toBe(true);
		} finally {
			warn.mockRestore();
		}
	});

	test("7.x: shared,user is refused once the plan applies", async () => {
		const err = await refusal({ networks: ["shared", "user"], wait: false });
		expect(err.code).toBe("INVALID_NETWORK");
		expect(err.message).toContain("DHCP clients to configure");
	});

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

/** An add()-created machine on disk: window open, nothing started. */
function savedMachine(name: string, networks: MachineState["networks"]): MachineState {
	const machineDir = join(TEST_DIR, "machines", name);
	const state = {
		name, version: "7.24.5", arch: "x86", cpu: 1, mem: 512, networks,
		ports: { http: { name: "http", host: 19300, guest: 80, proto: "tcp" } },
		packages: [], portBase: 19300, excludePorts: [], extraPorts: [],
		createdAt: "2026-01-01T00:00:00.000Z", status: "stopped", machineDir,
	} as unknown as MachineState;
	mkdirSync(machineDir, { recursive: true });
	writeFileSync(join(machineDir, "machine.json"), `${JSON.stringify(state, null, "\t")}\n`);
	return state;
}

describe("dry run of an add()-created machine with a plan", () => {
	test("refuses --no-wait, as the real first boot would", async () => {
		savedMachine("planned", resolveStartNetworks(["user", "shared"]));
		const err = await QuickCHR.start({ name: "planned", dryRun: true, wait: false }).catch((e) => e);
		expect(err.code).toBe("INVALID_ARGUMENT");
		expect(err.message).toContain("remove the machine and add it again");
		expect(err.message).toContain(",dhcp=off");
	});

	test("refuses --frozen", async () => {
		savedMachine("planned", resolveStartNetworks(["user", "shared"]));
		const err = await QuickCHR.start({ name: "planned", dryRun: true, frozen: true }).catch((e) => e);
		expect(err.code).toBe("INVALID_ARGUMENT");
	});
});

describe("a refused first boot saves nothing", () => {
	test("--no-wait --receive on a machine with a plan leaves machine.json as it was", async () => {
		const state = savedMachine("planned", resolveStartNetworks(["user", "shared"]));
		const before = readFileSync(join(state.machineDir, "machine.json"), "utf8");
		const err = await QuickCHR.start({ name: "planned", wait: false, receivePorts: [{ name: "tzsp", port: 37008, proto: "udp" }] }).catch((e) => e);
		expect(err.code).toBe("INVALID_ARGUMENT");
		expect(readFileSync(join(state.machineDir, "machine.json"), "utf8")).toBe(before);
	});
});

describe("--fg with provisioning still checks NIC order", () => {
	// Provisioning boots in the background and waits for REST even under --fg.
	test("a new machine", async () => {
		const err = await refusal({ networks: [{ type: "tap", ifname: "tap0" }, "user"], background: false, secureLogin: true });
		expect(err.code).toBe("INVALID_NETWORK");
		expect(err.message).toContain("ether2, not ether1");
	});

	test("an add()-created machine with recorded provisioning", async () => {
		const state = savedMachine("fg-provision", [{ specifier: { type: "tap", ifname: "tap0" }, id: "net0" }, { specifier: "user", id: "net1" }]);
		writeFileSync(join(state.machineDir, "machine.json"), JSON.stringify({ ...state, packages: ["container"] }));
		const err = await QuickCHR.start({ name: "fg-provision", dryRun: true, background: false }).catch((e) => e);
		expect(err.code).toBe("INVALID_NETWORK");
	});

	test("--fg without provisioning is still allowed", async () => {
		const instance = await dryRun({ networks: [{ type: "tap", ifname: "tap0" }, "user"], background: false, secureLogin: false });
		expect(instance.state.networks).toHaveLength(2);
	});
});

describe("saved machines are not re-planned", () => {
	test("a pre-#258 shared,user layout passes the named-socket room check", () => {
		// The planner would refuse this layout for a new machine; a saved one boots its record.
		expect(() => assertNamedSocketsHaveRoom({ name: "old", networks: ["shared", "user"] }, createLogger(() => {}))).not.toThrow();
	});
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

describe("offline dry-run preview of a new machine (channel, no version lookup)", () => {
	const code = async (opts: StartOptions) => {
		try { await assertNewMachinePreview(opts); } catch (e) { return (e as { code?: string }).code; }
		return undefined;
	};

	test("refuses what the start would, with no network I/O", async () => {
		expect(await code({ channel: "stable", networks: ["user", "shared"], wait: false })).toBe("INVALID_ARGUMENT");
		expect(await code({ channel: "stable", networks: ["user", "shared"], frozen: true })).toBe("INVALID_ARGUMENT");
		expect(await code({ channel: "stable", networks: ["shared", "user"] })).toBe("INVALID_NETWORK");
		expect(await code({ channel: "stable", networks: [{ type: "tap", ifname: "tap0" }, "user"] })).toBe("INVALID_NETWORK");
	});

	test("accepts valid layouts", async () => {
		expect(await code({ channel: "stable", networks: ["user", "shared"] })).toBeUndefined();
		expect(await code({ channel: "stable", networks: [{ type: "tap", ifname: "tap0" }, "user"], wait: false })).toBeUndefined();
		expect(await code({ channel: "stable", networks: ["user", { type: "shared", dhcp: false }], wait: false })).toBeUndefined();
	});

	test("an unnamed preview sees a machine named dry-run-preview", async () => {
		const state = savedMachine("dry-run-preview", resolveStartNetworks(["user"]));
		writeFileSync(join(state.machineDir, "machine.json"), JSON.stringify({ ...state, receivePorts: [{ name: "tzsp", port: 37008, proto: "udp" }] }));
		expect(await code({ channel: "stable", receivePorts: [{ name: "tzsp", port: 37008, proto: "udp" }] })).toBeDefined();
	});

	test("refuses --no-wait with --fg", async () => {
		expect(await code({ channel: "stable", wait: false, background: false })).toBe("INVALID_ARGUMENT");
	});

	test("checks receive slots too", async () => {
		expect(await code({ channel: "stable", receivePorts: [{ name: "tzsp", port: 37008, proto: "udp" }] })).toBeUndefined();
		// No user NIC: nothing can forward a receive slot.
		expect(await code({ channel: "stable", networks: ["shared"], receivePorts: [{ name: "tzsp", port: 37008, proto: "udp" }] })).toBeDefined();
	});
});
