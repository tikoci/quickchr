import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { formatNetworks } from "../../src/cli/format.ts";
import { assertNicPropertiesUnchanged, parseNetworkInput, resolveStartNetworks } from "../../src/lib/network.ts";
import { firstBootProvisioning, hasProvisioningRequest, pendingProvisioningFor } from "../../src/lib/provisioning-window.ts";
import { assertNewMachinePreview, QuickCHR } from "../../src/lib/quickchr.ts";
import { normalizeStaticAddress, subnetOf, subnetsOverlap } from "../../src/lib/static-address.ts";
import type { MachineState, NetworkInput, StartOptions } from "../../src/lib/types.ts";

/** First-boot static addresses (#448): parsing, the plan fixed at creation, and how
 *  start()/add() treat it. Dry runs and refusals only; the REST step is in
 *  static-address-rest.test.ts. */

const TAP = { type: "tap", ifname: "tap0" } as const;

function code(fn: () => unknown): string | undefined {
	try {
		fn();
	} catch (e) {
		return (e as { code?: string }).code;
	}
	return undefined;
}

function message(fn: () => unknown): string {
	try {
		fn();
	} catch (e) {
		return (e as Error).message;
	}
	throw new Error("expected a refusal");
}

function configs(...inputs: string[]) {
	return resolveStartNetworks(inputs.map(parseNetworkInput));
}

describe("address values", () => {
	test("accepts IPv4 CIDR host addresses", () => {
		for (const ok of ["10.58.0.1/24", "192.168.88.254/24", "172.16.0.1/12", "10.0.0.0/31", "10.0.0.1/31", "10.9.9.9/32", "1.0.0.1/1"]) {
			expect(normalizeStaticAddress(ok, "t")).toBe(ok);
		}
	});

	test("refuses anything else", () => {
		for (const bad of [
			"10.58.0.1", // no prefix
			"10.58.0.1/0",
			"10.58.0.1/33",
			"10.58.0.256/24",
			"010.58.0.1/24", // leading zero
			" 10.58.0.1/24",
			"10.58.0.1/24 ",
			"10.58.0/24",
			"fd00::1/64", // IPv6 is out of scope
			"10.58.0.0/24", // network address
			"10.58.0.255/24", // broadcast
			"10.255.255.255/8",
			"0.1.2.3/8",
			"127.0.0.2/8",
			"224.0.0.1/4",
			"240.0.0.1/8",
		]) {
			expect(code(() => normalizeStaticAddress(bad, "t"))).toBe("INVALID_NETWORK");
		}
		expect(code(() => normalizeStaticAddress(24, "t"))).toBe("INVALID_NETWORK");
	});

	test("subnets and overlap", () => {
		expect(subnetOf("10.58.0.7/24")).toBe("10.58.0.0/24");
		expect(subnetsOverlap("10.58.0.1/24", "10.58.0.2/24")).toBe(true);
		expect(subnetsOverlap("10.58.0.1/16", "10.58.9.2/24")).toBe(true);
		expect(subnetsOverlap("10.58.0.1/24", "10.59.0.1/24")).toBe(false);
		expect(subnetsOverlap("10.0.2.20/24", "10.0.2.0/24")).toBe(true);
	});
});

describe("the address= NIC option", () => {
	test("CLI form parses onto the NIC input", () => {
		expect(parseNetworkInput("socket::lab,address=10.58.0.1/24")).toEqual({ type: "socket", name: "lab", address: "10.58.0.1/24" } as NetworkInput);
	});

	test("is persisted on the NIC as staticAddress, not as the option", () => {
		const out = configs("user", "socket::lab,address=10.58.0.1/24");
		expect(out[1]?.staticAddress).toBe("10.58.0.1/24");
		expect((out[1] as unknown as Record<string, unknown>).address).toBeUndefined();
		expect(out[0]?.staticAddress).toBeUndefined();
	});

	test("library object form", () => {
		const out = resolveStartNetworks(["user", { ...TAP, address: "10.60.0.1/30" }]);
		expect(out[1]?.staticAddress).toBe("10.60.0.1/30");
	});

	test("a bad value is refused by both forms", () => {
		expect(code(() => parseNetworkInput("socket::lab,address=10.58.0.0/24"))).toBe("INVALID_NETWORK");
		expect(code(() => resolveStartNetworks(["user", { ...TAP, address: "nope" }]))).toBe("INVALID_NETWORK");
	});

	test("given twice is refused", () => {
		expect(message(() => parseNetworkInput("socket::lab,address=10.58.0.1/24,address=10.58.0.2/24"))).toContain("given twice");
	});

	test("is refused on the user NIC (decision 2)", () => {
		expect(message(() => parseNetworkInput("user,address=10.58.0.1/24"))).toContain("user NIC cannot take address=");
		expect(code(() => resolveStartNetworks([{ type: "user", address: "10.58.0.1/24" }]))).toBe("INVALID_NETWORK");
	});

	test("with dhcp=on, route-distance or default-route is refused (decision 1)", () => {
		for (const extra of ["dhcp=on", "route-distance=2", "default-route=no", "default-route=yes"]) {
			expect(message(() => parseNetworkInput(`shared,address=10.58.0.1/24,${extra}`))).toContain("address= contradicts");
		}
		expect(code(() => resolveStartNetworks(["user", { type: "shared", address: "10.58.0.1/24", dhcp: true }]))).toBe("INVALID_NETWORK");
	});

	test("turns the automatic DHCP client off (decision 1)", () => {
		const out = configs("user", "shared,address=10.58.0.1/24");
		expect(out[1]?.dhcpClient).toBeUndefined();
		expect(out[1]?.staticAddress).toBe("10.58.0.1/24");
		// No other NIC has a client, so the user NIC is not moved to 100 either.
		expect(out[0]?.dhcpClient).toBeUndefined();
	});

	test("dhcp=off next to it is redundant but accepted", () => {
		expect(configs("user", "shared,dhcp=off,address=10.58.0.1/24")[1]?.staticAddress).toBe("10.58.0.1/24");
	});

	test("other NICs keep their DHCP numbering", () => {
		const out = configs("user", "shared,address=10.58.0.1/24", "bridged:en0");
		expect(out.map((n) => n.dhcpClient)).toEqual([
			{ distance: 100, defaultRoute: true },
			undefined,
			{ distance: 1, defaultRoute: true },
		]);
	});
});

describe("the machine as a whole", () => {
	test("needs a user NIC", () => {
		expect(message(() => resolveStartNetworks([{ ...TAP, address: "10.58.0.1/24" }]))).toContain("no user-mode NIC");
	});

	test("needs the user NIC on ether1", () => {
		expect(message(() => resolveStartNetworks([{ ...TAP, address: "10.58.0.1/24" }, "user"]))).toContain("ether2, not ether1");
	});

	test("the hint for keeping that order names dhcp=off and --no-wait", () => {
		let hint = "";
		try {
			configs("shared,address=10.58.0.1/24", "user");
		} catch (e) {
			hint = (e as { installHint?: string }).installHint ?? "";
		}
		expect(hint).toContain("put dhcp=off in their place");
		expect(hint).toContain("--no-wait");
		// Following it works: no plan, so --no-wait boots that order as before.
		expect(configs("shared,dhcp=off", "user").every((n) => !n.dhcpClient && !n.staticAddress)).toBe(true);
	});

	test("refuses overlapping subnets on two NICs (decision 5)", () => {
		const m = message(() => configs("user", "socket::lab-a,address=10.58.0.1/24", "socket::lab-b,address=10.58.0.2/24"));
		expect(m).toContain("ether3: address=10.58.0.2/24 overlaps ether2");
		expect(code(() => configs("user", "socket::lab-a,address=10.58.0.1/16", "socket::lab-b,address=10.58.9.1/24"))).toBe("INVALID_NETWORK");
		expect(configs("user", "socket::lab-a,address=10.58.0.1/24", "socket::lab-b,address=10.59.0.1/24").map((n) => n.staticAddress))
			.toEqual([undefined, "10.58.0.1/24", "10.59.0.1/24"]);
	});

	test("refuses user mode's subnet: a host in it, or a route as specific or more", () => {
		expect(message(() => configs("user", "socket::lab,address=10.0.2.20/24"))).toContain("10.0.2.0/24");
		expect(code(() => configs("user", "socket::lab,address=10.0.2.130/25"))).toBe("INVALID_NETWORK");
		expect(code(() => configs("user", "socket::lab,address=10.0.2.20/8"))).toBe("INVALID_NETWORK");
	});

	test("accepts a broader prefix around it, which loses to ether1's /24", () => {
		expect(configs("user", "socket::lab,address=10.58.0.1/8")[1]?.staticAddress).toBe("10.58.0.1/8");
		expect(configs("user", "socket::lab,address=10.0.0.1/16")[1]?.staticAddress).toBe("10.0.0.1/16");
	});
});

describe("restating options on an existing machine", () => {
	const stored = configs("user", "socket::lab,address=10.58.0.1/24");

	test("the same address is no change", () => {
		expect(() => assertNicPropertiesUnchanged(["user", parseNetworkInput("socket::lab,address=10.58.0.1/24")], stored, "lab")).not.toThrow();
		// Its implied dhcp=off is no change either.
		expect(() => assertNicPropertiesUnchanged(["user", parseNetworkInput("socket::lab,dhcp=off")], stored, "lab")).not.toThrow();
	});

	test("a different or new address is refused, not dropped", () => {
		const m = message(() => assertNicPropertiesUnchanged(["user", parseNetworkInput("socket::lab,address=10.58.0.9/24")], stored, "lab"));
		expect(m).toContain("address=10.58.0.1/24");
		expect(code(() => assertNicPropertiesUnchanged(["user", parseNetworkInput("socket::lab,address=10.58.0.1/24")], configs("user", "socket::lab"), "lab")))
			.toBe("INVALID_NETWORK");
	});
});

describe("display", () => {
	test("formatNetworks shows ,address=", () => {
		expect(formatNetworks(configs("user", "socket::lab,address=10.58.0.1/24"))).toBe("user, socket::lab,address=10.58.0.1/24");
	});
});

describe("first boot of an add()-created machine", () => {
	const state = (networks: MachineState["networks"]) => ({ name: "lab", packages: [], networks }) as unknown as MachineState;

	test("a stored address is pending provisioning", () => {
		const pending = pendingProvisioningFor(state(configs("user", "socket::lab,address=10.58.0.1/24")), {});
		expect(pending.staticAddresses).toBe(true);
		expect(hasProvisioningRequest(pending)).toBe(true);
	});

	test("no address, no provisioning", () => {
		expect(firstBootProvisioning(state(configs("user", "socket::lab")), {})).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// start()/add() refusals, as dry runs.

const TEST_DIR = join(import.meta.dir, ".tmp-static-address");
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

const ADDRESSED: StartOptions["networks"] = ["user", { ...TAP, address: "10.58.0.1/24" }];

async function dryRun(opts: StartOptions) {
	return QuickCHR.start({ name: "addr", version: "7.24.5", arch: "x86", dryRun: true, ...opts });
}

async function refusal(opts: StartOptions): Promise<{ code?: string; message: string }> {
	try {
		await dryRun(opts);
	} catch (e) {
		return e as { code?: string; message: string };
	}
	throw new Error("expected a refusal");
}

describe("start", () => {
	test("persists the address on the NIC", async () => {
		const instance = await dryRun({ networks: ADDRESSED });
		expect(instance.state.networks.map((n) => n.staticAddress)).toEqual([undefined, "10.58.0.1/24"]);
	});

	test("--no-wait is refused, naming how to drop address=", async () => {
		const err = await refusal({ networks: ADDRESSED, wait: false });
		expect(err.code).toBe("INVALID_ARGUMENT");
		expect(err.message).toContain("add static addresses");
		expect(err.message).toContain("drop the address= options");
		expect(err.message).not.toContain("--add-network shared,dhcp=off");
	});

	test("the hint says a shared NIC needs dhcp=off in place of address=", async () => {
		const err = await refusal({ networks: ["user", { type: "shared", address: "10.58.0.1/24" }], wait: false });
		expect(err.message).toContain("replace address= with dhcp=off");
	});

	test("--frozen is refused", async () => {
		const err = await refusal({ networks: ADDRESSED, frozen: true });
		expect(err.code).toBe("INVALID_ARGUMENT");
		expect(err.message).toContain("drop the address= options");
	});

	test("with a DHCP plan too, the hint names both", async () => {
		const err = await refusal({ networks: ["user", "shared", { ...TAP, address: "10.58.0.1/24" }], wait: false });
		expect(err.message).toContain("the DHCP clients and static addresses");
	});

	for (const [version, label] of [["6.49.23", "RouterOS 6"], ["7.10.0", "7.x below the floor"]] as const) {
		test(`${label}: refused, never dropped`, async () => {
			const warn = spyOn(console, "warn").mockImplementation(() => {});
			try {
				const err = await refusal({ version, networks: ADDRESSED, secureLogin: false });
				expect(err.code).toBe("PROVISIONING_VERSION_UNSUPPORTED");
				expect(err.message).toContain("add static addresses");
				expect((err as { installHint?: string }).installHint).toContain("drop the address= options");
			} finally {
				warn.mockRestore();
			}
		});
	}

	test("with an explicit DHCP option too, the version refusal names both", async () => {
		const err = await refusal({
			version: "7.10.0",
			networks: ["user", { type: "shared", dhcp: true }, { ...TAP, address: "10.58.0.1/24" }],
			secureLogin: false,
		});
		expect(err.code).toBe("PROVISIONING_VERSION_UNSUPPORTED");
		expect(err.message).toContain("configure DHCP clients and add static addresses");
		expect((err as { installHint?: string }).installHint).toContain("drop the address= options");
	});

	test("add() refuses a version without provisioning too", async () => {
		const err = await QuickCHR.add({ name: "addr", version: "7.10.0", arch: "x86", networks: ADDRESSED, secureLogin: false }).catch((e) => e);
		expect(err.code).toBe("PROVISIONING_VERSION_UNSUPPORTED");
	});
});

/** An add()-created machine on disk: window open, nothing started. */
function savedMachine(name: string, networks: MachineState["networks"]): MachineState {
	const machineDir = join(TEST_DIR, "machines", name);
	const state = {
		name, version: "7.24.5", arch: "x86", cpu: 1, mem: 512, networks,
		ports: { http: { name: "http", host: 19400, guest: 80, proto: "tcp" } },
		packages: [], portBase: 19400, excludePorts: [], extraPorts: [],
		createdAt: "2026-01-01T00:00:00.000Z", status: "stopped", machineDir,
	} as unknown as MachineState;
	mkdirSync(machineDir, { recursive: true });
	writeFileSync(join(machineDir, "machine.json"), `${JSON.stringify(state, null, "\t")}\n`);
	return state;
}

describe("an add()-created machine with an address", () => {
	test("dry run refuses --no-wait, naming remove and add", async () => {
		savedMachine("planned", resolveStartNetworks(ADDRESSED));
		const err = await QuickCHR.start({ name: "planned", dryRun: true, wait: false }).catch((e) => e);
		expect(err.code).toBe("INVALID_ARGUMENT");
		expect(err.message).toContain("remove the machine and add it again");
		expect(err.message).toContain("drop the address= options");
	});

	test("a refused first boot leaves machine.json as it was", async () => {
		const state = savedMachine("planned", resolveStartNetworks(ADDRESSED));
		const before = readFileSync(join(state.machineDir, "machine.json"), "utf8");
		const err = await QuickCHR.start({ name: "planned", wait: false, receivePorts: [{ name: "tzsp", port: 37008, proto: "udp" }] }).catch((e) => e);
		expect(err.code).toBe("INVALID_ARGUMENT");
		expect(readFileSync(join(state.machineDir, "machine.json"), "utf8")).toBe(before);
	});

	test("restating a different address is refused", async () => {
		savedMachine("planned", resolveStartNetworks(ADDRESSED));
		const err = await QuickCHR.start({ name: "planned", dryRun: true, networks: ["user", { ...TAP, address: "10.58.0.2/24" }] }).catch((e) => e);
		expect(err.code).toBe("INVALID_NETWORK");
	});
});

describe("offline dry-run preview of a new machine (channel)", () => {
	const previewCode = async (opts: StartOptions) => {
		try { await assertNewMachinePreview(opts); } catch (e) { return (e as { code?: string }).code; }
		return undefined;
	};

	test("refuses what the start would", async () => {
		expect(await previewCode({ channel: "stable", networks: ADDRESSED, wait: false })).toBe("INVALID_ARGUMENT");
		expect(await previewCode({ channel: "stable", networks: ADDRESSED, frozen: true })).toBe("INVALID_ARGUMENT");
	});

	test("accepts a valid layout", async () => {
		expect(await previewCode({ channel: "stable", networks: ADDRESSED })).toBeUndefined();
	});
});
