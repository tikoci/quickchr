import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveStartNetworks } from "../../src/lib/network.ts";

/**
 * `start --dry-run` previews of the #258 DHCP plan from the CLI. Every outbound
 * request goes to a dead proxy, so a preview that resolves a channel fails with
 * DOWNLOAD_FAILED instead of passing: dry runs stay offline (DESIGN.md, #216).
 */

const TEST_DIR = join(import.meta.dir, ".tmp-cli-dhcp-preview");
const CLI = join(import.meta.dir, "../../src/cli/index.ts");
const DEAD_PROXY = "http://127.0.0.1:9";
/** Inside Bun's 5 s test limit, so a stalled CLI fails with its own report. */
const SPAWN_TIMEOUT_MS = 4_000;

async function runQuickchr(args: string[]) {
	const started = Date.now();
	const proc = Bun.spawn([process.execPath, CLI, ...args], {
		timeout: SPAWN_TIMEOUT_MS,
		env: {
			...process.env,
			QUICKCHR_DATA_DIR: TEST_DIR,
			HOME: join(TEST_DIR, "home"),
			NO_COLOR: "1",
			QUICKCHR_NO_PROMPT: "1",
			HTTP_PROXY: DEAD_PROXY,
			HTTPS_PROXY: DEAD_PROXY,
			http_proxy: DEAD_PROXY,
			https_proxy: DEAD_PROXY,
			NO_PROXY: "",
			no_proxy: "",
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	if (proc.signalCode !== null) {
		throw new Error(
			`quickchr ${args.join(" ")} was killed (${proc.signalCode}) after ${Date.now() - started} ms ` +
			`(spawn timeout ${SPAWN_TIMEOUT_MS} ms)\nstdout:\n${stdout}\nstderr:\n${stderr}`,
		);
	}
	return { stdout, stderr, exitCode };
}

beforeEach(() => rmSync(TEST_DIR, { recursive: true, force: true }));
afterEach(() => rmSync(TEST_DIR, { recursive: true, force: true }));

function savedMachine(name: string): void {
	const machineDir = join(TEST_DIR, "machines", name);
	mkdirSync(machineDir, { recursive: true });
	const state = {
		name, version: "7.24.5", arch: "x86", cpu: 1, mem: 512, networks: resolveStartNetworks(["user", "shared"]),
		ports: { http: { name: "http", host: 19300, guest: 80, proto: "tcp" } },
		packages: [], portBase: 19300, excludePorts: [], extraPorts: [],
		createdAt: "2026-01-01T00:00:00.000Z", status: "stopped", machineDir,
	};
	writeFileSync(join(machineDir, "machine.json"), `${JSON.stringify(state, null, "\t")}\n`);
}

describe("start --dry-run stays offline", () => {
	test("a new machine on a channel with --receive", async () => {
		const r = await runQuickchr(["start", "--name", "rx", "--channel", "stable", "--arch", "x86", "--dry-run", "--receive", "tzsp"]);
		expect(r.stderr).not.toContain("DOWNLOAD_FAILED");
		expect(r.exitCode).toBe(0);
	});

	test("a never-booted saved machine given --version stable boots its recorded version", async () => {
		savedMachine("planned");
		const r = await runQuickchr(["start", "planned", "--dry-run", "--version", "stable"]);
		expect(r.stderr).not.toContain("DOWNLOAD_FAILED");
		expect(r.exitCode).toBe(0);
	});
});

describe("start --dry-run refuses what the real start would", () => {
	test("--no-wait with --fg on a channel, with --receive", async () => {
		const r = await runQuickchr(["start", "--name", "fg", "--channel", "stable", "--arch", "x86", "--dry-run", "--receive", "tzsp", "--no-wait", "--fg"]);
		expect(r.exitCode).toBe(1);
		expect(r.stderr).toContain("INVALID_ARGUMENT");
	});

	test("--no-wait with --fg on a saved machine, no receive", async () => {
		savedMachine("lab");
		const r = await runQuickchr(["start", "lab", "--dry-run", "--no-wait", "--fg"]);
		expect(r.exitCode).toBe(1);
		expect(r.stderr).toContain("INVALID_ARGUMENT");
	});

	test("an empty --version= on a saved machine is omitted, as in start()", async () => {
		savedMachine("lab");
		const r = await runQuickchr(["start", "lab", "--dry-run", "--version="]);
		expect(r.stderr).not.toContain("INVALID_VERSION");
	});

	test("a mistyped version on a saved machine", async () => {
		savedMachine("lab");
		const r = await runQuickchr(["start", "lab", "--dry-run", "--version", "typo", "--receive", "tzsp"]);
		expect(r.exitCode).toBe(1);
		expect(r.stderr).toContain("INVALID_VERSION");
	});

	test("a mistyped version on a new machine", async () => {
		const r = await runQuickchr(["start", "--name", "typo", "--version", "typo", "--arch", "x86", "--dry-run", "--add-network", "user", "--add-network", "shared"]);
		expect(r.exitCode).toBe(1);
		expect(r.stderr).toContain("INVALID_VERSION");
	});
});

describe("start --dry-run with address= (#448)", () => {
	const addressed = ["--add-network", "user", "--add-network", "socket::lab,address=10.58.0.1/24"];

	test("--version 6.x refuses it offline, as the real start would", async () => {
		const r = await runQuickchr(["start", "--name", "addr-v6", "--version", "6.49.23", "--arch", "x86", "--dry-run", "--no-secure-login", ...addressed]);
		expect(r.exitCode).toBe(1);
		expect(r.stderr).toContain("PROVISIONING_VERSION_UNSUPPORTED");
	});

	test("--no-wait on a channel refuses it offline", async () => {
		const r = await runQuickchr(["start", "--name", "addr-nowait", "--channel", "stable", "--arch", "x86", "--dry-run", "--no-wait", ...addressed]);
		expect(r.exitCode).toBe(1);
		expect(r.stderr).toContain("INVALID_ARGUMENT");
		expect(r.stderr).not.toContain("DOWNLOAD_FAILED");
	});

	test("a valid layout on a channel previews offline", async () => {
		const r = await runQuickchr(["start", "--name", "addr-ok", "--channel", "stable", "--arch", "x86", "--dry-run", ...addressed]);
		expect(r.stderr).not.toContain("DOWNLOAD_FAILED");
		expect(r.exitCode).toBe(0);
	});
});
