import { describe, expect, test } from "bun:test";
import type { NicRestIo } from "../../src/lib/nic-rest.ts";
import type { RestResponse } from "../../src/lib/rest.ts";
import { applyStaticAddresses } from "../../src/lib/static-address.ts";
import type { NetworkConfig } from "../../src/lib/types.ts";

/** The first-boot static-address step (#448) against a fake RouterOS REST API. */

type Row = Record<string, string>;

/** ether1's lease, always present once REST answers through the user NIC. */
const USER_ROW: Row = { ".id": "*1", address: "10.0.2.15/24", interface: "ether1", network: "10.0.2.0", disabled: "false", dynamic: "true" };

interface Fake {
	io: NicRestIo;
	addresses: Row[];
	posts: Array<{ path: string; body: Record<string, unknown> }>;
	statuses: string[];
}

function fakeRouterOs(opts: {
	ethernet?: Row[];
	addresses?: Row[];
	/** Answer the Nth POST with this instead (1-based); the change still lands when `lands`. */
	postFault?: { nth: number; response: RestResponse; lands: boolean };
	/** First N GETs of /ip/address answer with another menu's data (an array of dhcp-client rows). */
	wrongMenuGets?: number;
	/** First N GETs of /ip/address answer `[]` (another, empty menu). */
	emptyGets?: number;
	/** N GETs of /ip/address answer `[]` right after the first POST. */
	emptyAfterPost?: number;
	/** Added rows never read back. */
	swallow?: boolean;
} = {}): Fake {
	let clock = 0;
	let nextId = 2;
	let posts = 0;
	let wrongMenu = opts.wrongMenuGets ?? 0;
	let empty = opts.emptyGets ?? 0;
	let emptyAfterPost = opts.emptyAfterPost ?? 0;
	const ethernet = opts.ethernet ?? [
		{ ".id": "*1", name: "ether1", "mac-address": "02:AA:00:00:00:01" },
		{ ".id": "*2", name: "ether2", "mac-address": "02:AA:00:00:00:02" },
		{ ".id": "*3", name: "ether3", "mac-address": "02:AA:00:00:00:03" },
	];
	const fake: Fake = {
		addresses: [USER_ROW, ...(opts.addresses ?? [])],
		posts: [],
		statuses: [],
		io: {
			now: () => clock,
			sleep: async (ms) => { clock += ms; },
			get: async (url) => {
				clock += 10;
				const path = new URL(url).pathname.replace(/^\/rest/, "");
				if (path === "/interface/ethernet") return { status: 200, body: JSON.stringify(ethernet) };
				if (path === "/ip/address") {
					if (wrongMenu-- > 0) {
						return { status: 200, body: JSON.stringify([{ ".id": "*1", interface: "ether1", address: "10.0.2.15/24", "add-default-route": "yes" }]) };
					}
					if (empty-- > 0) return { status: 200, body: "[]" };
					if (posts > 0 && emptyAfterPost-- > 0) return { status: 200, body: "[]" };
					return { status: 200, body: JSON.stringify(fake.addresses) };
				}
				return { status: 404, body: "no such menu" };
			},
			post: async (url, _auth, body) => {
				clock += 10;
				posts++;
				const path = new URL(url).pathname.replace(/^\/rest/, "");
				fake.posts.push({ path, body });
				const apply = () => {
					if (opts.swallow) return;
					if (path === "/ip/address/add") {
						const address = String(body.address);
						const [ip, prefix] = address.split("/");
						const octets = (ip ?? "").split(".");
						fake.addresses.push({
							".id": `*${nextId++}`, address, interface: String(body.interface),
							network: `${octets.slice(0, 3).join(".")}.0`, disabled: "false", dynamic: "false", prefix: prefix ?? "",
						});
					} else if (path === "/ip/address/set") {
						const row = fake.addresses.find((r) => r[".id"] === body.numbers);
						if (row) row.disabled = body.disabled === "no" ? "false" : "true";
					}
				};
				if (opts.postFault?.nth === posts) {
					if (opts.postFault.lands) apply();
					return opts.postFault.response;
				}
				apply();
				return { status: 200, body: "[]" };
			},
		},
	};
	return fake;
}

const NETWORKS: NetworkConfig[] = [
	{ specifier: "user", id: "net0", mac: "02:aa:00:00:00:01" },
	{ specifier: { type: "socket", name: "lab" }, id: "net1", mac: "02:aa:00:00:00:02", staticAddress: "10.58.0.1/24" },
];

async function run(fake: Fake, networks = NETWORKS, budgetMs?: number) {
	await applyStaticAddresses(8080, networks, "Basic x", { status: (m) => fake.statuses.push(m), warn: () => {} }, fake.io, budgetMs);
}

describe("applyStaticAddresses", () => {
	test("adds the address on the NIC found by MAC", async () => {
		const fake = fakeRouterOs();
		await run(fake);
		expect(fake.posts).toEqual([{ path: "/ip/address/add", body: { address: "10.58.0.1/24", interface: "ether2" } }]);
		expect(fake.statuses.join("\n")).toContain("ether2: address 10.58.0.1/24 added");
	});

	test("uses the interface RouterOS names for the MAC, not the position", async () => {
		const fake = fakeRouterOs({
			ethernet: [
				{ ".id": "*1", name: "ether1", "mac-address": "02:AA:00:00:00:01" },
				{ ".id": "*2", name: "lan", "mac-address": "02:AA:00:00:00:02" },
			],
		});
		await run(fake);
		expect(fake.posts[0]?.body.interface).toBe("lan");
	});

	test("an address already there is not added again", async () => {
		const fake = fakeRouterOs({ addresses: [{ ".id": "*5", address: "10.58.0.1/24", interface: "ether2", network: "10.58.0.0", disabled: "false" }] });
		await run(fake);
		expect(fake.posts).toEqual([]);
	});

	test("a lost response that landed never adds a second address", async () => {
		const fake = fakeRouterOs({ postFault: { nth: 1, response: { status: 502, body: "gateway" }, lands: true } });
		await run(fake);
		expect(fake.posts).toHaveLength(1);
		expect(fake.addresses).toHaveLength(2);
	});

	test("a lost response that did not land is retried", async () => {
		const fake = fakeRouterOs({ postFault: { nth: 1, response: { status: 502, body: "gateway" }, lands: false } });
		await run(fake);
		expect(fake.posts).toHaveLength(2);
		expect(fake.addresses).toHaveLength(2);
	});

	test("an empty /ip/address before any write adds nothing until the menu reads back", async () => {
		const fake = fakeRouterOs({ emptyGets: 3 });
		await run(fake);
		expect(fake.posts).toHaveLength(1);
		expect(fake.addresses.filter((r) => r.address === "10.58.0.1/24")).toHaveLength(1);
	});

	test("an empty /ip/address after a lost response that landed is retried, not added on", async () => {
		// The add lands but its response is lost; the reads that follow it answer `[]`.
		const fake = fakeRouterOs({ postFault: { nth: 1, response: { status: 502, body: "gateway" }, lands: true }, emptyAfterPost: 3 });
		await run(fake);
		expect(fake.posts).toHaveLength(1);
		expect(fake.addresses.filter((r) => r.address === "10.58.0.1/24")).toHaveLength(1);
	});

	test("another menu's data is never acted on", async () => {
		const fake = fakeRouterOs({ wrongMenuGets: 2 });
		await run(fake);
		expect(fake.posts).toEqual([{ path: "/ip/address/add", body: { address: "10.58.0.1/24", interface: "ether2" } }]);
	});

	test("a disabled matching row is enabled, not added twice", async () => {
		const fake = fakeRouterOs({ addresses: [{ ".id": "*5", address: "10.58.0.1/24", interface: "ether2", network: "10.58.0.0", disabled: "true" }] });
		await run(fake);
		expect(fake.posts).toEqual([{ path: "/ip/address/set", body: { numbers: "*5", disabled: "no" } }]);
	});

	test("a 4xx fails at once", async () => {
		const fake = fakeRouterOs({ postFault: { nth: 1, response: { status: 400, body: "failure: already have such address" }, lands: false } });
		const err = await run(fake).catch((e) => e);
		expect(err.code).toBe("PROCESS_FAILED");
		expect(err.message).toContain("already have such address");
	});

	test("an address that never reads back fails after a few tries", async () => {
		const fake = fakeRouterOs({ swallow: true });
		const err = await run(fake).catch((e) => e);
		expect(err.code).toBe("PROCESS_FAILED");
		expect(err.message).toContain("still does not read back");
		expect(fake.posts).toHaveLength(3);
	});

	test("a NIC whose MAC never shows fails at the budget", async () => {
		const fake = fakeRouterOs({ ethernet: [{ ".id": "*1", name: "ether1", "mac-address": "02:AA:00:00:00:01" }] });
		const err = await run(fake, NETWORKS, 5000).catch((e) => e);
		expect(err.code).toBe("PROCESS_FAILED");
		expect(err.message).toContain("static addresses did not read back");
		expect(err.message).toContain("MAC");
	});

	test("several NICs, in order", async () => {
		const fake = fakeRouterOs();
		await run(fake, [
			...NETWORKS,
			{ specifier: { type: "tap", ifname: "tap0" }, id: "net2", mac: "02:aa:00:00:00:03", staticAddress: "10.59.0.1/30" },
		]);
		expect(fake.posts.map((p) => p.body.interface)).toEqual(["ether2", "ether3"]);
	});

	test("nothing planned, no requests", async () => {
		const fake = fakeRouterOs();
		await run(fake, [{ specifier: "user", id: "net0" }]);
		expect(fake.posts).toEqual([]);
	});
});
