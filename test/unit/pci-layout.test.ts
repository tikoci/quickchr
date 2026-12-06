/**
 * #257: fixed PCI slots for every disk, NIC and the QGA channel on machines created
 * with a `pciLayout`, and QEMU's own placement for machines created before it.
 *
 * The argv tests stub the QEMU binary (and, for arm64, the UEFI firmware), so they run
 * on CI's unit job, which has no QEMU. Whether RouterOS keeps its disk and interface
 * names under this layout is the integration test's job (disk-pci-slots.test.ts).
 */
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildNetworkArgs, buildQemuArgs, type QemuLaunchConfig } from "../../src/lib/qemu.ts";
import * as storage from "../../src/lib/storage.ts";
import * as platform from "../../src/lib/platform.ts";
import {
	MAX_EXTRA_DISKS,
	MAX_NIC_COUNT,
	PCI_LAYOUT_VERSION,
	PCI_SLOT_BOOT_DISK,
	PCI_SLOT_BRIDGE,
	PCI_SLOT_QGA,
	assertFitsPciLayout,
	assertMachineFitsPciLayout,
	extraDiskSlot,
	nicSlot,
	pciAddr,
} from "../../src/lib/pci-layout.ts";
import type { MachineState, NetworkConfig, NetworkInput } from "../../src/lib/types.ts";

const TEST_DIR = join(import.meta.dir, ".tmp-pci-layout-test");
const MACHINE_DIR = join(TEST_DIR, "machine");

function nicConfigs(count: number): NetworkConfig[] {
	return Array.from({ length: count }, (_, i): NetworkConfig => i === 0
		? { specifier: "user", id: "net0", mac: "02:00:00:00:00:00" }
		: { specifier: { type: "socket-listen", port: 47000 + i }, id: `net${i}`, mac: `02:00:00:00:00:${i.toString(16).padStart(2, "0")}` });
}

function disks(count: number): { path: string; format: "qcow2" }[] {
	return Array.from({ length: count }, (_, i) => ({ path: join(MACHINE_DIR, `disk${i + 1}.qcow2`), format: "qcow2" as const }));
}

function config(overrides: Partial<QemuLaunchConfig> = {}): QemuLaunchConfig {
	return {
		arch: "x86",
		machineDir: MACHINE_DIR,
		bootDisk: { path: join(MACHINE_DIR, "disk.qcow2"), format: "qcow2" },
		mem: 256,
		cpu: 1,
		ports: { http: { name: "http", host: 9100, guest: 80, proto: "tcp" } },
		portBase: 9100,
		networks: nicConfigs(1),
		background: true,
		accel: "tcg",
		pciLayout: PCI_LAYOUT_VERSION,
		nicOptionRom: false,
		...overrides,
	};
}

/** Every `-device` value quickchr emitted, keyed by its device type and id. */
function devices(args: string[]): string[] {
	return args.flatMap((a, i) => (args[i - 1] === "-device" ? [a] : []));
}

/** `drive0=0x04`-style labels for the disks and `net0=0x0d` for the NICs. */
function placement(args: string[]): string[] {
	return devices(args).flatMap((d) => {
		const id = /(?:drive|netdev)=([^,]+)/.exec(d)?.[1];
		const addr = /,addr=([^,]+)/.exec(d)?.[1];
		return id && (d.startsWith("virtio-blk-pci") || d.startsWith("virtio-net-pci")) ? [`${id}=${addr ?? "auto"}`] : [];
	});
}

beforeEach(() => {
	rmSync(TEST_DIR, { recursive: true, force: true });
	mkdirSync(MACHINE_DIR, { recursive: true });
	spyOn(platform, "requireQemu").mockImplementation((arch) => (arch === "arm64" ? "qemu-system-aarch64" : "qemu-system-x86_64"));
	// arm64: buildQemuArgs only needs the firmware paths; the per-machine vars file exists already.
	spyOn(platform, "requireFirmware").mockReturnValue({ code: "/fw/code.fd", vars: "/fw/vars.fd" } as ReturnType<typeof platform.requireFirmware>);
	writeFileSync(join(MACHINE_DIR, "efi-vars.qcow2"), "");
});

afterEach(() => {
	mock.restore();
	rmSync(TEST_DIR, { recursive: true, force: true });
});

describe("pci-layout table", () => {
	test("ranges don't overlap and leave 0x1d-0x1f to the user, with 0x1e named for a bridge", () => {
		const used = [
			PCI_SLOT_QGA,
			PCI_SLOT_BOOT_DISK,
			...Array.from({ length: MAX_EXTRA_DISKS }, (_, i) => extraDiskSlot(i)),
			...Array.from({ length: MAX_NIC_COUNT }, (_, i) => nicSlot(i)),
		];
		expect(new Set(used).size).toBe(used.length);
		expect(Math.min(...used)).toBe(0x03);
		expect(Math.max(...used)).toBe(0x1c);
		expect(PCI_SLOT_BRIDGE).toBe(0x1e);
		expect(used).not.toContain(PCI_SLOT_BRIDGE);
		expect(MAX_EXTRA_DISKS).toBe(8);
		expect(MAX_NIC_COUNT).toBe(16);
	});

	test("an index outside a range is a programming error, not a slot", () => {
		expect(() => extraDiskSlot(MAX_EXTRA_DISKS)).toThrow(RangeError);
		expect(() => nicSlot(MAX_NIC_COUNT)).toThrow(RangeError);
		expect(() => nicSlot(-1)).toThrow(RangeError);
	});

	test("pciAddr is two hex digits", () => {
		expect(pciAddr(0x4)).toBe("0x04");
		expect(pciAddr(0x1e)).toBe("0x1e");
	});

	test("assertFitsPciLayout refuses counts past either range", () => {
		expect(() => assertFitsPciLayout({ extraDisks: MAX_EXTRA_DISKS, nicCount: MAX_NIC_COUNT })).not.toThrow();
		expect(() => assertFitsPciLayout({ extraDisks: MAX_EXTRA_DISKS + 1, nicCount: 1 }, "lab"))
			.toThrow(`Machine "lab" can have at most ${MAX_EXTRA_DISKS} extra disks (got ${MAX_EXTRA_DISKS + 1})`);
		expect(() => assertFitsPciLayout({ extraDisks: 0, nicCount: MAX_NIC_COUNT + 1 }))
			.toThrow(`at most ${MAX_NIC_COUNT} NICs`);
	});
});

describe("buildQemuArgs with pciLayout 1 (#257)", () => {
	for (const arch of ["x86", "arm64"] as const) {
		test(`${arch}: every disk and NIC has a fixed slot, and none uses if=virtio`, async () => {
			const args = await buildQemuArgs(config({ arch, extraDisks: disks(2), networks: nicConfigs(2) }));
			expect(placement(args)).toEqual(["drive0=0x04", "drive1=0x05", "drive2=0x06", "net0=0x0d", "net1=0x0e"]);
			expect(args.some((a) => a.includes("if=virtio"))).toBe(false);
		});

		test(`${arch}: adding NICs moves no disk, adding disks moves no NIC`, async () => {
			const base = placement(await buildQemuArgs(config({ arch, extraDisks: disks(1), networks: nicConfigs(1) })));
			const withExtraNicArgs = placement(await buildQemuArgs(config({ arch, extraDisks: disks(1), networks: nicConfigs(4) })));
			const withExtraDiskArgs = placement(await buildQemuArgs(config({ arch, extraDisks: disks(3), networks: nicConfigs(1) })));
			const diskSlots = (p: string[]) => p.filter((s) => s.startsWith("drive"));
			const nicSlots = (p: string[]) => p.filter((s) => s.startsWith("net"));
			expect(diskSlots(withExtraNicArgs)).toEqual(diskSlots(base));
			expect(nicSlots(withExtraDiskArgs)).toEqual(nicSlots(base));
		});
	}

	test("x86 pins the QGA channel to 0x03", async () => {
		const args = await buildQemuArgs(config({ arch: "x86" }));
		expect(devices(args)).toContain(`virtio-serial-pci,id=virtio-serial-qga,addr=${pciAddr(PCI_SLOT_QGA)}`);
	});

	test("the full table fits: 8 extra disks and 16 NICs", async () => {
		const args = await buildQemuArgs(config({ extraDisks: disks(MAX_EXTRA_DISKS), networks: nicConfigs(MAX_NIC_COUNT) }));
		const p = placement(args);
		expect(p.at(MAX_EXTRA_DISKS)).toBe("drive8=0x0c");
		expect(p.at(-1)).toBe("net15=0x1c");
	});

	test("a hand-edited machine.json past the table is refused at launch, not left to QEMU", async () => {
		await expect(buildQemuArgs(config({ networks: nicConfigs(MAX_NIC_COUNT + 1) }))).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
		await expect(buildQemuArgs(config({ extraDisks: disks(MAX_EXTRA_DISKS + 1) }))).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
	});

	test("a layout this quickchr doesn't know is refused", async () => {
		await expect(buildQemuArgs(config({ pciLayout: PCI_LAYOUT_VERSION + 1 }))).rejects.toMatchObject({ code: "STATE_ERROR" });
	});

	test("passthrough still goes last, so --qemu-arg can add a bridge at 0x1e", async () => {
		const bridge = ["-device", "pci-bridge,id=br0,chassis_nr=1,addr=0x1e"];
		const args = await buildQemuArgs(config({ qemuArgs: bridge }));
		expect(args.slice(-2)).toEqual(bridge);
	});
});

describe("buildQemuArgs without pciLayout (machines created before #257)", () => {
	test("x86 keeps if=virtio disks and unpinned NICs and QGA", async () => {
		const args = await buildQemuArgs(config({ pciLayout: undefined, extraDisks: disks(1), networks: nicConfigs(2) }));
		expect(args).toContain(`file=${join(MACHINE_DIR, "disk.qcow2")},format=qcow2,if=virtio`);
		expect(args).toContain(`file=${join(MACHINE_DIR, "disk1.qcow2")},format=qcow2,if=virtio`);
		expect(devices(args).some((d) => d.includes("addr="))).toBe(false);
	});

	test("arm64 keeps unpinned virtio-blk-pci disks", async () => {
		const args = await buildQemuArgs(config({ arch: "arm64", pciLayout: undefined, extraDisks: disks(1) }));
		expect(placement(args)).toEqual(["drive0=auto", "drive1=auto", "net0=auto"]);
	});

	test("and has no device-count limit of its own", async () => {
		const args = await buildQemuArgs(config({ pciLayout: undefined, networks: nicConfigs(MAX_NIC_COUNT + 1) }));
		// x86's legacy boot disk is `-drive if=virtio`, not a `-device`: only the NICs show.
		expect(placement(args)).toHaveLength(MAX_NIC_COUNT + 1);
	});
});

describe("new machines record the layout (#257)", () => {
	const DATA_DIR = join(TEST_DIR, "data");
	const originalDataDir = process.env.QUICKCHR_DATA_DIR;
	beforeEach(() => {
		mkdirSync(DATA_DIR, { recursive: true });
		process.env.QUICKCHR_DATA_DIR = DATA_DIR;
	});
	afterEach(() => {
		if (originalDataDir === undefined) delete process.env.QUICKCHR_DATA_DIR;
		else process.env.QUICKCHR_DATA_DIR = originalDataDir;
	});

	test("a dry-run start of a new machine carries pciLayout 1", async () => {
		const { QuickCHR } = await import("../../src/lib/quickchr.ts");
		const instance = await QuickCHR.start({ name: "fresh", version: "7.22.1", arch: "x86", dryRun: true });
		expect(instance.state.pciLayout).toBe(PCI_LAYOUT_VERSION);
	});

	const overNicLimit: NetworkInput[] = ["user", ...Array.from({ length: MAX_NIC_COUNT }, (_, i): NetworkInput => ({ type: "socket-listen", port: 47100 + i }))];
	const refusal = { code: "INVALID_ARGUMENT", message: expect.stringContaining(`at most ${MAX_NIC_COUNT} NICs`) };

	test("the call checks and uses its own copy of the NIC list (#313 final review)", async () => {
		const { QuickCHR } = await import("../../src/lib/quickchr.ts");
		const networks: NetworkInput[] = overNicLimit.slice(0, MAX_NIC_COUNT);
		const pending = QuickCHR.start({ name: "grown", version: "7.22.1", arch: "x86", dryRun: true, networks });
		// Appended after the call began: it must neither be checked late nor persisted.
		networks.push({ type: "socket-listen", port: 47999 });
		const instance = await pending;
		expect(instance.state.networks).toHaveLength(MAX_NIC_COUNT);
	});

	test("more NICs than the table holds is refused by a dry run", async () => {
		const { QuickCHR } = await import("../../src/lib/quickchr.ts");
		await expect(QuickCHR.start({ name: "wide", version: "7.22.1", arch: "x86", dryRun: true, networks: overNicLimit }))
			.rejects.toMatchObject(refusal);
	});

	// Storage admission can evict cached images to make room, so a create that will be
	// refused must be refused before it (#313 review).
	for (const path of ["add", "start"] as const) {
		test(`${path}() refuses too many NICs before storage admission`, async () => {
			const { QuickCHR } = await import("../../src/lib/quickchr.ts");
			const admit = spyOn(storage, "admitStorage");
			const opts = { name: "wide", version: "7.22.1", arch: "x86" as const, networks: overNicLimit };
			await expect(path === "add" ? QuickCHR.add(opts) : QuickCHR.start(opts)).rejects.toMatchObject(refusal);
			expect(admit).not.toHaveBeenCalled();
			expect(existsSync(join(DATA_DIR, "machines", "wide"))).toBe(false);
		});
	}
});

describe("a stored record the layout can't launch (#257)", () => {
	const DATA_DIR = join(TEST_DIR, "data");
	const originalDataDir = process.env.QUICKCHR_DATA_DIR;
	beforeEach(() => {
		mkdirSync(DATA_DIR, { recursive: true });
		process.env.QUICKCHR_DATA_DIR = DATA_DIR;
	});
	afterEach(() => {
		if (originalDataDir === undefined) delete process.env.QUICKCHR_DATA_DIR;
		else process.env.QUICKCHR_DATA_DIR = originalDataDir;
	});

	function writeRecord(overrides: Partial<MachineState>): MachineState {
		const machineDir = join(DATA_DIR, "machines", "edited");
		const state: MachineState = {
			name: "edited", version: "7.22.1", arch: "x86", cpu: 1, mem: 256,
			networks: [{ specifier: "user", id: "net0", mac: "02:00:00:00:00:01" }],
			ports: { http: { name: "http", host: 19300, guest: 80, proto: "tcp" } },
			packages: [], portBase: 19300, excludePorts: [], extraPorts: [],
			createdAt: "2026-12-01T00:00:00.000Z", status: "stopped", machineDir,
			pciLayout: PCI_LAYOUT_VERSION, ...overrides,
		};
		mkdirSync(machineDir, { recursive: true });
		writeFileSync(join(machineDir, "machine.json"), JSON.stringify(state, null, "\t"));
		writeFileSync(join(machineDir, "disk.img"), "");
		return state;
	}

	test("nine extra disks: start() refuses without creating any disk file", async () => {
		const { QuickCHR } = await import("../../src/lib/quickchr.ts");
		const state = writeRecord({ extraDisks: Array.from({ length: MAX_EXTRA_DISKS + 1 }, () => "4M") });
		await expect(QuickCHR.start({ name: "edited" })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
		expect(readdirSync(state.machineDir).filter((f) => f.endsWith(".qcow2"))).toEqual([]);
	});

	test("a library dry run refuses the record a real start would refuse (#313 review)", async () => {
		const { QuickCHR } = await import("../../src/lib/quickchr.ts");
		writeRecord({ networks: nicConfigs(MAX_NIC_COUNT + 1) });
		await expect(QuickCHR.start({ name: "edited", dryRun: true })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
	});

	test("an unknown layout version is refused as STATE_ERROR before any disk file is created", async () => {
		const { QuickCHR } = await import("../../src/lib/quickchr.ts");
		const state = writeRecord({ pciLayout: PCI_LAYOUT_VERSION + 1, extraDisks: ["4M"] });
		await expect(QuickCHR.start({ name: "edited" })).rejects.toMatchObject({ code: "STATE_ERROR" });
		expect(readdirSync(state.machineDir).filter((f) => f.endsWith(".qcow2"))).toEqual([]);
	});

	test("a refused start saves no receive slot (#313 final review)", async () => {
		const { QuickCHR } = await import("../../src/lib/quickchr.ts");
		const { loadMachine } = await import("../../src/lib/state.ts");
		writeRecord({ pciLayout: PCI_LAYOUT_VERSION + 1 });
		await expect(QuickCHR.start({ name: "edited", receivePorts: [{ name: "tzsp", port: 37008, proto: "udp" }] }))
			.rejects.toMatchObject({ code: "STATE_ERROR" });
		expect(loadMachine("edited")?.receivePorts).toBeUndefined();
	});

	test("assertMachineFitsPciLayout ignores a machine with no layout", () => {
		expect(() => assertMachineFitsPciLayout({ name: "old", pciLayout: undefined, extraDisks: Array(20).fill("4M"), networks: [] })).not.toThrow();
	});
});

describe("pinNicSlot (#313 review)", () => {
	test("a NIC that already carries addr= is refused, not given a second one", () => {
		const nic: NetworkConfig = {
			specifier: "user", id: "net0",
			resolved: { qemuNetdevArgs: ["-netdev", "user,id=net0", "-device", "virtio-net-pci,netdev=net0,addr=0x05"] },
		};
		expect(() => buildNetworkArgs([], {}, [nic], nicSlot)).toThrow("already carries a PCI address");
	});
});
