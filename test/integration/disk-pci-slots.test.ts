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
 * There is no API for changing an existing machine's NICs or disks, so the test
 * edits machine.json between boots, the way a user hand-editing state would.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { imageTarget } from "./image-target.ts";
import { bootTestTimeout, TEST_ARCH } from "./timeouts.ts";

const SKIP = !process.env.QUICKCHR_INTEGRATION;
const NAME = "integration-disk-pci-slots";
const MiB = 1024 * 1024;

type Instance = Awaited<ReturnType<typeof import("../../src/lib/quickchr.ts").QuickCHR.start>>;
type Row = Record<string, string>;

async function cleanup(): Promise<void> {
	const { QuickCHR } = await import("../../src/lib/quickchr.ts");
	const existing = QuickCHR.get(NAME);
	if (!existing) return;
	try { await existing.stop(); } catch { /* ignore */ }
	try { await existing.remove(); } catch { /* ignore */ }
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
			const rows = (await instance.rest("/disk")) as Row[];
			const disks: Record<number, string> = {};
			for (const d of rows) {
				const mib = Math.round(Number(d.size) / MiB);
				if (mib === 64 || mib === 96) disks[mib] = d.slot as string;
			}
			const ethers = ((await instance.rest("/interface/ethernet")) as Row[])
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
	test("adding/removing a NIC keeps disk names; adding a disk keeps ether names and MACs", async () => {
		const { QuickCHR } = await import("../../src/lib/quickchr.ts");
		const { createQcow2Disk } = await import("../../src/lib/disk.ts");
		const { PCI_LAYOUT_VERSION } = await import("../../src/lib/pci-layout.ts");
		await cleanup();
		let instance: Instance | undefined;
		try {
			// 1. One 64M extra disk, one NIC.
			instance = await QuickCHR.start({ ...imageTarget(), arch: TEST_ARCH, name: NAME, extraDisks: ["64M"], networks: ["user"] });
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
		} finally {
			if (instance) {
				try { await instance.stop(); } catch { /* ignore */ }
			}
			await cleanup();
		}
	}, bootTestTimeout() * 4);
});
