/**
 * #257: on a machine created with fixed PCI slots, disk and NIC names survive
 * changes to the other kind of device.
 *
 * RouterOS names a disk by its PCI address (`pcieN`, a new index for every address
 * it hasn't seen before), and its ethers by NIC order. This boots a machine with one
 * extra disk, then adds a NIC, adds a disk and removes the NIC, rebooting each time,
 * and checks `/disk` and `/interface/ethernet` after each boot. Disks are told apart
 * by size (64M and 96M), so a disk that moved and took another's name is caught.
 *
 * Last, it saves a VM snapshot, changes the guest, restarts QEMU and loads the
 * snapshot: a snapshot taken under the layout must load into the next process, which
 * needs every device at the same address.
 *
 * There is no API for adding a disk to an existing machine, so the test edits
 * machine.json between boots, the way a user hand-editing state would. NICs have one
 * now (`changeNetworks()`, #408), covered by `set-network.test.ts`; this test keeps the
 * hand edit so it pins the layout on its own.
 *
 * `/disk` and `/interface` reads are polls that ride out a guest still settling after
 * boot, so they use plain `restGet`; the one-shot identity reads use `chrGet`
 * (testing.instructions.md).
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { restGet } from "../../src/lib/rest.ts";
import { basicAuth, chrGet } from "./chr-rest.ts";
import { imageTarget } from "./image-target.ts";
import { bootTestTimeout, TEST_ARCH } from "./timeouts.ts";

const SKIP = !process.env.QUICKCHR_INTEGRATION;
const NAME = "integration-disk-pci-slots";
const MiB = 1024 * 1024;
const ADMIN = basicAuth("admin", "");
const SNAPSHOT = "pci-layout-1";

type Instance = Awaited<ReturnType<typeof import("../../src/lib/quickchr.ts").QuickCHR.start>>;
type Row = Record<string, string>;

/** Stop (best effort) and remove the machine. Returns an error when the machine is
 *  still there afterwards, so the caller can fail the run without hiding an assertion
 *  failure from the test body. */
async function cleanup(): Promise<Error | undefined> {
	try {
		const { QuickCHR } = await import("../../src/lib/quickchr.ts");
		const existing = QuickCHR.get(NAME);
		if (!existing) return undefined;
		let removeError: unknown;
		try { await existing.stop(); } catch { /* already stopped */ }
		try { await existing.remove(); } catch (e) { removeError = e; }
		return QuickCHR.get(NAME) ? new Error(`cleanup left machine ${NAME} behind`, { cause: removeError }) : undefined;
	} catch (e) {
		// A lookup can throw (an unreadable machine.json). Returned, not thrown: this
		// runs in `finally`, where a throw would replace the test body's failure.
		return new Error(`cleanup of ${NAME} failed`, { cause: e });
	}
}

/** One REST read as JSON; throws on a non-2xx answer, so the poll below retries it. */
async function readRest<T>(instance: Instance, path: string): Promise<T> {
	const { status, body } = await restGet(`http://127.0.0.1:${instance.ports.http}/rest${path}`, ADMIN, 5_000);
	if (status < 200 || status >= 300) throw new Error(`GET ${path}: HTTP ${status}`);
	return JSON.parse(body) as T;
}

interface Layout {
	/** Disk slot name by size in MiB, for the extra disks only (the boot disk is excluded by size). */
	disks: Record<number, string>;
	/** `default-name=mac`, sorted. */
	ethers: string[];
}

/** The extra disks RouterOS can see now, keyed by size (an entry left behind by a moved
 *  disk has no size), and the ethers. Polls until `expectDisks` extra disks show. */
async function layout(instance: Instance, expectDisks: number): Promise<Layout> {
	const deadline = Date.now() + 60_000;
	let last = "";
	while (Date.now() < deadline) {
		try {
			const rows = await readRest<Row[]>(instance, "/disk");
			const disks: Record<number, string> = {};
			for (const d of rows) {
				const mib = Math.round(Number(d.size) / MiB);
				if (mib === 64 || mib === 96) disks[mib] = d.slot as string;
			}
			const ethers = (await readRest<Row[]>(instance, "/interface/ethernet"))
				.map((e) => `${e["default-name"]}=${(e["mac-address"] ?? "").toLowerCase()}`)
				.sort();
			last = JSON.stringify({ disks: rows.map((d) => `${d.slot}:${d.size ?? "-"}`), ethers });
			if (Object.keys(disks).length === expectDisks) return { disks, ethers };
		} catch {
			// REST can lag basic readiness by a few seconds after boot.
		}
		await Bun.sleep(1000);
	}
	throw new Error(`/disk never showed ${expectDisks} extra disk(s); last read ${last}`);
}

/** PCI slots QEMU actually gave the virtio disks (`1af4:1001`) and NICs (`1af4:1000`),
 *  from `info pci`. Guest names can survive a move (an ether keeps its name and MAC if
 *  every NIC shifts together), so the slots themselves are compared too. */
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

async function editState(mutate: (state: import("../../src/lib/types.ts").MachineState) => void): Promise<void> {
	const { loadMachine, saveMachine } = await import("../../src/lib/state.ts");
	const state = loadMachine(NAME);
	if (!state) throw new Error(`${NAME}: machine.json missing`);
	mutate(state);
	saveMachine(state);
}

describe.skipIf(SKIP)("disk PCI slots (#257)", () => {
	test("adding/removing a NIC keeps disk names; adding a disk keeps ether names and MACs; a snapshot loads after a restart", async () => {
		const { QuickCHR } = await import("../../src/lib/quickchr.ts");
		const { createQcow2Disk } = await import("../../src/lib/disk.ts");
		const { PCI_LAYOUT_VERSION } = await import("../../src/lib/pci-layout.ts");
		const stale = await cleanup();
		if (stale) throw stale;
		let instance: Instance | undefined;
		let leak: Error | undefined;
		try {
			// 1. One 64M extra disk, one NIC. qcow2 boot disk, for the snapshot in step 5.
			instance = await QuickCHR.start({ ...imageTarget(), arch: TEST_ARCH, name: NAME, bootDiskFormat: "qcow2", extraDisks: ["64M"], networks: ["user"] });
			expect(instance.state.pciLayout).toBe(PCI_LAYOUT_VERSION);
			const base = await layout(instance, 1);
			expect(base.ethers).toHaveLength(1);
			const disk64 = base.disks[64] as string;
			expect(disk64).toMatch(/^pcie\d+$/);
			const baseSlots = await pciSlots(instance);
			expect(baseSlots).toEqual({ disks: [0x04, 0x05], net: [0x0d] });
			await instance.shutdown();

			// 2. Add a NIC: the disk keeps its name.
			await editState((s) => {
				s.networks.push({ specifier: { type: "socket-listen", port: 47257 }, id: "net1", mac: "02:51:00:25:70:01" });
			});
			instance = await QuickCHR.start({ name: NAME });
			const withNic = await layout(instance, 1);
			expect(withNic.disks).toEqual({ 64: disk64 });
			expect(withNic.ethers).toHaveLength(2);
			expect(withNic.ethers).toContain(base.ethers[0] as string);
			const nicSlots = await pciSlots(instance);
			expect(nicSlots.disks).toEqual(baseSlots.disks);
			expect(nicSlots.net).toEqual([0x0d, 0x0e]);
			await instance.shutdown();

			// 3. Add a 96M disk: the ethers keep their names and MACs, the 64M disk its name.
			await createQcow2Disk(join(instance.state.machineDir, "disk2.qcow2"), "96M");
			await editState((s) => {
				s.extraDisks = [...(s.extraDisks ?? []), "96M"];
			});
			instance = await QuickCHR.start({ name: NAME });
			const withDisk = await layout(instance, 2);
			expect(withDisk.ethers).toEqual(withNic.ethers);
			expect(withDisk.disks[64]).toBe(disk64);
			expect(withDisk.disks[96]).not.toBe(disk64);
			const diskSlots = await pciSlots(instance);
			expect(diskSlots.net).toEqual(nicSlots.net);
			expect(diskSlots.disks).toEqual([0x04, 0x05, 0x06]);
			await instance.shutdown();

			// 4. Remove the NIC again: both disks keep their names, the ether is back as it was.
			await editState((s) => {
				s.networks = s.networks.filter((n) => n.id !== "net1");
			});
			instance = await QuickCHR.start({ name: NAME });
			const back = await layout(instance, 2);
			expect(back.disks).toEqual(withDisk.disks);
			expect(back.ethers).toEqual(base.ethers);
			const backSlots = await pciSlots(instance);
			// Names and MACs alone would not catch the remaining NIC moving.
			expect(backSlots).toEqual({ disks: [0x04, 0x05, 0x06], net: [0x0d] });

			// 5. Snapshot, change the guest, restart QEMU, load: the snapshot's devices are
			// where the new process puts them, and the guest change is undone.
			// One-shot reads of a settled guest, so chrGet: an unexpected failure gets forensics.
			const identity = async (after?: string) => {
				const { status, body } = await chrGet(instance as Instance, "/rest/system/identity", ADMIN, { after });
				expect(status).toBe(200);
				return (JSON.parse(body) as Row).name;
			};
			const before = await identity();
			await instance.snapshot.save(SNAPSHOT);
			await instance.exec("/system/identity/set name=after-snapshot");
			expect(await identity("/system/identity/set name=after-snapshot")).toBe("after-snapshot");
			await instance.shutdown();
			instance = await QuickCHR.start({ name: NAME });
			// The change survived the restart, so the identity check below proves the load.
			await layout(instance, 2);
			expect(await identity("shutdown and restart, before snapshot.load")).toBe("after-snapshot");
			await instance.snapshot.load(SNAPSHOT);
			expect(await pciSlots(instance)).toEqual(backSlots);
			expect(await layout(instance, 2)).toEqual(back);
			expect(await identity("restart, then snapshot.load")).toBe(before);
		} finally {
			if (instance) {
				try { await instance.stop(); } catch { /* already stopped */ }
			}
			leak = await cleanup();
		}
		// Reached only when the body passed, so a leak never replaces an assertion failure.
		if (leak) throw leak;
	}, bootTestTimeout() * 5);
});
