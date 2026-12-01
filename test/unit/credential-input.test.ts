import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { credentialInput } from "../../src/lib/credential-input.ts";
import { getStoredCredentials, licenseCredentialInputs } from "../../src/lib/credentials.ts";
import { licenseFromStartFlags, parseFlags, userFromFlags } from "../../src/cli/index.ts";

const TMP = join(import.meta.dir, ".tmp-credential-input");
const KEYS = ["MIKROTIK_WEB_ACCOUNT", "MIKROTIK_WEB_PASSWORD", "MIKROTIK_WEB_ACCOUNT_FILE", "MIKROTIK_WEB_PASSWORD_FILE"];
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
beforeEach(() => {
	mkdirSync(TMP, { recursive: true });
	for (const key of KEYS) delete process.env[key];
});
afterEach(() => {
	for (const key of KEYS) {
		if (saved[key] === undefined) delete process.env[key];
		else process.env[key] = saved[key];
	}
	rmSync(TMP, { recursive: true, force: true });
});
function file(value: string | Uint8Array, name = "password"): string {
	const path = join(TMP, name);
	writeFileSync(path, value);
	return path;
}

describe("file credential inputs (#323)", () => {
	test("removes only one LF or CRLF, preserving colons and whitespace", () => {
		for (const ending of ["\n", "\r\n", ""]) {
			const path = file(` a:b secret ${ending}`);
			expect(credentialInput(undefined, path, "password")).toBe(" a:b secret ");
			expect(readFileSync(path, "utf8")).toBe(` a:b secret ${ending}`);
		}
		expect(credentialInput(undefined, file("pw\n\n"), "password")).toBe("pw\n");
		expect(credentialInput(undefined, file("\uFEFFpw\r\n"), "password")).toBe("pw");
	});
	test("refuses conflicts, missing files, directories, NULs, empty license values and invalid UTF-8", () => {
		const path = file("do-not-print-me");
		expect(() => credentialInput("inline", path, "password")).toThrow(/conflict/);
		for (const bad of [join(TMP, "absent"), TMP, file("secret\0value", "nul"), file(new Uint8Array([0xff]), "invalid"), file("\n", "empty")]) {
			expect(() => credentialInput(undefined, bad, "password")).toThrow(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
		}
		expect(credentialInput(undefined, file("\r\n"), "user password", true)).toBe("");
	});
	test("explicit files and env files follow the same license resolution", () => {
		process.env.MIKROTIK_WEB_ACCOUNT_FILE = file("alice@example.test\r\n", "account");
		process.env.MIKROTIK_WEB_PASSWORD_FILE = file(" a:b secret \n");
		const pair = { account: "alice@example.test", password: " a:b secret " };
		expect(licenseCredentialInputs()).toEqual(pair);
		expect(licenseCredentialInputs({ password: "override" })).toEqual({ ...pair, password: "override" });
		expect(licenseFromStartFlags(parseFlags(["--license-level", "p10", "--license-password-file", process.env.MIKROTIK_WEB_PASSWORD_FILE]).flags))
			.toEqual({ ...pair, level: "p10" });
	});
	test("complete file credentials never consult the keychain and are re-read", async () => {
		process.env.MIKROTIK_WEB_ACCOUNT = "alice@example.test";
		process.env.MIKROTIK_WEB_PASSWORD_FILE = file("first\n");
		const spy = spyOn(Bun.secrets, "get").mockRejectedValue(new Error("must not read keychain"));
		try {
			expect(await getStoredCredentials()).toEqual({ account: "alice@example.test", password: "first" });
			writeFileSync(process.env.MIKROTIK_WEB_PASSWORD_FILE, "second\n");
			expect(await getStoredCredentials()).toEqual({ account: "alice@example.test", password: "second" });
			expect(spy).not.toHaveBeenCalled();
			expect(existsSync(process.env.MIKROTIK_WEB_PASSWORD_FILE)).toBe(true);
		} finally { spy.mockRestore(); }
	});
	test("refuses env conflicts and incomplete file pairs without falling back", async () => {
		process.env.MIKROTIK_WEB_PASSWORD = "inline";
		process.env.MIKROTIK_WEB_PASSWORD_FILE = file("file");
		expect(() => licenseCredentialInputs()).toThrow(/MIKROTIK_WEB_PASSWORD.*conflict/);
		delete process.env.MIKROTIK_WEB_PASSWORD;
		await expect(getStoredCredentials()).rejects.toThrow(/MIKROTIK_WEB_ACCOUNT/);
		process.env.MIKROTIK_WEB_ACCOUNT = "alice@example.test";
		rmSync(process.env.MIKROTIK_WEB_PASSWORD_FILE);
		await expect(getStoredCredentials()).rejects.toThrow(/Cannot read/);
		// An explicit override replaces its own env file, without reading that file.
		expect(licenseCredentialInputs({ password: "override" })).toEqual({ account: "alice@example.test", password: "override" });
	});
	test("an empty env value beside its _FILE form is unset, not a conflict", () => {
		process.env.MIKROTIK_WEB_ACCOUNT = "";
		process.env.MIKROTIK_WEB_ACCOUNT_FILE = file("alice@example.test\n", "account");
		process.env.MIKROTIK_WEB_PASSWORD = "";
		process.env.MIKROTIK_WEB_PASSWORD_FILE = file("from-file\n");
		expect(licenseCredentialInputs()).toEqual({ account: "alice@example.test", password: "from-file" });
	});
	test("custom-user inputs preserve the password and reject ambiguous forms", () => {
		const path = file(" a:b secret \r\n");
		const parse = (...args: string[]) => userFromFlags(parseFlags(args).flags);
		expect(parse("--add-user", "ops", "--add-user-password-file", path)).toEqual({ name: "ops", password: " a:b secret " });
		expect(parse("--add-user", "ops:a:b")).toEqual({ name: "ops", password: "a:b" });
		expect(() => parse("--add-user-password-file", path)).toThrow(/requires --add-user/);
		expect(() => parse("--add-user", "ops:inline", "--add-user-password-file", path)).toThrow(/without an inline password/);
		expect(() => parse("--add-user", "ops", "--add-user-password-file")).toThrow(/requires a file path/);
		expect(() => parse("--add-user", "ops", "--no-add-user-password-file")).toThrow(/requires a file path/);
	});
	test("set and deprecated license commands pass file credentials through the real CLI", async () => {
		const account = file("alice@example.test\n", "account");
		const password = file(" a:b secret \n");
		const result = join(TMP, "result.json");
		for (const command of [["set", "lab", "--license"], ["license", "lab"]]) {
			const proc = Bun.spawn([process.execPath, "--preload", "./test/unit/helpers/license-file-preload.ts", "src/cli/index.ts", ...command, "--account-file", account, "--password-file", password, "--level", "p10"], {
				cwd: join(import.meta.dir, "../.."), env: { ...process.env, QUICKCHR_TEST_LICENSE_RESULT: result }, stdout: "pipe", stderr: "pipe",
			});
			const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
			expect(code, out + err).toBe(0);
			expect(JSON.parse(readFileSync(result, "utf8"))).toEqual({ account: "alice@example.test", password: " a:b secret ", level: "p10" });
			expect(out + err).not.toContain(" a:b secret ");
		}
	});

	test("CLI dry-run redacts both scopes and bad files create no machine", async () => {
		const path = file("never-print-this\n");
		const run = async (args: string[]) => {
			const proc = Bun.spawn([process.execPath, "run", "src/cli/index.ts", ...args], {
				cwd: join(import.meta.dir, "../.."), env: { ...process.env, QUICKCHR_DATA_DIR: join(TMP, "data"), HOME: join(TMP, "home") }, stdout: "pipe", stderr: "pipe",
			});
			const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
			return { output: out + err, code };
		};
		const dry = await run(["start", "file-dry", "--version", "7.25.2", "--dry-run", "--add-user", "ops", "--add-user-password-file", path, "--license-account", "alice@example.test", "--license-password-file", path]);
		expect(dry.code).toBe(0);
		expect(dry.output).toContain("[redacted]");
		expect(dry.output).not.toContain("never-print-this");
		expect(dry.output).not.toContain("alice@example.test");
		for (const cmd of ["add", "start"]) {
			const bad = await run([cmd, "bad-file", "--version", "7.25.2", "--add-user", "ops", "--add-user-password-file", join(TMP, "missing")]);
			expect(bad.code).not.toBe(0);
			expect(bad.output).toContain("Cannot read");
			expect(existsSync(join(TMP, "data", "machines", "bad-file"))).toBe(false);
		}
	});
});
