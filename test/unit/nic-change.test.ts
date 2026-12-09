import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _resetSocketCache } from "../../src/lib/socket-registry.ts";
import { planNetworkChange, resolveNicReference } from "../../src/lib/nic-change.ts";
import { parseNetworkInput, resolveStartNetworks } from "../../src/lib/network.ts";
import { QuickCHRError, type MachineState, type NetworkConfig, type NetworkInput } from "../../src/lib/types.ts";

/** `set --add-network` / `--remove-network` (#408): the plan. No I/O, except an empty
 *  temp registry where socket names are matched by case. */

function machine(networks: NetworkConfig[], overrides: Partial<MachineState> = {}): MachineState {
	return {
		name: "lab",
		version: "7.25.2",
		arch: "x86",
		cpu: 1,
		mem: 512,
		networks,
		ports: {},
		packages: [],
		portBase: 8810,
		excludePorts: [],
		extraPorts: [],
		createdAt: "2026-12-01T00:00:00.000Z",
		status: "stopped",
		machineDir: "/nonexistent/lab",
		pciLayout: 1,
		...overrides,
	};
}

/** Run `fn` against an empty data directory: matching socket names by case reads the
 *  named-socket registry, and the developer's own must not decide the result. */
function withEmptyRegistry(fn: () => void): void {
	const original = process.env.QUICKCHR_DATA_DIR;
	const dir = mkdtempSync(join(tmpdir(), "quickchr-tmp-nic-change-"));
	process.env.QUICKCHR_DATA_DIR = dir;
	_resetSocketCache();
	try {
		fn();
	} finally {
		if (original === undefined) delete process.env.QUICKCHR_DATA_DIR;
		else process.env.QUICKCHR_DATA_DIR = original;
		_resetSocketCache();
		rmSync(dir, { recursive: true, force: true });
	}
}

/** CLI-style specs, as `--add-network` parses them. */
function specs(inputs: Array<string | NetworkInput>): NetworkInput[] {
	return inputs.map((i) => (typeof i === "string" ? parseNetworkInput(i) : i));
}

/** NICs as `add` would have created them (plans included), with MACs. */
function created(inputs: Array<string | NetworkInput>): NetworkConfig[] {
	return resolveStartNetworks(specs(inputs)).map((n, i) => ({ ...n, mac: `02:00:00:00:00:${i.toString(16).padStart(2, "0")}` }));
}

const BOOTED = { lastStartedAt: "2026-12-02T00:00:00.000Z" };

function refusal(fn: () => unknown): QuickCHRError {
	try {
		fn();
	} catch (e) {
		if (e instanceof QuickCHRError) return e;
		throw e;
	}
	throw new Error("expected a QuickCHRError");
}

describe("preconditions", () => {
	test("a running machine is refused", () => {
		const e = refusal(() => planNetworkChange(machine(created(["user"]), { status: "running" }), { add: specs(["socket::a"]) }));
		expect(e.code).toBe("MACHINE_RUNNING");
		expect(e.installHint).toContain("quickchr stop lab");
	});

	test("a machine from before fixed PCI slots is refused with recreate", () => {
		const e = refusal(() => planNetworkChange(machine(created(["user"]), { pciLayout: undefined }), { add: specs(["socket::a"]) }));
		expect(e.message).toContain("rename its disks");
		expect(e.installHint).toContain("Recreate this machine");
	});

	test("an empty change is refused", () => {
		expect(refusal(() => planNetworkChange(machine(created(["user"])), {})).code).toBe("INVALID_ARGUMENT");
	});

	test("an oversized batch is refused before it is numbered", () => {
		const e = refusal(() => planNetworkChange(machine(created(["user"])), { add: specs(Array.from({ length: 10_000 }, () => "socket::a")) }));
		expect(e.code).toBe("INVALID_ARGUMENT");
		expect(e.message).toContain("got 10001");
	});

	test("the 17th NIC is refused by the PCI layout", () => {
		const stored = created(["user", ...Array.from({ length: 15 }, (_, i) => `socket:listen:${4000 + i}`)]);
		const e = refusal(() => planNetworkChange(machine(stored), { add: specs(["socket::one-more"]) }));
		expect(e.message).toContain("at most 16 NICs");
	});
});

describe("adding", () => {
	test("a NIC goes last, and existing NICs are kept exactly", () => {
		const stored = created(["user", { type: "socket", name: "a", speed: 1000 }]);
		const plan = planNetworkChange(machine(stored), { add: specs(["socket::b"]) });
		expect(plan.networks.slice(0, 2)).toEqual(stored);
		expect(plan.networks[2]).toEqual({ specifier: { type: "socket", name: "b" }, id: "net2" });
		expect(plan.added).toEqual([2]);
	});

	test("NIC options other than DHCP ride along", () => {
		const plan = planNetworkChange(machine(created(["user"])), { add: specs(["socket::b,speed=10000,duplex=full"]) });
		expect(plan.networks[1]).toMatchObject({ speed: 10000, duplex: "full" });
	});

	test("a new id skips one a kept NIC already has", () => {
		const stored = created(["user", "socket::a"]).map((n, i) => ({ ...n, id: i === 1 ? "net2" : n.id }));
		const plan = planNetworkChange(machine(stored), { add: specs(["socket::c"]) });
		expect(plan.networks.map((n) => n.id)).toEqual(["net0", "net2", "net3"]);
	});

	test("a second user NIC is refused", () => {
		const e = refusal(() => planNetworkChange(machine(created(["user"])), { add: specs(["user"]) }));
		expect(e.message).toContain("already has a user-mode NIC");
	});

	test("a user NIC is accepted only as ether1", () => {
		const e = refusal(() => planNetworkChange(machine(created(["socket::a"])), { add: specs(["user"]) }));
		expect(e.message).toContain("would be ether2, not ether1");
		expect(planNetworkChange(machine([]), { add: specs(["user"]) }).networks[0]?.specifier).toBe("user");
	});

	test("a PCI layout this quickchr doesn't know is refused", () => {
		const e = refusal(() => planNetworkChange(machine(created(["user"]), { pciLayout: 2 }), { add: specs(["socket::a"]) }));
		expect(e.code).toBe("STATE_ERROR");
	});
});

describe("removing", () => {
	test("by etherN, by number, and by specifier", () => {
		const stored = created(["user", "socket::a", "socket::b"]);
		expect(resolveNicReference("ether3", stored, "lab")).toBe(2);
		expect(resolveNicReference("3", stored, "lab")).toBe(2);
		withEmptyRegistry(() => expect(resolveNicReference("socket::A", stored, "lab")).toBe(1));
	});

	test("an unknown port or transport is refused", () => {
		const stored = created(["user", "socket::a"]);
		expect(refusal(() => resolveNicReference("ether5", stored, "lab")).message).toContain("no ether5");
		expect(refusal(() => resolveNicReference("socket::zz", stored, "lab")).message).toContain("no socket::zz NIC");
	});

	test("a specifier matching two NICs asks for the port", () => {
		const stored = created(["user", "socket:mcast:239.0.0.1:4000", "socket:mcast:239.0.0.1:4000"]);
		const e = refusal(() => resolveNicReference("socket:mcast:239.0.0.1:4000", stored, "lab"));
		expect(e.message).toContain("ether2, ether3");
		expect(e.installHint).toContain("--remove-network ether2");
	});

	test("a specifier with options is refused", () => {
		expect(refusal(() => resolveNicReference("socket::a,speed=10", created(["user", "socket::a"]), "lab")).message).toContain("without options");
	});

	test("removing the NIC just added puts the list back exactly", () => {
		const stored = created(["user", "socket::a"]);
		const plan = planNetworkChange(machine(stored, BOOTED), { remove: ["ether2"] });
		expect(plan.networks).toEqual(created(["user"]));
		expect(plan.removed).toEqual([{ port: "ether2", network: stored[1] as NetworkConfig }]);
	});

	test("the user NIC is never removed", () => {
		const e = refusal(() => planNetworkChange(machine(created(["user", "socket::a"])), { remove: ["user"] }));
		expect(e.message).toContain("user-mode NIC");
	});

	test("the same NIC named twice is refused", () => {
		const e = refusal(() => planNetworkChange(machine(created(["user", "socket::a"])), { remove: ["ether2", "socket::a"] }));
		expect(e.message).toContain("named twice");
	});

	test("only trailing NICs can go, booted or not, so no kept NIC changes slot", () => {
		const stored = created(["user", "socket::a", "socket::b"]);
		for (const state of [BOOTED, {}]) {
			const e = refusal(() => planNetworkChange(machine(stored, state), { remove: ["ether2"] }));
			expect(e.message).toContain("Only the last NICs");
			expect(e.installHint).toContain("--remove-network ether3");
		}
		expect(refusal(() => planNetworkChange(machine(stored, BOOTED), { remove: ["ether2"] })).message).toContain("RouterOS keeps their names by MAC");
		// Both trailing NICs at once is fine.
		expect(planNetworkChange(machine(stored, BOOTED), { remove: ["ether2", "ether3"] }).networks).toEqual([stored[0] as NetworkConfig]);
	});
});

describe("first-boot plans while the window is open (maintainer decision 2026-12-08)", () => {
	test("a shared NIC gets the automatic client, and the user NIC moves to 100", () => {
		const plan = planNetworkChange(machine(created(["user"])), { add: specs(["shared"]) });
		expect(plan.networks[0]?.dhcpClient).toEqual({ distance: 100, defaultRoute: true });
		expect(plan.networks[1]?.dhcpClient).toEqual({ distance: 1, defaultRoute: true });
		expect(plan.firstBoot).toBe(true);
	});

	test("the new NIC's distance is the one add gives it at that position", () => {
		const stored = created(["user", "shared", "socket::a"]);
		const plan = planNetworkChange(machine(stored), { add: specs(["shared"]) });
		expect(plan.networks.map((n) => n.dhcpClient)).toEqual(created(["user", "shared", "socket::a", "shared"]).map((n) => n.dhcpClient));
		expect(plan.networks[3]?.dhcpClient).toEqual({ distance: 2, defaultRoute: true });
	});

	test("existing NICs keep their stored plans, explicit ones included", () => {
		const stored = created(["user", "shared,route-distance=7", "shared,default-route=no"]);
		const plan = planNetworkChange(machine(stored), { add: specs(["shared"]) });
		expect(plan.networks.slice(1, 3)).toEqual(stored.slice(1, 3));
		expect(plan.networks[3]?.dhcpClient).toEqual({ distance: 3, defaultRoute: true });
	});

	test("an explicit user distance is kept", () => {
		const stored = created(["user,route-distance=50"]);
		const plan = planNetworkChange(machine(stored), { add: specs(["shared"]) });
		expect(plan.networks[0]?.dhcpClient).toEqual({ distance: 50, defaultRoute: true });
	});

	test("a pre-#258 NIC without a plan stays without one", () => {
		const stored: NetworkConfig[] = [{ specifier: "user", id: "net0" }, { specifier: "shared", id: "net1" }];
		const plan = planNetworkChange(machine(stored), { add: specs(["shared"]) });
		expect(plan.networks[1]?.dhcpClient).toBeUndefined();
		expect(plan.networks[2]?.dhcpClient).toEqual({ distance: 1, defaultRoute: true });
	});

	test("options are taken as on add", () => {
		const plan = planNetworkChange(machine(created(["user"])), { add: specs(["socket::a,dhcp=on,route-distance=5", "socket::b,address=10.58.0.1/24"]) });
		expect(plan.networks[1]?.dhcpClient).toEqual({ distance: 5, defaultRoute: true });
		expect(plan.networks[2]?.staticAddress).toBe("10.58.0.1/24");
		expect(plan.networks[0]?.dhcpClient).toEqual({ distance: 100, defaultRoute: true });
	});

	test("an address overlapping an existing NIC's is refused", () => {
		const stored = created(["user", "socket::a,address=10.58.0.1/24"]);
		const e = refusal(() => planNetworkChange(machine(stored), { add: specs(["socket::b,address=10.58.0.2/16"]) }));
		expect(e.message).toContain("overlaps ether2");
	});

	test("removing the last DHCP NIC puts the user NIC back to what add gives it", () => {
		const stored = created(["user", "shared"]);
		const plan = planNetworkChange(machine(stored), { remove: ["ether2"] });
		expect(plan.networks).toEqual(created(["user"]));
		expect(plan.networks[0]?.dhcpClient).toBeUndefined();
	});

	test("removing one DHCP NIC leaves the others' plans alone", () => {
		const stored = created(["user", "shared", "shared"]);
		const plan = planNetworkChange(machine(stored), { remove: ["ether3"] });
		expect(plan.networks).toEqual(stored.slice(0, 2));
	});

	test("an explicit user,route-distance=100 survives removing a NIC that had no client", () => {
		const stored = created(["user,route-distance=100", "socket::a"]);
		const plan = planNetworkChange(machine(stored), { remove: ["ether2"] });
		expect(plan.networks[0]?.dhcpClient).toEqual({ distance: 100, defaultRoute: true });
	});

	test("an explicit user distance is kept while DHCP NICs come and go", () => {
		const stored = created(["user,route-distance=50", "shared"]);
		const plan = planNetworkChange(machine(stored), { remove: ["ether2"] });
		expect(plan.networks[0]?.dhcpClient).toEqual({ distance: 50, defaultRoute: true });
	});

	test("a NIC created with dhcp=off keeps counting as no client", () => {
		const plan = planNetworkChange(machine(created(["user", "shared,dhcp=off"])), { add: specs(["shared"]) });
		expect(plan.networks[2]?.dhcpClient).toEqual({ distance: 1, defaultRoute: true });
	});

	test("a NIC option asking for a client is refused with no user NIC", () => {
		const e = refusal(() => planNetworkChange(machine(created(["socket::x"])), { add: specs(["socket::a,dhcp=on"]) }));
		expect(e.message).toContain("no user-mode NIC");
	});

	test("below the provisioning floor an automatic client is dropped with a warning", () => {
		const plan = planNetworkChange(machine(created(["user"]), { version: "7.19.4" }), { add: specs(["shared"]) });
		expect(plan.networks[1]?.dhcpClient).toBeUndefined();
		expect(plan.networks[0]?.dhcpClient).toBeUndefined();
		expect(plan.warnings[0]).toContain("adds no DHCP client to ether2");
	});

	test("below the provisioning floor an explicit option is refused", () => {
		const e = refusal(() => planNetworkChange(machine(created(["user"]), { version: "7.19.4" }), { add: specs(["socket::a,address=10.58.0.1/24"]) }));
		expect(e.code).toBe("PROVISIONING_VERSION_UNSUPPORTED");
	});
});

describe("a booted machine (window closed)", () => {
	test("nothing is planned, and the RouterOS commands are listed", () => {
		const plan = planNetworkChange(machine(created(["user"]), BOOTED), { add: specs(["shared"]) });
		expect(plan.firstBoot).toBe(false);
		expect(plan.networks[0]?.dhcpClient).toBeUndefined();
		expect(plan.networks[1]?.dhcpClient).toBeUndefined();
		expect(plan.guestCommands).toEqual([
			"/ip/dhcp-client/set [find interface=ether1 default-route-distance=1] default-route-distance=100",
			"/ip/dhcp-client/add interface=ether2 default-route-distance=1",
		]);
	});

	test("a NIC created with dhcp=off is not counted for the distance", () => {
		const plan = planNetworkChange(machine(created(["user", "shared,dhcp=off"]), BOOTED), { add: specs(["shared"]) });
		expect(plan.guestCommands.at(-1)).toBe("/ip/dhcp-client/add interface=ether3 default-route-distance=1");
	});

	test("an explicit user distance is not moved, and a tie is warned about", () => {
		const plan = planNetworkChange(machine(created(["user,route-distance=1"]), BOOTED), { add: specs(["shared"]) });
		expect(plan.guestCommands).toEqual(["/ip/dhcp-client/add interface=ether2 default-route-distance=1"]);
		expect(plan.warnings[0]).toContain("ties with ether1's");
	});

	test("the refusal hint numbers the whole batch, as the retry would", () => {
		const e = refusal(() => planNetworkChange(machine(created(["user"]), BOOTED), { add: specs(["shared", "socket::lan,dhcp=on"]) }));
		expect(e.installHint).toContain("/ip/dhcp-client/add interface=ether2 default-route-distance=1 ; /ip/dhcp-client/add interface=ether3 default-route-distance=2");
	});

	test("the refusal hint warns about a tie with ether1 after its move", () => {
		const e = refusal(() => planNetworkChange(machine(created(["user"]), BOOTED), { add: specs(["shared,route-distance=100"]) }));
		expect(e.installHint).toContain("default-route-distance=100 ; /ip/dhcp-client/add interface=ether2 default-route-distance=100");
		expect(e.installHint).toContain("ties with ether1's");
	});

	test("a new user NIC's options become a set on RouterOS's own client, never an add", () => {
		const e = refusal(() => planNetworkChange(machine([], BOOTED), { add: specs(["user,route-distance=50", "shared"]) }));
		expect(e.installHint).toContain("/ip/dhcp-client/set [find interface=ether1] default-route-distance=50");
		expect(e.installHint).not.toContain("add interface=ether1");
		expect(e.installHint).not.toContain("default-route-distance=1]");
	});

	test("a new user NIC's bare default-route=yes takes the distance add would plan", () => {
		const e = refusal(() => planNetworkChange(machine([], BOOTED), { add: specs(["user,default-route=yes", "shared"]) }));
		expect(e.installHint).toContain("/ip/dhcp-client/set [find interface=ether1] add-default-route=yes default-route-distance=100");
		expect(e.installHint).toContain("/ip/dhcp-client/add interface=ether2 default-route-distance=1");
		expect(e.installHint).not.toContain("ties with ether1's");
	});

	test("a NIC with no recorded client is named, since one may have been added by hand", () => {
		// ether2 as a NIC added after the first boot is stored: no plan.
		const plan = planNetworkChange(machine(created(["user", "shared,dhcp=off"]), BOOTED), { add: specs(["shared"]) });
		expect(plan.warnings.join(" ")).toContain("no DHCP client recorded for ether2");
		// Nothing to number past when the new NIC gets no client.
		const quiet = planNetworkChange(machine(created(["user", "shared,dhcp=off"]), BOOTED), { add: specs(["socket::a"]) });
		expect(quiet.warnings).toEqual([]);
	});

	test("a new user NIC's default-route=yes is set explicitly, with its distance", () => {
		const e = refusal(() => planNetworkChange(machine([], BOOTED), { add: specs(["user,default-route=yes,route-distance=7"]) }));
		expect(e.installHint).toContain("/ip/dhcp-client/set [find interface=ether1] add-default-route=yes default-route-distance=7");
	});

	test("the refusal hint moves ether1 too, from the same builder", () => {
		const e = refusal(() => planNetworkChange(machine(created(["user"]), BOOTED), { add: specs(["socket::lan,dhcp=on"]) }));
		expect(e.installHint).toContain("/ip/dhcp-client/set [find interface=ether1 default-route-distance=1] default-route-distance=100 ; /ip/dhcp-client/add interface=ether2 default-route-distance=1");
	});

	test("ether1 already at 100 needs no set", () => {
		const plan = planNetworkChange(machine(created(["user", "shared"]), BOOTED), { add: specs(["shared"]) });
		expect(plan.guestCommands).toEqual(["/ip/dhcp-client/add interface=ether3 default-route-distance=2"]);
	});

	test("a socket NIC gets no commands", () => {
		expect(planNetworkChange(machine(created(["user"]), BOOTED), { add: specs(["socket::a"]) }).guestCommands).toEqual([]);
	});

	test("DHCP and address options are refused, naming the commands", () => {
		for (const spec of ["shared,route-distance=3", "socket::a,dhcp=on", "shared,dhcp=off", "socket::a,address=10.58.0.1/24"]) {
			const e = refusal(() => planNetworkChange(machine(created(["user"]), BOOTED), { add: specs([spec]) }));
			expect(e.message).toContain("has booted");
			expect(e.installHint).toContain("quickchr clean");
		}
		const e = refusal(() => planNetworkChange(machine(created(["user"]), BOOTED), { add: specs(["socket::a,address=10.58.0.1/24"]) }));
		expect(e.installHint).toContain("/ip/address/add address=10.58.0.1/24 interface=ether2");
		const d = refusal(() => planNetworkChange(machine(created(["user"]), BOOTED), { add: specs(["shared,route-distance=3"]) }));
		expect(d.installHint).toContain("/ip/dhcp-client/add interface=ether2 default-route-distance=3");
	});
});
