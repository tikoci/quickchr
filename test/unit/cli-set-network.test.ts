import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { loadMachine, saveMachine } from "../../src/lib/state.ts";
import { _resetSocketCache, getNamedSocket, joinNamedSocket } from "../../src/lib/socket-registry.ts";
import { QuickCHR } from "../../src/lib/quickchr.ts";
import type { MachineState, NetworkConfig } from "../../src/lib/types.ts";

/**
 * `set --add-network` / `--remove-network` (#408) against state fixtures: what is saved,
 * the MACs, the named-socket membership, and the CLI's refusals. No QEMU. The guest side
 * is the `set-network` integration test.
 */

const TEST_DIR = join(import.meta.dir, ".tmp-cli-set-network");
const CLI = join(import.meta.dir, "../../src/cli/index.ts");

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
		timeout: 20_000,
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { stdout, stderr, exitCode };
}

const USER: NetworkConfig = { specifier: "user", id: "net0", mac: "02:11:22:33:44:01" };

function machine(name: string, overrides: Partial<MachineState> = {}): MachineState {
	return {
		name,
		version: "7.25.2",
		arch: "x86",
		cpu: 1,
		mem: 512,
		networks: [USER],
		ports: {},
		packages: [],
		portBase: 8810,
		excludePorts: [],
		extraPorts: [],
		createdAt: "2026-12-01T00:00:00.000Z",
		status: "stopped",
		machineDir: join(TEST_DIR, "machines", name),
		pciLayout: 1,
		...overrides,
	};
}

beforeEach(() => {
	rmSync(TEST_DIR, { recursive: true, force: true });
	mkdirSync(TEST_DIR, { recursive: true });
	process.env.QUICKCHR_DATA_DIR = TEST_DIR;
	_resetSocketCache();
});

afterEach(() => {
	rmSync(TEST_DIR, { recursive: true, force: true });
	delete process.env.QUICKCHR_DATA_DIR;
	_resetSocketCache();
});

describe("set --add-network / --remove-network", () => {
	test("adds a NIC last with a MAC, and removing it restores the record", async () => {
		saveMachine(machine("lab", { lastStartedAt: "2026-12-02T00:00:00.000Z" }));
		const before = loadMachine("lab")?.networks;

		const added = await runQuickchr(["set", "lab", "--add-network", "socket::core"]);
		expect(added.stderr).toBe("");
		expect(added.exitCode).toBe(0);
		expect(added.stdout).toContain("Added ether2 (socket::core) to lab.");
		const after = loadMachine("lab")?.networks ?? [];
		expect(after[0]).toEqual(USER);
		expect(after[1]).toMatchObject({ specifier: { type: "socket", name: "core" }, id: "net1" });
		expect(after[1]?.mac).toMatch(/^02(:[0-9a-f]{2}){5}$/);
		expect(after[1]?.mac).not.toBe(USER.mac);

		const removed = await runQuickchr(["set", "lab", "--remove-network", "ether2"]);
		expect(removed.exitCode).toBe(0);
		expect(removed.stdout).toContain("Removed ether2 (socket::core) from lab.");
		expect(loadMachine("lab")?.networks).toEqual(before);
	}, 30_000);

	test("a new NIC's MAC avoids one another machine holds", async () => {
		saveMachine(machine("lab"));
		await runQuickchr(["set", "lab", "--add-network", "socket::a"]);
		const mac = loadMachine("lab")?.networks[1]?.mac;
		if (!mac) throw new Error("no MAC was assigned");
		await runQuickchr(["set", "lab", "--remove-network", "ether2"]);
		// Another machine now holds the address the derivation gives ether2 of "lab".
		saveMachine(machine("other", { portBase: 8820, networks: [{ specifier: "user", id: "net0", mac }] }));
		const again = await runQuickchr(["set", "lab", "--add-network", "socket::a"]);
		expect(again.exitCode).toBe(0);
		const next = loadMachine("lab")?.networks[1]?.mac;
		expect(next).toBeDefined();
		expect(next).not.toBe(mac);
	}, 30_000);

	test("first boot: the plan is saved and printed", async () => {
		saveMachine(machine("fresh"));
		const r = await runQuickchr(["set", "fresh", "--add-network", "socket::lan,dhcp=on", "--add-network", "socket::lab,address=10.58.0.1/24"]);
		expect(r.exitCode).toBe(0);
		expect(r.stdout).toContain("First boot adds DHCP clients: ether1 route-distance=100, ether2 route-distance=1");
		expect(r.stdout).toContain("First boot adds static addresses: ether3 10.58.0.1/24");
		const nets = loadMachine("fresh")?.networks ?? [];
		expect(nets[0]?.dhcpClient).toEqual({ distance: 100, defaultRoute: true });
		expect(nets[2]?.staticAddress).toBe("10.58.0.1/24");
	}, 30_000);

	test("booted: prints the RouterOS commands instead of planning", async () => {
		saveMachine(machine("booted", { lastStartedAt: "2026-12-02T00:00:00.000Z" }));
		const r = await runQuickchr(["set", "booted", "--add-network", "shared"]);
		expect(r.exitCode).toBe(0);
		expect(r.stdout).toContain("/ip/dhcp-client/set [find interface=ether1 default-route-distance=1] default-route-distance=100");
		expect(r.stdout).toContain("/ip/dhcp-client/add interface=ether2 default-route-distance=1");
		expect(loadMachine("booted")?.networks[1]?.dhcpClient).toBeUndefined();
	}, 30_000);

	test("refusals save nothing", async () => {
		saveMachine(machine("lab", { lastStartedAt: "2026-12-02T00:00:00.000Z" }));
		const before = loadMachine("lab");
		for (const args of [
			["--add-network", "socket::a,address=10.58.0.1/24"],
			["--remove-network", "user"],
			["--remove-network", "ether9"],
			["--add-network", "socket::a,bogus=1"],
		]) {
			const r = await runQuickchr(["set", "lab", ...args]);
			expect(r.exitCode).not.toBe(0);
		}
		expect(loadMachine("lab")).toEqual(before);
	}, 60_000);

	test("a machine from before fixed PCI slots is refused", async () => {
		saveMachine(machine("old", { pciLayout: undefined }));
		const r = await runQuickchr(["set", "old", "--add-network", "socket::a"]);
		expect(r.exitCode).not.toBe(0);
		expect(r.stderr).toContain("Recreate this machine");
	}, 30_000);

	test("a running machine is refused", async () => {
		saveMachine(machine("live", { status: "running", pid: process.pid }));
		const r = await runQuickchr(["set", "live", "--add-network", "socket::a"]);
		expect(r.exitCode).not.toBe(0);
		expect(r.stderr).toContain("is running");
	}, 30_000);

	test("cannot be combined with other set flags", async () => {
		saveMachine(machine("lab"));
		const r = await runQuickchr(["set", "lab", "--add-network", "socket::a", "--receive", "tzsp"]);
		expect(r.exitCode).not.toBe(0);
		expect(r.stderr).toContain("cannot be combined with --receive");
	}, 30_000);

	test("a valueless --remove-network is named", async () => {
		saveMachine(machine("lab"));
		const r = await runQuickchr(["set", "lab", "--remove-network"]);
		expect(r.exitCode).not.toBe(0);
		expect(r.stderr).toContain("--remove-network");
	}, 30_000);

	test("a bare occurrence before a valued one is refused, not overwritten", async () => {
		saveMachine(machine("lab", { networks: [USER, { specifier: { type: "socket", name: "a" }, id: "net1", mac: "02:11:22:33:44:02" }] }));
		const before = loadMachine("lab");
		const r = await runQuickchr(["set", "lab", "--remove-network", "--remove-network", "ether2"]);
		expect(r.exitCode).not.toBe(0);
		expect(r.stderr).toContain("--remove-network is missing its value");
		expect(loadMachine("lab")).toEqual(before);
	}, 30_000);

	test("any other flag is refused, --dry-run included, and nothing is saved", async () => {
		saveMachine(machine("lab"));
		const before = loadMachine("lab");
		for (const extra of [["--dry-run"], ["--add-user", "bob"], ["--json"]]) {
			const r = await runQuickchr(["set", "lab", "--add-network", "socket::a", ...extra]);
			expect(r.exitCode).not.toBe(0);
			expect(r.stderr).toContain(`cannot be combined with ${extra[0]}`);
		}
		expect(loadMachine("lab")).toEqual(before);
	}, 60_000);

	test("a record still saying running with a dead pid is settled to stopped", async () => {
		saveMachine(machine("stale", { status: "running", pid: 2_147_483_000 }));
		const r = await runQuickchr(["set", "stale", "--add-network", "socket::a"]);
		expect(r.exitCode).toBe(0);
		const saved = loadMachine("stale");
		expect(saved?.status).toBe("stopped");
		expect(saved?.pid).toBeUndefined();
		expect(saved?.networks).toHaveLength(2);
	}, 30_000);
});

describe("changeNetworks() and an unrecorded QEMU", () => {
	test.skipIf(process.platform === "win32")("a live QEMU the record doesn't name refuses the change before anything is settled or released", async () => {
		const name = "half";
		const dir = join(TEST_DIR, "machines", name);
		// A record from an earlier run (dead pid), and a process standing in for the QEMU a
		// relaunch spawned before it died: qemu.pid names it, and its argv names a file here.
		const record = machine(name, {
			lastStartedAt: "2026-12-02T00:00:00.000Z",
			networks: [USER, { specifier: { type: "socket", name: "core" }, id: "net1", mac: "02:11:22:33:44:02" }],
		});
		saveMachine(record);
		// A handle taken earlier; get() would settle a dead pid itself, the lock's re-read doesn't.
		const instance = QuickCHR.get(name);
		if (!instance) throw new Error("fixture machine not found");
		saveMachine({ ...record, status: "running", pid: 2_147_483_000 });
		joinNamedSocket("core", name);
		const stand = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 30000)", join(dir, "disk.qcow2")], { stdout: "ignore", stderr: "ignore" });
		try {
			await Bun.write(join(dir, "qemu.pid"), String(stand.pid));
			const before = loadMachine(name);
			await expect(instance.removeNetwork("ether2")).rejects.toMatchObject({ code: "MACHINE_RUNNING" });
			expect(loadMachine(name)).toEqual(before);
			expect(getNamedSocket("core")?.members).toContain(name);
		} finally {
			stand.kill();
			await stand.exited;
		}
	}, 20_000);
});

describe("changeNetworks() and named sockets", () => {
	test("removing a socket:: NIC gives up the machine's end of the link", async () => {
		saveMachine(machine("lab", {
			lastStartedAt: "2026-12-02T00:00:00.000Z",
			networks: [USER, { specifier: { type: "socket", name: "core" }, id: "net1", mac: "02:11:22:33:44:02" }],
		}));
		joinNamedSocket("core", "lab");
		joinNamedSocket("core", "peer");
		expect(getNamedSocket("core")?.members).toContain("lab");

		const instance = QuickCHR.get("lab");
		if (!instance) throw new Error("fixture machine not found");
		const result = await instance.removeNetwork("socket::core");
		expect(result.removed.map((r) => r.port)).toEqual(["ether2"]);
		const link = getNamedSocket("core");
		expect(link?.members).toEqual(["peer"]);
		// The end is free: a third machine can take it.
		expect(link?.endpoints?.filter((m) => m === "lab")).toEqual([]);
		joinNamedSocket("core", "third");
		expect(getNamedSocket("core")?.members.sort()).toEqual(["peer", "third"]);
	});
});
