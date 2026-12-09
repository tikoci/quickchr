/**
 * #408: `set --add-network` / `--remove-network` through `changeNetworks()`.
 *
 * 1. A booted machine with an extra disk gains a `socket::` NIC while stopped. After the
 *    next start RouterOS shows it as ether2 with the persisted MAC, at PCI slot 0x0e, and
 *    the disk keeps its name and slot. Removing it puts the NIC list and the guest back
 *    as they were.
 * 2. A machine that has not booted yet gains a `socket::` NIC with `address=`, which is
 *    planned like `add`'s and applied by the first boot.
 *
 * `/disk` and `/interface` reads are polls that ride out a guest still settling after
 * boot, so they use plain `restGet`; one-shot reads use `chrGet`
 * (testing.instructions.md).
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { restGet } from "../../src/lib/rest.ts";
import { basicAuth, chrGet } from "./chr-rest.ts";
import { imageTarget } from "./image-target.ts";
import { bootTestTimeout, TEST_ARCH } from "./timeouts.ts";

const SKIP = !process.env.QUICKCHR_INTEGRATION;
const BOOTED = "integration-set-network";
const FRESH = "integration-set-network-fresh";
const LINK = "it-set-network";
const FRESH_LINK = "it-set-network-fresh";
const ADDRESS = "10.58.40.1/24";
const MiB = 1024 * 1024;
const ADMIN = basicAuth("admin", "");

const CLI = join(import.meta.dir, "../../src/cli/index.ts");

/** Run the CLI against the same data dir; fails the test with its output on a non-zero exit. */
async function quickchr(args: string[]): Promise<{ stdout: string; stderr: string }> {
	const proc = Bun.spawn([process.execPath, CLI, ...args], {
		env: { ...process.env, NO_COLOR: "1", QUICKCHR_NO_PROMPT: "1", QUICKCHR_NO_TIPS: "1" },
		stdout: "pipe",
		stderr: "pipe",
		timeout: 60_000,
	});
	const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	if (code !== 0) throw new Error(`quickchr ${args.join(" ")} exited ${code}\n${stdout}\n${stderr}`);
	return { stdout, stderr };
}

type Instance = Awaited<ReturnType<typeof import("../../src/lib/quickchr.ts").QuickCHR.start>>;
type Row = Record<string, string>;

async function cleanup(name: string): Promise<Error | undefined> {
	try {
		const { QuickCHR } = await import("../../src/lib/quickchr.ts");
		const existing = QuickCHR.get(name);
		if (!existing) return undefined;
		let removeError: unknown;
		try { await existing.stop(); } catch { /* already stopped */ }
		try { await existing.remove(); } catch (e) { removeError = e; }
		return QuickCHR.get(name) ? new Error(`cleanup left machine ${name} behind`, { cause: removeError }) : undefined;
	} catch (e) {
		return new Error(`cleanup of ${name} failed`, { cause: e });
	}
}

async function readRest<T>(instance: Instance, path: string): Promise<T> {
	const { status, body } = await restGet(`http://127.0.0.1:${instance.ports.http}/rest${path}`, ADMIN, 5_000);
	if (status < 200 || status >= 300) throw new Error(`GET ${path}: HTTP ${status}`);
	return JSON.parse(body) as T;
}

/** The 64M extra disk's slot name and the `default-name=mac` ethers, sorted. Polls until
 *  the disk and `ethers` interfaces show. */
async function layout(instance: Instance, ethers: number): Promise<{ disk: string; ethers: string[] }> {
	const deadline = Date.now() + 60_000;
	let last = "";
	while (Date.now() < deadline) {
		try {
			const disks = await readRest<Row[]>(instance, "/disk");
			const disk = disks.find((d) => Math.round(Number(d.size) / MiB) === 64)?.slot;
			const rows = (await readRest<Row[]>(instance, "/interface/ethernet"))
				.map((e) => `${e["default-name"]}=${(e["mac-address"] ?? "").toLowerCase()}`)
				.sort();
			last = JSON.stringify({ disks: disks.map((d) => `${d.slot}:${d.size ?? "-"}`), ethers: rows });
			if (disk && rows.length === ethers) return { disk, ethers: rows };
		} catch {
			// REST can lag basic readiness by a few seconds after boot.
		}
		await Bun.sleep(1000);
	}
	throw new Error(`the guest never showed the 64M disk and ${ethers} ether(s); last read ${last}`);
}

/** PCI slots QEMU gave the virtio NICs (`1af4:1000`) and disks (`1af4:1001`). */
async function pciSlots(instance: Instance): Promise<{ disks: number[]; net: number[] }> {
	const out = await instance.monitor("info pci");
	const disks: number[] = [];
	const net: number[] = [];
	let slot = -1;
	for (const line of out.split("\n")) {
		const dev = /Bus\s+0, device\s+(\d+), function 0/.exec(line);
		if (dev) { slot = Number(dev[1]); continue; }
		if (line.includes("1af4:1001")) disks.push(slot);
		if (line.includes("1af4:1000")) net.push(slot);
	}
	return { disks, net };
}

describe.skipIf(SKIP)("set --add-network / --remove-network (#408)", () => {
	test("a booted machine gains and loses a socket NIC; its disk keeps its name and slot", async () => {
		const { QuickCHR } = await import("../../src/lib/quickchr.ts");
		const { loadMachine } = await import("../../src/lib/state.ts");
		const stale = await cleanup(BOOTED);
		if (stale) throw stale;
		let instance: Instance | undefined;
		let leak: Error | undefined;
		try {
			instance = await QuickCHR.start({ ...imageTarget(), arch: TEST_ARCH, name: BOOTED, extraDisks: ["64M"], networks: ["user"] });
			const base = await layout(instance, 1);
			const baseSlots = await pciSlots(instance);
			expect(baseSlots).toEqual({ disks: [0x04, 0x05], net: [0x0d] });
			const before = loadMachine(BOOTED)?.networks;
			if (!before) throw new Error(`${BOOTED}: machine.json missing`);
			await instance.shutdown();

			// Through the CLI, as a user would run it.
			const set = await quickchr(["set", BOOTED, "--add-network", `socket::${LINK}`]);
			expect(set.stdout).toContain(`Added ether2 (socket::${LINK})`);
			const mac = loadMachine(BOOTED)?.networks[1]?.mac;
			expect(mac).toMatch(/^02(:[0-9a-f]{2}){5}$/);

			instance = await QuickCHR.start({ name: BOOTED });
			const withNic = await layout(instance, 2);
			expect(withNic.disk).toBe(base.disk);
			expect(withNic.ethers).toEqual([...base.ethers, `ether2=${mac}`].sort());
			expect(await pciSlots(instance)).toEqual({ disks: baseSlots.disks, net: [0x0d, 0x0e] });
			await instance.shutdown();

			const removed = await quickchr(["set", BOOTED, "--remove-network", "ether2"]);
			expect(removed.stdout).toContain(`Removed ether2 (socket::${LINK})`);
			expect(loadMachine(BOOTED)?.networks).toEqual(before);

			instance = await QuickCHR.start({ name: BOOTED });
			const back = await layout(instance, 1);
			expect(back).toEqual(base);
			expect(await pciSlots(instance)).toEqual(baseSlots);
		} finally {
			leak = await cleanup(BOOTED);
		}
		if (leak) throw leak;
	}, bootTestTimeout({ boots: 3 }));

	test("before the first boot a new NIC's address= is planned and applied", async () => {
		const { QuickCHR } = await import("../../src/lib/quickchr.ts");
		const { loadMachine } = await import("../../src/lib/state.ts");
		const stale = await cleanup(FRESH);
		if (stale) throw stale;
		let leak: Error | undefined;
		try {
			await QuickCHR.add({ ...imageTarget(), arch: TEST_ARCH, name: FRESH, networks: ["user"] });
			const handle = QuickCHR.get(FRESH);
			if (!handle) throw new Error(`${FRESH} was not created`);
			const result = await handle.addNetwork({ type: "socket", name: FRESH_LINK, address: ADDRESS });
			expect(result.firstBoot).toBe(true);
			expect(result.networks[1]?.staticAddress).toBe(ADDRESS);

			const instance = await QuickCHR.start({ name: FRESH });
			expect(loadMachine(FRESH)?.provisioning?.steps).toContain("staticAddresses");
			const resp = await chrGet(instance, "/rest/ip/address", ADMIN);
			expect(resp.status).toBe(200);
			const rows = JSON.parse(resp.body) as Row[];
			expect(rows.filter((r) => r.address === ADDRESS).map((r) => r.interface)).toEqual(["ether2"]);
		} finally {
			leak = await cleanup(FRESH);
		}
		if (leak) throw leak;
	}, bootTestTimeout());
});
