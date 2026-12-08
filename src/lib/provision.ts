/**
 * Post-boot provisioning — user creation, admin disable via REST API,
 * with a console transport fallback when REST is unavailable.
 * cspell:ignore NUL
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { QuickCHRError, type ManagedSshKey } from "./types.ts";
import { addedUserVerifier, replaceInstanceCredentials, saveInstanceCredentials } from "./credentials.ts";
import { generatePassword } from "./password.ts";
import { waitForBoot } from "./qemu.ts";
import { consoleExec } from "./console.ts";
import { createLogger, type ProgressLogger } from "./log.ts";
import { restGet, restPost, restPatch } from "./rest.ts";

/** The default user name created by quickchr for managed CHR access. */
export const QUICKCHR_USER = "quickchr";

/** Factory login of a fresh CHR. First-boot provisioning acts as this user; a
 *  post-boot caller passes the machine's stored login instead (#280). */
const FACTORY_ADMIN_AUTH = `Basic ${btoa("admin:")}`;

/** A RouterOS login, for the console transport and REST basic auth alike. */
export interface LoginCredentials {
	user: string;
	password: string;
}

/** The Basic auth header for `login`. `btoa` only takes Latin-1, the encoding every
 *  other quickchr REST call uses too; a character outside it is a local input error,
 *  reported as one rather than retried as if the guest had not answered. */
function basicAuthOf(login: LoginCredentials): string {
	try {
		return `Basic ${btoa(`${login.user}:${login.password}`)}`;
	} catch {
		throw new QuickCHRError(
			"INVALID_ARGUMENT",
			`The login for user "${login.user}" contains a character outside Latin-1, which quickchr cannot send as REST basic auth.`,
		);
	}
}

export interface ProvisionResult {
	/** The machine's login after provisioning: the user its credentials are stored for
	 *  (or null if none was created). With `secureLogin` this is the managed
	 *  `quickchr` user, even when an `--add-user` user was created next to it (#280). */
	user: { name: string; password: string } | null;
	/** The `--add-user` user, when one was created next to the managed `quickchr` user.
	 *  Its credentials are not stored: the caller supplied them. */
	addedUser?: { name: string; password: string } | undefined;
	/** The managed SSH key installed for that user, if provisioning installed one
	 *  (issue #74). Absent when no key was installed. */
	managedSshKey?: ManagedSshKey | undefined;
}

async function readUser(httpPort: number, auth: string, name: string): Promise<Record<string, unknown> | undefined> {
	// Fetch the full user list and filter client-side.  RouterOS REST filter
	// query syntax differs across versions and is unreliable for name-based
	// lookups; fetching all users is safe given the small number of entries.
	const { status, body } = await restGet(
		`http://127.0.0.1:${httpPort}/rest/user`,
		auth,
		5000,
	);

	if (status < 200 || status >= 300) {
		throw new QuickCHRError(
			"PROCESS_FAILED",
			`Failed to read user list: HTTP ${status} — ${body}`,
		);
	}

	let users: Record<string, unknown>[];
	try { users = JSON.parse(body) as Record<string, unknown>[]; } catch {
		return undefined;
	}
	if (!Array.isArray(users)) return undefined;
	return users.find((u) => u.name === name);
}

/** Wait for the REST API to be fully ready on a fresh (unprovisioned) CHR.
 *
 * Delegates to the shared waitForBoot which guards against the startup race
 * (wrong body briefly after boot) and requires two consecutive stable
 * responses before declaring boot complete. */
async function waitForRest(
	httpPort: number,
	timeoutMs: number = 60_000,
	auth: string = FACTORY_ADMIN_AUTH,
): Promise<void> {
	const booted = await waitForBoot(httpPort, timeoutMs, auth);
	if (!booted) {
		throw new QuickCHRError("BOOT_TIMEOUT", "REST API did not become available");
	}
}

/** Wait until RouterOS actually accepts `auth`, returning how long that took.
 *
 * Deliberately *not* `waitForBoot()`: that one counts 401/403 as ready, because
 * for a liveness probe an auth rejection still proves `www` is answering. Here
 * a 401 is the thing being waited out, so it needs the opposite predicate.
 *
 * **This is hardening and an instrument, not a proven fix for #69.** The known
 * symptom is a 401 on the first request made with freshly created credentials —
 * four Windows CI legs across runs 35135008624 and 35386692051, always on the
 * path that does no work between `createUser()` and that request. A local
 * attempt to reproduce it found no window to close: on an Intel host against
 * CHR 7.24.4 (x86 guest), a new user authenticated on attempt #1, 6/6, under
 * both TCG and HVF. So the cause of the CI 401 is still open, and this wait
 * does not claim to explain it.
 *
 * What it does buy: `createUser()` can no longer resolve while a `full`-group
 * user's own credentials are rejected, and the outcome is measured either way.
 * (Limited groups are exempt — see the table at the call site: a valid user
 * without `rest-api` answers 401, which is indistinguishable from the symptom.) If the CI
 * 401 is any kind of timing window, this closes it *and* the returned figure
 * says how wide it was on that platform — which is the quantification #69 asks
 * for. If it is not a timing window, the wait exhausts its budget and fails
 * saying so, which is a far stronger signal than today's bare 401.
 *
 * Reports `attempts` alongside `elapsedMs`, and **`attempts` is the load-bearing
 * number**. Elapsed time cannot tell a retry from a slow request: a first
 * authentication with a new password costs a few hundred ms of ordinary request
 * latency on an emulated guest, so an elapsed-only figure reads as a wait when
 * nothing waited. `attempts === 1` means there was no window, whatever the
 * clock says. (This is not hypothetical — it is the error the first pass at
 * this investigation made; see `provisioning.instructions.md`.) */
export async function waitForAuth(
	httpPort: number,
	auth: string,
	timeoutMs: number = 30_000,
): Promise<{ attempts: number; elapsedMs: number }> {
	const url = `http://127.0.0.1:${httpPort}/rest/system/resource`;
	const start = Date.now();
	const deadline = start + timeoutMs;
	let lastStatus: number | undefined;
	let attempts = 0;

	while (Date.now() < deadline) {
		attempts++;
		// Bound each request by what is left of the budget, so a stalled request
		// cannot push the whole wait past the deadline it advertises.
		const remaining = deadline - Date.now();
		try {
			const { status } = await restGet(url, auth, Math.min(5_000, remaining));
			if (status >= 200 && status < 300) return { attempts, elapsedMs: Date.now() - start };
			// 401/403 is the propagation window. 5xx also occurs briefly after a
			// user-database change, and is equally transient, so both are polled
			// out rather than one being singled out as "the" expected status.
			lastStatus = status;
		} catch { /* transport error mid-transition — keep polling */ }
		await Bun.sleep(250);
	}

	throw new QuickCHRError(
		"PROCESS_FAILED",
		`Credentials were not accepted within ${timeoutMs}ms over ${attempts} attempt(s) ` +
		`(last HTTP status: ${lastStatus ?? "no response"}) — ` +
		"the user record exists but RouterOS is not authenticating it",
	);
}

/** Create a user via the REST API. */
export async function createUser(
	httpPort: number,
	name: string,
	password: string,
	group: string = "full",
	logger?: ProgressLogger,
	/** Budget for the post-visibility authentication wait. Injectable so tests
	 *  can exercise the failure path without burning the 30 s default. */
	authTimeoutMs: number = 30_000,
	/** Who creates the user. Factory `admin:` on a first boot; a post-boot caller
	 *  passes the machine's stored login (#280). */
	actorAuth: string = FACTORY_ADMIN_AUTH,
): Promise<void> {
	await waitForRest(httpPort, 60_000, actorAuth);

	const auth = actorAuth;
	const { status, body: respBody } = await restPost(
		`http://127.0.0.1:${httpPort}/rest/user/add`,
		auth,
		{ name, password, group },
		10_000,
	);

	if (status < 200 || status >= 300) {
		throw new QuickCHRError(
			"PROCESS_FAILED",
			`Failed to create user "${name}": HTTP ${status} — ${respBody}`,
		);
	}

	// RouterOS can acknowledge /user/add before the user record becomes visible.
	// Verify visibility (and group) so callers get deterministic behavior.
	const expectedGroup = group.trim().toLowerCase();
	const deadline = Date.now() + 30_000;
	let visible = false;
	while (Date.now() < deadline) {
		try {
			const user = await readUser(httpPort, auth, name);
			if (user) {
				const actualGroup = String(user.group ?? "").trim().toLowerCase();
				if (!actualGroup) {
					await Bun.sleep(500);
					continue;
				}
				if (actualGroup !== expectedGroup) {
					throw new QuickCHRError(
						"PROCESS_FAILED",
						`User "${name}" created with unexpected group (expected=${expectedGroup}, actual=${actualGroup})`,
					);
				}
				visible = true;
				break;
			}
		} catch (e) {
			// Rethrow deliberate group mismatch errors; retry transient HTTP failures
			if (e instanceof QuickCHRError && e.message.includes("unexpected group")) throw e;
		}

		await Bun.sleep(500);
	}

	if (!visible) {
		throw new QuickCHRError(
			"PROCESS_FAILED",
			`User "${name}" creation was acknowledged but did not become visible in RouterOS`,
		);
	}

	// Only the `full` group is gated, because only there does "the probe answers
	// 2xx" mean "the credentials work". RouterOS separates authentication from
	// authorization, and a correctly created user in a limited group cannot
	// answer this probe at all. Measured on CHR 7.24.4 by creating one user per
	// group and issuing GET /rest/system/resource as that user:
	//
	//   group policy                              | status
	//   ------------------------------------------|---------------------------
	//   local,ssh,winbox,read      (no rest-api)   | 401 Unauthorized
	//   local,ssh,winbox,rest-api,write (no read)  | 500 std failure: not allowed (9)
	//   local,winbox,rest-api,read (no web)        | 500 std failure: not allowed (9)
	//   read / write / full (defaults)             | 200
	//
	// The 401 is byte-identical to #69's symptom, so no amount of polling can
	// tell an unauthorized user from a credential that has not propagated, and the 500 is
	// a permanent condition this wait would poll through to its deadline. Gating
	// those would turn a correctly created user into a 30 s stall and a false
	// "not authenticating" failure. `provision()` only ever creates `full`.
	if (expectedGroup !== "full") {
		logger?.debug(
			`user "${name}" created in group "${group}" — authentication gate skipped: ` +
			"only the full group is known to be REST-verifiable",
		);
		return;
	}

	// Deliberately outside the loop above. waitForAuth() throws a QuickCHRError,
	// and that catch swallows every QuickCHRError except the group mismatch — so
	// running it inside would discard the one diagnostic this wait exists to
	// produce and report "did not become visible" for a user that plainly is.
	//
	// "Visible in /rest/user" was the whole done-when here, which is a weaker
	// promise than every caller relies on: they use the credentials next.
	const { attempts, elapsedMs } = await waitForAuth(
		httpPort,
		`Basic ${btoa(`${name}:${password}`)}`,
		authTimeoutMs,
	);
	// attempts is the signal; elapsedMs alone cannot separate a retry from a slow
	// first authentication on an emulated guest. The earlier attempts are only
	// known to have not-succeeded — waitForAuth also polls through 5xx and
	// transport errors — so they are not reported as rejections.
	logger?.debug(
		`user "${name}" accepted after ${attempts} attempt(s), ${elapsedMs}ms` +
		(attempts > 1 ? ` — ${attempts - 1} earlier probe(s) did not succeed (#69)` : ""),
	);
}

/** Disable the admin user via the REST API. */
export async function disableAdmin(httpPort: number, verifyAuth?: string): Promise<void> {
	await waitForRest(httpPort);

	const adminAuth = `Basic ${btoa("admin:")}`;

	// Prefer alternate credentials when available — RouterOS silently ignores
	// a user disabling itself via REST PATCH (returns 200 but no-ops).
	// The newly-created user with "full" group can disable admin reliably.
	const actionAuth = verifyAuth ?? adminAuth;

	// Look up admin's internal .id (e.g. "*1") so we can target it precisely.
	// RouterOS REST action endpoints interpret `numbers` as position/ID, not name,
	// so `numbers: "admin"` silently no-ops. PATCH by .id is reliable: the `*`
	// in the ID is a sub-delimiter (RFC 3986 path segments) and is NOT
	// percent-encoded by the WHATWG URL constructor or Bun's fetch.
	//
	// Retry the lookup: the /rest/user endpoint can return wrong data or HTTP 500
	// briefly after boot (startup race). Poll until we get a valid admin record.
	let adminUser: Record<string, unknown> | undefined;
	const lookupDeadline = Date.now() + 15_000;
	while (Date.now() < lookupDeadline) {
		try {
			adminUser = await readUser(httpPort, actionAuth, "admin");
			if (adminUser?.[".id"]) break;
		} catch {
			// Transient error (HTTP 500 during startup, auth propagation) — retry
		}
		await Bun.sleep(500);
	}
	if (!adminUser) {
		throw new QuickCHRError("PROCESS_FAILED", "Cannot disable admin: user not found in user list after 15s of retries");
	}
	const adminId = String(adminUser[".id"] ?? "");
	if (!adminId) {
		throw new QuickCHRError("PROCESS_FAILED", "Cannot disable admin: user record has no .id");
	}

	const { status: patchStatus, body: patchRawBody } = await restPatch(
		`http://127.0.0.1:${httpPort}/rest/user/${adminId}`,
		actionAuth,
		{ disabled: "yes" },
		10_000,
	);

	if (patchStatus < 200 || patchStatus >= 300) {
		throw new QuickCHRError(
			"PROCESS_FAILED",
			`Failed to disable admin: HTTP ${patchStatus} — ${patchRawBody}`,
		);
	}

	// Validate the PATCH response body — RouterOS returns the updated user object.
	// If the response confirms disabled=true, we know the change was applied.
	// If the response body is unexpected (boot race), fall through to verification loop.
	let patchConfirmed = false;
	try {
		const patchBody = JSON.parse(patchRawBody) as Record<string, unknown>;
		const patchDisabled = String(patchBody?.disabled ?? "");
		patchConfirmed = patchDisabled === "true" || patchDisabled === "yes";
	} catch { /* non-JSON body — fall through to verification loop */ }

	if (patchConfirmed) return;

	// PATCH didn't confirm the change in its body — poll until the change is visible.
	const readAuth = verifyAuth ?? adminAuth;
	let lastDiag = "";
	const deadline = Date.now() + 45_000;
	while (Date.now() < deadline) {
		// Primary: read admin user via alternate creds and check the disabled field.
		try {
			const user = await readUser(httpPort, readAuth, "admin");
			const d = String(user?.disabled ?? "");
			if (d === "yes" || d === "true") return;
			lastDiag = `readUser(auth=${verifyAuth ? "verifyAuth" : "adminAuth"}) returned disabled=${JSON.stringify(user?.disabled)}`;
		} catch (e) {
			lastDiag = `readUser threw: ${e instanceof Error ? e.message : String(e)}`;
		}

		// Secondary: if admin credentials get 401, admin auth is rejected = disabled.
		try {
			const { status: probeStatus } = await restGet(
				`http://127.0.0.1:${httpPort}/rest/system/resource`,
				adminAuth,
				3000,
			);
			if (probeStatus === 401) return;
		} catch { /* ignore */ }

		await Bun.sleep(500);
	}

	throw new QuickCHRError(
		"PROCESS_FAILED",
		`Admin disable timed out after 45s — admin user is still enabled. Last diagnostic: ${lastDiag}`,
	);
}

/** Provision a CHR via the serial console — fallback when REST is unavailable.
 *  Creates the users and optionally disables admin by sending RouterOS CLI commands
 *  over the serial socket. Users are created as admin with an empty password (fresh
 *  CHR); `storedLogin` is the one whose credentials are saved. */
async function consoleProvision(
	machineDir: string,
	storeLogin: (login: { name: string; password: string }) => void,
	users: Array<{ name: string; password: string }>,
	storedLogin: { name: string; password: string } | null,
	shouldDisableAdmin: boolean,
	logger?: ProgressLogger,
	portBase?: number,
): Promise<void> {
	const log = logger ?? createLogger();

	for (const user of users) {
		log.status(`  Creating user "${user.name}" via serial console...`);
		// RouterOS CLI syntax: /user add name=... password=... group=full
		const { output, framed } = await consoleExec(
			machineDir,
			`/user add name=${routerosString(user.name)} password=${routerosString(user.password)} group=full`,
			"admin",
			"",
			30_000,
			portBase,
		);
		// The console reports a rejection inline, with no status code. The raw reply can
		// carry repainted or wrapped pieces of the echoed command, password included, so
		// neither error quotes it.
		if (CONSOLE_REJECTION_PATTERN.test(output)) {
			throw new QuickCHRError("EXEC_FAILED", `RouterOS rejected creating user "${user.name}" on the serial console: ${consoleRejectionSummary(output)}`);
		}
		// An unframed reply could not be delimited, so it is no evidence the command ran.
		if (!framed) {
			throw new QuickCHRError("EXEC_FAILED", `Could not confirm creating user "${user.name}" on the serial console: the reply was not delimited.`);
		}
		log.debug(`User "${user.name}" created via console`);
	}
	if (storedLogin) storeLogin(storedLogin);

	if (shouldDisableAdmin) {
		log.status("  Disabling admin via serial console...");
		// Use newly-created user to disable admin — RouterOS silently ignores
		// disabling your own account while the current session is authenticated as that user.
		const disableUser = storedLogin?.name ?? "admin";
		const disablePass = storedLogin?.password ?? "";
		await consoleExec(machineDir, "/user set [find name=admin] disabled=yes", disableUser, disablePass, 30_000, portBase);
		log.debug("Admin disabled via console");
	}
}

/** What a console reply to `/user add` was rejected with, safe to show: only the
 *  rejection marker that matched, never console text. The reply can carry repainted or
 *  wrapped pieces of the echoed command, and no amount of line filtering or redaction
 *  is reliable against a password split or re-spaced across them. */
export function consoleRejectionSummary(output: string): string {
	const marker = output.match(CONSOLE_REJECTION_PATTERN)?.[0]?.toLowerCase();
	return marker
		? `RouterOS replied with "${marker}" (the console text is withheld because it can echo the password)`
		: "RouterOS rejected it (the console text is withheld because it can echo the password)";
}

/** A RouterOS CLI string literal: double-quoted, with `\`, `"` and `$` escaped, so a
 *  user-supplied value cannot end the string or expand a variable. */
export function routerosString(value: string): string {
	// The serial console is line-oriented: a line break would end the command early
	// and type the rest as a second one.
	// biome-ignore lint/suspicious/noControlCharactersInRegex: matching them is the point
	if (/[\u0000-\u001f\u007f]/.test(value)) {
		throw new QuickCHRError("INVALID_ARGUMENT", "A value typed on the RouterOS serial console cannot contain control characters (line breaks, tabs).");
	}
	return `"${value.replace(/[\\"$]/g, (c) => `\\${c}`)}"`;
}

/**
 * Console markers that mean RouterOS rejected a `/user/ssh-keys/add`. RouterOS
 * reports rejection inline (no status code) — these are the parser/command error
 * prefixes it emits. Kept deliberately specific (not bare "expected"/"invalid",
 * which appear in benign output) so it doesn't false-positive. Exported so the
 * ssh-keys lab runner classifies rejections identically instead of duplicating it.
 */
export const SSH_KEY_REJECTION_PATTERN = /failure:|syntax error|no such item|bad command name|expected end of/i;
/** The same markers, for any console command quickchr runs to change the guest. */
const CONSOLE_REJECTION_PATTERN = SSH_KEY_REJECTION_PATTERN;

/** Managed-key algorithm quickchr generates. Grounded as accepted across the
 *  provisioning floor (7.20.8) and current stable in REPORT.md — issue #74. */
const MANAGED_SSH_KEY_ALGORITHM = "ed25519";
export const SSH_NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";

/** OpenSSH's `-F <config>` needs a file it can actually open — Win32-OpenSSH's
 *  config-file loader rejects the null device itself ("Can't open user config
 *  file NUL: No such file or directory", exit 255; grounded on windows-latest
 *  OpenSSH_10.3p1 in issue #87), unlike POSIX where /dev/null opens fine as an
 *  empty config. A real empty file on disk is the config-suppression trick
 *  that works identically on every platform, so `-F` always gets one of these
 *  instead of {@link SSH_NULL_DEVICE}. */
export async function ensureEmptySshConfig(dir: string): Promise<string> {
	const path = join(dir, "empty_ssh_config");
	await Bun.write(path, "");
	return path;
}

export type SshKeyListRow = {
	user?: string;
	info?: string;
	"key-owner"?: string;
	"key-type"?: string;
	fingerprint?: string;
};

function sshKeyOwner(row: SshKeyListRow): string {
	return row.info ?? row["key-owner"] ?? "";
}

export function opensshSha256Fingerprint(publicKey: string): string | undefined {
	const keyBlob = publicKey.trim().split(/\s+/)[1];
	if (!keyBlob) return undefined;
	try {
		const digest = createHash("sha256").update(Buffer.from(keyBlob, "base64")).digest("base64").replace(/=+$/, "");
		return `SHA256:${digest}`;
	} catch {
		return undefined;
	}
}

function normalizeSshFingerprint(fingerprint: string): string {
	return fingerprint.replace(/=+$/, "");
}

/** Is `row` the managed key for `username`? The fingerprint identifies the key when
 *  both sides have one; the comment is only the fallback for a row without one. A
 *  comment can change on the host (an edited `.pub`) while the key stays the same, and
 *  matching on it then would add the same key a second time. */
export function matchesManagedSshKey(row: SshKeyListRow, username: string, keyComment: string, fingerprint?: string): boolean {
	if (row.user !== username) return false;
	if (row["key-type"] && row["key-type"] !== MANAGED_SSH_KEY_ALGORITHM) return false;
	if (fingerprint && row.fingerprint) return normalizeSshFingerprint(row.fingerprint) === normalizeSshFingerprint(fingerprint);
	return sshKeyOwner(row) === keyComment;
}

const SSH_KEY_LIST_BUDGET_MS = 30_000;

export interface SshKeyListingVerification {
	listed: boolean;
	attempts: number;
	elapsedMs: number;
	lastDiagnostic: string;
}

/** Wait for RouterOS to expose the generated key through `/user/ssh-keys`.
 *  A request receives the full remaining convergence budget because the first
 *  read of this endpoint can itself take many seconds under TCG. */
export async function waitForManagedSshKeyListing(
	httpPort: number,
	auth: string,
	username: string,
	keyComment: string,
	fingerprint: string,
	timeoutMs = SSH_KEY_LIST_BUDGET_MS,
): Promise<SshKeyListingVerification> {
	const startedAt = Date.now();
	const deadline = startedAt + timeoutMs;
	let attempts = 0;
	let lastDiagnostic = "no REST attempt completed";

	while (Date.now() < deadline) {
		attempts++;
		const remainingMs = Math.max(1, deadline - Date.now());
		try {
			const { status, body } = await restGet(
				`http://127.0.0.1:${httpPort}/rest/user/ssh-keys`,
				auth,
				remainingMs,
			);
			if (status >= 200 && status < 300) {
				let keys: SshKeyListRow[] | undefined;
				try {
					keys = JSON.parse(body) as SshKeyListRow[];
				} catch (parseErr) {
					lastDiagnostic = `HTTP ${status}: non-JSON body (${String(parseErr)}): ${body}`;
				}
				if (Array.isArray(keys)) {
					if (keys.some((key) => matchesManagedSshKey(key, username, keyComment, fingerprint))) {
						return { listed: true, attempts, elapsedMs: Date.now() - startedAt, lastDiagnostic: body };
					}
					lastDiagnostic = `HTTP ${status}: no matching key in ${keys.length} row(s)`;
				} else if (keys !== undefined) {
					lastDiagnostic = `HTTP ${status}: expected an array, received ${body}`;
				}
			} else {
				lastDiagnostic = `HTTP ${status}: ${body}`;
			}
		} catch (e) {
			lastDiagnostic = String(e);
		}

		const sleepMs = Math.min(500, Math.max(0, deadline - Date.now()));
		if (sleepMs > 0) await Bun.sleep(sleepMs);
	}

	return { listed: false, attempts, elapsedMs: Date.now() - startedAt, lastDiagnostic };
}

/** Cap on the diagnostic text surfaced from a failed batch-login probe — enough
 *  to see the ssh client's actual error, not so much a noisy client fills logs. */
const BATCH_LOGIN_DIAGNOSTIC_LIMIT = 2000;

interface BatchLoginResult {
	verified: boolean;
	/** ssh's combined stdout+stderr (or the spawn error), truncated. Always
	 *  populated so a failure is diagnosable instead of collapsing to a bool
	 *  (issue #87 — this was the missing piece on the first Windows CI run). */
	diagnostic: string;
}

/** Attempt a real host-OpenSSH batch login with the managed private key — the
 *  exact mode (`BatchMode=yes`, `PasswordAuthentication=no`, `IdentitiesOnly=yes`,
 *  ignoring ssh_config) that centrs and the #71 descriptor need. Verified only
 *  on a clean passwordless login. Best-effort: never throws, and is killed after
 *  15s rather than hanging provisioning. */
async function verifyBatchLogin(sshPort: number, username: string, privateKeyPath: string): Promise<BatchLoginResult> {
	// No SSH port forwarded (or not passed in) → can't prove batch auth from the host.
	if (!sshPort || sshPort <= 0) return { verified: false, diagnostic: "no SSH port forwarded" };
	try {
		const emptyConfig = await ensureEmptySshConfig(dirname(privateKeyPath));
		const proc = Bun.spawn(
			[
				"ssh",
				"-F", emptyConfig,
				"-o", "StrictHostKeyChecking=no",
				"-o", `UserKnownHostsFile=${SSH_NULL_DEVICE}`,
				"-o", "PasswordAuthentication=no",
				"-o", "IdentitiesOnly=yes",
				"-o", "BatchMode=yes",
				"-o", "ConnectTimeout=10",
				"-i", privateKeyPath,
				`${username}@127.0.0.1`, "-p", String(sshPort),
				':put "quickchr-ssh-batch-ok"',
			],
			{ stdout: "pipe", stderr: "pipe", stdin: "ignore" },
		);
		const timer = setTimeout(() => { try { proc.kill(); } catch { /* already gone */ } }, 15_000);
		try {
			const [out, err] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
			]);
			const exitCode = await proc.exited;
			const combined = (out + err).trim();
			const verified = combined.includes("quickchr-ssh-batch-ok");
			const diagnostic = verified
				? "ok"
				: `exit ${exitCode}: ${(combined || "<no output>").slice(0, BATCH_LOGIN_DIAGNOSTIC_LIMIT)}`;
			return { verified, diagnostic };
		} finally {
			clearTimeout(timer);
		}
	} catch (e) {
		return { verified: false, diagnostic: `ssh spawn failed: ${String(e)}` };
	}
}

/** The managed keypair under `<machineDir>/ssh/`, created when absent.
 *
 *  An existing pair is reused rather than replaced: `ssh-keygen -f <path>` on an existing
 *  file exits 1 ("already exists"), and a pair left by an earlier attempt (a first-boot
 *  install whose verification failed, or a `set --secure-login` that stopped part-way)
 *  may already be on the guest. A private key without its `.pub` is regenerated. */
async function ensureManagedKeypair(sshDir: string, defaultComment: string): Promise<{
	privateKeyPath: string;
	publicKey: string;
	comment: string;
	reused: boolean;
	/** False when the public key could not be checked against the private key (no
	 *  usable `ssh-keygen -y`): it may then serve a listing lookup, never a guest write. */
	matchesPrivate: boolean;
}> {
	mkdirSync(sshDir, { recursive: true });
	const privateKeyPath = join(sshDir, "id_ed25519");
	const publicKeyPath = `${privateKeyPath}.pub`;

	const parsePublic = (text: string) => {
		const [type, blob, ...rest] = text.trim().split(/\s+/);
		return type === `ssh-${MANAGED_SSH_KEY_ALGORITHM}` && blob ? { type, blob, comment: rest.join(" ") } : undefined;
	};

	if (existsSync(privateKeyPath)) {
		// The private key may be the one on the guest, so it is never replaced while it
		// exists: a `.pub` that is missing, damaged or not this key's is derived from it
		// again. `-P ""` makes a passphrase-protected key fail instead of prompting.
		const stored = existsSync(publicKeyPath) ? parsePublic(await Bun.file(publicKeyPath).text()) : undefined;
		let derived: { exitCode: number | null; stdout: Uint8Array; stderr: Uint8Array };
		try {
			derived = Bun.spawnSync(["ssh-keygen", "-y", "-P", "", "-f", privateKeyPath], { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
		} catch (e) {
			derived = { exitCode: null, stdout: new Uint8Array(), stderr: new TextEncoder().encode(`ssh-keygen could not run: ${String(e)}`) };
		}
		const fromPrivate = derived.exitCode === 0 ? parsePublic(new TextDecoder().decode(derived.stdout)) : undefined;
		let pub = stored;
		if (fromPrivate && stored?.blob !== fromPrivate.blob) {
			// OpenSSH prints the key's own comment with it; keep that, since it is what the
			// guest listing was matched on. Only a comment-less key gets the default.
			pub = fromPrivate;
			await Bun.write(publicKeyPath, `${pub.type} ${pub.blob} ${pub.comment || defaultComment}\n`);
		}
		// With no derivation to check against, a `.pub` that parses is returned flagged as
		// unchecked: it can find a key already on the guest, but is never added to it.
		if (!pub) {
			throw new QuickCHRError(
				"STATE_ERROR",
				`The managed SSH key at ${privateKeyPath} has no usable public key and one could not be derived from it ` +
				`(${new TextDecoder().decode(derived.stderr).trim() || `exit ${derived.exitCode}`}). It is left in place; ` +
				"move it aside only if the guest does not use it.",
			);
		}
		const comment = pub.comment || defaultComment;
		return { privateKeyPath, publicKey: `${pub.type} ${pub.blob} ${comment}`, comment, reused: true, matchesPrivate: !!fromPrivate };
	}
	rmSync(publicKeyPath, { force: true });

	const keygen = Bun.spawnSync(
		["ssh-keygen", "-t", MANAGED_SSH_KEY_ALGORITHM, "-f", privateKeyPath, "-N", "", "-C", defaultComment],
		{ stdout: "pipe", stderr: "pipe" },
	);
	if (keygen.exitCode !== 0) {
		throw new QuickCHRError("SPAWN_FAILED", `ssh-keygen failed: ${new TextDecoder().decode(keygen.stderr)}`);
	}
	const publicKey = (await Bun.file(publicKeyPath).text()).trim();
	return { privateKeyPath, publicKey, comment: defaultComment, reused: false, matchesPrivate: true };
}

/** Is this exact key already installed for `username`? `"unknown"` when the listing
 *  could not be read within the budget — a failed read is not evidence of absence, and
 *  treating it as absence would write to the guest on a transient error. */
async function managedSshKeyListing(
	httpPort: number,
	auth: string,
	username: string,
	keyComment: string,
	fingerprint: string,
	budgetMs = SSH_KEY_LIST_BUDGET_MS,
): Promise<{ state: "listed" | "absent" | "unknown"; diagnostic: string }> {
	const deadline = Date.now() + budgetMs;
	let diagnostic = "no REST attempt completed";
	while (Date.now() < deadline) {
		try {
			const { status, body } = await restGet(`http://127.0.0.1:${httpPort}/rest/user/ssh-keys`, auth, Math.max(1, deadline - Date.now()));
			if (status >= 200 && status < 300) {
				const keys = JSON.parse(body) as unknown;
				if (Array.isArray(keys)) {
					const listed = (keys as SshKeyListRow[]).some((key) => matchesManagedSshKey(key, username, keyComment, fingerprint));
					return { state: listed ? "listed" : "absent", diagnostic: `HTTP ${status}: ${keys.length} row(s)` };
				}
				diagnostic = `HTTP ${status}: expected an array, received ${body.slice(0, 200)}`;
			} else {
				diagnostic = `HTTP ${status}: ${body.slice(0, 200)}`;
			}
		} catch (e) {
			diagnostic = String(e);
		}
		const sleepMs = Math.min(1_000, Math.max(0, deadline - Date.now()));
		if (sleepMs > 0) await Bun.sleep(sleepMs);
	}
	return { state: "unknown", diagnostic };
}

/**
 * Install the managed ed25519 key on the CHR for `username`, then verify it works for
 * a host-OpenSSH batch login.
 * Keys are stored in `<machineDir>/ssh/id_ed25519` (private) and `.pub` (public); an
 * existing pair is reused, and a key the guest already lists is not added again.
 * This enables SSH transport without passwords for the quickchr managed user.
 *
 * `actor` is the login the console session and the REST listing use: factory `admin`
 * with an empty password on a first boot, the machine's stored login after it (#280).
 *
 * Returns the {@link ManagedSshKey} fact (key path, algorithm, and whether a real
 * `BatchMode=yes` login succeeded) so callers can persist it for the #71 descriptor.
 * The batch login itself is best-effort here: an unverified key is returned with
 * `batchVerified: false`, and the caller decides whether that is a failure.
 */
export async function installSshKey(
	httpPort: number,
	sshPort: number,
	username: string,
	machineName: string,
	machineDir: string,
	portBase?: number,
	logger?: ProgressLogger,
	actor: LoginCredentials = { user: "admin", password: "" },
): Promise<ManagedSshKey & { batchDiagnostic: string }> {
	const { privateKeyPath, publicKey: pubKey, comment: keyComment, reused, matchesPrivate } = await ensureManagedKeypair(
		join(machineDir, "ssh"),
		`quickchr@${machineName}`,
	);
	const expectedFingerprint = opensshSha256Fingerprint(pubKey);
	if (!expectedFingerprint) {
		throw new QuickCHRError("PROCESS_FAILED", "Could not compute fingerprint for quickchr-generated SSH public key");
	}
	const actorAuth = basicAuthOf(actor);

	// A reused pair may already be on the guest; adding it again would leave two rows.
	// A listing that cannot be read stops here rather than guessing either way.
	let alreadyListed = false;
	if (reused) {
		const listing = await managedSshKeyListing(httpPort, actorAuth, username, keyComment, expectedFingerprint);
		if (listing.state === "unknown") {
			throw new QuickCHRError(
				"PROCESS_FAILED",
				`Could not read /user/ssh-keys to tell whether the managed key for ${username} is already installed: ${listing.diagnostic}`,
			);
		}
		alreadyListed = listing.state === "listed";
	}
	let addOutput = "";
	if (alreadyListed) {
		logger?.debug(`SSH key for ${username} already installed — re-checking the batch login only`);
	} else if (!matchesPrivate) {
		// The guest would trust whatever key this is, and the batch check runs only after
		// the write — so a key not proven to be the private key's own is never added.
		throw new QuickCHRError(
			"STATE_ERROR",
			`The public key next to the managed SSH key at ${privateKeyPath} could not be checked against it ` +
			"(ssh-keygen -y failed or is unavailable), so quickchr will not add it to the guest. " +
			"Fix the private key (for example its file permissions) so 'ssh-keygen -y' can read it, then run the command again.",
		);
	} else {
		// Install via serial console — commits synchronously unlike the REST endpoint
		// which may return 200 OK before the key is durable in RouterOS storage.
		({ output: addOutput } = await consoleExec(
			machineDir,
			`/user/ssh-keys/add user=${routerosString(username)} key=${routerosString(pubKey)}`,
			actor.user,
			actor.password,
			30_000,
			portBase,
		));

		// RouterOS reports key rejection (e.g. an unsupported algorithm on the running
		// version, or a malformed key) inline on the console rather than by any status
		// code. Surface it immediately so the failure is diagnosable, instead of letting
		// it masquerade as the generic "did not appear in REST listing" timeout below.
		if (SSH_KEY_REJECTION_PATTERN.test(addOutput)) {
			throw new QuickCHRError("EXEC_FAILED", `RouterOS rejected the SSH key for ${username}: ${addOutput.trim()}`);
		}

		// Verify the generated key appears in the REST listing. Match the public-key
		// comment (`key-owner` on older 7.x, `info` on newer 7.x) rather than just the
		// user, so an older key for the same user cannot satisfy this check.
		const listResult = await waitForManagedSshKeyListing(
			httpPort,
			actorAuth,
			username,
			keyComment,
			expectedFingerprint,
		);
		if (!listResult.listed) {
			throw new QuickCHRError(
				"PROCESS_FAILED",
				`SSH key for ${username} installed via console but did not appear in REST listing within 30s ` +
					`after ${listResult.attempts} attempt(s) and ${listResult.elapsedMs}ms ` +
					`(console output: ${addOutput.trim() || "<empty>"}; last REST attempt: ${listResult.lastDiagnostic})`,
			);
		}
		if (listResult.attempts > 1 || listResult.elapsedMs > 5_000) {
			logger?.status(`  SSH key listing verified after ${listResult.attempts} attempt(s) in ${listResult.elapsedMs}ms`);
		}
	}

	// Presence in the listing is necessary but not sufficient — prove the key
	// actually authenticates a host-OpenSSH batch client. Non-fatal here: an
	// unverified key is still installed, we just record batchVerified=false so the #71
	// descriptor won't advertise batch key auth it can't stand behind.
	const { verified: batchVerified, diagnostic: batchDiagnostic, digest } = await verifyManagedKeyLogin(sshPort, username, privateKeyPath);
	if (!batchVerified) {
		logger?.status(`  SSH batch login not verified: ${batchDiagnostic}`);
	}
	return {
		privateKeyPath,
		algorithm: MANAGED_SSH_KEY_ALGORITHM,
		batchVerified,
		verifiedAt: batchVerified ? new Date().toISOString() : undefined,
		privateKeyDigest: digest,
		batchDiagnostic,
	};
}

/** The batch login check, bound to the key bytes it ran with: the private key is hashed
 *  before and after the probe, and a login only counts when both digests are readable
 *  and equal — a key removed or replaced while ssh ran is not the one that logged in.
 *  Every path that records a verification uses this, so the digest is always fresh. */
async function verifyManagedKeyLogin(
	sshPort: number,
	username: string,
	privateKeyPath: string,
): Promise<BatchLoginResult & { digest: string | undefined }> {
	const before = managedKeyDigest(privateKeyPath);
	const probe = await verifyBatchLogin(sshPort, username, privateKeyPath);
	if (!probe.verified) return { ...probe, digest: undefined };
	const after = managedKeyDigest(privateKeyPath);
	if (!before || before !== after) {
		return { verified: false, diagnostic: `the key at ${privateKeyPath} changed or disappeared during the batch login check`, digest: undefined };
	}
	return { ...probe, digest: after };
}

/** SHA-256 of the private key file's bytes, or undefined when it cannot be read. Recorded
 *  with a verification so the record vouches for that exact key, not for whatever file
 *  later sits at the path. A one-way digest of the key, never the key itself. */
export function managedKeyDigest(privateKeyPath: string): string | undefined {
	try {
		return createHash("sha256").update(readFileSync(privateKeyPath)).digest("hex");
	} catch {
		return undefined;
	}
}

/** Drop the diagnostic {@link installSshKey} returns alongside the persisted fact. */
export function managedSshKeyFact(key: ManagedSshKey & { batchDiagnostic?: string }): ManagedSshKey {
	const { batchDiagnostic: _diagnostic, ...fact } = key;
	return fact;
}

/** Refuse `--add-user quickchr` with `--secure-login` (#280). The managed key turns off
 *  its user's SSH password login, and a user the caller named and chose the password
 *  for is never keyed — so the two cannot be the same account. */
export function assertManagedUserNameFree(
	user: { name: string } | undefined,
	secureLogin: boolean | undefined,
): void {
	if (secureLogin === true && user?.name === QUICKCHR_USER) {
		throw new QuickCHRError(
			"INVALID_ARGUMENT",
			`--add-user ${QUICKCHR_USER} cannot be combined with --secure-login: --secure-login creates the managed "${QUICKCHR_USER}" user ` +
			"with its SSH key, and a user you add keeps its SSH password login. Pick another name for --add-user, or drop --secure-login.",
		);
	}
}

/** Run all provisioning steps based on the config.
 *
 * When `user` is provided, creates that exact user. When `secureLogin` is exactly
 * `true`, the managed `quickchr` account is created with a generated password and the
 * managed SSH key — next to `user` when one is given (#280; `user` may not itself be
 * named `quickchr`). The machine's stored login is then `quickchr`, the one user the
 * key belongs to. Unset or `false` creates no managed account — see
 * `StartOptions.secureLogin`.
 *
 * When `machineDir` is provided and the REST API does not become available within
 * 30 seconds, provisioning falls back to the serial console transport.
 *
 * Returns the stored login (if any) so callers can display the password and store it.
 */
export async function provision(
	httpPort: number,
	machineName: string,
	user?: { name: string; password: string },
	shouldDisableAdmin?: boolean,
	secureLogin?: boolean,
	logger?: ProgressLogger,
	machineDir?: string,
	portBase?: number,
	sshPort?: number,
): Promise<ProvisionResult> {
	const log = logger ?? createLogger();

	// Before the guest is touched: `start()` refuses this too, this is the backstop for
	// a request merged from `add()`'s recorded intent.
	assertManagedUserNameFree(user, secureLogin);
	// The managed account, created next to `user` when one is given. Only an explicit
	// `true` asks for it.
	const managedUser = secureLogin === true ? { name: QUICKCHR_USER, password: generatePassword() } : null;
	const addedUser = user && managedUser ? user : undefined;
	const users = [user, managedUser].filter((u): u is { name: string; password: string } => !!u);
	const storedLogin = managedUser ?? user ?? null;
	// The `--add-user` password leaves the store when the managed login takes over, and
	// so does any older copy of it under another key (#280).
	const storeLogin = (login: { name: string; password: string }) =>
		addedUser
			? replaceInstanceCredentials(machineName, login.name, login.password, addedUserVerifier(addedUser))
			: saveInstanceCredentials(machineName, login.name, login.password);

	if (!storedLogin && !shouldDisableAdmin) {
		// No user, no disable — save admin:"" as instance creds for symmetry
		saveInstanceCredentials(machineName, "admin", "");
		return { user: null };
	}

	// Try REST provisioning. When machineDir is provided, use a shorter timeout
	// so the console fallback can engage sooner if REST isn't available.
	const restTimeout = machineDir ? 30_000 : 60_000;
	try {
		await waitForRest(httpPort, restTimeout);
	} catch (e) {
		if (machineDir) {
			log.warn("REST API unavailable — falling back to serial console provisioning");
			await consoleProvision(machineDir, storeLogin, users, storedLogin, !!shouldDisableAdmin, logger, portBase);
			const result: ProvisionResult = { user: storedLogin, addedUser };
			// After console provisioning the machine is booted; REST comes up shortly.
			// Attempt SSH key install for the managed quickchr user — non-fatal if REST is still unavailable.
			if (managedUser) {
				try {
					await waitForRest(httpPort, 30_000);
					// As the managed login, not factory admin: with --disable-admin the
					// console run above has already disabled admin.
					result.managedSshKey = managedSshKeyFact(await installSshKey(
						httpPort, sshPort ?? 0, managedUser.name, machineName, machineDir, portBase, log,
						{ user: managedUser.name, password: managedUser.password },
					));
				} catch (keyErr) {
					log.warn(`SSH key install failed after console provisioning (SSH transport will fall back to password): ${keyErr}`);
				}
			}
			return result;
		}
		throw e;
	}

	// REST provisioning path. The console fallback above always returns early,
	// so reaching here means REST came up and we provision over it.
	for (const u of users) {
		await createUser(httpPort, u.name, u.password, "full", log);
	}
	// Persist to the instance credential file so resolveAuth() picks it up
	if (storedLogin) storeLogin(storedLogin);

	let managedSshKey: ManagedSshKey | undefined;
	if (managedUser && machineDir) {
		// Brief pause so RouterOS propagates the new user to all subsystems
		// (including the SSH key store) before we attempt key installation.
		await Bun.sleep(1000);
		try {
			managedSshKey = managedSshKeyFact(await installSshKey(httpPort, sshPort ?? 0, managedUser.name, machineName, machineDir, portBase, log));
		} catch (e) {
			log.warn(`SSH key install failed (SSH transport will fall back to password): ${e}`);
		}
	}

	if (shouldDisableAdmin) {
		if (!storedLogin) {
			log.warn("Warning: disabling admin without creating another user — you may lose access");
		}
		// Pass the new user's auth for verification — after disabling admin,
		// admin creds may stop working for REST queries.
		const verifyAuth = storedLogin
			? `Basic ${btoa(`${storedLogin.name}:${storedLogin.password}`)}`
			: undefined;
		await disableAdmin(httpPort, verifyAuth);
	}

	return { user: storedLogin, addedUser, managedSshKey };
}

/** Confirm RouterOS accepts `login` over REST before a post-boot step acts as it.
 *
 *  401/403 is the answer, not a race: the machine is running and REST is up, so a
 *  rejection means the stored credentials do not match the guest. Two rejections a
 *  second apart are required, so a single stray 401 (#69) does not refuse the call.
 *  Transport errors and 5xx are retried until `budgetMs`. */
export async function assertLoginAccepted(
	httpPort: number,
	login: LoginCredentials,
	machineName: string,
	budgetMs = 30_000,
): Promise<void> {
	const url = `http://127.0.0.1:${httpPort}/rest/system/resource`;
	// Outside the retry loop: an encoding failure is local and would never clear.
	const auth = basicAuthOf(login);
	const deadline = Date.now() + budgetMs;
	let rejections = 0;
	let last = "no response";
	while (Date.now() < deadline) {
		try {
			const { status } = await restGet(url, auth, Math.max(1, Math.min(10_000, deadline - Date.now())));
			if (status >= 200 && status < 300) return;
			last = `HTTP ${status}`;
			if (status === 401 || status === 403) {
				if (++rejections >= 2) {
					throw new QuickCHRError(
						"STATE_ERROR",
						`RouterOS rejected the stored login for "${machineName}" (user "${login.user}", ${last}). ` +
						"quickchr only acts as the login it has stored and does not guess another; " +
						"fix that login on the guest, or reset the machine with 'quickchr clean' and provision it again.",
					);
				}
			} else {
				rejections = 0;
			}
		} catch (e) {
			if (e instanceof QuickCHRError) throw e;
			last = String(e);
			rejections = 0;
		}
		await Bun.sleep(1_000);
	}
	throw new QuickCHRError(
		"BOOT_TIMEOUT",
		`Machine "${machineName}" is running but its REST API did not accept a request on port ${httpPort} ` +
		`within ${Math.round(budgetMs / 1000)}s (last: ${last}). Check the guest's firewall and IP services.`,
	);
}

/** Read `/rest/user` for `name`, retrying the post-boot race (wrong body or 5xx). */
async function findUser(httpPort: number, auth: string, name: string, budgetMs = 15_000): Promise<Record<string, unknown> | undefined> {
	const deadline = Date.now() + budgetMs;
	let lastError: unknown;
	while (Date.now() < deadline) {
		try {
			const { status, body } = await restGet(`http://127.0.0.1:${httpPort}/rest/user`, auth, Math.max(1, Math.min(10_000, deadline - Date.now())));
			if (status >= 200 && status < 300) {
				const users = JSON.parse(body) as unknown;
				if (Array.isArray(users) && users.every((u) => u && typeof u === "object" && "name" in u)) {
					return (users as Record<string, unknown>[]).find((u) => u.name === name);
				}
				lastError = `unexpected body: ${body.slice(0, 200)}`;
			} else {
				lastError = `HTTP ${status}: ${body.slice(0, 200)}`;
			}
		} catch (e) {
			lastError = e;
		}
		await Bun.sleep(500);
	}
	throw new QuickCHRError("PROCESS_FAILED", `Could not read the user list: ${String(lastError)}`);
}

export interface SecureLoginRetrofitOptions {
	httpPort: number;
	sshPort: number;
	machineName: string;
	machineDir: string;
	portBase?: number | undefined;
	/** The machine's stored login. It is checked before anything else, and it is the
	 *  login that creates `quickchr` and installs the key. */
	login: LoginCredentials;
	/** True when a stored `quickchr` login is the managed one (`secureLogin` intent or
	 *  step on record), not an `--add-user quickchr` the caller chose a password for. */
	loginIsManaged: boolean;
	/** The persisted key fact, when there is one. A verified key whose files are still
	 *  there is re-checked with a batch login alone. */
	managedSshKey?: ManagedSshKey | undefined;
	logger?: ProgressLogger | undefined;
}

export interface SecureLoginRetrofitResult {
	/** The managed login, with its password — the caller stores it. */
	managed: LoginCredentials;
	/** True when this call created the `quickchr` user. */
	createdUser: boolean;
	managedSshKey: ManagedSshKey;
	/** ssh's diagnostic when the batch login did not verify. */
	batchDiagnostic: string;
}

/** Where a generated `quickchr` password waits between being chosen and being stored as
 *  the machine's login. It is written **before** `/user/add` is sent, so a user RouterOS
 *  created whose response was lost — or a run that stopped before the key verified — can
 *  be picked up by the next run instead of becoming a user quickchr has no password for.
 *  It lives under `<machineDir>/ssh/`, which `clean()` removes with the keypair. */
export function pendingManagedLoginPath(machineDir: string): string {
	return join(machineDir, "ssh", "pending-login.json");
}

function readPendingManagedLogin(machineDir: string): LoginCredentials | undefined {
	const path = pendingManagedLoginPath(machineDir);
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		// Unreadable is not "none staged": treating it so would refuse a user quickchr
		// created, as one it holds no password for.
		throw new QuickCHRError("STATE_ERROR", `Cannot read the staged managed-login password at ${path}: ${String(e)}`);
	}
	try {
		const parsed = JSON.parse(raw) as Partial<LoginCredentials>;
		if (parsed.user === QUICKCHR_USER && typeof parsed.password === "string" && parsed.password) {
			return { user: parsed.user, password: parsed.password };
		}
	} catch { /* fall through */ }
	throw new QuickCHRError("STATE_ERROR", `The staged managed-login password at ${path} is not valid; remove it only if no "${QUICKCHR_USER}" user exists on the guest.`);
}

/** Is `login` the managed login a `set --secure-login` run staged (evidence that quickchr
 *  created it)? An unreadable record answers no here; the retrofit reports it. */
export function stagedManagedLoginMatches(machineDir: string, login: LoginCredentials): boolean {
	try {
		const staged = readPendingManagedLogin(machineDir);
		return staged?.user === login.user && staged.password === login.password;
	} catch {
		return false;
	}
}

function writePendingManagedLogin(machineDir: string, login: LoginCredentials): void {
	const path = pendingManagedLoginPath(machineDir);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, JSON.stringify(login), { mode: 0o600 });
}

export function clearPendingManagedLogin(machineDir: string): void {
	rmSync(pendingManagedLoginPath(machineDir), { force: true });
}

/** Does RouterOS accept `login` right now? Two rejections in a row answer no; a guest
 *  that does not answer within the budget is an error, not a no. */
async function loginAccepted(httpPort: number, login: LoginCredentials, machineName: string): Promise<boolean> {
	try {
		await assertLoginAccepted(httpPort, login, machineName, 30_000);
		return true;
	} catch (e) {
		if (e instanceof QuickCHRError && e.code === "STATE_ERROR") return false;
		throw e;
	}
}

/** Give a running machine the managed login `--secure-login` would have created at
 *  first boot (#280): the `quickchr` user (created when missing) with the managed key,
 *  checked by a host-OpenSSH batch login.
 *
 *  Only ever keys the managed `quickchr`. RouterOS's default `/ip/ssh
 *  password-authentication=yes-if-no-key` turns off a user's SSH password login once it
 *  has a key, so keying `admin` or an `--add-user` user would change how it logs in.
 *
 *  **Persists nothing but the staged password.** The caller stores the returned login,
 *  key and step together once the batch login verified, so the machine's working login
 *  never switches to a user it cannot yet reach.
 *
 *  Refuses (`STATE_ERROR`) when the stored login is rejected, when the stored login is an
 *  `--add-user quickchr`, and when a `quickchr` user exists that neither the stored login
 *  nor a staged password opens: quickchr does not reset the password of a user it did
 *  not create. */
export async function retrofitSecureLogin(opts: SecureLoginRetrofitOptions): Promise<SecureLoginRetrofitResult> {
	const { httpPort, sshPort, machineName, machineDir, portBase, login, logger } = opts;
	const log = logger ?? createLogger();
	await assertLoginAccepted(httpPort, login, machineName);
	const loginAuth = basicAuthOf(login);

	let managed: LoginCredentials;
	let createdUser = false;
	if (login.user === QUICKCHR_USER) {
		if (!opts.loginIsManaged) {
			throw new QuickCHRError(
				"STATE_ERROR",
				`Machine "${machineName}"'s stored login "${QUICKCHR_USER}" is a user added with --add-user, not the managed login. ` +
				"Keying it would turn off its SSH password login, so quickchr does not.",
			);
		}
		managed = login;
	} else {
		const staged = readPendingManagedLogin(machineDir);
		const existing = await findUser(httpPort, loginAuth, QUICKCHR_USER);
		if (existing) {
			// A user an earlier run created: its password was staged before /user/add.
			if (!staged || !await loginAccepted(httpPort, staged, machineName)) {
				throw new QuickCHRError(
					"STATE_ERROR",
					`Machine "${machineName}" already has a "${QUICKCHR_USER}" user, but quickchr's stored login is "${login.user}" ` +
					`and it holds no password for "${QUICKCHR_USER}". quickchr does not reset the password of a user it did not create. ` +
					`Remove that user on the guest (/user remove ${QUICKCHR_USER}) and run this again, or reset the machine with 'quickchr clean'.`,
				);
			}
			log.status(`  Resuming: user "${QUICKCHR_USER}" from an earlier run opens with its staged password`);
			managed = staged;
		} else {
			managed = staged ?? { user: QUICKCHR_USER, password: generatePassword() };
			writePendingManagedLogin(machineDir, managed);
			log.status(`  Creating user "${QUICKCHR_USER}" as "${login.user}"...`);
			await createUser(httpPort, managed.user, managed.password, "full", log, 30_000, loginAuth);
			createdUser = true;
			// As at first boot: let the new user reach the SSH key store before keying it.
			await Bun.sleep(1000);
		}
	}

	// Already verified and still on disk: re-check the batch login only, and report what
	// it found (#280). A failed re-check is recorded as unverified by the caller, and the
	// next run, no longer verified, takes the install path, which repairs a lost key.
	const known = opts.managedSshKey;
	if (known?.batchVerified && login.user === QUICKCHR_USER && existsSync(known.privateKeyPath) && known.privateKeyPath === join(machineDir, "ssh", "id_ed25519")) {
		// A successful re-check records the digest of the key it just ran with, so a
		// record from before digests were kept gains one here.
		const recheck = await verifyManagedKeyLogin(sshPort, QUICKCHR_USER, known.privateKeyPath);
		return {
			managed,
			createdUser,
			managedSshKey: recheck.verified
				? { ...known, batchVerified: true, verifiedAt: new Date().toISOString(), privateKeyDigest: recheck.digest }
				: { ...known, batchVerified: false, verifiedAt: undefined, privateKeyDigest: undefined },
			batchDiagnostic: recheck.diagnostic,
		};
	}

	const key = await installSshKey(httpPort, sshPort, QUICKCHR_USER, machineName, machineDir, portBase, log, login);
	return { managed, createdUser, managedSshKey: managedSshKeyFact(key), batchDiagnostic: key.batchDiagnostic };
}
