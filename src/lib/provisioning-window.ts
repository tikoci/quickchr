/**
 * The provisioning window: when quickchr may run provisioning against a guest,
 * and what happens to an option that arrives after it has closed (#176).
 *
 * Provisioning expects the guest to hold RouterOS' default configuration — it
 * creates the first account, flips device-mode, installs packages onto a factory
 * image. Once the guest has booted, quickchr no longer knows what is in it, so the
 * window closes and a provisioning option can no longer be honoured blindly.
 *
 * What it must never do is accept the option and drop it. Until #176 every
 * provisioning option handed to `start()` on a machine past its first boot was
 * parsed, accepted and discarded — no warning, no error, normal boot time, and the
 * only way to find out was to read the value back. This module is the refusal:
 * an option either applies, is already satisfied, or is rejected by name with the
 * route that would work.
 */

import { addedUserVerifierMatches, getAddedUserVerifier, getInstanceCredentials, resolveUserIntent } from "./credentials.ts";
import { hasDhcpPlan } from "./dhcp-plan.ts";
import { hasStaticAddressPlan } from "./static-address.ts";
import { licenseLevelOf } from "./license.ts";
import { shellQuote } from "./names.ts";
import {
	formatDeviceModeFlags,
	formatDeviceModeSelection,
	mergeDeviceModeOptions,
	type ResolvedDeviceModeOptions,
	resolveDeviceModeOptions,
	shouldApplyDeviceMode,
} from "./device-mode.ts";
import {
	type DeviceModeOptions,
	type LicenseInput,
	type MachineState,
	type ProvisioningStep,
	QuickCHRError,
} from "./types.ts";

/** The managed login's user (`provision.ts` `QUICKCHR_USER`; not imported, to keep this
 *  module free of the provisioning transport). */
const QUICKCHR_MANAGED_USER = "quickchr";

/** The provisioning options `start()` accepts, in one shape. */
export interface ProvisioningRequest {
	installAllPackages?: boolean | undefined;
	packages?: string[] | undefined;
	deviceMode?: DeviceModeOptions | undefined;
	user?: { name: string; password: string } | undefined;
	disableAdmin?: boolean | undefined;
	license?: LicenseInput | undefined;
	secureLogin?: boolean | undefined;
	/** Only `false` means anything (skip the identity step, #265). It is never a
	 *  request on its own, so no check in this module counts it as one. */
	identity?: boolean | undefined;
	/** True when the machine's NICs carry a first-boot DHCP plan (#258). Not a caller
	 *  option: the plan lives on `NetworkConfig.dhcpClient`, fixed at creation, and is
	 *  read from there by {@link pendingProvisioningFor}. The NIC options it came from
	 *  are checked against the stored NICs (`assertNicPropertiesUnchanged()`), not by
	 *  this module, so {@link classifyProvisioningRequest} never sees it. */
	dhcpClients?: boolean | undefined;
	/** True when the machine's NICs carry first-boot static addresses (#448). Like
	 *  `dhcpClients`, not a caller option: read from `NetworkConfig.staticAddress` by
	 *  {@link pendingProvisioningFor}, and never seen by {@link classifyProvisioningRequest}. */
	staticAddresses?: boolean | undefined;
}

/**
 * Is the guest still in the state provisioning expects?
 *
 * Deliberately **not** `!state.lastStartedAt`. That field is stamped immediately
 * after `spawnQemu`, before the guest is known to have booted and before
 * provisioning runs, so it answers "has QEMU been launched" — a different question
 * that happens to have the same answer most of the time. `clean()` is where the two
 * come apart: it replaces the disk with the factory image, so the guest genuinely is
 * fresh again, and gating on `lastStartedAt` left such a machine unable to be
 * provisioned ever again. `clean()` now clears both fields, and this reads both:
 * `provisioning` is the positive record, `lastStartedAt` the conservative fallback
 * for a guest that booted at least once and may hold configuration quickchr did not
 * put there — including machines created before `provisioning` existed.
 */
export function isProvisioningWindowOpen(state: MachineState): boolean {
	return !state.provisioning && !state.lastStartedAt;
}

/** One provisioning option that was asked for on a machine past its first boot. */
export interface ProvisioningAsk {
	step: ProvisioningStep;
	/** What was asked for, as the refusal should name it. */
	description: string;
	/** True when machine state already records this exact value, making it a no-op. */
	satisfied: boolean;
}

/** A device-mode request flattened to `setting -> value`: `mode` plus one entry per
 *  feature, normalized and order-independent. Empty when nothing is being asked for. */
function deviceModeSelection(options?: DeviceModeOptions): Record<string, string> {
	const resolved = resolveDeviceModeOptions(options);
	if (!shouldApplyDeviceMode(resolved)) return {};
	const selection: Record<string, string> = {};
	if (resolved.mode) selection.mode = resolved.mode;
	for (const [feature, value] of Object.entries(resolved.features)) {
		selection[feature] = value;
	}
	return selection;
}

/** Does the applied record already carry every setting this request names?
 *
 *  **Subset, not equality**, because the record is cumulative and the request is not.
 *  A device-mode update moves only the settings it names, so a machine that took
 *  `--device-mode-enable container` and later `--device-mode-disable smb` has a record
 *  of all three settings — and an exact comparison then refuses the very
 *  `--device-mode-enable container` that a script has been passing on every start
 *  since before the second change, naming a `quickchr set` command that is a no-op.
 *  Every field the caller asked about matches; the fields they did not mention are
 *  not theirs to match.
 *
 *  A field that is absent from the record, or present with a different value, is
 *  still pending — this loosens what counts as equal, not what counts as applied. */
function deviceModeSatisfiedBy(
	applied: Record<string, string>,
	requested: Record<string, string>,
): boolean {
	const entries = Object.entries(requested);
	return entries.length > 0 && entries.every(([setting, value]) => applied[setting] === value);
}

/** Did the request's password actually reach the guest? The persisted `state.user`
 *  carries a placeholder, never the password, so the comparison goes to the secret
 *  store. An unreadable store answers "no": a name match alone would let a password
 *  *change* pass as a no-op and be dropped in silence, which is the whole bug. */
function userCredentialMatches(state: MachineState, user: { name: string; password: string }): boolean {
	if (state.user?.name !== user.name) {
		// The managed login took over from this user (#280): only a verifier was kept.
		try {
			const verifier = getAddedUserVerifier(state.name);
			return verifier?.name === user.name && addedUserVerifierMatches(verifier, user.password);
		} catch {
			return false;
		}
	}
	try {
		const stored = getInstanceCredentials(state.name);
		return stored?.user === user.name && stored.password === user.password;
	} catch {
		return false;
	}
}

/**
 * Which provisioning steps this request actually asks for, and which of them already
 * landed on the current guest.
 *
 * **Satisfaction requires the step in `provisioning.steps`, not just a matching value
 * in `machine.json`.** Most of those fields — `installAllPackages`, `packages`,
 * `deviceMode`, `secureLogin` — are *desired config*, written at `add()` before
 * anything ran. Comparing against them alone would call a first boot that threw
 * half-way through "already applied" and drop the retry in silence, which is exactly
 * the failure this module exists to prevent. The step record is the only evidence that
 * a step ran, so it gates every row.
 *
 * Even then this is a claim about what quickchr applied, not about what is in the
 * guest — quickchr cannot read the guest without booting it, which is the thing being
 * decided. It exists so a caller that passes the same options on every start (the
 * shape a script naturally takes) is not punished for asking for what it already got.
 */
export function classifyProvisioningRequest(
	state: MachineState,
	request: ProvisioningRequest,
): ProvisioningAsk[] {
	const asks: ProvisioningAsk[] = [];
	const applied = new Set(state.provisioning?.steps ?? []);

	if (request.installAllPackages) {
		asks.push({
			step: "packages",
			description: "--install-all-packages",
			satisfied: applied.has("packages") && state.installAllPackages === true,
		});
	} else if (request.packages?.length) {
		const installed = new Set(state.packages ?? []);
		asks.push({
			step: "packages",
			description: `packages ${request.packages.join(", ")}`,
			satisfied: applied.has("packages") && request.packages.every((pkg) => installed.has(pkg)),
		});
	}

	const requestedDeviceMode = deviceModeSelection(request.deviceMode);
	if (Object.keys(requestedDeviceMode).length > 0) {
		asks.push({
			step: "deviceMode",
			description: `device-mode (${formatDeviceModeSelection(resolveDeviceModeOptions(request.deviceMode))})`,
			satisfied: applied.has("deviceMode")
				&& deviceModeSatisfiedBy(deviceModeSelection(state.deviceMode), requestedDeviceMode),
		});
	}

	if (request.license) {
		const level = licenseLevelOf(request.license);
		asks.push({
			step: "license",
			description: `license (${level})`,
			satisfied: applied.has("license") && state.licenseLevel === level,
		});
	}

	if (request.user) {
		asks.push({
			step: "user",
			description: `user "${request.user.name}"`,
			satisfied: applied.has("user") && userCredentialMatches(state, request.user),
		});
	}

	if (request.disableAdmin) {
		asks.push({
			step: "disableAdmin",
			description: "--disable-admin",
			satisfied: applied.has("disableAdmin") && state.disableAdmin === true,
		});
	}

	if (request.secureLogin === true) {
		asks.push({
			step: "secureLogin",
			description: "managed login (--secure-login)",
			// The step alone is not evidence: before #280, `--add-user <u> --secure-login`
			// recorded it while creating only `<u>`. The managed login is the stored one.
			satisfied: applied.has("secureLogin") && state.secureLogin === true && state.user?.name === QUICKCHR_MANAGED_USER,
		});
	}

	return asks;
}

/**
 * The device-mode record to persist after a post-boot apply.
 *
 * Cumulative, because the guest is: a device-mode update moves only the settings it
 * names, so replacing the record with the request alone would leave `machine.json`
 * claiming an earlier feature had never been asked for while the guest still had it.
 *
 * **But it only carries forward what actually ran.** `state.deviceMode` is desired
 * config, written at `add()` before anything happens. A first boot that threw before
 * the device-mode step leaves that intent sitting in state having never reached the
 * guest — and folding it in here, then stamping `deviceMode` as applied, would make a
 * later `start` treat settings the guest never received as already satisfied and drop
 * them in silence. That is this module's own bug wearing a new hat, so it gets this
 * module's own rule: the step record is the only evidence that a step ran.
 */
export function appliedDeviceModeRecord(
	state: MachineState,
	applied: ResolvedDeviceModeOptions,
): DeviceModeOptions {
	const priorRan = state.provisioning?.steps.includes("deviceMode") ?? false;
	return mergeDeviceModeOptions(priorRan ? state.deviceMode : undefined, applied);
}

/**
 * What the first boot of an `add()`-created machine should provision: the caller's
 * options where given, the intent `add()` recorded where not.
 *
 * **`undefined` means "not given", and only `undefined` falls through.** An explicit
 * `false` is an instruction — `--no-install-all-packages` on `start` overrides the
 * `add`-time intent, as `--no-device-mode` does. The CLI used to send `false` for every
 * absent boolean flag, so `false ?? existing.installAllPackages` discarded what `add`
 * stored and a plain `quickchr start <name>` booted without it (#185). The CLI now
 * sends `undefined` for an absent flag; this function is where the rule is enforced.
 *
 * `license` merges by level only. `add()` records the requested level, never the
 * MikroTik.com credentials, so a `start` that names credentials but no level keeps the
 * level `add` recorded, and a plain `start` applies it with credentials resolved at boot
 * (#261).
 */
export function pendingProvisioningFor(
	existing: MachineState,
	request: ProvisioningRequest,
): ProvisioningRequest {
	return {
		installAllPackages: request.installAllPackages ?? existing.installAllPackages,
		packages: request.packages?.length ? request.packages : (existing.packages.length > 0 ? existing.packages : undefined),
		deviceMode: request.deviceMode ?? existing.deviceMode,
		user: request.user ?? resolveUserIntent(existing.name, existing.user),
		disableAdmin: request.disableAdmin ?? existing.disableAdmin,
		license: pendingLicense(request.license, existing.license),
		secureLogin: request.secureLogin ?? existing.secureLogin,
		identity: request.identity ?? existing.identity,
		// `?? []`: a hand-edited or partial record without NICs plans nothing.
		dhcpClients: hasDhcpPlan(existing.networks ?? []) || undefined,
		staticAddresses: hasStaticAddressPlan(existing.networks ?? []) || undefined,
	};
}

/**
 * The provisioning an `add()`-created machine's first boot runs, or `undefined` when
 * it should boot without provisioning: the caller's request merged over stored
 * intent ({@link pendingProvisioningFor}), kept only when a step in it changes
 * something ({@link hasProvisioningRequest}).
 *
 * The test is on the merged request, with device-mode resolved — not on whether a
 * field is set. `start --no-device-mode` over a stored `--device-mode-enable
 * container` leaves a truthy `{ mode: "skip" }` that asks for nothing; counting it
 * would run `_provisionInstance()` with the identity rename as its only step, and
 * identity is a passenger that never provisions on its own (#265).
 */
export function firstBootProvisioning(
	existing: MachineState,
	request: ProvisioningRequest,
): ProvisioningRequest | undefined {
	const pending = pendingProvisioningFor(existing, request);
	return hasProvisioningRequest(pending) ? pending : undefined;
}

/**
 * `request` with an omitted `identity` filled from `state`'s stored intent. Called by
 * `_launchExisting()` on the state it re-reads under the machine lock: `start()`
 * passes only what the caller said, so an opt-out another run stored in between is
 * honored here rather than overwritten by a stale snapshot (#265).
 */
export function withStoredIdentity<T extends { identity?: boolean | undefined }>(request: T, state: MachineState): T {
	return request.identity === undefined ? { ...request, identity: state.identity } : request;
}

function pendingLicense(requested: LicenseInput | undefined, recorded: MachineState["license"]): LicenseInput | undefined {
	return withRecordedLicenseLevel(requested, recorded) ?? recorded;
}

/** A license request that names credentials but no level means the recorded level,
 *  not p1. Applied before the window check as well as at first boot: otherwise the
 *  first `start --license-account … --license-password …` applies the level `add`
 *  recorded, and repeating that same command is refused as a request for p1 (#261).
 *  An absent request stays absent, so a plain restart asks for nothing. */
export function withRecordedLicenseLevel(
	requested: LicenseInput | undefined,
	recorded: MachineState["license"],
): LicenseInput | undefined {
	if (requested === undefined || typeof requested === "string" || requested.level !== undefined || recorded === undefined) {
		return requested;
	}
	return { ...requested, level: recorded };
}

/** True when any step in this request would change something. */
export function hasProvisioningRequest(request: ProvisioningRequest): boolean {
	return !!(
		request.installAllPackages ||
		(request.packages?.length ?? 0) > 0 ||
		shouldApplyDeviceMode(resolveDeviceModeOptions(request.deviceMode)) ||
		request.license ||
		request.user ||
		request.disableAdmin ||
		request.secureLogin === true ||
		request.dhcpClients === true ||
		request.staticAddresses === true
	);
}

/** Where a step can still be applied once the window has closed. Every step has a
 *  route — `clean()` resets the disk and reopens the window for all of them — but
 *  the cheaper one is named first where it exists.
 *
 *  **Every route is a line you can paste and run**, with its caveat as a `#` comment.
 *  This is not cosmetic: the caveats used to be parenthetical prose appended to the command
 *  (`quickchr set lab … (power-cycles the machine)`), and `(` opens a subshell, so the
 *  advertised recovery was a bash syntax error. A route that cannot be run as printed
 *  is a route that does not work, which is the whole thing this module exists to stop.
 *
 *  The `clean()` route says **repeat the original command**, not "start it again".
 *  A refused request is never persisted, and `clean()` clears `user` and
 *  `disableAdmin` because they are guest state, so a plain start after the reset
 *  would quietly drop exactly the options that were just refused. (`packages`,
 *  `deviceMode` and `secureLogin` are retained intent and would come back on their
 *  own — repeating the command is simply correct for all of them.)
 *
 *  It also takes the request, not just the step, because the route depends on what
 *  was asked for: `installPackage()` takes package names and cannot express
 *  `--install-all-packages`, so that one goes through `clean()` as well. */
function postBootRoute(ask: ProvisioningAsk, request: ProvisioningRequest, name: string): string {
	// Every interpolation is quoted: `assertValidResourceName()` only guards names at
	// creation, so a real machine can still be called `lab old`, and the advertised
	// `quickchr set lab old …` addresses a machine called `lab`.
	const quoted = shellQuote(name);
	const replay = `quickchr clean ${quoted}   # resets the disk, then repeat the original start command`;
	switch (ask.step) {
		case "license":
			return `quickchr set ${quoted} --license --level ${licenseLevelOf(request.license ?? "p1")}`;
		case "deviceMode":
			// Spelled out with the requested flags, because the route only helps if it
			// can be run as printed — and `set` takes the same flag names `start` does.
			return `quickchr set ${quoted} ${formatDeviceModeFlags(resolveDeviceModeOptions(request.deviceMode))}   # power-cycles the machine`;
		case "packages":
			// installPackage() has no install-all form — availablePackages() would have
			// to be enumerated first — so the honest route for that request is a reset.
			if (request.installAllPackages) return replay;
			// Quoted per name, like the machine name above: a pasted route must
			// address the packages that were asked for. Ordinary names pass through
			// shellQuote unchanged, so the common case still reads plainly.
			return `quickchr set ${quoted} --package ${(request.packages ?? []).map(shellQuote).join(",")}   # reboots the machine to activate them`;
		case "secureLogin":
			// Additive and checked (#280): creates `quickchr` next to whatever login the
			// machine has, and keys only that user.
			return `quickchr set ${quoted} --secure-login   # creates the quickchr user and its SSH key on the running machine`;
		default:
			return replay;
	}
}

/**
 * Refuse a provisioning option that arrived after the window closed.
 *
 * Returns the asks that are already satisfied, so the caller can say so rather than
 * staying silent about them; throws `PROVISIONING_WINDOW_CLOSED` naming every ask
 * that is not.
 */
export function assertProvisioningWindow(
	state: MachineState,
	request: ProvisioningRequest,
): ProvisioningAsk[] {
	if (isProvisioningWindowOpen(state)) return [];

	const asks = classifyProvisioningRequest(state, request);
	const pending = asks.filter((ask) => !ask.satisfied);
	if (pending.length === 0) return asks;

	// Commands go on their own line, indented, so they can be copied without dragging
	// the surrounding prose along with them.
	const lines = pending.flatMap((ask) => [
		`  ${ask.description} — apply it with:`,
		`      ${postBootRoute(ask, request, state.name)}`,
	]);
	const satisfied = asks.filter((ask) => ask.satisfied);
	if (satisfied.length > 0) {
		lines.push(`  (already applied, unchanged: ${satisfied.map((a) => a.description).join("; ")})`);
	}

	throw new QuickCHRError(
		"PROVISIONING_WINDOW_CLOSED",
		`Machine "${state.name}" has already booted, so provisioning cannot run against it — ` +
		"the guest may no longer hold the default configuration provisioning expects.\n" +
		lines.join("\n") +
		"\nTo provision from scratch, reset the disk to the factory image and reopen the window:\n" +
		`      quickchr clean ${shellQuote(state.name)}   # then repeat the original start command — a refused request is not remembered`,
	);
}
