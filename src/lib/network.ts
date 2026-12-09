/**
 * Port allocation, network specifier utilities, conflict detection, and
 * platform-aware network resolution.
 */

import { createConnection } from "node:net";
import {
	FIRST_EXTRA_OFFSET,
	IPC_BLOCK_OFFSETS,
	OVERFLOW_PORT_RANGE,
	PORT_BLOCK_RANGES,
	PORTS_PER_BLOCK,
	type ChrPorts,
	type MachineState,
	type NetworkConfig,
	type NetworkInput,
	type NetworkMode,
	type NetworkSpecifier,
	type NicCaptureOptions,
	type NicDuplex,
	type NicProperties,
	type PlatformInfo,
	type PortMapping,
	type ResolvedNetwork,
	type ServiceName,
	type SocketVmnetInfo,
	type SocketVmnetProbe,
	SERVICE_PORTS,
	QuickCHRError,
} from "./types.ts";
import {
	getNamedSocket,
	resolveSocketName,
	sameSocketLink,
	getSocketSlot,
	MCAST_WINDOWS_REASON,
	mcastHostPlatform,
	socketEndpointPath,
	type SocketEntry,
} from "./socket-registry.ts";
import { assertValidResourceName } from "./names.ts";
import { describeCapture, normalizeCaptureOption, sameCapture } from "./capture.ts";
import {
	asksForDhcpClient,
	assertNicDhcpOptions,
	describeDhcpClient,
	hasDhcpOptions,
	NIC_DHCP_OPTIONS_HELP,
	type NicDhcpOptions,
	planDhcpClients,
} from "./dhcp-plan.ts";
import { assertNicAddressOptions, NIC_ADDRESS_OPTION_HELP, planStaticAddresses } from "./static-address.ts";
import { managedSocketSpecifier, resolveInterfaceAlias } from "./platform.ts";

/** Every block a machine holds: its own and any it took for extra forwards (#407). */
export function blockBasesOf(m: { portBase?: number | undefined; extraPortBases?: readonly number[] | undefined }): number[] {
	return [...(m.portBase ? [m.portBase] : []), ...(m.extraPortBases ?? [])];
}

/** Bases need not be aligned: a legacy 9100-range block or an explicit `portBase` can
 *  sit anywhere. */
function overlapsUsed(base: number, usedBases: readonly number[]): boolean {
	return usedBases.some((used) => Math.abs(base - used) < PORTS_PER_BLOCK);
}

/** Block bases in allocation order: the whole blocks of each {@link PORT_BLOCK_RANGES}
 *  entry, then {@link OVERFLOW_PORT_RANGE} upward (#56). */
export function* candidatePortBases(): Generator<number> {
	for (const [first, last] of [...PORT_BLOCK_RANGES, OVERFLOW_PORT_RANGE]) {
		for (let base = first; base + PORTS_PER_BLOCK - 1 <= last; base += PORTS_PER_BLOCK) yield base;
	}
}

function rangesText(): string {
	return [...PORT_BLOCK_RANGES, OVERFLOW_PORT_RANGE].map(([first, last]) => `${first}–${last}`).join(", ");
}

/** The first candidate block that overlaps no used block, without a live probe. */
export function allocatePortBlock(
	usedBases: number[],
	requestedBase?: number,
): number {
	if (requestedBase !== undefined) return requestedBase;
	for (const base of candidatePortBases()) {
		if (!overlapsUsed(base, usedBases)) return base;
	}
	throw new QuickCHRError(
		"PORT_CONFLICT",
		`Every port block in ${rangesText()} is taken. Pass an explicit portBase (--port-base).`,
	);
}

/** The extras that end up as mappings: a repeated name replaces the earlier entry, and
 *  only the survivor takes a slot, is validated or is probed. Survivors keep their own
 *  position in the request, so auto slots follow request order. An unnamed entry is
 *  `custom-<index>`. */
function resolveExtraPorts(extraPorts: readonly (PortMapping | undefined)[]): Array<{ name: string; extra: PortMapping }> {
	const named = extraPorts.flatMap((extra, i) => (extra ? [{ name: extra.name || `custom-${i}`, extra }] : []));
	const last = new Map(named.map((entry, i) => [entry.name, i]));
	return named.filter((entry, i) => last.get(entry.name) === i);
}

function countAutoExtras(extraPorts: readonly (PortMapping | undefined)[]): number {
	return resolveExtraPorts(extraPorts).filter(({ extra }) => !extra.host).length;
}

/** Built-in services a same-named extra replaces: their offset is not bound. */
function replacedServices(extraPorts: readonly (PortMapping | undefined)[]): Set<string> {
	return new Set(resolveExtraPorts(extraPorts).map(({ name }) => name).filter((name) => Object.hasOwn(SERVICE_PORTS, name)));
}

const IPC_OFFSETS: readonly number[] = Object.values(IPC_BLOCK_OFFSETS);

/** Offsets an extra block gives to auto extras: every offset but the reserved +6..+8,
 *  so the layout is the same in every block a machine holds (#407). */
export const EXTRA_BLOCK_OFFSETS: readonly number[] = Array.from({ length: PORTS_PER_BLOCK }, (_, i) => i)
	.filter((i) => !IPC_OFFSETS.includes(i));

/** Blocks beyond its own that a machine needs for `autoExtras` auto-placed forwards:
 *  the first sits at +9 of its own block, the rest fill extra blocks. */
export function extraBlocksNeeded(autoExtras: number): number {
	return Math.ceil(Math.max(0, autoExtras - 1) / EXTRA_BLOCK_OFFSETS.length);
}

/** Host ports auto-placed extras take, in order: +9, then each extra block's
 *  {@link EXTRA_BLOCK_OFFSETS}. +6..+8 of any block are never among them (#57). */
export function autoExtraHosts(portBase: number, extraPortBases: readonly number[] = []): number[] {
	const hosts = [portBase + FIRST_EXTRA_OFFSET];
	for (const base of extraPortBases) {
		for (const offset of EXTRA_BLOCK_OFFSETS) hosts.push(base + offset);
	}
	return hosts;
}

/** Build port mappings for an instance given its block and any extra blocks. */
export function buildPortMappings(
	portBase: number,
	excludePorts: ServiceName[] = [],
	extraPorts: PortMapping[] = [],
	extraPortBases: readonly number[] = [],
): Record<string, PortMapping> {
	const mappings: Record<string, PortMapping> = {};

	for (const [name, spec] of Object.entries(SERVICE_PORTS)) {
		if (excludePorts.includes(name as ServiceName)) continue;
		mappings[name] = {
			name,
			host: portBase + spec.offset,
			guest: spec.guest,
			proto: spec.proto,
		};
	}

	const slots = autoExtraHosts(portBase, extraPortBases);
	let nextSlot = 0;
	for (const { name, extra } of resolveExtraPorts(extraPorts)) {
		let host: number | undefined = extra.host;
		if (!host) {
			host = slots[nextSlot++];
			if (host === undefined) {
				const auto = countAutoExtras(extraPorts);
				throw new QuickCHRError(
					"PORT_CONFLICT",
					`${auto} auto-placed forwards need ${extraBlocksNeeded(auto)} extra port block(s), but ${extraPortBases.length} were given.`,
				);
			}
		}
		mappings[name] = {
			name,
			host,
			guest: extra.guest,
			proto: extra.proto,
		};
	}

	return mappings;
}

/** Validate user-supplied `extraPorts` with explicit `host` values for collisions.
 *
 *  Rejects three classes of conflict:
 *   1. Explicit host equals one of this machine's auto-allocated SERVICE_PORTS
 *      slots (`portBase + offset`) for a non-excluded service.
 *   2. Two explicit entries in the same `extraPorts` set request the same host.
 *   3. Explicit host is already in use by another existing machine's port mapping.
 *
 *  Auto-allocated extras (host falsy/0) are not validated here — the live
 *  `findAvailablePortBlock` probe handles those.
 *
 *  Pass `ownMachineName` to skip an existing machine's mappings (e.g. when
 *  re-validating during a restart).
 */
export function validateExplicitExtraPorts(
	extraPorts: PortMapping[] | undefined,
	portBase: number,
	excludePorts: ServiceName[] = [],
	existingMachines: Array<Pick<MachineState, "name" | "ports" | "receivePorts"> & { portBase?: number | undefined; extraPortBases?: number[] | undefined }> = [],
	ownMachineName?: string,
	extraPortBases: readonly number[] = [],
): void {
	if (!extraPorts || extraPorts.length === 0) return;

	const ownHosts = new Map<number, string>();
	const replaced = replacedServices(extraPorts);
	for (const [name, spec] of Object.entries(SERVICE_PORTS)) {
		if (excludePorts.includes(name as ServiceName) || replaced.has(name)) continue;
		ownHosts.set(portBase + spec.offset, `built-in service "${name}"`);
	}
	for (const base of [portBase, ...extraPortBases]) {
		for (const [channel, offset] of Object.entries(IPC_BLOCK_OFFSETS)) {
			ownHosts.set(base + offset, `+${offset} of port block ${base}, reserved for QEMU's ${channel} channel on every OS`);
		}
	}
	for (const host of autoExtraHosts(portBase, extraPortBases).slice(0, countAutoExtras(extraPorts))) {
		ownHosts.set(host, "an auto-placed extra forward");
	}

	const otherHosts = new Map<number, { machine: string; service: string }>();
	for (const m of existingMachines) {
		if (ownMachineName && m.name === ownMachineName) continue;
		// Whole blocks, not just their mapped ports: unmapped offsets are where auto
		// extras land, and on Windows +6..+8 are QEMU's own IPC sockets.
		for (const base of blockBasesOf(m)) {
			for (let i = 0; i < PORTS_PER_BLOCK; i++) otherHosts.set(base + i, { machine: m.name, service: `port block ${base}` });
		}
		for (const mapping of Object.values(m.ports ?? {})) {
			otherHosts.set(mapping.host, { machine: m.name, service: mapping.name });
		}
		for (const slot of m.receivePorts ?? []) {
			otherHosts.set(slot.port, { machine: m.name, service: `receive ${slot.name}` });
		}
	}

	const seenInExtras = new Map<number, string>();

	for (const { name: label, extra } of resolveExtraPorts(extraPorts)) {
		if (!extra.host) continue;

		const own = ownHosts.get(extra.host);
		if (own) {
			throw new QuickCHRError(
				"PORT_CONFLICT",
				`Explicit extra port "${label}" host=${extra.host} collides with ${own} (portBase=${portBase}). Pick a different host port${own.startsWith("built-in") ? " or exclude the service" : ""}.`,
			);
		}

		const dup = seenInExtras.get(extra.host);
		if (dup) {
			throw new QuickCHRError(
				"PORT_CONFLICT",
				`Explicit extra ports "${dup}" and "${label}" both request host=${extra.host}.`,
			);
		}
		seenInExtras.set(extra.host, label);

		const other = otherHosts.get(extra.host);
		if (other) {
			throw new QuickCHRError(
				"PORT_CONFLICT",
				`Explicit extra port "${label}" host=${extra.host} is already allocated to machine "${other.machine}" (service "${other.service}").`,
			);
		}
	}
}

/** Build QEMU hostfwd string from port mappings. */
export function buildHostfwdString(ports: Record<string, PortMapping>): string {
	return Object.values(ports)
		.map((p) => `hostfwd=${p.proto}::${p.host}-:${p.guest}`)
		.join(",");
}

/** Check if a TCP port is available on localhost.
 *  Uses a connect probe: if anything is actively listening, the connect
 *  succeeds and we return false.  ECONNREFUSED means nothing is listening.
 *  This approach is immune to SO_REUSEADDR/SO_REUSEPORT semantics that
 *  can cause bind-based checks to give false positives on macOS when a
 *  wildcard (0.0.0.0) listener is present. */
export async function isPortAvailable(port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = createConnection({ host: "127.0.0.1", port });
		socket.setTimeout(300);
		socket.on("connect", () => {
			socket.destroy();
			resolve(false); // Something is listening — port occupied
		});
		socket.on("error", (err: Error & { code?: string }) => {
			resolve(err.code === "ECONNREFUSED");
		});
		socket.on("timeout", () => {
			socket.destroy();
			resolve(true); // Nothing answered in time — treat as available
		});
	});
}

/** A live port check: true when nothing is listening on the port. */
export type PortProbe = (port: number) => Promise<boolean>;

/** Check all ports in a mapping for availability. Returns conflicting ports. */
export async function checkPortConflicts(
	ports: Record<string, PortMapping>,
	isFree: PortProbe = isPortAvailable,
): Promise<PortMapping[]> {
	const conflicts: PortMapping[] = [];

	for (const mapping of Object.values(ports)) {
		const available = await isFree(mapping.host);
		if (!available) {
			conflicts.push(mapping);
		}
	}

	return conflicts;
}

/** Live block probes one allocation may spend. A block ruled out by a known machine or
 *  reservation costs none. Windows reserves ports in ~100-port chunks — ten blocks — so
 *  two busy chunks still leave half the budget (#56). */
export const PORT_PROBE_BUDGET = 40;

export interface PortBlockAllocation {
	portBase: number;
	/** Further blocks for auto extras past the one at +9; empty for most machines. */
	extraPortBases: number[];
}

export interface FindPortBlocksOptions {
	/** Bases of blocks persisted machines and in-flight creations hold. */
	usedBases?: readonly number[] | undefined;
	excludePorts?: ServiceName[] | undefined;
	extraPorts?: PortMapping[] | undefined;
	/** Ports nothing may be listening on yet — receive slots and stopped machines'
	 *  forwards (#299) — so the live probe cannot see them. Any of them inside a block
	 *  rules the whole block out. */
	reservedHosts?: ReadonlySet<number> | undefined;
	/** The live probe; tests pass a stub so they don't depend on the host (#332). */
	isFree?: PortProbe | undefined;
	/** An explicit base: kept as is without a probe, and only extra blocks are searched. */
	portBase?: number | undefined;
	/** Candidate order; {@link candidatePortBases} unless a test narrows it. */
	candidates?: (() => Iterable<number>) | undefined;
	/** QEMU binds +6..+8 of the primary block for its monitor, serial and QGA, so the
	 *  probe checks them too. Defaults to `process.platform === "win32"`. */
	ipcOverTcp?: boolean | undefined;
}

/** Choose a new machine's port block, and a further block per seven auto extras past
 *  the first (#407). Blocks come from {@link PORT_BLOCK_RANGES} in order, then the overflow
 *  range; a block overlapping a used one or holding a reserved port is skipped without a
 *  probe. `PORT_CONFLICT` once the ranges or the probe budget run out. */
export async function findAvailablePortBlocks(opts: FindPortBlocksOptions = {}): Promise<PortBlockAllocation> {
	const excludePorts = opts.excludePorts ?? [];
	const autoExtras = countAutoExtras(opts.extraPorts ?? []);
	const isFree = opts.isFree ?? isPortAvailable;
	const fixed = resolveExtraPorts(opts.extraPorts ?? []).filter(({ extra }) => extra.host);
	const search: BlockSearch = {
		used: [...(opts.usedBases ?? [])],
		// A block holding a fixed forward's host would collide with it, auto-placed or not.
		reservedHosts: new Set([...(opts.reservedHosts ?? []), ...fixed.map(({ extra }) => extra.host)]),
		isFree,
		candidates: opts.candidates ?? candidatePortBases,
		probedBases: new Set(),
		known: new Map(),
	};

	if (opts.portBase === undefined) {
		// A busy fixed forward is the same on every candidate block, so it is checked once
		// and named, rather than failing every block until the budget runs out.
		for (const { name, extra } of fixed) {
			if (extra.proto !== "tcp") continue;
			if (!(await isFree(extra.host))) {
				throw new QuickCHRError(
					"PORT_CONFLICT",
					`Explicit forward "${name}" host=${extra.host} is already in use on this host. Pick a different host port.`,
				);
			}
		}
	}

	// A service replaced by a same-named forward does not bind its offset.
	const replaced = replacedServices(opts.extraPorts ?? []);
	const serviceOffsets = Object.entries(SERVICE_PORTS)
		.filter(([name]) => !excludePorts.includes(name as ServiceName) && !replaced.has(name))
		.map(([, spec]) => spec.offset);
	const primaryOffsets = [
		...serviceOffsets,
		...((opts.ipcOverTcp ?? process.platform === "win32") ? IPC_OFFSETS : []),
		...(autoExtras > 0 ? [FIRST_EXTRA_OFFSET] : []),
	];
	const portBase = opts.portBase ?? await findFreeBlock(primaryOffsets, search);
	search.used.push(portBase);

	const extraPortBases: number[] = [];
	for (let left = autoExtras - 1; left > 0; left -= EXTRA_BLOCK_OFFSETS.length) {
		const base = await findFreeBlock(EXTRA_BLOCK_OFFSETS.slice(0, left), search);
		extraPortBases.push(base);
		search.used.push(base);
	}
	return { portBase, extraPortBases };
}

interface BlockSearch {
	used: number[];
	reservedHosts: ReadonlySet<number>;
	isFree: PortProbe;
	candidates: () => Iterable<number>;
	/** Blocks probed so far; the budget counts each once, however many searches of one
	 *  allocation look at it. */
	probedBases: Set<number>;
	/** Live results so far, so an extra-block search does not re-probe a port. */
	known: Map<number, boolean>;
}

/** The first candidate block clear of used blocks and reserved ports whose `offsets`
 *  are free on the live probe. */
async function findFreeBlock(offsets: number[], search: BlockSearch): Promise<number> {
	for (const base of search.candidates()) {
		if (base + PORTS_PER_BLOCK - 1 > 65535) break;
		// A block free on the wire can still belong to a stopped machine or to a creation
		// that has not bound its ports yet (#140).
		if (overlapsUsed(base, search.used)) continue;
		// Mapped or not: an unmapped offset is an auto extra's slot, or QEMU IPC on Windows.
		// A fixed explicit forward elsewhere that clashes is validateExplicitExtraPorts()'s.
		let reserved = false;
		for (let i = 0; i < PORTS_PER_BLOCK && !reserved; i++) reserved = search.reservedHosts.has(base + i);
		if (reserved) continue;
		if (!search.probedBases.has(base)) {
			if (search.probedBases.size >= PORT_PROBE_BUDGET) {
				throw new QuickCHRError(
					"PORT_CONFLICT",
					`No free port block after probing ${PORT_PROBE_BUDGET} blocks (last tried ${base}). Pass an explicit portBase (--port-base) for a block you know is free.`,
				);
			}
			search.probedBases.add(base);
		}
		let free = true;
		for (const offset of offsets) {
			const port = base + offset;
			let ok = search.known.get(port);
			if (ok === undefined) {
				ok = await search.isFree(port);
				search.known.set(port, ok);
			}
			if (!ok) {
				free = false;
				break;
			}
		}
		if (free) return base;
	}
	throw new QuickCHRError(
		"PORT_CONFLICT",
		`Every port block in ${rangesText()} is taken or in use. Pass an explicit portBase (--port-base).`,
	);
}

/** Extract ChrPorts from port mappings. */
export function toChrPorts(ports: Record<string, PortMapping>): ChrPorts {
	const result: Record<string, number> = {};
	for (const [name, mapping] of Object.entries(ports)) {
		// Convert kebab-case to camelCase for API
		const key = name.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
		result[key] = mapping.host;
	}
	return result as ChrPorts;
}

// ── Network config helpers ──────────────────────────────────────────

/** Convert a legacy `NetworkMode` to the new `NetworkConfig[]` format. */
export function networkModeToConfigs(mode: NetworkMode): NetworkConfig[] {
	if (mode === "vmnet-shared") {
		return [{ specifier: "vmnet-shared", id: "net0" }];
	}
	if (typeof mode === "object" && mode.type === "vmnet-bridge") {
		// No user NIC, so no first-boot DHCP plan (#258): RouterOS's own client on ether1.
		return [
			{ specifier: { type: "vmnet-bridged", iface: mode.iface }, id: "net0" },
			// Old behavior added a management vmnet-shared NIC too
			{ specifier: "vmnet-shared", id: "net1" },
		];
	}
	return [{ specifier: "user", id: "net0" }];
}

/** QEMU's virtio-net `speed` property is a signed 32-bit int (-1 = unknown). */
const NIC_SPEED_MAX = 2_147_483_647;
const NIC_DUPLEX_VALUES: readonly NicDuplex[] = ["full", "half"];

function assertNicSpeed(value: unknown, where: string): asserts value is number {
	if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > NIC_SPEED_MAX) {
		throw new QuickCHRError(
			"INVALID_NETWORK",
			`${where}: speed must be a whole number of Mbps from 1 to ${NIC_SPEED_MAX} (e.g. 10000), got ${describeValue(value)}`,
		);
	}
}

function assertNicDuplex(value: unknown, where: string): asserts value is NicDuplex {
	if (!NIC_DUPLEX_VALUES.includes(value as NicDuplex)) {
		throw new QuickCHRError(
			"INVALID_NETWORK",
			`${where}: duplex must be "full" or "half", got ${describeValue(value)}`,
		);
	}
}

const NIC_OPTIONS_HELP = `speed=<Mbps>, duplex=full|half, capture=on|off, capture-dir=<path>, ${NIC_DHCP_OPTIONS_HELP}, ${NIC_ADDRESS_OPTION_HELP}`;

/** Parse one `--add-network` value: a base specifier, then optional comma options
 *  (`socket::bond-a,speed=10000,duplex=full`, `user,speed=1000`) (#335), including
 *  capture (`capture=on|off`, `capture-dir=<path>`; a dir alone means `capture=on`) (#338)
 *  and the first-boot DHCP client (`dhcp=on|off`, `route-distance=<n>`,
 *  `default-route=yes|no`) (#258), and a first-boot static address (`address=<ip>/<prefix>`)
 *  (#448).
 *
 *  The first comma ends the whole base specifier, colon-qualified parts included, and
 *  the base goes through {@link parseNetworkSpecifier} unchanged. Each later comma
 *  starts one `key=value` option, split at its first `=`. Unknown or repeated keys,
 *  empty segments and malformed values are refused here, before any state exists.
 *  With no options the result is exactly what `parseNetworkSpecifier` returns, so
 *  `"user"` stays the string `"user"`. */
export function parseNetworkInput(input: string): NetworkInput {
	const trimmed = input.trim();
	const comma = trimmed.indexOf(",");
	if (comma < 0) return parseNetworkSpecifier(trimmed);

	const base = trimmed.slice(0, comma);
	const specifier = parseNetworkSpecifier(base);
	const props: NicProperties = {};
	const capture: NicCaptureOptions = {};
	const seen = new Set<string>();
	for (const segment of trimmed.slice(comma + 1).split(",")) {
		if (!segment) {
			throw new QuickCHRError(
				"INVALID_NETWORK",
				`Empty option in network specifier "${trimmed}" (options are comma-separated key=value pairs)`,
			);
		}
		const eq = segment.indexOf("=");
		if (eq <= 0) {
			throw new QuickCHRError(
				"INVALID_NETWORK",
				`Network option "${segment}" in "${trimmed}" is not key=value (supported: ${NIC_OPTIONS_HELP})`,
			);
		}
		const key = segment.slice(0, eq);
		const value = segment.slice(eq + 1);
		if (seen.has(key)) {
			throw new QuickCHRError("INVALID_NETWORK", `Network option "${key}" is given twice in "${trimmed}"`);
		}
		seen.add(key);
		if (key === "speed") {
			// Digits only: Number() would also take "1e4", "0x10" and " 10".
			const speed: unknown = /^[0-9]+$/.test(value) ? Number(value) : value;
			assertNicSpeed(speed, `"${trimmed}"`);
			props.speed = speed;
		} else if (key === "duplex") {
			assertNicDuplex(value, `"${trimmed}"`);
			props.duplex = value;
		} else if (key === "capture") {
			if (value !== "on" && value !== "off") {
				throw new QuickCHRError("INVALID_NETWORK", `"${trimmed}": capture must be on or off, got ${describeValue(value)}`);
			}
			capture.start = value;
		} else if (key === "capture-dir") {
			if (value.trim() === "") {
				throw new QuickCHRError("INVALID_NETWORK", `"${trimmed}": capture-dir needs a path`);
			}
			capture.dir = value;
		} else if (key === "dhcp") {
			if (value !== "on" && value !== "off") {
				throw new QuickCHRError("INVALID_NETWORK", `"${trimmed}": dhcp must be on or off, got ${describeValue(value)}`);
			}
			props.dhcp = value === "on";
		} else if (key === "route-distance") {
			// Digits only, as for speed; the range is checked with the other DHCP options.
			props.routeDistance = (/^[0-9]+$/.test(value) ? Number(value) : value) as number;
		} else if (key === "default-route") {
			if (value !== "yes" && value !== "no") {
				throw new QuickCHRError("INVALID_NETWORK", `"${trimmed}": default-route must be yes or no, got ${describeValue(value)}`);
			}
			props.defaultRoute = value === "yes";
		} else if (key === "address") {
			// Validated with the NIC and its DHCP options below.
			props.address = value;
		} else {
			throw new QuickCHRError(
				"INVALID_NETWORK",
				`Unknown network option "${key}" in "${trimmed}" (supported: ${NIC_OPTIONS_HELP})`,
			);
		}
	}
	if (seen.has("capture") || seen.has("capture-dir")) props.capture = capture;
	assertNicDhcpOptions(specifier, props, `"${trimmed}"`);
	assertNicAddressOptions(specifier, props, `"${trimmed}"`);
	const object = typeof specifier === "string" ? { type: specifier } : specifier;
	return { ...object, ...props } as NetworkInput;
}

/** The fields each object transport is defined by (see {@link NetworkSpecifier}). Typed
 *  against the union, so adding a transport without listing its fields fails to compile. */
const TRANSPORT_FIELDS: { readonly [T in Extract<NetworkSpecifier, object>["type"]]: readonly string[] } = {
	socket: ["name"],
	"socket-listen": ["port"],
	"socket-connect": ["port"],
	"socket-mcast": ["group", "port"],
	bridged: ["iface"],
	"vmnet-bridged": ["iface"],
	tap: ["ifname"],
};

/** The transport specifier of an object that also carries NIC properties.
 *
 *  Only the fields the transport defines are read, and they are read through the object
 *  itself, so a class instance whose fields are prototype getters keeps them (object
 *  rest would copy only own enumerable properties). Anything else the caller's object
 *  carries stays out of the stored specifier. An unknown type is kept as is, for the
 *  resolver to refuse. */
function transportFields(object: { type: unknown }): NetworkSpecifier {
	const type = object.type;
	const out: Record<string, unknown> = { type };
	const fields = Object.hasOwn(TRANSPORT_FIELDS, type as string) ? TRANSPORT_FIELDS[type as keyof typeof TRANSPORT_FIELDS] : [];
	for (const key of fields) {
		if (key in object) out[key] = (object as Record<string, unknown>)[key];
	}
	return out as unknown as NetworkSpecifier;
}

/** A value for an error message. Never throws, unlike JSON.stringify (BigInt, cycles). */
function describeValue(value: unknown): string {
	try {
		return JSON.stringify(value) ?? String(value);
	} catch {
		if (typeof value === "bigint") return `${value}n`;
		try { return String(value); } catch { return "(unprintable value)"; }
	}
}

/** Whether two stored-form specifiers name the same transport: equal strings, or the
 *  same object type with equal defining fields (key order and extra keys ignored). */
export function sameTransport(a: NetworkSpecifier, b: NetworkSpecifier): boolean {
	if (typeof a === "string" || typeof b === "string") return a === b;
	if (a.type !== b.type) return false;
	// A named link's name is case-insensitive (#417): `socket::Sw` and `socket::sw` are one
	// link, unless the registry holds two legacy links spelled that way.
	if (a.type === "socket" && b.type === "socket") return typeof a.name === "string" && typeof b.name === "string" && sameSocketLink(a.name, b.name);
	const fields = Object.hasOwn(TRANSPORT_FIELDS, a.type) ? TRANSPORT_FIELDS[a.type] : [];
	return fields.every((key) => (a as Record<string, unknown>)[key] === (b as Record<string, unknown>)[key]);
}

/** The {@link NicProperties} keys: an object carrying none of them is a bare specifier. */
const NIC_PROPERTY_KEYS = ["speed", "duplex", "capture", "dhcp", "routeDistance", "defaultRoute", "address"] as const;

/** Split a public {@link NetworkInput} into the transport specifier stored on
 *  `NetworkConfig.specifier` and its NIC properties (#335).
 *
 *  `{type:"user"}` and the other shorthand objects collapse back to their string, so
 *  every `specifier === "user"` check keeps working whichever form the caller used.
 *  Properties never ride inside the specifier: it is the transport, shared by the
 *  named-socket registry and every resolver, while speed and duplex are per NIC. */
export function normalizeNetworkInput(input: NetworkInput): Pick<NetworkConfig, "specifier" | "speed" | "duplex" | "capture"> & NicDhcpOptions & { address?: string } {
	if (typeof input === "string") return { specifier: input };
	if (typeof input !== "object" || input === null) {
		throw new QuickCHRError("INVALID_NETWORK", `Network entry must be a specifier string or object, got ${describeValue(input)}`);
	}
	const object = input as (Extract<NetworkSpecifier, object> | { type: "user" | "shared" | "vmnet-shared" }) & NicProperties;
	const shorthand = object.type === "user" || object.type === "shared" || object.type === "vmnet-shared";
	// An object without either property is a pre-#335 specifier: store it untouched, so
	// no existing input (a class instance with getters included) changes shape.
	if (!shorthand && !NIC_PROPERTY_KEYS.some((key) => key in object)) return { specifier: object as NetworkSpecifier };
	const { speed, duplex, dhcp, routeDistance, defaultRoute } = object;
	const where = `network ${describeValue(object.type)}`;
	if (speed !== undefined) assertNicSpeed(speed, where);
	if (duplex !== undefined) assertNicDuplex(duplex, where);
	const capture = normalizeCaptureOption(object.capture, where);
	const specifier: NetworkSpecifier = shorthand ? object.type as "user" | "shared" | "vmnet-shared" : transportFields(object);
	assertNicDhcpOptions(specifier, { dhcp, routeDistance, defaultRoute }, where);
	const address = assertNicAddressOptions(specifier, { dhcp, routeDistance, defaultRoute, address: object.address }, where);
	return {
		specifier,
		...(speed !== undefined ? { speed } : {}),
		...(duplex !== undefined ? { duplex } : {}),
		...(capture !== undefined ? { capture } : {}),
		...(dhcp !== undefined ? { dhcp } : {}),
		...(routeDistance !== undefined ? { routeDistance } : {}),
		...(defaultRoute !== undefined ? { defaultRoute } : {}),
		...(address !== undefined ? { address } : {}),
	};
}

/** Refuse NIC properties that would be dropped on an existing machine (#335).
 *
 *  Speed and duplex are fixed at creation, and an existing machine boots from its
 *  stored NICs. A request that sets one to a value the stored NIC doesn't have can't
 *  be honored, so it's refused rather than dropped in silence (#176). Restating the
 *  stored values is accepted, so rerunning the same `start` stays idempotent. A NIC that
 *  sets a property must also name the stored transport at its position, so reordered
 *  links are refused rather than matched by position. NICs that set neither property
 *  are not compared, matching how `start` treats `networks` on an existing machine. */
export function assertNicPropertiesUnchanged(
	requested: NetworkInput[] | undefined,
	stored: NetworkConfig[],
	machine: string,
): void {
	(requested ?? []).forEach((input, i) => {
		const want = normalizeNetworkInput(input);
		if (want.speed === undefined && want.duplex === undefined && want.capture === undefined && !hasDhcpOptions(want) && want.address === undefined) return;
		const have = stored[i];
		const ether = `ether${i + 1}`;
		// Properties belong to the NIC at this position, so the transport there must be
		// the one requested too: otherwise reordered links could match position by
		// position while each link keeps its old values.
		if (have && !sameTransport(want.specifier, have.specifier)) {
			throw new QuickCHRError(
				"INVALID_NETWORK",
				`Machine "${machine}" already exists, and NIC speed, duplex, capture, DHCP and address options are set when a machine is created. ` +
				`${ether} is ${describeValue(have.specifier)}, not ${describeValue(want.specifier)}. ` +
				"Give the NICs in their stored order, or remove the machine and start it again.",
			);
		}
		const differs = (want.speed !== undefined && have?.speed !== want.speed) ||
			(want.duplex !== undefined && have?.duplex !== want.duplex) ||
			(want.capture !== undefined && !sameCapture(have?.capture, want.capture)) ||
			!dhcpOptionsMatch(want, have, i === 0) ||
			(want.address !== undefined && have?.staticAddress !== want.address);
		if (!differs) return;
		const current = have
			? `${have.speed !== undefined ? `speed=${have.speed}` : "no speed"}, ${have.duplex !== undefined ? `duplex=${have.duplex}` : "no duplex"}, ${describeCapture(have.capture)}, ${describeDhcpClient(have.dhcpClient)}, ${have.staticAddress !== undefined ? `address=${have.staticAddress}` : "no static address"}`
			: "no such NIC";
		throw new QuickCHRError(
			"INVALID_NETWORK",
			`Machine "${machine}" already exists, and NIC speed, duplex, capture, DHCP and address options are set when a machine is created. ` +
			`${ether} has ${current}. Remove the machine and start it again with the new values, or drop them from this start.`,
		);
	});
}

/** Whether a stored NIC already has what the request's DHCP options name (#258).
 *  Only the options given are compared. A user NIC on ether1 without a planned client
 *  still has RouterOS's own (distance 1, with a default route), so restating that is no
 *  change. A user NIC anywhere else has none, so `user,dhcp=on` there is a change. */
function dhcpOptionsMatch(want: NicDhcpOptions & { specifier: NetworkSpecifier }, have: NetworkConfig | undefined, isEther1: boolean): boolean {
	if (!hasDhcpOptions(want)) return true;
	if (!have) return false;
	const factoryClient = have.specifier === "user" && isEther1;
	const client = have.dhcpClient ?? (factoryClient ? { distance: 1, defaultRoute: true } : undefined);
	if (want.dhcp === false) return client === undefined;
	if (asksForDhcpClient(want) && client === undefined) return false;
	if (want.routeDistance !== undefined && client?.distance !== want.routeDistance) return false;
	if (want.defaultRoute !== undefined && client?.defaultRoute !== want.defaultRoute) return false;
	return true;
}

/** Parse a user-provided network specifier string into a `NetworkSpecifier`.
 *  The base form only: comma options belong to {@link parseNetworkInput}. */
export function parseNetworkSpecifier(input: string): NetworkSpecifier {
	const trimmed = input.trim();
	if (!trimmed) {
		throw new QuickCHRError("INVALID_NETWORK", "Empty network specifier");
	}
	// A comma is QEMU's own option separator, so it can never be part of a name or
	// iface; reaching here with one means options were given to the base parser.
	if (trimmed.includes(",")) {
		throw new QuickCHRError(
			"INVALID_NETWORK",
			`Network specifier "${trimmed}" contains a comma. Options such as speed and duplex go after the base specifier, e.g. socket::link,speed=10000,duplex=full.`,
		);
	}

	// Exact literal matches
	switch (trimmed) {
		case "user":
			return "user";
		case "shared":
		case "auto":
			return "shared";
		case "vmnet-shared":
			return "vmnet-shared";
		case "wifi":
			return { type: "bridged", iface: "wifi" };
		case "ethernet":
			return { type: "bridged", iface: "ethernet" };
	}

	// bridged:<iface>
	if (trimmed.startsWith("bridged:")) {
		const iface = trimmed.slice("bridged:".length);
		if (!iface) {
			throw new QuickCHRError(
				"INVALID_NETWORK",
				"bridged: requires an interface name (e.g. bridged:en0)",
			);
		}
		return { type: "bridged", iface };
	}

	// vmnet-bridged:<iface>
	if (trimmed.startsWith("vmnet-bridged:")) {
		const iface = trimmed.slice("vmnet-bridged:".length);
		if (!iface) {
			throw new QuickCHRError(
				"INVALID_NETWORK",
				"vmnet-bridged: requires an interface name (e.g. vmnet-bridged:en0)",
			);
		}
		return { type: "vmnet-bridged", iface };
	}

	// tap:<ifname>
	if (trimmed.startsWith("tap:")) {
		const ifname = trimmed.slice("tap:".length);
		if (!ifname) {
			throw new QuickCHRError(
				"INVALID_NETWORK",
				"tap: requires an interface name (e.g. tap:tap-chr0)",
			);
		}
		return { type: "tap", ifname };
	}

	// socket:<subtype>:<arg>
	if (trimmed.startsWith("socket:")) {
		return parseSocketSpecifier(trimmed);
	}

	throw new QuickCHRError(
		"INVALID_NETWORK",
		`Unknown network specifier: "${trimmed}"`,
	);
}

function parseSocketSpecifier(input: string): NetworkSpecifier {
	// socket::name → named socket
	if (input.startsWith("socket::")) {
		const name = input.slice("socket::".length);
		if (!name) {
			throw new QuickCHRError(
				"INVALID_NETWORK",
				"socket:: requires a link name (e.g. socket::mylink)",
			);
		}
		// start() auto-creates a registry entry (and a networks/<name>.json file) for an
		// unknown name, so the specifier is the other door into createNamedSocket().
		assertValidResourceName(name, "named socket");
		return { type: "socket", name };
	}

	const parts = input.split(":");
	const subtype = parts[1];

	if (subtype === "listen" || subtype === "connect") {
		const port = Number(parts[2]);
		if (parts.length !== 3 || !parts[2] || !Number.isInteger(port) || port < 1 || port > 65535) {
			throw new QuickCHRError(
				"INVALID_NETWORK",
				`socket:${subtype}: requires a valid port number (1–65535)`,
			);
		}
		return { type: `socket-${subtype}`, port };
	}

	if (subtype === "mcast") {
		// socket:mcast:<group>:<port>
		const group = parts[2];
		const port = Number(parts[3]);
		if (
			parts.length !== 4 ||
			!group ||
			!parts[3] ||
			!Number.isInteger(port) ||
			port < 1 ||
			port > 65535
		) {
			throw new QuickCHRError(
				"INVALID_NETWORK",
				"socket:mcast requires group and port (e.g. socket:mcast:230.0.0.1:4001)",
			);
		}
		return { type: "socket-mcast", group, port };
	}

	throw new QuickCHRError(
		"INVALID_NETWORK",
		`Unknown socket subtype: "${subtype}" in "${input}"`,
	);
}

/** Build default `NetworkConfig[]` from `StartOptions.networks` or legacy `network`. */
export function resolveStartNetworks(
	networks?: NetworkInput[],
	legacyNetwork?: NetworkMode,
): NetworkConfig[] {
	// An explicit empty array means no NICs (`--no-network`); only `undefined` takes
	// the default (#287).
	if (networks) {
		const entries = networks.map(normalizeNetworkInput);
		// The first-boot DHCP plan (#258) is fixed here, where the machine is created,
		// and persisted like the MAC. The options it came from are not stored.
		const plan = planDhcpClients(entries);
		// Static addresses (#448) likewise: fixed at creation, persisted on the NIC.
		const addresses = planStaticAddresses(entries);
		return entries.map(({ specifier, dhcp: _dhcp, routeDistance: _distance, defaultRoute: _route, address: _address, ...props }, i) => {
			const dhcpClient = plan[i];
			const staticAddress = addresses[i];
			return {
				specifier,
				id: `net${i}`,
				...props,
				...(dhcpClient ? { dhcpClient } : {}),
				...(staticAddress !== undefined ? { staticAddress } : {}),
			};
		});
	}
	if (legacyNetwork) {
		return networkModeToConfigs(legacyNetwork);
	}
	return [{ specifier: "user", id: "net0" }];
}

/** Derive a stable MAC for one NIC of one machine.
 *
 * QEMU's default is `52:54:00:12:34:56` incremented per NIC **within** a guest, so
 * NIC index *N* holds the same address in *every* guest. Harmless while machines
 * only have `user` NICs (separate SLIRP namespaces), fatal the moment two share an
 * L2 segment — a named socket, a listen/connect pair, a TAP, or a RouterOS bridge
 * on a hub VM. Forwarding then breaks in ways that look like a RouterOS or overlay
 * defect rather than a launcher one (#154).
 *
 * The first octet is `0x02`: locally administered (bit 1 set) and unicast (bit 0
 * clear), so these never collide with a vendor-assigned address. The remaining five
 * octets come from a SHA-256 of the machine name, NIC index and `salt`, which makes
 * the address reproducible for a given name instead of random per boot — the same
 * lab rebuilt under the same names presents the same addresses.
 */
export function deriveMac(name: string, index: number, salt = 0): string {
	const digest = new Bun.CryptoHasher("sha256")
		.update(`${name}\u0000${index}\u0000${salt}`)
		.digest();
	// Five octets after the fixed `02`, so a NIC's address is 48 bits total.
	const octets = Array.from(digest.subarray(0, 5), (o) =>
		o.toString(16).padStart(2, "0"),
	);
	return ["02", ...octets].join(":");
}

/** Assign a MAC to every NIC that lacks one, avoiding `taken`.
 *
 * Mutates and returns `networks`. Idempotent: a NIC that already has a MAC keeps it,
 * so a machine's addresses are fixed at creation and survive restart, a re-resolve on
 * a different platform, and any later change to {@link deriveMac} itself.
 *
 * **Call this only where a machine is created.** Changing a MAC on a machine that has
 * already booted breaks it: RouterOS ties its persisted interface identity to the
 * address, so a new one orphans the `ether1` holding the DHCP client and the guest
 * comes up with no IP. Verified by A/B on a live CHR — see DESIGN.md, "NIC MAC
 * Addresses". Machines created before #154 keep QEMU's defaults and must be recreated.
 *
 * A SHA-256 collision across five octets is vanishingly unlikely, but `taken` makes
 * the guarantee structural rather than probabilistic — a duplicate here is the exact
 * silent-L2 failure this exists to prevent, so it is worth not leaving to odds.
 *
 * `taken` is a snapshot, so it is only complete if no other creation is choosing at
 * the same moment. Callers that create machines go through `claimNewMachine()` in
 * quickchr.ts, which holds the allocation lock across this call and the port choice
 * and adds in-flight creations' MACs to `taken` (#140). A new creation path must do
 * the same rather than call this with a bare `getUsedMacs()`.
 */
export function assignMacs(
	name: string,
	networks: NetworkConfig[],
	taken: ReadonlySet<string> = new Set(),
): NetworkConfig[] {
	const used = new Set(taken);
	for (const n of networks) {
		if (n.mac) used.add(n.mac);
	}
	networks.forEach((n, i) => {
		if (n.mac) return;
		let salt = 0;
		let mac = deriveMac(name, i, salt);
		while (used.has(mac)) {
			salt++;
			mac = deriveMac(name, i, salt);
		}
		used.add(mac);
		n.mac = mac;
	});
	return networks;
}

/** Returns true when at least one network uses QEMU user-mode (hostfwd) networking.
 *  Only user-mode networks forward localhost ports — shared/bridged/tap/socket networks
 *  assign a DHCP address that is not reachable from host localhost. */
export function hasUserModeNetwork(networks: NetworkConfig[]): boolean {
	return networks.some((n) => n.specifier === "user");
}

// ── Platform-aware network resolution ───────────────────────────────

export interface ResolutionContext {
	platform: PlatformInfo;
	socketVmnet?: SocketVmnetInfo | undefined;
	/** Machine being resolved. A named socket's endpoint role is per-machine, so the
	 *  resolver needs to know who is asking; absent for callers that only want the
	 *  shape of a specifier (dry runs, unit tests over the non-socket modes). */
	machine?: string;
	/** QEMU version string, when the caller knows it. `-netdev dgram` landed in 7.2;
	 *  an unknown version does not block, because refusing to run on a QEMU we merely
	 *  failed to parse is worse than the error the spawn would give. */
	qemuVersion?: string | undefined;
}

/** Interface every quickchr multicast link joins and sends on (#409). */
export const MCAST_LOCALADDR = "127.0.0.1";

/** The `-netdev` value for a UDP multicast link, confined to loopback.
 *
 *  Without `localaddr=`, QEMU's `net_socket_mcast_create()` joins the group with
 *  `INADDR_ANY` and sets no `IP_MULTICAST_IF`, so the kernel puts the link on the host's
 *  default multicast interface — the LAN NIC. That leaks the segment to anyone on the LAN
 *  using the same group, and on Linux the looped-back frames can meet the host firewall as
 *  inbound traffic and vanish (#409). `localaddr=127.0.0.1` sets both the membership
 *  interface and `IP_MULTICAST_IF` to loopback. There is no knob: a segment that should
 *  reach other hosts is a bridge or a `--qemu-arg` netdev, not a named socket.
 *
 *  It confines the join and the send, not the receive. Linux delivers a group to every
 *  socket bound to it from any interface where *some* local socket joined it
 *  (`IP_MULTICAST_ALL`, default on, which QEMU does not clear) — so a QEMU from an older
 *  quickchr still running on the same group, joined on the NIC, lets LAN frames in.
 *
 *  `endpoint` is `<group>:<port>`. */
export function mcastNetdev(id: string, endpoint: string): string {
	return `socket,id=${id},mcast=${endpoint},localaddr=${MCAST_LOCALADDR}`;
}

/** `-device` for one NIC — the **only** place a NIC device is emitted.
 *
 *  Takes the whole {@link NetworkConfig} rather than an id so a caller physically
 *  cannot emit a NIC without its MAC. `qemu.ts`'s fallback path builds its own
 *  `-netdev` strings but shares this, so both paths carry the address; every guest
 *  would otherwise get QEMU's default `52:54:00:12:34:56` sequence and two machines
 *  bridged onto one L2 segment would collide (#154). */
export function deviceArgs(config: NetworkConfig): string[] {
	const mac = config.mac ? `,mac=${config.mac}` : "";
	// Per-device, so these beat a `-global virtio-net-pci.speed=` in qemuArgs; a NIC
	// with neither set emits exactly the pre-#335 argv and still takes any -global.
	const speed = config.speed !== undefined ? `,speed=${config.speed}` : "";
	const duplex = config.duplex !== undefined ? `,duplex=${config.duplex}` : "";
	return ["-device", `virtio-net-pci,netdev=${config.id}${mac}${speed}${duplex}`];
}

function resolveUser(
	config: NetworkConfig,
	hostfwd: string,
): ResolvedNetwork {
	const netdevValue = hostfwd
		? `user,id=${config.id},${hostfwd}`
		: `user,id=${config.id}`;
	return {
		qemuNetdevArgs: [
			"-netdev", netdevValue,
			...deviceArgs(config),
		],
	};
}

/** With no socket_vmnet socket, `shared`/`bridged:` fall back to QEMU's native vmnet,
 *  which needs QEMU itself to run as root: every vmnet mode does (DESIGN.md, #256). As
 *  any other user that boot can only fail inside QEMU, so refuse here and name the
 *  one-sudo fix instead. Running quickchr as root keeps the native path. */
function requireRootForNativeVmnet(specifier: string): void {
	if (process.getuid?.() === 0) return;
	throw new QuickCHRError(
		"NETWORK_UNAVAILABLE",
		`No socket_vmnet daemon serves ${specifier}, and without one QEMU would need to run as root.`,
		`Create the network once (one sudo step): quickchr networks create ${specifier}`,
	);
}

function resolveShared(
	config: NetworkConfig,
	ctx: ResolutionContext,
): ResolvedNetwork {
	if (ctx.platform.os === "darwin") {
		const svn = ctx.socketVmnet ?? ctx.platform.socketVmnet;
		// Whether the daemon behind the socket is up is checked by a real connect just
		// before spawn (`assertSocketVmnetReachable`), not here.
		if (svn?.sharedSocket) {
			return {
				qemuNetdevArgs: [
					"-netdev", socketVmnetNetdev(config.id, svn.sharedSocket, ctx.qemuVersion),
					...deviceArgs(config),
				],
				socketVmnetPath: svn.sharedSocket,
			};
		}
		requireRootForNativeVmnet("shared");
		return {
			qemuNetdevArgs: [
				"-netdev", `vmnet-shared,id=${config.id}`,
				...deviceArgs(config),
			],
			downgraded: {
				from: "shared (socket_vmnet)",
				reason: "Requires root — socket_vmnet not available",
			},
		};
	}
	throw new QuickCHRError(
		"NETWORK_UNAVAILABLE",
		`"shared" network is not yet supported on ${ctx.platform.os} (TAP support planned)`,
	);
}

function resolveVmnetShared(
	config: NetworkConfig,
	ctx: ResolutionContext,
): ResolvedNetwork {
	if (ctx.platform.os !== "darwin") {
		throw new QuickCHRError(
			"NETWORK_UNAVAILABLE",
			"vmnet-shared is macOS only",
		);
	}
	return {
		qemuNetdevArgs: [
			"-netdev", `vmnet-shared,id=${config.id}`,
			...deviceArgs(config),
		],
	};
}

function resolveBridged(
	config: NetworkConfig,
	iface: string,
	ctx: ResolutionContext,
): ResolvedNetwork {
	if (ctx.platform.os === "darwin") {
		const resolved = resolveInterfaceAlias(iface);
		const svn = ctx.socketVmnet ?? ctx.platform.socketVmnet;
		const bridgeSocket = svn?.bridgedSockets[resolved];
		if (bridgeSocket) {
			return {
				qemuNetdevArgs: [
					"-netdev", socketVmnetNetdev(config.id, bridgeSocket, ctx.qemuVersion),
					...deviceArgs(config),
				],
				socketVmnetPath: bridgeSocket,
			};
		}
		requireRootForNativeVmnet(`bridged:${resolved}`);
		return {
			qemuNetdevArgs: [
				"-netdev", `vmnet-bridged,id=${config.id},ifname=${resolved}`,
				...deviceArgs(config),
			],
			downgraded: {
				from: `bridged:${iface} (socket_vmnet)`,
				reason: "Requires root — socket_vmnet not available",
			},
		};
	}
	throw new QuickCHRError(
		"NETWORK_UNAVAILABLE",
		`"bridged" network is not yet supported on ${ctx.platform.os} (TAP bridge support planned)`,
	);
}

function resolveVmnetBridged(
	config: NetworkConfig,
	iface: string,
	ctx: ResolutionContext,
): ResolvedNetwork {
	if (ctx.platform.os !== "darwin") {
		throw new QuickCHRError(
			"NETWORK_UNAVAILABLE",
			"vmnet-bridged is macOS only",
		);
	}
	return {
		qemuNetdevArgs: [
			"-netdev", `vmnet-bridged,id=${config.id},ifname=${iface}`,
			...deviceArgs(config),
		],
	};
}

/** One-line description of the transport a named socket resolved to, for the line
 *  `start` prints and for `list`/`info`. The acceptance bar for #158's visibility
 *  work is that nothing about a named socket requires opening a file under the data
 *  dir, and this is what makes that true. */
export function describeSocketTransport(entry: SocketEntry, slot?: number): string {
	switch (entry.mode) {
		case "mcast":
			return `UDP multicast ${entry.mcastGroup}:${entry.port} on loopback (N-way)`;
		case "listen-connect":
			if (slot === undefined) return `TCP pair on 127.0.0.1:${entry.port}`;
			return slot === 0
				? `TCP 127.0.0.1:${entry.port} (listening)`
				: `TCP 127.0.0.1:${entry.port} (connecting)`;
		case "dgram": {
			// Unoccupied: name the pair once rather than printing the directory twice.
			if (slot === undefined) {
				return `unix datagram ${socketEndpointPath(entry.name, 0).replace(/\.0\.sock$/, ".{0,1}.sock")}`;
			}
			const peer = slot === 0 ? 1 : 0;
			return `unix datagram ${socketEndpointPath(entry.name, slot)} -> ${socketEndpointPath(entry.name, peer)}`;
		}
	}
}

/** True when a QEMU version string is at least `major.minor`. */
function qemuAtLeast(version: string, major: number, minor: number): boolean {
	const [vMajor = 0, vMinor = 0] = version.split(".").map((p) => Number.parseInt(p, 10) || 0);
	return vMajor > major || (vMajor === major && vMinor >= minor);
}

/** `-netdev dgram` was added in QEMU 7.2. */
export function qemuSupportsDgram(version: string): boolean {
	return qemuAtLeast(version, 7, 2);
}

/** How long QEMU waits between attempts to re-attach a socket_vmnet stream. */
export const SOCKET_VMNET_RECONNECT_MS = 1000;

/** `-netdev stream` value that attaches one NIC to a socket_vmnet daemon socket.
 *
 *  QEMU (7.2+) connects to the socket itself, so there is no `socket_vmnet_client`
 *  wrapper, no fd passing, and any number of socket_vmnet NICs per VM. With
 *  `reconnect-ms` (9.2+; the older seconds-based `reconnect` is removed in current
 *  QEMU) a NIC re-attaches when the daemon restarts, without restarting the VM. An
 *  unknown version gets the plain form: refusing to run on a QEMU whose version we
 *  failed to parse is worse than losing reconnection. */
export function socketVmnetNetdev(id: string, socketPath: string, qemuVersion?: string): string {
	if (qemuVersion && !qemuAtLeast(qemuVersion, 7, 2)) {
		throw new QuickCHRError(
			"NETWORK_UNAVAILABLE",
			`socket_vmnet networks attach with -netdev stream, which needs QEMU 7.2 or newer (found ${qemuVersion}).`,
			"Upgrade QEMU (brew upgrade qemu).",
		);
	}
	const base = `stream,id=${id},server=off,addr.type=unix,addr.path=${socketPath}`;
	return qemuVersion && qemuAtLeast(qemuVersion, 9, 2)
		? `${base},reconnect-ms=${SOCKET_VMNET_RECONNECT_MS}`
		: base;
}

/** How long a launch waits for a socket_vmnet daemon to accept a probe connection. */
export const SOCKET_VMNET_PROBE_TIMEOUT_MS = 2000;

/** Connect once to a unix socket. Resolves `undefined` on success, else the error code. */
function probeUnixSocket(path: string, timeoutMs: number): Promise<string | undefined> {
	return new Promise((resolve) => {
		const socket = createConnection(path);
		const finish = (code?: string) => {
			clearTimeout(timer);
			socket.destroy();
			resolve(code);
		};
		const timer = setTimeout(() => finish("ETIMEDOUT"), timeoutMs);
		socket.once("connect", () => finish(undefined));
		socket.once("error", (err: Error & { code?: string }) => finish(err.code ?? "UNKNOWN"));
	});
}

/** Connect once to a socket_vmnet socket and say what answered. This is the only
 *  liveness check for socket_vmnet: `start`, `doctor`, `networks` and the wizard all
 *  use it. A socket file outlives its daemon, and a process-table check (`pgrep`)
 *  is satisfied by any other socket_vmnet on the host (#262). */
export async function probeSocketVmnet(
	path: string,
	timeoutMs = SOCKET_VMNET_PROBE_TIMEOUT_MS,
): Promise<SocketVmnetProbe> {
	const code = await probeUnixSocket(path, timeoutMs);
	if (code === undefined) return { state: "accepting" };
	if (code === "ENOENT") return { state: "missing", code };
	if (code === "EACCES" || code === "EPERM") return { state: "denied", code };
	if (code === "ETIMEDOUT") return { state: "timeout", code };
	return { state: "refused", code };
}

/** One line for a probed socket, for `doctor`, `networks` and the wizard. */
export function describeSocketVmnetProbe(probe: SocketVmnetProbe): string {
	switch (probe.state) {
		case "accepting":
			return "accepting connections";
		case "missing":
			return "socket file gone";
		case "refused":
			return `stale socket, no daemon listening (${probe.code})`;
		case "denied":
			return `not permitted (${probe.code}): the daemon's --socket-group must include your user`;
		case "timeout":
			return "daemon not answering";
	}
}

/** Every socket_vmnet socket detection found, each probed, labeled with the
 *  specifier that attaches to it (`shared`, `bridged:<iface>`). */
export async function probeSocketVmnetSockets(
	info: SocketVmnetInfo,
	timeoutMs = SOCKET_VMNET_PROBE_TIMEOUT_MS,
): Promise<Array<{ specifier: string; path: string; probe: SocketVmnetProbe }>> {
	const sockets = [
		...(info.sharedSocket ? [{ specifier: "shared", path: info.sharedSocket }] : []),
		...Object.entries(info.bridgedSockets).map(([iface, path]) => ({ specifier: `bridged:${iface}`, path })),
	];
	return Promise.all(sockets.map(async (s) => ({ ...s, probe: await probeSocketVmnet(s.path, timeoutMs) })));
}

/** The specifier of the network that resolved to `path`, as `networks create` takes it. */
function socketVmnetSpecifier(networks: NetworkConfig[], path: string): string {
	const spec = networks.find((n) => n.resolved?.socketVmnetPath === path)?.specifier;
	if (typeof spec === "object" && spec.type === "bridged") return `bridged:${spec.iface}`;
	return "shared";
}

/** Refuse a launch whose socket_vmnet sockets do not accept a connection.
 *
 *  The `socket_vmnet_client` wrapper used to fail the spawn when its `connect()` failed.
 *  QEMU's `-netdev stream` client does not: against a dead socket it keeps running with
 *  the link down. A stale socket (the file outlives its daemon) or a socket the user may
 *  not open would then boot a machine whose requested network never attached, while a
 *  user-mode management NIC makes the boot look healthy. So each requested socket gets
 *  one real connect before QEMU spawns.
 *
 *  This proves the daemon was accepting a moment before spawn; it does not promise
 *  QEMU's own attach. A daemon that dies in between is the same case as a daemon restart
 *  later: QEMU 9.2+ re-attaches (`reconnect-ms`), older QEMU stays link-down. */
export async function assertSocketVmnetReachable(
	networks: NetworkConfig[],
	timeoutMs = SOCKET_VMNET_PROBE_TIMEOUT_MS,
): Promise<void> {
	const paths = [...new Set(networks.flatMap((n) => n.resolved?.socketVmnetPath ?? []))];
	for (const path of paths) {
		const probe = await probeSocketVmnet(path, timeoutMs);
		// `networks status/restart` only know quickchr's own services; a Homebrew or lima
		// socket belongs to whatever installed it. Each hint names the network, so it is a
		// command the user can run as printed.
		const managed = managedSocketSpecifier(path);
		const fix = managed
			? `Check it with: quickchr networks status ${managed}   (restart it with: quickchr networks restart ${managed}, needs sudo)`
			: `This socket is not a quickchr-managed network: restart the service that owns it (Homebrew: sudo brew services restart socket_vmnet), or create a managed one with: quickchr networks create ${socketVmnetSpecifier(networks, path)}`;
		switch (probe.state) {
			case "accepting":
				continue;
			case "denied":
				throw new QuickCHRError(
					"NETWORK_UNAVAILABLE",
					`Not permitted to connect to socket_vmnet socket ${path} (${probe.code})`,
					"The daemon's --socket-group (socket_vmnet default: staff) must include your user.",
				);
			case "missing":
				throw new QuickCHRError(
					"NETWORK_UNAVAILABLE",
					`socket_vmnet socket ${path} does not exist`,
					fix,
				);
			case "timeout":
				throw new QuickCHRError(
					"NETWORK_UNAVAILABLE",
					`socket_vmnet socket ${path} did not accept a connection within ${timeoutMs} ms`,
					fix,
				);
			case "refused":
				throw new QuickCHRError(
					"NETWORK_UNAVAILABLE",
					`socket_vmnet socket ${path} refused the connection (${probe.code}): the socket file is stale, its daemon is not running`,
					fix,
				);
		}
	}
}

function resolveSocketNamed(
	config: NetworkConfig,
	name: string,
	ctx: ResolutionContext,
): ResolvedNetwork {
	// The registry's spelling (#417): machines on `socket::LAB` and `socket::lab` share one
	// link, so the endpoint paths below must come from the link, not from this machine's
	// spelling of it.
	const link = resolveSocketName(name);
	const entry = getNamedSocket(link);
	if (!entry) {
		throw new QuickCHRError(
			"NETWORK_UNAVAILABLE",
			`Named socket "${name}" not found — create it first with 'quickchr networks sockets create ${name}'`,
		);
	}
	if (entry.mode === "mcast") {
		refuseMcastOnWindows(ctx.platform.os, `Named socket "${name}" is a UDP multicast link`, mcastNamedFix(name));
		return {
			qemuNetdevArgs: [
				"-netdev", mcastNetdev(config.id, `${entry.mcastGroup}:${entry.port}`),
				...deviceArgs(config),
			],
		};
	}

	// Two-member modes carry a role. It comes from the persisted slot, claimed when the
	// machine joined, so a listener that stops and restarts comes back as the listener
	// instead of silently demoting itself to a second connector.
	const slot = ctx.machine ? getSocketSlot(entry, ctx.machine) : undefined;
	if (slot === undefined) {
		const held = entry.endpoints?.filter((m): m is string => m !== null) ?? [];
		const who = held.length > 0 ? held.join(" and ") : "no machine";
		throw new QuickCHRError(
			"NETWORK_UNAVAILABLE",
			ctx.machine
				? `Machine "${ctx.machine}" holds no endpoint on named socket "${name}" — it is a ${entry.mode} link, and its two ends are held by ${who}.`
				: `Named socket "${name}" is a ${entry.mode} link, so resolving it needs the machine's name (its endpoint role is per-machine). Pass 'machine' in the resolution context.`,
		);
	}

	if (entry.mode === "dgram") {
		// Windows first: it cannot have this transport at any QEMU version.
		if (ctx.platform.os === "win32") {
			throw new QuickCHRError(
				"NETWORK_UNAVAILABLE",
				`Named socket "${name}" is a unix-datagram link, which Windows cannot provide (AF_UNIX has no SOCK_DGRAM). ` +
				`Recreate it with 'quickchr networks sockets create ${name} --mode listen-connect'.`,
			);
		}
		if (ctx.qemuVersion && !qemuSupportsDgram(ctx.qemuVersion)) {
			throw new QuickCHRError(
				"NETWORK_UNAVAILABLE",
				`Named socket "${name}" is a unix-datagram link, which needs QEMU 7.2 or newer (found ${ctx.qemuVersion}). ` +
				`Upgrade QEMU, or recreate the socket with 'quickchr networks sockets create ${name} --mode listen-connect'.`,
			);
		}
		const local = socketEndpointPath(link, slot);
		const remote = socketEndpointPath(link, slot === 0 ? 1 : 0);
		return {
			qemuNetdevArgs: [
				"-netdev",
				`dgram,id=${config.id},local.type=unix,local.path=${local},remote.type=unix,remote.path=${remote}`,
				...deviceArgs(config),
			],
		};
	}

	if (entry.port === undefined) {
		throw new QuickCHRError(
			"NETWORK_UNAVAILABLE",
			`Named socket "${name}" is a listen-connect link with no port in its record. ` +
			`Recreate it with 'quickchr networks sockets remove ${name}' and 'quickchr networks sockets create ${name} --mode listen-connect'.`,
		);
	}
	const streamListener = slot === 0 && listenConnectBackend(ctx.qemuVersion) !== "legacy";
	return {
		qemuNetdevArgs: [
			"-netdev", listenConnectNetdev(config.id, entry.port, slot, ctx.qemuVersion),
			...deviceArgs(config),
		],
		...(streamListener
			? { streamListen: { link, port: entry.port, reportsListening: qemuAtLeast(ctx.qemuVersion ?? "0", 9, 0) } }
			: {}),
	};
}

function streamListenerInUse(link: string, port: number, detail: string): QuickCHRError {
	return new QuickCHRError(
		"NETWORK_UNAVAILABLE",
		`Named socket "${link}" listens on 127.0.0.1:${port}, and that port is in use (${detail}).`,
		streamListenerHint(link, port),
	);
}

function streamListenerHint(link: string, port: number): string {
	return `Stop whatever holds port ${port}, or recreate the link on a free port: ` +
		`quickchr networks sockets remove ${link}, then quickchr networks sockets create ${link} --mode listen-connect --port <free port>.`;
}

/** Why 127.0.0.1:`port` can't be bound by this process right now (an error code such as
 *  `EADDRINUSE`), or undefined when it can. */
export function loopbackPortBindProblem(port: number): string | undefined {
	try {
		const probe = Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } });
		probe.stop(true);
		return undefined;
	} catch (e) {
		return (e as { code?: string }).code ?? (e as Error).message;
	}
}

/** Refuse a launch whose stream listener's port can't be bound right now (#356).
 *
 *  The legacy `socket,listen=` made QEMU exit at startup on a port in use; a stream
 *  listener starts, records the failure in `info network`, and later crashes QEMU (see
 *  {@link streamListenerExitFailure}). This is the pre-spawn half: it covers foreground
 *  launches too, where nothing can be checked after the spawn. A port taken between this
 *  check and QEMU's bind is caught after the spawn, by `spawnCheckedQemu()`. */
export function assertStreamListenPortsFree(networks: NetworkConfig[]): void {
	for (const net of networks) {
		const listen = net.resolved?.streamListen;
		if (!listen) continue;
		const problem = loopbackPortBindProblem(listen.port);
		if (problem) throw streamListenerInUse(listen.link, listen.port, problem);
	}
}

/** What `info network` says about one stream listener (#356), from QEMU's
 *  `net/stream.c`, which changed its status text in 9.0:
 *
 *  - `failed`: `error: <detail>` (9.0+) or `connection error` (8.x).
 *  - `pending`: on 9.0+, `initializing` (the asynchronous bind hasn't finished) or no line
 *    for the netdev yet. On 8.x only a missing line: 8.x prints an empty status both
 *    while binding and once bound with no peer, so an empty status counts as bound.
 *    spawnQemu()'s early-exit wait comes first, which in practice outlasts the bind.
 *  - `listening`: `listening`, or any other settled status, such as a connected peer's
 *    address. */
export interface StreamListenerState {
	net: NetworkConfig;
	state: "listening" | "failed" | "pending";
	detail: string;
}

export function streamListenerStates(infoNetwork: string, networks: NetworkConfig[]): StreamListenerState[] {
	const states: StreamListenerState[] = [];
	for (const net of networks) {
		if (!net.resolved?.streamListen) continue;
		const id = net.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		const line = infoNetwork.match(new RegExp(`(?:^|[\\s\\\\])${id}: index=\\d+,type=stream(?:,(.*))?$`, "m"));
		const status = line ? (line[1] ?? "").trim() : undefined;
		const modern = net.resolved.streamListen.reportsListening;
		if (status === undefined || (modern && (status === "" || status === "initializing"))) {
			states.push({ net, state: "pending", detail: status || "no status yet" });
		} else if (status.startsWith("error:")) {
			states.push({ net, state: "failed", detail: status.slice("error:".length).trim() });
		} else if (status === "connection error") {
			states.push({ net, state: "failed", detail: status });
		} else {
			states.push({ net, state: "listening", detail: status || "no status (QEMU 8.x: bound, no peer yet)" });
		}
	}
	return states;
}

/** The launch error for a stream listener that failed, or never settled, after spawn. */
export function streamListenerFailure(listener: StreamListenerState): QuickCHRError {
	const listen = listener.net.resolved?.streamListen;
	const link = listen?.link ?? listener.net.id;
	const port = listen?.port ?? 0;
	const what = listener.state === "failed"
		? `QEMU could not listen on 127.0.0.1:${port} (${listener.detail})`
		: `QEMU did not confirm it is listening on 127.0.0.1:${port} (last status: ${listener.detail})`;
	return new QuickCHRError(
		"NETWORK_UNAVAILABLE",
		`Named socket "${link}": ${what}. The port is most likely in use.`,
		streamListenerHint(link, port),
	);
}

/** The launch error for a QEMU that exited before its stream listeners were confirmed
 *  bound (#356). `exit` says how it ended ("killed by SIGSEGV"); `logTail` is what this
 *  spawn wrote to `qemu.log`, if anything.
 *
 *  A stream listener whose bind failed is a crash waiting to happen, on every QEMU from
 *  8.0 through 11.1 and master: `net_stream_server_listening()` records the error and
 *  returns before marking the NIC's link down, so the first frame the guest (or its
 *  firmware) transmits on that NIC reaches `qio_channel_writev()` with no channel, and
 *  QEMU segfaults, writing nothing to `qemu.log`. When that happens before quickchr reads
 *  `info network`, the port is probed again here: QEMU is gone, so a port in use now is
 *  held by something else, which is why QEMU could not listen. */
export function streamListenerExitFailure(networks: NetworkConfig[], exit: string, logTail?: string): QuickCHRError {
	const log = logTail?.trim() ? ` qemu.log: ${logTail.trim()}` : "";
	for (const net of networks) {
		const listen = net.resolved?.streamListen;
		if (!listen) continue;
		const problem = loopbackPortBindProblem(listen.port);
		if (!problem) continue;
		return new QuickCHRError(
			"NETWORK_UNAVAILABLE",
			`Named socket "${listen.link}": QEMU could not listen on 127.0.0.1:${listen.port} ` +
			`(the port is in use: ${problem}), and then QEMU ${exit} — QEMU crashes when a guest sends on a stream listener whose bind failed.${log}`,
			streamListenerHint(listen.link, listen.port),
		);
	}
	const listen = networks.find((n) => n.resolved?.streamListen)?.resolved?.streamListen;
	return new QuickCHRError(
		"SPAWN_FAILED",
		`QEMU ${exit} before quickchr could confirm that named socket "${listen?.link}" is listening on 127.0.0.1:${listen?.port}.${log}`,
		"Check qemu.log in the machine directory, then start the machine again.",
	);
}

/** How long a `listen-connect` connector waits between attempts to reach its listener. */
export const LISTEN_CONNECT_RECONNECT_MS = 200;

/** Which QEMU netdev a named `listen-connect` link uses, by QEMU version (#356).
 *
 *  - `stream-ms`: QEMU 9.2+, a `-netdev stream` pair whose connector retries with
 *    `reconnect-ms`.
 *  - `stream-s`: QEMU 8.0–9.1, the same pair with the seconds-based `reconnect`
 *    (QEMU 10.2 removed it; 9.2 added `reconnect-ms`).
 *  - `legacy`: QEMU 7.2 (its stream netdev can't reconnect), anything older, and a
 *    version quickchr couldn't read. `socket,listen=` / `socket,connect=`: a connector
 *    never retries, so the listener must be up first and must not restart under it.
 *
 *  Only the netdev changes. The persisted mode stays `listen-connect`, and peers built
 *  by an older quickchr keep working: a stream connector reattaches to a legacy
 *  listener too (test/lab/tcp-pair-recovery). */
export type ListenConnectBackend = "stream-ms" | "stream-s" | "legacy";

export function listenConnectBackend(qemuVersion: string | undefined): ListenConnectBackend {
	if (!qemuVersion || !/^\d+\.\d+/.test(qemuVersion)) return "legacy";
	if (qemuAtLeast(qemuVersion, 9, 2)) return "stream-ms";
	if (qemuAtLeast(qemuVersion, 8, 0)) return "stream-s";
	return "legacy";
}

/** `-netdev` value for one end of a named `listen-connect` link. Slot 0 listens, slot 1
 *  connects; both ends use loopback only (#355). */
export function listenConnectNetdev(id: string, port: number, slot: number, qemuVersion: string | undefined): string {
	const backend = listenConnectBackend(qemuVersion);
	if (backend === "legacy") {
		return slot === 0
			? `socket,id=${id},listen=127.0.0.1:${port}`
			: `socket,id=${id},connect=127.0.0.1:${port}`;
	}
	const base = `stream,id=${id},server=${slot === 0 ? "on" : "off"},addr.type=inet,addr.host=127.0.0.1,addr.port=${port}`;
	if (slot === 0) return base;
	return backend === "stream-ms"
		? `${base},reconnect-ms=${LISTEN_CONNECT_RECONNECT_MS}`
		: `${base},reconnect=${Math.max(1, Math.ceil(LISTEN_CONNECT_RECONNECT_MS / 1000))}`;
}

function resolveSocketListen(
	config: NetworkConfig,
	port: number,
): ResolvedNetwork {
	return {
		qemuNetdevArgs: [
			"-netdev", `socket,id=${config.id},listen=127.0.0.1:${port}`,
			...deviceArgs(config),
		],
	};
}

function resolveSocketConnect(
	config: NetworkConfig,
	port: number,
): ResolvedNetwork {
	return {
		qemuNetdevArgs: [
			"-netdev", `socket,id=${config.id},connect=127.0.0.1:${port}`,
			...deviceArgs(config),
		],
	};
}

/** UDP multicast is refused on Windows before spawn, as `dgram` is (#344). See
 *  {@link MCAST_WINDOWS_REASON}. The bind QEMU fails on comes before `localaddr=` is
 *  read, so the loopback confinement (#409) cannot help, and no QEMU version is known to
 *  differ. At launch this is `NETWORK_UNAVAILABLE`; {@link assertNoMcastOnWindows}
 *  refuses the same thing as `INVALID_NETWORK` when a machine is created. Exported for
 *  qemu.ts's fallback netdev path. */
export function refuseMcastOnWindows(os: NodeJS.Platform, what: string, fix: string): void {
	if (os !== "win32") return;
	throw new QuickCHRError("NETWORK_UNAVAILABLE", `${what}. ${MCAST_WINDOWS_REASON}`, fix);
}

/** Refuse a new machine whose NICs include UDP multicast on Windows, before anything
 *  is written or downloaded (#344): a raw `socket:mcast:` NIC, or a named socket that
 *  already exists as an `mcast` link. An unknown named socket is left alone; `start()`
 *  creates it with the platform default. */
export function assertNoMcastOnWindows(networks: readonly NetworkConfig[], os: NodeJS.Platform = mcastHostPlatform()): void {
	if (os !== "win32") return;
	for (const { specifier: spec } of networks) {
		if (typeof spec !== "object" || spec === null) continue;
		if (spec.type === "socket-mcast") {
			throw new QuickCHRError(
				"INVALID_NETWORK",
				`socket:mcast:${spec.group}:${spec.port} is UDP multicast. ${MCAST_WINDOWS_REASON}`,
				MCAST_RAW_FIX,
			);
		}
		if (spec.type === "socket" && getNamedSocket(spec.name)?.mode === "mcast") {
			throw new QuickCHRError(
				"INVALID_NETWORK",
				`Named socket "${spec.name}" is a UDP multicast link. ${MCAST_WINDOWS_REASON}`,
				mcastNamedFix(spec.name),
			);
		}
	}
}

const MCAST_RAW_FIX =
	"For two machines use a listen-connect link: 'quickchr networks sockets create <name> --mode listen-connect', then 'socket::<name>'. An N-way segment needs a Linux host.";

function mcastNamedFix(name: string): string {
	return `For two machines, remove it and recreate it with 'quickchr networks sockets create ${name} --mode listen-connect'. An N-way segment needs a Linux host.`;
}

function resolveSocketMcast(
	config: NetworkConfig,
	group: string,
	port: number,
	ctx: ResolutionContext,
): ResolvedNetwork {
	refuseMcastOnWindows(ctx.platform.os, `socket:mcast:${group}:${port} is UDP multicast`, MCAST_RAW_FIX);
	return {
		qemuNetdevArgs: [
			"-netdev", mcastNetdev(config.id, `${group}:${port}`),
			...deviceArgs(config),
		],
	};
}

function resolveTap(
	config: NetworkConfig,
	ifname: string,
	ctx: ResolutionContext,
): ResolvedNetwork {
	if (ctx.platform.os !== "linux") {
		throw new QuickCHRError(
			"NETWORK_UNAVAILABLE",
			"TAP networking is Linux only",
		);
	}
	return {
		qemuNetdevArgs: [
			"-netdev", `tap,id=${config.id},ifname=${ifname},script=no,downscript=no`,
			...deviceArgs(config),
		],
	};
}

/** Resolve a single NetworkConfig's specifier into QEMU arguments for the current platform. */
export function resolveNetworkConfig(
	config: NetworkConfig,
	ctx: ResolutionContext,
	hostfwd = "",
): NetworkConfig {
	const spec = config.specifier;
	let resolved: ResolvedNetwork;

	if (spec === "user") {
		resolved = resolveUser(config, hostfwd);
	} else if (spec === "shared") {
		resolved = resolveShared(config, ctx);
	} else if (spec === "vmnet-shared") {
		resolved = resolveVmnetShared(config, ctx);
	} else if (typeof spec === "object") {
		switch (spec.type) {
			case "bridged":
				resolved = resolveBridged(config, spec.iface, ctx);
				break;
			case "vmnet-bridged":
				resolved = resolveVmnetBridged(config, spec.iface, ctx);
				break;
			case "socket":
				resolved = resolveSocketNamed(config, spec.name, ctx);
				break;
			case "socket-listen":
				resolved = resolveSocketListen(config, spec.port);
				break;
			case "socket-connect":
				resolved = resolveSocketConnect(config, spec.port);
				break;
			case "socket-mcast":
				resolved = resolveSocketMcast(config, spec.group, spec.port, ctx);
				break;
			case "tap":
				resolved = resolveTap(config, spec.ifname, ctx);
				break;
			default:
				throw new QuickCHRError(
					"INVALID_NETWORK",
					`Unknown network specifier type: ${(spec as { type: string }).type}`,
				);
		}
	} else {
		throw new QuickCHRError(
			"INVALID_NETWORK",
			`Unknown network specifier: ${String(spec)}`,
		);
	}

	return { ...config, resolved };
}

/** Resolve all network configs and check for conflicts. */
export function resolveAllNetworks(
	configs: NetworkConfig[],
	ctx: ResolutionContext,
	hostfwd = "",
): NetworkConfig[] {
	const resolved = configs.map((c) => resolveNetworkConfig(c, ctx, hostfwd));

	const userCount = configs.filter((c) => c.specifier === "user").length;
	if (userCount > 1) {
		throw new QuickCHRError(
			"INVALID_NETWORK",
			`Multiple user-mode NICs (${userCount}) — QEMU only supports one user-mode netdev reliably`,
		);
	}

	return resolved;
}
