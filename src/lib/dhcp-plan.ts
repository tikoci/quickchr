/**
 * First-boot DHCP clients and default-route distances (#258): the plan.
 *
 * RouterOS adds a DHCP client to `ether1` only, so a real network (`shared`,
 * `bridged`) behind ether2+ gets no address, and a client added by hand at
 * RouterOS's default distance ties with the user NIC's default route (ECMP). This
 * module decides, when a machine is created, which NICs get a client and at what
 * `default-route-distance`. `dhcp-client.ts` applies the result at first boot.
 *
 * - **Automatic:** `shared`, `bridged`, `vmnet-shared` and `vmnet-bridged` get a
 *   client; `socket*` and `tap` do not (they may be plain L2 links with no server).
 * - **Progressive distances:** the real NICs with a client get 1, 2, … in NIC/PCI
 *   order (#313). A `default-route=no` NIC still takes its position, so adding one
 *   never renumbers the others.
 * - **User NIC at 100:** the user NIC (always ether1 here) is pulled out of the series
 *   and moved to {@link USER_NIC_ROUTE_DISTANCE}, but only when another NIC gets a
 *   client. 100 is above the 16-NIC ceiling, so it can never tie with a real NIC.
 * - **Options** (`dhcp=`, `route-distance=`, `default-route=`) override per NIC. A
 *   route option implies `dhcp=on`.
 *
 * The plan is written onto `NetworkConfig.dhcpClient` at creation and never
 * recomputed, like the MAC, so a later rule change cannot renumber a machine.
 * Grounding: `test/lab/dhcp-route/README.md`; DESIGN.md "SLiRP hostfwd".
 */

import type { NetworkSpecifier, NicDhcpClient, NicProperties } from "./types.ts";
import { QuickCHRError } from "./types.ts";

/** The user NIC's distance once a real NIC has a client. Above `MAX_NIC_COUNT`
 *  (16), so no position in the progressive series can reach it. */
export const USER_NIC_ROUTE_DISTANCE = 100;
/** RouterOS's own `default-route-distance` bounds. */
export const ROUTE_DISTANCE_MIN = 1;
export const ROUTE_DISTANCE_MAX = 255;
/** RouterOS's default distance: what the user NIC's factory client has. */
const ROUTEROS_DEFAULT_DISTANCE = 1;

/** The DHCP options one NIC can carry (#258). */
export type NicDhcpOptions = Pick<NicProperties, "dhcp" | "routeDistance" | "defaultRoute">;

/** Help text for the CLI's NIC option list. */
export const NIC_DHCP_OPTIONS_HELP = "dhcp=on|off, route-distance=<1-255>, default-route=yes|no";

function describeSpecifier(specifier: NetworkSpecifier): string {
	return typeof specifier === "string" ? specifier : specifier.type;
}

/** True when the options ask for a client: `dhcp: true`, or a route option. */
export function asksForDhcpClient(options: NicDhcpOptions): boolean {
	return options.dhcp === true || options.routeDistance !== undefined || options.defaultRoute !== undefined;
}

/** True when any DHCP option is set, `dhcp: false` included. */
export function hasDhcpOptions(options: NicDhcpOptions): boolean {
	return options.dhcp !== undefined || options.routeDistance !== undefined || options.defaultRoute !== undefined;
}

/** Validate one NIC's DHCP options. `where` names the NIC for the message. */
export function assertNicDhcpOptions(specifier: NetworkSpecifier, options: NicDhcpOptions, where: string): void {
	const { dhcp, routeDistance, defaultRoute } = options;
	if (dhcp !== undefined && typeof dhcp !== "boolean") {
		throw new QuickCHRError("INVALID_NETWORK", `${where}: dhcp must be on or off (true or false), got ${JSON.stringify(dhcp)}`);
	}
	if (defaultRoute !== undefined && typeof defaultRoute !== "boolean") {
		throw new QuickCHRError("INVALID_NETWORK", `${where}: default-route must be yes or no (true or false), got ${JSON.stringify(defaultRoute)}`);
	}
	if (routeDistance !== undefined &&
		(typeof routeDistance !== "number" || !Number.isInteger(routeDistance) || routeDistance < ROUTE_DISTANCE_MIN || routeDistance > ROUTE_DISTANCE_MAX)) {
		throw new QuickCHRError(
			"INVALID_NETWORK",
			`${where}: route-distance must be a whole number from ${ROUTE_DISTANCE_MIN} to ${ROUTE_DISTANCE_MAX}, got ${JSON.stringify(routeDistance)}`,
		);
	}
	if (dhcp === false && (routeDistance !== undefined || defaultRoute !== undefined)) {
		throw new QuickCHRError(
			"INVALID_NETWORK",
			`${where}: dhcp=off contradicts ${routeDistance !== undefined ? "route-distance" : "default-route"}, which configures the DHCP client. Drop one of them.`,
		);
	}
	if (defaultRoute === false && routeDistance !== undefined) {
		throw new QuickCHRError(
			"INVALID_NETWORK",
			`${where}: route-distance has no effect with default-route=no, which installs no default route. Drop one of them.`,
		);
	}
	if (specifier === "user" && dhcp === false) {
		throw new QuickCHRError(
			"INVALID_NETWORK",
			`${where}: the user NIC cannot take dhcp=off. Its address comes from DHCP, and the port forwards to the guest need that address.`,
			"Drop dhcp=off. To keep user mode from being the default route, use user,default-route=no or user,route-distance=<n>.",
		);
	}
}

/** Whether a transport gets a client when no option says otherwise. */
export function automaticDhcp(specifier: NetworkSpecifier): boolean {
	if (typeof specifier === "string") return specifier === "shared" || specifier === "vmnet-shared";
	return specifier.type === "bridged" || specifier.type === "vmnet-bridged";
}

function wantsClient(specifier: NetworkSpecifier, options: NicDhcpOptions & { address?: string | undefined }): boolean {
	if (options.dhcp !== undefined) return options.dhcp;
	// A static address is the NIC's one source of addressing (#448): no automatic client.
	if (options.address !== undefined) return false;
	return asksForDhcpClient(options) || automaticDhcp(specifier);
}

/**
 * The DHCP client each NIC gets at first boot, by position: `undefined` where quickchr
 * leaves the NIC alone.
 *
 * Without a user NIC there is no REST path to the guest, so nothing is planned: an
 * automatic client is skipped, and an option that asks for one is refused rather than
 * dropped. A user NIC that is not ether1 is refused here when a NIC *option* asks for
 * a client, because RouterOS's own client then sits on the wrong NIC and the request
 * could not be honored. An *automatic* plan with the user NIC elsewhere is refused
 * later, once the version is known ({@link assertUserNicFirstForPlan}): a version that
 * takes no provisioning has no plan, and such a layout boots with `--no-wait` as before.
 */
export function planDhcpClients(entries: ReadonlyArray<{ specifier: NetworkSpecifier; address?: string | undefined } & NicDhcpOptions>): (NicDhcpClient | undefined)[] {
	const plan: (NicDhcpClient | undefined)[] = entries.map(() => undefined);
	const userIndex = entries.findIndex((n) => n.specifier === "user");
	if (userIndex < 0) {
		const asked = entries.findIndex((n) => asksForDhcpClient(n));
		const nic = entries[asked];
		if (nic) {
			throw new QuickCHRError(
				"INVALID_NETWORK",
				`ether${asked + 1} (${describeSpecifier(nic.specifier)}) asks for a DHCP client, but the machine has no user-mode NIC. ` +
				"quickchr adds DHCP clients over REST at first boot, through the user NIC's port forwards.",
				"Add a user-mode NIC first (--add-network user --add-network <spec>), or drop the dhcp/route options.",
			);
		}
		return plan;
	}

	let position = 0;
	entries.forEach((nic, i) => {
		if (i === userIndex || !wantsClient(nic.specifier, nic)) return;
		position++;
		plan[i] = { distance: nic.routeDistance ?? position, defaultRoute: nic.defaultRoute ?? true };
	});
	const user = entries[userIndex] as NicDhcpOptions;
	if (position > 0) {
		plan[userIndex] = { distance: user.routeDistance ?? USER_NIC_ROUTE_DISTANCE, defaultRoute: user.defaultRoute ?? true };
	} else if (user.routeDistance !== undefined || user.defaultRoute === false) {
		plan[userIndex] = { distance: user.routeDistance ?? ROUTEROS_DEFAULT_DISTANCE, defaultRoute: user.defaultRoute ?? true };
	}

	// `user,dhcp=on` counts too: it asks for nothing on ether1, where RouterOS's own client
	// is, but a user NIC elsewhere has no client, and the request would be dropped.
	if (userIndex > 0 && entries.some((n) => asksForDhcpClient(n))) {
		throw userNicNotFirst(userIndex, "a NIC option asks for a DHCP client");
	}
	return plan;
}

/** Refuse a DHCP plan that applies while the user NIC is not ether1 (#258): quickchr
 *  could not reach the guest to apply it. Called once the version is known. */
export function assertUserNicFirstForPlan(networks: ReadonlyArray<{ specifier: NetworkSpecifier; dhcpClient?: NicDhcpClient | undefined }>): void {
	const userIndex = networks.findIndex((n) => n.specifier === "user");
	if (userIndex > 0 && hasDhcpPlan(networks)) throw userNicNotFirst(userIndex, "it has DHCP clients to configure");
}

/** The refusal for a user NIC that is not ether1 (#258). `why` finishes "…, and". */
export function userNicNotFirst(
	userIndex: number,
	why: string,
	hint = "List user first (--add-network user --add-network <spec>). Or start with --no-wait and dhcp=off on the other NICs.",
): QuickCHRError {
	return new QuickCHRError(
		"INVALID_NETWORK",
		`The user-mode NIC is ether${userIndex + 1}, not ether1, and ${why}. ` +
		"RouterOS gives a DHCP client to ether1 only, so the user NIC gets no address and the port forwards to the guest never answer.",
		hint,
	);
}

/** True when any NIC carries a first-boot DHCP client. */
export function hasDhcpPlan(networks: ReadonlyArray<{ dhcpClient?: NicDhcpClient | undefined }>): boolean {
	return networks.some((n) => n.dhcpClient !== undefined);
}

/** One NIC's client as the CLI option would spell it, e.g. `route-distance=2`. */
export function describeDhcpClient(client: NicDhcpClient | undefined): string {
	if (!client) return "no DHCP client from quickchr";
	return client.defaultRoute ? `route-distance=${client.distance}` : "default-route=no";
}

/** The plan in one line for progress output: `ether1 route-distance=100, ether2 route-distance=1`. */
export function describeDhcpPlan(networks: ReadonlyArray<{ dhcpClient?: NicDhcpClient | undefined }>): string {
	return networks
		.map((n, i) => (n.dhcpClient ? `ether${i + 1} ${describeDhcpClient(n.dhcpClient)}` : undefined))
		.filter((s): s is string => s !== undefined)
		.join(", ");
}
