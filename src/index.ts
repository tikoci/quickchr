/**
 * @module @tikoci/quickchr
 *
 * CLI and library to download, launch, and manage MikroTik CHR virtual machines via QEMU.
 *
 * ## Quick start
 * ```ts
 * import { QuickCHR } from "@tikoci/quickchr";
 *
 * const chr = await QuickCHR.start({ channel: "stable" });
 * const info = await chr.rest("/system/resource");
 * console.log(info);
 * await chr.remove();
 * ```
 *
 * ## Key exports
 * - {@link QuickCHR} — Main class with static methods: `start()`, `add()`, `list()`, `get()`, `doctor()`
 * - {@link ChrInstance} — Runtime handle returned by `start()`: `stop()`, `remove()`, `rest()`, `exec()`, `upload()`, `download()`, `snapshot`, etc.
 * - {@link StartOptions} — All options for creating/starting a CHR instance
 * - {@link createNamedSocket} / {@link removeNamedSocket} — Named L2 links between machines, owned by the caller (`socket::<name>`)
 * - {@link QuickCHRError} — Typed errors with codes like `MISSING_QEMU`, `BOOT_TIMEOUT`, `EXEC_FAILED` (full list: {@link ErrorCode})
 *
 * @packageDocumentation
 */

// Main class
export { QuickCHR } from "./lib/quickchr.ts";
// Boot budget, for callers that derive their own timeouts from quickchr's (#285)
export { defaultBootTimeout } from "./lib/quickchr.ts";
export { accelTimeoutFactor, detectAccel, hostChrArch } from "./lib/platform.ts";

// Types
export type {
	Arch,
	BootDiskFormat,
	Channel,
	ChrInstance,
	ChrPorts,
	ContinueOptions,
	ResetOptions,
	CustomForward,
	Descriptor,
	DeviceModeOptions,
	DoctorCheck,
	DoctorResult,
	EfiFirmwarePaths,
	HostGateway,
	ExecOptions,
	ExecResult,
	ExecTransport,
	ChrLoadSample,
	LicenseInput,
	LicenseLevel,
	LicenseLevelInput,
	LicenseOptions,
	LinkState,
	CaptureState,
	NicCaptureOptions,
	FaultDrop,
	NicFault,
	MachineConfig,
	MachineState,
	SecureLoginResult,
	NicDuplex,
	NicProperties,
	NetworkChange,
	NetworkChangeResult,
	NetworkConfig,
	NetworkMode,
	NetworkInput,
	NetworkSpecifier,
	NetworkTopologyEntry,
	PackageManager,
	PlatformInfo,
	PortMapping,
	QgaCommand,
	QgaExecResult,
	QgaFsFreezeStatus,
	QgaNetworkInterface,
	QgaNetworkIpAddress,
	QgaOsInfo,
	QgaTimezone,
	ReceiveEndpoint,
	ReceivePort,
	ServiceEndpoint,
	ServiceName,
	SnapshotInfo,
	ShutdownOptions,
	ShutdownResult,
	SshServiceEndpoint,
	StartOptions,
} from "./lib/types.ts";

export { QuickCHRError, SERVICE_IDS, QUICKCHR_DESCRIPTOR_VERSION } from "./lib/types.ts";
export type { ErrorCode, HostInterface } from "./lib/types.ts";

// Cache utilities
export { cacheAdd, cacheKey, CACHE_VERSION_UNRESOLVED } from "./lib/cache-api.ts";
export type {
	CacheAddOptions,
	CacheAddResult,
	CacheKeyResult,
	CacheTargetOptions,
	CacheVersionResolver,
} from "./lib/cache-api.ts";

// Named L2 sockets — the library form of `quickchr networks sockets` (#336)
export { createNamedSocket, getNamedSocket, listNamedSockets, removeNamedSocket } from "./lib/socket-registry.ts";
export type { NamedSocketOptions, SocketEntry, SocketMode } from "./lib/socket-registry.ts";

// Interface detection
export { detectPhysicalInterfaces, resolveInterfaceAlias } from "./lib/platform.ts";

// Disk utilities
export { getDiskInfo, createQcow2Disk, listSnapshots, parseSnapshotList, formatSnapshotTable, formatDiskSize } from "./lib/disk.ts";
export type { DiskInfo } from "./lib/disk.ts";

// Auth utilities
export { resolveAuth } from "./lib/auth.ts";
export type { ResolvedAuth } from "./lib/auth.ts";

// Exec utilities
export { restExecute } from "./lib/exec.ts";

// QGA (QEMU Guest Agent) utilities
export {
	qgaExec,
	qgaProbe,
	qgaSync,
	qgaInfo,
	qgaPing,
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
} from "./lib/qga.ts";
export type { QgaCommandInfo } from "./lib/qga.ts";

// Console exec utilities
export { consoleExec, isConsoleReady, stripAnsi } from "./lib/console.ts";
export type { ConsoleExecOptions, ConsoleExecResult } from "./lib/console.ts";

// Channel utilities
export { isQgaReady } from "./lib/channels.ts";

// License utilities
export { renewLicense, getLicenseInfo, normalizeLicenseLevel } from "./lib/license.ts";
export type { LicenseInfo } from "./lib/license.ts";

// Credential utilities
export { getStoredCredentials, saveCredentials, deleteCredentials, credentialStorageLabel } from "./lib/credentials.ts";
export { getInstanceCredentials, saveInstanceCredentials, deleteInstanceCredentials } from "./lib/credentials.ts";
export type { MikrotikCredentials, InstanceCredentials } from "./lib/credentials.ts";

// Package utilities
export { downloadPackages, listAvailablePackages, downloadAndListPackages, installPackages, installAllPackages } from "./lib/packages.ts";

// Guest port registry
export { WELL_KNOWN_GUEST_PORTS, lookupGuestPort, WELL_KNOWN_RECEIVE_PORTS, lookupReceivePort } from "./lib/guest-ports.ts";
export type { GuestPortDef, ReceivePortDef } from "./lib/guest-ports.ts";

// Forward spec parsing
export { parseForwardSpec, expandForwardSpec, FORWARD_RANGE_MAX } from "./lib/forward-spec.ts";

// Receive spec parsing (guest→host, #299)
export { parseReceiveSpec } from "./lib/receive-spec.ts";

// Logging
export { createLogger } from "./lib/log.ts";
export type { ProgressLogger } from "./lib/log.ts";

// Version & channel utilities
export { CHANNELS } from "./lib/types.ts";
export {
	resolveVersion,
	resolveAllVersions,
	isValidVersion,
	parseVersionParts,
	compareRouterOsVersion,
	isProvisioningSupportedVersion,
	channelMaturity,
	classifyChannels,
	selectActiveChannels,
	resolveChannelStatuses,
	resolveActiveChannels,
} from "./lib/versions.ts";
export type { ChannelMaturity, ChannelStatus } from "./lib/versions.ts";
