import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createNamedSocket, getNamedSocket, removeNamedSocket } from "../../src/index.ts";
import { getInstanceCredentials } from "../../src/lib/credentials.ts";
import { restGet } from "../../src/lib/rest.ts";
import { _resetSocketCache } from "../../src/lib/socket-registry.ts";
import { loadMachine } from "../../src/lib/state.ts";
import type { ChrInstance } from "../../src/lib/types.ts";
import { basicAuth, chrGet } from "./chr-rest.ts";
import { imageTarget } from "./image-target.ts";
import { assertMachineAbsent, cleanupMachine } from "./managed-network-harness.ts";
import { bootTestTimeout } from "./timeouts.ts";

/**
 * Integration test — first-boot DHCP clients and route distances (#258).
 *
 * The socket-link lab from `test/lab/dhcp-route/` as a regression test: SERVER serves
 * DHCP and a gateway on a named `socket::` link. CLIENT has the user NIC and the link
 * with `dhcp=on` (a socket NIC gets no client automatically). quickchr must, with no
 * manual RouterOS edits, move CLIENT's user client to distance 100, add the link's
 * client at 1, and get it a lease. REST over the user NIC's forwards keeps working
 * once the LAN default is preferred, and the plan is persisted and recorded.
 *
 * POSIX only: the named link uses the `dgram` transport.
 */

const SKIP = !process.env.QUICKCHR_INTEGRATION;
const IS_WINDOWS = process.platform === "win32";

const SERVER = "integration-dhcp-server";
const CLIENT = "integration-dhcp-client";
const LINK = "integration-dhcp-link";
const GATEWAY = "10.58.0.1";

type Row = Record<string, string>;

/** What this run created, so cleanup never touches a machine or link it didn't make. */
const owned = { machines: [] as string[], link: false };

/** Remove what this run created. Every step is attempted; failures are collected and
 *  thrown together, and each machine has to be gone for cleanup to count. */
async function cleanup(): Promise<void> {
	const problems: string[] = [];
	for (const name of [...owned.machines].reverse()) problems.push(...await cleanupMachine(name));
	_resetSocketCache();
	if (owned.link) {
		try { removeNamedSocket(LINK); } catch (e) { problems.push(`remove link ${LINK}: ${e instanceof Error ? e.message : String(e)}`); }
		if (getNamedSocket(LINK)) problems.push(`link ${LINK} still exists after cleanup`);
	}
	if (problems.length > 0) throw new Error(`cleanup left resources behind:\n${problems.join("\n")}`);
}

function auth(instance: ChrInstance): string {
	const creds = getInstanceCredentials(instance.name);
	return basicAuth(creds?.user ?? "admin", creds?.password ?? "");
}

describe.skipIf(SKIP || IS_WINDOWS)("first-boot DHCP clients (#258)", () => {
	beforeAll(async () => {
		// A developer's data directory may hold machines or a link with these names:
		// refuse rather than stop or delete what this test did not create.
		await assertMachineAbsent(SERVER);
		await assertMachineAbsent(CLIENT);
		_resetSocketCache();
		if (getNamedSocket(LINK)) throw new Error(`A named socket ${LINK} already exists. This test creates and removes its own; remove it first (quickchr networks sockets remove ${LINK}).`);
	});
	// Cleanup runs in afterAll, so a test failure is reported as itself and a cleanup
	// failure fails the hook separately rather than masking it.
	afterAll(cleanup);

	test("a LAN client at distance 1, the user NIC at 100, and REST still answers", async () => {
		const { QuickCHR } = await import("../../src/lib/quickchr.ts");
		createNamedSocket(LINK);
		owned.link = true;

		// SERVER: user + link with no option, so a socket NIC gets no client. No plan,
		// so it boots exactly as before #258.
		owned.machines.push(SERVER);
		const server = await QuickCHR.start({
			...imageTarget(),
			name: SERVER,
			networks: ["user", { type: "socket", name: LINK }],
		});
		expect(loadMachine(SERVER)?.networks.every((n) => n.dhcpClient === undefined)).toBe(true);
		await server.exec(
			`/ip/address/add interface=ether2 address=${GATEWAY}/24; ` +
			"/ip/pool/add name=lab258 ranges=10.58.0.10-10.58.0.50; " +
			"/ip/dhcp-server/add name=lab258 interface=ether2 address-pool=lab258 disabled=no; " +
			`/ip/dhcp-server/network/add address=10.58.0.0/24 gateway=${GATEWAY}`,
		);

		owned.machines.push(CLIENT);
		const client = await QuickCHR.start({
			...imageTarget(),
			name: CLIENT,
			networks: ["user", { type: "socket", name: LINK, dhcp: true }],
		});

		// The plan, persisted at creation and recorded as applied.
		const state = loadMachine(CLIENT);
		expect(state?.networks.map((n) => n.dhcpClient)).toEqual([
			{ distance: 100, defaultRoute: true },
			{ distance: 1, defaultRoute: true },
		]);
		expect(state?.provisioning?.steps).toContain("dhcpClients");

		// What RouterOS has. The lease is polled for at first boot but never waited on,
		// so allow it to land here.
		// Polling: plain restGet, where a transient failure is just another poll.
		const clients = async () => {
			const res = await restGet(`http://127.0.0.1:${client.ports.http}/rest/ip/dhcp-client`, auth(client)).catch(() => undefined);
			return res?.status === 200 ? JSON.parse(res.body) as Row[] : [];
		};
		expect(await client.waitFor(async () => (await clients()).some((c) => c.interface === "ether2" && c.status === "bound"), 30_000)).toBe(true);
		const rows = await clients();
		const user = rows.find((c) => c.interface === "ether1");
		const lan = rows.find((c) => c.interface === "ether2");
		expect(user?.["default-route-distance"]).toBe("100");
		expect(user?.status).toBe("bound");
		expect(lan?.["default-route-distance"]).toBe("1");
		expect(lan?.address).toMatch(/^10\.58\.0\.\d+\/24$/);

		// The active default route is the LAN's, and management over the user NIC's
		// forwards still answers (this request is one) — G1.
		// The route is installed a moment after the client reports "bound", so poll for it
		// with plain restGet (a failed poll is expected and retried; chrGet would stop to
		// collect forensics), then assert once through chrGet.
		const activeGateways = (body: string) => (JSON.parse(body) as Row[])
			.filter((r) => r["dst-address"] === "0.0.0.0/0" && r.active === "true")
			.map((r) => r.gateway);
		await client.waitFor(async () => {
			const res = await restGet(`http://127.0.0.1:${client.ports.http}/rest/ip/route`, auth(client)).catch(() => undefined);
			return res?.status === 200 && JSON.stringify(activeGateways(res.body)) === JSON.stringify([GATEWAY]);
		}, 15_000);
		const routesRes = await chrGet(client, "/rest/ip/route", auth(client));
		expect(routesRes.status).toBe(200);
		expect(activeGateways(routesRes.body)).toEqual([GATEWAY]);
		expect((await client.exec(":put ok")).output).toContain("ok");
	}, bootTestTimeout({ boots: 2, extraMs: 60_000 }));
});
