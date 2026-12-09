import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseFlags, resolveTimeoutExtraMs, resolveSecureLoginFlag, secureLoginSettingApplies, applyTimeoutExtraShortFlag, applyAccelFlag, flagOptionalBool } from "../../src/cli/index.ts";
import { pendingProvisioningFor } from "../../src/lib/provisioning-window.ts";
import type { MachineState } from "../../src/lib/types.ts";
import { settingsFilePath } from "../../src/lib/settings.ts";
import { resolveAccelOverride, setAccelOverride } from "../../src/lib/platform.ts";
import { QuickCHRError } from "../../src/lib/types.ts";

const TMP = join(import.meta.dir, ".tmp-cli-start-flag-resolution-test");
const HOME = join(TMP, "home");
const originalHome = process.env.HOME;
const ENV_KEYS = ["QUICKCHR_TIMEOUT_EXTRA", "QUICKCHR_SECURE_LOGIN", "QUICKCHR_ACCEL"];
const originalEnvValues = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

beforeEach(() => {
	rmSync(TMP, { recursive: true, force: true });
	process.env.HOME = HOME;
	for (const k of ENV_KEYS) delete process.env[k];
	setAccelOverride(undefined);
});

afterEach(() => {
	rmSync(TMP, { recursive: true, force: true });
	if (originalHome === undefined) delete process.env.HOME;
	else process.env.HOME = originalHome;
	for (const k of ENV_KEYS) {
		if (originalEnvValues[k] === undefined) delete process.env[k];
		else process.env[k] = originalEnvValues[k];
	}
	setAccelOverride(undefined);
});

function writeSettingsFile(content: string): void {
	const path = settingsFilePath();
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, content, "utf-8");
}

describe("applyTimeoutExtraShortFlag", () => {
	test("-T <n> is merged into flags['timeout-extra'] — parseFlags itself never recognizes single-dash args", () => {
		const argv = ["myname", "-T", "15"];
		const { flags } = parseFlags(argv);
		expect(flags["timeout-extra"]).toBeUndefined();
		applyTimeoutExtraShortFlag(argv, flags);
		expect(flags["timeout-extra"]).toBe("15");
	});

	test("does nothing when -T is absent", () => {
		const argv = ["myname"];
		const { flags } = parseFlags(argv);
		applyTimeoutExtraShortFlag(argv, flags);
		expect(flags["timeout-extra"]).toBeUndefined();
	});

	test("does nothing when -T has no following value", () => {
		const argv = ["myname", "-T"];
		const { flags } = parseFlags(argv);
		applyTimeoutExtraShortFlag(argv, flags);
		expect(flags["timeout-extra"]).toBeUndefined();
	});

	test("an explicit --timeout-extra always wins over a stray -T elsewhere in argv", () => {
		const argv = ["myname", "-T", "15", "--timeout-extra", "30"];
		const { flags } = parseFlags(argv);
		applyTimeoutExtraShortFlag(argv, flags);
		expect(flags["timeout-extra"]).toBe("30");
	});

	test("composes with resolveTimeoutExtraMs end-to-end", async () => {
		const argv = ["myname", "-T", "15"];
		const { flags } = parseFlags(argv);
		applyTimeoutExtraShortFlag(argv, flags);
		expect(await resolveTimeoutExtraMs(flags)).toBe(15_000);
	});

	test("consumes -T <n> from positional args when it appears before the machine name", () => {
		const argv = ["-T", "15", "lab"];
		const { flags, positional } = parseFlags(argv);
		applyTimeoutExtraShortFlag(argv, flags, positional);
		expect(flags["timeout-extra"]).toBe("15");
		expect(positional).toEqual(["lab"]);
	});

	test("still consumes a stray -T pair from positional args when --timeout-extra wins", () => {
		const argv = ["--timeout-extra", "30", "-T", "15", "lab"];
		const { flags, positional } = parseFlags(argv);
		applyTimeoutExtraShortFlag(argv, flags, positional);
		expect(flags["timeout-extra"]).toBe("30");
		expect(positional).toEqual(["lab"]);
	});
});

describe("resolveTimeoutExtraMs", () => {
	test("resolves to the built-in default (0ms) when no flag and no setting/env configured", async () => {
		const { flags } = parseFlags([]);
		expect(await resolveTimeoutExtraMs(flags)).toBe(0);
	});

	test("explicit flag wins over env and file, converted to ms", async () => {
		writeSettingsFile("QUICKCHR_TIMEOUT_EXTRA=10\n");
		process.env.QUICKCHR_TIMEOUT_EXTRA = "20";
		const { flags } = parseFlags(["--timeout-extra", "30"]);
		expect(await resolveTimeoutExtraMs(flags)).toBe(30_000);
	});

	test("explicit --timeout-extra 0 is honored, not treated as absent", async () => {
		const { flags } = parseFlags(["--timeout-extra", "0"]);
		expect(await resolveTimeoutExtraMs(flags)).toBe(0);
	});

	test("falls back to env when flag absent", async () => {
		process.env.QUICKCHR_TIMEOUT_EXTRA = "20";
		const { flags } = parseFlags([]);
		expect(await resolveTimeoutExtraMs(flags)).toBe(20_000);
	});

	test("falls back to the settings file when flag and env absent", async () => {
		writeSettingsFile("QUICKCHR_TIMEOUT_EXTRA=10\n");
		const { flags } = parseFlags([]);
		expect(await resolveTimeoutExtraMs(flags)).toBe(10_000);
	});

	test("an invalid --timeout-extra value throws INVALID_SETTING_VALUE instead of producing NaN", async () => {
		const { flags } = parseFlags(["--timeout-extra", "abc"]);
		await expect(resolveTimeoutExtraMs(flags)).rejects.toThrow(QuickCHRError);
		try {
			await resolveTimeoutExtraMs(flags);
			throw new Error("should have thrown");
		} catch (e) {
			expect((e as QuickCHRError).code).toBe("INVALID_SETTING_VALUE");
		}
	});

	test("a negative --timeout-extra value throws INVALID_SETTING_VALUE", async () => {
		const { flags } = parseFlags(["--timeout-extra", "-5"]);
		await expect(resolveTimeoutExtraMs(flags)).rejects.toThrow(QuickCHRError);
	});
});

describe("applyAccelFlag", () => {
	test("uses the last repeated --accel value", async () => {
		const { flags } = parseFlags(["--accel", "hvf", "--accel", "tcg"]);
		await applyAccelFlag(flags);
		expect(resolveAccelOverride()).toBe("tcg");
	});

	test("rejects --accel without a value", async () => {
		const { flags } = parseFlags(["--accel"]);
		await expect(applyAccelFlag(flags)).rejects.toThrow(QuickCHRError);
	});
});

describe("resolveSecureLoginFlag", () => {
	test("undefined when no flag and no setting/env configured", async () => {
		const { flags } = parseFlags([]);
		expect(await resolveSecureLoginFlag(flags, true)).toBeUndefined();
	});

	test("--no-secure-login always wins, even over an env/file value of true", async () => {
		writeSettingsFile("QUICKCHR_SECURE_LOGIN=true\n");
		process.env.QUICKCHR_SECURE_LOGIN = "true";
		const { flags } = parseFlags(["--no-secure-login"]);
		expect(await resolveSecureLoginFlag(flags, true)).toBe(false);
	});

	test("--secure-login wins over an unset setting", async () => {
		const { flags } = parseFlags(["--secure-login"]);
		expect(await resolveSecureLoginFlag(flags, true)).toBe(true);
	});

	test("falls back to the env var when neither flag is passed", async () => {
		process.env.QUICKCHR_SECURE_LOGIN = "true";
		const { flags } = parseFlags([]);
		expect(await resolveSecureLoginFlag(flags, true)).toBe(true);
	});

	test("falls back to the settings file when neither flag nor env is set", async () => {
		writeSettingsFile("QUICKCHR_SECURE_LOGIN=true\n");
		const { flags } = parseFlags([]);
		expect(await resolveSecureLoginFlag(flags, true)).toBe(true);
	});

	test("a false setting does not force secureLogin — leaves it undefined, not false", async () => {
		writeSettingsFile("QUICKCHR_SECURE_LOGIN=false\n");
		const { flags } = parseFlags([]);
		expect(await resolveSecureLoginFlag(flags, true)).toBeUndefined();
	});

	test("applySetting=false suppresses the setting — the closed-window case (#176)", async () => {
		// `quickchr start <booted-name>` with the setting on must not become a request
		// to provision a booted guest, which PROVISIONING_WINDOW_CLOSED would refuse.
		writeSettingsFile("QUICKCHR_SECURE_LOGIN=true\n");
		const { flags } = parseFlags([]);
		expect(await resolveSecureLoginFlag(flags, false)).toBeUndefined();
	});

	test("an explicit flag still wins when the setting is suppressed", async () => {
		expect(await resolveSecureLoginFlag(parseFlags(["--secure-login"]).flags, false)).toBe(true);
		expect(await resolveSecureLoginFlag(parseFlags(["--no-secure-login"]).flags, false)).toBe(false);
	});
});

describe("secure-login setting vs a --no-secure-login recorded at add (#439)", () => {
	// Both start paths (single target and --all) call the same two functions with the
	// target's own record, so the composition is what is tested here.
	async function startSecureLogin(argv: string[], m: MachineState): Promise<boolean | undefined> {
		const { flags } = parseFlags(argv);
		return resolveSecureLoginFlag(flags, secureLoginSettingApplies(flags, true, m.version, m.secureLogin));
	}
	const neverBooted = (secureLogin: boolean | undefined) =>
		({ name: "m", version: "7.24.5", packages: [], secureLogin, user: { name: "ops", password: "pw" }, disableAdmin: true }) as unknown as MachineState;

	test("a recorded false keeps the setting off the machine's first start", async () => {
		writeSettingsFile("QUICKCHR_SECURE_LOGIN=true\n");
		const m = neverBooted(false);
		const secureLogin = await startSecureLogin(["m"], m);
		expect(secureLogin).toBeUndefined();
		expect(pendingProvisioningFor(m, { secureLogin }).secureLogin).toBe(false);
	});

	test("the env var is held off the same way", async () => {
		process.env.QUICKCHR_SECURE_LOGIN = "true";
		expect(await startSecureLogin(["m"], neverBooted(false))).toBeUndefined();
	});

	test("with nothing recorded, the setting still applies on the first start", async () => {
		writeSettingsFile("QUICKCHR_SECURE_LOGIN=true\n");
		expect(await startSecureLogin(["m"], neverBooted(undefined))).toBe(true);
	});

	test("an explicit --secure-login on start still wins over a recorded false", async () => {
		expect(await startSecureLogin(["m", "--secure-login"], neverBooted(false))).toBe(true);
	});

	test("secureLoginSettingApplies is false for a recorded false, whatever else holds", () => {
		expect(secureLoginSettingApplies({}, true, "7.24.5", false)).toBe(false);
		expect(secureLoginSettingApplies({}, true, "7.24.5", true)).toBe(true);
		expect(secureLoginSettingApplies({}, true, "7.24.5", undefined)).toBe(true);
	});
});

describe("flagOptionalBool — absent is not --no-<flag> (#185)", () => {
	test("absent flag is undefined, so start() can fall back to what add recorded", () => {
		expect(flagOptionalBool(parseFlags(["lab"]).flags, "install-all-packages")).toBeUndefined();
	});

	test("--flag is true and --no-flag is false", () => {
		expect(flagOptionalBool(parseFlags(["--install-all-packages"]).flags, "install-all-packages")).toBe(true);
		expect(flagOptionalBool(parseFlags(["--no-install-all-packages"]).flags, "install-all-packages")).toBe(false);
	});

	test("a flagless start keeps add-time boolean intent", () => {
		// The regression itself: `add --install-all-packages --disable-admin` then a plain
		// `start lab`. flagBool() sent `false` for both absent flags, and `false ?? true`
		// is `false`, so the first boot ran without either.
		const added = {
			name: "lab",
			packages: [],
			installAllPackages: true,
			disableAdmin: true,
			user: { name: "ops", password: "OpsPass1" },
		} as unknown as MachineState;
		const { flags } = parseFlags(["lab"]);
		const pending = pendingProvisioningFor(added, {
			installAllPackages: flagOptionalBool(flags, "install-all-packages"),
			disableAdmin: flagOptionalBool(flags, "disable-admin"),
		});
		expect(pending.installAllPackages).toBe(true);
		expect(pending.disableAdmin).toBe(true);
	});
});
