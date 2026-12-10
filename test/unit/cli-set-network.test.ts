import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadMachine, saveMachine } from "../../src/lib/state.ts";
import { _resetSocketCache, getNamedSocket, getSocketRegistryDir, joinNamedSocket, removeSocketMember } from "../../src/lib/socket-registry.ts";
import { changeNetworks, QuickCHR } from "../../src/lib/quickchr.ts";
import type { MachineState, NetworkConfig } from "../../src/lib/types.ts";

/**
 * `set --add-network` / `--remove-network` (#408) against state fixtures: what is saved,
 * the MACs, the named-socket membership, and the CLI's refusals. No QEMU. The guest side
 * is the `set-network` integration test.
 */

// Short, under tmpdir(): the named-socket registry puts Unix sockets in here, and a deep
// checkout path runs past macOS's 104-byte sun_path limit. Unique per run, so two
// checkouts testing at once don't delete each other's fixtures.
const TEST_DIR = mkdtempSync(join(tmpdir(), "quickchr-tmp-nic-"));
const CLI = join(import.meta.dir, "../../src/cli/index.ts");
const SPAWN_TIMEOUT_MS = 20_000;
const ORIGINAL_DATA_DIR = process.env.QUICKCHR_DATA_DIR;

async function runQuickchr(args: string[]) {
	const started = Date.now();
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
		timeout: SPAWN_TIMEOUT_MS,
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	// A killed CLI exits nonzero too: fail as a timeout, not as the refusal a test expects.
	if (proc.signalCode !== null) {
		throw new Error(
			`quickchr ${args.join(" ")} was killed (${proc.signalCode}) after ${Date.now() - started} ms (spawn timeout ${SPAWN_TIMEOUT_MS} ms).\nstdout: ${stdout}\nstderr: ${stderr}`,
		);
	}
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
	if (ORIGINAL_DATA_DIR === undefined) delete process.env.QUICKCHR_DATA_DIR;
	else process.env.QUICKCHR_DATA_DIR = ORIGINAL_DATA_DIR;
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
		// Each with the diagnostic of the check it is meant to reach, not just any refusal.
		for (const [args, reason] of [
			[["--add-network", "socket::a,address=10.58.0.1/24"], "has booted, so quickchr no longer sets up NICs in the guest"],
			[["--remove-network", "user"], "user-mode NIC, which quickchr reaches it through"],
			[["--remove-network", "ether9"], "has no ether9"],
			[["--add-network", "socket::a,bogus=1"], "bogus"],
		] as const) {
			const r = await runQuickchr(["set", "lab", ...args]);
			expect(r.exitCode).not.toBe(0);
			expect(r.stderr).toContain(reason);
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

	test("a refused edit leaves a stale running record as it was", async () => {
		// The CLI must not refresh status (and save it) before the edit is validated.
		saveMachine(machine("stale", { status: "running", pid: 2_147_483_000 }));
		const before = loadMachine("stale");
		const r = await runQuickchr(["set", "stale", "--remove-network", "ether99"]);
		expect(r.exitCode).not.toBe(0);
		expect(r.stderr).toContain("has no ether99");
		expect(loadMachine("stale")).toEqual(before);
	}, 30_000);

	test("a malformed network flag refuses a --link call before the link runs", async () => {
		saveMachine(machine("lab"));
		const r = await runQuickchr(["set", "lab", "--link", "ether1=down", "--no-add-network=socket::core"]);
		expect(r.exitCode).not.toBe(0);
		expect(r.stderr).toContain("--no-add-network");
		expect(r.stderr).not.toContain("is not running");
	}, 30_000);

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
	test("a live QEMU the record doesn't name refuses the change before anything is settled or released", async () => {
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
		// Outlives the test's assertions by a margin, and is killed by its own timeout before
		// the test's, so a stuck cleanup cannot leave it behind.
		const started = Date.now();
		const standArgs = [process.execPath, "-e", "setTimeout(() => {}, 15000)", join(dir, "disk.qcow2")];
		const stand = Bun.spawn(standArgs, { env: { ...process.env }, stdout: "ignore", stderr: "pipe", timeout: 15_000 });
		const standAlive = async () => {
			if (stand.exitCode === null && stand.signalCode === null) return;
			const err = await new Response(stand.stderr).text();
			throw new Error(`stand-in QEMU (${standArgs.join(" ")}) exited early after ${Date.now() - started} ms (code ${stand.exitCode}, signal ${stand.signalCode}).\nstderr: ${err}`);
		};
		try {
			await Bun.write(join(dir, "qemu.pid"), String(stand.pid));
			await standAlive();
			const before = loadMachine(name);
			await expect(instance.removeNetwork("ether2")).rejects.toMatchObject({ code: "MACHINE_RUNNING" });
			await standAlive();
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

	test("a stale record whose removal fails keeps its status and every link", async () => {
		const record = machine("stale", {
			status: "running",
			pid: 2_147_483_000,
			lastStartedAt: "2026-12-02T00:00:00.000Z",
			networks: [
				USER,
				{ specifier: { type: "socket", name: "keep" }, id: "net1", mac: "02:11:22:33:44:02" },
				{ specifier: { type: "socket", name: "gone" }, id: "net2", mac: "02:11:22:33:44:03" },
			],
		});
		saveMachine(record);
		joinNamedSocket("keep", "stale");
		joinNamedSocket("gone", "stale");
		// The removed NIC's registry entry can't be read, so its release refuses.
		writeFileSync(join(getSocketRegistryDir(), "gone.json"), "not json");
		_resetSocketCache();
		const before = loadMachine("stale");
		const state = loadMachine("stale");
		if (!state) throw new Error("fixture machine not found");
		await expect(changeNetworks(state, { remove: ["ether3"] })).rejects.toThrow();
		expect(loadMachine("stale")).toEqual(before);
		expect(getNamedSocket("keep")?.members).toContain("stale");
	});

	test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a registry that can't be listed keeps a kept NIC's membership", () => {
		// Windows has no write-only directory mode; root reads it anyway.
		joinNamedSocket("core", "lab");
		const dir = getSocketRegistryDir();
		chmodSync(dir, 0o300);
		try {
			_resetSocketCache();
			removeSocketMember("core", "lab", ["CORE"]);
		} finally {
			chmodSync(dir, 0o700);
		}
		_resetSocketCache();
		expect(getNamedSocket("core")?.members).toContain("lab");
	});

	test("a link a kept NIC still uses is matched under the registry lock, by case", () => {
		joinNamedSocket("core", "lab");
		// `Core` resolves to the one link `core`, so the machine keeps its end.
		removeSocketMember("core", "lab", ["Core"]);
		expect(getNamedSocket("core")?.members).toContain("lab");
		removeSocketMember("core", "lab", ["other"]);
		expect(getNamedSocket("core")?.members ?? []).not.toContain("lab");
	});
});
