/**
 * Adding and removing NICs on an existing, stopped machine (#408): the plan.
 *
 * `set --add-network` / `--remove-network` change a machine's NIC list without
 * recreating it. What makes that safe is the fixed PCI layout (#257, #313): disks sit
 * in slots no NIC can move, and NIC `n` (0-based) always takes slot `0x0d + n`. A
 * machine created before that layout has QEMU's own placement, where a NIC change
 * renames its disks, so it is refused (decided on #408, 2026-12-05).
 *
 * - **Existing NICs keep everything:** id, MAC, PCI slot, speed/duplex, capture, and the
 *   first-boot DHCP plan and static address they were created with.
 * - **A new NIC goes last** and takes the next slot. Its MAC is derived like `add`'s
 *   (the caller assigns it under the allocation lock).
 * - **Only the last NICs can be removed.** A NIC's slot is its position, and quickchr
 *   names NICs by position (`etherN` in `--link`, `--capture`, the plans), while RouterOS
 *   keeps a booted interface's name by MAC. Removing a NIC with others after it would
 *   move their slots and leave the two numberings disagreeing, so it is refused, before
 *   the first boot as well as after (#453 review).
 * - **One user NIC, always ether1:** it is the management path (REST, the boot wait,
 *   provisioning), so it is never removed, and a new one is accepted only as ether1.
 *
 * The first-boot setup follows the provisioning window (maintainer decision on #408,
 * 2026-12-08):
 *
 * - **Window open** (never booted, or reset by `clean`): the new NIC takes the same
 *   options as on `add` (`dhcp=`, `route-distance=`, `default-route=`, `address=`) and
 *   gets its plan from the same planners (`planDhcpClients`, `planStaticAddresses`).
 *   Existing NICs are passed to the planner with their stored result spelled out as
 *   explicit options, so their plans don't move while the new NIC takes the position
 *   `add` would have given it. The user NIC's plan is re-planned only when the list
 *   goes from no DHCP NIC to some, or back: that is when `add` would have given it a
 *   different automatic distance. Otherwise its stored plan, explicit or not, is kept.
 * - **Window closed** (booted): nothing is planned. A DHCP or address option is refused
 *   (it would be accepted and then dropped), naming the RouterOS commands to run
 *   instead, and the result lists those commands for a NIC that would get an automatic
 *   client on `add`. The commands come from one builder in both cases.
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
import { assertMachineFitsPciLayout, MAX_NIC_COUNT } from "./pci-layout.ts";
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

type NicOptions = NicDhcpOptions & { address?: string | undefined };
type PlannerEntry = { specifier: NetworkSpecifier } & NicOptions;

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

/** The planner input that reproduces a stored NIC's plan: a stored client as explicit
 *  options, a static address as `address`, and no plan as `dhcp=off` (since #258 every
 *  machine records its plans, so no plan means no client). For the user NIC, the
 *  automatic plan is left to the planner; the caller decides whether to use its answer. */
function plannerEntry(n: NetworkConfig): PlannerEntry {
	const { specifier } = n;
	if (n.staticAddress !== undefined) return { specifier, address: n.staticAddress };
	const client = n.dhcpClient;
	if (specifier === "user") {
		if (!client || (client.distance === USER_NIC_ROUTE_DISTANCE && client.defaultRoute)) return { specifier };
		if (!client.defaultRoute && (client.distance === USER_NIC_ROUTE_DISTANCE || client.distance === ROUTEROS_DEFAULT_DISTANCE)) {
			return { specifier, defaultRoute: false };
		}
		return { specifier, routeDistance: client.distance, defaultRoute: client.defaultRoute };
	}
	if (client) return { specifier, routeDistance: client.distance, defaultRoute: client.defaultRoute };
	return { specifier, dhcp: false };
}

function optionNames(entry: NicOptions): string[] {
	const names: string[] = [];
	if (entry.dhcp !== undefined) names.push(`dhcp=${entry.dhcp ? "on" : "off"}`);
	if (entry.routeDistance !== undefined) names.push(`route-distance=${entry.routeDistance}`);
	if (entry.defaultRoute !== undefined) names.push(`default-route=${entry.defaultRoute ? "yes" : "no"}`);
	if (entry.address !== undefined) names.push(`address=${entry.address}`);
	return names;
}

/** Whether a new NIC on a booted machine needs a DHCP client: asked for, or automatic
 *  for its transport with nothing that turns it off. */
function wantsClient(specifier: NetworkSpecifier, entry: NicOptions): boolean {
	if (entry.dhcp !== undefined) return entry.dhcp;
	if (entry.address !== undefined) return false;
	return asksForDhcpClient(entry) || automaticDhcp(specifier);
}

/**
 * The RouterOS commands that give a booted machine's new NICs what `add` would have
 * planned for them (#258, #448), in the order to run them. `entries` holds every new
 * NIC's options (empty for a plain one), so a batch is numbered as a whole, the way the
 * retry without options would number it.
 *
 * - ether1's factory client is moved to 100 first, so the LAN's default route never
 *   ties with it; the `find` only matches a client still at RouterOS's default distance,
 *   so it changes nothing a person already moved. A user NIC with a stored plan is left
 *   alone.
 * - A new user NIC (ether1 of a machine that had none) already has RouterOS's own
 *   client, so its options become a `set` on that client, never a second `add`.
 * - A new default route at the same distance as ether1's (as it will be after these
 *   commands) is a tie, and is reported in `warnings`.
 *
 * Shared by the success output and the refusal hint, so the two cannot disagree.
 */
function bootedCommands(
	networks: readonly NetworkConfig[],
	firstNew: number,
	entries: readonly NicOptions[],
	warnings: string[],
): string[] {
	const userIndex = networks.findIndex((n) => n.specifier === "user");
	const all: PlannerEntry[] = networks.map((n, i) =>
		i >= firstNew ? { specifier: n.specifier, ...(entries[i - firstNew] ?? {}) } : plannerEntry(n));
	let plan: (NicDhcpClient | undefined)[];
	try {
		plan = planDhcpClients(all);
	} catch {
		plan = all.map(() => undefined);
	}
	const position = (i: number) => 1 + all.slice(0, i).filter((e, k) => k !== userIndex && wantsClient(e.specifier, e)).length;

	const commands: string[] = [];
	const clients: Array<{ ether: string; distance: number }> = [];
	let userSet: string | undefined;
	let userDistance: number | undefined;
	for (let i = firstNew; i < networks.length; i++) {
		const entry = all[i] as PlannerEntry;
		const ether = `ether${i + 1}`;
		if (i === userIndex) {
			// Every option asked for, so a factory client someone changed is set back too.
			// `default-route=yes` alone takes the distance `add` would plan (100 beside a LAN
			// client), so it doesn't stay at RouterOS's 1 and tie (#453 CodeRabbit review).
			const parts: string[] = [];
			if (entry.defaultRoute !== undefined) parts.push(`add-default-route=${entry.defaultRoute ? "yes" : "no"}`);
			userDistance = entry.routeDistance ?? (entry.defaultRoute === true ? plan[i]?.distance : undefined);
			if (userDistance !== undefined) parts.push(`default-route-distance=${userDistance}`);
			if (parts.length > 0) userSet = parts.join(" ");
			continue;
		}
		if (entry.address !== undefined) commands.push(`/ip/address/add address=${entry.address} interface=${ether}`);
		if (!wantsClient(entry.specifier, entry)) continue;
		if (entry.defaultRoute === false) {
			commands.push(`/ip/dhcp-client/add interface=${ether} add-default-route=no`);
			continue;
		}
		const distance = entry.routeDistance ?? plan[i]?.distance ?? position(i);
		commands.push(`/ip/dhcp-client/add interface=${ether} default-route-distance=${distance}`);
		clients.push({ ether, distance });
	}

	if (userIndex === 0) {
		const user = networks[0] as NetworkConfig;
		const userIsNew = firstNew === 0;
		const userEntry = all[0] as PlannerEntry;
		const stored = userIsNew
			? (userEntry.defaultRoute === false ? undefined : userDistance)
			: user.dhcpClient?.defaultRoute === false ? undefined : (user.dhcpClient?.distance);
		const userRoutes = userIsNew ? userEntry.defaultRoute !== false : user.dhcpClient?.defaultRoute !== false;
		// ether1 moves to 100 only from RouterOS's default, and only when a LAN default route arrives.
		const moves = clients.length > 0 && stored === undefined && userRoutes && !(userIsNew && userSet !== undefined);
		if (userSet !== undefined) commands.unshift(`/ip/dhcp-client/set [find interface=ether1] ${userSet}`);
		if (moves) {
			commands.unshift(`/ip/dhcp-client/set [find interface=ether1 default-route-distance=${ROUTEROS_DEFAULT_DISTANCE}] default-route-distance=${USER_NIC_ROUTE_DISTANCE}`);
		}
		const ether1 = moves ? USER_NIC_ROUTE_DISTANCE : (stored ?? ROUTEROS_DEFAULT_DISTANCE);
		if (userRoutes) {
			for (const { ether, distance } of clients) {
				if (distance !== ether1) continue;
				warnings.push(
					`${ether}'s default route at distance ${distance} ties with ether1's, so RouterOS would share the default route between them (ECMP). Pick another default-route-distance.`,
				);
			}
		}
	}
	// A NIC added after the first boot has no stored plan, so it went in above as having no
	// client, and the count restarts after it. Whether someone gave it one by hand is not
	// recorded, so say so rather than number past it in silence (#453 CodeRabbit review).
	if (clients.length > 0) {
		const unknown = networks.flatMap((n, i) =>
			i < firstNew && n.specifier !== "user" && n.dhcpClient === undefined && n.staticAddress === undefined && automaticDhcp(n.specifier) ? [`ether${i + 1}`] : []);
		if (unknown.length > 0) {
			warnings.push(
				`quickchr has no DHCP client recorded for ${unknown.join(", ")} (added after the first boot, or with dhcp=off), so the distances above count none for ${unknown.length === 1 ? "it" : "them"}. ` +
				"If one has a client with a default route, give each new client a default-route-distance that differs from it.",
			);
		}
	}
	return commands;
}

/** The netdev id for a new NIC: `net<index>`, or the next free one after it. */
function freeNetId(networks: readonly NetworkConfig[], index: number): string {
	const used = new Set(networks.map((n) => n.id));
	let k = index;
	while (used.has(`net${k}`)) k++;
	return `net${k}`;
}

function hasLanClient(networks: readonly NetworkConfig[]): boolean {
	return networks.some((n) => n.specifier !== "user" && n.dhcpClient !== undefined);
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
	// A layout this quickchr doesn't know, or a hand-edited record that is already over
	// the limits, is refused before it is changed further.
	assertMachineFitsPciLayout(machine);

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
	// A removed NIC with a kept NIC after it would move that one's PCI slot and etherN.
	const blocking = [...removedIdx].filter((i) => current.some((_, k) => k > i && !removedIdx.has(k)));
	if (blocking.length > 0) {
		const i = Math.min(...blocking);
		throw new QuickCHRError(
			"INVALID_NETWORK",
			`Removing ${describeNic(current[i] as NetworkConfig, i)} would move the NICs after it to other PCI slots and etherN numbers` +
			`${firstBoot ? "" : ", while RouterOS keeps their names by MAC"}. Only the last NICs of a machine can be removed.`,
			`Remove from the end (--remove-network ether${current.length} first, then the next), or recreate the machine with the NICs you want.`,
		);
	}
	const removed = [...removedIdx].sort((a, b) => a - b).map((i) => ({ port: `ether${i + 1}`, network: current[i] as NetworkConfig }));
	const networks: NetworkConfig[] = current
		.filter((_, i) => !removedIdx.has(i))
		.map(({ resolved: _resolved, ...n }) => structuredClone(n));
	const kept = networks.length;

	// --- Additions ---
	// Counted before the loop, so an oversized batch is refused without numbering it
	// (#453 CodeRabbit review); the full layout check follows the loop.
	if (networks.length + adds.length > MAX_NIC_COUNT) {
		throw new QuickCHRError(
			"INVALID_ARGUMENT",
			`Machine "${machine.name}" can have at most ${MAX_NIC_COUNT} NICs (got ${networks.length + adds.length}): each one takes a fixed PCI slot.`,
		);
	}
	const added: number[] = [];
	const addEntries: NicOptions[] = [];
	for (const { dhcp, routeDistance, defaultRoute, address, specifier, ...props } of adds) {
		const index = networks.length;
		if (specifier === "user") {
			const existing = networks.findIndex((n) => n.specifier === "user");
			if (existing >= 0) {
				throw new QuickCHRError(
					"INVALID_NETWORK",
					`Machine "${machine.name}" already has a user-mode NIC (ether${existing + 1}). QEMU runs one user-mode netdev per machine reliably.`,
				);
			}
			if (index > 0) {
				throw new QuickCHRError(
					"INVALID_NETWORK",
					`A new user-mode NIC would be ether${index + 1}, not ether1. RouterOS gives a DHCP client to ether1 only, so it would get no address and the port forwards to the guest would never answer.`,
					"Recreate the machine with user listed first (--add-network user --add-network <spec>).",
				);
			}
		}
		networks.push({ specifier, id: freeNetId(networks, index), ...props });
		added.push(index);
		addEntries.push({
			...(dhcp !== undefined ? { dhcp } : {}),
			...(routeDistance !== undefined ? { routeDistance } : {}),
			...(defaultRoute !== undefined ? { defaultRoute } : {}),
			...(address !== undefined ? { address } : {}),
		});
	}
	assertMachineFitsPciLayout({ ...machine, networks });

	const warnings: string[] = [];
	const userIndex = networks.findIndex((n) => n.specifier === "user");

	if (!firstBoot) {
		// Asked-for options are refused, never dropped: the window is closed.
		const asked = addEntries.flatMap((entry, k) => (hasDhcpOptions(entry) || entry.address !== undefined ? [{ entry, index: kept + k }] : []));
		if (asked.length > 0) {
			const options = asked.map(({ entry, index }) => `ether${index + 1} ${optionNames(entry).join(",")}`).join("; ");
			// The whole batch, as asked: every new NIC's commands, numbered together.
			const hintWarnings: string[] = [];
			const commands = bootedCommands(networks, kept, addEntries, hintWarnings);
			throw new QuickCHRError(
				"INVALID_NETWORK",
				`Machine "${machine.name}" has booted, so quickchr no longer sets up NICs in the guest, and the NIC options would be dropped (${options}).`,
				`Add the NICs without them, and after the next start configure them in RouterOS${commands.length > 0 ? `: ${commands.join(" ; ")}` : ""}.` +
				`${hintWarnings.length > 0 ? ` Note: ${hintWarnings.join(" ")}` : ""} Or reset the machine with quickchr clean, which reopens its first boot.`,
			);
		}
		const guestCommands = bootedCommands(networks, kept, addEntries, warnings);
		return { networks, added, removed, firstBoot, guestCommands, warnings };
	}

	// --- Window open: the planners `add` uses ---
	const entries: PlannerEntry[] = [
		...networks.slice(0, kept).map(plannerEntry),
		...addEntries.map((entry, k) => ({ specifier: (networks[kept + k] as NetworkConfig).specifier, ...entry })),
	];
	const asksExplicitly = addEntries.some((e) => asksForDhcpClient(e) || e.address !== undefined);
	if (!isProvisioningSupportedVersion(machine.version)) {
		if (asksExplicitly) {
			assertProvisioningSupportedVersion(machine.version, "add DHCP clients or static addresses to a new NIC");
		}
		const auto = added.filter((i) => automaticDhcp((networks[i] as NetworkConfig).specifier) && wantsClient((networks[i] as NetworkConfig).specifier, addEntries[i - kept] ?? {}));
		if (auto.length > 0) {
			warnings.push(
				`RouterOS ${machine.version} takes no provisioning, so quickchr adds no DHCP client to ${auto.map((i) => `ether${i + 1}`).join(", ")}. ` +
				"To add one by hand, set ether1's client to default-route-distance=100 first, then add the new client.",
			);
		}
		return { networks, added, removed, firstBoot, guestCommands: [], warnings };
	}
	const dhcpPlan = planDhcpClients(entries);
	const addressPlan = planStaticAddresses(entries);
	const hadLanClient = hasLanClient(current);
	for (const i of added) {
		const n = networks[i] as NetworkConfig;
		const client = dhcpPlan[i];
		const address = addressPlan[i];
		if (client) n.dhcpClient = client;
		if (address !== undefined) n.staticAddress = address;
	}
	// The user NIC's automatic distance depends only on whether another NIC has a client,
	// so it is re-planned only when that changes. Otherwise its stored plan stays, which
	// keeps an explicit `user,route-distance=100` that looks like the automatic one.
	if (userIndex >= 0 && hasLanClient(networks) !== hadLanClient) {
		const user = networks[userIndex] as NetworkConfig;
		const client = dhcpPlan[userIndex];
		if (client) user.dhcpClient = client;
		else delete user.dhcpClient;
	}
	assertUserNicFirstForPlan(networks);
	return { networks, added, removed, firstBoot, guestCommands: [], warnings };
}
