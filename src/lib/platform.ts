/**
 * Platform detection — OS, arch, package manager, QEMU paths, firmware, acceleration.
 */

import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, win32 } from "node:path";
import type { AccelMode, EfiFirmwarePaths, HostInterface, PackageManager, PlatformInfo, SocketVmnetInfo, DoctorCheck } from "./types.ts";
import { QuickCHRError as QError, parseAccelMode } from "./types.ts";
// settings-file.ts, not settings.ts: the latter's graph (cache → state → network
// → platform) is a cycle that would load eagerly on every CLI start.
import { loadSettingsFileDefaults } from "./settings-file.ts";
// net.ts imports only node:dns, so this cannot cycle.
import { httpsProxyEnvValue, isUsableProxyValue } from "./net.ts";

/** UEFI firmware search paths by platform. */
const EFI_CODE_PATHS = [
	// macOS Homebrew (Apple Silicon)
	"/opt/homebrew/share/qemu/edk2-aarch64-code.fd",
	// macOS Homebrew (Intel)
	"/usr/local/share/qemu/edk2-aarch64-code.fd",
	// Ubuntu/Debian
	"/usr/share/AAVMF/AAVMF_CODE.fd",
	// RHEL/Fedora
	"/usr/share/edk2/aarch64/QEMU_EFI.fd",
	// Arch
	"/usr/share/edk2-armvirt/aarch64/QEMU_EFI.fd",
	// Generic
	"/usr/share/qemu-efi-aarch64/QEMU_EFI.fd",
	// Windows (winget QEMU)
	`${process.env.PROGRAMFILES || "C:\\Program Files"}\\qemu\\share\\edk2-aarch64-code.fd`,
];

const EFI_VARS_PATHS = [
	"/opt/homebrew/share/qemu/edk2-arm-vars.fd",
	"/usr/local/share/qemu/edk2-arm-vars.fd",
	"/usr/share/AAVMF/AAVMF_VARS.fd",
	"/usr/share/edk2/aarch64/QEMU_VARS.fd",
	"/usr/share/edk2-armvirt/aarch64/vars-template-pflash.raw",
	"/usr/share/qemu-efi-aarch64/QEMU_VARS.fd",
	// Windows (winget QEMU)
	`${process.env.PROGRAMFILES || "C:\\Program Files"}\\qemu\\share\\edk2-arm-vars.fd`,
];

/**
 * The same firmware layouts relative to one QEMU data dir (a line of
 * `qemu-system-aarch64 -L help`), for a QEMU outside the prefixes above, as
 * code/vars pairs so a match never mixes layouts. `.` is the data dir itself,
 * where upstream's edk2 images live (`make install`, Homebrew, Windows); `..`
 * is its parent `share/`, which holds the distro packages' directories.
 */
const EFI_LAYOUTS_BY_DATA_DIR: readonly { base: "." | ".."; code: string; vars: string }[] = [
	{ base: ".", code: "edk2-aarch64-code.fd", vars: "edk2-arm-vars.fd" },
	{ base: "..", code: "AAVMF/AAVMF_CODE.fd", vars: "AAVMF/AAVMF_VARS.fd" },
	{ base: "..", code: "edk2/aarch64/QEMU_EFI.fd", vars: "edk2/aarch64/QEMU_VARS.fd" },
	{ base: "..", code: "edk2-armvirt/aarch64/QEMU_EFI.fd", vars: "edk2-armvirt/aarch64/vars-template-pflash.raw" },
	{ base: "..", code: "qemu-efi-aarch64/QEMU_EFI.fd", vars: "qemu-efi-aarch64/QEMU_VARS.fd" },
];

/** Detect the system package manager. */
export function detectPackageManager(): PackageManager {
	const os = process.platform;
	if (os === "darwin") return "brew";
	if (os === "win32") return "winget";
	if (os === "linux") {
		// Check for common package managers
		if (commandExists("apt")) return "apt";
		if (commandExists("dnf")) return "dnf";
		if (commandExists("pacman")) return "pacman";
	}
	return "unknown";
}

/** Find a command with `which` on POSIX or an in-process lookup on Windows.
 *  Each `where.exe` spawn cost ~75 ms in the Windows doctor probe (#269). */
export function findCommandOnPath(cmd: string): string | undefined {
	try {
		if (process.platform === "win32") {
			return resolveWindowsCommand(cmd, {
				path: process.env.PATH ?? "",
				pathext: process.env.PATHEXT,
				cwd: process.cwd(),
			});
		}
		const result = Bun.spawnSync(["which", cmd], { stdout: "pipe", stderr: "pipe" });
		if (result.exitCode !== 0) return undefined;
		const output = new TextDecoder().decode(result.stdout).trim();
		const firstLine = output.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
		return firstLine || undefined;
	} catch {
		return undefined;
	}
}

/** Extensions tried when `PATHEXT` is unset: the ones a quickchr spawn can run.
 *  This is not what Windows tools do. Measured on windows-latest (Server 2025)
 *  with PATHEXT removed: cmd.exe fills in `.COM;.EXE;.BAT;.CMD;.VBS;.JS;.WS;.MSC`,
 *  and `where.exe` tries no extensions at all. A script type such as `.vbs` needs
 *  its host to run, so a spawn could not use a match on it. */
const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD";

interface WindowsLookupEnv {
	/** `PATH`, `;`-separated. Entries may be quoted; empty entries are skipped. */
	path: string;
	/** `PATHEXT`; unset falls back to `.COM;.EXE;.BAT;.CMD` ({@link DEFAULT_PATHEXT}). */
	pathext?: string | undefined;
	/** Searched before any PATH entry, as cmd.exe and `where.exe` do. */
	cwd: string;
	/** Is this a regular file? Defaults to a stat; Windows file names are
	 *  case-insensitive, so a test on a case-sensitive host injects its own. */
	isFile?: (path: string) => boolean;
}

function statIsFile(p: string): boolean {
	try {
		return statSync(p, { throwIfNoEntry: false })?.isFile() ?? false;
	} catch {
		return false;
	}
}

/**
 * Resolve a command the way `where.exe` (and cmd.exe) does, without spawning it:
 * the current directory first, then each PATH entry in order (surrounding quotes
 * stripped, empty entries skipped). A name with an extension is tried as written.
 * For other names, try PATHEXT in order, ignoring duplicate extensions by case
 * (an unset PATHEXT uses {@link DEFAULT_PATHEXT}, where those tools differ).
 * A command with a directory component is resolved against `cwd` alone.
 */
export function resolveWindowsCommand(cmd: string, env: WindowsLookupEnv): string | undefined {
	if (!cmd) return undefined;
	const isFile = env.isFile ?? statIsFile;
	const extensions = new Set((env.pathext ?? DEFAULT_PATHEXT).split(";").map((ext) => ext.trim().toLowerCase()).filter(Boolean));
	const names = win32.extname(cmd) ? [cmd] : Array.from(extensions, (ext) => `${cmd}${ext}`);
	const dirs = /[\\/:]/.test(cmd)
		? [env.cwd]
		: [env.cwd, ...env.path.split(";").map((dir) => dir.replace(/^"(.*)"$/, "$1")).filter(Boolean)];
	for (const dir of dirs) {
		for (const name of names) {
			const candidate = resolve(env.cwd, dir, name);
			if (isFile(candidate)) return candidate;
		}
	}
	return undefined;
}

/** Check if a command exists on PATH. */
function commandExists(cmd: string): boolean {
	return findCommandOnPath(cmd) !== undefined;
}

/** Resolve the QEMU binary path for a given guest architecture. */
export function findQemuBinary(guestArch: "x86" | "arm64"): string | undefined {
	const bin = guestArch === "x86" ? "qemu-system-x86_64" : "qemu-system-aarch64";

	// Check PATH
	const pathBin = findCommandOnPath(bin);
	if (pathBin) return pathBin;

	// Windows: check common install location
	if (process.platform === "win32") {
		const winPath = `C:\\Program Files\\qemu\\${bin}.exe`;
		if (existsSync(winPath)) return winPath;
	}

	return undefined;
}

/** Absolute directories in `qemu-system-* -L help` output, in QEMU's search order (`-L` dirs first). */
export function parseQemuDataDirs(output: string): string[] {
	return output
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line !== "" && isAbsolute(line));
}

/** A QEMU binary's data dirs (`<bin> -L help`), or [] if it cannot say. */
export function qemuDataDirs(qemuBin: string): string[] {
	try {
		const result = Bun.spawnSync([qemuBin, "-L", "help"], { stdout: "pipe", stderr: "pipe", timeout: 10_000 });
		if (result.exitCode !== 0) return [];
		return parseQemuDataDirs(new TextDecoder().decode(result.stdout));
	} catch {
		return [];
	}
}

/**
 * UEFI code and vars for aarch64 relative to QEMU data dirs: the first
 * complete pair wins, in data-dir order, then layout order. Both files of a
 * pair come from one layout of one installation; a half-present layout is
 * skipped.
 */
export function findEfiFirmwareInDataDirs(dataDirs: readonly string[]): EfiFirmwarePaths | undefined {
	for (const dir of dataDirs) {
		for (const layout of EFI_LAYOUTS_BY_DATA_DIR) {
			const base = layout.base === "." ? dir : dirname(dir);
			const code = join(base, layout.code);
			const vars = join(base, layout.vars);
			if (existsSync(code) && existsSync(vars)) return { code, vars };
		}
	}
	return undefined;
}

/** The standard install paths `findEfiFirmware` checks first. */
export interface EfiFirmwareSearchPaths {
	code: readonly string[];
	vars: readonly string[];
}

/**
 * Find UEFI firmware files for aarch64: the standard install paths first;
 * otherwise wherever the QEMU that quickchr runs keeps its data, as it reports
 * with `-L help`. That covers a QEMU under another prefix, or one relocated
 * by a wrapper that passes `-L` (#254). The probe is one ~20 ms spawn, made
 * only when no standard path matches. `standard` exists for tests.
 */
export function findEfiFirmware(standard: EfiFirmwareSearchPaths = { code: EFI_CODE_PATHS, vars: EFI_VARS_PATHS }): EfiFirmwarePaths | undefined {
	const code = standard.code.find((p) => existsSync(p));
	const vars = standard.vars.find((p) => existsSync(p));
	if (code && vars) return { code, vars };
	const qemu = findQemuBinary("arm64");
	return qemu ? findEfiFirmwareInDataDirs(qemuDataDirs(qemu)) : undefined;
}

/**
 * Returns a warning string when QGA is attempted on a non-KVM platform, or null on Linux.
 *
 * RouterOS CHR only starts its guest agent daemon under KVM hypervisors. Under macOS (HVF)
 * or Windows, the QGA port is presented correctly by QEMU but the guest never opens it.
 * Linux with /dev/kvm is the confirmed working environment. If MikroTik changes this
 * behaviour in a future build, remove this warning.
 */
export function qgaKvmWarning(): string | null {
	if (process.platform === "linux") return null;
	const plat = process.platform === "darwin" ? "macOS (HVF)" : "Windows";
	return (
		`QGA requires KVM — RouterOS guest agent only starts under KVM hypervisors. ` +
		`On ${plat} it will likely time out. ` +
		`Attempting anyway — remove this warning if a future RouterOS build changes behaviour.`
	);
}

/** Whether guestArch differs from the physical host CPU architecture.
 *  Cross-arch TCG is significantly slower and needs more memory/timeout. */
export function isCrossArchEmulation(guestArch: "x86" | "arm64"): boolean {
	return guestArch !== hostChrArch();
}

/**
 * The CHR architecture of the physical host: the guest arch quickchr picks when
 * `arch` is omitted or `"auto"` (`add()`, `start()`, `cacheKey()`, `cacheAdd()`).
 * An x64 Bun under Rosetta on Apple Silicon reports `process.arch === "x64"`, but
 * the host is arm64, so this answers `"arm64"` there (#293): an arm64 guest is
 * same-arch TCG, an x86 one cross-arch TCG (#97). The CLI's `default-arch` setting
 * wins over this when it names an arch.
 */
export function hostChrArch(): "x86" | "arm64" {
	return process.arch === "arm64" || isAppleSiliconHost() ? "arm64" : "x86";
}

/**
 * Timeout scaling factor for QEMU acceleration mode.
 *
 * KVM and HVF are near-native; TCG is software emulation and may be 4–15×
 * slower depending on whether the emulated guest architecture matches the host.
 *
 * @param accel  Output of detectAccel() for the guest arch.
 * @param crossArch  True when host and guest architectures differ.
 */
export function accelTimeoutFactor(accel: string, crossArch: boolean): number {
	// KVM/HVF on CI runners is often nested-KVM (VM-inside-VM) which can be
	// variably slower than bare-metal.  Use 1.5× to handle worst-case runner load.
	if (accel === "kvm" || accel === "hvf") return 1.5;
	// TCG: cross-arch is 15× slower (x86-on-arm64 especially), same-arch is 4×.
	return crossArch ? 15.0 : 4.0;
}

/**
 * Whether the physical host is Apple Silicon, including when quickchr itself
 * runs as an x64 process under Rosetta.
 *
 * For an x64 process on macOS this asks the hardware, not the process:
 * `hw.optional.arm64` is 1 on Apple Silicon even under Rosetta and absent on
 * Intel Macs.  (`sysctl.proc_translated` would describe the `sysctl` child,
 * which macOS may launch natively, #293.)  `sysctl` is run by absolute path so
 * a PATH without /usr/sbin cannot turn the answer into "Intel".
 *
 * Apple Silicon implements **no AArch32 at any exception level**: its
 * `ID_AA64PFR0_EL1` reports AArch64-only for EL0 and EL1, and HVF passes that
 * hardware register straight through to the guest (the `-cpu` model is inert
 * under HVF).  Current arm64 CHR images ship an AArch64 kernel over a *32-bit
 * ARM* userspace — the appended initramfs `/init` is `ELF 32-bit LSB ARM
 * EABI5`, and the system package holds 101 further ARM32 executables — so the
 * guest kernel never sets `ARM64_HAS_32BIT_EL0`, `execve("/init")` returns
 * -ENOEXEC, and Linux panics ~0.08 s in with "No working init found".
 * TCG's emulated CPU models do provide AArch32 EL0, so the same image boots.
 *
 * This is an image-artifact incompatibility, not an accelerator or CPU-model
 * bug: no QEMU flag and no macOS VMM can present a feature the silicon does not
 * implement.  See docs/m4-hvf-arm64-investigation.md and tikoci/quickchr#97.
 */
let appleSiliconHostMemo: boolean | undefined;

export function isAppleSiliconHost(): boolean {
	if (process.platform !== "darwin") return false;
	if (process.arch === "arm64") return true;
	if (process.arch !== "x64") return false;
	if (appleSiliconHostMemo !== undefined) return appleSiliconHostMemo;
	try {
		const result = Bun.spawnSync(["/usr/sbin/sysctl", "-n", "hw.optional.arm64"], {
			stdout: "pipe",
			stderr: "pipe",
		});
		appleSiliconHostMemo =
			result.exitCode === 0 &&
			new TextDecoder().decode(result.stdout).trim() === "1";
	} catch {
		appleSiliconHostMemo = false;
	}
	return appleSiliconHostMemo;
}

/** @internal Test-only: clear the memoized Apple Silicon probe between mocked runs. */
export function resetAppleSiliconHostCache(): void {
	appleSiliconHostMemo = undefined;
}

/**
 * Process-level accelerator override, set by `--accel` (CLI) or by a library
 * caller.  Highest tier of the documented precedence chain
 * (flag > QUICKCHR_ACCEL env > quickchr.env > built-in "auto"); `undefined`
 * means "not set, fall through to the settings tiers".
 */
let accelOverride: AccelMode | undefined;

/** Force the accelerator for the rest of this process, or clear with undefined. */
export function setAccelOverride(mode: AccelMode | undefined): void {
	accelOverride = mode;
}

/**
 * Resolve the accelerator override: process override > QUICKCHR_ACCEL env >
 * quickchr.env > "auto".  Mirrors settings.ts's `accel` key resolution (same
 * tiers, same validator) but reads the file tier directly to stay out of that
 * module's import cycle.  Throws INVALID_SETTING_VALUE on an unrecognized mode.
 */
export function resolveAccelOverride(): AccelMode {
	return resolveAccelOverrideWithSource().mode;
}

/** Which tier supplied the accelerator, for messages that must say *why*. */
export type AccelOverrideSource = "flag" | "env" | "file" | "default";

/**
 * As resolveAccelOverride(), but also reports the tier the value came from.
 * With three override tiers, "TCG because ~/.config/quickchr/quickchr.env says
 * so" and "TCG because you passed --accel" are very different support answers,
 * so the launch note names the source rather than guessing at it.
 */
export function resolveAccelOverrideWithSource(): { mode: AccelMode; source: AccelOverrideSource } {
	if (accelOverride !== undefined) return { mode: accelOverride, source: "flag" };
	const envRaw = process.env.QUICKCHR_ACCEL;
	if (envRaw !== undefined) return { mode: parseAccelMode(envRaw), source: "env" };
	const fileRaw = loadSettingsFileDefaults().QUICKCHR_ACCEL;
	if (fileRaw !== undefined) return { mode: parseAccelMode(fileRaw), source: "file" };
	return { mode: "auto", source: "default" };
}

/**
 * User-facing name of the override tier — the thing the user would actually go
 * edit.  Shared by the launch note and `doctor` so both name the same source;
 * never print the raw AccelOverrideSource enum, which is internal.
 */
export function accelSourceLabel(source: AccelOverrideSource): string {
	if (source === "flag") return "--accel";
	if (source === "env") return "QUICKCHR_ACCEL";
	if (source === "file") return "quickchr.env";
	return "auto-detection";
}

/**
 * One-line note about how the accelerator was chosen, or null when there is
 * nothing worth saying.  Surfaced at launch so a user on slow emulation — or
 * one who forced a mode that is known not to boot — understands why.
 */
export function accelNote(guestArch: "x86" | "arm64", accel: string): string | null {
	const { mode: forced, source } = resolveAccelOverrideWithSource();
	if (forced !== "auto") {
		const base = `Accelerator configured as "${forced}" via ${accelSourceLabel(source)} — auto-detection bypassed.`;
		if (guestArch === "arm64" && forced === "hvf" && isAppleSiliconHost()) {
			return `${base} Note: arm64 CHR images still ship a 32-bit ARM userspace, which Apple Silicon cannot execute under HVF — expect "No working init found" unless MikroTik has shipped an AArch64-only image (tikoci/quickchr#97).`;
		}
		return base;
	}
	if (guestArch !== "arm64" || accel !== "tcg" || !isAppleSiliconHost()) return null;
	return (
		"arm64 CHR is running under TCG on Apple Silicon: the image's appended " +
		"initramfs /init and most of its system package are 32-bit ARM, and Apple " +
		"CPUs implement no AArch32 at any exception level, so an HVF guest panics " +
		'with "No working init found". TCG is slower but boots. Override with ' +
		"--accel hvf once MikroTik ships an AArch64-only arm64 image (tikoci/quickchr#97)."
	);
}

/** Detect available QEMU acceleration for a guest architecture: `"kvm"`, `"hvf"`
 *  or `"tcg"`. An `accel` setting (`--accel`, `QUICKCHR_ACCEL`, quickchr.env)
 *  other than `auto` wins over detection. */
export async function detectAccel(guestArch: "x86" | "arm64"): Promise<string> {
	const forced = resolveAccelOverride();
	if (forced !== "auto") return forced;

	const hostOs = process.platform;
	const hostArch = process.arch; // "x64" | "arm64"

	if (hostOs === "linux") {
		// KVM requires matching host/guest architecture.
		const archMatch =
			(guestArch === "x86" && hostArch === "x64") ||
			(guestArch === "arm64" && hostArch === "arm64");
		if (archMatch) {
			try {
				const stat = Bun.spawnSync(["test", "-w", "/dev/kvm"], { stdout: "pipe", stderr: "pipe" });
				if (stat.exitCode === 0) return "kvm";
			} catch { /* fall through */ }
		}
	}

	if (hostOs === "darwin") {
		// Apple Hypervisor Framework only runs guests matching the physical host
		// architecture. Rosetta can translate the quickchr process, but it cannot
		// make x86 HVF guests run on Apple Silicon.
		const appleSilicon = isAppleSiliconHost();
		try {
			const hvResult = Bun.spawnSync(["sysctl", "-n", "kern.hv_support"], {
				stdout: "pipe",
				stderr: "pipe",
			});
			const hv = new TextDecoder().decode(hvResult.stdout).trim();
			if (hv === "1") {
				if (guestArch === "x86" && !appleSilicon) return "hvf";
				// arm64 guest: falls through to TCG on every macOS host.
				//
				// On Intel Macs process.arch is "x64" and arm64 HVF is impossible.
				// On Apple Silicon HVF *is* available but must not be used: no Apple
				// CPU implements AArch32 at any exception level, and current arm64 CHR
				// images require a 32-bit ARM userspace, so an HVF guest panics at init
				// (see isAppleSiliconHost()).  arm64 TCG still boots, but is slower.
				//
				// Restore signal (#97) is the *guest artifact*, not the host or QEMU
				// version: a future arm64 CHR whose appended /init and system-package
				// executables are all AArch64, verified by a real HVF boot.  Until then
				// `--accel hvf` / QUICKCHR_ACCEL=hvf is the escape hatch for testing.
				//
				// x86 guests also fall through on Apple Silicon because HVF cannot
				// virtualize across architectures; their escape hatch is the same.
			}
		} catch { /* fall through */ }
	}

	return "tcg";
}

/** Detect all available accelerators for both architectures. */
async function detectAllAccel(): Promise<string[]> {
	const accels = new Set<string>();
	for (const arch of ["x86", "arm64"] as const) {
		const accel = await detectAccel(arch);
		accels.add(accel);
	}
	return [...accels];
}

/** Get install command for QEMU on the current platform. */
export function getQemuInstallHint(pkgMgr?: PackageManager): string {
	const mgr = pkgMgr ?? detectPackageManager();
	switch (mgr) {
		case "brew":
			return "brew install qemu";
		case "apt":
			return "sudo apt install qemu-system-x86 qemu-system-arm qemu-efi-aarch64 qemu-utils";
		case "dnf":
			return "sudo dnf install qemu-kvm qemu-system-aarch64 edk2-aarch64 qemu-img";
		case "pacman":
			return "sudo pacman -S qemu-full";
		case "winget":
			return "winget install SoftwareFreedomConservancy.QEMU";
		default:
			return "Install QEMU (including qemu-system-* and qemu-img)";
	}
}

/** How long `<qemu> --version` may take. It answers in well under a second; one that
 *  does not answer at all cannot start (#383). */
export const QEMU_VERSION_TIMEOUT_MS = 10_000;

/** What running `<qemu> --version` found. `problem` is set when the binary did not run
 *  (it could not be spawned, exited non-zero, or hung). A binary that ran but printed
 *  output with no `QEMU emulator version` line has neither field: its version is
 *  unknown, which callers already tolerate. */
export interface QemuVersionProbe {
	version?: string;
	problem?: string;
}

/** Bun on Windows reports only the low byte of a process's exit status: `0xC0000135`
 *  arrives as 53 (ci.instructions.md, the windows-arm64 probe: `0xC00000FF` arrived as
 *  255). These are the low bytes of the loader failures a broken QEMU build gives. A
 *  low byte alone is ambiguous, so the hint says "possibly". */
const WINDOWS_LOADER_LOW_BYTE: Record<number, string> = {
	0x35: "0xC0000135 STATUS_DLL_NOT_FOUND: a DLL it needs is missing",
	0x39: "0xC0000139 STATUS_ENTRYPOINT_NOT_FOUND: a DLL it loads is the wrong version",
	0x7b: "0xC000007B STATUS_INVALID_IMAGE_FORMAT: a DLL it loads is for another architecture",
};

/** `exited <code>`, with the Windows loader status that code may be the low byte of. */
export function describeExitCode(code: number, platform: NodeJS.Platform = process.platform): string {
	const loader = platform === "win32" ? WINDOWS_LOADER_LOW_BYTE[code] : undefined;
	return loader ? `exited ${code} (possibly the low byte of ${loader})` : `exited ${code}`;
}

/** One bounded `Bun.spawnSync`. `timedOut` is true only when the timeout fired AND the
 *  time actually passed: on windows-x86 a `spawnSync` with `timeout` has returned
 *  `exitCode: null` after ~400 ms with no output (test/integration/provisioning.test.ts),
 *  which says nothing about the child. That case comes back as `exitCode: null`,
 *  `timedOut: false`. `error` is set when the spawn itself threw. */
export interface BoundedRun {
	exitCode: number | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	error?: string;
}

export function spawnSyncBounded(cmd: string[], timeoutMs: number): BoundedRun {
	const started = performance.now();
	let result: ReturnType<typeof Bun.spawnSync>;
	try {
		result = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe", timeout: timeoutMs });
	} catch (e) {
		return { exitCode: null, stdout: "", stderr: "", timedOut: false, error: e instanceof Error ? e.message : String(e) };
	}
	const elapsed = performance.now() - started;
	const decode = (b: unknown) => (b instanceof Uint8Array ? new TextDecoder().decode(b) : "");
	return {
		exitCode: typeof result.exitCode === "number" ? result.exitCode : null,
		stdout: decode(result.stdout),
		stderr: decode(result.stderr),
		// 90 %: timer granularity, not a margin for the early-null case (~4 % of 10 s).
		timedOut: result.exitedDueToTimeout === true && elapsed >= timeoutMs * 0.9,
	};
}

/** Run `<qemu> --version`, bounded by a timeout. On 2026-12-02 Chocolatey's QEMU 11.2.0-rc1
 *  (installer 20261202) shipped without the OpenSSL 3 DLLs its spice and u2f libraries
 *  load; `--version` never returned on a headless Windows runner (#383).
 *
 *  `problem` only for evidence that the binary does not run: the spawn threw, the full
 *  timeout passed, or it exited non-zero. A run that ended with no exit code before the
 *  timeout (the Windows `spawnSync` anomaly above) reads as an unknown version, as it
 *  did before this probe had a timeout, so a healthy QEMU is never reported broken. */
export function probeQemuVersion(binaryPath: string, timeoutMs = QEMU_VERSION_TIMEOUT_MS): QemuVersionProbe {
	const run = spawnSyncBounded([binaryPath, "--version"], timeoutMs);
	if (run.error !== undefined) return { problem: `could not run it: ${run.error}` };
	if (run.timedOut) return { problem: `\`--version\` did not answer within ${timeoutMs / 1000} s` };
	if (run.exitCode === null) return {};
	if (run.exitCode !== 0) {
		const stderr = run.stderr.trim().split(/\r?\n/)[0] ?? "";
		return { problem: `\`--version\` ${describeExitCode(run.exitCode)}${stderr ? `: ${stderr}` : ""}` };
	}
	const version = parseQemuVersion(run.stdout);
	return version ? { version } : {};
}

/** Get QEMU version string, or undefined when it cannot be read (see probeQemuVersion). */
export function getQemuVersion(binaryPath: string): string | undefined {
	return probeQemuVersion(binaryPath).version;
}

/** The version from `qemu-system-* --version` output: the number on its
 *  `QEMU emulator version` line, never the first "version" anywhere. A wrapper that
 *  prints its own banner first would otherwise choose the netdev backend (#356) from
 *  the wrapper's version. The line must start with it, so a wrapper quoting it
 *  ("Expected QEMU emulator version 7.2.0") doesn't count either. Output with no such
 *  line reads as unknown. */
export function parseQemuVersion(output: string): string | undefined {
	return output.match(/^QEMU emulator version\s+(\d+\.\d+(?:\.\d+)?)/m)?.[1];
}

/** Socket search directories for socket_vmnet daemons. */
const SOCKET_VMNET_SOCKET_DIRS = [
	"/usr/local/var/run",
	"/opt/homebrew/var/run",
	"/var/run",
];

/** Socket of a quickchr-managed network (#256): `/var/run/quickchr-net-<slug>.sock`,
 *  where slug is `shared` or `bridged-<iface>`. quickchr-owned names, so detection never
 *  confuses them with a Homebrew or lima daemon's socket, and they win over those. */
export const MANAGED_SOCKET_DIR = "/var/run";
export function managedSocketPath(slug: string): string {
	return `${MANAGED_SOCKET_DIR}/quickchr-net-${slug}.sock`;
}
const MANAGED_SOCKET_RE = /^quickchr-net-(shared|bridged-(.+))\.sock$/;

/** The specifier a managed socket serves (`shared`, `bridged:<iface>`), from its name. */
export function managedSocketSpecifier(path: string): string | undefined {
	if (!path.startsWith(`${MANAGED_SOCKET_DIR}/`)) return undefined;
	const match = path.slice(MANAGED_SOCKET_DIR.length + 1).match(MANAGED_SOCKET_RE);
	if (!match) return undefined;
	return match[2] ? `bridged:${match[2]}` : "shared";
}

/** Where `quickchr networks create` installs the pinned helper:
 *  `<root>/<version>/bin/socket_vmnet`. The installer (vmnet-service.ts) builds its
 *  path from this, so detection and installation cannot drift apart. */
export const MANAGED_HELPER_ROOT = "/opt/quickchr/socket_vmnet";

/** Install prefixes that hold socket_vmnet's `bin/`: upstream `make install`, then
 *  Homebrew on Apple Silicon and Intel. */
const SOCKET_VMNET_PREFIXES = [
	"/opt/socket_vmnet",
	"/opt/homebrew/opt/socket_vmnet",
	"/usr/local/opt/socket_vmnet",
];

/** The newest quickchr-installed helper version present, if any. A stopped managed
 *  network has no socket, and its helper is still how detection knows it is installed. */
export function findManagedHelper(root: string = MANAGED_HELPER_ROOT): string | undefined {
	let versions: string[];
	try {
		versions = readdirSync(root);
	} catch {
		return undefined;
	}
	const sorted = versions.filter((v) => /^\d+(\.\d+)*$/.test(v)).sort((a, b) => Bun.semver.order(b, a));
	return sorted.map((v) => join(root, v, "bin", "socket_vmnet")).find((p) => existsSync(p));
}

function findSocketVmnetBinary(name: "socket_vmnet" | "socket_vmnet_client"): string | undefined {
	return (name === "socket_vmnet" ? findManagedHelper() : undefined) ??
		SOCKET_VMNET_PREFIXES.map((p) => `${p}/bin/${name}`).find((p) => existsSync(p)) ??
		findCommandOnPath(name);
}

function isSocket(path: string): boolean {
	try {
		return statSync(path).isSocket();
	} catch {
		return false;
	}
}

/** Detect socket_vmnet sockets (macOS only). Undefined when there is neither a socket
 *  nor a socket_vmnet binary. A socket found here may be stale: liveness is
 *  `probeSocketVmnet()` in network.ts, never a process-table check (#262). */
export function detectSocketVmnet(): SocketVmnetInfo | undefined {
	if (process.platform !== "darwin") return undefined;

	let sharedSocket: string | undefined;
	const bridgedSockets: Record<string, string> = {};

	try {
		for (const entry of readdirSync(MANAGED_SOCKET_DIR)) {
			const match = entry.match(MANAGED_SOCKET_RE);
			const fullPath = `${MANAGED_SOCKET_DIR}/${entry}`;
			if (!match || !isSocket(fullPath)) continue;
			if (match[2]) bridgedSockets[match[2]] = fullPath;
			else sharedSocket = fullPath;
		}
	} catch {
		// directory not readable
	}

	for (const dir of SOCKET_VMNET_SOCKET_DIRS) {
		if (!existsSync(dir)) continue;

		const sharedPath = `${dir}/socket_vmnet`;
		if (!sharedSocket && isSocket(sharedPath)) {
			sharedSocket = sharedPath;
		}

		try {
			for (const entry of readdirSync(dir)) {
				const match = entry.match(/^socket_vmnet\.bridged\.(.+)$/);
				if (!match) continue;
				const fullPath = `${dir}/${entry}`;
				if (isSocket(fullPath) && match[1]) {
					const iface = match[1];
					if (!(iface in bridgedSockets)) {
						bridgedSockets[iface] = fullPath;
					}
				}
			}
		} catch {
			// directory not readable
		}
	}

	const client = findSocketVmnetBinary("socket_vmnet_client");
	const daemon = findSocketVmnetBinary("socket_vmnet");
	if (!sharedSocket && Object.keys(bridgedSockets).length === 0 && !client && !daemon) return undefined;
	return { client, daemon, sharedSocket, bridgedSockets };
}

/** Gather full platform information. */
export async function detectPlatform(): Promise<PlatformInfo> {
	const os = process.platform as "darwin" | "linux" | "win32";
	const hostArch = process.arch as "x64" | "arm64";
	const packageManager = detectPackageManager();

	const qemuBinX86 = findQemuBinary("x86");
	const qemuBinArm64 = findQemuBinary("arm64");
	const qemuImg = findQemuImg();
	const efiFirmware = findEfiFirmware();
	const accelAvailable = await detectAllAccel();
	const socketVmnet = detectSocketVmnet();

	return {
		os,
		hostArch,
		packageManager,
		qemuBinX86,
		qemuBinArm64,
		qemuImg,
		efiFirmware,
		accelAvailable,
		socketVmnet,
	};
}

/** Resolve the qemu-img binary path. */
export function findQemuImg(): string | undefined {
	const pathBin = findCommandOnPath("qemu-img");
	if (pathBin) return pathBin;

	// Windows: check common install location
	if (process.platform === "win32") {
		const winPath = "C:\\Program Files\\qemu\\qemu-img.exe";
		if (existsSync(winPath)) return winPath;
	}

	return undefined;
}

/** Validate that qemu-img is available; throws MISSING_QEMU if not found. */
export function requireQemuImg(): string {
	const bin = findQemuImg();
	if (!bin) {
		throw new QError(
			"MISSING_QEMU",
			"qemu-img not found (required for disk operations)",
			getQemuInstallHint(),
		);
	}
	return bin;
}

/** Validate that the required QEMU binary is available for the given architecture. */
export function requireQemu(arch: "x86" | "arm64"): string {
	const bin = findQemuBinary(arch);
	if (!bin) {
		throw new QError(
			"MISSING_QEMU",
			`qemu-system-${arch === "x86" ? "x86_64" : "aarch64"} not found`,
			getQemuInstallHint(),
		);
	}
	return bin;
}

/** Validate that UEFI firmware is available (required for arm64). */
export function requireFirmware(): EfiFirmwarePaths {
	const fw = findEfiFirmware();
	if (!fw) {
		throw new QError(
			"MISSING_FIRMWARE",
			"UEFI firmware for aarch64 not found",
			getQemuInstallHint(),
		);
	}
	return fw;
}

const VIRTUAL_PORT_PATTERNS = [
	"bluetooth pan",
	"thunderbolt bridge",
	"vpn",
	"multipass",
];

/** Detect physical network interfaces on the host. macOS only (Linux/Windows return []). */
export function detectPhysicalInterfaces(): HostInterface[] {
	if (process.platform !== "darwin") return [];

	const result = Bun.spawnSync(["networksetup", "-listallhardwareports"], {
		stdout: "pipe",
		stderr: "pipe",
	});
	if (result.exitCode !== 0) return [];

	const output = new TextDecoder().decode(result.stdout);
	const blocks = output.split(/\n\n+/).filter(Boolean);
	const links = detectLinkState();
	const interfaces: HostInterface[] = [];
	let assignedWifi = false;
	let assignedEthernet = false;

	for (const block of blocks) {
		const portMatch = block.match(/^Hardware Port:\s*(.+)$/m);
		const deviceMatch = block.match(/^Device:\s*(\S+)$/m);
		const macMatch = block.match(/^Ethernet Address:\s*(\S+)$/m);

		if (!portMatch || !deviceMatch) continue;

		const name = (portMatch[1] ?? "").trim();
		const device = (deviceMatch[1] ?? "").trim();
		const mac = macMatch?.[1]?.trim();

		const nameLower = name.toLowerCase();
		if (VIRTUAL_PORT_PATTERNS.some((p) => nameLower.includes(p))) continue;

		let alias: "wifi" | "ethernet" | undefined;
		if (!assignedWifi && nameLower === "wi-fi") {
			alias = "wifi";
			assignedWifi = true;
		} else if (
			!assignedEthernet &&
			(nameLower === "ethernet" || nameLower === "usb ethernet")
		) {
			alias = "ethernet";
			assignedEthernet = true;
		}

		interfaces.push({ device, name, mac: mac !== "(null)" ? mac : undefined, alias, active: links.get(device) });
	}

	return interfaces;
}

/** Link state per device from `ifconfig -a`: the `status:` line under each device's
 *  `flags=` header. Devices that print no status line are absent from the map. */
export function parseIfconfigLinkState(output: string): Map<string, boolean> {
	const links = new Map<string, boolean>();
	let device: string | undefined;
	for (const line of output.split("\n")) {
		const header = line.match(/^([^\s:]+): flags=/);
		if (header) {
			device = header[1];
			continue;
		}
		const status = line.match(/^\s+status:\s*(\S+)/);
		if (device && status) links.set(device, status[1] === "active");
	}
	return links;
}

function detectLinkState(): Map<string, boolean> {
	const result = Bun.spawnSync(["ifconfig", "-a"], { stdout: "pipe", stderr: "pipe" });
	if (result.exitCode !== 0) return new Map();
	return parseIfconfigLinkState(new TextDecoder().decode(result.stdout));
}

/** Ports `detectPhysicalInterfaces` keeps that are not a wired LAN uplink: a bare
 *  Thunderbolt port (a member of Thunderbolt Bridge) and iPhone/iPad USB tethering. */
const NOT_WIRED_PORT = /^thunderbolt \d+$|iphone|ipad/i;

/** A wired adapter, by elimination rather than by name: macOS names USB and dock
 *  adapters by their chip or vendor ("USB 10/100/1000 LAN", "AX88179A", "USB-C
 *  LAN"), so "contains ethernet" misses them (Copilot review of #264). */
export function isWiredPortName(name: string): boolean {
	return !NOT_WIRED_PORT.test(name) && name.toLowerCase() !== "wi-fi";
}

const KNOWN_ALIASES = new Set(["wifi", "ethernet", "auto"]);

/** Resolve a convenience alias ("wifi", "ethernet", "auto") to a device name. */
export function resolveInterfaceAlias(
	alias: string,
	interfaces?: HostInterface[],
): string {
	if (!KNOWN_ALIASES.has(alias)) return alias;

	const ifaces = interfaces ?? detectPhysicalInterfaces();

	if (alias === "auto") {
		// Ethernet before Wi-Fi, but a port with link before one without: an unplugged
		// adapter must not win over a second adapter or working Wi-Fi. Every wired port
		// counts, not only the one holding the `ethernet` alias. With no link anywhere,
		// keep the old order (aliased Ethernet, then Wi-Fi) rather than refusing.
		const isWifi = (i: HostInterface) => i.alias === "wifi" || i.name.toLowerCase() === "wi-fi";
		const isEthernet = (i: HostInterface) => i.alias === "ethernet" || (!isWifi(i) && isWiredPortName(i.name));
		const linked = [...ifaces.filter(isEthernet), ...ifaces.filter(isWifi)].find((i) => i.active === true);
		const fallback = ifaces.find((i) => i.alias === "ethernet") ?? ifaces.find((i) => i.alias === "wifi");
		const pick = linked ?? fallback;
		if (pick) return pick.device;
		throw new QError(
			"NETWORK_UNAVAILABLE",
			"No physical network interface found for 'auto' — no ethernet or wifi detected",
		);
	}

	const match = ifaces.find((i) => i.alias === alias);
	if (match) return match.device;

	throw new QError(
		"NETWORK_UNAVAILABLE",
		`No interface found for alias '${alias}' — run 'quickchr doctor' to see available interfaces`,
	);
}

/**
 * The Acceleration row for `doctor`. TCG-only is a warning, not a clean bill:
 * software emulation boots CHR several times slower than KVM/HVF, and on Linux
 * it usually means /dev/kvm is missing or inaccessible (#210). `suffix` is the
 * configured-override note the caller already computed (empty when auto).
 */
export function accelDoctorCheck(accelAvailable: string[], hostArch: string, suffix = ""): DoctorCheck {
	// detectAllAccel always yields at least one entry ("tcg" worst case), so an
	// empty list only arrives from direct callers — still a warning, never ok.
	const onlyTcg = accelAvailable.length > 0 && accelAvailable.every((a) => a === "tcg");
	const list = accelAvailable.length > 0 ? accelAvailable.join(", ") : "none detected";
	// The TCG-only note is a capability verdict. Under an override the row names
	// the forced mode instead, so appending both would double the verdict.
	const capabilityNote =
		onlyTcg && suffix === "" ? " — TCG software emulation only (no KVM/HVF); expect slow boots" : "";
	return {
		label: "Acceleration",
		status: accelAvailable.length === 0 || onlyTcg ? "warn" : "ok",
		detail: `${list} (host: ${hostArch})${suffix}${capabilityNote}`,
	};
}

/**
 * The HTTPS-proxy row for `doctor`. In proxied sandboxes all egress goes
 * through it, and a host off its allowlist fails downloads (#210) — an agent
 * should see that constraint up front. Credentials in the URL are never echoed:
 * only scheme://host is shown. A set-but-unusable value (a non-http(s) scheme
 * Bun never proxies) is reported per its source variable: ignored with direct
 * egress on `ALL_PROXY`, a failing fetch on a scheme-specific variable —
 * Bun throws `UnsupportedProxyProtocol` there instead of going direct.
 */
export function proxyDoctorCheck(env: NodeJS.ProcessEnv = process.env): DoctorCheck {
	const hit = httpsProxyEnvValue(env);
	if (hit === undefined) {
		return { label: "HTTPS proxy", status: "ok", detail: "not set (direct egress)" };
	}
	const raw = hit.value;
	// Scheme-less host[:port] values are used as http proxies (probed), so give
	// them a scheme before parsing — otherwise every one reads as unparseable.
	const withScheme = raw.includes("://") ? raw : `http://${raw}`;
	let shown: string;
	try {
		const u = new URL(withScheme);
		shown = `${u.protocol}//${u.host}`;
	} catch {
		shown = "(unparseable value, not shown)";
	}
	if (!isUsableProxyValue(raw)) {
		const ignored = hit.name === "ALL_PROXY" || hit.name === "all_proxy";
		return {
			label: "HTTPS proxy",
			status: "warn",
			detail: ignored
				? `${shown} — ignored (Bun only proxies http/https); effective direct egress`
				: `${shown} — not usable by Bun (http/https only); fetch via ${hit.name} throws, so downloads fail`,
		};
	}
	return {
		label: "HTTPS proxy",
		status: "warn",
		detail: `${shown} — egress via proxy; downloads need *.mikrotik.com allowed`,
	};
}

/** Compare the running Bun against the same pin CI installs. */
export async function bunRuntimeCheck(version = Bun.version): Promise<DoctorCheck> {
	const pin = (await Bun.file(new URL("../../.bun-version", import.meta.url)).text()).trim();
	// Runtimes predating the Semver API are also older than the tested pin.
	const older = typeof Bun.semver?.order !== "function" || Bun.semver.order(version, pin) < 0;
	return {
		label: "Bun runtime",
		status: older ? "warn" : "ok",
		detail: `bun ${version}; tested with Bun ${pin}${older ? ` — upgrade to ${pin} or newer` : ""}`,
	};
}
