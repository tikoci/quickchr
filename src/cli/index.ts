#!/usr/bin/env bun
/**
 * quickchr CLI entry point — command router.
 */

import { assertMachineFitsPciLayout, assertStartOptionsFitPciLayout } from "../lib/pci-layout.ts";
import { isMachineRunning } from "../lib/state.ts";
import type { StartOptions, Arch, Channel, DeviceModeOptions, LicenseLevelInput, LicenseOptions, LinkState, CaptureState, NicFault, ServiceName, NetworkInput, ReceivePort } from "../lib/types.ts";
import { join } from "node:path";
import { credentialInput } from "../lib/credential-input.ts";
import { licenseCredentialInputs } from "../lib/credentials.ts";
import { assertNicPropertiesUnchanged, assertNoMcastOnWindows, hasUserModeNetwork, parseNetworkInput, resolveStartNetworks } from "../lib/network.ts";
import { expandForwardSpec } from "../lib/forward-spec.ts";
import { parseReceiveSpec } from "../lib/receive-spec.ts";
import { ADD_FLAGS, REMOVED_FLAGS, SET_FLAGS, START_FLAGS, VALUE_FLAGS, identityFlagError, linkFlagValues, networkFlagValues, portAssignmentFlagValues, unknownFlags, unknownFlagMessage, valuelessFlags, valuelessFlagMessage } from "./flags.ts";
import { QuickCHRError, type ExecTransport } from "../lib/types.ts";
import { CENTRS_EXEC_TIP, CENTRS_SEE_ALSO, tip, tipsForError } from "./tips.ts";
import {
	isRouterOs6,
	MIN_PROVISION_VERSION,
	PROVISIONING_BOOT_ONLY_SUMMARY,
	PROVISIONING_FEATURE_SUMMARY,
	provisioningSupportHint,
	provisioningSupportSummary,
	ROUTEROS6_BOOT_ONLY,
} from "../lib/versions.ts";

const args = process.argv.slice(2);
const command = args[0];

/** Stop a removed flag at the parser, naming what replaced it. Thrown rather than
 *  printed so it reaches `main()`'s handler like any other error, and so no command can
 *  reach a state where the flag was accepted and ignored (#164). */
function rejectRemovedFlag(key: string): void {
	const replacement = REMOVED_FLAGS.get(key);
	if (replacement === undefined) return;
	throw new QuickCHRError("INVALID_ARGUMENT", `--${key} was removed. Use: ${replacement}`);
}

/** Parse --flag=value and --flag value pairs from args.
 *
 *  Arity comes from `VALUE_FLAGS`, never from the shape of the next argument: a flag
 *  that is not in that table is boolean and leaves the following argument alone, so a
 *  positional cannot be eaten by a flag that has no use for it (#164). */
export function parseFlags(
	argv: string[],
	valueFlags: ReadonlySet<string> = VALUE_FLAGS,
): { flags: Record<string, string | boolean | string[]>; positional: string[] } {
	const flags: Record<string, string | boolean | string[]> = {};
	const positional: string[] = [];

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === undefined) break;
		if (arg === "--") {
			positional.push(...argv.slice(i + 1));
			break;
		}
		if (arg.startsWith("--")) {
			const eqIdx = arg.indexOf("=");
			if (eqIdx !== -1) {
				const key = arg.slice(2, eqIdx);
				rejectRemovedFlag(key);
				appendFlagValue(flags, key, arg.slice(eqIdx + 1));
			} else if (arg.startsWith("--no-") && !valueFlags.has(arg.slice(2))) {
				// A value flag spelled `no-…` (`--no-receive <name>`) is a flag of its own,
				// not the negation of `--receive`.
				rejectRemovedFlag(arg.slice(5));
				flags[arg.slice(5)] = false;
			} else {
				const key = arg.slice(2);
				rejectRemovedFlag(key);
				const next = argv[i + 1];
				if (valueFlags.has(key) && next !== undefined && !next.startsWith("--")) {
					appendFlagValue(flags, key, next);
					i++;
				} else {
					flags[key] = true;
				}
			}
		} else {
			positional.push(arg);
		}
	}

	return { flags, positional };
}

/** Repeats accumulate the same way in both spellings, so `--package=a --package b`
 *  keeps both (#231). Single-value readers take the last one through `flag()`. */
function appendFlagValue(flags: Record<string, string | boolean | string[]>, key: string, value: string): void {
	const existing = flags[key];
	if (Array.isArray(existing)) existing.push(value);
	else if (typeof existing === "string") flags[key] = [existing, value];
	else flags[key] = value;
}

/** What a single-value reader sees: the last value of a repeated flag. */
function lastFlagValue(flags: Record<string, string | boolean | string[]>, key: string): string | boolean | undefined {
	const val = flags[key];
	return Array.isArray(val) ? val.at(-1) : val;
}

/** A single-value flag. Given more than once, the last one wins. */
export function flag(flags: Record<string, string | boolean | string[]>, key: string): string | undefined {
	const val = lastFlagValue(flags, key);
	return typeof val === "string" ? val : undefined;
}

function cacheTargetFlag(flags: Record<string, string | boolean | string[]>, key: string): string | undefined {
	if (!(key in flags)) return undefined;
	const value = lastFlagValue(flags, key);
	if (typeof value !== "string" || value.length === 0) {
		throw new Error(`--${key} requires a value`);
	}
	return value;
}

function flagBool(flags: Record<string, string | boolean | string[]>, key: string): boolean {
	const value = lastFlagValue(flags, key);
	return value === true || value === "true";
}

/** A boolean flag that keeps "not given" apart from `--no-<key>`: `true`, `false`, or
 *  `undefined` when the flag is absent.
 *
 *  `flagBool()` collapses absent into `false`, and that is the wrong answer for any
 *  option `start()` merges with stored intent (`opts.x ?? existing.x`): `false ?? true`
 *  is `false`, so `quickchr add --install-all-packages` followed by a plain
 *  `quickchr start <name>` booted without the packages and said nothing (#185). Same
 *  rule as `--no-device-mode`: silence and refusal are different instructions, and only
 *  silence may fall through to what `add` recorded. */
export function flagOptionalBool(flags: Record<string, string | boolean | string[]>, key: string): boolean | undefined {
	const value = lastFlagValue(flags, key);
	if (value === undefined) return undefined;
	return value !== false && value !== "false";
}

function flagList(flags: Record<string, string | boolean | string[]>, key: string): string[] {
	const val = flags[key];
	if (Array.isArray(val)) return val;
	if (typeof val === "string") return [val];
	return [];
}

function csvList(values: string[]): string[] {
	return [...new Set(values.flatMap((value) => value.split(",")).map((value) => value.trim()).filter(Boolean))];
}

/** `start`'s `--license-*` flags as a {@link LicenseOptions}, or undefined when none
 *  was given.
 *
 *  With no credential flag, only the level is passed on: the env vars and the saved
 *  credential file are the library's fallbacks — the chain `set --license` uses — and `start()`
 *  checks them before booting. Requiring a flag or env var here skipped the store, so a
 *  credential every other path found was refused on the first boot (#261).
 *
 *  With one credential flag, the other half comes from its own env var, as it always
 *  has (`--license-account a@x` with `MIKROTIK_WEB_PASSWORD` set). It never comes from
 *  the saved credential file: that holds a *pair*, and its password may belong to a different
 *  account than the one typed, so a half that no env var completes is refused. */
export function licenseFromStartFlags(flags: Record<string, string | boolean | string[]>): LicenseOptions | undefined {
	const level = flag(flags, "license-level");
	const input = licenseInputsFromFlags(flags, true);
	if (level === undefined && !Object.values(input).some((v) => v !== undefined)) return undefined;
	const { account, password } = Object.values(input).some((v) => v !== undefined) ? licenseCredentialInputs(input) : {};
	// The level is passed as typed: `start()` normalizes it (`unlimited` → `p-unlimited`)
	// and refuses an unknown one before any download.
	return { account, password, level: level as LicenseLevelInput | undefined };
}

function credentialFileFlag(flags: Record<string, string | boolean | string[]>, key: string): string | undefined {
	const value = flag(flags, key);
	if (key in flags && !value) throw new QuickCHRError("INVALID_ARGUMENT", `--${key} requires a file path.`);
	return value;
}

function licenseInputsFromFlags(flags: Record<string, string | boolean | string[]>, start = false) {
	return {
		account: flag(flags, start ? "license-account" : "account"),
		password: flag(flags, start ? "license-password" : "password"),
		accountFile: credentialFileFlag(flags, start ? "license-account-file" : "account-file"),
		passwordFile: credentialFileFlag(flags, start ? "license-password-file" : "password-file"),
	};
}

/** Custom-user file inputs share the inline provisioning and storage path. */
export function userFromFlags(flags: Record<string, string | boolean | string[]>): StartOptions["user"] {
	const user = flag(flags, "add-user");
	const file = credentialFileFlag(flags, "add-user-password-file");
	if (file !== undefined && (!user || user.includes(":"))) {
		throw new QuickCHRError("INVALID_ARGUMENT", "--add-user-password-file requires --add-user <name> without an inline password.");
	}
	if (!user) return undefined;
	const colon = user.indexOf(":");
	return {
		name: colon < 0 ? user : user.slice(0, colon),
		password: credentialInput(colon < 0 ? undefined : user.slice(colon + 1), file, "--add-user password", true) ?? "",
	};
}

/** The device-mode request the `--device-mode*` flags describe, or `undefined` when
 *  they describe nothing.
 *
 *  One reader for all three verbs that take these flags. `add` and `start` had
 *  separate copies and they had already drifted: only `start` honoured
 *  `--no-device-mode`, so `quickchr add --no-device-mode --device-mode-enable container`
 *  enabled container while the same flags on `start` skipped device-mode with a
 *  warning. Two spellings of one intent producing opposite results is the silent-drop
 *  failure in another costume (#176).
 *
 *  `--no-device-mode` means *skip device-mode entirely*, so it wins over the feature
 *  lists and says so rather than quietly discarding them.
 *
 *  It returns an explicit `{ mode: "skip" }` rather than `undefined`, because
 *  `undefined` means *the user said nothing* and the two are not the same instruction.
 *  `start()` resolves a silent request against stored intent — `opts.deviceMode ??
 *  existing.deviceMode` — so a machine created with `add --device-mode-enable
 *  container` and then started with `--no-device-mode` provisioned container anyway,
 *  power cycle included. Measured on CHR 7.24.4: 48 s and `container=yes`, from a flag
 *  whose documented job is to skip the step. A flag that is accepted and does nothing
 *  is the defect this whole area exists to remove (#176). */
export function deviceModeFromFlags(
	flags: Record<string, string | boolean | string[]>,
): DeviceModeOptions | undefined {
	const mode = flag(flags, "device-mode");
	const enable = csvList(flagList(flags, "device-mode-enable"));
	const disable = csvList(flagList(flags, "device-mode-disable"));

	if (flags["device-mode"] === false) {
		if (enable.length > 0 || disable.length > 0) {
			console.warn("Warning: --device-mode-enable/--device-mode-disable ignored because --no-device-mode was set.");
		}
		return { mode: "skip" };
	}
	if (mode === undefined && enable.length === 0 && disable.length === 0) return undefined;

	return {
		mode: mode ?? "auto",
		enable: enable.length > 0 ? enable : undefined,
		disable: disable.length > 0 ? disable : undefined,
	};
}

/** Build networks array from --add-network and --no-network. */
function buildNetworks(flags: Record<string, string | boolean | string[]>): NetworkInput[] | undefined {
	const specs: NetworkInput[] = [];

	for (const raw of flagList(flags, "add-network")) {
		specs.push(parseNetworkInput(raw));
	}

	// --no-network → explicitly empty. With --add-network too it would silently drop
	// the NIC that was asked for (#287), so the contradiction is an error.
	if (flags.network === false) {
		if (specs.length > 0) {
			throw new QuickCHRError(
				"INVALID_NETWORK",
				"--no-network means no NICs, so it cannot be combined with --add-network. To use only the networks you list, pass --add-network without --no-network.",
			);
		}
		return [];
	}

	// Nothing specified → undefined (library decides defaults)
	if (specs.length === 0) return undefined;
	return specs;
}

/** Exit with a flag-list error when a machine-creating command is given a flag it does
 *  not know. An unrecognised flag is a typo, and a typo that downloads 43 MB and creates
 *  a machine is not a good default (#156). */
function rejectUnknownFlags(
	flags: Record<string, string | boolean | string[]>,
	known: readonly string[],
	command: string,
	argv: readonly string[] = [],
): void {
	const unknown = unknownFlags(flags, known);
	if (unknown.length > 0) {
		console.error(unknownFlagMessage(unknown, command));
		process.exit(1);
	}
	// Before the valueless check, which would ask a bare `--identity` for a value, and
	// from the raw arguments, where a later `--no-identity` cannot erase it (#265).
	const identityError = known.includes("identity") ? identityFlagError(argv) : undefined;
	if (identityError) {
		console.error(identityError);
		process.exit(1);
	}
	// A known flag given without its value is the same hazard wearing a valid name:
	// `add --name --version 7.24.3` would otherwise create an auto-named machine.
	const valueless = valuelessFlags(flags, known);
	if (valueless.length > 0) {
		console.error(valuelessFlagMessage(valueless, command));
		process.exit(1);
	}
}

/** True when interactive prompts must be suppressed (e.g. LLM / CI / pipe). */
function isNoPrompt(): boolean {
	return !!process.env.QUICKCHR_NO_PROMPT || !process.stdout.isTTY || !process.stdin.isTTY;
}

/** Merge the `-T` short-flag alias for `--timeout-extra` into `flags`, since parseFlags
 *  only recognizes `--` flags. Also consumes the `-T <value>` pair from `positional`
 *  so `quickchr start -T 15 lab` still targets `lab`. */
export function applyTimeoutExtraShortFlag(
	argv: readonly string[],
	flags: Record<string, string | boolean | string[]>,
	positional?: string[],
): Record<string, string | boolean | string[]> {
	const tIdx = argv.indexOf("-T");
	if (tIdx !== -1) {
		const value = argv[tIdx + 1];
		if (flags["timeout-extra"] === undefined && value !== undefined) {
			flags["timeout-extra"] = value;
		}
		if (positional) {
			const pIdx = positional.indexOf("-T");
			if (pIdx !== -1) {
				positional.splice(pIdx, 1);
				if (value !== undefined && positional[pIdx] === value) {
					positional.splice(pIdx, 1);
				}
			}
		}
	}
	return flags;
}

/** Resolve --timeout-extra into a millisecond boot-timeout addend. Validates an
 *  explicit flag with the same non-negative-integer rule the timeout-extra setting
 *  itself uses, falling back to the setting (env/file/default) only when the flag
 *  is absent. Shared by cmdStart's single-target and --all bulk-restart paths.
 *  Callers merge the `-T` short-flag alias into `flags["timeout-extra"]` before
 *  calling this — `-T` is single-dash and parseFlags only recognizes `--` flags
 *  (same reason cmdLogs scans argv directly for its own `-f`/`-n` aliases). */
/** `continue`/`reset`: a `--timeout-extra` or `-T` with no value is refused before the
 *  machine is touched, rather than read as "no extra time" (#375 review). Call before
 *  `applyTimeoutExtraShortFlag()`, which would take the next flag as the value. */
export function assertTimeoutExtraHasValue(argv: readonly string[], flags: Record<string, string | boolean | string[]>, command: string): void {
	const end = argv.indexOf("--");
	const args = end === -1 ? argv : argv.slice(0, end);
	const tIdx = args.indexOf("-T");
	const short = tIdx !== -1 && (args[tIdx + 1] === undefined || args[tIdx + 1]?.startsWith("-"));
	const valueless = valuelessFlags(flags, ["timeout-extra"]);
	if (short || valueless.length > 0) {
		throw new QuickCHRError("INVALID_ARGUMENT", `${command}: --timeout-extra (-T) needs a value in seconds, e.g. -T 60`);
	}
}

export async function resolveTimeoutExtraMs(flags: Record<string, string | boolean | string[]>): Promise<number | undefined> {
	const { resolveSetting, parseTimeoutExtraSeconds } = await import("../lib/settings.ts");
	const flagRaw = flag(flags, "timeout-extra");
	const seconds = flagRaw !== undefined ? parseTimeoutExtraSeconds(flagRaw) : (resolveSetting("timeout-extra").value as number | undefined);
	return seconds !== undefined ? seconds * 1000 : undefined;
}

/** Apply an explicit `--accel <auto|tcg|hvf|kvm>` as the process-level accelerator
 *  override, so every detectAccel() call in this run (QEMU args, boot timeouts,
 *  respawn logic) agrees on one value. Absent flag → the accel setting's own
 *  env/file/default tiers apply, so this only installs the top tier. Throws
 *  INVALID_SETTING_VALUE on an unrecognized mode. Shared by cmdAdd and cmdStart. */
export async function applyAccelFlag(flags: Record<string, string | boolean | string[]>): Promise<void> {
	const value = flags.accel;
	if (value === undefined) return;
	const raw = Array.isArray(value)
		? value.at(-1) ?? ""
		: typeof value === "string"
			? value
			: "";
	const [{ parseAccelMode }, { setAccelOverride }] = await Promise.all([
		import("../lib/types.ts"),
		import("../lib/platform.ts"),
	]);
	setAccelOverride(parseAccelMode(raw));
}

/** Resolve --secure-login/--no-secure-login, falling back to the secure-login setting
 *  only when neither flag was passed. Shared by cmdAdd, cmdStart, and cmdStart's
 *  --all bulk-restart path.
 *
 *  `applySetting` is **required**, and deliberately so. The setting is a *first-boot*
 *  default: carrying it into the start of a machine whose provisioning window has
 *  closed turns `quickchr start <name>` — and every such machine in `start --all` —
 *  into a request to provision a booted guest, which now refuses out loud (#176).
 *  Callers pass the target's own window state, not "does this machine exist": a
 *  machine that was `add`ed and never started is still on its first boot and keeps
 *  the setting. An explicit flag always wins over both.
 *
 *  Making the argument required is the guard. An earlier pass left `cmdStart`'s
 *  single-target call on the defaulted form while believing it had been updated, so
 *  the restart regression stayed live behind a fix that had landed in `cmdAdd`
 *  instead. A missing argument is now a type error rather than a silent default. */
export async function resolveSecureLoginFlag(
	flags: Record<string, string | boolean | string[]>,
	applySetting: boolean,
): Promise<boolean | undefined> {
	if (flags["secure-login"] === false) return false;
	if (flagBool(flags, "secure-login")) return true;
	if (!applySetting) return undefined;
	const { resolveSetting } = await import("../lib/settings.ts");
	return resolveSetting("secure-login").value === true ? true : undefined;
}

/** True when the user asked for help on this subcommand.
 *
 *  `--help` used to reach subcommands as an ordinary argument: `add --help` generated a
 *  name and downloaded 43 MB, and `networks sockets create --help` persisted a socket
 *  called `--help` (#156). Handling it here — before the dispatch — means a new
 *  subcommand cannot miss the guard.
 *
 *  Everything after a bare `--` is the user's payload (a RouterOS command for `exec`),
 *  so the scan stops there. */
function wantsCommandHelp(argv: string[]): boolean {
	for (const arg of argv) {
		if (arg === "--") return false;
		if (arg === "--help" || arg === "-h") return true;
	}
	return false;
}

async function main() {
	try {
		// Help before side effects — for every subcommand, present and future (#156).
		if (command !== undefined && !command.startsWith("-") && wantsCommandHelp(args.slice(1))) {
			printHelp(command);
			return;
		}
		switch (command) {
			case "add":
				await cmdAdd(args.slice(1));
				break;
			case "start":
				await cmdStart(args.slice(1));
				break;
			case "continue":
				await cmdContinue(args.slice(1));
				break;
			case "pause":
				await cmdPause(args.slice(1));
				break;
			case "reset":
				await cmdReset(args.slice(1));
				break;
			case "stop":
				await cmdStop(args.slice(1));
				break;
			case "shutdown":
				await cmdShutdown(args.slice(1));
				break;
			case "list":
			case "ls":
			case "status":
				await cmdList(args.slice(1));
				break;
			case "remove":
			case "rm":
				await cmdRemove(args.slice(1));
				break;
			case "clean":
				await cmdClean(args.slice(1));
				break;
			case "console":
				await cmdConsole(args.slice(1));
				break;
			case "exec":
				await cmdExec(args.slice(1));
				break;
			case "qga":
				await cmdQga(args.slice(1));
				break;
			case "get":
				await cmdGet(args.slice(1));
				break;
			case "inspect":
				await cmdInspect(args.slice(1));
				break;
			case "env":
				await cmdEnv(args.slice(1));
				break;
			case "license":
				console.error("Note: 'quickchr license' is deprecated. Use 'quickchr set <name> --license' instead.");
				await cmdLicense(args.slice(1));
				break;
			case "set":
				await cmdSet(args.slice(1));
				break;
			case "disk":
				await cmdDisk(args.slice(1));
				break;
			case "snapshot":
			case "snap":
				await cmdSnapshot(args.slice(1));
				break;
			case "setup":
				await cmdSetup();
				break;
			case "completions":
				await cmdCompletions(args.slice(1));
				break;
			case "doctor":
				await cmdDoctor(args.slice(1));
				break;
			case "logs":
				await cmdLogs(args.slice(1));
				break;
			case "networks":
			case "net":
				await cmdNetworks(args.slice(1));
				break;
			case "cache":
				await cmdCache(args.slice(1));
				break;
			case "settings":
				await cmdSettings(args.slice(1));
				break;
			case "version":
			case "--version":
			case "-v":
				await cmdVersion(args.slice(1));
				break;
			case "help":
			case "--help":
			case "-h":
				printHelp(args[1]);
				break;
			case undefined:
				// No command — interactive setup on TTY, help otherwise
				if (isNoPrompt()) {
					printHelp();
				} else {
					await cmdSetup();
				}
				break;
			default:
				console.error(`Unknown command: ${command}\nRun 'quickchr help' for usage.`);
				process.exit(1);
		}
	} catch (e: unknown) {
		if (e && typeof e === "object" && "code" in e && "message" in e) {
			const err = e as { code: string; message: string; installHint?: string };
			console.error(`Error [${err.code}]: ${err.message}`);
			if (err.installHint) {
				console.error(`  Hint: ${err.installHint}`);
			}
			for (const line of tipsForError(err.code, command)) tip(line);
			// The 7.x baseline explanation; a RouterOS 6 refusal already says why, and
			// "for older 7.x" would point a 6.x user at the wrong fix.
			if (err.code === "PROVISIONING_VERSION_UNSUPPORTED" && !err.message.includes(ROUTEROS6_BOOT_ONLY)) {
				console.error(`  Why this happened: ${provisioningSupportSummary(MIN_PROVISION_VERSION)}`);
				console.error(`  ${PROVISIONING_BOOT_ONLY_SUMMARY}`);
				console.error("  Try this:");
				console.error(`    1) ${provisioningSupportHint(MIN_PROVISION_VERSION)}`);
				console.error("    2) For older 7.x, run boot-only (no provisioning flags).");
			}
			process.exit(1);
		}
		throw e;
	}
}

// --- Commands ---

/** RouterOS 6 in `add`/`start --help` (#182): what it is for, and what it is not. */
const ROUTEROS6_HELP = `RouterOS 6.x is a best-effort boot-only target (x86 only): quickchr downloads,
boots and tracks it, and reports its ports and login. It is there for testing v6→v7
migration tooling, not as supported RouterOS. Readiness is a native-API login, every
provisioning flag is refused, and REST-based commands (exec, get, set) say so.`;

/** Print QEMU keyboard shortcuts before foreground launch. Screen clears after QEMU starts. */
function printForegroundTips(hasProvisioning = false) {
	const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;
	const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
	const cyan = (s: string) => `\x1b[36m${s}\x1b[0m`;
	console.log();
	if (hasProvisioning) {
		console.log(bold("  Foreground mode — serial console will attach after provisioning"));
	} else {
		console.log(bold("  Foreground mode — QEMU serial console"));
	}
	console.log(`  ${cyan("Ctrl-A X")}  ${dim("exit QEMU and return to shell")}`);
	console.log(`  ${cyan("Ctrl-A C")}  ${dim("toggle QEMU monitor (type 'quit' to force-stop)")}`);
	console.log(`  ${cyan("Ctrl-A H")}  ${dim("list all QEMU serial shortcuts")}`);
	console.log(`  ${cyan("Ctrl-A S")}  ${dim("send break signal to serial port")}`);
	console.log();
	if (!hasProvisioning) {
		console.log(dim("  (screen clears when QEMU initializes)"));
		console.log();
	}
}

/** Attach stdin/stdout to a running background machine — replicates QEMU's Ctrl-A mux.
 *  serial.sock  — RouterOS console  (default mode)
 *  monitor.sock — QEMU monitor      (Ctrl-A C to toggle, connected on demand) */
async function attachSerial(name: string, machineDir: string): Promise<void> {
	const { join } = await import("node:path");
	const { existsSync } = await import("node:fs");
	const { connect } = await import("node:net");
	const { bold, dim, cyan } = await import("./format.ts");

	const serialSock = join(machineDir, "serial.sock");
	const monitorSock = join(machineDir, "monitor.sock");

	if (!existsSync(serialSock)) {
		console.error(`\n  "${name}" has no serial socket — is it running in background mode?`);
		console.error(`  Expected: ${dim(serialSock)}`);
		process.exit(1);
	}

	if (!process.stdin.isTTY) {
		console.error("Serial attach requires an interactive terminal.");
		process.exit(1);
	}

	const hasMonitor = existsSync(monitorSock);

	console.log();
	console.log(bold(`  Attached to: ${name}`));
	console.log(`  ${cyan("Ctrl-A X")}  ${dim("detach and return to shell")}`);
	if (hasMonitor) {
		console.log(`  ${cyan("Ctrl-A C")}  ${dim("toggle QEMU monitor / serial console")}`);
	}
	console.log(`  ${cyan("Ctrl-A H")}  ${dim("show this help")}`);
	console.log();
	await Bun.sleep(600);

	const serialConn = connect({ path: serialSock });
	await new Promise<void>((resolve, reject) => {
		serialConn.once("connect", resolve);
		serialConn.once("error", reject);
	}).catch((err: Error) => {
		console.error(`\nFailed to connect to serial socket: ${err.message}`);
		process.exit(1);
	});

	// Send CR to nudge RouterOS into re-printing its current prompt.
	// Without this the socket delivers nothing until RouterOS receives input.
	// RouterOS treats a bare CR at "Login:" as an empty entry → re-displays "Login: ".
	serialConn.write(Buffer.from([0x0d]));

	process.stdin.setRawMode(true);
	process.stdin.resume();

	// Yield one event-loop tick BEFORE attaching the data listener.
	// Node.js/Bun streams discard data events that fire while no 'data' listener
	// is registered (flowing mode + no listener = data lost). This cleanly drops
	// any stale bytes buffered in stdin from a prior session that left raw mode
	// enabled — those are what caused the spurious "\01" login in RouterOS logs.
	await new Promise<void>((res) => setImmediate(res));

	let mode: "serial" | "monitor" = "serial";
	type Sock = ReturnType<typeof connect>;
	let monitorConn: Sock | null = null;
	let gotCtrlA = false;
	let done = false;
	let resolveExit!: () => void;
	const exitPromise = new Promise<void>((res) => { resolveExit = res; });

	const cleanup = () => {
		if (done) return;
		done = true;
		serialConn.destroy();
		if (monitorConn) monitorConn.destroy();
		try { process.stdin.setRawMode(false); } catch { /* ignore */ }
		process.stdin.pause();
		resolveExit();
	};

	// Always restore TTY on process exit — guards against SIGINT crash leaving raw mode
	const sigHandler = () => cleanup();
	process.once("SIGINT", sigHandler);
	process.once("SIGTERM", sigHandler);

	const printHelp = () => {
		process.stdout.write(`\r\n  ${cyan("Ctrl-A X")}  detach\r\n`);
		if (hasMonitor) process.stdout.write(`  ${cyan("Ctrl-A C")}  toggle monitor / serial console\r\n`);
		process.stdout.write(`  ${cyan("Ctrl-A H")}  this help\r\n`);
	};

	/** Connect to monitor socket on demand (first Ctrl-A C press). */
	const openMonitor = () => {
		if (monitorConn && !monitorConn.destroyed) {
			// Reconnect to existing live socket — just switch mode and nudge prompt
			mode = "monitor";
			process.stdout.write("\r\n\x1b[2m[QEMU monitor — Ctrl-A C to return to console]\x1b[0m\r\n");
			monitorConn.write("\n");
			return;
		}
		if (!existsSync(monitorSock)) {
			process.stdout.write("\r\n\x1b[2m[monitor socket not found]\x1b[0m\r\n");
			return;
		}
		const mc = connect({ path: monitorSock });
		monitorConn = mc;
		mc.on("data", (d: Buffer) => { if (mode === "monitor") process.stdout.write(d); });
		mc.on("error", () => {
			process.stdout.write("\r\n\x1b[2m[monitor unavailable]\x1b[0m\r\n");
			if (mode === "monitor") mode = "serial";
			monitorConn = null;
		});
		mc.on("close", () => {
			if (mode === "monitor") {
				// QEMU exited via 'quit' — serial socket will close next, triggering cleanup
				process.stdout.write("\r\n\x1b[2m[QEMU exited]\x1b[0m\r\n");
			}
			monitorConn = null;
		});
		mc.once("connect", () => {
			mode = "monitor";
			process.stdout.write("\r\n\x1b[2m[QEMU monitor — Ctrl-A C to return to console]\x1b[0m\r\n");
			// Don't nudge with "\n" here — the (qemu) banner arrives naturally on connect
		});
	};

	serialConn.on("data", (d: Buffer) => { if (mode === "serial") process.stdout.write(d); });
	serialConn.on("close", cleanup);
	serialConn.on("error", cleanup);

	const stdinHandler = (chunk: Buffer) => {
		if (done) return;
		for (let i = 0; i < chunk.length; i++) {
			const byte = chunk[i] as number;
			if (gotCtrlA) {
				gotCtrlA = false;
				// Match QEMU's mux_proc_byte exactly: unrecognised escapes are eaten (return 0).
				// QEMU never forwards [0x01, unknown] — only listed keys trigger actions.
				switch (byte) {
					case 0x78: case 0x58: // x/X — detach
						process.stdout.write("\r\n");
						cleanup();
						return;
					case 0x68: case 0x48: // h/H — help
						printHelp();
						break;
					case 0x63: case 0x43: // c/C — toggle monitor
						if (!hasMonitor) {
							process.stdout.write("\r\n\x1b[2m[monitor not available]\x1b[0m\r\n");
						} else if (mode === "serial") {
							openMonitor();
						} else {
							mode = "serial";
							process.stdout.write("\r\n\x1b[2m[serial console]\x1b[0m\r\n");
						}
						break;
					case 0x01: // Ctrl-A Ctrl-A — send literal 0x01 to active channel
						if (mode === "serial" && !serialConn.destroyed) serialConn.write(Buffer.from([0x01]));
						else if (monitorConn && !monitorConn.destroyed) monitorConn.write(Buffer.from([0x01]));
						break;
					// All other Ctrl-A + X: silently eat (matches QEMU mux_proc_byte behaviour)
					default:
						break;
				}
			} else if (byte === 0x01) {
				gotCtrlA = true;
			} else {
				const dest = mode === "serial" ? serialConn : monitorConn;
				if (dest && !dest.destroyed) dest.write(Buffer.from([byte]));
			}
		}
	};

	process.stdin.on("data", stdinHandler);
	await exitPromise;
	process.stdin.removeListener("data", stdinHandler);
	process.removeListener("SIGINT", sigHandler);
	process.removeListener("SIGTERM", sigHandler);
	if (!done) cleanup();

	console.log(`\n${bold(name)} console detached`);
	console.log(`  ${dim("Tip: resume session")}   quickchr start ${name} --fg`);
	console.log(`  ${dim("Tip: run background")}   quickchr start ${name}`);
}

/** Print a machine table with a tip line — used when a command gets no name argument. */
async function printMachineListWithTip(
	tipCommand: string,
	machines: Array<{ name: string; status: string; version: string; arch: string }>,
	hintFn?: (m: { name: string; status: string }) => string | undefined,
	allowAll = true,
) {
	if (machines.length === 0) {
		console.log("No matching instances.");
		return;
	}
	// format.ts's dim(), not a raw escape: this listing is stdout, and a pipe or
	// NO_COLOR must get plain text.
	const { dim, table } = await import("./format.ts");
	const rows = machines.map((m) => {
		const hint = hintFn?.(m);
		return [m.name, m.status, m.version, m.arch, hint ? dim(hint) : ""];
	});
	console.log(table(["Name", "Status", "Version", "Arch", ""], rows, { indent: "  " }));
	console.log();
	console.log(allowAll
		? `${dim("tip:")}  quickchr ${tipCommand} <name>  or  quickchr ${tipCommand} --all`
		: `${dim("tip:")}  quickchr ${tipCommand} <name>`);
}

export async function cmdAdd(argv: string[]) {
	const { flags, positional } = parseFlags(argv);
	rejectUnknownFlags(flags, ADD_FLAGS, "add", argv);
	const { QuickCHR } = await import("../lib/quickchr.ts");
	const { bold, formatPorts, formatReceive, formatNetworks, dim } = await import("./format.ts");
	const { resolveSetting } = await import("../lib/settings.ts");
	await applyAccelFlag(flags);

	const opts: StartOptions = {
		version: flag(flags, "version"),
		// The default channel only stands in for a missing --version; applied alongside
		// one, it reads to start()/add() as a caller passing both (#178).
		channel: (flag(flags, "channel") as Channel | undefined) ?? (flag(flags, "version") ? undefined : resolveSetting("default-channel").value as Channel | undefined),
		arch: (flag(flags, "arch") as Arch | "auto" | undefined) ?? (resolveSetting("default-arch").value as Arch | "auto" | undefined),
		name: flag(flags, "name") ?? positional[0],
		cpu: flag(flags, "cpu") ? Number(flag(flags, "cpu")) : undefined,
		mem: flag(flags, "mem") ? Number(flag(flags, "mem")) : undefined,
		packages: csvList(flagList(flags, "add-package")),
		installAllPackages: flagOptionalBool(flags, "install-all-packages"),
		portBase: flag(flags, "port-base") ? Number(flag(flags, "port-base")) : undefined,
		excludePorts: [
			...(flags.winbox === false ? ["winbox" as ServiceName] : []),
			...(flags["api-ssl"] === false ? ["api-ssl" as ServiceName] : []),
		],
		networks: buildNetworks(flags),
		bootDiskFormat: (flag(flags, "boot-disk-format") as StartOptions["bootDiskFormat"] | undefined) ?? "qcow2",
		bootSize: flag(flags, "boot-size"),
		extraDisks: flagList(flags, "add-disk").length > 0 ? flagList(flags, "add-disk") : undefined,
		extraPorts: flagList(flags, "forward").flatMap(expandForwardSpec),
		receivePorts: flagList(flags, "receive").map(parseReceiveSpec),
		qemuArgs: flagList(flags, "qemu-arg").length > 0 ? flagList(flags, "qemu-arg") : undefined,
	};

	opts.deviceMode = deviceModeFromFlags(flags);

	opts.user = userFromFlags(flags);
	opts.disableAdmin = flagOptionalBool(flags, "disable-admin");
	// Level only: credentials are resolved at the first start, never stored (#261).
	// `add()` normalizes the spelling and refuses an unknown level before any download.
	opts.license = flag(flags, "license-level") as LicenseLevelInput | undefined;
	// `add` always creates a machine, so its provisioning window is open by definition.
	// A RouterOS 6 machine takes no provisioning at all, so the setting — a default, not
	// a request — stays out of it; only an explicit --secure-login is refused.
	opts.secureLogin = await resolveSecureLoginFlag(flags, !isRouterOs6(opts.version ?? ""));
	opts.identity = flags.identity === false ? false : undefined;

	const state = await QuickCHR.add(opts);

	const { toChrPorts } = await import("../lib/network.ts");
	const ports = toChrPorts(state.ports);
	console.log(`${bold(state.name)} created`);
	console.log(`  Version: ${state.version} (${state.arch})`);
	console.log(`  CPU/Mem: ${state.cpu} vCPU${state.cpu > 1 ? "s" : ""}, ${state.mem} MB`);
	console.log(`  Network: ${formatNetworks(state.networks ?? [])}`);
	console.log(`  Ports:   ${formatPorts(state.ports)}`);
	if (state.receivePorts?.length) console.log(`  Receive: ${formatReceive(state.receivePorts)}`);
	if (isRouterOs6(state.version)) {
		console.log(`  API:     127.0.0.1:${ports.api}  ${dim("(after start; RouterOS 6 is boot-only and has no REST)")}`);
	} else {
		console.log(`  REST:    http://127.0.0.1:${ports.http}  ${dim("(after start)")}`);
	}
	console.log(`  Dir:     ${dim(state.machineDir)}`);
	if (state.installAllPackages) console.log(`  Packages: all extra packages  ${dim("(applied on first start)")}`);
	else if (state.packages.length > 0) console.log(`  Packages: ${state.packages.join(", ")}  ${dim("(applied on first start)")}`);
	const login = [
		...(state.user ? [`add user "${state.user.name}"`] : []),
		...(state.secureLogin === true ? ["managed quickchr account"] : []),
		...(state.disableAdmin ? ["disable admin"] : []),
	];
	if (login.length > 0) console.log(`  Login:   ${login.join(", ")}  ${dim("(applied on first start)")}`);
	if (state.license) console.log(`  License: ${state.license}  ${dim("(applied on first start)")}`);
	if (state.deviceMode) {
		const { shouldApplyDeviceMode: willApplyDm, resolveDeviceModeOptions: resolveDm } = await import("../lib/device-mode.ts");
		console.log(willApplyDm(resolveDm(state.deviceMode))
			? `  Device-mode: ${state.deviceMode.mode ?? "auto"}  ${dim("(applied on first start)")}`
			: `  Device-mode: ${dim("skipped (--no-device-mode)")}`);
	}
	console.log();
	console.log(`${dim("tip:")}  quickchr start ${state.name}`);
}

async function cmdConsole(argv: string[]) {
	const { machineNotFoundMessage } = await import("./format.ts");
	const { positional } = parseFlags(argv);
	const name = positional[0];

	if (!name) {
		console.error("Usage: quickchr console <name>\n  Attach to the serial console of a running machine.");
		process.exit(1);
	}

	if (!process.stdin.isTTY) {
		console.error("quickchr console requires an interactive terminal.");
		process.exit(1);
	}

	const { QuickCHR } = await import("../lib/quickchr.ts");
	const machine = QuickCHR.get(name);
	if (!machine) {
		console.error(machineNotFoundMessage(name));
		process.exit(1);
	}
	if (machine.state.status !== "running") {
		console.error(`Machine "${name}" is not running. Start it first: quickchr start ${name}`);
		process.exit(1);
	}
	await attachSerial(name, machine.state.machineDir);
}

const VALID_EXEC_VIA: readonly ExecTransport[] = ["auto", "rest", "console", "qga", "ssh"];

export function validateExecVia(raw: string | undefined): ExecTransport | undefined {
	if (raw === undefined) return undefined;
	if ((VALID_EXEC_VIA as readonly string[]).includes(raw)) {
		return raw as ExecTransport;
	}
	throw new QuickCHRError(
		"INVALID_ARGUMENT",
		`Invalid --via transport "${raw}". Valid values: ${VALID_EXEC_VIA.join(", ")}.`,
	);
}

async function cmdExec(argv: string[]) {
	const { machineNotFoundMessage } = await import("./format.ts");
	const { flags, positional } = parseFlags(argv);
	const name = positional[0];
	const commandParts = positional.slice(1);

	if (!name || commandParts.length === 0) {
		const running = await getRunningMachines();
		if (running.length > 0) {
			await printMachineListWithTip("exec", running, undefined, false);
			console.log(`\nUsage: quickchr exec <name> <command...>`);
		} else {
			console.error("Usage: quickchr exec <name> <command...>\n  Run a RouterOS CLI command on a running instance.");
		}
		tip(CENTRS_EXEC_TIP);
		process.exit(1);
	}

	if ("via" in flags && typeof flags.via !== "string") {
		throw new QuickCHRError(
			"INVALID_ARGUMENT",
			`--via requires a transport. Valid values: ${VALID_EXEC_VIA.join(", ")}.`,
		);
	}
	const via = validateExecVia(flag(flags, "via"));

	const { QuickCHR } = await import("../lib/quickchr.ts");
	const machine = QuickCHR.get(name);
	if (!machine) {
		console.error(machineNotFoundMessage(name));
		process.exit(1);
	}
	if (machine.state.status !== "running") {
		console.error(`Machine "${name}" is not running. Start it first: quickchr start ${name}`);
		process.exit(1);
	}

	const command = commandParts.join(" ");
	const user = flag(flags, "user");
	const password = flag(flags, "password");
	const timeout = flag(flags, "timeout") ? Number(flag(flags, "timeout")) * 1000 : undefined;

	const result = await machine.exec(command, { via, user, password, timeout });
	if (result.output) {
		process.stdout.write(result.output);
		// Ensure trailing newline for clean CLI output
		if (!result.output.endsWith("\n")) {
			process.stdout.write("\n");
		}
	}
}

async function cmdQga(argv: string[]) {
	const { machineNotFoundMessage } = await import("./format.ts");
	const { flags, positional } = parseFlags(argv);
	const name = positional[0];
	const operation = positional[1];

	const USAGE = `Usage: quickchr qga <name> <operation> [options]

Operations:
  ping                 Liveness check — confirm QGA is responding
  info                 List supported QGA commands reported by the agent
  osinfo               OS version, kernel, architecture
  hostname             RouterOS identity name
  time                 System time (nanoseconds since epoch)
  timezone             Timezone offset from UTC
  networks             Network interfaces with IP assignments
  fsfreeze-status      Filesystem freeze state (thawed|frozen)
  fsfreeze-freeze      Freeze filesystem for consistent snapshot
  fsfreeze-thaw        Thaw a frozen filesystem
  shutdown             Graceful VM shutdown (destructive)
  file-write           Write a file to RouterOS root (--path <name> --data <content>)
  file-read            Read a RouterOS root file (--path <name>)
  exec                 Run RouterOS script via QGA (--script <cmd>)

QGA requires KVM on x86_64 — may not respond on macOS (HVF) or Windows. ARM64 CHR support is pending MikroTik implementation.

Options:
  --timeout <seconds>  Operation timeout (default: 10)`;

	if (!name || !operation) {
		const running = await getRunningMachines();
		if (running.length > 0) {
			await printMachineListWithTip("qga", running.filter((m) => m.arch !== "arm64"), undefined, false);
		}
		console.log(`\n${USAGE}`);
		process.exit(1);
	}

	const { QuickCHR } = await import("../lib/quickchr.ts");
	const machine = QuickCHR.get(name);
	if (!machine) {
		console.error(machineNotFoundMessage(name));
		process.exit(1);
	}
	if (machine.state.status !== "running") {
		console.error(`Machine "${name}" is not running. Start it first: quickchr start ${name}`);
		process.exit(1);
	}
	// The QGA socket is QEMU's and accepts a connection while the guest is paused;
	// the agent inside cannot answer, so refuse instead of waiting out --timeout.
	const { assertNotPaused } = await import("../lib/quickchr.ts");
	assertNotPaused(machine.state, "qga");

	const timeoutMs = flag(flags, "timeout") ? Number(flag(flags, "timeout")) * 1000 : 10_000;
	const {
		qgaPing,
		qgaInfo,
		qgaGetOsInfo,
		qgaGetHostName,
		qgaGetTime,
		qgaGetTimezone,
		qgaGetNetworkInterfaces,
		qgaFsFreezeStatus,
		qgaFsFreezeFreeze,
		qgaFsFreezeThaw,
		qgaShutdown,
		qgaFileWrite,
		qgaFileRead,
		qgaExec,
	} = await import("../lib/qga.ts");
	const { channelEndpoint } = await import("../lib/channels.ts");
	const socketPath = channelEndpoint(machine.state.machineDir, "qga", machine.state.portBase);

	if (machine.state.arch === "arm64") {
		console.error(`Error [QGA_UNSUPPORTED]: QEMU Guest Agent is not yet functional on ARM64 CHR.`);
		console.error(`  ARM64 QGA support is pending MikroTik implementation — x86_64 machines work today.`);
		process.exit(1);
	}

	// x86 on non-KVM platforms (macOS HVF, Windows): warn but proceed
	if (process.platform !== "linux") {
		const platform = process.platform === "darwin" ? "macOS (HVF)" : "Windows";
		console.warn(`Warning [QGA_TIMEOUT]: QGA requires KVM — RouterOS guest agent only starts under KVM hypervisors.`);
		console.warn(`  On ${platform} it will likely time out. Attempting anyway.`);
	}

	switch (operation) {
		case "ping": {
			await qgaPing(socketPath, timeoutMs);
			console.log("pong — QGA is responding");
			break;
		}
		case "info": {
			const commands = await qgaInfo(socketPath, timeoutMs);
			const enabled = commands.filter((c) => c.enabled).map((c) => c.name).sort();
			const disabled = commands.filter((c) => !c.enabled).map((c) => c.name).sort();
			console.log(`Supported commands (${enabled.length} enabled):`);
			for (const cmd of enabled) console.log(`  ${cmd}`);
			if (disabled.length > 0) {
				console.log(`Disabled commands (${disabled.length}):`);
				for (const cmd of disabled) console.log(`  ${cmd}`);
			}
			break;
		}
		case "osinfo": {
			const info = await qgaGetOsInfo(socketPath, timeoutMs);
			console.log(`name:          ${info.name}`);
			console.log(`pretty-name:   ${info.prettyName}`);
			console.log(`id:            ${info.id}`);
			console.log(`kernel:        ${info.kernelRelease}`);
			console.log(`machine:       ${info.machine}`);
			break;
		}
		case "hostname": {
			const hostname = await qgaGetHostName(socketPath, timeoutMs);
			console.log(hostname);
			break;
		}
		case "time": {
			const ns = await qgaGetTime(socketPath, timeoutMs);
			const ms = Math.floor(ns / 1_000_000);
			const date = new Date(ms);
			console.log(`${ns} ns  (${date.toISOString()})`);
			break;
		}
		case "timezone": {
			const tz = await qgaGetTimezone(socketPath, timeoutMs);
			const sign = tz.offset >= 0 ? "+" : "-";
			const abs = Math.abs(tz.offset);
			const h = String(Math.floor(abs / 3600)).padStart(2, "0");
			const m = String(Math.floor((abs % 3600) / 60)).padStart(2, "0");
			const display = tz.zone ? `${tz.zone} (UTC${sign}${h}:${m})` : `UTC${sign}${h}:${m}`;
			console.log(display);
			break;
		}
		case "networks": {
			const ifaces = await qgaGetNetworkInterfaces(socketPath, timeoutMs);
			for (const iface of ifaces) {
				const mac = iface.mac ? `  mac: ${iface.mac}` : "";
				console.log(`${iface.name}${mac}`);
				for (const ip of iface.ipAddresses) {
					console.log(`  ${ip.type}  ${ip.address}/${ip.prefix}`);
				}
			}
			break;
		}
		case "fsfreeze-status": {
			const status = await qgaFsFreezeStatus(socketPath, timeoutMs);
			console.log(status);
			break;
		}
		case "fsfreeze-freeze": {
			const count = await qgaFsFreezeFreeze(socketPath, timeoutMs);
			console.log(`${count} filesystem(s) frozen`);
			break;
		}
		case "fsfreeze-thaw": {
			const count = await qgaFsFreezeThaw(socketPath, timeoutMs);
			console.log(`${count} filesystem(s) thawed`);
			break;
		}
		case "shutdown": {
			console.log(`Sending shutdown to "${name}"...`);
			await qgaShutdown(socketPath, timeoutMs);
			console.log(`Shutdown sent — machine will terminate shortly.`);
			break;
		}
		case "file-write": {
			const path = flag(flags, "path");
			const data = flag(flags, "data");
			if (!path || data === undefined) {
				console.error(`Usage: quickchr qga ${name} file-write --path <filename> --data <content>`);
				process.exit(1);
			}
			await qgaFileWrite(socketPath, path, data, timeoutMs);
			console.log(`Written: ${path}`);
			break;
		}
		case "file-read": {
			const path = flag(flags, "path");
			if (!path) {
				console.error(`Usage: quickchr qga ${name} file-read --path <filename>`);
				process.exit(1);
			}
			const content = await qgaFileRead(socketPath, path, timeoutMs);
			process.stdout.write(content);
			if (content && !content.endsWith("\n")) process.stdout.write("\n");
			break;
		}
		case "exec": {
			const script = flag(flags, "script");
			if (!script) {
				console.error(`Usage: quickchr qga ${name} exec --script <routeros-command>`);
				process.exit(1);
			}
			const result = await qgaExec(socketPath, script, timeoutMs);
			if (result.stdout) {
				process.stdout.write(result.stdout);
				if (!result.stdout.endsWith("\n")) process.stdout.write("\n");
			}
			if (result.stderr) process.stderr.write(result.stderr);
			if (result.exitcode !== 0) process.exit(result.exitcode);
			break;
		}
		default:
			console.error(`Unknown QGA operation: ${operation}\n\n${USAGE}`);
			process.exit(1);
	}
}

/** Get running machines for list hints. */
async function getRunningMachines() {
	const { QuickCHR } = await import("../lib/quickchr.ts");
	return QuickCHR.list().filter((m) => m.status === "running");
}

async function cmdSetup() {
	const { QuickCHR } = await import("../lib/quickchr.ts");
	const { runWizard } = await import("./wizard.ts");

	// Zero machines: jump straight into create flow with first-run intro
	if (QuickCHR.list().length === 0) {
		return runWizard({ firstRun: true });
	}

	const clack = await import("@clack/prompts");
	clack.intro("quickchr setup");

	// Main menu loops until cancel or create — Back from machine select returns here
	while (true) {
		const choice = await clack.select({
			message: "What would you like to do?",
			options: [
				{ value: "create", label: "Create a new machine" },
				{ value: "manage", label: "Manage machines (start / stop / remove / disks / snapshots)" },
				{ value: "networks", label: "Configure networks" },
			],
		});
		if (clack.isCancel(choice)) { clack.cancel("Cancelled."); return; }

		if (choice === "create") {
			clack.outro("");
			return runWizard();
		}

		if (choice === "networks") {
		const { detectPlatform, detectPhysicalInterfaces } = await import("../lib/platform.ts");
		const platform = await detectPlatform();
		const isMacOS = platform.os === "darwin";
		const hasSocketVmnet = !!platform.socketVmnet;

		clack.log.info("Network types available on this system:");
		clack.log.step("  user — port forwarding (always available, default)");
		if (isMacOS && hasSocketVmnet) {
			clack.log.step("  shared — rootless shared network via socket_vmnet");
		}
		if (isMacOS) {
			clack.log.step("  bridged:<iface> — bridge to a physical interface");
			const ifaces = detectPhysicalInterfaces();
			if (ifaces.length > 0) {
				for (const i of ifaces) {
					clack.log.step(`    ${i.device} — ${i.name}${i.alias ? ` (${i.alias})` : ""}`);
				}
			}
		}
		clack.log.step("  socket::<name> — named L2 link between VMs");

		clack.log.info("Use these with: quickchr add --add-network <spec>");
		continue; // back to main menu
		}

	// Manage flow
	const { statusIcon, bold, link, machineNotFoundMessage, resolveDisplayCredentials, formatRestUrl, formatSshCommand } = await import("./format.ts");
	const diskSummary = (m: ReturnType<typeof QuickCHR.list>[number]): string => {
		const bootFormat = m.bootDiskFormat ?? (m.bootSize ? "qcow2" : "raw");
		const boot = m.bootSize ? `${m.bootSize} (${bootFormat})` : `default (~128M, ${bootFormat})`;
		const extraCount = m.extraDisks?.length ?? 0;
		return extraCount > 0 ? `${boot} + ${extraCount} extra` : boot;
	};

	let machineList = QuickCHR.list();

	// Machine selection loop — loops until user explicitly backs out
	while (true) {
		if (machineList.length === 0) {
			clack.log.info("No machines. Create one with 'quickchr add'.");
			break;
		}

		const selectedName = await clack.select({
			message: "Select machine:",
			options: [
				...machineList.map((m) => ({
					value: m.name,
					label: m.name,
					hint: `${statusIcon(m.status)} ${m.version} (${m.arch}) • disk: ${diskSummary(m)}`,
				})),
				{ value: "back", label: "← Back" },
			],
		});
		if (clack.isCancel(selectedName) || selectedName === "back") break;

		// Capture disk layout once — disk format doesn't change between actions
		const foundTarget = machineList.find((m) => m.name === selectedName);
		if (!foundTarget) continue; // shouldn't happen; re-show machine select
		let target = foundTarget;
		const bootFormat = target.bootDiskFormat ?? (target.bootSize ? "qcow2" : "raw");
		const canSnapshot = bootFormat === "qcow2";

		clack.note(
			`Boot disk: ${target.bootSize ? `${target.bootSize} (${bootFormat})` : `default (~128M, ${bootFormat})`}` +
			(canSnapshot ? "" : "  ⚠ no snapshots (raw disk)") + "\n" +
			`Extra disks: ${target.extraDisks && target.extraDisks.length > 0 ? target.extraDisks.join(", ") : "none"}`,
			`${target.name} disk layout`,
		);

		// Action loop — refreshes machine status on each iteration
		while (true) {
			machineList = QuickCHR.list();
			const refreshed = machineList.find((m) => m.name === selectedName);
			if (!refreshed) break; // machine removed externally
			target = refreshed;

			const isRunning = target.status === "running";

			const runningActions = [
				{ value: "stop", label: "Stop" },
				...(canSnapshot ? [{ value: "snapshots", label: "Snapshots  (save / load / delete / list)" }] : []),
				{ value: "remove", label: "Remove  (stop first, then delete)" },
				{ value: "back", label: "← Back to machine list" },
			];
			const stoppedActions = [
				{ value: "start", label: "Start" },
				...(canSnapshot ? [{ value: "snapshots", label: "Snapshots  (list only — start for save / load / delete)" }] : []),
				{ value: "remove", label: "Remove" },
				{ value: "back", label: "← Back to machine list" },
			];
			const actions = isRunning ? runningActions : stoppedActions;

			const action = await clack.select({
				message: `${bold(target.name)} — ${target.status}. Choose action:`,
				options: actions,
			});
			if (clack.isCancel(action) || action === "back") break;

			const instance = QuickCHR.get(target.name);
			if (!instance) { clack.log.error(machineNotFoundMessage(target.name)); break; }

			if (action === "start") {
				const spinner = clack.spinner();
				spinner.start(`Starting ${target.name}...`);
				const started = await QuickCHR.start({ name: target.name, background: true });
				spinner.stop(`${statusIcon("running")} ${bold(started.name)} started`);
				const creds = await resolveDisplayCredentials(started.state);
				clack.note(`REST: ${link(formatRestUrl(started.ports.http, creds.user, creds.password))}\nSSH:  ${formatSshCommand(creds.user, started.sshPort)}`, "Instance details");
			} else if (action === "stop") {
				await instance.stop();
				clack.log.success(`${bold(target.name)} stopped`);
			} else if (action === "snapshots") {
				const { formatSnapshotTable, formatDiskSize } = await import("../lib/disk.ts");
				const MAX_WIZARD_SNAPSHOTS = 16;

				// Pre-fetch snapshot list so unavailable actions (load/delete) are hidden
				const snapSpinner = clack.spinner();
				snapSpinner.start("Loading snapshots...");
				let snaps = await instance.snapshot.list();
				snapSpinner.stop(`${snaps.length} snapshot${snaps.length === 1 ? "" : "s"}`);

				// Snapshot action loop — "back" returns to machine action menu
				while (true) {
					const hasSnaps = snaps.length > 0;
					const snapshotOptions = isRunning
						? [
							{ value: "list", label: "List snapshots" },
							{ value: "save", label: "Save snapshot" },
							...(hasSnaps ? [{ value: "load", label: "Load (restore) snapshot" }] : []),
							...(hasSnaps ? [{ value: "delete", label: "Delete snapshot" }] : []),
							{ value: "back", label: "← Back" },
						]
						: [
							{ value: "list", label: "List snapshots" },
							{ value: "back", label: "← Back  (start machine for save / load / delete)" },
						];

					const snapshotAction = await clack.select({
						message: `${bold(target.name)} snapshots:`,
						options: snapshotOptions,
					});
					if (clack.isCancel(snapshotAction) || snapshotAction === "back") break;

					if (snapshotAction === "list") {
						if (snaps.length === 0) {
							clack.log.info("No snapshots yet. Use \"Save snapshot\" to create one.");
						} else {
							const displaySnaps = snaps.slice(0, MAX_WIZARD_SNAPSHOTS);
							clack.note(formatSnapshotTable(displaySnaps), `${target.name} — ${snaps.length} snapshot${snaps.length === 1 ? "" : "s"}`);
							if (snaps.length > MAX_WIZARD_SNAPSHOTS) {
								clack.log.warn(`Showing ${MAX_WIZARD_SNAPSHOTS} of ${snaps.length}. Use 'quickchr snapshot ${target.name} list' for full output.`);
							}
						}
						snaps = await instance.snapshot.list();
						continue;
					}

					if (snapshotAction === "save") {
						const defaultName = new Date().toISOString().replace(/:/g, "-").replace(/\..+$/, "Z");
						const snapName = await clack.text({
							message: "Snapshot name:",
							placeholder: defaultName,
							defaultValue: defaultName,
							validate: (v) => {
								if (v && !v.trim()) return "Snapshot name is required";
								if (v && /\s/.test(v)) return "Use a name without spaces";
								return undefined;
							},
						});
						if (clack.isCancel(snapName)) continue;

						const spinner = clack.spinner();
						spinner.start(`Saving snapshot ${snapName}...`);
						try {
							const snap = await instance.snapshot.save(snapName);
							spinner.stop(`Saved snapshot ${bold(snap.name)} (${formatDiskSize(snap.vmStateSize)})`);
							snaps = await instance.snapshot.list();
						} catch (e) {
							spinner.stop("Failed to save snapshot");
							clack.log.error(e instanceof Error ? e.message : String(e));
						}
						continue;
					}

					if (snapshotAction === "load") {
						const displaySnaps = snaps.slice(0, MAX_WIZARD_SNAPSHOTS);
						const selectedSnap = await clack.select({
							message: "Select snapshot to load:",
							options: displaySnaps.map((s) => ({
								value: s.name,
								label: s.name,
								hint: `${formatDiskSize(s.vmStateSize)} — ${s.date.replace("T", " ").replace(/:\d{2}(?:\.\d+)?Z$/, "").replace("Z", "")}`,
							})),
						});
						if (clack.isCancel(selectedSnap)) continue;

						const confirmed = await clack.confirm({
							message: `Load snapshot ${bold(selectedSnap)}? Current runtime state will be replaced.`,
							initialValue: false,
						});
						if (clack.isCancel(confirmed) || !confirmed) continue;

						const spinner = clack.spinner();
						spinner.start(`Loading snapshot ${selectedSnap}...`);
						try {
							await instance.snapshot.load(selectedSnap);
							// Without a user NIC there is no REST forward to check readiness through.
							const booted = !hasUserModeNetwork(instance.state.networks) || await instance.waitForBoot(120_000);
							spinner.stop(booted
								? `Loaded snapshot ${bold(selectedSnap)}`
								: `Loaded snapshot ${bold(selectedSnap)} (boot readiness check timed out)`);
						} catch (e) {
							spinner.stop("Failed to load snapshot");
							clack.log.error(e instanceof Error ? e.message : String(e));
						}
						continue;
					}

					if (snapshotAction === "delete") {
						const displaySnaps = snaps.slice(0, MAX_WIZARD_SNAPSHOTS);
						const selectedSnap = await clack.select({
							message: "Select snapshot to delete:",
							options: displaySnaps.map((s) => ({
								value: s.name,
								label: s.name,
								hint: `${formatDiskSize(s.vmStateSize)} — ${s.date.replace("T", " ").replace(/:\d{2}(?:\.\d+)?Z$/, "").replace("Z", "")}`,
							})),
						});
						if (clack.isCancel(selectedSnap)) continue;

						const confirmed = await clack.confirm({
							message: `Delete snapshot ${bold(selectedSnap)}?`,
							initialValue: false,
						});
						if (clack.isCancel(confirmed) || !confirmed) continue;

						try {
							await instance.snapshot.delete(selectedSnap);
							clack.log.success(`Deleted snapshot ${bold(selectedSnap)}`);
							snaps = await instance.snapshot.list();
						} catch (e) {
							clack.log.error(e instanceof Error ? e.message : String(e));
						}
					}
				}
				// snapshot loop exited via "← Back" → continue action loop
			} else if (action === "remove") {
				const confirmed = await clack.confirm({
					message: `Remove ${bold(target.name)} and its disk? This cannot be undone.`,
					initialValue: false,
				});
				if (!clack.isCancel(confirmed) && confirmed) {
					await instance.remove();
					clack.log.success(`${bold(target.name)} removed`);
					break; // machine is gone — exit action loop
				}
				// declined: stay in action loop
			}
		}

		machineList = QuickCHR.list();
	}
	// machine select "← Back" → outer while continues → main menu re-shown
	}
}

/** Whether the `secure-login` *setting* reaches this start. The setting is a default,
 *  not a request, so it stays out of every start that cannot provision: a closed
 *  window, a `--no-wait` start (#159), a `--frozen` start (#214), and a RouterOS 6
 *  machine (#182). Otherwise a user with `secure-login=true` configured could never
 *  use any of them. An explicit `--secure-login` is still passed through, and
 *  refused by name.
 *
 *  `recorded` is the machine's stored `secureLogin`. An explicit `false` there is a
 *  flag the user gave at `add` (`--no-secure-login`, or `secureLogin: false` /
 *  `noAuth` in the library), and an explicit flag wins over the setting even when it
 *  was given on an earlier command (#439). Required for the same reason as
 *  {@link resolveSecureLoginFlag}'s `applySetting`: a caller that forgets it is a
 *  type error, not a silent default. */
export function secureLoginSettingApplies(
	flags: Record<string, string | boolean | string[]>,
	windowOpen: boolean,
	version: string | undefined,
	recorded: boolean | undefined,
): boolean {
	return windowOpen && recorded !== false && flags.wait !== false && flags.frozen !== true && !isRouterOs6(version ?? "");
}

/** `--bg` never did what it reads as (#159): background is the default, and the flag
 *  only ever chose where the serial console went. It stays accepted so existing
 *  scripts keep working, and says once that it does nothing. */
function warnDeprecatedBackgroundFlag(flags: Record<string, string | boolean | string[]>): void {
	const given = flags.bg === true ? "--bg" : flags.background === true ? "--background" : undefined;
	if (!given) return;
	console.error(`Warning: ${given} is deprecated and does nothing — background is already the default, and it never made start return early. Use --no-wait to return as soon as QEMU is running.`);
}

/** After a `--no-wait` start the caller owns readiness; name the command that does it. */
function printReadinessTip(name: string, version: string): void {
	// 6.x: native API, and no validation — centrs checks paths against the 7.x tree
	// and rejects /system/resource on 6.49 (checked 2026-10-21).
	const via = isRouterOs6(version) ? " --via native-api --no-validate" : "";
	tip(`wait for readiness with: centrs retrieve --quickchr ${name} /system/resource${via} --wait 5m`);
}

/** Single-target start's status word: a machine this call created says so (#194). */
function startStatusLine(created: boolean, noWait: boolean): string {
	if (noWait) return `${created ? "created" : "launched"} — not waiting for RouterOS (--no-wait)`;
	return created ? "created and started" : "started";
}

export async function cmdStart(argv: string[]) {
	const { flags, positional } = parseFlags(argv);
	applyTimeoutExtraShortFlag(argv, flags, positional);
	rejectUnknownFlags(flags, START_FLAGS, "start", argv);
	// Before the --all branch: both start paths must see the same override.
	await applyAccelFlag(flags);
	warnDeprecatedBackgroundFlag(flags);
	const wait = flags.wait === false ? false : undefined;

	// --all: start every stopped machine in background
	if (flagBool(flags, "all")) {
		// Batch starts only accept options this branch actually forwards. In particular,
		// a provisioning flag must never disappear on a --no-wait start.
		const batchFlags = new Set(["all", "wait", "bg", "background", "accel", "timeout-extra", "secure-login", "identity"]);
		const unsupported = Object.keys(flags).filter((key) => !batchFlags.has(key));
		if (unsupported.length > 0 || flags.bg === false || flags.background === false) {
			throw new QuickCHRError("INVALID_ARGUMENT", "start --all runs in background and accepts only --no-wait, --bg, --background, --accel, --timeout-extra, --secure-login, --no-secure-login and --no-identity. Start an individual machine to use other options.");
		}
		const identity = flags.identity === false ? false : undefined;
		const { QuickCHR } = await import("../lib/quickchr.ts");
		const { statusIcon, link, bold, resolveDisplayCredentials, formatRestUrl, formatSshCommand } = await import("./format.ts");
		const timeoutExtra = await resolveTimeoutExtraMs(flags);
		const stopped = QuickCHR.list().filter((m) => m.status !== "running");
		if (stopped.length === 0) {
			console.log("No stopped instances.");
			return;
		}
		const { isProvisioningWindowOpen } = await import("../lib/provisioning-window.ts");
		for (const m of stopped) {
			console.log(`Starting ${bold(m.name)}...`);
			// Per machine, not per invocation: a never-started machine in this batch is
			// still entitled to the secure-login setting on its first boot.
			const secureLogin = await resolveSecureLoginFlag(flags, secureLoginSettingApplies(flags, isProvisioningWindowOpen(m), m.version, m.secureLogin));
			const instance = await QuickCHR.start({ name: m.name, background: true, wait, timeoutExtra, secureLogin, identity });
			const creds = await resolveDisplayCredentials(instance.state);
			const endpoint = isRouterOs6(instance.state.version)
				? `API: 127.0.0.1:${instance.ports.api}`
				: `REST: ${link(formatRestUrl(instance.ports.http, creds.user, creds.password))}`;
			console.log(`${statusIcon("running")} ${bold(instance.name)}  ${endpoint}  SSH: ${formatSshCommand(creds.user, instance.sshPort)}${wait === false ? "  (not waited for)" : ""}`);
			if (wait === false) printReadinessTip(instance.name, instance.state.version);
		}
		return;
	}

	// Determine if a specific target was requested via flags or positional
	const hasExplicitTarget =
		positional[0] !== undefined ||
		flag(flags, "name") !== undefined ||
		flag(flags, "version") !== undefined ||
		flag(flags, "channel") !== undefined;

	// A malformed --add-network is an error even here, where nothing is started:
	// listing machines and exiting 0 would read as "accepted" (#335 review).
	buildNetworks(flags);

	// No target → list stopped machines with tip
	if (!hasExplicitTarget) {
		const { QuickCHR } = await import("../lib/quickchr.ts");
		const stopped = QuickCHR.list().filter((m) => m.status !== "running");
		await printMachineListWithTip("start", stopped);
		return;
	}

	// Build start options from flags
	const { QuickCHR } = await import("../lib/quickchr.ts");
	const { statusIcon, formatPorts, formatReceive, formatNetworks, link, bold, dim, resolveDisplayCredentials, formatRestUrl, formatSshCommand } = await import("./format.ts");
	const { resolveSetting } = await import("../lib/settings.ts");

	const opts: StartOptions = {
		version: flag(flags, "version"),
		// The default channel only stands in for a missing --version; applied alongside
		// one, it reads to start()/add() as a caller passing both (#178).
		channel: (flag(flags, "channel") as Channel | undefined) ?? (flag(flags, "version") ? undefined : resolveSetting("default-channel").value as Channel | undefined),
		arch: (flag(flags, "arch") as Arch | "auto" | undefined) ?? (resolveSetting("default-arch").value as Arch | "auto" | undefined),
		name: flag(flags, "name") ?? positional[0],
		cpu: flag(flags, "cpu") ? Number(flag(flags, "cpu")) : undefined,
		mem: flag(flags, "mem") ? Number(flag(flags, "mem")) : undefined,
		packages: csvList(flagList(flags, "add-package")),
		installAllPackages: flagOptionalBool(flags, "install-all-packages"),
		portBase: flag(flags, "port-base") ? Number(flag(flags, "port-base")) : undefined,
		excludePorts: [
			...(flags.winbox === false ? ["winbox" as ServiceName] : []),
			...(flags["api-ssl"] === false ? ["api-ssl" as ServiceName] : []),
		],
		networks: buildNetworks(flags),
		bootDiskFormat: (flag(flags, "boot-disk-format") as StartOptions["bootDiskFormat"] | undefined) ?? "qcow2",
		bootSize: flag(flags, "boot-size"),
		extraDisks: flagList(flags, "add-disk").length > 0 ? flagList(flags, "add-disk") : undefined,
		extraPorts: flagList(flags, "forward").flatMap(expandForwardSpec),
		receivePorts: flagList(flags, "receive").map(parseReceiveSpec),
		dryRun: flagBool(flags, "dry-run"),
		timeoutExtra: await resolveTimeoutExtraMs(flags),
		qemuArgs: flagList(flags, "qemu-arg").length > 0 ? flagList(flags, "qemu-arg") : undefined,
	};

	opts.deviceMode = deviceModeFromFlags(flags);

	opts.license = licenseFromStartFlags(flags);

	// Custom users follow the same first-boot path for inline and file inputs.
	opts.user = userFromFlags(flags);

	opts.disableAdmin = flagOptionalBool(flags, "disable-admin");
	// No name, or a name no machine has: this call creates the machine (#194).
	const target = opts.name ? QuickCHR.get(opts.name) : null;
	// Before the dry run and the --fg attach, which both skip start() (#335 review).
	if (target) assertNicPropertiesUnchanged(opts.networks, target.state.networks, target.name);
	{
		const { isProvisioningWindowOpen } = await import("../lib/provisioning-window.ts");
		// No machine yet, or one that was added and never booted: still a first boot,
		// so the setting applies. Only a closed window suppresses it — otherwise a
		// plain `quickchr start <booted-name>` would ask to provision a booted guest
		// and be refused.
		// A `--no-secure-login` recorded at `add` also suppresses it (#439).
		opts.secureLogin = await resolveSecureLoginFlag(flags, secureLoginSettingApplies(
			flags,
			!target || isProvisioningWindowOpen(target.state),
			target?.state.version ?? opts.version,
			target?.state.secureLogin,
		));
	}
	opts.identity = flags.identity === false ? false : undefined;
	opts.wait = wait;
	opts.frozen = flagBool(flags, "frozen") || undefined;

	// Background default: true. Explicitly foreground only with --fg / --foreground / --no-background / --no-bg.
	// `--bg` / `--background` are accepted and change nothing (see warnDeprecatedBackgroundFlag).
	const wantFg =
		flagBool(flags, "fg") ||
		flagBool(flags, "foreground") ||
		flags.background === false ||
		flags.bg === false;
	opts.background = !wantFg;

	if (opts.dryRun) {
		// Receive slots are checked against the machine's NICs and every other machine's
		// ports; the library's dry run does that without launching or saving, so a slot
		// the real start would refuse is refused here too (#303 review).
		// Likewise the first-boot checks (#258, #448): a DHCP plan or static address's refusals (--no-wait, --frozen,
		// a version without provisioning) and a user NIC that isn't ether1. Offline, like
		// the rest of dry-run: the library preview only where the version is already known
		// (a saved machine, or --version), and the offline subset for a channel.
		const { hasDhcpPlan } = await import("../lib/dhcp-plan.ts");
		const { hasStaticAddressPlan } = await import("../lib/static-address.ts");
		const { isProvisioningWindowOpen: windowOpen } = await import("../lib/provisioning-window.ts");
		const { assertNewMachinePreview, assertStartFlagsCompatible } = await import("../lib/quickchr.ts");
		const { isValidVersion } = await import("../lib/versions.ts");
		const { CHANNELS } = await import("../lib/types.ts");
		const wantsReceive = (opts.receivePorts?.length ?? 0) > 0;
		const versionIsChannel = opts.version !== undefined && (CHANNELS as readonly string[]).includes(opts.version);
		// Flags that never go together, on every preview path, as start() refuses them.
		assertStartFlagsCompatible(opts);
		// The same refusal the real start makes for a mistyped version, saved machine or not
		// (an empty --version= is omitted, as in start()).
		if (opts.version && !versionIsChannel && !isValidVersion(opts.version)) {
			throw new QuickCHRError("INVALID_VERSION", `Invalid version: ${opts.version}`);
		}
		if (target) {
			// A saved machine boots its recorded version: the preview is given that version
			// and no channel, so even a machine removed meanwhile can't resolve a channel.
			if (wantsReceive || (!isMachineRunning(target.state) && windowOpen(target.state))) {
				await QuickCHR.start({ ...opts, version: target.state.version, channel: undefined, dryRun: true });
			}
		} else if (opts.version && !versionIsChannel) {
			const networks = resolveStartNetworks(opts.networks, opts.network);
			if (wantsReceive || hasDhcpPlan(networks) || hasStaticAddressPlan(networks) || networks.findIndex((n) => n.specifier === "user") > 0) {
				await QuickCHR.start({ ...opts, dryRun: true });
			}
		} else {
			// A channel (or a channel name given as --version): the offline subset.
			await assertNewMachinePreview(opts);
		}
		// The PCI slot layout's device limits (#257), so a preview never promises a start
		// that would be refused: the stored record for an existing machine, the options
		// for a new one.
		// A running machine is returned as it is, so only a stopped one is checked.
		if (target) {
			if (!isMachineRunning(target.state)) assertMachineFitsPciLayout(target.state);
		} else {
			assertStartOptionsFitPciLayout(opts);
			// The same refusal a fresh start() makes (#344), so the preview doesn't promise it.
			assertNoMcastOnWindows(resolveStartNetworks(opts.networks, opts.network));
		}
		const { user, license, ...options } = opts;
		// Build the displayed credentials explicitly: no password-bearing object is
		// copied into the preview, even temporarily (#323).
		const preview = {
			...options,
			user: user ? { name: user.name, password: "[redacted]" } : undefined,
			license: license === undefined ? undefined : {
				level: typeof license === "object" ? license.level : undefined,
				account: typeof license === "object" && license.account !== undefined ? "[redacted]" : undefined,
				password: typeof license === "object" && license.password !== undefined ? "[redacted]" : undefined,
			},
		};
		console.log("Dry run — would start with options:", JSON.stringify(preview, null, 2));
		return;
	}

	// --fg on already-running machine: attach to its serial console.
	// `--fg --no-wait` and `--fg --frozen` skip both foreground blocks so start()
	// refuses the pair before any I/O.
	if (!opts.background && opts.wait !== false && !opts.frozen && opts.name) {
		// The saved spelling: `start lab --fg` attaches to a running `Lab` (#417).
		const saved = target?.state.name ?? opts.name;
		// Not while another start is still checking that QEMU: start() then refuses (#480).
		const { launchInProgress } = await import("../lib/lock.ts");
		const runningMachine = QuickCHR.list().find((m) => m.name === saved && m.status === "running" && !launchInProgress(m));
		if (runningMachine) {
			const { assertProvisioningWindow, withRecordedLicenseLevel } = await import("../lib/provisioning-window.ts");
			assertProvisioningWindow(runningMachine, { ...opts, license: withRecordedLicenseLevel(opts.license, runningMachine.license) });
			// Attaching skips start(), so record --receive here rather than drop it.
			if ((opts.receivePorts?.length ?? 0) > 0) {
				await QuickCHR.get(runningMachine.name)?.changeReceivePorts({ add: opts.receivePorts });
			}
			await attachSerial(runningMachine.name, runningMachine.machineDir);
			return;
		}
	}

	if (!opts.background && opts.wait !== false && !opts.frozen) {
		const wantsDeviceMode = !!opts.deviceMode && !["skip", "none", "off", "disabled"].includes((opts.deviceMode.mode ?? "auto").toLowerCase());
		const hasProv = !!(
			opts.installAllPackages ||
			(opts.packages?.length ?? 0) > 0 ||
			opts.user ||
			opts.disableAdmin ||
			opts.license ||
			wantsDeviceMode
		);
		printForegroundTips(hasProv);
		if (hasProv) {
			console.log("\x1b[2m  (CHR will boot and configure itself before the console appears)\x1b[0m");
			console.log();
		}
		// Brief pause so user can read tips before QEMU clears the screen
		await Bun.sleep(1500);
	}

	const instance = await QuickCHR.start(opts);

	// The marker describes the machine, not the request: --frozen on an
	// already-running normal machine returns that handle unfrozen.
	if (instance.state.frozen) {
		console.log(`${statusIcon("running")} ${bold(instance.name)} frozen at reset — patch RAM, then ${bold(`quickchr continue ${instance.name}`)}`);
		console.log(`  GDB:     ${dim(join(instance.state.machineDir, "gdb.sock"))}`);
	} else if (!opts.background) {
		console.log(`\n${bold(instance.name)} session ended`);
		console.log(`  ${dim("Tip: resume session")}   quickchr start ${instance.name} --fg`);
		console.log(`  ${dim("Tip: run background")}   quickchr start ${instance.name}`);
	} else {
		const creds = await resolveDisplayCredentials(instance.state);
		const v6 = isRouterOs6(instance.state.version);
		console.log(`${statusIcon("running")} ${bold(instance.name)} ${startStatusLine(!target, opts.wait === false)}`);
		console.log(`  Version: ${instance.state.version} (${instance.state.arch})${v6 ? `  ${dim("boot-only: no REST, no provisioning")}` : ""}`);
		console.log(`  Network: ${formatNetworks(instance.state.networks ?? [])}`);
		console.log(`  Ports:   ${formatPorts(instance.state.ports)}`);
		if (instance.state.receivePorts?.length) console.log(`  Receive: ${formatReceive(instance.state.receivePorts)}`);
		if (v6) {
			console.log(`  API:     127.0.0.1:${instance.ports.api}  ${dim(`(native API, user ${creds.user})`)}`);
		} else {
			console.log(`  REST:    ${link(formatRestUrl(instance.ports.http, creds.user, creds.password))}`);
		}
		console.log(`  SSH:     ${formatSshCommand(creds.user, instance.sshPort)}`);
		console.log(`  WinBox:  127.0.0.1:${instance.ports.winbox}`);
		if (opts.wait === false) printReadinessTip(instance.name, instance.state.version);
		if (creds.user !== "admin") {
			console.log(`  Login:   ${creds.user} / ${creds.password || "(no password)"}`);
			console.log(`  Run:     quickchr exec ${instance.name} /system/resource/print`);
		}
	}
}

export async function cmdContinue(argv: string[]) {
	const { flags, positional } = parseFlags(argv);
	assertTimeoutExtraHasValue(argv, flags, "continue");
	applyTimeoutExtraShortFlag(argv, flags, positional);
	const invalid = unknownFlags(flags, ["wait", "timeout-extra"]);
	if (invalid.length) throw new QuickCHRError("INVALID_ARGUMENT", "continue accepts only <name>, --no-wait and --timeout-extra <s>");
	const name = positional[0];
	if (!name || positional.length !== 1) throw new QuickCHRError("INVALID_ARGUMENT", "Usage: quickchr continue <name> [--no-wait] [--timeout-extra <s>]");
	const { QuickCHR } = await import("../lib/quickchr.ts");
	const { machineNotFoundMessage } = await import("./format.ts");
	const instance = QuickCHR.get(name);
	if (!instance) {
		console.error(machineNotFoundMessage(name));
		process.exit(1);
	}
	const wait = flags.wait !== false;
	const timeoutExtra = await resolveTimeoutExtraMs(flags);
	await instance.continue({ wait, timeoutExtra });
	const { statusIcon, bold, link, resolveDisplayCredentials, formatRestUrl, formatSshCommand } = await import("./format.ts");
	if (!wait) {
		console.log(`${statusIcon("running")} ${bold(name)} resumed — not waiting for RouterOS (--no-wait)`);
		printReadinessTip(name, instance.state.version);
		return;
	}
	const creds = await resolveDisplayCredentials(instance.state);
	console.log(`${statusIcon("running")} ${bold(name)} resumed`);
	if (isRouterOs6(instance.state.version)) {
		console.log(`  API:     127.0.0.1:${instance.ports.api}`);
	} else {
		console.log(`  REST:    ${link(formatRestUrl(instance.ports.http, creds.user, creds.password))}`);
	}
	console.log(`  SSH:     ${formatSshCommand(creds.user, instance.sshPort)}`);
}

export async function cmdPause(argv: string[]) {
	const { flags, positional } = parseFlags(argv);
	if (unknownFlags(flags, []).length) throw new QuickCHRError("INVALID_ARGUMENT", "pause accepts only <name>");
	const name = positional[0];
	if (!name || positional.length !== 1) throw new QuickCHRError("INVALID_ARGUMENT", "Usage: quickchr pause <name>");
	const { QuickCHR } = await import("../lib/quickchr.ts");
	const { machineNotFoundMessage, statusIcon, bold } = await import("./format.ts");
	const instance = QuickCHR.get(name);
	if (!instance) {
		console.error(machineNotFoundMessage(name));
		process.exit(1);
	}
	await instance.pause();
	console.log(`${statusIcon("running")} ${bold(name)} paused — NICs keep carrier; resume with ${bold(`quickchr continue ${name}`)}`);
}

export async function cmdReset(argv: string[]) {
	const { flags, positional } = parseFlags(argv);
	assertTimeoutExtraHasValue(argv, flags, "reset");
	applyTimeoutExtraShortFlag(argv, flags, positional);
	const invalid = unknownFlags(flags, ["wait", "timeout-extra"]);
	if (invalid.length) throw new QuickCHRError("INVALID_ARGUMENT", "reset accepts only <name>, --no-wait and --timeout-extra <s>");
	const name = positional[0];
	if (!name || positional.length !== 1) throw new QuickCHRError("INVALID_ARGUMENT", "Usage: quickchr reset <name> [--no-wait] [--timeout-extra <s>]");
	const { QuickCHR } = await import("../lib/quickchr.ts");
	const { machineNotFoundMessage, statusIcon, bold } = await import("./format.ts");
	const instance = QuickCHR.get(name);
	if (!instance) {
		console.error(machineNotFoundMessage(name));
		process.exit(1);
	}
	const wait = flags.wait !== false;
	const timeoutExtra = await resolveTimeoutExtraMs(flags);
	await instance.reset({ wait, timeoutExtra });
	if (!wait) {
		console.log(`${statusIcon("running")} ${bold(name)} reset — RouterOS is booting (--no-wait)`);
		printReadinessTip(name, instance.state.version);
		return;
	}
	console.log(`${statusIcon("running")} ${bold(name)} reset — RouterOS booted again (same QEMU, PID ${instance.state.pid})`);
}

async function cmdShutdown(argv: string[]) {
	const { flags, positional } = parseFlags(argv);
	const invalid = unknownFlags(flags, ["timeout"]);
	if (invalid.length) throw new QuickCHRError("INVALID_ARGUMENT", "shutdown accepts only <name> and --timeout <seconds>");
	if (positional.length !== 1 || positional[0] === undefined) throw new QuickCHRError("INVALID_ARGUMENT", "Usage: quickchr shutdown <name> [--timeout <seconds>]");
	const raw = flags.timeout === undefined ? (process.env.QUICKCHR_SHUTDOWN_TIMEOUT ?? "10") : flag(flags, "timeout");
	if (raw === undefined || !/^[0-9]+$/.test(raw) || Number(raw) <= 0) {
		throw new QuickCHRError("INVALID_ARGUMENT", "shutdown timeout must be a positive integer number of seconds");
	}
	const { validateShutdownTimeout } = await import("../lib/shutdown.ts");
	const timeoutMs = validateShutdownTimeout(Number(raw) * 1000);
	const { QuickCHR } = await import("../lib/quickchr.ts");
	const name = positional[0];
	const instance = QuickCHR.get(name);
	if (!instance) throw new QuickCHRError("MACHINE_NOT_FOUND", `Machine "${name}" not found`);
	const result = await instance.shutdown({ timeoutMs });
	if (result.outcome === "forced") {
		console.log(`${name}: forced power cut — guest shutdown not confirmed`);
		if (result.requestError) console.error(`Shutdown request: ${result.requestError}`);
	} else if (result.outcome === "already-stopped") {
		console.log(`${name}: already stopped`);
	} else {
		console.log(`${name}: guest exited after shutdown request`);
	}
}

/** An `--all` sweep reports these for one machine and carries on with the rest:
 *  another user's QEMU (#259), one that survived SIGKILL (#145), or a process that may be
 *  the machine's QEMU but can't be confirmed (#480). */
function isSweepSkippable(e: unknown): e is QuickCHRError {
	return e instanceof QuickCHRError && (e.code === "PERMISSION_DENIED" || e.code === "PROCESS_FAILED" || e.code === "MACHINE_RUNNING");
}

async function cmdStop(argv: string[]) {
	const { flags, positional } = parseFlags(argv);
	const { QuickCHR } = await import("../lib/quickchr.ts");
	const { statusIcon, bold, machineNotFoundMessage } = await import("./format.ts");

	if (flagBool(flags, "all")) {
		// Also a QEMU its record misses, as a start interrupted in 0.10.0 or older left (#480).
		const { liveQemuFor } = await import("../lib/qemu.ts");
		const machines = QuickCHR.list().filter((m) => m.status === "running" || liveQemuFor(m.machineDir) !== undefined);
		if (machines.length === 0) {
			console.log("No running instances.");
			return;
		}
		// One machine owned by another user (#259), or one whose QEMU survived SIGKILL
		// (#145), must not stop the sweep: report it, stop the rest, and exit nonzero so
		// nothing reads as all-stopped.
		let failed = 0;
		for (const m of machines) {
			const instance = QuickCHR.get(m.name);
			if (!instance) continue;
			try {
				await instance.stop();
				console.log(`${statusIcon("stopped")} ${bold(m.name)} stopped`);
			} catch (e) {
				if (!isSweepSkippable(e)) throw e;
				failed++;
				console.error(`${statusIcon("error")} ${bold(m.name)}: ${e.message}${e.installHint ? `\n  Hint: ${e.installHint}` : ""}`);
			}
		}
		if (failed > 0) process.exit(1);
		return;
	}

	const name = positional[0] ?? flag(flags, "name");

	if (!name) {
		const running = QuickCHR.list().filter((m) => m.status === "running");
		await printMachineListWithTip("stop", running);
		return;
	}

	const instance = QuickCHR.get(name);
	if (!instance) {
		console.error(machineNotFoundMessage(name));
		process.exit(1);
	}
	await instance.stop();
	console.log(`${statusIcon("stopped")} ${bold(name)} stopped`);
}

async function cmdList(argv: string[] = []) {
	const { flags, positional } = parseFlags(argv);
	const asJson = flagBool(flags, "json");
	// Host CPU/RSS of each running QEMU (#405): one `ps` call for every row, and only
	// when asked, so a plain `list` never spawns anything.
	const withStats = flagBool(flags, "stats");
	const name = positional[0];

	const { QuickCHR } = await import("../lib/quickchr.ts");
	const { isMachineForeign } = await import("../lib/state.ts");
	const { ownerCommand } = await import("../lib/qemu.ts");
	const { processStats } = await import("../lib/pid.ts");
	type Stats = { cpuPercent: number; rssBytes: number };
	const statsFor = async (ms: Array<{ status: string; pid?: number | undefined }>): Promise<Map<number, Stats>> => {
		if (!withStats) return new Map();
		return processStats(ms.filter((m) => m.status === "running" && m.pid).map((m) => m.pid as number));
	};
	const statOf = (stats: Map<number, Stats>, m: { status: string; pid?: number | undefined }): Stats | null =>
		m.status === "running" && m.pid ? stats.get(m.pid) ?? null : null;
	const formatCpu = (st: Stats | null) => (st ? `${st.cpuPercent.toFixed(1)}%` : "-");

	if (name) {
		const { statusIcon, bold, dim, link, formatBytes, formatPorts, formatReceive, formatNetworks, machineNotFoundMessage, resolveDisplayCredentials, formatRestUrl, formatSshCommand } = await import("./format.ts");
		const { captureFilesOf } = await import("../lib/capture.ts");
		const { describeDrop } = await import("../lib/fault.ts");

		const instance = QuickCHR.get(name);
		if (!instance) {
			console.error(machineNotFoundMessage(name));
			process.exit(1);
		}

		const s = instance.state;
		const foreign = isMachineForeign(s);
		const stats = withStats ? statOf(await statsFor([s]), s) : null;
		// Faults live only in the running QEMU (#369). `null` when it can't be asked
		// (another user's QEMU, a monitor that doesn't answer); a stopped machine has none.
		let faults: Record<string, NicFault> | null = {};
		if (s.status === "running") {
			try {
				faults = foreign ? null : await instance.faults();
			} catch {
				faults = null;
			}
		}

		if (asJson) {
			const creds = s.status === "running" ? await resolveDisplayCredentials(s) : null;
			console.log(JSON.stringify({
				name: s.name,
				status: s.status,
				version: s.version,
				arch: s.arch,
				cpu: s.cpu,
				mem: s.mem,
				networks: s.networks,
				captures: captureFilesOf(s.networks),
				faults,
				ports: s.ports,
				receivePorts: s.receivePorts ?? [],
				pid: s.pid ?? null,
				foreign,
				frozen: s.frozen ?? false,
				paused: s.paused ?? false,
				qemuArgs: s.qemuArgs ?? [],
				packages: s.packages,
				machineDir: s.machineDir,
				createdAt: s.createdAt,
				lastStartedAt: s.lastStartedAt ?? null,
				credentials: creds,
				...(withStats ? { stats } : {}),
			}, null, 2));
			return;
		}

		console.log(`\n${statusIcon(s.status)} ${bold(s.name)}`);
		console.log(`  Version:    ${s.version} (${s.arch})`);
		console.log(`  CPU/Mem:    ${s.cpu} vCPU${s.cpu > 1 ? "s" : ""}, ${s.mem} MB`);
		console.log(`  Network:    ${formatNetworks(s.networks)}`);
		console.log(`  Ports:      ${formatPorts(s.ports)}`);
		if (s.receivePorts?.length) console.log(`  Receive:    ${formatReceive(s.receivePorts)}`);
		for (const [port, file] of Object.entries(captureFilesOf(s.networks))) console.log(`  Capture:    ${port} → ${file}`);
		if (faults === null) console.log(`  Faults:     ${dim("unknown (QEMU's monitor could not be asked)")}`);
		for (const [port, f] of Object.entries(faults ?? {})) console.log(`  Fault:      ${port} ${describeDrop(f.drop)} (carrier untouched)`);
		console.log(`  Status:     ${s.status}${s.pid ? ` (PID ${s.pid}${foreign ? ", owned by another user" : ""})` : ""}`);
		if (withStats) console.log(`  Host use:   ${stats ? `CPU ${formatCpu(stats)}, RSS ${formatBytes(stats.rssBytes)}` : "-"}`);
		if (s.frozen) {
			console.log(`  Frozen:     yes — awaiting quickchr continue`);
			console.log(`  GDB:        ${dim(join(s.machineDir, "gdb.sock"))}`);
		}
		if (s.paused) console.log(`  Paused:     yes — NICs keep carrier; resume with quickchr continue`);
		console.log(`  Created:    ${new Date(s.createdAt).toLocaleString()}`);
		if (s.lastStartedAt) console.log(`  Started:    ${new Date(s.lastStartedAt).toLocaleString()}`);
		if (s.packages.length > 0) console.log(`  Packages:   ${s.packages.join(", ")}`);
		console.log(`  Dir:        ${dim(s.machineDir)}`);
		console.log(`  Logs:       ${dim(`${s.machineDir}/qemu.log`)}`);

		if (s.status === "running") {
			const creds = await resolveDisplayCredentials(s);
			console.log();
			if (s.frozen || s.paused) console.log(`  ${dim(`(endpoints answer after 'quickchr continue ${s.name}')`)}`);
			console.log(`  REST:       ${link(formatRestUrl(instance.ports.http, creds.user, creds.password))}`);
			console.log(`  WinBox:     127.0.0.1:${instance.ports.winbox}`);
			console.log(`  SSH:        ${formatSshCommand(creds.user, instance.sshPort)}`);
			if (creds.user !== "admin") {
				console.log(`  Login:      ${creds.user} / ${creds.password || "(no password)"}`);
			}
			console.log(`  Serial:     ${dim(`${s.machineDir}/serial.sock`)}`);
			console.log();
			console.log(`  ${dim("Tip:")} ${foreign ? ownerCommand("stop", s.name) : `quickchr stop ${s.name}`}`);
		} else {
			console.log();
			console.log(`  ${dim("Tip:")} quickchr start ${s.name}  |  quickchr remove ${s.name}`);
		}
		console.log();
		return;
	}

	const { table, statusIcon, formatBytes, formatPorts, formatNetworks, dim } = await import("./format.ts");
	const machines = QuickCHR.list();
	// A machine whose state went bad keeps its place in the listing. It still holds a
	// disk image, and `list` is where anyone looks first — deferring it to `doctor`
	// assumes you already suspect trouble, which a quietly absent machine does not
	// suggest. The listing itself succeeded, so the exit code stays 0 (#165).
	const unreadable = QuickCHR.listUnreadable();

	if (machines.length === 0 && unreadable.length === 0) {
		if (asJson) {
			console.log("[]");
		} else {
			console.log("No instances. Run 'quickchr start' to create one.");
		}
		return;
	}

	const stats = await statsFor(machines);

	if (asJson) {
		const { captureFilesOf } = await import("../lib/capture.ts");
		console.log(JSON.stringify([
			...machines.map((m) => ({
				...m,
				foreign: isMachineForeign(m),
				captures: captureFilesOf(m.networks ?? []),
				...(withStats ? { stats: statOf(stats, m) } : {}),
			})),
			...unreadable.map((u) => ({ name: u.name, status: "unreadable", error: u.error })),
		], null, 2));
		return;
	}

	const headers = ["", "Name", "Version", "Arch", "Network", "Ports", "PID", ...(withStats ? ["CPU", "RSS"] : [])];
	const rows = machines.map((m) => {
		const st = statOf(stats, m);
		return [
			statusIcon(m.status),
			`${m.name}${m.frozen ? " (frozen)" : ""}${m.paused ? " (paused)" : ""}${isMachineForeign(m) ? " (other user)" : ""}`,
			m.version,
			m.arch,
			formatNetworks(m.networks ?? []),
			formatPorts(m.ports),
			m.pid ? String(m.pid) : "-",
			...(withStats ? [formatCpu(st), st ? formatBytes(st.rssBytes) : "-"] : []),
		];
	});
	for (const u of unreadable) {
		rows.push([statusIcon("error"), u.name, dim("unreadable"), "-", "-", "-", "-", ...(withStats ? ["-", "-"] : [])]);
	}

	console.log(table(headers, rows));

	// The row says which machine; this says what to do about it, so neither takes a
	// second command to learn.
	for (const u of unreadable) {
		console.log(`\n${statusIcon("error")} ${u.name}: machine.json unreadable — 'quickchr remove ${u.name}' to clear it`);
	}
}

function shellQuoteEnv(value: string): string {
	if (/^[A-Za-z0-9_./:@+-]*$/.test(value)) return value;
	return `'${value.replaceAll("'", "'\\''")}'`;
}

async function getRunningInstance(name: string) {
	const { QuickCHR } = await import("../lib/quickchr.ts");
	const { machineNotFoundMessage } = await import("./format.ts");
	const instance = QuickCHR.get(name);
	if (!instance) {
		console.error(machineNotFoundMessage(name));
		process.exit(1);
	}
	if (instance.state.status !== "running") {
		const { QuickCHRError } = await import("../lib/types.ts");
		throw new QuickCHRError(
			"MACHINE_STOPPED",
			`Machine "${name}" must be running to inspect its connection environment (current status: ${instance.state.status}).`,
		);
	}
	return instance;
}

async function getRunningDescriptor(name: string) {
	const instance = await getRunningInstance(name);
	return instance.descriptor();
}

async function cmdInspect(argv: string[] = []) {
	const { positional } = parseFlags(argv);
	const name = positional[0];
	if (!name) {
		console.error("Usage: quickchr inspect <name> [--json]");
		process.exit(1);
	}
	const descriptor = await getRunningDescriptor(name);
	console.log(JSON.stringify(descriptor, null, 2));
}

async function cmdEnv(argv: string[] = []) {
	const { flags, positional } = parseFlags(argv);
	const name = positional[0];
	const asJson = flagBool(flags, "json");
	if (!name) {
		console.error("Usage: quickchr env <name> [--json]");
		process.exit(1);
	}
	const instance = await getRunningInstance(name);
	const env = await instance.subprocessEnv();
	if (asJson) {
		console.log(JSON.stringify(env, null, 2));
		return;
	}
	for (const [key, value] of Object.entries(env)) {
		console.log(`${key}=${shellQuoteEnv(value)}`);
	}
}

async function cmdGet(argv: string[]) {
	const { flags, positional } = parseFlags(argv);
	const { QuickCHR } = await import("../lib/quickchr.ts");
	const { bold, dim, machineNotFoundMessage } = await import("./format.ts");

	const name = positional[0];
	const group = positional[1] as "license" | "device-mode" | "admin" | undefined;
	const asJson = flagBool(flags, "json");

	if (!name) {
		console.error("Usage: quickchr get <name> [license|device-mode|admin] [--json]");
		process.exit(1);
	}

	const validGroups = ["license", "device-mode", "admin"];
	if (group && !validGroups.includes(group)) {
		console.error(`Unknown property group: "${group}". Valid groups: ${validGroups.join(", ")}`);
		process.exit(1);
	}

	const instance = QuickCHR.get(name);
	if (!instance) {
		console.error(machineNotFoundMessage(name));
		process.exit(1);
	}

	const s = instance.state;
	// Each capturing NIC's latest file (#338): local state, so offline too, and only
	// in the full report (a group names a live RouterOS read).
	const { captureFilesOf } = await import("../lib/capture.ts");
	const captures = group ? {} : captureFilesOf(s.networks);
	const hasCaptures = Object.keys(captures).length > 0;

	if (s.status !== "running") {
		// Offline — show what we know from persisted state
		const offlineData = {
			name: s.name,
			status: s.status,
			version: s.version,
			arch: s.arch,
			...(hasCaptures ? { captures } : {}),
			note: "machine is not running — live properties unavailable",
		};
		if (asJson) {
			console.log(JSON.stringify(offlineData, null, 2));
		} else {
			console.log(`\n${bold(s.name)} (${s.status})`);
			console.log(`  Version: ${s.version} (${s.arch})`);
			for (const [port, file] of Object.entries(captures)) console.log(`  Capture: ${port} → ${file}`);
			console.log(`  ${dim("Start the machine to query live properties.")}`);
			console.log();
		}
		return;
	}

	if (s.paused) {
		// A paused guest cannot answer REST; every live read would only time out (#375).
		const pausedData = {
			name: s.name,
			status: s.status,
			paused: true,
			version: s.version,
			arch: s.arch,
			...(hasCaptures ? { captures } : {}),
			note: `machine is paused — live properties unavailable until 'quickchr continue ${s.name}'`,
		};
		if (asJson) {
			console.log(JSON.stringify(pausedData, null, 2));
		} else {
			console.log(`\n${bold(s.name)} (running, paused)`);
			console.log(`  Version: ${s.version} (${s.arch})`);
			for (const [port, file] of Object.entries(captures)) console.log(`  Capture: ${port} → ${file}`);
			console.log(`  ${dim(`Resume it with quickchr continue ${s.name} to query live properties.`)}`);
			console.log();
		}
		return;
	}

	// Every live group is a REST read. Refused here rather than left to fetchGroup(),
	// which swallows errors and would print an empty report for a v6 machine (#182).
	const { assertRestAvailable } = await import("../lib/versions.ts");
	assertRestAvailable(s, "'quickchr get' (live properties)");

	const { resolveAuth } = await import("../lib/auth.ts");
	const auth = resolveAuth(s);
	const base = `http://127.0.0.1:${instance.ports.http}/rest`;
	const authHeader = auth.header;

	async function fetchGroup(path: string): Promise<unknown> {
		try {
			const { restGet: rGet } = await import("../lib/rest.ts");
			const { status, body } = await rGet(`${base}${path}`, authHeader, 8_000);
			if (status >= 200 && status < 300) return JSON.parse(body);
		} catch { /* offline or auth error */ }
		return null;
	}

	const results: Record<string, unknown> = {};

	if (!group || group === "license") {
		const v = await fetchGroup("/system/license");
		if (v) results.license = v;
	}
	if (!group || group === "device-mode") {
		const v = await fetchGroup("/system/device-mode");
		if (v) results["device-mode"] = v;
	}
	if (!group || group === "admin") {
		// Show all users in group=full (admin-equivalent)
		const users = await fetchGroup("/user") as Array<Record<string, unknown>> | null;
		if (users) results.admin = users.filter((u) => u.group === "full");
	}
	if (hasCaptures) results.captures = captures;

	if (asJson) {
		console.log(JSON.stringify(results, null, 2));
		return;
	}

	console.log(`\n${bold(s.name)} — live config`);

	if (hasCaptures) {
		console.log(`\n  ${bold("Captures")}`);
		for (const [port, file] of Object.entries(captures)) console.log(`    ${port}: ${file}`);
	}

	if (results.license) {
		const lic = results.license as Record<string, unknown>;
		console.log(`\n  ${bold("License")}`);
		const level = lic.level ?? lic["upgradable-to"] ?? "free (1 Mbps)";
		console.log(`    Level:       ${level}`);
		if (lic["system-id"]) console.log(`    Software ID: ${lic["system-id"]}`);
		if (lic.deadline) console.log(`    Deadline:    ${lic.deadline}`);
	}

	if (results["device-mode"]) {
		const { DEVICE_MODE_NON_FEATURE_KEYS, isDeviceModeFeatureEnabled } = await import("../lib/device-mode.ts");
		const dm = results["device-mode"] as Record<string, unknown>;
		const mode = dm.mode ?? "(not set)";
		console.log(`\n  ${bold("Device Mode")}`);
		console.log(`    Mode: ${mode}`);
		// RouterOS reports these as strings ("true"/"false"), so the old `v === true`
		// test matched nothing and the feature lines never printed — `get` could not
		// read back what `set` had just written. Both lines are shown: after
		// `--device-mode-disable smb` the interesting answer is the one that is off.
		const features = Object.entries(dm).filter(([k]) => !DEVICE_MODE_NON_FEATURE_KEYS.has(k));
		const enabled = features.filter(([, v]) => isDeviceModeFeatureEnabled(v)).map(([k]) => k);
		const disabled = features.filter(([, v]) => !isDeviceModeFeatureEnabled(v)).map(([k]) => k);
		if (enabled.length > 0) console.log(`    Enabled:  ${enabled.join(", ")}`);
		if (disabled.length > 0) console.log(`    Disabled: ${disabled.join(", ")}`);
	}

	if (results.admin) {
		const users = results.admin as Array<Record<string, unknown>>;
		console.log(`\n  ${bold("Admin Users")} (group=full)`);
		for (const u of users) {
			const status = u.disabled === "true" || u.disabled === true ? dim(" (disabled)") : "";
			console.log(`    ${u.name}${status}`);
		}
	}

	console.log();
}

async function cmdRemove(argv: string[]) {
	const { flags, positional } = parseFlags(argv);
	const { QuickCHR } = await import("../lib/quickchr.ts");
	const { bold, statusIcon, machineNotFoundMessage } = await import("./format.ts");

	// --all: remove every machine (warn about running ones)
	if (flagBool(flags, "all")) {
		const machines = QuickCHR.list();
		if (machines.length === 0) {
			console.log("No instances.");
			return;
		}
		// Same as `stop --all`: one machine whose QEMU survived SIGKILL (#145) or belongs to
		// another user (#259) is reported, the rest are still removed, and the exit is nonzero.
		let failed = 0;
		for (const m of machines) {
			const instance = QuickCHR.get(m.name);
			if (!instance) continue;
			try {
				await instance.remove();
				console.log(`${statusIcon("stopped")} ${bold(m.name)} removed`);
			} catch (e) {
				if (!isSweepSkippable(e)) throw e;
				failed++;
				console.error(`${statusIcon("error")} ${bold(m.name)}: ${e.message}${e.installHint ? `\n  Hint: ${e.installHint}` : ""}`);
			}
		}
		if (failed > 0) process.exit(1);
		return;
	}

	const name = positional[0] ?? flag(flags, "name");

	if (!name) {
		const machines = QuickCHR.list();
		await printMachineListWithTip("remove", machines, (m) => m.status === "running" ? "(stop first)" : undefined);
		return;
	}

	// A machine.json that does not parse throws out of get(), because a lookup by name
	// must not answer "no such machine" about a directory that exists (#165). `remove`
	// is the command whose job is to clear that state, so here it routes into the
	// orphan path below instead of surfacing the error (#155).
	let instance: ReturnType<typeof QuickCHR.get> = null;
	try {
		instance = QuickCHR.get(name);
	} catch { /* unreadable state → orphan */ }
	if (!instance) {
		// A half-created directory is unremovable any other way, and `remove` naming it
		// in the "not found" list while refusing to delete it was the worst of both (#155).
		if (QuickCHR.removeOrphan(name)) {
			console.log(`${bold(name)} removed (leftover directory — no readable machine.json).`);
			return;
		}
		console.error(machineNotFoundMessage(name));
		process.exit(1);
	}

	await instance.remove();
	console.log(`${bold(name)} removed.`);
}

async function cmdClean(argv: string[]) {
	const { flags, positional } = parseFlags(argv);
	const { QuickCHR } = await import("../lib/quickchr.ts");
	const { bold, statusIcon, machineNotFoundMessage } = await import("./format.ts");

	// --all: clean every machine
	if (flagBool(flags, "all")) {
		const machines = QuickCHR.list();
		if (machines.length === 0) {
			console.log("No instances.");
			return;
		}
		let failed = 0;
		for (const m of machines) {
			const instance = QuickCHR.get(m.name);
			if (!instance) continue;
			try {
				await instance.clean();
				console.log(`${statusIcon("stopped")} ${bold(m.name)} reset to fresh image.`);
			} catch (e) {
				if (!isSweepSkippable(e)) throw e;
				failed++;
				console.error(`${statusIcon("error")} ${bold(m.name)}: ${e.message}${e.installHint ? `\n  Hint: ${e.installHint}` : ""}`);
			}
		}
		if (failed > 0) process.exit(1);
		return;
	}

	const name = positional[0] ?? flag(flags, "name");

	if (!name) {
		const machines = QuickCHR.list();
		await printMachineListWithTip("clean", machines);
		return;
	}

	const instance = QuickCHR.get(name);
	if (!instance) {
		console.error(machineNotFoundMessage(name));
		process.exit(1);
	}

	await instance.clean();
	console.log(`${bold(name)} reset to fresh image.`);
}

/** `resolved` carries credentials `set` already read: a file is read once per command,
 *  so one removed between the check and the license step cannot fail it half-applied. */
async function applyLicense(argv: string[], resolved?: { account?: string | undefined; password?: string | undefined }) {
	const { flags, positional } = parseFlags(argv);
	const { QuickCHR } = await import("../lib/quickchr.ts");
	const { bold, machineNotFoundMessage } = await import("./format.ts");

	const name = positional[0] ?? flag(flags, "name");

	if (!name) {
		console.error("Usage: quickchr set <name> --license [--level=p1|p10|p-unlimited]");
		process.exit(1);
	}

	const instance = QuickCHR.get(name);
	if (!instance) {
		console.error(machineNotFoundMessage(name));
		process.exit(1);
	}
	if (instance.state.status !== "running") {
		console.error(`Machine "${name}" is not running.`);
		process.exit(1);
	}
	// Before any credential prompt: instance.license() refuses RouterOS 6 too, but only
	// after the user has typed a MikroTik password for nothing.
	const { assertProvisioningSupportedVersion } = await import("../lib/versions.ts");
	assertProvisioningSupportedVersion(instance.state.version, "apply a license");

	const valueless = valuelessFlags(flags, SET_FLAGS);
	if (valueless.length) throw new QuickCHRError("INVALID_ARGUMENT", valuelessFlagMessage(valueless, "license"));
	let { account, password } = resolved ?? licenseCredentialInputs(licenseInputsFromFlags(flags), "");
	const { normalizeLicenseLevel } = await import("../lib/license.ts");
	const level = normalizeLicenseLevel(flag(flags, "level") ?? "p1");

	if (!account || !password) {
		const { getStoredCredentials, credentialStorageLabel } = await import("../lib/credentials.ts");
		const stored = await getStoredCredentials();
		if (stored) {
			account = stored.account;
			password = stored.password;
			console.log(`Using stored credentials (${credentialStorageLabel()})`);
		}
	}

	if (!account || !password) {
		if (isNoPrompt()) {
			console.error("No credentials found. Set MIKROTIK_WEB_ACCOUNT and MIKROTIK_WEB_PASSWORD, or pass --account/--password (quickchr no longer reads the OS keychain; run 'set --license' once on a terminal to save credentials to its config file).");
			process.exit(1);
		}

		const clack = await import("@clack/prompts");
		clack.intro("quickchr license — credentials needed");
		const acct = await clack.text({ message: "MikroTik account (email):", validate: (v) => v.trim() ? undefined : "Required" });
		if (clack.isCancel(acct)) { clack.cancel("Cancelled."); return; }
		const pass = await clack.password({ message: "MikroTik password:" });
		if (clack.isCancel(pass)) { clack.cancel("Cancelled."); return; }
		account = acct;
		password = pass;

		const { saveCredentials, credentialStorageLabel } = await import("../lib/credentials.ts");
		const save = await clack.confirm({ message: `Save credentials to ${credentialStorageLabel()}?`, initialValue: true });
		if (!clack.isCancel(save) && save) {
			await saveCredentials(account, password);
			clack.log.success(`Saved to ${credentialStorageLabel()}`);
		}
		clack.outro("");
	}

	const before = instance.state.licenseLevel ?? "free";
	console.log(`Applying license level=${level} to ${bold(name)}...`);
	await instance.license({ account: account as string, password: password as string, level });
	console.log(`License applied: ${before} → ${level}`);
}

/** `set` applies a change to a machine that has already booted.
 *
 *  It is the post-boot half of the provisioning flags, and deliberately narrow: only
 *  the steps that are safe to run against a guest whose configuration quickchr no
 *  longer knows get a home here (#176). `--license` is account-level. `--device-mode`
 *  is a capability flag — it gates whether a feature *can* run and describes nothing
 *  about how the guest is configured, so applying it later cannot clobber working
 *  config; the config it was blocking could not have been applied while it was off.
 *  `--package` is additive for the same reason: installing a package cannot rewrite
 *  config that drifted since boot (#24).
 *
 *  `--secure-login` is the one login step that has a home here (#280). It is additive
 *  and checked rather than a rewrite: it acts as the machine's stored login (verified
 *  first, never guessed), creates only the `quickchr` user — refusing if one exists
 *  that quickchr holds no password for — and keys only that user, so no existing
 *  login changes how it signs in. centrs needs it for `--via ssh` on machines created
 *  without the flag.
 *
 *  `--add-user` and `--disable-admin` stay excluded on purpose. They are working config
 *  rather than a capability, they collide with whatever has been created since, and
 *  they are the steps that drift. Their route stays `quickchr clean <name>` and a fresh
 *  provisioning run. */
async function cmdSet(argv: string[]) {
	const { flags, positional } = parseFlags(argv);
	// Positional first, `--name` as the fallback — the same order `applyLicense` uses,
	// which `set --license` delegates to. Without this `quickchr set --name lab
	// --license` printed a usage error while `quickchr license --name lab` worked.
	const name = positional[0] ?? flag(flags, "name");

	const usage = "Usage: quickchr set <name> [--license [--level=p1|p10|p-unlimited]] [--package <pkg>[,<pkg>...]] [--device-mode <mode>] [--device-mode-enable <features>] [--device-mode-disable <features>] [--qemu-arg <arg>] [--clear-qemu-args] [--receive <spec>] [--no-receive <name>] [--secure-login] | quickchr set <name> [--remove-network <etherN|spec>] [--add-network <spec>] | quickchr set <name> --link <etherN>=up|down [--link ...] | quickchr set <name> --capture <etherN>=on|off [--capture ...] | quickchr set <name> --fault <etherN>=egress|ingress|both|none [--fault ...]";
	if (!name) {
		console.error(usage);
		process.exit(1);
	}

	const valueless = valuelessFlags(flags, SET_FLAGS);
	if (valueless.length > 0) {
		console.error(valuelessFlagMessage(valueless, "set"));
		process.exit(1);
	}

	if (flags["device-mode"] === false) {
		// `--no-device-mode` means "skip device-mode provisioning" on add/start. There is
		// nothing to skip in an imperative set, so honouring it would be accepting a flag
		// and doing nothing — the failure this whole area exists to stop.
		console.error("--no-device-mode is a provisioning flag for 'add'/'start' (skip the step); 'set' applies a change, so pass a mode or a feature list instead.");
		process.exit(1);
	}
	if (flags["secure-login"] === false) {
		// Same reasoning: there is no managed login to "skip" on a booted machine, and
		// 'set' never removes one.
		console.error("--no-secure-login is a provisioning flag for 'add'/'start' (skip the managed login); 'set' only adds one. Pass --secure-login to add it.");
		process.exit(1);
	}
	const wantsSecureLogin = flagBool(flags, "secure-login");

	const wantsLicense = flagBool(flags, "license");
	if (!wantsLicense && ("account-file" in flags || "password-file" in flags)) {
		throw new QuickCHRError("INVALID_ARGUMENT", "--account-file and --password-file require set --license.");
	}
	// Read before anything applies: a bad or missing file refuses the whole call.
	const licenseCredentials = wantsLicense ? licenseCredentialInputs(licenseInputsFromFlags(flags), "") : undefined;
	const packages = csvList(flagList(flags, "package"));
	const deviceMode = deviceModeFromFlags(flags);
	const qemuArgs = flagList(flags, "qemu-arg");
	const clearQemuArgs = flagBool(flags, "clear-qemu-args");
	const wantsQemuArgs = qemuArgs.length > 0 || clearQemuArgs;
	if (qemuArgs.length > 0 && clearQemuArgs) {
		throw new QuickCHRError("INVALID_ARGUMENT", "--qemu-arg and --clear-qemu-args conflict: --qemu-arg already replaces the recorded args wholesale");
	}

	// Parsed before anything applies, so a bad spec refuses the whole call.
	const receiveAdd = flagList(flags, "receive").map(parseReceiveSpec);
	const receiveRemove = flagList(flags, "no-receive");
	const wantsReceive = receiveAdd.length > 0 || receiveRemove.length > 0;

	// Every --link assignment is parsed before any applies (#334). Read per occurrence
	// from argv: the merged flags lose a bare `--link` (or `--no-link`) once a later
	// occurrence carries a value, and the batch would then apply without it.
	// --capture (#338) the same way, and both are scanned and parsed before either acts:
	// a malformed `--no-capture=off` next to a valid --link must refuse the call, not be
	// skipped once the link change has run.
	const linkScan = linkFlagValues(argv);
	if (linkScan.error) throw new QuickCHRError("INVALID_ARGUMENT", linkScan.error);
	const captureScan = portAssignmentFlagValues(argv, "capture");
	if (captureScan.error) throw new QuickCHRError("INVALID_ARGUMENT", captureScan.error);
	const faultScan = portAssignmentFlagValues(argv, "fault");
	if (faultScan.error) throw new QuickCHRError("INVALID_ARGUMENT", faultScan.error);
	// --add-network / --remove-network too (#408): a malformed `--no-add-network=…` next to
	// a --link is not in SET_FLAGS, so the --link branch would run and skip it.
	const networkScan = networkFlagValues(argv);
	if (networkScan.error) throw new QuickCHRError("INVALID_ARGUMENT", networkScan.error);
	const linkValues = linkScan.values;
	const { parseLinkAssignments } = await import("../lib/link.ts");
	const { parseCaptureAssignments } = await import("../lib/capture.ts");
	const { parseFaultAssignments } = await import("../lib/fault.ts");
	const parsedLinks = linkValues.length > 0 ? parseLinkAssignments(linkValues) : undefined;
	const parsedCaptures = captureScan.values.length > 0 ? parseCaptureAssignments(captureScan.values) : undefined;
	const parsedFaults = faultScan.values.length > 0 ? parseFaultAssignments(faultScan.values) : undefined;
	if (linkValues.length > 0) {
		const links = parsedLinks ?? {};
		// A runtime carrier fault stays clear of reboots and stopped-only changes: a
		// device-mode power cycle starts a new QEMU with every NIC up, a package install
		// reboots the guest, and --qemu-arg needs a stopped machine. Presence, not effect: an
		// empty `--package=` or a stray `--level` is refused too, not dropped.
		const others = SET_FLAGS.filter((key) => key !== "link" && key !== "name" && key in flags).map((key) => `--${key}`);
		if (others.length > 0) {
			throw new QuickCHRError("INVALID_ARGUMENT", `--link cannot be combined with ${others.join(", ")}: run them as separate 'quickchr set' calls.`);
		}
		await applyLinkChange(name, links);
		return;
	}

	// --capture: runtime only and on its own, like --link, since a power cycle or a
	// stopped-only change would cross it.
	if (parsedCaptures) {
		const captures = parsedCaptures;
		const others = SET_FLAGS.filter((key) => key !== "capture" && key !== "name" && key in flags).map((key) => `--${key}`);
		if (others.length > 0) {
			throw new QuickCHRError("INVALID_ARGUMENT", `--capture cannot be combined with ${others.join(", ")}: run them as separate 'quickchr set' calls.`);
		}
		await applyCaptureChange(name, captures);
		return;
	}

	// --fault (#369): runtime only and on its own, like --link: a new QEMU starts with
	// no fault, so a power cycle in the same call would silently undo it.
	if (parsedFaults) {
		const others = SET_FLAGS.filter((key) => key !== "fault" && key !== "name" && key in flags).map((key) => `--${key}`);
		if (others.length > 0) {
			throw new QuickCHRError("INVALID_ARGUMENT", `--fault cannot be combined with ${others.join(", ")}: run them as separate 'quickchr set' calls.`);
		}
		await applyFaultChange(name, parsedFaults);
		return;
	}

	// --add-network / --remove-network (#408): stopped only, so on their own, like --link
	// is running only: every other set flag either needs a running machine or is a
	// separate change that a refusal here should not take down with it.
	// Every occurrence is read from argv (a bare one is an error, not overwritten), and
	// every other flag is refused, not ignored: `set` tolerates stray flags elsewhere, but
	// this saves a change, and `--dry-run` or a stray `--add-user` must not ride along
	// unnoticed (#453 review). Scanned with --link and the others above.
	if (networkScan.add.length > 0 || networkScan.remove.length > 0 || "add-network" in flags || "remove-network" in flags) {
		const others = Object.keys(flags).filter((key) => key !== "add-network" && key !== "remove-network" && !(key === "name" && positional[0] === undefined)).map((key) => `--${key}`);
		if (others.length > 0) {
			throw new QuickCHRError("INVALID_ARGUMENT", `--add-network/--remove-network cannot be combined with ${others.join(", ")}: they only change the NIC list, so run anything else as a separate 'quickchr set' call.`);
		}
		if (positional.length > 1) {
			throw new QuickCHRError("INVALID_ARGUMENT", `Unexpected argument "${positional[1]}": give each NIC with its own --add-network or --remove-network.`);
		}
		// Parsed before anything applies, so a bad spec refuses the whole call.
		await applyNetworkChange(name, networkScan.add.map(parseNetworkInput), networkScan.remove);
		return;
	}

	if (!wantsLicense && !deviceMode && packages.length === 0 && !wantsQemuArgs && !wantsReceive && !wantsSecureLogin) {
		console.error("Nothing to set. Available flags: --license, --package, --device-mode, --device-mode-enable, --device-mode-disable, --qemu-arg, --clear-qemu-args, --receive, --no-receive, --secure-login, --link, --capture, --fault, --add-network, --remove-network");
		process.exit(1);
	}

	// Recorded args first: they need a stopped machine, and failing fast here
	// keeps a running-machine refusal from racing a device-mode power cycle.
	if (wantsQemuArgs) await applyQemuArgsChange(name, qemuArgs, clearQemuArgs);
	// Receive slots are a reservation only — no guest I/O, no reboot — so they go
	// before anything that power-cycles the guest.
	if (wantsReceive) await applyReceiveChange(name, receiveAdd, receiveRemove);

	// Device-mode next: it power-cycles the guest, and anything applied beforehand
	// would be read back across a reboot it did not expect. Packages after that — they
	// reboot too. The managed login after the reboots, so its batch-login check runs
	// against the guest as it will stay. The license last; it takes effect immediately.
	if (deviceMode) await applyDeviceModeChange(name, deviceMode);
	if (packages.length > 0) await applyPackageChange(name, packages);
	if (wantsSecureLogin) await applySecureLoginChange(name);
	if (wantsLicense) {
		// One argv element per occurrence: an array joined into `--level=p1,p10` would
		// reach applyLicense as the single value "p1,p10" instead of last-wins `p10`.
		const subcmdArgs = [name, ...Object.entries(flags).flatMap(([k, v]) =>
			v === true ? [`--${k}`] : Array.isArray(v) ? v.map((x) => `--${k}=${x}`) : [`--${k}=${v}`]), ...positional.slice(1)];
		await applyLicense(subcmdArgs, licenseCredentials);
	}
}

/** `set <name> --link etherN=up|down…` (#334): carrier on this machine's own NICs,
 *  through `ChrInstance.link()`. Runtime only — nothing is recorded, and the far end
 *  of a socket link is untouched. */
async function applyLinkChange(name: string, links: Record<string, LinkState>) {
	const { QuickCHR } = await import("../lib/quickchr.ts");
	const { bold, machineNotFoundMessage } = await import("./format.ts");
	const { formatLinkChanges, normalizeLinkChanges } = await import("../lib/link.ts");

	const instance = QuickCHR.get(name);
	if (!instance) {
		console.error(machineNotFoundMessage(name));
		process.exit(1);
	}
	await instance.link(links);
	console.log(`Link on ${bold(name)}: ${formatLinkChanges(normalizeLinkChanges(links))}`);
}

/** `set <name> --capture etherN=on|off…` (#338): switch the capture filter a NIC was
 *  created with, through `ChrInstance.capture()`. Runtime only. */
async function applyCaptureChange(name: string, captures: Record<string, CaptureState>) {
	const { QuickCHR } = await import("../lib/quickchr.ts");
	const { bold, machineNotFoundMessage } = await import("./format.ts");
	const { formatCaptureChanges, normalizeCaptureChanges } = await import("../lib/capture.ts");

	const instance = QuickCHR.get(name);
	if (!instance) {
		console.error(machineNotFoundMessage(name));
		process.exit(1);
	}
	const changes = normalizeCaptureChanges(captures);
	await instance.capture(captures);
	const files = instance.captureFiles();
	console.log(`Capture on ${bold(name)}: ${formatCaptureChanges(changes)}`);
	for (const c of changes) if (files[c.port]) console.log(`  ${c.port}: ${files[c.port]}`);
}

/** `set <name> --fault etherN=egress|ingress|both|none…` (#369): drop frames one way
 *  (or both) on this machine's NICs with carrier kept up, through `ChrInstance.fault()`.
 *  Runtime only. */
async function applyFaultChange(name: string, faults: Record<string, NicFault | null>) {
	const { QuickCHR } = await import("../lib/quickchr.ts");
	const { bold, machineNotFoundMessage } = await import("./format.ts");
	const { formatFaultChanges, normalizeFaultChanges } = await import("../lib/fault.ts");

	const instance = QuickCHR.get(name);
	if (!instance) {
		console.error(machineNotFoundMessage(name));
		process.exit(1);
	}
	await instance.fault(faults);
	console.log(`Fault on ${bold(name)}: ${formatFaultChanges(normalizeFaultChanges(faults))}`);
}

/** `set <name> --add-network <spec> / --remove-network <etherN|spec>` (#408): change a
 *  stopped machine's NICs through `ChrInstance.changeNetworks()`. Removals first. */
async function applyNetworkChange(name: string, add: NetworkInput[], remove: string[]) {
	const { changeNetworks } = await import("../lib/quickchr.ts");
	const { loadMachine, resolveMachineName } = await import("../lib/state.ts");
	const { bold, dim, formatNetworks, machineNotFoundMessage } = await import("./format.ts");
	const { describeDhcpPlan } = await import("../lib/dhcp-plan.ts");
	const { describeStaticAddressPlan } = await import("../lib/static-address.ts");
	const { shellQuote } = await import("../lib/names.ts");

	// Not QuickCHR.get(): its status refresh saves a dead pid as stopped before the edit is
	// validated, so a refused edit would still change machine.json (#453 CodeRabbit review).
	// changeNetworks() settles a stale record itself, once nothing can refuse.
	const state = loadMachine(resolveMachineName(name));
	if (!state) {
		console.error(machineNotFoundMessage(name));
		process.exit(1);
	}
	const result = await changeNetworks(state, { add, remove });
	const machine = state.name;
	for (const { port, network } of result.removed) {
		console.log(`Removed ${port} (${formatNetworks([network])}) from ${bold(machine)}.`);
	}
	for (const port of result.added) {
		const i = Number(port.slice("ether".length)) - 1;
		const nic = result.networks[i];
		if (nic) console.log(`Added ${port} (${formatNetworks([nic])}) to ${bold(machine)}.`);
	}
	console.log(`NICs: ${result.networks.map((n, i) => `ether${i + 1} ${formatNetworks([n])}`).join(", ") || "none"}`);
	for (const warning of result.warnings) console.error(`Warning: ${warning}`);
	if (result.firstBoot) {
		const dhcp = describeDhcpPlan(result.networks);
		const addresses = describeStaticAddressPlan(result.networks);
		if (dhcp) console.log(dim(`  First boot adds DHCP clients: ${dhcp}`));
		if (addresses) console.log(dim(`  First boot adds static addresses: ${addresses}`));
	} else if (result.guestCommands.length > 0) {
		console.log("The machine has booted, so quickchr adds no DHCP client to the new NIC. After the next start, run in RouterOS:");
		for (const command of result.guestCommands) console.log(`  ${command}`);
	}
	console.log(dim(`  Takes effect on the next start: quickchr start ${shellQuote(machine)}`));
}

/** `set <name> --qemu-arg…` — the recovery route for recorded passthrough.
 *
 *  Boot config, not provisioning: it takes effect on the next start, so the
 *  machine must be stopped — accepting it on a running machine would promise a
 *  change that cannot happen until reboot. Replaces the recorded args wholesale
 *  (one element per flag, like `add`); `--clear-qemu-args` drops them. A bad
 *  recorded arg otherwise fails every start until `machine.json` is hand-edited;
 *  this is the supported way back. */
async function applyQemuArgsChange(name: string, qemuArgs: string[], clear: boolean) {
	const { QuickCHR } = await import("../lib/quickchr.ts");
	const { bold, machineNotFoundMessage } = await import("./format.ts");
	const { loadMachine, saveMachine } = await import("../lib/state.ts");

	const instance = QuickCHR.get(name);
	if (!instance) {
		console.error(machineNotFoundMessage(name));
		process.exit(1);
	}
	if (instance.state.status === "running") {
		console.error(`Machine "${name}" is running — stop it first: qemuArgs apply at boot, so 'set' only records them on a stopped machine.`);
		process.exit(1);
	}
	// The saved spelling, not the typed one: names are case-insensitive (#417).
	const current = loadMachine(instance.state.name);
	if (!current) {
		console.error(machineNotFoundMessage(name));
		process.exit(1);
	}
	current.qemuArgs = clear ? undefined : [...qemuArgs];
	saveMachine(current);
	instance.state.qemuArgs = current.qemuArgs;
	if (clear) {
		console.log(`Cleared recorded QEMU args on ${bold(name)} — the next start boots without passthrough.`);
	} else {
		console.log(`Recorded QEMU args on ${bold(name)}: ${qemuArgs.join(" ")}`);
	}
}

/** `set <name> --receive <spec> / --no-receive <name>` (#299). A receive slot is a
 *  host-port reservation with no QEMU side, so it applies to a running or stopped
 *  machine alike, immediately. Removals first, so `--no-receive tzsp --receive
 *  tzsp:37009` moves a slot in one call. */
async function applyReceiveChange(name: string, add: ReceivePort[], remove: string[]) {
	const { QuickCHR, changeReceivePortsDetailed } = await import("../lib/quickchr.ts");
	const { bold, formatReceive, machineNotFoundMessage } = await import("./format.ts");

	const instance = QuickCHR.get(name);
	if (!instance) {
		console.error(machineNotFoundMessage(name));
		process.exit(1);
	}
	// One change, validated and saved once: a refused --receive leaves the removals
	// undone too, so moving a slot cannot lose it. `before` is what the locked record
	// held, not this handle's snapshot, so the removal report is true.
	const { before, after } = await changeReceivePortsDetailed(instance.state, { add, remove });
	for (const slot of remove) {
		const key = slot.trim().toLowerCase();
		const had = before.some((r) => r.name === key);
		const reAdded = add.some((r) => r.name === key);
		if (!had) console.log(`${bold(name)} has no receive slot "${slot}" — nothing to remove.`);
		else if (!reAdded) console.log(`Removed receive slot "${key}" from ${bold(name)}.`);
	}
	for (const spec of add) {
		const slot = after.find((r) => r.name === spec.name) ?? spec;
		console.log(`Receive on ${bold(name)}: ${formatReceive([slot])}`);
	}
	if (add.length > 0) {
		console.log("  Guest sends to the 10.0.2.2 address; bind the 127.0.0.1 port unconnected on the host.");
	}
}

/** `set <name> --device-mode…` — the post-boot route the refusal names.
 *
 *  Device-mode needs a **power cycle**: RouterOS will not apply it otherwise, and
 *  `/system/device-mode/update` issued from inside the guest simply never returns,
 *  because it is waiting for a power cycle it cannot perform on itself. quickchr owns
 *  the power button, which is why this lives here and not in a tool that talks to a
 *  router over the network. */
async function applyDeviceModeChange(name: string, deviceMode: DeviceModeOptions) {
	const { QuickCHR } = await import("../lib/quickchr.ts");
	const { bold, dim, machineNotFoundMessage } = await import("./format.ts");
	const { formatDeviceModeSelection, resolveDeviceModeOptions } = await import("../lib/device-mode.ts");
	const { shellQuote } = await import("../lib/names.ts");

	const instance = QuickCHR.get(name);
	if (!instance) {
		console.error(machineNotFoundMessage(name));
		process.exit(1);
	}

	// Before announcing a change that cannot happen (setDeviceMode() refuses it as well).
	const { assertProvisioningSupportedVersion } = await import("../lib/versions.ts");
	assertProvisioningSupportedVersion(instance.state.version, "set device-mode");

	const selection = formatDeviceModeSelection(resolveDeviceModeOptions(deviceMode));
	console.log(`Setting device-mode on ${bold(name)}: ${selection}`);
	// Hedged on purpose: a request the guest already satisfies costs nothing, and
	// setDeviceMode() skips the power cycle in that case. Promising a restart before
	// reading the guest would make the quiet no-op look like a failure to restart.
	console.log(dim("  RouterOS only applies device-mode across a power cycle, so any setting that moves restarts the machine."));
	// setDeviceMode() checks the preconditions (running, user-mode NIC), prints the
	// settings that will actually move, and skips the power cycle when none would.
	await instance.setDeviceMode(deviceMode);
	// Quoted for the same reason the refusal routes are: a legacy machine name can
	// contain a space, and an unquoted read-back hint would name a different machine.
	console.log(`Device-mode set. Read it back with: quickchr get ${shellQuote(name)} device-mode`);
}

/** `set <name> --secure-login` — the post-boot route the refusal names (#280).
 *
 *  Wraps `setSecureLogin()`: makes a running machine look as if it had been created
 *  with `--secure-login`. Exits non-zero when the key is installed but the batch login
 *  does not verify — the descriptor would not advertise it, so it is not a success. */
async function applySecureLoginChange(name: string) {
	const { QuickCHR } = await import("../lib/quickchr.ts");
	const { bold, machineNotFoundMessage } = await import("./format.ts");
	const { shellQuote } = await import("../lib/names.ts");
	const { instanceCredentialStorageLabel } = await import("../lib/credentials.ts");
	const { assertProvisioningSupportedVersion } = await import("../lib/versions.ts");

	const instance = QuickCHR.get(name);
	if (!instance) {
		console.error(machineNotFoundMessage(name));
		process.exit(1);
	}
	assertProvisioningSupportedVersion(instance.state.version, "set secure-login");

	console.log(`Setting up the managed login on ${bold(name)}...`);
	const result = await instance.setSecureLogin();
	// The login switch is reported from `previousUser`, not `createdUser`: a run that
	// finishes an earlier, interrupted one finds `quickchr` already created but still
	// switches the stored login to it.
	if (result.previousUser === "quickchr") {
		console.log(`  User "quickchr" is already the stored login — re-checked its key.`);
	} else {
		console.log(result.createdUser
			? `  Created user "quickchr" as "${result.previousUser}"; its password is saved to ${instanceCredentialStorageLabel()}.`
			: `  Finished setting up user "quickchr", created by an earlier run; its password is saved to ${instanceCredentialStorageLabel()}.`);
		console.log(`  quickchr's stored login switched from "${result.previousUser}" to "quickchr".`);
		if (result.previousUser !== "admin") {
			console.log(`  "${result.previousUser}" keeps the password you gave it. quickchr no longer stores it.`);
		}
	}
	console.log(`Managed login ready: SSH key ${result.managedSshKey.privateKeyPath} passed a batch login as "quickchr".`);
	console.log(`See it with: quickchr inspect ${shellQuote(name)}`);
}

/** `set <name> --package …` — the post-boot route the refusal names (#24).
 *
 *  Wraps `installPackage()`: uploads the packages over SCP, reboots to activate
 *  them, and waits for REST to come back. Installed packages are recorded in
 *  `machine.json`, so a later `start` passing the same packages is a recognised
 *  no-op instead of a refusal. */
async function applyPackageChange(name: string, packages: string[]) {
	const { QuickCHR } = await import("../lib/quickchr.ts");
	const { bold, machineNotFoundMessage } = await import("./format.ts");
	const { shellQuote } = await import("../lib/names.ts");

	const instance = QuickCHR.get(name);
	if (!instance) {
		console.error(machineNotFoundMessage(name));
		process.exit(1);
	}

	// Before announcing an install that cannot happen (installPackage() refuses it as well).
	const { assertProvisioningSupportedVersion } = await import("../lib/versions.ts");
	assertProvisioningSupportedVersion(instance.state.version, "install packages");
	// The cheap local checks before the announcement too: a stopped machine and
	// a missing user-mode NIC are refused from state alone, with no guest I/O.
	// (installPackage() checks again under the machine lock.)
	const { assertPackageApplicable } = await import("../lib/quickchr.ts");
	assertPackageApplicable(instance.state);

	console.log(`Installing packages on ${bold(name)}: ${packages.join(", ")}`);
	// installPackage() probes REST reachability and warns about names it cannot
	// find in all_packages.
	const installed = await instance.installPackage(packages);
	if (installed.length === 0) {
		console.error(`None of the requested packages were found for RouterOS ${instance.state.version} (${instance.state.arch}): ${packages.join(", ")}`);
		process.exit(1);
	}
	const plural = installed.length === 1 ? "" : "s";
	console.log(`Installed ${installed.length} package${plural} on ${bold(name)}: ${installed.join(", ")} (machine rebooted to activate).`);
	// Quoted for the same reason the refusal routes are: a legacy machine name can
	// contain a space, and an unquoted read-back hint would name a different machine.
	console.log(`Verify with: quickchr exec ${shellQuote(name)} "/system/package/print"`);
}

async function cmdLicense(argv: string[]) {
	await applyLicense(argv);
}


async function cmdDisk(argv: string[]) {
	const { flags, positional } = parseFlags(argv);
	const name = positional[0];
	const asJson = flagBool(flags, "json");

	if (!name) {
		const { QuickCHR } = await import("../lib/quickchr.ts");
		const machines = QuickCHR.list();
		// The picker's rows as the document, exit 0 like the text form; the tip that
		// follows the text picker has no place in it.
		if (asJson) {
			console.log(JSON.stringify(machines.map((m) => ({ name: m.name, status: m.status, version: m.version, arch: m.arch })), null, 2));
			return;
		}
		await printMachineListWithTip("disk", machines, undefined, false);
		return;
	}

	const { QuickCHR } = await import("../lib/quickchr.ts");
	const { bold, dim, formatBytes, machineNotFoundMessage, table } = await import("./format.ts");
	const { bootDiskFormatOf, bootDiskPath, getDiskInfo } = await import("../lib/disk.ts");
	const { existsSync } = await import("node:fs");
	const { findQemuImg } = await import("../lib/platform.ts");

	const machine = QuickCHR.get(name);
	if (!machine) {
		console.error(machineNotFoundMessage(name));
		process.exit(1);
	}

	const state = machine.state;
	const qemuImg = findQemuImg();

	// Sizes come from `qemu-img info`; `null` when it is not installed, the file is not
	// there yet (an extra disk is created at first start), or qemu-img could not read it.
	const describe = async (id: string, format: string, path: string) => {
		const exists = existsSync(path);
		let virtualSize: number | null = null;
		let actualSize: number | null = null;
		if (qemuImg && exists) {
			try {
				const info = await getDiskInfo(path);
				virtualSize = info.virtualSize;
				actualSize = info.actualSize;
			} catch { /* sizes stay null */ }
		}
		return { id, format, path, exists, virtualSize, actualSize };
	};

	const bootFormat = bootDiskFormatOf(state);
	const disks = [await describe("boot", bootFormat, bootDiskPath(state.machineDir, bootFormat))];
	for (let i = 0; i < (state.extraDisks?.length ?? 0); i++) {
		disks.push(await describe(`disk${i + 1}`, "qcow2", join(state.machineDir, `disk${i + 1}.qcow2`)));
	}

	if (asJson) {
		console.log(JSON.stringify({ name: state.name, qemuImg: qemuImg !== undefined, disks }, null, 2));
		return;
	}

	console.log(bold(`Disks for ${state.name}\n`));
	const rows = disks.map((d) => [
		d.id,
		d.format,
		d.virtualSize === null ? "-" : formatBytes(d.virtualSize),
		d.actualSize === null ? "-" : formatBytes(d.actualSize),
		d.exists ? dim(d.path) : dim("(not created)"),
	]);
	console.log(table(["Disk", "Format", "Virtual", "Actual", "Path"], rows, { indent: "  " }));

	if (!qemuImg) {
		console.log(dim(`\n  (install qemu-img for disk size details)`));
	}
}

async function cmdSnapshot(argv: string[]) {
	const { flags, positional } = parseFlags(argv);
	const name = positional[0];
	const subcmd = positional[1] ?? "list";
	const snapName = positional[2];
	const jsonOutput = flagBool(flags, "json");

	if (!name || name === "help" || name === "--help" || name === "-h") {
		printCommandHelp("snapshot");
		return;
	}

	const { QuickCHR } = await import("../lib/quickchr.ts");
	const { bold, dim, machineNotFoundMessage } = await import("./format.ts");
	const { formatSnapshotTable, formatDiskSize } = await import("../lib/disk.ts");

	const instance = QuickCHR.get(name);
	if (!instance) {
		console.error(machineNotFoundMessage(name));
		process.exit(1);
	}

	const format = instance.state.bootDiskFormat ?? (instance.state.bootSize ? "qcow2" : "raw");
	if (format !== "qcow2") {
		console.error(`Snapshots require a qcow2 boot disk. "${name}" uses ${format}.`);
		console.error(dim("Hint: recreate with --boot-disk-format=qcow2 or --boot-size=<size>."));
		process.exit(1);
	}

	switch (subcmd) {
		case "list":
		case "ls": {
			const snaps = await instance.snapshot.list();
			if (jsonOutput) {
				console.log(JSON.stringify(snaps, null, 2));
			} else if (snaps.length === 0) {
				console.log("No snapshots.");
			} else {
				console.log(bold(`Snapshots for ${name}\n`));
				console.log(formatSnapshotTable(snaps));
			}
			break;
		}
		case "save": {
			const snap = await instance.snapshot.save(snapName);
			if (jsonOutput) {
				console.log(JSON.stringify(snap, null, 2));
			} else {
				console.log(`Saved snapshot ${bold(snap.name)} (${formatDiskSize(snap.vmStateSize)})`);
			}
			break;
		}
		case "load": {
			if (!snapName) {
				const snaps = await instance.snapshot.list();
				if (snaps.length > 0 && snaps.length <= 5) {
					console.error(`Usage: quickchr snapshot ${name} load <snapshot-name>`);
					console.error(dim(`  Available: ${snaps.map((s) => s.name).join(", ")}`));
				} else {
					console.error(`Usage: quickchr snapshot ${name} load <snapshot-name>`);
					if (snaps.length > 5) console.error(dim(`  Run 'quickchr snapshot ${name} list' to see all snapshots.`));
					else console.error(dim(`  No snapshots yet. Run: quickchr snapshot ${name} save`));
				}
				process.exit(1);
			}
			await instance.snapshot.load(snapName);
			if (jsonOutput) console.log(JSON.stringify({ machine: instance.state.name, snapshot: snapName, action: "loaded" }, null, 2));
			else console.log(`Loaded snapshot ${bold(snapName)}`);
			break;
		}
		case "delete":
		case "rm": {
			if (!snapName) {
				const snaps = await instance.snapshot.list();
				if (snaps.length > 0 && snaps.length <= 5) {
					console.error(`Usage: quickchr snapshot ${name} delete <snapshot-name>`);
					console.error(dim(`  Available: ${snaps.map((s) => s.name).join(", ")}`));
				} else {
					console.error(`Usage: quickchr snapshot ${name} delete <snapshot-name>`);
					if (snaps.length > 5) console.error(dim(`  Run 'quickchr snapshot ${name} list' to see all snapshots.`));
				}
				process.exit(1);
			}
			await instance.snapshot.delete(snapName);
			if (jsonOutput) console.log(JSON.stringify({ machine: instance.state.name, snapshot: snapName, action: "deleted" }, null, 2));
			else console.log(`Deleted snapshot ${bold(snapName)}`);
			break;
		}
		default:
			console.error(`Unknown snapshot subcommand: ${subcmd}`);
			printCommandHelp("snapshot");
			process.exit(1);
	}
}

async function cmdNetworks(argv: string[]) {
	// The subcommand is the first positional, not argv[0]: `networks --json` is the
	// overview with a flag, not a subcommand named "--json".
	const { flags, positional } = parseFlags(argv);
	const subcmd = positional[0];
	const rest = subcmd === undefined ? argv : argv.filter((_, i) => i !== argv.indexOf(subcmd));

	if (subcmd === "help") {
		showNetworksHelp();
		return;
	}

	if (subcmd === "interfaces") {
		await showInterfaces(flagBool(flags, "json"));
		return;
	}

	if (subcmd === "sockets") {
		await handleSockets(rest);
		return;
	}

	if (subcmd === "create" || subcmd === "status" || subcmd === "restart" || subcmd === "remove") {
		await handleManagedNetworks(subcmd, rest);
		return;
	}

	if (subcmd) {
		console.error(`Unknown networks subcommand: ${subcmd}\nRun 'quickchr networks help' for usage.`);
		process.exit(1);
	}

	await showNetworkOverview(flagBool(flags, "json"));
}

async function showNetworkOverview(asJson = false) {
	const { detectPlatform, detectPhysicalInterfaces } = await import("../lib/platform.ts");
	const { scanNamedSockets } = await import("../lib/socket-registry.ts");
	const { describeSocketTransport, probeSocketVmnetSockets, describeSocketVmnetProbe } = await import("../lib/network.ts");
	const { statusIcon, bold, dim } = await import("./format.ts");

	const platform = await detectPlatform();
	const interfaces = detectPhysicalInterfaces();
	const { sockets, unreadable } = scanNamedSockets();
	const vmnet = platform.socketVmnet;
	const probed = vmnet ? await probeSocketVmnetSockets(vmnet) : [];
	const sharedUp = probed.some((s) => s.specifier === "shared" && s.probe.state === "accepting");

	const osLabel = platform.os === "darwin" ? "macOS" : platform.os === "linux" ? "Linux" : "Windows";

	if (asJson) {
		// The same facts as the text, without the prose. `specifiers` lists the forms a
		// machine can be given on this host; `available` is false for one that needs
		// something not set up (shared without its socket_vmnet daemon).
		const specifiers: Array<{ specifier: string; available: boolean }> = [{ specifier: "user", available: true }];
		if (platform.os === "darwin") {
			// A bridge is usable through a managed socket_vmnet socket that accepts (listed
			// per interface), or natively as root; without either, `bridged:<iface>` is
			// refused at start, so it is not reported available.
			specifiers.push({ specifier: "shared", available: sharedUp });
			for (const p of probed.filter((p) => p.specifier.startsWith("bridged:"))) {
				specifiers.push({ specifier: p.specifier, available: p.probe.state === "accepting" });
			}
			specifiers.push({ specifier: "bridged:<iface>", available: process.getuid?.() === 0 });
		}
		specifiers.push(
			{ specifier: "socket::<name>", available: true },
			{ specifier: "socket:listen:<port>", available: true },
			{ specifier: "socket:connect:<port>", available: true },
			{ specifier: "socket:mcast:<group>:<port>", available: platform.os === "linux" },
		);
		console.log(JSON.stringify({
			platform: { os: platform.os, hostArch: platform.hostArch },
			socketVmnet: platform.os !== "darwin" || !vmnet ? null : {
				daemon: vmnet.daemon ?? null,
				client: vmnet.client ?? null,
				sockets: probed.map((p) => ({ specifier: p.specifier, path: p.path, state: p.probe.state, text: describeSocketVmnetProbe(p.probe) })),
			},
			interfaces,
			specifiers,
			sockets: socketsJson(sockets, unreadable, describeSocketTransport),
		}, null, 2));
		return;
	}

	console.log(bold("Network Capabilities:\n"));

	console.log(`  Platform:       ${osLabel} (${platform.os}/${platform.hostArch})`);

	if (platform.os === "darwin") {
		if (vmnet) {
			const binaries = [vmnet.daemon, vmnet.client].filter((b): b is string => !!b);
			console.log(`  socket_vmnet:   ${binaries.length > 0 ? dim(binaries.join(", ")) : dim("no binaries found (sockets only)")}`);
			if (probed.length === 0) console.log("    Sockets:        none");
			for (const s of probed) {
				const icon = statusIcon(s.probe.state === "accepting" ? "ok" : "error");
				console.log(`    ${s.specifier.padEnd(16)}${icon} ${describeSocketVmnetProbe(s.probe)} ${dim(`(${s.path})`)}`);
			}
		} else {
			console.log(`  socket_vmnet:   ${statusIcon("error")} not installed`);
			console.log(`    Hint: quickchr networks create shared   (or bridged:<iface>; one sudo step)`);
		}
	} else {
		console.log(`  socket_vmnet:   ${dim("n/a (macOS only)")}`);
	}

	console.log();

	if (interfaces.length > 0) {
		console.log("  Physical Interfaces:");
		for (const iface of interfaces) {
			const aliasStr = iface.alias ? dim(`  (alias: ${iface.alias})`) : "";
			const linkStr = iface.active === false ? dim("  no link") : "";
			console.log(`    ${iface.device.padEnd(6)}${iface.name}${aliasStr}${linkStr}`);
		}
	} else {
		console.log(`  Physical Interfaces: ${dim("none detected")}`);
	}

	console.log();
	console.log("  Available Specifiers:");
	console.log("    user              User-mode networking with port forwarding (default)");
	if (platform.os === "darwin") {
		if (sharedUp) {
			console.log("    shared            Shared network via socket_vmnet (rootless)");
		} else if (vmnet?.sharedSocket) {
			console.log(`    shared            ${dim("Shared daemon not running")}`);
		} else if (vmnet) {
			console.log(`    shared            ${dim("No shared socket_vmnet socket")}`);
		} else {
			console.log(`    shared            ${dim("Requires socket_vmnet")}`);
		}
		console.log("    bridged:<iface>   Bridge to host interface (e.g., bridged:en0, bridged:wifi)");
		console.log(dim("                      Managed by: quickchr networks create|status|restart|remove <net>"));
	}
	console.log("    socket::<name>    Named L2 link between CHR instances");
	console.log("    socket:listen:<port>  QEMU socket listen");
	console.log("    socket:connect:<port> QEMU socket connect");
	console.log("    socket:mcast:<group>:<port>  Multicast socket");

	console.log();
	if (sockets.length > 0 || unreadable.length > 0) {
		console.log("  Named Sockets:");
		for (const s of sockets) {
			const members = s.members.length > 0 ? dim(`  members: ${s.members.join(", ")}`) : "";
			// Not `port:${s.port}` — a dgram link has no port and printed `port:undefined`.
			console.log(`    ${s.name.padEnd(16)}${s.mode}  ${describeSocketTransport(s)}${members}`);
		}
		// Named, not dropped (#418): a link left out here looks free to recreate.
		for (const u of unreadable) {
			console.log(`    ${u.name.padEnd(16)}unreadable  ${u.path} ${u.problem}`);
			console.log(`    ${"".padEnd(16)}${dim(u.fix)}`);
		}
	} else {
		console.log("  Named Sockets:");
		console.log("    (none)");
	}
}

/** Machines that use this managed network. Running ones are judged by their live QEMU
 *  command line (see `machineUsesManagedNetwork`). Read-only on purpose, with no status
 *  refresh (which saves machine.json): this also runs under `sudo quickchr …`, and
 *  must not leave root-owned files in the data dir. So a machine recorded as running
 *  whose pid is gone (host reboot, unclean QEMU exit) is reported as stopped here
 *  without being saved. A machine with an unreadable machine.json cannot be judged and
 *  is returned in `unreadable`, so one broken machine does not block every network. */
async function machinesOnManagedNetwork(spec: import("../lib/vmnet-service.ts").ManagedNetworkSpec, socketPath?: string) {
	const { loadAllMachines, listUnreadableMachines } = await import("../lib/state.ts");
	const { isPidAlive } = await import("../lib/storage-lease.ts");
	const { machineUsesManagedNetwork } = await import("../lib/vmnet-service.ts");
	const liveArgs = (pid?: number): string | undefined => {
		if (!pid) return undefined;
		const ps = Bun.spawnSync(["ps", "-o", "args=", "-p", String(pid)], { stdout: "pipe", stderr: "pipe" });
		return ps.exitCode === 0 ? new TextDecoder().decode(ps.stdout) : undefined;
	};
	const attached = loadAllMachines()
		.map((m) => (m.status === "running" && !(m.pid && isPidAlive(m.pid)) ? { ...m, status: "stopped" as const, pid: undefined } : m))
		.filter((m) => machineUsesManagedNetwork(m, spec, { socketPath, liveArgs: m.status === "running" ? liveArgs(m.pid) : undefined }));
	return { attached, unreadable: listUnreadableMachines().map((u) => u.name) };
}

/** Under `sudo -H` (or root's own login) HOME is root's, so the data dir quickchr reads
 *  is root's and holds none of the invoking user's machines: the `remove` guard would
 *  see nothing attached. Refuse unless the data dir was named explicitly. */
async function assertInvokingUsersMachinesVisible(action: string): Promise<void> {
	const sudoUid = process.env.SUDO_UID;
	if (!sudoUid || process.env.QUICKCHR_DATA_DIR) return;
	const { statSync } = await import("node:fs");
	const { homedir } = await import("node:os");
	let owner: number | undefined;
	try {
		owner = statSync(homedir()).uid;
	} catch {
		owner = undefined;
	}
	if (owner !== Number(sudoUid)) {
		throw new QuickCHRError(
			"INVALID_ARGUMENT",
			`Under sudo with HOME=${homedir()}, quickchr cannot see ${process.env.SUDO_USER ?? "your"}'s machines, so it cannot tell which ones use this network.`,
			`Run 'quickchr networks ${action}' without sudo: it asks for sudo itself for the root step.`,
		);
	}
}

/** Output for the managed-network commands. In a terminal the whole flow is clack
 *  (plan note, confirm, result), like the rest of the interactive CLI. Without one it
 *  is plain text and never prompts: `--yes` is the consent. */
interface NetOut {
	interactive: boolean;
	plan(title: string, body: string): void;
	step(message: string): void;
	ok(message: string): void;
	fail(message: string): void;
	done(message?: string): void;
	confirm(message: string, initialValue?: boolean): Promise<boolean>;
}

/** `plain` forces plain output: `--dry-run` never prompts, in a terminal or not. */
async function managedNetworkOutput(plain = false): Promise<NetOut> {
	if (plain || isNoPrompt()) {
		const { bold } = await import("./format.ts");
		return {
			interactive: false,
			plan: (title, body) => console.log(`${bold(title)}\n\n${body}\n`),
			step: (m) => console.log(m),
			ok: (m) => console.log(m),
			fail: (m) => console.error(m),
			done: (m) => { if (m) console.log(m); },
			confirm: async () => false,
		};
	}
	const clack = await import("@clack/prompts");
	let started = false;
	const begin = (title: string) => { if (!started) { clack.intro(title); started = true; } };
	return {
		interactive: true,
		plan: (title, body) => { begin("quickchr networks"); clack.note(body, title); },
		step: (m) => { begin("quickchr networks"); clack.log.step(m); },
		ok: (m) => { begin("quickchr networks"); clack.log.success(m); },
		fail: (m) => { begin("quickchr networks"); clack.log.error(m); },
		done: (m) => { if (started) clack.outro(m ?? ""); else if (m) console.log(m); },
		confirm: async (message, initialValue = true) => {
			begin("quickchr networks");
			const answer = await clack.confirm({ message, initialValue });
			if (clack.isCancel(answer) || answer !== true) {
				clack.cancel("Nothing was changed.");
				return false;
			}
			return true;
		},
	};
}

/** Run the root script. Already root (`sudo quickchr …`): run it directly. In a terminal:
 *  `sudo`, which may ask for the password. Without one: `sudo -n`, which fails instead
 *  of waiting for a password nobody can type. */
async function runPrivileged(script: string, out: NetOut): Promise<void> {
	const asRoot = process.getuid?.() === 0;
	const argv = asRoot ? ["/bin/sh", "-c", script] : out.interactive ? ["sudo", "/bin/sh", "-c", script] : ["sudo", "-n", "/bin/sh", "-c", script];
	out.step(asRoot ? "Running the root step (already root)." : "Running the root step with sudo.");
	const proc = Bun.spawn(argv, { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
	const code = await proc.exited;
	if (code !== 0) {
		throw new QuickCHRError(
			"PROCESS_FAILED",
			`The root step failed (exit ${code}).`,
			!asRoot && !out.interactive
				? "sudo needs a password and there is no terminal to ask in. Run it in a terminal, or run 'sudo -v' first."
				: "Re-run with --dry-run to see the script.",
		);
	}
}

/** Consent for the root step: `--yes`, or a confirm in a terminal. Without a terminal
 *  and without `--yes` there is no prompt: the command stops and says how to proceed. */
async function consentPrivileged(out: NetOut, message: string, yes: boolean, initialValue = true): Promise<boolean> {
	if (yes) return true;
	if (!out.interactive) {
		throw new QuickCHRError("INVALID_ARGUMENT", "This step needs root and was not confirmed.", "Pass --yes to proceed (sudo may still need a password), or --dry-run to print the root script.");
	}
	return out.confirm(message, initialValue);
}

async function handleManagedNetworks(action: "create" | "status" | "restart" | "remove", argv: string[]) {
	const { flags, positional } = parseFlags(argv);
	const { bold, dim, statusIcon } = await import("./format.ts");
	const svc = await import("../lib/vmnet-service.ts");
	if (process.platform !== "darwin") {
		throw new QuickCHRError("NETWORK_UNAVAILABLE", `quickchr networks ${action} manages macOS vmnet networks; this host is ${process.platform}.`, "Linux and Windows host networks are tracked in #263.");
	}
	const yes = flagBool(flags, "yes");
	const dryRun = flagBool(flags, "dry-run");

	if (action === "status") {
		const want = positional[0] ? svc.managedNetworkLabel(svc.parseManagedNetworkSpec(positional[0])) : undefined;
		const nets = svc.listManagedNetworks().filter((n) => !want || n.label === want);
		if (flagBool(flags, "json")) {
			// Same exit status as the text form: 1 when a named network is missing or any
			// listed one is not serving, so a script can test it either way.
			const rows = [];
			for (const net of nets) {
				const status = await svc.managedNetworkStatus(net);
				const d = svc.describeManagedNetworkStatus(status);
				rows.push({
					specifier: svc.managedNetworkSpecifier(net.spec),
					label: net.label,
					plistPath: net.plistPath,
					socketPath: net.socketPath ?? null,
					helperPath: net.helperPath ?? null,
					logPath: net.logPath ?? null,
					loaded: status.loaded,
					running: status.running,
					pid: status.pid ?? null,
					lastExit: status.lastExit ?? null,
					socket: status.socket ?? null,
					ok: d.ok,
					text: d.text,
				});
			}
			console.log(JSON.stringify(rows, null, 2));
			if ((want && rows.length === 0) || rows.some((r) => !r.ok)) process.exit(1);
			return;
		}
		if (nets.length === 0) {
			console.log(want ? `No quickchr-managed network ${positional[0]}.` : "No quickchr-managed networks.");
			console.log(dim("Create one with: quickchr networks create bridged:en0   (or: shared) — sudo once, at create"));
			if (want) process.exit(1);
			return;
		}
		const failing: string[] = [];
		for (const net of nets) {
			const st = svc.describeManagedNetworkStatus(await svc.managedNetworkStatus(net));
			if (!st.ok) failing.push(svc.managedNetworkSpecifier(net.spec));
			console.log(`${statusIcon(st.ok ? "ok" : "error")} ${bold(svc.managedNetworkSpecifier(net.spec))}  ${st.text}`);
			console.log(dim(`    label ${net.label}  socket ${net.socketPath ?? "?"}  helper ${net.helperPath ?? "?"}`));
			if (net.socketPath && net.socketPath !== svc.planManagedNetwork(net.spec, net).socketPath) {
				console.log(dim(`    set up before quickchr managed it; 'quickchr networks create ${svc.managedNetworkSpecifier(net.spec)}' moves it to the quickchr socket name`));
			}
		}
		if (failing.length > 0) {
			for (const f of failing) console.log(dim(`Restart it with: quickchr networks restart ${f}   (needs sudo)`));
			process.exit(1);
		}
		return;
	}

	const target = positional[0];
	if (!target) {
		console.error(`Usage: quickchr networks ${action} <shared | bridged:<iface>>`);
		process.exit(1);
	}
	const spec = svc.parseManagedNetworkSpec(target);
	const specifier = svc.managedNetworkSpecifier(spec);
	const existing = svc.findManagedNetwork(spec);
	await assertInvokingUsersMachinesVisible(action);
	const { attached, unreadable } = await machinesOnManagedNetwork(spec, existing?.socketPath);
	const running = attached.filter((m) => m.status === "running").map((m) => m.name);
	const unreadableNote = unreadable.length > 0
		? `\nNot checked (unreadable machine.json): ${unreadable.join(", ")}`
		: "";
	const out = await managedNetworkOutput(dryRun);

	if (action === "restart" || action === "remove") {
		if (!existing) {
			throw new QuickCHRError("NETWORK_UNAVAILABLE", `No quickchr-managed network ${specifier}.`, "List them with: quickchr networks status");
		}
		if (action === "remove" && running.length > 0 && !flagBool(flags, "force")) {
			throw new QuickCHRError("MACHINE_RUNNING", `Running machines use ${specifier}: ${running.join(", ")}.`, "Stop them first, or pass --force to remove the network under them (their NIC goes down).");
		}
		const script = action === "restart" ? svc.buildRestartScript(existing) : svc.buildRemoveScript(existing);
		const body = action === "restart"
			? `Restarts ${existing.label} (launchctl kickstart -k).\nRunning machines on QEMU 9.2+ re-attach by themselves.${running.length > 0 ? `\nAttached and running: ${running.join(", ")}` : ""}`
			: `Unloads ${existing.label} and deletes\n  ${existing.plistPath}${existing.socketPath ? `\n  ${existing.socketPath}` : ""}\nThe helper binary and ${svc.MANAGED_LOG_DIR} stay.${attached.length > 0 ? `\nMachines configured with it will refuse to start until it exists again:\n  ${attached.map((m) => m.name).join(", ")}` : ""}\nThe service is host-wide. Only your own quickchr machines were checked: another\nuser's machines, or any other QEMU on this socket, lose their network too.`;
		out.plan(`${action === "restart" ? "Restart" : "Remove"} ${specifier}`, `${body}${unreadableNote}\n\nNeeds root: the service runs as root.`);
		if (dryRun) {
			console.log(script);
			return;
		}
		if (!(await consentPrivileged(out, `${action === "restart" ? "Restart" : "Remove"} ${specifier}?`, yes, action === "restart"))) return;
		await runPrivileged(script, out);
		if (action === "restart") await reportManagedNetworkReady(existing, out);
		else out.ok(`Removed ${specifier}.`);
		out.done();
		return;
	}

	// create
	const plan = svc.planManagedNetwork(spec, existing);
	const installed = await svc.helperInstalled(plan);
	if (existing && installed && existing.programArguments.join("\0") === plan.programArguments.join("\0")) {
		const d = svc.describeManagedNetworkStatus(await svc.managedNetworkStatus(existing));
		if (d.ok) {
			console.log(`${statusIcon("ok")} ${bold(specifier)} is already set up: ${d.text}. Nothing to do.`);
			return;
		}
		out.fail(`${specifier}: ${d.text}`);
		throw await notServingError(existing, d.text, out);
	}
	const lines = [
		`Helper   socket_vmnet ${plan.helperVersion}, upstream lima-vm release (not Homebrew)`,
		`         ${plan.assetUrl}`,
		`         tarball sha256 ${plan.asset.sha256}`,
		`         binary  sha256 ${plan.asset.binarySha256}`,
		`         -> ${plan.helperPath} (root:wheel 755)${installed ? ", already installed" : ""}`,
		`Service  ${plan.plistPath} (root:wheel 644)`,
		"         RunAtLoad, KeepAlive; runs:",
		...plan.programArguments.map((a, i) => `${i === 0 ? "         " : "           "}${a}`),
		`Socket   ${plan.socketPath} (group ${svc.MANAGED_SOCKET_GROUP}: any local user can attach)`,
		`Log      ${plan.logPath}`,
	];
	if (existing) {
		lines.push(`Replaces ${existing.label}, keeping its interface id${existing.socketPath && existing.socketPath !== plan.socketPath ? `;\n         its old socket ${existing.socketPath} is removed` : ""}`);
		if (running.length > 0) lines.push(`         Running machines on it re-attach after a stop/start: ${running.join(", ")}`);
	}
	if (unreadableNote) lines.push(unreadableNote.trimStart());
	lines.push("", "Needs root once, for this step. Machines then attach without sudo:", `  quickchr add <name> --add-network user --add-network ${specifier}`);
	out.plan(`Create ${specifier}`, lines.join("\n"));
	if (dryRun) {
		console.log(`Root script (the helper is downloaded and hash-checked first):\n\n${svc.buildCreateScript(plan, installed ? undefined : "<staged helper>")}`);
		return;
	}
	if (!(await consentPrivileged(out, `Install ${specifier}?`, yes))) return;

	const { mkdtempSync, rmSync, chmodSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const stage = mkdtempSync(join(tmpdir(), "quickchr-net-"));
	chmodSync(stage, 0o755);
	try {
		let helper: string | undefined;
		if (!installed) {
			helper = await svc.stageSocketVmnetHelper(plan, stage);
			out.step(`Downloaded ${plan.asset.file}; tarball and binary sha256 match the pins.`);
		}
		await runPrivileged(svc.buildCreateScript(plan, helper), out);
	} finally {
		rmSync(stage, { recursive: true, force: true });
	}
	const created = svc.findManagedNetwork(spec);
	if (created) await reportManagedNetworkReady(created, out);
	out.done(`Use it: quickchr add <name> --add-network user --add-network ${specifier}`);
}

/** After a privileged change, wait briefly for the daemon's socket and say how it went. */
async function reportManagedNetworkReady(net: import("../lib/vmnet-service.ts").ManagedNetwork, out: NetOut) {
	const svc = await import("../lib/vmnet-service.ts");
	let st = await svc.managedNetworkStatus(net);
	for (let i = 0; i < 20 && st.socket?.state !== "accepting"; i++) {
		await Bun.sleep(250);
		st = await svc.managedNetworkStatus(net);
	}
	const d = svc.describeManagedNetworkStatus(st);
	const name = svc.managedNetworkSpecifier(net.spec);
	if (d.ok) {
		out.ok(`${name}: ${d.text}`);
		return;
	}
	out.fail(`${name}: ${d.text}`);
	throw await notServingError(net, d.text, out);
}

/** An installed network that does not serve, from `create` (after installing, or on an
 *  existing service) and `restart`. The log is normally world-readable, so it is shown
 *  rather than pointed at; when it is not (an admin's 0600), the hint is a `sudo tail`.
 *  The service stays installed (KeepAlive retries it), so the hint names both ways out. */
async function notServingError(net: import("../lib/vmnet-service.ts").ManagedNetwork, why: string, out: NetOut): Promise<QuickCHRError> {
	const svc = await import("../lib/vmnet-service.ts");
	const name = svc.managedNetworkSpecifier(net.spec);
	const logPath = net.logPath ?? `${svc.MANAGED_LOG_DIR}/net-${svc.managedNetworkSlug(net.spec)}.log`;
	const log = await svc.readManagedNetworkLog(net);
	if (log) out.fail(`Last lines of ${logPath}:\n${log}`);
	return new QuickCHRError(
		"NETWORK_UNAVAILABLE",
		`${name} is installed but not serving: ${why}.`,
		`${log ? "" : `Read its log: sudo tail -n 50 ${svc.shellQuote(logPath)}   `}Fix the cause and run 'quickchr networks restart ${name}', or uninstall it with 'quickchr networks remove ${name}'.`,
	);
}

/** `networks sockets --json` and the overview's `sockets` key: one array, a working link
 *  as its registry entry plus `transport`, and an entry that cannot be used as
 *  `{ name, status: "unreadable", path, problem, fix }` — the shape `list --json` gives
 *  an unreadable machine.json (#165, #418). */
function socketsJson(
	sockets: import("../lib/socket-registry.ts").SocketEntry[],
	unreadable: Array<{ name: string; path: string; problem: string; fix: string }>,
	describe: (s: import("../lib/socket-registry.ts").SocketEntry) => string,
) {
	return [
		...sockets.map((s) => ({ ...s, transport: describe(s) })),
		...unreadable.map((u) => ({ name: u.name, status: "unreadable", path: u.path, problem: u.problem, fix: u.fix })),
	];
}

async function showInterfaces(asJson = false) {
	const { detectPhysicalInterfaces } = await import("../lib/platform.ts");
	const { table, dim } = await import("./format.ts");

	const interfaces = detectPhysicalInterfaces();
	if (asJson) {
		console.log(JSON.stringify(interfaces, null, 2));
		return;
	}
	if (interfaces.length === 0) {
		console.log("No physical interfaces detected.");
		return;
	}

	const rows = interfaces.map((iface) => [
		iface.device,
		iface.name,
		iface.alias ?? "",
		iface.active === undefined ? dim("?") : iface.active ? "up" : "down",
		iface.mac ?? dim("n/a"),
	]);
	console.log(table(["Device", "Name", "Alias", "Link", "MAC"], rows));
}

async function handleSockets(argv: string[]) {
	const { scanNamedSockets, createNamedSocket, removeNamedSocketPruning, staleMemberMessage, defaultSocketMode, SOCKET_MODES } = await import("../lib/socket-registry.ts");
	const { describeSocketTransport } = await import("../lib/network.ts");
	const { bold, dim, mcastCreateCaveat, table: fmtTable } = await import("./format.ts");

	const { flags: allFlags, positional: allPositional } = parseFlags(argv);
	const action = allPositional[0];
	const asJson = flagBool(allFlags, "json");

	if (!action) {
		// The working links, plus a row for each registry file that can't be used (#418),
		// as `list` shows an unreadable machine.json (#165): exit 0, since the listing
		// itself succeeded, but never "No named sockets." while a broken entry is there.
		const { sockets, unreadable } = scanNamedSockets();
		if (asJson) {
			console.log(JSON.stringify(socketsJson(sockets, unreadable, describeSocketTransport), null, 2));
			return;
		}
		if (sockets.length === 0 && unreadable.length === 0) {
			console.log("No named sockets.");
			return;
		}
		const rows = [
			...sockets.map((s) => [
				s.name,
				s.mode,
				describeSocketTransport(s),
				s.members.join(", ") || dim("none"),
			]),
			...unreadable.map((u) => [u.name, "unreadable", `${u.path} ${u.problem}`, dim("unknown")]),
		];
		console.log(fmtTable(["Name", "Mode", "Transport", "Members"], rows));
		for (const u of unreadable) console.log(`${u.name}: ${u.fix}`);
		return;
	}

	if (action === "create") {
		const flags = allFlags;
		const name = allPositional[1];
		if (!name) {
			console.error("Usage: quickchr networks sockets create <name> [--mode dgram|listen-connect|mcast] [--port <n>] [--group <addr>]");
			process.exit(1);
		}
		// `parseFlags` stores `true` for a flag with no value and `flag()` turns that back
		// into `undefined`, so a bare `--mode` would silently fall through to the default
		// — the same shape as #156's valueless-flag bug.
		for (const key of ["mode", "port", "group"]) {
			if (typeof flags[key] === "boolean") {
				console.error(`Error: --${key} requires a value.`);
				process.exit(1);
			}
		}
		const mode = flag(flags, "mode");
		// The library refuses these too (#336); checked here first so the message names
		// the flag the user typed rather than the option it became.
		if (mode !== undefined && !(SOCKET_MODES as readonly string[]).includes(mode)) {
			console.error(`Error: unknown --mode "${mode}" — expected one of ${SOCKET_MODES.join(", ")}.`);
			process.exit(1);
		}
		const portRaw = flag(flags, "port");
		// Number(), not parseInt(): parseInt stops at the first non-digit, so "4000abc"
		// came through as 4000.
		const port = portRaw === undefined ? undefined : Number(portRaw);
		if (portRaw !== undefined && (!/^\d+$/.test(portRaw) || !Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535)) {
			console.error(`Error: --port must be a number between 1 and 65535, got "${portRaw}".`);
			process.exit(1);
		}
		const group = flag(flags, "group");
		const effectiveMode = mode ?? defaultSocketMode();
		if (group !== undefined && effectiveMode !== "mcast") {
			console.error(`Error: --group only applies to --mode mcast (this socket is ${effectiveMode}).`);
			process.exit(1);
		}
		if (portRaw !== undefined && effectiveMode === "dgram") {
			console.error("Error: --port does not apply to --mode dgram — a unix datagram pair uses no port.");
			process.exit(1);
		}
		const entry = createNamedSocket(name, {
			mode: mode as (typeof SOCKET_MODES)[number] | undefined,
			port,
			mcastGroup: group,
		});
		if (asJson) {
			// The mcast caveat still reaches a script, on stderr, where it cannot break the document.
			if (entry.mode === "mcast") {
				const caveat = mcastCreateCaveat();
				if (caveat.warning) console.warn(`Warning: ${caveat.warning}`);
			}
			console.log(JSON.stringify({ ...entry, transport: describeSocketTransport(entry) }, null, 2));
			return;
		}
		console.log(`Created named socket: ${bold(entry.name)} (${entry.mode})`);
		console.log(`  Transport: ${describeSocketTransport(entry)}`);
		if (entry.mode === "mcast") {
			const caveat = mcastCreateCaveat();
			if (caveat.warning) console.warn(`Warning: ${caveat.warning}`);
			console.log(dim(`  Note: ${caveat.note.join("\n        ")}`));
		}
		return;
	}

	if (action === "remove") {
		const name = allPositional[1];
		if (!name) {
			console.error("Usage: quickchr networks sockets remove <name>");
			process.exit(1);
		}
		// Name each dead member dropped (#352), before the result or the refusal.
		const removed = removeNamedSocketPruning(name, (member) => console.error(staleMemberMessage(member)));
		if (removed) {
			if (asJson) console.log(JSON.stringify({ name, removed: true }, null, 2));
			else console.log(`Removed named socket: ${bold(name)}`);
		} else {
			console.error(`Named socket "${name}" not found.`);
			process.exit(1);
		}
		return;
	}

	console.error(`Unknown sockets subcommand: ${action}\nRun 'quickchr networks help' for usage.`);
	process.exit(1);
}

function showNetworksHelp() {
	console.log(`quickchr networks — network discovery, managed host networks, and sockets

Usage:
  quickchr networks                     Show network overview
  quickchr networks interfaces          List physical interfaces (with link state)
  quickchr networks sockets             List named sockets
  quickchr networks sockets create <n>  Create a named socket
  quickchr networks sockets remove <n>  Remove a named socket

  --json on any of the five above prints one JSON document: the overview as
  { platform, socketVmnet, interfaces, specifiers, sockets }; interfaces and
  sockets as arrays (an unusable registry entry is a row with
  status: "unreadable"); create as the new entry; remove as { name, removed }.

Managed host networks (macOS):
  quickchr networks status [<net>]      Service and socket state       no sudo
  quickchr networks create <net>        Install the network service    sudo once
  quickchr networks restart <net>       Restart the service            sudo
  quickchr networks remove <net>        Unload and delete the service  sudo

  <net> is what machines use: shared, or bridged:<iface> (en0, or wifi /
  ethernet / auto, resolved to a device now). Root is needed only by the
  network service, which runs a pinned upstream socket_vmnet as a LaunchDaemon.
  Machines attach to its socket without sudo:
    quickchr networks create bridged:en0
    quickchr add lab --add-network user --add-network bridged:en0
  (List user first: it carries REST/SSH port forwards, as ether1.)
  create shows the helper's version, URL, sha256 and every path before it asks.

  --dry-run   Print what would run as root, and stop
  --yes       Do not ask (sudo still asks for your password)
  --json      status: one object per network (exit 1 if any is not serving)
  --force     remove: even while running machines use the network. The check
              only sees your own machines (this data dir), not other users' or
              QEMUs started outside quickchr.

Socket create options:
  --mode <mode>    dgram | listen-connect | mcast
                   Default: dgram (POSIX), listen-connect (Windows)
  --port <n>       TCP/UDP port for listen-connect and mcast
  --group <addr>   Multicast group for --mode mcast (default 230.0.0.1)

Transports:
  dgram            A pair of unix datagram sockets. No ports, no UDP syscalls,
                   and either machine may start first. Two machines. POSIX only.
  listen-connect   A TCP pair on loopback. Two machines; the first to join takes
                   the listening end and keeps it. With QEMU 8.0 or newer the
                   connecting end retries, so either machine may start first
                   and either may restart. (A connecting machine that an older
                   quickchr started doesn't retry until it starts again.)
                   With QEMU 7.2, or a QEMU whose
                   version quickchr can't read, the listening machine must be
                   started first, and must not restart under a running peer.
                   The Windows default.
  mcast            UDP multicast on loopback — the only N-way segment. Linux only:
                   refused on Windows, and broken on macOS and in UDP-blocked
                   sandboxes, where it fails silently.

Aliases: quickchr net`);
}

async function cmdCompletions(argv: string[]) {
	const { flags } = parseFlags(argv);
	const {
		installCompletions,
		uninstallCompletions,
		allCompletionStatuses,
		completionStatusFor,
		detectCurrentShell,
		shellBinary,
		listMachineNamesForCompletion,
		listRunningMachineNamesForCompletion,
	} = await import("../lib/completions.ts");
	type SupportedShell = import("../lib/completions.ts").SupportedShell;

	// Hidden flags used by the completion scripts themselves
	if (flags.machines === true) {
		const names = listMachineNamesForCompletion();
		if (names.length > 0) console.log(names.join("\n"));
		return;
	}
	if (flags.running === true) {
		const names = listRunningMachineNamesForCompletion();
		if (names.length > 0) console.log(names.join("\n"));
		return;
	}

	const shellInfo = detectCurrentShell();
	const binary = shellBinary(shellInfo);

	if (flags.install === true) {
		const shellOverride = flag(flags, "shell") as SupportedShell | undefined;
		const targetShell: SupportedShell = shellOverride ?? (shellInfo.supported ? binary as SupportedShell : undefined) ?? "bash";
		const dryRun = flagBool(flags, "dry-run");

		if (dryRun) {
			const { completionInstallPath } = await import("../lib/completions.ts");
			const loc = completionInstallPath(targetShell);
			console.log(`Would write: ${loc.file}`);
			if (loc.rcLine && loc.rcFile) {
				console.log(`Would append to ${loc.rcFile}:`);
				console.log(`  ${loc.rcLine}`);
			}
			return;
		}

		const result = installCompletions(targetShell, { dryRun: false });
		if (result.alreadyInstalled) {
			console.log(`Completions already installed (refreshed): ${result.file}`);
		} else {
			console.log(`Installed ${result.shell} completions: ${result.file}`);
		}
		if (result.rcLine && result.rcFile) {
			console.log(`Added to ${result.rcFile}:`);
			console.log(`  ${result.rcLine}`);
		}
		console.log("Restart your shell or open a new terminal to activate completions.");
		return;
	}

	if (flags.uninstall === true) {
		const shellOverride = flag(flags, "shell") as SupportedShell | undefined;
		const targetShell: SupportedShell = shellOverride ?? (shellInfo.supported ? binary as SupportedShell : undefined) ?? "bash";

		const result = uninstallCompletions(targetShell);
		if (result.removed) {
			console.log(`Removed ${targetShell} completions: ${result.file}`);
			if (result.rcLine && result.rcFile) {
				console.log(`Removed line from ${result.rcFile}:`);
				console.log(`  ${result.rcLine}`);
			}
		} else {
			console.log(`Completions were not installed for ${targetShell}.`);
		}
		return;
	}

	// Default: show status for all shells
	const statuses = allCompletionStatuses();
	console.log("Shell completion status:\n");
	for (const s of statuses) {
		const mark = s.installed ? "✓" : "✗";
		const note = s.installed ? "installed" : "not installed";
		console.log(`  ${mark} ${s.shell.padEnd(5)}  ${note.padEnd(15)}  ${s.path}`);
	}

	const detected = completionStatusFor(shellInfo.supported ? binary as SupportedShell : "bash");
	console.log();
	if (!shellInfo.supported) {
		console.log(`Current shell (${binary}) is not supported for auto-install.`);
		console.log(`Supported: bash, zsh, fish`);
	} else if (!detected.installed) {
		console.log(`Run 'quickchr completions --install' to install for ${binary}.`);
	} else {
		console.log(`Completions active. Restart shell if recently installed.`);
	}
}

async function cmdLogs(argv: string[]) {
	const { flags, positional } = parseFlags(argv);
	const name = positional[0];

	if (!name) {
		console.error("Usage: quickchr logs <name> [--follow] [-n <lines>]");
		process.exit(1);
	}

	const { QuickCHR } = await import("../lib/quickchr.ts");
	const { join } = await import("node:path");
	const { existsSync, readFileSync, statSync, openSync, readSync, closeSync } = await import("node:fs");
	const { machineNotFoundMessage } = await import("./format.ts");

	const instance = QuickCHR.get(name);
	if (!instance) {
		console.error(machineNotFoundMessage(name));
		process.exit(1);
	}

	const logPath = join(instance.state.machineDir, "qemu.log");

	if (!existsSync(logPath)) {
		console.log("No log file yet.");
		return;
	}

	let follow = flagBool(flags, "follow");
	let lines = flag(flags, "lines") ? Number(flag(flags, "lines")) : 50;

	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === "-f") follow = true;
		if (argv[i] === "-n" && argv[i + 1]) {
			lines = Number(argv[i + 1]);
			i++;
		}
	}

	if (follow) {
		// Pure JS follow mode: print last N lines then poll for new content.
		const printLastLines = (n: number) => {
			const content = readFileSync(logPath, "utf-8");
			const allLines = content.split("\n");
			const slice = allLines.slice(-n);
			process.stdout.write(slice.join("\n"));
			if (slice.at(-1) !== "") process.stdout.write("\n");
		};
		printLastLines(lines);
		let fileSize = statSync(logPath).size;
		const interval = setInterval(() => {
			try {
				const newSize = statSync(logPath).size;
				if (newSize > fileSize) {
					const buf = new Uint8Array(newSize - fileSize);
					const fd = openSync(logPath, "r");
					readSync(fd, buf, 0, buf.length, fileSize);
					closeSync(fd);
					process.stdout.write(new TextDecoder().decode(buf));
					fileSize = newSize;
				}
			} catch { /* file may rotate or be removed */ }
		}, 250);
		process.on("SIGINT", () => { clearInterval(interval); process.exit(0); });
		await new Promise<void>(() => { /* keep alive until SIGINT */ });
	} else {
		const content = readFileSync(logPath, "utf-8");
		const allLines = content.split("\n");
		process.stdout.write(allLines.slice(-lines).join("\n") + "\n");
	}
}

async function cmdCache(argv: string[]) {
	const { flags, positional } = parseFlags(argv);
	const sub = positional[0] ?? "list";

	if (sub === "help" || sub === "--help" || sub === "-h") {
		printCommandHelp("cache");
		return;
	}

	const { cacheInventory, countEntries, pruneCache, parseSizeString, formatSizeBytes } = await import("../lib/cache.ts");

	const parseDuration = (s: string): number => {
		const m = s.match(/^(\d+(?:\.\d+)?)([smhdw])$/);
		if (!m) throw new Error(`Invalid duration "${s}" (use Ns/Nm/Nh/Nd/Nw, e.g. 7d)`);
		const n = Number.parseFloat(m[1] ?? "0");
		const unit = m[2];
		const mult: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };
		return Math.floor(n * (mult[unit ?? ""] ?? 0));
	};
	const parseSize = parseSizeString;
	const formatSize = formatSizeBytes;
	const printFailedDeletes = (failed: Array<{ entry: { basename: string }; error: string }>) => {
		if (failed.length === 0) return;
		console.error(`Could not delete ${countEntries(failed.length)} (kept, not counted as freed):`);
		for (const { entry, error } of failed) console.error(`  - ${entry.basename}: ${error}`);
	};
	const formatAge = (ms: number): string => {
		const s = Math.floor(ms / 1000);
		if (s < 60) return `${s}s`;
		if (s < 3600) return `${Math.floor(s / 60)}m`;
		if (s < 86400) return `${Math.floor(s / 3600)}h`;
		return `${Math.floor(s / 86400)}d`;
	};

	switch (sub) {
		case "add": {
			const { cacheAdd } = await import("../lib/cache-api.ts");
			const { resolveSetting } = await import("../lib/settings.ts");
			const version = cacheTargetFlag(flags, "version");
			const explicitChannel = cacheTargetFlag(flags, "channel") as Channel | undefined;
			const channel = version !== undefined || explicitChannel !== undefined
				? explicitChannel
				: resolveSetting("default-channel").value as Channel;
			const arch = (cacheTargetFlag(flags, "arch") ?? resolveSetting("default-arch").value) as Arch | "auto";
			const asJson = flagBool(flags, "json");
			const quiet = { status() {}, debug() {}, warn() {} };
			const result = await cacheAdd({ version, channel, arch, logger: asJson ? quiet : undefined });
			if (asJson) {
				console.log(JSON.stringify(result));
			} else {
				console.log(`${result.cacheHit ? "Already cached" : "Cached"}: RouterOS ${result.version} (${result.arch})`);
				console.log(`Path: ${result.path}`);
			}
			break;
		}
		case "key": {
			const { cacheKey } = await import("../lib/cache-api.ts");
			const version = cacheTargetFlag(flags, "version");
			const explicitChannel = cacheTargetFlag(flags, "channel") as Channel | undefined;
			const { resolveSetting } = await import("../lib/settings.ts");
			const channel = version !== undefined || explicitChannel !== undefined
				? explicitChannel
				: resolveSetting("default-channel").value as Channel;
			const arch = (cacheTargetFlag(flags, "arch") ?? resolveSetting("default-arch").value) as Arch | "auto";
			const result = await cacheKey({ version, channel, arch });
			if (flagBool(flags, "json")) {
				console.log(JSON.stringify(result));
			} else {
				console.log(`dir=${result.dir}`);
				console.log(`version=${result.version}`);
				console.log(`arch=${result.arch}`);
			}
			break;
		}
		case "list":
		case "ls": {
			const { entries, unmanagedBytes } = cacheInventory();
			if (flagBool(flags, "json")) {
				console.log(JSON.stringify(entries, null, 2));
				return;
			}
			if (entries.length === 0) {
				console.log("No cache entries.");
				if (unmanagedBytes > 0) console.log(`Other files: ${formatSize(unmanagedBytes)} (not written by quickchr; never pruned)`);
				return;
			}
			const { table } = await import("./format.ts");
			const now = Date.now();
			const rows = entries.map((e) => [
				e.basename,
				e.version,
				e.arch,
				formatSize(e.sizeBytes),
				formatAge(now - e.mtimeMs),
				e.inUse ? "yes" : "no",
			]);
			console.log(table(["Basename", "Version", "Arch", "Size", "Age", "In-use"], rows));
			const total = entries.reduce((s, e) => s + e.sizeBytes, 0);
			console.log(`\nTotal: ${countEntries(entries.length)}, ${formatSize(total)}`);
			if (unmanagedBytes > 0) console.log(`Other files: ${formatSize(unmanagedBytes)} (not written by quickchr; never pruned)`);
			break;
		}
		case "prune": {
			const opts: Parameters<typeof pruneCache>[0] = { dryRun: flags["dry-run"] === true };
			const olderThan = flag(flags, "older-than");
			const maxAge = flag(flags, "max-age");
			const maxSize = flag(flags, "max-size");
			if (olderThan !== undefined) opts.olderThan = olderThan;
			if (maxAge !== undefined) opts.maxAgeMs = parseDuration(maxAge);
			if (maxSize !== undefined) opts.maxSizeBytes = parseSize(maxSize);
			if (opts.olderThan === undefined && opts.maxAgeMs === undefined && opts.maxSizeBytes === undefined) {
				console.error("cache prune: provide at least one of --older-than, --max-age, --max-size");
				process.exit(1);
			}
			const result = pruneCache(opts);
			const verb = opts.dryRun ? "Would evict" : "Evicted";
			if (result.evicted.length === 0 && result.failed.length === 0) {
				console.log("Nothing to evict.");
			} else if (result.evicted.length > 0) {
				console.log(`${verb} ${countEntries(result.evicted.length)}:`);
				for (const e of result.evicted) {
					const reason = result.reasons[e.basename] ?? "policy";
					console.log(`  - ${e.basename} (${formatSize(e.sizeBytes)}) — ${reason}`);
				}
				console.log(`${opts.dryRun ? "Would free" : "Freed"}: ${formatSize(result.freedBytes)}`);
			}
			printFailedDeletes(result.failed);
			if (result.failed.length > 0) process.exitCode = 1;
			break;
		}
		case "clear": {
			if (flags.all !== true) {
				console.error("cache clear: refuses without --all (deletes all non-in-use cache entries)");
				process.exit(1);
			}
			const result = pruneCache({ maxSizeBytes: 0, dryRun: flags["dry-run"] === true });
			const verb = flags["dry-run"] === true ? "Would delete" : "Deleted";
			console.log(`${verb} ${countEntries(result.evicted.length)}, ${flags["dry-run"] === true ? "would free" : "freed"} ${formatSize(result.freedBytes)}`);
			printFailedDeletes(result.failed);
			if (result.failed.length > 0) process.exitCode = 1;
			if (result.kept.some((e) => e.inUse)) {
				const inUse = result.kept.filter((e) => e.inUse);
				console.log(`Kept ${inUse.length} in-use cache ${inUse.length === 1 ? "entry" : "entries"}:`);
				for (const e of inUse) console.log(`  - ${e.basename}`);
			}
			break;
		}
		default:
			console.error(`Unknown cache subcommand: ${sub}\nRun 'quickchr help cache' for usage.`);
			process.exit(1);
	}
}

async function cmdSettings(argv: string[]) {
	const { flags, positional } = parseFlags(argv);
	const sub = positional[0] ?? "print";

	if (sub === "help" || sub === "--help" || sub === "-h") {
		printCommandHelp("settings");
		return;
	}

	const { settingsFilePath, settingsGet, settingsSet, settingsReset, settingsPrint } = await import("../lib/settings.ts");
	const { formatSizeBytes } = await import("../lib/cache.ts");
	const asJson = flagBool(flags, "json");

	const displayValue = (key: string, value: unknown): string => {
		if (value === undefined) return "(unset)";
		if ((key === "cache-max-size" || key === "storage-reserve") && typeof value === "number") return formatSizeBytes(value);
		if (key === "timeout-extra" && typeof value === "number") return `${value}s`;
		return String(value);
	};

	switch (sub) {
		case "print": {
			const key = positional[1];
			// All-keys print uses the tolerant settingsPrint() — a single malformed
			// env/file value must not crash the whole table (settingsGet, used for a
			// single named key below, is intentionally strict).
			const entries = key ? [settingsGet(key)] : settingsPrint();
			if (asJson) {
				console.log(JSON.stringify({ file: settingsFilePath(), settings: entries }, null, 2));
				return;
			}
			console.log(`Settings file: ${settingsFilePath()}\n`);
			for (const e of entries) {
				console.log(`${e.key.padEnd(16)} ${displayValue(e.key, e.value).padEnd(12)} [${e.source}]`);
			}
			break;
		}
		case "get": {
			const key = positional[1];
			if (!key) {
				console.error("Usage: quickchr settings get <key>");
				process.exit(1);
			}
			const entry = settingsGet(key);
			console.log(asJson ? JSON.stringify(entry, null, 2) : displayValue(entry.key, entry.value));
			break;
		}
		case "set": {
			const key = positional[1];
			const value = positional[2];
			if (!key || value === undefined) {
				console.error("Usage: quickchr settings set <key> <value>");
				process.exit(1);
			}
			const result = settingsSet(key, value);
			if (asJson) {
				console.log(JSON.stringify({ key: result.key, previous: result.previous ?? null, value: result.value }, null, 2));
				break;
			}
			console.log(`${result.key}: ${displayValue(result.key, result.previous)} -> ${displayValue(result.key, result.value)}`);
			break;
		}
		case "reset": {
			const key = positional[1];
			const result = settingsReset(key);
			if (asJson) {
				console.log(JSON.stringify(result, null, 2));
				break;
			}
			console.log(
				result.cleared.length === 0
					? key
						? `${key} was not set.`
						: "Nothing to clear."
					: `Cleared: ${result.cleared.join(", ")}`,
			);
			break;
		}
		default:
			console.error(`Unknown settings subcommand: ${sub}\nRun 'quickchr help settings' for usage.`);
			process.exit(1);
	}
}

async function cmdDoctor(argv: string[] = []) {
	const { flags } = parseFlags(argv);
	const asJson = flagBool(flags, "json");
	const { QuickCHR } = await import("../lib/quickchr.ts");
	const { resolveSetting } = await import("../lib/settings.ts");

	// Judge prerequisites against the arch `add`/`start` would pick (#293).
	const result = await QuickCHR.doctor(resolveSetting("default-arch").value as Arch | "auto" | undefined);

	if (asJson) {
		// Best-effort: cache entries older than current long-term (offline → empty).
		const staleImages = await findStaleCacheImages();
		console.log(JSON.stringify({ ok: result.ok, checks: result.checks, staleImages }, null, 2));
		if (!result.ok) process.exit(1);
		return;
	}

	const { statusIcon, bold } = await import("./format.ts");
	console.log(bold("quickchr doctor\n"));
	for (const check of result.checks) {
		console.log(`${statusIcon(check.status)} ${check.label}: ${check.detail}`);
	}
	console.log();

	// Best-effort, after the checks print so the network lookup never delays them.
	const staleImages = await findStaleCacheImages();
	if (staleImages.length > 0) {
		const longTerm = staleImages[0]?.olderThan;
		console.log(`Note: ${staleImages.length} cache item(s) older than current long-term (${longTerm}):`);
		for (const e of staleImages) console.log(`  - ${e.basename} (${e.version})`);
		console.log("  Hint: 'quickchr cache prune --older-than " + longTerm + "' to evict them.");
		console.log();
	}

	if (result.ok) {
		console.log("All checks passed.");
	} else {
		console.log("Some checks failed. Fix the errors above, then retry.");
		process.exit(1);
	}
}

interface StaleCacheImage {
	basename: string;
	version: string;
	/** The current long-term version this image is older than. */
	olderThan: string;
}

/** Cached images older than the current long-term release. Empty when offline or no cache. */
async function findStaleCacheImages(): Promise<StaleCacheImage[]> {
	try {
		const { listCacheEntries } = await import("../lib/cache.ts");
		const { resolveVersion, compareRouterOsVersion } = await import("../lib/versions.ts");
		const entries = listCacheEntries();
		if (entries.length === 0) return [];
		const longTerm = await resolveVersion("long-term");
		return entries
			.filter((e) => {
				if (e.version === "unknown" || e.inUse) return false;
				try { return compareRouterOsVersion(e.version, longTerm) < 0; } catch { return false; }
			})
			.map((e) => ({ basename: e.basename, version: e.version, olderThan: longTerm }));
	} catch {
		return []; // offline or no cache
	}
}

async function cmdVersion(argv: string[] = []) {
	const { flags } = parseFlags(argv);
	const asJson = flagBool(flags, "json");
	const { resolveAllVersions } = await import("../lib/versions.ts");

	if (asJson) {
		// Stable machine-readable contract: { channel: version }. Offline → {}.
		let versions: Record<string, string> = {};
		try {
			versions = await resolveAllVersions();
		} catch { /* offline — emit empty object */ }
		console.log(JSON.stringify(versions));
		return;
	}

	const pkg = await import("../../package.json");
	console.log(`quickchr ${pkg.version}`);
	try {
		const versions = await resolveAllVersions();
		console.log("\nLatest RouterOS versions:");
		for (const [channel, version] of Object.entries(versions)) {
			console.log(`  ${channel.padEnd(12)} ${version}`);
		}
	} catch {
		// Offline — skip version lookup
	}
}

// --- Help ---

function printHelp(command?: string) {
	if (command) {
		printCommandHelp(command);
		return;
	}

	console.log(`quickchr — MikroTik CHR QEMU Manager

Usage:
  quickchr                         Interactive wizard (TTY only)
  quickchr <command> [options]

Commands:
  setup                   Interactive setup wizard (TTY only)
  add [options]           Create a new CHR machine (without starting)
  start [<name>|options]  Start or restart a CHR instance
  continue <name>         Resume a paused machine, or one started with --frozen
  pause <name>            Pause the guest in place; NICs keep carrier (a hung box)
  reset <name>            In-place power cycle: same QEMU, RouterOS cold-boots
  stop [<name>|--all]     Power cut — print list if no name
  shutdown <name>         Request guest shutdown, then bounded hard-stop fallback
  list [<name>] [--json]  List all instances, or detail for one (--stats: host CPU/RSS)
  status                  Alias for list
  inspect <name> [--json] Print running machine descriptor as JSON
  env <name> [--json]     Print subprocess environment for a running machine
  console <name>          Attach to serial console of a running instance
  exec <name> <command>   Run a RouterOS CLI command on a running instance
                          (raw /rest/execute — see 'quickchr exec --help' for centrs)
  qga <name> <operation>  Query the QEMU Guest Agent (x86 only)
  remove [<name>|--all]   Remove instance(s) and disk
  clean [<name>|--all]    Reset instance disk to fresh image
  get <name> [group]      Show machine config (license, device-mode, admin)
  set <name> [flags]      Change a booted machine (license, packages, device-mode, receive, secure-login)
  license <name>          Deprecated — use 'set <name> --license'
  disk <name> [--json]    Show disk details for an instance
  snapshot <name> [cmd]   Manage snapshots (list/save/load/delete)
  networks [--json]       Network discovery & socket management
  cache [add|key|list|prune|clear] Manage cached CHR images and packages
  settings [print|get|set|reset]  Manage quickchr's own global settings (quickchr.env)
  completions             Manage shell completions (Tab completion)
  logs <name>             Tail the QEMU log for an instance
  doctor [--json]         Check prerequisites
  version [--json]        Show version info
  help [command]          Show help

Environment:
  MIKROTIK_WEB_ACCOUNT    MikroTik.com account email (for license)
  MIKROTIK_WEB_PASSWORD   MikroTik.com password (for license)
  MIKROTIK_WEB_ACCOUNT_FILE / MIKROTIK_WEB_PASSWORD_FILE  Credential file paths

Provisioning support:
  ${provisioningSupportSummary(MIN_PROVISION_VERSION)}
  ${PROVISIONING_BOOT_ONLY_SUMMARY}
  Prefer --channel long-term when you plan to use ${PROVISIONING_FEATURE_SUMMARY}.

Run 'quickchr help <command>' for command-specific help.`);
}

function printCommandHelp(command: string) {
	switch (command) {
		case "add":
			console.log(`quickchr add [options]

Create a new CHR machine without starting it.
Use 'quickchr start <name>' to boot it afterwards.

Post-boot provisioning flags in this command (--add-package, --install-all-packages,
--add-user, --disable-admin, managed login, device-mode, and --license-level) are validated on
RouterOS ${MIN_PROVISION_VERSION}+ only. Older 7.x remains boot-only. Disk and network
options still work on older versions when the required host tools are installed.

${ROUTEROS6_HELP}

Options:
  --name <name>         Instance name (auto-generated if omitted)
  --version <ver>       RouterOS version (e.g., 7.22.1)
  --channel <ch>        Channel: stable, long-term, testing, development
  --arch <arch>         Architecture: arm64, x86, auto (default: host native)
  --cpu <n>             vCPU count (default: 1)
  --mem <mb>            RAM in MB (default: 512)
  --accel <mode>        Force QEMU accelerator: auto|tcg|hvf|kvm (default: auto).
                        Anything but 'auto' bypasses detection, including the
                        arm64-on-Apple-Silicon TCG fallback (tikoci/quickchr#97).
  --boot-disk-format <f> Boot disk format: qcow2|raw (default: qcow2)
  --boot-size <size>    Resize boot disk (e.g., 512M, 2G) — qcow2 only, requires qemu-img
  --add-disk <size>     Add an extra blank qcow2 disk (repeatable, requires qemu-img)
  --add-package <pkg>   Extra package to install on first boot (repeatable)
  --forward <spec>      Add an extra hostfwd port (repeatable). Spec:
                        name[:host[:guest]][/proto], or a port range
                        name:hostStart-hostEnd[:guestStart-guestEnd][/proto].
                        Examples:
                          --forward smb              (host auto, guest 445/tcp from registry)
                          --forward winbox:9300      (host pinned, guest from registry)
                          --forward myapp:9200:7777/udp  (fully explicit)
                          --forward btest:9200-9210:2000-2010/udp  (range, e.g. dynamic ports)
  --receive <spec>      Reserve a guest→host receive port (repeatable): the guest sends to
                        10.0.2.2:<port>, the host binds 127.0.0.1:<port> unconnected.
                        Spec: name[:port][/proto]. Known names fill the port:
                        tzsp 37008, netflow 2055, ipfix 4739, syslog 5514 (all udp).
                          --receive tzsp             (37008/udp)
                          --receive tzsp:37009       (a second machine)
                          --receive myapp:9400/udp   (unknown name: port required)
  --install-all-packages  Install all packages on first boot
  --add-user <u:p>      Create user on first boot (name:password)
  --add-user-password-file <path>  Password file; use --add-user <name> without :password
  --disable-admin       Disable the default admin account on first boot
  --secure-login        Create a managed login; use --disable-admin to disable admin.
                        With --add-user, both users are created and quickchr is
                        the stored login. A booted machine: 'quickchr set <name> --secure-login'
  --no-secure-login     Keep admin with no password (skip managed account)
  --no-identity         Leave /system/identity as it is. By default, when quickchr
                        provisions (packages, device-mode, license, users or
                        secure-login), it also sets the identity to the machine name
  --port-base <port>    Starting port number (default: auto-allocated from 8810)
  --no-winbox           Exclude WinBox port mapping
  --no-api-ssl          Exclude API-SSL port mapping
  --device-mode <m>     Set device-mode on first boot: rose|advanced|basic|home|auto|skip
  --device-mode-enable <f>  Set one or more device-mode flags to yes (e.g. container)
  --device-mode-disable <f> Set one or more device-mode flags to no
  --no-device-mode      Skip device-mode provisioning entirely
  --license-level <l>   Apply a trial license on first boot: p1 (1 Gbps), p10 (10 Gbps),
                        p-unlimited ('unlimited' is accepted). Only the level is
                        recorded; MikroTik.com credentials are resolved at the first
                        start (its own credential flags, then MIKROTIK_WEB_ACCOUNT/
                        MIKROTIK_WEB_PASSWORD, then the saved credential file).
  --add-network <spec>  Add a network NIC (repeatable). Specs: user, shared, bridged:<if>,
                        socket::<name>, tap:<if>. Default: single user NIC.
                        Append NIC options after a comma: <spec>,speed=<Mbps>,duplex=full|half
                        (e.g. socket::bond-a,speed=10000,duplex=full for an LACP member).
                        Packet capture: ,capture=on|off writes a pcap per start to
                        <machine dir>/captures; ,capture-dir=<path> writes it there instead
                        (implies capture=on). Switch it while running: quickchr set --help.
                        DHCP (first boot, with user first): shared and bridged NICs get a
                        client, at route distance 1, 2, ... in NIC order, and user moves to
                        100. ,dhcp=on|off overrides; ,route-distance=<1-255> and
                        ,default-route=yes|no set the client (and imply dhcp=on).
                        ,address=<ip>/<prefix> adds a static IPv4 address at first boot
                        (no route; not on user; turns that NIC's DHCP client off).
  --no-network          Start with no NICs (headless)
  --qemu-arg <arg>      Extra QEMU argv element, appended verbatim after quickchr's
                        own args (repeatable, one element per flag; use
                        --qemu-arg=<arg> for values starting with --). Recorded here and reused every boot; a start-time
                        value replaces it for that boot only.

Provisioning flags apply on the machine's first boot — whether they are given
here or on that first 'start'. After the guest has booted, a flag the machine already
has is accepted as a no-op; any other is refused rather than ignored, naming where the
change can still be made (often 'quickchr set <name>'). 'quickchr clean <name>' also
reopens the window, but resets the disk to factory and erases the guest's configuration.`);
			break;
		case "setup":
			console.log(`quickchr setup

Launch the interactive wizard (requires a TTY).
If machines already exist, shows a menu to manage them.`);
			break;
		case "console":
			console.log(`quickchr console <name>

Attach to the serial console of a running CHR instance.
Requires a TTY. Exit with Ctrl-A X (QEMU monitor quit).`);
			break;
		case "exec":
			console.log(`quickchr exec <name> <command...> [options]

Run a RouterOS CLI command on a running CHR instance.
Uses the REST /execute endpoint (no SSH needed).

  <name>              Name of a running CHR instance (required).
  <command...>        RouterOS CLI command to execute.

Options:
  --via <transport>   Transport: auto, rest, console, qga (default: auto)
                      console uses the serial console (works without REST; cannot run
                      interactive views — use once or count=); qga requires KVM
  --user <user>       Override username
  --password <pass>   Override password
  --timeout <secs>    Timeout in seconds (default: 30)

Examples:
  quickchr exec my-chr /system/resource/print
  quickchr exec my-chr ":put [:serialize to=json [/ip/address/print]]"
  quickchr exec my-chr "/log/info message=hello"

Exit status:
  0 means the command was delivered, not that RouterOS accepted it. A rejected
  command (e.g. "failure: invalid user name") still exits 0, with
  RouterOS's message as the output. For a pass/fail exit code, use centrs
  (a write command needs --yes when not run at a TTY):
    centrs execute --quickchr <name> --yes <command>

${CENTRS_SEE_ALSO}`);
			break;
		case "start":
			console.log(`quickchr start [<name>] [options]

  <name>              Restart a stopped machine; an unknown name creates a fresh machine.
                      Omit to see a list of stopped machines.

Creation flags below apply when using 'start' to create a new machine in one step.
For a clearer create-then-boot flow, prefer 'quickchr add' followed by 'quickchr start <name>'.

Post-boot provisioning flags in this command (${PROVISIONING_FEATURE_SUMMARY}) are
validated on RouterOS ${MIN_PROVISION_VERSION}+ only. Older 7.x remains boot-only.
Disk and network options still work on older versions when the required host tools
are installed.

${ROUTEROS6_HELP}

By default 'start' returns once RouterOS is ready (REST answers; on 6.x, a native-API
login). --no-wait returns as soon as QEMU is running and leaves readiness to you:
    centrs retrieve --quickchr <name> /system/resource --wait 5m
QEMU runs detached either way. --no-wait is refused with --fg, and with provisioning
flags, including ones 'add' recorded for the first boot — provisioning needs a booted
guest.

Options:
  --all                 Start all stopped machines, in background. Accepts only
                        --no-wait, --accel, --timeout-extra, --[no-]secure-login and
                        --no-identity
                        (plus the deprecated no-op --bg / --background); any other
                        option is refused rather than ignored
  --no-wait             Return once QEMU is running; do not wait for RouterOS (not with --fg)
  --frozen              Boot frozen at reset (-S) with a gdbstub on <machineDir>/gdb.sock;
                        resume with 'quickchr continue' (not with --fg, --all or provisioning)
  --fg / --foreground   Run in foreground — serial console on stdio
  --bg / --background   Deprecated, does nothing: background is already the default
  --version <ver>       RouterOS version (e.g., 7.22.1)
  --channel <ch>        Channel: stable, long-term, testing, development
  --arch <arch>         Architecture: arm64, x86, auto (default: host native)
  --name <name>         Instance name
  --cpu <n>             vCPU count (default: 1)
  --mem <mb>            RAM in MB (default: 512)
  --accel <mode>        Force QEMU accelerator: auto|tcg|hvf|kvm (default: auto).
                        Anything but 'auto' bypasses detection, including the
                        arm64-on-Apple-Silicon TCG fallback (tikoci/quickchr#97).
  --boot-disk-format <f> Boot disk format: qcow2|raw (default: qcow2)
  --boot-size <size>    Resize boot disk (e.g., 512M, 2G) — qcow2 only, requires qemu-img
  --add-disk <size>     Add an extra blank qcow2 disk (repeatable, requires qemu-img)
  --add-package <pkg>   Extra package to install (repeatable)
  --forward <spec>      Add an extra hostfwd port (repeatable). Spec:
                        name[:host[:guest]][/proto], or a range
                        name:hostStart-hostEnd[:guestStart-guestEnd][/proto].
                        Examples: smb, winbox:9300, myapp:9200:7777/udp,
                        btest:9200-9210:2000-2010/udp.
  --receive <spec>      Reserve a guest→host receive port (repeatable). Spec:
                        name[:port][/proto]; tzsp 37008, netflow 2055, ipfix 4739,
                        syslog 5514 by name. Guest sends to 10.0.2.2:<port>.
  --add-user <u:p>      Create user with name:password
  --add-user-password-file <path>  Password file; use --add-user <name> without :password
  --disable-admin       Disable the default admin account
  --secure-login        Create a managed login; use --disable-admin to disable admin.
                        With --add-user, both users are created and quickchr is
                        the stored login. A booted machine: 'quickchr set <name> --secure-login'
  --no-secure-login     Keep admin with no password (skip managed account)
  --no-identity         Leave /system/identity as it is. By default, when quickchr
                        provisions (packages, device-mode, license, users or
                        secure-login), it also sets the identity to the machine name
  --port-base <port>    Starting port number (default: auto-allocated from 8810)
  --no-winbox           Exclude WinBox port mapping
  --no-api-ssl          Exclude API-SSL port mapping
  --add-network <spec>  Add a network NIC (repeatable). Specs: user, shared, bridged:<if>,
                        socket::<name>, tap:<if>. Default: single user NIC.
                        Append NIC options after a comma: <spec>,speed=<Mbps>,duplex=full|half
                        (e.g. socket::bond-a,speed=10000,duplex=full for an LACP member).
                        Packet capture: ,capture=on|off writes a pcap per start to
                        <machine dir>/captures; ,capture-dir=<path> writes it there instead
                        (implies capture=on). Switch it while running: quickchr set --help.
                        DHCP (first boot, with user first): shared and bridged NICs get a
                        client, at route distance 1, 2, ... in NIC order, and user moves to
                        100. ,dhcp=on|off overrides; ,route-distance=<1-255> and
                        ,default-route=yes|no set the client (and imply dhcp=on).
                        ,address=<ip>/<prefix> adds a static IPv4 address at first boot
                        (no route; not on user; turns that NIC's DHCP client off).
  --no-network          Start with no NICs (headless)
  --install-all-packages  Install all packages from all_packages.zip
  --license-level <l>   Apply trial license: p1 (1 Gbps), p10 (10 Gbps), p-unlimited
                        ('unlimited' is accepted as p-unlimited)
  --license-account <a> MikroTik account email
  --license-account-file <path>  MikroTik account from a file
  --license-password-file <path> MikroTik password from a file
  --license-password <p> MikroTik password. Without these two, credentials come
                        from MIKROTIK_WEB_ACCOUNT/MIKROTIK_WEB_PASSWORD, then the
                        saved credential file (~/.config/quickchr/
                        com.quickchr.mikrotik-web.json); start refuses before
                        booting if none are found.
  --device-mode <m>     Configure device-mode: rose|advanced|basic|home|auto|skip
  --device-mode-enable <f>  Set one or more device-mode flags to yes
  --device-mode-disable <f> Set one or more device-mode flags to no
  --no-device-mode      Skip device-mode provisioning entirely
  --timeout-extra <s>, -T <s>  Add extra seconds to the auto-computed boot timeout
  --dry-run             Print what would run without starting
  --qemu-arg <arg>      Extra QEMU argv element, appended verbatim after quickchr's
                        own args (repeatable, one element per flag; use
                        --qemu-arg=<arg> for values starting with --). Recorded when creating; on an existing machine it
                        replaces recorded args for this boot only.

Provisioning flags (packages, login, device-mode, license) apply only on a machine's
first boot. On a machine that has booted, a flag the machine already has (same
packages, user, license, device-mode) is accepted as a no-op. Any other is refused,
naming where the change can still be made — often 'quickchr set <name>'. Only reach for
'quickchr clean <name>' if you mean it: it resets the disk to factory, erasing the
guest's configuration, and reopens the first-boot window.`);
			break;
		case "continue":
			console.log(`quickchr continue <name> [--no-wait] [--timeout-extra <s>]

Resume a machine paused with 'quickchr pause', or started with 'start --frozen'
(held at reset with a gdbstub on <machineDir>/gdb.sock). Sends one monitor
'cont', then waits for RouterOS to become ready — the same promise 'start'
makes. Clears both the paused and the frozen marker.

  <name>      Name of a paused, frozen (or otherwise held) running machine.
  --no-wait   Return right after resuming; do not wait for RouterOS.
  --timeout-extra <s>, -T <s>
              Add extra seconds to the auto-computed resume timeout.

Resuming is idempotent: when the guest is already running (e.g. gdb continued
it), this just clears the frozen marker. A wait that never reaches readiness
is a BOOT_TIMEOUT; the machine is stopped and preserved.`);
			break;
		case "pause":
			console.log(`quickchr pause <name>

Pause a running guest in place (QEMU monitor 'stop'). QEMU, its sockets and
every NIC's carrier stay up, so a link peer sees a hung box, not a pulled
cable. Resume with 'quickchr continue <name>'.

  <name>      Name of a running machine.

On Linux/KVM the guest clock stops with it, so RouterOS never sees the hang
(uptime excludes it, and the clock runs behind until NTP corrects it). On
macOS/HVF the guest sees the first pause after a boot when it resumes: keep
that one under 10 s, or RouterOS can reboot on 'continue' (see MANUAL.md). While paused, 'exec',
'qga' and other guest requests fail with MACHINE_PAUSED and 'get' skips its
live reads; 'stop' and 'reset' work, and 'shutdown' power-cuts at once. 'list' marks the machine (paused).
Pausing an already-paused guest only sets the marker.`);
			break;
		case "reset":
			console.log(`quickchr reset <name> [--no-wait] [--timeout-extra <s>]

In-place power cycle (QEMU monitor 'system_reset'): the same QEMU process,
PID and sockets stay up, and RouterOS cold-boots. Waits for RouterOS to
become ready again, like 'continue'.

  <name>      Name of a running machine.
  --no-wait   Return right after the reset; do not wait for RouterOS.
  --timeout-extra <s>, -T <s>
              Add extra seconds to the auto-computed boot timeout.

A paused or frozen guest is resumed by the reset, and both markers are
cleared. The far end of each link keeps carrier; to make a neighbor see the
cable drop too, use 'quickchr set <peer> --link <port>=down' around the reset.
Unlike 'stop' + 'start', nothing is respawned. A wait that never reaches
readiness is a BOOT_TIMEOUT, and QEMU is left running with its links.`);
			break;
		case "stop":
			console.log(`quickchr stop [<name>] [--all]

  Power cut: QEMU SIGTERM, then SIGKILL if needed. Pending guest changes may be lost.
  Use shutdown to request /system/shutdown first.

  <name>      Stop a specific running instance.
              Omit to see a list of running instances.
  --all       Stop all running instances.`);
			break;
		case "shutdown":
			console.log(`quickchr shutdown <name> [--timeout <seconds>]

  Request /system/shutdown over REST, then wait for QEMU to exit.
  If it is still running at the deadline, force a power cut and report it.
  --timeout <seconds>  Positive integer seconds (default 10).
                       Overrides QUICKCHR_SHUTDOWN_TIMEOUT.
  Lock wait and hard-stop escalation are separate bounded waits.
  Preserves disks and credentials. Use stop for immediate teardown.`);
			break;
		case "status":
			console.log(`quickchr status [<name>] [--json] [--stats]

Alias for 'quickchr list'. See 'quickchr help list'.`);
			break;
		case "list":
		case "ls":
			console.log(`quickchr list [<name>] [--json] [--stats]

List all CHR instances or show detailed info for one.

  <name>      Show detailed status for a specific instance.
              Omit to list all instances in a table.
  --json      Output JSON (array of all machines, or object for one).
  --stats     Add host CPU% and RSS of each running QEMU ('-' when stopped).
              One 'ps' call (PowerShell on Windows), made only with this flag.
              CPU% is of one core, so it can pass 100; it is the lifetime
              average on Linux and Windows, ps's recent average on macOS.
              With --json: a "stats" key, { cpuPercent, rssBytes } or null.

'quickchr status' is an alias for this command.`);
			break;
		case "inspect":
			console.log(`quickchr inspect <name> [--json]

Print a stable JSON descriptor for a running CHR instance: status, machine
identity, and per-service connection facts (rest-api, native-api, ssh).
Use 'quickchr env' for subprocess env vars.

  <name>      Name of a running CHR instance.
  --json      Accepted for parity; output is always JSON.`);
			break;
		case "env":
			console.log(`quickchr env <name> [--json]

Print environment variables for subprocesses that connect to a running CHR.

  <name>      Name of a running CHR instance.
  --json      Output the env map as JSON instead of KEY=value lines.`);
			break;
		case "doctor":
			console.log(`quickchr doctor [--json]

Check system prerequisites: QEMU binaries, firmware, acceleration,
sshpass (for package upload), qemu-img (for disk operations), data directories,
and cached images. Also reports the current shell and completion install status.

Options:
  --json      Emit { ok, checks, staleImages } as JSON. Exit code still reflects ok.`);
			break;
		case "logs":
			console.log(`quickchr logs <name> [options]

Tail the QEMU log for a CHR instance.

  <name>              Instance name (required).

Options:
  --follow, -f        Follow log output (tail -f style).
  --lines=<N>, -n <N> Number of lines to show (default: 50).`);
			break;
		case "completions":
			console.log(`quickchr completions [options]

Manage shell Tab completions for quickchr.

Options:
  --install             Install completions for the detected shell
  --install --shell <s> Install for a specific shell: bash, zsh, fish
  --uninstall           Remove completions (and undo rc-file changes)
  --status              Show install status for all shells
  --dry-run             Show what --install would do without writing anything

Machine name completions are always up to date — the scripts call quickchr
at completion time to list your machines.`);
			break;
		case "disk":
			console.log(`quickchr disk <name> [--json]

Show disk details (format, virtual size, actual size) for an instance.

  <name>      Show disks for a specific instance.
              Omit to list all instances.
  --json      One object: { name, qemuImg, disks: [{ id, format, path, exists,
              virtualSize, actualSize }] }. Sizes are bytes, or null without
              qemu-img or before the disk exists. Without <name>: the
              machines as [{ name, status, version, arch }].

Install qemu-img to include virtual/actual size details in the output.`);
			break;
		case "snapshot":
		case "snap":
			console.log(`quickchr snapshot <name> [list|save|load|delete] [snapshot-name] [--json]

Manage VM snapshots on a CHR instance. A snapshot covers the boot disk and
every --add-disk disk: QEMU's savevm/loadvm/delvm act on all of the machine's
qcow2 drives, and the VM state (RAM) is stored in boot.qcow2.

  <name>              Instance name (required).

Subcommands:
  list                List all snapshots (default if no subcommand given).
                      Works stopped too (reads boot.qcow2 with qemu-img).
  save [snap-name]    Save a snapshot. Name auto-generated (ISO date) if omitted.
                      Machine must be running.
  load <snap-name>    Restore a snapshot. Machine must be running.
  delete <snap-name>  Delete a snapshot. Machine must be running.

Options:
  --json              Machine-readable JSON output: the snapshot list, the saved
                      snapshot, or { machine, snapshot, action } for load/delete.

Requires qcow2 boot disk (--boot-disk-format=qcow2 or --boot-size=<size>).
Alias: quickchr snap`);
			break;
		case "get":
			console.log(`quickchr get <name> [license|device-mode|admin] [--json]

Query live machine configuration from a running CHR instance.

  <name>           Name of a running CHR instance (required).
  license          Show license level, software ID, and deadline.
  device-mode      Show device-mode settings and enabled features.
  admin            Show users in the full (admin) group.

Options:
  --json           Structured JSON output.

When no group is given, all properties are shown.
The machine must be running to query live properties.`);
			break;
		case "set":
			console.log(`quickchr set <name> [--license | --package... | --device-mode...] [options]

Change a property on a machine that has already booted. This is the post-boot
half of the provisioning flags: 'add'/'start' apply them at first boot, 'set'
applies them now.

  <name>              Name of a running CHR instance (required).

Flags:
  --license           Apply or renew a CHR trial license.
  --package <p>       Install one or more extra packages (e.g. container). Repeatable, comma-separated.
  --device-mode <m>   Set device-mode: rose|advanced|basic|home|auto
  --device-mode-enable <f>   Set one or more device-mode flags to yes (e.g. container)
  --device-mode-disable <f>  Set one or more device-mode flags to no
  --qemu-arg <arg>    Replace the recorded QEMU passthrough args (repeatable,
                      one element per flag). The machine must be stopped; takes
                      effect on the next start.
  --clear-qemu-args   Drop the recorded QEMU passthrough args. Stopped only.
  --receive <spec>    Reserve a guest→host receive port (repeatable), e.g. tzsp,
                      tzsp:37009, myapp:9400/udp. Running or stopped; no restart.
  --no-receive <name> Drop a receive slot by name (repeatable). Runs before --receive.
  --secure-login      Add the managed login a running machine was not created with:
                      the quickchr user and its SSH key, checked by a batch login.
                      Acts as the stored login. Running only; see Secure-login notes.
  --link <port>=up|down
                      Drop or restore carrier on this machine's NIC (repeatable;
                      the last value for a port wins). Running only; cannot be
                      combined with the other flags.

  --capture <port>=on|off
                      Switch packet capture on a NIC created with capture
                      (repeatable). Running only; cannot be combined with the
                      other flags.
  --fault <port>=egress|ingress|both|none
                      Drop every frame one way (or both) on this machine's NIC
                      while carrier stays up on both ends; none clears it
                      (repeatable). Running only; cannot be combined with the
                      other flags.
  --add-network <spec>
                      Add a NIC after the existing ones, with the same specifiers
                      and ,options as on add (repeatable). Stopped only; takes
                      effect on the next start. See Network notes.
  --remove-network <etherN|spec>
                      Remove a NIC by port (ether3, or 3) or by a transport that
                      names one NIC (socket::lab). Repeatable; runs before
                      --add-network. Stopped only. Neither network flag can be
                      combined with the other flags.

Network notes:
  Existing NICs keep their MAC, PCI slot and first-boot setup; a new NIC goes
  last. Machines created before quickchr pinned PCI slots are refused (recreate
  them). Only the last NICs can be removed (a NIC's slot and etherN are its
  position), and never the user NIC. --dry-run is not supported here.
  Before the first boot (or after clean), a new NIC takes dhcp=, route-distance=,
  default-route= and address= as on add, and gets an automatic DHCP client on
  shared/bridged/vmnet as add gives it. On a booted machine those options are
  refused, and set prints the /ip/dhcp-client commands to run instead.
  Example: quickchr stop lab && quickchr set lab --add-network socket::core && quickchr start lab

Capture notes:
  Only a NIC created with ,capture=on|off (or capture-dir=) has a capture filter;
  it exists from boot, and --capture switches it. Each start writes a new file:
  <machine dir>/captures/<port>-<UTC stamp>.pcap, or <machine>-<port>-<UTC stamp>.pcap
  in the capture-dir. quickchr list <name> --json shows each NIC's captureFile.
  Example: quickchr set lab --capture ether2=on --capture ether3=on

Fault notes:
  egress is what this machine sends on the port, ingress what it receives. Carrier
  stays up and nothing is logged, so only protocol timeouts notice: a half-failed
  optic, where --link is a pulled cable. Nothing is recorded (the next start has no
  fault); quickchr list <name> shows the faults in place. After an ingress or both
  drop is cleared, the first frames can still be lost while the peer re-resolves ARP.
  Example: quickchr set lab --fault ether3=egress    (later: --fault ether3=none)

Link notes:
  <port> is the NIC's default RouterOS name, etherN (ether1 is the first
  --add-network), even if RouterOS renamed it. Only this machine's end changes:
  the far end of a socket link keeps carrier, so a cable pull is a --link on
  both machines. Nothing is recorded — the next start brings every NIC up — and
  RouterOS config (/interface disable) is untouched. Every assignment is checked
  before any applies; QEMU applies ports one at a time, so a failure reports the
  ports already changed. Example: quickchr set lab --link ether2=down --link ether3=down

Receive notes:
  A receive slot is a reservation: quickchr never binds it and adds no forward.
  The guest sends to 10.0.2.2:<port>; your listener binds 127.0.0.1:<port>
  unconnected. The port is unique across quickchr machines — a clash names the
  next free port. Read it back: quickchr list <name> --json (any status) or
  quickchr inspect <name> (running). A foreground session (start --fg) holds the
  machine lock until QEMU exits; pass --receive to that start instead.

Packages notes:
  Installing a package reboots the machine to activate it. The machine must be
  running with REST reachable, and have a user-mode NIC. Verify with
  'quickchr exec <name> "/system/package/print"'.

Device-mode notes:
  RouterOS only applies device-mode across a power cycle, so 'set' restarts the
  machine (roughly double a plain start). Enabling a feature without naming a
  mode resolves the mode to 'rose'; quickchr prints every setting that moves
  before it restarts. The machine must be running and have a user-mode NIC.
  Read it back with 'quickchr get <name> device-mode'.

Secure-login notes:
  Makes the machine look as if it had been created with --secure-login. quickchr
  first checks that its stored login still works over REST, and refuses (naming
  the user) if it does not; it never tries admin with an empty password in its
  place. It creates the quickchr user if missing, installs the managed key, checks
  a BatchMode SSH login with it, and only then stores quickchr as the login. Only
  quickchr gets a key: RouterOS turns off SSH password login for a user that has
  one. On an --add-user machine, that user keeps working with the password you gave
  it, but quickchr stops storing it. Refused when a quickchr user already exists
  that quickchr has no password for. A run that stops part-way is finished by
  running it again; with a verified key it only re-checks it.

Not available here: --add-user and --disable-admin. Those rewrite working config
rather than unlock a capability, so their route stays 'quickchr clean <name>'
followed by the original add/start command.

License options (used with --license):
  --level <level>     License level: p1 (1 Gbps), p10 (10 Gbps), p-unlimited (default: p1;
                      'unlimited' is accepted as p-unlimited)
  --account <email>   MikroTik.com account email
  --password <pass>   MikroTik.com password
  --account-file <path>  MikroTik.com account from a file
  --password-file <path> MikroTik.com password from a file

Credential resolution order:
  1. --account / --password flags (or --account-file / --password-file)
  2. MIKROTIK_WEB_ACCOUNT / MIKROTIK_WEB_PASSWORD (or their _FILE forms)
  3. ~/.config/quickchr/com.quickchr.mikrotik-web.json (0600), written when you
     save credentials at the interactive prompt
quickchr does not read the OS keychain. Credentials an earlier version saved there
are not used: run 'quickchr set <name> --license' once on a terminal to save them again.`);
			break;
		case "license":
			console.log(`quickchr license <name> [options]

Deprecated. Use 'quickchr set <name> --license' instead.

Apply or renew a CHR trial license via MikroTik.com.
Free CHR runs at 1 Mbps — a trial license unlocks full speed.
No reboot required. Takes effect immediately.

  <name>              Name of a running CHR instance (required).

Options:
  --level <level>     License level: p1 (1 Gbps), p10 (10 Gbps), p-unlimited (default: p1;
                      'unlimited' is accepted as p-unlimited)
  --account <email>   MikroTik.com account email
  --password <pass>   MikroTik.com password
  --account-file <path>  MikroTik.com account from a file
  --password-file <path> MikroTik.com password from a file

Credential resolution order (highest priority first):
  1. --account / --password flags (or --account-file / --password-file)
  2. MIKROTIK_WEB_ACCOUNT / MIKROTIK_WEB_PASSWORD (or their _FILE forms)
  3. ~/.config/quickchr/com.quickchr.mikrotik-web.json (0600), written when you
     save credentials at the interactive prompt
quickchr does not read the OS keychain. Credentials an earlier version saved there
are not used: run 'quickchr set <name> --license' once on a terminal to save them again.`);
			break;
		case "qga":
			console.log(`quickchr qga <name> <operation> [options]

Query the QEMU Guest Agent on a running CHR instance.
QGA is x86-only — the arm64 CHR image does not start the guest agent.

Run 'quickchr qga <name>' with no operation to list every operation.`);
			break;
		case "clean":
			console.log(`quickchr clean [<name>] [--all]

  <name>      Reset an instance's disk to a fresh image (removes all data).
              Omit to see a list of instances.
  --all       Clean all instances.`);
			break;
		case "remove":
		case "rm":
			console.log(`quickchr remove [<name>] [--all]

  <name>      Remove an instance (stops if running, deletes disk and state).
              Omit to see a list of instances.
  --all       Remove all instances.`);
			break;
		case "version":
			console.log(`quickchr version [--json]

Show the quickchr version and the latest RouterOS version per channel.

Options:
  --json      Emit the latest RouterOS versions as a { channel: version } object
              (stable, long-term, testing, development). Offline emits {}.
              Omits the quickchr version line — query package.json for that.`);
			break;
		case "networks":
		case "net":
			showNetworksHelp();
			break;
		case "cache":
			console.log(`quickchr cache <add|key|list|prune|clear> [options]

Manage cached CHR images and package archives in the data dir cache directory.
An all-packages archive and its extraction are one entry; an interrupted download
is a partial entry. Files quickchr did not write are reported, never deleted.

Subcommands:
  add [--channel <ch> | --version <ver>] [--arch <arch>] [--json]
                                      Resolve, download, and cache one CHR image without booting.
  key [--channel <ch> | --version <ver>] [--arch <arch>] [--json]
                                      Print cache directory, resolved version, and architecture for CI.
                                      Without --json, output is GITHUB_OUTPUT-compatible key=value lines.
  list [--json]                       List cache entries (basename, version, arch, size, age, in-use).
  prune [options]                     Evict cache entries per policy. Never evicts in-use entries.
    --older-than <ver>                Evict entries with version < <ver>.
    --max-age <dur>                   Evict entries not used for longer than duration (e.g. 7d, 24h).
    --max-size <size>                 Evict entries until total size <= <size>: partial downloads
                                      first, then oldest RouterOS version.
    --dry-run                         Show what would be evicted without deleting.
  clear --all                         Delete all non-in-use cache entries.

A failed delete is listed on stderr, is not counted as freed, and exits 1.
Duration: <N>(s|m|h|d|w)   Size: <N>(K|M|G|T)[i][B] (case-insensitive, IEC binary).

Default auto-prune cap: 2 GiB — override via 'quickchr settings set cache-max-size <size>'
or the QUICKCHR_CACHE_MAX_SIZE env var (applied after each successful start).`);
			break;
		case "settings":
			console.log(`quickchr settings [print|get|set|reset] [key] [value] [--json]

Manage quickchr's own global preferences, stored in
~/.config/quickchr/quickchr.env (dotenv-style: QUICKCHR_KEY=value lines).

Managed keys:
  default-channel   Default --channel for 'add'/'start' and the setup wizard.
                    stable|long-term|testing|development (default: stable)
  default-arch      Default --arch. arm64|x86|auto (default: auto = host native)
  accel             QEMU accelerator for 'add'/'start'.
                    auto|tcg|hvf|kvm (default: auto = detect)
  cache-max-size    Auto-prune cap applied after each successful start.
                    Size string (e.g. 2G, 512M). (default: 2G)
  storage-reserve   Free space creating a machine or filling the cache must
                    leave, beyond what it writes. Size string. (default: 2G)
  timeout-extra     Default for 'start's --timeout-extra/-T when omitted.
                    Non-negative integer seconds. (default: 0)
  secure-login      Default for 'add'/'start's --secure-login when neither
                    --secure-login nor --no-secure-login is passed.
                    true|false (default: false — 'settings print' shows this
                    one as "(unset)" rather than "false"; the setup wizard
                    needs to tell "not configured" apart from "explicitly
                    false" to know whether to still recommend managed login)

Precedence (highest wins): CLI flag > QUICKCHR_<KEY> env var > quickchr.env > built-in default.

Subcommands:
  print [key] [--json]     Show resolved value + source for one/all keys.
  get <key> [--json]       Print one key's resolved value.
  set <key> <value> [--json]  Validate and write a value to quickchr.env.
                           --json: { key, previous, value }.
  reset [key] [--json]     Delete one managed line, or all managed lines.
                           --json: { cleared: [keys] }.

Credentials (--add-user, MIKROTIK_WEB_ACCOUNT/PASSWORD) are never stored here.`);
			break;
		default:
			console.log(`No detailed help for '${command}'.`);
			console.log("Run 'quickchr help' for the command list.");
	}
}

if (import.meta.main) main();
