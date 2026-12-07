import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join, relative } from "node:path";
import { licenseFromStartFlags, parseFlags } from "../../src/cli/index.ts";
import { deleteCredentials, getStoredCredentials, saveCredentials } from "../../src/lib/credentials.ts";
import { QuickCHR } from "../../src/lib/quickchr.ts";
import { saveMachine } from "../../src/lib/state.ts";
import type { ChrInstance, MachineState } from "../../src/lib/types.ts";

/**
 * quickchr does not use the OS keychain (Bun's `secrets` API: macOS Keychain,
 * libsecret, Windows Credential Manager) at all (#410, #283). A keychain read can wait
 * without bound on an authorization or unlock dialog, which hangs an agent, CI job or
 * library caller. MikroTik.com credentials resolve from explicit flags / LicenseOptions,
 * then both MIKROTIK_WEB_* env vars, then the 0600 config file
 * (`~/.config/quickchr/com.quickchr.mikrotik-web.json`).
 *
 * Two guards hold that: no source file references the API, and every keychain method
 * is trapped while the credential paths run, so a regression fails here instead of
 * reading (or blocking on) the developer's real keychain.
 */

const SRC = join(import.meta.dir, "..", "..", "src");
const TEST_DIR = join(import.meta.dir, ".tmp-license-no-keychain");
const HOME = join(TEST_DIR, "home");
const ENV_KEYS = ["QUICKCHR_DATA_DIR", "HOME", "MIKROTIK_WEB_ACCOUNT", "MIKROTIK_WEB_PASSWORD", "MIKROTIK_WEB_ACCOUNT_FILE", "MIKROTIK_WEB_PASSWORD_FILE"];
const BUN_MODULE = String.raw`require\s*\(\s*["'${"`"}]bun["'${"`"}]\s*\)`;
const FROM_BUN = String.raw`from\s*["'${"`"}]bun["'${"`"}]`;

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Whether `source` reaches Bun's secrets API: through `Bun`, `globalThis.Bun`,
 *  `require("bun")` or any name bound to the module (`import * as b`, `import b`,
 *  `const b = require("bun")` / `= Bun`), by member access (`.secrets`, `?.secrets`,
 *  `["secrets"]`, `?.["secrets"]`), a named import (`import { secrets as s } from "bun"`)
 *  or a destructure (`const { secrets } = Bun`). A binding that only *renames to*
 *  `secrets` (`import { file as secrets }`) is not a reference. */
function reachesKeychain(source: string): boolean {
	const receivers = [String.raw`(?:globalThis\s*\.\s*)?\bBun\b`, BUN_MODULE];
	const binding = new RegExp(String.raw`\bimport\s*(?:\*\s*as\s+)?([A-Za-z_$][\w$]*)\s*${FROM_BUN}|\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:(?:globalThis\s*\.\s*)?Bun\b|${BUN_MODULE})`, "g");
	for (const m of source.matchAll(binding)) receivers.push(String.raw`\b${escapeRegExp(m[1] ?? m[2] as string)}\b`);
	const member = String.raw`\s*(?:(?:\?\.|\.)\s*secrets\b|(?:\?\.)?\s*\[\s*["'${"`"}]secrets["'${"`"}]\s*\])`;
	if (receivers.some((r) => new RegExp(r + member).test(source))) return true;
	// The imported or destructured name is the first identifier of each specifier.
	const firstNames = (list: string) => list.split(",").map((spec) => spec.trim().replace(/^type\s+/, "").split(/[\s:]/)[0]);
	const lists = [
		...source.matchAll(new RegExp(String.raw`\bimport\s*(?:type\s*)?(?:[A-Za-z_$][\w$]*\s*,\s*)?\{([^}]*)\}\s*${FROM_BUN}`, "g")),
		...source.matchAll(new RegExp(String.raw`\{([^}]*)\}\s*=\s*(?:(?:globalThis\s*\.\s*)?Bun\b|${BUN_MODULE})`, "g")),
	];
	return lists.some((m) => firstNames(m[1] as string).includes("secrets"));
}

const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

function sourceFiles(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return sourceFiles(path);
		return /\.(ts|js|mjs|cjs)$/.test(entry.name) ? [path] : [];
	});
}

describe("the OS keychain is never referenced", () => {
	test("no file under src/ reaches Bun's secrets API", () => {
		const offenders = sourceFiles(SRC)
			.filter((path) => reachesKeychain(readFileSync(path, "utf8")))
			.map((path) => relative(SRC, path));
		expect(offenders).toEqual([]);
	});

	test("the guard's pattern catches each access form", () => {
		for (const form of [
			"await Bun.secrets.get(x)", "Bun?.secrets", 'Bun["secrets"]', 'Bun?.["secrets"]', "globalThis.Bun.secrets",
			"const { secrets } = Bun;", "const { file, secrets: s } = globalThis.Bun", 'const { secrets } = require("bun")',
			'import { secrets } from "bun";', "import { $, secrets as s } from 'bun'", 'import { type secrets } from "bun"',
			'require("bun").secrets', 'require("bun")?.["secrets"]',
			'import * as bun from "bun"; await bun.secrets.get(x)', 'import B from "bun"; B?.secrets',
			'const b = require("bun"); b["secrets"]', "const B = Bun; B.secrets",
		]) {
			expect({ form, hit: reachesKeychain(form) }).toEqual({ form, hit: true });
		}
		for (const clean of [
			"no OS keychain (Bun's `secrets` API)", 'import { file as secrets } from "bun"',
			"const { file: secrets } = Bun", "secretGetSync(service, name)", "const secrets = loadStore()",
		]) {
			expect({ clean, hit: reachesKeychain(clean) }).toEqual({ clean, hit: false });
		}
	});
});

describe("MikroTik.com credential paths never call the keychain", () => {
	let keychainCalls: string[] = [];
	const spies: ReturnType<typeof spyOn>[] = [];

	beforeEach(() => {
		rmSync(TEST_DIR, { recursive: true, force: true });
		mkdirSync(TEST_DIR, { recursive: true });
		for (const key of ENV_KEYS) delete process.env[key];
		process.env.QUICKCHR_DATA_DIR = TEST_DIR;
		process.env.HOME = HOME;
		keychainCalls = [];
		const secrets = (Bun as unknown as { secrets?: Record<string, unknown> }).secrets;
		if (secrets) {
			for (const method of ["get", "set", "delete"] as const) {
				if (typeof secrets[method] !== "function") continue;
				spies.push(spyOn(secrets as Record<string, (...args: unknown[]) => unknown>, method).mockImplementation(async () => {
					keychainCalls.push(method);
					throw new Error(`keychain ${method} must not be called`);
				}));
			}
		}
	});

	afterEach(() => {
		for (const spy of spies.splice(0)) spy.mockRestore();
		rmSync(TEST_DIR, { recursive: true, force: true });
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});

	test("lookup, save and delete use only the config file", async () => {
		expect(await getStoredCredentials()).toBeNull();
		await saveCredentials("file@example.com", "file-pw");
		expect(await getStoredCredentials()).toEqual({ account: "file@example.com", password: "file-pw" });
		await deleteCredentials();
		expect(await getStoredCredentials()).toBeNull();
		expect(keychainCalls).toEqual([]);
	});

	test("both env vars outrank the saved file; one alone is not a pair", async () => {
		await saveCredentials("file@example.com", "file-pw");
		process.env.MIKROTIK_WEB_ACCOUNT = "env@example.com";
		expect(await getStoredCredentials()).toEqual({ account: "file@example.com", password: "file-pw" });
		process.env.MIKROTIK_WEB_PASSWORD = "env-pw";
		expect(await getStoredCredentials()).toEqual({ account: "env@example.com", password: "env-pw" });
		expect(keychainCalls).toEqual([]);
	});

	test("start's flags complete a half from its env var, never from the saved file", async () => {
		await saveCredentials("file@example.com", "file-pw");
		process.env.MIKROTIK_WEB_PASSWORD = "env-pw";
		expect(licenseFromStartFlags(parseFlags(["--license-level", "p10", "--license-account", "a@example.com"]).flags))
			.toEqual({ account: "a@example.com", password: "env-pw", level: "p10" });
		delete process.env.MIKROTIK_WEB_PASSWORD;
		expect(() => licenseFromStartFlags(parseFlags(["--license-account", "a@example.com"]).flags)).toThrow(/MIKROTIK_WEB_PASSWORD/);
		expect(keychainCalls).toEqual([]);
	});

	describe("the license provisioning step", () => {
		let server: Server | null = null;
		let lastRenewBody: unknown;
		afterEach(() => {
			server?.close();
			server = null;
			lastRenewBody = undefined;
		});

		async function licenseServer(): Promise<number> {
			let level = "free";
			return new Promise((resolve) => {
				server = createServer((req, res) => {
					res.writeHead(200, { "Content-Type": "application/json" });
					if (req.url?.includes("/renew")) {
						let body = "";
						req.on("data", (chunk) => { body += chunk; });
						req.on("end", () => {
							lastRenewBody = JSON.parse(body);
							level = "p1";
							res.end(JSON.stringify([{ ".section": "0", status: "connecting" }, { ".section": "1", status: "done" }]));
						});
						return;
					}
					res.end(JSON.stringify({ level, "system-id": "TEST" }));
				});
				server.listen(0, "127.0.0.1", () => {
					const address = server?.address();
					resolve(typeof address === "object" && address ? address.port : 0);
				});
			});
		}

		function state(port: number): MachineState {
			return {
				name: "no-keychain-provision",
				version: "7.24.5",
				arch: "x86",
				cpu: 1,
				mem: 512,
				networks: [],
				ports: { http: { name: "http", host: port, guest: 80, proto: "tcp" } },
				packages: [],
				portBase: port,
				excludePorts: [],
				extraPorts: [],
				createdAt: "2026-01-01T00:00:00.000Z",
				status: "running",
				machineDir: join(TEST_DIR, "machines", "no-keychain-provision"),
			};
		}

		test("explicit credentials", async () => {
			const port = await licenseServer();
			await QuickCHR._provisionInstance({} as ChrInstance, state(port), {
				license: { account: "a@example.com", password: "pw", level: "p1" },
				identity: false,
			}, {} as never);
			expect(lastRenewBody).toMatchObject({ account: "a@example.com", password: "pw" });
			expect(keychainCalls).toEqual([]);
		}, 30_000);

		test("a level alone with an env account and a password file", async () => {
			process.env.MIKROTIK_WEB_ACCOUNT = "env@example.com";
			const path = join(TEST_DIR, "license-password");
			writeFileSync(path, " file:password \n");
			process.env.MIKROTIK_WEB_PASSWORD_FILE = path;
			const port = await licenseServer();
			await QuickCHR._provisionInstance({} as ChrInstance, state(port), { license: "p1", identity: false }, {} as never);
			expect(lastRenewBody).toEqual({ account: "env@example.com", password: " file:password ", level: "p1", duration: "10s" });
			expect(keychainCalls).toEqual([]);
		}, 30_000);

		test("a level alone with only the saved file", async () => {
			await saveCredentials("file@example.com", "file-pw");
			const port = await licenseServer();
			await QuickCHR._provisionInstance({} as ChrInstance, state(port), { license: "p1", identity: false }, {} as never);
			expect(lastRenewBody).toMatchObject({ account: "file@example.com", password: "file-pw", level: "p1" });
			expect(keychainCalls).toEqual([]);
		}, 30_000);
	});

	test("a start with a recorded level and no credentials refuses before any boot", async () => {
		saveMachine({
			name: "no-keychain-start",
			version: "7.24.5",
			arch: "x86",
			cpu: 1,
			mem: 512,
			networks: [{ specifier: "user", id: "net0" }],
			ports: {},
			packages: [],
			portBase: 9130,
			excludePorts: [],
			extraPorts: [],
			createdAt: "2026-01-01T00:00:00.000Z",
			status: "stopped",
			machineDir: join(TEST_DIR, "machines", "no-keychain-start"),
			license: "p10",
		});
		await expect(QuickCHR.start({ name: "no-keychain-start" })).rejects.toMatchObject({
			code: "PROCESS_FAILED",
			message: expect.stringMatching(/keychain is not read/),
		});
		expect(keychainCalls).toEqual([]);
	});
});
