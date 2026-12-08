/**
 * Credential storage for quickchr.
 *
 * Two separate credential scopes:
 *
 * 1. **MikroTik web account** — mikrotik.com login for CHR trial licensing.
 *    One set of credentials, no per-machine variation.
 *    Env vars: MIKROTIK_WEB_ACCOUNT / MIKROTIK_WEB_PASSWORD.
 *
 * 2. **Instance credentials** — per-CHR username/password for REST API, exec, SSH.
 *    Stored per data directory and machine name.  Created automatically during provisioning (the
 *    `quickchr` managed account) or explicitly via --user/--password.
 *
 * Both scopes live in secrets.ts's config-file store (`~/.config/quickchr/*.json`, 0600).
 * Neither touches the OS keychain (#410).
 */

import { secretStorePath, secretEntriesSync, secretGetSync, secretSetSync, secretDeleteMatchingSync, secretNamesSync, secretReplaceMatchingSync } from "./secrets.ts";
import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { getDataDir, listMachineNames, resolveMachineName } from "./state.ts";
import { credentialInput } from "./credential-input.ts";
import { QuickCHRError, type MachineState } from "./types.ts";

export interface MikrotikCredentials {
	account: string;
	password: string;
}

export interface InstanceCredentials {
	user: string;
	password: string;
}

export const STORED_IN_SECRETS_PASSWORD = "(stored in secrets)";

/** The `--add-user` user the managed login replaced as the stored login (#280): its name
 *  and a `Bun.password` hash, never the password. Kept in the instance's credential-store
 *  entry (0600), not in `machine.json`, and removed with that entry. */
export interface AddedUserVerifier {
	name: string;
	passwordHash: string;
}

/** Prefixed so an empty password (which `--add-user <name>` allows) still hashes:
 *  `Bun.password.hashSync("")` throws. */
function addedUserHashInput(password: string): string {
	return `quickchr-added-user:${password}`;
}

export function addedUserVerifier(user: { name: string; password: string }): AddedUserVerifier {
	return { name: user.name, passwordHash: Bun.password.hashSync(addedUserHashInput(user.password)) };
}

export function addedUserVerifierMatches(verifier: AddedUserVerifier, password: string): boolean {
	try {
		return Bun.password.verifySync(addedUserHashInput(password), verifier.passwordHash);
	} catch {
		return false;
	}
}

/** A marker, not a comparison with a potentially valid password value. */
export function isStoredUser(user: MachineState["user"]): boolean {
	return user?.passwordStored === true;
}

/** Resolve a pending user before boot; a missing secret must never become a password. */
export function resolveUserIntent(name: string, user: MachineState["user"]): { name: string; password: string } | undefined {
	if (!user || !isStoredUser(user)) return user;
	const stored = readInstanceCredentials(name, false);
	if (stored?.user !== user.name) {
		throw new QuickCHRError("STATE_ERROR", `Missing stored password for pending user on "${name}". Supply --add-user again before first start.`);
	}
	return { name: user.name, password: stored.password };
}

const WEB_SERVICE = "com.quickchr.mikrotik-web";
const INSTANCE_SERVICE = "com.quickchr.instance";

// --- MikroTik Web Account (licensing) ---

/** Read MikroTik web account credentials: both MIKROTIK_WEB_* env vars (or their _FILE
 *  forms), else the saved pair in the config-file store. Returns null when there is no
 *  complete pair in either. Never reads the OS keychain, so it never waits on a dialog.
 *  Async only for API compatibility: nothing here awaits. */
export async function getStoredCredentials(): Promise<MikrotikCredentials | null> {
	const { account: envAccount, password: envPassword } = licenseCredentialInputs();
	if (envAccount && envPassword) {
		return { account: envAccount, password: envPassword };
	}

	// One snapshot: a concurrent save replaces the file, and two reads could pair one
	// save's account with another's password.
	const { account, password } = secretEntriesSync(WEB_SERVICE);
	if (account && password) {
		return { account, password };
	}
	return null;
}

/** Explicit license inputs outrank their corresponding env source. An explicit half
 * may only be completed from env/files, never from another account in the store. */
export function licenseCredentialInputs(input: {
	account?: string | undefined;
	accountFile?: string | undefined;
	password?: string | undefined;
	passwordFile?: string | undefined;
} = {}, flagPrefix = "license-"): { account?: string | undefined; password?: string | undefined } {
	const account = credentialInput(input.account, input.accountFile, "account");
	const password = credentialInput(input.password, input.passwordFile, "password");
	// Validate env source conflicts even when a flag overrides their values. Do not
	// read an overridden file: a per-call flag can replace an unavailable env file.
	// An empty value counts as unset, as it does when the value is read below: CI often
	// exports `MIKROTIK_WEB_PASSWORD=` from an unset secret beside a mounted _FILE.
	for (const key of ["MIKROTIK_WEB_ACCOUNT", "MIKROTIK_WEB_PASSWORD"]) {
		if (process.env[key] && process.env[`${key}_FILE`] !== undefined) {
			throw new QuickCHRError("INVALID_ARGUMENT", `${key} and ${key}_FILE conflict: set only one.`);
		}
	}
	const resolved = {
		account: account ?? credentialInput(process.env.MIKROTIK_WEB_ACCOUNT || undefined, process.env.MIKROTIK_WEB_ACCOUNT_FILE, "MIKROTIK_WEB_ACCOUNT"),
		password: password ?? credentialInput(process.env.MIKROTIK_WEB_PASSWORD || undefined, process.env.MIKROTIK_WEB_PASSWORD_FILE, "MIKROTIK_WEB_PASSWORD"),
	};
	const explicit = Object.values(input).some((v) => v !== undefined);
	const fileSelected = process.env.MIKROTIK_WEB_ACCOUNT_FILE !== undefined || process.env.MIKROTIK_WEB_PASSWORD_FILE !== undefined;
	if ((explicit || fileSelected) && (!resolved.account || !resolved.password)) {
		const missing = resolved.account ? "password" : "account";
		throw new QuickCHRError("INVALID_ARGUMENT", `Credential supplied without --${flagPrefix}${missing}: pass the matching credential or set MIKROTIK_WEB_${missing.toUpperCase()} (or its _FILE form). To use the saved credential file instead, leave both out, and unset a MIKROTIK_WEB_*_FILE variable that names only one of the two.`);
	}
	return resolved;
}

const isWebEntry = (name: string) => name === "account" || name === "password";

/** Save MikroTik web account credentials to the config-file store, both in one update. */
export async function saveCredentials(account: string, password: string): Promise<void> {
	secretReplaceMatchingSync(WEB_SERVICE, isWebEntry, { account, password });
}

/** Delete stored MikroTik web account credentials from the config-file store. A pair
 *  an earlier quickchr saved in the OS keychain is not touched: MANUAL.md says how to
 *  remove it. */
export async function deleteCredentials(): Promise<void> {
	secretDeleteMatchingSync(WEB_SERVICE, isWebEntry);
}

/** Describe where MikroTik.com credentials are stored (for user-facing output). */
export function credentialStorageLabel(): string {
	return `config file (${secretStorePath(WEB_SERVICE)})`;
}

/** Describe where per-instance CHR logins are stored (for user-facing output). */
export function instanceCredentialStorageLabel(): string {
	return `config file (${secretStorePath(INSTANCE_SERVICE)})`;
}

// --- Per-Instance Credentials (CHR login) ---

/** The data directory's identity in an instance key: its real path, so a symlinked alias
 *  (or macOS's `/tmp` → `/private/tmp`) addresses the same entries. A directory that
 *  doesn't exist yet takes its nearest existing ancestor's real path plus the rest, so
 *  its key doesn't change once it is created. */
function dataDirIdentity(): string {
	const dir = resolve(getDataDir());
	let base = dir;
	const rest: string[] = [];
	for (;;) {
		try {
			return join(realpathSync.native(base), ...rest);
		} catch {
			const parent = dirname(base);
			if (parent === base) return dir;
			rest.unshift(basename(base));
			base = parent;
		}
	}
}

function instanceKey(machineName: string): string {
	return JSON.stringify([dataDirIdentity(), machineName]);
}

/** Decode only our scoped keys; legacy keys are plain machine names. */
function scopedInstance(key: string): [string, string] | null {
	try {
		const parts: unknown = JSON.parse(key);
		if (Array.isArray(parts) && parts.length === 2 && parts.every(p => typeof p === "string")) return parts as [string, string];
	} catch { /* legacy name */ }
	return null;
}

/** Read stored credentials for a CHR instance.  Returns null if none saved. */
export function getInstanceCredentials(machineName: string): InstanceCredentials | null {
	// Keyed by the saved spelling: machine names are case-insensitive (#417).
	const saved = resolveMachineName(machineName);
	return readInstanceCredentials(saved, true) ?? instanceAliases(saved).credentials;
}

/** Entries saved before #417 under another spelling of the machine `saved` (`lab` for the
 *  saved `Lab`), and the credentials they agree on. `null` credentials when there are
 *  none, or when they differ: there's no telling which one is current. The lookup is
 *  read-only. The next save writes the saved spelling, and that entry wins from then on. */
function instanceAliases(saved: string): { keys: string[]; credentials: InstanceCredentials | null } {
	const keys = aliasKeys(saved);
	const values = new Set<string>();
	for (const key of keys) {
		const parsed = parseInstanceCredentials(secretGetSync(INSTANCE_SERVICE, key));
		if (parsed !== null) values.add(JSON.stringify(parsed));
	}
	const credentials = values.size === 1 ? JSON.parse([...values][0] as string) as InstanceCredentials : null;
	return { keys, credentials };
}

/** Store keys saved before #417 under another spelling of the machine `saved`: in this
 *  data directory, or legacy unscoped keys in the default one (as `readInstanceCredentials()`
 *  allows). A spelling that is a saved machine of its own, or that another saved machine
 *  also answers to, is not this one's. */
function aliasKeys(saved: string): string[] {
	const folded = saved.toLowerCase();
	let machines: string[];
	try {
		machines = listMachineNames();
	} catch {
		return [];
	}
	if (machines.filter((n) => n.toLowerCase() === folded).length !== 1) return [];
	const isAlias = (name: string) => name !== saved && name.toLowerCase() === folded && !machines.includes(name);
	const dir = dataDirIdentity();
	return secretNamesSync(INSTANCE_SERVICE).filter((key) => {
		const scoped = scopedInstance(key);
		return scoped ? scoped[0] === dir && isAlias(scoped[1]) : !process.env.QUICKCHR_DATA_DIR && isAlias(key);
	});
}

function readInstanceCredentials(machineName: string, allowLegacy: boolean): InstanceCredentials | null {
	// Old entries have no directory identity. Only the default tree may use them;
	// an override must supply its credentials again rather than borrow another tree's.
	const raw = secretGetSync(INSTANCE_SERVICE, instanceKey(machineName))
		?? (allowLegacy && !process.env.QUICKCHR_DATA_DIR ? secretGetSync(INSTANCE_SERVICE, machineName) : null);
	return parseInstanceCredentials(raw);
}

function parseInstanceCredentials(raw: string | null): InstanceCredentials | null {
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw) as { user?: string; password?: string };
		if (parsed.user !== undefined && parsed.password !== undefined) {
			return { user: parsed.user, password: parsed.password };
		}
	} catch { /* corrupt entry */ }
	return null;
}

/** Save credentials for a CHR instance. */
export function saveInstanceCredentials(
	machineName: string,
	user: string,
	password: string,
): void {
	const key = instanceKey(resolveMachineName(machineName));
	// A new password for the same login keeps the `--add-user` verifier stored with it
	// (#280); a different login does not inherit it.
	let addedUser: AddedUserVerifier | undefined;
	try {
		const current = JSON.parse(secretGetSync(INSTANCE_SERVICE, key) ?? "null") as { user?: string; addedUser?: AddedUserVerifier } | null;
		if (current?.user === user && current.addedUser) addedUser = current.addedUser;
	} catch { /* corrupt entry: nothing to keep */ }
	secretSetSync(INSTANCE_SERVICE, key, JSON.stringify(addedUser ? { user, password, addedUser } : { user, password }));
}

/** Make `user`/`password` the machine's only stored login: the canonical entry is written
 *  and every other entry that answers for the machine (a legacy unscoped key, a pre-#417
 *  case alias) is removed in the same store update, so no older login survives a switch
 *  (#280). `addedUser` rides in the same entry. */
export function replaceInstanceCredentials(
	machineName: string,
	user: string,
	password: string,
	addedUser?: AddedUserVerifier | undefined,
): void {
	const saved = resolveMachineName(machineName);
	secretReplaceMatchingSync(INSTANCE_SERVICE, instanceKeyMatcher(saved), {
		[instanceKey(saved)]: JSON.stringify(addedUser ? { user, password, addedUser } : { user, password }),
	});
}

/** The {@link AddedUserVerifier} stored with the machine's login, if any. */
export function getAddedUserVerifier(machineName: string): AddedUserVerifier | null {
	const saved = resolveMachineName(machineName);
	const raw = secretGetSync(INSTANCE_SERVICE, instanceKey(saved));
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw) as { addedUser?: Partial<AddedUserVerifier> };
		const v = parsed.addedUser;
		if (v && typeof v.name === "string" && typeof v.passwordHash === "string") return { name: v.name, passwordHash: v.passwordHash };
	} catch { /* corrupt entry */ }
	return null;
}

/** Delete stored credentials for a CHR instance: the saved
 *  spelling's entry and any saved under another spelling before #417, so no older login
 *  answers afterwards. */
export function deleteInstanceCredentials(machineName: string): void {
	const isOurs = instanceKeyMatcher(resolveMachineName(machineName));
	secretDeleteMatchingSync(INSTANCE_SERVICE, isOurs);
}

/** Record every store entry {@link deleteInstanceCredentials} would remove for the machine,
 *  and return a function that puts exactly those entries back, removing any written since.
 *  A reset, removal or state save that fails restores the store with it. Restoring the
 *  one login `getInstanceCredentials()` returned would lose an entry under another
 *  spelling that holds a different login (#417 review). */
export function snapshotInstanceCredentials(machineName: string): () => void {
	const saved = resolveMachineName(machineName);
	const isOurs = instanceKeyMatcher(saved);
	const entries: Record<string, string> = {};
	for (const key of secretNamesSync(INSTANCE_SERVICE)) {
		if (!isOurs(key)) continue;
		const value = secretGetSync(INSTANCE_SERVICE, key);
		if (value !== null) entries[key] = value;
	}
	return () => secretReplaceMatchingSync(INSTANCE_SERVICE, instanceKeyMatcher(saved), entries);
}

/** Whether a store key holds the machine `saved`'s login: its scoped key, a legacy
 *  unscoped one in the default tree, or one saved under another spelling. */
function instanceKeyMatcher(saved: string): (key: string) => boolean {
	const key = instanceKey(saved);
	const aliases = new Set(aliasKeys(saved));
	return (name) => name === key || aliases.has(name) || (!process.env.QUICKCHR_DATA_DIR && name === saved);
}

/** Remove every credential key that names the same orphan directory. */
export function deleteMatchingInstanceCredentials(matches: (name: string) => boolean): void {
	const dir = dataDirIdentity();
	secretDeleteMatchingSync(INSTANCE_SERVICE, key => {
		const scoped = scopedInstance(key);
		return scoped ? scoped[0] === dir && matches(scoped[1]) : !process.env.QUICKCHR_DATA_DIR && matches(key);
	});
}
