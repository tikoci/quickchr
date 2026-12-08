import { describe, expect, test } from "bun:test";
import { applyDhcpClients, clientProperties, type DhcpClientIo } from "../../src/lib/dhcp-client.ts";
import type { RestResponse } from "../../src/lib/rest.ts";
import type { NetworkConfig } from "../../src/lib/types.ts";

/** The first-boot DHCP step (#258) against a fake RouterOS REST API. */

type Client = Record<string, string>;

interface Fake {
	io: DhcpClientIo;
	clients: Client[];
	posts: Array<{ path: string; body: Record<string, unknown> }>;
	warnings: string[];
	statuses: string[];
}

function fakeRouterOs(opts: {
	ethernet?: Array<Record<string, string>>;
	clients?: Client[];
	/** Answer the Nth POST with this instead (1-based); the change still lands when `lands`. */
	postFault?: { nth: number; response: RestResponse; lands: boolean };
	/** Status a newly added client reports. */
	leaseStatus?: string;
	/** First N GETs of /ip/dhcp-client answer with another menu's data. */
	wrongMenuGets?: number;
	/** That data as an array of `/ip/address` rows rather than an object. */
	wrongMenuArray?: boolean;
} = {}): Fake {
	let clock = 0;
	let nextId = 2;
	let posts = 0;
	let wrongMenu = opts.wrongMenuGets ?? 0;
	const ethernet = opts.ethernet ?? [
		{ ".id": "*1", name: "ether1", "mac-address": "02:AA:00:00:00:01" },
		{ ".id": "*2", name: "ether2", "mac-address": "02:AA:00:00:00:02" },
		{ ".id": "*3", name: "ether3", "mac-address": "02:AA:00:00:00:03" },
	];
	const fake: Fake = {
		clients: opts.clients ?? [
			{ ".id": "*1", interface: "ether1", "add-default-route": "yes", "default-route-distance": "1", disabled: "false", status: "bound", address: "10.0.2.15/24" },
		],
		posts: [],
		warnings: [],
		statuses: [],
		io: {
			now: () => clock,
			sleep: async (ms) => { clock += ms; },
			get: async (url) => {
				clock += 10;
				const path = new URL(url).pathname.replace(/^\/rest/, "");
				if (path === "/interface/ethernet") return { status: 200, body: JSON.stringify(ethernet) };
				if (path === "/ip/dhcp-client") {
					if (wrongMenu-- > 0) {
						return {
							status: 200,
							body: JSON.stringify(opts.wrongMenuArray
								? [{ ".id": "*9", address: "10.0.2.15/24", interface: "ether1", network: "10.0.2.0" }]
								: { "board-name": "CHR" }),
						};
					}
					return { status: 200, body: JSON.stringify(fake.clients) };
				}
				return { status: 404, body: "{}" };
			},
			post: async (url, _auth, body) => {
				clock += 10;
				posts++;
				const path = new URL(url).pathname.replace(/^\/rest/, "");
				fake.posts.push({ path, body });
				const fault = opts.postFault?.nth === posts ? opts.postFault : undefined;
				if (!fault || fault.lands) {
					const props = Object.fromEntries(Object.entries(body).map(([k, v]) => [k, String(v)]));
					if (path === "/ip/dhcp-client/add") {
						fake.clients.push({ ".id": `*${nextId++}`, ...props, disabled: "false", status: opts.leaseStatus ?? "bound", address: "192.168.1.10/24" });
					} else if (path === "/ip/dhcp-client/set") {
						const row = fake.clients.find((c) => c[".id"] === body.numbers);
						if (row) {
							const { numbers: _n, ...rest } = props;
							Object.assign(row, rest, { disabled: "false" });
						}
					}
				}
				return fault?.response ?? { status: 200, body: "[]" };
			},
		},
	};
	return fake;
}

const log = (fake: Fake) => ({ status: (m: string) => fake.statuses.push(m), warn: (m: string) => fake.warnings.push(m) });

const NETWORKS: NetworkConfig[] = [
	{ specifier: "user", id: "net0", mac: "02:aa:00:00:00:01", dhcpClient: { distance: 100, defaultRoute: true } },
	{ specifier: "shared", id: "net1", mac: "02:aa:00:00:00:02", dhcpClient: { distance: 1, defaultRoute: true } },
];

describe("applyDhcpClients", () => {
	test("moves the user NIC to 100 before adding the LAN client", async () => {
		const fake = fakeRouterOs();
		await applyDhcpClients(9100, NETWORKS, "Basic x", log(fake), fake.io);
		expect(fake.posts.map((p) => p.path)).toEqual(["/ip/dhcp-client/set", "/ip/dhcp-client/add"]);
		expect(fake.posts[0]?.body).toMatchObject({ numbers: "*1", "default-route-distance": "100", "add-default-route": "yes" });
		expect(fake.posts[1]?.body).toMatchObject({ interface: "ether2", "default-route-distance": "1", "add-default-route": "yes", disabled: "no" });
		expect(fake.warnings).toEqual([]);
		expect(fake.statuses.some((s) => s.includes("ether2: DHCP lease 192.168.1.10/24"))).toBe(true);
	});

	test("finds each NIC by MAC, case-insensitively, not by position", async () => {
		const fake = fakeRouterOs({
			ethernet: [
				{ ".id": "*1", name: "ether1", "mac-address": "02:AA:00:00:00:01" },
				{ ".id": "*7", name: "ether7", "mac-address": "02:AA:00:00:00:02" },
			],
		});
		await applyDhcpClients(9100, NETWORKS, "Basic x", log(fake), fake.io);
		expect(fake.posts[1]?.body).toMatchObject({ interface: "ether7" });
	});

	test("default-route=no sends no distance", () => {
		expect(clientProperties({ distance: 2, defaultRoute: false })).toEqual({ "add-default-route": "no" });
	});

	test("a lost response does not add the client twice", async () => {
		// The add lands, but the response is a 503: the next attempt reads the client back.
		const fake = fakeRouterOs({ postFault: { nth: 2, response: { status: 503, body: "busy" }, lands: true } });
		await applyDhcpClients(9100, NETWORKS, "Basic x", log(fake), fake.io);
		expect(fake.clients.filter((c) => c.interface === "ether2")).toHaveLength(1);
		expect(fake.posts).toHaveLength(2);
	});

	test("another menu's data is retried, not trusted", async () => {
		const fake = fakeRouterOs({ wrongMenuGets: 2 });
		await applyDhcpClients(9100, NETWORKS, "Basic x", log(fake), fake.io);
		expect(fake.clients.find((c) => c.interface === "ether2")).toBeDefined();
	});

	test("another menu's rows are never used for an .id", async () => {
		// `/ip/address` rows have `.id` and `interface` too: setting `*9` would hit the wrong row.
		const fake = fakeRouterOs({ wrongMenuGets: 2, wrongMenuArray: true });
		await applyDhcpClients(9100, NETWORKS, "Basic x", log(fake), fake.io);
		expect(fake.posts.map((p) => p.body.numbers).filter((n) => n !== undefined)).toEqual(["*1"]);
	});

	test("a RouterOS 4xx is final", async () => {
		const fake = fakeRouterOs({ postFault: { nth: 2, response: { status: 400, body: '{"detail":"bad"}' }, lands: false } });
		const err = await applyDhcpClients(9100, NETWORKS, "Basic x", log(fake), fake.io).catch((e) => e);
		expect(err.code).toBe("PROCESS_FAILED");
		expect(err.message).toContain("/ip/dhcp-client/add answered HTTP 400");
	});

	test("a missing MAC fails within the budget", async () => {
		const fake = fakeRouterOs({ ethernet: [{ ".id": "*1", name: "ether1", "mac-address": "02:AA:00:00:00:01" }] });
		const err = await applyDhcpClients(9100, NETWORKS, "Basic x", log(fake), fake.io, 5000).catch((e) => e);
		expect(err.code).toBe("PROCESS_FAILED");
		expect(err.message).toContain("02:aa:00:00:00:02");
		expect(fake.posts).toEqual([]);
	});

	test("a change that never reads back is not retried forever", async () => {
		const fake = fakeRouterOs({ postFault: { nth: 1, response: { status: 200, body: "[]" }, lands: false } });
		// Every set "succeeds" without landing.
		fake.io.post = async (url, _a, body) => { fake.posts.push({ path: new URL(url).pathname, body }); return { status: 200, body: "[]" }; };
		const err = await applyDhcpClients(9100, NETWORKS, "Basic x", log(fake), fake.io).catch((e) => e);
		expect(err.code).toBe("PROCESS_FAILED");
		expect(fake.posts).toHaveLength(3);
	});

	test("no lease is a warning, not a failure", async () => {
		const fake = fakeRouterOs({ leaseStatus: "searching..." });
		await applyDhcpClients(9100, NETWORKS, "Basic x", log(fake), fake.io);
		expect(fake.warnings).toHaveLength(1);
		expect(fake.warnings[0]).toContain("ether2: no DHCP lease");
		expect(fake.warnings[0]).toContain("searching...");
	});

	test("already configured: nothing is sent", async () => {
		const fake = fakeRouterOs({
			clients: [
				{ ".id": "*1", interface: "ether1", "add-default-route": "yes", "default-route-distance": "100", disabled: "false", status: "bound" },
				{ ".id": "*2", interface: "ether2", "add-default-route": "yes", "default-route-distance": "1", disabled: "false", status: "bound" },
			],
		});
		await applyDhcpClients(9100, NETWORKS, "Basic x", log(fake), fake.io);
		expect(fake.posts).toEqual([]);
	});

	test("only the user NIC planned (user,route-distance=5): no lease poll", async () => {
		const fake = fakeRouterOs();
		const networks: NetworkConfig[] = [{ specifier: "user", id: "net0", mac: "02:aa:00:00:00:01", dhcpClient: { distance: 5, defaultRoute: true } }];
		await applyDhcpClients(9100, networks, "Basic x", log(fake), fake.io);
		expect(fake.posts).toHaveLength(1);
		expect(fake.warnings).toEqual([]);
	});
});
