import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:net";
import { portAssignmentFlagValues } from "../../src/cli/flags.ts";
import { QuickCHR } from "../../src/lib/quickchr.ts";
import {
	faultIds,
	normalizeFaultChanges,
	parseChardevList,
	parseFaultAssignments,
	faultInPlace,
	parseFilters,
	sinkState,
	planFaultSteps,
	resolveFaultTargets,
} from "../../src/lib/fault.ts";
import { loadMachine, saveMachine } from "../../src/lib/state.ts";
import type { MachineState, NetworkConfig, NicFault } from "../../src/lib/types.ts";

type FakeFilter = { type: string; netdev: string; queue: string; outdev?: string; indev?: string; status?: string };

/**
 * NIC faults (#369) without a guest: validation, ids, the HMP plan, and the locked
 * sequence against a fake HMP that keeps QEMU's object and chardev state and answers
 * with QEMU 11.1.2's reply texts. Frames and carrier on a real CHR are in
 * test/integration/link-fault.test.ts.
 *
 * The monitor fake binds a Unix socket, so those tests skip on Windows (as link.test.ts).
 */

const TEST_DIR = join(tmpdir(), "quickchr-tmp-fault");
const CLI = join(import.meta.dir, "../../src/cli/index.ts");
const origDataDir = process.env.QUICKCHR_DATA_DIR;

const THREE_PORTS: NetworkConfig[] = [
	{ specifier: "user", id: "net0" },
	{ specifier: { type: "socket", name: "a" }, id: "net1" },
	{ specifier: { type: "socket", name: "b" }, id: "net2" },
];

function machine(name: string, overrides: Partial<MachineState> = {}): MachineState {
	return {
		name,
		version: "7.25.2",
		arch: "x86",
		cpu: 1,
		mem: 512,
		networks: THREE_PORTS,
		ports: {},
		packages: [],
		portBase: 9140,
		excludePorts: [],
		extraPorts: [],
		createdAt: "2026-01-01T00:00:00.000Z",
		status: "stopped",
		machineDir: join(TEST_DIR, "machines", name),
		...overrides,
	};
}

function running(name: string, overrides: Partial<MachineState> = {}): MachineState {
	const state = machine(name, { status: "running", pid: process.pid, ...overrides });
	saveMachine(state);
	return state;
}

interface FakeQemu {
	server: Server;
	commands: string[];
	filters: Map<string, FakeFilter>;
	chardevs: Map<string, string>;
}

/** `info network` as QEMU 11.1.2 prints it: each NIC and netdev, then its filters in order. */
function infoNetwork(filters: ReadonlyMap<string, FakeFilter>): string {
	const lines: string[] = [];
	for (const [i, nic] of THREE_PORTS.entries()) {
		lines.push(`virtio-net-pci.${i}: index=0,type=nic,model=virtio-net-pci,macaddr=52:54:00:12:34:5${i}`);
		lines.push(` \\ ${nic.id}: index=0,type=${i === 0 ? "user,net=10.0.2.0,restrict=off" : `dgram,udp=/x/${nic.id}.0.sock:/x/${nic.id}.1.sock`}`);
		const mine = [...filters].filter(([, f]) => f.netdev === nic.id);
		if (mine.length > 0) lines.push("filters:");
		for (const [id, f] of mine) {
			lines.push(f.type === "filter-redirector"
				? `  - ${id}: type=filter-redirector,vnet_hdr_support=false,indev=${f.indev ?? ""},outdev=${f.outdev ?? ""},position=head,status=${f.status ?? "on"},insert=behind,netdev=${f.netdev},queue=${f.queue}`
				: `  - ${id}: type=${f.type},file=/tmp/a,b.pcap,maxlen=65536,position=tail,status=on,insert=behind,netdev=${f.netdev},queue=${f.queue}`);
		}
	}
	return lines.join("\r\n");
}

/** A stand-in for QEMU's HMP over the filter and chardev commands `fault()` uses, with
 *  QEMU 11.1.2's reply texts. `refuse` answers a command with an error instead. */
async function fakeQemu(machineDir: string, refuse: (command: string) => string | undefined = () => undefined): Promise<FakeQemu> {
	const commands: string[] = [];
	const filters = new Map<string, FakeFilter>();
	const chardevs = new Map<string, string>([["compat_monitor0", "chardev-socket"]]);
	const netdevs = new Set(THREE_PORTS.map((n) => n.id));
	const routes: Array<[RegExp, (m: string[]) => string]> = [
		[/^info network$/, () => infoNetwork(filters)],
		[/^qom-list \/chardevs$/, () =>
			["type (string)", ...[...chardevs].map(([id, type]) => `${id} (child<${type}>)`)].join("\r\n")],
		[/^chardev-add null,id=(\S+)$/, ([, id = ""]) => {
			if (chardevs.has(id)) return `Error: attempt to add duplicate property '${id}' to object (type 'container')`;
			chardevs.set(id, "chardev-null");
			return "";
		}],
		[/^object_add filter-redirector,id=([^,]+),netdev=([^,]+),queue=([^,]+),outdev=([^,]+),position=head$/, ([, id = "", netdev = "", queue = "", outdev = ""]) => {
			if (filters.has(id)) return `Error: attempt to add duplicate property '${id}' to object (type 'container')`;
			if (!netdevs.has(netdev)) return "Error: Parameter 'netdev' expects a network backend id";
			if (!chardevs.has(outdev)) return `Error: Device '${outdev}' not found`;
			filters.set(id, { type: "filter-redirector", netdev, queue, outdev });
			return "";
		}],
		[/^qom-set \/objects\/(\S+) queue (\S+)$/, ([, id = "", queue = ""]) => {
			const f = filters.get(id);
			if (!f) return `Error: Device '/objects/${id}' not found`;
			f.queue = queue;
			return "";
		}],
		[/^object_del (\S+)$/, ([, id = ""]) => (filters.delete(id) ? "" : `Error: object '${id}' not found`)],
		[/^chardev-remove (\S+)$/, ([, id = ""]) => {
			if (!chardevs.has(id)) return `Error: Chardev '${id}' not found`;
			if ([...filters.values()].some((f) => f.outdev === id || f.indev === id)) return `Error: Chardev '${id}' is busy`;
			chardevs.delete(id);
			return "";
		}],
	];
	const answer = (command: string): string => {
		const refused = refuse(command);
		if (refused !== undefined) return refused;
		for (const [re, handle] of routes) {
			const m = re.exec(command);
			if (m) return handle([...m]);
		}
		return `unknown command: '${command}'`;
	};
	const server = createServer((sock) => {
		sock.write("(qemu) ");
		sock.on("data", (data) => {
			const command = data.toString().trim();
			commands.push(command);
			const reply = answer(command);
			sock.write(`${command}\r\n${reply ? `${reply}\r\n` : ""}(qemu) `);
		});
	});
	mkdirSync(machineDir, { recursive: true });
	await new Promise<void>((resolve) => server.listen(join(machineDir, "monitor.sock"), resolve));
	return { server, commands, filters, chardevs };
}

async function closeServer(server: Server): Promise<void> {
	await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
}

async function runQuickchr(args: string[]) {
	const proc = Bun.spawn([process.execPath, CLI, ...args], {
		env: {
			...process.env,
			QUICKCHR_DATA_DIR: TEST_DIR,
			HOME: join(TEST_DIR, "home"),
			NO_COLOR: "1",
			QUICKCHR_NO_PROMPT: "1",
			QUICKCHR_NO_TIPS: "1",
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { stdout, stderr, exitCode };
}

function instanceOf(name: string) {
	const instance = QuickCHR.get(name);
	if (!instance) throw new Error("seeded machine did not load");
	return instance;
}

beforeEach(() => {
	rmSync(TEST_DIR, { recursive: true, force: true });
	mkdirSync(TEST_DIR, { recursive: true });
	process.env.QUICKCHR_DATA_DIR = TEST_DIR;
});

afterEach(() => {
	rmSync(TEST_DIR, { recursive: true, force: true });
	if (origDataDir === undefined) delete process.env.QUICKCHR_DATA_DIR;
	else process.env.QUICKCHR_DATA_DIR = origDataDir;
});

describe("normalizeFaultChanges", () => {
	test("single and batch forms produce the same change list", () => {
		expect(normalizeFaultChanges("ether3", { drop: "egress" })).toEqual([{ port: "ether3", drop: "egress" }]);
		expect(normalizeFaultChanges({ ether3: { drop: "egress" } })).toEqual([{ port: "ether3", drop: "egress" }]);
		expect(normalizeFaultChanges("ether3", null)).toEqual([{ port: "ether3", drop: null }]);
	});

	test("port and drop are case-insensitive; a repeated port keeps its last value at its first position", () => {
		expect(normalizeFaultChanges({ Ether3: { drop: "EGRESS" as NicFault["drop"] }, ether2: null, ether3: { drop: "both" } })).toEqual([
			{ port: "ether3", drop: "both" },
			{ port: "ether2", drop: null },
		]);
	});

	test("refuses a missing fault, a string, an unknown key, a bad drop, a mixed call and an empty batch", () => {
		expect(() => normalizeFaultChanges("ether3")).toThrow(/needs a fault/);
		expect(() => normalizeFaultChanges("ether3", "egress" as unknown as NicFault)).toThrow(/must be \{ drop:/);
		expect(() => normalizeFaultChanges("ether3", { drop: "egress", loss: 30 } as unknown as NicFault)).toThrow(/unknown option "loss"/);
		expect(() => normalizeFaultChanges("ether3", { drop: "sideways" } as unknown as NicFault)).toThrow(/"egress", "ingress" or "both"/);
		expect(() => normalizeFaultChanges("ether3", {} as NicFault)).toThrow(/"egress", "ingress" or "both"/);
		expect(() => normalizeFaultChanges({ ether3: null }, null)).toThrow(/not both/);
		expect(() => normalizeFaultChanges({})).toThrow(/no ports/);
		expect(() => normalizeFaultChanges("bond0", null)).toThrow(/Unknown fault port "bond0"/);
	});
});

describe("parseFaultAssignments and --fault occurrences", () => {
	test("none clears; last value per port wins; one bad value refuses all", () => {
		expect(parseFaultAssignments(["ether3=egress", "ether2=Both", "ether3=none"])).toEqual({ ether3: null, ether2: { drop: "both" } });
		expect(() => parseFaultAssignments(["ether3=egress", "ether2"])).toThrow(/--fault takes <port>=egress\|ingress\|both\|none/);
		expect(() => parseFaultAssignments(["ether3=off"])).toThrow(/"egress", "ingress" or "both"/);
	});

	test("every occurrence is read from argv; a bare --fault or --no-fault is an error", () => {
		expect(portAssignmentFlagValues(["lab", "--fault", "ether3=egress", "--fault=ether2=none"], "fault")).toEqual({ values: ["ether3=egress", "ether2=none"] });
		expect(portAssignmentFlagValues(["lab", "--fault"], "fault").error).toContain("--fault is missing its value: --fault <port>=egress|ingress|both|none");
		expect(portAssignmentFlagValues(["lab", "--no-fault"], "fault").error).toContain("e.g. --fault ether3=none");
	});
});

describe("ids, targets, plan and replies", () => {
	test("etherN maps to net<N-1>, with one filter and one sink id per port", () => {
		expect(faultIds("net2")).toEqual({ filterId: "fault2", sinkId: "fault2-sink" });
		expect(resolveFaultTargets([{ port: "ether3", drop: "egress" }], THREE_PORTS, "m")).toEqual([
			{ port: "ether3", drop: "egress", netdev: "net2", filterId: "fault2", sinkId: "fault2-sink" },
		]);
		expect(() => resolveFaultTargets([{ port: "ether4", drop: null }], THREE_PORTS, "m")).toThrow(/has no ether4: it has 3 quickchr NICs \(ether1–ether3\)/);
	});

	test("the plan goes from the current fault to the wanted one with the fewest steps", () => {
		const t = (drop: NicFault["drop"] | null) => resolveFaultTargets([{ port: "ether2", drop }], THREE_PORTS, "m")[0] as NonNullable<ReturnType<typeof resolveFaultTargets>[0]>;
		expect(planFaultSteps(t("egress"), "egress", false)).toEqual([]);
		expect(planFaultSteps(t(null), null, false)).toEqual([]);
		expect(planFaultSteps(t("egress"), null, false).map((s) => s.command)).toEqual([
			"chardev-add null,id=fault1-sink",
			"object_add filter-redirector,id=fault1,netdev=net1,queue=rx,outdev=fault1-sink,position=head",
		]);
		expect(planFaultSteps(t("ingress"), null, true).map((s) => s.command)).toEqual([
			"chardev-remove fault1-sink",
			"chardev-add null,id=fault1-sink",
			"object_add filter-redirector,id=fault1,netdev=net1,queue=tx,outdev=fault1-sink,position=head",
		]);
		expect(planFaultSteps(t("both"), "egress", false).map((s) => s.command)).toEqual(["qom-set /objects/fault1 queue all"]);
		expect(planFaultSteps(t(null), "ingress", false).map((s) => s.command)).toEqual(["object_del fault1", "chardev-remove fault1-sink"]);
	});

	test("QEMU 11.1.2 snapshots: ours, none, someone else's filter or chardev", () => {
		// Verbatim from QEMU 11.1.2 (a boot filter-dump on net1 and an added fault1).
		const real = parseFilters([
			"virtio-net-pci.1: index=0,type=nic,model=virtio-net-pci,macaddr=52:54:00:12:34:57",
			" \\ net1: index=0,type=user,net=10.0.2.0,restrict=off",
			"filters:",
			"  - fault1: type=filter-redirector,vnet_hdr_support=false,indev=,outdev=fault1-sink,position=head,status=on,insert=behind,netdev=net1,queue=all",
			"  - cap1: type=filter-dump,file=/tmp/cap1.pcap,maxlen=65536,position=tail,status=on,insert=behind,netdev=net1,queue=all",
		].join("\r\n"));
		expect([...real.keys()]).toEqual(["fault1", "cap1"]);
		const ids = { netdev: "net1", ...faultIds("net1") };
		const nullSink = new Map([["fault1-sink", "chardev-null"]]);
		expect(faultInPlace(ids, real, nullSink)).toEqual({ drop: "both" });
		expect(faultInPlace({ netdev: "net2", ...faultIds("net2") }, real, nullSink)).toEqual({ drop: null });
		const foreign = new Map([["fault1", { type: "filter-dump", props: { netdev: "net1", queue: "rx" } }]]);
		expect(faultInPlace(ids, foreign, nullSink)).toMatchObject({ conflict: expect.stringContaining("did not create (type=filter-dump, netdev=net1)") });
		const elsewhere = new Map([["fault1", { type: "filter-redirector", props: { netdev: "net2", outdev: "fault1-sink", queue: "rx" } }]]);
		expect(faultInPlace(ids, elsewhere, nullSink)).toHaveProperty("conflict");
		// Our shape, but writing to someone else's socket chardev; or switched off by hand.
		expect(faultInPlace(ids, real, new Map([["fault1-sink", "chardev-socket"]]))).toMatchObject({ conflict: expect.stringContaining("which is a chardev-socket") });
		expect(faultInPlace(ids, real, new Map())).toMatchObject({ conflict: expect.stringContaining("which is missing") });
		const off = new Map([["fault1", { type: "filter-redirector", props: { netdev: "net1", outdev: "fault1-sink", indev: "", queue: "rx", status: "off" } }]]);
		expect(faultInPlace(ids, off, nullSink)).toMatchObject({ conflict: expect.stringContaining("switched off outside fault() (status=off)") });

		const chardevs = parseChardevList("type (string)\r\nx2 (child<chardev-null>)\r\ncompat_monitor0 (child<chardev-socket>)\r\nfault1-sink (child<chardev-null>)\r\n");
		expect([...chardevs]).toEqual([["x2", "chardev-null"], ["compat_monitor0", "chardev-socket"], ["fault1-sink", "chardev-null"]]);
		expect(sinkState("fault2-sink", chardevs, new Map())).toBe("free");
		expect(sinkState("fault1-sink", chardevs, new Map())).toBe("stale");
		expect(sinkState("fault1-sink", chardevs, real)).toHaveProperty("conflict");
		expect(sinkState("compat_monitor0", chardevs, new Map())).toMatchObject({ conflict: expect.stringContaining("chardev-socket") });
	});
});

describe("ChrInstance.fault() without a guest", () => {
	test("a stopped machine is MACHINE_STOPPED, for fault() and faults()", async () => {
		saveMachine(machine("fault-stopped"));
		const instance = instanceOf("fault-stopped");
		await expect(instance.fault("ether3", { drop: "egress" })).rejects.toMatchObject({ code: "MACHINE_STOPPED" });
		await expect(instance.faults()).rejects.toMatchObject({ code: "MACHINE_STOPPED" });
	});

	test("an invalid batch sends nothing", async () => {
		if (process.platform === "win32") return;
		const state = running("fault-invalid");
		const qemu = await fakeQemu(state.machineDir);
		try {
			const instance = instanceOf("fault-invalid");
			await expect(instance.fault({ ether2: { drop: "egress" }, ether9: null })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
			await expect(instance.fault({ ether2: { drop: "egress" }, ether3: { drop: "loss" } as unknown as NicFault })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
			expect(qemu.commands).toEqual([]);
		} finally {
			await closeServer(qemu.server);
		}
	});

	test("add, repeat, change direction in place, read back, clear — and nothing persisted", async () => {
		if (process.platform === "win32") return;
		const state = running("fault-cycle");
		const before = JSON.stringify(loadMachine("fault-cycle"));
		const qemu = await fakeQemu(state.machineDir);
		try {
			const instance = instanceOf("fault-cycle");
			await instance.fault("ether3", { drop: "egress" });
			expect(qemu.commands).toEqual([
				"info network",
				"qom-list /chardevs",
				"chardev-add null,id=fault2-sink",
				"object_add filter-redirector,id=fault2,netdev=net2,queue=rx,outdev=fault2-sink,position=head",
			]);
			expect(await instance.faults()).toEqual({ ether3: { drop: "egress" } });

			qemu.commands.length = 0;
			await instance.fault("ether3", { drop: "egress" });
			expect(qemu.commands).toEqual(["info network", "qom-list /chardevs"]);

			qemu.commands.length = 0;
			await instance.fault({ ether3: { drop: "both" }, ether2: { drop: "ingress" } });
			expect(qemu.commands).toEqual([
				"info network",
				"qom-list /chardevs",
				"qom-set /objects/fault2 queue all",
				"chardev-add null,id=fault1-sink",
				"object_add filter-redirector,id=fault1,netdev=net1,queue=tx,outdev=fault1-sink,position=head",
			]);
			expect(await instance.faults()).toEqual({ ether2: { drop: "ingress" }, ether3: { drop: "both" } });

			await instance.fault({ ether2: null, ether3: null, ether1: null });
			expect(qemu.filters.size).toBe(0);
			expect([...qemu.chardevs.keys()]).toEqual(["compat_monitor0"]);
			expect(await instance.faults()).toEqual({});
			expect(JSON.stringify(loadMachine("fault-cycle"))).toBe(before);
		} finally {
			await closeServer(qemu.server);
		}
	});

	test("a sink left behind by an earlier failure is removed before a new one is added", async () => {
		if (process.platform === "win32") return;
		const state = running("fault-stale");
		const qemu = await fakeQemu(state.machineDir);
		qemu.chardevs.set("fault1-sink", "chardev-null");
		try {
			await instanceOf("fault-stale").fault("ether2", { drop: "egress" });
			expect(qemu.commands.slice(2)).toEqual([
				"chardev-remove fault1-sink",
				"chardev-add null,id=fault1-sink",
				"object_add filter-redirector,id=fault1,netdev=net1,queue=rx,outdev=fault1-sink,position=head",
			]);
			expect(qemu.filters.get("fault1")).toEqual({ type: "filter-redirector", netdev: "net1", queue: "rx", outdev: "fault1-sink" });
		} finally {
			await closeServer(qemu.server);
		}
	});

	test("a refused filter removes its sink again and names what applied and what did not", async () => {
		if (process.platform === "win32") return;
		const state = running("fault-refused");
		const qemu = await fakeQemu(state.machineDir, (command) =>
			command.startsWith("object_add filter-redirector,id=fault2,") ? "Error: Vhost is not supported" : undefined,
		);
		try {
			const error = await instanceOf("fault-refused")
				.fault({ ether2: { drop: "egress" }, ether3: { drop: "both" }, ether1: { drop: "ingress" } })
				.catch((e: unknown) => e);
			expect(error).toMatchObject({ code: "PROCESS_FAILED" });
			const message = (error as Error).message;
			expect(message).toContain("failed at ether3=both (fault2)");
			expect(message).toContain(`QEMU answered "Error: Vhost is not supported"`);
			expect(message).toContain("ether3 has no fault; its sink chardev was removed again");
			expect(message).toContain("Already applied: ether2=egress.");
			expect(message).toContain("Not attempted: ether1=ingress.");
			expect(qemu.commands.at(-1)).toBe("chardev-remove fault2-sink");
			expect([...qemu.filters.keys()]).toEqual(["fault1"]);
			expect([...qemu.chardevs.keys()]).toEqual(["compat_monitor0", "fault1-sink"]);
		} finally {
			await closeServer(qemu.server);
		}
	});

	test("a refused direction change leaves the port's drop as it was", async () => {
		if (process.platform === "win32") return;
		const state = running("fault-requeue");
		const qemu = await fakeQemu(state.machineDir, (command) => (command.startsWith("qom-set") ? "Error: Property 'queue' is read-only" : undefined));
		try {
			const instance = instanceOf("fault-requeue");
			await instance.fault("ether2", { drop: "egress" });
			await expect(instance.fault("ether2", { drop: "ingress" })).rejects.toThrow(/ether2 still drops egress\. No earlier port was changed\./);
			expect(qemu.filters.get("fault1")?.queue).toBe("rx");
		} finally {
			await closeServer(qemu.server);
		}
	});

	test("a clear whose sink QEMU keeps says the drop is gone, and a retried clear removes the sink", async () => {
		if (process.platform === "win32") return;
		const state = running("fault-sink-kept");
		let keepSink = true;
		const qemu = await fakeQemu(state.machineDir, (command) =>
			keepSink && command === "chardev-remove fault1-sink" ? "Error: Chardev 'fault1-sink' is busy" : undefined);
		try {
			const instance = instanceOf("fault-sink-kept");
			await instance.fault("ether2", { drop: "both" });
			await expect(instance.fault("ether2", null)).rejects.toThrow(/The drop on ether2 is cleared; only its sink chardev fault1-sink is left, and the next fault\(\) on ether2 tries to remove it again/);
			expect(qemu.filters.size).toBe(0);
			expect(await instance.faults()).toEqual({});
			keepSink = false;
			qemu.commands.length = 0;
			await instance.fault("ether2", null);
			expect(qemu.commands).toEqual(["info network", "qom-list /chardevs", "chardev-remove fault1-sink"]);
			expect([...qemu.chardevs.keys()]).toEqual(["compat_monitor0"]);
		} finally {
			await closeServer(qemu.server);
		}
	});

	test("a filter or chardev quickchr did not create is never reported or touched", async () => {
		if (process.platform === "win32") return;
		const state = running("fault-foreign");
		const qemu = await fakeQemu(state.machineDir);
		// A qemuArgs capture that happens to be called fault1, and a socket chardev named like a sink.
		qemu.filters.set("fault1", { type: "filter-dump", netdev: "net1", queue: "rx" });
		qemu.chardevs.set("fault2-sink", "chardev-socket");
		try {
			const instance = instanceOf("fault-foreign");
			expect(await instance.faults()).toEqual({});
			await expect(instance.fault("ether2", null)).rejects.toMatchObject({ code: "STATE_ERROR", message: expect.stringContaining(`filter "fault1" that quickchr did not create (type=filter-dump, netdev=net1)`) });
			await expect(instance.fault("ether2", { drop: "egress" })).rejects.toMatchObject({ code: "STATE_ERROR" });
			await expect(instance.fault("ether3", { drop: "egress" })).rejects.toThrow(`chardev "fault2-sink" (chardev-socket) that quickchr did not create`);
			expect(qemu.commands.filter((c) => c !== "info network" && c !== "qom-list /chardevs")).toEqual([]);
			expect(qemu.filters.get("fault1")?.type).toBe("filter-dump");
		} finally {
			await closeServer(qemu.server);
		}
	});

	test("faults() rereads the filters around the chardevs until both reads agree", async () => {
		if (process.platform === "win32") return;
		const state = running("fault-reread");
		let reads = 0;
		let unstable = false;
		const qemu = await fakeQemu(state.machineDir, (command) => {
			if (command !== "info network") return undefined;
			reads++;
			if (unstable) return `changed ${reads}`;
			return reads === 1 ? "filters:" : undefined; // the first read differs from the second
		});
		try {
			const instance = instanceOf("fault-reread");
			qemu.filters.set("fault1", { type: "filter-redirector", netdev: "net1", queue: "tx", outdev: "fault1-sink" });
			qemu.chardevs.set("fault1-sink", "chardev-null");
			expect(await instance.faults()).toEqual({ ether2: { drop: "ingress" } });
			expect(qemu.commands).toEqual(["info network", "qom-list /chardevs", "info network", "info network", "qom-list /chardevs", "info network"]);
			unstable = true;
			await expect(instance.faults()).rejects.toThrow(/kept changing while they were read \(5 attempts\)/);
		} finally {
			await closeServer(qemu.server);
		}
	});

	test("a reply with \"(qemu)\" inside a line is not cut short at it", async () => {
		if (process.platform === "win32") return;
		const state = running("fault-prompt");
		// A capture in a directory named "lab (qemu)", printed (as QEMU flushes it) one line
		// per chunk, then the fault line and the real prompt.
		const capture = "  - cap0: type=filter-dump,file=/tmp/lab (qemu)/x.pcap,maxlen=65536,position=tail,status=on,insert=behind,netdev=net0,queue=all";
		const fault = "  - fault1: type=filter-redirector,vnet_hdr_support=false,indev=,outdev=fault1-sink,position=head,status=on,insert=behind,netdev=net1,queue=rx";
		const server = createServer((sock) => {
			sock.write("QEMU monitor\r\n(qemu) ");
			sock.on("data", async (data) => {
				const command = data.toString().trim();
				if (command === "info network") {
					sock.write(`${command}\r\nfilters:\r\n${capture}\r\n`);
					await Bun.sleep(20);
					sock.write(`filters:\r\n${fault}\r\n`);
					await Bun.sleep(20);
					sock.write("(qemu) ");
				} else {
					sock.write(`${command}\r\ntype (string)\r\nfault1-sink (child<chardev-null>)\r\n(qemu) `);
				}
			});
		});
		mkdirSync(state.machineDir, { recursive: true });
		await new Promise<void>((resolve) => server.listen(join(state.machineDir, "monitor.sock"), resolve));
		try {
			expect(await instanceOf("fault-prompt").faults()).toEqual({ ether2: { drop: "egress" } });
		} finally {
			await closeServer(server);
		}
	});

	test("faults() retries an A → B → A read whose chardev list lacks a filter's sink", async () => {
		if (process.platform === "win32") return;
		const state = running("fault-aba");
		let chardevReads = 0;
		const qemu = await fakeQemu(state.machineDir, (command) => {
			if (command !== "qom-list /chardevs") return undefined;
			// First chardev read lands while a batch had cleared ether2 (sink gone) and a
			// second had not yet restored it; both filter reads around it show fault1.
			return ++chardevReads === 1 ? "type (string)\r\ncompat_monitor0 (child<chardev-socket>)" : undefined;
		});
		try {
			const instance = instanceOf("fault-aba");
			qemu.filters.set("fault1", { type: "filter-redirector", netdev: "net1", queue: "rx", outdev: "fault1-sink" });
			qemu.chardevs.set("fault1-sink", "chardev-null");
			expect(await instance.faults()).toEqual({ ether2: { drop: "egress" } });
			expect(chardevReads).toBe(2);
		} finally {
			await closeServer(qemu.server);
		}
	});

	test("a filter switched off outside fault() is not reported, and fault() refuses it", async () => {
		if (process.platform === "win32") return;
		const state = running("fault-off");
		const qemu = await fakeQemu(state.machineDir);
		try {
			const instance = instanceOf("fault-off");
			await instance.fault("ether2", { drop: "egress" });
			const filter = qemu.filters.get("fault1");
			if (!filter) throw new Error("fault1 was not created");
			filter.status = "off"; // what monitor("qom-set /objects/fault1 status off") leaves
			expect(await instance.faults()).toEqual({});
			const before = qemu.commands.length;
			await expect(instance.fault("ether2", null)).rejects.toMatchObject({ code: "STATE_ERROR", message: expect.stringContaining("status=off") });
			expect(qemu.commands.slice(before)).toEqual(["info network", "qom-list /chardevs"]);
		} finally {
			await closeServer(qemu.server);
		}
	});

	test("a monitor that closes mid-change reports the port's outcome as unknown", async () => {
		if (process.platform === "win32") return;
		const state = running("fault-drop");
		const commands: string[] = [];
		const server = createServer((sock) => {
			sock.write("(qemu) ");
			sock.on("data", (data) => {
				const command = data.toString().trim();
				commands.push(command);
				if (command.startsWith("object_add")) sock.destroy();
				else if (command === "qom-list /chardevs") sock.write(`${command}\r\ntype (string)\r\n(qemu) `);
				else sock.write(`${command}\r\n(qemu) `);
			});
		});
		mkdirSync(state.machineDir, { recursive: true });
		await new Promise<void>((resolve) => server.listen(join(state.machineDir, "monitor.sock"), resolve));
		try {
			const error = await instanceOf("fault-drop").fault({ ether2: { drop: "egress" }, ether3: null }).catch((e: unknown) => e);
			expect(error).toMatchObject({ code: "PROCESS_FAILED" });
			expect((error as Error).message).toContain("Whether ether2 changed is unknown.");
			expect((error as Error).message).toContain("Not attempted: ether3=none.");
		} finally {
			await closeServer(server);
		}
	});
});

describe("quickchr set --fault and list", () => {
	test("applies repeated assignments, and list shows the faults in place", async () => {
		if (process.platform === "win32") return;
		const state = running("cli-fault");
		const qemu = await fakeQemu(state.machineDir);
		try {
			const result = await runQuickchr(["set", "cli-fault", "--fault", "ether3=ingress", "--fault", "ether2=egress", "--fault", "ether3=both"]);
			expect(result.stderr).toBe("");
			expect(result.exitCode).toBe(0);
			expect(result.stdout).toContain("Fault on cli-fault: ether3=both, ether2=egress");
			expect(qemu.filters.get("fault2")?.queue).toBe("all");
			expect(qemu.filters.get("fault1")?.queue).toBe("rx");

			const human = await runQuickchr(["list", "cli-fault"]);
			expect(human.stdout).toContain("Fault:      ether2 dropping egress (carrier untouched)");
			expect(human.stdout).toContain("Fault:      ether3 dropping both ways (carrier untouched)");
			const json = JSON.parse((await runQuickchr(["list", "cli-fault", "--json"])).stdout);
			expect(json.faults).toEqual({ ether2: { drop: "egress" }, ether3: { drop: "both" } });

			expect((await runQuickchr(["set", "cli-fault", "--fault", "ether2=none", "--fault", "ether3=none"])).exitCode).toBe(0);
			expect(qemu.filters.size).toBe(0);
		} finally {
			await closeServer(qemu.server);
		}
	});

	test("a stopped machine lists no faults; a malformed or mixed call changes nothing", async () => {
		if (process.platform === "win32") return;
		saveMachine(machine("cli-fault-stopped"));
		expect(JSON.parse((await runQuickchr(["list", "cli-fault-stopped", "--json"])).stdout).faults).toEqual({});

		const state = running("cli-fault-bad");
		const qemu = await fakeQemu(state.machineDir);
		try {
			const malformed = await runQuickchr(["set", "cli-fault-bad", "--fault", "ether2=egress", "--fault", "ether3=lossy"]);
			expect(malformed.exitCode).not.toBe(0);
			expect(malformed.stderr).toContain(`must be "egress", "ingress" or "both"`);
			const mixed = await runQuickchr(["set", "cli-fault-bad", "--fault", "ether2=egress", "--link", "ether3=down"]);
			expect(mixed.exitCode).not.toBe(0);
			expect(mixed.stderr).toMatch(/cannot be combined with --(fault|link)/);
			const bare = await runQuickchr(["set", "cli-fault-bad", "--fault", "ether2=egress", "--no-fault"]);
			expect(bare.exitCode).not.toBe(0);
			expect(bare.stderr).toContain("--no-fault  (not a supported negation — --fault takes a value)");
			expect(qemu.commands).toEqual([]);
		} finally {
			await closeServer(qemu.server);
		}
	});
});
