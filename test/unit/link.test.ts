import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:net";
import { linkFlagValues } from "../../src/cli/flags.ts";
import { parseFlags } from "../../src/cli/index.ts";
import { QuickCHR } from "../../src/lib/quickchr.ts";
import { normalizeLinkChanges, parseLinkAssignments, resolveLinkTargets, setLinkCommand, setLinkFailure } from "../../src/lib/link.ts";
import { loadMachine, saveMachine } from "../../src/lib/state.ts";
import type { LinkState, MachineState, NetworkConfig } from "../../src/lib/types.ts";

/**
 * Link state by port name (#334) without a guest: validation, etherN → netdev
 * mapping, and the locked monitor sequence against a fake HMP socket. Carrier and
 * traffic on a real CHR are in test/integration/link-state.test.ts.
 *
 * The monitor mock binds a Unix socket, so those tests skip on Windows (same rule as
 * continue.test.ts and channels.test.ts).
 */

// Under tmpdir(): the monitor fixtures bind Unix sockets, which FUSE-mounted checkouts don't support.
const TEST_DIR = join(tmpdir(), "quickchr-tmp-link");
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
		version: "7.24.5",
		arch: "x86",
		cpu: 1,
		mem: 512,
		networks: THREE_PORTS,
		ports: {},
		packages: [],
		portBase: 9130,
		excludePorts: [],
		extraPorts: [],
		createdAt: "2026-01-01T00:00:00.000Z",
		status: "stopped",
		machineDir: join(TEST_DIR, "machines", name),
		...overrides,
	};
}

/** A running machine: this test process's pid is alive, so the liveness checks pass. */
function running(name: string, overrides: Partial<MachineState> = {}): MachineState {
	const state = machine(name, { status: "running", pid: process.pid, ...overrides });
	saveMachine(state);
	return state;
}

/** Minimal HMP stand-in: prompt, then one reply per command. Records every command. */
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
	await new Promise<void>((resolve) => server.listen(join(machineDir, "monitor.sock"), resolve));
	return { server, commands };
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

describe("normalizeLinkChanges", () => {
	test("single and batch forms produce the same change list", () => {
		expect(normalizeLinkChanges("ether2", "down")).toEqual([{ port: "ether2", state: "down" }]);
		expect(normalizeLinkChanges({ ether2: "down", ether3: "up" })).toEqual([
			{ port: "ether2", state: "down" },
			{ port: "ether3", state: "up" },
		]);
	});

	test("port and state are case-insensitive; a repeated port keeps its last value", () => {
		expect(normalizeLinkChanges({ Ether2: "DOWN", ether3: "up", ETHER2: "up" } as unknown as Record<string, LinkState>)).toEqual([
			{ port: "ether2", state: "up" },
			{ port: "ether3", state: "up" },
		]);
	});

	test.each(["ether0", "eth2", "bridge", "bond0", "ether", "ether02", "ether2a", "", "lan-a"])("refuses port %p", (port) => {
		expect(() => normalizeLinkChanges(port, "down")).toThrow(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
	});

	test("refuses a bad state, a missing state, an empty batch and a mixed call", () => {
		expect(() => normalizeLinkChanges("ether2", "off" as LinkState)).toThrow(/"up" or "down"/);
		expect(() => normalizeLinkChanges("ether2", undefined as unknown as LinkState)).toThrow(/"up" or "down"/);
		expect(() => normalizeLinkChanges({})).toThrow(/no ports/);
		expect(() => normalizeLinkChanges({ ether2: "down" }, "up")).toThrow(/not both/);
		expect(() => normalizeLinkChanges(["ether2"] as unknown as Record<string, LinkState>)).toThrow(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
	});
});

describe("parseLinkAssignments", () => {
	test("repeated assignments: last value wins, first-mention order kept", () => {
		expect(parseLinkAssignments(["ether2=down", "ether3=up", "ether2=up"])).toEqual({ ether2: "up", ether3: "up" });
		expect(Object.keys(parseLinkAssignments(["ether3=up", "ether2=down", "ether3=down"]))).toEqual(["ether3", "ether2"]);
	});

	test.each(["ether2", "ether2=", "=down", "ether2=down=up", "ether2=off", "eth2=down", "ether2:down"])("refuses %p", (value) => {
		expect(() => parseLinkAssignments([value])).toThrow(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
	});

	test("one bad assignment refuses the whole list", () => {
		expect(() => parseLinkAssignments(["ether2=down", "ether3=sideways"])).toThrow(/ether3/);
	});
});

describe("linkFlagValues", () => {
	test("every occurrence, in order, with both spellings", () => {
		expect(linkFlagValues(["lab", "--link", "ether2=down", "--link=ether3=up"])).toEqual({ values: ["ether2=down", "ether3=up"] });
		// A value flag missing its value does not swallow the following --link.
		expect(linkFlagValues(["lab", "--name", "--link", "x"]).values).toEqual(["x"]);
		// A flag-looking value in another flag's equals form is that flag's, not a link.
		expect(linkFlagValues(["lab", "--qemu-arg=--link", "--link", "ether2=up"])).toEqual({ values: ["ether2=up"] });
		expect(linkFlagValues(["lab", "--qemu-arg=--no-link"])).toEqual({ values: [] });
		expect(linkFlagValues(["lab", "--package", "--link"]).error).toContain("missing its value");
		expect(linkFlagValues(["lab", "--account", "x", "--link", "ether2=up"]).values).toEqual(["ether2=up"]);
		expect(linkFlagValues(["lab", "--", "--link"])).toEqual({ values: [] });
	});

	test("the shared parser keeps its last-wins boolean override", () => {
		// The #341 re-check: a sticky bare flag made `--all --all=false` still select all.
		expect(parseFlags(["lab", "--all", "--all=false"]).flags.all).toBe("false");
		expect(parseFlags(["--json", "--json=false"]).flags.json).toBe("false");
	});

	test("a bare --link or --no-link anywhere is an error", () => {
		expect(linkFlagValues(["lab", "--link", "ether2", "--link", "--link", "ether3=up"]).error).toContain("missing its value");
		expect(linkFlagValues(["lab", "--link", "ether3=up", "--link"]).error).toContain("missing its value");
		expect(linkFlagValues(["lab", "--link", "ether2=down", "--no-link", "--link", "ether3=up"]).error).toContain("--no-link");
	});
});

describe("resolveLinkTargets", () => {
	test("etherN is networks[N-1], by recorded netdev id", () => {
		const renumbered: NetworkConfig[] = [{ specifier: "user", id: "net0" }, { specifier: "user", id: "lanX" }];
		expect(resolveLinkTargets(normalizeLinkChanges({ ether2: "down", ether1: "up" }), renumbered, "m")).toEqual([
			{ port: "ether2", state: "down", netdev: "lanX" },
			{ port: "ether1", state: "up", netdev: "net0" },
		]);
	});

	test("a port past the last quickchr NIC is refused, naming the range", () => {
		expect(() => resolveLinkTargets(normalizeLinkChanges("ether4", "down"), THREE_PORTS, "m")).toThrow(/has no ether4: .*3 quickchr NICs \(ether1–ether3\)/);
		expect(() => resolveLinkTargets(normalizeLinkChanges("ether1", "down"), [], "m")).toThrow(/has no quickchr NICs/);
	});

	test("monitor command and reply check", () => {
		expect(setLinkCommand({ port: "ether2", state: "down", netdev: "net1" })).toBe("set_link net1 off");
		expect(setLinkCommand({ port: "ether2", state: "up", netdev: "net1" })).toBe("set_link net1 on");
		expect(setLinkFailure("")).toBeUndefined();
		expect(setLinkFailure("  \n")).toBeUndefined();
		expect(setLinkFailure("Error: Device 'missing' not found")).toBe("Error: Device 'missing' not found");
	});
});

describe("ChrInstance.link() without a guest", () => {
	test("a stopped machine is MACHINE_STOPPED", async () => {
		saveMachine(machine("link-stopped"));
		const instance = QuickCHR.get("link-stopped");
		if (!instance) throw new Error("seeded machine did not load");
		await expect(instance.link("ether2", "down")).rejects.toMatchObject({ code: "MACHINE_STOPPED" });
	});

	test("a dead pid is MACHINE_STOPPED and records nothing", async () => {
		saveMachine(machine("link-dead", { status: "running", pid: 999_999_999 }));
		const instance = QuickCHR.get("link-dead");
		if (!instance) throw new Error("seeded machine did not load");
		await expect(instance.link({ ether2: "down" })).rejects.toMatchObject({ code: "MACHINE_STOPPED" });
		expect(loadMachine("link-dead")?.networks).toEqual(THREE_PORTS);
	});

	test("an invalid batch sends nothing", async () => {
		if (process.platform === "win32") return;
		const state = running("link-invalid");
		const { server, commands } = await fakeMonitor(state.machineDir);
		try {
			const instance = QuickCHR.get("link-invalid");
			if (!instance) throw new Error("seeded machine did not load");
			await expect(instance.link({ ether2: "down", ether9: "down" })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
			await expect(instance.link({ ether2: "down", ether3: "maybe" as LinkState })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
			expect(commands).toEqual([]);
		} finally {
			await closeServer(server);
		}
	});

	test("a batch applies in order, one set_link per port, and persists nothing", async () => {
		if (process.platform === "win32") return;
		const state = running("link-batch");
		const before = JSON.stringify(loadMachine("link-batch"));
		const { server, commands } = await fakeMonitor(state.machineDir);
		try {
			const instance = QuickCHR.get("link-batch");
			if (!instance) throw new Error("seeded machine did not load");
			await instance.link({ ether3: "down", ether1: "up" });
			await instance.link("ether3", "down"); // idempotent: QEMU accepts it again
			expect(commands).toEqual(["set_link net2 off", "set_link net0 on", "set_link net2 off"]);
			expect(JSON.stringify(loadMachine("link-batch"))).toBe(before);
		} finally {
			await closeServer(server);
		}
	});

	test("a QEMU refusal stops the batch and names what applied and what did not", async () => {
		if (process.platform === "win32") return;
		const state = running("link-partial");
		const { server, commands } = await fakeMonitor(state.machineDir, (command) =>
			command === "set_link net2 on" ? "Error: Device 'net2' not found" : "",
		);
		try {
			const instance = QuickCHR.get("link-partial");
			if (!instance) throw new Error("seeded machine did not load");
			const error = await instance.link({ ether2: "down", ether3: "up", ether1: "down" }).catch((e: unknown) => e);
			expect(error).toMatchObject({ code: "PROCESS_FAILED" });
			const message = (error as Error).message;
			expect(message).toContain("failed at ether3=up (net2)");
			expect(message).toContain("Error: Device 'net2' not found");
			expect(message).toContain("Already applied: ether2=down.");
			expect(message).toContain("Not attempted: ether1=down.");
			expect(commands).toEqual(["set_link net1 off", "set_link net2 on"]);
		} finally {
			await closeServer(server);
		}
	});

	test("a refusal on the first port says nothing earlier changed", async () => {
		if (process.platform === "win32") return;
		const state = running("link-first");
		const { server } = await fakeMonitor(state.machineDir, () => "Error: boom");
		try {
			const instance = QuickCHR.get("link-first");
			if (!instance) throw new Error("seeded machine did not load");
			await expect(instance.link("ether2", "down")).rejects.toThrow(/No earlier port was changed\./);
		} finally {
			await closeServer(server);
		}
	});

	test("a monitor that closes after set_link, before its prompt, is not a success", async () => {
		if (process.platform === "win32") return;
		const state = running("link-drop");
		const commands: string[] = [];
		// Swallow the first command and hang up: QEMU may or may not have run it.
		const server = createServer((sock) => {
			sock.write("(qemu) ");
			sock.on("data", (data) => {
				commands.push(data.toString().trim());
				if (commands.length === 1) sock.destroy();
				else sock.write("(qemu) ");
			});
		});
		mkdirSync(state.machineDir, { recursive: true });
		await new Promise<void>((resolve) => server.listen(join(state.machineDir, "monitor.sock"), resolve));
		try {
			const instance = QuickCHR.get("link-drop");
			if (!instance) throw new Error("seeded machine did not load");
			const error = await instance.link({ ether2: "down", ether3: "down" }).catch((e: unknown) => e);
			expect(error).toMatchObject({ code: "PROCESS_FAILED" });
			expect((error as Error).message).toContain("before QEMU answered");
			expect((error as Error).message).toContain("Whether ether2 changed is unknown.");
			expect((error as Error).message).toContain("Not attempted: ether3=down.");
			expect(commands).toEqual(["set_link net1 off"]);
		} finally {
			await closeServer(server);
		}
	});

	test("a monitor that is gone keeps its code and reports the unknown outcome", async () => {
		if (process.platform === "win32") return;
		const state = running("link-vanish");
		const { server } = await fakeMonitor(state.machineDir);
		// Closing the server removes the socket: what a QEMU that exited leaves behind.
		await closeServer(server);
		const instance = QuickCHR.get("link-vanish");
		if (!instance) throw new Error("seeded machine did not load");
		const error = await instance.link({ ether2: "up", ether3: "up" }).catch((e: unknown) => e);
		expect(error).toMatchObject({ code: "MACHINE_STOPPED" });
		expect((error as Error).message).toContain("Whether ether2 changed is unknown.");
		expect((error as Error).message).toContain("Not attempted: ether3=up.");
	});
});

describe("quickchr set --link", () => {
	test("applies repeated assignments, last value wins", async () => {
		if (process.platform === "win32") return;
		const state = running("cli-link");
		const { server, commands } = await fakeMonitor(state.machineDir);
		try {
			const result = await runQuickchr(["set", "cli-link", "--link", "ether2=down", "--link", "ether3=down", "--link", "ether2=up"]);
			expect(result.stderr).toBe("");
			expect(result.exitCode).toBe(0);
			expect(result.stdout).toContain("Link on cli-link: ether2=up, ether3=down");
			expect(commands).toEqual(["set_link net1 on", "set_link net2 off"]);
		} finally {
			await closeServer(server);
		}
	});

	test("a malformed assignment refuses the call before any port changes", async () => {
		if (process.platform === "win32") return;
		const state = running("cli-bad");
		const { server, commands } = await fakeMonitor(state.machineDir);
		try {
			const result = await runQuickchr(["set", "cli-bad", "--link", "ether2=down", "--link", "ether3"]);
			expect(result.exitCode).not.toBe(0);
			expect(result.stderr).toContain("--link takes <port>=up|down");
			const outOfRange = await runQuickchr(["set", "cli-bad", "--link", "ether2=down", "--link", "ether7=down"]);
			expect(outOfRange.exitCode).not.toBe(0);
			expect(outOfRange.stderr).toContain("has no ether7");
			expect(commands).toEqual([]);
		} finally {
			await closeServer(server);
		}
	});

	test("cannot be mixed with another set action", async () => {
		saveMachine(machine("cli-mixed"));
		const result = await runQuickchr(["set", "cli-mixed", "--link", "ether2=down", "--receive", "tzsp"]);
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr).toContain("--link cannot be combined with --receive");
		expect(loadMachine("cli-mixed")?.receivePorts ?? []).toEqual([]);
	});

	test.each([["--package="], ["--level=p1"], ["--clear-qemu-args"], ["--no-receive tzsp"], ["--account a@b.c"]])(
		"refuses %p beside --link even when it would do nothing",
		async (spelling: string) => {
			const extra = spelling.split(" ");
			if (process.platform === "win32") return;
			const state = running("cli-presence");
			const { server, commands } = await fakeMonitor(state.machineDir);
			try {
				const result = await runQuickchr(["set", "cli-presence", "--link", "ether2=down", ...extra]);
				expect(result.exitCode).not.toBe(0);
				expect(result.stderr).toContain("--link cannot be combined with");
				expect(commands).toEqual([]);
			} finally {
				await closeServer(server);
			}
		},
	);

	test("a bare --link among valued ones is refused, not overwritten", async () => {
		if (process.platform === "win32") return;
		const state = running("cli-bare");
		const { server, commands } = await fakeMonitor(state.machineDir);
		try {
			for (const args of [
				["--link", "ether2", "--link", "--link", "ether3=up"],
				["--link", "--link", "ether3=up"],
				["--link", "ether3=up", "--link"],
				["--link", "ether2=down", "--link", "--no-link", "--link", "ether3=up"],
				["--link", "ether2=down", "--no-link"],
			]) {
				const result = await runQuickchr(["set", "cli-bare", ...args]);
				expect(result.exitCode).not.toBe(0);
				expect(result.stderr).toMatch(/--link <value>|missing its value|--no-link is not a flag|not a supported negation/);
			}
			expect(commands).toEqual([]);
		} finally {
			await closeServer(server);
		}
	});

	test("a missing value and a stopped machine are refused", async () => {
		saveMachine(machine("cli-stopped"));
		const valueless = await runQuickchr(["set", "cli-stopped", "--link"]);
		expect(valueless.exitCode).not.toBe(0);
		expect(valueless.stderr).toContain("--link <value>");
		const stopped = await runQuickchr(["set", "cli-stopped", "--link", "ether2=down"]);
		expect(stopped.exitCode).not.toBe(0);
		expect(stopped.stderr).toContain("is not running");
	});
});
