import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { QuickCHR } from "../../src/lib/quickchr.ts";
import { getInstanceCredentials, STORED_IN_SECRETS_PASSWORD } from "../../src/lib/credentials.ts";
import { loadMachine } from "../../src/lib/state.ts";
import { basicAuth, chrGet } from "./chr-rest.ts";
import { imageTarget } from "./image-target.ts";
import { bootTestTimeout, TEST_ARCH } from "./timeouts.ts";

const CLI = fileURLToPath(new URL("../../src/cli/index.ts", import.meta.url));
async function cli(args: string[]) {
	const proc = Bun.spawn([process.execPath, "run", CLI, ...args], { env: { ...process.env, QUICKCHR_NO_TIPS: "1" }, stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	return { code, output: stdout + stderr };
}
function imageArgs(): string[] {
	return Object.entries(imageTarget()).flatMap(([key, value]) => [`--${key}`, value]);
}
function assertStored(name: string, password: string) {
	const state = loadMachine(name);
	if (!state) throw new Error(`Missing test machine ${name}`);
	const json = readFileSync(join(state.machineDir, "machine.json"), "utf8");
	if (password !== STORED_IN_SECRETS_PASSWORD) expect(json).not.toContain(password);
	expect(state.user?.passwordStored).toBe(true);
	expect(state.user?.password).toBe(STORED_IN_SECRETS_PASSWORD);
	expect(getInstanceCredentials(name)).toEqual({ user: "ops", password });
	return state;
}
async function cleanup(name: string) {
	const chr = QuickCHR.get(name);
	if (chr) await chr.remove();
	expect(getInstanceCredentials(name)).toBeNull();
}

describe.skipIf(!process.env.QUICKCHR_INTEGRATION)("file credentials through the CLI (#323)", () => {
	test("add stores the password without its file; failed override rolls back and a plain start retries", async () => {
		const dir = mkdtempSync(join(import.meta.dir, ".tmp-file-add-"));
		const name = `integration-file-add-${Date.now()}`;
		const password = " a:b secret ";
		const path = join(dir, "password");
		try {
			writeFileSync(path, `${password}\r\n`);
			const add = await cli(["add", name, ...imageArgs(), "--arch", TEST_ARCH, "--add-user", "ops", "--add-user-password-file", path, "--disable-admin", "--no-secure-login"]);
			expect(add.code, add.output).toBe(0);
			expect(assertStored(name, password).lastStartedAt).toBeUndefined();
			expect(readFileSync(path, "utf8")).toBe(`${password}\r\n`);
			rmSync(path);

			const failed = await cli(["start", name, "--add-user=-2:replacement"]);
			expect(failed.code).not.toBe(0);
			expect(failed.output).toContain("reset to its never-booted state");
			expect(assertStored(name, password).lastStartedAt).toBeUndefined();

			const start = await cli(["start", name]);
			expect(start.code, start.output).toBe(0);
			assertStored(name, password);
			const chr = QuickCHR.get(name);
			if (!chr) throw new Error(`Missing test machine ${name}`);
			const response = await chrGet(chr, "/rest/system/resource", basicAuth("ops", password), { after: "file-sourced user provisioning after rollback" });
			expect(response.status).toBe(200);
			expect(chr.state.managedSshKey).toBeUndefined();
			const refused = await cli(["start", name, "--fg", "--add-user", "ops:changed-password"]);
			expect(refused.code).not.toBe(0);
			expect(refused.output).toContain("has already booted");

		} finally {
			try { await cleanup(name); } finally { rmSync(dir, { recursive: true, force: true }); }
		}
	}, bootTestTimeout({ boots: 2 }));

	test("direct start accepts the literal display-placeholder password and leaves its file intact", async () => {
		const dir = mkdtempSync(join(import.meta.dir, ".tmp-file-start-"));
		const name = `integration-file-start-${Date.now()}`;
		const password = STORED_IN_SECRETS_PASSWORD;
		const path = join(dir, "password");
		try {
			writeFileSync(path, `${password}\n`);
			const started = await cli(["start", name, ...imageArgs(), "--arch", TEST_ARCH, "--add-user", "ops", "--add-user-password-file", path, "--disable-admin", "--no-secure-login"]);
			expect(started.code, started.output).toBe(0);
			assertStored(name, password);
			const chr = QuickCHR.get(name);
			if (!chr) throw new Error(`Missing test machine ${name}`);
			expect((await chrGet(chr, "/rest/system/resource", basicAuth("ops", password))).status).toBe(200);
			expect(chr.state.managedSshKey).toBeUndefined();
			expect(existsSync(path)).toBe(true);
			expect(readFileSync(path, "utf8")).toBe(`${password}\n`);
		} finally {
			try { await cleanup(name); } finally { rmSync(dir, { recursive: true, force: true }); }
		}
	}, bootTestTimeout());
});
