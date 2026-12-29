/**
 * QuickCHR — main API class tying together all modules.
 */

import type {
	Arch,
	Channel,
	ChrInstance,
	ChrLoadSample,
	ContinueOptions,
	ResetOptions,
	CustomForward,
	Descriptor,
	DeviceModeOptions,
	DoctorResult,
	ExecOptions,
	ExecResult,
	LicenseInput,
	LicenseLevel,
	LinkState,
	CaptureState,
	ErrorCode,
	MachineState,
	NetworkConfig,
	NetworkTopologyEntry,
	NicFault,
	PlatformInfo,
	PortMapping,
	ProvisioningStep,
	QgaCommand,
	ServiceEndpoint,
	SnapshotInfo,
	SshServiceEndpoint,
	StartOptions,
} from "./types.ts";
import { QuickCHRError, ARCHES, CHANNELS, SERVICE_IDS, QUICKCHR_DESCRIPTOR_VERSION, HOST_GATEWAY_IP, PORTS_PER_BLOCK } from "./types.ts";
import { assertValidResourceName, assertPathSafeName, caseCollisions, shellQuote } from "./names.ts";
import packageJson from "../../package.json";
import { bunRuntimeCheck, detectPlatform, requireQemu, requireFirmware, getQemuVersion, probeQemuVersion, getQemuInstallHint, isCrossArchEmulation, hostChrArch, accelTimeoutFactor, detectAccel, accelNote, resolveAccelOverrideWithSource, accelSourceLabel, findQemuImg, qgaKvmWarning, detectSocketVmnet, findCommandOnPath, accelDoctorCheck, proxyDoctorCheck } from "./platform.ts";
import {
	resolveVersion,
	isValidVersion,
	generateMachineName,
	assertProvisioningSupportedVersion,
	assertRestAvailable,
	assertRouterOs6Arch,
	isRouterOs6,
	isProvisioningSupportedVersion,
	PROVISIONING_FEATURE_LABEL,
} from "./versions.ts";
import { applyIdentity } from "./identity.ts";
import { asksForDhcpClient, assertUserNicFirstForPlan, describeDhcpPlan, hasDhcpPlan, userNicNotFirst } from "./dhcp-plan.ts";
import { applyDhcpClients } from "./dhcp-client.ts";
import { applyStaticAddresses, describeStaticAddressPlan, hasStaticAddressPlan } from "./static-address.ts";
import { assertNicPropertiesUnchanged, normalizeNetworkInput, assertNoMcastOnWindows, blockBasesOf, deriveMac, buildPortMappings, findAvailablePortBlocks, resolveStartNetworks, resolveAllNetworks, assignMacs, buildHostfwdString, hasUserModeNetwork, validateExplicitExtraPorts, describeSocketTransport, assertSocketVmnetReachable, assertStreamListenPortsFree, streamListenerStates, streamListenerFailure, streamListenerExitFailure, type StreamListenerState, probeSocketVmnetSockets, describeSocketVmnetProbe } from "./network.ts";
import {
	getUsedPortBases,
	getUsedMacs,
	saveMachine,
	loadMachine,
	loadAllMachines,
	listUnreadableMachines,
	removeMachine as removeState,
	getMachineDir,
	getMachinesDir,
	listMachineNames,
	resolveMachineName,
	isOrphanMachineDir,
	listOrphanMachineDirs,
	refreshAllStatuses,
	markMachineStopped,
	isMachineRunning,
	isMachineForeign,
	ensureDir,
	getCacheDir,
	getDataDir,
	appendBootLog,
} from "./state.ts";
import { ensureCachedImage, listCachedImages } from "./images.ts";
import { autoPruneIfOverCap } from "./cache.ts";
import { resolveSetting } from "./settings.ts";
import { pidLiveness } from "./pid.ts";
import { buildQemuArgs, spawnQemu, QemuEarlyExitError, stopQemu, foreignQemuError, liveQemuFor, clearStalePidfile, cleanupQemuSockets, waitForBoot, waitForApiReady, readinessProbeFor, type QemuLaunchConfig, type QemuSpawn } from "./qemu.ts";
import { PCI_LAYOUT_VERSION, assertMachineFitsPciLayout, assertStartOptionsFitPciLayout } from "./pci-layout.ts";
import { bootDiskFormatOf, bootDiskPath, cleanDiskFiles, ensureConfiguredDisks, normalizeDiskOptions, writeBootDisk, parseSnapshotList, listSnapshots, mergeSnapshotMetadata, formatDiskSize } from "./disk.ts";
import { formatLinkChanges, normalizeLinkChanges, resolveLinkTargets, setLinkCommand, setLinkFailure, type LinkChange, type LinkTarget } from "./link.ts";
import { CHARDEV_LIST_COMMAND, FAULT_SNAPSHOT_COMMAND, faultIds, faultInPlace, formatFaultChanges, normalizeFaultChanges, parseChardevList, parseFilters, planFaultSteps, resolveFaultTargets, sinkState, type FaultChange, type FaultStep, type FaultTarget, type FilterInfo } from "./fault.ts";
import { assertCaptureDirsOutside, captureCommand, captureFilesOf, carryCaptureFiles, formatCaptureChanges, normalizeCaptureChanges, removeIfEmpty, reserveCaptureFiles, resolveCaptureTargets, type CaptureChange, type CaptureTarget } from "./capture.ts";
import { monitorCommand, withMonitorSession, serialStreams, qgaCommand, channelEndpoint, channelFileExists, channelPath, MONITOR_FAST_QUERY_TIMEOUT_MS, MONITOR_SAVEVM_TIMEOUT_MS, MONITOR_LOADVM_TIMEOUT_MS, MONITOR_DELVM_TIMEOUT_MS, monitorReportedError } from "./channels.ts";
import { captureBootFailure, newBootProbeStats, preserveOnFailure, type BootFailureReport, type BootProbeStats, type FailureTrigger } from "./diagnostics.ts";
import { installPackages, installAllPackages, downloadAndListPackages, downloadPackages, findPackageFile, uploadPackages } from "./packages.ts";
import { assertManagedUserNameFree, clearPendingManagedLogin, ensureEmptySshConfig, managedKeyDigest, pendingManagedLoginPath, stagedManagedLoginMatches, provision, QUICKCHR_USER, retrofitSecureLogin } from "./provision.ts";
import { renewLicense, getLicenseInfo, licenseLevelOf, normalizeLicenseInput, normalizeLicenseLevel } from "./license.ts";
import { resolveAuth, resolveCreds } from "./auth.ts";
import { type ScpOptions, scpPush, scpPull } from "./scp.ts";
import { addedUserVerifier, deleteInstanceCredentials, deleteMatchingInstanceCredentials, getAddedUserVerifier, replaceInstanceCredentials, snapshotInstanceCredentials, instanceCredentialStorageLabel, getStoredCredentials, getInstanceCredentials, isStoredUser, licenseCredentialInputs, STORED_IN_SECRETS_PASSWORD } from "./credentials.ts";
import { DEFAULT_SHUTDOWN_TIMEOUT_MS, shutdownGuest, validateShutdownTimeout } from "./shutdown.ts";
import { restExecute, restExecuteWithRetry, isExecTransportFailure } from "./exec.ts";
import { qgaExec } from "./qga.ts";
import { consoleExec, CONSOLE_LOGIN_COST_MS } from "./console.ts";
import { restRequest, restGet, restPost } from "./rest.ts";
import { getNamedSocket, resolveSocketName, sameSocketLink, joinNamedSocket, removeSocketMember, releaseSocketMemberships, getSocketSlot, staleMemberMessage, findSocketMemberIssues, findSocketRegistryProblems, isDeadMember, socketNameCaseCollisions } from "./socket-registry.ts";
import type { SocketEntry } from "./socket-registry.ts";
import { createLogger, type ProgressLogger } from "./log.ts";
import {
	describeDeviceModeChange,
	deviceModeConfirmWindowMs,
	FACTORY_AUTH_HEADER,
	formatDeviceModeFlags,
	formatDeviceModeSelection,
	readDeviceMode,
	resolveDeviceModeOptions,
	shouldApplyDeviceMode,
	startDeviceModeUpdate,
	verifyDeviceMode,
	waitForDeviceModeApi,
} from "./device-mode.ts";
import {
	appliedDeviceModeRecord,
	assertProvisioningWindow,
	hasProvisioningRequest,
	type ProvisioningRequest,
	isProvisioningWindowOpen,
	firstBootProvisioning,
	withRecordedLicenseLevel,
	withStoredIdentity,
} from "./provisioning-window.ts";
import type { LicenseOptions } from "./types.ts";
import type { ReceivePort } from "./types.ts";
import type { ManagedSshKey, SecureLoginResult } from "./types.ts";
import type { NetworkChange, NetworkChangeResult, NetworkInput, NetworkSpecifier } from "./types.ts";
import { planNetworkChange } from "./nic-change.ts";
import { normalizeReceivePort, planReceiveChange, receiveEndpoints, validateReceivePorts, type ReceiveCheckMachine } from "./receive-spec.ts";
import type { GuestExec } from "./guest-snapshot.ts";
import { toChrPorts } from "./network.ts";
import { admitStorage, estimateMachineCreation, formatQuickchrUsage, getQuickchrStorageReport } from "./storage.ts";
import { pinCacheEntries } from "./storage-lease.ts";
import { existsSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { acquireLock, acquireLockNow, allocationLockPath, launchInProgress, legacyMachineLockPath, listReservations, machineLockPath, type HeldLock, type LockOperation } from "./lock.ts";
import { dirname, join } from "node:path";

// --- Architecture-aware defaults ---

/** Default mem (MiB) — more for cross-arch TCG emulation, less for native HVF/KVM. */
function defaultMem(arch: Arch, override?: number): number {
	return override ?? (isCrossArchEmulation(arch) ? 1024 : 512);
}

/**
 * The boot budget, in milliseconds, that `start()` waits for a machine of `arch`
 * to answer REST on this host, **per boot attempt**. Accelerator and cross-arch
 * emulation scale it (see {@link accelTimeoutFactor}); a package install doubles it.
 * Under `kvm`/`hvf`, a fresh background `start()` that times out respawns QEMU
 * once and waits the budget again (DESIGN.md #8), and provisioning after boot
 * has waits of its own, so a deadline for a whole `start()` needs more than one
 * budget.
 *
 * Exported so callers can derive their own timeouts (a test's, a job's) from
 * quickchr's number instead of copying it (#285). `accel` defaults to `"tcg"`,
 * the slowest case; pass {@link detectAccel}'s result for this host's budget.
 * Not included: `StartOptions.timeoutExtra`, which `start()` adds on top, and
 * the CLI's `--timeout-extra` / `QUICKCHR_TIMEOUT_EXTRA` (seconds), which the
 * CLI turns into `timeoutExtra`.
 */
export function defaultBootTimeout(arch: Arch, withPackages?: boolean, accel?: string): number {
	const cross = isCrossArchEmulation(arch);
	const factor = accelTimeoutFactor(accel ?? "tcg", cross);
	// Base: 120s for native, scaled by factor (TCG cross-arch = 15× = 1800s max)
	const base = Math.ceil(120_000 * factor);
	// Package reinstall adds a full reboot cycle — extend by the same factor.
	return withPackages ? base * 2 : base;
}

function hasProvisioningMutations(opts: {
	installAllPackages?: boolean | undefined;
	packages?: string[] | undefined;
	hasDeviceModeProvisioning?: boolean;
	user?: { name: string; password: string } | undefined;
	disableAdmin?: boolean | undefined;
	license?: LicenseInput | undefined;
	secureLogin?: boolean | undefined;
	dhcpClients?: boolean | undefined;
	staticAddresses?: boolean | undefined;
}): boolean {
	return !!(
		opts.installAllPackages ||
		(opts.packages?.length ?? 0) > 0 ||
		opts.hasDeviceModeProvisioning ||
		opts.user ||
		opts.disableAdmin ||
		opts.license ||
		opts.secureLogin === true ||
		opts.dhcpClients === true ||
		opts.staticAddresses === true
	);
}

/** Normalize convenience aliases on StartOptions:
 *  - `noAuth: true` → `secureLogin: false` (only when secureLogin is not explicitly set).
 *  Returns a shallow copy so the caller's input object is not mutated. */
function normalizeStartOptions(opts: StartOptions): StartOptions {
	// The call's own copies of the device lists: they are checked against the PCI layout
	// (#257) before the first await, and a caller that appended to its array while the
	// call was pending would otherwise get a record that was never checked.
	opts = {
		...opts,
		networks: opts.networks ? [...opts.networks] : opts.networks,
		extraDisks: opts.extraDisks ? [...opts.extraDisks] : opts.extraDisks,
	};
	if (opts.noAuth === true && opts.secureLogin === undefined) {
		opts = { ...opts, secureLogin: false };
	}
	assertManagedUserNameFree(opts.user, opts.secureLogin);
	// RouterOS spelling before anything else reads the level, so an unknown one is
	// refused before a download and `unlimited` never reaches /system/license/renew (#261).
	if (opts.license !== undefined) {
		opts = { ...opts, license: normalizeLicenseInput(opts.license) };
	}
	return opts;
}

/** `version` and `channel` both name the release, so a caller passing both has asked
 *  for two things and gets one: `version` wins. Say so rather than drop `channel` in
 *  silence — the TSDoc used to call them "mutually exclusive" while nothing enforced
 *  it (#178). A warning, not a throw, matching the channel-name-as-version case. */
function warnVersionWithChannel(opts: StartOptions, logger: ProgressLogger): void {
	if (opts.version && opts.channel) {
		logger.warn(`Both version "${opts.version}" and channel "${opts.channel}" were given — using version ${opts.version}; channel is ignored.`);
	}
}

function listProvisioningMutations(opts: {
	installAllPackages?: boolean | undefined;
	packages?: string[] | undefined;
	hasDeviceModeProvisioning?: boolean;
	user?: { name: string; password: string } | undefined;
	disableAdmin?: boolean | undefined;
	license?: LicenseInput | undefined;
	secureLogin?: boolean | undefined;
	dhcpClients?: boolean | undefined;
	staticAddresses?: boolean | undefined;
}): string[] {
	const operations: string[] = [];
	if (opts.installAllPackages) {
		operations.push("install all packages");
	} else if ((opts.packages?.length ?? 0) > 0) {
		operations.push("install extra packages");
	}
	if (opts.user) {
		operations.push("create a custom user");
	} else if (opts.secureLogin === true) {
		operations.push("create a managed login");
	}
	if (opts.disableAdmin) {
		operations.push("disable the default admin account");
	}
	if (opts.license) {
		operations.push("apply a license");
	}
	if (opts.hasDeviceModeProvisioning) {
		operations.push("change device-mode");
	}
	if (opts.dhcpClients) {
		operations.push(DHCP_OPERATION);
	}
	if (opts.staticAddresses) {
		operations.push("add static addresses");
	}
	return operations;
}

/** The first-boot DHCP step (#258) as refusals name it. */
const DHCP_OPERATION = "configure DHCP clients";

/** How to boot without the first-boot static addresses (#448). Dropping `address=` on a
 *  shared or bridged NIC brings its automatic DHCP client back, so that NIC needs
 *  `dhcp=off` in its place, or it is still a first-boot step. */
const ADDRESS_OPT_OUT = "drop the address= options (on a shared, bridged or vmnet NIC, replace address= with dhcp=off, " +
	"or it gets a DHCP client instead) and add the addresses after boot";

/** A version without provisioning refuses static addresses (#448) by name: the generic
 *  refusal talks about provisioning flags, and `address=` is a NIC option. */
function assertStaticAddressesSupported(version: string, planned: boolean, operation: string): void {
	if (!planned) return;
	try {
		assertProvisioningSupportedVersion(version, operation);
	} catch (e) {
		if (!(e instanceof QuickCHRError)) throw e;
		throw new QuickCHRError(e.code, e.message, `${e.installHint ?? ""} To boot ${version} without the static addresses, ${ADDRESS_OPT_OUT}.`.trim());
	}
}

/** Which first-boot NIC steps a refusal's opt-out hint should name. */
interface NicPlanSteps {
	dhcp?: boolean | undefined;
	addresses?: boolean | undefined;
}

/**
 * Whether a new machine's first-boot DHCP plan (#258) applies on `version`.
 *
 * RouterOS that takes no provisioning (6.x, or 7.x below the provisioning floor) takes
 * no plan either. An automatic plan is dropped with a warning, since the machine boots
 * as it always did; a NIC option that asked for a client is refused, never dropped
 * (#176). The caller strips `dhcpClient` from the NICs it persists when this is false.
 */
function dhcpPlanApplies(opts: StartOptions, version: string, logger?: ProgressLogger): boolean {
	const networks = resolveStartNetworks(opts.networks, opts.network);
	if (!hasDhcpPlan(networks)) return false;
	if (isProvisioningSupportedVersion(version)) {
		assertUserNicFirstForPlan(networks);
		return true;
	}
	if ((opts.networks ?? []).some((input) => asksForDhcpClient(normalizeNetworkInput(input)))) {
		// Static addresses on the same machine are refused on this version too: name both,
		// so the command can be corrected in one pass (#451 review).
		const addresses = hasStaticAddressPlan(networks);
		const operation = addresses ? `${DHCP_OPERATION} and add static addresses` : DHCP_OPERATION;
		assertStaticAddressesSupported(version, addresses, operation);
		assertProvisioningSupportedVersion(version, operation);
	}
	logger?.warn(
		`RouterOS ${version} takes no provisioning, so quickchr adds no DHCP clients (planned: ${describeDhcpPlan(networks)}). ` +
		"To add one by hand, set ether1's client to default-route-distance=100 first, then add the new client at distance 1.",
	);
	return false;
}

/** The NICs to persist for a new machine: without the DHCP plan when it doesn't apply. */
function withoutDhcpPlan(networks: NetworkConfig[]): NetworkConfig[] {
	for (const n of networks) delete n.dhcpClient;
	return networks;
}

function joinHumanList(items: string[]): string {
	if (items.length <= 1) return items[0] ?? "";
	if (items.length === 2) return `${items[0]} and ${items[1]}`;
	return `${items.slice(0, -1).join(", ")}, and ${items.at(-1)}`;
}

function describeProvisioningOperation(opts: Parameters<typeof listProvisioningMutations>[0]): string {
	const operations = listProvisioningMutations(opts);
	if (operations.length === 0) return `use ${PROVISIONING_FEATURE_LABEL}`;
	if (operations.length === 1) return operations[0] ?? `use ${PROVISIONING_FEATURE_LABEL}`;
	return `use ${PROVISIONING_FEATURE_LABEL} (${joinHumanList(operations)})`;
}

/** Per-boot launch intent for `_launchExisting`, used for this boot but never persisted. */
type SessionLaunch = { qemuArgs?: string[]; frozen?: boolean; timeoutExtra?: number };

/** Per-boot launch intent for `_launchExisting`: session `qemuArgs`, `frozen` and
 *  `timeoutExtra` when given, used for the spawn but never persisted.
 *  Absent (`undefined`) means "not given", and only absent falls through to what
 *  `add` recorded — the same rule as `pendingProvisioningFor` (#185): an empty
 *  array is not an instruction to drop the stored args. `timeoutExtra` reaches the
 *  boot wait the same way it does for a new machine (#291). */
function sessionLaunch(opts: StartOptions): SessionLaunch | undefined {
	const launch: SessionLaunch = {};
	if (opts.qemuArgs?.length) launch.qemuArgs = [...opts.qemuArgs];
	if (opts.frozen) launch.frozen = true;
	if (opts.timeoutExtra) launch.timeoutExtra = opts.timeoutExtra;
	return launch.qemuArgs || launch.frozen || launch.timeoutExtra ? launch : undefined;
}

/** `wait: false` returns before the guest has booted, and provisioning needs a booted
 *  guest — so the pair is refused by name rather than the provisioning silently
 *  skipped (#159). `machine` is set when the provisioning is first-boot intent that
 *  `add()` recorded, which the caller may not have typed on this command line. */
function assertWaitAllowsProvisioning(opts: StartOptions, operation: string, machine?: string, nicPlan: NicPlanSteps = {}): void {
	if (opts.wait !== false) return;
	const source = machine
		? `machine "${machine}" has first-boot provisioning recorded by 'add' (${operation})`
		: `provisioning was requested (${operation})`;
	throw new QuickCHRError(
		"INVALID_ARGUMENT",
		`--no-wait (wait: false) cannot be combined with provisioning: ${source}, and provisioning runs against the booted guest, so start has to wait for it. ` +
		"Drop --no-wait for this first boot — later starts can use it." + nicPlanOptOutHint(nicPlan, machine),
	);
}

/** How to boot without the first-boot NIC steps: `dhcp=off` on the NICs that would get
 *  a DHCP client (#258), and no `address=` (#448). NIC options are fixed at creation, so
 *  an existing machine is re-added. */
function nicPlanOptOutHint(plan: NicPlanSteps, machine: string | undefined): string {
	const steps: string[] = [];
	if (plan.dhcp) {
		steps.push("set dhcp=off on each NIC that gets a client — add ,dhcp=off (e.g. --add-network shared,dhcp=off), " +
			"or change dhcp=on to dhcp=off, since a key given twice is refused — and drop " +
			"route-distance=/default-route= options (on user they are the whole plan, and user cannot take dhcp=off)");
	}
	if (plan.addresses) steps.push(ADDRESS_OPT_OUT);
	if (steps.length === 0) return "";
	const what = plan.dhcp && plan.addresses ? "the DHCP clients and static addresses" : plan.dhcp ? "the DHCP clients" : "the static addresses";
	const how = steps.join("; ");
	return machine
		? ` To boot without ${what}, remove the machine and add it again: NIC options are fixed at creation. When you add it, ${how}.`
		: ` To boot without ${what}, ${how}.`;
}

/** `frozen` returns before the guest has booted, like `wait: false` — and
 *  provisioning needs a booted guest, so the pair is refused by name (#214). */
function assertFrozenAllowsProvisioning(opts: StartOptions, operation: string, machine?: string, nicPlan: NicPlanSteps = {}): void {
	if (!opts.frozen) return;
	const source = machine
		? `machine "${machine}" has first-boot provisioning recorded by 'add' (${operation})`
		: `provisioning was requested (${operation})`;
	throw new QuickCHRError(
		"INVALID_ARGUMENT",
		`--frozen (frozen: true) cannot be combined with provisioning: ${source}, and provisioning runs against the booted guest, so a frozen start cannot provision it. ` +
		"Drop --frozen for this first boot — later starts can use it." + nicPlanOptOutHint(nicPlan, machine),
	);
}

/** Whether a start returns only once the guest's REST API answers: the default
 *  background start does; `wait: false`, `frozen` and a foreground start do not. */
function startWaitsForBoot(opts: { background?: boolean | undefined; wait?: boolean | undefined; frozen?: boolean | undefined }): boolean {
	return (opts.background ?? true) && opts.wait !== false && !opts.frozen;
}

function machineLabel(name: string | undefined, midSentence = false): string {
	if (name) return `${midSentence ? "machine" : "Machine"} "${name}"`;
	return midSentence ? "the new machine" : "The new machine";
}

function describeInterfaces(networks: NetworkConfig[]): string {
	return networks.length === 0
		? "no network interfaces"
		: `only ${networks.map((n) => typeof n.specifier === "string" ? n.specifier : n.specifier.type).join(", ")} network interfaces`;
}

/** The boot wait polls REST through the user-mode NIC's port forwards. A machine
 *  without a user NIC has none, so the wait could only run out its whole timeout
 *  (and a boot retry) before failing (#268). Refused before anything is spawned
 *  or resumed. `hint` names the way out for the calling operation. */
function assertBootWaitReachable(networks: NetworkConfig[], willWait: boolean, name: string | undefined, operation: string, hint: string): void {
	if (!willWait || hasUserModeNetwork(networks)) return;
	throw new QuickCHRError(
		"INVALID_NETWORK",
		`${machineLabel(name)} has ${describeInterfaces(networks)} and no user-mode NIC, so ${operation} cannot wait for it to boot: ` +
		"quickchr reaches the guest's REST API through the user-mode NIC's port forwards, and without one the wait can only time out.",
		hint,
	);
}

/** A user NIC that isn't ether1 has no address on a factory disk: RouterOS gives only
 *  ether1 a DHCP client, so the forwards are half-open and the boot wait can only time
 *  out (#258). Refused up front instead. A booted disk may have been given a client by
 *  hand, so an existing machine is checked only while its provisioning window is open. */
function assertUserNicFirstForWait(networks: NetworkConfig[], willWait: boolean): void {
	if (!willWait) return;
	const userIndex = networks.findIndex((n) => n.specifier === "user");
	if (userIndex > 0) throw userNicNotFirst(userIndex, "this start waits for the guest to boot");
}

/**
 * The provisioning an existing machine's first boot runs, after the refusals that
 * must come before the boot: a user NIC that isn't ether1, a version that takes no
 * provisioning, `--no-wait`/`--frozen`, no user NIC. `undefined` when nothing is
 * pending (identity rides along and never provisions on its own, and a
 * `{ mode: "skip" }` left by `--no-device-mode` asks for nothing, #265). Shared by
 * `start()` and its dry run, so a preview refuses what the start would.
 */
/** Refuse a start whose snapshot saw the provisioning window closed when the record
 *  read under a lock has it open again (#447): a `clean()`, or another start's failed
 *  first boot, reset the machine while this one waited. The caller planned no
 *  provisioning and resolved its CLI defaults for a booted machine, so launching would
 *  boot a factory disk without the first-boot setup a fresh start applies. */
function refuseReopenedWindow(snapshotWindowOpen: boolean, current: MachineState): void {
	if (snapshotWindowOpen || !isProvisioningWindowOpen(current)) return;
	throw new QuickCHRError(
		"MACHINE_LOCKED",
		`Machine "${current.name}" was reset to its first boot (by a clean, or another start's failed first boot) while this start was waiting for it. Nothing was started.`,
		"Run start again: it boots the machine with its saved first-boot setup.",
	);
}

function checkedFirstBootProvisioning(existing: MachineState, opts: StartOptions): ProvisioningRequest | undefined {
	const pendingOpts = firstBootProvisioning(existing, {
		installAllPackages: opts.installAllPackages,
		packages: opts.packages,
		deviceMode: opts.deviceMode,
		user: opts.user,
		disableAdmin: opts.disableAdmin,
		license: opts.license,
		secureLogin: opts.secureLogin,
		identity: opts.identity,
	});
	// Pending provisioning boots in the background and waits even under --fg (#258 review).
	assertUserNicFirstForWait(existing.networks, startWaitsForBoot(opts) || pendingOpts !== undefined);
	if (!pendingOpts) return undefined;
	const pendingMutations = {
		...pendingOpts,
		hasDeviceModeProvisioning: shouldApplyDeviceMode(resolveDeviceModeOptions(pendingOpts.deviceMode)),
	};
	const operation = describeProvisioningOperation(pendingMutations);
	// Before the boot, not after it: `_provisionInstance()` re-checks the version, but
	// only once the guest is up — on RouterOS 6 that is a download-free boot spent on a
	// refusal known in advance.
	assertStaticAddressesSupported(existing.version, pendingOpts.staticAddresses === true, operation);
	assertProvisioningSupportedVersion(existing.version, operation);
	const nicPlan = { dhcp: pendingOpts.dhcpClients === true, addresses: pendingOpts.staticAddresses === true };
	assertWaitAllowsProvisioning(opts, operation, existing.name, nicPlan);
	assertFrozenAllowsProvisioning(opts, operation, existing.name, nicPlan);
	assertProvisioningReachable(existing.networks, existing.name);
	return pendingOpts;
}

/** Start flags that can never go together, refused before any I/O. */
export function assertStartFlagsCompatible(opts: StartOptions): void {
	if (opts.wait === false && opts.background === false) {
		throw new QuickCHRError(
			"INVALID_ARGUMENT",
			"--no-wait (wait: false) cannot be combined with --fg (background: false): a foreground start holds the serial console until QEMU exits, so there is nothing to return early from.",
		);
	}
	if (opts.frozen && opts.background === false) {
		throw new QuickCHRError(
			"INVALID_ARGUMENT",
			"--frozen (frozen: true) cannot be combined with --fg (background: false): a frozen start holds the guest at reset for gdb and a later continue, and a foreground start holds the serial console until QEMU exits instead.",
		);
	}
}

/**
 * The first-boot refusals a new machine's `--dry-run` can make **offline** (#258):
 * dry-run never resolves a channel (DESIGN.md, #216), so the version is unknown here,
 * and a channel is taken to accept provisioning (every channel is past 7.20.8). With
 * an explicit version the CLI asks `start({ dryRun })` instead, which knows the version.
 */
export async function assertNewMachinePreview(opts: StartOptions): Promise<void> {
	// Receive slots are checked against the NICs and every other machine's ports (#303
	// review), which needs no version: the same allocation a real start makes, nothing saved.
	assertStartFlagsCompatible(opts);
	// An unnamed preview takes a name no machine can have ("/" is never in one), so the
	// allocator's "every other machine" includes them all.
	if ((opts.receivePorts?.length ?? 0) > 0) await pickNewMachineResources(opts.name ?? "/dry-run-preview", opts);
	const networks = resolveStartNetworks(opts.networks, opts.network);
	const dhcpClients = hasDhcpPlan(networks);
	if (dhcpClients) assertUserNicFirstForPlan(networks);
	const staticAddresses = hasStaticAddressPlan(networks);
	const mutations = {
		installAllPackages: opts.installAllPackages,
		packages: opts.packages,
		hasDeviceModeProvisioning: shouldApplyDeviceMode(resolveDeviceModeOptions(opts.deviceMode)),
		user: opts.user,
		disableAdmin: opts.disableAdmin,
		license: opts.license,
		secureLogin: opts.secureLogin,
		dhcpClients,
		staticAddresses,
	};
	const provisioning = hasProvisioningMutations(mutations);
	assertUserNicFirstForWait(networks, startWaitsForBoot(opts) || provisioning);
	if (!provisioning) return;
	assertWaitAllowsProvisioning(opts, describeProvisioningOperation(mutations), undefined, { dhcp: dhcpClients, addresses: staticAddresses });
	assertFrozenAllowsProvisioning(opts, describeProvisioningOperation(mutations), undefined, { dhcp: dhcpClients, addresses: staticAddresses });
}

const NEW_MACHINE_NO_USER_NIC_HINT =
	"Add a user-mode NIC alongside the others (--add-network user --add-network <spec>), or pass --no-wait (wait: false) to boot without waiting.";
const EXISTING_MACHINE_NO_USER_NIC_HINT =
	"Start it with --no-wait (wait: false) or --fg to boot without waiting, or recreate it with a user-mode NIC alongside its other networks (--add-network user --add-network <spec>).";

/** Provisioning runs over localhost REST/SSH, which needs a user-mode NIC. Checked
 *  before the image download and before a recorded first-boot provisioning
 *  relaunches the machine, so neither boots into a wait it cannot pass (#268). */
function assertProvisioningReachable(networks: NetworkConfig[], name: string | undefined): void {
	if (hasUserModeNetwork(networks)) return;
	throw new QuickCHRError(
		"NETWORK_UNAVAILABLE",
		`Provisioning (packages, login setup, device-mode, license) requires a user-mode network interface for localhost access, ` +
		`and ${machineLabel(name, true)} has ${describeInterfaces(networks)}. ` +
		"Add a user-mode network (--add-network user --add-network <spec>) or remove provisioning options.",
	);
}

// --- Socket registry lifecycle helpers ---

function getSocketNamedNetworks(state: MachineState): string[] {
	return state.networks
		.filter((n) => typeof n.specifier === "object" && n.specifier.type === "socket")
		.map((n) => (n.specifier as { type: "socket"; name: string }).name);
}

/** Refuse a machine with two NICs on one named pair link (#417 review). The machine holds
 *  one end of it, so both NICs would bind the same endpoint. Names are case-insensitive,
 *  so `socket::SW` and `socket::sw` are one link, unless the registry holds two legacy
 *  links spelled that way (`sameSocketLink()`). `mcast` is a segment with no ends, and is
 *  left alone. */
function assertNoLinkTwice(state: MachineState): void {
	const names = getSocketNamedNetworks(state);
	for (let j = 1; j < names.length; j++) {
		const name = names[j] as string;
		const first = names.slice(0, j).find((earlier) => sameSocketLink(earlier, name));
		if (first === undefined) continue;
		const link = resolveSocketName(name);
		if (getNamedSocket(link)?.mode === "mcast") continue;
		throw linkTwiceError(state, link, first, name);
	}
}

function linkTwiceError(state: MachineState, link: string, first: string, second: string): QuickCHRError {
	return new QuickCHRError(
		"INVALID_NETWORK",
		`Machine "${state.name}" has two NICs on named socket "${link}" (socket::${first} and socket::${second}). ` +
		"Socket names are case-insensitive, and a machine holds one end of a pair link, so both NICs would bind the same endpoint.",
		`Give the machine one NIC on socket::${link}: recreate it, or remove the other NIC from its networks.`,
	);
}

/** Refuse a start that a named socket has no room for, before any I/O.
 *
 *  Only a *new* member is refused: a machine already holding an endpoint is simply
 *  restarting into its own slot. An unknown socket is left alone — `start()`
 *  auto-creates it further down. A holder whose machine no longer exists does not count
 *  (#352): the join drops it under the link's lock and takes its end, so refusing here
 *  would keep the link stuck. This check only reads; it never prunes. Exported for tests. */
export function assertNamedSocketsHaveRoom(opts: StartOptions, logger: ProgressLogger): void {
	// Specifiers only, not resolveStartNetworks(): this runs for saved machines too, and
	// the first-boot DHCP planner (#258) would refuse a layout a saved machine already has.
	const specifiers = opts.networks
		? opts.networks.map((input) => normalizeNetworkInput(input).specifier)
		: resolveStartNetworks(undefined, opts.network).map((n) => n.specifier);
	const named = specifiers
		.filter((spec): spec is { type: "socket"; name: string } =>
			typeof spec === "object" && spec !== null && spec.type === "socket");
	for (const { name } of named) {
		const entry = getNamedSocket(name);
		if (!entry?.endpoints) continue;
		// getSocketSlot, not includes(): an older spelling of this machine holds its end too (#417).
		if (opts.name && getSocketSlot(entry, opts.name) !== undefined) continue;
		if (entry.endpoints.includes(null)) continue;
		const held = entry.endpoints.filter((m): m is string => m !== null && !isDeadMember(m));
		if (held.length < entry.endpoints.length) continue;
		logger.debug(`socket::${name} endpoints held by ${held.join(", ")}`);
		throw new QuickCHRError(
			"NETWORK_UNAVAILABLE",
			`Named socket "${name}" is a ${entry.mode} link and carries 2 machines; ` +
			`${held.join(" and ")} already hold both ends. ` +
			`Stop one of them, or on a Linux host create an N-way segment with 'quickchr networks sockets create <name> --mode mcast'.`,
		);
	}
}

/** QEMU version for the binary this machine's arch will run on, when it can be read.
 *  `-netdev dgram` needs 7.2, and a named socket should say so rather than failing at
 *  spawn with a netdev QEMU does not recognize. */
function qemuVersionForArch(platform: PlatformInfo, arch: Arch): string | undefined {
	const bin = arch === "arm64" ? platform.qemuBinArm64 : platform.qemuBinX86;
	return bin ? getQemuVersion(bin) : undefined;
}

/** How long a background launch waits for QEMU to report every `listen-connect` stream
 *  listener as bound (#356). The bind is asynchronous, but it normally finishes before
 *  spawnQemu()'s early-exit wait ends; this covers a slow host. */
const STREAM_LISTEN_CONFIRM_MS = 10_000;

/** After a background spawn: why the launch must fail, or undefined when every
 *  `listen-connect` stream listener is bound (#356). QEMU binds a stream listener
 *  asynchronously and, when the bind fails, keeps running with the error only in
 *  `info network`, until the guest first transmits on that NIC, which crashes QEMU (see
 *  `streamListenerExitFailure()`); the legacy listener exited at startup instead. A failed
 *  bind is reported at once. A QEMU that has exited is reported at once too: polling its
 *  monitor until the deadline would only end in "the monitor did not answer". A status
 *  that stays pending (`initializing`, or a monitor that can't be read) is reported at the
 *  deadline, because otherwise the launch would report a link that may have no listener.
 *  Each query is capped at the time left, and must end at the monitor prompt, so a partial
 *  reply from a QEMU that is exiting doesn't count. On QEMU 8.x an empty status reads as
 *  bound (see `streamListenerStates()`): there the check is best effort. */
async function streamListenersFailure(
	state: MachineState,
	networks: NetworkConfig[],
	spawned: SpawnedQemu,
): Promise<QuickCHRError | undefined> {
	if (!networks.some((n) => n.resolved?.streamListen)) return undefined;
	const deadline = Date.now() + STREAM_LISTEN_CONFIRM_MS;
	let unresolved: StreamListenerState | undefined;
	let monitorError: string | undefined;
	for (;;) {
		if (pidLiveness(spawned.pid) === "dead") return exitedStreamListenersFailure(networks, spawned);
		const left = deadline - Date.now();
		let info: string | undefined;
		try {
			info = await monitorCommand(
				state.machineDir,
				"info network",
				Math.max(500, Math.min(MONITOR_FAST_QUERY_TIMEOUT_MS, left)),
				state.portBase,
				{ requirePrompt: true },
			);
			monitorError = undefined;
		} catch (e) {
			monitorError = e instanceof Error ? e.message : String(e);
		}
		if (info !== undefined) {
			const states = streamListenerStates(info, networks);
			const failed = states.find((s) => s.state === "failed");
			if (failed) return streamListenerFailure(failed);
			unresolved = states.find((s) => s.state === "pending");
			if (!unresolved) return undefined;
		}
		if (Date.now() >= deadline) break;
		await Bun.sleep(Math.min(250, Math.max(0, deadline - Date.now())));
	}
	if (pidLiveness(spawned.pid) === "dead") return exitedStreamListenersFailure(networks, spawned);
	if (unresolved && !monitorError) return streamListenerFailure(unresolved);
	const listen = networks.find((n) => n.resolved?.streamListen)?.resolved?.streamListen;
	return new QuickCHRError(
		"NETWORK_UNAVAILABLE",
		`Could not confirm that named socket "${listen?.link}" is listening on 127.0.0.1:${listen?.port}: ` +
		`the QEMU monitor did not answer within ${STREAM_LISTEN_CONFIRM_MS / 1000} s (${monitorError}).`,
		"Check qemu.log in the machine directory, then start the machine again.",
	);
}

/** A background QEMU spawn, with where its output starts in `qemu.log` (the log is
 *  appended to across launches). */
interface SpawnedQemu extends QemuSpawn {
	logPath: string;
	logOffset: number;
}

function fileSize(path: string): number {
	try { return statSync(path).size; } catch { return 0; }
}

/** The failure for a QEMU that exited during the post-spawn check: how it ended, as far as
 *  the spawn handle tells, and what it wrote to `qemu.log` (#356). */
function exitedStreamListenersFailure(networks: NetworkConfig[], spawned: SpawnedQemu): QuickCHRError {
	const proc = spawned.process;
	const exit = proc?.signalCode
		? `was killed by ${proc.signalCode}`
		: typeof proc?.exitCode === "number" ? `exited with status ${proc.exitCode}` : "exited";
	let logTail = "";
	try {
		const log = readFileSync(spawned.logPath);
		logTail = log.subarray(Math.max(spawned.logOffset, log.length - 800)).toString("utf-8");
	} catch { /* no log: the error still names the port and the exit */ }
	return streamListenerExitFailure(networks, exit, logTail);
}

/** The machine's record from the moment a new QEMU exists until its caller's own save
 *  (#480). That save comes after the 1.5 s startup check, and a start interrupted before it
 *  left a VM that `stop` and `remove` did not know: they reported success and it kept running.
 *
 *  `record` saves the machine as running with this pid, marked `launching`. `undo` puts the
 *  previous record and login back when that QEMU did not stay or the caller's save failed, so
 *  the failure path sees what it saw before the spawn (no `machine.json` for a new machine).
 *  A record that can't be saved is left to the caller's save to report. */
function recordEarly(state: MachineState, accel: string | undefined): { record: (pid: number) => void; undo: () => void } {
	let undo: (() => void) | undefined;
	return {
		record: (pid) => {
			try {
				const before = loadMachine(state.name);
				const restoreCredentials = snapshotInstanceCredentials(state.name);
				undo = () => {
					try {
						if (before) saveMachine(before);
						else rmSync(join(state.machineDir, "machine.json"), { force: true });
					} catch (error) {
						const next = !before ? ` Run 'quickchr remove ${shellQuote(state.name)}' before starting it again.`
							: isProvisioningWindowOpen(before) ? ` Run 'quickchr clean ${shellQuote(state.name)}' before starting it again, or its first-boot setup is skipped.` : "";
						createLogger().warn(`Machine "${state.name}" keeps the record of a start that failed (${error instanceof Error ? error.message : String(error)}).${next}`);
					} finally {
						restoreCredentials();
					}
				};
				const next: MachineState = { ...state, pid, status: "running", launching: true, lastStartedAt: new Date().toISOString() };
				if (accel) recordLaunchAccel(next, accel);
				saveMachine(next);
			} catch { /* the caller's save follows */ }
		},
		undo: () => {
			try { undo?.(); } catch { /* the start's own error says what failed */ }
			undo = undefined;
		},
	};
}

/** Every QEMU spawn of a machine goes through here: the first launch, the hardware-accel
 *  boot retry, and the device-mode power cycle. A `listen-connect` stream listener's port
 *  is checked before the spawn and, for a background spawn, confirmed bound after it
 *  (#356); a replacement QEMU can find its port taken as easily as a first one. A
 *  foreground spawn blocks until QEMU exits, so it gets the pre-spawn check only.
 *
 *  On a failed check this stops the QEMU it spawned and waits for it to exit. Only once
 *  it has exited is the machine marked stopped (slot released, pid file cleared,
 *  machine.json updated if it exists); the caller's own failure path then runs as for
 *  any failed spawn. A QEMU that won't exit keeps its pid file, and the error says so. */
async function spawnCheckedQemu(
	state: MachineState,
	networks: NetworkConfig[],
	qemuArgs: string[],
	background: boolean,
	accel?: string,
): Promise<{ pid: number; undoRecord: () => void }> {
	assertStreamListenPortsFree(networks);
	const logPath = join(state.machineDir, "qemu.log");
	const logOffset = fileSize(logPath);
	const early = recordEarly(state, accel);
	let spawned: QemuSpawn;
	try {
		spawned = await spawnQemu(qemuArgs, state.machineDir, background, early.record);
	} catch (error) {
		early.undo();
		if (error instanceof QemuEarlyExitError && networks.some((n) => n.resolved?.streamListen)) {
			const failure = exitedStreamListenersFailure(networks, { ...error.spawned, logPath, logOffset });
			// A free listener port is no evidence of a bind failure. Keep the original
			// startup error (bad arguments, permissions, firmware, etc.) in that case.
			if (failure.code === "NETWORK_UNAVAILABLE") {
				finalizeStoppedState(state);
				throw failure;
			}
		}
		throw error;
	}
	if (!background) return { ...spawned, undoRecord: early.undo };
	const failure = await streamListenersFailure(state, networks, { ...spawned, logPath, logOffset });
	if (!failure) return { ...spawned, undoRecord: early.undo };
	try { await stopQemu(spawned.pid); } catch { /* judged by the exit wait below */ }
	if (await waitForPidExit(spawned.pid, 5000)) {
		early.undo();
		finalizeStoppedState(state);
		throw failure;
	}
	// Still alive: record the machine as running with this pid, so status, stop and remove
	// can find the process that holds the port and the disk. Callers rethrow this error
	// without their stopped-state or rollback paths.
	state.pid = spawned.pid;
	state.status = "running";
	// Its own launch, not the previous QEMU's: a TCG replacement must not keep a KVM
	// `lastAccel` (and so a KVM device-mode window) or an earlier boot's time.
	state.lastStartedAt = new Date().toISOString();
	if (accel) recordLaunchAccel(state, accel);
	try { saveMachine(state); } catch { /* the error below still names the pid */ }
	throw new SpawnedQemuStillRunning(spawned.pid, failure, state.name);
}

/** One QEMU spawn of a machine, from its launch config: reserve this spawn's capture
 *  files (#338), build the argv, then {@link spawnCheckedQemu}. Every spawn takes new
 *  files — the first launch, the hardware-accel boot retry and the device-mode power
 *  cycle — because QEMU opens a capture with `O_TRUNC`, and reusing a path would erase
 *  the previous attempt's capture. `config.networks` is replaced with the reserved
 *  copies, and the paths are recorded on `state.networks` for the caller's save, which
 *  takes `undoRecord` in case it fails ({@link saveSpawnedState}). On any failure, files QEMU never opened are deleted and forgotten. Exported for tests. */
export async function buildAndSpawnQemu(state: MachineState, config: QemuLaunchConfig): Promise<{ pid: number; qemuArgs: string[]; undoRecord: () => void }> {
	// The run markers describe one QEMU process. A new one is never paused and is
	// frozen only when launched so; set them before any path can record its pid
	// (the still-running spawn failure saves it) or save the record (foreground exit).
	state.paused = undefined;
	state.frozen = config.frozen ? true : undefined;
	state.launching = undefined;
	// The previous launch's paths: a reservation rolled back below restores them, so the
	// last capture that exists stays discoverable.
	const prior = state.networks.map((n) => n.captureFile);
	config.networks = reserveCaptureFiles(state.name, state.machineDir, state.networks, config.networks, new Date(), getDataDir());
	// A foreground spawn blocks until QEMU exits, and the caller saves state only then.
	// Publish the new paths first, so `captureFiles()` and `list` can find a live capture.
	if (!config.background) publishCaptureFiles(state);
	try {
		const qemuArgs = await buildQemuArgs(config);
		const { pid, undoRecord } = await spawnCheckedQemu(state, config.networks, qemuArgs, config.background, config.accel);
		return { pid, qemuArgs, undoRecord };
	} catch (e) {
		// A QEMU that won't exit may still be writing; leave its files alone.
		if (!(e instanceof SpawnedQemuStillRunning)) {
			discardUnusedCaptureFiles(state, config.networks, prior);
			if (!config.background) publishCaptureFiles(state);
		}
		throw e;
	}
}

/** Write only the NICs' `captureFile` paths into the machine's record, if it has one
 *  yet. The rest of `state` may hold this launch's unsaved changes, which its caller
 *  saves at the usual point. Exported for tests. */
export function publishCaptureFiles(state: MachineState): void {
	const record = loadMachine(state.name);
	if (!record || record.createdAt !== state.createdAt) return;
	record.networks = record.networks.map((net, i) => {
		const file = state.networks[i]?.captureFile;
		const { captureFile: _old, ...rest } = net;
		return file ? { ...rest, captureFile: file } : rest;
	});
	try { saveMachine(record); } catch { /* best effort: the post-exit save records them */ }
}

/** After a failed spawn: delete the capture files this launch reserved that QEMU never
 *  opened (still empty; QEMU writes the pcap header when it opens one), so a failed start
 *  leaves no empty file behind in a caller's directory (#338). Each NIC's record goes back
 *  to `prior`, its path before this launch, so the last capture that exists stays
 *  discoverable. */
function discardUnusedCaptureFiles(state: MachineState, networks: NetworkConfig[], prior: readonly (string | undefined)[] = []): void {
	networks.forEach((net, i) => {
		const file = net.captureFile;
		if (!file || !removeIfEmpty(file)) return;
		const stored = state.networks[i];
		if (stored?.captureFile !== file) return;
		const previous = prior[i];
		if (previous !== undefined && previous !== file) stored.captureFile = previous;
		else delete stored.captureFile;
	});
}

/** A spawn whose post-spawn check failed and whose QEMU didn't exit when stopped
 *  (#356). The machine is recorded as running with `pid`; a caller must not mark it
 *  stopped, release its socket slots, or delete its directory. */
class SpawnedQemuStillRunning extends QuickCHRError {
	readonly pid: number;
	/** `recorded`: false when the machine's state could not be saved with this pid, so
	 *  only the error names the process. */
	constructor(pid: number, failure: QuickCHRError, name: string, recorded = true) {
		super(
			failure.code,
			recorded
				? `${failure.message} QEMU (pid ${pid}) was stopped but has not exited, so it may still hold the port and the disk; machine "${name}" is recorded as running with that pid.`
				: `${failure.message} QEMU (pid ${pid}) was stopped but has not exited, so it may still hold the port and the disk; machine "${name}"'s state could not be saved with that pid.`,
			recorded
				? `Run 'quickchr stop ${shellQuote(name)}' (or end process ${pid}), then start the machine again. ${failure.installHint ?? ""}`.trim()
				: `End process ${pid}, then start the machine again. ${failure.installHint ?? ""}`.trim(),
		);
		this.pid = pid;
	}
}

/** Join every named socket the machine uses, pushing each link it joined onto `joined`
 *  as it goes, so a caller rolling back a failed start releases only those. */
function registerSocketMembers(state: MachineState, logger: ProgressLogger, joined: string[] = []): void {
	assertNoLinkTwice(state);
	// The check above reads the registry before any join. A legacy link removed meanwhile
	// (`sw` beside `Sw`) makes a later spelling join the other one, so check the links
	// the joins actually returned as well.
	const joinedAs = new Map<string, string>();
	for (const name of getSocketNamedNetworks(state)) {
		let entry: SocketEntry;
		try {
			// Create-if-missing and join under one registry lock: two concurrent starts
			// both pass a test-then-create, and both then claim the same endpoint slot.
			// A full link first drops holders whose machine no longer exists (#352).
			entry = joinNamedSocket(name, state.name, {
				autoCreated: true,
				onPrune: (member) => logger.warn(staleMemberMessage(member)),
			});
			joined.push(name);
		} catch (e) {
			// A full two-member link is a refusal, not a warning: carrying on would spawn
			// QEMU with no endpoint to bind, and on a `dgram` link a second machine
			// binding the same path unlinks the first one's socket and steals the link
			// with nothing logged on either side. A registry state error (a record named
			// for another link, a lock that timed out) is one too: the join didn't
			// happen, and the rollback must not act on a record quickchr refused (#352).
			if (e instanceof QuickCHRError && (e.code === "NETWORK_UNAVAILABLE" || e.code === "STATE_ERROR")) throw e;
			console.warn(`Warning: failed to register socket member "${state.name}" on "${name}": ${e instanceof Error ? e.message : String(e)}`);
			continue;
		}
		const first = joinedAs.get(entry.name);
		if (first !== undefined && entry.mode !== "mcast") throw linkTwiceError(state, entry.name, first, name);
		joinedAs.set(entry.name, name);
	}
}

/** Report the transport each named socket resolved to.
 *
 *  #158's acceptance bar: nothing about a named socket should require opening a file
 *  under the data dir. The field report that produced these issues had to read
 *  `machine.json` to discover its link was UDP multicast, after ping had already
 *  failed silently. */
function reportSocketTransports(state: MachineState, logger: ProgressLogger): void {
	for (const name of getSocketNamedNetworks(state)) {
		const entry = getNamedSocket(name);
		if (!entry) continue;
		logger.status(`  Network socket::${name}: ${describeSocketTransport(entry, getSocketSlot(entry, state.name))}`);
	}
}

/** What identifies a directory on disk: its device and inode where the filesystem reports
 *  one, and its canonical path (`realpath`, which resolves symlinks and, on Windows, returns
 *  the stored case). `undefined` when the path doesn't exist. */
export type DirIdentity = { inode?: string | undefined; real?: string | undefined };
export function dirIdentity(path: string): DirIdentity | undefined {
	let inode: string | undefined;
	try {
		const st = statSync(path, { bigint: true });
		if (st.ino !== 0n) inode = `${st.dev}:${st.ino}`;
	} catch {
		return undefined;
	}
	let real: string | undefined;
	try {
		real = realpathSync.native(path);
	} catch {
		/* keep the inode alone */
	}
	return { inode, real };
}

/** A predicate for registry member names that refer to the same machine directory as
 *  `name`: the same device and inode, or, where the filesystem reports no inode (some
 *  Windows filesystems report 0), the same canonical path. Case aliases on a
 *  case-insensitive filesystem match; distinct directories on a case-sensitive one don't.
 *  A name whose directory doesn't exist matches only itself. */
export function sameMachineDir(name: string, identityOf: (path: string) => DirIdentity | undefined = dirIdentity): (member: string) => boolean {
	const target = identityOf(getMachineDir(name));
	return (member) => {
		if (member === name) return true;
		if (!target) return false;
		const other = identityOf(getMachineDir(member));
		if (!other) return false;
		if (target.inode && other.inode) return target.inode === other.inode;
		return target.real !== undefined && target.real === other.real;
	};
}

/** Claim each named socket's endpoint, then resolve — releasing the claims if
 *  resolution fails.
 *
 *  Membership is persisted *before* networks resolve, because the resolver needs to
 *  know which end this machine holds. So a resolution that throws — a `dgram` link on
 *  Windows, or on a QEMU older than 7.2 — would otherwise leave the machine holding an
 *  endpoint it never used, and two failed starts would fill a link with machines that
 *  are not running. */
export function registerAndResolveNetworks(
	state: MachineState,
	ctx: { platform: PlatformInfo; qemuVersion?: string | undefined },
	hostfwd: string,
	logger: ProgressLogger = createLogger(),
): NetworkConfig[] {
	const joined: string[] = [];
	try {
		// Inside the try, not before it: this claims one endpoint per named socket, so a
		// machine on two links whose second link is full would otherwise keep the first
		// claim — and the caller cannot clean it either, since it only learns about the
		// claim once this returns.
		registerSocketMembers(state, logger, joined);
		return resolveAllNetworks(state.networks, { ...ctx, machine: state.name }, hostfwd);
	} catch (e) {
		// Only the links this start joined: a link it never reached (or one whose join was
		// refused) may hold a membership this start must not take away (#352 review).
		unregisterSocketMembers(state, joined);
		throw e;
	}
}

function unregisterSocketMembers(state: MachineState, links: readonly string[] = getSocketNamedNetworks(state)): void {
	for (const name of links) {
		try {
			removeSocketMember(name, state.name);
		} catch (e) {
			console.warn(`Warning: failed to unregister socket member "${state.name}" from "${name}": ${e instanceof Error ? e.message : String(e)}`);
		}
	}
}

// --- License helpers ---

const MISSING_LICENSE_CREDENTIALS =
	"License requested but no MikroTik.com credentials were found. Pass them " +
	"(--license-account/--license-password, or LicenseOptions account/password), set " +
	"MIKROTIK_WEB_ACCOUNT / MIKROTIK_WEB_PASSWORD, or save them to quickchr's credential " +
	"file (the interactive 'quickchr set <name> --license' prompt offers to). The OS " +
	"keychain is not read: credentials an earlier quickchr saved there must be saved again.";

/** Resolve a LicenseInput to a full LicenseOptions, filling in credentials from
 *  env vars / the saved credential file when not provided by the caller. Returns null when
 *  credentials cannot be found. */
async function resolveLicenseInput(input: LicenseInput): Promise<LicenseOptions | null> {
	const opts: LicenseOptions = typeof input === "string" ? { level: input } : { ...input };
	if (opts.account !== undefined || opts.password !== undefined) return { ...opts, ...licenseCredentialInputs(opts) };
	const stored = await getStoredCredentials();
	if (stored) {
		opts.account = stored.account;
		opts.password = stored.password;
		return opts;
	}
	return null;
}

/** `add()` records only the license level. Say so when the caller passed credentials
 *  that will not be kept.
 *
 *  No credential lookup here: `add` boots nothing, so it has nothing to protect; the
 *  first `start` resolves credentials and refuses before booting if there are none. */
function warnLicenseIntent(license: LicenseInput, logger: ProgressLogger): void {
	if (typeof license !== "string" && (license.account || license.password)) {
		logger.warn("License credentials are not stored with the machine — only the level is. The first start resolves them from MIKROTIK_WEB_ACCOUNT / MIKROTIK_WEB_PASSWORD or the saved credential file.");
	}
}

/** Resolve a license step's credentials *before* the boot it would otherwise fail at
 *  the end of, and hand the result to provisioning.
 *
 *  Resolved once, on purpose: the caller swaps the request for this explicit pair, so
 *  the license step applies exactly what was checked before the boot (a credential file
 *  edited or removed during the boot cannot change or fail it). The pair lives only in
 *  memory: state records `licenseLevelOf()` of it, never the credentials. The fallback
 *  after explicit options and the env-var pair is quickchr's credential file, never the
 *  OS keychain (#410). */
async function resolveLicenseForBoot(license: LicenseInput | undefined): Promise<LicenseOptions | undefined> {
	if (license === undefined) return undefined;
	const resolved = await resolveLicenseInput(license);
	if (!resolved) throw new QuickCHRError("PROCESS_FAILED", MISSING_LICENSE_CREDENTIALS);
	return resolved;
}

/** Put a machine's disks back to the factory image and drop the credential material
 *  that authenticated to the erased guest. Machine state is the caller's to update:
 *  `clean()` clears the guest facts and keeps intent, a provisioning rollback restores
 *  the record it had before the failed run. QEMU must already be stopped. */
async function resetGuestToFactory(state: MachineState): Promise<void> {
	// NOTE: this deliberately does NOT delete efi-vars.fd. On the arm64 `virt`
	// machine that file stores UEFI boot order (Boot0000 -> first virtio-blk-pci
	// disk), not OS state; wiping it forces a full device scan (~480s) on the next
	// boot. The fresh disk re-copy below is a sufficient factory reset. Regression
	// anchor: the "clean() resets disk to factory defaults" arm64 integration test
	// (120s reboot wait would blow past 480s if the wipe were reintroduced).
	// Re-copy fresh image from cache
	const imgPath = join(getCacheDir(), `chr-${state.version}${state.arch === "arm64" ? "-arm64" : ""}.img`);
	if (!existsSync(imgPath)) {
		throw new QuickCHRError("MACHINE_NOT_FOUND", `Cached image not found: ${imgPath}`);
	}
	// Before any disk is touched: a credential store that cannot be updated (unreadable
	// or invalid JSON is STATE_ERROR) must fail the reset while the guest and its record
	// still agree, not after the disk is already factory-fresh (#323). A disk step that
	// fails before the guest's boot disk is gone puts the login back, since that guest
	// survives; once the disk is erased, the login is stale and stays deleted.
	const restoreCredentials = snapshotInstanceCredentials(state.name);
	deleteInstanceCredentials(state.name);
	let guestErased = false;
	try {
		// Drop boot.qcow2 and the extra disks, then rebuild the boot disk from the cache.
		// A raw disk.img is replaced atomically. On a qcow2 machine, disk.img is the unused
		// raw copy machines created before 0.5.1 kept: the new boot.qcow2 is converted from
		// the cache, so the copy goes too (#199).
		const format = bootDiskFormatOf(state);
		cleanDiskFiles(state.machineDir);
		// A qcow2 boot disk is deleted above (if the unlink worked: cleanDiskFiles()
		// ignores failures); a raw disk.img only when it is replaced.
		if (format === "qcow2" && !existsSync(join(state.machineDir, "boot.qcow2"))) guestErased = true;
		await writeBootDisk(state.machineDir, imgPath, format, state.bootSize);
		guestErased = true;
		if (format === "qcow2") rmSync(join(state.machineDir, "disk.img"), { force: true });
		await ensureConfiguredDisks(state.machineDir, state.bootSize, state.extraDisks, format, { booted: false });
	} catch (err) {
		if (!guestErased) {
			try { restoreCredentials(); } catch { /* the reset error says what failed */ }
		}
		throw err;
	}

	// The managed keypair authenticated to the account factory reset erased,
	// so it is dead credential material sitting in the machine dir. Removing
	// it also keeps a future re-provision viable: `ssh-keygen -f <path>` on an
	// existing file exits 1 with "already exists" rather than overwriting
	// (verified locally), so a leftover key would break `installSshKey()`.
	rmSync(join(state.machineDir, "ssh"), { recursive: true, force: true });
}

/** Options every machine-lock acquisition passes: the pre-0.5 lock to honour, and the
 *  noun for `MACHINE_LOCKED`. */
/** SCP options for a machine: its resolved login plus the managed private key. RouterOS
 *  refuses password login for a user that has a key, so the managed `quickchr` user
 *  can only authenticate by key (#229). The key rides only with its owner: the stored
 *  credentials can name another user (`saveInstanceCredentials()` is public), and
 *  `IdentitiesOnly=yes` would then hide that user's own keys. With the key, ssh_config
 *  is replaced by an empty file, as in the provisioning probe that verified the key,
 *  so a host `PubkeyAuthentication no` cannot turn key auth off. Exported for the unit test. */
export async function scpOptions(state: MachineState, sshPort: number): Promise<ScpOptions> {
	const creds = resolveCreds(state);
	const keyPath = state.managedSshKey?.privateKeyPath;
	if (!keyPath || creds.user !== state.user?.name || !existsSync(keyPath)) return { sshPort, ...creds };
	return { sshPort, ...creds, identityFile: keyPath, sshConfigFile: await ensureEmptySshConfig(dirname(keyPath)) };
}

function machineLockOptions(name: string, machineDir: string): { legacyPath: string; subject: string } {
	return { legacyPath: legacyMachineLockPath(machineDir), subject: `Machine "${name}"` };
}

/** The machine lock outlives its machine (see lock.ts), so a caller that has just
 *  taken it must check that the machine it was asked about is still there, and is not
 *  another machine created under the same name while it waited. Acting on the old
 *  snapshot would mean stopping a stale pid. */
function assertSameMachine(state: MachineState): void {
	const fresh = loadMachine(state.name);
	if (!fresh || fresh.createdAt !== state.createdAt) {
		throw new QuickCHRError(
			"MACHINE_NOT_FOUND",
			`Machine "${state.name}" was removed${fresh ? " and created again" : ""} while this operation waited for it.`,
		);
	}
}

/** How long `stop`/`clean`/`remove` wait for an operation already holding the machine
 *  lock. The holder is almost always a start or relaunch waiting for boot, so the wait
 *  is that boot budget: a `stop` issued during a `start` runs after it rather than
 *  failing, and a holder that never finishes still cannot block it forever (#181). */
function lifecycleLockWaitMs(state: MachineState): number {
	const withPackages = !!state.installAllPackages || (state.packages?.length ?? 0) > 0;
	return defaultBootTimeout(state.arch, withPackages, state.lastAccel);
}

/** A QEMU that runs for this machine although its record says stopped: its launcher died
 *  before recording it (#480). Put it into `state`, so that the caller stops it instead of
 *  reporting success, or deleting its disk, under a live VM. A process whose identity can't
 *  be confirmed is not signalled: refuse, as `removeOrphan()` does (#294). Caller holds the
 *  machine lock, so no start is in flight. */
function adoptUnrecordedQemu(state: MachineState, op: string): void {
	if (isMachineRunning(state)) return;
	const live = liveQemuFor(state.machineDir);
	if (!live) return;
	if (!live.verified) {
		throw new QuickCHRError(
			"MACHINE_RUNNING",
			`Machine "${state.name}" is recorded as stopped, but process ${live.pid} from its qemu.pid is still running; quickchr could not confirm whether it is this machine's QEMU. Nothing was changed.`,
			`If PID ${live.pid} is this machine's QEMU, stop it; if it is not, delete ${shellQuote(join(state.machineDir, "qemu.pid"))}. Then run 'quickchr ${op} ${shellQuote(state.name)}' again.`,
		);
	}
	state.status = "running";
	state.pid = live.pid;
}

/** Run a lifecycle operation under the machine's lock, waiting for a current holder.
 *  State is re-read once the lock is held: a handle's snapshot predates whatever the
 *  holder just did, and `state.pid` read from it may name a process that has exited or
 *  one the OS has since reused (#180, #181). */
async function withMachineLock<T>(
	state: MachineState,
	op: LockOperation,
	fn: () => Promise<T>,
	onReleaseError?: (message: string) => void,
): Promise<T> {
	const endsQemu = op === "stop" || op === "shutdown" || op === "remove" || op === "clean";
	if (endsQemu) preflightOwnQemu(state, op);
	const lock = await acquireLock(machineLockPath(state.machineDir), op, {
		...machineLockOptions(state.name, state.machineDir),
		waitMs: lifecycleLockWaitMs(state),
		onWait: (holder) => createLogger().warn(
			`Machine "${state.name}" is busy with \`${holder.op}\` (pid ${holder.pid}) — waiting for it to finish before \`${op}\`.`,
		),
	});
	let done = false;
	try {
		assertSameMachine(state);
		refreshMachineState(state);
		if (endsQemu) adoptUnrecordedQemu(state, op);
		const result = await fn();
		done = true;
		return result;
	} finally {
		if (!onReleaseError) {
			lock.release();
		} else if (!done) {
			// The operation's own error is what the caller needs; a release failure would hide it.
			try {
				lock.release();
			} catch { /* the lock is taken over once this process exits */ }
		} else {
			// The operation is done and saved: a release that fails twice (a failed marker write
			// leaves it retryable) is reported, not thrown over the result (#453 Codex sweep).
			const error = releaseWithRetry(lock);
			if (error) onReleaseError(error);
		}
	}
}

/** The body of `stop()`, for a caller that already holds the machine lock. The lock is
 *  not reentrant, so code inside a locked start or relaunch calls this, never
 *  `instance.stop()`. */
/** Refuse a lifecycle operation on a QEMU another user owns (#259): it is running and
 *  this process cannot signal it, so carrying on would record `stopped` (or delete
 *  state) under a live VM and report a success that did not happen. */
function assertOwnQemu(state: MachineState, action: string, actionArgs?: string): void {
	if (state.pid && isMachineForeign(state)) throw foreignQemuError(state.pid, state.name, action, actionArgs);
}

/** `assertOwnQemu()` before taking the lock, read-only: a `sudo quickchr start` can
 *  leave a root-owned lock behind, and acquiring it would fail with a raw EACCES before
 *  the locked check ran. The locked check stays, for a state change in between. */
function preflightOwnQemu(state: MachineState, action: string, actionArgs?: string): void {
	assertOwnQemu(loadMachine(state.name) ?? state, action, actionArgs);
}

async function stopUnderLock(state: MachineState): Promise<void> {
	assertOwnQemu(state, "stop");
	if (state.pid) {
		await stopQemu(state.pid);
	}
	finalizeStoppedState(state);
}

/** Persist stopped state and release endpoints. Caller holds the lifecycle lock. */
function finalizeStoppedState(state: MachineState): void {
	unregisterSocketMembers(state);
	// A background QEMU leaves qemu.pid behind; once it has exited, a stale pid there
	// could later be reused by an unrelated process (#294).
	clearStalePidfile(state.machineDir);
	// The frozen and paused markers belong to a live QEMU — a stopped machine
	// holds nothing, so the flags go with the pid (#214, #375).
	const current = loadMachine(state.name);
	if (current) {
		current.status = "stopped";
		current.pid = undefined;
		current.frozen = undefined;
		current.paused = undefined;
		saveMachine(current);
	}
	state.status = "stopped";
	state.pid = undefined;
	state.frozen = undefined;
	state.paused = undefined;
}

/** Set or drop the live run markers (`frozen`, `paused`), in state and on disk.
 *  Dual-write like the provisioning record: the caller's handle and the next reader
 *  agree. A key left out of `markers` is not touched. */
function setRunMarkers(state: MachineState, markers: { frozen?: true | undefined; paused?: true | undefined }): void {
	const current = loadMachine(state.name);
	if (current) {
		if ("frozen" in markers) current.frozen = markers.frozen;
		if ("paused" in markers) current.paused = markers.paused;
		saveMachine(current);
	}
	if ("frozen" in markers) state.frozen = markers.frozen;
	if ("paused" in markers) state.paused = markers.paused;
}

/** Refuse a guest operation on a paused machine (#375): the guest cannot answer
 *  until `continue()`, so the request would only wait out its own timeout. Reads the
 *  record on disk, since another process (`quickchr pause`, `quickchr continue`) may
 *  have changed it after this handle was made. */
export function assertNotPaused(state: MachineState, operation: string): void {
	// The record wins in both directions: another process may have paused the
	// machine, or resumed one this handle saw paused.
	const fresh = loadMachine(state.name);
	const paused = fresh ? fresh.paused === true : state.paused === true;
	if (!paused) return;
	throw new QuickCHRError(
		"MACHINE_PAUSED",
		`Machine "${state.name}" is paused — ${operation} needs the guest, which cannot answer until it is resumed. ` +
		`Run 'quickchr continue ${shellQuote(state.name)}' (continue()) first.`,
	);
}

/** Best-effort QEMU argv for a continue-timeout forensics report: rebuilt from
 *  stored state. `wasFrozen` is the marker as it stood before this resume — the
 *  marker is already cleared by the time a timeout is captured, and only a truly
 *  frozen spawn carried `-S`/`-gdb`. A session `--qemu-arg` override from that
 *  start is not reflected — the report is context, and the override was
 *  deliberately never persisted. */
async function launchedQemuArgsForReport(state: MachineState, wasFrozen: boolean): Promise<string[]> {
	try {
		return await buildQemuArgs({ ...(await buildLaunchConfigFromState(state)), frozen: wasFrozen });
	} catch {
		return [];
	}
}

/** The body of `continue()`, for a caller that already holds the machine lock. */
/** `capture()` (#338): validate against the locked, refreshed state, then send one
 *  `qom-set … status` per port in order, to the filter the NIC was created with. Nothing
 *  is persisted: every start applies the NIC's `capture.start` again. As with `link()`,
 *  the first failure stops the batch and the error names the ports already switched. */
export async function applyCaptureChanges(state: MachineState, changes: readonly CaptureChange[]): Promise<void> {
	const actionArgs = changes.map((c) => `--capture ${c.port}=${c.state}`).join(" ");
	preflightOwnQemu(state, "set", actionArgs);
	await withMachineLock(state, "capture", async () => {
		assertOwnQemu(state, "set", actionArgs);
		const targets = resolveCaptureTargets(changes, state.networks, state.name);
		if (!state.pid || !isMachineRunning(state)) {
			throw new QuickCHRError(
				"MACHINE_STOPPED",
				`Machine "${state.name}" is not running — capture switching is a runtime change to a running QEMU, and each start applies the NIC's capture setting again.`,
			);
		}
		const applied: CaptureTarget[] = [];
		for (const target of targets) {
			let response: string;
			try {
				response = (await monitorCommand(state.machineDir, captureCommand(target), undefined, state.portBase, { requirePrompt: true })).trim();
			} catch (err) {
				const code = err instanceof QuickCHRError ? err.code : "PROCESS_FAILED";
				const reason = err instanceof Error ? err.message : String(err);
				throw new QuickCHRError(code, captureFailureMessage(state.name, target, reason, applied, targets, true));
			}
			// HMP answers a successful qom-set with nothing; any text is QEMU refusing it.
			if (response !== "") {
				throw new QuickCHRError("PROCESS_FAILED", captureFailureMessage(state.name, target, `QEMU answered "${response}"`, applied, targets, false));
			}
			applied.push(target);
		}
	});
}

function captureFailureMessage(
	machine: string,
	failed: CaptureTarget,
	reason: string,
	applied: readonly CaptureTarget[],
	targets: readonly CaptureTarget[],
	outcomeUnknown: boolean,
): string {
	const pending = targets.slice(applied.length + 1);
	const parts = [`Capture switch on "${machine}" failed at ${failed.port}=${failed.state} (${failed.filterId}): ${reason}.`];
	if (outcomeUnknown) parts.push(`Whether ${failed.port} switched is unknown.`);
	parts.push(applied.length > 0 ? `Already applied: ${formatCaptureChanges(applied)}.` : "No earlier port was switched.");
	if (pending.length > 0) parts.push(`Not attempted: ${formatCaptureChanges(pending)}.`);
	return parts.join(" ");
}

/** `link()` (#334): validate against the locked, refreshed state, then send one
 *  `set_link` per port in order. Nothing is persisted. HMP applies each port on its
 *  own, so the first failure stops the batch and the error says which ports already
 *  moved — there is no rollback to promise. Exported for the CLI and unit tests. */
export async function applyLinkChanges(state: MachineState, changes: readonly LinkChange[]): Promise<void> {
	const actionArgs = changes.map((c) => `--link ${c.port}=${c.state}`).join(" ");
	preflightOwnQemu(state, "set", actionArgs);
	await withMachineLock(state, "link", async () => {
		assertOwnQemu(state, "set", actionArgs);
		const targets = resolveLinkTargets(changes, state.networks, state.name);
		if (!state.pid || !isMachineRunning(state)) {
			throw new QuickCHRError(
				"MACHINE_STOPPED",
				`Machine "${state.name}" is not running — link state is a runtime change to a running QEMU, and a new launch brings every NIC up.`,
			);
		}
		const applied: LinkTarget[] = [];
		for (const target of targets) {
			let refusal: string | undefined;
			try {
				refusal = setLinkFailure(await monitorCommand(state.machineDir, setLinkCommand(target), undefined, state.portBase, { requirePrompt: true }));
			} catch (err) {
				const code = err instanceof QuickCHRError ? err.code : "PROCESS_FAILED";
				const reason = err instanceof Error ? err.message : String(err);
				throw new QuickCHRError(code, linkFailureMessage(state.name, target, reason, applied, targets, true));
			}
			if (refusal !== undefined) {
				throw new QuickCHRError("PROCESS_FAILED", linkFailureMessage(state.name, target, `QEMU answered "${refusal}"`, applied, targets, false));
			}
			applied.push(target);
		}
	});
}

function linkFailureMessage(
	machine: string,
	failed: LinkTarget,
	reason: string,
	applied: readonly LinkTarget[],
	targets: readonly LinkTarget[],
	outcomeUnknown: boolean,
): string {
	const pending = targets.slice(applied.length + 1);
	const parts = [`Link change on "${machine}" failed at ${failed.port}=${failed.state} (${failed.netdev}): ${reason}.`];
	if (outcomeUnknown) parts.push(`Whether ${failed.port} changed is unknown.`);
	parts.push(applied.length > 0 ? `Already applied: ${formatLinkChanges(applied)}.` : "No earlier port was changed.");
	if (pending.length > 0) parts.push(`Not attempted: ${formatLinkChanges(pending)}.`);
	return parts.join(" ");
}

/** `changeNetworks()` (#408): add and remove NICs on a stopped machine as one change.
 *  Planned on the locked, re-read record (`planNetworkChange()` in nic-change.ts), checked
 *  as a start would check the new list, and saved once: a refusal saves nothing. New
 *  NICs get their MACs under the allocation lock, like a creation (#140), so a
 *  concurrent `add` cannot be handed the same address. A removed `socket::` NIC gives up
 *  its end of the link before the record is saved: a failed release saves nothing and
 *  can be retried, and a saved record never names a NIC whose link it still holds. A
 *  start that planned from the old NIC list is refused under its lock
 *  (`refuseChangedNetworks()`), so it cannot boot the new NICs without their setup. */
export async function changeNetworks(state: MachineState, change: NetworkChange): Promise<NetworkChangeResult> {
	// Option errors before the lock wait, as the CLI parses them before anything runs.
	for (const input of change.add ?? []) normalizeNetworkInput(input);
	const actionArgs = "--add-network/--remove-network";
	preflightOwnQemu(state, "set", actionArgs);
	const lockWarnings: string[] = [];
	const result = await withMachineLock(state, "networks", async () => {
		assertOwnQemu(state, "set", actionArgs);
		// A QEMU whose launcher died before recording it still holds the disk and NICs.
		// Checked before anything is settled or released: a refusal changes nothing
		// (#453 re-review), not even a stale record's socket memberships.
		const recorded = isMachineRunning(state);
		const unrecorded = recorded ? undefined : liveQemuFor(state.machineDir);
		const staleRecord = state.status === "running" && !recorded;
		const seen: MachineState = unrecorded
			? { ...state, status: "running", pid: unrecorded.pid }
			: staleRecord ? { ...state, status: "stopped", pid: undefined } : state;
		const plan = planNetworkChange(seen, change);
		assertNoMcastOnWindows(plan.networks);
		assertCaptureDirsOutside(plan.networks, getDataDir());
		assertNoLinkTwice({ ...state, networks: plan.networks });
		// Everything that can refuse runs first: the planning above, then (for an add) the
		// allocation lock and the MACs, then the removed links' release. A stale record's
		// stopped fields go in the same save as the NIC list, and the rest of what stop()
		// does (the kept links, the pidfile) follows only once that save has worked, so a
		// release that throws leaves the record and every link as they were (#453 final
		// check, Codex sweep).
		const commit = () => {
			const next: MachineState = {
				...state,
				networks: plan.networks,
				...(staleRecord ? { status: "stopped", pid: undefined, frozen: undefined, paused: undefined } : {}),
			};
			const stillUsed = getSocketNamedNetworks(next);
			for (const { network } of plan.removed) {
				const spec = network.specifier;
				if (typeof spec !== "object" || spec.type !== "socket") continue;
				// A link a kept NIC still uses is matched under the registry lock.
				// Throws on a registry it can't write: the NIC list is not saved, and set can be rerun.
				removeSocketMember(spec.name, state.name, stillUsed);
			}
			saveMachine(next);
			if (staleRecord) {
				// The recorded QEMU is gone: the rest of what finalizeStoppedState() does, after
				// the save and without throwing (a failed unregister is a warning there too).
				unregisterSocketMembers(next);
				clearStalePidfile(state.machineDir);
				Object.assign(state, { status: "stopped", pid: undefined, frozen: undefined, paused: undefined });
			}
		};
		const warnings = [...plan.warnings];

		if (plan.added.length > 0) {
			ensureDir(getDataDir());
			const allocation = await acquireLock(allocationLockPath(), "allocate", {
				waitMs: ALLOCATION_LOCK_WAIT_MS,
				subject: "The port allocator",
			});
			let committed = false;
			try {
				// Reservations before machine.json, as a creation reads them: a creation saves
				// its record before it releases its reservation, so this order cannot miss it.
				const taken = new Set<string>();
				for (const r of listReservations(state.name)) for (const mac of r.macs) taken.add(mac);
				for (const m of loadAllMachines()) {
					if (m.name === state.name) continue;
					for (const n of m.networks ?? []) if (n.mac) taken.add(n.mac);
				}
				// This machine's kept NICs; a removed NIC's address is free again.
				const added = new Set(plan.added);
				plan.networks.forEach((n, i) => { if (!added.has(i) && n.mac) taken.add(n.mac); });
				for (const i of plan.added) {
					const n = plan.networks[i] as NetworkConfig;
					let salt = 0;
					let mac = deriveMac(state.name, i, salt);
					while (taken.has(mac)) mac = deriveMac(state.name, i, ++salt);
					taken.add(mac);
					n.mac = mac;
				}
				commit();
				committed = true;
			} finally {
				if (!committed) {
					// The refusal or save error is what the caller needs; a release failure
					// on top of it would hide it.
					try {
						allocation.release();
					} catch { /* the lock is taken over once this process exits */ }
				}
			}
			// The NIC list is saved, so a release that fails is reported, not thrown: a rerun
			// would find nothing to change and never retry it (#453 CodeRabbit review). A
			// failed marker write leaves the lock releasable, so it is tried twice.
			const releaseError = releaseWithRetry(allocation);
			if (releaseError) {
				warnings.push(
					`The NIC change is saved, but the port allocator lock (${allocation.path}) could not be released: ${releaseError}. ` +
					"Other add and start calls wait for it until this process exits, which frees it.",
				);
			}
		} else {
			commit();
		}
		state.networks = plan.networks;

		return {
			networks: plan.networks,
			added: plan.added.map((i) => `ether${i + 1}`),
			removed: plan.removed,
			firstBoot: plan.firstBoot,
			guestCommands: plan.guestCommands,
			warnings,
		};
	}, (error) => {
		lockWarnings.push(
			`The NIC change is saved, but machine "${state.name}"'s lock could not be released: ${error}. ` +
			"Other commands on this machine wait for it until this process exits, which frees it.",
		);
	});
	result.warnings.push(...lockWarnings);
	return result;
}

/** Release `lock`, trying again once when it fails: a failed marker write leaves the
 *  lock held and releasable. The last error's message when both fail, `undefined` when
 *  it was released. For a caller whose work is already saved, which reports this rather
 *  than throwing it over the result. */
function releaseWithRetry(lock: HeldLock): string | undefined {
	let message: string | undefined;
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			lock.release();
			return undefined;
		} catch (e) {
			message = e instanceof Error ? e.message : String(e);
		}
	}
	return message;
}

/** A NIC list as a start compares it: without the fields a launch writes, and with
 *  object keys sorted, so a record rewritten with the same values in another key order
 *  is the same list (#453 re-review). Array order is kept: it is the NIC order. */
function nicListKey(networks: readonly NetworkConfig[]): string {
	const canonical = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.map(canonical);
		if (value === null || typeof value !== "object") return value;
		const obj = value as Record<string, unknown>;
		return Object.fromEntries(Object.keys(obj).sort().filter((k) => obj[k] !== undefined).map((k) => [k, canonical(obj[k])]));
	};
	return JSON.stringify(networks.map(({ resolved: _resolved, captureFile: _captureFile, ...n }) => canonical(n)));
}

/** Refuse a start whose snapshot had a different NIC list than the record read under its
 *  lock (#408): a `set --add-network`/`--remove-network` landed while it waited. The start
 *  checked restated NIC options and planned first-boot provisioning from the old list, so
 *  launching would boot the new NICs without the setup a fresh start gives them. */
function refuseChangedNetworks(snapshotKey: string, current: MachineState): void {
	if (nicListKey(current.networks) === snapshotKey) return;
	throw new QuickCHRError(
		"MACHINE_LOCKED",
		`Machine "${current.name}"'s NICs were changed (by set --add-network/--remove-network) while this start was waiting for it. Nothing was started.`,
		"Run start again: it plans from the new NIC list.",
	);
}

/** `fault()` (#369): validate against the locked, refreshed state, then bring each port
 *  in order from the fault QEMU has now (one `info network` snapshot) to the one asked for. A
 *  port already there costs no change. As with `link()`, the first failure stops the
 *  batch and names the ports already changed; a filter QEMU refuses after its sink was
 *  added has that sink removed again. Nothing is persisted: a new QEMU starts clean. */
export async function applyFaultChanges(state: MachineState, changes: readonly FaultChange[]): Promise<void> {
	const actionArgs = changes.map((c) => `--fault ${c.port}=${c.drop ?? "none"}`).join(" ");
	preflightOwnQemu(state, "set", actionArgs);
	await withMachineLock(state, "fault", async () => {
		assertOwnQemu(state, "set", actionArgs);
		const targets = resolveFaultTargets(changes, state.networks, state.name);
		if (!state.pid || !isMachineRunning(state)) {
			throw new QuickCHRError(
				"MACHINE_STOPPED",
				`Machine "${state.name}" is not running — a fault is a runtime change to a running QEMU, and a new launch starts with none.`,
			);
		}
		// One monitor session for the whole change (see withMonitorSession), starting from
		// one snapshot of every filter and chardev, under the lock: no other quickchr
		// writer can change them, so each port's plan is made from what QEMU has.
		let inSession = false;
		try {
			await withMonitorSession(state.machineDir, state.portBase, MONITOR_FAST_QUERY_TIMEOUT_MS, async (hmp) => {
				inSession = true;
				let filters: Map<string, FilterInfo>;
				let chardevs: Map<string, string>;
				try {
					filters = parseFilters(await hmp(FAULT_SNAPSHOT_COMMAND));
					chardevs = parseChardevList(await hmp(CHARDEV_LIST_COMMAND));
				} catch (err) {
					throw faultReadError(state.name, err);
				}
				const applied: FaultTarget[] = [];
				for (const target of targets) {
					const failure = (code: ErrorCode, reason: string, outcomeUnknown: boolean) =>
						new QuickCHRError(code, faultFailureMessage(state.name, target, reason, applied, targets, outcomeUnknown));
					const send = async (command: string, outcomeUnknown: boolean): Promise<string> => {
						try {
							return (await hmp(command)).trim();
						} catch (err) {
							const code = err instanceof QuickCHRError ? err.code : "PROCESS_FAILED";
							throw failure(code, err instanceof Error ? err.message : String(err), outcomeUnknown);
						}
					};
					const inPlace = faultInPlace(target, filters, chardevs);
					if ("conflict" in inPlace) throw failure("STATE_ERROR", inPlace.conflict, false);
					const current = inPlace.drop;
					let staleSink = false;
					if (current === null) {
						const sink = sinkState(target.sinkId, chardevs, filters);
						if (typeof sink === "object") throw failure("STATE_ERROR", sink.conflict, false);
						staleSink = sink === "stale";
					}
					const steps = planFaultSteps(target, current, staleSink);
					for (const step of steps) {
						const reply = await send(step.command, true);
						if (reply !== "") {
							const why = await faultStepRefusal(step, reply, target, current, send);
							throw failure("PROCESS_FAILED", why, false);
						}
					}
					applied.push(target);
				}
			});
		} catch (err) {
			// Failing to open the session (no prompt) changed nothing; anything later is
			// already framed with what applied.
			throw inSession ? err : faultReadError(state.name, err);
		}
	});
}

function faultReadError(machine: string, err: unknown): QuickCHRError {
	const code = err instanceof QuickCHRError ? err.code : "PROCESS_FAILED";
	return new QuickCHRError(code, `Reading QEMU's filters on "${machine}" failed: ${err instanceof Error ? err.message : String(err)}. No port was changed.`);
}

/** Why a fault step failed, and where that leaves the port. A filter QEMU refused after
 *  its sink was added gets the sink removed again, best-effort: if QEMU refuses that too,
 *  the message names the sink left behind, and the next `fault()` on the port tries again. */
async function faultStepRefusal(
	step: FaultStep,
	reply: string,
	target: FaultTarget,
	current: FaultChange["drop"],
	send: (command: string, outcomeUnknown: boolean) => Promise<string>,
): Promise<string> {
	const refused = `QEMU answered "${reply}" to "${step.command}"`;
	const now = current === null ? `${target.port} has no fault` : `${target.port} still drops ${current}`;
	switch (step.kind) {
		case "add-filter": {
			let undo: string;
			try {
				undo = await send(`chardev-remove ${target.sinkId}`, true);
			} catch (err) {
				undo = err instanceof Error ? err.message : String(err);
			}
			return undo === ""
				? `${refused}. ${now}; its sink chardev was removed again`
				: `${refused}. ${now}, but removing its sink chardev ${target.sinkId} failed too (${undo}); the next fault() on ${target.port} tries to remove it again`;
		}
		case "remove-sink":
			if (target.drop === null) {
				return `${refused}. The drop on ${target.port} is cleared; only its sink chardev ${target.sinkId} is left, and the next fault() on ${target.port} tries to remove it again`;
			}
			return `${refused}. ${now}`;
		default:
			return `${refused}. ${now}`;
	}
}

function faultFailureMessage(
	machine: string,
	failed: FaultTarget,
	reason: string,
	applied: readonly FaultTarget[],
	targets: readonly FaultTarget[],
	outcomeUnknown: boolean,
): string {
	const pending = targets.slice(applied.length + 1);
	const parts = [`Fault change on "${machine}" failed at ${formatFaultChanges([failed])} (${failed.filterId}): ${reason}.`];
	if (outcomeUnknown) parts.push(`Whether ${failed.port} changed is unknown.`);
	parts.push(applied.length > 0 ? `Already applied: ${formatFaultChanges(applied)}.` : "No earlier port was changed.");
	if (pending.length > 0) parts.push(`Not attempted: ${formatFaultChanges(pending)}.`);
	return parts.join(" ");
}

const FAULT_READ_ATTEMPTS = 5;

/** The faults quickchr has in place now, by port (#369), from `info network` (every
 *  port at one instant) checked against `qom-list /chardevs`, with the filters read on
 *  both sides of the chardevs and retried until they agree and every fault filter's
 *  sink is listed. It takes no lock, so a batch
 *  being applied at that moment can show its first ports changed and not the rest. A filter with a fault id that quickchr did not create, or one switched off
 *  outside `fault()`, is not reported. Read from
 *  the machine's current record, so it follows a restart made elsewhere; a handle
 *  whose machine was removed (or replaced) is `MACHINE_NOT_FOUND`. */
export async function readFaults(state: MachineState): Promise<Record<string, NicFault>> {
	const fresh = loadMachine(state.name);
	if (!fresh || fresh.createdAt !== state.createdAt) {
		throw new QuickCHRError(
			"MACHINE_NOT_FOUND",
			`Machine "${state.name}" was removed${fresh ? " and created again" : ""} since this handle was created.`,
		);
	}
	if (!fresh.pid || !isMachineRunning(fresh)) {
		throw new QuickCHRError("MACHINE_STOPPED", `Machine "${state.name}" is not running — it has no faults to read.`);
	}
	// One monitor session (see withMonitorSession). Filters and chardevs are two commands. Read the filters on both sides of the
	// chardevs and keep the pair only when they agree and every fault filter's sink is
	// in the chardev list: QEMU refuses to remove a chardev a filter uses, so a missing
	// one means the reads came from different moments, even when a batch and its undo
	// (A → B → A) left the two filter reads identical.
	const faultIdsOf = fresh.networks.map((nic) => faultIds(nic.id));
	const pair = await withMonitorSession(fresh.machineDir, fresh.portBase, MONITOR_FAST_QUERY_TIMEOUT_MS, async (hmp) => {
		for (let attempt = 0; attempt < FAULT_READ_ATTEMPTS; attempt++) {
			const before = await hmp(FAULT_SNAPSHOT_COMMAND);
			const chardevReply = await hmp(CHARDEV_LIST_COMMAND);
			if (before !== await hmp(FAULT_SNAPSHOT_COMMAND)) continue;
			const filters = parseFilters(before);
			const chardevs = parseChardevList(chardevReply);
			const sinkMissing = faultIdsOf.some(({ filterId }) => {
				const outdev = filters.get(filterId)?.props.outdev;
				return outdev !== undefined && outdev !== "" && !chardevs.has(outdev);
			});
			if (!sinkMissing) return { filters, chardevs };
		}
		return undefined;
	});
	if (!pair) {
		throw new QuickCHRError("PROCESS_FAILED", `QEMU's filters on "${state.name}" kept changing while they were read (${FAULT_READ_ATTEMPTS} attempts); try again.`);
	}
	// No lock: the machine may have been replaced, or restarted, while it was read.
	const after = loadMachine(state.name);
	if (!after || after.createdAt !== state.createdAt) {
		throw new QuickCHRError("MACHINE_NOT_FOUND", `Machine "${state.name}" was removed${after ? " and created again" : ""} while its faults were read.`);
	}
	if (after.pid !== fresh.pid) {
		throw new QuickCHRError("PROCESS_FAILED", `Machine "${state.name}" restarted while its faults were read; a new QEMU starts with none. Try again.`);
	}
	const { filters, chardevs } = pair;
	const out: Record<string, NicFault> = {};
	for (const [i, nic] of fresh.networks.entries()) {
		const inPlace = faultInPlace({ netdev: nic.id, ...faultIds(nic.id) }, filters, chardevs);
		if ("drop" in inPlace && inPlace.drop) out[`ether${i + 1}`] = { drop: inPlace.drop };
	}
	return out;
}

/** HMP `info status` as a run state, with the final prompt required: an unanswered or
 *  unrecognised reply is an error, never a guess (#375 review). `held` is every
 *  `paused (…)` form — `stop`, `-S` prelaunch, gdb, a failed loadvm. */
async function guestRunState(state: MachineState): Promise<"running" | "held"> {
	const reply = await monitorCommand(state.machineDir, "info status", undefined, state.portBase, { requirePrompt: true });
	const match = /VM status:\s*(running|paused)/i.exec(reply);
	if (!match) {
		throw new QuickCHRError("PROCESS_FAILED", `QEMU answered "info status" with "${reply.trim() || "(empty)"}" — cannot tell whether the guest is running.`);
	}
	return match[1]?.toLowerCase() === "running" ? "running" : "held";
}

/** One state-changing HMP command (`stop`, `cont`, `system_reset`). Success is an
 *  empty reply with the prompt back; a close before the prompt or any `error…`
 *  reply throws `PROCESS_FAILED`, with `label` naming the operation. */
async function monitorMutation(state: MachineState, command: string, label: string): Promise<void> {
	const reply = (await monitorCommand(state.machineDir, command, undefined, state.portBase, { requirePrompt: true })).trim();
	if (/^error/i.test(reply)) {
		throw new QuickCHRError("PROCESS_FAILED", `${label}: ${reply}`);
	}
}

async function continueUnderLock(state: MachineState, wait: boolean, timeoutExtra?: number): Promise<void> {
	const pid = state.pid;
	if (!pid || !isMachineRunning(state)) {
		// Leave clean state behind: the marker belonged to a QEMU that is gone.
		finalizeStoppedState(state);
		throw new QuickCHRError(
			"MACHINE_STOPPED",
			`Machine "${state.name}" is not running — nothing to continue.`,
		);
	}
	// Before `cont`: a refused continue leaves the guest held and the marker in place.
	assertBootWaitReachable(state.networks, wait, state.name, "continue",
		`Resume it with 'quickchr continue ${shellQuote(state.name)} --no-wait' (wait: false).`);
	// Idempotent: gdb (or an earlier continue) may have resumed the guest already.
	// A QEMU-level `cont` error is the answer, not a cue to wait: the guest never
	// resumed, so the marker stays and no boot wait is burned.
	if (await guestRunState(state) === "held") await monitorMutation(state, "cont", "continue failed");
	const wasFrozen = state.frozen === true;
	setRunMarkers(state, { frozen: undefined, paused: undefined });
	if (!wait) return;
	await waitAfterResume(state, pid, wasFrozen, "continue", timeoutExtra);
}

/** The body of `pause()`, for a caller that already holds the machine lock. */
async function pauseUnderLock(state: MachineState): Promise<void> {
	assertOwnQemu(state, "pause");
	if (!state.pid || !isMachineRunning(state)) {
		finalizeStoppedState(state);
		throw new QuickCHRError("MACHINE_STOPPED", `Machine "${state.name}" is not running — nothing to pause.`);
	}
	// Idempotent: a guest that is already held (an earlier pause, a frozen start,
	// a raw monitor `stop`) only gets the marker.
	// The marker is set only once QEMU has confirmed the guest is held.
	if (await guestRunState(state) === "running") await monitorMutation(state, "stop", "pause failed");
	if (await guestRunState(state) !== "held") {
		throw new QuickCHRError("PROCESS_FAILED", `pause failed: QEMU still reports machine "${state.name}" running after "stop".`);
	}
	setRunMarkers(state, { paused: true });
}

/** The body of `reset()`, for a caller that already holds the machine lock. */
async function resetUnderLock(state: MachineState, wait: boolean, timeoutExtra?: number): Promise<void> {
	assertOwnQemu(state, "reset");
	const pid = state.pid;
	if (!pid || !isMachineRunning(state)) {
		finalizeStoppedState(state);
		throw new QuickCHRError("MACHINE_STOPPED", `Machine "${state.name}" is not running — nothing to reset. Start it with 'quickchr start ${shellQuote(state.name)}'.`);
	}
	assertBootWaitReachable(state.networks, wait, state.name, "reset",
		`Reset it with 'quickchr reset ${shellQuote(state.name)} --no-wait' (wait: false).`);
	await monitorMutation(state, "system_reset", "reset failed");
	// A reset of a held guest (paused, or frozen at -S) leaves it held in
	// `paused (prelaunch)` (#364). A power cycle always ends with RouterOS booting,
	// so resume it.
	if (await guestRunState(state) === "held") await monitorMutation(state, "cont", "reset: the guest was reset but did not resume");
	const wasFrozen = state.frozen === true;
	setRunMarkers(state, { frozen: undefined, paused: undefined });
	if (!wait) return;
	await waitAfterResume(state, pid, wasFrozen, "reset", timeoutExtra);
}

/** The REST-ready wait after `continue()` or `reset()`, with the same failure
 *  capture. A timeout is `BOOT_TIMEOUT`; after `continue()` the machine is stopped
 *  and preserved, after `reset()` QEMU is left running. */
async function waitAfterResume(state: MachineState, pid: number, wasFrozen: boolean, phase: "continue" | "reset", timeoutExtra?: number): Promise<void> {
	const instance = createInstance(state);
	// The frozen launch's accelerator when recorded: detectAccel() prefers the
	// current process's override, which may differ from the launch's.
	const accel = state.lastAccel ?? await detectAccel(state.arch);
	const bootTimeout = defaultBootTimeout(state.arch, undefined, accel) + (timeoutExtra ?? 0);
	const probe = newBootProbeStats();
	if (await instance.waitForBoot(bootTimeout, probe)) return;

	const guest = bootFailureGuestExec(state);
	const failure = await captureBootFailure({
		name: state.name,
		machineDir: state.machineDir,
		arch: state.arch,
		accel,
		bootTimeoutMs: bootTimeout,
		pid,
		httpPort: toChrPorts(state.ports).http,
		portBase: state.portBase,
		qemuArgs: await launchedQemuArgsForReport(state, wasFrozen),
		probe,
		phase,
		reportDir: bootFailureReportDir(),
		monitorQuery: (cmd) => monitorCommand(state.machineDir, cmd, 3000, state.portBase),
		forwards: Object.values(state.ports),
		guestExec: guest?.exec,
		guestUser: guest?.users.join(" → "),
	});
	// A reset promises the same QEMU and its links, so a slow reboot leaves both up:
	// stopping it would turn the in-place power cycle into a cable pull on every peer.
	const cleanup = phase === "reset"
		? ` QEMU (PID ${pid}) and its links were left running — wait on it with \`quickchr list ${shellQuote(state.name)}\` or a REST probe, ` +
			`reset it again, or stop it with \`quickchr stop ${shellQuote(state.name)}\`.`
		: await cleanupAfterBootFailure(instance, state.name, failure, { kind: "preserve-existing" });
	throw new QuickCHRError(
		"BOOT_TIMEOUT",
		`CHR did not respond within ${bootTimeout / 1000}s (accel=${accel}) after ${phase}.` +
		cleanup +
		`\n${failure.summary}`,
	);
}

/** The body of `remove()`, for a caller that already holds the machine lock. The lock
 *  file goes with the directory. */
async function removeUnderLock(state: MachineState): Promise<void> {
	assertOwnQemu(state, "remove");
	if (state.pid && isMachineRunning(state)) {
		await stopQemu(state.pid);
	}
	unregisterSocketMembers(state);
	// Credentials go while the machine lock still guards the name: once removeState()
	// frees it, a same-named `add` may store its own. A removal that fails leaves the
	// machine, so its login comes back with it — for a never-booted machine the store
	// holds the only copy of the pending `--add-user` password (#323).
	const restoreCredentials = snapshotInstanceCredentials(state.name);
	deleteInstanceCredentials(state.name);
	try {
		removeState(state.name);
	} catch (err) {
		try { restoreCredentials(); } catch { /* the removal error says what failed */ }
		throw err;
	}
}

/** The body of `clean()`, for a caller that already holds the machine lock. */
async function cleanUnderLock(state: MachineState): Promise<void> {
	assertOwnQemu(state, "clean");
	if (state.pid && isMachineRunning(state)) {
		await stopQemu(state.pid);
	}
	// A pid left here can be reused, and Windows can't tell such a process from this QEMU.
	clearStalePidfile(state.machineDir);
	// Same invariant as stop()/remove(): a machine that is not running holds no
	// endpoint. clean() stops QEMU directly rather than through stop(), so without
	// this a cleaned machine keeps a pair link occupied and blocks its removal.
	unregisterSocketMembers(state);
	await resetGuestToFactory(state);

	// Every guest-side credential went with the old disk, so the credential
	// facts in machine.json now describe a machine that no longer exists.
	// Left in place, `resolveAuth()` /
	// `resolveCreds()` prefer `state.user` and authenticate every REST call,
	// exec, and SCP as a deleted user — the confound #79 removes here.
	// Clearing them restores the documented fallback: factory `admin` with an
	// empty password, which is what a fresh CHR image actually answers to
	// (anchored by the "clean() resets disk to factory defaults" integration
	// test). `disableAdmin` goes with them because it is read as a live fact
	// about the guest (buildDescriptor's `disableAdminLockout`) and a fresh
	// image has admin enabled again. `licenseLevel` goes with them for the same
	// reason: it is a read-back of the license the erased disk held, so leaving it
	// behind would report a level the fresh image does not have. Provisioning
	// *intent* — packages, deviceMode, secureLogin, and the requested `license`
	// level (never its credentials) — is not guest state and survives, and is what
	// the next `start()` re-applies now that the window reopens.
	// (`resetGuestToFactory()` has already dropped the secret-store entry and the
	// managed keypair, which describe the same erased account.)

	// Update state. `provisioning` and `lastStartedAt` go with the credentials:
	// both describe a guest that no longer exists, and together they are what
	// closes the provisioning window. Leaving them behind is what stopped a cleaned
	// machine from ever being provisioned again — the disk was factory-fresh and
	// `start()` still refused to provision it (#176). `cleanedAt` keeps the
	// forensic clue that the timestamp carried.
	const cleanedAt = new Date().toISOString();
	const current = loadMachine(state.name);
	if (current) {
		current.status = "stopped";
		current.pid = undefined;
		current.frozen = undefined;
		current.paused = undefined;
		current.user = undefined;
		current.managedSshKey = undefined;
		current.disableAdmin = undefined;
		current.provisioning = undefined;
		current.lastStartedAt = undefined;
		current.licenseLevel = undefined;
		current.cleanedAt = cleanedAt;
		saveMachine(current);
	}
	state.status = "stopped";
	state.pid = undefined;
	state.frozen = undefined;
	state.paused = undefined;
	state.user = undefined;
	state.managedSshKey = undefined;
	state.disableAdmin = undefined;
	state.provisioning = undefined;
	state.lastStartedAt = undefined;
	state.licenseLevel = undefined;
	state.cleanedAt = cleanedAt;
}

/** Where gateway-relayed (loopback) traffic can be captured on this host. */
function captureInterfaceForHost(): string {
	return process.platform === "darwin" ? "lo0" : "any";
}

/** Create a ChrInstance handle from persisted MachineState. */
function createInstance(state: MachineState): ChrInstance {
	const ports = toChrPorts(state.ports);
	const restUrl = `http://127.0.0.1:${ports.http}`;
	const buildEnv = (): Record<string, string> => {
		const creds = resolveCreds(state);
		const rawCreds = `${creds.user}:${creds.password}`;
		const restBase = `${restUrl}/rest`;
		return {
			QUICKCHR_NAME: state.name,
			QUICKCHR_REST_URL: restUrl,
			QUICKCHR_REST_BASE: restBase,
			QUICKCHR_SSH_PORT: String(ports.ssh),
			QUICKCHR_AUTH: rawCreds,
			// Legacy compat keys used by restraml and similar consumers.
			URLBASE: restBase,
			BASICAUTH: rawCreds,
		};
	};
	// Service keys beyond these five are surfaced as `customForwards` (winbox, plus
	// any user-added extraPorts) — see docs/centrs-interface.md "CustomForward".
	const CANONICAL_PORT_NAMES = new Set(["http", "https", "api", "api-ssl", "ssh"]);

	const buildDescriptor = (): Descriptor => {
		if (state.status !== "running") {
			throw new QuickCHRError(
				"MACHINE_STOPPED",
				`Machine "${state.name}" must be running to inspect its connection environment (current status: ${state.status}).`,
			);
		}

		const auth = resolveAuth(state);
		const creds = resolveCreds(state);
		const basic = `${creds.user}:${creds.password}`;
		const storedCreds = getInstanceCredentials(state.name);
		// resolveAuth/resolveCreds never throw — when disableAdmin is true and no
		// provisioned/stored user exists, they still fall back to the meaningless
		// admin:"" tuple (auth.ts docstring: "the caller will get a 401"). Don't
		// report a service available:true off that fallback alone.
		const disableAdminLockout = state.disableAdmin === true && !state.user && !storedCreds;
		// A provisioned user whose password is the STORED_IN_SECRETS_PASSWORD sentinel
		// only resolves a real password when the per-instance credential store actually
		// has an entry — otherwise resolveAuth/resolveCreds fall through to returning the
		// literal sentinel string as the "password". Don't report available:true (or leak
		// the sentinel as a usable password) off that unresolvable case either, regardless
		// of disableAdmin.
		const sentinelUnresolvable = isStoredUser(state.user) && !storedCreds;
		const credentialsAvailable = !disableAdminLockout && !sentinelUnresolvable;
		// Port forwards ride on QEMU user-mode hostfwd. A machine with no user-mode NIC
		// (`networks: []`, or only shared/bridged/socket NICs) still has `state.ports`
		// allocated, but nothing listens on them, so none of them is advertised.
		const hostfwd = hasUserModeNetwork(state.networks);
		const noForwardReason = (label: string) =>
			`no forwarded port for ${label}: the machine has no user-mode network`;

		const buildHttpService = (
			securePM: PortMapping | undefined,
			plainPM: PortMapping | undefined,
			serviceLabel: string,
			scheme: { secure: string; plain: string },
			authObj: { username: string; password?: string; basic?: string; header?: string },
			urlSuffix = "",
		): ServiceEndpoint => {
			// Plain-first (#95): on a stock CHR the TLS services are not dialable —
			// `www-ssl` is disabled and `api-ssl` is certificate-less (TLS alert 40) —
			// so preferring the secure forward advertised dead endpoints. Prefer the
			// plain forward for each service; the secure forward remains the fallback
			// so excluded plain ports still resolve when a secure forward is available
			// (with `tls: true`). Secure preference can return once boot provisioning
			// installs a certificate and enables www-ssl.
			if (!hostfwd) return { available: false, unavailableReason: noForwardReason(serviceLabel) };
			const chosen = plainPM ?? securePM;
			if (!chosen) {
				return { available: false, unavailableReason: `no forwarded port for ${serviceLabel}` };
			}
			const tls = chosen === securePM;
			const echo = {
				host: "127.0.0.1",
				port: chosen.host,
				guestPort: chosen.guest,
				transport: chosen.proto,
				tls,
				url: `${tls ? scheme.secure : scheme.plain}://127.0.0.1:${chosen.host}${urlSuffix}`,
				source: { provider: "quickchr" as const, portMappingName: chosen.name },
			};
			if (!credentialsAvailable) {
				return { available: false, unavailableReason: "admin disabled, no user provisioned", ...echo };
			}
			return { available: true, ...echo, auth: authObj };
		};

		// Preference order lives in buildHttpService (plain-first, #95); this also
		// keeps the excludePorts fix: excluding "http" while keeping "https" now
		// resolves rest-api onto the surviving secure port instead of a port that
		// doesn't exist.
		const restApi: ServiceEndpoint = isRouterOs6(state.version)
			? { available: false, unavailableReason: `RouterOS ${state.version} has no REST API — use native-api` }
			: buildHttpService(
				state.ports.https,
				state.ports.http,
				"rest-api",
				{ secure: "https", plain: "http" },
				{ username: creds.user, password: creds.password, basic, header: auth.header },
				"/rest",
			);
		const nativeApi = buildHttpService(
			state.ports["api-ssl"],
			state.ports.api,
			"native-api",
			{ secure: "tls", plain: "tcp" },
			{ username: creds.user, password: creds.password },
		);

		const sshPM = state.ports.ssh;
		// One login for every service: SSH takes the same resolved credentials REST and the
		// native API use. A stored-password login resolves from the live credential store,
		// which another process may have switched (`set --secure-login`) after this handle's
		// snapshot was taken; the snapshot's own key is then not this login's, so it is not
		// advertised. With no usable credentials, SSH keeps the snapshot's login, whose
		// managed key still works without a password.
		const snapshotLogin = state.user?.name ?? "admin";
		const sshUsername = credentialsAvailable ? creds.user : snapshotLogin;
		const managedKey = sshUsername === snapshotLogin ? state.managedSshKey : undefined;
		const batchVerified = managedKeyStillVerified(managedKey);
		const sshModes: Array<"private-key" | "agent-or-config" | "password"> = [];
		if (managedKey) sshModes.push("private-key");
		sshModes.push("agent-or-config");
		if (credentialsAvailable) sshModes.push("password");

		const sshService: SshServiceEndpoint = !hostfwd
			? { available: false, unavailableReason: noForwardReason("ssh") }
			: !sshPM
			? { available: false, unavailableReason: "no forwarded port for ssh" }
			: {
					available: true,
					host: "127.0.0.1",
					port: sshPM.host,
					guestPort: sshPM.guest,
					transport: sshPM.proto,
					tls: false,
					url: `ssh://${sshUsername}@127.0.0.1:${sshPM.host}`,
					source: { provider: "quickchr" as const, portMappingName: "ssh" },
					auth: {
						username: sshUsername,
						...(batchVerified && managedKey ? { privateKeyPath: managedKey.privateKeyPath } : {}),
						modes: sshModes,
						// Only "private-key" is ever vouched for here, and only once verified —
						// "agent-or-config" is host ssh-agent/~/.ssh/config policy quickchr has
						// no way to check, so it stays out of batchModes (Done-when's own
						// unverified/absent-key example expects batchModes: [], not
						// ["agent-or-config"]).
						batchModes: batchVerified ? ["private-key"] : [],
						passwordAvailable: credentialsAvailable,
					},
				};

		const customForwards: CustomForward[] = Object.entries(hostfwd ? state.ports : {})
			.filter(([name]) => !CANONICAL_PORT_NAMES.has(name))
			.map(([name, pm]) => ({
				name,
				transport: pm.proto,
				host: "127.0.0.1",
				hostPort: pm.host,
				guestPort: pm.guest,
			}));

		const networks: NetworkTopologyEntry[] = state.networks.map((n) => ({ id: n.id, specifier: n.specifier }));

		return {
			descriptorVersion: QUICKCHR_DESCRIPTOR_VERSION,
			quickchr: { packageVersion: packageJson.version },
			status: "running",
			name: state.name,
			version: state.version,
			arch: state.arch,
			cpu: state.cpu,
			mem: state.mem,
			pid: state.pid ?? null,
			machineDir: state.machineDir,
			createdAt: state.createdAt,
			lastStartedAt: state.lastStartedAt ?? null,
			services: {
				[SERVICE_IDS.restApi]: restApi,
				[SERVICE_IDS.nativeApi]: nativeApi,
				[SERVICE_IDS.ssh]: sshService,
			},
			...(customForwards.length > 0 ? { customForwards } : {}),
			networks,
			hostGateway: hasUserModeNetwork(state.networks)
				? { address: HOST_GATEWAY_IP, captureInterface: captureInterfaceForHost() }
				: null,
			...((state.receivePorts?.length ?? 0) > 0 ? { receive: receiveEndpoints(state.receivePorts) } : {}),
		};
	};

	return {
		name: state.name,
		state,
		ports,
		restUrl,
		sshPort: ports.ssh,
		portBase: state.portBase,
		captureInterface: captureInterfaceForHost(),
		hostGatewayIp: HOST_GATEWAY_IP,
		get receive() {
			return receiveEndpoints(state.receivePorts);
		},

		async addReceivePort(spec: ReceivePort | string): Promise<ReceivePort> {
			const slot = normalizeReceivePort(spec);
			const after = await changeReceivePorts(state, { add: [slot] });
			return after.find((r) => r.name === slot.name) ?? slot;
		},

		async removeReceivePort(name: string): Promise<boolean> {
			const key = name.trim().toLowerCase();
			const { before, after } = await changeReceivePortsDetailed(state, { remove: [key] });
			return before.some((r) => r.name === key) && !after.some((r) => r.name === key);
		},

		changeReceivePorts(change: { add?: Array<ReceivePort | string> | undefined; remove?: string[] | undefined }): Promise<ReceivePort[]> {
			return changeReceivePorts(state, change);
		},

		changeNetworks(change: NetworkChange): Promise<NetworkChangeResult> {
			return changeNetworks(state, change);
		},

		addNetwork(network: NetworkInput): Promise<NetworkChangeResult> {
			return changeNetworks(state, { add: [network] });
		},

		removeNetwork(nic: string | NetworkSpecifier): Promise<NetworkChangeResult> {
			return changeNetworks(state, { remove: [nic] });
		},

		async waitForBoot(timeoutMs?: number, stats?: BootProbeStats): Promise<boolean> {
			if (readinessProbeFor(state.version) === "api") {
				return waitForApiReady(ports.api, timeoutMs ?? 120_000, resolveCreds(state), stats);
			}
			// Use resolved credentials so waitForBoot can validate the response body
			// on authenticated machines (post-provisioning, post-install reboots).
			const auth = resolveAuth(state);
			return waitForBoot(ports.http, timeoutMs, auth.header, stats);
		},

		async waitFor(condition: () => Promise<boolean>, timeoutMs = 30_000): Promise<boolean> {
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				try {
					if (await condition()) return true;
				} catch { /* swallow — condition may throw before the state is ready */ }
				const remaining = deadline - Date.now();
				if (remaining <= 0) break;
				await Bun.sleep(Math.min(2000, remaining));
			}
			return false;
		},

		async stop(): Promise<void> {
			await withMachineLock(state, "stop", () => stopUnderLock(state));
		},

		async shutdown(options) {
			const timeoutMs = validateShutdownTimeout(options?.timeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS);
			return withMachineLock(state, "shutdown", async () => {
				assertOwnQemu(state, "shutdown");
				if (!state.pid || !isMachineRunning(state)) {
					finalizeStoppedState(state);
					return { outcome: "already-stopped" };
				}
				const pid = state.pid;
				// A paused guest cannot act on /system/shutdown (#375): power-cut it now
				// rather than wait out the whole timeout for an exit that cannot happen.
				const request = state.paused
					? () => Promise.reject(new Error(`Machine "${state.name}" is paused; the guest cannot shut itself down`))
					// Rebuild after the locked refresh: a waiting handle may predate a relaunch.
					: (requestTimeoutMs: number) => createInstance(state).exec("/system/shutdown", { via: "rest", timeout: requestTimeoutMs });
				const result = await shutdownGuest(state.paused ? 0 : timeoutMs, request, () => isMachineRunning(state), () => stopQemu(pid));
				finalizeStoppedState(state);
				return result;
			});
		},

		async continue(options?: ContinueOptions): Promise<void> {
			await withMachineLock(state, "continue", () => continueUnderLock(state, options?.wait ?? true, options?.timeoutExtra));
		},

		async pause(): Promise<void> {
			preflightOwnQemu(state, "pause");
			await withMachineLock(state, "pause", () => pauseUnderLock(state));
		},

		async reset(options?: ResetOptions): Promise<void> {
			preflightOwnQemu(state, "reset");
			await withMachineLock(state, "reset", () => resetUnderLock(state, options?.wait ?? true, options?.timeoutExtra));
		},

		async remove(): Promise<void> {
			await withMachineLock(state, "remove", () => removeUnderLock(state));
		},

		async clean(): Promise<void> {
			await withMachineLock(state, "clean", () => cleanUnderLock(state));
		},

		async monitor(command: string): Promise<string> {
			return monitorCommand(state.machineDir, command, undefined, state.portBase);
		},

		async link(portOrChanges: string | Readonly<Record<string, LinkState>>, linkState?: LinkState): Promise<void> {
			await applyLinkChanges(state, normalizeLinkChanges(portOrChanges, linkState));
		},

		async capture(portOrChanges: string | Readonly<Record<string, CaptureState>>, captureState?: CaptureState): Promise<void> {
			await applyCaptureChanges(state, normalizeCaptureChanges(portOrChanges, captureState));
		},

		async fault(portOrChanges: string | Readonly<Record<string, NicFault | null>>, nicFault?: NicFault | null): Promise<void> {
			await applyFaultChanges(state, normalizeFaultChanges(portOrChanges, nicFault));
		},

		async faults(): Promise<Record<string, NicFault>> {
			return readFaults(state);
		},

		captureFiles(): Record<string, string> {
			// Read the record without refreshing this handle: copying a replacement
			// machine's fields (createdAt, pid) into it would let a stale handle pass
			// assertSameMachine() later and act on the replacement.
			const fresh = loadMachine(state.name);
			if (!fresh || fresh.createdAt !== state.createdAt) {
				throw new QuickCHRError(
					"MACHINE_NOT_FOUND",
					`Machine "${state.name}" was removed${fresh ? " and created again" : ""} since this handle was created.`,
				);
			}
			return captureFilesOf(fresh.networks);
		},

		serial(): { readable: ReadableStream; writable: WritableStream } {
			return serialStreams(state.machineDir, state.portBase);
		},

		async qga(command: QgaCommand, args?: object): Promise<unknown> {
			assertNotPaused(state, "qga()");
			return qgaCommand(state.machineDir, state.arch, command, args, undefined, state.portBase);
		},

		async rest(path: string, opts?: RequestInit): Promise<unknown> {
			assertRestAvailable(state, "rest()");
			assertNotPaused(state, "rest()");
			const url = `${restUrl}/rest${path.startsWith("/") ? path : "/" + path}`;

			// Retry on ECONNRESET — RouterOS can transiently reset connections in the
			// brief window immediately after boot or a reboot, even after waitForBoot
			// returns. Three retries with 2 s backoff cover this window without hiding
			// genuine errors (auth failures, 4xx/5xx codes are never retried).
			const MAX_RETRIES = 3;
			for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
				if (attempt > 0) await Bun.sleep(2000);

				// Resolve auth and method
				const authResolved = resolveAuth(state);
				let authHeader = authResolved.header;
				// Allow caller to override Authorization via opts.headers
				if (opts?.headers) {
					const h = new Headers(opts.headers);
					const overrideAuth = h.get("Authorization");
					if (overrideAuth) authHeader = overrideAuth;
				}
				const method = (opts?.method ?? "GET").toUpperCase();
				const bodyStr = opts?.body != null ? String(opts.body) : null;

				try {
					const { status, body } = await restRequest(
						url,
						method,
						authHeader,
						bodyStr,
						10_000,
					);
					if (status < 200 || status >= 300) {
						throw new Error(`REST ${status}: ${body}`);
					}

					try {
						return JSON.parse(body) as unknown;
					} catch {
						return body;
					}
				} catch (e) {
					if (attempt < MAX_RETRIES && (e as { code?: string }).code === "ECONNRESET") {
						console.warn(`rest(${path}): ECONNRESET on attempt ${attempt + 1}, retrying...`);
						continue;
					}
					throw e;
				}
			}

			throw new Error("Unexpected exit from rest() retry loop");
		},

		async exec(command: string, opts?: ExecOptions): Promise<ExecResult> {
			const via = opts?.via ?? "auto";
			assertNotPaused(state, "exec");

			if (via === "qga") {
				if (state.arch === "arm64") {
					throw new QuickCHRError(
						"QGA_UNSUPPORTED",
						"QEMU Guest Agent is not yet functional on ARM64 CHR — MikroTik arm64 guest agent support is planned but not yet released",
					);
				}
				const kvmWarning = qgaKvmWarning();
				if (kvmWarning) {
					console.warn(kvmWarning);
				}
				const endpoint = channelEndpoint(state.machineDir, "qga", state.portBase);
				const result = await qgaExec(endpoint, command, opts?.timeout ?? 30_000);
				return { output: result.stdout.trim(), via: "qga" };
			}

			if (via === "console") {
				const creds = resolveCreds(state, opts?.user, opts?.password);
				const result = await consoleExec(
					state.machineDir,
					command,
					creds.user,
					creds.password,
					opts?.timeout ?? 30_000,
					state.portBase,
					{ recoverStuckConsole: true },
				);
				return { output: result.output, via: "console" };
			}

			if (via !== "auto" && via !== "rest") {
				throw new QuickCHRError(
					"EXEC_FAILED",
					`exec transport "${via}" is not yet implemented`,
				);
			}
			// Before the auto→console fallback below: that fallback exists for an
			// unreachable REST endpoint, not for one that cannot exist.
			assertRestAvailable(state, "exec");
			const auth = resolveAuth(state, opts?.user, opts?.password);
			if (via === "rest") {
				return restExecute(restUrl, auth, command, opts);
			}
			// Retry or fall back only when connection establishment failed. Missing
			// responses (reset/timeout) do not prove the script was never executed.
			try {
				return await restExecuteWithRetry(restUrl, auth, command, {
					...opts,
					timeout: opts?.timeout ?? 10_000,
				});
			} catch (e) {
				if (!isExecTransportFailure(e)) throw e;
				const creds = resolveCreds(state, opts?.user, opts?.password);
				const consoleResult = await consoleExec(
					state.machineDir,
					command,
					creds.user,
					creds.password,
					opts?.timeout ?? 30_000,
					state.portBase,
					{ recoverStuckConsole: true },
				);
				return { output: consoleResult.output, via: "console" };
			}
		},

		async license(opts: LicenseOptions): Promise<void> {
			assertProvisioningSupportedVersion(state.version, "apply a license");
			const level = opts.level === undefined ? undefined : normalizeLicenseLevel(opts.level);
			// The machine lock covers the renew and its verification as well as the
			// record (#303 review): a `clean` or relaunch in between could otherwise reset
			// the disk after the guest verified the level, and the record would claim a
			// license — and a closed provisioning window — the fresh disk does not have.
			// It also keeps a concurrent `set --receive` from saving over the record.
			await withMachineLock(state, "license", async () => {
				const auth = resolveAuth(state);
				await renewLicense(ports.http, { ...opts, level }, undefined, undefined, undefined, auth.header);
				// Same contract as the first-boot step and as setDeviceMode(): the level is
				// recorded as intent (so `clean()` replays it) and as fact, and the step
				// joins the record the window reads (so a later `start --license-level`
				// with the same level is "already applied", not refused). Credentials are
				// never recorded. Without a level, renew does not verify one, so there is
				// nothing to record.
				if (!level) return;
				const current = loadMachine(state.name);
				if (current) {
					current.license = level;
					current.licenseLevel = level;
					saveMachine(current);
				}
				state.license = level;
				state.licenseLevel = level;
				recordProvisioningStep(state, "license");
			});
		},

		async setDeviceMode(options: DeviceModeOptions, logger?: ProgressLogger): Promise<void> {
			assertProvisioningSupportedVersion(state.version, "set device-mode");
			const log = logger ?? createLogger();
			const resolved = resolveDeviceModeOptions(options);
			for (const w of resolved.warnings) log.warn(`Device-mode: ${w}`);
			if (!shouldApplyDeviceMode(resolved)) {
				throw new QuickCHRError(
					"INVALID_ARGUMENT",
					`Nothing to set: device-mode options for "${state.name}" resolved to no change ` +
					"(mode=skip disables device-mode entirely; pass a mode or a feature to enable/disable).",
				);
			}
			// The same machine lock every other relaunch takes. This one is a relaunch:
			// it terminates QEMU, spawns a replacement and rewrites `machine.json`, so a
			// concurrent `start` would otherwise spawn a second QEMU into the power-cycle
			// window and both would persist over each other. Fail-fast like a second
			// `start`: waiting would only power-cycle the machine twice.
			preflightOwnQemu(state, "set", formatDeviceModeFlags(resolved));
			const lock = acquireLockNow(machineLockPath(state.machineDir), "device-mode", machineLockOptions(state.name, state.machineDir));
			try {
				assertSameMachine(state);
				// Re-read under the lock before anything reads `state`. This handle's
				// snapshot is taken once, at `createInstance`, and a library consumer can
				// hold it across another process's stop/start — after which `state.pid`
				// names a process that has exited (a false MACHINE_STOPPED) or, worse, one
				// the OS has since reused, which `hardRebootMachine()` would then
				// terminate. `state.provisioning` and `state.deviceMode` go stale the same
				// way, and both feed `appliedDeviceModeRecord()`.
				refreshMachineState(state);
				// Activation terminates and replaces QEMU, which a foreign one cannot be
				// (#259): refuse before touching the guest, not after the power-cut fails.
				assertOwnQemu(state, "set", formatDeviceModeFlags(resolved));
				// Inside the lock: the applicability check has to hold for the operation,
				// not merely at the moment it was made.
				assertDeviceModeApplicable(state);
				const launchConfig = await buildLaunchConfigFromState(state);
				// Post-boot auth, not factory admin: a machine provisioned with
				// `--disable-admin` answers 401 to `admin:`, and those are exactly the
				// machines this route exists for.
				await applyDeviceMode(this as ChrInstance, state, resolved, launchConfig, log, resolveAuth(state).header);

				// Persist what is now true of the guest: the applied selection folded into
				// what was already *applied*, not the request on its own. Device-mode
				// updates are cumulative — only the settings a request names move — so
				// overwriting would leave `machine.json` describing a machine that does
				// not exist.
				//
				// `appliedDeviceModeRecord` gates the carry-forward on the step record, for
				// the reason #176 keeps running into: desired config is not evidence that
				// a step ran.
				const deviceMode = appliedDeviceModeRecord(state, resolved);
				const current = loadMachine(state.name);
				if (current) {
					current.deviceMode = deviceMode;
					saveMachine(current);
				}
				state.deviceMode = deviceMode;
				// This is quickchr applying a provisioning step, so it belongs in the
				// record the window reads (#176). It does not reopen the window — it adds
				// the one step that just ran, so a later `start` passing the same
				// device-mode is recognised as already applied instead of refused.
				recordProvisioningStep(state, "deviceMode");
			} finally {
				lock.release();
			}
		},

		async setSecureLogin(logger?: ProgressLogger): Promise<SecureLoginResult> {
			assertProvisioningSupportedVersion(state.version, "set secure-login");
			const log = logger ?? createLogger();
			// The machine lock, like every other post-boot step: this rewrites the stored
			// login and `machine.json`, and a concurrent `clean` would otherwise erase the
			// guest between creating `quickchr` and recording it. State is re-read under the
			// lock — this handle's snapshot may predate another process's stop/start.
			return withMachineLock(state, "secure-login", async () => {
				// First, before any precondition or repair: a recorded key whose file is gone, or
				// is no longer the key that was verified, is recorded unverified now. The repair may generate a new
				// key at the same path, and nothing may advertise that one until its own batch
				// check passes and the success path below records it.
				const recordedKey = state.managedSshKey;
				if (recordedKey?.batchVerified === true && !managedKeyStillVerified(recordedKey)) {
					invalidateMissingManagedKey(state, recordedKey);
				}
				assertSecureLoginApplicable(state);
				// A paused guest never answers REST, and this call would hold the lock that
				// `continue()` needs while it waited.
				assertNotPaused(state, "set --secure-login");
				// Re-read under the lock, like `sshPort`, rather than the handle's snapshot.
				const { http: httpPort, ssh: sshPort } = toChrPorts(state.ports);

				// The stored login, never a guess (#280). With nothing stored, the machine is
				// still on the factory login — which is what every other call resolves to —
				// unless quickchr itself disabled admin, in which case there is nothing to try.
				const hasStoredLogin = !!state.user || !!getInstanceCredentials(state.name);
				if (!hasStoredLogin && state.disableAdmin) {
					throw new QuickCHRError(
						"STATE_ERROR",
						`Machine "${state.name}" has no stored login and its admin account was disabled, so quickchr has no login to act as. ` +
						`Reset it with 'quickchr clean ${shellQuote(state.name)}' and provision it again.`,
					);
				}
				const login = resolveCreds(state);
				const steps = state.provisioning?.steps ?? [];

				// Evidence that a stored `quickchr` login is the managed one, not an `--add-user
				// quickchr` the caller chose a password for (which is never keyed): a password
				// quickchr staged for it, a key quickchr installed for it, or the secure-login
				// step with no user step of someone else's on record. A legacy record with only
				// `secureLogin` intent proves nothing — pre-#280 `--add-user quickchr
				// --secure-login` kept that intent for the caller's own account.
				const loginIsManaged = stagedManagedLoginMatches(state.machineDir, login)
					|| state.managedSshKey !== undefined
					|| (steps.includes("secureLogin") && (!steps.includes("user") || !!getAddedUserVerifier(state.name)));

				const result = await retrofitSecureLogin({
					httpPort,
					sshPort,
					machineName: state.name,
					machineDir: state.machineDir,
					portBase: state.portBase,
					login,
					loginIsManaged,
					managedSshKey: state.managedSshKey,
					logger: log,
				});

				if (!result.managedSshKey.batchVerified) {
					// Nothing is published: the working login stays what it was, and the step
					// is not recorded, so a later `start --secure-login` is still refused with
					// this route. The staged password lets the next run pick up the user. A
					// machine already on the managed login records the failed check, so the
					// descriptor stops advertising a key that no longer works.
					if (login.user === QUICKCHR_USER) {
						const current = loadMachine(state.name);
						if (current) {
							current.managedSshKey = result.managedSshKey;
							saveMachine(current);
						}
						state.managedSshKey = result.managedSshKey;
					}
					throw new QuickCHRError(
						"EXEC_FAILED",
						`A host-OpenSSH batch login as "${QUICKCHR_USER}" on "${state.name}" with the managed SSH key failed, ` +
						`so it is not advertised${login.user === QUICKCHR_USER ? "" : " and quickchr's stored login was not switched to it"}: ${result.batchDiagnostic}. ` +
						"Run the same command again to re-check it.",
					);
				}

				// Verified: publish. The credential store first — one update that replaces every
				// entry the machine answers to, so no older copy of the previous password
				// survives (#280), and that carries the `--add-user` verifier. Then
				// `machine.json` in one write: login, key, intent and step together. A failed
				// write puts the store back. A crash between the two is picked up by the next
				// run: the staged password (cleared last) marks the new login as managed.
				const verifier = login.user !== QUICKCHR_USER && login.user !== "admin"
					? addedUserVerifier({ name: login.user, password: login.password })
					: getAddedUserVerifier(state.name) ?? undefined;
				const restoreCredentials = snapshotInstanceCredentials(state.name);
				replaceInstanceCredentials(state.name, result.managed.user, result.managed.password, verifier);
				const record = { at: new Date().toISOString(), steps: [...new Set([...steps, "secureLogin" as const])] };
				try {
					const current = loadMachine(state.name);
					if (!current) throw new QuickCHRError("MACHINE_NOT_FOUND", `Machine "${state.name}" disappeared while its login was being switched.`);
					current.user = { name: QUICKCHR_USER, password: STORED_IN_SECRETS_PASSWORD, passwordStored: true };
					current.managedSshKey = result.managedSshKey;
					current.secureLogin = true;
					current.provisioning = record;
					saveMachine(current);
				} catch (err) {
					try { restoreCredentials(); } catch { /* the save error says what failed */ }
					throw err;
				}
				state.user = { name: QUICKCHR_USER, password: result.managed.password };
				state.managedSshKey = result.managedSshKey;
				state.secureLogin = true;
				state.provisioning = record;
				// The login is switched and recorded; a staged file that will not go away is
				// harmless (it matches the stored login) and is not a failure of the command.
				try {
					clearPendingManagedLogin(state.machineDir);
				} catch (e) {
					log.warn(`Could not remove the staged password at ${pendingManagedLoginPath(state.machineDir)}: ${e instanceof Error ? e.message : String(e)}`);
				}

				return { previousUser: login.user, createdUser: result.createdUser, managedSshKey: result.managedSshKey };
			});
		},

		async availablePackages(): Promise<string[]> {
			return downloadAndListPackages(state.version, state.arch);
		},

		async installPackage(packages: string | string[]): Promise<string[]> {
			assertProvisioningSupportedVersion(state.version, "install packages");
			const names = typeof packages === "string" ? [packages] : packages;
			if (names.length === 0) return [];
			// The machine lock, mirroring setDeviceMode(): this reboots the guest and
			// rewrites `machine.json`, so a concurrent lifecycle operation would act
			// on a machine mid-reboot and both would persist over each other. State
			// is re-read under the lock — this handle's snapshot may predate whatever
			// another process just did.
			return withMachineLock(state, "install-package", async () => {
				// Inside the lock: the applicability check has to hold for the
				// operation, not merely at the moment it was made. A stopped machine
				// has no guest to reach, and without a user-mode NIC there is no
				// localhost route to REST or SSH (#176's preconditions, inherited).
				assertPackageApplicable(state);

				// Post-boot auth, not factory admin: a machine provisioned with
				// `--disable-admin` answers 401 to `admin:`, and those are exactly the
				// machines this route exists for.
				const auth = resolveAuth(state);

				// A booted machine no longer holds its package cache in use, so pin it until the
				// upload is done: a concurrent eviction must not remove it mid-read.
				const pin = pinCacheEntries(`install packages on ${state.name}`, [`packages-${state.arch}-${state.version}`]);
				const packagePaths: string[] = [];
				const installed: string[] = [];
				try {
					const extractDir = await downloadPackages(state.version, state.arch);
					for (const pkg of names) {
						const pkgPath = findPackageFile(extractDir, pkg);
						if (!pkgPath) {
							console.warn(`Package "${pkg}" not found in all_packages for ${state.version} (${state.arch})`);
							continue;
						}
						packagePaths.push(pkgPath);
						installed.push(pkg);
					}
					// After the find loop on purpose: a request naming nothing
					// installable returns `[]` without probing the guest, so an
					// unknown name on a REST-dead machine is a quiet no-match, not a
					// BOOT_TIMEOUT. The probe still runs before anything is uploaded.
					if (packagePaths.length === 0) return [];

					// REST has to answer *before* the reboot, so the connection drop
					// the reboot causes can be attributed to the reboot. Without this
					// a machine whose REST is dead uploads fine over SSH, and the
					// reboot that follows can neither be sent nor observed.
					await assertRestAnswering(ports.http, auth.header, state.name);

					const scp = await scpOptions(state, ports.ssh);
					await uploadPackages(packagePaths, scp);
				} finally {
					pin.release();
				}

				// Reboot to activate, confirm the guest went down, and wait for REST.
				// Pass resolved credentials so waitForBoot can validate the response body
				// (not just check for a connection), preventing ECONNRESET on the first
				// real REST call after the reboot completes.
				const accel = await detectAccel(state.arch);
				const timeout = defaultBootTimeout(state.arch, true, accel);
				await rebootForPackageActivation(ports.http, auth.header, state.name, timeout);

				// Persist installed packages to machine.json
				const current = loadMachine(state.name);
				// Read before the merge: until the `packages` step is recorded,
				// `packages`/`installAllPackages` are add-time *desired* config,
				// not evidence anything ran. Recording the step now would make the
				// window call those desired names applied — e.g. a first boot kept
				// by QUICKCHR_PRESERVE_ON_FAILURE before it installed `container`,
				// then `installPackage("ups")`, would satisfy a later
				// `start --add-package container` in silence (#176).
				const before = current ?? state;
				const stepWasApplied = before.provisioning?.steps?.includes("packages") ?? false;
				const coversDesired = !before.installAllPackages
					&& (before.packages ?? []).every((pkg) => installed.includes(pkg));
				if (current) {
					const merged = new Set([...(current.packages ?? []), ...installed]);
					current.packages = [...merged];
					saveMachine(current);
				}
				state.packages = [...new Set([...(state.packages ?? []), ...installed])];
				// This is quickchr applying a provisioning step, so it belongs in the
				// record the window reads (#176) — a later `start` passing the same
				// packages is then a recognised no-op instead of a refusal. Left
				// unrecorded, that `start` is refused with the `set --package`
				// route instead — honest, never a silent drop.
				if (stepWasApplied || coversDesired) recordProvisioningStep(state, "packages");

				return installed;
			});
		},

		async upload(localPath: string, remotePath?: string): Promise<void> {
			if (!isMachineRunning(state)) {
				throw new QuickCHRError(
					"MACHINE_STOPPED",
					`Machine "${state.name}" must be running to upload files.`,
				);
			}
			await scpPush(localPath, remotePath, await scpOptions(state, ports.ssh));
		},

		async download(remotePath: string, localPath: string): Promise<void> {
			if (!isMachineRunning(state)) {
				throw new QuickCHRError(
					"MACHINE_STOPPED",
					`Machine "${state.name}" must be running to download files.`,
				);
			}
			await scpPull(remotePath, localPath, await scpOptions(state, ports.ssh));
		},

		async destroy(): Promise<void> {
			await withMachineLock(state, "remove", async () => {
				assertOwnQemu(state, "remove");
				await stopUnderLock(state);
				await removeUnderLock(state);
			});
		},

		async subprocessEnv(): Promise<Record<string, string>> {
			return buildEnv();
		},

		async descriptor(): Promise<Descriptor> {
			return buildDescriptor();
		},

		async queryLoad(): Promise<ChrLoadSample | null> {
			try {
				// Use QEMU monitor `info cpus` for CPU and `info balloon` for memory.
				const [cpuOut, balloonOut] = await Promise.all([
					monitorCommand(state.machineDir, "info cpus", 3000, state.portBase),
					monitorCommand(state.machineDir, "info balloon", 3000, state.portBase),
				]);
				// `info cpus` output: "* CPU #0: ... thread_id=N\n  CPU #1: ..."
				// Each CPU line contains a user/sys/idle percent breakdown — but the
				// most portable field is just thread count (always present).
				// Rough heuristic: count non-idle percentage from "info cpus" if it
				// includes timing; fall back to 0 since QEMU monitor output varies by version.
				let cpuPercent = 0;
				const cpuMatch = cpuOut.match(/\buser=(\d+)%/);
				if (cpuMatch) cpuPercent = Number(cpuMatch[1]);

				// `info balloon` output: "balloon: actual=512 MB"
				let memUsedMb = 0;
				const memMatch = balloonOut.match(/actual=(\d+)/);
				if (memMatch) memUsedMb = Number(memMatch[1]);

				return { cpuPercent, memUsedMb };
			} catch {
				return null;
			}
		},

		snapshot: {
			async list(): Promise<SnapshotInfo[]> {
				const format = bootDiskFormatOf(state);
				if (format !== "qcow2") return [];

				// Try monitor first (works on running machines, gives live state)
				if (state.status === "running") {
					try {
						const out = await monitorCommand(state.machineDir, "info snapshots", undefined, state.portBase);
						const live = parseSnapshotList(out);
						const bootPath = bootDiskPath(state.machineDir, "qcow2");
						const onDisk = live.length > 0 && existsSync(bootPath)
							? await listSnapshots(bootPath).catch(() => [] as SnapshotInfo[])
							: [];
						return mergeSnapshotMetadata(live, onDisk);
					} catch { /* fall through to qemu-img */ }
				}

				// Fall back to qemu-img info (works on stopped machines too)
				const bootPath = bootDiskPath(state.machineDir, "qcow2");
				if (existsSync(bootPath)) {
					return listSnapshots(bootPath);
				}
				return [];
			},

			async save(name?: string): Promise<SnapshotInfo> {
				const format = bootDiskFormatOf(state);
				if (format !== "qcow2") {
					throw new QuickCHRError("STATE_ERROR", "Snapshots require a qcow2 boot disk. Recreate with bootDiskFormat: \"qcow2\".");
				}
				if (state.status !== "running") {
					throw new QuickCHRError("MACHINE_STOPPED", `Machine "${state.name}" must be running to save a snapshot.`);
				}

				const snapName = name ?? new Date().toISOString().replace(/:/g, "-").replace(/\..+$/, "Z");
				const out = await monitorCommand(state.machineDir, `savevm ${snapName}`, MONITOR_SAVEVM_TIMEOUT_MS, state.portBase);
				if (monitorReportedError(out)) {
					throw new QuickCHRError("PROCESS_FAILED", `savevm failed: ${out.trim()}`);
				}

				// Read back the snapshot list — the new entry MUST be there. A
				// fabricated fallback here once masked savevm failing outright on
				// arm64 (#31): the example printed a snapshot that never existed.
				const snaps = await this.list();
				const created = snaps.find((s) => s.name === snapName);
				if (!created) {
					// Self-grounding error: include the raw monitor listing so a CI
					// failure carries the evidence (QEMU output formats vary by version
					// and a parse gap here looks identical to a real savevm failure).
					let rawList = "(unavailable)";
					try {
						rawList = await monitorCommand(state.machineDir, "info snapshots", undefined, state.portBase);
					} catch { /* keep placeholder */ }
					throw new QuickCHRError(
						"PROCESS_FAILED",
						`savevm reported no error but snapshot "${snapName}" is absent from the parsed list — ` +
							`treat as failed. savevm said: "${out.trim() || "(empty)"}"; raw 'info snapshots': "${rawList}"`,
					);
				}
				return created;
			},

			async load(name: string): Promise<void> {
				const format = bootDiskFormatOf(state);
				if (format !== "qcow2") {
					throw new QuickCHRError("STATE_ERROR", "Snapshots require a qcow2 boot disk.");
				}
				if (state.status !== "running") {
					throw new QuickCHRError("MACHINE_STOPPED", `Machine "${state.name}" must be running to load a snapshot.`);
				}

				// A guest held before the load (pause(), --frozen) stays held if it fails.
				const wasHeld = await guestRunState(state) === "held";
				const out = await monitorCommand(state.machineDir, `loadvm ${name}`, MONITOR_LOADVM_TIMEOUT_MS, state.portBase);
				if (monitorReportedError(out)) {
					if (wasHeld) throw new QuickCHRError("PROCESS_FAILED", `loadvm failed: ${out.trim()}`);
					// A failed loadvm leaves the VM in "paused (restore-vm)" — resume
					// it so the guest isn't wedged (REST dead) on top of the error.
					try {
						await monitorCommand(state.machineDir, "cont", undefined, state.portBase);
					} catch (contErr) {
						// Best effort — the throw below is the real signal, but a failed
						// resume means the VM may still be paused; say so.
						console.warn(
							`quickchr: 'cont' after failed loadvm also failed (${contErr instanceof Error ? contErr.message : String(contErr)}) — machine "${state.name}" may be paused`,
						);
					}
					throw new QuickCHRError("PROCESS_FAILED", `loadvm failed: ${out.trim()}`);
				}
			},

			async delete(name: string): Promise<void> {
				const format = bootDiskFormatOf(state);
				if (format !== "qcow2") {
					throw new QuickCHRError("STATE_ERROR", "Snapshots require a qcow2 boot disk.");
				}
				if (state.status !== "running") {
					throw new QuickCHRError("MACHINE_STOPPED", `Machine "${state.name}" must be running to delete a snapshot.`);
				}

				const out = await monitorCommand(state.machineDir, `delvm ${name}`, MONITOR_DELVM_TIMEOUT_MS, state.portBase);
				if (monitorReportedError(out)) {
					throw new QuickCHRError("PROCESS_FAILED", `delvm failed: ${out.trim()}`);
				}
			},
		},
	};
}

/** Resolve user-supplied arch (including the "auto" synonym) to a concrete Arch. */
function resolveArch(input: Arch | "auto" | undefined): Arch {
	if (input === undefined || input === "auto") return hostChrArch();
	return input;
}

async function waitForPidExit(pid: number, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		// Only a dead pid has exited: EPERM is a live process this user cannot signal (#259).
		if (pidLiveness(pid) === "dead") return true;
		await Bun.sleep(100);
	}
	return false;
}

/** Where boot-failure reports land: `<dataDir>/failures/`, deliberately outside
 *  any machine directory so `remove()` — which every integration test calls from
 *  its `finally` — cannot delete the evidence it was written to explain (#79). */
function bootFailureReportDir(): string {
	return join(getDataDir(), "failures");
}

/**
 * How long one credential candidate gets inside a single guest-exec call.
 *
 * `timeoutMs` is a budget for the whole call, not per attempt: `captureGuestSnapshot()`
 * sizes its own budget assuming one exec costs at most what it passed in, so N
 * candidates × the full timeout would spend the snapshot's entire budget on the
 * first query. Untried candidates therefore share it, and once a credential is
 * known to work it gets all of it — which is every query after the first.
 *
 * The floor is {@link CONSOLE_LOGIN_COST_MS} rather than a round number, because
 * a share below the cost of a login cannot succeed **by construction** — and a
 * candidate that can never succeed also never becomes the working one, so every
 * later query repeats the same doomed division. The floor used to be 5 s against
 * a measured 11.4 s login, which is why forensics reported "console unreachable"
 * for guests that were answering serial in 10 ms (#69). A share this large is
 * affordable only because `captureGuestSnapshot()` adds a login allowance to its
 * query budget until the console answers; see `GUEST_LOGIN_ALLOWANCE_MS`.
 *
 * Exported for tests: this is the arithmetic the #69/B10 fix turns on, and it is
 * otherwise reachable only through a live serial socket.
 */
export function credentialShareMs(timeoutMs: number, candidateCount: number, haveWorking: boolean): number {
	if (haveWorking) return timeoutMs;
	return Math.max(CONSOLE_LOGIN_COST_MS, Math.floor(timeoutMs / Math.max(1, candidateCount)));
}

/** Serial-console executor for boot forensics, or null when there is no serial
 *  channel to talk to (foreground runs, or QEMU never got far enough).
 *
 *  Which account works depends on how far the failed boot got: a machine that
 *  timed out before provisioning — and any machine after `clean()` — is factory
 *  fresh and answers only to `admin` with an empty password, while a relaunch of
 *  an already-provisioned machine needs its stored credentials. Rather than
 *  guess, candidates are tried in order and the first that reaches a prompt is
 *  reused for the rest of the snapshot. Exported for tests. */
export function bootFailureGuestExec(state: MachineState): { exec: GuestExec; users: string[] } | null {
	if (!channelFileExists(channelPath(state.machineDir, "serial"))) return null;

	// Order matters only for speed — a wrong candidate costs a ~15 s login timeout
	// before the next is tried. Stored credentials usually mean the machine is
	// provisioned (provisioning stores them on success), so they lead. The exception
	// is a pending `--add-user` password: `saveMachine()` stores it from `add` on
	// (#323), before any provisioning has landed on this disk, so the account does
	// not exist on the guest yet and factory admin must go first. A cleaned machine
	// has neither (`clean()` clears both the stored credentials and `state.user`).
	// An inline `state.user` that was never stored is the weakest case.
	const candidates: { user: string; password: string }[] = [];
	// Guarded even though secrets.ts already swallows unreadable/corrupt stores:
	// this runs on the BOOT_TIMEOUT path *before* captureBootFailure(), so
	// anything thrown here would replace the forensics report with an unrelated
	// error — the exact failure mode the diagnostics modules exist to avoid.
	let stored: { user: string; password: string } | null = null;
	try {
		stored = getInstanceCredentials(state.name);
	} catch { /* no stored credentials — fall through to the other candidates */ }
	const pending = stored !== null && !state.provisioning && isStoredUser(state.user) && stored.user === state.user?.name;
	if (stored && !pending) candidates.push(stored);
	candidates.push({ user: "admin", password: "" });
	if (stored && pending) candidates.push(stored);
	if (state.user && state.user.name !== "admin" && !isStoredUser(state.user)) {
		candidates.push({ user: state.user.name, password: state.user.password });
	}

	let working: { user: string; password: string } | undefined;
	const exec: GuestExec = async (command, timeoutMs) => {
		const order = working ? [working, ...candidates.filter((c) => c !== working)] : candidates;
		const deadline = Date.now() + timeoutMs;
		const share = credentialShareMs(timeoutMs, order.length, working !== undefined);
		let lastError: unknown = new Error("no credential candidates");
		for (const cred of order) {
			const remaining = deadline - Date.now();
			if (remaining <= 0) break;
			try {
				const { output, framed } = await consoleExec(
					state.machineDir, command, cred.user, cred.password, Math.min(share, remaining), state.portBase,
					// No login Ctrl-C (the default): this read must not cancel a command an
					// operator left running. The deadline keeps reply-timeout recovery inside
					// this query's budget.
					{ deadline },
				);
				working = cred;
				return { output, framed };
			} catch (e) {
				lastError = e;
			}
		}
		throw lastError instanceof Error ? lastError : new Error(String(lastError));
	};

	return { exec, users: candidates.map((c) => c.user) };
}

/**
 * Capture the boot-failure evidence set for a machine that is **already
 * running** — a request that failed after the machine was declared REST-ready.
 *
 * Same instruments as the BOOT_TIMEOUT path (guest snapshot, per-port slirp
 * classification, monitor state, QEMU liveness, embedded logs), because #69's
 * one-line `ECONNRESET` has never been enough to say whether the reset came from
 * the client, RouterOS `www`, or slirp — and every one of those instruments
 * answers a different part of that. What it does *not* share is the boot
 * budget's excuse for the machine looking healthy: {@link FailureTrigger} is
 * required here, so the report always records which request died and what
 * changed just before it.
 *
 * Does not stop, remove, or otherwise touch the machine — the caller owns its
 * lifecycle and may well want to keep testing against it. Never throws;
 * `captureBootFailure()` swallows its own failures.
 *
 * One trace it does leave, and the reason that matters more here than on the
 * boot path: the guest snapshot logs in over the serial console, and a RouterOS
 * console login survives the host socket closing. A boot-timeout capture is
 * followed by `stop()`/`remove()`, so nothing outlives it; here the machine
 * keeps running. Harmless — `consoleExec()` `/quit`s a session belonging to a
 * different user before it logs in — but a later console interaction on this
 * machine starts from an already-logged-in prompt, not a `Login:` one.
 */
export async function captureRunningFailure(
	state: MachineState,
	phase: string,
	trigger: FailureTrigger,
): Promise<BootFailureReport> {
	// Approximate, and labelled as such in the field docs: lastStartedAt is
	// stamped at spawn and lastBootMs measured from just before it, so their sum
	// is REST-ready to within the few ms between those two statements. Both are
	// absent on a machine that never completed a timed boot, in which case the
	// field is simply omitted rather than guessed at.
	const readyAt = state.lastStartedAt !== undefined && state.lastBootMs !== undefined
		? Date.parse(state.lastStartedAt) + state.lastBootMs
		: undefined;
	const guest = bootFailureGuestExec(state);
	return await captureBootFailure({
		name: state.name,
		machineDir: state.machineDir,
		arch: state.arch,
		accel: state.lastAccel ?? "unknown",
		pid: state.pid,
		httpPort: state.ports.http?.host,
		portBase: state.portBase,
		phase,
		trigger: {
			...trigger,
			sinceReadyMs: trigger.sinceReadyMs
				?? (readyAt !== undefined && Number.isFinite(readyAt) ? Date.now() - readyAt : undefined),
		},
		reportDir: bootFailureReportDir(),
		monitorQuery: (cmd) => monitorCommand(state.machineDir, cmd, 3000, state.portBase),
		forwards: Object.values(state.ports),
		guestExec: guest?.exec,
		guestUser: guest?.users.join(" → "),
	});
}

/** Cleanup intent is captured under the lifecycle lock, before launch mutates state. */
export type BootFailureCleanup =
	| { kind: "remove-new" }
	| { kind: "reset-first-boot"; restore: MachineState }
	| { kind: "preserve-existing" };

/** Stop the failed guest, then apply the launch's cleanup intent.
 * Diagnostics have already been captured outside the machine directory. */
export async function cleanupAfterBootFailure(
	instance: ChrInstance,
	name: string,
	failure: BootFailureReport,
	cleanup: BootFailureCleanup,
): Promise<string> {
	const quoted = shellQuote(name);
	// Called from inside a start or relaunch that holds the machine lock.
	try {
		await stopUnderLock(instance.state);
	} catch (err) {
		const reason = err instanceof Error ? err.message : String(err);
		return ` Machine "${name}" was retained, but stopping QEMU failed (${reason}) — retry with \`quickchr stop ${quoted}\` before starting or removing it.`;
	}
	if (cleanup.kind === "preserve-existing") {
		return ` Machine "${name}" was stopped and preserved with its disks and configuration — ` +
			`retry with \`quickchr start ${quoted}\`, or explicitly remove it with \`quickchr remove ${quoted}\`.`;
	}
	const restore = cleanup.kind === "reset-first-boot" ? cleanup.restore : undefined;
	if (failure.preserved) {
		return ` Machine "${name}" was preserved for diagnosis (QUICKCHR_PRESERVE_ON_FAILURE=1) — ` +
			(restore ? `reset it with \`quickchr clean ${quoted}\` and start it again, or ` : "") +
			`remove it with \`quickchr remove ${quoted}\`.`;
	}
	// An add()-created machine on its first boot: the same reset a failed provisioning
	// run gets (#187), so the retry is `start` again rather than `add` + `start`. The
	// guest may have written to its disk before stalling, so the disk goes back to the
	// factory image along with the record — the window is open again, and an open
	// window promises a factory disk.
	if (restore) {
		try {
			await resetGuestToFactory(restore);
			// Keep the paths of captures this launch wrote (#338): the restored record predates them.
			saveMachine({ ...restore, networks: carryCaptureFiles(restore.networks, instance.state.networks), status: "stopped", pid: undefined });
			refreshMachineState(instance.state);
			return ` Machine "${name}" was reset to its never-booted state, with the options \`add\` recorded — ` +
				`retry with \`quickchr start ${quoted}\`. Set QUICKCHR_PRESERVE_ON_FAILURE=1 to keep a failed machine as it is for diagnosis.`;
		} catch (resetErr) {
			const reason = resetErr instanceof Error ? resetErr.message : String(resetErr);
			return ` Resetting machine "${name}" also failed (${reason}) — reset it with \`quickchr clean ${quoted}\` or remove it with \`quickchr remove ${quoted}\`.`;
		}
	}
	try { await removeUnderLock(instance.state); } catch { /* ignore */ }
	return ` Machine "${name}" has been cleaned up automatically — set QUICKCHR_PRESERVE_ON_FAILURE=1 to keep a failed machine for diagnosis.`;
}

/** Undo a first boot whose provisioning threw, so that retrying is re-running the same
 *  command (#176).
 *
 *  Provisioning is transactional — you get the machine you asked for or you don't —
 *  and the throw used to break that: the guest was left running and half-provisioned,
 *  with `lastStartedAt` set, so the window was closed and the retry a user reaches for
 *  was refused. Resuming from the steps that landed is not the fix. A step can throw
 *  half-applied (the login group creates a user and then disables `admin` in one call),
 *  and quickchr cannot tell how far it got without reading the guest. So the rollback
 *  reverts the whole run, and the retry starts again from a factory disk:
 *
 *  - **`restore` given** — an `add()`-created machine on its first boot. The disk is
 *    reset to the factory image and `machine.json` goes back to the record `add()`
 *    wrote, window open and intent intact, so `quickchr start <name>` tries again.
 *  - **no `restore`** — `start()` created the machine in this call, so it is removed,
 *    exactly as a boot timeout removes it.
 *
 *  `QUICKCHR_PRESERVE_ON_FAILURE=1` keeps the half-provisioned machine for inspection,
 *  as it does for a boot failure. QEMU is stopped either way.
 *
 *  Returns the sentence to append to the error. A rollback that fails is reported in
 *  that sentence, never swallowed — the provisioning error stays the primary one. */
export async function rollbackFailedProvisioning(
	instance: ChrInstance,
	restore: MachineState | undefined,
): Promise<string> {
	const name = instance.state.name;
	const quoted = shellQuote(name);
	// Called from inside a start or relaunch that holds the machine lock.
	try {
		await stopUnderLock(instance.state);
		if (preserveOnFailure()) {
			return ` Machine "${name}" was preserved for diagnosis (QUICKCHR_PRESERVE_ON_FAILURE=1) — reset it with \`quickchr clean ${quoted}\` and repeat the start command, or remove it with \`quickchr remove ${quoted}\`.`;
		}
		if (!restore) {
			await removeUnderLock(instance.state);
			return ` Machine "${name}" has been removed — re-run the same command to retry.`;
		}
		await resetGuestToFactory(restore);
		// Keep the paths of captures this launch wrote (#338): the restored record predates them.
		saveMachine({ ...restore, networks: carryCaptureFiles(restore.networks, instance.state.networks), status: "stopped", pid: undefined });
		refreshMachineState(instance.state);
		return ` Machine "${name}" was reset to its never-booted state, with the options \`add\` recorded — re-run the same start command to retry.`;
	} catch (rollbackErr) {
		const reason = rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
		return ` Rolling back machine "${name}" also failed (${reason}) — reset it with \`quickchr clean ${quoted}\` or remove it with \`quickchr remove ${quoted}\`.`;
	}
}

/** Append the rollback outcome to a provisioning error and hand it back for rethrow.
 *  The error keeps its own type, code and stack: the rollback is context, not the
 *  failure. */
export async function failProvisioning(
	err: unknown,
	instance: ChrInstance,
	restore: MachineState | undefined,
): Promise<unknown> {
	// Its own line: the provisioning error often ends in a RouterOS JSON body.
	const outcome = (await rollbackFailedProvisioning(instance, restore)).trim();
	if (err instanceof Error) {
		err.message += `\n${outcome}`;
		return err;
	}
	return new QuickCHRError("PROCESS_FAILED", `Provisioning failed: ${String(err)}\n${outcome}`);
}

/** Wait for CHR to boot with periodic progress status updates every 20s. */
async function waitForBootWithProgress(
	instance: ChrInstance,
	timeoutMs: number,
	log: ProgressLogger,
	label: string,
): Promise<boolean> {
	log.status(label);
	const start = Date.now();
	const progressInterval = setInterval(() => {
		const elapsedS = Math.round((Date.now() - start) / 1000);
		const remainingS = Math.max(0, Math.round((timeoutMs - (Date.now() - start)) / 1000));
		log.status(`  Still waiting for CHR to boot... (${elapsedS}s elapsed, up to ${remainingS}s remaining)`);
	}, 20_000);
	try {
		return await instance.waitForBoot(timeoutMs);
	} finally {
		clearInterval(progressInterval);
	}
}

async function hardRebootMachine(
	state: MachineState,
	launchConfig: QemuLaunchConfig,
	accel: string,
	log: ProgressLogger,
): Promise<"monitor" | "signal"> {
	if (!state.pid) {
		throw new QuickCHRError("PROCESS_FAILED", "Cannot hard-reboot machine: missing QEMU pid");
	}

	let method: "monitor" | "signal" = "monitor";

	try {
		await monitorCommand(state.machineDir, "quit", 4000, state.portBase);
	} catch (e) {
		method = "signal";
		log.warn(`Device-mode: monitor quit failed, falling back to process terminate (${e instanceof Error ? e.message : String(e)})`);
	}

	const exited = await waitForPidExit(state.pid, 5000);
	if (!exited) {
		method = "signal";
		await stopQemu(state.pid);
	}

	// The accelerator the caller resolved, timed and records: left unset, argument
	// generation would detect it again and could pick another (#425 review).
	const restartConfig: QemuLaunchConfig = {
		...launchConfig,
		accel,
		background: true,
	};
	let pid: number;
	let undoRecord: () => void;
	try {
		await assertSocketVmnetReachable(restartConfig.networks);
		({ pid, undoRecord } = await buildAndSpawnQemu(state, restartConfig));
	} catch (err) {
		// The old QEMU has exited; a failed replacement must not retain its PID, unless that
		// replacement is itself still running (then spawnCheckedQemu recorded it).
		if (!(err instanceof SpawnedQemuStillRunning)) finalizeStoppedState(state);
		throw err;
	}
	state.pid = pid;
	state.status = "running";
	state.lastStartedAt = new Date().toISOString();
	// A power-cycle always boots normally: the replacement QEMU carries no -S,
	// so a frozen or paused marker from before must not survive it.
	state.frozen = undefined;
	state.paused = undefined;
	// Only now: if the old QEMU would not die, it is still the one running and its
	// accelerator and boot time still describe it.
	recordLaunchAccel(state, accel);
	await saveSpawnedState(state, pid, undoRecord);

	return method;
}

/** Reconstruct the QEMU launch config from persisted machine state.
 *  Mirrors the logic in _launchExisting so setDeviceMode() can power-cycle
 *  a running instance without re-running the full start flow. */
async function buildLaunchConfigFromState(state: MachineState): Promise<QemuLaunchConfig> {
	// Before disks are prepared, and before a power cycle touches the running guest (#257).
	assertMachineFitsPciLayout(state);
	const diskArtifacts = await ensureConfiguredDisks(
		state.machineDir,
		state.bootSize,
		state.extraDisks,
		bootDiskFormatOf(state),
		{ booted: true },
	);
	const platform = await detectPlatform();
	const hostfwd = buildHostfwdString(state.ports);
	const resolvedNetworks = resolveAllNetworks(
		state.networks,
		{ platform, machine: state.name, qemuVersion: qemuVersionForArch(platform, state.arch) },
		hostfwd,
	);
	return {
		arch: state.arch,
		machineDir: state.machineDir,
		bootDisk: diskArtifacts.bootDisk,
		extraDisks: diskArtifacts.extraDisks,
		mem: state.mem,
		cpu: state.cpu,
		ports: state.ports,
		networks: resolvedNetworks,
		background: true,
		portBase: state.portBase,
		qemuArgs: state.qemuArgs,
		pciLayout: state.pciLayout,
		nicOptionRom: state.nicOptionRom,
	};
}

/** Persist what provisioning landed on the current disk, in state and on disk.
 *  A run with nothing to do still records — an empty `steps` says "provisioning ran
 *  and had nothing to apply", which is a different fact from never having run. */
function recordProvisioning(state: MachineState, steps: ProvisioningStep[], identity: boolean | undefined): void {
	const record = { at: new Date().toISOString(), steps };
	const current = loadMachine(state.name);
	if (current) {
		current.provisioning = record;
		// The managed login that ran is kept as intent too, so a later start repeating
		// the same --secure-login is a no-op even when only that start asked for it
		// (the window check reads both the step and the intent).
		if (steps.includes("secureLogin")) current.secureLogin = true;
		// The merged identity intent this run honored, kept as intent (#265): a
		// `start --no-identity` that provisions a machine `add` created must still
		// skip the rename when `clean()` reopens the window and stored intent replays.
		current.identity = identity;
		saveMachine(current);
	}
	state.provisioning = record;
	if (steps.includes("secureLogin")) state.secureLogin = true;
	state.identity = identity;
}

/** Re-read `machine.json` into an existing state object, in place.
 *
 *  **In place** because `createInstance` closes over this object and exposes it as
 *  `instance.state`: rebinding a local would leave the caller's view stale, and every
 *  other method on the handle would keep reading the old snapshot.
 *
 *  Keys the reloaded record does not have are deleted rather than left behind.
 *  `clean()` removes `provisioning`, `user` and `disableAdmin` precisely because they
 *  stopped being true, so a leftover would be read as fact by the next caller —
 *  `appliedDeviceModeRecord()` reads exactly one of them. A plain `Object.assign`
 *  cannot express a field that went away. */
export function refreshMachineState(state: MachineState): void {
	const fresh = loadMachine(state.name);
	if (!fresh) return;
	const mutable = state as unknown as Record<string, unknown>;
	for (const key of Object.keys(mutable)) {
		if (!(key in fresh)) delete mutable[key];
	}
	Object.assign(state, fresh);
}

/** Record the accelerator a newly spawned QEMU runs under. `lastBootMs` belongs to the
 *  previous boot, so it is dropped: a boot that waits for REST measures its own, and a
 *  no-wait or frozen one has none. Keeping it would pair the new `lastStartedAt` with a
 *  stale time (a wrong `readyAt` in failure captures), or a KVM time with a TCG VM. */
function recordLaunchAccel(state: MachineState, accel: string): void {
	state.lastBootMs = undefined;
	state.lastAccel = accel;
}

/** The device-mode power cycle's boot time, once REST answers: `hardRebootMachine()`
 *  stamped `lastStartedAt` at the spawn and dropped the old `lastBootMs`, so without this
 *  failure captures lose `sinceReadyMs` for the rest of the run. Only the field is
 *  written, and only while the record still names this QEMU. Side-band: never fails. */
function recordPowerCycleBootMs(state: MachineState): void {
	if (!state.lastStartedAt) return;
	state.lastBootMs = Date.now() - Date.parse(state.lastStartedAt);
	try {
		const current = loadMachine(state.name);
		if (current && current.pid === state.pid) {
			current.lastBootMs = state.lastBootMs;
			saveMachine(current);
		}
	} catch { /* a metric must not fail a device-mode change that worked */ }
}

/** The first save after a spawn. If it fails — `saveMachine()` refuses with
 *  `STATE_ERROR` when Windows keeps the old file locked — the record does not name this
 *  QEMU, and the caller's error path releases the lock and claims. Stop the process
 *  first so no VM is left running that nothing tracks (#303 review), then `undoRecord` the
 *  one made at the spawn (#480). Exported for tests. */
export async function saveSpawnedState(state: MachineState, pid: number, undoRecord?: () => void): Promise<void> {
	try {
		saveMachine(state);
	} catch (err) {
		try {
			await stopQemu(pid);
		} catch {
			// Still running and untracked: say so, so the caller keeps its claims and does
			// not clean the directory up as an orphan under a live QEMU (#145).
			const failure = err instanceof QuickCHRError ? err : new QuickCHRError("STATE_ERROR", String(err));
			let recorded = false;
			try { recorded = loadMachine(state.name)?.pid === pid; } catch { /* unreadable: not recorded */ }
			throw new SpawnedQemuStillRunning(pid, failure, state.name, recorded);
		}
		undoRecord?.();
		throw err;
	}
}

/** Add one step to the provisioning record, keeping whatever is already there.
 *
 *  `recordProvisioning()` stamps a whole first-boot run; this is for a step applied on
 *  its own afterwards — `setDeviceMode()` and `installPackage()`.
 *  `steps` accumulates and `at` moves to now, which is what `ProvisioningRecord`
 *  promises: the last time quickchr applied provisioning to this disk.
 *
 *  It cannot reopen or close a window by accident. Every caller requires a running
 *  machine, and a running machine has `lastStartedAt`, so the window was already shut
 *  before this wrote anything. */
function recordProvisioningStep(state: MachineState, step: ProvisioningStep): void {
	const steps = [...new Set([...(state.provisioning?.steps ?? []), step])];
	const record = { at: new Date().toISOString(), steps };
	const current = loadMachine(state.name);
	if (current) {
		current.provisioning = record;
		saveMachine(current);
	}
	state.provisioning = record;
}

/** Preconditions a post-boot device-mode change inherits from provisioning.
 *
 *  Both were undocumented and both fail confusingly when unchecked (#176):
 *  `applyDeviceMode()` polls `waitForDeviceModeApi` before it does anything, so a
 *  stopped machine spends 60 s to report a timeout, and a machine with no user-mode
 *  NIC has no localhost route to REST at all and never recovers.
 *
 *  This is the same guard `start()` applies to provisioning, moved to the one step
 *  that may also run afterwards. */
function assertDeviceModeApplicable(state: MachineState): void {
	if (!isMachineRunning(state)) {
		throw new QuickCHRError(
			"MACHINE_STOPPED",
			`Device-mode is applied through the guest's REST API, so "${state.name}" has to be running. ` +
			`Start it with 'quickchr start ${shellQuote(state.name)}', then set device-mode.`,
		);
	}
	if (!hasUserModeNetwork(state.networks)) {
		throw new QuickCHRError(
			"NETWORK_UNAVAILABLE",
			`Device-mode is applied over localhost REST, which needs a user-mode network interface — ` +
			`"${state.name}" has none, so quickchr cannot reach its REST API. ` +
			"Recreate the machine with a user-mode NIC alongside its other networks.",
		);
	}
}

/** Preconditions a post-boot `set --secure-login` inherits from provisioning (#280):
 *  a running guest reachable over localhost REST, and an SSH forward, without which the
 *  batch login that makes the key worth advertising cannot be checked. */
/** Does a managed-key record still vouch for the file at its path? Verification belongs
 *  to the key that was checked: a key deleted on the host no longer logs in, and a
 *  different key at the same path (a repair regenerating it, a restore) has not passed
 *  its own batch check. The recorded digest of the verified bytes tells them apart; a
 *  record written before digests were kept is trusted while its file exists. */
export function managedKeyStillVerified(key: ManagedSshKey | undefined): boolean {
	if (key?.batchVerified !== true) return false;
	const digest = managedKeyDigest(key.privateKeyPath);
	if (!digest) return false;
	return !key.privateKeyDigest || key.privateKeyDigest === digest;
}

function invalidateMissingManagedKey(state: MachineState, recordedKey: ManagedSshKey): void {
	// Only a record still claiming the missing key verified is rewritten; a newer record
	// (a failed batch check that already recorded false) is left as it is.
	const current = loadMachine(state.name);
	if (current?.managedSshKey?.batchVerified && current.managedSshKey.privateKeyPath === recordedKey.privateKeyPath) {
		current.managedSshKey = { ...current.managedSshKey, batchVerified: false, verifiedAt: undefined };
		saveMachine(current);
	}
	state.managedSshKey = current?.managedSshKey ?? { ...recordedKey, batchVerified: false, verifiedAt: undefined };
}

function assertSecureLoginApplicable(state: MachineState): void {
	if (!isMachineRunning(state)) {
		throw new QuickCHRError(
			"MACHINE_STOPPED",
			`The managed login is installed through the guest, so "${state.name}" has to be running. ` +
			`Start it with 'quickchr start ${shellQuote(state.name)}', then set --secure-login.`,
		);
	}
	if (!hasUserModeNetwork(state.networks)) {
		throw new QuickCHRError(
			"NETWORK_UNAVAILABLE",
			`The managed login is installed over localhost REST and verified over localhost SSH, which need a user-mode network interface — ` +
			`"${state.name}" has none, so quickchr cannot reach it. ` +
			"Recreate the machine with a user-mode NIC alongside its other networks.",
		);
	}
	if (!state.ports.http) {
		throw new QuickCHRError(
			"NETWORK_UNAVAILABLE",
			`"${state.name}" has no HTTP port forward, so quickchr cannot reach its REST API to create the managed login. ` +
			"Recreate the machine without excluding the http port.",
		);
	}
	if (!state.ports.ssh) {
		throw new QuickCHRError(
			"NETWORK_UNAVAILABLE",
			`"${state.name}" has no SSH port forward, so quickchr cannot verify a batch SSH login with the managed key. ` +
			"Recreate the machine without excluding the ssh port.",
		);
	}
}

/** Preconditions a post-boot package install inherits from provisioning (#24).
 *
 *  The same guard `start()` applies to provisioning and `setDeviceMode()` applies
 *  afterwards, moved to the third step that may run post-boot: without it a stopped
 *  machine fails inside SCP with a connection error, and a machine with no user-mode
 *  NIC has no localhost route to REST or SSH at all and never recovers.
 *
 *  Exported so the CLI can refuse before it announces an install that cannot
 *  happen; `installPackage()` checks again under the machine lock. */
export function assertPackageApplicable(state: MachineState): void {
	if (!isMachineRunning(state)) {
		throw new QuickCHRError(
			"MACHINE_STOPPED",
			`Packages are installed through the guest, so "${state.name}" has to be running. ` +
			`Start it with 'quickchr start ${shellQuote(state.name)}', then install packages.`,
		);
	}
	if (!hasUserModeNetwork(state.networks)) {
		throw new QuickCHRError(
			"NETWORK_UNAVAILABLE",
			`Packages are installed over localhost SSH and REST, which need a user-mode network interface — ` +
			`"${state.name}" has none, so quickchr cannot reach it. ` +
			"Recreate the machine with a user-mode NIC alongside its other networks.",
		);
	}
}

/** Refuse a package install whose activating reboot could not be observed.
 *
 *  REST has to answer *before* the reboot, so the connection drop the reboot
 *  causes can be attributed to the reboot. The budget is a parameter (not a
 *  constant) so unit tests can drive the timeout path without waiting out the
 *  production 30 s; `installPackage()` passes the default. */
export async function assertRestAnswering(
	httpPort: number,
	authHeader: string,
	machineName: string,
	budgetMs = 30_000,
): Promise<void> {
	if (!await waitForBoot(httpPort, budgetMs, authHeader)) {
		throw new QuickCHRError(
			"BOOT_TIMEOUT",
			`Machine "${machineName}" is running but its REST API did not answer on port ${httpPort} within ${Math.round(budgetMs / 1000)}s, ` +
			"so packages cannot be installed (the activating reboot goes over REST). " +
			"Check the guest's firewall and IP services.",
		);
	}
}

/** POST the activating reboot for a package install, confirm the guest went
 *  down, and wait for REST to come back.
 *
 *  A non-2xx from the reboot POST is an answer, not a race: the guest refused
 *  to reboot, so waiting would pass immediately (the machine never went down)
 *  and the install would be recorded as a success it was not. Only a transport
 *  error — the connection dropping — is the expected shape of a reboot taking
 *  effect, and even that is confirmed by the down-detection below rather than
 *  assumed: a spurious reset with the guest still up must not read as a reboot.
 *
 *  Down-detection polls until two requests in a row *fail* (refused, reset,
 *  timed out). Any status — 2xx, 401, even 500 — means the guest's network
 *  stack still answers. When the budget expires with REST still up, the reboot
 *  did not happen and the install must not be recorded.
 *
 *  The budgets are parameters so unit tests can drive the failure paths fast;
 *  `installPackage()` passes the production values. */
export async function rebootForPackageActivation(
	httpPort: number,
	authHeader: string,
	machineName: string,
	bootTimeoutMs: number,
	downBudgetMs = 30_000,
): Promise<void> {
	try {
		const { status, body } = await restPost(
			`http://127.0.0.1:${httpPort}/rest/system/reboot`,
			authHeader,
			{},
			5000,
		);
		// Auth first: 401/403 names the credentials, and the device-mode API
		// answers the same failure with the same code.
		if (status === 401 || status === 403) {
			throw new QuickCHRError(
				"PROCESS_FAILED",
				`Machine "${machineName}" refused the package-install reboot: HTTP ${status} — the request was not authorized. ` +
				"The packages were uploaded but were not activated; check the machine's credentials before retrying.",
			);
		}
		if (status < 200 || status >= 300) {
			throw new QuickCHRError(
				"REBOOT_FAILED",
				`Machine "${machineName}" refused the package-install reboot: HTTP ${status} — ${body.trim() || "(empty body)"}. ` +
				"The packages were uploaded but were not activated; check the guest before retrying.",
			);
		}
	} catch (e) {
		if (e instanceof QuickCHRError) throw e;
		// Transport error — the connection dropped, which is the expected shape
		// of a reboot taking effect. Confirmed below, not assumed.
	}

	const resourceUrl = `http://127.0.0.1:${httpPort}/rest/system/resource`;
	const downDeadline = Date.now() + downBudgetMs;
	// Two failed probes in a row, not one: a slow guest can drop or time out a
	// single request while still up, and reading that as the reboot lets
	// waitForBoot pass at once and record an install that never activated.
	// Any answer resets the count. A real reboot is down for far longer.
	let consecutiveFailures = 0;
	let wentDown = false;
	while (Date.now() < downDeadline) {
		try {
			await restGet(resourceUrl, authHeader, 3000);
			consecutiveFailures = 0;
		} catch {
			consecutiveFailures++;
			if (consecutiveFailures >= 2) {
				wentDown = true;
				break;
			}
		}
		await Bun.sleep(1000);
	}
	if (!wentDown) {
		throw new QuickCHRError(
			"REBOOT_FAILED",
			`Machine "${machineName}" did not go down after the package-install reboot was accepted — ` +
			`its REST API kept answering for ${Math.round(downBudgetMs / 1000)}s. ` +
			"The packages were uploaded but may not have activated; check the guest before retrying.",
		);
	}

	if (!await waitForBoot(httpPort, bootTimeoutMs, authHeader)) {
		throw new QuickCHRError(
			"BOOT_TIMEOUT",
			`Machine "${machineName}" did not come back up within ${Math.round(bootTimeoutMs / 1000)}s after the package-install reboot. ` +
			"The packages were uploaded; check the guest before retrying.",
		);
	}
}

/** Apply a device-mode change to a running CHR instance (may require hard power-cycle).
 *  Extracted from _provisionInstance so setDeviceMode() can reuse the same logic.
 *
 *  `authHeader` is the caller's, because the two callers genuinely differ and the
 *  difference is not cosmetic. During first-boot provisioning device-mode is step 2 and
 *  the user step is step 4, so factory `admin:` is the *only* credential that exists
 *  yet — `state.user` is already populated at that point but names an account nobody
 *  has created, so resolving it here would 401 the shipped path. Post-boot the reverse
 *  holds: a machine provisioned with `--disable-admin` answers 401 to factory admin,
 *  which is what made `quickchr set <name> --device-mode` fail on exactly the machines
 *  the route was written for. Same field, opposite answers, decided by the caller
 *  rather than guessed here. */
async function applyDeviceMode(
	instance: ChrInstance,
	machineState: MachineState,
	resolvedDeviceMode: ReturnType<typeof resolveDeviceModeOptions>,
	launchConfig: QemuLaunchConfig,
	log: ProgressLogger,
	authHeader: string,
): Promise<void> {
	const httpPort = toChrPorts(machineState.ports).http;
	// The power-cycled QEMU launches with the launch config's accelerator; the window
	// before the cut belongs to the VM running now, which may differ (#421 review).
	const accel = launchConfig.accel ?? await detectAccel(machineState.arch);
	const bootTimeout = defaultBootTimeout(machineState.arch, undefined, accel);
	const confirmWindowMs = deviceModeConfirmWindowMs(machineState.lastAccel ?? accel);
	await waitForDeviceModeApi(httpPort, 60_000, authHeader);
	log.status(`Applying device-mode (${formatDeviceModeSelection(resolvedDeviceMode)})...`);

	let alreadyActive = false;
	try {
		const beforeMode = await readDeviceMode(httpPort, authHeader);
		log.debug(`Device-mode before update: ${JSON.stringify(beforeMode)}`);
		alreadyActive = verifyDeviceMode(resolvedDeviceMode, beforeMode).ok;
		// Say what the power cycle is buying before spending it. `mode` moves as a
		// side-effect of enabling a feature — `--device-mode-enable container` resolves
		// `auto` to `rose` — and a change nobody asked for should at least be announced
		// (#176).
		for (const change of describeDeviceModeChange(resolvedDeviceMode, beforeMode)) {
			log.status(`  ${change}`);
		}
	} catch { /* CHR unexpectedly unreachable — proceed with update */ }

	if (alreadyActive) {
		log.status("  Device-mode already active; no power-cycle required.");
		return;
	}

	const maxAttempts = 5;
	let pendingUpdate: Promise<{ status: number; body: string }> | undefined;
	let requiresPowerCycle = false;

	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		const request = startDeviceModeUpdate(httpPort, resolvedDeviceMode, authHeader);
		// RouterOS blocks this connection while waiting for hard power-cycle confirmation.
		// We race it against `confirmWindowMs` (#421): if still pending then, RouterOS is
		// taken to be waiting for the power-cycle and we confirm by killing QEMU. If it
		// resolves sooner ("returned early"), RouterOS hasn't committed the pending
		// change yet — check state and retry.
		const outcome = await Promise.race([
			request
				.then((response) => ({ state: "resolved" as const, response }))
				.catch((error: unknown) => ({ state: "rejected" as const, error })),
			Bun.sleep(confirmWindowMs).then(() => ({ state: "pending" as const })),
		]);

		if (outcome.state === "rejected") {
			throw (outcome.error instanceof Error)
				? outcome.error
				: new QuickCHRError("PROCESS_FAILED", `Device-mode update request failed: ${String(outcome.error)}`);
		}

		if (outcome.state === "pending") {
			pendingUpdate = request;
			// Attach .catch immediately — ECONNRESET is expected when QEMU is killed
			// during the blocking power-cycle confirmation. Without this, the rejection
			// fires as "unhandled" while hardRebootMachine() is awaited.
			pendingUpdate.catch(() => {});
			requiresPowerCycle = true;
			log.debug("Device-mode update entered pending confirmation state");
			break;
		}

		log.debug(`Device-mode update response: HTTP ${outcome.response.status}`);

		// A rejection is an answer, not a race — say what RouterOS said and stop.
		// Retrying here used to cost five POSTs and ~33 s and then report a *mismatch*
		// (`bogus-feature: expected=yes, actual=(missing)`) while RouterOS had replied
		// `HTTP 400 — unknown parameter bogus-feature` on the first attempt. RouterOS
		// also counts device-mode update attempts (`attempt-count` on
		// `/system/device-mode`), so the retries spend a budget that is not ours to
		// spend. Only a 2xx that came back before activation is worth trying again.
		const { status, body } = outcome.response;
		if (status < 200 || status >= 300) {
			throw new QuickCHRError(
				"PROCESS_FAILED",
				`Device-mode update rejected by RouterOS: HTTP ${status} — ${body.trim() || "(empty body)"}`,
			);
		}

		await Bun.sleep(5000);

		let routerOsOffline = false;
		try {
			// Unauthenticated probe — just check if HTTP is up (webfig login page).
			await restGet(`http://127.0.0.1:${httpPort}/`, "", 2000);
		} catch {
			routerOsOffline = true;
		}

		if (routerOsOffline) {
			log.debug("Device-mode accepted — waiting for RouterOS internal reboot");
			const rebooted = await instance.waitForBoot(bootTimeout);
			if (!rebooted) {
				throw new QuickCHRError("BOOT_TIMEOUT", "RouterOS device-mode internal reboot timed out");
			}
			await waitForDeviceModeApi(httpPort, bootTimeout, authHeader);
		}

		const actualNow = await readDeviceMode(httpPort, authHeader);
		log.debug(`Device-mode after update attempt ${attempt}: ${JSON.stringify(actualNow)}`);
		const immediateVerification = verifyDeviceMode(resolvedDeviceMode, actualNow);
		if (immediateVerification.ok) {
			log.status("  Device-mode already active; no power-cycle required.");
			return;
		}

		if (attempt === maxAttempts) {
			throw new QuickCHRError(
				"PROCESS_FAILED",
				`Device-mode update did not activate after ${maxAttempts} attempts; last mismatch: ${immediateVerification.mismatches.join("; ")}`,
			);
		}

		log.warn(`Device-mode update returned early without activation (attempt ${attempt}/${maxAttempts}); retrying...`);
		await Bun.sleep(2000);
	}

	if (requiresPowerCycle) {
		// The replacement QEMU launches under `accel`; hardRebootMachine() records it with
		// the new pid once that spawn succeeds.
		const rebootMethod = await hardRebootMachine(machineState, launchConfig, accel, log);
		log.status(`  Device-mode power-cycled via ${rebootMethod === "monitor" ? "QEMU monitor quit" : "process terminate"}`);

		const rebooted = await waitForBootWithProgress(instance, bootTimeout, log, "  Waiting for CHR to reboot after device-mode power-cycle...");
		if (!rebooted) {
			throw new QuickCHRError(
				"BOOT_TIMEOUT",
				`Device-mode activation reboot did not come back within ${bootTimeout / 1000}s`,
			);
		}
		recordPowerCycleBootMs(machineState);
		await waitForDeviceModeApi(httpPort, bootTimeout, authHeader);
	}

	const actual = await readDeviceMode(httpPort, authHeader);
	log.debug(`Device-mode post-reboot: ${JSON.stringify(actual)}`);
	const verification = verifyDeviceMode(resolvedDeviceMode, actual);
	if (!verification.ok) {
		throw new QuickCHRError(
			"PROCESS_FAILED",
			`Device-mode verification failed after hard reboot: ${verification.mismatches.join("; ")}`,
		);
	}
	log.status(`  Device-mode verified: ${formatDeviceModeSelection(resolvedDeviceMode)}`);
}

/** How long a creation waits for another to finish choosing its port block. The
 *  critical section is a handful of loopback connect probes, so this is headroom for a
 *  busy host, not an expected wait. */
const ALLOCATION_LOCK_WAIT_MS = 60_000;

/** A requested `portBase` must leave room for the whole block, the reserved +6..+8 and
 *  +9 included. 0 or absent means "allocate one". Saved machines are not re-checked. */
function assertPortBaseInRange(portBase: number | undefined): void {
	if (portBase === undefined || portBase === 0) return;
	const max = 65536 - PORTS_PER_BLOCK;
	if (!Number.isInteger(portBase) || portBase < 1 || portBase > max) {
		throw new QuickCHRError(
			"INVALID_ARGUMENT",
			`portBase must be a whole number from 1 to ${max} so its ${PORTS_PER_BLOCK}-port block fits below 65536, got ${portBase}. Omit it to have one allocated.`,
		);
	}
}

/** An explicit `portBase` is the caller's choice and is never moved: one that overlaps
 *  another machine's block — persisted or still being created — is a `PORT_CONFLICT`
 *  here rather than a `SPAWN_FAILED` from QEMU's bind later. */
function assertPortBaseFree(
	portBase: number,
	name: string,
	machines: MachineState[],
	reserved: Array<{ name: string; portBase: number; extraPortBases?: number[] | undefined }>,
): void {
	const others = [...machines.filter((m) => m.name !== name), ...reserved];
	for (const other of others) {
		const clash = blockBasesOf(other).find((base) => Math.abs(base - portBase) < PORTS_PER_BLOCK);
		if (clash === undefined) continue;
		throw new QuickCHRError(
			"PORT_CONFLICT",
			`portBase ${portBase} overlaps machine "${other.name}" (port block ${clash}) — each machine takes a block of ${PORTS_PER_BLOCK} ports. Pick a base at least ${PORTS_PER_BLOCK} away, or omit portBase to have one allocated.`,
		);
	}
}

/** Choose a new machine's port block and NIC MACs, avoiding every persisted machine
 *  and every creation still in flight. Choosing is not claiming: only
 *  `claimNewMachine()` makes the result safe from a concurrent creation. */
async function pickNewMachineResources(
	name: string,
	opts: StartOptions,
): Promise<{ portBase: number; extraPortBases: number[]; ports: Record<string, PortMapping>; networks: NetworkConfig[]; receivePorts: ReceivePort[] }> {
	// Reservations before machine.json: a creation saves its machine.json before it
	// releases its reservation, so reading in this order cannot miss it in both places.
	const reserved = listReservations(name);
	const machines = loadAllMachines();
	assertPortBaseInRange(opts.portBase);
	if (opts.portBase) assertPortBaseFree(opts.portBase, name, machines, reserved);
	const receivePorts = (opts.receivePorts ?? []).map(normalizeReceivePort);
	const others: ReceiveCheckMachine[] = [...reservationsAsMachines(reserved), ...machines].filter((m) => m.name !== name);
	const held = hostsHeldBy(others);
	// Receive slots and stopped machines' forwards are reservations nothing listens on,
	// so the block probe cannot see them; this machine's own receive slots may not land
	// in its block either.
	const reservedHosts = new Set(held.keys());
	for (const r of receivePorts) reservedHosts.add(r.port);
	const usedBases = [...getUsedPortBases(), ...reserved.flatMap(blockBasesOf)];
	const { portBase, extraPortBases } = await findAvailablePortBlocks({
		usedBases,
		excludePorts: opts.excludePorts,
		extraPorts: opts.extraPorts,
		reservedHosts,
		portBase: opts.portBase || undefined,
	});
	validateExplicitExtraPorts(opts.extraPorts, portBase, opts.excludePorts, others, name, extraPortBases);
	const ports = buildPortMappings(portBase, opts.excludePorts, opts.extraPorts, extraPortBases);
	// Every offset of every block, mapped or not (an unmapped one is an auto extra's slot,
	// or QEMU's IPC socket on Windows), plus any explicit forward outside them.
	const ownHosts = new Map<number, string>();
	for (const base of [portBase, ...extraPortBases]) {
		for (let i = 0; i < PORTS_PER_BLOCK; i++) ownHosts.set(base + i, `port block ${base} offset +${i}`);
	}
	for (const p of Object.values(ports)) ownHosts.set(p.host, `"${p.name}"`);
	for (const [host, label] of ownHosts) {
		const owner = held.get(host);
		if (owner) {
			throw new QuickCHRError(
				"PORT_CONFLICT",
				`Port ${host} (${label}) is already used by ${owner}.${opts.portBase ? " Pick another portBase, or omit it to have one allocated." : ""}`,
			);
		}
	}

	const usedMacs = getUsedMacs();
	for (const r of reserved) for (const mac of r.macs) usedMacs.add(mac);
	const networks = assignMacs(name, resolveStartNetworks(opts.networks, opts.network), usedMacs);
	// Before anything is persisted (#338): add() records the option and start() would only
	// find the problem at launch.
	assertCaptureDirsOutside(networks, getDataDir());
	if (receivePorts.length > 0) {
		assertReceiveReachable(networks, name);
		validateReceivePorts(receivePorts, name, ports, [], others, portBase, extraPortBases);
	}
	return { portBase, extraPortBases, ports, networks, receivePorts };
}

/** Every host port the given machines hold — each whole port block (an unmapped offset
 *  is an auto extra's slot, or QEMU's IPC socket on Windows), forwards and receive
 *  slots — with a label naming the owner. A new machine's auto extras run past its own
 *  block from the fifth on, so the allocator checks them against this too (#303 review). */
function hostsHeldBy(machines: ReceiveCheckMachine[]): Map<number, string> {
	const held = new Map<number, string>();
	for (const m of machines) {
		for (const base of blockBasesOf(m)) {
			for (let i = 0; i < PORTS_PER_BLOCK; i++) held.set(base + i, `machine "${m.name}" (port block ${base} offset +${i})`);
		}
		for (const p of Object.values(m.ports ?? {})) held.set(p.host, `machine "${m.name}" (forward "${p.name}")`);
		for (const r of m.receivePorts ?? []) held.set(r.port, `machine "${m.name}" (receive "${r.name}")`);
	}
	return held;
}

/** In-flight creations as far as the port checks are concerned (#299): their block,
 *  every forward host they resolved, and their receive slots. */
function reservationsAsMachines(reserved: ReturnType<typeof listReservations>): ReceiveCheckMachine[] {
	return reserved.map((r) => ({
		name: r.name,
		portBase: r.portBase,
		extraPortBases: r.extraPortBases,
		ports: Object.fromEntries((r.hosts ?? []).map((host, i) => [`pending-${i}`, { name: `pending-${i}`, host, guest: 0, proto: "tcp" as const }])),
		receivePorts: (r.receivePorts ?? []).map((port) => ({ name: "pending", port, proto: "udp" as const })),
	}));
}

/** Receive slots ride the user-mode gateway; on any other NIC there is no `10.0.2.2`.
 *  The user NIC has to be ether1 (`networks[0]`): RouterOS adds a DHCP client only
 *  there, so on ether2 the guest has no `10.0.2.x` address to send from (#303 review). */
function assertReceiveReachable(networks: NetworkConfig[], name: string): void {
	if (!hasUserModeNetwork(networks)) {
		throw new QuickCHRError(
			"INVALID_RECEIVE_SPEC",
			`Machine "${name}" has no user-mode NIC, so it has no 10.0.2.2 gateway to receive through. Add one (--add-network user, first) or send to the host over the machine's other network.`,
		);
	}
	if (networks[0]?.specifier !== "user") {
		throw new QuickCHRError(
			"INVALID_RECEIVE_SPEC",
			`Machine "${name}" has its user-mode NIC after "${networks[0]?.specifier}", not as ether1. RouterOS adds a DHCP client only on ether1, so the guest has no 10.0.2.x address and cannot reach the 10.0.2.2 gateway. List "user" first.`,
		);
	}
}

/** The other machines and in-flight creations a receive change is checked against.
 *  Reservations first, for the reason given in `pickNewMachineResources()`. */
function receiveCheckMachines(name: string): ReceiveCheckMachine[] {
	const reserved = listReservations(name);
	return [...reservationsAsMachines(reserved), ...loadAllMachines()];
}

/** Apply a receive-slot change to an existing machine as one step (#299): removals
 *  and additions are validated together and saved once, so a refused change leaves the
 *  record untouched. No QEMU change: valid on a running or stopped machine. Holds the
 *  machine lock, then the allocation lock so the cross-machine check cannot race a
 *  creation or another machine's change. Returns the machine's slots afterwards. */
async function changeReceivePorts(
	state: MachineState,
	change: { add?: Array<ReceivePort | string> | undefined; remove?: string[] | undefined },
	guard?: (current: MachineState) => void,
): Promise<ReceivePort[]> {
	return (await changeReceivePortsDetailed(state, change, guard)).after;
}

/** {@link changeReceivePorts}, also returning the slots the locked record held before
 *  the change — the only trustworthy "before", since the handle's may be stale. Exported
 *  for the CLI's removal report; not part of the package API. */
export async function changeReceivePortsDetailed(
	state: MachineState,
	change: { add?: Array<ReceivePort | string> | undefined; remove?: string[] | undefined },
	/** Runs on the locked, re-read record before anything is saved; a throw saves nothing. */
	guard?: (current: MachineState) => void,
): Promise<{ before: ReceivePort[]; after: ReceivePort[] }> {
	const add = (change.add ?? []).map(normalizeReceivePort);
	const remove = change.remove ?? [];
	if (add.length === 0 && remove.length === 0) return { before: state.receivePorts ?? [], after: state.receivePorts ?? [] };
	// withMachineLock checks this handle still names the same machine (createdAt) before
	// it refreshes the handle — so nothing here may refresh it first.
	return withMachineLock(state, "receive", async () => {
		if (add.length > 0) assertReceiveReachable(state.networks, state.name);
		ensureDir(getDataDir());
		const allocation = await acquireLock(allocationLockPath(), "allocate", {
			waitMs: ALLOCATION_LOCK_WAIT_MS,
			subject: "The port allocator",
		});
		try {
			// Re-read after the allocation-lock wait and change only `receivePorts`, so a
			// field another writer saved meanwhile is kept, not overwritten from this
			// handle's snapshot (#303 review).
			const current = loadMachine(state.name) ?? state;
			guard?.(current);
			const before = current.receivePorts ?? [];
			const next = planReceiveChange(current, add, remove, receiveCheckMachines(state.name));
			if (JSON.stringify(next) !== JSON.stringify(before)) {
				const receivePorts = next.length > 0 ? next : undefined;
				// Save first: a failed save must not leave the handle reporting a change
				// that is not on disk.
				saveMachine({ ...current, receivePorts });
				state.receivePorts = receivePorts;
			}
			return { before, after: next };
		} finally {
			allocation.release();
		}
	});
}

/** Choose a new machine's resources and take its machine lock with them recorded in
 *  it, all while holding the data-dir allocation lock (#140).
 *
 *  Without this, two concurrent creations both read the same machine list, both probe
 *  the same free ports, and both pick the same block; one QEMU then fails its
 *  `hostfwd` bind. Nothing persists the choice until `saveMachine()`, which for
 *  `start()` is after the download and the spawn, so the choice itself has to be
 *  visible: the machine lock carries it as a reservation, `listReservations()` reads
 *  it, and it ends when the lock is released — by which time `machine.json` holds it,
 *  or the creation failed and there is nothing left to hold. A crashed creator's
 *  reservation dies with its pid.
 *
 *  The machine lock is fail-fast. A live holder is another create of the same name. */
export async function claimNewMachine(
	name: string,
	op: Extract<LockOperation, "add" | "start" | "foreground">,
	opts: StartOptions,
): Promise<{ lock: HeldLock; portBase: number; extraPortBases: number[]; ports: Record<string, PortMapping>; networks: NetworkConfig[]; receivePorts: ReceivePort[] }> {
	ensureDir(getDataDir());
	const allocation = await acquireLock(allocationLockPath(), "allocate", {
		waitMs: ALLOCATION_LOCK_WAIT_MS,
		subject: "The port allocator",
	});
	try {
		// Under the allocation lock, which every create holds while it makes its directory:
		// another process may have created this name in another spelling since the caller
		// resolved it (#417). Names are case-insensitive, so that is this machine.
		const variant = listMachineNames().find((n) => n !== name && n.toLowerCase() === name.toLowerCase());
		if (variant !== undefined) {
			throw new QuickCHRError(
				"MACHINE_EXISTS",
				`Machine "${name}" already exists as "${variant}" — machine names are case-insensitive.`,
				`Use 'quickchr start ${shellQuote(variant)}' to start it, or pick another name.`,
			);
		}
		const picked = await pickNewMachineResources(name, opts);
		const machineDir = getMachineDir(name);
		const lockOpts = {
			...machineLockOptions(name, machineDir),
			reserve: {
				portBase: picked.portBase,
				...(picked.extraPortBases.length > 0 ? { extraPortBases: picked.extraPortBases } : {}),
				macs: picked.networks.flatMap((n) => (n.mac ? [n.mac] : [])),
				hosts: Object.values(picked.ports).map((p) => p.host),
				...(picked.receivePorts.length > 0 ? { receivePorts: picked.receivePorts.map((r) => r.port) } : {}),
			},
		};
		// The lock lives in the directory, so the directory comes first. A refusal here
		// means a live holder owns the directory — a create of the same name, or a
		// remove — and it, not this call, cleans it up. A remove renames the directory
		// away in one step; if that lands between the two lines, make a fresh one.
		let lock: HeldLock | undefined;
		for (let tries = 0; !lock; tries++) {
			ensureDir(machineDir);
			try {
				lock = acquireLockNow(machineLockPath(machineDir), op, lockOpts);
			} catch (e) {
				if (!(e instanceof QuickCHRError && e.code === "MACHINE_NOT_FOUND") || tries >= 2) throw e;
			}
		}
		// Another create of this name may have finished between the caller's existence
		// check and this lock.
		if (existsSync(join(machineDir, "machine.json"))) {
			lock.release();
			throw new QuickCHRError("MACHINE_EXISTS", `Machine "${name}" was created by another process while this one was starting.`);
		}
		return { lock, ...picked };
	} finally {
		allocation.release();
	}
}

/**
 * Main entry point for managing MikroTik CHR virtual machines via QEMU.
 *
 * All methods are static — there is no instance state on the class itself.
 * Use {@link QuickCHR.start} to create and boot a CHR, which returns a
 * {@link ChrInstance} runtime handle for interacting with it.
 *
 * @example
 * ```ts
 * const chr = await QuickCHR.start({ channel: "stable", arch: "arm64" });
 * const info = await chr.rest("/system/resource");
 * await chr.remove();
 * ```
 */
// biome-ignore lint/complexity/noStaticOnlyClass: QuickCHR is the public API — class provides a clear namespace for consumers
export class QuickCHR {
	/** Create a new CHR machine (download image, allocate ports, write config) without starting it.
	 *  Provisioning options (packages, deviceMode, user, disableAdmin) are stored in machine.json
	 *  and applied automatically on the first subsequent start(). Disk options (`bootSize`,
	 *  `extraDisks`) are materialized immediately and require `qemu-img` on the host. */
	static async add(opts: StartOptions = {}): Promise<MachineState> {
		opts = normalizeStartOptions(opts);
		// add() always creates, so the full name rules apply before any I/O.
		if (opts.name !== undefined) assertValidResourceName(opts.name, "machine");
		// Names are case-insensitive (#417): on macOS and Windows `add lab` with a saved `Lab`
		// would otherwise create into Lab's own directory. Before any I/O, like the check
		// above; the exact-spelling clash is refused further down, after orphan handling.
		if (opts.name !== undefined) {
			const onDisk = resolveMachineName(opts.name);
			if (onDisk !== opts.name) {
				throw new QuickCHRError(
					"MACHINE_EXISTS",
					`Machine "${opts.name}" already exists as "${onDisk}" — machine names are case-insensitive.`,
					`Use 'quickchr start ${shellQuote(onDisk)}' to start it, or pick another name.`,
				);
			}
		}
		// A saved machine whose every boot would be refused is no machine (#344). Before
		// the channel lookup, so the refusal needs no network and writes nothing.
		assertNoMcastOnWindows(resolveStartNetworks(opts.networks, opts.network));

		// One logger for the whole call: a caller that passes onProgress gets every line
		// there and nothing on stdout (#290).
		const logger = createLogger(opts.onProgress);
		warnVersionWithChannel(opts, logger);
		let version: string;
		if (opts.version) {
			if (!isValidVersion(opts.version)) {
				throw new QuickCHRError("INVALID_VERSION", `Invalid version: ${opts.version}`);
			}
			version = opts.version;
		} else {
			const channel = opts.channel ?? "stable";
			version = await resolveVersion(channel);
		}

		const arch: Arch = resolveArch(opts.arch);
		assertRouterOs6Arch(version, arch);
		const resolvedDeviceMode = resolveDeviceModeOptions(opts.deviceMode);
		const hasDeviceModeProvisioning = shouldApplyDeviceMode(resolvedDeviceMode);
		// The first-boot DHCP plan (#258): recorded on the NICs, applied at first boot.
		const dhcpPlanned = dhcpPlanApplies(opts, version, logger);
		// Static addresses (#448) are always asked for, never automatic: a version that
		// takes no provisioning refuses them below rather than dropping them.
		const addressesPlanned = hasStaticAddressPlan(resolveStartNetworks(opts.networks, opts.network));
		const mutations = {
			installAllPackages: opts.installAllPackages,
			packages: opts.packages,
			hasDeviceModeProvisioning,
			user: opts.user,
			disableAdmin: opts.disableAdmin,
			license: opts.license,
			secureLogin: opts.secureLogin,
			dhcpClients: dhcpPlanned,
			staticAddresses: addressesPlanned,
		};
		// Version refusals before host checks: a request that can never succeed should
		// say why, not first ask for QEMU to be installed.
		if (hasProvisioningMutations(mutations)) {
			assertStaticAddressesSupported(version, addressesPlanned, describeProvisioningOperation(mutations));
			assertProvisioningSupportedVersion(version, describeProvisioningOperation(mutations));
			// Provisioning runs at first boot over the user NIC's forwards. A machine saved
			// without one could never apply it, and a later start cannot add the NIC: it
			// boots the stored topology. Refuse now, as a fresh start() does.
			assertProvisioningReachable(resolveStartNetworks(opts.networks, opts.network), opts.name);
		}
		// Before QEMU checks and the image: a refusal shouldn't wait on a download (#338).
		assertCaptureDirsOutside(resolveStartNetworks(opts.networks, opts.network), getDataDir());
		// Again after the channel lookup (#344 review): a named link can become mcast in a
		// shared registry while that lookup runs. The early check keeps the common refusal
		// free of network I/O; this one closes the window before anything is written.
		assertNoMcastOnWindows(resolveStartNetworks(opts.networks, opts.network));
		requireQemu(arch);
		if (arch === "arm64") requireFirmware();
		const diskOpts = normalizeDiskOptions(opts.bootSize, opts.extraDisks, opts.bootDiskFormat);
		// New machines get fixed PCI slots (#257). Before storage admission, which can
		// evict cached images to make room for a create that would then be refused.
		assertStartOptionsFitPciLayout(opts);
		if (opts.license !== undefined) warnLicenseIntent(opts.license, logger);

		const existingNames = listMachineNames();
		const name = opts.name ?? generateMachineName(version, arch, existingNames);
		if (existingNames.includes(name)) {
			// A directory with no readable machine.json is a half-created machine, not a
			// machine — `list` cannot show it and `start` cannot boot it, so saying
			// "already exists" sends the user looking for something that is not there (#155).
			throw isOrphanMachineDir(name)
				? new QuickCHRError(
					"MACHINE_EXISTS",
					`Machine "${name}" has a leftover directory with no readable machine.json — a create that did not finish. Clear it with 'quickchr remove ${name}', then retry.`,
				)
				: new QuickCHRError("MACHINE_EXISTS", `Machine "${name}" already exists. Use 'quickchr start ${name}' to start it.`);
		}

		const machineDir = getMachineDir(name);
		// Held until machine.json is saved: it reserves the boot disk's bytes and pins the
		// image against a concurrent eviction (storage-lease.ts).
		const storageLease = admitStorage(
			`prepare CHR ${name}`,
			estimateMachineCreation({ version, arch, packages: !!(opts.installAllPackages || opts.packages?.length) }),
		);
		let claimed: Awaited<ReturnType<typeof claimNewMachine>>;
		try {
			claimed = await claimNewMachine(name, "add", opts);
		} catch (err) {
			storageLease.release();
			throw err;
		}
		const { lock, portBase, extraPortBases, ports, receivePorts } = claimed;
		const networks = dhcpPlanned ? claimed.networks : withoutDhcpPlan(claimed.networks);
		try {
			const cachedImg = await ensureCachedImage(version, arch, undefined, logger);
			const diskArtifacts = await ensureConfiguredDisks(
				machineDir,
				diskOpts.bootSize,
				diskOpts.extraDisks,
				diskOpts.bootDiskFormat,
				{ booted: false, factoryImage: async () => cachedImg },
			);

			const state: MachineState = {
				name,
				version,
				arch,
				cpu: opts.cpu ?? 1,
				mem: defaultMem(arch, opts.mem),
				networks,
				ports,
				packages: opts.packages ?? [],
				installAllPackages: opts.installAllPackages,
				deviceMode: opts.deviceMode,
				user: opts.user,
				disableAdmin: opts.disableAdmin,
				secureLogin: opts.secureLogin,
				identity: opts.identity,
				license: opts.license === undefined ? undefined : licenseLevelOf(opts.license),
				portBase,
				extraPortBases: extraPortBases.length > 0 ? extraPortBases : undefined,
				excludePorts: opts.excludePorts ?? [],
				extraPorts: opts.extraPorts ?? [],
				receivePorts: receivePorts.length > 0 ? receivePorts : undefined,
				bootSize: diskOpts.bootSize,
				extraDisks: diskOpts.extraDisks,
				bootDiskFormat: diskArtifacts.bootDisk.format,
				qemuArgs: opts.qemuArgs?.length ? [...opts.qemuArgs] : undefined,
				pciLayout: PCI_LAYOUT_VERSION,
				nicOptionRom: false,
				createdAt: new Date().toISOString(),
				status: "stopped",
				machineDir,
			};
			// Last look before the record exists (#344 review): the image download is a
			// long window for a shared registry to change. Inside the try, so a refusal
			// here removes the directory like any failed create.
			assertNoMcastOnWindows(state.networks);
			saveMachine(state);
			return state;
		} catch (err) {
			// A failed create must leave nothing behind: the directory exists from this
			// call's ensureDir(), and without readable state it is invisible to `list`
			// and unremovable by `remove` while still blocking re-add (#155).
			//
			// The test is "no *readable* machine.json", not "no machine.json" — a
			// saveMachine() that died mid-write (disk full) leaves a truncated file, and
			// a file-exists check would take that for a finished machine and strand the
			// directory it was supposed to clean up. Nothing runs after saveMachine()
			// but `return state`, so a readable file here means the create succeeded.
			if (isOrphanMachineDir(name)) {
				try { removeState(name); } catch { /* best effort */ }
			}
			throw err;
		} finally {
			lock.release();
			storageLease.release();
		}
	}

	/**
	 * Start a new or existing CHR instance.
	 *
	 * The returned {@link ChrInstance} is REST-ready: all provisioning (packages, license,
	 * device-mode, user) has completed before this promise resolves. Three exceptions:
	 * `wait: false` resolves once QEMU is running and leaves readiness to the caller,
	 * `frozen: true` additionally holds the guest at reset for `continue()`, and
	 * a RouterOS 6 guest (boot-only, no REST) is ready when its native API answers a login.
	 * Callers do not need to call {@link ChrInstance.waitForBoot} again unless they have
	 * stopped and restarted the instance manually. Disk options (`bootSize`, `extraDisks`)
	 * apply when creating a new machine and require `qemu-img` on the host.
	 */
	static async start(opts: StartOptions = {}): Promise<ChrInstance> {
		opts = normalizeStartOptions(opts);
		// Cheap guard before any I/O: a name that reads as a flag is always a mistake.
		// The full charset rules are applied below, but only when this call creates the
		// machine — a machine named under the older, looser rules must still start.
		if (opts.name?.startsWith("-")) {
			throw new QuickCHRError("INVALID_NAME", `Invalid machine name "${opts.name}" — names cannot start with "-" (it would be read as a flag)`);
		}
		// Names are case-insensitive (#417): `start lab` with a saved `Lab` is that machine,
		// on every OS. Resolved once, here, so every check below — the existing-machine
		// lookup, the new-machine checks, socket membership — sees the on-disk spelling.
		// Before, the new-machine checks ran against a machine that already existed.
		if (opts.name !== undefined) opts = { ...opts, name: resolveMachineName(opts.name) };

		assertStartFlagsCompatible(opts);

		const logger = createLogger(opts.onProgress);

		// Before any download or disk work: a named socket whose two ends are already
		// taken cannot carry this machine, and #156's rule is that a start that cannot
		// succeed should not first fetch 43 MB.
		assertNamedSocketsHaveRoom(opts, logger);

		const requestedDeviceMode = opts.deviceMode;
		const resolvedDeviceMode = resolveDeviceModeOptions(requestedDeviceMode);
		for (const warning of resolvedDeviceMode.warnings) {
			logger.warn(`Device-mode: ${warning}`);
		}
		const hasDeviceModeProvisioning = shouldApplyDeviceMode(resolvedDeviceMode);

		// An existing machine boots its recorded version, so resolving a channel for
		// it is only a network round trip that can hang or fail offline. Looked up by
		// listed name only: a new name is validated below before it touches the disk.
		const existingNames = listMachineNames();
		const existingByName = opts.name && existingNames.includes(opts.name) ? loadMachine(opts.name) : undefined;

		// A new machine's NICs are known before its version: refuse a start that could
		// never reach the guest before a channel lookup or download (#268). Provisioning
		// always waits for the boot, so it needs the user NIC either way.
		if (!existingByName) {
			const requestedNetworks = resolveStartNetworks(opts.networks, opts.network);
			assertCaptureDirsOutside(requestedNetworks, getDataDir());
			assertNoMcastOnWindows(requestedNetworks);
			const wantsProvisioning = hasProvisioningMutations({
				installAllPackages: opts.installAllPackages,
				packages: opts.packages,
				hasDeviceModeProvisioning,
				user: opts.user,
				disableAdmin: opts.disableAdmin,
				license: opts.license,
				secureLogin: opts.secureLogin,
				staticAddresses: hasStaticAddressPlan(requestedNetworks),
			});
			if (wantsProvisioning) assertProvisioningReachable(requestedNetworks, opts.name);
			else assertBootWaitReachable(requestedNetworks, startWaitsForBoot(opts), opts.name, "start", NEW_MACHINE_NO_USER_NIC_HINT);
			// Provisioning boots in the background and waits even under --fg, so it counts.
			assertUserNicFirstForWait(requestedNetworks, startWaitsForBoot(opts) || wantsProvisioning);
		}

		// Resolve version
		warnVersionWithChannel(opts, logger);
		let version: string;
		if (opts.version) {
			if ((CHANNELS as readonly string[]).includes(opts.version)) {
				logger.warn(
					`'${opts.version}' is a channel name, not a version — passed as 'version' but resolved as a channel. Use 'channel: "${opts.version}"' instead to make this explicit.`,
				);
				version = await resolveVersion(opts.version as Channel);
			} else if (!isValidVersion(opts.version)) {
				throw new QuickCHRError("INVALID_VERSION", `Invalid version: ${opts.version}`);
			} else {
				version = opts.version;
			}
		} else if (existingByName) {
			version = existingByName.version;
		} else {
			const channel = opts.channel ?? "stable";
			version = await resolveVersion(channel);
		}
		// Again after any channel lookup (`channel`, or a channel name passed as `version`),
		// as add() does (#344 review): a named link can turn mcast in a shared registry
		// meanwhile, and this is before storage admission, the image and the library's dry
		// run. A saved machine is left to the launch-time refusal.
		if (!existingByName) assertNoMcastOnWindows(resolveStartNetworks(opts.networks, opts.network));

		// A new machine's first-boot DHCP plan (#258), once the version is known. An existing
		// machine boots its stored NICs, and their plan is read back as pending provisioning.
		const dhcpPlanned = !existingByName && dhcpPlanApplies(opts, version, logger);
		// Static addresses (#448): always explicit, so refused (never dropped) below on a
		// version that takes no provisioning.
		const addressesPlanned = !existingByName && hasStaticAddressPlan(resolveStartNetworks(opts.networks, opts.network));
		const mutations = {
			installAllPackages: opts.installAllPackages,
			packages: opts.packages,
			hasDeviceModeProvisioning,
			user: opts.user,
			disableAdmin: opts.disableAdmin,
			license: opts.license,
			secureLogin: opts.secureLogin,
			dhcpClients: dhcpPlanned,
			staticAddresses: addressesPlanned,
		};
		if (hasProvisioningMutations(mutations)) {
			const nicPlan = { dhcp: dhcpPlanned, addresses: addressesPlanned };
			assertStaticAddressesSupported(version, addressesPlanned, describeProvisioningOperation(mutations));
			assertProvisioningSupportedVersion(version, describeProvisioningOperation(mutations));
			assertWaitAllowsProvisioning(opts, describeProvisioningOperation(mutations), undefined, nicPlan);
			assertFrozenAllowsProvisioning(opts, describeProvisioningOperation(mutations), undefined, nicPlan);
		}

		// Resolve architecture
		const arch: Arch = resolveArch(opts.arch);
		// Host prerequisites are checked just before each launch below, after every
		// refusal: a request that cannot succeed says why before asking for QEMU.
		const requireHostFor = (target: Arch) => {
			requireQemu(target);
			if (target === "arm64") requireFirmware();
		};

		// Resolve name
		const name = opts.name ?? generateMachineName(version, arch, existingNames);
		// Only a *new* name has to satisfy the current rules — see the guard at the top.
		if (!existingNames.includes(name)) assertValidResourceName(name, "machine");

		// Check if machine already exists
		const existing = existingByName ?? loadMachine(name);
		if (existing) {
			assertNicPropertiesUnchanged(opts.networks, existing.networks, existing.name);
			// Both paths below re-launch a guest quickchr did not just create, so neither
			// can run provisioning. Refuse before either of them: dropping the options in
			// silence is what #176 removes, and the running-machine path is the quieter of
			// the two — it returns a handle without so much as a boot.
			const request = {
				installAllPackages: opts.installAllPackages,
				packages: opts.packages,
				deviceMode: opts.deviceMode,
				user: opts.user,
				disableAdmin: opts.disableAdmin,
				license: withRecordedLicenseLevel(opts.license, existing.license),
				secureLogin: opts.secureLogin,
			};
			// Version before window: on a version that can never be provisioned, the
			// window refusal's `quickchr clean` route leads to a second refusal (#182).
			if (hasProvisioningRequest(request)) {
				assertProvisioningSupportedVersion(existing.version, describeProvisioningOperation({
					...request,
					hasDeviceModeProvisioning: shouldApplyDeviceMode(resolveDeviceModeOptions(request.deviceMode)),
				}));
			}
			const satisfied = assertProvisioningWindow(existing, request);
			for (const ask of satisfied) {
				(logger ?? createLogger()).status(`${ask.description} is already applied — nothing to do.`);
			}
			// A dry run never launches: preview the receive change without saving it.
			if (opts.dryRun) {
				// A real start would launch a stopped machine, and refuse a record its PCI
				// layout can't hold (#257); a running one is returned as it is. A first boot
				// is refused the same way the real one would be (#258 review).
				if (!isMachineRunning(existing)) {
					assertMachineFitsPciLayout(existing);
					if (isProvisioningWindowOpen(existing)) checkedFirstBootProvisioning(existing, opts);
				}
				const wantsReceive = (opts.receivePorts?.length ?? 0) > 0;
				if (wantsReceive) assertReceiveReachable(existing.networks, existing.name);
				const receivePorts = wantsReceive
					? planReceiveChange(existing, (opts.receivePorts ?? []).map(normalizeReceivePort), [], receiveCheckMachines(existing.name))
					: existing.receivePorts;
				return createInstance({ ...existing, receivePorts });
			}
			// A stopped machine's launch refusals come before the receive change is saved:
			// a refused start must leave machine.json as it was (#258 review).
			const refuseLaunch = (m: MachineState) => {
				if (isMachineRunning(m)) return;
				if (isProvisioningWindowOpen(m)) checkedFirstBootProvisioning(m, opts);
				assertBootWaitReachable(m.networks, startWaitsForBoot(opts), m.name, "start", EXISTING_MACHINE_NO_USER_NIC_HINT);
			};
			refuseLaunch(existing);
			// Receive slots are not provisioning — no guest I/O, no QEMU change — so an
			// existing machine takes them now instead of refusing them (#299).
			if ((opts.receivePorts?.length ?? 0) > 0) {
				// This start goes on to launch a stopped machine, so a record its PCI layout
				// can't hold is refused before the receive change is saved (#257) — and the
				// launch refusals again, against the record re-read under the lock (a
				// concurrent clean may have reopened the provisioning window).
				// The window as this start saw it, kept before the save can touch `existing`:
				// a reset in between is refused here, before the slot is saved (#447 review).
				const sawWindowOpen = isProvisioningWindowOpen(existing);
				const sawNicList = nicListKey(existing.networks);
				await changeReceivePorts(existing, { add: opts.receivePorts }, (current) => {
					// Running or not: a machine another start booted from a changed NIC list is
					// not the one this start checked restated NIC options against (#453 review).
					refuseChangedNetworks(sawNicList, current);
					if (!isMachineRunning(current)) {
						assertMachineFitsPciLayout(current);
						refuseReopenedWindow(sawWindowOpen, current);
					}
					refuseLaunch(current);
				});
			}
			// One still in its startup check may be stopped by the start that launched it, so
			// go on to the lock: it refuses while that start runs (#480).
			if (isMachineRunning(existing) && !launchInProgress(existing)) {
				return createInstance(existing);
			}
			// First boot of add()-created machine: apply pending provisioning from stored state
			if (isProvisioningWindowOpen(existing)) {
				const pendingOpts = checkedFirstBootProvisioning(existing, opts);
				if (pendingOpts) {
					pendingOpts.license = await resolveLicenseForBoot(pendingOpts.license);
					// Only what the caller said: an omitted identity is read from the state
					// _launchExisting() re-reads under the machine lock, so an opt-out stored
					// by another run in between is honored and kept (#265).
					pendingOpts.identity = opts.identity;
					requireHostFor(existing.arch);
					return QuickCHR._launchExisting(existing, opts.background ?? true, pendingOpts, logger, opts.wait ?? true, sessionLaunch(opts));
				}
			}
			// Exists but stopped — restart it (reachability was checked above)
			requireHostFor(existing.arch);
			return QuickCHR._launchExisting(existing, opts.background ?? true, undefined, logger, opts.wait ?? true, sessionLaunch(opts));
		}

		assertRouterOs6Arch(version, arch);
		const diskOpts = normalizeDiskOptions(opts.bootSize, opts.extraDisks, opts.bootDiskFormat);
		// Fixed PCI slots (#257): before storage admission, as in add().
		assertStartOptionsFitPciLayout(opts);
		if (!opts.dryRun) {
			opts = { ...opts, license: await resolveLicenseForBoot(opts.license) };
			requireHostFor(arch);
		}

		// Dry run — return instance handle without actually spawning. Nothing is
		// claimed: a dry run persists nothing for another create to collide with.
		if (opts.dryRun) {
			const machineDir = getMachineDir(name);
			const { portBase, extraPortBases, ports, networks, receivePorts } = await pickNewMachineResources(name, opts);
			const state: MachineState = {
				name,
				version,
				arch,
				cpu: opts.cpu ?? 1,
				mem: defaultMem(arch, opts.mem),
				networks: dhcpPlanned ? networks : withoutDhcpPlan(networks),
				ports,
				packages: opts.packages ?? [],
				installAllPackages: opts.installAllPackages,
				deviceMode: requestedDeviceMode,
				user: opts.user,
				disableAdmin: opts.disableAdmin,
				secureLogin: opts.secureLogin,
				identity: opts.identity,
				license: opts.license === undefined ? undefined : licenseLevelOf(opts.license),
				portBase,
				extraPortBases: extraPortBases.length > 0 ? extraPortBases : undefined,
				excludePorts: opts.excludePorts ?? [],
				extraPorts: opts.extraPorts ?? [],
				receivePorts: receivePorts.length > 0 ? receivePorts : undefined,
				bootSize: diskOpts.bootSize,
				extraDisks: diskOpts.extraDisks,
				bootDiskFormat: diskOpts.bootDiskFormat,
				qemuArgs: opts.qemuArgs?.length ? [...opts.qemuArgs] : undefined,
				pciLayout: PCI_LAYOUT_VERSION,
				nicOptionRom: false,
				createdAt: new Date().toISOString(),
				status: "stopped",
				machineDir,
			};
			return createInstance(state);
		}

		const machineDir = getMachineDir(name);
		// Held until machine.json is saved — after the spawn, or in the foreground once
		// QEMU exits — and released on failure: see add().
		const storageLease = admitStorage(
			`start CHR ${name}`,
			estimateMachineCreation({ version, arch, packages: !!(opts.installAllPackages || opts.packages?.length) }),
			{ logger: logger ? (message: string) => logger.status(message) : undefined },
		);
		const dirCreatedHere = !existsSync(machineDir);

		const background = opts.background ?? true;

		// Provisioning includes any work that requires the machine to have booted first.
		// When foreground mode is requested WITH provisioning, we must boot in background,
		// provision (packages/user/license), then attach the serial socket to stdio.
		// Without provisioning, foreground mode runs QEMU with stdio directly (classic path).
		const hasProvisioning = !!(
			opts.installAllPackages ||
			(opts.packages && opts.packages.length > 0) ||
			opts.user ||
			opts.disableAdmin ||
			opts.license ||
			hasDeviceModeProvisioning ||
			opts.secureLogin === true ||
			dhcpPlanned ||
			addressesPlanned
		);

		let claimed: Awaited<ReturnType<typeof claimNewMachine>>;
		try {
			claimed = await claimNewMachine(name, !background && !hasProvisioning ? "foreground" : "start", opts);
		} catch (err) {
			storageLease.release();
			throw err;
		}
		const { lock, portBase, extraPortBases, ports, receivePorts } = claimed;
		const networkConfigs = dhcpPlanned ? claimed.networks : withoutDhcpPlan(claimed.networks);
		// Endpoints are claimed before QEMU is spawned, because resolution needs to know
		// which end this machine holds. A launch that fails before its state is persisted
		// has no instance lifecycle to release them later, so a failed start would leave a
		// machine holding an end of a link it never used — and two of those fill the link.
		// Cleared once saveMachine() has committed the claim.
		let unpersistedSocketClaim: MachineState | undefined;
		try {

		// Download and prepare image
		const cachedImg = await ensureCachedImage(version, arch, undefined, logger);

		// Build the boot disk from the cache (resized if asked) and any extra disks
		const diskArtifacts = await ensureConfiguredDisks(
			machineDir,
			diskOpts.bootSize,
			diskOpts.extraDisks,
			diskOpts.bootDiskFormat,
			{ booted: false, factoryImage: async () => cachedImg },
		);
		const bootDisk = diskArtifacts.bootDisk;
		const extraDiskConfigs = diskArtifacts.extraDisks;

		const spawnInBackground = background || (!background && hasProvisioning);
		const state: MachineState = {
			name,
			version,
			arch,
			cpu: opts.cpu ?? 1,
			mem: defaultMem(arch, opts.mem),
			networks: networkConfigs,
			ports,
			packages: opts.packages ?? [],
			installAllPackages: opts.installAllPackages,
			deviceMode: requestedDeviceMode,
			user: opts.user,
			disableAdmin: opts.disableAdmin,
			secureLogin: opts.secureLogin,
			identity: opts.identity,
			license: opts.license === undefined ? undefined : licenseLevelOf(opts.license),
			portBase,
			extraPortBases: extraPortBases.length > 0 ? extraPortBases : undefined,
			excludePorts: opts.excludePorts ?? [],
			extraPorts: opts.extraPorts ?? [],
			receivePorts: receivePorts.length > 0 ? receivePorts : undefined,
			bootSize: diskOpts.bootSize,
			extraDisks: diskOpts.extraDisks,
			bootDiskFormat: bootDisk.format,
			qemuArgs: opts.qemuArgs?.length ? [...opts.qemuArgs] : undefined,
			pciLayout: PCI_LAYOUT_VERSION,
			nicOptionRom: false,
			createdAt: new Date().toISOString(),
			status: "running",
			machineDir,
		};

		// Build QEMU args and spawn
		const platform = await detectPlatform();
		const accel = await detectAccel(arch);
		const note = accelNote(arch, accel);
		if (note) logger.warn(note);
		const hostfwd = buildHostfwdString(state.ports);
		const resolvedNetworks = registerAndResolveNetworks(
			state,
			{ platform, qemuVersion: qemuVersionForArch(platform, state.arch) },
			hostfwd,
			logger,
		);
		unpersistedSocketClaim = state;
		reportSocketTransports(state, logger);

		const launchConfig: QemuLaunchConfig = {
			arch,
			machineDir,
			bootDisk,
			extraDisks: extraDiskConfigs,
			mem: state.mem,
			cpu: state.cpu,
			ports: state.ports,
			networks: resolvedNetworks,
			background: spawnInBackground,
			portBase: state.portBase,
			accel,
			qemuArgs: state.qemuArgs,
			frozen: opts.frozen,
			pciLayout: state.pciLayout,
			nicOptionRom: state.nicOptionRom,
		};

		await assertSocketVmnetReachable(launchConfig.networks);
		const bootStart = Date.now();
		let { pid, qemuArgs, undoRecord } = await buildAndSpawnQemu(state, launchConfig);

		// Foreground (no provisioning): spawnQemu blocks until QEMU exits
		if (!background && !hasProvisioning) {
			// QEMU has already exited here — spawnQemu() blocks in foreground. A machine
			// that is not running must not keep holding an end of a link: stop() and
			// remove() unregister, and this path reaches "stopped" without going through
			// either of them.
			unregisterSocketMembers(state);
			state.status = "stopped";
			state.lastStartedAt = new Date().toISOString();
			saveMachine(state);
			unpersistedSocketClaim = undefined;
			return createInstance(state);
		}

		state.pid = pid;
		state.lastStartedAt = new Date().toISOString();
		// Frozen skips the boot wait entirely and returns after the spawn
		// early-exit check — by construction it can never produce BOOT_TIMEOUT.
		if (opts.frozen) state.frozen = true;
		// The running QEMU's accelerator, recorded with its pid: frozen and no-wait
		// launches return before the post-boot recording, and continue() and the
		// device-mode window read it for the VM that is running now (#421 review).
		recordLaunchAccel(state, accel);

		await saveSpawnedState(state, pid, undoRecord);
		unpersistedSocketClaim = undefined;
		storageLease.release();

		const instance = createInstance(state);
		if (opts.frozen) return instance;
		if (opts.wait === false) return instance;

		const bootTimeout = defaultBootTimeout(arch, opts.installAllPackages, accel) + (opts.timeoutExtra ?? 0);

		// Always wait for boot in background mode — the JSDoc promises "REST-ready".
		const probe = newBootProbeStats();
		let booted = await instance.waitForBoot(bootTimeout, probe);

		// Hardware-accelerated runners (nested-KVM on CI, HVF on virtualized macOS
		// runners) occasionally produce a single QEMU process that boots but never
		// reaches REST, while sibling boots on the same host succeed in ~30-45s. The
		// process is wedged, not merely slow — so a fresh respawn recovers reliably
		// where a longer timeout would only stretch the failure. Retry once, gated to
		// hardware accel (TCG boots are legitimately long; doubling buys nothing there).
		if (!booted && (accel === "kvm" || accel === "hvf")) {
			logger.warn(
				`CHR "${name}" did not reach REST within ${bootTimeout / 1000}s (accel=${accel}) — respawning QEMU once.`,
			);
			try {
				await stopQemu(pid);
			} catch (stopErr) {
				// The wedged QEMU did not exit, so it still holds the disk and the ports: no
				// respawn over it. The machine stays recorded as running with its pid (#145).
				const detail = stopErr instanceof Error ? stopErr.message : String(stopErr);
				throw new SpawnedQemuStillRunning(
					pid,
					new QuickCHRError("BOOT_TIMEOUT", `CHR "${name}" did not reach REST within ${bootTimeout / 1000}s, and the respawn was skipped: ${detail}`),
					name,
				);
			}
			cleanupQemuSockets(machineDir);
			try {
				await assertSocketVmnetReachable(launchConfig.networks);
				// New capture files: reusing the first attempt's paths would truncate them.
				({ pid, qemuArgs, undoRecord } = await buildAndSpawnQemu(state, launchConfig));
			} catch (err) {
				// A retry QEMU that won't exit stays recorded as running; rolling back would
				// try to stop and remove what still holds the disk.
				if (err instanceof SpawnedQemuStillRunning) throw err;
				finalizeStoppedState(state);
				throw await failProvisioning(err, instance, undefined);
			}
			state.pid = pid;
			await saveSpawnedState(state, pid, undoRecord);
			booted = await instance.waitForBoot(bootTimeout, probe);
		}

		if (!booted) {
			const guest = bootFailureGuestExec(state);
			const failure = await captureBootFailure({
				name,
				machineDir,
				arch,
				accel,
				bootTimeoutMs: bootTimeout,
				pid,
				httpPort: instance.ports.http,
				portBase: state.portBase,
				qemuArgs,
				probe,
				phase: "start",
				reportDir: bootFailureReportDir(),
				monitorQuery: (cmd) => monitorCommand(machineDir, cmd, 3000, state.portBase),
				forwards: Object.values(state.ports),
				guestExec: guest?.exec,
				guestUser: guest?.users.join(" → "),
			});
			throw new QuickCHRError(
				"BOOT_TIMEOUT",
				`CHR did not respond within ${bootTimeout / 1000}s (accel=${accel})` +
				(hasProvisioning ? " — provisioning could not run." : ".") +
				await cleanupAfterBootFailure(instance, name, failure, { kind: "remove-new" }) +
				`\n${failure.summary}`,
			);
		}

		// Record boot timing (cumulative from first spawn, incl. the respawn-once
		// path) — in machine.json for `list`/`get` and in the boot-history log.
		// Side-band metrics must never fail a boot that succeeded.
		state.lastAccel = accel;
		state.lastBootMs = Date.now() - bootStart;
		saveMachine(state);
		try {
			appendBootLog({
				ts: new Date().toISOString(),
				name,
				version,
				arch,
				accel,
				bootMs: state.lastBootMs,
				host: process.platform,
			});
		} catch { /* never propagate */ }

		if (hasProvisioning) {
			try {
				await QuickCHR._provisionInstance(instance, state, {
					installAllPackages: opts.installAllPackages,
					packages: opts.packages,
					deviceMode: requestedDeviceMode,
					user: opts.user,
					disableAdmin: opts.disableAdmin,
					license: opts.license,
					secureLogin: opts.secureLogin,
					identity: opts.identity,
					dhcpClients: dhcpPlanned,
					staticAddresses: addressesPlanned,
				}, launchConfig, logger);
			} catch (err) {
				// This call created the machine, so a failed run takes it away again.
				throw await failProvisioning(err, instance, undefined);
			}
		}

		// Foreground + provisioning: all provisioning is done in background mode.
		// Now stop QEMU cleanly and re-launch with stdio so the user gets the real
		// QEMU mux console (Ctrl-A X to quit, Ctrl-A C for monitor — standard QEMU
		// shortcuts that are well-documented and googleable).
		if (!background && hasProvisioning) {
			await stopUnderLock(state);
			// Brief pause for QEMU to flush and release the disk image
			await Bun.sleep(1000);
			// Release the lock before re-launching — _launchExisting acquires its own.
			// The outer finally releases again, which is a no-op.
			lock.release();
			// The session's qemuArgs/timeoutExtra carry over to the console boot.
			return QuickCHR._launchExisting(state, false, undefined, logger, true, sessionLaunch(opts));
		}

			return instance;
		} catch (err) {
			// Release an endpoint this launch claimed but never committed. stop()/remove()
			// would do it for a machine that reached persisted state; one that did not has
			// no instance to do it.
			// A QEMU that is still running keeps its slots (spawnCheckedQemu recorded it).
			if (unpersistedSocketClaim && !(err instanceof SpawnedQemuStillRunning)) unregisterSocketMembers(unpersistedSocketClaim);
			// Clean up an orphaned machine directory if the spawn failed before readable
			// state was saved — same predicate as add()'s cleanup, so a truncated
			// machine.json is not mistaken for a finished machine.
			//
			// `dirCreatedHere` is the difference from add(): start() also starts machines
			// that already exist, and a directory this call did not create is never ours
			// to delete, whatever state it is in.
			if (dirCreatedHere && !(err instanceof SpawnedQemuStillRunning) && isOrphanMachineDir(name)) {
				try { removeState(name); } catch { /* best effort */ }
			}
			throw err;
		} finally {
			lock.release();
			storageLease.release();
		}
	}

	/** Apply post-boot provisioning steps (packages, device-mode, license, users).
	 *  Assumes the machine has already booted and HTTP is responding. */
	static async _provisionInstance(
		instance: ChrInstance,
		machineState: MachineState,
		opts: {
			installAllPackages?: boolean | undefined;
			packages?: string[] | undefined;
			deviceMode?: DeviceModeOptions | undefined;
			user?: { name: string; password: string } | undefined;
			disableAdmin?: boolean | undefined;
			license?: LicenseInput | undefined;
			secureLogin?: boolean | undefined;
			identity?: boolean | undefined;
			dhcpClients?: boolean | undefined;
			staticAddresses?: boolean | undefined;
		},
		launchConfig: QemuLaunchConfig,
		logger?: ProgressLogger,
	): Promise<void> {
		const log = logger ?? createLogger();
		// What actually ran, persisted at the end as MachineState.provisioning — the
		// record that says this guest has been provisioned, and with what (#176).
		const applied: ProvisioningStep[] = [];
		const resolvedDeviceMode = resolveDeviceModeOptions(opts.deviceMode);
		const hasDeviceModeProvisioning = shouldApplyDeviceMode(resolvedDeviceMode);
		assertProvisioningSupportedVersion(machineState.version, describeProvisioningOperation({
			installAllPackages: opts.installAllPackages,
			packages: opts.packages,
			hasDeviceModeProvisioning,
			user: opts.user,
			disableAdmin: opts.disableAdmin,
			license: opts.license,
			secureLogin: opts.secureLogin,
			dhcpClients: opts.dhcpClients,
			staticAddresses: opts.staticAddresses,
		}));
		for (const warning of resolvedDeviceMode.warnings) {
			log.warn(`Device-mode: ${warning}`);
		}
		const accel = await detectAccel(machineState.arch);
		const bootTimeout = defaultBootTimeout(machineState.arch, opts.installAllPackages || (opts.packages?.length ?? 0) > 0, accel);
		const chrPorts = toChrPorts(machineState.ports);

		// Give SSH a moment to start after HTTP comes up
		await Bun.sleep(2000);

		// First, before anything is installed: factory `admin:` is valid only here, and a
		// failure costs a factory reset of an untouched disk (#265). Only an explicit
		// `false` skips it.
		if (opts.identity !== false) {
			log.status(`Setting identity to "${machineState.name}"...`);
			await applyIdentity(chrPorts.http, machineState.name, FACTORY_AUTH_HEADER);
			applied.push("identity");
		}

		if (opts.installAllPackages) {
			const installed = await installAllPackages(machineState.version, machineState.arch, chrPorts.ssh, chrPorts.http, log);
			await waitForBootWithProgress(instance, bootTimeout, log, "  Waiting for CHR to reboot after package installation...");
			const current = loadMachine(machineState.name);
			if (current) {
				current.packages = installed;
				saveMachine(current);
			}
			machineState.packages = installed;
			applied.push("packages");
		} else if (opts.packages && opts.packages.length > 0) {
			const installed = await installPackages(opts.packages, machineState.version, machineState.arch, chrPorts.ssh, chrPorts.http, log);
			await waitForBootWithProgress(instance, bootTimeout, log, "  Waiting for CHR to reboot after package installation...");
			const current = loadMachine(machineState.name);
			if (current) {
				current.packages = installed;
				saveMachine(current);
			}
			machineState.packages = installed;
			applied.push("packages");
		}

		if (hasDeviceModeProvisioning) {
			// Factory admin on purpose: this runs at step 2 and the user step is step 4,
			// so `machineState.user` names an account that does not exist yet.
			await applyDeviceMode(instance, machineState, resolvedDeviceMode, launchConfig, log, FACTORY_AUTH_HEADER);
			applied.push("deviceMode");
		}

		if (opts.license) {
			log.status("Applying CHR license...");
			const resolvedLicense = await resolveLicenseInput(opts.license);
			if (!resolvedLicense) {
				throw new QuickCHRError("PROCESS_FAILED", MISSING_LICENSE_CREDENTIALS);
			}
			try {
				await renewLicense(chrPorts.http, resolvedLicense, undefined, undefined, log);
				// Read back the actual applied level — RouterOS is the source of truth.
				let actualLevel: string = licenseLevelOf(resolvedLicense);
				try {
					const info = await getLicenseInfo(chrPorts.http);
					if (info.level && info.level !== "free") actualLevel = info.level;
					log.debug(`License read-back: actual level=${actualLevel}`);
				} catch (e) {
					log.warn(`License read-back failed (using requested level): ${e instanceof Error ? e.message : String(e)}`);
				}
				// The requested level becomes the recorded intent too, so a level given on
				// the first start (over or instead of `add`'s) is what `clean()` replays.
				// A later step failing rolls this back with the rest of the record.
				const requestedLevel = licenseLevelOf(resolvedLicense);
				const current = loadMachine(machineState.name);
				if (current) {
					current.license = requestedLevel;
					current.licenseLevel = actualLevel as LicenseLevel;
					saveMachine(current);
				}
				machineState.license = requestedLevel;
				machineState.licenseLevel = actualLevel as LicenseLevel;
				applied.push("license");
				log.status(`  License applied: free → ${actualLevel}`);
			} catch (e) {
				if (e instanceof QuickCHRError) throw e;
				throw new QuickCHRError(
					"PROCESS_FAILED",
					`License renewal failed: ${e instanceof Error ? e.message : String(e)}`,
				);
			}
		}

		// After license and packages: a LAN gateway with no upstream would take their
		// outbound fetches, and RouterOS does not fall back to user mode. Before the login
		// step, so factory `admin:` is still the login (#258, test/lab/dhcp-route).
		if (opts.dhcpClients) {
			log.status(`Configuring DHCP clients (${describeDhcpPlan(machineState.networks)})...`);
			await applyDhcpClients(chrPorts.http, machineState.networks, FACTORY_AUTH_HEADER, log);
			applied.push("dhcpClients");
		}

		// Static addresses (#448): after license and packages too, since an address can put
		// an upstream host on a link; before the login step, as factory `admin:`. No route
		// is added, so the order against the DHCP clients does not matter.
		if (opts.staticAddresses) {
			log.status(`Adding static addresses (${describeStaticAddressPlan(machineState.networks)})...`);
			await applyStaticAddresses(chrPorts.http, machineState.networks, FACTORY_AUTH_HEADER, log);
			applied.push("staticAddresses");
		}

		if (opts.user || opts.disableAdmin || opts.secureLogin === true) {
			if (opts.user) applied.push("user");
			if (opts.disableAdmin) applied.push("disableAdmin");
			if (opts.secureLogin === true) applied.push("secureLogin");
			const result = await provision(chrPorts.http, machineState.name, opts.user, opts.disableAdmin, opts.secureLogin, log, machineState.machineDir, machineState.portBase, chrPorts.ssh);
			if (result.user || result.managedSshKey) {
				// Persist user info + managed SSH key fact in state (password placeholder —
				// real password in secret store). The managedSshKey fact is what the #71
				// descriptor reads to advertise SSH private-key batch auth (only when verified).
				const current = loadMachine(machineState.name);
				if (current) {
					if (result.user) current.user = { name: result.user.name, password: STORED_IN_SECRETS_PASSWORD, passwordStored: true };
					if (result.managedSshKey) current.managedSshKey = result.managedSshKey;
					saveMachine(current);
				}
			}
			if (result.managedSshKey) {
				machineState.managedSshKey = result.managedSshKey;
				if (!result.managedSshKey.batchVerified) {
					log.warn("  SSH key installed but batch login could not be verified — SSH transport may fall back to password");
				}
			}
			if (result.user) {
				machineState.user = { name: result.user.name, password: result.user.password };
				if (!opts.user) {
					// Auto-created quickchr account — credential display is handled by the caller (wizard/CLI)
					log.status(`  quickchr account created (user: ${result.user.name})`);
					log.status(`  Password saved to ${instanceCredentialStorageLabel()}`);
				} else if (result.addedUser) {
					// --add-user with --secure-login (#280): both users exist, and the stored
					// login is the one the managed key belongs to.
					log.status(`  quickchr account created next to "${result.addedUser.name}" (stored login: ${result.user.name})`);
					log.status(`  Password saved to ${instanceCredentialStorageLabel()}; "${result.addedUser.name}" keeps the password you gave it, which quickchr does not store`);
				}
			}
		}

		// Stamped only here, after every requested step returned. A run that throws
		// leaves the record absent, and the caller rolls the whole run back
		// (`rollbackFailedProvisioning()`), so the retry starts from a factory disk.
		recordProvisioning(machineState, applied, opts.identity);
	}

	/** Re-launch an existing stopped machine.
	 *
	 *  `launch` carries per-boot intent that is used for this spawn but never
	 *  persisted: session `qemuArgs` replace the stored ones for that boot,
	 *  `frozen` holds the guest at reset for a later `continue()`, and `timeoutExtra`
	 *  is added to this boot's wait (#291). */
	static async _launchExisting(
		state: MachineState,
		background: boolean,
		provisioningOpts?: {
			installAllPackages?: boolean | undefined;
			packages?: string[] | undefined;
			deviceMode?: DeviceModeOptions | undefined;
			user?: { name: string; password: string } | undefined;
			disableAdmin?: boolean | undefined;
			license?: LicenseInput | undefined;
			secureLogin?: boolean | undefined;
			identity?: boolean | undefined;
			dhcpClients?: boolean | undefined;
			staticAddresses?: boolean | undefined;
		},
		logger?: ProgressLogger,
		wait = true,
		launch?: SessionLaunch,
	): Promise<ChrInstance> {
		// Resolved device-mode, as in start(): a `{ mode: "skip" }` asks for nothing, and
		// counting it would run `_provisionInstance()` with identity as its only step (#265).
		const wantsProvisioning = (opts: typeof provisioningOpts) => !!opts && hasProvisioningRequest(opts);
		let hasProvisioning = wantsProvisioning(provisioningOpts);
		const lock = acquireLockNow(
			machineLockPath(state.machineDir),
			!background && !hasProvisioning ? "foreground" : "start",
			machineLockOptions(state.name, state.machineDir),
		);
		// Same pre-persistence window as start(): a relaunch that claims an endpoint and
		// then fails to spawn would keep it, with no instance to release it.
		let unpersistedSocketClaim: MachineState | undefined;
		try {

		// `state` is the caller's snapshot, read before the lock was taken; everything
		// below acts on it, `state.pid` included (#180). Re-read it, and if another
		// start got the machine running in between, hand back that one rather than
		// booting a second QEMU on the same disk.
		assertSameMachine(state);
		// The caller decided what to provision (or that nothing was pending) from this
		// snapshot's window. Keep that before the re-read replaces it.
		const windowWasOpen = isProvisioningWindowOpen(state);
		const nicListSeen = nicListKey(state.networks);
		refreshMachineState(state);
		// Before the running return too (#453 CodeRabbit review): another start may have
		// booted the changed list, and this start checked restated NIC options against the
		// old one.
		refuseChangedNetworks(nicListSeen, state);
		if (isMachineRunning(state)) return createInstance(state);
		// The other direction (#447): a `clean` in between reset the disk and reopened
		// the window, but the caller saw it closed, so it planned no provisioning and
		// resolved its CLI defaults (the secure-login setting) for a booted machine.
		// Booting now would start a factory disk without the first-boot setup a fresh
		// start would apply, and stamp `lastStartedAt`, closing the window with it never
		// applied. Re-planning here can't tell a caller's opt-out from "saw a closed
		// window", so refuse before anything is spawned or written, whatever the record
		// holds; the retry plans from the reset record.
		refuseReopenedWindow(windowWasOpen, state);
		// `provisioningOpts` was worked out from that snapshot too. If another start
		// booted the machine in between, the window is shut and running them would be
		// a second first boot: check them against the machine as it is now, and drop
		// whatever that start already applied.
		if (provisioningOpts && !isProvisioningWindowOpen(state)) {
			assertProvisioningWindow(state, provisioningOpts);
			provisioningOpts = undefined;
			hasProvisioning = false;
		}
		// An omitted identity means the stored intent as it is now, under the lock;
		// start() leaves it unresolved for that reason (#265).
		if (provisioningOpts) provisioningOpts = withStoredIdentity(provisioningOpts, state);
		// The record as it is now, under the lock: refuse a layout it can't launch before
		// any disk file or network endpoint is created for it (#257).
		assertMachineFitsPciLayout(state);

		// Checks the disk this machine boots from — a qcow2 machine needs only boot.qcow2
		// (#200) — and refuses, rather than rebuilds, a booted machine's missing disk.
		const diskArtifacts = await ensureConfiguredDisks(
			state.machineDir,
			state.bootSize,
			state.extraDisks,
			bootDiskFormatOf(state),
			{
				booted: !isProvisioningWindowOpen(state),
				factoryImage: () => ensureCachedImage(state.version, state.arch, undefined, logger),
			},
		);
		const bootDisk = diskArtifacts.bootDisk;
		const extraDiskConfigs = diskArtifacts.extraDisks;

		// Always boot in background when provisioning is needed
		const spawnBackground = hasProvisioning ? true : background;
		// The record a failed first boot rolls back to — taken before this launch writes
		// pid, status or lastStartedAt into `state`. Whenever the window is open, not only
		// when there is provisioning to run: a boot timeout on an add()-created machine is
		// the same failed first boot as a provisioning error, and resets the same way
		// instead of deleting what `add` recorded (#182).
		const beforeLaunch = isProvisioningWindowOpen(state) ? structuredClone(state) : undefined;
		// Keep the original pending value in memory before provisioning can replace it.
		// If it was already missing, an explicit user request may repair it; rollback
		// then restores that original missing-secret state rather than inventing one.
		if (beforeLaunch?.user && isStoredUser(beforeLaunch.user)) {
			const stored = getInstanceCredentials(state.name);
			if (stored?.user === beforeLaunch.user.name) beforeLaunch.user = { name: stored.user, password: stored.password };
		}
		const bootFailureCleanup: BootFailureCleanup = beforeLaunch
			? { kind: "reset-first-boot", restore: beforeLaunch }
			: { kind: "preserve-existing" };

		const platform = await detectPlatform();
		const accel = await detectAccel(state.arch);
		const note = accelNote(state.arch, accel);
		if (note) (logger ?? createLogger()).warn(note);
		const hostfwd = buildHostfwdString(state.ports);
		const resolvedNetworks = registerAndResolveNetworks(
			state,
			{ platform, qemuVersion: qemuVersionForArch(platform, state.arch) },
			hostfwd,
			logger ?? createLogger(),
		);
		unpersistedSocketClaim = state;
		reportSocketTransports(state, logger ?? createLogger());

		// Session passthrough replaces stored args for this boot only — never written
		// back to state, so the next plain start reuses what `add` recorded (#213).
		const effectiveQemuArgs = launch?.qemuArgs?.length ? launch.qemuArgs : state.qemuArgs;
		const launchConfig: QemuLaunchConfig = {
			arch: state.arch,
			machineDir: state.machineDir,
			bootDisk,
			extraDisks: extraDiskConfigs,
			mem: state.mem,
			cpu: state.cpu,
			ports: state.ports,
			networks: resolvedNetworks,
			background: spawnBackground,
			portBase: state.portBase,
			accel,
			qemuArgs: effectiveQemuArgs,
			frozen: launch?.frozen,
			pciLayout: state.pciLayout,
			nicOptionRom: state.nicOptionRom,
		};

		await assertSocketVmnetReachable(launchConfig.networks);
		const bootStart = Date.now();
		const { pid, qemuArgs, undoRecord } = await buildAndSpawnQemu(state, launchConfig);

		// Foreground without provisioning: spawnQemu blocks until QEMU exits
		if (!background && !hasProvisioning) {
			// See the same branch in start(): QEMU has exited, so the endpoint goes back.
			unregisterSocketMembers(state);
			state.status = "stopped";
			state.pid = undefined;
			state.frozen = undefined;
			state.lastStartedAt = new Date().toISOString();
			saveMachine(state);
			unpersistedSocketClaim = undefined;
			return createInstance(state);
		}

		state.pid = pid;
		state.status = "running";
		state.lastStartedAt = new Date().toISOString();
		// The marker describes this spawn, not the machine: a relaunch that is
		// not frozen must not inherit a stale one (e.g. a kill -9'd frozen
		// machine rebooted normally still listing as frozen).
		state.frozen = launch?.frozen ? true : undefined;
		state.paused = undefined;
		// Frozen and no-wait launches return before the post-boot recording below;
		// record the running QEMU's accelerator with its pid (#421 review).
		recordLaunchAccel(state, accel);
		await saveSpawnedState(state, pid, undoRecord);
		unpersistedSocketClaim = undefined;

		const instance = createInstance(state);
		if (launch?.frozen) return instance;
		if (!wait) return instance;

		// Always wait for boot in background mode — start() promises "REST-ready".
		const bootTimeout = defaultBootTimeout(state.arch, provisioningOpts?.installAllPackages, accel) + (launch?.timeoutExtra ?? 0);
		const probe = newBootProbeStats();
		const booted = await instance.waitForBoot(bootTimeout, probe);
		if (!booted) {
			const guest = bootFailureGuestExec(state);
			const failure = await captureBootFailure({
				name: state.name,
				machineDir: state.machineDir,
				arch: state.arch,
				accel,
				bootTimeoutMs: bootTimeout,
				pid,
				httpPort: instance.ports.http,
				portBase: state.portBase,
				qemuArgs,
				probe,
				phase: "_launchExisting",
				reportDir: bootFailureReportDir(),
				monitorQuery: (cmd) => monitorCommand(state.machineDir, cmd, 3000, state.portBase),
				forwards: Object.values(state.ports),
				guestExec: guest?.exec,
				guestUser: guest?.users.join(" → "),
			});
			throw new QuickCHRError(
				"BOOT_TIMEOUT",
				`CHR did not respond within ${bootTimeout / 1000}s (accel=${accel})` +
				(hasProvisioning ? " — provisioning could not run." : ".") +
				await cleanupAfterBootFailure(instance, state.name, failure, bootFailureCleanup) +
				`\n${failure.summary}`,
			);
		}

		// Record boot timing — mirrors start(); side-band, never fails the boot.
		state.lastAccel = accel;
		state.lastBootMs = Date.now() - bootStart;
		saveMachine(state);
		try {
			appendBootLog({
				ts: new Date().toISOString(),
				name: state.name,
				version: state.version,
				arch: state.arch,
				accel,
				bootMs: state.lastBootMs,
				host: process.platform,
			});
		} catch { /* never propagate */ }

		if (hasProvisioning && provisioningOpts) {
			try {
				await QuickCHR._provisionInstance(instance, state, provisioningOpts, launchConfig, logger);
			} catch (err) {
				throw await failProvisioning(err, instance, beforeLaunch);
			}
		}

		try {
			autoPruneIfOverCap({
				logger: logger ? (msg) => logger.status(msg) : undefined,
				protectVersions: [state.version],
				maxSizeBytes: resolveSetting("cache-max-size").value as number | undefined,
			});
		} catch { /* never propagate */ }

		// Foreground + first-boot provisioning, as for a new machine in start(): the
		// guest was booted in the background to provision it, so stop it and relaunch
		// with the console attached. Without this, `start <m> --fg` on an add()- or
		// clean()-reset machine with provisioning to run (a DHCP plan, #258, makes that
		// the default for user + shared) returned with no console at all.
		if (!background && hasProvisioning) {
			await stopUnderLock(state);
			await Bun.sleep(1000);
			lock.release();
			// The session's qemuArgs/timeoutExtra carry over to the console boot.
			return QuickCHR._launchExisting(state, false, undefined, logger, true, launch);
		}

		return instance;
		} catch (err) {
			// A QEMU that is still running keeps its slots (spawnCheckedQemu recorded it).
			if (unpersistedSocketClaim && !(err instanceof SpawnedQemuStillRunning)) unregisterSocketMembers(unpersistedSocketClaim);
			throw err;
		} finally {
			lock.release();
		}
	}

	/** List all machines (refreshes PID status). */
	static list(): MachineState[] {
		return refreshAllStatuses();
	}

	/** Get an instance handle for an existing machine by name. */
	static get(name: string): ChrInstance | null {
		// Case-insensitive (#417): `get("lab")` finds a saved `Lab` on every OS.
		const state = loadMachine(resolveMachineName(name));
		if (!state) return null;

		// Refresh PID status — patching only the status fields (see markMachineStopped).
		if (state.status === "running" && !isMachineRunning(state)) markMachineStopped(state);

		return createInstance(state);
	}

	/** Machines whose `machine.json` is present but cannot be turned into state, each
	 *  with the reason: the file would not read, the JSON is invalid, or it parsed into
	 *  something that is not a machine.
	 *
	 *  `list()` skips these so one corrupt file cannot abort the enumeration; this is
	 *  where they stay visible. `get(name)` still throws for such a machine — a lookup
	 *  by name is not an enumeration (#165). */
	static listUnreadable(): Array<{ name: string; error: string }> {
		return listUnreadableMachines();
	}

	/** Names of machine directories with no readable `machine.json` — half-created
	 *  machines that `list()` cannot show and `get()` cannot resolve (#155). */
	static listOrphans(): string[] {
		return listOrphanMachineDirs();
	}

	/** Delete a half-created machine directory. Returns false when `name` is a real
	 *  machine (use `get(name)?.remove()`) or does not exist at all. Throws
	 *  `MACHINE_RUNNING`, deleting nothing, when a QEMU for that directory is still
	 *  running (#294).
	 *
	 *  A crash or SIGKILL can strand a directory even with add()'s cleanup in place, and
	 *  a stranded directory blocks re-add while being invisible to `list` — so clearing
	 *  one must not require knowing that the data dir exists. */
	static removeOrphan(name: string): boolean {
		// Explicit, before the predicate: this deletes a directory tree, and `join()`
		// turns ".." into the data dir itself. Say why rather than answering `false`.
		assertPathSafeName(name, "machine");
		name = resolveMachineName(name);
		if (!isOrphanMachineDir(name)) return false;

		// A create still in flight is indistinguishable from an orphan by directory
		// contents alone — add() writes machine.json last and start() at the spawn, so the window between
		// ensureDir() and saveMachine() looks exactly like a half-made machine. The
		// machine lock is what tells them apart, so take it: it throws MACHINE_LOCKED
		// while a live creator holds it, and takes over one whose owner is gone — which
		// is the case this recovery exists for. No waiting: a live creator means this is
		// not an orphan, and the answer is to let it finish.
		const lock = acquireLockNow(machineLockPath(getMachineDir(name)), "remove-orphan", machineLockOptions(name, getMachineDir(name)));
		try {
			// The creator may have finished between the check above and the lock.
			if (!isOrphanMachineDir(name)) return false;
			// A start killed after spawning QEMU but before saving machine.json leaves a
			// running VM here, and nothing else records it. Deleting the directory would
			// strand that VM untracked, so refuse and name it (#294).
			const live = liveQemuFor(getMachineDir(name));
			if (live?.verified) {
				throw new QuickCHRError(
					"MACHINE_RUNNING",
					`Machine directory "${name}" has no readable machine.json, but its QEMU is still running (PID ${live.pid}). Nothing was deleted.`,
					`Stop that process (${process.platform === "win32" ? `taskkill /PID ${live.pid} /F` : `kill ${live.pid}`}), then run 'quickchr remove ${shellQuote(name)}' again.`,
				);
			}
			if (live) {
				// Identity unknown (Windows, another user's process, or an unresolvable
				// path): refuse, but don't hand out a kill command for a pid that may
				// belong to something else.
				const pidfile = join(getMachineDir(name), "qemu.pid");
				throw new QuickCHRError(
					"MACHINE_RUNNING",
					`Machine directory "${name}" has no readable machine.json, and process ${live.pid} from its qemu.pid is still running; quickchr could not confirm whether it is this machine's QEMU. Nothing was deleted.`,
					`If PID ${live.pid} is this machine's QEMU, stop it; if it is not, delete ${shellQuote(pidfile)}. Then run 'quickchr remove ${shellQuote(name)}' again.`,
				);
			}
			// start() joins its named sockets before its first saveMachine(), so a start
			// killed in between left this name in those links' members and endpoints, and
			// with no machine.json nothing else knows which links. Left there, the link can
			// never be removed (#350). Released here, after the liveness refusals and
			// while the machine lock is still held: once removeState() frees the name, a
			// new machine with the same name could join a link before this ran, and would
			// lose its own claim.
			//
			// Match claims by the directory they name, not by spelling. On a case-insensitive
			// filesystem `LAB-B` and `lab-b` open one directory, and a start can claim a link
			// under either (it reuses an existing directory under the caller's spelling), so
			// every name that resolves to this directory is this machine. On a case-sensitive
			// one they are two directories, and stay apart.
			//
			// A release that throws (an unreadable or invalid registry entry is STATE_ERROR)
			// leaves the machine directory in place, so a retry of remove finishes the job.
			// Links it already finished with stay released, and an auto-created link it
			// emptied may already be gone.
			const matchesDirectory = sameMachineDir(name);
			releaseSocketMemberships(matchesDirectory);
			// Match credential keys before removing the directory: case aliases and
			// symlinks may name this same orphan, while distinct directories stay apart.
			deleteMatchingInstanceCredentials(matchesDirectory);
			removeState(name);
			return true;
		} finally {
			// A no-op once the directory has gone; releases it if removal threw.
			lock.release();
		}
	}

	/**
	 * Run doctor checks for prerequisites.
	 *
	 * `arch` is the guest arch the caller will start by default; it decides which
	 * missing QEMU binary or firmware is an `error` and which only a `warn`.
	 * Omitted (or `"auto"`), it is the physical host's ({@link hostChrArch}). The CLI
	 * passes its `default-arch` setting, so a host configured for x86 guests is not
	 * failed over a missing arm64 QEMU (#293).
	 */
	static async doctor(arch?: Arch | "auto"): Promise<DoctorResult> {
		const checks: DoctorResult["checks"] = [];
		const defaultArch = resolveArch(arch);

		checks.push(await bunRuntimeCheck());

		// QEMU for each arch
		for (const qemuArch of ARCHES) {
			const qemuName = qemuArch === "arm64" ? "qemu-system-aarch64" : "qemu-system-x86_64";
			let qemuBin: string | undefined;
			try {
				qemuBin = requireQemu(qemuArch);
			} catch { /* not found: reported below */ }
			if (qemuBin) {
				// Found is not enough: a binary that cannot run `--version` cannot boot a
				// CHR either (#383 — a QEMU build missing a DLL hung instead of starting).
				const probe = probeQemuVersion(qemuBin);
				checks.push(probe.problem
					? {
						label: qemuName,
						status: qemuArch === defaultArch ? "error" : "warn",
						detail: `found at ${qemuBin}, but it does not run — ${probe.problem}`,
					}
					: {
						label: qemuName,
						status: "ok",
						detail: probe.version ?? "found (version unknown)",
					});
			} else {
				const hint = getQemuInstallHint();
				checks.push({
					label: qemuName,
					status: qemuArch === defaultArch ? "error" : "warn",
					detail: `not found — ${hint}`,
				});
			}
		}

		// UEFI firmware
		try {
			const fw = requireFirmware();
			checks.push({
				label: "UEFI firmware",
				status: "ok",
				detail: fw.code,
			});
		} catch {
			checks.push({
				label: "UEFI firmware",
				status: defaultArch === "arm64" ? "error" : "warn",
				detail: "not found (needed for arm64 CHR)",
			});
		}

		// Acceleration
		try {
			const platform = await detectPlatform();
			// Under an override, accelAvailable is just the forced mode for every
			// arch — say so, or the row reads as a capability report it isn't.
			const { mode: forced, source } = resolveAccelOverrideWithSource();
			const suffix = forced === "auto" ? "" : ` — configured override via ${accelSourceLabel(source)}`;
			checks.push(accelDoctorCheck(platform.accelAvailable, platform.hostArch, suffix));
		} catch {
			checks.push({
				label: "Acceleration",
				status: "warn",
				detail: "Could not detect",
			});
		}

		// Egress proxy — cloud sandboxes proxy all outbound traffic, and a host
		// off its allowlist fails downloads (#210).
		checks.push(proxyDoctorCheck());

		// Data directory
		const dataDir = getDataDir();
		checks.push({
			label: "Data directory",
			status: "ok",
			detail: dataDir,
		});

		// Cache
		const storage = getQuickchrStorageReport();
		const cached = listCachedImages();
		checks.push({
			label: "Cache",
			status: "ok",
			detail: cached.length > 0
				? `${cached.length} image${cached.length !== 1 ? "s" : ""}, ${formatDiskSize(storage.cacheBytes)} cached`
				: "empty (0 B)",
		});

		// Machines
		const machines = refreshAllStatuses();
		const running = machines.filter((m) => m.status === "running").length;
		checks.push({
			label: "Machines",
			status: "ok",
			detail: `${machines.length} instance${machines.length !== 1 ? "s" : ""} (${running} running, ${formatDiskSize(storage.machinesBytes)} on disk)`,
		});

		let storageDetail = `${storage.statPath}: ${formatDiskSize(storage.freeBytes)} free; ${formatQuickchrUsage(storage)}`;
		if (storage.status === "error") {
			storageDetail += ` — below the ${formatDiskSize(storage.reserveBytes)} reserve: new machines and image downloads are refused (after evicting what the cache can spare)`;
		} else if (storage.status === "warn") {
			storageDetail += ` — low headroom (target ${formatDiskSize(storage.warningFreeBytes)} free)`;
		}
		checks.push({
			label: "Storage",
			status: storage.status,
			detail: storageDetail,
		});

		// socat (optional, for serial console piping)
		const socatPath = findCommandOnPath("socat");
		if (socatPath) {
			checks.push({
				label: "socat",
				status: "ok",
				detail: socatPath,
			});
		} else {
			checks.push({
				label: "socat",
				status: "warn",
				detail: "not found (optional, for serial console access)",
			});
		}

		// qemu-img (default qcow2 creation and disk features)
		const qemuImgPath = findQemuImg();
		if (qemuImgPath) {
			checks.push({
				label: "qemu-img",
				status: "ok",
				detail: qemuImgPath,
			});
		} else {
			checks.push({
				label: "qemu-img",
				status: "warn",
				detail: `not found — required for default qcow2 creation, setup, --boot-size and --add-disk (${getQemuInstallHint()})`,
			});
		}

		// socket_vmnet (macOS only — rootless shared/bridged networking). Keyed on the
		// sockets, each probed with a real connect (#262); the binaries are informational.
		if (process.platform === "darwin") {
			const vmnet = detectSocketVmnet();
			const probed = vmnet ? await probeSocketVmnetSockets(vmnet) : [];
			const binaries = [vmnet?.daemon, vmnet?.client].filter((b): b is string => !!b);
			const sockets = probed.map((s) => `${s.specifier}: ${describeSocketVmnetProbe(s.probe)} (${s.path})`);
			const detail = [...sockets, ...(binaries.length > 0 ? [`binaries: ${binaries.join(", ")}`] : [])].join("\n");
			if (probed.some((s) => s.probe.state === "accepting")) {
				checks.push({
					label: "socket_vmnet",
					status: probed.every((s) => s.probe.state === "accepting") ? "ok" : "warn",
					detail,
				});
			} else if (probed.length > 0) {
				checks.push({
					label: "socket_vmnet",
					status: "warn",
					detail: `${detail}\nno socket accepts connections. quickchr networks status shows why; quickchr networks restart <net> (sudo) restarts a quickchr network.`,
				});
			} else if (vmnet) {
				checks.push({
					label: "socket_vmnet",
					status: "warn",
					detail: `${detail}\nno socket found. Create a network: quickchr networks create shared (or bridged:<iface>; one sudo step)`,
				});
			} else {
				checks.push({
					label: "socket_vmnet",
					status: "warn",
					detail: "not found (optional, for rootless shared/bridged networking — quickchr networks create shared, one sudo step)",
				});
			}
		}

		// Orphaned machine directories (have files but no machine.json)
		if (existsSync(getMachinesDir())) {
			const orphans = listOrphanMachineDirs();
			if (orphans.length > 0) {
				const removeLines = orphans.map((o) => `  quickchr remove ${shellQuote(o)}`).join("\n");
				checks.push({
					label: "Orphaned machine dirs",
					status: "warn",
					detail: `${orphans.length} dir(s) with no readable machine.json: ${orphans.join(", ")}\nClear them with:\n${removeLines}`,
				});
			} else {
				checks.push({
					label: "Machine state",
					status: "ok",
					detail: `${listMachineNames().length} machine(s), no orphans`,
				});
			}
		}

		// Names that differ only in case (#417). Names are case-insensitive, so only an exact
		// spelling reaches either of them; only a case-sensitive filesystem can hold both.
		const quoted = (group: string[]) => group.map((n) => `"${n}"`).join(" and ");
		const collisionLines = [
			...(existsSync(getMachinesDir()) ? caseCollisions(listMachineNames()) : []).map((g) => `  machines ${quoted(g)}`),
			...socketNameCaseCollisions().map((g) => `  named sockets ${quoted(g)}`),
		];
		if (collisionLines.length > 0) {
			checks.push({
				label: "Names that differ only in case",
				status: "warn",
				detail: `${collisionLines.join("\n")}\nNames are case-insensitive, so quickchr reaches each of these only by its exact spelling. Remove or recreate all but one under a distinct name.`,
			});
		}

		// A named-socket registry quickchr can't read (#418). An error, not a warning: a
		// start on such a link, a lookup and `networks sockets` all refuse it, so the
		// report must not say ok. The member check below still runs over the readable rest.
		const registryProblems = findSocketRegistryProblems();
		if (registryProblems.length > 0) {
			checks.push({
				label: "Named socket registry",
				status: "error",
				detail: registryProblems.map((p) => `  ${p.detail}\n    ${p.fix}`).join("\n"),
			});
		}

		// Named-socket members with no machine behind them (#352). Read-only, and silent
		// when every member is consistent.
		const socketIssues = findSocketMemberIssues();
		if (socketIssues.length > 0) {
			const lines = socketIssues.map((i) =>
				i.kind === "dead"
					? `  socket::${i.link}: member ${i.member} no longer exists; the next 'quickchr networks sockets remove ${shellQuote(i.link)}', or a start that finds both ends of socket::${i.link} taken, drops it`
					: `  socket::${i.link}: member ${i.member} has no readable machine.json; clear both with: quickchr remove ${shellQuote(i.member)}`,
			);
			checks.push({
				label: "Named sockets",
				status: "warn",
				detail: `${socketIssues.length} member(s) with no machine behind them:\n${lines.join("\n")}`,
			});
		}

		// Shell detection — always informational; useful for bug reports
		const { detectCurrentShell, shellBinary, completionStatusFor } = await import("./completions.ts");
		const shellInfo = detectCurrentShell();
		const binary = shellBinary(shellInfo);
		const shellDetail = shellInfo.version
			? `${binary} ${shellInfo.version} (${shellInfo.shell})`
			: shellInfo.shell || "unknown";
		checks.push({
			label: "Shell",
			status: "ok",
			detail: shellDetail,
		});

		// Shell completions — warn if not installed for the current shell
		if (shellInfo.supported) {
			const compStatus = completionStatusFor(binary as import("./completions.ts").SupportedShell);
			if (compStatus.installed) {
				checks.push({
					label: "Shell completions",
					status: "ok",
					detail: `${binary}: installed at ${compStatus.path}`,
				});
			} else {
				checks.push({
					label: "Shell completions",
					status: "warn",
					detail: `${binary}: not installed — run 'quickchr completions --install'`,
				});
			}
		} else {
			checks.push({
				label: "Shell completions",
				status: "warn",
				detail: `${binary || "unknown shell"}: not a supported shell (bash/zsh/fish) — manual install required`,
			});
		}

		return {
			checks,
			ok: checks.every((c) => c.status !== "error"),
		};
	}

	/** Resolve a channel to a version string. */
	static async resolveVersion(channel: Channel): Promise<string> {
		return resolveVersion(channel);
	}
}
