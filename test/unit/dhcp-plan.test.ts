import { describe, expect, test } from "bun:test";
import { formatNetworks } from "../../src/cli/format.ts";
import { assertUserNicFirstForPlan, describeDhcpPlan, planDhcpClients, USER_NIC_ROUTE_DISTANCE } from "../../src/lib/dhcp-plan.ts";
import { assertNicPropertiesUnchanged, parseNetworkInput, resolveStartNetworks } from "../../src/lib/network.ts";
import { MAX_NIC_COUNT } from "../../src/lib/pci-layout.ts";
import type { NetworkConfig, NetworkInput } from "../../src/lib/types.ts";

/** First-boot DHCP clients and route distances (#258): the plan fixed at creation. */

function plan(...inputs: string[]) {
	return resolveStartNetworks(inputs.map(parseNetworkInput)).map((n) => n.dhcpClient);
}

function code(fn: () => unknown): string | undefined {
	try {
		fn();
	} catch (e) {
		return (e as { code?: string }).code;
	}
	return undefined;
}

describe("automatic plan", () => {
	test("user only: untouched", () => {
		expect(plan("user")).toEqual([undefined]);
		expect(resolveStartNetworks(undefined)[0]?.dhcpClient).toBeUndefined();
	});

	test("user + shared: LAN at 1, user moved to 100", () => {
		expect(plan("user", "shared")).toEqual([
			{ distance: USER_NIC_ROUTE_DISTANCE, defaultRoute: true },
			{ distance: 1, defaultRoute: true },
		]);
	});

	test("bridged and vmnet-* get clients, progressively in NIC order", () => {
		expect(plan("user", "bridged:en0", "vmnet-shared", "vmnet-bridged:en1")).toEqual([
			{ distance: 100, defaultRoute: true },
			{ distance: 1, defaultRoute: true },
			{ distance: 2, defaultRoute: true },
			{ distance: 3, defaultRoute: true },
		]);
	});

	test("socket and tap NICs get none, and don't take a position", () => {
		expect(plan("user", "socket::lab", "tap:tap0", "shared")).toEqual([
			{ distance: 100, defaultRoute: true },
			undefined,
			undefined,
			{ distance: 1, defaultRoute: true },
		]);
		expect(plan("user", "socket::lab", "socket:connect:5201")).toEqual([undefined, undefined, undefined]);
	});

	test("100 is above every position a real NIC can take", () => {
		expect(USER_NIC_ROUTE_DISTANCE).toBeGreaterThan(MAX_NIC_COUNT);
	});

	test("no user NIC: no plan, so nothing to configure over REST", () => {
		expect(plan("shared", "bridged:en0")).toEqual([undefined, undefined]);
	});
});

describe("NIC options", () => {
	test("parse into the input object", () => {
		expect(parseNetworkInput("bridged:en0,dhcp=on,route-distance=2,default-route=yes")).toEqual({
			type: "bridged", iface: "en0", dhcp: true, routeDistance: 2, defaultRoute: true,
		} as NetworkInput);
		expect(parseNetworkInput("tap:tap0,default-route=no")).toEqual({ type: "tap", ifname: "tap0", defaultRoute: false } as NetworkInput);
		expect(parseNetworkInput("shared,dhcp=off")).toEqual({ type: "shared", dhcp: false } as NetworkInput);
	});

	test("dhcp=off opts a real NIC out; the next one takes position 1", () => {
		expect(plan("user", "shared,dhcp=off", "bridged:en0")).toEqual([
			{ distance: 100, defaultRoute: true },
			undefined,
			{ distance: 1, defaultRoute: true },
		]);
		expect(plan("user", "shared,dhcp=off")).toEqual([undefined, undefined]);
	});

	test("dhcp=on opts a socket or tap NIC in", () => {
		expect(plan("user", "socket::lab,dhcp=on", "tap:tap0,dhcp=on")).toEqual([
			{ distance: 100, defaultRoute: true },
			{ distance: 1, defaultRoute: true },
			{ distance: 2, defaultRoute: true },
		]);
	});

	test("a route option implies dhcp=on", () => {
		expect(plan("user", "socket::lab,route-distance=5")).toEqual([
			{ distance: 100, defaultRoute: true },
			{ distance: 5, defaultRoute: true },
		]);
		expect(plan("user", "tap:tap0,default-route=no")).toEqual([
			{ distance: 100, defaultRoute: true },
			{ distance: 1, defaultRoute: false },
		]);
	});

	test("route-distance replaces the computed distance without renumbering others", () => {
		expect(plan("user", "shared,route-distance=7", "bridged:en0")).toEqual([
			{ distance: 100, defaultRoute: true },
			{ distance: 7, defaultRoute: true },
			{ distance: 2, defaultRoute: true },
		]);
	});

	test("default-route=no keeps its position", () => {
		expect(plan("user", "shared,default-route=no", "bridged:en0")).toEqual([
			{ distance: 100, defaultRoute: true },
			{ distance: 1, defaultRoute: false },
			{ distance: 2, defaultRoute: true },
		]);
	});

	test("the user NIC takes route-distance and default-route", () => {
		// Keep user mode as the default route over a LAN.
		expect(plan("user,route-distance=1", "shared,route-distance=2")).toEqual([
			{ distance: 1, defaultRoute: true },
			{ distance: 2, defaultRoute: true },
		]);
		// Alone, an explicit option still applies.
		expect(plan("user,route-distance=5")).toEqual([{ distance: 5, defaultRoute: true }]);
		expect(plan("user,default-route=no")).toEqual([{ distance: 1, defaultRoute: false }]);
		// Restating RouterOS's defaults asks for nothing.
		expect(plan("user,dhcp=on")).toEqual([undefined]);
		expect(plan("user,default-route=yes")).toEqual([undefined]);
	});

	test("the plan is stored, the options are not", () => {
		const [, lan] = resolveStartNetworks([parseNetworkInput("user"), parseNetworkInput("shared,route-distance=3,default-route=yes")]);
		expect(lan).toEqual({ specifier: "shared", id: "net1", dhcpClient: { distance: 3, defaultRoute: true } });
	});

	test("library object form takes the same options", () => {
		const networks = resolveStartNetworks(["user", { type: "socket", name: "lab", dhcp: true, routeDistance: 4 }]);
		expect(networks[1]?.dhcpClient).toEqual({ distance: 4, defaultRoute: true });
		expect(networks[1]?.specifier).toEqual({ type: "socket", name: "lab" });
	});

	for (const bad of [
		"shared,dhcp=yes",
		"shared,route-distance=0",
		"shared,route-distance=256",
		"shared,route-distance=1.5",
		"shared,route-distance=0x10",
		"shared,default-route=off",
		"shared,dhcp=off,route-distance=2",
		"shared,dhcp=off,default-route=no",
		"shared,default-route=no,route-distance=7",
		"user,dhcp=off",
	]) {
		test(`refuses ${bad}`, () => {
			expect(code(() => parseNetworkInput(bad))).toBe("INVALID_NETWORK");
		});
	}

	test("object form validates the same way", () => {
		expect(code(() => resolveStartNetworks([{ type: "user", dhcp: false }]))).toBe("INVALID_NETWORK");
		expect(code(() => resolveStartNetworks(["user", { type: "shared", routeDistance: 300 }]))).toBe("INVALID_NETWORK");
		expect(code(() => resolveStartNetworks(["user", { type: "shared", dhcp: "on" as unknown as boolean }]))).toBe("INVALID_NETWORK");
	});
});

describe("refusals", () => {
	test("a client option without a user NIC is refused, not dropped", () => {
		expect(code(() => plan("shared,route-distance=2"))).toBe("INVALID_NETWORK");
		expect(code(() => plan("socket::lab,dhcp=on"))).toBe("INVALID_NETWORK");
		// dhcp=off asks for nothing.
		expect(plan("shared,dhcp=off")).toEqual([undefined]);
	});

	test("a user NIC that isn't ether1 is refused when an option asks for a client", () => {
		expect(code(() => plan("socket::lab", "user,route-distance=3"))).toBe("INVALID_NETWORK");
		expect(code(() => plan("socket::lab", "user", "shared,route-distance=2"))).toBe("INVALID_NETWORK");
		// dhcp=on on a user NIC that isn't ether1 would be dropped: it has no client there.
		expect(code(() => plan("tap:tap0", "user,dhcp=on"))).toBe("INVALID_NETWORK");
		expect(plan("socket::lab", "user")).toEqual([undefined, undefined]);
		expect(plan("shared,dhcp=off", "user")).toEqual([undefined, undefined]);
	});

	test("an automatic plan with user elsewhere is left to the version check", () => {
		// Refused by assertUserNicFirstForPlan() once the version takes provisioning;
		// RouterOS 6 has no plan, and the layout boots with --no-wait as before.
		const networks = resolveStartNetworks(["shared", "user"].map(parseNetworkInput));
		expect(networks[0]?.dhcpClient).toBeDefined();
		expect(code(() => assertUserNicFirstForPlan(networks))).toBe("INVALID_NETWORK");
		expect(code(() => assertUserNicFirstForPlan(resolveStartNetworks([parseNetworkInput("socket::lab"), "user", "shared"])))).toBe("INVALID_NETWORK");
	});
});

describe("existing machines: options are fixed at creation", () => {
	const unchanged = (requested: string[], networks: NetworkConfig[]) =>
		assertNicPropertiesUnchanged(requested.map(parseNetworkInput), networks, "m");
	const stored: NetworkConfig[] = resolveStartNetworks(["user", "shared", { type: "socket", name: "lab" }]);

	test("restating the stored plan is accepted", () => {
		expect(() => unchanged(["user", "shared,dhcp=on,route-distance=1"], stored)).not.toThrow();
		expect(() => unchanged(["user,route-distance=100", "shared", "socket::lab,dhcp=off"], stored)).not.toThrow();
	});

	test("a different plan is refused", () => {
		expect(code(() => unchanged(["user", "shared,route-distance=2"], stored))).toBe("INVALID_NETWORK");
		expect(code(() => unchanged(["user", "shared,dhcp=off"], stored))).toBe("INVALID_NETWORK");
		expect(code(() => unchanged(["user", "shared", "socket::lab,dhcp=on"], stored))).toBe("INVALID_NETWORK");
	});

	test("user,dhcp=on on a saved user NIC that isn't ether1 is a change, not a no-op", () => {
		const saved: NetworkConfig[] = [{ specifier: "shared", id: "net0" }, { specifier: "user", id: "net1" }];
		expect(() => unchanged(["shared,dhcp=off", "user"], saved)).not.toThrow();
		expect(code(() => unchanged(["shared,dhcp=off", "user,dhcp=on"], saved))).toBe("INVALID_NETWORK");
	});

	test("a pre-#258 machine has no plan, and RouterOS's own client on the user NIC", () => {
		const legacy: NetworkConfig[] = [{ specifier: "user", id: "net0" }, { specifier: "shared", id: "net1" }];
		expect(() => unchanged(["user,route-distance=1,default-route=yes", "shared,dhcp=off"], legacy)).not.toThrow();
		expect(code(() => unchanged(["user", "shared,dhcp=on"], legacy))).toBe("INVALID_NETWORK");
	});
});

describe("display", () => {
	test("formatNetworks reads the plan back as the options that make it", () => {
		const networks = resolveStartNetworks(["user", "shared", { type: "tap", ifname: "tap0", defaultRoute: false }]);
		expect(formatNetworks(networks)).toBe("user,route-distance=100, shared,route-distance=1, tap:tap0,default-route=no");
		expect(describeDhcpPlan(networks)).toBe("ether1 route-distance=100, ether2 route-distance=1, ether3 default-route=no");
	});

	test("planDhcpClients is position-aligned", () => {
		expect(planDhcpClients([{ specifier: "user" }, { specifier: { type: "socket", name: "x" } }])).toEqual([undefined, undefined]);
	});
});
