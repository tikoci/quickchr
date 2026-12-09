/**
 * First-boot static IPv4 addresses on NICs (#448): the static counterpart of the
 * DHCP plan (#258, `dhcp-plan.ts` / `dhcp-client.ts`).
 *
 * `address=<ip>/<prefix>` on a NIC adds that address with `/ip/address/add` at first
 * boot. It adds **no** route or gateway: it is for links where routing is the user's
 * business (`socket::` links between CHRs, `tap`, lab segments).
 *
 * Decisions (maintainer, 2026-12-08, on #448):
 * 1. An address turns the NIC's automatic DHCP client off, as if `dhcp=off`. With an
 *    explicit `dhcp=on`, `route-distance=` or `default-route=` it is refused.
 * 2. Refused on the user NIC: SLiRP hands it 10.0.2.15 already.
 * 3. One address per NIC.
 * 4. IPv4 only.
 * 5. Overlapping subnets on two NICs of one machine are refused at creation.
 * 6. The option is named `address=`, RouterOS's own term.
 *
 * The address is written onto `NetworkConfig.staticAddress` at creation, like the MAC
 * and `dhcpClient`, and applied in the provisioning window only (`staticAddresses`
 * step); `clean()` replays it.
 */

import { userNicNotFirst } from "./dhcp-plan.ts";
import {
	defaultNicRestIo,
	ETHERNET_FIELD,
	MAX_CHANGES_PER_NIC,
	type NicRestIo,
	type NicStepLog,
	parseRows,
	type PlannedNicRef,
	REQUEST_TIMEOUT_MS,
	resolveInterfaces,
	runUntilSettled,
} from "./nic-rest.ts";
import type { NetworkConfig, NetworkSpecifier, NicProperties } from "./types.ts";
import { QuickCHRError } from "./types.ts";

/** Help text for the CLI's NIC option list. */
export const NIC_ADDRESS_OPTION_HELP = "address=<ipv4>/<prefix>";

/** QEMU user-mode networking's fixed subnet (the guest is 10.0.2.15, the host 10.0.2.2). */
const SLIRP_SUBNET = "10.0.2.0/24";

const OCTET = "(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])";
const CIDR_RE = new RegExp(`^${OCTET}\\.${OCTET}\\.${OCTET}\\.${OCTET}/(3[0-2]|[12]?[0-9])$`);

interface Cidr {
	ip: number;
	prefix: number;
}

function parseCidr(value: string): Cidr | undefined {
	const m = CIDR_RE.exec(value);
	if (!m) return undefined;
	const ip = ((Number(m[1]) << 24) | (Number(m[2]) << 16) | (Number(m[3]) << 8) | Number(m[4])) >>> 0;
	return { ip, prefix: Number(m[5]) };
}

function maskOf(prefix: number): number {
	return prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
}

function networkOf(c: Cidr, prefix = c.prefix): number {
	return (c.ip & maskOf(prefix)) >>> 0;
}

function formatIp(ip: number): string {
	return [ip >>> 24, (ip >>> 16) & 255, (ip >>> 8) & 255, ip & 255].join(".");
}

/** The subnet an address is on, e.g. `10.58.0.0/24` for `10.58.0.1/24`. */
export function subnetOf(address: string): string {
	const c = parseCidr(address);
	if (!c) return address;
	return `${formatIp(networkOf(c))}/${c.prefix}`;
}

/** True when an address would take user mode's management path: a host inside
 *  10.0.2.0/24, or a connected route as specific as that subnet or more inside it, which
 *  would tie with or outrank ether1's route for the hostfwd replies to 10.0.2.2. A
 *  broader prefix (`10.58.0.1/8`) only adds a less specific route, which loses to it. */
function conflictsWithSlirp(address: string): boolean {
	const c = parseCidr(address);
	const slirp = parseCidr(SLIRP_SUBNET) as Cidr;
	if (!c) return false;
	if (networkOf(c, slirp.prefix) === networkOf(slirp)) return true;
	return c.prefix >= slirp.prefix && subnetsOverlap(address, SLIRP_SUBNET);
}

/** True when two CIDRs share any address: compared at the shorter prefix. */
export function subnetsOverlap(a: string, b: string): boolean {
	const ca = parseCidr(a);
	const cb = parseCidr(b);
	if (!ca || !cb) return false;
	const prefix = Math.min(ca.prefix, cb.prefix);
	return networkOf(ca, prefix) === networkOf(cb, prefix);
}

/**
 * Validate one address value and return it in canonical form. IPv4 CIDR only, prefix
 * 1–32, a unicast host address (not 0.x, 127.x or 224.0.0.0 and up), and not the
 * network or broadcast address of its subnet. /31 and /32 have neither (RFC 3021).
 */
export function normalizeStaticAddress(value: unknown, where: string): string {
	const bad = (why: string) =>
		new QuickCHRError(
			"INVALID_NETWORK",
			`${where}: address ${why}`,
			"Give one IPv4 address with its prefix length, e.g. address=10.58.0.1/24. IPv6 is not supported.",
		);
	if (typeof value !== "string") throw bad(`must be a string like 10.58.0.1/24, got ${JSON.stringify(value)}`);
	const c = parseCidr(value);
	if (!c) throw bad(`must be an IPv4 address with a prefix length, like 10.58.0.1/24, got ${JSON.stringify(value)}`);
	if (c.prefix < 1) throw bad(`prefix must be 1 to 32, got /${c.prefix}`);
	const first = c.ip >>> 24;
	if (first === 0 || first === 127 || first >= 224) {
		throw bad(`${value} is not a unicast host address (0.0.0.0/8, 127.0.0.0/8 and 224.0.0.0 and up are refused)`);
	}
	if (c.prefix <= 30) {
		const host = c.ip & ~maskOf(c.prefix);
		const hostBits = (0xffffffff >>> c.prefix) >>> 0;
		if (host === 0) throw bad(`${value} is the network address of ${subnetOf(value)}, not a host on it`);
		if ((host >>> 0) === hostBits) throw bad(`${value} is the broadcast address of ${subnetOf(value)}, not a host on it`);
	}
	return value;
}

/** The DHCP and address options one NIC can carry, as far as `address=` cares. */
type NicAddressOptions = Pick<NicProperties, "address" | "dhcp" | "routeDistance" | "defaultRoute">;

/** Validate a NIC's `address` against the NIC and its DHCP options (#448 decisions
 *  1 and 2). Returns the canonical address, or `undefined` when none is given. */
export function assertNicAddressOptions(specifier: NetworkSpecifier, options: NicAddressOptions, where: string): string | undefined {
	if (options.address === undefined) return undefined;
	const address = normalizeStaticAddress(options.address, where);
	if (specifier === "user") {
		throw new QuickCHRError(
			"INVALID_NETWORK",
			`${where}: the user NIC cannot take address=. QEMU user mode gives it 10.0.2.15 by DHCP, and a second address there helps nothing.`,
			"Put address= on the NIC it belongs to, e.g. --add-network user --add-network socket::lab,address=10.58.0.1/24.",
		);
	}
	const conflict = options.dhcp === true
		? "dhcp=on"
		: options.routeDistance !== undefined
			? "route-distance"
			: options.defaultRoute !== undefined
				? "default-route"
				: undefined;
	if (conflict) {
		throw new QuickCHRError(
			"INVALID_NETWORK",
			`${where}: address= contradicts ${conflict}. A static address is the NIC's only addressing: it turns the NIC's DHCP client off. Drop one of them.`,
		);
	}
	return address;
}

/**
 * The static address each NIC gets at first boot, by position: `undefined` where none.
 * Each entry's own options were validated by {@link assertNicAddressOptions}; this checks
 * the machine as a whole: a user NIC to reach REST through, that NIC on ether1, no
 * overlap with user mode's subnet, and no two NICs on overlapping subnets.
 */
export function planStaticAddresses(entries: ReadonlyArray<{ specifier: NetworkSpecifier; address?: string | undefined }>): (string | undefined)[] {
	const plan = entries.map((n) => n.address);
	const first = plan.findIndex((a) => a !== undefined);
	if (first < 0) return plan;
	const userIndex = entries.findIndex((n) => n.specifier === "user");
	// Without user on ether1 the boot wait can't reach the guest either, so keeping this
	// layout means --no-wait, and a shared/bridged NIC needs dhcp=off where address= was,
	// or it would plan a DHCP client and be refused the same way (#451 review).
	const keepLayout = "To keep this NIC order, drop the address= options (on a shared, bridged or vmnet NIC, " +
		"put dhcp=off in their place), start with --no-wait, and add the addresses after boot.";
	if (userIndex < 0) {
		throw new QuickCHRError(
			"INVALID_NETWORK",
			`ether${first + 1} has address=${plan[first]}, but the machine has no user-mode NIC. ` +
			"quickchr adds static addresses over REST at first boot, through the user NIC's port forwards.",
			`Add a user-mode NIC first (--add-network user --add-network <spec>). ${keepLayout}`,
		);
	}
	if (userIndex > 0) {
		throw userNicNotFirst(userIndex, "a NIC has a static address to add", `List user first (--add-network user --add-network <spec>). ${keepLayout}`);
	}
	plan.forEach((address, i) => {
		if (address === undefined) return;
		if (conflictsWithSlirp(address)) {
			throw new QuickCHRError(
				"INVALID_NETWORK",
				`ether${i + 1}: address=${address} conflicts with ${SLIRP_SUBNET}, QEMU user mode's subnet on ether1. ` +
				"The port forwards to the guest would stop answering.",
				"Pick an address outside 10.0.2.0/24. A broader prefix that contains it, such as 10.58.0.1/8, is fine.",
			);
		}
		for (let j = 0; j < i; j++) {
			const other = plan[j];
			if (other === undefined || !subnetsOverlap(address, other)) continue;
			throw new QuickCHRError(
				"INVALID_NETWORK",
				`ether${i + 1}: address=${address} overlaps ether${j + 1}'s address=${other}. ` +
				"RouterOS accepts the same subnet on two interfaces, but then routes it oddly.",
				"Give each NIC its own subnet.",
			);
		}
	});
	return plan;
}

/** True when any NIC carries a first-boot static address. */
export function hasStaticAddressPlan(networks: ReadonlyArray<{ staticAddress?: string | undefined }>): boolean {
	return networks.some((n) => n.staticAddress !== undefined);
}

/** True when any requested NIC input names an address. */
export function asksForStaticAddress(networks: ReadonlyArray<{ address?: string | undefined }>): boolean {
	return networks.some((n) => n.address !== undefined);
}

/** The plan in one line for progress output: `ether2 10.58.0.1/24, ether3 10.59.0.1/24`. */
export function describeStaticAddressPlan(networks: ReadonlyArray<{ staticAddress?: string | undefined }>): string {
	return networks
		.map((n, i) => (n.staticAddress ? `ether${i + 1} ${n.staticAddress}` : undefined))
		.filter((s): s is string => s !== undefined)
		.join(", ");
}

/** How long the step may take before it fails the provisioning run. */
export const STATIC_ADDRESS_BUDGET_MS = 30_000;

/** `/ip/address` rows carry this; `/ip/dhcp-client` and `/interface/ethernet` rows don't. */
const ADDRESS_FIELD = "network";

interface PlannedAddress extends PlannedNicRef {
	address: string;
}

function refused(what: string, status: number, body: string): QuickCHRError {
	return new QuickCHRError("PROCESS_FAILED", `Adding the first-boot static addresses failed: ${what} answered HTTP ${status} ${body}`);
}

/**
 * Add the planned static addresses on a first-booted guest. Each NIC is found by its
 * persisted MAC in `/interface/ethernet`; every attempt re-reads `/ip/address` and adds
 * only what is missing, so a lost response never adds an address twice. Throws
 * `PROCESS_FAILED` when RouterOS refuses a request (4xx) or an address does not read
 * back within `budgetMs`.
 */
export async function applyStaticAddresses(
	httpPort: number,
	networks: readonly NetworkConfig[],
	auth: string,
	log: NicStepLog,
	io: NicRestIo = defaultNicRestIo,
	budgetMs = STATIC_ADDRESS_BUDGET_MS,
): Promise<void> {
	const planned: PlannedAddress[] = [];
	networks.forEach((n, i) => {
		if (n.staticAddress) planned.push({ ether: `ether${i + 1}`, mac: n.mac, address: n.staticAddress });
	});
	if (planned.length === 0) return;
	const base = `http://127.0.0.1:${httpPort}/rest`;
	const deadline = io.now() + budgetMs;
	const requestTimeout = () => Math.max(1, Math.min(REQUEST_TIMEOUT_MS, deadline - io.now()));

	let names: Map<PlannedAddress, string> | undefined;
	const sent = new Map<PlannedAddress, number>();
	const step = async (): Promise<string | undefined> => {
		if (!names) {
			const ethernet = parseRows(await io.get(`${base}/interface/ethernet`, auth, requestTimeout()), "/interface/ethernet", ETHERNET_FIELD);
			if (typeof ethernet === "string") return ethernet;
			const resolved = resolveInterfaces(planned, ethernet);
			if (typeof resolved === "string") return resolved;
			names = resolved;
		}
		const rows = parseRows(await io.get(`${base}/ip/address`, auth, requestTimeout()), "/ip/address", ADDRESS_FIELD);
		if (typeof rows === "string") return rows;
		// REST answers through the user NIC, so its lease (10.0.2.15) is in this menu. An
		// empty list is the post-boot REST race (another, empty menu answering), and adding
		// on it after a lost response would add the same address twice.
		if (rows.length === 0) return "/ip/address answered an empty list (the user NIC's address is missing)";
		for (const nic of planned) {
			const iface = names.get(nic) as string;
			const row = rows.find((r) => r.interface === iface && r.address === nic.address);
			const disabled = row !== undefined && (row.disabled === "true" || row.disabled === true);
			if (row && !disabled) continue;
			const attempts = (sent.get(nic) ?? 0) + 1;
			if (attempts > MAX_CHANGES_PER_NIC) {
				throw new QuickCHRError(
					"PROCESS_FAILED",
					`Adding the first-boot static addresses failed: ${nic.address} on ${iface} was sent ${MAX_CHANGES_PER_NIC} times and still does not read back` +
					`${row ? ` enabled (${JSON.stringify(row)})` : ""}.`,
				);
			}
			sent.set(nic, attempts);
			const [what, body] = row
				? ["/ip/address/set", { numbers: row[".id"], disabled: "no" }]
				: ["/ip/address/add", { address: nic.address, interface: iface }];
			const response = await io.post(`${base}${what}`, auth, body, requestTimeout());
			if (response.status >= 400 && response.status < 500) throw refused(what, response.status, response.body);
			if (response.status < 200 || response.status >= 300) return `${what}: HTTP ${response.status} ${response.body.slice(0, 200)}`;
			log.status(`  ${iface}: address ${nic.address} ${row ? "enabled" : "added"}`);
			return "progress";
		}
		return undefined;
	};

	await runUntilSettled(step, io, deadline, budgetMs, "The first-boot static addresses");
}
