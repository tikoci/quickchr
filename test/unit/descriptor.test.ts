import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import packageJson from "../../package.json";
import { replaceInstanceCredentials, saveInstanceCredentials, STORED_IN_SECRETS_PASSWORD } from "../../src/lib/credentials.ts";
import { managedKeyDigest } from "../../src/lib/provision.ts";
import { QuickCHR } from "../../src/lib/quickchr.ts";
import type { MachineState } from "../../src/lib/types.ts";
import { QUICKCHR_DESCRIPTOR_VERSION } from "../../src/lib/types.ts";

const TEST_DIR = join(import.meta.dir, ".tmp-descriptor-test");
const originalDataDir = process.env.QUICKCHR_DATA_DIR;
const originalHome = process.env.HOME;

function baseState(name: string, overrides: Partial<MachineState> = {}): MachineState {
	const machineDir = join(TEST_DIR, "machines", name);
	return {
		name,
		version: "7.22.1",
		arch: "x86",
		cpu: 1,
		mem: 512,
		networks: [{ specifier: "user", id: "net0" }],
		ports: {
			http: { name: "http", host: 19100, guest: 80, proto: "tcp" },
			https: { name: "https", host: 19101, guest: 443, proto: "tcp" },
			ssh: { name: "ssh", host: 19102, guest: 22, proto: "tcp" },
			api: { name: "api", host: 19103, guest: 8728, proto: "tcp" },
			"api-ssl": { name: "api-ssl", host: 19104, guest: 8729, proto: "tcp" },
			winbox: { name: "winbox", host: 19105, guest: 8291, proto: "tcp" },
		},
		packages: [],
		user: { name: "quickchr", password: "secret" },
		secureLogin: true,
		portBase: 19100,
		excludePorts: [],
		extraPorts: [],
		createdAt: "2026-01-01T00:00:00.000Z",
		lastStartedAt: "2026-01-01T00:01:00.000Z",
		status: "running",
		pid: process.pid,
		machineDir,
		...overrides,
	};
}

function writeMachine(state: MachineState): void {
	mkdirSync(state.machineDir, { recursive: true });
	writeFileSync(join(state.machineDir, "machine.json"), JSON.stringify(state, null, "\t") + "\n");
}

beforeEach(() => {
	rmSync(TEST_DIR, { recursive: true, force: true });
	mkdirSync(TEST_DIR, { recursive: true });
	process.env.QUICKCHR_DATA_DIR = TEST_DIR;
	process.env.HOME = join(TEST_DIR, "home");
});

afterEach(() => {
	if (originalHome === undefined) delete process.env.HOME;
	else process.env.HOME = originalHome;
	if (originalDataDir === undefined) {
		delete process.env.QUICKCHR_DATA_DIR;
	} else {
		process.env.QUICKCHR_DATA_DIR = originalDataDir;
	}
	rmSync(TEST_DIR, { recursive: true, force: true });
});

describe("descriptor() — v1 shape", () => {
	test("descriptorVersion + quickchr.packageVersion present, no apiVersion", async () => {
		writeMachine(baseState("router"));
		const instance = QuickCHR.get("router");
		expect(instance).not.toBeNull();
		const descriptor = await instance?.descriptor();
		expect(descriptor?.descriptorVersion).toBe(QUICKCHR_DESCRIPTOR_VERSION);
		expect(descriptor?.quickchr).toEqual({ packageVersion: packageJson.version });
		// apiVersion would live under quickchr (not the descriptor root) if it were ever
		// reintroduced — assert at that nesting level, not just the root.
		expect(descriptor?.quickchr).not.toHaveProperty("apiVersion");
		expect(descriptor?.status).toBe("running");
	});

	test("survives an injected unknown field (additive-only forward-compat)", async () => {
		writeMachine(baseState("router"));
		const descriptor = await QuickCHR.get("router")?.descriptor();
		const roundTripped = JSON.parse(JSON.stringify({ ...descriptor, futureField: "centrs-can-ignore-this" }));
		expect(roundTripped.futureField).toBe("centrs-can-ignore-this");
		expect(roundTripped.descriptorVersion).toBe(QUICKCHR_DESCRIPTOR_VERSION);
		expect(roundTripped.services["rest-api"].available).toBe(true);
	});

	test("rest-api and native-api prefer the PLAIN port (#95) and report tls correctly", async () => {
		// On a stock CHR the TLS services are not dialable (www-ssl disabled,
		// api-ssl certificate-less), so the descriptor must advertise the plain
		// forwards restUrl has always used — never a dead secure endpoint.
		writeMachine(baseState("router"));
		const descriptor = await QuickCHR.get("router")?.descriptor();
		const restApi = descriptor?.services["rest-api"];
		const nativeApi = descriptor?.services["native-api"];
		expect(restApi?.available).toBe(true);
		if (restApi?.available) {
			expect(restApi.tls).toBe(false);
			expect(restApi.port).toBe(19100);
			expect(restApi.transport).toBe("tcp");
			expect(restApi.url).toBe("http://127.0.0.1:19100/rest");
			expect(restApi.auth?.username).toBe("quickchr");
		}
		expect(nativeApi?.available).toBe(true);
		if (nativeApi?.available) {
			expect(nativeApi.tls).toBe(false);
			expect(nativeApi.port).toBe(19103);
			expect(nativeApi.url).toBe("tcp://127.0.0.1:19103");
		}
	});

	test("ssh service reports host/port/transport with tls:false", async () => {
		writeMachine(baseState("router"));
		const descriptor = await QuickCHR.get("router")?.descriptor();
		const ssh = descriptor?.services.ssh;
		expect(ssh?.available).toBe(true);
		if (ssh?.available) {
			expect(ssh.tls).toBe(false);
			expect(ssh.port).toBe(19102);
			expect(ssh.host).toBe("127.0.0.1");
		}
	});

	test("http excluded, https kept: rest-api falls back to the secure port (excludePorts fix)", async () => {
		const state = baseState("router");
		delete (state.ports as Record<string, unknown>).http;
		state.excludePorts = ["http"];
		writeMachine(state);
		const descriptor = await QuickCHR.get("router")?.descriptor();
		const restApi = descriptor?.services["rest-api"];
		expect(restApi?.available).toBe(true);
		if (restApi?.available) {
			expect(restApi.tls).toBe(true);
			expect(restApi.port).toBe(19101);
		}
	});

	test("both rest-api ports excluded: available:false with a stable reason", async () => {
		const state = baseState("router");
		delete (state.ports as Record<string, unknown>).http;
		delete (state.ports as Record<string, unknown>).https;
		state.excludePorts = ["http", "https"];
		writeMachine(state);
		const descriptor = await QuickCHR.get("router")?.descriptor();
		const restApi = descriptor?.services["rest-api"];
		expect(restApi?.available).toBe(false);
		if (!restApi?.available) {
			expect(restApi?.unavailableReason).toBe("no forwarded port for rest-api");
		}
	});

	test("disableAdmin with no provisioned user: rest-api/native-api available:false", async () => {
		const state = baseState("router", { disableAdmin: true, user: undefined });
		writeMachine(state);
		const descriptor = await QuickCHR.get("router")?.descriptor();
		const restApi = descriptor?.services["rest-api"];
		const nativeApi = descriptor?.services["native-api"];
		expect(restApi?.available).toBe(false);
		if (!restApi?.available) expect(restApi?.unavailableReason).toBe("admin disabled, no user provisioned");
		expect(nativeApi?.available).toBe(false);
		// SSH availability is about the forwarded port, not credentials — the port
		// still exists, so ssh itself stays available even though passwordAvailable
		// should now be false.
		const ssh = descriptor?.services.ssh;
		expect(ssh?.available).toBe(true);
		if (ssh?.available) expect(ssh.auth.passwordAvailable).toBe(false);
	});

	test("disableAdmin with a provisioned user: rest-api/native-api stay available", async () => {
		const state = baseState("router", { disableAdmin: true, user: { name: "quickchr", password: "secret" } });
		writeMachine(state);
		const descriptor = await QuickCHR.get("router")?.descriptor();
		expect(descriptor?.services["rest-api"].available).toBe(true);
		expect(descriptor?.services["native-api"].available).toBe(true);
	});

	test("unresolvable STORED_IN_SECRETS_PASSWORD sentinel: available:false, no leaked sentinel password", async () => {
		// state.user.password is the sentinel but the per-instance credential store has
		// no matching entry (deleted/corrupted out-of-band) — resolveCreds() would
		// otherwise fall through to returning the literal sentinel string as "password".
		const state = baseState("router", { user: { name: "quickchr", password: STORED_IN_SECRETS_PASSWORD } });
		writeMachine(state);
		const descriptor = await QuickCHR.get("router")?.descriptor();
		expect(descriptor?.services["rest-api"].available).toBe(false);
		expect(descriptor?.services["native-api"].available).toBe(false);
		const ssh = descriptor?.services.ssh;
		expect(ssh?.available).toBe(true);
		if (ssh?.available) expect(ssh.auth.passwordAvailable).toBe(false);
	});

	test("ssh: verified managed key advertises private-key batch auth", async () => {
		const keyDir = join(TEST_DIR, "keys");
		mkdirSync(keyDir, { recursive: true });
		const privateKeyPath = join(keyDir, "id_ed25519");
		writeFileSync(privateKeyPath, "key", { mode: 0o600 });
		const state = baseState("router", {
			managedSshKey: {
				privateKeyPath,
				algorithm: "ed25519",
				batchVerified: true,
				verifiedAt: "2026-01-01T00:02:00.000Z",
			},
		});
		writeMachine(state);
		const descriptor = await QuickCHR.get("router")?.descriptor();
		const ssh = descriptor?.services.ssh;
		expect(ssh?.available).toBe(true);
		if (ssh?.available) {
			expect(ssh.auth.batchModes).toEqual(["private-key"]);
			expect(ssh.auth.privateKeyPath).toBe(privateKeyPath);
			expect(ssh.auth.modes).toContain("private-key");
			expect(ssh.auth.username).toBe("quickchr");
		}
	});

	test("ssh: a handle describes one snapshot; a new handle sees another process's retrofit", async () => {
		const keyDir = join(TEST_DIR, "keys-retrofit");
		mkdirSync(keyDir, { recursive: true });
		const privateKeyPath = join(keyDir, "id_ed25519");
		writeFileSync(privateKeyPath, "key", { mode: 0o600 });
		writeMachine(baseState("router", { user: { name: "lab", password: "lab-pass" }, secureLogin: false }));
		const before = QuickCHR.get("router");
		// Another process runs set --secure-login: login and key switch together on disk.
		writeMachine(baseState("router", {
			managedSshKey: { privateKeyPath, algorithm: "ed25519", batchVerified: true, verifiedAt: "2026-01-01T00:02:00.000Z" },
		}));

		// The older handle never mixes the two: its login with its (absent) key.
		const stale = await before?.descriptor();
		const staleSsh = stale?.services.ssh;
		if (staleSsh?.available) {
			expect(staleSsh.auth.username).toBe("lab");
			expect(staleSsh.auth.batchModes).toEqual([]);
		}
		const staleRest = stale?.services["rest-api"];
		if (staleRest?.available) expect(staleRest.auth?.username).toBe("lab");

		const fresh = (await QuickCHR.get("router")?.descriptor())?.services.ssh;
		expect(fresh?.available).toBe(true);
		if (fresh?.available) {
			expect(fresh.auth.username).toBe("quickchr");
			expect(fresh.auth.batchModes).toEqual(["private-key"]);
		}
	});

	test("a handle older than a completed login switch describes one login on every service", async () => {
		// The stored-password marker, as a real machine has: the password lives in the
		// credential store, which set --secure-login switches under the older handle.
		const stored = { name: "lab", password: STORED_IN_SECRETS_PASSWORD, passwordStored: true as const };
		writeMachine(baseState("router", { user: stored, secureLogin: false }));
		saveInstanceCredentials("router", "lab", "lab-pass");
		const before = QuickCHR.get("router");
		replaceInstanceCredentials("router", "quickchr", "managed-pass");

		const descriptor = await before?.descriptor();
		const ssh = descriptor?.services.ssh;
		const rest = descriptor?.services["rest-api"];
		expect(ssh?.available).toBe(true);
		expect(rest?.available).toBe(true);
		const native = descriptor?.services["native-api"];
		if (native?.available) expect(native.auth?.username).toBe("quickchr");
		if (ssh?.available && rest?.available) {
			expect(ssh.auth.username).toBe("quickchr");
			expect(rest.auth?.username).toBe("quickchr");
			// The snapshot's key (none here) is never attached to another login.
			expect(ssh.auth.batchModes).toEqual([]);
		}
	});

	test("ssh: a different key at the verified path is not advertised; the verified one is", async () => {
		const keyDir = join(TEST_DIR, "keys-replaced");
		mkdirSync(keyDir, { recursive: true });
		const privateKeyPath = join(keyDir, "id_ed25519");
		writeFileSync(privateKeyPath, "verified key", { mode: 0o600 });
		const managedSshKey = {
			privateKeyPath,
			algorithm: "ed25519",
			batchVerified: true,
			verifiedAt: "2026-01-01T00:02:00.000Z",
			privateKeyDigest: managedKeyDigest(privateKeyPath),
		};
		writeMachine(baseState("router", { managedSshKey }));
		const verified = (await QuickCHR.get("router")?.descriptor())?.services.ssh;
		if (verified?.available) expect(verified.auth.batchModes).toEqual(["private-key"]);

		// A repair regenerates a key at the same path; the record still says verified.
		writeFileSync(privateKeyPath, "replacement key", { mode: 0o600 });
		const ssh = (await QuickCHR.get("router")?.descriptor())?.services.ssh;
		expect(ssh?.available).toBe(true);
		if (ssh?.available) {
			expect(ssh.auth.batchModes).toEqual([]);
			expect(ssh.auth.privateKeyPath).toBeUndefined();
		}
	});

	test("ssh: a verified record whose private key file is gone is not advertised", async () => {
		const state = baseState("router", {
			managedSshKey: {
				privateKeyPath: join(TEST_DIR, "missing", "id_ed25519"),
				algorithm: "ed25519",
				batchVerified: true,
				verifiedAt: "2026-01-01T00:02:00.000Z",
			},
		});
		writeMachine(state);
		const descriptor = await QuickCHR.get("router")?.descriptor();
		const ssh = descriptor?.services.ssh;
		expect(ssh?.available).toBe(true);
		if (ssh?.available) {
			expect(ssh.auth.batchModes).toEqual([]);
			expect(ssh.auth.privateKeyPath).toBeUndefined();
		}
	});

	test("ssh: unverified managed key never advertises batch private-key auth", async () => {
		const state = baseState("router", {
			managedSshKey: {
				privateKeyPath: "/tmp/fake/id_ed25519",
				algorithm: "ed25519",
				batchVerified: false,
			},
		});
		writeMachine(state);
		const descriptor = await QuickCHR.get("router")?.descriptor();
		const ssh = descriptor?.services.ssh;
		expect(ssh?.available).toBe(true);
		if (ssh?.available) {
			expect(ssh.auth.batchModes).toEqual([]);
			expect(ssh.auth.privateKeyPath).toBeUndefined();
			expect(ssh.auth.modes).toContain("password");
		}
	});

	test("ssh: absent managed key (e.g. --no-secure-login) reports no batch modes", async () => {
		const state = baseState("router", { managedSshKey: undefined });
		writeMachine(state);
		const descriptor = await QuickCHR.get("router")?.descriptor();
		const ssh = descriptor?.services.ssh;
		expect(ssh?.available).toBe(true);
		if (ssh?.available) {
			expect(ssh.auth.batchModes).toEqual([]);
			expect(ssh.auth.privateKeyPath).toBeUndefined();
			expect(ssh.auth.modes).not.toContain("private-key");
		}
	});

	test("ssh port excluded: available:false", async () => {
		const state = baseState("router");
		delete (state.ports as Record<string, unknown>).ssh;
		state.excludePorts = ["ssh"];
		writeMachine(state);
		const descriptor = await QuickCHR.get("router")?.descriptor();
		const ssh = descriptor?.services.ssh;
		expect(ssh?.available).toBe(false);
		if (!ssh?.available) expect(ssh?.unavailableReason).toBe("no forwarded port for ssh");
	});

	test("customForwards lists winbox and extra forwards, omitted when empty", async () => {
		const withExtra = baseState("router");
		withExtra.ports.snmp = { name: "snmp", host: 19110, guest: 161, proto: "udp" };
		writeMachine(withExtra);
		const descriptor = await QuickCHR.get("router")?.descriptor();
		expect(descriptor?.customForwards).toEqual(
			expect.arrayContaining([
				{ name: "winbox", transport: "tcp", host: "127.0.0.1", hostPort: 19105, guestPort: 8291 },
				{ name: "snmp", transport: "udp", host: "127.0.0.1", hostPort: 19110, guestPort: 161 },
			]),
		);
	});

	test("customForwards omitted when only the three canonical services are forwarded", async () => {
		const state = baseState("router");
		delete (state.ports as Record<string, unknown>).winbox;
		state.excludePorts = ["winbox"];
		writeMachine(state);
		const descriptor = await QuickCHR.get("router")?.descriptor();
		expect(descriptor?.customForwards).toBeUndefined();
	});

	test("networks mirrors state.networks[].specifier topology", async () => {
		const state = baseState("router", {
			networks: [
				{ specifier: "user", id: "net0" },
				{ specifier: { type: "bridged", iface: "en0" }, id: "net1" },
			],
		});
		writeMachine(state);
		const descriptor = await QuickCHR.get("router")?.descriptor();
		expect(descriptor?.networks).toEqual([
			{ id: "net0", specifier: "user" },
			{ id: "net1", specifier: { type: "bridged", iface: "en0" } },
		]);
	});

	test("stopped machine still throws MACHINE_STOPPED", async () => {
		writeMachine(baseState("stopped-router", { status: "stopped", pid: undefined, lastStartedAt: undefined }));
		const instance = QuickCHR.get("stopped-router");
		expect(instance).not.toBeNull();
		await expect(instance?.descriptor()).rejects.toMatchObject({ code: "MACHINE_STOPPED" });
	});
});

describe("descriptor() — hostGateway and receive (#299)", () => {
	test("hostGateway is the user-mode gateway; receive omitted when the machine has none", async () => {
		writeMachine(baseState("router"));
		const descriptor = await QuickCHR.get("router")?.descriptor();
		expect(descriptor?.hostGateway).toEqual({
			address: "10.0.2.2",
			captureInterface: process.platform === "darwin" ? "lo0" : "any",
		});
		expect(descriptor).not.toHaveProperty("receive");
	});

	test("hostGateway is null without a user-mode NIC", async () => {
		writeMachine(baseState("router", { networks: [{ specifier: "shared", id: "net0" }] }));
		const descriptor = await QuickCHR.get("router")?.descriptor();
		expect(descriptor?.hostGateway).toBeNull();
	});

	test("no user-mode NIC: allocated ports are not advertised as services or forwards", async () => {
		for (const networks of [[], [{ specifier: "shared" as const, id: "net0" }]]) {
			writeMachine(baseState("router", { networks }));
			const descriptor = await QuickCHR.get("router")?.descriptor();
			for (const id of ["rest-api", "native-api", "ssh"] as const) {
				const service = descriptor?.services[id];
				expect(service).toEqual({
					available: false,
					unavailableReason: `no forwarded port for ${id}: the machine has no user-mode network`,
				});
			}
			expect(descriptor).not.toHaveProperty("customForwards");
		}
	});

	test("receive is keyed by name with guest target and host bind", async () => {
		writeMachine(baseState("router", { receivePorts: [{ name: "tzsp", port: 37008, proto: "udp" }] }));
		const descriptor = await QuickCHR.get("router")?.descriptor();
		expect(descriptor?.receive).toEqual({
			tzsp: { transport: "udp", host: "127.0.0.1", hostPort: 37008, guestHost: "10.0.2.2", guestPort: 37008 },
		});
		// A receive slot is never a forward.
		expect(descriptor?.customForwards?.some((f) => f.name === "tzsp") ?? false).toBe(false);
	});
});

describe("ChrInstance receive slots (#299)", () => {
	test("addReceivePort records and persists; same slot again is a no-op", async () => {
		writeMachine(baseState("router", { status: "stopped", pid: undefined }));
		const instance = QuickCHR.get("router");
		expect(await instance?.addReceivePort("tzsp")).toEqual({ name: "tzsp", port: 37008, proto: "udp" });
		expect(await instance?.addReceivePort("tzsp")).toEqual({ name: "tzsp", port: 37008, proto: "udp" });
		expect(instance?.receive.tzsp?.hostPort).toBe(37008);
		expect(QuickCHR.get("router")?.state.receivePorts).toEqual([{ name: "tzsp", port: 37008, proto: "udp" }]);
	});

	test("works on a running machine (no QEMU change)", async () => {
		writeMachine(baseState("router"));
		const instance = QuickCHR.get("router");
		await instance?.addReceivePort({ name: "syslog", port: 5514, proto: "udp" });
		const descriptor = await instance?.descriptor();
		expect(descriptor?.receive?.syslog?.guestPort).toBe(5514);
	});

	test("the same name with a different port is refused", async () => {
		writeMachine(baseState("router", { status: "stopped", pid: undefined, receivePorts: [{ name: "tzsp", port: 37008, proto: "udp" }] }));
		await expect(QuickCHR.get("router")?.addReceivePort("tzsp:37009")).rejects.toMatchObject({ code: "INVALID_RECEIVE_SPEC" });
	});

	test("a port another machine receives on is a PORT_CONFLICT naming the next one", async () => {
		writeMachine(baseState("lab1", { status: "stopped", pid: undefined, receivePorts: [{ name: "tzsp", port: 37008, proto: "udp" }] }));
		writeMachine(baseState("lab2", { status: "stopped", pid: undefined, portBase: 19110, ports: {} }));
		const err = await QuickCHR.get("lab2")?.addReceivePort("tzsp").catch((e: unknown) => e);
		expect(err).toMatchObject({ code: "PORT_CONFLICT" });
		expect(String((err as Error).message)).toContain("tzsp:37009");
		expect(await QuickCHR.get("lab2")?.addReceivePort("tzsp:37009")).toEqual({ name: "tzsp", port: 37009, proto: "udp" });
	});

	test("no user-mode NIC is refused", async () => {
		writeMachine(baseState("router", { status: "stopped", pid: undefined, networks: [{ specifier: "shared", id: "net0" }] }));
		await expect(QuickCHR.get("router")?.addReceivePort("tzsp")).rejects.toMatchObject({ code: "INVALID_RECEIVE_SPEC" });
	});

	test("a user-mode NIC that is not ether1 is refused (no DHCP client there)", async () => {
		writeMachine(baseState("router", {
			status: "stopped",
			pid: undefined,
			networks: [{ specifier: "shared", id: "net0" }, { specifier: "user", id: "net1" }],
		}));
		await expect(QuickCHR.get("router")?.addReceivePort("tzsp")).rejects.toMatchObject({
			code: "INVALID_RECEIVE_SPEC",
			message: expect.stringContaining("ether1"),
		});
	});

	test("removeReceivePort drops by name and reports a miss", async () => {
		writeMachine(baseState("router", { status: "stopped", pid: undefined, receivePorts: [{ name: "tzsp", port: 37008, proto: "udp" }] }));
		const instance = QuickCHR.get("router");
		expect(await instance?.removeReceivePort("TZSP")).toBe(true);
		expect(await instance?.removeReceivePort("tzsp")).toBe(false);
		expect(QuickCHR.get("router")?.state.receivePorts).toBeUndefined();
	});
});

describe("receive slots — review fixes (#303)", () => {
	test("a refused move via changeReceivePorts keeps the original slot on disk", async () => {
		writeMachine(baseState("alpha", { status: "stopped", pid: undefined, receivePorts: [{ name: "syslog", port: 5514, proto: "udp" }] }));
		writeMachine(baseState("beta", { status: "stopped", pid: undefined, portBase: 19110, ports: {}, receivePorts: [{ name: "syslog", port: 5515, proto: "udp" }] }));
		await expect(
			QuickCHR.get("alpha")?.changeReceivePorts({ remove: ["syslog"], add: ["syslog:5515"] }),
		).rejects.toMatchObject({ code: "PORT_CONFLICT" });
		expect(QuickCHR.get("alpha")?.state.receivePorts).toEqual([{ name: "syslog", port: 5514, proto: "udp" }]);
		expect(await QuickCHR.get("alpha")?.changeReceivePorts({ remove: ["syslog"], add: ["syslog:5516"] })).toEqual([
			{ name: "syslog", port: 5516, proto: "udp" },
		]);
	});

	test("a dry-run start of a stopped machine previews receive slots without saving or launching", async () => {
		writeMachine(baseState("alpha", { status: "stopped", pid: undefined }));
		const instance = await QuickCHR.start({ name: "alpha", dryRun: true, receivePorts: [{ name: "tzsp", port: 37008, proto: "udp" }] });
		expect(instance.receive.tzsp?.hostPort).toBe(37008);
		const onDisk = QuickCHR.get("alpha")?.state;
		expect(onDisk?.receivePorts).toBeUndefined();
		expect(onDisk?.status).toBe("stopped");
	});

	test("an explicit portBase over another machine's receive port is a PORT_CONFLICT", async () => {
		writeMachine(baseState("rx", { status: "stopped", pid: undefined, receivePorts: [{ name: "app", port: 19402, proto: "udp" }] }));
		await expect(
			QuickCHR.start({ name: "fresh", version: "7.22.1", arch: "x86", dryRun: true, portBase: 19400 }),
		).rejects.toMatchObject({ code: "PORT_CONFLICT" });
	});

	test("a status refresh does not write back stale config over a newer receive change", async () => {
		// A pid that cannot be alive, so the record is stale-running.
		writeMachine(baseState("alpha", { pid: 2 ** 22 + 12345 }));
		const stale = JSON.parse(JSON.stringify(baseState("alpha", { pid: 2 ** 22 + 12345 })));
		// A concurrent `set --receive` lands after the stale read…
		writeMachine(baseState("alpha", { pid: 2 ** 22 + 12345, receivePorts: [{ name: "syslog", port: 5514, proto: "udp" }] }));
		// …and the refresh then marks the machine stopped.
		const { markMachineStopped } = await import("../../src/lib/state.ts");
		markMachineStopped(stale);
		const onDisk = JSON.parse(await Bun.file(join(TEST_DIR, "machines", "alpha", "machine.json")).text());
		expect(onDisk.status).toBe("stopped");
		expect(onDisk.receivePorts).toEqual([{ name: "syslog", port: 5514, proto: "udp" }]);
		expect(stale.status).toBe("stopped");
	});
});

describe("receive slots — Copilot review fixes (#303)", () => {
	test("a status refresh skips the write while another operation holds the machine lock", async () => {
		const { acquireLockNow, machineLockPath } = await import("../../src/lib/lock.ts");
		const { markMachineStopped } = await import("../../src/lib/state.ts");
		const state = baseState("alpha", { pid: 2 ** 22 + 12345 });
		writeMachine(state);
		const held = acquireLockNow(machineLockPath(state.machineDir), "receive");
		try {
			const copy = JSON.parse(JSON.stringify(state));
			markMachineStopped(copy);
			expect(copy.status).toBe("stopped");
			const onDisk = JSON.parse(await Bun.file(join(state.machineDir, "machine.json")).text());
			expect(onDisk.status).toBe("running");
		} finally {
			held.release();
		}
	});

	test("a dry-run receive preview on a machine without a user NIC is refused", async () => {
		writeMachine(baseState("alpha", { status: "stopped", pid: undefined, networks: [{ specifier: "shared", id: "net0" }] }));
		await expect(
			QuickCHR.start({ name: "alpha", dryRun: true, receivePorts: [{ name: "tzsp", port: 37008, proto: "udp" }] }),
		).rejects.toMatchObject({ code: "INVALID_RECEIVE_SPEC" });
	});
});

describe("receive slots — Codex re-review fixes (#303)", () => {
	test("an explicit portBase whose unmapped offset is another machine's receive port is refused", async () => {
		writeMachine(baseState("rx", { status: "stopped", pid: undefined, portBase: 19410, receivePorts: [{ name: "app", port: 19406, proto: "tcp" }] }));
		await expect(
			QuickCHR.start({ name: "fresh", version: "7.22.1", arch: "x86", dryRun: true, portBase: 19400 }),
		).rejects.toThrow(/19406 \(port block 19400 offset \+6\)/);
	});

	test("a replacement save keeps machine.json's mode", async () => {
		if (process.platform === "win32") return;
		const { chmodSync, statSync } = await import("node:fs");
		const state = baseState("alpha", { status: "stopped", pid: undefined });
		writeMachine(state);
		const file = join(state.machineDir, "machine.json");
		chmodSync(file, 0o600);
		await QuickCHR.get("alpha")?.addReceivePort("tzsp");
		expect(statSync(file).mode & 0o777).toBe(0o600);
	});

	test("a stale handle cannot remove a recreated machine's slot", async () => {
		writeMachine(baseState("alpha", { status: "stopped", pid: undefined }));
		const stale = QuickCHR.get("alpha");
		// Removed and created again under the same name.
		writeMachine(baseState("alpha", { status: "stopped", pid: undefined, createdAt: "2026-02-02T00:00:00.000Z", receivePorts: [{ name: "tzsp", port: 37008, proto: "udp" }] }));
		await expect(stale?.removeReceivePort("tzsp")).rejects.toMatchObject({ code: "MACHINE_NOT_FOUND" });
		expect(QuickCHR.get("alpha")?.state.receivePorts).toEqual([{ name: "tzsp", port: 37008, proto: "udp" }]);
	});

	test("a failed save leaves the handle and disk unchanged and no temp file behind", async () => {
		if (process.platform === "win32" || process.getuid?.() === 0) return;
		const { chmodSync, readdirSync } = await import("node:fs");
		const state = baseState("alpha", { status: "stopped", pid: undefined, receivePorts: [{ name: "syslog", port: 5514, proto: "udp" }] });
		writeMachine(state);
		const handle = QuickCHR.get("alpha");
		// Create the lock directory first, then make the machine directory read-only so
		// only the temp-file write fails.
		await handle?.addReceivePort("syslog");
		chmodSync(state.machineDir, 0o500);
		try {
			await expect(handle?.changeReceivePorts({ remove: ["syslog"], add: ["syslog:5515"] })).rejects.toBeDefined();
		} finally {
			chmodSync(state.machineDir, 0o755);
		}
		expect(handle?.receive.syslog?.hostPort).toBe(5514);
		expect(QuickCHR.get("alpha")?.state.receivePorts).toEqual([{ name: "syslog", port: 5514, proto: "udp" }]);
		expect(readdirSync(state.machineDir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
	});
});

describe("receive slots — final Codex review fixes (#303)", () => {
	test("an explicit portBase's auto extras get their own block, clear of the next machine's (#407)", async () => {
		writeMachine(baseState("other", { status: "stopped", pid: undefined, portBase: 41110, ports: {} }));
		// Eight auto extras: one at +9, seven in a second block. Before #407 they ran on
		// from +6 into 41110–41113, the other machine's block.
		const extraPorts = Array.from({ length: 8 }, (_, i) => ({ name: `x${i}`, host: 0, guest: 1000 + i, proto: "tcp" as const }));
		const chr = await QuickCHR.start({ name: "fresh", version: "7.22.1", arch: "x86", dryRun: true, portBase: 41100, extraPorts });
		const [extraBase = 0] = chr.state.extraPortBases ?? [];
		expect(chr.state.extraPortBases).toHaveLength(1);
		expect(Math.abs(extraBase - 41110)).toBeGreaterThanOrEqual(10);
		const hosts = Object.values(chr.state.ports).map((p) => p.host);
		expect(hosts).toContain(41109);
		for (const host of hosts) expect(host < 41110 || host > 41119).toBe(true);
	});

	test("a replacement save sets the old mode even under a restrictive umask", async () => {
		if (process.platform === "win32") return;
		const { chmodSync, statSync } = await import("node:fs");
		const { saveMachine } = await import("../../src/lib/state.ts");
		const state = baseState("alpha", { status: "stopped", pid: undefined });
		writeMachine(state);
		const file = join(state.machineDir, "machine.json");
		chmodSync(file, 0o660);
		const previous = process.umask(0o077);
		try {
			saveMachine(state);
		} finally {
			process.umask(previous);
		}
		expect(statSync(file).mode & 0o777).toBe(0o660);
	});

	test("a status refresh whose save fails does not fail the caller", async () => {
		if (process.platform === "win32" || process.getuid?.() === 0) return;
		const { chmodSync } = await import("node:fs");
		const { acquireLockNow, machineLockPath } = await import("../../src/lib/lock.ts");
		const { markMachineStopped } = await import("../../src/lib/state.ts");
		const state = baseState("alpha", { pid: 2 ** 22 + 12345 });
		writeMachine(state);
		// Create the lock directory, then make the machine directory read-only so only
		// the temp-file write fails.
		acquireLockNow(machineLockPath(state.machineDir), "status").release();
		chmodSync(state.machineDir, 0o500);
		try {
			const copy = JSON.parse(JSON.stringify(state));
			expect(() => markMachineStopped(copy)).not.toThrow();
			expect(copy.status).toBe("stopped");
		} finally {
			chmodSync(state.machineDir, 0o755);
		}
	});

	test("a failed save right after a spawn stops the spawned process", async () => {
		if (process.platform === "win32") return;
		const { saveSpawnedState } = await import("../../src/lib/quickchr.ts");
		const child = Bun.spawn(["sleep", "30"]);
		// A machine directory under a regular file: the save fails with ENOTDIR.
		const blocker = join(TEST_DIR, "not-a-dir");
		mkdirSync(TEST_DIR, { recursive: true });
		writeFileSync(blocker, "");
		const state = baseState("alpha", { machineDir: join(blocker, "alpha"), pid: child.pid });
		await expect(saveSpawnedState(state, child.pid)).rejects.toBeDefined();
		expect(await Promise.race([child.exited.then(() => "exited"), Bun.sleep(6000).then(() => "running")])).toBe("exited");
	}, 15_000);

	test("a failed save whose QEMU cannot be stopped says the process is still running (#145)", async () => {
		const { saveSpawnedState } = await import("../../src/lib/quickchr.ts");
		const pid = 999_999_997;
		const realKill = process.kill;
		// The spawned QEMU is one this process cannot stop (stopQemu throws).
		process.kill = ((target: number, signal?: string | number) => {
			if (target === pid) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
			return realKill(target, signal);
		}) as typeof process.kill;
		const blocker = join(TEST_DIR, "not-a-dir-2");
		mkdirSync(TEST_DIR, { recursive: true });
		writeFileSync(blocker, "");
		try {
			const state = baseState("beta", { machineDir: join(blocker, "beta"), pid });
			const err = await saveSpawnedState(state, pid).catch((e: unknown) => e);
			// The start path keeps its claims and its directory for this error, rather than
			// cleaning up an "orphan" under a live QEMU.
			expect((err as Error).constructor.name).toBe("SpawnedQemuStillRunning");
			expect((err as { pid?: number }).pid).toBe(pid);
			expect((err as Error).message).toContain("could not be saved");
		} finally {
			process.kill = realKill;
		}
	});
});
