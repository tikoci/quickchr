/**
 * Cross-platform secret storage wrapper.
 *
 * Uses Bun.secrets when available (macOS Keychain, Linux libsecret, Windows
 * Credential Manager).  Falls back to a config file with 0o600 permissions
 * when Bun.secrets is unavailable (Node.js, older Bun, headless Linux without
 * a secret-service daemon).
 *
 * Callers should never touch Bun.secrets directly — this module handles the
 * runtime detection and fallback.
 */

import { closeSync, existsSync, fchmodSync, fchownSync, lchownSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { acquireLockNow, type HeldLock } from "./lock.ts";
import { renameWithRetry } from "./rename.ts";
import { QuickCHRError } from "./types.ts";
import { quickchrConfigDir } from "./paths.ts";

/** True when the Bun.secrets API is available at runtime. */
function hasBunSecrets(): boolean {
	try {
		return typeof Bun !== "undefined" && Bun.secrets != null;
	} catch {
		return false;
	}
}

// --- Config-file fallback helpers ---

function configPath(service: string): string {
	// One JSON file per service, keyed by name
	const safeName = service.replace(/[^a-zA-Z0-9._-]/g, "_");
	return join(quickchrConfigDir(), `${safeName}.json`);
}

function readConfigStore(service: string, strict = false): Record<string, string> {
	const path = configPath(service);
	try {
		const store: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (!store || typeof store !== "object" || Array.isArray(store) || !Object.values(store).every((v) => typeof v === "string")) {
			throw new Error("invalid credential store");
		}
		return store as Record<string, string>;
	} catch (error) {
		if ((error as { code?: string }).code === "ENOENT" || !strict) return {};
		throw new QuickCHRError("STATE_ERROR", `Cannot update credential store "${path}": it is unreadable or invalid. Restore the file before retrying.`);
	}
}

/** All writers of one config-tier store share this lock, across data directories. */
export function secretStoreLockPath(service: string): string {
	return `${configPath(service)}.lock`;
}

const pendingReleases = new Map<string, HeldLock>();

function releaseConfigLock(path: string, lock: HeldLock): void {
	try { lock.release(); }
	catch (error) { pendingReleases.set(path, lock); throw error; }
}

function mutateConfigStore<T>(service: string, mutate: (store: Record<string, string>) => { changed: boolean; result: T }): T {
	const path = configPath(service);
	// A failed release still owns its record. Retry that handle before acquiring again.
	const pending = pendingReleases.get(path);
	if (pending) {
		pending.release();
		pendingReleases.delete(path);
	}
	mkdirSync(dirname(path), { recursive: true });
	// Root (`sudo` with HOME kept) must not take the user's store away from them (#323).
	// A replacement keeps the store's owner, which writing in place used to preserve, and
	// a lock directory root has to create is created here and given to that owner. Only
	// paths this process just created are chowned, with lchown: root must not chown
	// entries in a directory another account controls. What remains is documented in
	// DESIGN.md ("Credential file inputs and pending passwords").
	let owner: { uid: number; gid: number } | undefined;
	if (process.getuid?.() === 0) {
		const dirStat = statSync(dirname(path));
		owner = { uid: dirStat.uid, gid: dirStat.gid };
		try {
			const st = statSync(path);
			owner = { uid: st.uid, gid: st.gid };
		} catch { /* new store: the config directory's owner */ }
		if (owner.uid === 0) owner = undefined;
	}
	if (owner) {
		const lockDir = secretStoreLockPath(service);
		let created = false;
		try { mkdirSync(lockDir); created = true; } catch { /* exists: whoever made it owns it */ }
		if (created) lchownSync(lockDir, owner.uid, owner.gid);
	}
	const deadline = Date.now() + 5_000;
	let lock: HeldLock;
	for (;;) {
		try {
			lock = acquireLockNow(secretStoreLockPath(service), "credentials", { subject: "Credential store" });
			break;
		} catch (error) {
			if (!(error instanceof QuickCHRError) || error.code !== "MACHINE_LOCKED" || Date.now() >= deadline) throw error;
			Bun.sleepSync(10);
		}
	}
	try {
		const store = readConfigStore(service, true);
		const { changed, result } = mutate(store);
		if (changed) {
			const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
			try {
				// Mode and owner through the exclusively created descriptor, not the path:
				// the directory may belong to another account than this process (root).
				const fd = openSync(tmp, "wx", 0o600);
				try {
					if (process.platform !== "win32") fchmodSync(fd, 0o600);
					if (owner) fchownSync(fd, owner.uid, owner.gid);
					// Every byte or a throw: a short write must not publish a truncated store.
					writeFileSync(fd, JSON.stringify(store, null, 2), "utf8");
				} finally { closeSync(fd); }
				renameWithRetry(tmp, path);
			} finally { rmSync(tmp, { force: true }); }
		}
		return result;
	} finally { releaseConfigLock(path, lock); }
}

// --- Public API ---

/** Retrieve a secret from the config file only (no OS keychain).
 *  Use for credentials that don't need OS-level security (e.g., per-instance CHR passwords). */
export function secretGetSync(service: string, name: string): string | null {
	return readConfigStore(service)[name] ?? null;
}

/** The names of every secret in the config file (no OS keychain). */
export function secretNamesSync(service: string): string[] {
	return Object.keys(readConfigStore(service));
}

/** Store a secret in the config file only (no OS keychain). */
export function secretSetSync(service: string, name: string, value: string): void {
	mutateConfigStore(service, (store) => {
		Object.defineProperty(store, name, { value, writable: true, enumerable: true, configurable: true });
		return { changed: true, result: undefined };
	});
}

/** Delete matching entries in one serialized update. */
export function secretDeleteMatchingSync(service: string, matches: (name: string) => boolean): number {
	if (!existsSync(configPath(service))) return 0;
	return mutateConfigStore(service, (store) => {
		let count = 0;
		for (const name of Object.keys(store)) {
			if (matches(name)) { delete store[name]; count++; }
		}
		return { changed: count > 0, result: count };
	});
}

/** Replace every entry `matches` accepts with `entries`, in one serialized update (config
 *  file only, no OS keychain). For putting a set of entries back exactly as they were. */
export function secretReplaceMatchingSync(service: string, matches: (name: string) => boolean, entries: Record<string, string>): void {
	mutateConfigStore(service, (store) => {
		for (const name of Object.keys(store)) if (matches(name)) delete store[name];
		for (const [name, value] of Object.entries(entries)) {
			Object.defineProperty(store, name, { value, writable: true, enumerable: true, configurable: true });
		}
		return { changed: true, result: undefined };
	});
}

/** Delete a secret from the config file only (no OS keychain). */
export function secretDeleteSync(service: string, name: string): boolean {
	return secretDeleteMatchingSync(service, (key) => key === name) > 0;
}

/** Retrieve a secret.  Returns null when not found. */
export async function secretGet(service: string, name: string): Promise<string | null> {
	if (hasBunSecrets()) {
		try {
			return await Bun.secrets.get({ service, name });
		} catch {
			// Bun.secrets threw (e.g. no keyring daemon on Linux) — fall through
		}
	}
	return readConfigStore(service)[name] ?? null;
}

/** Store or update a secret. */
export async function secretSet(service: string, name: string, value: string): Promise<void> {
	if (hasBunSecrets()) {
		try {
			await Bun.secrets.set({ service, name, value });
			return;
		} catch {
			// fall through to config file
		}
	}
	secretSetSync(service, name, value);
}

/** Delete a secret.  Returns true if something was deleted. */
export async function secretDelete(service: string, name: string): Promise<boolean> {
	let deleted = false;
	if (hasBunSecrets()) {
		try {
			deleted = await Bun.secrets.delete({ service, name });
		} catch {
			// ignore
		}
	}
	// Always clean up config file entry too
	if (secretDeleteSync(service, name)) deleted = true;
	return deleted;
}

/** Human-readable label for where secrets are stored. */
export function secretStorageLabel(): string {
	if (hasBunSecrets()) return "OS credential store (via Bun.secrets)";
	return `config file (${quickchrConfigDir()})`;
}
