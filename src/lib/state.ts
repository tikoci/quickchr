/**
 * Machine state persistence — JSON files in ~/.local/share/quickchr/machines/.
 */

import { appendFileSync, chmodSync, chownSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync, renameSync, rmSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { absoluteEnvPath, isFullyQualifiedPath, userHomeDir } from "./paths.ts";
import type { MachineState, } from "./types.ts";
import { QuickCHRError } from "./types.ts";
import { networkModeToConfigs } from "./network.ts";
import { assertPathSafeName, canonicalName, isPathSafeName } from "./names.ts";
import { pidLiveness } from "./pid.ts";
import { renameWithRetry } from "./rename.ts";
import { deleteInstanceCredentials, getInstanceCredentials, isStoredUser, saveInstanceCredentials, STORED_IN_SECRETS_PASSWORD } from "./credentials.ts";
import { acquireLockNow, type HeldLock, legacyMachineLockPath, machineLockPath } from "./lock.ts";

/** Get the quickchr data directory root. Override with QUICKCHR_DATA_DIR env var.
 *  Always absolute: a relative QUICKCHR_DATA_DIR is refused, and the default comes
 *  from the same home-directory rule as the config dir (#276). */
export function getDataDir(): string {
	const override = process.env.QUICKCHR_DATA_DIR;
	if (override) {
		if (!isFullyQualifiedPath(override)) {
			throw new QuickCHRError(
				"STATE_ERROR",
				`QUICKCHR_DATA_DIR must be an absolute path, got "${override}". ` +
				"A relative data dir would move with the working directory.",
				`Set QUICKCHR_DATA_DIR to an absolute path, e.g. "${resolve(override)}".`,
			);
		}
		return override;
	}
	if (process.platform === "win32") {
		const appData = absoluteEnvPath("LOCALAPPDATA")
			?? join(absoluteEnvPath("USERPROFILE") ?? userHomeDir(), "AppData", "Local");
		return join(appData, "quickchr");
	}
	return join(userHomeDir(), ".local", "share", "quickchr");
}

/** Get the machines directory. */
export function getMachinesDir(): string {
	return join(getDataDir(), "machines");
}

/** One line per successful boot, appended to <dataDir>/boot-log.ndjson — local
 *  boot-history for users ("how slow are my boots") and the durable CI metrics
 *  feed (machine dirs are removed by tests, machine.json alone is not enough). */
export interface BootLogEntry {
	ts: string;
	name: string;
	version: string;
	arch: string;
	accel: string;
	bootMs: number;
	/** Host platform, `process.platform` ("linux" | "darwin" | "win32"). */
	host: string;
}

const BOOT_LOG_MAX_LINES = 1000;
const BOOT_LOG_KEEP_LINES = 500;

/** Path to the boot-history log. */
export function bootLogPath(): string {
	return join(getDataDir(), "boot-log.ndjson");
}

/** Append a boot record; rotates to the newest BOOT_LOG_KEEP_LINES when the
 *  log exceeds BOOT_LOG_MAX_LINES.
 *
 *  Append-first (single appendFileSync call, atomic for one-line writes on
 *  every platform we run on) so concurrent boots — parallel bun test workers
 *  each booting a CHR — never clobber each other's entries in the common path.
 *  Only the rare rotation (once per ~500 boots) does a read-rewrite; an append
 *  racing that millisecond window CAN be lost. Accepted: this is a boot-history
 *  metrics log, not a ledger, and a lockfile is not worth the complexity. */
export function appendBootLog(entry: BootLogEntry): void {
	const path = bootLogPath();
	ensureDir(getDataDir());
	appendFileSync(path, `${JSON.stringify(entry)}\n`);
	const lines = readFileSync(path, "utf-8").split("\n").filter(Boolean);
	if (lines.length > BOOT_LOG_MAX_LINES) {
		writeFileSync(path, `${lines.slice(-BOOT_LOG_KEEP_LINES).join("\n")}\n`);
	}
}

/** Get the cache directory. */
export function getCacheDir(): string {
	return join(getDataDir(), "cache");
}

/** Get a specific machine's directory. */
export function getMachineDir(name: string): string {
	return join(getMachinesDir(), name);
}

/** Get the path to a machine's state file. */
function machineJsonPath(name: string): string {
	return join(getMachineDir(name), "machine.json");
}

/** Ensure a directory exists. */
export function ensureDir(dir: string): void {
	mkdirSync(dir, { recursive: true });
}

/** Test seams for {@link saveMachine}: the Windows rename refusal cannot be produced on
 *  demand (it takes a scanner holding the file), so tests stand in for the platform and
 *  the rename. Callers never pass this. */
export interface SaveMachineIo {
	platform?: NodeJS.Platform;
	rename?: (from: string, to: string) => void;
	sleep?: (ms: number) => void;
}

/** Save machine state to disk.
 *
 *  Written to a temporary file and renamed over `machine.json`, so a reader never sees
 *  a truncated or empty file mid-write — the port allocator would otherwise skip the
 *  machine and hand out ports it holds (#299). Windows refuses the rename while another
 *  process holds the file open without delete sharing (an antivirus or indexer scan,
 *  typically), so a refusal is retried by {@link renameWithRetry} (about 1.6 s). After
 *  that the save fails with `STATE_ERROR` and the previous `machine.json` stays: writing in place
 *  could publish a partial file, and a machine the allocator cannot read is one whose
 *  ports it hands out again (#303 review). */
export function saveMachine(state: MachineState, io: SaveMachineIo = {}): void {
	const platform = io.platform ?? process.platform;
	ensureDir(state.machineDir);
	const target = machineJsonPath(state.name);
	const user = state.user;
	const hasPassword = user !== undefined && !isStoredUser(user);
	const previous = hasPassword ? getInstanceCredentials(state.name) : null;
	const body = JSON.stringify({ ...state, user: user ? { name: user.name, password: STORED_IN_SECRETS_PASSWORD, passwordStored: true } : undefined }, null, "\t") + "\n";
	// A replacement keeps the file's mode and, when
	// root saves a user's machine, its owner — what writing in place used to preserve.
	let existing: { mode: number; uid: number; gid: number } | undefined;
	try {
		const st = statSync(target);
		existing = { mode: st.mode & 0o777, uid: st.uid, gid: st.gid };
	} catch { /* new file */ }
	// Unique per save, created exclusively: two saves in one process (workers share a
	// pid) must not write or rename each other's temp file.
	const tmp = join(state.machineDir, `.machine.json.${process.pid}.${randomUUID()}.tmp`);
	let credentialsWritten = false;
	try {
		if (hasPassword) {
			credentialsWritten = true;
			saveInstanceCredentials(state.name, user.name, user.password);
		}
		writeFileSync(tmp, body, { flag: "wx", ...(existing ? { mode: existing.mode } : {}) });
		// `mode` on create is masked by the umask, so set it outright: a 0660 file saved
		// under umask 077 must stay 0660.
		if (existing) {
			try { chmodSync(tmp, existing.mode); } catch { /* best effort */ }
		}
		if (existing && process.getuid?.() === 0 && existing.uid !== 0) {
			try { chownSync(tmp, existing.uid, existing.gid); } catch { /* best effort */ }
		}
		try {
			renameWithRetry(tmp, target, { platform, ...(io.rename ? { rename: io.rename } : {}), ...(io.sleep ? { sleep: io.sleep } : {}) });
		} catch (err) {
			const code = (err as { code?: string }).code;
			if (platform !== "win32" || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) throw err;
			throw new QuickCHRError(
				"STATE_ERROR",
				`Could not replace ${target} (${code}): another program has it open — an antivirus or indexer scan, typically. The previous state is unchanged; retry the command.`,
			);
		}
	} catch (error) {
		// A failed state commit must not change the credentials of the old record. If
		// restoring them fails too, the commit error is still the one thrown — it says what
		// went wrong — with the failed restore added to it.
		if (credentialsWritten) {
			try {
				if (previous) saveInstanceCredentials(state.name, previous.user, previous.password);
				else deleteInstanceCredentials(state.name);
			} catch (restoreErr) {
				const reason = restoreErr instanceof Error ? restoreErr.message : String(restoreErr);
				const note = ` Restoring the earlier stored login for machine "${state.name}" also failed (${reason}), ` +
					`so the credential store may hold the login this save tried to record; retry the command once the store is fixed.`;
				if (error instanceof Error) error.message += note;
				else throw new QuickCHRError("STATE_ERROR", `${String(error)}.${note}`);
			}
		}
		throw error;
	} finally {
		// Gone after a successful rename; anything else (a failed write, a refused rename)
		// must not leave a temp file behind.
		try { rmSync(tmp, { force: true }); } catch { /* best effort */ }
	}
}

/** Record that a machine's QEMU is gone: status `stopped`, no pid, not frozen or paused.
 *
 *  Takes the machine lock without waiting, then re-reads `machine.json` and changes only
 *  those fields, so a status refresh cannot write back stale config over a change made
 *  meanwhile — a receive slot added by `set --receive` while `list` was running, for one
 *  (#299). Every writer of a live record (`set --receive`, `start`, `stop`, …) holds that
 *  lock, so while it is held the refresh skips the write: the holder saves its own state,
 *  and the next refresh retries. The caller's object gets those fields either way. */
export function markMachineStopped(state: MachineState): void {
	state.status = "stopped";
	state.pid = undefined;
	state.frozen = undefined;
	state.paused = undefined;
	let lock: HeldLock;
	try {
		lock = acquireLockNow(machineLockPath(state.machineDir), "status", {
			legacyPath: legacyMachineLockPath(state.machineDir),
			subject: `Machine "${state.name}"`,
		});
	} catch {
		return;
	}
	try {
		const current = loadMachine(state.name);
		if (!current) return;
		if (current.status === "running" && current.pid && pidLiveness(current.pid) !== "dead") return;
		current.status = "stopped";
		current.pid = undefined;
		current.frozen = undefined;
		current.paused = undefined;
		// Best effort: the caller already has the computed status, and a save refused
		// (a scanner holding the file on Windows, a read-only directory) must not fail
		// `list()`/`get()`. The next refresh tries again.
		try { saveMachine(current); } catch { /* best effort */ }
	} finally {
		releaseStatusLock(lock);
	}
}

/** Release a status-refresh lock without letting a failure escape `list()`/`get()`.
 *  The release appends a marker, which can fail (a full disk); it is retried once, and
 *  if it still fails the holder record names this pid until the process exits — the
 *  lock module treats a dead pid's lock as free. */
function releaseStatusLock(lock: HeldLock): void {
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			lock.release();
			return;
		} catch { /* retry once */ }
	}
}

/** The fields every caller dereferences without guarding, with the `typeof` each must
 *  answer. Deliberately not a schema: it is the set that turns a bad file into a crash
 *  somewhere else, which is the thing being prevented. `cpu`/`mem` are absent because a
 *  missing one prints oddly rather than throwing, and a narrow check cannot wrongly
 *  condemn a machine that works today. `networks` is absent because `loadMachine()`
 *  migrates it just below.
 *
 *  Every field listed here has been required on `MachineState` since the commit that
 *  introduced it (5cfe052), so no `machine.json` any version of quickchr wrote can be
 *  condemned by this check — which is the thing that would make it worse than the bug
 *  it fixes. */
const REQUIRED_STATE_FIELDS: ReadonlyArray<[keyof MachineState, "string" | "number" | "object"]> = [
	["name", "string"],
	["version", "string"],
	["arch", "string"],
	["status", "string"],
	["machineDir", "string"],
	["portBase", "number"],
	["ports", "object"],
	["packages", "object"],
];

/** Why `parsed` is not usable as a `MachineState`, or `undefined` when it is.
 *
 *  Parsing successfully is not the same as being state. `{"name":"lab"}` parses, and
 *  `JSON.parse` is happy with `null` and `[]` too; casting any of them to `MachineState`
 *  only moves the failure — `{"name":"lab"}` reached `formatPorts(m.ports)` and aborted
 *  `quickchr list` exactly as an unparseable file used to (#165). */
function stateShapeProblem(parsed: unknown): string | undefined {
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		return "not a JSON object";
	}
	const record = parsed as Record<string, unknown>;
	const bad = REQUIRED_STATE_FIELDS
		.filter(([key, kind]) => typeof record[key] !== kind || record[key] === null)
		.map(([key]) => key);
	return bad.length > 0 ? `missing or invalid: ${bad.join(", ")}` : undefined;
}

/** Load machine state from disk. Returns undefined if not found.
 *
 *  Throws `STATE_ERROR` when the file is there but unusable. A targeted lookup by name
 *  has to fail: the caller named *this* machine, and answering `undefined` would report
 *  a machine that exists on disk as one that never did. `loadAllMachines()` is the
 *  enumeration and takes the other policy — see `tryLoadMachine()` (#165). */
export function loadMachine(name: string): MachineState | undefined {
	const path = machineJsonPath(name);
	if (!existsSync(path)) return undefined;
	let state: MachineState;
	try {
		state = JSON.parse(readFileSync(path, "utf-8")) as MachineState;
	} catch (e) {
		throw new QuickCHRError(
			"STATE_ERROR",
			`Machine "${name}" has an unreadable machine.json (${e instanceof Error ? e.message : String(e)})`,
			`Inspect ${path}, or clear the machine with 'quickchr remove ${name}'`,
		);
	}
	const shapeProblem = stateShapeProblem(state);
	if (shapeProblem) {
		throw new QuickCHRError(
			"STATE_ERROR",
			`Machine "${name}" has an unreadable machine.json (${shapeProblem})`,
			`Inspect ${path}, or clear the machine with 'quickchr remove ${name}'`,
		);
	}
	// Older records used the display string as an implicit marker. Only decoding
	// old records interprets it; new input may use that exact string as its password.
	if (state.user?.password === STORED_IN_SECRETS_PASSWORD && state.user.passwordStored === undefined) {
		state.user.passwordStored = true;
	}
	// Migrate legacy `network` field → `networks` array
	if (!state.networks && (state as unknown as Record<string, unknown>).network) {
		const legacy = (state as unknown as Record<string, unknown>).network as MachineState["networks"][0]["specifier"] | "user" | "vmnet-shared" | { type: "vmnet-bridge"; iface: string };
		state.networks = networkModeToConfigs(legacy as Parameters<typeof networkModeToConfigs>[0]);
	} else if (!state.networks) {
		state.networks = [{ specifier: "user", id: "net0" }];
	}
	return state;
}

/** The three things a machine directory can turn out to be.
 *
 *  `loadMachine()` collapses `missing` and `unreadable` into "undefined or throw", which
 *  is the right contract for a lookup and the wrong one for an enumeration. This keeps
 *  them apart so each caller can pick (#165). Internal for now: promoting it to public
 *  API is a rename if #58 lands. */
type MachineLoad =
	| { status: "ok"; state: MachineState }
	| { status: "missing" }
	| { status: "unreadable"; error: string };

/** `loadMachine()` without the throw. */
function tryLoadMachine(name: string): MachineLoad {
	try {
		const state = loadMachine(name);
		return state ? { status: "ok", state } : { status: "missing" };
	} catch (e) {
		return { status: "unreadable", error: e instanceof Error ? e.message : String(e) };
	}
}

/** Load all machine states, skipping directories with no usable `machine.json`.
 *
 *  An enumeration is best-effort across many: one corrupt file used to abort the whole
 *  listing, which loses the state of every healthy machine as well. Nothing is hidden by
 *  the skip — `listUnreadableMachines()` names what was left out, and `quickchr list`
 *  shows it as a row (#165). */
export function loadAllMachines(): MachineState[] {
	const dir = getMachinesDir();
	if (!existsSync(dir)) return [];

	const entries = readdirSync(dir, { withFileTypes: true });
	const machines: MachineState[] = [];

	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const loaded = tryLoadMachine(entry.name);
		if (loaded.status === "ok") machines.push(loaded.state);
	}

	return machines;
}

/** Every machine directory whose `machine.json` exists but cannot be read.
 *
 *  Distinct from `listOrphanMachineDirs()`, which also counts a directory with no
 *  `machine.json` at all — a create that never finished. This one is a machine that did
 *  exist and whose state went bad, so it still holds a disk image worth naming. */
export function listUnreadableMachines(): Array<{ name: string; error: string }> {
	const out: Array<{ name: string; error: string }> = [];
	for (const name of listMachineNames()) {
		const loaded = tryLoadMachine(name);
		if (loaded.status === "unreadable") out.push({ name, error: loaded.error });
	}
	return out;
}

/** Get all existing machine names. */
export function listMachineNames(): string[] {
	const dir = getMachinesDir();
	if (!existsSync(dir)) return [];
	return readdirSync(dir, { withFileTypes: true })
		.filter((e) => e.isDirectory())
		.map((e) => e.name);
}

/** The on-disk spelling of the machine called `name`, ignoring case (#417): `lab` finds a
 *  saved `Lab` on every OS. `name` as given when no machine matches. Throws `STATE_ERROR`
 *  when two machine directories differ only in case and neither is spelled exactly `name`
 *  (see {@link canonicalName}). Every public entry point that takes a machine name resolves
 *  it here first, so the rest of quickchr sees one spelling. */
export function resolveMachineName(name: string): string {
	let names: string[];
	try {
		names = listMachineNames();
	} catch {
		// No permission to list the machines directory (search-only): the exact spelling
		// still opens, as it did before names were resolved.
		return name;
	}
	return canonicalName(name, names, "machine");
}

/** True when `name` has a machine directory but no readable `machine.json` — a create
 *  that did not finish. `list` cannot show it and `start` cannot boot it, but
 *  `listMachineNames()` (directory-based) still counts it, so it blocks re-add (#155). */
export function isOrphanMachineDir(name: string): boolean {
	// A traversal name resolves to a directory that exists and holds no machine.json —
	// the data dir itself, for ".." — so the path check has to come first or the
	// predicate answers "orphan" about something that is not a machine directory.
	if (!isPathSafeName(name)) return false;
	const dir = getMachineDir(name);
	if (!existsSync(dir)) return false;
	return !isReadableMachine(name);
}

/** Every machine directory with no readable `machine.json`. */
export function listOrphanMachineDirs(): string[] {
	return listMachineNames().filter((name) => !isReadableMachine(name));
}

/** A truncated or corrupt `machine.json` is as unusable as a missing one, and both make
 *  the directory an orphan. */
function isReadableMachine(name: string): boolean {
	return tryLoadMachine(name).status === "ok";
}

/** Every port block existing machines hold: each one's own and its extra blocks (#407). */
export function getUsedPortBases(): number[] {
	return loadAllMachines().flatMap((m) => [m.portBase, ...(m.extraPortBases ?? [])]);
}

/** Every NIC MAC currently assigned across all machines.
 *  Passed to `assignMacs()` so a new machine cannot be handed an address another
 *  machine already presents on a shared L2 segment (#154). */
export function getUsedMacs(): Set<string> {
	const macs = new Set<string>();
	for (const m of loadAllMachines()) {
		for (const n of m.networks ?? []) {
			if (n.mac) macs.add(n.mac);
		}
	}
	return macs;
}

/** Delete a machine and all its files. */
export function removeMachine(name: string): void {
	// This is an `rmSync(..., { recursive: true })`; the name must never be able to
	// point outside machines/<name>/.
	assertPathSafeName(name, "machine");
	const dir = getMachineDir(name);
	if (!existsSync(dir)) {
		throw new QuickCHRError("MACHINE_NOT_FOUND", `Machine "${name}" not found`);
	}
	// Out of `machines/` in one step, then deleted. A recursive delete in place removes
	// entries one by one, so there is a window where the machine lock (`.lock/`, inside
	// the directory) is gone while the directory is not, and a waiter or a same-named
	// create could take a fresh lock in a directory that is being deleted. After the
	// rename the name is simply free.
	//
	// There is no in-place fallback, because it would reopen exactly that window. A
	// rename can fail briefly while a scanner or indexer holds a handle (Windows refuses
	// to rename a directory with one open), so it is retried. If it still fails, the
	// directory is left alone and the failure is reported.
	const trashDir = join(getDataDir(), ".removing");
	const trash = join(trashDir, `${name}.${process.pid}.${crypto.randomUUID()}`);
	ensureDir(trashDir);
	sweepAbandonedRemovals(trashDir);
	for (let attempt = 1; ; attempt++) {
		try {
			renameSync(dir, trash);
			break;
		} catch (e) {
			if (attempt >= REMOVE_RENAME_ATTEMPTS) {
				throw new QuickCHRError(
					"STATE_ERROR",
					`Could not remove machine "${name}": moving ${dir} aside failed (${(e as Error).message}). ` +
					`The directory was left in place — close anything using it and run 'quickchr remove ${name}' again.`,
				);
			}
			Bun.sleepSync(REMOVE_RENAME_RETRY_MS);
		}
	}
	// The name is already free, so a failed delete does not fail the removal. The
	// files stay under `.removing/` and the next removal sweeps them.
	try {
		rmSync(trash, { recursive: true, force: true });
	} catch (e) {
		console.warn(`Warning: machine "${name}" is removed, but deleting its files at ${trash} failed (${(e as Error).message}). The next 'quickchr remove' retries it, or delete that directory by hand.`);
	}
}

/** Delete what earlier removals moved aside and did not finish deleting: a delete that
 *  failed, or a process that stopped after its rename. Each entry is
 *  `<name>.<pid>.<uuid>`. One whose pid is alive in another process is still being
 *  deleted, so it is left alone. Best effort: a failure here never fails a removal. */
function sweepAbandonedRemovals(trashDir: string): void {
	let entries: string[];
	try { entries = readdirSync(trashDir); } catch { return; }
	for (const entry of entries) {
		const pid = Number(entry.split(".").at(-2));
		if (!Number.isInteger(pid) || pid <= 0) continue;
		// Still being deleted by that process (possibly another user's).
		if (pid !== process.pid && pidLiveness(pid) !== "dead") continue;
		try { rmSync(join(trashDir, entry), { recursive: true, force: true }); } catch { /* next time */ }
	}
}

/** How long `removeMachine()` keeps trying to move a directory aside: about 2 s in
 *  all, enough for a scanner to let go of a handle. */
const REMOVE_RENAME_ATTEMPTS = 10;
const REMOVE_RENAME_RETRY_MS = 200;

/** Update the status of a machine. */
export function updateMachineStatus(
	name: string,
	status: MachineState["status"],
	pid?: number,
): void {
	const state = loadMachine(name);
	if (!state) {
		throw new QuickCHRError("MACHINE_NOT_FOUND", `Machine "${name}" not found`);
	}
	state.status = status;
	state.pid = pid;
	if (status === "running") {
		state.lastStartedAt = new Date().toISOString();
	}
	saveMachine(state);
}

/** Check if a machine is actually still running (verify PID). A QEMU owned by another
 *  user counts as running: see `isMachineForeign()`. */
export function isMachineRunning(state: MachineState): boolean {
	if (state.status !== "running" || !state.pid) return false;
	return pidLiveness(state.pid) !== "dead";
}

/** True when the machine's QEMU is alive but owned by another user (typically root,
 *  after `sudo quickchr start` for native vmnet), so this process cannot signal it. */
export function isMachineForeign(state: MachineState): boolean {
	if (state.status !== "running" || !state.pid) return false;
	return pidLiveness(state.pid) === "foreign";
}

/** Refresh status for all machines (check PIDs). */
export function refreshAllStatuses(): MachineState[] {
	const machines = loadAllMachines();
	for (const m of machines) {
		if (m.status === "running" && !isMachineRunning(m)) markMachineStopped(m);
	}
	return machines;
}

/** Prune old cached images older than the given number of days. */
export function pruneCache(maxAgeDays: number = 30): number {
	const cacheDir = getCacheDir();
	if (!existsSync(cacheDir)) return 0;

	const now = Date.now();
	const maxAgeMs = maxAgeDays * 24 * 60 * 60 * 1000;
	let removed = 0;

	const entries = readdirSync(cacheDir);
	for (const entry of entries) {
		const fullPath = join(cacheDir, entry);
		try {
			const stat = statSync(fullPath);
			if (now - stat.mtimeMs > maxAgeMs) {
				rmSync(fullPath);
				removed++;
			}
		} catch { /* skip */ }
	}

	return removed;
}

/** Logical size of a file, or of everything under a directory. */
export function directorySize(path: string): number {
	if (!existsSync(path)) return 0;

	const stat = lstatSync(path);
	if (!stat.isDirectory()) {
		return stat.size;
	}

	let total = 0;
	for (const entry of readdirSync(path, { withFileTypes: true })) {
		const fullPath = join(path, entry.name);
		if (entry.isDirectory()) {
			total += directorySize(fullPath);
		} else {
			try {
				total += lstatSync(fullPath).size;
			} catch {
				// Skip entries that can't be stat'd (e.g. Windows named pipes throw EACCES)
			}
		}
	}
	return total;
}
