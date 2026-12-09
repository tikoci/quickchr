/**
 * Adding and removing NICs on an existing, stopped machine (#408): the plan.
 *
 * `set --add-network` / `--remove-network` change a machine's NIC list without
 * recreating it. What makes that safe is the fixed PCI layout (#257, #313): disks sit
 * in slots no NIC can move, and NIC `n` (0-based) always takes slot `0x0d + n`. A
 * machine created before that layout has QEMU's own placement, where a NIC change
 * renames its disks, so it is refused (decided on #408, 2026-12-05).
 *
 * - **Existing NICs keep everything:** id, MAC, speed/duplex, capture, and the
 *   first-boot DHCP plan and static address they were created with.
 * - **A new NIC goes last** and takes the next slot. Its MAC is derived like `add`'s
 *   (the caller assigns it under the allocation lock).
 * - **Removal never renumbers a booted machine:** RouterOS keeps an interface's name by
 *   MAC, while quickchr names NICs by position (`etherN` in `--link`, `--capture`, the
 *   plans). Removing a NIC that has others after it would leave the two disagreeing,
 *   so on a booted machine only trailing NICs can go. A machine that has never booted
 *   (or was reset by `clean`) has no RouterOS names yet, so any NIC but the user NIC
 *   can go there.
 * - **The user NIC stays:** it is the machine's management path (REST, the boot wait,
 *   provisioning), so it is never removed.
 *
 * The first-boot setup follows the provisioning window (maintainer decision on #408,
 * 2026-12-08):
 *
 * - **Window open** (never booted, or reset by `clean`): the new NIC takes the same
 *   options as on `add` (`dhcp=`, `route-distance=`, `default-route=`, `address=`) and
 *   gets its plan from the same planners (`planDhcpClients`, `planStaticAddresses`).
 *   Existing NICs are passed to the planner with their stored result spelled out as
 *   explicit options, so their plans don't move while the new NIC takes the position
 *   `add` would have given it. The user NIC is the exception: its automatic distance
 *   (100 once another NIC has a client) is recomputed for the new list, so it moves to
 *   100 when the first DHCP NIC is added and back when the last one goes.
 * - **Window closed** (booted): nothing is planned. A DHCP or address option is refused
 *   (it would be accepted and then dropped), naming the RouterOS commands to run
 *   instead, and the result lists those commands for a NIC that would get an automatic
 *   client on `add`.
 */

import { assertProvisioningSupportedVersion, isProvisioningSupportedVersion } from "./versions.ts";
import {
	asksForDhcpClient,
	assertUserNicFirstForPlan,
	automaticDhcp,
	hasDhcpOptions,
	planDhcpClients,
	USER_NIC_ROUTE_DISTANCE,
	type NicDhcpOptions,
} from "./dhcp-plan.ts";
import { normalizeNetworkInput, parseNetworkSpecifier, sameTransport } from "./network.ts";
import { assertFitsPciLayout } from "./pci-layout.ts";
import { isProvisioningWindowOpen } from "./provisioning-window.ts";
import { planStaticAddresses } from "./static-address.ts";
import { QuickCHRError } from "./types.ts";
import type { MachineState, NetworkChange, NetworkConfig, NetworkSpecifier, NicDhcpClient } from "./types.ts";

/** RouterOS's own client distance: what ether1 has until something moves it. */
const ROUTEROS_DEFAULT_DISTANCE = 1;

/** The planned change, before MACs are assigned. */
export interface NetworkChangePlan {
	/** The NIC list after the change. New NICs have no MAC yet. */
	networks: NetworkConfig[];
	/** Positions (0-based) of the new NICs in `networks`. */
	added: number[];
	/** The removed NICs as they were, each with its `etherN` before the change. */
	removed: Array<{ port: string; network: NetworkConfig }>;
	/** True when the provisioning window is open, so the plans apply at the next start. */
	firstBoot: boolean;
	/** Booted machine: RouterOS commands that give the new NICs what `add` would have. */
	guestCommands: string[];
	/** Things the change did not do, worth a line on stderr. */
	warnings: string[];
}

type PlannerEntry = { specifier: NetworkSpecifier; address?: string | undefined } & NicDhcpOptions;

function describeSpecifier(specifier: NetworkSpecifier): string {
	if (typeof specifier === "string") return specifier;
	switch (specifier.type) {
		case "socket": return `socket::${specifier.name}`;
		case "socket-listen": return `socket:listen:${specifier.port}`;
		case "socket-connect": return `socket:connect:${specifier.port}`;
		case "socket-mcast": return `socket:mcast:${specifier.group}:${specifier.port}`;
		case "bridged": return `bridged:${specifier.iface}`;
		case "vmnet-bridged": return `vmnet-bridged:${specifier.iface}`;
		case "tap": return `tap:${specifier.ifname}`;
		default: return JSON.stringify(specifier);
	}
}

/** One NIC for a message: `ether2 (socket::lab)`. */
export function describeNic(network: Pick<NetworkConfig, "specifier">, index: number): string {
	return `ether${index + 1} (${describeSpecifier(network.specifier)})`;
}

/** Which NIC a `--remove-network` value names: `etherN`, a bare `N` (the same
 *  number), or a transport specifier that matches exactly one NIC. */
export function resolveNicReference(ref: string | NetworkSpecifier, networks: readonly NetworkConfig[], machine: string): number {
	if (typeof ref === "string") {
		const trimmed = ref.trim();
		const numbered = /^(?:ether)?([0-9]+)$/i.exec(trimmed);
		if (numbered) {
			const n = Number(numbered[1]);
			if (n < 1 || n > networks.length) {
				throw new QuickCHRError(
					"INVALID_NETWORK",
					`Machine "${machine}" has no ether${n}: it has ${networks.length === 0 ? "no NICs" : `ether1–ether${networks.length}`}.`,
				);
			}
			return n - 1;
		}
		if (trimmed.includes(",")) {
			throw new QuickCHRError(
				"INVALID_NETWORK",
				`--remove-network takes etherN or a network specifier without options, got "${trimmed}".`,
				`Name the NIC by its port (ether2) or its transport (${trimmed.slice(0, trimmed.indexOf(","))}).`,
			);
		}
	}
	const specifier = typeof ref === "string" ? parseNetworkSpecifier(ref) : normalizeNetworkInput(ref).specifier;
	const matches = networks.flatMap((n, i) => (sameTransport(specifier, n.specifier) ? [i] : []));
	if (matches.length === 0) {
		throw new QuickCHRError(
			"INVALID_NETWORK",
			`Machine "${machine}" has no ${describeSpecifier(specifier)} NIC. Its NICs: ${networks.map(describeNic).join(", ") || "none"}.`,
		);
	}
	if (matches.length > 1) {
		throw new QuickCHRError(
			"INVALID_NETWORK",
			`Machine "${machine}" has ${matches.length} ${describeSpecifier(specifier)} NICs (${matches.map((i) => `ether${i + 1}`).join(", ")}).`,
			"Name the one to remove by its port, e.g. --remove-network ether2.",
		);
	}
	return matches[0] as number;
}

/** The planner input that reproduces a stored NIC's plan. `automaticUnplanned`: a NIC
 *  with no stored plan gets what `add` would give it (booted machine, where the commands
 *  describe the `add` layout), rather than staying without a client (window open, where
 *  the stored plan is the machine's own and is kept). */
function plannerEntry(n: NetworkConfig, automaticUnplanned: boolean): PlannerEntry {
	const { specifier } = n;
	if (n.staticAddress !== undefined) return { specifier, address: n.staticAddress };
	const client = n.dhcpClient;
	if (specifier === "user") {
		// The automatic user plan (100 with other clients, RouterOS's own without) is left
		// to the planner, so it follows the new list. Anything else was an explicit option.
		if (!client || (client.distance === USER_NIC_ROUTE_DISTANCE && client.defaultRoute)) return { specifier };
		if (!client.defaultRoute && (client.distance === USER_NIC_ROUTE_DISTANCE || client.distance === ROUTEROS_DEFAULT_DISTANCE)) {
			return { specifier, defaultRoute: false };
		}
		return { specifier, routeDistance: client.distance, defaultRoute: client.defaultRoute };
	}
	if (client) return { specifier, routeDistance: client.distance, defaultRoute: client.defaultRoute };
	return automaticUnplanned ? { specifier } : { specifier, dhcp: false };
}

function dhcpOptionNames(entry: NicDhcpOptions & { address?: string | undefined }): string[] {
	const names: string[] = [];
	if (entry.dhcp !== undefined) names.push(`dhcp=${entry.dhcp ? "on" : "off"}`);
	if (entry.routeDistance !== undefined) names.push(`route-distance=${entry.routeDistance}`);
	if (entry.defaultRoute !== undefined) names.push(`default-route=${entry.defaultRoute ? "yes" : "no"}`);
	if (entry.address !== undefined) names.push(`address=${entry.address}`);
	return names;
}

/** What a booted machine's new NIC at `index` needs in RouterOS for an option it asked
 *  for: the command the refusal names. */
function commandsForOptions(entry: NicDhcpOptions & { address?: string | undefined }, index: number, position: number): string[] {
	const ether = `ether${index + 1}`;
	const out: string[] = [];
	if (entry.address !== undefined) out.push(`/ip/address/add address=${entry.address} interface=${ether}`);
	if (asksForDhcpClient(entry)) {
		const route = entry.defaultRoute === false
			? " add-default-route=no"
			: ` default-route-distance=${entry.routeDistance ?? position}`;
		out.push(`/ip/dhcp-client/add interface=${ether}${route}`);
	}
	return out;
}

/** The netdev id for a new NIC: `net<index>`, or the next free one after it when a
 *  removal left that id on a NIC further down. */
function freeNetId(networks: readonly NetworkConfig[], index: number): string {
	const used = new Set(networks.map((n) => n.id));
	let k = index;
	while (used.has(`net${k}`)) k++;
	return `net${k}`;
}

/**
 * Plan a NIC change on `machine`, which the caller has loaded under its machine lock.
 * Removals apply first, then additions, so `remove: ["ether3"], add: [...]` replaces the
 * last NIC in one call. Throws before anything is decided when any part is refused.
 */
export function planNetworkChange(machine: MachineState, change: NetworkChange): NetworkChangePlan {
	const adds = (change.add ?? []).map((input) => normalizeNetworkInput(input));
	const refs = change.remove ?? [];
	if (adds.length === 0 && refs.length === 0) {
		throw new QuickCHRError("INVALID_ARGUMENT", "Nothing to change: pass a network to add or one to remove.");
	}
	if (machine.status === "running") {
		throw new QuickCHRError(
			"MACHINE_RUNNING",
			`Machine "${machine.name}" is running. A NIC is a QEMU device, so it can only be added or removed while the machine is stopped.`,
			`Stop it first (quickchr stop ${machine.name}), change the NICs, then start it again.`,
		);
	}
	if (machine.pciLayout === undefined) {
		throw new QuickCHRError(
			"INVALID_ARGUMENT",
			`Machine "${machine.name}" was created before quickchr pinned PCI slots (#257), so QEMU places its devices, and adding or removing a NIC would rename its disks in RouterOS.`,
			"Recreate this machine (quickchr remove, then add or start with the NICs you want): new machines have fixed slots, and their NICs can be changed with set.",
		);
	}

	const firstBoot = isProvisioningWindowOpen(machine);
	const current = machine.networks;

	// --- Removals ---
	const removedIdx = new Set<number>();
	for (const ref of refs) {
		const i = resolveNicReference(ref, current, machine.name);
		if (removedIdx.has(i)) {
			throw new QuickCHRError("INVALID_NETWORK", `${describeNic(current[i] as NetworkConfig, i)} is named twice in the removal list.`);
		}
		removedIdx.add(i);
	}
	for (const i of removedIdx) {
		const n = current[i] as NetworkConfig;
		if (n.specifier === "user") {
			throw new QuickCHRError(
				"INVALID_NETWORK",
				`${describeNic(n, i)} is machine "${machine.name}"'s user-mode NIC, which quickchr reaches it through (REST, the boot wait, provisioning), so set does not remove it.`,
				"Recreate the machine without it if it should have no user-mode NIC.",
			);
		}
	}
	if (!firstBoot && removedIdx.size > 0) {
		// A removed NIC with a kept NIC after it would renumber that one.
		const blocking = [...removedIdx].filter((i) => current.some((_, k) => k > i && !removedIdx.has(k)));
		if (blocking.length > 0) {
			const i = Math.min(...blocking);
			const last = current.length - 1;
			throw new QuickCHRError(
				"INVALID_NETWORK",
				`Machine "${machine.name}" has booted, and removing ${describeNic(current[i] as NetworkConfig, i)} would move the NICs after it down one etherN in quickchr while RouterOS keeps their names by MAC. ` +
				"On a booted machine only the last NICs can be removed.",
				`Remove from the end (--remove-network ether${last + 1} first), or reset the machine with quickchr clean so it boots fresh with the new list.`,
			);
		}
	}
	const removed = [...removedIdx].sort((a, b) => a - b).map((i) => ({ port: `ether${i + 1}`, network: current[i] as NetworkConfig }));
	const networks: NetworkConfig[] = current
		.filter((_, i) => !removedIdx.has(i))
		.map(({ resolved: _resolved, ...n }) => structuredClone(n));

	// --- Additions ---
	const added: number[] = [];
	const addEntries: PlannerEntry[] = [];
	for (const { dhcp, routeDistance, defaultRoute, address, specifier, ...props } of adds) {
		const index = networks.length;
		networks.push({ specifier, id: freeNetId(networks, index), ...props });
		added.push(index);
		addEntries.push({
			specifier,
			...(dhcp !== undefined ? { dhcp } : {}),
			...(routeDistance !== undefined ? { routeDistance } : {}),
			...(defaultRoute !== undefined ? { defaultRoute } : {}),
			...(address !== undefined ? { address } : {}),
		});
	}
	assertFitsPciLayout({ extraDisks: machine.extraDisks?.length ?? 0, nicCount: networks.length }, machine.name);

	const kept = networks.length - added.length;
	const warnings: string[] = [];
	const guestCommands: string[] = [];
	const userIndex = networks.findIndex((n) => n.specifier === "user");

	if (!firstBoot) {
		const entries = [...networks.slice(0, kept).map((n) => plannerEntry(n, true)), ...addEntries.map(({ specifier }) => ({ specifier }))];
		let plan: (NicDhcpClient | undefined)[];
		try {
			plan = planDhcpClients(entries);
		} catch {
			plan = entries.map(() => undefined);
		}
		const position = (i: number) => plan[i]?.distance ?? 1 + networks.slice(0, i).filter((n, k) => k !== userIndex && automaticDhcp(n.specifier)).length;
		// Asked-for options are refused, never dropped: the window is closed.
		const asked = addEntries.flatMap((entry, k) => (hasDhcpOptions(entry) || entry.address !== undefined ? [{ entry, index: kept + k }] : []));
		if (asked.length > 0) {
			const options = asked.map(({ entry, index }) => `ether${index + 1} ${dhcpOptionNames(entry).join(",")}`).join("; ");
			const commands = asked.flatMap(({ entry, index }) => commandsForOptions(entry, index, position(index)));
			throw new QuickCHRError(
				"INVALID_NETWORK",
				`Machine "${machine.name}" has booted, so quickchr no longer sets up NICs in the guest, and the NIC options would be dropped (${options}).`,
				`Add the NIC without them, and after the next start configure it in RouterOS${commands.length > 0 ? `: ${commands.join(" ; ")}` : ""}. Or reset the machine with quickchr clean, which reopens its first boot.`,
			);
		}
		const auto = added.filter((i) => automaticDhcp((networks[i] as NetworkConfig).specifier));
		if (auto.length > 0) {
			const user = userIndex >= 0 ? networks[userIndex] : undefined;
			if (userIndex === 0 && (user?.dhcpClient === undefined || user.dhcpClient.distance === ROUTEROS_DEFAULT_DISTANCE)) {
				guestCommands.push(`/ip/dhcp-client/set [find interface=ether1] default-route-distance=${plan[0]?.distance ?? USER_NIC_ROUTE_DISTANCE}`);
			}
			for (const i of auto) guestCommands.push(`/ip/dhcp-client/add interface=ether${i + 1} default-route-distance=${position(i)}`);
		}
		return { networks, added, removed, firstBoot, guestCommands, warnings };
	}

	// --- Window open: the planners `add` uses ---
	const entries = [...networks.slice(0, kept).map((n) => plannerEntry(n, false)), ...addEntries];
	const asksExplicitly = addEntries.some((e) => asksForDhcpClient(e) || e.address !== undefined);
	if (!isProvisioningSupportedVersion(machine.version)) {
		if (asksExplicitly) {
			assertProvisioningSupportedVersion(machine.version, "add DHCP clients or static addresses to a new NIC");
		}
		const auto = added.filter((i) => automaticDhcp((networks[i] as NetworkConfig).specifier) && addEntries[i - kept]?.dhcp !== false);
		if (auto.length > 0) {
			warnings.push(
				`RouterOS ${machine.version} takes no provisioning, so quickchr adds no DHCP client to ${auto.map((i) => `ether${i + 1}`).join(", ")}. ` +
				"To add one by hand, set ether1's client to default-route-distance=100 first, then add the new client.",
			);
		}
		return { networks, added, removed, firstBoot, guestCommands, warnings };
	}
	const dhcpPlan = planDhcpClients(entries);
	const addressPlan = planStaticAddresses(entries);
	for (const i of added) {
		const n = networks[i] as NetworkConfig;
		const client = dhcpPlan[i];
		const address = addressPlan[i];
		if (client) n.dhcpClient = client;
		if (address !== undefined) n.staticAddress = address;
	}
	if (userIndex >= 0) {
		const user = networks[userIndex] as NetworkConfig;
		const client = dhcpPlan[userIndex];
		if (client) user.dhcpClient = client;
		else delete user.dhcpClient;
	}
	assertUserNicFirstForPlan(networks);
	return { networks, added, removed, firstBoot, guestCommands, warnings };
}
