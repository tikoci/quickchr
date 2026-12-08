import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { managedKeyStillVerified, QuickCHR } from "../../src/lib/quickchr.ts";
import { loadMachine, saveMachine } from "../../src/lib/state.ts";
import { addedUserVerifier, addedUserVerifierMatches, getAddedUserVerifier, getInstanceCredentials, replaceInstanceCredentials, saveInstanceCredentials } from "../../src/lib/credentials.ts";
import { assertLoginAccepted, assertManagedUserNameFree, consoleRejectionSummary, installSshKey, managedKeyDigest, matchesManagedSshKey, pendingManagedLoginPath, provision, QUICKCHR_USER, retrofitSecureLogin, routerosString } from "../../src/lib/provision.ts";
import { assertProvisioningWindow } from "../../src/lib/provisioning-window.ts";
import { QuickCHRError, type MachineState } from "../../src/lib/types.ts";

/**
 * `set --secure-login` (#280): the managed login retrofitted onto a running machine,
 * and `--add-user` + `--secure-login` at first boot. The guest side is a REST mock;
 * the console key install and the batch login are covered by the integration tests.
 */

const TEST_DIR = join(import.meta.dir, ".tmp-set-secure-login");
const origEnv = { dataDir: process.env.QUICKCHR_DATA_DIR, home: process.env.HOME };

beforeEach(() => {
	rmSync(TEST_DIR, { recursive: true, force: true });
	mkdirSync(TEST_DIR, { recursive: true });
	process.env.QUICKCHR_DATA_DIR = TEST_DIR;
	process.env.HOME = join(TEST_DIR, "home");
});

afterEach(() => {
	rmSync(TEST_DIR, { recursive: true, force: true });
	if (origEnv.dataDir !== undefined) process.env.QUICKCHR_DATA_DIR = origEnv.dataDir;
	else delete process.env.QUICKCHR_DATA_DIR;
	if (origEnv.home !== undefined) process.env.HOME = origEnv.home;
	else delete process.env.HOME;
});

function machine(name: string, overrides: Partial<MachineState> = {}): MachineState {
	return {
		name,
		version: "7.25.2",
		arch: "x86",
		cpu: 1,
		mem: 256,
		networks: [{ specifier: "user", id: "net0" }],
		ports: { http: { name: "http", host: 1, guest: 80, proto: "tcp" }, ssh: { name: "ssh", host: 2, guest: 22, proto: "tcp" } },
		packages: [],
		portBase: 9140,
		excludePorts: [],
		extraPorts: [],
		createdAt: "2026-01-01T00:00:00.000Z",
		lastStartedAt: "2026-01-01T00:00:01.000Z",
		status: "stopped",
		machineDir: join(TEST_DIR, "machines", name),
		...overrides,
	};
}

const basic = (user: string, password: string) => `Basic ${btoa(`${user}:${password}`)}`;

/** A CHR-shaped REST mock. `accepts` is the set of Authorization headers RouterOS
 *  takes; `users` is the user list, which `/user/add` appends to. */
function chrMock(opts: { accepts: Set<string>; users: string[]; dropUserAddResponse?: boolean }) {
	const calls: string[] = [];
	/** `user:password` of every request the mock accepted. */
	const authed: string[] = [];
	const users = [...opts.users];
	const passwords = new Map<string, string>();
	const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
		const url = req.url ?? "";
		const auth = req.headers.authorization ?? "";
		calls.push(`${req.method} ${url}`);
		const json = (status: number, body: unknown) => {
			res.writeHead(status, { "Content-Type": "application/json" });
			res.end(JSON.stringify(body));
		};
		const accepted = opts.accepts.has(auth) || [...passwords].some(([u, p]) => auth === basic(u, p));
		if (!accepted) return json(401, { error: 401, message: "Unauthorized" });
		if (auth.startsWith("Basic ")) authed.push(atob(auth.slice(6)));
		if (url.endsWith("/rest/user/add")) {
			let body = "";
			req.on("data", (c) => { body += c; });
			req.on("end", () => {
				const { name, password } = JSON.parse(body) as { name: string; password: string };
				users.push(name);
				passwords.set(name, password);
				// RouterOS committed the user, and the answer never arrives.
				if (opts.dropUserAddResponse) req.socket.destroy();
				else json(200, { ret: "*9" });
			});
			return;
		}
		if (url.endsWith("/rest/user")) return json(200, users.map((name, i) => ({ ".id": `*${i + 1}`, name, group: "full" })));
		return json(200, { "board-name": "CHR", version: "7.25.2" });
	});
	return { server, calls, users, authed };
}

async function withServer<T>(server: Server, fn: (port: number) => Promise<T>): Promise<T> {
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	try {
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Expected TCP server address");
		return await fn(address.port);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}

/** Run a child with its own timeout, inside the test's limit. A timeout fails with the
 *  command, the elapsed time and whatever the child printed. */
function spawnChecked(cmd: string[], timeoutMs: number, env?: Record<string, string | undefined>) {
	const started = Date.now();
	const proc = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe", stdin: "ignore", timeout: timeoutMs, ...(env ? { env } : {}) });
	if (proc.exitedDueToTimeout) {
		throw new Error(
			`timed out after ${Date.now() - started}ms (limit ${timeoutMs}ms): ${cmd.join(" ")}\n` +
			`stdout: ${proc.stdout.toString() || "<empty>"}\nstderr: ${proc.stderr.toString() || "<empty>"}`,
		);
	}
	return proc;
}

/** A test keypair; ssh-keygen is fast, so 10s is a stall, not a slow host. */
function keygen(path: string, comment: string): void {
	expect(spawnChecked(["ssh-keygen", "-t", "ed25519", "-f", path, "-N", "", "-C", comment], 10_000).exitCode).toBe(0);
}

async function rejection(p: Promise<unknown>): Promise<QuickCHRError> {
	try {
		await p;
	} catch (e) {
		if (e instanceof QuickCHRError) return e;
		throw e;
	}
	throw new Error("expected a QuickCHRError");
}

describe("the window refusal names set --secure-login", () => {
	test("a booted machine asked for --secure-login gets a pasteable set route, not clean", () => {
		let err: unknown;
		try {
			assertProvisioningWindow(machine("lab old"), { secureLogin: true });
		} catch (e) { err = e; }
		expect(err).toBeInstanceOf(QuickCHRError);
		expect((err as QuickCHRError).code).toBe("PROVISIONING_WINDOW_CLOSED");
		expect((err as Error).message).toContain("quickchr set 'lab old' --secure-login");
	});

	test("after set --secure-login records the step, the same start flag is a no-op", () => {
		const state = machine("lab", {
			secureLogin: true,
			user: { name: QUICKCHR_USER, password: "x", passwordStored: true },
			provisioning: { at: "2026-01-02T00:00:00.000Z", steps: ["secureLogin"] },
		});
		expect(assertProvisioningWindow(state, { secureLogin: true }).every((a) => a.satisfied)).toBe(true);
	});

	test("a pre-#280 record of --add-user lab --secure-login is not a managed login: refused with the set route", () => {
		// Older builds recorded the step while creating only `lab`.
		const state = machine("legacy", {
			secureLogin: true,
			user: { name: "lab", password: "x", passwordStored: true },
			provisioning: { at: "2026-01-02T00:00:00.000Z", steps: ["user", "secureLogin"] },
		});
		expect(() => assertProvisioningWindow(state, { secureLogin: true })).toThrow(/quickchr set legacy --secure-login/);
	});
});

describe("assertLoginAccepted", () => {
	test("refuses a stored login RouterOS rejects, naming the user, and never tries another", async () => {
		const mock = chrMock({ accepts: new Set([basic("admin", "")]), users: ["admin"] });
		const err = await withServer(mock.server, (port) =>
			rejection(assertLoginAccepted(port, { user: "lab", password: "wrong" }, "m1", 10_000)));
		expect(err.code).toBe("STATE_ERROR");
		expect(err.message).toContain('user "lab"');
		expect(err.message).toContain("does not guess");
	}, 15_000);

	test("a password basic auth cannot encode is a local error at once, not a REST timeout", async () => {
		const started = Date.now();
		const err = await rejection(assertLoginAccepted(1, { user: "lab", password: "pa€s" }, "m", 30_000));
		expect(err.code).toBe("INVALID_ARGUMENT");
		expect(err.message).not.toContain("pa€s");
		expect(Date.now() - started).toBeLessThan(1_000);
	});

	test("passes a login RouterOS accepts", async () => {
		const mock = chrMock({ accepts: new Set([basic("admin", "")]), users: ["admin"] });
		await withServer(mock.server, (port) => assertLoginAccepted(port, { user: "admin", password: "" }, "m1", 5_000));
	});
});

describe("retrofitSecureLogin refusals", () => {
	test("a quickchr user quickchr holds no password for is refused, not reset", async () => {
		const mock = chrMock({ accepts: new Set([basic("admin", "")]), users: ["admin", QUICKCHR_USER] });
		const err = await withServer(mock.server, (port) => rejection(retrofitSecureLogin({
			httpPort: port,
			sshPort: 0,
			machineName: "m1",
			machineDir: join(TEST_DIR, "m1"),
			login: { user: "admin", password: "" },
			loginIsManaged: false,
		})));
		expect(err.code).toBe("STATE_ERROR");
		expect(err.message).toContain('already has a "quickchr" user');
		expect(mock.calls.some((c) => c.includes("/user/add"))).toBe(false);
	});

	test("a rejected stored login stops before the user list is read", async () => {
		const mock = chrMock({ accepts: new Set([basic("admin", "")]), users: ["admin"] });
		const err = await withServer(mock.server, (port) => rejection(retrofitSecureLogin({
			httpPort: port,
			sshPort: 0,
			machineName: "m1",
			machineDir: join(TEST_DIR, "m1"),
			login: { user: "lab", password: "stale" },
			loginIsManaged: false,
		})));
		expect(err.code).toBe("STATE_ERROR");
		expect(mock.calls.some((c) => c.endsWith("/rest/user") || c.includes("/user/add"))).toBe(false);
	}, 15_000);
});

describe("ChrInstance.setSecureLogin() preconditions", () => {
	test("a stopped machine is MACHINE_STOPPED", async () => {
		saveMachine(machine("ssl-stopped"));
		const err = await rejection(QuickCHR.get("ssl-stopped")?.setSecureLogin() ?? Promise.resolve());
		expect(err.code).toBe("MACHINE_STOPPED");
	});

	test("RouterOS 7.20.7 and older are refused before anything is touched", async () => {
		saveMachine(machine("ssl-old", { version: "7.19.4", status: "running", pid: process.pid }));
		const err = await rejection(QuickCHR.get("ssl-old")?.setSecureLogin() ?? Promise.resolve());
		expect(err.code).toBe("PROVISIONING_VERSION_UNSUPPORTED");
	});

	test("no SSH forward is NETWORK_UNAVAILABLE: the key could not be verified", async () => {
		saveMachine(machine("ssl-no-ssh", { status: "running", pid: process.pid, ports: { http: { name: "http", host: 1, guest: 80, proto: "tcp" } } }));
		const err = await rejection(QuickCHR.get("ssl-no-ssh")?.setSecureLogin() ?? Promise.resolve());
		expect(err.code).toBe("NETWORK_UNAVAILABLE");
	});

	test("no HTTP forward is NETWORK_UNAVAILABLE, not a login probe of an undefined port", async () => {
		saveMachine(machine("ssl-no-http", { status: "running", pid: process.pid, ports: { ssh: { name: "ssh", host: 2, guest: 22, proto: "tcp" } } }));
		const err = await rejection(QuickCHR.get("ssl-no-http")?.setSecureLogin() ?? Promise.resolve());
		expect(err.code).toBe("NETWORK_UNAVAILABLE");
		expect(err.message).toContain("HTTP port forward");
	});

	test("a paused machine is MACHINE_PAUSED, so the lock continue() needs is not held", async () => {
		saveMachine(machine("ssl-paused", { status: "running", pid: process.pid, paused: true }));
		const err = await rejection(QuickCHR.get("ssl-paused")?.setSecureLogin() ?? Promise.resolve());
		expect(err.code).toBe("MACHINE_PAUSED");
	});

	test("admin disabled by quickchr with no stored login: refused instead of guessing admin", async () => {
		saveMachine(machine("ssl-no-login", { status: "running", pid: process.pid, disableAdmin: true }));
		const err = await rejection(QuickCHR.get("ssl-no-login")?.setSecureLogin() ?? Promise.resolve());
		expect(err.code).toBe("STATE_ERROR");
		expect(err.message).toContain("no stored login");
	});
});

describe("provision() with --add-user and --secure-login (#280)", () => {
	test("creates both users and stores quickchr as the login", async () => {
		const mock = chrMock({ accepts: new Set([basic("admin", "")]), users: ["admin"] });
		saveMachine(machine("both-users", { lastStartedAt: undefined }));
		const result = await withServer(mock.server, (port) =>
			provision(port, "both-users", { name: "lab", password: "lab-pass-1" }, false, true));
		expect(mock.users).toEqual(["admin", "lab", QUICKCHR_USER]);
		expect(result.user?.name).toBe(QUICKCHR_USER);
		expect(result.addedUser).toEqual({ name: "lab", password: "lab-pass-1" });
		expect(getInstanceCredentials("both-users")?.user).toBe(QUICKCHR_USER);
	}, 30_000);

	test("without --secure-login, --add-user alone is unchanged", async () => {
		const mock = chrMock({ accepts: new Set([basic("admin", "")]), users: ["admin"] });
		saveMachine(machine("user-only", { lastStartedAt: undefined }));
		const result = await withServer(mock.server, (port) =>
			provision(port, "user-only", { name: "lab", password: "lab-pass-1" }, false, undefined));
		expect(mock.users).toEqual(["admin", "lab"]);
		expect(result.user?.name).toBe("lab");
		expect(getInstanceCredentials("user-only")?.user).toBe("lab");
	}, 30_000);
});

describe("set --secure-login on the CLI", () => {
	const CLI = join(import.meta.dir, "../../src/cli/index.ts");
	// Each CLI run gets 20s, inside the 30s test limit set on each test below.
	const run = (args: string[]) => spawnChecked(["bun", CLI, ...args], 20_000, { ...process.env, NO_COLOR: "1", QUICKCHR_NO_PROMPT: "1" });

	test("--no-secure-login is refused rather than accepted and ignored", () => {
		saveMachine(machine("cli-no-secure"));
		const proc = run(["set", "cli-no-secure", "--no-secure-login"]);
		expect(proc.exitCode).not.toBe(0);
		expect(proc.stderr.toString()).toContain("'set' only adds one");
	}, 30_000);

	test("a stopped machine refuses with a non-zero exit", () => {
		saveMachine(machine("cli-stopped"));
		const proc = run(["set", "cli-stopped", "--secure-login"]);
		expect(proc.exitCode).not.toBe(0);
		expect(proc.stderr.toString()).toContain("has to be running");
		expect(loadMachine("cli-stopped")?.secureLogin).toBeUndefined();
	}, 30_000);

	test("cannot be combined with --link", () => {
		saveMachine(machine("cli-link"));
		const proc = run(["set", "cli-link", "--link", "ether1=down", "--secure-login"]);
		expect(proc.exitCode).not.toBe(0);
		expect(proc.stderr.toString()).toContain("--secure-login");
	}, 30_000);
});

describe("retrofitSecureLogin never loses the password of a user it created", () => {
	test("the password is staged before /user/add, so a lost response is resumed, not refused", async () => {
		const machineDir = join(TEST_DIR, "m-staged");
		const mock = chrMock({ accepts: new Set([basic("admin", "")]), users: ["admin"], dropUserAddResponse: true });
		await withServer(mock.server, async (port) => {
			const base = { httpPort: port, sshPort: 0, machineName: "m-staged", machineDir, login: { user: "admin", password: "" }, loginIsManaged: false };
			// First run: RouterOS creates the user, but the response is lost.
			await rejection(retrofitSecureLogin(base)).catch(() => undefined);
			expect(mock.users).toContain(QUICKCHR_USER);
			const staged = JSON.parse(readFileSync(pendingManagedLoginPath(machineDir), "utf8")) as { user: string; password: string };
			expect(staged.user).toBe(QUICKCHR_USER);
			if (process.platform !== "win32") expect(statSync(pendingManagedLoginPath(machineDir)).mode & 0o077).toBe(0);

			// Second run: the existing user opens with the staged password, so it is
			// picked up — no refusal, no second /user/add. It goes on to the key step,
			// which has no serial console here.
			const adds = mock.calls.filter((c) => c.includes("/user/add")).length;
			const authedBefore = mock.authed.length;
			let second: unknown;
			try { await retrofitSecureLogin(base); } catch (e) { second = e; }
			expect(second instanceof QuickCHRError && second.code === "STATE_ERROR").toBe(false);
			expect(mock.calls.filter((c) => c.includes("/user/add")).length).toBe(adds);
			// It got that far: RouterOS accepted the staged password for quickchr on this
			// run, and the key step made the managed keypair.
			expect(mock.authed.slice(authedBefore)).toContain(`${QUICKCHR_USER}:${staged.password}`);
			if (Bun.which("ssh-keygen")) expect(existsSync(join(machineDir, "ssh", "id_ed25519"))).toBe(true);
		});
	}, 30_000);

	test("a stored login that is an --add-user quickchr is refused, not keyed", async () => {
		const mock = chrMock({ accepts: new Set([basic("quickchr", "mine-1")]), users: ["admin", QUICKCHR_USER] });
		const err = await withServer(mock.server, (port) => rejection(retrofitSecureLogin({
			httpPort: port,
			sshPort: 0,
			machineName: "m1",
			machineDir: join(TEST_DIR, "m1"),
			login: { user: QUICKCHR_USER, password: "mine-1" },
			loginIsManaged: false,
		})));
		expect(err.code).toBe("STATE_ERROR");
		expect(err.message).toContain("added with --add-user");
	});
});

describe("--add-user quickchr with --secure-login", () => {
	test("is refused before the guest is touched", async () => {
		expect(() => assertManagedUserNameFree({ name: QUICKCHR_USER }, true)).toThrow(/cannot be combined with --secure-login/);
		expect(() => assertManagedUserNameFree({ name: QUICKCHR_USER }, undefined)).not.toThrow();
		expect(() => assertManagedUserNameFree({ name: "lab" }, true)).not.toThrow();
		const mock = chrMock({ accepts: new Set([basic("admin", "")]), users: ["admin"] });
		const err = await withServer(mock.server, (port) =>
			rejection(provision(port, "collide", { name: QUICKCHR_USER, password: "mine-1" }, false, true)));
		expect(err.code).toBe("INVALID_ARGUMENT");
		expect(mock.calls).toEqual([]);
	});

	test("QuickCHR.add() refuses it too", async () => {
		const err = await rejection(QuickCHR.add({ name: "collide-add", version: "7.25.2", user: { name: QUICKCHR_USER, password: "mine-1" }, secureLogin: true }));
		expect(err.code).toBe("INVALID_ARGUMENT");
		expect(loadMachine("collide-add")).toBeFalsy();
	});
});

describe("a repeated start --add-user after the managed login took over", () => {
	test("the same credentials are a no-op, a different password is still refused", () => {
		const state = machine("verifier", {
			user: { name: QUICKCHR_USER, password: "x", passwordStored: true },
			secureLogin: true,
			provisioning: { at: "2026-01-02T00:00:00.000Z", steps: ["user", "secureLogin"] },
		});
		saveMachine(state);
		replaceInstanceCredentials("verifier", QUICKCHR_USER, "gen-1", addedUserVerifier({ name: "lab", password: "lab-pass-1" }));
		expect(assertProvisioningWindow(state, { user: { name: "lab", password: "lab-pass-1" }, secureLogin: true }).every((a) => a.satisfied)).toBe(true);
		expect(() => assertProvisioningWindow(state, { user: { name: "lab", password: "changed" } })).toThrow(/has already booted/);
		// The verifier lives in the 0600 credential store, never in machine.json.
		expect(JSON.stringify(loadMachine("verifier"))).not.toContain("passwordHash");
	});

	test("an empty --add-user password still gets a verifier", () => {
		const verifier = addedUserVerifier({ name: "lab", password: "" });
		expect(addedUserVerifierMatches(verifier, "")).toBe(true);
		expect(addedUserVerifierMatches(verifier, "x")).toBe(false);
	});

	test("first boot with both users records the verifier and stores only quickchr", async () => {
		const mock = chrMock({ accepts: new Set([basic("admin", "")]), users: ["admin"] });
		saveMachine(machine("both-verifier", { lastStartedAt: undefined }));
		const result = await withServer(mock.server, (port) =>
			provision(port, "both-verifier", { name: "lab", password: "lab-pass-1" }, false, true));
		expect(result.addedUser?.name).toBe("lab");
		const stored = getInstanceCredentials("both-verifier");
		expect(stored?.user).toBe(QUICKCHR_USER);
		expect(stored?.password).not.toBe("lab-pass-1");
		expect(getAddedUserVerifier("both-verifier")?.name).toBe("lab");
	}, 30_000);
});

describe("routerosString", () => {
	test("escapes what would end the string or expand a variable", () => {
		expect(routerosString("plain")).toBe('"plain"');
		expect(routerosString('a"b\\c$d')).toBe('"a\\"b\\\\c\\$d"');
	});

	test("refuses a line break, which the serial console would run as a second command", () => {
		expect(() => routerosString("pw\n/user remove admin")).toThrow(/control characters/);
	});
});

describe("an unreadable staged password is not mistaken for none", () => {
	test("a quickchr user with an unreadable staged password is reported, not refused as foreign", async () => {
		if (process.platform === "win32" || process.getuid?.() === 0) return;
		const machineDir = join(TEST_DIR, "m-unreadable");
		mkdirSync(join(machineDir, "ssh"), { recursive: true });
		writeFileSync(pendingManagedLoginPath(machineDir), JSON.stringify({ user: QUICKCHR_USER, password: "p" }), { mode: 0o000 });
		const mock = chrMock({ accepts: new Set([basic("admin", "")]), users: ["admin", QUICKCHR_USER] });
		const err = await withServer(mock.server, (port) => rejection(retrofitSecureLogin({
			httpPort: port, sshPort: 0, machineName: "m-unreadable", machineDir, login: { user: "admin", password: "" }, loginIsManaged: false,
		})));
		expect(err.code).toBe("STATE_ERROR");
		expect(err.message).toContain("Cannot read the staged");
	});
});

describe("credential-store updates keep the --add-user verifier", () => {
	test("a new password for the same login keeps it; another login does not inherit it", () => {
		saveMachine(machine("keep-verifier"));
		replaceInstanceCredentials("keep-verifier", QUICKCHR_USER, "gen-1", addedUserVerifier({ name: "lab", password: "lab-pass-1" }));
		saveInstanceCredentials("keep-verifier", QUICKCHR_USER, "gen-2");
		expect(getInstanceCredentials("keep-verifier")?.password).toBe("gen-2");
		expect(getAddedUserVerifier("keep-verifier")?.name).toBe("lab");
		saveInstanceCredentials("keep-verifier", "admin", "");
		expect(getAddedUserVerifier("keep-verifier")).toBeNull();
	});
});

describe("a damaged .pub never costs the private key", () => {
	test("an empty .pub is derived from the private key, which is kept", async () => {
		if (!Bun.which("ssh-keygen")) return;
		const machineDir = join(TEST_DIR, "m-pub");
		const sshDir = join(machineDir, "ssh");
		mkdirSync(sshDir, { recursive: true });
		const priv = join(sshDir, "id_ed25519");
		keygen(priv, "quickchr@m-pub");
		const original = readFileSync(priv, "utf8");
		const originalPub = readFileSync(`${priv}.pub`, "utf8").trim();
		writeFileSync(`${priv}.pub`, "");
		// No listing answers here, so the install stops at the listing — after the keypair step.
		const mock = chrMock({ accepts: new Set([basic("admin", "")]), users: ["admin"] });
		await withServer(mock.server, (port) => installSshKey(port, 0, QUICKCHR_USER, "m-pub", machineDir, undefined, undefined, { user: "nobody", password: "" }).catch(() => undefined));
		expect(readFileSync(priv, "utf8")).toBe(original);
		expect(readFileSync(`${priv}.pub`, "utf8").trim()).toBe(originalPub);
	}, 60_000);

	test("a key whose public half cannot be derived is reported and left in place", async () => {
		const machineDir = join(TEST_DIR, "m-bad");
		const sshDir = join(machineDir, "ssh");
		mkdirSync(sshDir, { recursive: true });
		writeFileSync(join(sshDir, "id_ed25519"), "not a key", { mode: 0o600 });
		const err = await rejection(installSshKey(1, 0, QUICKCHR_USER, "m-bad", machineDir));
		expect(err.code).toBe("STATE_ERROR");
		expect(readFileSync(join(sshDir, "id_ed25519"), "utf8")).toBe("not a key");
	});
});

describe("a .pub that is not the private key's own is replaced", () => {
	test("a well-formed but foreign blob is derived again from the private key", async () => {
		if (!Bun.which("ssh-keygen")) return;
		const machineDir = join(TEST_DIR, "m-foreign");
		const sshDir = join(machineDir, "ssh");
		mkdirSync(sshDir, { recursive: true });
		const priv = join(sshDir, "id_ed25519");
		keygen(priv, "quickchr@m-foreign");
		const originalPub = readFileSync(`${priv}.pub`, "utf8").trim();
		writeFileSync(`${priv}.pub`, "ssh-ed25519 AAAAgarbage quickchr@m-foreign\n");
		const mock = chrMock({ accepts: new Set([basic("admin", "")]), users: ["admin"] });
		await withServer(mock.server, (port) => installSshKey(port, 0, QUICKCHR_USER, "m-foreign", machineDir, undefined, undefined, { user: "nobody", password: "" }).catch(() => undefined));
		expect(readFileSync(`${priv}.pub`, "utf8").trim()).toBe(originalPub);
	}, 60_000);
});

describe("console /user add errors never quote the password", () => {
	test("only the rejection marker is reported, never console text", () => {
		// Two spaces and a wrap: the shapes that defeat line filtering and redaction.
		const password = "hidden  pw-77";
		const output = [
			`/user add name="lab" password="${password}" group=full`,
			"  pw-77\" group=full",
			`failure: password ${password} is too short`,
		].join("\r\n");
		const summary = consoleRejectionSummary(output);
		expect(summary).toContain('"failure:"');
		expect(summary).not.toContain("hidden");
		expect(summary).not.toContain("pw-77");
	});
});

describe("the installed key is recognized by its fingerprint", () => {
	const fp = "SHA256:abc";
	test("a row with the same fingerprint matches even when the host comment changed", () => {
		expect(matchesManagedSshKey({ user: QUICKCHR_USER, info: "old@comment", "key-type": "ed25519", fingerprint: fp }, QUICKCHR_USER, "edited@comment", fp)).toBe(true);
	});
	test("a different fingerprint never matches, whatever the comment", () => {
		expect(matchesManagedSshKey({ user: QUICKCHR_USER, info: "same", "key-type": "ed25519", fingerprint: "SHA256:other" }, QUICKCHR_USER, "same", fp)).toBe(false);
	});
	test("a row without a fingerprint falls back to the comment", () => {
		expect(matchesManagedSshKey({ user: QUICKCHR_USER, info: "same", "key-type": "ed25519" }, QUICKCHR_USER, "same", fp)).toBe(true);
		expect(matchesManagedSshKey({ user: QUICKCHR_USER, info: "other", "key-type": "ed25519" }, QUICKCHR_USER, "same", fp)).toBe(false);
	});
});

describe("a public key not checked against the private key is never added to the guest", () => {
	test("a private key ssh-keygen cannot read next to a valid .pub is refused before any write", async () => {
		if (!Bun.which("ssh-keygen")) return;
		const machineDir = join(TEST_DIR, "m-unchecked");
		const sshDir = join(machineDir, "ssh");
		mkdirSync(sshDir, { recursive: true });
		const other = join(TEST_DIR, "other_ed25519");
		keygen(other, "someone@else");
		writeFileSync(join(sshDir, "id_ed25519"), "not a key", { mode: 0o600 });
		writeFileSync(join(sshDir, "id_ed25519.pub"), readFileSync(`${other}.pub`, "utf8"));
		const calls: string[] = [];
		const server = createServer((req, res) => {
			calls.push(`${req.method} ${req.url}`);
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end("[]");
		});
		const err = await withServer(server, (port) => rejection(installSshKey(port, 0, QUICKCHR_USER, "m-unchecked", machineDir)));
		expect(err.code).toBe("STATE_ERROR");
		expect(err.message).toContain("could not be checked");
		expect(calls.every((c) => c.startsWith("GET "))).toBe(true);
	}, 60_000);
});

describe("a recorded key whose file is gone stops being advertised", () => {
	const key = (machineDir: string) => ({
		privateKeyPath: join(machineDir, "ssh", "id_ed25519"),
		algorithm: "ed25519",
		batchVerified: true,
		verifiedAt: "2026-01-01T00:00:00.000Z",
	});

	test("a failed run records it unverified when the private key is missing", async () => {
		const mock = chrMock({ accepts: new Set(), users: ["admin", QUICKCHR_USER] });
		await withServer(mock.server, async (port) => {
			const state = machine("ssl-gone", { status: "running", pid: process.pid, ports: { http: { name: "http", host: port, guest: 80, proto: "tcp" }, ssh: { name: "ssh", host: 2, guest: 22, proto: "tcp" } } });
			saveMachine({ ...state, managedSshKey: key(state.machineDir) });
			saveInstanceCredentials("ssl-gone", QUICKCHR_USER, "rotated-elsewhere");
			const err = await rejection(QuickCHR.get("ssl-gone")?.setSecureLogin() ?? Promise.resolve());
			expect(err.code).toBe("STATE_ERROR");
		});
		const saved = loadMachine("ssl-gone")?.managedSshKey;
		expect(saved?.batchVerified).toBe(false);
		expect(saved?.verifiedAt).toBeUndefined();
	}, 30_000);

	test("a precondition failure stops advertising it too, and the descriptor never did", async () => {
		const state = machine("ssl-gone-paused", { status: "running", pid: process.pid, paused: true });
		saveMachine({ ...state, managedSshKey: key(state.machineDir) });
		const instance = QuickCHR.get("ssl-gone-paused");
		const before = await instance?.descriptor();
		if (before?.services.ssh.available) expect(before.services.ssh.auth.batchModes).toEqual([]);
		const err = await rejection(instance?.setSecureLogin() ?? Promise.resolve());
		expect(err.code).toBe("MACHINE_PAUSED");
		expect(loadMachine("ssl-gone-paused")?.managedSshKey?.batchVerified).toBe(false);
	});

	test("the same failure leaves the record alone while the key file is there", async () => {
		const mock = chrMock({ accepts: new Set(), users: ["admin", QUICKCHR_USER] });
		await withServer(mock.server, async (port) => {
			const state = machine("ssl-kept", { status: "running", pid: process.pid, ports: { http: { name: "http", host: port, guest: 80, proto: "tcp" }, ssh: { name: "ssh", host: 2, guest: 22, proto: "tcp" } } });
			mkdirSync(join(state.machineDir, "ssh"), { recursive: true });
			writeFileSync(key(state.machineDir).privateKeyPath, "kept", { mode: 0o600 });
			saveMachine({ ...state, managedSshKey: key(state.machineDir) });
			saveInstanceCredentials("ssl-kept", QUICKCHR_USER, "rotated-elsewhere");
			const err = await rejection(QuickCHR.get("ssl-kept")?.setSecureLogin() ?? Promise.resolve());
			expect(err.code).toBe("STATE_ERROR");
			expect(existsSync(key(state.machineDir).privateKeyPath)).toBe(true);
		});
		expect(loadMachine("ssl-kept")?.managedSshKey?.batchVerified).toBe(true);
	}, 30_000);
});

describe("a re-check binds the verification to the key it ran with", () => {
	test("a legacy record without a digest gains one, and a different key at the path is then refused", () => {
		if (process.platform === "win32") return;
		// A stand-in for host OpenSSH whose batch login always succeeds. Bun resolves
		// `ssh` from the PATH a process starts with, so the scenario runs in a child.
		const binDir = join(TEST_DIR, "fake-bin");
		mkdirSync(binDir, { recursive: true });
		writeFileSync(join(binDir, "ssh"), "#!/bin/sh\necho quickchr-ssh-batch-ok\n", { mode: 0o755 });
		const machineDir = join(TEST_DIR, "m-recheck");
		const privateKeyPath = join(machineDir, "ssh", "id_ed25519");
		mkdirSync(join(machineDir, "ssh"), { recursive: true });
		writeFileSync(privateKeyPath, "the verified key", { mode: 0o600 });
		const lib = join(import.meta.dir, "../../src/lib");
		const script = join(TEST_DIR, "recheck.ts");
		writeFileSync(script, `
			import { managedKeyDigest, QUICKCHR_USER, retrofitSecureLogin } from ${JSON.stringify(join(lib, "provision.ts"))};
			import { managedKeyStillVerified } from ${JSON.stringify(join(lib, "quickchr.ts"))};
			import { writeFileSync } from "node:fs";
			const accepted = "Basic " + btoa(QUICKCHR_USER + ":managed-1");
			const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(req) {
				if (req.headers.get("authorization") !== accepted) return new Response("{}", { status: 401 });
				const url = new URL(req.url).pathname;
				if (url.endsWith("/rest/user")) return Response.json([{ ".id": "*1", name: "admin" }, { ".id": "*2", name: QUICKCHR_USER }]);
				return Response.json({ "board-name": "CHR" });
			} });
			const path = ${JSON.stringify(privateKeyPath)};
			const originalDigest = managedKeyDigest(path);
			const result = await retrofitSecureLogin({
				httpPort: server.port, sshPort: 2, machineName: "m-recheck", machineDir: ${JSON.stringify(machineDir)},
				login: { user: QUICKCHR_USER, password: "managed-1" }, loginIsManaged: true,
				managedSshKey: { privateKeyPath: path, algorithm: "ed25519", batchVerified: true, verifiedAt: "2026-01-01T00:00:00.000Z" },
			});
			const verifiedNow = managedKeyStillVerified(result.managedSshKey);
			writeFileSync(path, "a different key");
			console.log(JSON.stringify({
				batchVerified: result.managedSshKey.batchVerified,
				digestRecorded: originalDigest !== undefined && result.managedSshKey.privateKeyDigest === originalDigest,
				verifiedNow,
				verifiedAfterReplace: managedKeyStillVerified(result.managedSshKey),
				diagnostic: result.batchDiagnostic,
			}));
			server.stop(true);
		`);
		const proc = spawnChecked(["bun", script], 25_000, { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` });
		const out = proc.stdout.toString().trim().split("\n").pop() ?? "";
		expect({ exit: proc.exitCode, stderr: proc.exitCode === 0 ? "" : proc.stderr.toString() }).toEqual({ exit: 0, stderr: "" });
		const r = JSON.parse(out) as { batchVerified: boolean; digestRecorded: boolean; verifiedNow: boolean; verifiedAfterReplace: boolean; diagnostic: string };
		expect(r.batchVerified).toBe(true);
		// The recorded digest is the verified key's, not the replacement's.
		expect(r.digestRecorded).toBe(true);
		expect(r.verifiedNow).toBe(true);
		expect(r.verifiedAfterReplace).toBe(false);
	}, 30_000);
});
