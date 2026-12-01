import { getDataDir } from "../../src/lib/state.ts";
import { describe, test, expect, afterEach, beforeEach } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { deleteInstanceCredentials, getInstanceCredentials, resolveUserIntent, STORED_IN_SECRETS_PASSWORD, getStoredCredentials, saveCredentials, saveInstanceCredentials, credentialStorageLabel, deleteCredentials } from "../../src/lib/credentials.ts";

const TMP = join(import.meta.dir, ".tmp-credentials");
const HOME = join(TMP, "home");
const originalBunSecrets = Bun.secrets;
const originalEnv = {
	account: process.env.MIKROTIK_WEB_ACCOUNT,
	password: process.env.MIKROTIK_WEB_PASSWORD,
	home: process.env.HOME,
};

function setBunSecrets(value: typeof Bun.secrets | undefined): void {
	Object.defineProperty(Bun, "secrets", {
		value,
		writable: true,
		enumerable: true,
		configurable: false,
	});
}

function configPath(service: string): string {
	const safeName = service.replace(/[^a-zA-Z0-9._-]/g, "_");
	return join(HOME, ".config", "quickchr", `${safeName}.json`);
}

beforeEach(() => {
	process.env.HOME = HOME;
});

afterEach(() => {
	setBunSecrets(originalBunSecrets);

	if (originalEnv.account === undefined) {
		delete process.env.MIKROTIK_WEB_ACCOUNT;
	} else {
		process.env.MIKROTIK_WEB_ACCOUNT = originalEnv.account;
	}

	if (originalEnv.password === undefined) {
		delete process.env.MIKROTIK_WEB_PASSWORD;
	} else {
		process.env.MIKROTIK_WEB_PASSWORD = originalEnv.password;
	}

	if (originalEnv.home === undefined) {
		delete process.env.HOME;
	} else {
		process.env.HOME = originalEnv.home;
	}

	rmSync(TMP, { recursive: true, force: true });
});

describe("credentials helpers", () => {
	test("getStoredCredentials prefers environment variables over the secret store", async () => {
		let getCalls = 0;
		setBunSecrets({
			get: async () => {
				getCalls += 1;
				return "should-not-be-used";
			},
			set: async () => {},
			delete: async () => false,
		});

		process.env.MIKROTIK_WEB_ACCOUNT = "env-account";
		process.env.MIKROTIK_WEB_PASSWORD = "env-password";

		await expect(getStoredCredentials()).resolves.toEqual({
			account: "env-account",
			password: "env-password",
		});
		expect(getCalls).toBe(0);
	});

	test("getStoredCredentials falls back to the secret store and requires both values", async () => {
		setBunSecrets({
			get: async ({ name }: { service: string; name: string }) =>
				name === "account" ? "stored-account" : "stored-password",
			set: async () => {},
			delete: async () => false,
		});

		delete process.env.MIKROTIK_WEB_ACCOUNT;
		delete process.env.MIKROTIK_WEB_PASSWORD;

		await expect(getStoredCredentials()).resolves.toEqual({
			account: "stored-account",
			password: "stored-password",
		});

		setBunSecrets({
			get: async ({ name }: { service: string; name: string }) =>
				name === "account" ? "stored-account" : null,
			set: async () => {},
			delete: async () => false,
		});

		await expect(getStoredCredentials()).resolves.toBeNull();
	});

	test("saveCredentials and deleteCredentials delegate to the secret store", async () => {
		const calls: string[] = [];
		setBunSecrets({
			get: async () => null,
			set: async ({ service, name, value }: { service: string; name: string; value: string }) => {
				calls.push(`set:${service}:${name}:${value}`);
			},
			delete: async ({ service, name }: { service: string; name: string }) => {
				calls.push(`delete:${service}:${name}`);
				return true;
			},
		});

		await saveCredentials("alice", "pw");
		await deleteCredentials();

		expect(calls).toEqual([
			"set:com.quickchr.mikrotik-web:account:alice",
			"set:com.quickchr.mikrotik-web:password:pw",
			"delete:com.quickchr.mikrotik-web:account",
			"delete:com.quickchr.mikrotik-web:password",
		]);
	});

	test("credentialStorageLabel reflects live storage mode", () => {
		setBunSecrets(undefined);
		expect(credentialStorageLabel()).toBe(`config file (${join(HOME, ".config", "quickchr")})`);

		setBunSecrets({
			get: async () => null,
			set: async () => {},
			delete: async () => false,
		});
		expect(credentialStorageLabel()).toBe("OS credential store (via Bun.secrets)");
	});

	test("getInstanceCredentials returns parsed credentials and rejects corrupt entries", () => {
		saveInstanceCredentials("alpha", "quickchr", "secret");
		expect(getInstanceCredentials("alpha")).toEqual({
			user: "quickchr",
			password: "secret",
		});

		const path = configPath("com.quickchr.instance");
		writeFileSync(path, '{\n  "alpha": "{not-json"\n}', "utf8");
		expect(getInstanceCredentials("alpha")).toBeNull();

		writeFileSync(path, '{\n  "alpha": "{\\"user\\":\\"quickchr\\"}"\n}', "utf8");
		expect(getInstanceCredentials("alpha")).toBeNull();
	});


	test("legacy entries work in the default tree but are refused in an unrelated data tree", () => {
		const prior = process.env.QUICKCHR_DATA_DIR;
		try {
			delete process.env.QUICKCHR_DATA_DIR;
			saveInstanceCredentials("fixture", "ops", "scoped");
			writeFileSync(configPath("com.quickchr.instance"), JSON.stringify({ legacy: JSON.stringify({ user: "ops", password: "legacy-password" }) }));
			expect(getInstanceCredentials("legacy")).toEqual({ user: "ops", password: "legacy-password" });
			expect(() => resolveUserIntent("legacy", { name: "ops", password: STORED_IN_SECRETS_PASSWORD, passwordStored: true })).toThrow(/Missing stored password/);
			process.env.QUICKCHR_DATA_DIR = join(TMP, "other-tree");
			expect(getInstanceCredentials("legacy")).toBeNull();
		} finally {
			if (prior === undefined) delete process.env.QUICKCHR_DATA_DIR;
			else process.env.QUICKCHR_DATA_DIR = prior;
		}
	});

	test("a symlinked alias of a data tree shares its credentials, before and after the tree exists", () => {
		const prior = process.env.QUICKCHR_DATA_DIR;
		try {
			const real = join(TMP, "real-tree");
			const alias = join(TMP, "alias-tree");
			mkdirSync(join(TMP, "real-parent"), { recursive: true });
			// A junction needs no privilege on Windows; elsewhere the type is ignored.
			symlinkSync(join(TMP, "real-parent"), join(TMP, "alias-parent"), "junction");
			mkdirSync(real, { recursive: true });
			symlinkSync(real, alias, "junction");

			process.env.QUICKCHR_DATA_DIR = alias;
			saveInstanceCredentials("lab", "ops", "via-alias");
			process.env.QUICKCHR_DATA_DIR = real;
			expect(getInstanceCredentials("lab")).toEqual({ user: "ops", password: "via-alias" });

			// Not created yet: the key follows the nearest existing ancestor, so it is the
			// same before and after the directory exists, through either spelling.
			process.env.QUICKCHR_DATA_DIR = join(TMP, "alias-parent", "later");
			saveInstanceCredentials("lab", "ops", "before-create");
			mkdirSync(join(TMP, "real-parent", "later"));
			process.env.QUICKCHR_DATA_DIR = join(TMP, "real-parent", "later");
			expect(getInstanceCredentials("lab")).toEqual({ user: "ops", password: "before-create" });
			deleteInstanceCredentials("lab");
			process.env.QUICKCHR_DATA_DIR = join(TMP, "alias-parent", "later");
			expect(getInstanceCredentials("lab")).toBeNull();
		} finally {
			if (prior === undefined) delete process.env.QUICKCHR_DATA_DIR;
			else process.env.QUICKCHR_DATA_DIR = prior;
		}
	});

	test("saveInstanceCredentials and deleteInstanceCredentials use config-backed sync storage", () => {
		saveInstanceCredentials("alpha", "quickchr", "secret");

		const path = configPath("com.quickchr.instance");
		expect(existsSync(path)).toBe(true);
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
			[JSON.stringify([resolve(getDataDir()), "alpha"])]: '{"user":"quickchr","password":"secret"}',
		});

		deleteInstanceCredentials("alpha");
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({});
	});
});
