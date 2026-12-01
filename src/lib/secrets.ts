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

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, chmodSync, chownSync, rmSync, statSync } from "node:fs";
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

function mutateConfigStore<T>(service: string, mutate: (store: Record<string, string>) => { changed: boolean; result: T }): T {
	const path = configPath(service);
	mkdirSync(dirname(path), { recursive: true });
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
	// Root (`sudo` with HOME kept) must not take the user's store away from them. A
	// replacement keeps the store's owner, which writing in place used to preserve.
	let owner: { uid: number; gid: number } | undefined;
	try {
		if (process.getuid?.() === 0) {
			const dirStat = statSync(dirname(path));
			owner = { uid: dirStat.uid, gid: dirStat.gid };
			try {
				const st = statSync(path);
				owner = { uid: st.uid, gid: st.gid };
			} catch { /* new store: the config directory's owner */ }
			if (owner.uid === 0) owner = undefined;
		}
		const store = readConfigStore(service, true);
		const { changed, result } = mutate(store);
		if (changed) {
			const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
			try {
				writeFileSync(tmp, JSON.stringify(store, null, 2), { flag: "wx", mode: 0o600 });
				chmodSync(tmp, 0o600);
				if (owner) chownSync(tmp, owner.uid, owner.gid);
				renameWithRetry(tmp, path);
			} finally { rmSync(tmp, { force: true }); }
		}
		return result;
	} finally {
		try {
			lock.release();
		} finally {
			if (owner) handLockBack(secretStoreLockPath(service), owner);
		}
	}
}

/** After a root write, give the lock directory and the records root left in it to the
 *  store's owner. Under `umask 077` root's records are 0600, and a lock whose records
 *  the owner cannot read stays held for them forever (`MACHINE_LOCKED`). Best effort. */
function handLockBack(lockDir: string, owner: { uid: number; gid: number }): void {
	try {
		chownSync(lockDir, owner.uid, owner.gid);
		for (const entry of readdirSync(lockDir)) {
			try { chownSync(join(lockDir, entry), owner.uid, owner.gid); } catch { /* gone or replaced meanwhile */ }
		}
	} catch { /* best effort */ }
}

// --- Public API ---

/** Retrieve a secret from the config file only (no OS keychain).
 *  Use for credentials that don't need OS-level security (e.g., per-instance CHR passwords). */
export function secretGetSync(service: string, name: string): string | null {
	return readConfigStore(service)[name] ?? null;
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
