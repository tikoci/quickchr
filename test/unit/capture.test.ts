import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer, type Server } from "node:net";
import { portAssignmentFlagValues } from "../../src/cli/flags.ts";
import { formatNetworks } from "../../src/cli/format.ts";
import {
	captureArgs,
	captureCommand,
	captureFileBase,
	captureFilesOf,
	captureStamp,
	carryCaptureFiles,
	createUniqueFile,
	normalizeCaptureChanges,
	normalizeCaptureOption,
	parseCaptureAssignments,
	reserveCaptureFiles,
	resolveCaptureTargets,
} from "../../src/lib/capture.ts";
import {
	assertNicPropertiesUnchanged,
	assignMacs,
	normalizeNetworkInput,
	parseNetworkInput,
	resolveAllNetworks,
	resolveStartNetworks,
	type ResolutionContext,
} from "../../src/lib/network.ts";
import { buildNetworkArgs, qemuEnv } from "../../src/lib/qemu.ts";
import { buildAndSpawnQemu, publishCaptureFiles, QuickCHR } from "../../src/lib/quickchr.ts";
import { loadMachine, saveMachine } from "../../src/lib/state.ts";
import { QuickCHRError, type CaptureState, type MachineState, type NetworkConfig, type NetworkInput } from "../../src/lib/types.ts";

/**
 * Per-NIC packet capture (#338) without a guest: the NIC option and its CLI suffix,
 * persistence, the `-object filter-dump` argv, file naming, the runtime switch against a
 * fake HMP socket, `set --capture`, and `remove`. Captures from real CHRs are in
 * test/integration/capture.test.ts.
 *
 * The monitor mock binds a Unix socket, so those tests skip on Windows (as link.test.ts).
 */

// Under tmpdir(): the monitor fixtures bind Unix sockets, which FUSE-mounted checkouts don't support.
const TEST_DIR = join(tmpdir(), "quickchr-tmp-capture");
// A caller's capture directory has to be outside the data dir (TEST_DIR), which is refused.
const CALLER_DIR = join(tmpdir(), "quickchr-tmp-capture-caller");
const CLI = join(import.meta.dir, "../../src/cli/index.ts");
const origDataDir = process.env.QUICKCHR_DATA_DIR;

function invalid(code: string, fn: () => unknown): string {
	try {
		fn();
	} catch (e) {
		if (e instanceof QuickCHRError && e.code === code) return e.message;
		throw e;
	}
	throw new Error(`expected ${code}`);
}

const NETS: NetworkConfig[] = [
	{ specifier: "user", id: "net0" },
	{ specifier: { type: "socket", name: "a" }, id: "net1", capture: { start: "on" } },
	{ specifier: { type: "socket", name: "b" }, id: "net2", capture: { start: "off" } },
];

function machine(name: string, overrides: Partial<MachineState> = {}): MachineState {
	return {
		name,
		version: "7.25.2",
		arch: "x86",
		cpu: 1,
		mem: 256,
		networks: structuredClone(NETS),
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

async function fakeMonitor(machineDir: string, reply: (command: string) => string = () => ""): Promise<{ server: Server; commands: string[] }> {
	const commands: string[] = [];
	const server = createServer((sock) => {
		sock.write("(qemu) ");
		sock.on("data", (data) => {
			const command = data.toString().trim();
			commands.push(command);
			const answer = reply(command);
			sock.write(`${command}\r\n${answer ? `${answer}\r\n` : ""}(qemu) `);
		});
	});
	mkdirSync(machineDir, { recursive: true });
	await new Promise<void>((done) => server.listen(join(machineDir, "monitor.sock"), done));
	return { server, commands };
}

async function closeServer(server: Server): Promise<void> {
	await new Promise<void>((done, reject) => server.close((err) => (err ? reject(err) : done())));
}

async function runQuickchr(args: string[]) {
	const proc = Bun.spawn([process.execPath, CLI, ...args], {
		env: { ...process.env, QUICKCHR_DATA_DIR: TEST_DIR, HOME: join(TEST_DIR, "home"), NO_COLOR: "1", QUICKCHR_NO_PROMPT: "1", QUICKCHR_NO_TIPS: "1" },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	return { stdout, stderr, exitCode };
}

beforeEach(() => {
	rmSync(TEST_DIR, { recursive: true, force: true });
	rmSync(CALLER_DIR, { recursive: true, force: true });
	mkdirSync(TEST_DIR, { recursive: true });
	process.env.QUICKCHR_DATA_DIR = TEST_DIR;
});

afterEach(() => {
	rmSync(TEST_DIR, { recursive: true, force: true });
	rmSync(CALLER_DIR, { recursive: true, force: true });
	if (origDataDir === undefined) delete process.env.QUICKCHR_DATA_DIR;
	else process.env.QUICKCHR_DATA_DIR = origDataDir;
});

describe("the NIC option", () => {
	test("true is start=on; an object fills in start; a relative dir is made absolute once", () => {
		expect(normalizeCaptureOption(undefined, "x")).toBeUndefined();
		expect(normalizeCaptureOption(true, "x")).toEqual({ start: "on" });
		expect(normalizeCaptureOption({}, "x")).toEqual({ start: "on" });
		expect(normalizeCaptureOption({ start: "off" }, "x")).toEqual({ start: "off" });
		expect(normalizeCaptureOption({ dir: "caps" }, "x")).toEqual({ start: "on", dir: resolve("caps") });
	});

	test("refuses anything else, as INVALID_NETWORK", () => {
		expect(invalid("INVALID_NETWORK", () => normalizeCaptureOption(false, "x"))).toContain("capture must be true or");
		expect(invalid("INVALID_NETWORK", () => normalizeCaptureOption("on", "x"))).toContain("capture must be true or");
		expect(invalid("INVALID_NETWORK", () => normalizeCaptureOption({ start: "maybe" }, "x"))).toContain('must be "on" or "off"');
		expect(invalid("INVALID_NETWORK", () => normalizeCaptureOption({ dir: "" }, "x"))).toContain("capture.dir");
		expect(invalid("INVALID_NETWORK", () => normalizeCaptureOption({ maxlen: 128 }, "x"))).toContain('unknown capture option "maxlen"');
	});

	test("normalizeNetworkInput lifts capture out of the transport", () => {
		expect(normalizeNetworkInput({ type: "socket", name: "a", capture: true })).toEqual({ specifier: { type: "socket", name: "a" }, capture: { start: "on" } });
		expect(normalizeNetworkInput({ type: "user", capture: { start: "off" } })).toEqual({ specifier: "user", capture: { start: "off" } });
		// No capture key: the pre-#338 shape, untouched.
		expect(normalizeNetworkInput({ type: "socket", name: "a" })).toEqual({ specifier: { type: "socket", name: "a" } });
	});

	test("resolveStartNetworks keeps capture on its NIC and changes no id, order or MAC", () => {
		const plain = assignMacs("cap", resolveStartNetworks(["user", { type: "socket", name: "a" }]));
		const withCap = assignMacs("cap", resolveStartNetworks(["user", { type: "socket", name: "a", capture: true }]));
		expect(withCap.map((n) => [n.id, n.mac])).toEqual(plain.map((n) => [n.id, n.mac]));
		expect(withCap[0]?.capture).toBeUndefined();
		expect(withCap[1]?.capture).toEqual({ start: "on" });
	});
});

describe("--add-network suffixes", () => {
	test("capture=on|off and capture-dir=, kept apart from the base", () => {
		expect(parseNetworkInput("socket::a,capture=on")).toEqual({ type: "socket", name: "a", capture: { start: "on" } });
		expect(parseNetworkInput("user,capture=off")).toEqual({ type: "user", capture: { start: "off" } });
		expect(parseNetworkInput("socket::a,speed=10000,duplex=full,capture=off,capture-dir=/tmp/x=y")).toEqual({
			type: "socket", name: "a", speed: 10000, duplex: "full", capture: { start: "off", dir: "/tmp/x=y" },
		});
	});

	test("capture-dir alone means capture=on", () => {
		const input = parseNetworkInput("socket::a,capture-dir=caps");
		expect(normalizeNetworkInput(input).capture).toEqual({ start: "on", dir: resolve("caps") });
	});

	test("refuses a bad value, an empty dir and a repeat", () => {
		expect(invalid("INVALID_NETWORK", () => parseNetworkInput("user,capture=yes"))).toContain("capture must be on or off");
		expect(invalid("INVALID_NETWORK", () => parseNetworkInput("user,capture-dir="))).toContain("capture-dir needs a path");
		expect(invalid("INVALID_NETWORK", () => parseNetworkInput("user,capture=on,capture=off"))).toContain("given twice");
		expect(invalid("INVALID_NETWORK", () => parseNetworkInput("user,snaplen=1"))).toContain("capture=on|off, capture-dir=<path>");
	});
});

describe("filter-dump emission", () => {
	const linuxCtx: ResolutionContext = { platform: { os: "linux", hostArch: "x64", packageManager: "apt", accelAvailable: ["kvm"] } };

	test("one -object per capturing NIC, after its device; NIC args unchanged (#257)", () => {
		const nets: NetworkConfig[] = assignMacs("cap", resolveStartNetworks([
			"user",
			{ type: "socket-listen", port: 5201, capture: true },
			{ type: "socket-connect", port: 5202, capture: { start: "off" } },
		]));
		const plain = assignMacs("cap", resolveStartNetworks(["user", { type: "socket-listen", port: 5201 }, { type: "socket-connect", port: 5202 }]));
		const withFiles = nets.map((n, i) => (n.capture ? { ...n, captureFile: `/c/ether${i + 1}.pcap` } : n));
		for (const resolved of [false, true]) {
			const args: string[] = [];
			const base: string[] = [];
			buildNetworkArgs(args, {}, resolved ? resolveAllNetworks(withFiles, linuxCtx) : withFiles);
			buildNetworkArgs(base, {}, resolved ? resolveAllNetworks(plain, linuxCtx) : plain);
			const objects = args.filter((_a, i) => args[i - 1] === "-object");
			expect(objects).toEqual([
				"filter-dump,id=cap1,netdev=net1,file=/c/ether2.pcap",
				"filter-dump,id=cap2,netdev=net2,file=/c/ether3.pcap,status=off",
			]);
			// Removing the filters gives back exactly the capture-less argv.
			const stripped = args.filter((a, i) => a !== "-object" && args[i - 1] !== "-object");
			expect(stripped).toEqual(base);
			// Each filter follows its own NIC's device.
			const dev2 = args.findIndex((a) => a.startsWith("virtio-net-pci,netdev=net1"));
			expect(args[dev2 + 1]).toBe("-object");
			expect(args[dev2 + 2]).toStartWith("filter-dump,id=cap1,");
		}
	});

	test("no file reserved means no filter; a comma in the path is doubled", () => {
		expect(captureArgs({ specifier: "user", id: "net0", capture: { start: "on" } })).toEqual([]);
		expect(captureArgs({ specifier: "user", id: "net0", captureFile: "/x.pcap" })).toEqual([]);
		expect(captureArgs({ specifier: "user", id: "net3", capture: { start: "on" }, captureFile: "C:\\My Labs\\a,b\\x.pcap" }))
			.toEqual(["-object", "filter-dump,id=cap3,netdev=net3,file=C:\\My Labs\\a,,b\\x.pcap"]);
	});

	test("every QEMU spawn runs with TZ=UTC and the rest of the environment", () => {
		expect(qemuEnv({ PATH: "/bin", TZ: "America/Los_Angeles", EMPTY: undefined })).toEqual({ PATH: "/bin", TZ: "UTC" });
	});
});

describe("files", () => {
	test("names: UTC stamp, port, and the machine name in a caller's directory", () => {
		expect(captureStamp(new Date("2026-12-01T16:06:41.456Z"))).toBe("20261201T160641Z");
		expect(captureFileBase("lab-a", "ether2", "20261201T160641Z", false)).toBe("ether2-20261201T160641Z");
		expect(captureFileBase("lab-a", "ether2", "20261201T160641Z", true)).toBe("lab-a-ether2-20261201T160641Z");
	});

	test("a name that exists is never reused, and the existing file is untouched", () => {
		const dir = join(TEST_DIR, "caller");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "x.pcap"), "keep");
		expect(createUniqueFile(dir, "x")).toBe(join(dir, "x-2.pcap"));
		expect(createUniqueFile(dir, "x")).toBe(join(dir, "x-3.pcap"));
		expect(readFileSync(join(dir, "x.pcap"), "utf8")).toBe("keep");
	});

	test("reserve: one file per capturing NIC per start, recorded on both NIC lists", () => {
		const state = machine("cap-files");
		const callerDir = join(TEST_DIR, "caller");
		state.networks[2] = { ...NETS[2] as NetworkConfig, capture: { start: "off", dir: callerDir } };
		const at = new Date("2026-12-01T16:06:41Z");
		const first = reserveCaptureFiles(state.name, state.machineDir, state.networks, state.networks.map((n) => ({ ...n })), at);
		expect(first[0]?.captureFile).toBeUndefined();
		expect(first[1]?.captureFile).toBe(join(state.machineDir, "captures", "ether2-20261201T160641Z.pcap"));
		expect(first[2]?.captureFile).toBe(join(callerDir, "cap-files-ether3-20261201T160641Z.pcap"));
		expect(state.networks.map((n) => n.captureFile)).toEqual(first.map((n) => n.captureFile));
		// A second start in the same second keeps the first start's files.
		const second = reserveCaptureFiles(state.name, state.machineDir, state.networks, state.networks.map((n) => ({ ...n })), at);
		expect(second[1]?.captureFile).toBe(join(state.machineDir, "captures", "ether2-20261201T160641Z-2.pcap"));
		expect(second[2]?.captureFile).toBe(join(callerDir, "cap-files-ether3-20261201T160641Z-2.pcap"));
		expect(readdirSync(join(state.machineDir, "captures")).sort()).toEqual(["ether2-20261201T160641Z-2.pcap", "ether2-20261201T160641Z.pcap"]);
		expect(captureFilesOf(state.networks)).toEqual({ ether2: second[1]?.captureFile as string, ether3: second[2]?.captureFile as string });
	});

	test("the option and the latest file round-trip through machine.json", () => {
		const state = machine("cap-persist");
		reserveCaptureFiles(state.name, state.machineDir, state.networks, state.networks.map((n) => ({ ...n })));
		saveMachine(state);
		const reloaded = loadMachine("cap-persist");
		expect(reloaded?.networks.map((n) => n.capture)).toEqual([undefined, { start: "on" }, { start: "off" }]);
		expect(reloaded?.networks[1]?.captureFile).toBe(state.networks[1]?.captureFile);
		expect(QuickCHR.get("cap-persist")?.captureFiles()).toEqual(captureFilesOf(state.networks));
	});

	test("a launch that fails before QEMU opens its files deletes and forgets them", async () => {
		// A listen-connect listener port that is taken fails the pre-spawn check, so no
		// QEMU runs; buildQemuArgs may refuse first on a host without QEMU, which is the
		// same pre-spawn failure.
		const holder = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
		try {
			const callerDir = CALLER_DIR;
			const state = machine("cap-before-spawn");
			state.networks[2] = { ...NETS[2] as NetworkConfig, capture: { start: "on", dir: callerDir } };
			saveMachine(state);
			const networks: NetworkConfig[] = state.networks.map((n, i) => (i === 1
				? { ...n, resolved: { qemuNetdevArgs: [], streamListen: { link: "a", port: holder.port, reportsListening: true } } }
				: { ...n }));
			const err = await buildAndSpawnQemu(state, {
				arch: "x86", machineDir: state.machineDir, bootDisk: { path: join(state.machineDir, "disk.img"), format: "raw" }, mem: 256, cpu: 1,
				pciLayout: undefined,
				nicOptionRom: undefined,
				ports: {}, networks, background: true, portBase: state.portBase, accel: "tcg",
			}).then(() => undefined, (e: unknown) => e);
			expect(err).toBeInstanceOf(QuickCHRError);
			expect(readdirSync(join(state.machineDir, "captures"))).toEqual([]);
			expect(readdirSync(callerDir)).toEqual([]);
			expect(state.networks.map((n) => n.captureFile)).toEqual([undefined, undefined, undefined]);
		} finally {
			holder.stop(true);
		}
	});

	test("files are 0600 on POSIX: a management-NIC capture holds REST credentials", () => {
		if (process.platform === "win32") return;
		const dir = join(TEST_DIR, "mode");
		mkdirSync(dir, { recursive: true });
		expect(statSync(createUniqueFile(dir, "x")).mode & 0o777).toBe(0o600);
	});

	test("a caller dir inside the data dir is refused before any file exists", () => {
		const state = machine("cap-in-data");
		const inside = join(TEST_DIR, "machines", "other", "caps");
		state.networks[2] = { ...NETS[2] as NetworkConfig, capture: { start: "on", dir: inside } };
		expect(invalid("INVALID_NETWORK", () =>
			reserveCaptureFiles(state.name, state.machineDir, state.networks, state.networks.map((n) => ({ ...n })), new Date(), TEST_DIR),
		)).toContain("inside quickchr's data directory");
		// Refused before any directory is made, the machine's own captures/ included.
		expect(existsSync(join(state.machineDir, "captures"))).toBe(false);
		expect(existsSync(inside)).toBe(false);
		expect(state.networks.map((n) => n.captureFile)).toEqual([undefined, undefined, undefined]);
	});

	test("a missing dir under a symlink into the data dir is refused, not created", () => {
		if (process.platform === "win32") return;
		const target = join(TEST_DIR, "machines", "victim");
		mkdirSync(target, { recursive: true });
		mkdirSync(CALLER_DIR, { recursive: true });
		const link = join(CALLER_DIR, "looks-outside");
		symlinkSync(target, link);
		const state = machine("cap-symlink");
		state.networks[2] = { ...NETS[2] as NetworkConfig, capture: { start: "on", dir: join(link, "new", "caps") } };
		expect(invalid("INVALID_NETWORK", () =>
			reserveCaptureFiles(state.name, state.machineDir, state.networks, state.networks.map((n) => ({ ...n })), new Date(), TEST_DIR),
		)).toContain("inside quickchr's data directory");
		expect(existsSync(join(target, "new"))).toBe(false);
	});

	test("add() refuses a capture dir in the data dir before recording the machine", async () => {
		const err = await QuickCHR.add({
			name: "cap-add-unsafe", version: "7.25.2", arch: "x86",
			networks: ["user", { type: "socket", name: "l", capture: { dir: join(TEST_DIR, "machines", "x") } }],
		}).then(() => undefined, (e: unknown) => e as QuickCHRError);
		expect(err?.code).toBe("INVALID_NETWORK");
		expect(loadMachine("cap-add-unsafe") ?? null).toBeNull();
	});

	test("reservation is all or nothing", () => {
		const state = machine("cap-partial");
		mkdirSync(CALLER_DIR, { recursive: true });
		const notADir = join(CALLER_DIR, "regular-file");
		writeFileSync(notADir, "x");
		state.networks[2] = { ...NETS[2] as NetworkConfig, capture: { start: "on", dir: notADir } };
		expect(() => reserveCaptureFiles(state.name, state.machineDir, state.networks, state.networks.map((n) => ({ ...n })))).toThrow();
		expect(existsSync(join(state.machineDir, "captures")) ? readdirSync(join(state.machineDir, "captures")) : []).toEqual([]);
		expect(state.networks.map((n) => n.captureFile)).toEqual([undefined, undefined, undefined]);

		// The second NIC's file fails after the first NIC's exists: that one is deleted.
		if (process.platform === "win32" || process.getuid?.() === 0) return;
		const readOnly = join(CALLER_DIR, "read-only");
		mkdirSync(readOnly, { mode: 0o500 });
		try {
			state.networks[2] = { ...NETS[2] as NetworkConfig, capture: { start: "on", dir: readOnly } };
			expect(invalid("STATE_ERROR", () => reserveCaptureFiles(state.name, state.machineDir, state.networks, state.networks.map((n) => ({ ...n })))))
				.toContain("Cannot create capture file");
			expect(readdirSync(join(state.machineDir, "captures"))).toEqual([]);
			expect(state.networks.map((n) => n.captureFile)).toEqual([undefined, undefined, undefined]);
		} finally {
			chmodSync(readOnly, 0o700);
		}
	});

	test("a first-boot rollback keeps the paths of captures QEMU wrote", () => {
		const restored = structuredClone(NETS);
		const current = machine("cap-carry").networks;
		reserveCaptureFiles("cap-carry", join(TEST_DIR, "machines", "cap-carry"), current, current.map((n) => ({ ...n })));
		writeFileSync(current[1]?.captureFile ?? "", "pcap header and frames");
		const carried = carryCaptureFiles(restored, current);
		expect(carried[1]?.captureFile).toBe(current[1]?.captureFile);
		expect(carried[2]?.captureFile).toBeUndefined(); // still empty: QEMU never opened it
		expect(carried[0]).toEqual(restored[0]);
	});

	test("a rolled-back reservation restores the previous launch's path", async () => {
		const holder = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
		try {
			const state = machine("cap-prior");
			reserveCaptureFiles(state.name, state.machineDir, state.networks, state.networks.map((n) => ({ ...n })));
			const previous = state.networks.map((n) => n.captureFile);
			for (const file of previous) if (file) writeFileSync(file, "an earlier capture");
			saveMachine(state);
			const networks: NetworkConfig[] = state.networks.map((n, i) => (i === 1
				? { ...n, resolved: { qemuNetdevArgs: [], streamListen: { link: "a", port: holder.port, reportsListening: true } } }
				: { ...n }));
			const err = await buildAndSpawnQemu(state, {
				arch: "x86", machineDir: state.machineDir, bootDisk: { path: join(state.machineDir, "disk.img"), format: "raw" }, mem: 256, cpu: 1,
				pciLayout: undefined,
				nicOptionRom: undefined,
				ports: {}, networks, background: false, portBase: state.portBase, accel: "tcg",
			}).then(() => undefined, (e: unknown) => e);
			expect(err).toBeInstanceOf(QuickCHRError);
			expect(state.networks.map((n) => n.captureFile)).toEqual(previous);
			// Foreground: the record was published and rolled back with it.
			expect(loadMachine("cap-prior")?.networks.map((n) => n.captureFile)).toEqual(previous);
			expect(readdirSync(join(state.machineDir, "captures"))).toHaveLength(2);
		} finally {
			holder.stop(true);
		}
	});

	test("publishCaptureFiles writes only the paths into the record", () => {
		const state = machine("cap-publish");
		saveMachine(state);
		reserveCaptureFiles(state.name, state.machineDir, state.networks, state.networks.map((n) => ({ ...n })));
		state.mem = 4096; // an unsaved launch change must stay unsaved
		publishCaptureFiles(state);
		const record = loadMachine("cap-publish");
		expect(record?.mem).toBe(256);
		expect(captureFilesOf(record?.networks ?? [])).toEqual(captureFilesOf(state.networks));
	});

	test("captureFiles() on a handle whose machine was replaced throws and leaves the handle alone", () => {
		saveMachine(machine("cap-replaced"));
		const stale = QuickCHR.get("cap-replaced");
		if (!stale) throw new Error("seeded machine did not load");
		const replacement = machine("cap-replaced", { createdAt: "2026-06-01T00:00:00.000Z", pid: 4242 });
		reserveCaptureFiles(replacement.name, replacement.machineDir, replacement.networks, replacement.networks.map((n) => ({ ...n })));
		saveMachine(replacement);
		expect(() => stale.captureFiles()).toThrow(/removed and created again/);
		expect(stale.state.createdAt).toBe("2026-01-01T00:00:00.000Z");
		expect(stale.state.pid).toBeUndefined();
		expect(QuickCHR.get("cap-replaced")?.captureFiles()).toEqual(captureFilesOf(replacement.networks));
	});

	test("remove deletes the machine's captures and never a caller's directory", async () => {
		const callerDir = join(TEST_DIR, "caller");
		const state = machine("cap-remove");
		state.networks[2] = { ...NETS[2] as NetworkConfig, capture: { start: "on", dir: callerDir } };
		reserveCaptureFiles(state.name, state.machineDir, state.networks, state.networks.map((n) => ({ ...n })));
		saveMachine(state);
		const instance = QuickCHR.get("cap-remove");
		if (!instance) throw new Error("seeded machine did not load");
		await instance.remove();
		expect(existsSync(state.machineDir)).toBe(false);
		expect(readdirSync(callerDir)).toHaveLength(1);
	});
});

describe("existing machines — capture is fixed at creation", () => {
	const stored = resolveStartNetworks(["user", { type: "socket", name: "a", capture: { start: "off" } }]);

	test("restating or omitting it is accepted", () => {
		assertNicPropertiesUnchanged(["user", { type: "socket", name: "a" }], stored, "lab");
		assertNicPropertiesUnchanged(["user", { type: "socket", name: "a", capture: { start: "off" } }], stored, "lab");
	});

	test("a different or new capture is refused, naming what the NIC has", () => {
		expect(invalid("INVALID_NETWORK", () => assertNicPropertiesUnchanged(["user", { type: "socket", name: "a", capture: true }], stored, "lab")))
			.toContain("ether2 has no speed, no duplex, capture=off");
		expect(invalid("INVALID_NETWORK", () => assertNicPropertiesUnchanged([{ type: "user", capture: true } as NetworkInput], stored, "lab")))
			.toContain("ether1 has no speed, no duplex, no capture");
	});
});

describe("runtime switching — validation", () => {
	test("single and batch forms; case-insensitive; last value wins", () => {
		expect(normalizeCaptureChanges("ETHER2", "ON" as CaptureState)).toEqual([{ port: "ether2", state: "on" }]);
		expect(normalizeCaptureChanges({ ether3: "off", Ether2: "on", ether2: "off" } as Record<string, CaptureState>))
			.toEqual([{ port: "ether3", state: "off" }, { port: "ether2", state: "off" }]);
		expect(invalid("INVALID_ARGUMENT", () => normalizeCaptureChanges("ether2", "up" as CaptureState))).toContain('must be "on" or "off"');
		expect(invalid("INVALID_ARGUMENT", () => normalizeCaptureChanges("bond1", "on"))).toContain('Unknown capture port "bond1"');
		expect(invalid("INVALID_ARGUMENT", () => normalizeCaptureChanges({}))).toContain("no ports");
	});

	test("a NIC without capture is refused with how to enable it; a missing port names the range", () => {
		expect(invalid("INVALID_ARGUMENT", () => resolveCaptureTargets([{ port: "ether1", state: "on" }], NETS, "lab")))
			.toContain("created without capture on ether1");
		expect(invalid("INVALID_ARGUMENT", () => resolveCaptureTargets([{ port: "ether1", state: "on" }], NETS, "lab")))
			.toContain("capture=off");
		expect(invalid("INVALID_ARGUMENT", () => resolveCaptureTargets([{ port: "ether4", state: "on" }], NETS, "lab")))
			.toContain("has no ether4: it has 3 quickchr NICs (ether1–ether3)");
		const [target] = resolveCaptureTargets([{ port: "ether3", state: "on" }], NETS, "lab");
		expect(target && captureCommand(target)).toBe("qom-set /objects/cap2 status on");
	});

	test("CLI assignments and the flag scan", () => {
		expect(parseCaptureAssignments(["ether2=on", "ether3=off", "ether2=off"])).toEqual({ ether2: "off", ether3: "off" });
		expect(invalid("INVALID_ARGUMENT", () => parseCaptureAssignments(["ether2"]))).toContain("--capture takes <port>=on|off");
		expect(portAssignmentFlagValues(["lab", "--capture", "ether2=on", "--capture=ether3=off"], "capture")).toEqual({ values: ["ether2=on", "ether3=off"] });
		expect(portAssignmentFlagValues(["lab", "--capture"], "capture").error).toContain("--capture is missing its value");
		expect(portAssignmentFlagValues(["lab", "--no-capture"], "capture").error).toContain("--no-capture is not a flag");
	});
});

describe("ChrInstance.capture() without a guest", () => {
	test("a stopped machine is MACHINE_STOPPED", async () => {
		saveMachine(machine("cap-stopped"));
		await expect(QuickCHR.get("cap-stopped")?.capture("ether2", "on")).rejects.toMatchObject({ code: "MACHINE_STOPPED" });
	});

	test("a batch sends one qom-set per port, in order, and persists nothing", async () => {
		if (process.platform === "win32") return;
		const state = running("cap-batch");
		const before = JSON.stringify(loadMachine("cap-batch"));
		const { server, commands } = await fakeMonitor(state.machineDir);
		try {
			const instance = QuickCHR.get("cap-batch");
			if (!instance) throw new Error("seeded machine did not load");
			await instance.capture({ ether3: "on", ether2: "off" });
			await instance.capture("ether2", "on");
			expect(commands).toEqual(["qom-set /objects/cap2 status on", "qom-set /objects/cap1 status off", "qom-set /objects/cap1 status on"]);
			expect(JSON.stringify(loadMachine("cap-batch"))).toBe(before);
		} finally {
			await closeServer(server);
		}
	});

	test("an invalid batch, or one naming a NIC without capture, sends nothing", async () => {
		if (process.platform === "win32") return;
		const state = running("cap-invalid");
		const { server, commands } = await fakeMonitor(state.machineDir);
		try {
			const instance = QuickCHR.get("cap-invalid");
			if (!instance) throw new Error("seeded machine did not load");
			await expect(instance.capture({ ether2: "on", ether1: "on" })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
			await expect(instance.capture({ ether2: "on", ether3: "maybe" as CaptureState })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
			expect(commands).toEqual([]);
		} finally {
			await closeServer(server);
		}
	});

	test("any reply is a refusal: the batch stops and names what applied", async () => {
		if (process.platform === "win32") return;
		const state = running("cap-refused");
		const { server, commands } = await fakeMonitor(state.machineDir, (command) =>
			command.includes("cap2") ? "Error: Property 'status' not found" : "",
		);
		try {
			const instance = QuickCHR.get("cap-refused");
			if (!instance) throw new Error("seeded machine did not load");
			const err = await instance.capture({ ether2: "on", ether3: "on" }).then(() => undefined, (e: unknown) => e as QuickCHRError);
			expect(err?.code).toBe("PROCESS_FAILED");
			expect(err?.message).toContain("failed at ether3=on (cap2)");
			expect(err?.message).toContain("Already applied: ether2=on.");
			expect(commands).toHaveLength(2);
		} finally {
			await closeServer(server);
		}
	});
});

describe("quickchr set --capture", () => {
	test("applies repeated assignments and prints each port's file", async () => {
		if (process.platform === "win32") return;
		const state = machine("cli-cap", { status: "running", pid: process.pid });
		const stateNets = state.networks;
		reserveCaptureFiles(state.name, state.machineDir, stateNets, stateNets.map((n) => ({ ...n })));
		saveMachine(state);
		const { server, commands } = await fakeMonitor(state.machineDir);
		try {
			const result = await runQuickchr(["set", "cli-cap", "--capture", "ether2=on", "--capture", "ether3=on", "--capture", "ether2=off"]);
			expect(result.stderr).toBe("");
			expect(result.exitCode).toBe(0);
			expect(result.stdout).toContain("Capture on cli-cap: ether2=off, ether3=on");
			expect(result.stdout).toContain(stateNets[2]?.captureFile ?? "missing");
			expect(commands).toEqual(["qom-set /objects/cap1 status off", "qom-set /objects/cap2 status on"]);
		} finally {
			await closeServer(server);
		}
	});

	test("a malformed --capture next to a valid --link refuses before the link changes", async () => {
		if (process.platform === "win32") return;
		const state = running("cli-cap-malformed");
		const { server, commands } = await fakeMonitor(state.machineDir);
		try {
			for (const bad of [["--no-capture=off"], ["--capture", "ether2"], ["--capture"]]) {
				const result = await runQuickchr(["set", "cli-cap-malformed", "--link", "ether1=down", ...bad]);
				expect(result.exitCode).not.toBe(0);
				expect(result.stderr).toMatch(/capture/);
			}
			expect(commands).toEqual([]);
		} finally {
			await closeServer(server);
		}
	});

	test("cannot be mixed with --link or another set action", async () => {
		saveMachine(machine("cli-cap-mixed"));
		for (const extra of [["--link", "ether2=down"], ["--receive", "tzsp"]]) {
			const result = await runQuickchr(["set", "cli-cap-mixed", "--capture", "ether2=on", ...extra]);
			expect(result.exitCode).not.toBe(0);
			expect(result.stderr).toMatch(/cannot be combined with/);
		}
	});

	test("a NIC without capture is refused, and list shows the option", async () => {
		saveMachine(machine("cli-cap-none", { status: "running", pid: process.pid }));
		const result = await runQuickchr(["set", "cli-cap-none", "--capture", "ether1=on"]);
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr).toContain("created without capture on ether1");
		const list = await runQuickchr(["list", "cli-cap-none", "--json"]);
		const json = JSON.parse(list.stdout) as { captures: Record<string, string>; networks: NetworkConfig[] };
		expect(json.captures).toEqual({});
		expect(json.networks[2]?.capture).toEqual({ start: "off" });
	});
});

describe("display", () => {
	test("formatNetworks reads back the --add-network suffix", () => {
		expect(formatNetworks([
			{ specifier: "user", id: "net0" },
			{ specifier: { type: "socket", name: "a" }, id: "net1", capture: { start: "on" } },
			{ specifier: { type: "socket", name: "b" }, id: "net2", speed: 10000, capture: { start: "off", dir: "/c" } },
		])).toBe("user, socket::a,capture=on, socket::b,speed=10000,capture=off,capture-dir=/c");
		// A library dir with a comma is quoted, so it can't read back as a different suffix.
		const shown = formatNetworks([{ specifier: { type: "socket", name: "a" }, id: "net0", capture: { start: "on", dir: "/x/a,b" } }]);
		expect(shown).toBe('socket::a,capture=on,capture-dir="/x/a,b"');
		expect(() => parseNetworkInput(shown)).toThrow();
	});
});
