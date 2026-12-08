/**
 * First-boot DHCP clients (#258): applies the plan `dhcp-plan.ts` fixed at creation.
 *
 * Runs inside the provisioning window, after license and package work and before the
 * login step, so it still acts as factory `admin:`. Order matters (grounded in
 * `test/lab/dhcp-route/README.md`):
 *
 * 1. Guest-initiated provisioning (license renewal, package fetch) runs **before** this
 *    step. A LAN client whose gateway has no upstream takes the default route, and
 *    RouterOS does not fall back to user mode, so those fetches would fail after it.
 * 2. The user NIC's own client moves to distance 100 **before** a LAN client is added,
 *    so the two never tie at distance 1 (ECMP). Changing it kept the lease and the REST
 *    session in flight, so no re-wait follows.
 *
 * Each NIC is found by its persisted MAC in `/interface/ethernet`, not by assuming
 * `etherN` matches its position. Every attempt reads the current clients and applies
 * the next change still missing, so a retry after a lost response never adds a client
 * twice. Then it polls briefly for the LAN leases and reports them; a NIC still
 * searching is a warning, never a failure, because the user NIC's default route keeps
 * carrying traffic until a lease arrives.
 */

import { restGet, restPost, type RestResponse } from "./rest.ts";
import type { NetworkConfig, NicDhcpClient } from "./types.ts";
import { QuickCHRError } from "./types.ts";

export interface DhcpClientIo {
	post: (url: string, auth: string, body: Record<string, unknown>, timeoutMs: number) => Promise<RestResponse>;
	get: (url: string, auth: string, timeoutMs: number) => Promise<RestResponse>;
	sleep: (ms: number) => Promise<void>;
	now: () => number;
}

const defaultIo: DhcpClientIo = {
	post: (url, auth, body, timeoutMs) => restPost(url, auth, body, timeoutMs),
	get: (url, auth, timeoutMs) => restGet(url, auth, timeoutMs),
	sleep: (ms) => Bun.sleep(ms),
	now: () => Date.now(),
};

export interface DhcpClientLog {
	status: (message: string) => void;
	warn: (message: string) => void;
}

const REQUEST_TIMEOUT_MS = 10_000;
const RETRY_DELAY_MS = 1000;
/** How long the configure phase may take before it fails the provisioning run. */
export const DHCP_CONFIGURE_BUDGET_MS = 30_000;
/** How long to wait for LAN leases before reporting and moving on. */
export const DHCP_LEASE_POLL_MS = 10_000;
const LEASE_POLL_INTERVAL_MS = 1000;
/** A change that RouterOS accepted but that does not read back is not retried forever. */
const MAX_CHANGES_PER_NIC = 3;

type Row = Record<string, unknown>;

/** One NIC with a planned client, in NIC order. */
interface PlannedNic {
	ether: string;
	mac: string | undefined;
	isUser: boolean;
	client: NicDhcpClient;
}

function plannedClients(networks: readonly NetworkConfig[]): PlannedNic[] {
	const out: PlannedNic[] = [];
	networks.forEach((n, i) => {
		if (!n.dhcpClient) return;
		out.push({ ether: `ether${i + 1}`, mac: n.mac, isUser: n.specifier === "user", client: n.dhcpClient });
	});
	// The user NIC first: it must leave distance 1 before any LAN client takes it.
	return [...out.filter((p) => p.isUser), ...out.filter((p) => !p.isUser)];
}

/** RouterOS property values for a planned client. The distance is sent only with a
 *  default route; without one RouterOS has nothing to apply it to. */
export function clientProperties(client: NicDhcpClient): Record<string, string> {
	return client.defaultRoute
		? { "add-default-route": "yes", "default-route-distance": String(client.distance) }
		: { "add-default-route": "no" };
}

function matches(row: Row, client: NicDhcpClient): boolean {
	if (row.disabled === "true" || row.disabled === true) return false;
	return Object.entries(clientProperties(client)).every(([key, value]) => String(row[key]) === value);
}

/** A JSON array of rows that all carry `field`, or a reason it is not one. Another
 *  menu's data answering is the post-boot REST race in provisioning.instructions.md,
 *  and it can be an array too (`/ip/address` rows also have `.id` and `interface`), so
 *  the rows are checked for a field only the asked-for menu has. Acting on such a row
 *  would `set` an `.id` from the wrong menu. */
function parseRows(response: RestResponse, what: string, field: string): Row[] | string {
	if (response.status < 200 || response.status >= 300) return `${what}: HTTP ${response.status} ${response.body.slice(0, 200)}`;
	let data: unknown;
	try {
		data = JSON.parse(response.body);
	} catch {
		return `${what}: unreadable body ${response.body.slice(0, 120)}`;
	}
	const isMenuRow = (row: unknown) => !!row && typeof row === "object" && field in row && typeof (row as Row)[".id"] === "string";
	if (!Array.isArray(data) || !data.every(isMenuRow)) return `${what} answered another menu's data: ${response.body.slice(0, 120)}`;
	return data as Row[];
}

const ETHERNET_FIELD = "mac-address";
const DHCP_CLIENT_FIELD = "add-default-route";

function refused(what: string, status: number, body: string): QuickCHRError {
	return new QuickCHRError("PROCESS_FAILED", `Configuring the first-boot DHCP clients failed: ${what} answered HTTP ${status} ${body}`);
}

/** The interface name for each planned NIC, by MAC; a missing NIC is a retryable reason. */
function resolveInterfaces(planned: PlannedNic[], ethernet: Row[]): Map<PlannedNic, string> | string {
	const byMac = new Map<string, string>();
	for (const row of ethernet) {
		if (typeof row["mac-address"] === "string" && typeof row.name === "string") byMac.set(row["mac-address"].toLowerCase(), row.name);
	}
	const names = new Map<PlannedNic, string>();
	for (const nic of planned) {
		// Machines created since #154 always carry a MAC; position is the fallback only
		// for a record without one.
		const name = nic.mac ? byMac.get(nic.mac.toLowerCase()) : nic.ether;
		if (!name) return `no /interface/ethernet row has ${nic.ether}'s MAC ${nic.mac}`;
		names.set(nic, name);
	}
	return names;
}

/**
 * Configure the planned DHCP clients on a first-booted guest and report the LAN leases.
 * Throws `PROCESS_FAILED` when RouterOS refuses a request (4xx) or the configuration
 * does not read back within `budgetMs`; never throws for a lease that is slow to come.
 */
export async function applyDhcpClients(
	httpPort: number,
	networks: readonly NetworkConfig[],
	auth: string,
	log: DhcpClientLog,
	io: DhcpClientIo = defaultIo,
	budgetMs = DHCP_CONFIGURE_BUDGET_MS,
	leasePollMs = DHCP_LEASE_POLL_MS,
): Promise<void> {
	const planned = plannedClients(networks);
	if (planned.length === 0) return;
	const base = `http://127.0.0.1:${httpPort}/rest`;
	const deadline = io.now() + budgetMs;
	const remaining = () => deadline - io.now();
	const requestTimeout = () => Math.max(1, Math.min(REQUEST_TIMEOUT_MS, remaining()));

	let names: Map<PlannedNic, string> | undefined;
	/** Changes sent per NIC: a value that never reads back must not loop for the budget. */
	const sent = new Map<PlannedNic, number>();
	/** One step: undefined when every client reads back as planned, "progress" after a
	 *  change was applied, else the reason nothing could be done yet. */
	const step = async (): Promise<string | undefined> => {
		if (!names) {
			const ethernet = parseRows(await io.get(`${base}/interface/ethernet`, auth, requestTimeout()), "/interface/ethernet", ETHERNET_FIELD);
			if (typeof ethernet === "string") return ethernet;
			const resolved = resolveInterfaces(planned, ethernet);
			if (typeof resolved === "string") return resolved;
			names = resolved;
		}
		const clients = parseRows(await io.get(`${base}/ip/dhcp-client`, auth, requestTimeout()), "/ip/dhcp-client", DHCP_CLIENT_FIELD);
		if (typeof clients === "string") return clients;
		for (const nic of planned) {
			const iface = names.get(nic) as string;
			const row = clients.find((c) => c.interface === iface);
			if (row && matches(row, nic.client)) continue;
			// The user NIC's client is RouterOS's own; it is set, never added. Missing
			// means defconf has not created it yet, which the boot wait makes unlikely.
			if (!row && nic.isUser) return `no DHCP client on ${iface} (the user NIC) yet`;
			const attempts = (sent.get(nic) ?? 0) + 1;
			if (attempts > MAX_CHANGES_PER_NIC) {
				throw new QuickCHRError(
					"PROCESS_FAILED",
					`Configuring the first-boot DHCP clients failed: ${iface}'s client was set ${MAX_CHANGES_PER_NIC} times and still reads back as ` +
					`${JSON.stringify(row ?? null)}, not ${describeProps(nic.client)}.`,
				);
			}
			sent.set(nic, attempts);
			const props = { ...clientProperties(nic.client), disabled: "no" };
			const [what, body] = row
				? ["/ip/dhcp-client/set", { numbers: row[".id"], ...props }]
				: ["/ip/dhcp-client/add", { interface: iface, ...props }];
			const response = await io.post(`${base}${what}`, auth, body, requestTimeout());
			if (response.status >= 400 && response.status < 500) throw refused(what, response.status, response.body);
			if (response.status < 200 || response.status >= 300) return `${what}: HTTP ${response.status} ${response.body.slice(0, 200)}`;
			log.status(`  ${iface}: DHCP client ${row ? "set" : "added"} (${describeProps(nic.client)})`);
			return "progress";
		}
		return undefined;
	};

	let last = "no attempt";
	for (;;) {
		let outcome: string | undefined;
		try {
			outcome = await step();
		} catch (e) {
			if (e instanceof QuickCHRError) throw e;
			outcome = e instanceof Error ? e.message : String(e);
		}
		if (outcome === undefined) break;
		if (remaining() <= 0) {
			throw new QuickCHRError(
				"PROCESS_FAILED",
				`The first-boot DHCP clients did not read back as planned within ${Math.round(budgetMs / 1000)} s (last: ${outcome === "progress" ? last : outcome}).`,
			);
		}
		if (outcome === "progress") continue;
		last = outcome;
		await io.sleep(Math.min(RETRY_DELAY_MS, remaining()));
	}

	await reportLeases(base, planned.filter((p) => !p.isUser), names as Map<PlannedNic, string>, auth, log, io, leasePollMs);
}

function describeProps(client: NicDhcpClient): string {
	return client.defaultRoute ? `default-route-distance=${client.distance}` : "add-default-route=no";
}

/** Poll the LAN clients for up to `pollMs`, then report each one's status. */
async function reportLeases(
	base: string,
	lan: PlannedNic[],
	names: Map<PlannedNic, string>,
	auth: string,
	log: DhcpClientLog,
	io: DhcpClientIo,
	pollMs: number,
): Promise<void> {
	if (lan.length === 0) return;
	const deadline = io.now() + pollMs;
	let rows: Row[] = [];
	for (;;) {
		try {
			const parsed = parseRows(await io.get(`${base}/ip/dhcp-client`, auth, Math.max(1, Math.min(REQUEST_TIMEOUT_MS, deadline - io.now()))), "/ip/dhcp-client", DHCP_CLIENT_FIELD);
			if (typeof parsed !== "string") rows = parsed;
		} catch { /* reported below as unknown */ }
		const bound = lan.every((nic) => rows.find((r) => r.interface === names.get(nic))?.status === "bound");
		if (bound || io.now() >= deadline) break;
		await io.sleep(Math.min(LEASE_POLL_INTERVAL_MS, Math.max(0, deadline - io.now())));
	}
	for (const nic of lan) {
		const iface = names.get(nic) as string;
		const row = rows.find((r) => r.interface === iface);
		const status = typeof row?.status === "string" ? row.status : "unknown";
		if (status === "bound") {
			log.status(`  ${iface}: DHCP lease ${typeof row?.address === "string" ? row.address : "bound"}`);
		} else {
			log.warn(
				`${iface}: no DHCP lease after ${Math.round(pollMs / 1000)} s (status: ${status}). The client stays configured and binds when a server answers; ` +
				"until then the user NIC's default route carries traffic.",
			);
		}
	}
}
