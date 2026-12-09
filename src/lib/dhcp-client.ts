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

import {
	defaultNicRestIo,
	ETHERNET_FIELD,
	MAX_CHANGES_PER_NIC,
	type NicRestIo,
	type NicStepLog,
	parseRows,
	REQUEST_TIMEOUT_MS,
	resolveInterfaces,
	type Row,
	runUntilSettled,
} from "./nic-rest.ts";
import type { NetworkConfig, NicDhcpClient } from "./types.ts";
import { QuickCHRError } from "./types.ts";

export type DhcpClientIo = NicRestIo;
export type DhcpClientLog = NicStepLog;

/** How long the configure phase may take before it fails the provisioning run. */
export const DHCP_CONFIGURE_BUDGET_MS = 30_000;
/** How long to wait for LAN leases before reporting and moving on. */
export const DHCP_LEASE_POLL_MS = 10_000;
const LEASE_POLL_INTERVAL_MS = 1000;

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

const DHCP_CLIENT_FIELD = "add-default-route";

function refused(what: string, status: number, body: string): QuickCHRError {
	return new QuickCHRError("PROCESS_FAILED", `Configuring the first-boot DHCP clients failed: ${what} answered HTTP ${status} ${body}`);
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
	io: DhcpClientIo = defaultNicRestIo,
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

	await runUntilSettled(step, io, deadline, budgetMs, "The first-boot DHCP clients");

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
