import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createNamedSocket, removeNamedSocket } from "../../src/index.ts";
import { _resetSocketCache } from "../../src/lib/socket-registry.ts";
import { loadMachine } from "../../src/lib/state.ts";
import { imageTarget } from "./image-target.ts";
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

async function cleanupMachine(name: string): Promise<void> {
	const { QuickCHR } = await import("../../src/lib/quickchr.ts");
	const existing = QuickCHR.get(name);
	if (!existing) return;
	try { await existing.stop(); } catch { /* already stopped */ }
	try { await existing.remove(); } catch { /* reported by the leak check below */ }
}

async function cleanup(): Promise<void> {
	await cleanupMachine(CLIENT);
	await cleanupMachine(SERVER);
	_resetSocketCache();
	removeNamedSocket(LINK);
}

describe.skipIf(SKIP || IS_WINDOWS)("first-boot DHCP clients (#258)", () => {
	beforeAll(cleanup);
	afterAll(cleanup);

	test("a LAN client at distance 1, the user NIC at 100, and REST still answers", async () => {
		const { QuickCHR } = await import("../../src/lib/quickchr.ts");
		createNamedSocket(LINK);

		// SERVER: user + link with no option, so a socket NIC gets no client. No plan,
		// so it boots exactly as before #258.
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
		const clients = async () => (await client.rest("/ip/dhcp-client")) as Row[];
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
		const routes = (await client.rest("/ip/route")) as Row[];
		const active = routes.filter((r) => r["dst-address"] === "0.0.0.0/0" && r.active === "true");
		expect(active.map((r) => r.gateway)).toEqual([GATEWAY]);
		expect((await client.exec(":put ok")).output).toContain("ok");
	}, bootTestTimeout({ boots: 2, extraMs: 60_000 }));
});
