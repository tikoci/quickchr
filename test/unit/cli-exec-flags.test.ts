// cspell:ignore consol mymachine
import { describe, test, expect } from "bun:test";
import { join } from "node:path";
import { parseFlags } from "../../src/cli/index.ts";
import { QuickCHRError } from "../../src/lib/types.ts";

const CLI = join(import.meta.dir, "../../src/cli/index.ts");

async function runQuickchr(args: string[]) {
	const proc = Bun.spawn(["bun", CLI, ...args], {
		env: {
			...process.env,
			NO_COLOR: "1",
			QUICKCHR_NO_PROMPT: "1",
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { stdout, stderr, exitCode };
}

describe("cmdExec flag parsing", () => {
	test("--via rest is parsed correctly", () => {
		const { flags } = parseFlags(["mymachine", "/system/identity/print", "--via", "rest"]);
		expect(flags.via).toBe("rest");
	});

	test("--user and --password are parsed", () => {
		const { flags } = parseFlags(["mymachine", ":put ok", "--user", "alice", "--password", "secret"]);
		expect(flags.user).toBe("alice");
		expect(flags.password).toBe("secret");
	});

	test("--timeout is parsed as string (caller converts to ms)", () => {
		const { flags } = parseFlags(["mymachine", ":put ok", "--timeout", "30"]);
		expect(flags.timeout).toBe("30");
	});

	test("positional args are separated from flags", () => {
		const { positional, flags } = parseFlags(["mymachine", "/ip/address/print", "--via", "rest"]);
		expect(positional[0]).toBe("mymachine");
		expect(positional[1]).toBe("/ip/address/print");
		expect(flags.via).toBe("rest");
	});

	test("--no-X flag sets key to false", () => {
		const { flags } = parseFlags(["mymachine", ":put ok", "--no-serialize"]);
		expect(flags.serialize).toBe(false);
	});
});

describe("exec --via validation and help (#459)", () => {
	test("exec --help lists console transport and notes serial console / interactive limits", async () => {
		const res = await runQuickchr(["exec", "--help"]);
		expect(res.exitCode).toBe(0);
		expect(res.stdout).toContain("auto, rest, console, qga");
		expect(res.stdout).toContain("serial console");
		expect(res.stdout).toContain("once");
		expect(res.stdout).toContain("count=");
	});

	test("unknown --via is refused with INVALID_ARGUMENT before connecting", async () => {
		const res = await runQuickchr(["exec", "mymachine", "/system/identity/print", "--via", "consol"]);
		expect(res.exitCode).toBe(1);
		expect(res.stderr).toContain("consol");
		expect(res.stderr).toContain("auto");
		expect(res.stderr).toContain("rest");
		expect(res.stderr).toContain("console");
		expect(res.stderr).toContain("qga");
		expect(res.stderr).toContain("ssh");
		expect(res.stderr).not.toContain("not yet implemented");
		expect(res.stderr).not.toContain("not found");
	});

	test("validateExecVia accepts valid transports and throws INVALID_ARGUMENT otherwise", async () => {
		const mod = await import("../../src/cli/index.ts") as Record<string, unknown>;
		const validateExecVia = mod.validateExecVia as (raw: string | undefined) => string | undefined;
		expect(typeof validateExecVia).toBe("function");
		expect(validateExecVia(undefined)).toBeUndefined();
		for (const v of ["auto", "rest", "console", "qga", "ssh"]) {
			expect(validateExecVia(v)).toBe(v);
		}
		try {
			validateExecVia("consol");
			expect.unreachable("should have thrown");
		} catch (e) {
			expect(e).toBeInstanceOf(QuickCHRError);
			expect((e as QuickCHRError).code).toBe("INVALID_ARGUMENT");
			expect((e as QuickCHRError).message).toContain("auto, rest, console, qga, ssh");
		}
	});
});
