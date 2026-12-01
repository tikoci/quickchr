/**
 * Per-NIC packet capture (#338): QEMU's own `-object filter-dump` on a quickchr NIC.
 *
 * A NIC created with `capture` gets a filter at every QEMU start, writing a new libpcap
 * file: `<machineDir>/captures/<port>-<stamp>.pcap`, or `<machine>-<port>-<stamp>.pcap`
 * in a caller's directory. `chr.capture("ether2", "on" | "off")` switches that filter
 * with HMP `qom-set`; it never adds one at run time, because a filter created later has
 * a different time base (`test/lab/filter-dump/REPORT.md`).
 *
 * This module is pure apart from {@link reserveCaptureFiles}, which creates the files.
 * The locked runtime switch lives in `quickchr.ts` (`applyCaptureChanges`).
 */

import { closeSync, mkdirSync, openSync, realpathSync, rmSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { normalizePort, portIndex } from "./link.ts";
import type { CaptureState, NetworkConfig, NicCaptureOptions } from "./types.ts";
import { QuickCHRError } from "./types.ts";

/** A NIC's capture as stored on {@link NetworkConfig.capture}. */
export type StoredCapture = NonNullable<NetworkConfig["capture"]>;

/** One requested switch, normalized. */
export interface CaptureChange {
	port: string;
	state: CaptureState;
}

/** A switch resolved to the QEMU filter that carries it. */
export interface CaptureTarget extends CaptureChange {
	filterId: string;
}

function describe(value: unknown): string {
	try {
		return JSON.stringify(value) ?? String(value);
	} catch {
		return String(value);
	}
}

function normalizeState(value: unknown, where: string): CaptureState {
	const lower = typeof value === "string" ? value.trim().toLowerCase() : value;
	if (lower === "on" || lower === "off") return lower;
	throw new QuickCHRError("INVALID_ARGUMENT", `${where} must be "on" or "off", not ${describe(value)}.`);
}

/** Validate a NIC's `capture` option into its stored form. `undefined` means none.
 *  A relative `dir` is resolved against the current directory, once, at creation. */
export function normalizeCaptureOption(value: unknown, where: string): StoredCapture | undefined {
	if (value === undefined) return undefined;
	if (value === true) return { start: "on" };
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new QuickCHRError(
			"INVALID_NETWORK",
			`${where}: capture must be true or { start?: "on" | "off", dir?: string }, got ${describe(value)}`,
		);
	}
	const { start, dir, ...rest } = value as NicCaptureOptions & Record<string, unknown>;
	const unknown = Object.keys(rest);
	if (unknown.length > 0) {
		throw new QuickCHRError("INVALID_NETWORK", `${where}: unknown capture option ${unknown.map((k) => `"${k}"`).join(", ")} (supported: start, dir)`);
	}
	let state: CaptureState = "on";
	if (start !== undefined) {
		try {
			state = normalizeState(start, `${where}: capture.start`);
		} catch (e) {
			throw new QuickCHRError("INVALID_NETWORK", (e as Error).message);
		}
	}
	if (dir === undefined) return { start: state };
	if (typeof dir !== "string" || dir.trim() === "") {
		throw new QuickCHRError("INVALID_NETWORK", `${where}: capture.dir must be a non-empty path, got ${describe(dir)}`);
	}
	return { start: state, dir: resolve(dir) };
}

/** Two stored captures are the same setting. */
export function sameCapture(a: StoredCapture | undefined, b: StoredCapture | undefined): boolean {
	if (!a || !b) return a === b;
	return a.start === b.start && a.dir === b.dir;
}

/** `start=on` / `start=off, dir=/x` — for messages. */
export function describeCapture(capture: StoredCapture | undefined): string {
	if (!capture) return "no capture";
	return `capture=${capture.start}${capture.dir ? `, capture-dir=${capture.dir}` : ""}`;
}

/** The filter's QEMU object id: `cap<N>` for netdev `net<N>`. */
export function captureFilterId(netdevId: string): string {
	return `cap${netdevId.replace(/^net/, "")}`;
}

/** A path as a QEMU option value: QEMU's option syntax doubles a comma inside a value. */
export function qemuOptionValue(value: string): string {
	return value.replaceAll(",", ",,");
}

/** `-object filter-dump` for a NIC whose launch reserved a capture file, else nothing.
 *  Emitted next to the NIC, after its `-netdev`/`-device` pair; QEMU creates filters
 *  after netdevs whatever their order. The NIC's own args are unchanged (#257). */
export function captureArgs(config: NetworkConfig): string[] {
	if (!config.capture || !config.captureFile) return [];
	const status = config.capture.start === "off" ? ",status=off" : "";
	return ["-object", `filter-dump,id=${captureFilterId(config.id)},netdev=${config.id},file=${qemuOptionValue(config.captureFile)}${status}`];
}

/** `20261201T160641Z`: UTC, sortable, no characters a filesystem refuses. */
export function captureStamp(at: Date): string {
	return at.toISOString().replace(/\.\d+Z$/, "Z").replace(/[-:]/g, "");
}

/** The file name a NIC's capture takes before any collision suffix. */
export function captureFileBase(machine: string, port: string, stamp: string, callerDir: boolean): string {
	return callerDir ? `${machine}-${port}-${stamp}` : `${port}-${stamp}`;
}

/** Create a file that doesn't exist yet: `<base>.pcap`, else `<base>-2.pcap`, `-3`, …
 *  Exclusive create, so a file already there (another machine's, or one from the same
 *  second) is never truncated by QEMU, which opens its file with O_TRUNC. Mode 0600 on
 *  POSIX: QEMU keeps the mode of a file it truncates, and a capture of the management NIC
 *  carries quickchr's REST traffic, HTTP Basic credentials included. */
export function createUniqueFile(dir: string, base: string): string {
	for (let n = 1; n < 10_000; n++) {
		const path = join(dir, n === 1 ? `${base}.pcap` : `${base}-${n}.pcap`);
		try {
			closeSync(openSync(path, "wx", 0o600));
			return path;
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "EEXIST") {
				throw new QuickCHRError("STATE_ERROR", `Cannot create capture file ${path}: ${(e as Error).message}`);
			}
		}
	}
	throw new QuickCHRError("STATE_ERROR", `Cannot find a free capture file name for ${join(dir, `${base}.pcap`)}`);
}

/** `path` with symlinks resolved, even when its tail doesn't exist yet: the nearest
 *  existing ancestor is resolved and the missing components re-appended. A directory
 *  that `mkdir` is about to create under a symlinked parent is judged by where it lands. */
function canonicalPath(path: string): string {
	let cur = resolve(path);
	const missing: string[] = [];
	for (;;) {
		try {
			return join(realpathSync(cur), ...missing.reverse());
		} catch {
			const parent = dirname(cur);
			if (parent === cur) return resolve(path);
			missing.push(basename(cur));
			cur = parent;
		}
	}
}

/** Whether `path` is `root` or inside it, comparing canonical paths (case-insensitively
 *  on Windows and macOS, whose default filesystems are). */
function isWithin(path: string, root: string): boolean {
	const fold = process.platform === "win32" || process.platform === "darwin" ? (p: string) => p.toLowerCase() : (p: string) => p;
	const rel = relative(fold(canonicalPath(root)), fold(canonicalPath(path)));
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Refuse a caller capture `dir` inside quickchr's data directory: `remove` deletes
 *  machine directories whole, so a caller's files there could go with them. Checked when
 *  a machine's NICs are created (before anything is persisted) and again before each
 *  launch creates a directory, since a symlink can change in between. */
export function assertCaptureDirsOutside(networks: readonly NetworkConfig[], dataDir: string): void {
	networks.forEach((net, i) => {
		const dir = net.capture?.dir;
		if (dir === undefined || !isWithin(dir, dataDir)) return;
		throw new QuickCHRError(
			"INVALID_NETWORK",
			`Capture directory ${dir} for ether${i + 1} is inside quickchr's data directory (${dataDir}), where removing a machine can delete it. ` +
			"Choose a directory outside it, or omit capture-dir to keep captures in the machine directory.",
		);
	});
}

/** Reserve this launch's capture files, one per capturing NIC, and record each on the
 *  NIC: on `networks` (what the launch builds args from) and on `stored` (the machine's
 *  persisted NICs, same order). Called once per QEMU spawn, just before the args are
 *  built, so every start, restart and power cycle gets its own file.
 *
 *  All or nothing: a NIC that can't get a file deletes the files this call already
 *  created and records none. A caller `dir` inside quickchr's data directory
 *  (`dataDir`) is refused before any file exists: `remove` deletes machine directories
 *  whole, so a caller's files there could be deleted with them. */
export function reserveCaptureFiles(
	machine: string,
	machineDir: string,
	stored: NetworkConfig[],
	networks: NetworkConfig[],
	at: Date = new Date(),
	dataDir?: string,
): NetworkConfig[] {
	const stamp = captureStamp(at);
	const dirs = networks.map((net) => (net.capture ? net.capture.dir ?? join(machineDir, "captures") : undefined));
	if (dataDir) assertCaptureDirsOutside(networks, dataDir);
	for (const dir of dirs) {
		if (!dir) continue;
		try {
			mkdirSync(dir, { recursive: true });
		} catch (e) {
			throw new QuickCHRError("STATE_ERROR", `Cannot create capture directory ${dir}: ${(e as Error).message}`);
		}
	}
	const created: string[] = [];
	try {
		const files = networks.map((net, i) => {
			const dir = dirs[i];
			if (!dir) return undefined;
			const file = createUniqueFile(dir, captureFileBase(machine, `ether${i + 1}`, stamp, net.capture?.dir !== undefined));
			created.push(file);
			return file;
		});
		return networks.map((net, i) => {
			const file = files[i];
			if (!file) return net;
			const persisted = stored[i];
			if (persisted) persisted.captureFile = file;
			return { ...net, captureFile: file };
		});
	} catch (e) {
		for (const file of created) removeIfEmpty(file);
		throw e;
	}
}

/** Delete a capture file quickchr reserved if QEMU never opened it (still empty: QEMU
 *  writes the pcap header on open). Returns whether it was removed. */
export function removeIfEmpty(file: string): boolean {
	try {
		if (statSync(file).size !== 0) return false;
		rmSync(file, { force: true });
		return true;
	} catch {
		return false;
	}
}

/** The latest capture files of `current` that QEMU has written, carried onto `restored`'s
 *  NICs. A first-boot rollback restores the record `add` wrote, which predates the
 *  launch; without this the paths of captures that do exist would be lost. */
export function carryCaptureFiles(restored: NetworkConfig[], current: readonly NetworkConfig[]): NetworkConfig[] {
	return restored.map((net, i) => {
		const file = current[i]?.captureFile;
		if (!net.capture || !file) return net;
		try {
			if (statSync(file).size === 0) return net;
		} catch {
			return net;
		}
		return { ...net, captureFile: file };
	});
}

/** Each NIC's current capture file by port, for `list --json` and the instance. */
export function captureFilesOf(networks: readonly NetworkConfig[]): Record<string, string> {
	const out: Record<string, string> = {};
	networks.forEach((n, i) => {
		if (n.capture && n.captureFile) out[`ether${i + 1}`] = n.captureFile;
	});
	return out;
}

/** Validate either call form of `capture()` into an ordered change list. A port named
 *  twice keeps its last value at its first position, as `link()` does. */
export function normalizeCaptureChanges(
	portOrChanges: string | Readonly<Record<string, CaptureState>>,
	state?: CaptureState,
): CaptureChange[] {
	let entries: Array<[unknown, unknown]>;
	if (typeof portOrChanges === "string") {
		entries = [[portOrChanges, state]];
	} else if (portOrChanges && typeof portOrChanges === "object" && !Array.isArray(portOrChanges)) {
		if (state !== undefined) {
			throw new QuickCHRError("INVALID_ARGUMENT", "capture() takes either (port, state) or one { port: state } object, not both.");
		}
		entries = Object.entries(portOrChanges);
	} else {
		throw new QuickCHRError("INVALID_ARGUMENT", "capture() takes (port, state) or a { port: state } object, e.g. capture(\"ether2\", \"on\").");
	}
	if (entries.length === 0) throw new QuickCHRError("INVALID_ARGUMENT", "capture() was given no ports to switch.");
	const byPort = new Map<string, CaptureState>();
	for (const [rawPort, rawState] of entries) {
		const port = normalizePort(rawPort, "Capture");
		byPort.set(port, normalizeState(rawState, `Capture state for ${port}`));
	}
	return [...byPort].map(([port, s]) => ({ port, state: s }));
}

/** Parse the CLI's repeated `--capture <port>=on|off` values into the batch form. */
export function parseCaptureAssignments(values: readonly string[]): Record<string, CaptureState> {
	const out: Record<string, CaptureState> = {};
	for (const value of values) {
		const eq = value.indexOf("=");
		if (eq < 0 || value.indexOf("=", eq + 1) >= 0) {
			throw new QuickCHRError("INVALID_ARGUMENT", `--capture takes <port>=on|off (e.g. --capture ether2=on), not "${value}".`);
		}
		const port = normalizePort(value.slice(0, eq), "Capture");
		out[port] = normalizeState(value.slice(eq + 1), `Capture state for ${port}`);
	}
	return out;
}

/** Map each change to the NIC's filter. A NIC created without `capture` has no filter,
 *  and one is never added at run time, so it is refused with the way to get one. */
export function resolveCaptureTargets(
	changes: readonly CaptureChange[],
	networks: readonly NetworkConfig[],
	machine: string,
): CaptureTarget[] {
	return changes.map((change) => {
		const index = portIndex(change.port);
		const nic = networks[index];
		if (!nic) {
			const have = networks.length === 0
				? "it has no quickchr NICs"
				: `it has ${networks.length} quickchr NIC${networks.length === 1 ? "" : "s"} (ether1${networks.length > 1 ? `–ether${networks.length}` : ""})`;
			throw new QuickCHRError("INVALID_ARGUMENT", `Machine "${machine}" has no ${change.port}: ${have}.`);
		}
		if (!nic.capture) {
			throw new QuickCHRError(
				"INVALID_ARGUMENT",
				`Machine "${machine}" was created without capture on ${change.port}, so it has no capture filter to switch. ` +
				"Capture is set when a machine is created: remove the machine and create it again with the NIC option " +
				"(--add-network <spec>,capture=off, or capture: { start: \"off\" } in networks), then switch it with --capture.",
			);
		}
		return { ...change, filterId: captureFilterId(nic.id) };
	});
}

/** The HMP command for one target. */
export function captureCommand(target: CaptureTarget): string {
	return `qom-set /objects/${target.filterId} status ${target.state}`;
}

/** `ether2=on, ether3=off` — for messages and the CLI's report. */
export function formatCaptureChanges(changes: readonly CaptureChange[]): string {
	return changes.map((c) => `${c.port}=${c.state}`).join(", ");
}
