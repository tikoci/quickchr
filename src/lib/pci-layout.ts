/**
 * PCI slot layout for the devices quickchr adds to a machine (#257).
 *
 * RouterOS names a disk by its PCI address: the first address it sees becomes
 * `pcie1`, and every address it hasn't seen before gets the next index. When QEMU
 * picks the addresses itself, adding a NIC moves the disks (x86 `-drive if=virtio`
 * lands after every `-device`), and adding a disk moves the NICs (arm64 emits disks
 * first). So on a machine created with this layout, quickchr picks every address:
 * each device has a fixed slot on the root bus, and no device's slot depends on how
 * many of another kind there are.
 *
 * | Slot          | Device                                                    |
 * |---------------|-----------------------------------------------------------|
 * | `0x00`–`0x02` | QEMU's own (x86 `pc`: host bridge, PIIX, VGA)             |
 * | `0x03`        | QGA `virtio-serial-pci` (x86; left free on arm64)         |
 * | `0x04`        | boot disk                                                 |
 * | `0x05`–`0x0c` | extra disks 1–8                                           |
 * | `0x0d`–`0x1c` | NICs 1–16, in `networks` order (so `etherN` order holds)  |
 * | `0x1d`        | unassigned by quickchr (on q35, USB may already sit here) |
 * | `0x1e`        | reserved for a PCI bridge (ICH9 puts its PCI bridge here) |
 * | `0x1f`        | unassigned by quickchr (on q35, its LPC sits here)        |
 *
 * quickchr itself never adds a bridge. `0x1e` is named so a lab that needs one
 * (`--qemu-arg -device pci-bridge,id=br0,chassis_nr=1,addr=0x1e`) has a slot that
 * no future quickchr device will take, and a later layout could hang more disks
 * behind it.
 *
 * Machines created before this layout have no `pciLayout` in machine.json and keep
 * the argv they were created with (`buildQemuArgs()` in qemu.ts): moving them would
 * rename their disks once and break VM snapshots taken under the old addresses.
 */

import { resolveStartNetworks } from "./network.ts";
import { QuickCHRError, type MachineConfig, type StartOptions } from "./types.ts";

/** The layout version new machines record as `MachineState.pciLayout`. */
export const PCI_LAYOUT_VERSION = 1;

export const PCI_SLOT_QGA = 0x03;
export const PCI_SLOT_BOOT_DISK = 0x04;
const PCI_SLOT_EXTRA_DISK_FIRST = 0x05;
const PCI_SLOT_NIC_FIRST = 0x0d;
/** Reserved for a user-added PCI bridge; quickchr never places a device here. */
export const PCI_SLOT_BRIDGE = 0x1e;

/** Extra disks a machine can have under this layout. */
export const MAX_EXTRA_DISKS = PCI_SLOT_NIC_FIRST - PCI_SLOT_EXTRA_DISK_FIRST;
/** NICs a machine can have under this layout. */
export const MAX_NIC_COUNT = 0x1d - PCI_SLOT_NIC_FIRST;

/** `addr=` value for a slot: function 0 of that slot. */
export function pciAddr(slot: number): string {
	return `0x${slot.toString(16).padStart(2, "0")}`;
}

/** Slot of extra disk `index` (0-based: the first extra disk is index 0). */
export function extraDiskSlot(index: number): number {
	if (!Number.isInteger(index) || index < 0 || index >= MAX_EXTRA_DISKS) {
		throw new RangeError(`extra disk index ${index} is outside 0..${MAX_EXTRA_DISKS - 1}`);
	}
	return PCI_SLOT_EXTRA_DISK_FIRST + index;
}

/** Slot of NIC `index` (0-based, `networks` order: index 0 is ether1). */
export function nicSlot(index: number): number {
	if (!Number.isInteger(index) || index < 0 || index >= MAX_NIC_COUNT) {
		throw new RangeError(`NIC index ${index} is outside 0..${MAX_NIC_COUNT - 1}`);
	}
	return PCI_SLOT_NIC_FIRST + index;
}

/** Refuse a device count the layout has no slots for. Called when a machine is
 *  created, and again at launch, which is what catches a hand-edited machine.json. */
export function assertFitsPciLayout(counts: { extraDisks: number; nicCount: number }, machine?: string): void {
	const who = machine ? `Machine "${machine}"` : "A machine";
	if (counts.extraDisks > MAX_EXTRA_DISKS) {
		throw new QuickCHRError(
			"INVALID_ARGUMENT",
			`${who} can have at most ${MAX_EXTRA_DISKS} extra disks (got ${counts.extraDisks}): each one takes a fixed PCI slot.`,
		);
	}
	if (counts.nicCount > MAX_NIC_COUNT) {
		throw new QuickCHRError(
			"INVALID_ARGUMENT",
			`${who} can have at most ${MAX_NIC_COUNT} NICs (got ${counts.nicCount}): each one takes a fixed PCI slot.`,
		);
	}
}

/** A machine record can launch under its layout: a known `pciLayout` and device
 *  counts that fit it. A no-op for a machine with no `pciLayout` (QEMU's placement, no
 *  limit). Run before anything is prepared for a launch (disks, network endpoints),
 *  so a hand-edited machine.json is refused without leaving files behind. */
export function assertMachineFitsPciLayout(machine: Pick<MachineConfig, "name" | "pciLayout" | "extraDisks" | "networks">): void {
	if (machine.pciLayout === undefined) return;
	if (machine.pciLayout !== PCI_LAYOUT_VERSION) {
		throw new QuickCHRError(
			"STATE_ERROR",
			`Machine "${machine.name}" records PCI layout ${machine.pciLayout}, but this quickchr knows only layout ${PCI_LAYOUT_VERSION}. It was probably created by a newer quickchr.`,
		);
	}
	assertFitsPciLayout({ extraDisks: machine.extraDisks?.length ?? 0, nicCount: machine.networks.length }, machine.name);
}

/** The devices a new machine would get from these options fit the layout. Side-effect
 *  free, so create paths run it before storage admission or any lock, and the CLI's
 *  dry run runs it before printing a preview. */
export function assertStartOptionsFitPciLayout(opts: Pick<StartOptions, "name" | "extraDisks" | "networks" | "network">): void {
	assertFitsPciLayout(
		{ extraDisks: opts.extraDisks?.length ?? 0, nicCount: resolveStartNetworks(opts.networks, opts.network).length },
		opts.name,
	);
}
