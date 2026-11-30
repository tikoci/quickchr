import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { formatNetworks } from "../../src/cli/format.ts";
import { QuickCHR } from "../../src/lib/quickchr.ts";
import {
	assertNicPropertiesUnchanged,
	assignMacs,
	deviceArgs,
	hasUserModeNetwork,
	normalizeNetworkInput,
	parseNetworkInput,
	parseNetworkSpecifier,
	resolveAllNetworks,
	resolveStartNetworks,
	type ResolutionContext,
} from "../../src/lib/network.ts";
import { buildNetworkArgs } from "../../src/lib/qemu.ts";
import { loadMachine, saveMachine } from "../../src/lib/state.ts";
import { QuickCHRError, type MachineState, type NetworkConfig, type NetworkInput } from "../../src/lib/types.ts";

/**
 * Per-NIC reported speed and duplex (#335). RouterOS gives an 802.3ad bond member
 * LACP key 0 unless its virtio NIC reports a rate and full duplex; these are the
 * opt-in properties that set them. Omitted properties must emit exactly today's argv.
 */

function invalid(fn: () => unknown): string {
	try {
		fn();
	} catch (e) {
		if (e instanceof QuickCHRError && e.code === "INVALID_NETWORK") return e.message;
		throw e;
	}
	throw new Error("expected INVALID_NETWORK");
}

describe("parseNetworkInput — CLI comma options", () => {
	test("with no options it is exactly parseNetworkSpecifier", () => {
		for (const raw of ["user", "shared", "auto", "vmnet-shared", "wifi", "bridged:en0", "tap:tap0",
			"socket::bond-a", "socket:listen:4001", "socket:connect:4001", "socket:mcast:230.0.0.1:4001"]) {
			expect(parseNetworkInput(raw)).toEqual(parseNetworkSpecifier(raw));
		}
		expect(parseNetworkInput("user")).toBe("user");
	});

	test("a named socket takes speed and duplex", () => {
		expect(parseNetworkInput("socket::bond-a,speed=10000,duplex=full")).toEqual({
			type: "socket", name: "bond-a", speed: 10000, duplex: "full",
		});
	});

	test("a string shorthand becomes its object equivalent", () => {
		expect(parseNetworkInput("user,speed=1000,duplex=full")).toEqual({ type: "user", speed: 1000, duplex: "full" });
		expect(parseNetworkInput("auto,duplex=half")).toEqual({ type: "shared", duplex: "half" });
		expect(parseNetworkInput("wifi,speed=100")).toEqual({ type: "bridged", iface: "wifi", speed: 100 });
	});

	test("the first comma ends a colon-qualified base", () => {
		expect(parseNetworkInput("socket:mcast:230.0.0.1:4001,duplex=half")).toEqual({
			type: "socket-mcast", group: "230.0.0.1", port: 4001, duplex: "half",
		});
		expect(parseNetworkInput("bridged:en0,speed=2500")).toEqual({ type: "bridged", iface: "en0", speed: 2500 });
	});

	test("each property is independently optional, in either order", () => {
		expect(parseNetworkInput("socket::l,speed=1000")).toEqual({ type: "socket", name: "l", speed: 1000 });
		expect(parseNetworkInput("socket::l,duplex=full")).toEqual({ type: "socket", name: "l", duplex: "full" });
		expect(parseNetworkInput("socket::l,duplex=full,speed=1000")).toEqual({
			type: "socket", name: "l", speed: 1000, duplex: "full",
		});
	});

	test("speed takes QEMU's whole int32 range", () => {
		expect(parseNetworkInput("user,speed=1")).toEqual({ type: "user", speed: 1 });
		expect(parseNetworkInput("user,speed=2147483647")).toEqual({ type: "user", speed: 2147483647 });
	});

	test("refuses unknown, repeated, empty and malformed options", () => {
		expect(invalid(() => parseNetworkInput("user,mtu=9000"))).toContain('Unknown network option "mtu"');
		expect(invalid(() => parseNetworkInput("user,speed=10,speed=100"))).toContain("given twice");
		expect(invalid(() => parseNetworkInput("user,"))).toContain("Empty option");
		expect(invalid(() => parseNetworkInput("user,,speed=10"))).toContain("Empty option");
		expect(invalid(() => parseNetworkInput("user,speed=10,"))).toContain("Empty option");
		expect(invalid(() => parseNetworkInput("user,speed"))).toContain("not key=value");
		expect(invalid(() => parseNetworkInput("user,=10"))).toContain("not key=value");
	});

	test("refuses a speed that is not a whole Mbps in range", () => {
		for (const bad of ["0", "-1", "1e4", "0x10", "10G", "10.5", "", " 10", "2147483648", "1000abc"]) {
			expect(invalid(() => parseNetworkInput(`socket::l,speed=${bad}`))).toContain("speed must be");
		}
	});

	test("refuses a duplex other than exactly full or half", () => {
		for (const bad of ["FULL", "Full", "auto", "", "full:x"]) {
			expect(invalid(() => parseNetworkInput(`socket::l,duplex=${bad}`))).toContain("duplex must be");
		}
	});

	test("a colon in an option value is read as the value, not a base qualifier", () => {
		// `full:x` reaches the duplex check (and fails as a duplex), not the socket grammar.
		expect(invalid(() => parseNetworkInput("socket:listen:4001,duplex=full:x"))).toContain("duplex must be");
	});

	test("an error in the base is still the base parser's error", () => {
		expect(invalid(() => parseNetworkInput("socket:listen:0,speed=10"))).toContain("valid port number");
		expect(invalid(() => parseNetworkInput("nope,speed=10"))).toContain("Unknown network specifier");
	});

	test("socket forms refuse extra colon fields, with or without options", () => {
		for (const raw of ["socket:listen:5201:typo", "socket:connect:5201:x", "socket:mcast:230.0.0.1:4001:x"]) {
			invalid(() => parseNetworkSpecifier(raw));
			invalid(() => parseNetworkInput(`${raw},speed=1000`));
		}
	});

	test("parseNetworkSpecifier refuses a comma rather than folding it into a name", () => {
		// Before #335, `bridged:en0,speed=1` became iface "en0,speed=1".
		expect(invalid(() => parseNetworkSpecifier("bridged:en0,speed=1"))).toContain("contains a comma");
	});
});

describe("normalizeNetworkInput — library object forms", () => {
	test("plain and object shorthands store the same string specifier", () => {
		expect(normalizeNetworkInput("user")).toEqual({ specifier: "user" });
		expect(normalizeNetworkInput({ type: "user" })).toEqual({ specifier: "user" });
		expect(normalizeNetworkInput({ type: "shared" })).toEqual({ specifier: "shared" });
		expect(normalizeNetworkInput({ type: "vmnet-shared", duplex: "full" })).toEqual({ specifier: "vmnet-shared", duplex: "full" });
	});

	test("properties are lifted out of the transport specifier", () => {
		expect(normalizeNetworkInput({ type: "socket", name: "x", speed: 10000, duplex: "full" })).toEqual({
			specifier: { type: "socket", name: "x" }, speed: 10000, duplex: "full",
		});
	});

	test("an object without the properties is stored exactly as given", () => {
		// A pre-#335 input keeps its identity, getters and all: nothing re-spreads it.
		class Listen {
			get type() { return "socket-listen" as const; }
			get port() { return 5201; }
			toJSON() { return { type: this.type, port: this.port }; }
		}
		const listen = new Listen();
		const { specifier } = normalizeNetworkInput(listen);
		expect(specifier).toBe(listen);
		expect(deviceArgs(resolveStartNetworks([listen])[0] as NetworkConfig)).toEqual(["-device", "virtio-net-pci,netdev=net0"]);
	});

	test("a getter-backed object with a property keeps its transport fields", () => {
		class Listen {
			get type() { return "socket-listen" as const; }
			get port() { return 5201; }
			get speed() { return 10000; }
			duplex = "full" as const;
			// Caller metadata that isn't part of the transport: never read, never stored.
			get controllerId() { return 42n; }
			get broken(): never { throw new Error("must not be read"); }
			toJSON() { return { type: this.type, port: this.port }; }
		}
		const listen = new Listen();
		expect(normalizeNetworkInput(listen)).toEqual({
			specifier: { type: "socket-listen", port: 5201 }, speed: 10000, duplex: "full",
		});
		expect(() => JSON.stringify(normalizeNetworkInput(listen))).not.toThrow();
		const [config] = resolveStartNetworks([listen]);
		expect(config?.specifier).toEqual({ type: "socket-listen", port: 5201 });
		expect(deviceArgs(config as NetworkConfig)).toEqual(["-device", "virtio-net-pci,netdev=net0,speed=10000,duplex=full"]);
	});

	test("only the transport's own fields are stored, and odd values don't break messages", () => {
		const tagged = { type: "socket", name: "x", speed: 1000, label: "uplink", id: 1n } as unknown as NetworkInput;
		expect(normalizeNetworkInput(tagged)).toEqual({ specifier: { type: "socket", name: "x" }, speed: 1000 });
		const user = { type: "user", speed: 1000, id: 1n } as unknown as NetworkInput;
		expect(normalizeNetworkInput(user)).toEqual({ specifier: "user", speed: 1000 });
		const bad = { type: "socket", name: "x", speed: 1n } as unknown as NetworkInput;
		expect(() => normalizeNetworkInput(bad)).toThrow(/speed must be a whole number of Mbps .* got 1n/);
		expect(() => normalizeNetworkInput(5n as unknown as NetworkInput)).toThrow(/got 5n/);
		// Neither JSON nor String() can print this; the message still comes out.
		const cyclic = Object.create(null) as Record<string, unknown>;
		cyclic.self = cyclic;
		const unprintable = { type: "socket", name: "x", speed: cyclic } as unknown as NetworkInput;
		expect(() => normalizeNetworkInput(unprintable)).toThrow(/got \(unprintable value\)/);
	});

	test("an explicit undefined is the same as omitted", () => {
		expect(normalizeNetworkInput({ type: "socket", name: "x", speed: undefined, duplex: undefined })).toEqual({
			specifier: { type: "socket", name: "x" },
		});
	});

	test("refuses out-of-contract values from untyped callers", () => {
		for (const speed of [0, -1, 1.5, Number.NaN, 2147483648, "1000"]) {
			const input = { type: "user", speed } as unknown as NetworkInput;
			expect(invalid(() => normalizeNetworkInput(input))).toContain("speed must be");
		}
		const duplex = { type: "user", duplex: "FULL" } as unknown as NetworkInput;
		expect(invalid(() => normalizeNetworkInput(duplex))).toContain("duplex must be");
	});
});

describe("resolveStartNetworks — per-NIC properties", () => {
	test("properties stay on the NIC they were given to", () => {
		const nets = resolveStartNetworks([
			{ type: "user" },
			{ type: "socket", name: "bond-a", speed: 10000, duplex: "full" },
			{ type: "socket", name: "bond-b" },
		]);
		expect(nets).toEqual([
			{ specifier: "user", id: "net0" },
			{ specifier: { type: "socket", name: "bond-a" }, id: "net1", speed: 10000, duplex: "full" },
			{ specifier: { type: "socket", name: "bond-b" }, id: "net2" },
		]);
	});

	test("an object-form user NIC is still the user NIC", () => {
		expect(hasUserModeNetwork(resolveStartNetworks([{ type: "user", speed: 1000, duplex: "full" }]))).toBe(true);
	});

	test("properties change neither NIC count, order, ids nor MACs", () => {
		const plain = assignMacs("sun", resolveStartNetworks(["user", { type: "socket", name: "a" }, { type: "socket", name: "b" }]));
		const withProps = assignMacs("sun", resolveStartNetworks([
			{ type: "user", speed: 1000 },
			{ type: "socket", name: "a", speed: 10000, duplex: "full" },
			{ type: "socket", name: "b", duplex: "half" },
		]));
		expect(withProps.map((n) => [n.id, n.mac, n.specifier])).toEqual(plain.map((n) => [n.id, n.mac, n.specifier]));
	});
});

describe("NIC device emission — speed and duplex", () => {
	const linuxCtx: ResolutionContext = {
		platform: { os: "linux", hostArch: "x64", packageManager: "apt", accelAvailable: ["kvm"] },
	};
	const inputs: NetworkInput[] = [
		{ type: "user", speed: 1000, duplex: "full" },
		{ type: "socket-listen", port: 5201, speed: 10000 },
		{ type: "socket-connect", port: 5202, duplex: "half" },
		{ type: "socket-listen", port: 5203 },
	];

	function resolvedDevices(networks: NetworkConfig[]): string[] {
		return resolveAllNetworks(networks, linuxCtx)
			.flatMap((n) => n.resolved?.qemuNetdevArgs ?? [])
			.filter((a) => a.startsWith("virtio-net-pci"));
	}

	function fallbackDevices(networks: NetworkConfig[]): string[] {
		const args: string[] = [];
		buildNetworkArgs(args, {}, networks);
		return args.filter((a) => a.startsWith("virtio-net-pci"));
	}

	for (const [label, devices] of [["resolved", resolvedDevices], ["fallback", fallbackDevices]] as const) {
		test(`${label} path emits exactly the properties each NIC was given`, () => {
			const nets = assignMacs("sun", resolveStartNetworks(inputs));
			const lines = devices(nets);
			expect(lines).toEqual(nets.map((n) => {
				const tail = [n.speed !== undefined ? `speed=${n.speed}` : "", n.duplex ? `duplex=${n.duplex}` : ""]
					.filter(Boolean).map((p) => `,${p}`).join("");
				return `virtio-net-pci,netdev=${n.id},mac=${n.mac}${tail}`;
			}));
			expect(lines[0]).toEndWith(",speed=1000,duplex=full");
			expect(lines[1]).toEndWith(",speed=10000");
			expect(lines[2]).toEndWith(",duplex=half");
			expect(lines[3]).not.toMatch(/speed=|duplex=/);
		});
	}

	test("a NIC without the properties emits the pre-#335 device line", () => {
		expect(deviceArgs({ specifier: "user", id: "net0" })).toEqual(["-device", "virtio-net-pci,netdev=net0"]);
		expect(deviceArgs({ specifier: "user", id: "net0", mac: "02:00:00:00:00:01" }))
			.toEqual(["-device", "virtio-net-pci,netdev=net0,mac=02:00:00:00:00:01"]);
	});
});

function machine(networks: NetworkConfig[], dataDir = process.env.QUICKCHR_DATA_DIR ?? ""): MachineState {
	return {
		name: "nic-props", version: "7.25.2", arch: "x86", cpu: 1, mem: 256,
		networks, ports: {}, packages: [], portBase: 9100, excludePorts: [],
		extraPorts: [], createdAt: new Date(0).toISOString(), status: "stopped",
		machineDir: join(dataDir, "machines", "nic-props"),
	} as unknown as MachineState;
}

describe("persistence", () => {
	const TEST_DIR = join(import.meta.dir, ".tmp-nic-properties");
	const origDataDir = process.env.QUICKCHR_DATA_DIR;

	beforeEach(() => {
		rmSync(TEST_DIR, { recursive: true, force: true });
		process.env.QUICKCHR_DATA_DIR = TEST_DIR;
	});
	afterEach(() => {
		rmSync(TEST_DIR, { recursive: true, force: true });
		if (origDataDir === undefined) delete process.env.QUICKCHR_DATA_DIR;
		else process.env.QUICKCHR_DATA_DIR = origDataDir;
	});

	test("machine.json keeps speed and duplex, so a restart emits them again", () => {
		const networks = assignMacs("nic-props", resolveStartNetworks([
			"user", { type: "socket", name: "bond-a", speed: 10000, duplex: "full" },
		]));
		saveMachine(machine(networks));
		const reloaded = loadMachine("nic-props");
		expect(reloaded?.networks[1]).toMatchObject({ speed: 10000, duplex: "full" });
		const args: string[] = [];
		buildNetworkArgs(args, {}, reloaded?.networks ?? []);
		expect(args.filter((a) => a.startsWith("virtio-net-pci"))[1]).toEndWith(",speed=10000,duplex=full");
	});

	test("start() on an existing machine refuses a changed value before any I/O", async () => {
		saveMachine(machine(assignMacs("nic-props", resolveStartNetworks(["user"]))));
		const err = await QuickCHR.start({ name: "nic-props", version: "7.25.2", networks: [{ type: "user", speed: 1000 }] })
			.then(() => undefined, (e: unknown) => e);
		expect(err).toBeInstanceOf(QuickCHRError);
		expect((err as QuickCHRError).code).toBe("INVALID_NETWORK");
		expect((err as QuickCHRError).message).toContain("set when a machine is created");
	});

	test("legacy state without the fields boots with today's argv", () => {
		const networks = assignMacs("nic-props", resolveStartNetworks(["user", { type: "socket", name: "bond-a" }]));
		saveMachine(machine(networks));
		const reloaded = loadMachine("nic-props");
		expect(reloaded?.networks.every((n) => !("speed" in n) && !("duplex" in n))).toBe(true);
	});
});

describe("existing machines — properties are fixed at creation", () => {
	const stored = resolveStartNetworks(["user", { type: "socket", name: "bond-a", speed: 10000, duplex: "full" }]);

	test("restating the stored values, or omitting them, is accepted", () => {
		assertNicPropertiesUnchanged(undefined, stored, "lab");
		assertNicPropertiesUnchanged(["user", { type: "socket", name: "bond-a" }], stored, "lab");
		assertNicPropertiesUnchanged(["user", { type: "socket", name: "bond-a", speed: 10000, duplex: "full" }], stored, "lab");
		assertNicPropertiesUnchanged(["user", { type: "socket", name: "bond-a", duplex: "full" }], stored, "lab");
	});

	test("a different or new value is refused, naming the port", () => {
		expect(invalid(() => assertNicPropertiesUnchanged([{ type: "user", speed: 1000 }], stored, "lab")))
			.toContain("ether1 has no speed, no duplex");
		expect(invalid(() => assertNicPropertiesUnchanged(["user", { type: "socket", name: "bond-a", duplex: "half" }], stored, "lab")))
			.toContain("ether2 has speed=10000, duplex=full");
		expect(invalid(() => assertNicPropertiesUnchanged(["user", "user", { type: "user", speed: 1 }], stored, "lab")))
			.toContain("ether3 has no such NIC");
	});

	test("reordered links are refused, not matched by position", () => {
		const pair = resolveStartNetworks([
			{ type: "socket", name: "a", speed: 1000 },
			{ type: "socket", name: "b", speed: 10000 },
		]);
		// Same speeds position by position, but each link would keep its old value.
		expect(invalid(() => assertNicPropertiesUnchanged([
			{ type: "socket", name: "b", speed: 1000 },
			{ type: "socket", name: "a", speed: 10000 },
		], pair, "lab"))).toContain('ether1 is {"type":"socket","name":"a"}, not {"type":"socket","name":"b"}');
		// Key order and the shorthand form don't count as a different transport.
		assertNicPropertiesUnchanged([{ name: "a", type: "socket", speed: 1000 } as NetworkInput], pair, "lab");
		assertNicPropertiesUnchanged([{ type: "user", speed: 10000, duplex: "full" }], resolveStartNetworks(["user,speed=10000,duplex=full"].map(parseNetworkInput)), "lab");
	});
});

describe("display", () => {
	test("formatNetworks reads back the --add-network suffix", () => {
		expect(formatNetworks([
			{ specifier: "user", id: "net0" },
			{ specifier: { type: "socket", name: "bond-a" }, id: "net1", speed: 10000, duplex: "full" },
			{ specifier: { type: "socket", name: "bond-b" }, id: "net2", duplex: "half" },
		])).toBe("user, socket::bond-a,speed=10000,duplex=full, socket::bond-b,duplex=half");
	});
});

describe("CLI", () => {
	const TEST_DIR = join(import.meta.dir, ".tmp-nic-properties-cli");
	const CLI = join(import.meta.dir, "../../src/cli/index.ts");

	afterEach(() => rmSync(TEST_DIR, { recursive: true, force: true }));

	async function run(args: string[]): Promise<{ code: number; out: string }> {
		const proc = Bun.spawn([process.execPath, CLI, ...args], {
			env: { ...process.env, QUICKCHR_DATA_DIR: TEST_DIR, HOME: join(TEST_DIR, "home"), NO_COLOR: "1", QUICKCHR_NO_PROMPT: "1", QUICKCHR_NO_TIPS: "1" },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
		]);
		return { code, out: `${stdout}${stderr}` };
	}

	test("start with no target still refuses a malformed option", async () => {
		const { code, out } = await run(["start", "--add-network", "user,speed=fast"]);
		expect(code).not.toBe(0);
		expect(out).toContain("speed must be");
	});

	test("start on an existing machine refuses a changed value, dry run included", async () => {
		const orig = process.env.QUICKCHR_DATA_DIR;
		process.env.QUICKCHR_DATA_DIR = TEST_DIR;
		try {
			saveMachine(machine(assignMacs("nic-props", resolveStartNetworks(["user"])), TEST_DIR));
		} finally {
			if (orig === undefined) delete process.env.QUICKCHR_DATA_DIR;
			else process.env.QUICKCHR_DATA_DIR = orig;
		}
		const { code, out } = await run(["start", "nic-props", "--add-network", "user,speed=1000", "--no-wait", "--dry-run"]);
		expect(code).not.toBe(0);
		expect(out).toContain("set when a machine is created");
	});

	test("a malformed option is refused before any machine state exists", async () => {
		const { code, out } = await run(["add", "lab", "--version", "7.25.2", "--arch", "x86",
			"--add-network", "user", "--add-network", "socket::bond-a,speed=fast"]);
		expect(code).not.toBe(0);
		expect(out).toContain("speed must be");
		const machines = join(TEST_DIR, "machines");
		expect(existsSync(machines) ? readdirSync(machines) : []).toEqual([]);
	});
});
