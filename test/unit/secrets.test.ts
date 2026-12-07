import { describe, test, expect, afterEach, beforeEach } from "bun:test";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

const TMP = join(import.meta.dir, ".tmp-secrets");
const HOME = join(TMP, "home");
const originalHome = process.env.HOME;

function configPath(home: string, service: string): string {
	const safeName = service.replace(/[^a-zA-Z0-9._-]/g, "_");
	return join(home, ".config", "quickchr", `${safeName}.json`);
}

const secretsPromise = import("../../src/lib/secrets.ts");

beforeEach(() => {
	process.env.HOME = HOME;
});

afterEach(() => {
	if (originalHome === undefined) {
		delete process.env.HOME;
	} else {
		process.env.HOME = originalHome;
	}
	rmSync(TMP, { recursive: true, force: true });
});

describe("secrets config-file store", () => {
	test("sync helpers read, write, sanitize service names, and use 0600 permissions", async () => {
		const service = "svc/with spaces";
		const secrets = await secretsPromise;

		secrets.secretSetSync(service, "token", "abc123");

		const path = configPath(HOME, service);
		expect(existsSync(path)).toBe(true);
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ token: "abc123" });
		// Windows always reports 0o666 regardless of requested mode — skip the assertion
		if (process.platform !== "win32") {
			expect(statSync(path).mode & 0o777).toBe(0o600);
		}
		expect(secrets.secretGetSync(service, "token")).toBe("abc123");

		expect(secrets.secretDeleteSync(service, "token")).toBe(true);
		expect(secrets.secretGetSync(service, "token")).toBeNull();
		expect(secrets.secretDeleteSync(service, "token")).toBe(false);
	});

	test("secretEntriesSync returns every entry from one read, as a copy", async () => {
		const secrets = await secretsPromise;
		expect(secrets.secretEntriesSync("svc")).toEqual({});
		secrets.secretSetSync("svc", "account", "alice");
		secrets.secretSetSync("svc", "password", "pw");
		const entries = secrets.secretEntriesSync("svc");
		expect(entries).toEqual({ account: "alice", password: "pw" });
		entries.account = "mutated";
		expect(secrets.secretGetSync("svc", "account")).toBe("alice");
	});

	test("secretStorePath names the per-service file in the config directory", async () => {
		const secrets = await secretsPromise;
		expect(secrets.secretStorePath("com.quickchr.mikrotik-web")).toBe(configPath(HOME, "com.quickchr.mikrotik-web"));
		expect(secrets.secretStorePath("svc/with spaces")).toBe(configPath(HOME, "svc/with spaces"));
	});
});
