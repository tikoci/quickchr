/**
 * QEMU argument builder and process lifecycle management.
 *
 * Builds QEMU command-line arguments for x86_64 and aarch64 CHR,
 * manages process spawn/stop, and handles PID tracking.
 */

import { existsSync, writeFileSync, readFileSync, readdirSync, copyFileSync, statSync, openSync, closeSync, unlinkSync, truncateSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { Arch, BootDiskFormat, MachineState, NetworkMode, NetworkConfig, PortMapping } from "./types.ts";
import { IPC_BLOCK_OFFSETS, QuickCHRError } from "./types.ts";
import { detectAccel, requireQemu, requireFirmware, requireQemuImg } from "./platform.ts";
import { buildHostfwdString, deviceArgs, mcastNetdev, refuseMcastOnWindows } from "./network.ts";
import { mcastHostPlatform } from "./socket-registry.ts";
import { captureArgs } from "./capture.ts";
import { PCI_LAYOUT_VERSION, PCI_SLOT_BOOT_DISK, PCI_SLOT_QGA, assertFitsPciLayout, extraDiskSlot, nicSlot, pciAddr } from "./pci-layout.ts";
import { ensureDir, getDataDir } from "./state.ts";
import { pidLiveness } from "./pid.ts";
import { shellQuote } from "./names.ts";
import { restGet } from "./rest.ts";
import { apiLogin } from "./api-login.ts";
import { isRouterOs6 } from "./versions.ts";
import { classifyProbeError, recordBootProbe, serialLogEnabled, type BootProbeStats } from "./diagnostics.ts";

export interface QemuLaunchConfig {
	arch: Arch;
	machineDir: string;
	bootDisk: { path: string; format: BootDiskFormat };
	extraDisks?: { path: string; format: "qcow2" }[] | undefined;
	mem: number;
	cpu: number;
	ports: Record<string, PortMapping>;
	/** @deprecated Use `networks` instead. */
	network?: NetworkMode;
	/** Network interfaces with resolved QEMU args. */
	networks: NetworkConfig[];
	background: boolean;
	/** Port block base for this machine (portBase+6=monitor, +7=serial, +8=qga on Windows TCP). */
	portBase: number;
	/**
	 * Pre-detected QEMU accelerator (kvm/hvf/tcg).
	 * If provided, skips the internal detectAccel() call so the same value
	 * can be used for both QEMU args and boot timeout calculation.
	 */
	accel?: string;
	/** Extra argv elements (`StartOptions.qemuArgs`), appended verbatim after
	 *  quickchr's own args. Ordering is load-bearing: last-wins on conflicts. */
	qemuArgs?: string[] | undefined;
	/** Hold the guest at reset (`-S`) with a gdbstub on `<machineDir>/gdb.sock`
	 *  (`start --frozen`). Unix socket, `server=on,wait=off` so the spawn never
	 *  blocks waiting for a client. */
	frozen?: boolean | undefined;
	/** The machine's `pciLayout` (#257). `undefined`: QEMU's own placement, for machines
	 *  created before fixed slots. Required, so every launch path has to pass the
	 *  machine's value: one that left it out would silently boot the old layout. */
	pciLayout: number | undefined;
	/** The machine's `nicOptionRom` (#327). `false`: no NIC option ROM. `undefined`: a
	 *  machine created before #327, which keeps QEMU's iPXE ROM so its VM snapshots still
	 *  load. Required for the same reason as `pciLayout`. */
	nicOptionRom: boolean | undefined;
}

/** Build the full QEMU command-line arguments array. */
export async function buildQemuArgs(config: QemuLaunchConfig): Promise<string[]> {
	const { arch, machineDir, bootDisk, extraDisks, mem, cpu, ports, networks, background, portBase } = config;

	const qemuBin = requireQemu(arch);
	const accel = config.accel ?? await detectAccel(arch);
	const args: string[] = [qemuBin];

	// Machine type
	if (arch === "x86") {
		args.push("-M", "pc");
	} else {
		args.push("-M", "virt");
	}

	// CPU and memory
	args.push("-m", String(mem), "-smp", String(cpu));

	// Acceleration
	if (accel === "tcg") {
		args.push("-accel", "tcg,tb-size=256");
	} else {
		args.push("-accel", accel);
	}

	// Use -cpu host for hardware-backed acceleration (KVM / HVF) to expose
	// the real host CPU features.  This eliminates CPUID mismatch warnings
	// (e.g. SVM on nested-KVM CI runners) and improves guest performance.
	if (arch === "x86") {
		if (accel === "kvm" || accel === "hvf") {
			args.push("-cpu", "host");
		}
	} else {
		if (accel === "hvf") {
			args.push("-cpu", "host");
		} else {
			args.push("-cpu", "cortex-a710");
		}
	}

	// UEFI firmware (arm64 only)
	if (arch === "arm64") {
		const fw = requireFirmware();
		// The per-machine EFI vars pflash is qcow2, NOT raw: QEMU refuses
		// savevm/loadvm while any writable block device is non-qcow2 ("Device
		// 'pflash1' is writable but does not support snapshots"), which made
		// snapshots impossible on arm64 (#31). Legacy raw efi-vars.fd machines
		// are converted in place, preserving their NVRAM state.
		const varsPath = join(machineDir, "efi-vars.qcow2");
		if (!existsSync(varsPath)) {
			await prepareEfiVars(fw.code, fw.vars, varsPath, join(machineDir, "efi-vars.fd"));
		}

		args.push(
			"-drive", `if=pflash,format=raw,readonly=on,unit=0,file=${fw.code}`,
			"-drive", `if=pflash,format=qcow2,unit=1,file=${varsPath}`,
		);
	}

	// Disks. A machine with a PCI layout (#257) has every disk at a fixed slot;
	// one created before it keeps QEMU's own placement (see pci-layout.ts).
	const layout = config.pciLayout;
	if (layout !== undefined) {
		if (layout !== PCI_LAYOUT_VERSION) {
			throw new QuickCHRError("STATE_ERROR", `PCI layout ${layout} is unknown to this quickchr (it knows ${PCI_LAYOUT_VERSION}).`);
		}
		// Callers check the machine record before preparing anything; this is the last line.
		assertFitsPciLayout({ extraDisks: extraDisks?.length ?? 0, nicCount: networks.length });
		args.push(...diskDeviceArgs(bootDisk, 0, PCI_SLOT_BOOT_DISK));
		(extraDisks ?? []).forEach((disk, i) => {
			args.push(...diskDeviceArgs(disk, i + 1, extraDiskSlot(i)));
		});
	} else {
		pushLegacyDiskArgs(args, arch, bootDisk, extraDisks);
	}

	// Networking
	args.push(...nicOptionRomArgs(config.nicOptionRom));
	buildNetworkArgs(args, ports, networks, layout !== undefined ? nicSlot : undefined);

	// Display
	args.push("-display", "none");

	// Serial, monitor, QGA channels
	buildChannelArgs(args, arch, machineDir, background, portBase, layout !== undefined);

	// Frozen boot (#214): hold at reset with a gdbstub. Before the passthrough
	// below, which is always last.
	if (config.frozen) {
		args.push("-S", "-gdb", `unix:${join(machineDir, "gdb.sock")},server=on,wait=off`);
	}

	// Lab escape hatch (#213): verbatim passthrough, always last so it wins conflicts.
	if (config.qemuArgs) args.push(...config.qemuArgs);

	return args;
}

/** Disk argv for a machine created before fixed PCI slots (no `pciLayout`, #257).
 *  Kept as it was: x86 `-drive if=virtio` lands after every `-device`, so NICs move
 *  these disks, but changing the argv would rename the disks of a machine whose guest
 *  config names them, and break VM snapshots taken under the old addresses. */
function pushLegacyDiskArgs(
	args: string[],
	arch: Arch,
	bootDisk: QemuLaunchConfig["bootDisk"],
	extraDisks: QemuLaunchConfig["extraDisks"],
): void {
	// Boot disk drive
	if (arch === "arm64") {
		// ARM64: MUST use explicit virtio-blk-pci (not if=virtio which maps to MMIO)
		args.push(
			"-drive", `file=${bootDisk.path},format=${bootDisk.format},if=none,id=drive0`,
			"-device", "virtio-blk-pci,drive=drive0",
		);
	} else {
		// x86: if=virtio is fine (maps to PCI on q35/pc)
		args.push("-drive", `file=${bootDisk.path},format=${bootDisk.format},if=virtio`);
	}

	// Extra disks
	if (extraDisks && extraDisks.length > 0) {
		for (let i = 0; i < extraDisks.length; i++) {
			const disk = extraDisks[i] as { path: string; format: "qcow2" };
			const driveId = `drive${i + 1}`;
			if (arch === "arm64") {
				args.push(
					"-drive", `file=${disk.path},format=${disk.format},if=none,id=${driveId}`,
					"-device", `virtio-blk-pci,drive=${driveId}`,
				);
			} else {
				args.push("-drive", `file=${disk.path},format=${disk.format},if=virtio`);
			}
		}
	}
}

/** `-drive` + `-device` for one disk at a fixed PCI slot (#257). `virtio-blk-pci`, never
 *  `if=virtio`: on arm64 `virt` that maps to MMIO, and on x86 `pc` QEMU places it after
 *  every explicit `-device`. */
export function diskDeviceArgs(disk: { path: string; format: string }, index: number, slot: number): string[] {
	const id = `drive${index}`;
	return [
		"-drive", `file=${disk.path},format=${disk.format},if=none,id=${id}`,
		"-device", `virtio-blk-pci,drive=${id},addr=${pciAddr(slot)}`,
	];
}

/** Argv that keeps QEMU's iPXE option ROM off every `virtio-net-pci` (#327).
 *
 *  By default each `virtio-net-pci` loads `efi-virtio.rom` from the `ipxe-qemu` package
 *  (QEMU exits with `failed to find romfile "efi-virtio.rom"` without it), and that ROM
 *  is what gives x86 SeaBIOS a network boot entry. CHR boots from disk, so the ROM only
 *  matters when the disk fails, and then it costs time. An empty `romfile` drops the
 *  lookup and the ROM BAR.
 *
 *  A `-global`, not a per-device `romfile=`, for two reasons: it also covers a NIC a
 *  `--qemu-arg` adds as `virtio-net-pci` or `-nic …,model=virtio` (not the
 *  `virtio-net-pci-transitional`/`-non-transitional` variants, which are separate types
 *  and still load `efi-virtio.rom`; QEMU 8.2.2 and 11.1.2), and a later `-global virtio-net-pci.romfile=efi-virtio.rom` in
 *  `--qemu-arg` (always last) wins, so a lab that wants firmware network boot back needs
 *  no flag. On arm64 the ROM is dead weight either way: EDK2 uses its own VirtioNetDxe, and
 *  its network stack does not load at all under TCG's `cortex-a710`, which has no RNG
 *  (#329, `test/lab/pxe-netinstall/REPORT.md`). */
export function nicOptionRomArgs(nicOptionRom: boolean | undefined): string[] {
	return nicOptionRom === false ? ["-global", "virtio-net-pci.romfile="] : [];
}

/** Build networking arguments from a `NetworkConfig` array.
 *
 *  Exported because it is one of the two places a NIC reaches QEMU (the other is
 *  `resolveAllNetworks()` in `network.ts`, whose output the `net.resolved` branch
 *  below passes straight through). Testing it through {@link buildQemuArgs} would
 *  require a QEMU binary on the host, which the unit tier does not have — and a
 *  test that skips itself when QEMU is missing would assert nothing on CI, which
 *  is how a MAC-less NIC got shipped in the first place (#154). */
export function buildNetworkArgs(
	args: string[],
	ports: Record<string, PortMapping>,
	networks: NetworkConfig[],
	slotOf?: (index: number) => number,
): void {
	// With no network option at all, QEMU adds its own default NIC on a user-mode
	// backend (e1000e on q35, virtio-net-pci on virt), so "no NICs" has to say so
	// (#287).
	if (networks.length === 0) {
		args.push("-nic", "none");
		return;
	}
	networks.forEach((net, index) => {
		const nic: string[] = [];
		pushNicArgs(nic, ports, net);
		if (slotOf) pinNicSlot(nic, net.id, slotOf(index));
		args.push(...nic);
		// The NIC's capture filter (#338), when this launch reserved a file for it.
		args.push(...captureArgs(net));
	});
}

/** Give a NIC's one `virtio-net-pci` device a fixed PCI address (#257). The address is
 *  added here, not in `deviceArgs()`, because the resolved netdev args are computed per
 *  NIC without knowing its position; `deviceArgs()` stays the only emitter. */
function pinNicSlot(nicArgs: string[], id: string, slot: number): void {
	const devices = nicArgs.flatMap((a, i) => (a.startsWith("virtio-net-pci,") && nicArgs[i - 1] === "-device" ? [i] : []));
	if (devices.length !== 1) {
		throw new QuickCHRError("STATE_ERROR", `NIC ${id} resolved to ${devices.length} virtio-net-pci devices; expected exactly one.`);
	}
	const at = devices[0] as number;
	if (/(^|,)addr=/.test(nicArgs[at] as string)) {
		throw new QuickCHRError("STATE_ERROR", `NIC ${id} already carries a PCI address; under a PCI layout quickchr assigns it.`);
	}
	nicArgs[at] = `${nicArgs[at]},addr=${pciAddr(slot)}`;
}

function pushNicArgs(args: string[], ports: Record<string, PortMapping>, net: NetworkConfig): void {
	// If resolution produced QEMU args, use those directly
	if (net.resolved?.qemuNetdevArgs) {
		args.push(...net.resolved.qemuNetdevArgs);
		return;
	}

	// Fallback: build args from specifier (legacy path and simple cases)
	const spec = net.specifier;
	const id = net.id;

	if (spec === "vmnet-shared") {
		args.push(
			"-netdev", `vmnet-shared,id=${id}`,
			...deviceArgs(net),
		);
	} else if (typeof spec === "object" && spec.type === "vmnet-bridged") {
		args.push(
			"-netdev", `vmnet-bridged,id=${id},ifname=${spec.iface}`,
			...deviceArgs(net),
		);
	} else if (typeof spec === "object" && spec.type === "socket-listen") {
		args.push(
			"-netdev", `socket,id=${id},listen=127.0.0.1:${spec.port}`,
			...deviceArgs(net),
		);
	} else if (typeof spec === "object" && spec.type === "socket-connect") {
		args.push(
			"-netdev", `socket,id=${id},connect=127.0.0.1:${spec.port}`,
			...deviceArgs(net),
		);
	} else if (typeof spec === "object" && spec.type === "socket-mcast") {
		// Normal starts resolve first and refuse there; this path must not slip past it.
		refuseMcastOnWindows(
			mcastHostPlatform(),
			`socket:mcast:${spec.group}:${spec.port} is UDP multicast`,
			"For two machines use a listen-connect named socket. An N-way segment needs a Linux host.",
		);
		args.push(
			"-netdev", mcastNetdev(id, `${spec.group}:${spec.port}`),
			...deviceArgs(net),
		);
	} else if (typeof spec === "object" && spec.type === "tap") {
		args.push(
			"-netdev", `tap,id=${id},ifname=${spec.ifname},script=no,downscript=no`,
			...deviceArgs(net),
		);
	} else {
		// Default: user-mode networking with port forwarding (only on the first user NIC)
		const hostfwd = buildHostfwdString(ports);
		args.push(
			"-netdev", `user,id=${id}${hostfwd ? "," + hostfwd : ""}`,
			...deviceArgs(net),
		);
	}
}

/** Build serial/monitor/QGA channel arguments. */
function buildChannelArgs(
	args: string[],
	arch: Arch,
	machineDir: string,
	background: boolean,
	portBase: number,
	fixedSlots: boolean,
): void {
	const isWin = process.platform === "win32";

	let monitorSock: string;
	let serialSock: string;
	let qgaSock: string;

	if (isWin) {
		// QEMU on Windows: chardev socket bind() cannot handle \\.\pipe\ paths
		// on all builds. Use TCP localhost instead; the port block reserves +6/+7/+8
		// for monitor/serial/qga IPC.
		monitorSock = `host=127.0.0.1,port=${portBase + IPC_BLOCK_OFFSETS.monitor}`;
		serialSock = `host=127.0.0.1,port=${portBase + IPC_BLOCK_OFFSETS.serial}`;
		qgaSock = `host=127.0.0.1,port=${portBase + IPC_BLOCK_OFFSETS.qga}`;
	} else {
		monitorSock = `path=${join(machineDir, "monitor.sock")}`;
		serialSock = `path=${join(machineDir, "serial.sock")}`;
		qgaSock = `path=${join(machineDir, "qga.sock")}`;
	}

	// QUICKCHR_SERIAL_LOG=1 tees the serial console to <machineDir>/serial.log via
	// the QEMU chardev `logfile=` option. Opt-in, never default: serial-console
	// provisioning types the generated user password in cleartext (provision.ts
	// provisionViaConsole), so this log is secret-bearing. It is the only record of
	// what RouterOS printed when a boot never reaches REST — the socket chardev
	// keeps no history, so connecting after the failure shows nothing (#79).
	const serialLog = serialLogEnabled() ? `,logfile=${join(machineDir, "serial.log")},logappend=on` : "";

	if (background) {
		// Background: all channels on sockets/pipes
		args.push(
			"-chardev", `socket,id=monitor0,${monitorSock},server=on,wait=off`,
			"-mon", "chardev=monitor0,mode=readline",
			"-chardev", `socket,id=serial0,${serialSock},server=on,wait=off${serialLog}`,
			"-serial", "chardev:serial0",
		);
	} else {
		// Foreground: serial on stdio with mux (Ctrl-A C for monitor).
		// Also bind a socket monitor so monitorCommand() works while in fg mode.
		args.push(
			"-chardev", "stdio,id=serial0,mux=on,signal=off",
			"-mon", "chardev=serial0,mode=readline",
			"-serial", "chardev:serial0",
			"-chardev", `socket,id=monitor0,${monitorSock},server=on,wait=off`,
			"-mon", "chardev=monitor0,mode=readline",
		);
	}

	// QGA channel — x86 only. RouterOS QGA requires KVM; arm64 CHR does not implement QGA.
	if (arch === "x86") {
		args.push(
			"-device", `virtio-serial-pci,id=virtio-serial-qga${fixedSlots ? `,addr=${pciAddr(PCI_SLOT_QGA)}` : ""}`,
			"-chardev", `socket,id=qga0,${qgaSock},server=on,wait=off`,
			"-device", "virtserialport,chardev=qga0,name=org.qemu.guest_agent.0,id=qga-port0",
		);
	}
}

/** Build the per-machine qcow2 EFI vars pflash: start from the legacy raw
 *  vars file if the machine has one (preserves NVRAM state), else from the
 *  firmware template; size-match to the code ROM; convert raw → qcow2 so
 *  savevm/loadvm work (see the pflash comment at the call site / #31). */
async function prepareEfiVars(codePath: string, varsTemplatePath: string, destPath: string, legacyRawPath: string): Promise<void> {
	ensureDir(join(destPath, ".."));

	// Stage the raw image (legacy per-machine file wins over the template).
	const rawStage = `${destPath}.raw-stage`;
	copyFileSync(existsSync(legacyRawPath) ? legacyRawPath : varsTemplatePath, rawStage);

	// pflash units must be identical size — pad/truncate vars to match code.
	// truncateSync extends with zero bytes when target is larger.
	const codeSize = statSync(codePath).size;
	try {
		if (statSync(rawStage).size !== codeSize) truncateSync(rawStage, codeSize);
	} catch (e) {
		try { unlinkSync(rawStage); } catch { /* best effort */ }
		throw new QuickCHRError(
			"PROCESS_FAILED",
			`Failed to size-match EFI vars: ${e instanceof Error ? e.message : String(e)}`,
		);
	}

	const qemuImg = requireQemuImg();
	const conversion = Bun.spawn([qemuImg, "convert", "-f", "raw", "-O", "qcow2", rawStage, destPath], {
		stdout: "pipe",
		stderr: "pipe",
	});
	const exitCode = await conversion.exited;
	const [stderr, stdout] = await Promise.all([
		new Response(conversion.stderr).text(),
		new Response(conversion.stdout).text(),
	]);
	try { unlinkSync(rawStage); } catch { /* best effort */ }
	if (exitCode !== 0) {
		// A failed convert can leave a partial destPath behind — remove it so the
		// next launch regenerates instead of booting (and re-failing on) the stub.
		try { unlinkSync(destPath); } catch { /* best effort */ }
		throw new QuickCHRError(
			"PROCESS_FAILED",
			`qemu-img convert of EFI vars failed: ${stderr.trim() || stdout.trim() || `exit ${exitCode}`}`,
		);
	}
	// Legacy raw file is superseded — remove so nothing boots the stale copy.
	if (existsSync(legacyRawPath)) {
		try { unlinkSync(legacyRawPath); } catch { /* best effort */ }
	}
}

/** Parse QEMU log output and produce a human-friendly error message. */
export function buildQemuErrorMessage(log: string): string {
	if (log.includes("Permission denied")) {
		return `QEMU exited immediately (permission denied — check image file permissions):\n${log}`;
	}
	if (log.includes("pflash") || (log.includes("EFI") && log.includes("size"))) {
		return `QEMU exited immediately (EFI firmware size mismatch — try 'quickchr clean <name>' to reset):\n${log}`;
	}
	if (log.includes("Address already in use")) {
		return `QEMU exited immediately (port already in use — another process may be using the same ports):\n${log}`;
	}
	return `QEMU exited immediately:\n${log}`;
}

/** QEMU's environment: the caller's, with `TZ=UTC` (#338). A `filter-dump` capture's
 *  whole-second base is `mktime()` of the guest RTC's UTC date, which reads it as local
 *  time, so without this a capture is ahead of host time by the host's standard-time
 *  offset. Grounded on Linux, macOS and Windows (`test/lab/filter-dump/REPORT.md`, R1).
 *  Nothing else quickchr gives QEMU depends on the host zone: the guest RTC is UTC. */
export function qemuEnv(base: NodeJS.ProcessEnv = process.env): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [k, v] of Object.entries(base)) if (v !== undefined) env[k] = v;
	env.TZ = "UTC";
	return env;
}

export interface QemuSpawn {
	pid: number;
	process?: ReturnType<typeof Bun.spawn> | undefined;
}

/** A child that exited during the initial wait. Keep its context so a caller can
 *  diagnose a failed asynchronous stream bind without catching unrelated spawn errors. */
export class QemuEarlyExitError extends QuickCHRError {
	readonly spawned: QemuSpawn;
	constructor(spawned: QemuSpawn, message: string) {
		super("SPAWN_FAILED", message);
		this.spawned = spawned;
	}
}

/** Spawn QEMU process. Returns the process or PID. `onSpawn` runs for a background QEMU
 *  as soon as it exists, before the startup check: a caller killed during that check has
 *  then already recorded it (#480). */
export async function spawnQemu(
	qemuArgs: string[],
	machineDir: string,
	background: boolean,
	onSpawn?: (pid: number) => void,
): Promise<QemuSpawn> {
	ensureDir(machineDir);

	const logPath = join(machineDir, "qemu.log");
	const pidPath = join(machineDir, "qemu.pid");

	if (!qemuArgs[0]) throw new QuickCHRError("SPAWN_FAILED", "Empty QEMU args");
	const spawnCmd = qemuArgs;

	if (background) {
		// Open log file as an fd — more reliable than BunFile for subprocess stdio.
		// After spawn, close parent's copy; child process inherits its own copy.
		const logFd = openSync(logPath, "a");

		// A backgrounded QEMU outlives the CLI invocation that started it, so it must
		// leave the caller's process group. `detached: true` is `setsid()` on POSIX;
		// `unref()` alone is not enough, because it only covers a *voluntary* parent
		// exit. It leaves QEMU in the caller's process group, where a group signal
		// reaches it: Ctrl-C in the terminal, a shell `timeout`, a CI step teardown,
		// an agent harness killing a stuck command (#159).
		//
		// Killing a run's VMs deliberately is by QEMU process name, not by group
		// (`scripts/ci-file-watchdog.ts`, and the integration workflow's cleanup
		// steps), so detaching costs no cleanup reach.
		//
		// Windows keeps its own spawn below for a different failure — a Job Object
		// takes everything in it when the parent goes — and the two are not merged
		// because only this one can be verified here.
		let spawnedPid: number;
		// POSIX only: the handle tells a caller how a QEMU that exited ended (a signal).
		let spawnedProcess: ReturnType<typeof Bun.spawn> | undefined;

		if (process.platform === "win32") {
			// On Windows, Bun.spawn().unref() does NOT escape the Windows Job Object.
			// When the parent CLI process exits, Windows terminates all processes in
			// the same job, killing QEMU. Use node:child_process with detached: true
			// to create QEMU in a new process group outside the parent job object.
			const { spawn: cpSpawn } = await import("node:child_process");
			const [spawnBin, ...spawnArgs] = spawnCmd;
			if (!spawnBin) throw new QuickCHRError("SPAWN_FAILED", "Empty QEMU args");
			const child = cpSpawn(spawnBin, spawnArgs, {
				detached: true,
				env: qemuEnv(),
				stdio: ["ignore", logFd, logFd],
				windowsHide: true,
			});
			// A failed exec surfaces asynchronously here, as an `error` event with no
			// pid — and an unhandled `error` event is a crash, not a thrown
			// QuickCHRError. Nothing awaits the child, so this listener is what keeps
			// a qemu binary that is missing, or cannot be executed, reportable.
			child.on("error", () => { /* surfaced by the liveness check below */ });
			closeSync(logFd);
			if (child.pid === undefined) {
				throw new QuickCHRError("SPAWN_FAILED", "Failed to spawn QEMU process on Windows");
			}
			child.unref();
			spawnedPid = child.pid;
		} else {
			const proc = Bun.spawn(spawnCmd, {
				detached: true,
				env: qemuEnv(),
				stdout: logFd,
				stderr: logFd,
				stdin: "ignore",
			});
			closeSync(logFd);
			// unref() lets the parent exit without waiting for QEMU; detached keeps
			// QEMU alive when the parent is signalled rather than exiting.
			proc.unref();
			spawnedPid = proc.pid;
			spawnedProcess = proc;
		}

		// Record the pid before the first await. The child is already detached, so a
		// launcher killed during the check below would otherwise leave a running VM
		// with no record at all, and `remove` would delete its directory (#294).
		writeFileSync(pidPath, String(spawnedPid));
		onSpawn?.(spawnedPid);

		// Give QEMU 1.5 s to fully initialise — if it exits immediately the
		// arguments were bad (e.g. port already in use). Detect this early so
		// the caller gets a clear error instead of a 120-second waitForBoot.
		await Bun.sleep(1500);
		if (pidLiveness(spawnedPid) === "dead") {
			try { unlinkSync(pidPath); } catch { /* ignore */ }
			let logTail = "(no log)";
			try {
				if (existsSync(logPath)) {
					logTail = readFileSync(logPath, "utf-8").slice(-800);
				}
			} catch { /* ignore */ }
			throw new QemuEarlyExitError(
				{ pid: spawnedPid, process: spawnedProcess },
				buildQemuErrorMessage(logTail),
			);
		}

		return spawnedProcess ? { pid: spawnedPid, process: spawnedProcess } : { pid: spawnedPid };
	}

	// Foreground — stdin/stdout connected to terminal. Blocks until QEMU exits.
	const proc = Bun.spawn(spawnCmd, {
		env: qemuEnv(),
		stdout: "inherit",
		stderr: "inherit",
		stdin: "inherit",
	});

	const pid = proc.pid;
	writeFileSync(pidPath, String(pid));
	const exitCode = await proc.exited;
	try { unlinkSync(pidPath); } catch { /* ignore */ }
	// A bad argv element (e.g. --qemu-arg) fails fast here with a QEMU error on
	// the terminal — but without this check the caller reports a clean stop.
	// Only a numeric non-zero code throws: a signal kill (null) is a user quit.
	if (typeof exitCode === "number" && exitCode !== 0) {
		throw new QuickCHRError(
			"SPAWN_FAILED",
			`QEMU exited with status ${exitCode} — see the QEMU error output above (often a bad --qemu-arg value).`,
		);
	}
	return { pid };
}

/** Stop a QEMU process by PID. Tries SIGTERM first, then SIGKILL. */
export interface StopQemuOptions {
	/** How long QEMU gets to exit after SIGTERM before SIGKILL. */
	termWaitMs?: number;
	/** How long the SIGKILL gets to take effect before the stop is reported as failed. */
	killWaitMs?: number;
	/** Test seams. */
	io?: { kill?: (pid: number, signal: NodeJS.Signals) => void; liveness?: (pid: number) => ReturnType<typeof pidLiveness> };
}

/** Wait until `pid` has exited, polling every 100 ms. True once it is gone. */
async function pidExitedWithin(pid: number, ms: number, liveness: (pid: number) => ReturnType<typeof pidLiveness>): Promise<boolean> {
	const deadline = Date.now() + ms;
	for (;;) {
		if (liveness(pid) === "dead") return true;
		if (Date.now() >= deadline) return false;
		await Bun.sleep(100);
	}
}

/**
 * Power off a QEMU process: SIGTERM, then SIGKILL. Resolves `true` only once the process
 * is gone, so a caller can delete its disk, reuse its ports or relaunch it. A SIGKILL is
 * delivered asynchronously (on Windows, TerminateProcess returns before the process has
 * released its file handles), so returning straight after it let `remove()`, `clean()`
 * and the device-mode power-cycle act on a QEMU that still held its disk (#145). A
 * process still alive after the kill wait is a `PROCESS_FAILED` error, not a stop.
 */
export async function stopQemu(pid: number, opts: StopQemuOptions = {}): Promise<boolean> {
	const kill = opts.io?.kill ?? ((p: number, s: NodeJS.Signals) => { process.kill(p, s); });
	const liveness = opts.io?.liveness ?? pidLiveness;
	const state = liveness(pid);
	if (state === "dead") return false;
	if (state === "foreign") throw foreignQemuError(pid);

	// Only "already gone" is ignored. A refused signal is a typed error, so a caller
	// such as `stop --all` can report it and go on (#425 review).
	const signal = (sig: NodeJS.Signals) => {
		try {
			kill(pid, sig);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ESRCH") return;
			if (code === "EPERM") throw foreignQemuError(pid);
			throw new QuickCHRError("PROCESS_FAILED", `Could not send ${sig} to QEMU (PID ${pid}): ${error instanceof Error ? error.message : String(error)}`);
		}
	};

	// Terminate the host process (a guest power cut, not /system/shutdown)
	signal("SIGTERM");
	if (await pidExitedWithin(pid, opts.termWaitMs ?? 5000, liveness)) return true;

	signal("SIGKILL");
	const killWaitMs = opts.killWaitMs ?? 5000;
	if (await pidExitedWithin(pid, killWaitMs, liveness)) return true;

	throw new QuickCHRError(
		"PROCESS_FAILED",
		`QEMU (PID ${pid}) was still running ${killWaitMs} ms after SIGKILL; it was not stopped.`,
		"Check the process with your OS tools, then retry.",
	);
}

/** The command that runs `action` on `name` as the user owning its QEMU (#259). It pins
 *  `QUICKCHR_DATA_DIR`: `sudo` may reset `HOME`, and the same name under root's data
 *  dir is a different machine, or none. */
export function ownerCommand(action: string, name: string, actionArgs?: string): string {
	const command = `quickchr ${action} ${shellQuote(name)}${actionArgs ? ` ${actionArgs}` : ""}`;
	if (process.platform === "win32") return command;
	return `sudo env QUICKCHR_DATA_DIR=${shellQuote(getDataDir())} ${command}`;
}

/** The refusal for a QEMU this user cannot signal (#259). `name`/`action` make the hint
 *  a runnable command when the caller knows them; `actionArgs` (already shell-quoted)
 *  carries the rest of a request that needs more than a name, like `set --device-mode`. */
export function foreignQemuError(pid: number, name?: string, action = "stop", actionArgs?: string): QuickCHRError {
	const who = name ? `Machine "${name}" is running` : "QEMU is running";
	return new QuickCHRError(
		"PERMISSION_DENIED",
		`${who} as another user (PID ${pid}, likely started with sudo); this user cannot signal it, so nothing was changed.`,
		name ? `Run it as the user that owns that QEMU: ${ownerCommand(action, name, actionArgs)}` : undefined,
	);
}

/** A QEMU that may still be running for a machine directory (#294). `verified` is
 *  true when its command line names a file in that directory, compared by canonical
 *  path; false when the pid is live but its identity could not be checked. */
export interface LiveQemu {
	pid: number;
	verified: boolean;
}

/** Read `machineDir/qemu.pid` strictly: digits only, or nothing. */
function readPidfile(machineDir: string): number | undefined {
	let text: string;
	try {
		text = readFileSync(join(machineDir, "qemu.pid"), "utf8").trim();
	} catch {
		return undefined;
	}
	if (!/^\d+$/.test(text)) return undefined;
	const pid = Number(text);
	return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

/** The QEMU still running for `machineDir`, from the `qemu.pid` that
 *  {@link spawnQemu} writes right after spawning, or `undefined` when there is none.
 *
 *  For a directory whose `machine.json` is missing or unreadable, this is the only
 *  record of the VM: a run killed between the spawn and the first save, or whose save
 *  failed, leaves a live QEMU behind an orphan directory (#294). That gap is a few
 *  milliseconds since #480; it was the whole startup check before.
 *
 *  A live pid alone is not proof: a pidfile left by a crash can name a reused pid.
 *  Where the command line can be read (Linux `/proc`, macOS `ps`), it is verified when it
 *  is a `qemu-system-*` whose monitor socket is this directory's, compared by canonical
 *  path so a symlinked data dir on either side still matches. `stop` and `remove` signal
 *  a verified process (#480), so nothing less counts: a `tail` of `qemu.log` names a file
 *  here too. It is returned unverified when it only names a file here or a
 *  `machines/<name>/` path that does not resolve here, or when the command line cannot be
 *  read (Windows, another user's process on macOS): refusing a removal is recoverable,
 *  deleting under a running VM is not. A command line that clearly belongs to something
 *  else is not this QEMU.
 *
 *  With no usable `qemu.pid`, see {@link scanForQemu}. */
export function liveQemuFor(machineDir: string): LiveQemu | undefined {
	const pid = readPidfile(machineDir);
	if (pid !== undefined && pidLiveness(pid) !== "dead") {
		const argv = processArgv(pid);
		if (argv === undefined) {
			// ps also fails for a process that exited between the checks.
			if (pidLiveness(pid) !== "dead") return { pid, verified: false };
		} else {
			const match = matchArgv(argv, canonicalPath(machineDir));
			if (match) return { pid, verified: match === "own" };
			const segment = `${sep}machines${sep}${basename(machineDir)}${sep}`;
			if (argv.some((arg) => arg.includes(segment))) return { pid, verified: false };
		}
	}
	// No pidfile, a dead pid, or a pid that is not this QEMU: another QEMU may still
	// hold the directory (a later start whose pidfile write was lost).
	return scanForQemu(machineDir);
}

/** With no usable `qemu.pid`, find the QEMU by its command line: a `qemu-system-*`
 *  process with a file argument in `machineDir`. Releases before #294 wrote the pidfile
 *  only after the 1.5 s startup check, and a kill or failed write can still lose it.
 *  Also used when the pidfile's pid is dead or is not this directory's QEMU.
 *  Only this directory's own path counts here: with no pidfile tying a pid to it,
 *  a same-named machine under another data dir is not this one. Linux reads
 *  `/proc`; macOS runs one `ps` and also matches the directory in the joined
 *  command line, since a path with a space cannot be split back out. Windows has
 *  no cheap equivalent, so nothing is found there. */
function scanForQemu(machineDir: string): LiveQemu | undefined {
	const target = canonicalPath(machineDir);
	// macOS `ps` joins argv with spaces, so a path containing a space never parses
	// back out; the joined text still contains the directory itself.
	const prefixes = [...new Set([target, resolve(machineDir)])].map((dir) => `${dir}${sep}`);
	for (const [pid, argv] of qemuProcesses()) {
		const match = matchArgv(argv, target);
		if (match) return { pid, verified: match === "own" };
		if (argv.some((arg) => prefixes.some((prefix) => arg.includes(prefix)))) return { pid, verified: false };
	}
	return undefined;
}

/** How a command line relates to the machine directory `target` (canonical): `own` for a
 *  QEMU bound to its `monitor.sock`, which every quickchr QEMU here has; `file` for any
 *  process with a file argument in it. */
function matchArgv(argv: string[], target: string): "own" | "file" | undefined {
	const here = argvPaths(argv).filter((path) => canonicalPath(dirname(path)) === target);
	if (here.length === 0) return undefined;
	return isQemuArgv(argv) && here.some((path) => basename(path) === "monitor.sock") ? "own" : "file";
}

/** Whether a {@link processArgv} runs `qemu-system-*`. On macOS its first element is the
 *  whole command line. */
function isQemuArgv(argv: string[]): boolean {
	const program = process.platform === "darwin" ? argv[1] : argv[0];
	return program !== undefined && basename(program).startsWith("qemu-system");
}

/** Every readable `qemu-system-*` process with its argv, on Linux and macOS. */
function qemuProcesses(): Array<[number, string[]]> {
	const found: Array<[number, string[]]> = [];
	if (process.platform === "linux") {
		let entries: string[];
		try {
			entries = readdirSync("/proc");
		} catch {
			return found;
		}
		for (const entry of entries) {
			if (!/^\d+$/.test(entry)) continue;
			const argv = processArgv(Number(entry));
			if (argv && isQemuArgv(argv)) found.push([Number(entry), argv]);
		}
	} else if (process.platform === "darwin") {
		try {
			const r = Bun.spawnSync(["/bin/ps", "-A", "-ww", "-o", "pid=,command="], { stdout: "pipe", stderr: "ignore", timeout: 5000 });
			if (r.exitCode !== 0) return found;
			for (const line of r.stdout.toString().split("\n")) {
				const m = /^\s*(\d+)\s+(.+)$/.exec(line);
				if (!m) continue;
				const argv = [m[2] as string, ...(m[2] as string).split(/\s+/)];
				if (isQemuArgv(argv)) found.push([Number(m[1]), argv]);
			}
		} catch { /* no ps: nothing found */ }
	}
	return found;
}

/** Delete `machineDir/qemu.pid` when the process it names has exited. Background
 *  QEMU leaves it behind on stop, and a stale one is what a reused pid hides behind. */
export function clearStalePidfile(machineDir: string): void {
	const pid = readPidfile(machineDir);
	if (pid !== undefined && pidLiveness(pid) !== "dead") return;
	try { unlinkSync(join(machineDir, "qemu.pid")); } catch { /* absent */ }
}

function canonicalPath(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
}

/** Absolute paths inside QEMU option values: `file=/d/boot.qcow2,format=…`,
 *  `socket,id=m,path=/d/monitor.sock,…`, `unix:/d/gdb.sock,…`, or a bare path. */
function argvPaths(argv: string[]): string[] {
	const paths: string[] = [];
	for (const arg of argv) {
		for (const piece of arg.split(",")) {
			const value = piece.replace(/^[A-Za-z_-]+=/, "").replace(/^unix:/, "");
			if (isAbsolute(value)) paths.push(value);
		}
	}
	return paths;
}

/** A process's argv, or `undefined` when this platform or the OS does not let us
 *  read it. macOS `ps` prints `(name)` when it cannot read another user's argv
 * (the kernel restricts that query), and that is not an argv. */
function processArgv(pid: number): string[] | undefined {
	if (process.platform === "linux") {
		try {
			const raw = readFileSync(`/proc/${pid}/cmdline`, "utf8");
			const argv = raw.split("\0").filter((a) => a.length > 0);
			return argv.length > 0 ? argv : undefined;
		} catch {
			return undefined;
		}
	}
	if (process.platform === "darwin") {
		try {
			const r = Bun.spawnSync(["/bin/ps", "-ww", "-o", "command=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore", timeout: 2000 });
			const out = r.exitCode === 0 ? r.stdout.toString().trim() : "";
			if (!out || (out.startsWith("(") && out.endsWith(")"))) return undefined;
			// ps joins argv with spaces, so a path with a space splits here. That only
			// costs verification: the `machines/<name>/` check still sees the joined text.
			return [out, ...out.split(/\s+/)];
		} catch {
			return undefined;
		}
	}
	return undefined;
}

/** Remove the listening unix-socket files QEMU binds (monitor/serial/qga/gdb).
 *  A SIGKILLed QEMU leaves these behind; a respawn with `server=on` then fails
 *  to bind ("Address already in use"). Call before re-spawning into the same dir.
 *  `gdb.sock` is included: a stale one from a frozen boot would otherwise linger
 *  after stop and refuse a harness attach on a later non-frozen boot. */
export function cleanupQemuSockets(machineDir: string): void {
	for (const sock of ["monitor.sock", "serial.sock", "qga.sock", "gdb.sock"]) {
		const path = join(machineDir, sock);
		try {
			if (existsSync(path)) unlinkSync(path);
		} catch { /* ignore */ }
	}
}

/** Stop a machine by name. */
export async function stopMachineByName(_name: string, state: MachineState): Promise<boolean> {
	if (!state.pid) return false;
	const stopped = await stopQemu(state.pid);
	cleanupQemuSockets(state.machineDir);
	return stopped;
}

/**
 * Wait for the RouterOS REST layer to be fully stable.
 *
 * RouterOS startup is staged from our perspective:
 *   1. Connection refused — QEMU still booting
 *   2. ECONNRESET — HTTP server started but REST subsystem not yet accepting
 *   3. 401 from /rest — auth middleware is up; REST handler may still be initializing
 *   4. 200 but wrong body — startup race: REST initializes before routing tables settle; /system/resource may return an array (e.g. /user list) for a brief window
 *   5. 200 with correct body — REST is fully operational
 *
 * With proper credentials this function reaches stage 5 before returning. With
 * unauthenticated or admin-disabled instances (where we get 401) it accepts
 * stage 3 — auth rejection proves the REST layer responded, which is sufficient
 * for callers that do not need body validation.
 *
 * Requires 2 consecutive successful probes to prevent false-positives during
 * the brief window where RouterOS intermittently resets new connections
 * immediately after coming up.
 *
 * @param httpPort  HTTP port of the CHR instance.
 * @param timeoutMs Overall deadline (default 120 s).
 * @param auth      HTTP Basic Authorization header to use for probes.
 *                  Defaults to `admin:` (empty password) which works on fresh
 *                  CHR images; pass instance credentials for post-reboot probes
 *                  on provisioned machines so body validation can be performed.
 */
export async function waitForBoot(
	httpPort: number,
	timeoutMs: number = 120_000,
	auth: string = `Basic ${btoa("admin:")}`,
	stats?: BootProbeStats,
): Promise<boolean> {
	const url = `http://127.0.0.1:${httpPort}/rest/system/resource`;
	const start = Date.now();
	const deadline = start + timeoutMs;
	let consecutiveReady = 0;

	while (Date.now() < deadline) {
		try {
			const { status, body } = await restGet(url, auth, 3000);

			if (status === 401 || status === 403) {
				// Auth rejected — the REST layer is up and responded, even though
				// we cannot validate the body. Count as ready.
				consecutiveReady++;
				recordBootProbe(stats, Date.now() - start, "unauthorized", String(status));
			} else if (status >= 200 && status < 300) {
				// RouterOS REST may return wrong data (array body) briefly after boot —
				// a startup race. Only accept once the body is the expected singleton object.
				let parsed: unknown = null;
				try { parsed = JSON.parse(body); } catch { /* ignore */ }
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && "board-name" in (parsed as object)) {
					consecutiveReady++;
					recordBootProbe(stats, Date.now() - start, "ready");
				} else {
					consecutiveReady = 0; // wrong body — REST not fully initialized yet
					recordBootProbe(stats, Date.now() - start, "wrong-body", body.slice(0, 80));
				}
			} else {
				consecutiveReady = 0;
				recordBootProbe(stats, Date.now() - start, "http-error", String(status));
			}

			if (consecutiveReady >= 2) return true;
		} catch (e) {
			// ECONNRESET, connection refused, timeout — not ready yet. Which one it
			// was is the whole diagnosis when a boot never completes (#79), so it is
			// classified rather than swallowed.
			consecutiveReady = 0;
			const { outcome, detail } = classifyProbeError(e);
			recordBootProbe(stats, Date.now() - start, outcome, detail);
		}
		await Bun.sleep(2000);
	}

	return false;
}

/** Which readiness signal a guest can give. REST everywhere it exists; the native-API
 *  login on RouterOS 6, which has no REST and would otherwise run the REST probe to its
 *  timeout against a guest that booted in seconds (#182). The one place the choice is
 *  made — `waitForApiReady()` itself is not version-specific. */
export function readinessProbeFor(version: string): "rest" | "api" {
	return isRouterOs6(version) ? "api" : "rest";
}

/**
 * Wait for the native API (guest 8728) to answer a `/login` — the readiness probe for a
 * guest without REST. Same contract as {@link waitForBoot}: two consecutive answers,
 * a credential refusal (`!trap`) counts as an answer, and every probe is classified into
 * `stats` so a timeout explains itself.
 */
export async function waitForApiReady(
	apiPort: number,
	timeoutMs: number,
	creds: { user: string; password: string },
	stats?: BootProbeStats,
): Promise<boolean> {
	if (stats) stats.kind = "api";
	const start = Date.now();
	const deadline = start + timeoutMs;
	let consecutiveReady = 0;

	while (Date.now() < deadline) {
		try {
			const result = await apiLogin(apiPort, creds.user, creds.password, 3000);
			if (result.outcome === "done") {
				consecutiveReady++;
				recordBootProbe(stats, Date.now() - start, "ready");
			} else if (result.outcome === "trap") {
				consecutiveReady++;
				recordBootProbe(stats, Date.now() - start, "unauthorized", result.message);
			} else {
				consecutiveReady = 0;
				recordBootProbe(stats, Date.now() - start, "other", `!fatal ${result.message}`);
			}
			if (consecutiveReady >= 2) return true;
		} catch (e) {
			consecutiveReady = 0;
			const { outcome, detail } = classifyProbeError(e);
			recordBootProbe(stats, Date.now() - start, outcome, detail);
		}
		await Bun.sleep(2000);
	}

	return false;
}
