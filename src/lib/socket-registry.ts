/**
 * Named socket registry — persistent named L2 links between CHR instances.
 * Socket entries are stored as JSON files in ~/.local/share/quickchr/networks/.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, readdirSync, openSync, closeSync, writeSync, renameSync, statSync, lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { QuickCHRError } from "./types.ts";
import { getDataDir, getMachineDir, isOrphanMachineDir, listMachineNames } from "./state.ts";
import { pidLiveness } from "./pid.ts";
import { assertValidResourceName, assertPathSafeName, canonicalName, caseCollisions, isPathSafeName } from "./names.ts";

/** Transport a named socket uses to carry guest frames.
 *
 *  - `dgram` — a pair of unix datagram sockets (QEMU >= 7.2). No ports, no UDP
 *    syscalls, and **either end may start first**. Two members. POSIX only:
 *    Windows' AF_UNIX has no SOCK_DGRAM.
 *  - `listen-connect` — a TCP pair on loopback. Two members; the first to join takes
 *    the listening slot and keeps it. On QEMU 8.0+ the connector retries (`-netdev
 *    stream` with a reconnect option, #356), so either end may start first and a
 *    restarted listener gets its peer back. On QEMU 7.2, or a version quickchr can't
 *    read, it is the legacy `socket` pair: the listener starts first thereafter, and
 *    a listener that restarts strands its connector. The Windows default.
 *  - `mcast` — UDP multicast, the only N-way segment. Works on Linux only: refused
 *    on Windows before spawn (QEMU cannot open it there), and broken on macOS and in
 *    sandboxes that block UDP, where it fails *silently* (see DESIGN.md).
 */
export type SocketMode = "mcast" | "listen-connect" | "dgram";

/** Every transport a named socket can be created with. The runtime list behind
 *  {@link SocketMode}: a JavaScript caller is not held to the type, so creation checks
 *  against this rather than trusting it. */
export const SOCKET_MODES: readonly SocketMode[] = ["dgram", "listen-connect", "mcast"];

/** Options for {@link createNamedSocket} — the same three the CLI's
 *  `networks sockets create` takes (`--mode`, `--port`, `--group`).
 *
 *  Every field is optional, and one that cannot apply to the resolved mode is an error
 *  rather than a silently dropped option. */
export interface NamedSocketOptions {
	/** Transport. Omitted: the platform default ({@link defaultSocketMode}) — `dgram`,
	 *  or `listen-connect` on Windows. The resolved mode is persisted with the link and
	 *  never re-derived. */
	mode?: SocketMode | undefined;
	/** Host port, an integer 1–65535, for `listen-connect` and `mcast`. Omitted: the next
	 *  free one from 4000. An error on `dgram`, which uses no port. */
	port?: number | undefined;
	/** IPv4 multicast group for `mcast` (default `230.0.0.1`). An error on any other mode. */
	mcastGroup?: string | undefined;
}

/** A named socket as the registry records it.
 *
 *  Descriptive, not a handle: the lookup and create functions return a copy, so
 *  changing one changes nothing in the registry. */
export interface SocketEntry {
	name: string;
	mode: SocketMode;
	mcastGroup?: string | undefined;
	/** Host port for `listen-connect` and `mcast`. Absent on a `dgram` link, which
	 *  addresses its ends by filesystem path and uses no port at all — carrying a
	 *  number there would be a field that looks meaningful and is not. */
	port?: number | undefined;
	createdAt: string;
	/** Machines that currently reference this socket. */
	members: string[];
	/** Slot occupancy for the two-member modes: index is the endpoint, value is the
	 *  machine holding it or `null` when free.
	 *
	 *  Slot 0 is the listener (`listen-connect`) or endpoint A (`dgram`). The role has
	 *  to be *persisted* rather than derived from `members.length`, which is what made
	 *  `listen-connect` a dead link for its whole life: `registerSocketMembers()` runs
	 *  before `resolveAllNetworks()`, so the starting machine had always added itself
	 *  by the time the resolver asked whether it was first, and every member resolved
	 *  to `connect=`. Nobody ever listened. */
	endpoints?: (string | null)[] | undefined;
	/** Who owns the link. `true`: `start()` created it for an unknown `socket::<name>`,
	 *  and it goes with its last member. `false`: created explicitly (the CLI's
	 *  `networks sockets create`, or {@link createNamedSocket}) and kept until its owner
	 *  removes it. */
	autoCreated: boolean;
}

const DEFAULT_START_PORT = 4000;
const MAX_PORT = 65535;
const DEFAULT_MCAST_GROUP = "230.0.0.1";

/** The range automatic allocation hands ports from. Explicit ports may sit outside it. */
let allocRange = { first: DEFAULT_START_PORT, last: MAX_PORT };

/** Test seam: narrow the automatic-allocation range, so filling it takes a handful of
 *  entries instead of sixty thousand file writes (#454). No arguments restores 4000–65535. */
export function _setAllocatorPortRange(first?: number, last?: number): void {
	allocRange = { first: first ?? DEFAULT_START_PORT, last: last ?? MAX_PORT };
}

/** Longest `dgram` endpoint path QEMU accepts. `sun_path` is 104 bytes on macOS (108 on
 *  Linux) and QEMU's dgram netdev keeps one for the terminating NUL: a 104-byte
 *  `local.path` or `remote.path` fails at spawn with `UNIX socket path '...' is too long`,
 *  and 103 binds (QEMU 11.1.1, macOS; #454). The macOS figure is used everywhere, which
 *  refuses a few lengths Linux would take. Checked at create so the error names the data
 *  dir instead of arriving as a QEMU spawn failure. */
const DGRAM_PATH_MAX = 103;

/** The transport a named socket gets when the caller does not name one.
 *
 *  `dgram` everywhere it exists, because it is the only one of the three with no
 *  start-ordering constraint, no host port and no UDP syscall. Windows has no
 *  AF_UNIX datagram socket, so it falls back to the TCP pair. The resolved value is
 *  persisted at creation, never re-derived: a `networks/<name>.json` states the
 *  transport it was made with, so one specifier never silently means two things. */
export function defaultSocketMode(platform: NodeJS.Platform = process.platform): SocketMode {
	return platform === "win32" ? "listen-connect" : "dgram";
}

/** Why UDP multicast is refused on Windows, said the same way by every refusal (#344).
 *  QEMU's `net_socket_mcast_create()` binds its socket to the group address, which
 *  Winsock refuses, so QEMU exits at startup (`can't bind ip=<group> to socket`;
 *  windows-latest, QEMU 11.1.0, #338's lab). */
export const MCAST_WINDOWS_REASON =
	"QEMU cannot open UDP multicast on Windows: it binds the socket to the multicast group address, and Winsock refuses that bind. UDP multicast works on Linux only.";

let mcastPlatformOverride: NodeJS.Platform | undefined;

/** The host OS the mcast refusals check where no resolution context carries one:
 *  creating a link, adding a machine, and QEMU's fallback netdev path. */
export function mcastHostPlatform(): NodeJS.Platform {
	return mcastPlatformOverride ?? process.platform;
}

/** Test seam: pretend the host is `platform` for the mcast refusals only (`undefined`
 *  restores the real one). The unit preload pins it to Linux so fixtures that create
 *  mcast links run on the Windows job; tests of the refusal set `win32` themselves. */
export function _setMcastHostPlatform(platform: NodeJS.Platform | undefined): void {
	mcastPlatformOverride = platform;
}

// In-memory write-through cache — works around Bun Windows FS caching bugs
// where writeFileSync followed by immediate readdirSync/readFileSync returns stale data.
// Uses a Map for well-defined semantics on every Bun platform; the previous plain-
// object + `in`-operator approach silently failed on windows-latest under Bun (CI #1).
const _cache: Map<string, SocketEntry> = new Map();

/** When this process last wrote each entry, and into which registry directory, for
 *  {@link recentOwnWrite}. A library caller can switch `QUICKCHR_DATA_DIR` between calls,
 *  and a write to one tree must not show up in another's lookups. */
const _writtenAt: Map<string, { at: number; dir: string }> = new Map();

/** How long after this process writes an entry its own copy outranks the disk.
 *
 *  The cache answers Bun-on-Windows reads that return stale data *immediately* after a
 *  write. Trusting it beyond that is wrong in the other direction: a link another process
 *  removes or changes stays visible here for the life of this process — a long-lived
 *  library caller saw a removed link listed, and a second `removeNamedSocket()` agree it
 *  was gone. So lookups read the disk, and fall back to the cache only for an entry this
 *  process wrote within this window — on Windows only. POSIX reads its own writes, so
 *  there the disk always wins. On Windows a link another process removes within a second
 *  of this one writing it can still be seen here for the rest of that second. */
let OWN_WRITE_GRACE_MS = process.platform === "win32" ? 1_000 : 0;

/** Override the own-write grace window, so the Windows-only cache paths run in tests on
 *  every host. `undefined` restores the platform's default. Exported for tests only. */
export function _setOwnWriteGraceMs(ms: number | undefined): void {
	OWN_WRITE_GRACE_MS = ms ?? (process.platform === "win32" ? 1_000 : 0);
}

/** This process's own copy of an entry it wrote moments ago, else `undefined`. */
function recentOwnWrite(name: string): SocketEntry | undefined {
	const written = _writtenAt.get(name);
	if (written === undefined || OWN_WRITE_GRACE_MS === 0 || Date.now() - written.at > OWN_WRITE_GRACE_MS) return undefined;
	if (written.dir !== registryDirPath()) return undefined;
	return _cache.get(name);
}

/** Put a copy read from disk in the cache. A recent own write to this registry directory
 *  stays instead: on Windows the read may be stale, and its marker vouches for the copy
 *  this process wrote, not for the read (#417 review). The caller still gets the read. A
 *  locked read-modify-write works from the disk, and its save replaces both. A marker from
 *  another registry directory goes with the copy it vouched for, so
 *  {@link recentOwnWrite} never returns this directory's entry as that one's. */
function cacheRead(name: string, entry: SocketEntry | undefined): void {
	if (recentOwnWrite(name)) return;
	_writtenAt.delete(name);
	if (entry) _cache.set(name, entry);
	else _cache.delete(name);
}

/** Reset in-memory socket cache. Exported for test cleanup only. */
export function _resetSocketCache(): void {
	_cache.clear();
	_writtenAt.clear();
}

export function getSocketRegistryDir(): string {
	const dir = registryDirPath();
	mkdirSync(dir, { recursive: true });
	return dir;
}

/** The registry directory's path, without creating it. Reads go through this, so a
 *  lookup — or a request refused after one, such as an mcast NIC on Windows (#344) —
 *  leaves the data dir untouched; the two writers (the entry lock and saveEntry())
 *  create the directory themselves. */
function registryDirPath(): string {
	return join(getDataDir(), "networks");
}

function socketPath(name: string): string {
	// The single place a name becomes a path, so the traversal guard lives here
	// rather than at each caller: `networks sockets remove ../victim` used to delete
	// <dataDir>/victim.json, and a longer prefix reached outside the data dir entirely.
	// createNamedSocket() applies the stricter creation rules on top of this.
	assertPathSafeName(name, "named socket");
	return join(registryDirPath(), `${name}.json`);
}

/** Normalize an entry loaded from disk: defaults missing fields for backward compat. */
function normalizeEntry(raw: Partial<SocketEntry> & { name: string; mode: SocketEntry["mode"]; createdAt: string }): SocketEntry {
	return {
		name: raw.name,
		mode: raw.mode,
		mcastGroup: raw.mcastGroup,
		port: raw.port,
		createdAt: raw.createdAt,
		members: Array.isArray(raw.members) ? [...raw.members] : [],
		// Entries written before slots existed have no `endpoints`. `mcast` never has
		// them; a pair link needs them, or every member resolves to "holds no endpoint"
		// and the link cannot start at all. `listen-connect` was reachable from the
		// library API before the CLI could spell it, so such entries can exist. Seeded
		// empty rather than from `members`, which is live membership and can be stale
		// after a crash — the machines reclaim their ends on the next start.
		endpoints: Array.isArray(raw.endpoints)
			? [...raw.endpoints]
			: raw.mode === "mcast" ? undefined : [null, null],
		autoCreated: typeof raw.autoCreated === "boolean" ? raw.autoCreated : false,
	};
}

/** A caller's copy of an entry. The cache hands out the object it holds, and the public
 *  lookups are on the package root, so returning it would let a caller's
 *  `entry.members.push(...)` rewrite what every later lookup in this process sees. */
function copyEntry(entry: SocketEntry): SocketEntry {
	return {
		...entry,
		members: [...entry.members],
		endpoints: entry.endpoints ? [...entry.endpoints] : undefined,
	};
}

/** Write the entry so a concurrent reader never sees a half-written file.
 *
 *  `writeFileSync` truncates and then fills, so another process reading in that window
 *  gets invalid JSON and `getNamedSocket()` reports the socket as missing. Two starts
 *  racing to join one link hit it — observed on 3 of 12 rounds of a two-process
 *  repro. Write-then-rename makes the swap atomic. */
function saveEntry(entry: SocketEntry): void {
	const target = socketPath(entry.name);
	mkdirSync(registryDirPath(), { recursive: true });
	const tmp = `${target}.${process.pid}.tmp`;
	writeFileSync(tmp, JSON.stringify(entry, null, "\t") + "\n");
	renameSync(tmp, target);
	_cache.set(entry.name, entry);
	_writtenAt.set(entry.name, { at: Date.now(), dir: registryDirPath() });
}

/** How long to wait for another process to finish its read-modify-write. The critical
 *  section is one small file write, so this is many orders of magnitude of headroom;
 *  it exists so a crashed holder cannot wedge a start forever. */
const LOCK_TIMEOUT_MS = 5_000;

/** Serialize a read-modify-write of one registry entry across processes.
 *
 *  `addSocketMember()` reads the entry, picks a free slot and writes it back. Two
 *  machines joining one link concurrently both read `[null, null]`, both take slot 0,
 *  and the second write wins — so both QEMUs are handed the same `local.path`, and on
 *  a `dgram` link the second silently unlinks the first's socket and steals the link.
 *  A two-process repro lost an endpoint on 12 of 12 rounds.
 *
 *  `quickchr start a & quickchr start b &` is the shape that hits this, and it is
 *  exactly how the field report drove its multi-CHR lab. The per-machine lock
 *  cannot help: the two contenders are different machines. */
const _heldLocks = new Set<string>();

/** How long a lock file may be unreadable before it counts as abandoned.
 *
 *  A holder creates the file and writes its pid in two syscalls, so there is a window
 *  where the file exists and is empty. Deleting on first sight of an empty file takes
 *  the lock away from a live holder, and then two processes both believe they hold it
 *  — which is how three concurrent joiners all reported success while only two held an
 *  endpoint. The window is microseconds; a crashed holder is still reclaimed. */
const LOCK_STALE_GRACE_MS = 500;

/** The lock file for link `name`, keyed by its case-folded spelling (#417): `Sw` and `sw`
 *  are one link, so a create or a first join of either spelling must wait for the other,
 *  or both would write a record. */
function entryLockPath(name: string): string {
	assertPathSafeName(name, "named socket");
	return join(registryDirPath(), `${name.toLowerCase()}.json.lock`);
}

function withEntryLock<T>(name: string, fn: () => T): T {
	const lockPath = entryLockPath(name);
	// Reentrant within a process: removeSocketMember() deletes an exhausted
	// auto-created link through removeNamedSocket(), which takes the same lock.
	if (_heldLocks.has(lockPath)) return fn();
	mkdirSync(registryDirPath(), { recursive: true });

	const deadline = Date.now() + LOCK_TIMEOUT_MS;
	let unreadableSince: number | undefined;
	let held = false;

	while (!held) {
		// Checked here, not only on the live-owner path: a lock another process keeps
		// recreating would otherwise reset the grace timer forever and never time out.
		if (Date.now() > deadline) {
			throw new QuickCHRError(
				"STATE_ERROR",
				`Timed out after ${LOCK_TIMEOUT_MS}ms waiting for the registry lock on named socket "${name}".`,
			);
		}
		try {
			const fd = openSync(lockPath, "wx"); // O_CREAT | O_EXCL — atomic
			writeSync(fd, String(process.pid));
			closeSync(fd);
			held = true;
			_heldLocks.add(lockPath);
			break;
		} catch { /* someone else holds it */ }

		// A holder that died mid-write would otherwise wedge every later start.
		let ownerPid = Number.NaN;
		try { ownerPid = Number.parseInt(readFileSync(lockPath, "utf-8").trim(), 10); } catch { /* unreadable */ }

		if (!Number.isFinite(ownerPid) || ownerPid <= 0) {
			// Empty or gone: either the holder has not written its pid yet, or it
			// released between our open and our read. Give it the grace period before
			// concluding anything, rather than deleting a lock someone else holds.
			unreadableSince ??= Date.now();
			if (Date.now() - unreadableSince > LOCK_STALE_GRACE_MS) {
				try { rmSync(lockPath, { force: true }); } catch { /* another waiter got there first */ }
				unreadableSince = undefined;
			}
			Bun.sleepSync(5);
			continue;
		}
		unreadableSince = undefined;

		if (pidLiveness(ownerPid) === "dead") {
			try { rmSync(lockPath, { force: true }); } catch { /* another waiter got there first */ }
			continue;
		}

		Bun.sleepSync(10);
	}

	try {
		return fn();
	} finally {
		_heldLocks.delete(lockPath);
		try { rmSync(lockPath, { force: true }); } catch { /* best effort */ }
	}
}

/** Lock name for the registry-wide lock. Deliberately not a legal socket name:
 *  `assertPathSafeName` accepts it as a path segment, while `assertValidResourceName`
 *  rejects a leading dot for a real socket, so it can never collide with one. Its lock
 *  file does not end in `.json`, so `listNamedSockets()` never sees it either. */
const REGISTRY_LOCK_NAME = ".registry";

/** Serialize work that reads or writes the registry as a whole, rather than one entry.
 *
 *  Automatic port allocation is `max(existing ports) + 1`, which reads every entry —
 *  so the per-entry lock does not help when the contenders are *different* names. Three
 *  processes creating three `mcast` links at once all read an empty registry and all
 *  take 4000, silently collapsing three segments into one shared group. A repro hit
 *  that on 15 of 15 rounds.
 *
 *  Always taken *inside* `withEntryLock()`, never the other way round, so the lock
 *  order is fixed and two holders cannot deadlock. */
function withRegistryLock<T>(fn: () => T): T {
	return withEntryLock(REGISTRY_LOCK_NAME, fn);
}

/** The on-disk spelling of the link called `name`, ignoring case (#417): `socket::LAB`
 *  finds `lab.json` on every OS, as machine names do (`resolveMachineName()`). `name` as
 *  given when no link matches, or when the registry can't be listed (the lookup that
 *  follows reports that). Throws `STATE_ERROR` when two registry files differ only in case
 *  and neither is spelled exactly `name`. Every exported call that takes a link name
 *  resolves it first, so locks, reads, writes and endpoint paths all use one spelling. */
export function resolveSocketName(name: string): string {
	if (typeof name !== "string") return name;
	let files: string[];
	try {
		files = readdirSync(registryDirPath());
	} catch {
		return name;
	}
	const names = files.filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -".json".length));
	// On Windows a scan can miss a file this process wrote moments ago. Skipped where there
	// is no grace window: a long-lived process has written every link it ever made.
	if (OWN_WRITE_GRACE_MS > 0) {
		const listed = new Set(names);
		for (const own of _writtenAt.keys()) if (!listed.has(own) && recentOwnWrite(own)) names.push(own);
	}
	return canonicalName(name, names, "named socket");
}

/** Whether two spellings name one link (#417). Spellings that differ only in case are one
 *  link while the registry holds at most one file spelled that way. A case-sensitive
 *  filesystem can keep two legacy links, `Sw` and `sw`: then each is reached only by its
 *  exact spelling, and any other spelling is ambiguous (`resolveSocketName()` refuses it),
 *  so it is no match. A registry that exists but can't be listed can't tell, so only an
 *  exact spelling matches. Read-only. */
export function sameSocketLink(a: string, b: string): boolean {
	if (a === b) return true;
	const folded = a.toLowerCase();
	if (folded !== b.toLowerCase()) return false;
	let files: string[];
	try {
		files = readdirSync(registryDirPath());
	} catch (e) {
		// No registry yet holds no links, so nothing to tell apart.
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return true;
		return false;
	}
	return files.filter((f) => f.endsWith(".json") && f.slice(0, -".json".length).toLowerCase() === folded).length <= 1;
}

/** Registry files whose link names differ only in case, for `doctor` (#417). Only a
 *  case-sensitive filesystem can hold them. Read-only; empty when the registry can't be
 *  listed (`findSocketRegistryProblems()` reports that). */
export function socketNameCaseCollisions(): string[][] {
	try {
		const names = readdirSync(registryDirPath()).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -".json".length));
		return caseCollisions(names);
	} catch {
		return [];
	}
}

/** Read an entry straight from disk, bypassing the in-memory cache.
 *
 *  The cache is a write-through workaround for Bun's Windows FS caching, and it is
 *  correct within one process — but under `withEntryLock()` the file may have been
 *  changed by *another* process since we last read it, so a cached copy is exactly
 *  the wrong thing to modify. */
function reloadEntry(name: string): SocketEntry | undefined {
	const read = readEntry(name);
	if (read && "problem" in read) throw unreadableEntriesError([read]);
	return read;
}

/** A registry file that exists but can't be used as a link (#418): it can't be read, isn't
 *  JSON, isn't a named-socket record, or has no valid link name. `fix` is the remedy. */
export interface UnreadableSocket {
	name: string;
	path: string;
	problem: string;
	fix: string;
}

/** {@link reloadEntry} without the throw: the entry, `undefined` when there is no such
 *  file, or what is wrong with a file that exists. Only `ENOENT` means missing — an
 *  unreadable entry used to read as a missing link, so `listNamedSockets()` dropped it and
 *  a create or a start's auto-create wrote over it (#418). */
function readEntry(name: string, opts: { cache?: boolean } = {}): SocketEntry | UnreadableSocket | undefined {
	const path = socketPath(name);
	const read = parseEntryFile(path);
	// An unusable file keeps this process's cached copy, if any: `portsInUse()` counts
	// cached ports, and evicting one here let the next allocation hand out the port of a
	// link that is still in use — a read-only `doctor` scan was enough (#418 review).
	if (typeof read === "string") return { name, path, problem: read, fix: unreadableFix(name, path) };
	// A diagnostic read leaves the cache alone: on Windows a stale disk read could
	// otherwise replace this process's fresh own write, and with it the port that write
	// reserved (#418 review).
	if (opts.cache === false) return read;
	cacheRead(name, read);
	return read;
}

/** Read and check one registry file: the entry, `undefined` when nothing is at the path,
 *  or a phrase saying what is wrong with it ("isn't valid JSON"). Shared by the lookups and
 *  the strict cleanup read, so both accept exactly the same records. A record is usable
 *  only if a start could launch it: `mcast` needs its group and port, `listen-connect` its
 *  port. */
function parseEntryFile(path: string): SocketEntry | string | undefined {
	let text: string;
	try {
		text = readFileSync(path, "utf-8");
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code !== "ENOENT") return `can't be read (${(e as Error).message})`;
		// ENOENT through a dangling symlink is still something at the path: a writer would
		// replace the link with a regular file (#418 review).
		try {
			lstatSync(path);
		} catch {
			return undefined;
		}
		return "is a link to a missing file";
	}
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return "isn't valid JSON";
	}
	const r = raw as Record<string, unknown> | null;
	const validMembers = (v: unknown) => v === undefined || (Array.isArray(v) && v.every((m) => typeof m === "string"));
	const validEndpoints = (v: unknown) => v === undefined || (Array.isArray(v) && v.every((m) => m === null || typeof m === "string"));
	const validPort = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= MAX_PORT;
	if (
		!r || typeof r !== "object" || Array.isArray(r) || typeof r.name !== "string" ||
		!(SOCKET_MODES as readonly unknown[]).includes(r.mode) || !validMembers(r.members) || !validEndpoints(r.endpoints)
	) {
		return "isn't a named-socket record";
	}
	if (r.mode !== "dgram" && !validPort(r.port)) return `is a ${r.mode} link with no valid port`;
	if (r.mode === "mcast" && typeof r.mcastGroup !== "string") return "is an mcast link with no multicast group";
	return normalizeEntry(r as Parameters<typeof normalizeEntry>[0]);
}

/** What to do about an unusable registry file. quickchr never deletes one: it can't read
 *  which machines hold the link, and removing it unlinks endpoint sockets a running
 *  machine may still be using (#418 review). */
function unreadableFix(name: string, path: string): string {
	try {
		lstatSync(path);
	} catch {
		// Nothing at the path can be stat'ed: the directory above it is the problem.
		return `Make ${dirname(path)} a readable directory again (or move it aside if it isn't one), then run the command again.`;
	}
	return `Fix ${path}, or stop the machines that use socket::${name} and delete it, then run the command again.`;
}

/** `STATE_ERROR` for registry files a lookup can't use. Never "not found": the file is
 *  there, and answering "no such link" would let the caller recreate it over the top. */
function unreadableEntriesError(entries: readonly UnreadableSocket[]): QuickCHRError {
	if (entries.length === 1) {
		const [e] = entries as [UnreadableSocket];
		return new QuickCHRError(
			"STATE_ERROR",
			`Named socket registry file ${e.path} ${e.problem}, so quickchr can't tell what link "${e.name}" is.`,
			e.fix,
		);
	}
	return new QuickCHRError(
		"STATE_ERROR",
		`${entries.length} named socket registry files can't be used: ${entries.map((e) => `${e.path} ${e.problem}`).join("; ")}.`,
		entries.map((e) => e.fix).join(" "),
	);
}

/** {@link reloadEntry} for a caller that will write the entry back. `saveEntry()` writes
 *  to the record's own `name`, and only `name`'s lock is held, so a record that doesn't
 *  name its own file is refused with `STATE_ERROR` before anything is changed: the write
 *  would overwrite a different link (#352 review). */
function reloadEntryForWrite(name: string, action: string): SocketEntry | undefined {
	const entry = reloadEntry(name);
	if (entry && !recordNamesFile(name, entry.name)) throw misnamedEntryError(name, entry.name, action);
	return entry;
}

/** Whether a record read as `name` names that same registry file, so `saveEntry()` would
 *  write it back where it came from: the same spelling, or a spelling that differs only in
 *  case where the filesystem folds case — `socket::LAB` reading `lab.json` on macOS or
 *  Windows. Then the lock, the write and the cleanup all land on one file. Callers hold
 *  `name`'s lock, so it is checked as well as the registry file: both spellings must reach
 *  the lock file this process just created exclusively, and the registry file must be one
 *  regular file with one link. A symlink, hard link or bind mount is a second entry with
 *  its own lock, and a write through the record's name would land on the other one, so
 *  it's refused. Inodes are compared as bigints: on OverlayFS they can exceed 2^53, where
 *  two numbers can round to one. A name that isn't a string is refused too. */
function recordNamesFile(name: string, recordName: unknown): boolean {
	if (typeof recordName !== "string") return false;
	if (recordName === name) return true;
	if (recordName.toLowerCase() !== name.toLowerCase()) return false;
	try {
		const file = socketPath(name);
		const named = socketPath(recordName);
		return sameSingleFile(file, named) && sameSingleFile(entryLockPath(name), entryLockPath(recordName));
	} catch {
		return false;
	}
}

/** Whether `a` and `b` are one regular file with one link. A zero inode can't prove that,
 *  so it is refused rather than guessed. Throws if either is missing. */
function sameSingleFile(a: string, b: string): boolean {
	const x = lstatSync(a, { bigint: true });
	const y = lstatSync(b, { bigint: true });
	return x.isFile() && x.nlink === 1n && x.ino !== 0n && x.dev === y.dev && x.ino === y.ino;
}

function misnamedEntryError(name: string, recordName: unknown, action: string): QuickCHRError {
	const path = socketPath(name);
	// Never interpolate a non-string: a crafted object's toString() can throw.
	const names = typeof recordName === "string" ? `names the link "${recordName}", not "${name}"` : "has no valid link name";
	return new QuickCHRError(
		"STATE_ERROR",
		`Named socket registry file ${path} ${names}, so quickchr won't rewrite it to ${action}.`,
		`Fix or delete ${path}, then run the command again.`,
	);
}

/** Every port the registry has handed out — read from disk *and* from this process's
 *  cache.
 *
 *  This process's cache can hold an entry whose on-disk port another process has since
 *  changed. Allocating from the cache alone could then hand out a port that is already
 *  in use: cache `x` at 4000, let another process move `x` to 4001, and the next
 *  allocation here picks 4001.
 *
 *  Reading only from disk is not the fix either — the cache exists because Bun on
 *  Windows can return stale data from a read that immediately follows a write, so a
 *  fresh scan can miss entries *this* process just wrote. The two sources go stale in
 *  opposite directions, so allocation unions them. That can only over-estimate the
 *  maximum, which wastes a port number; trusting either one alone under-estimates it
 *  and collides. */
function portsInUse(opts: { wholeCache: boolean } = { wholeCache: true }): number[] {
	const ports: number[] = [];
	for (const [name, entry] of _cache) {
		if (!opts.wholeCache && !recentOwnWrite(name)) continue;
		if (typeof entry.port === "number") ports.push(entry.port);
	}
	const dir = registryDirPath();
	try {
		for (const file of readdirSync(dir)) {
			if (!file.endsWith(".json")) continue;
			try {
				const raw = JSON.parse(readFileSync(join(dir, file), "utf-8")) as Partial<SocketEntry>;
				if (typeof raw.port === "number") ports.push(raw.port);
			} catch { /* unreadable: it holds no usable link, so it claims no port */ }
		}
	} catch { /* no registry directory yet */ }
	return ports;
}

/** Next free port. Callers hold the registry-wide lock, so the scan above and the write
 *  that follows it are one critical section against every other name.
 *
 *  One past the highest port in use, so a removed link's port is not handed straight to
 *  the next one. Past 65535 — an explicit `port: 65535` puts it there — it takes the
 *  lowest free port from 4000 instead, rather than persisting a port no socket can bind. */
function allocatePort(): number {
	const { first, last } = allocRange;
	const used = new Set(portsInUse());
	if (used.size === 0) return first;
	const next = Math.max(...used) + 1;
	if (next <= last) return next;
	const lowestFree = (taken: Set<number>): number | undefined => {
		for (let port = first; port <= last; port++) {
			if (!taken.has(port)) return port;
		}
		return undefined;
	};
	// Over-counting is harmless while it only skips a port; before refusing outright, drop
	// cached ports for links this process has not just written — another process may have
	// removed them since.
	const port = lowestFree(used) ?? lowestFree(new Set(portsInUse({ wholeCache: false })));
	if (port !== undefined) return port;
	throw new QuickCHRError(
		"NETWORK_UNAVAILABLE",
		`No free port left for a named socket: every port from ${first} to ${last} is taken by one. Remove unused links, or pass a port.`,
	);
}

/** Register a named L2 link, owned by the caller.
 *
 *  The library form of `quickchr networks sockets create`. The link is explicit
 *  (`autoCreated: false`): stopping or removing the machines on it leaves it in place,
 *  and its owner removes it with {@link removeNamedSocket}. A link that `start()`
 *  creates for an unknown `socket::<name>` is the other kind and goes with its last
 *  machine.
 *
 *  Throws `STATE_ERROR` if the name is taken (an existing link is never adopted or
 *  reconfigured) or its registry file exists but can't be read (#418: it is never
 *  replaced), `INVALID_NAME` for a bad name and `INVALID_NETWORK` for a bad option,
 *  or for `mcast` on Windows (#344) — all before anything is written. Returns a copy of the new entry. */
export function createNamedSocket(name: string, opts?: NamedSocketOptions): SocketEntry {
	if (typeof name !== "string") {
		throw new QuickCHRError("INVALID_NAME", `A named socket's name must be a string, got ${typeof name}.`);
	}
	// Everything that can be refused from the arguments alone is refused here, before the
	// lock: taking it creates the registry directory and a lock file.
	assertValidResourceName(name, "named socket");
	const options = assertCreateOptions(name, opts);
	// Refused before anything is written (#344): a link no machine on this host could
	// start with is not worth keeping. The launch-time refusal in network.ts still
	// covers a link created elsewhere or by an older quickchr.
	if (options.mode === "mcast" && mcastHostPlatform() === "win32") {
		throw new QuickCHRError(
			"INVALID_NETWORK",
			`Named socket "${name}" cannot be an mcast link here. ${MCAST_WINDOWS_REASON}`,
			`For two machines use 'quickchr networks sockets create ${name} --mode listen-connect' (the Windows default). An N-way segment needs a Linux host.`,
		);
	}
	// Names are case-insensitive (#417): `create LAB` beside a saved `lab` is a duplicate on
	// every OS, not a second link on Linux and the same file on macOS and Windows.
	const onDisk = resolveSocketName(name);
	if (onDisk !== name) {
		throw new QuickCHRError(
			"STATE_ERROR",
			`Named socket "${name}" already exists as "${onDisk}" — named socket names are case-insensitive.`,
		);
	}
	return withEntryLock(name, () => {
		// Again under the folded lock (#417): another spelling created while this one waited.
		const created = resolveSocketName(name);
		if (created !== name) {
			throw new QuickCHRError(
				"STATE_ERROR",
				`Named socket "${name}" already exists as "${created}" — named socket names are case-insensitive.`,
			);
		}
		// This process's own recent write first (Windows only; see OWN_WRITE_GRACE_MS): a
		// stale disk read there would pass the check, and the create would overwrite a live
		// link and drop its members. Erring toward refusal is the safe direction. Cache
		// first, because a failed `reloadEntry()` evicts the cached copy.
		if (recentOwnWrite(name) ?? reloadEntry(name)) {
			throw new QuickCHRError("STATE_ERROR", `Named socket "${name}" already exists`);
		}
		return copyEntry(createEntry(name, { ...options, autoCreated: false }));
	});
}

const CREATE_OPTION_KEYS: readonly string[] = ["mode", "port", "mcastGroup"] satisfies (keyof NamedSocketOptions)[];

/** Check creation options at runtime. TypeScript holds a typed caller to
 *  {@link NamedSocketOptions}; a JavaScript one — or a value forwarded from a config
 *  file — is held to nothing, and whatever reaches `saveEntry()` is persisted and
 *  later handed to QEMU. */
function assertCreateOptions(name: string, opts: unknown): NamedSocketOptions {
	if (opts === undefined) return {};
	if (typeof opts !== "object" || opts === null || Array.isArray(opts)) {
		throw new QuickCHRError("INVALID_NETWORK", `Options for named socket "${name}" must be an object, got ${describeValue(opts)}.`);
	}
	// An unknown key is refused, not ignored: the CLI's `group` passed as an option
	// would otherwise create a link on the default group, and `autoCreated` is not the
	// caller's to set — an explicit link that deleted itself with its last machine would
	// surprise its owner. `Reflect.ownKeys`, so a symbol key is refused too.
	for (const key of Reflect.ownKeys(opts)) {
		if (typeof key !== "string" || !CREATE_OPTION_KEYS.includes(key)) {
			throw new QuickCHRError(
				"INVALID_NETWORK",
				`Unknown option ${describeValue(key)} for named socket "${name}" — expected ${CREATE_OPTION_KEYS.join(", ")}.`,
			);
		}
	}
	const { mode, port, mcastGroup } = opts as Record<string, unknown>;
	if (mode !== undefined && !(SOCKET_MODES as readonly unknown[]).includes(mode)) {
		throw new QuickCHRError(
			"INVALID_NETWORK",
			`Unknown mode ${describeValue(mode)} for named socket "${name}" — expected one of ${SOCKET_MODES.join(", ")}.`,
		);
	}
	if (port !== undefined && (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > MAX_PORT)) {
		throw new QuickCHRError(
			"INVALID_NETWORK",
			`port for named socket "${name}" must be an integer between 1 and ${MAX_PORT}, got ${describeValue(port)}.`,
		);
	}
	if (mcastGroup !== undefined && (typeof mcastGroup !== "string" || !isUsableMcastGroup(mcastGroup))) {
		throw new QuickCHRError(
			"INVALID_NETWORK",
			`mcastGroup for named socket "${name}" must be an IPv4 multicast address (224.0.0.0–239.255.255.255) or a host name, got ${describeValue(mcastGroup)}.`,
		);
	}
	const options: NamedSocketOptions = {
		mode: mode as SocketMode | undefined,
		port: port as number | undefined,
		mcastGroup: mcastGroup as string | undefined,
	};
	assertOptionsApply(name, options.mode ?? defaultSocketMode(), options);
	return options;
}

/** A caller's value, quoted for an error message. Never `JSON.stringify` on its own: that
 *  throws a bare `TypeError` on a BigInt and prints `undefined` for a symbol. */
function describeValue(value: unknown): string {
	switch (typeof value) {
		case "string": return JSON.stringify(value);
		case "bigint": return `${value}n`;
		case "symbol": return value.toString();
		case "function": return "a function";
		case "object": return value === null ? "null" : Array.isArray(value) ? "an array" : "an object";
		default: return String(value);
	}
}

/** Refuse an option the resolved mode has no use for. Silently dropping an option the
 *  caller passed is the class of bug this whole area is about. */
function assertOptionsApply(name: string, mode: SocketMode, opts: NamedSocketOptions): void {
	if (opts.mcastGroup !== undefined && mode !== "mcast") {
		throw new QuickCHRError(
			"INVALID_NETWORK",
			`mcastGroup only applies to mode "mcast" — named socket "${name}" is ${mode}.`,
		);
	}
	// The CLI rejects this; the library has to as well, or it can persist an entry whose
	// port is meaningless and which nothing ever reports.
	if (opts.port !== undefined && mode === "dgram") {
		throw new QuickCHRError(
			"INVALID_NETWORK",
			`port does not apply to mode "dgram" — named socket "${name}" is a unix datagram pair and uses no port.`,
		);
	}
}

/** A group QEMU's `-netdev socket,mcast=<group>:<port>` can be handed.
 *
 *  QEMU resolves the group itself — a host name, or any form `inet_aton` reads (`230.1`
 *  is 230.0.0.1) — and the CLI has always passed `--group` through, so only QEMU judges
 *  most values. Refused here: any character that would end the value or start another
 *  option (`,` `:` `=` or whitespace), and the one case that is unambiguous without
 *  resolving anything — a four-part numeric address outside 224.0.0.0/4. Its parts are
 *  read as `inet_aton` reads them, so `010` is octal 8 and `0xe6` is 230, not decimal. */
function isUsableMcastGroup(group: string): boolean {
	if (!/^[A-Za-z0-9.-]+$/.test(group)) return false;
	const parts = group.split(".");
	if (parts.length !== 4 || !parts.every((p) => /^(0x[0-9a-f]+|\d+)$/i.test(p))) {
		return true; // a host name or a shorthand address: QEMU resolves it
	}
	const octets = parts.map(inetAtonPart);
	if (!octets.every((o) => o >= 0 && o <= 255)) return false;
	const first = octets[0] as number;
	return first >= 224 && first <= 239;
}

/** One dotted part as `inet_aton` reads it: `0x` hex, a leading `0` octal, else decimal.
 *  `NaN` for a part it would reject, such as `08`. */
function inetAtonPart(part: string): number {
	if (/^0x/i.test(part)) return Number.parseInt(part.slice(2), 16);
	if (part.length > 1 && part.startsWith("0")) return /^[0-7]+$/.test(part) ? Number.parseInt(part, 8) : Number.NaN;
	return Number(part);
}

/** Build and persist a new entry. Caller holds the entry lock and has already
 *  established that the name is free; options from a public caller have been through
 *  `assertCreateOptions()`. */
function createEntry(
	name: string,
	opts: NamedSocketOptions & { autoCreated: boolean },
): SocketEntry {
	// The name becomes a filename under networks/ and is echoed back in every
	// `--add-network socket::<name>`, so it is validated before anything is written —
	// `networks sockets create --help` used to persist a socket called "--help" (#156).
	assertValidResourceName(name, "named socket");

	const mode = opts.mode ?? defaultSocketMode();
	assertOptionsApply(name, mode, opts);

	const mcastGroup = mode === "mcast" ? (opts.mcastGroup ?? DEFAULT_MCAST_GROUP) : undefined;

	// Fail at create, not at spawn: a path over sun_path only surfaces as a QEMU
	// startup error that names a path the caller never chose.
	if (mode === "dgram") assertEndpointPathsFit(name);

	const build = (port: number | undefined): SocketEntry => {
		const entry: SocketEntry = {
			name,
			mode,
			port,
			mcastGroup,
			createdAt: new Date().toISOString(),
			members: [],
			endpoints: mode === "mcast" ? undefined : [null, null],
			autoCreated: opts.autoCreated,
		};
		saveEntry(entry);
		return entry;
	};

	// A dgram link needs no port and reads nothing else in the registry.
	if (mode === "dgram") return build(undefined);

	// Allocating reads every entry, so the read and the write that follows it have to be
	// one critical section against every other name. An explicit port writes under the same
	// lock: otherwise an allocator can scan while this create is between its own checks and
	// `saveEntry()`, and hand out the port this link is about to take.
	const explicit = opts.port;
	return withRegistryLock(() => build(explicit ?? allocatePort()));
}

/** Look up a named socket. Returns a copy, or `undefined` when there is no such link.
 *  A registry file that exists but can't be used is `STATE_ERROR`, never "no such link"
 *  (#418).
 *
 *  Read from disk each time, so a link another process created, changed or removed is
 *  seen as it now is; see {@link OWN_WRITE_GRACE_MS} for the one exception. */
export function getNamedSocket(name: string): SocketEntry | undefined {
	name = resolveSocketName(name);
	const recent = recentOwnWrite(name);
	if (recent) return copyEntry(recent);
	const entry = reloadEntry(name);
	return entry ? copyEntry(entry) : undefined;
}

/** Every named socket, explicit and auto-created alike (see `autoCreated`). Copies, read
 *  from disk as {@link getNamedSocket} is.
 *
 *  Throws `STATE_ERROR` naming each registry file that exists but can't be used, rather
 *  than leaving it out (#418): a caller that reads the list as "the links there are" would
 *  otherwise recreate one over it. {@link scanNamedSockets} returns those files instead. */
export function listNamedSockets(): SocketEntry[] {
	const { sockets, unreadable } = scanNamedSockets();
	if (unreadable.length > 0) throw unreadableEntriesError(unreadable);
	return sockets;
}

/** Every named socket, plus each registry file that can't be used, for a listing that shows
 *  the working links and names the broken ones (as `list` does an unreadable
 *  `machine.json`, #165). A missing registry directory is an empty registry; one that can't
 *  be read throws `STATE_ERROR`.
 *
 *  `diskOnly` skips this process's recent writes ({@link OWN_WRITE_GRACE_MS}, Windows), so
 *  a file damaged within a second of this process writing it is still reported: `doctor`
 *  asks what is on disk, not what this process last wrote (#418 review). It also leaves the
 *  cache untouched, so a diagnostic read never replaces a fresh own write. */
export function scanNamedSockets(opts: { diskOnly?: boolean } = {}): { sockets: SocketEntry[]; unreadable: UnreadableSocket[] } {
	const ownWrite = (name: string) => (opts.diskOnly ? undefined : recentOwnWrite(name));
	const dir = registryDirPath();
	const found = new Map<string, SocketEntry>();
	const unreadable: UnreadableSocket[] = [];
	let files: string[] = [];
	try {
		files = readdirSync(dir);
	} catch (e) {
		// No directory yet is an empty registry. Anything else (a file named `networks`,
		// no permission) is not, and must not list as "No named sockets."
		if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
			throw new QuickCHRError(
				"STATE_ERROR",
				`Cannot read the named socket registry ${dir}: ${(e as Error).message}`,
				`Make ${dir} a readable directory (or remove it), then run the command again.`,
			);
		}
	}
	for (const file of files.sort()) {
		if (!file.endsWith(".json")) continue;
		const name = file.slice(0, -".json".length);
		if (!isPathSafeName(name)) {
			const path = join(dir, file);
			unreadable.push({ name, path, problem: "has no valid link name", fix: `Delete or rename ${path}, then run the command again.` });
			continue;
		}
		const entry = ownWrite(name) ?? readEntry(name, { cache: !opts.diskOnly });
		if (!entry) continue;
		if ("problem" in entry) unreadable.push(entry);
		else found.set(name, entry);
	}
	// A directory scan right after a write can miss the new file on Bun for Windows.
	for (const name of _writtenAt.keys()) {
		const entry = found.has(name) || unreadable.some((u) => u.name === name) ? undefined : ownWrite(name);
		if (entry) found.set(name, entry);
	}
	return { sockets: Array.from(found.values(), copyEntry), unreadable };
}

/** A problem with the registry itself, for `doctor` (#418): the directory can't be read,
 *  or a file in it can't be used. Read-only, and empty when the registry is fine or
 *  doesn't exist yet. */
export interface SocketRegistryProblem {
	/** What is wrong, naming the path. */
	detail: string;
	fix: string;
}

export function findSocketRegistryProblems(): SocketRegistryProblem[] {
	try {
		return scanNamedSockets({ diskOnly: true }).unreadable.map(({ path, problem, fix }) => ({ detail: `${path} ${problem}`, fix }));
	} catch (e) {
		if (!(e instanceof QuickCHRError) || e.code !== "STATE_ERROR") throw e;
		return [{ detail: e.message, fix: e.installHint ?? "" }];
	}
}

/** Remove a named socket and its endpoint files.
 *
 *  Returns `false` when there is no such link. First drops every member whose machine no
 *  longer exists — its machine directory is gone, so it can only be left over from a
 *  start that was killed or a directory deleted outside quickchr (#352) — then throws
 *  `STATE_ERROR` while any machine is still listed, as a member or as the holder of an
 *  end: removing the link would break it under them, so remove a link after the machines
 *  using it. A member whose directory exists
 *  without a readable `machine.json` is still listed and still refuses (it may be a start
 *  in progress); `quickchr remove <machine>` clears it.
 *
 *  A registry file that exists but can't be used (#418) is `STATE_ERROR` too, and is left
 *  alone: quickchr can't read which machines hold the link, and deleting it unlinks
 *  endpoint sockets a running machine may still use. The error names the file and says
 *  to fix it, or to stop the machines on the link and delete it. */
export function removeNamedSocket(name: string): boolean {
	return removeNamedSocketPruning(name);
}

/** {@link removeNamedSocket}, calling `onPrune` with each dead member it drops — before it
 *  refuses, too, since the prune is persisted either way. Internal: the CLI's
 *  `networks sockets remove` uses it to say what it dropped. One lock covers the prune and
 *  the removal, so a member that dies between them can't be dropped without being named. */
export function removeNamedSocketPruning(name: string, onPrune?: (member: string) => void): boolean {
	return withEntryLock(resolveSocketName(name), () => {
		// Again under the lock, which is keyed by the folded name (#417): a link created in
		// another spelling while this call waited is the one to use.
		name = resolveSocketName(name);
		const read = reloadEntry(name);
		// Removing the entry also unlinks the endpoint sockets, and a peer's
		// `remote.path` then names nothing — so removing a link out from under running
		// machines breaks it immediately and silently. Members are dropped on
		// stop/remove/clean, so this only refuses a link that is genuinely in use.
		const entry = read;
		if (entry) for (const member of pruneEntry(name, entry)) onPrune?.(member);
		// An endpoint holder counts even when `members` doesn't list it: its socket files
		// are what removeEntry() unlinks.
		const holders = entry ? holdersOf(entry) : [];
		if (holders.length > 0) {
			throw new QuickCHRError(
				"STATE_ERROR",
				`Named socket "${name}" is in use by ${holders.join(" and ")} — ` +
				`stop ${holders.length > 1 ? "those machines" : "that machine"} first.`,
			);
		}
		return removeEntry(name);
	});
}

/** Every machine a link lists, as a member or as an endpoint holder, each once. */
function holdersOf(entry: SocketEntry): string[] {
	const names = new Set<string>(entry.members);
	for (const m of entry.endpoints ?? []) if (m !== null) names.add(m);
	return [...names];
}

function removeEntry(name: string): boolean {
	const wasCached = _cache.has(name);
	_cache.delete(name);
	_writtenAt.delete(name);
	// QEMU does not unlink its unix sockets on exit — it rebinds over a stale one, so
	// they are harmless while the link exists, but removing the link should not leave
	// them behind in the registry directory.
	for (const slot of [0, 1]) {
		try { rmSync(socketEndpointPath(name, slot)); } catch { /* absent, or never a dgram link */ }
	}
	const path = socketPath(name);
	if (!existsSync(path)) return wasCached;
	rmSync(path);
	return true;
}

/** Unix datagram socket path for one endpoint of a `dgram` link.
 *
 *  Keyed by slot, not by machine name: the first machine to start has to name its
 *  peer's path before that peer exists, and a slot is the only thing both ends can
 *  agree on in advance. (QEMU is happy for `remote.path` to be missing at spawn —
 *  verified in either start order.) */
export function socketEndpointPath(name: string, slot: number): string {
	assertPathSafeName(name, "named socket");
	// Path only: QEMU binds it inside a directory the link's own entry already created.
	return join(registryDirPath(), `${name}.${slot}.sock`);
}

function assertEndpointPathsFit(name: string): void {
	for (const slot of [0, 1]) {
		const path = socketEndpointPath(name, slot);
		if (Buffer.byteLength(path) > DGRAM_PATH_MAX) {
			throw new QuickCHRError(
				"INVALID_NETWORK",
				`Unix socket path for "${name}" is ${Buffer.byteLength(path)} bytes; QEMU accepts at most ${DGRAM_PATH_MAX}: ${path}. ` +
				`Use a shorter QUICKCHR_DATA_DIR or socket name, or create the socket with --mode listen-connect.`,
			);
		}
	}
}

/** Slot this machine holds on a two-member socket, or `undefined` for `mcast`. */
export function getSocketSlot(entry: SocketEntry, machineName: string): number | undefined {
	if (!entry.endpoints) return undefined;
	const slot = entry.endpoints.findIndex(memberMatcher(machineName));
	return slot === -1 ? undefined : slot;
}

/** Whether a registry member is the machine `machineName` (#417): the same spelling, or a
 *  spelling that differs only in case and is not a machine of its own. An older start on
 *  macOS or Windows could record `lab` for the machine saved as `Lab`; that member is
 *  still this machine's, or a restart would be refused its own end, or take a second one.
 *  On a case-sensitive filesystem that holds both `Lab` and `lab`, each is its own
 *  machine and only an exact match counts. So does a variant more than one saved machine
 *  answers to, and any variant when the machines directory can't be listed. */
function memberMatcher(machineName: string): (member: string | null) => boolean {
	let onDisk: string[] | undefined;
	return (member) => {
		if (member === null) return false;
		if (member === machineName) return true;
		if (typeof member !== "string" || member.toLowerCase() !== machineName.toLowerCase()) return false;
		if (onDisk === undefined) {
			// Unlisted, a case variant may be another legacy machine: match only the exact
			// spelling, so this machine never drops or takes that one's membership.
			try { onDisk = listMachineNames(); } catch { return false; }
		}
		// Only a variant that this machine alone answers to: with `Lab` and `lab` both
		// saved, a member `LAB` could be either one's, so neither takes it.
		const folded = member.toLowerCase();
		return !onDisk.includes(member) && onDisk.filter((n) => n.toLowerCase() === folded).length === 1;
	};
}

export function addSocketMember(name: string, machineName: string): void {
	withEntryLock(resolveSocketName(name), () => {
		// Again under the lock, which is keyed by the folded name (#417): a link created in
		// another spelling while this call waited is the one to use.
		name = resolveSocketName(name);
		const entry = reloadEntryForWrite(name, `add ${machineName}`);
		if (!entry) {
			throw new QuickCHRError("STATE_ERROR", `Named socket "${name}" not found`);
		}
		claimEndpoint(entry, machineName);
	});
}

/** Create the link if it does not exist, then join it — under one lock.
 *
 *  `start()` used to test-then-create, which two concurrent starts both pass, so both
 *  create the entry and one silently overwrites the other's slot claim.
 *
 *  When both ends of a two-member link are taken, members whose machine no longer exists
 *  are dropped first (#352) and `onPrune` is called with each; a dead holder would
 *  otherwise keep an endpoint no machine can ever release. A link with a free end, or an
 *  `mcast` link, is never pruned here. */
export function joinNamedSocket(
	name: string,
	machineName: string,
	opts?: { autoCreated?: boolean; onPrune?: (member: string) => void },
): SocketEntry {
	return withEntryLock(resolveSocketName(name), () => {
		// Again under the lock, which is keyed by the folded name (#417): a link created in
		// another spelling while this call waited is the one to use.
		name = resolveSocketName(name);
		const entry = reloadEntryForWrite(name, `add ${machineName}`) ??
			createEntry(name, { autoCreated: opts?.autoCreated ?? false });
		const isThis = memberMatcher(machineName);
		if (entry.endpoints && !entry.endpoints.some(isThis) && !entry.endpoints.includes(null)) {
			for (const member of pruneEntry(name, entry, (m) => !isThis(m))) opts?.onPrune?.(member);
		}
		claimEndpoint(entry, machineName);
		return entry;
	});
}

/** The line the CLI prints for each member a prune dropped (#352). */
export function staleMemberMessage(member: string): string {
	return `dropped stale member ${member} (machine no longer exists)`;
}

/** Whether a registry member is dead: its machine directory (`getMachineDir(member)`)
 *  does not exist (#352).
 *
 *  Every member is added by `start()`, which creates the machine directory before it joins
 *  a link, and a normal removal releases memberships before deleting the directory — so a
 *  member with no directory can only be left over. A directory with no readable
 *  `machine.json` is **not** dead: it may be a start in progress, or a half-created machine
 *  that `quickchr remove` clears. Dead means nothing that could be a machine directory is
 *  there: the path is missing (`ENOENT`), a parent is not a directory (`ENOTDIR`), or
 *  the path is something other than a directory, such as a regular file, which no
 *  quickchr command could ever clear. A path that can't be stat'ed for any other reason
 *  (permissions) is kept. */
export function isDeadMember(member: string): boolean {
	if (typeof member !== "string") return false;
	try {
		return !statSync(getMachineDir(member)).isDirectory();
	} catch (e) {
		const code = (e as NodeJS.ErrnoException).code;
		return code === "ENOENT" || code === "ENOTDIR";
	}
}

/** Drop dead members from the entry for link `name`, which this caller holds the lock
 *  for and has just read, and persist the result if anything was dropped. Returns the
 *  dropped names. Never deletes the entry, even an auto-created one left empty: the
 *  caller is about to join it or remove it. A link with no dead members is not written
 *  at all.
 *
 *  `saveEntry()` writes to the record's own `name`, and only `name`'s lock is held, so a
 *  record whose `name` isn't its filename is refused rather than pruned: the write would
 *  overwrite a different link. */
function pruneEntry(name: string, entry: SocketEntry, eligible: (member: string) => boolean = () => true): string[] {
	const dead = new Set(holdersOf(entry).filter((m) => eligible(m) && isDeadMember(m)));
	if (dead.size === 0) return [];
	if (!recordNamesFile(name, entry.name)) throw misnamedEntryError(name, entry.name, `drop ${[...dead].join(" and ")}`);
	const dropped = dropMembers(entry, (m) => dead.has(m));
	saveEntry(entry);
	return dropped;
}

/** A registry member `doctor` reports (#352). `dead`: its machine directory does not
 *  exist — the next `networks sockets remove` of the link, or a start that finds both of
 *  its ends taken, drops it. `orphan`: its directory exists with no readable `machine.json` — never
 *  pruned; `quickchr remove <member>` clears the directory and its memberships. */
export interface SocketMemberIssue {
	link: string;
	member: string;
	kind: "dead" | "orphan";
}

/** Every member of every link that is dead or an orphan, for `doctor`. Read-only: no
 *  lock, no write, and no directory created. An entry that can't be read is skipped here;
 *  {@link findSocketRegistryProblems} reports it. */
export function findSocketMemberIssues(): SocketMemberIssue[] {
	const dir = join(getDataDir(), "networks");
	let files: string[] = [];
	try { files = readdirSync(dir); } catch { return []; }
	const issues: SocketMemberIssue[] = [];
	for (const file of files.sort()) {
		if (!file.endsWith(".json")) continue;
		const link = file.slice(0, -".json".length);
		// The lookups' own acceptance check: a record they refuse gets the registry row's
		// fix, not member advice — `networks sockets remove` refuses it before any prune.
		const entry = parseEntryFile(join(dir, file));
		if (!entry || typeof entry === "string") continue;
		const names = new Set<string>(entry.members);
		for (const m of entry.endpoints ?? []) if (m !== null) names.add(m);
		for (const member of names) {
			if (isDeadMember(member)) issues.push({ link, member, kind: "dead" });
			else if (isOrphanMachineDir(member)) issues.push({ link, member, kind: "orphan" });
		}
	}
	return issues;
}

/** Give `machineName` an endpoint and persist. Caller holds the entry lock. */
function claimEndpoint(entry: SocketEntry, machineName: string): void {
	let changed = false;
	// An older spelling of this machine (#417) is rewritten to the saved one, so the
	// record holds one spelling per machine from here on.
	const isThis = memberMatcher(machineName);
	const respell = (m: string | null) => (m !== null && m !== machineName && isThis(m) ? machineName : m);
	if (entry.endpoints?.some((m) => m !== respell(m))) {
		entry.endpoints = entry.endpoints.map(respell);
		changed = true;
	}
	if (entry.members.some((m) => m !== respell(m))) {
		entry.members = [...new Set(entry.members.map((m) => respell(m) as string))];
		changed = true;
	}
	// `mcast` has no endpoints and no cap; the slot array *is* the capacity.
	if (entry.endpoints && !entry.endpoints.includes(machineName)) {
		const free = entry.endpoints.indexOf(null);
		if (free === -1) {
			const held = entry.endpoints.filter((m): m is string => m !== null);
			throw new QuickCHRError(
				"NETWORK_UNAVAILABLE",
				`Named socket "${entry.name}" is a ${entry.mode} link and carries ${entry.endpoints.length} machines; ` +
				`${held.join(" and ")} already hold both ends. ` +
				`Stop one of them, or on a Linux host create an N-way segment with 'quickchr networks sockets create <name> --mode mcast'.`,
			);
		}
		entry.endpoints[free] = machineName;
		changed = true;
	}
	if (!entry.members.includes(machineName)) {
		entry.members.push(machineName);
		changed = true;
	}
	if (changed) saveEntry(entry);
}

/** Drop `machineName` from the link `name`. `keep` lists links the machine still uses
 *  (`changeNetworks()`, #408): when `name` is, under the lock, the same link as one of
 *  them, or the registry can't be listed to tell, the machine stays. Checked here rather than by the caller, because with legacy links that
 *  differ only in case (`Sw`, `sw`) a spelling can resolve to the other link once one of
 *  them is deleted (#453 CodeRabbit review). */
export function removeSocketMember(name: string, machineName: string, keep: readonly string[] = []): void {
	withEntryLock(resolveSocketName(name), () => {
		// Again under the lock, which is keyed by the folded name (#417): a link created in
		// another spelling while this call waited is the one to use.
		name = resolveSocketName(name);
		const folded = name.toLowerCase();
		const kept = keep.some((k) => {
			if (k === name) return true;
			if (k.toLowerCase() !== folded) return false;
			// Two spellings are one link unless the registry holds a file for each. Listed
			// strictly here: resolveSocketName() returns the spelling it was given when the
			// directory can't be listed, which would make them look distinct (#453 Codex
			// sweep). A registry that can't be listed can't tell, so the endpoint is kept
			// rather than freed under a NIC that still uses it. A missed own write (Windows)
			// only lowers the count, which keeps it too.
			let files: string[];
			try {
				files = readdirSync(registryDirPath());
			} catch {
				return true;
			}
			return files.filter((f) => f.endsWith(".json") && f.slice(0, -".json".length).toLowerCase() === folded).length <= 1;
		});
		if (kept) return;
		const entry = reloadEntry(name);
		// Nothing to write when the link doesn't list the machine — such as the rollback of
		// a start whose join was refused.
		const isThis = memberMatcher(machineName);
		if (!entry || !holdersOf(entry).some(isThis)) return;
		if (!recordNamesFile(name, entry.name)) throw misnamedEntryError(name, entry.name, `drop ${machineName}`);
		entry.members = entry.members.filter((m) => !isThis(m));
		if (entry.endpoints) {
			entry.endpoints = entry.endpoints.map((m) => (isThis(m) ? null : m));
		}
		if (entry.members.length === 0 && entry.autoCreated) {
			// removeEntry, not removeNamedSocket: the in-use guard there re-reads from
			// disk, which still shows the member we just dropped in memory.
			removeEntry(name);
		} else {
			saveEntry(entry);
		}
	});
}

/** Read one registry entry for cleanup, strictly. `undefined` only when the file is gone.
 *  A file that can't be read, isn't JSON, isn't a named-socket record, or names a link
 *  other than its own filename throws `STATE_ERROR`: cleanup must not decide "this link
 *  doesn't hold the machine" from a record it couldn't read (#351 review). */
function readEntryStrict(name: string): SocketEntry | undefined {
	const path = socketPath(name);
	const bad = (why: string) =>
		new QuickCHRError(
			"STATE_ERROR",
			`Named socket registry file ${path} ${why}, so quickchr can't tell whether it lists the machine being removed. ${KEPT}`,
			`Fix or delete ${path}, then run the command again.`,
		);
	const entry = parseEntryFile(path);
	if (entry === undefined) return undefined;
	if (typeof entry === "string") throw bad(entry);
	if (!recordNamesFile(name, entry.name)) throw bad(`names the link "${entry.name}", not "${name}"`);
	cacheRead(name, entry);
	return entry;
}

/** Every link name in the registry, from filenames (a record's own `name` field is not
 *  trusted as its identity). A missing registry directory is an empty registry; any other
 *  failure to read it throws `STATE_ERROR`. On Windows a scan can miss a file this process
 *  wrote moments ago, so those are added from this process's record of its writes. */
function registryNamesStrict(): string[] {
	// The path only: getSocketRegistryDir() creates the directory, which throws a raw
	// EEXIST when something that isn't a directory sits at that path.
	const dir = join(getDataDir(), "networks");
	let files: string[] = [];
	try {
		files = readdirSync(dir);
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
			throw new QuickCHRError(
				"STATE_ERROR",
				`The named socket registry ${dir} can't be read (${(e as Error).message}), so quickchr can't tell which links list the machine being removed. ${KEPT}`,
				`Make ${dir} a readable directory again (or move it aside if it isn't one), then run the command again.`,
			);
		}
	}
	const names = new Set<string>();
	for (const file of files) {
		if (!file.endsWith(".json")) continue;
		const name = file.slice(0, -".json".length);
		if (!isPathSafeName(name)) {
			throw new QuickCHRError(
				"STATE_ERROR",
				`Named socket registry file ${join(dir, file)} has no valid link name, so quickchr can't tell whether it lists the machine being removed. ${KEPT}`,
				`Delete or rename ${join(dir, file)}, then run the command again.`,
			);
		}
		names.add(name);
	}
	for (const name of _writtenAt.keys()) if (recentOwnWrite(name)) names.add(name);
	return [...names];
}

/** What a failed strict cleanup leaves: the machine is kept; links already released stay so. */
const KEPT = "The machine directory was kept; any link already released before this one stays released.";

/** Drop every member `match` accepts from one link, if that link, re-read under its own
 *  lock, holds any. Returns whether it did. A link that holds none is left exactly as it
 *  is — including an empty auto-created one, which only its own members' removal deletes. */
function releaseFromEntry(name: string, match: (member: string) => boolean): boolean {
	return withEntryLock(name, () => {
		const entry = readEntryStrict(name);
		if (!entry || dropMembers(entry, match).length === 0) return false;
		if (entry.members.length === 0 && entry.autoCreated) removeEntry(name);
		else saveEntry(entry);
		return true;
	});
}

/** Drop every member `match` accepts from an entry, in memory, from `members` and from
 *  `endpoints` alike. Returns the names dropped, each once. Shared by the release on
 *  machine removal (#351) and the dead-member prune (#352). */
function dropMembers(entry: SocketEntry, match: (member: string) => boolean): string[] {
	const dropped = new Set<string>();
	for (const m of entry.members) if (match(m)) dropped.add(m);
	for (const m of entry.endpoints ?? []) if (m !== null && match(m)) dropped.add(m);
	if (dropped.size === 0) return [];
	entry.members = entry.members.filter((m) => !dropped.has(m));
	if (entry.endpoints) entry.endpoints = entry.endpoints.map((m) => (m !== null && dropped.has(m) ? null : m));
	return [...dropped];
}

/** Drop a machine from every named socket that lists it, as a member or as an endpoint
 *  holder. `machine` is its name, or a predicate for callers that must match every name
 *  that refers to one machine directory (case aliases, #351 review). Returns the names of
 *  the links it was dropped from.
 *
 *  For a machine with no readable `machine.json` (#350): `start()` joins its links
 *  before it first saves state, so a start killed in between leaves a directory that
 *  cannot say which links it joined — the registry is the only record. Links are
 *  enumerated by filename, and whether one holds the name is decided under that link's
 *  lock from a strict fresh read, never from a cached copy: on Windows a cached copy of a
 *  link this process wrote within the last second can miss a member another process
 *  added since (see {@link OWN_WRITE_GRACE_MS}).
 *
 *  Throws `STATE_ERROR` when the registry or any entry can't be read or isn't a valid
 *  record. Callers that delete the machine afterwards must let that propagate, so the
 *  machine directory stays and the cleanup can be retried once the registry is fixed;
 *  links released before the bad entry was reached stay released. */
export function releaseSocketMemberships(machine: string | ((member: string) => boolean)): string[] {
	const match = typeof machine === "string" ? (m: string) => m === machine : machine;
	const released: string[] = [];
	for (const name of registryNamesStrict()) {
		if (releaseFromEntry(name, match)) released.push(name);
	}
	return released;
}
