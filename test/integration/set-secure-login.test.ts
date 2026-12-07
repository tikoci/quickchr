import { describe, test, expect, beforeAll } from "bun:test";
import { join } from "node:path";
import { basicAuth, chrGet } from "./chr-rest.ts";
import { imageTarget } from "./image-target.ts";
import { bootTestTimeout, TEST_ARCH } from "./timeouts.ts";

/**
 * Integration tests — `quickchr set <name> --secure-login` / `setSecureLogin()` (#280),
 * and `--add-user` + `--secure-login` at first boot.
 *
 * Done-when from the issue: a running machine created without `--secure-login` gains
 * the `quickchr` user and a verified key without being recreated, and the descriptor
 * advertises `private-key` with `privateKeyPath` — for a machine whose only user is
 * `admin` with an empty password, and for an `--add-user` machine. Plus the refusals:
 * a stopped machine, stored credentials that fail, and an existing `quickchr` user
 * quickchr has no credentials for.
 *
 * Requires QEMU. Skipped unless QUICKCHR_INTEGRATION=1.
 */

const SKIP = !process.env.QUICKCHR_INTEGRATION;
const CLI = join(import.meta.dir, "../../src/cli/index.ts");

async function cleanupMachine(name: string): Promise<void> {
	const { QuickCHR } = await import("../../src/lib/quickchr.ts");
	const existing = QuickCHR.get(name);
	if (!existing) return;
	try { await existing.stop(); } catch { /* ignore */ }
	try { await existing.remove(); } catch { /* ignore */ }
}

type Instance = Awaited<ReturnType<typeof import("../../src/lib/quickchr.ts").QuickCHR.start>>;

/** Run a child with its own timeout, below the test budget. A timeout fails with the
 *  command, the elapsed time and whatever the child printed. */
async function run(
	cmd: string[],
	timeoutMs: number,
	env?: Record<string, string | undefined>,
): Promise<{ exit: number | null; out: string; err: string }> {
	const started = Date.now();
	const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", stdin: "ignore", timeout: timeoutMs, ...(env ? { env } : {}) });
	const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
	const exit = await proc.exited;
	if (proc.signalCode && Date.now() - started >= timeoutMs) {
		throw new Error(
			`timed out after ${Date.now() - started}ms (limit ${timeoutMs}ms): ${cmd.join(" ")}\nstdout: ${out || "<empty>"}\nstderr: ${err || "<empty>"}`,
		);
	}
	return { exit, out, err };
}

/** The descriptor advertises batch key auth for `quickchr`, and a real host-OpenSSH
 *  batch login with the advertised key succeeds — what centrs relies on. */
async function expectManagedKeyAdvertised(instance: Instance): Promise<void> {
	const descriptor = await instance.descriptor();
	const ssh = descriptor.services.ssh;
	expect(ssh.available).toBe(true);
	if (!ssh.available) return;
	expect(ssh.auth.username).toBe("quickchr");
	expect(ssh.auth.batchModes).toEqual(["private-key"]);
	expect(ssh.auth.privateKeyPath).toBe(join(instance.state.machineDir, "ssh", "id_ed25519"));

	const { ensureEmptySshConfig, SSH_NULL_DEVICE } = await import("../../src/lib/provision.ts");
	const keyPath = ssh.auth.privateKeyPath as string;
	const { out, err } = await run(
		[
			"ssh",
			"-F", await ensureEmptySshConfig(join(instance.state.machineDir, "ssh")),
			"-o", "StrictHostKeyChecking=no",
			"-o", `UserKnownHostsFile=${SSH_NULL_DEVICE}`,
			"-o", "PasswordAuthentication=no",
			"-o", "IdentitiesOnly=yes",
			"-o", "BatchMode=yes",
			"-o", "ConnectTimeout=10",
			"-i", keyPath,
			"quickchr@127.0.0.1", "-p", String(ssh.port),
			':put "set-secure-login-ok"',
		],
		20_000,
	);
	expect(out + err).toContain("set-secure-login-ok");
}

async function refusal(p: Promise<unknown>): Promise<{ code: string; message: string }> {
	const { QuickCHRError } = await import("../../src/lib/types.ts");
	try {
		await p;
	} catch (e) {
		if (e instanceof QuickCHRError) return { code: e.code, message: e.message };
		throw e;
	}
	throw new Error("expected a QuickCHRError");
}

describe.skipIf(SKIP)("set --secure-login on a running machine", () => {
	beforeAll(async () => {
		await cleanupMachine("integration-ssl-admin");
		await cleanupMachine("integration-ssl-add-user");
	});

	test("admin-only machine: refusals, then the CLI route, then a re-check", async () => {
		const { QuickCHR } = await import("../../src/lib/quickchr.ts");
		const { deleteInstanceCredentials, getInstanceCredentials, saveInstanceCredentials } = await import("../../src/lib/credentials.ts");
		const { loadMachine } = await import("../../src/lib/state.ts");
		const name = "integration-ssl-admin";
		let instance: Instance | undefined;
		try {
			// No provisioning at all: the only user is admin with an empty password.
			instance = await QuickCHR.start({ ...imageTarget(), arch: TEST_ARCH, background: true, name, secureLogin: false });
			expect(instance.state.user).toBeUndefined();
			const before = await instance.descriptor();
			if (before.services.ssh.available) expect(before.services.ssh.auth.batchModes).toEqual([]);

			// Refusal 1 — stored credentials that fail: refused naming the user, and admin
			// with an empty password (which would work) is not tried in their place.
			saveInstanceCredentials(name, "admin", "not-the-password");
			const rejected = await refusal(instance.setSecureLogin());
			expect(rejected.code).toBe("STATE_ERROR");
			expect(rejected.message).toContain('user "admin"');
			deleteInstanceCredentials(name);

			// Refusal 2 — a quickchr user quickchr holds no password for.
			await instance.exec('/user add name=quickchr password="someone-elses-1" group=full');
			const foreign = await refusal(instance.setSecureLogin());
			expect(foreign.code).toBe("STATE_ERROR");
			expect(foreign.message).toContain('already has a "quickchr" user');
			// Its password was not reset: the foreign password still authenticates.
			const stillTheirs = await chrGet(instance, "/rest/system/resource", basicAuth("quickchr", "someone-elses-1"), {
				after: "set --secure-login refused an existing quickchr user",
			});
			expect(stillTheirs.status).toBe(200);
			await instance.exec("/user remove [find name=quickchr]");
			expect(loadMachine(name)?.managedSshKey).toBeUndefined();

			// The route a user pastes, as a process.
			const { exit, out, err } = await run(
				["bun", CLI, "set", name, "--secure-login"],
				180_000,
				{ ...process.env, NO_COLOR: "1", QUICKCHR_NO_PROMPT: "1" },
			);
			expect({ exit, err }).toMatchObject({ exit: 0 });
			expect(out).toContain('Created user "quickchr" as "admin"');

			// The CLI ran in another process: a fresh handle reads what it persisted.
			instance = QuickCHR.get(name) as Instance;
			const saved = loadMachine(name);
			expect(saved?.user?.name).toBe("quickchr");
			expect(saved?.secureLogin).toBe(true);
			expect(saved?.provisioning?.steps).toContain("secureLogin");
			expect(saved?.managedSshKey?.batchVerified).toBe(true);
			expect(getInstanceCredentials(name)?.user).toBe("quickchr");
			await expectManagedKeyAdvertised(instance);
			// admin was not keyed and still logs in with its empty password over REST.
			const admin = await chrGet(instance, "/rest/system/resource", basicAuth("admin", ""), { after: "set --secure-login" });
			expect(admin.status).toBe(200);

			// Run again: the user exists, the key is listed — only the batch login is re-checked.
			const again = await instance.setSecureLogin();
			expect(again.createdUser).toBe(false);
			expect(again.previousUser).toBe("quickchr");
			expect(again.managedSshKey.batchVerified).toBe(true);
			const keys = await chrGet(instance, "/rest/user/ssh-keys", basicAuth("admin", ""), { after: "second set --secure-login" });
			// Exactly one key, and it is quickchr's: admin (the previous login) was not keyed,
			// so its SSH password login is untouched — REST auth alone would not show that.
			const owners = (JSON.parse(keys.body) as Array<{ user?: string }>).map((k) => k.user);
			expect(owners).toEqual(["quickchr"]);

			// A later `start --secure-login` reads the recorded step as already applied.
			await instance.stop();
			const restarted = await QuickCHR.start({ name, background: true, secureLogin: true });
			await expectManagedKeyAdvertised(restarted);
			await restarted.stop();

			// Refusal 3 — a stopped machine.
			const stopped = await refusal((QuickCHR.get(name) as Instance).setSecureLogin());
			expect(stopped.code).toBe("MACHINE_STOPPED");
			instance = undefined;
		} finally {
			if (instance) { try { await instance.stop(); } catch { /* ignore */ } }
			await cleanupMachine(name);
		}
	}, bootTestTimeout({ boots: 2 }));

	test("--add-user machine with admin disabled: quickchr is created as that user and becomes the login", async () => {
		const { QuickCHR } = await import("../../src/lib/quickchr.ts");
		const { getInstanceCredentials } = await import("../../src/lib/credentials.ts");
		const name = "integration-ssl-add-user";
		let instance: Instance | undefined;
		try {
			instance = await QuickCHR.start({
				...imageTarget(),
				arch: TEST_ARCH,
				background: true,
				name,
				user: { name: "lab", password: "lab-pass-1" },
				disableAdmin: true,
			});
			const result = await instance.setSecureLogin();
			expect(result.createdUser).toBe(true);
			expect(result.previousUser).toBe("lab");
			expect(getInstanceCredentials(name)?.user).toBe("quickchr");
			await expectManagedKeyAdvertised(instance);
			// lab was not keyed and keeps its password.
			const lab = await chrGet(instance, "/rest/system/resource", basicAuth("lab", "lab-pass-1"), { after: "set --secure-login" });
			expect(lab.status).toBe(200);
			// Only quickchr holds a key: lab (the previous login) keeps its SSH password login.
			const keys = await chrGet(instance, "/rest/user/ssh-keys", basicAuth("lab", "lab-pass-1"), { after: "set --secure-login" });
			expect((JSON.parse(keys.body) as Array<{ user?: string }>).map((k) => k.user)).toEqual(["quickchr"]);

			// A script that repeats its original start flags is not punished for it: the
			// password left the store, but its verifier recognizes the same request.
			await instance.stop();
			instance = await QuickCHR.start({ name, background: true, user: { name: "lab", password: "lab-pass-1" }, disableAdmin: true });
			await expectManagedKeyAdvertised(instance);
		} finally {
			if (instance) { try { await instance.stop(); } catch { /* ignore */ } }
			await cleanupMachine(name);
		}
	}, bootTestTimeout({ boots: 2 }));
});

describe.skipIf(SKIP)("--add-user with --secure-login at first boot", () => {
	beforeAll(async () => {
		await cleanupMachine("integration-ssl-first-boot");
	});

	test("add --add-user lab --secure-login creates both users and keys quickchr", async () => {
		const { QuickCHR } = await import("../../src/lib/quickchr.ts");
		const { getInstanceCredentials } = await import("../../src/lib/credentials.ts");
		const name = "integration-ssl-first-boot";
		let instance: Instance | undefined;
		try {
			await QuickCHR.add({
				...imageTarget(),
				arch: TEST_ARCH,
				name,
				user: { name: "lab", password: "lab-pass-1" },
				secureLogin: true,
			});
			instance = await QuickCHR.start({ name, background: true });
			expect(instance.state.user?.name).toBe("quickchr");
			expect(getInstanceCredentials(name)?.user).toBe("quickchr");
			await expectManagedKeyAdvertised(instance);
			const lab = await chrGet(instance, "/rest/system/resource", basicAuth("lab", "lab-pass-1"), { after: "first-boot provisioning" });
			expect(lab.status).toBe(200);
			const keys = await chrGet(instance, "/rest/user/ssh-keys", basicAuth("lab", "lab-pass-1"), { after: "first-boot provisioning" });
			const owners = (JSON.parse(keys.body) as Array<{ user?: string }>).map((k) => k.user);
			expect(owners).toEqual(["quickchr"]);
		} finally {
			if (instance) { try { await instance.stop(); } catch { /* ignore */ } }
			await cleanupMachine(name);
		}
	}, bootTestTimeout());
});
