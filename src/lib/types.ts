/**
 * Shared types for quickchr — CHR QEMU Manager.
 */

import type { ProgressLogger } from "./log.ts";
import type { BootProbeStats } from "./diagnostics.ts";

// --- Version & Architecture ---

export type Channel = "stable" | "long-term" | "testing" | "development";
/** Canonical channel order. Frozen so neither library code nor consumers can mutate it. */
export const CHANNELS: readonly Channel[] = Object.freeze(["stable", "long-term", "testing", "development"] as Channel[]);

export type Arch = "arm64" | "x86";
export const ARCHES: Arch[] = ["arm64", "x86"];

// --- Acceleration ---

/**
 * QEMU accelerator selection. "auto" means detectAccel() picks, including its
 * platform safety fallbacks; the other three force `-accel <mode>` verbatim and
 * bypass detection entirely (see DESIGN.md #10).
 */
export type AccelMode = "auto" | "tcg" | "hvf" | "kvm";
export const ACCEL_MODES: readonly AccelMode[] = Object.freeze(["auto", "tcg", "hvf", "kvm"] as AccelMode[]);

/** Validate an accelerator name from a CLI flag, env var, or settings file. */
export function parseAccelMode(raw: string): AccelMode {
	const v = raw.trim().toLowerCase();
	if (!(ACCEL_MODES as readonly string[]).includes(v)) {
		throw new QuickCHRError(
			"INVALID_SETTING_VALUE",
			`Invalid value "${raw}" for accel — must be one of ${ACCEL_MODES.join(", ")}`,
		);
	}
	return v as AccelMode;
}

// --- Networking ---

/** @deprecated Use NetworkSpecifier instead. Kept for backward compatibility with old machine.json files. */
export type NetworkMode =
	| "user"
	| "vmnet-shared"
	| { type: "vmnet-bridge"; iface: string };

/**
 * Network specifier — expresses user intent for a network interface.
 * Generic specifiers (user, socket, shared, bridged) are cross-platform;
 * explicit specifiers (vmnet-shared, vmnet-bridged, tap) bypass platform resolution.
 *
 * Pick by traffic shape (full guide: `docs/networking-recipes.md`):
 * - **Management / host→guest TCP+UDP services** → `"user"` (SLIRP + `hostfwd`).
 *   Keep `"user"` first (ether1) so RouterOS' DHCP client gets `10.0.2.15`.
 * - **Host needs to see guest L2 frames** (MNDP, MAC-Telnet, raw Ethernet,
 *   broadcasts) → `{type:"socket-connect", port}` against a host TCP server
 *   (rootless, cross-platform; recipe in `docs/mndp.md`).
 * - **L2 link between two VMs** → `{type:"socket", name}`, a named link whose
 *   transport (`dgram`, `listen-connect`, `mcast`) is fixed when the name is created;
 *   or `socket-listen`/`socket-connect`/`socket-mcast` for a raw netdev.
 * - **Real LAN / DHCP-from-host presence** → `"shared"` or `{type:"bridged", iface}`
 *   (rootless via socket_vmnet on macOS / pre-created TAP on Linux).
 *
 * Note: receiving guest-*originated* UDP (e.g. a guest replying to `10.0.2.2`)
 * needs no extra NIC and no forward — see {@link ChrInstance.hostGatewayIp}.
 */
export type NetworkSpecifier =
	/** SLIRP user-mode NAT + `hostfwd` port mapping. Management default; the only
	 *  NIC that makes `extraPorts`/`--forward` reachable. Terminates Layer 2. */
	| "user"
	/** L2 socket pair between two VMs sharing a registered `name` (`quickchr networks sockets`). */
	| { type: "socket"; name: string }
	/** Low-level QEMU `socket` netdev that binds and listens on loopback (`127.0.0.1:port`), for a
	 *  peer on this host: a VM, or a host process that connects to it (#355). */
	| { type: "socket-listen"; port: number }
	/** Low-level QEMU `socket` netdev that connects to `127.0.0.1:port`. The
	 *  rootless, cross-platform way for a host process to receive guest L2 frames. */
	| { type: "socket-connect"; port: number }
	/** Multi-VM L2 segment over UDP multicast, joined and sent on loopback. Works on
	 *  Linux only: **broken on macOS** (QEMU binds the group address, and macOS refuses
	 *  sends from it) and refused on Windows (Winsock refuses that bind). */
	| { type: "socket-mcast"; group: string; port: number }
	/** NAT'd L3 with DHCP from the host; resolves to socket_vmnet/vmnet (macOS) or TAP (Linux). */
	| "shared"
	/** L2 bridged onto a host interface; resolves like `"shared"` but bridged. */
	| { type: "bridged"; iface: string }
	/** Explicit macOS vmnet-shared (bypasses resolution; runs QEMU as root). */
	| "vmnet-shared"
	/** Explicit macOS vmnet-bridged (bypasses resolution; runs QEMU as root). */
	| { type: "vmnet-bridged"; iface: string }
	/** Pre-created user-owned TAP on Linux (no quickchr setup). */
	| { type: "tap"; ifname: string };

/** Carrier state for `ChrInstance.link()` (#334). */
export type LinkState = "up" | "down";

/** Packet-capture state of a NIC's filter (#338): recording or paused. */
export type CaptureState = "on" | "off";

/** Which way `ChrInstance.fault()` drops frames on a NIC (#369), named from the guest:
 *  `egress` is what the guest sends, `ingress` what is delivered to it. */
export type FaultDrop = "egress" | "ingress" | "both";

/** A fault on one NIC (#369): every frame in the given direction is dropped while
 *  carrier stays up on both ends — a half-failed optic, which `link()` can't make. */
export interface NicFault {
	drop: FaultDrop;
}

/** Packet capture on one NIC (#338): QEMU's `filter-dump` writes every frame that
 *  crosses the NIC, both directions and full frames, to a libpcap file. Set when the
 *  machine is created and persisted; every QEMU start creates the filter and a new file.
 *  Switch it at run time with `ChrInstance.capture()`. */
export interface NicCaptureOptions {
	/** Whether the filter records from boot. Default `"on"`. `"off"` still creates the
	 *  filter (and an empty file), ready for `capture(port, "on")`. */
	start?: CaptureState | undefined;
	/** Directory for this NIC's files instead of `<machineDir>/captures`. Created if
	 *  missing; files there are named `<machine>-<port>-<stamp>.pcap`, and quickchr never
	 *  deletes or overwrites them. A relative path is resolved when the machine is created.
	 *  QEMU's option syntax can't carry a comma in a CLI value, so `capture-dir=` refuses
	 *  one (this option does not). */
	dir?: string | undefined;
}

/** Duplex a virtio NIC reports to the guest (QEMU `virtio-net-pci,duplex=`). */
export type NicDuplex = "full" | "half";

/** Link properties a virtio NIC reports to the guest (#335).
 *
 *  These set what RouterOS reads as the port's rate and duplex. They do not shape
 *  bandwidth. Each one is independently optional. Omitted means QEMU's own default:
 *  no rate, and duplex unknown, which RouterOS shows as `full-duplex: no`. That
 *  default is why an 802.3ad bond gives a member LACP key 0 and never forms; set both
 *  (e.g. `speed: 10000, duplex: "full"`) on every bond member. */
export interface NicProperties {
	/** Reported link speed in Mbps (QEMU `speed=`): a positive integer up to
	 *  2147483647. */
	speed?: number | undefined;
	/** Reported duplex (QEMU `duplex=`). */
	duplex?: NicDuplex | undefined;
	/** Packet capture with QEMU `filter-dump` (#338). `true` is `{ start: "on" }`. */
	capture?: true | NicCaptureOptions | undefined;
	/** A RouterOS DHCP client on this NIC, added at first boot (#258). Absent means the
	 *  automatic choice: on for `shared`, `bridged`, `vmnet-shared` and `vmnet-bridged`,
	 *  off for `socket*` and `tap`. `false` is refused on the user NIC, whose address
	 *  hostfwd needs. CLI: `dhcp=on|off`. */
	dhcp?: boolean | undefined;
	/** The client's `default-route-distance` (1-255), replacing the one computed from
	 *  the NIC's position (#258). Implies `dhcp: true`. CLI: `route-distance=<n>`. */
	routeDistance?: number | undefined;
	/** `false` gives the client an address but no default route (RouterOS
	 *  `add-default-route=no`) (#258). Implies `dhcp: true`. CLI: `default-route=yes|no`. */
	defaultRoute?: boolean | undefined;
	/** A static IPv4 address in CIDR form (`10.58.0.1/24`), added to this NIC with
	 *  `/ip/address/add` at first boot (#448). No default route or gateway. Turns off the
	 *  NIC's automatic DHCP client, so it is refused with `dhcp: true`, `routeDistance`
	 *  or `defaultRoute`, and on the user NIC. One per NIC. CLI: `address=<ip>/<prefix>`. */
	address?: string | undefined;
}

/** The DHCP client quickchr configures on one NIC at first boot (#258), computed
 *  when the machine is created and persisted on {@link NetworkConfig.dhcpClient}. */
export interface NicDhcpClient {
	/** RouterOS `default-route-distance`. Written only when `defaultRoute` is true. */
	distance: number;
	/** RouterOS `add-default-route` (`yes`/`no`). */
	defaultRoute: boolean;
}

/** One NIC as `StartOptions.networks` takes it: a {@link NetworkSpecifier}, or an
 *  object form carrying {@link NicProperties} as well (#335).
 *
 *  Every object specifier takes the properties directly
 *  (`{type:"socket", name:"x", speed:10000, duplex:"full"}`). The string shorthands
 *  have object equivalents for this: `{type:"user"}`, `{type:"shared"}` and
 *  `{type:"vmnet-shared"}`. Plain `"user"` remains valid and means the same NIC. */
export type NetworkInput =
	| NetworkSpecifier
	| (Extract<NetworkSpecifier, object> & NicProperties)
	| ({ type: "user" | "shared" | "vmnet-shared" } & NicProperties);

/** Result of resolving a NetworkSpecifier on a specific platform. */
export interface ResolvedNetwork {
	/** QEMU -netdev and -device argument pairs. */
	qemuNetdevArgs: string[];
	/** socket_vmnet daemon socket this NIC attaches to with `-netdev stream`. QEMU's
	 *  stream client does not fail at startup when the socket is dead, so launch probes
	 *  this path before spawning (`assertSocketVmnetReachable`). */
	socketVmnetPath?: string;
	/** The named `listen-connect` link and loopback port this NIC listens on with
	 *  `-netdev stream,server=on` (#356). QEMU binds that listener asynchronously: a port
	 *  already in use leaves QEMU running with the error only in `info network`, where
	 *  the legacy `socket,listen=` exited at startup. So launch checks the port before
	 *  spawning and the listener's state after. */
	streamListen?: {
		link: string;
		port: number;
		/** QEMU 9.0+ reports `initializing`, then `listening` or `error: …`. QEMU 8.x
		 *  reports nothing while bound with no peer, and `connection error` on failure. */
		reportsListening: boolean;
	};
	/** If the specifier was downgraded (e.g. shared → user), details are here. */
	downgraded?: { from: string; reason: string };
	/** MAC address override for deterministic addressing (socket_vmnet DHCP). */
	mac?: string;
}

/** A single network interface in a machine's config. */
export interface NetworkConfig {
	/** The user-specified intent (stored in machine.json for re-resolution on restart). */
	specifier: NetworkSpecifier;
	/** QEMU netdev id (net0, net1, ...). */
	id: string;
	/** Locally-administered MAC, assigned at creation and persisted so it survives
	 *  restart. Without it QEMU hands every guest the same default sequence and two
	 *  machines on one L2 segment collide — see `deriveMac` in `network.ts` (#154).
	 *  Never reassigned: changing it on a booted machine orphans RouterOS's interface
	 *  identity. Absent on machines created before #154, which keep QEMU's defaults. */
	mac?: string;
	/** Reported link speed in Mbps (#335). Set at creation and persisted; absent
	 *  emits no `speed=`, which is QEMU's default and every machine's before #335. */
	speed?: number;
	/** Reported duplex (#335). Same persistence and default as `speed`. */
	duplex?: NicDuplex;
	/** Packet capture (#338), normalized: set at creation and persisted. `dir` is
	 *  absolute when present; absent means `<machineDir>/captures`. */
	capture?: { start: CaptureState; dir?: string };
	/** The DHCP client quickchr configures on this NIC at first boot (#258): added on a
	 *  real NIC, or ether1's own client re-set on the user NIC. Computed at creation
	 *  from the NIC's position and options, and persisted, so a later change to the
	 *  numbering rule cannot renumber an existing machine. Absent means quickchr leaves
	 *  the NIC alone, which is every machine created before #258. */
	dhcpClient?: NicDhcpClient;
	/** The static IPv4 address quickchr adds to this NIC at first boot (#448), as
	 *  `<ip>/<prefix>` in canonical form. Persisted at creation from the `address`
	 *  option; absent on every machine created before #448. */
	staticAddress?: string;
	/** The capture file of this NIC's latest QEMU start (#338). Written at each launch
	 *  and kept after the machine stops, so the last capture can be found. */
	captureFile?: string;
	/** Resolved QEMU args (populated at launch time, not persisted). */
	resolved?: ResolvedNetwork;
}

/** A NIC change on an existing, stopped machine (#408): `ChrInstance.changeNetworks()`. */
export interface NetworkChange {
	/** NICs to add after the existing ones, in the form `StartOptions.networks` takes
	 *  (NIC options included). Applied after `remove`. */
	add?: NetworkInput[] | undefined;
	/** NICs to remove: `"etherN"` (or `"N"`), or a transport specifier that matches
	 *  exactly one NIC. Only the last NICs can be removed, on any stopped machine (a NIC's
	 *  PCI slot and `etherN` are its position), and never the user-mode NIC. */
	remove?: Array<string | NetworkSpecifier> | undefined;
}

/** What `ChrInstance.changeNetworks()` did (#408). */
export interface NetworkChangeResult {
	/** The machine's NICs after the change, in `etherN` order. */
	networks: NetworkConfig[];
	/** The ports added, e.g. `["ether3"]`. */
	added: string[];
	/** The removed NICs as they were, each with its `etherN` before the change. */
	removed: Array<{ port: string; network: NetworkConfig }>;
	/** True when the machine has not booted since it was created or cleaned, so the new
	 *  NICs' first-boot DHCP clients and static addresses apply at the next start. */
	firstBoot: boolean;
	/** On a booted machine: RouterOS commands that give the new NICs the DHCP clients
	 *  `add` would have planned, to run after the next start. Empty otherwise. */
	guestCommands: string[];
	/** What the change did not do, e.g. no DHCP client on a version without provisioning. */
	warnings: string[];
}

/** Physical network interface detected on the host. */
export interface HostInterface {
	/** OS device name (e.g. en0, eth0). */
	device: string;
	/** Human-readable port name (e.g. "Wi-Fi", "Thunderbolt 1"). */
	name: string;
	/** MAC address. */
	mac?: string | undefined;
	/** Interface alias for --add-network convenience: "wifi", "ethernet", or undefined. */
	alias?: "wifi" | "ethernet" | undefined;
	/** Link state from `ifconfig` (`status: active`); undefined when it reports none. */
	active?: boolean | undefined;
}

/** socket_vmnet sockets found on macOS. Detection keys on the sockets: QEMU attaches
 *  to them with `-netdev stream`, so neither binary is needed to use a network. A
 *  socket file can outlive its daemon; whether it accepts is `probeSocketVmnet()`'s job. */
export interface SocketVmnetInfo {
	/** `socket_vmnet_client` binary, when one is installed. Informational only. */
	client?: string | undefined;
	/** `socket_vmnet` daemon binary, when one is found. Informational only. */
	daemon?: string | undefined;
	/** Shared-mode socket file, when present. */
	sharedSocket?: string | undefined;
	/** Map of interface name → bridged socket file. */
	bridgedSockets: Record<string, string>;
}

/** What a connect to a socket_vmnet socket found. */
export type SocketVmnetState =
	/** A daemon accepted the connection. */
	| "accepting"
	/** No socket file. */
	| "missing"
	/** The file exists but nothing is listening: the daemon stopped or crashed. */
	| "refused"
	/** The daemon is up but this user may not connect (its `--socket-group`). */
	| "denied"
	/** No answer within the probe timeout. */
	| "timeout";

export interface SocketVmnetProbe {
	state: SocketVmnetState;
	/** errno code behind a failed probe (ECONNREFUSED, EACCES, ...). */
	code?: string;
}

/** A single host→guest port forward, realized as one QEMU SLIRP `hostfwd`
 *  directive (`hostfwd=<proto>::<host>-:<guest>`).
 *
 *  This is the programmatic equivalent of one CLI `--forward` spec. Build them
 *  by hand, or parse spec strings with {@link parseForwardSpec} (single port) /
 *  {@link expandForwardSpec} (port ranges). Forwards only reach the guest over a
 *  user-mode (`"user"`) NIC — see the networking recipes guide
 *  (`docs/networking-recipes.md`) for which mechanism fits which traffic shape. */
export interface PortMapping {
	/** Label for this forward; also the key in `MachineState.ports` and what
	 *  `quickchr list` shows. Must be unique within a machine. */
	name: string;
	/** Host-side port. `0` (or omitted) auto-allocates from the instance's port block. */
	host: number;
	/** Guest-side (RouterOS) port the forward targets. */
	guest: number;
	/** Transport — carried verbatim into the `hostfwd` directive. `udp` is fully
	 *  supported (e.g. SNMP, syslog, bandwidth-test data ports). */
	proto: "tcp" | "udp";
}

/** A named **guest→host** receive slot (#299) — the reverse of a {@link PortMapping}.
 *
 *  The guest sends to the user-mode gateway `10.0.2.2:<port>` and SLIRP delivers it to
 *  host loopback `127.0.0.1:<port>` (SLIRP does not translate the port, so one number
 *  serves both sides). SLIRP rewrites the source to `127.0.0.1:<ephemeral>`, so the
 *  destination port is the only thing that tells two machines apart — hence one slot
 *  per machine, unique across quickchr.
 *
 *  quickchr only **reserves** the port: it never binds it and never emits a `hostfwd`
 *  for it. The listener binds it, **unconnected** (`recvfrom`, not `connect`). Turn
 *  CLI-style `--receive` specs into this with {@link parseReceiveSpec}. */
export interface ReceivePort {
	/** Lowercase label, unique per machine (e.g. `"tzsp"`). The descriptor's key. */
	name: string;
	/** Host port the listener binds on loopback; also the port the guest sends to. */
	port: number;
	proto: "tcp" | "udp";
}

/** Descriptor/`ChrInstance.receive` form of a {@link ReceivePort} — where the guest
 *  sends and where the host listens. `null`-free: a machine without a user-mode NIC
 *  cannot hold receive slots. */
export interface ReceiveEndpoint {
	transport: "tcp" | "udp";
	/** Host address to bind — always loopback. Bind it unconnected. */
	host: string;
	hostPort: number;
	/** Address the guest sends to — the user-mode gateway. */
	guestHost: string;
	guestPort: number;
}

/** The host as seen from inside a guest, for the descriptor (#299). */
export interface HostGateway {
	/** `"10.0.2.2"` — QEMU user-mode gateway. */
	address: string;
	/** Host interface where gateway-relayed traffic can be captured (`"lo0"` on macOS,
	 *  `"any"` elsewhere) — same value as {@link ChrInstance.captureInterface}. */
	captureInterface: string;
}

/** Default RouterOS service ports and their offset within a port block. */
export const SERVICE_PORTS = {
	http: { guest: 80, offset: 0, proto: "tcp" as const },
	https: { guest: 443, offset: 1, proto: "tcp" as const },
	ssh: { guest: 22, offset: 2, proto: "tcp" as const },
	api: { guest: 8728, offset: 3, proto: "tcp" as const },
	"api-ssl": { guest: 8729, offset: 4, proto: "tcp" as const },
	winbox: { guest: 8291, offset: 5, proto: "tcp" as const },
} as const;

export type ServiceName = keyof typeof SERVICE_PORTS;
export const SERVICE_NAMES = Object.keys(SERVICE_PORTS) as ServiceName[];

/** Ports per instance block for allocation. */
export const PORTS_PER_BLOCK = 10;

/** IANA-unregistered ranges a new machine's port block is taken from, in order, whole
 *  10-port blocks only (#56). 5915–5962 (QEMU's `-vnc :N`) and 98xx (tikoci `/app`
 *  container ports) are left out on purpose. Machines created before 0.9 keep their
 *  saved 9100-range blocks. */
export const PORT_BLOCK_RANGES: ReadonlyArray<readonly [first: number, last: number]> = [
	[8810, 8872],
	[8504, 8553],
	[8616, 8664],
	[9451, 9499],
	[9763, 9799],
	[9701, 9746],
	[6717, 6766],
];

/** Scanned upward in 10-port blocks once {@link PORT_BLOCK_RANGES} is used up. */
export const OVERFLOW_PORT_RANGE: readonly [first: number, last: number] = [10000, 32759];

/** The first block a new machine gets on an empty host. */
export const DEFAULT_PORT_BASE = 8810;

/** Offsets of every port block kept for QEMU's monitor, serial and QGA (#57). On Windows
 *  they carry those channels over TCP; elsewhere they are never bound — reserved on every
 *  OS so a machine's layout does not depend on the host it was made on. Never handed out
 *  as an extra. */
export const IPC_BLOCK_OFFSETS = { monitor: 6, serial: 7, qga: 8 } as const;

/** Where the first auto-placed extra forward goes. Later ones fill a second whole block
 *  (and a third, …) at its +0..+5 and +9 (`EXTRA_BLOCK_OFFSETS`). */
export const FIRST_EXTRA_OFFSET = 9;

/** QEMU user-mode (SLIRP) gateway — the host's address as seen from inside a guest.
 *  Fixed by QEMU's built-in 10.0.2.0/24 user network; surfaced on a running instance
 *  as {@link ChrInstance.hostGatewayIp}. */
export const HOST_GATEWAY_IP = "10.0.2.2";

/**
 * TCP endpoint for QEMU IPC channels on Windows.
 * Used instead of named pipes when QEMU's Winsock bind() can't handle \\.\pipe\ paths.
 * Offsets within the port block: monitor=+6, serial=+7, qga=+8.
 */
export type ChannelTcpEndpoint = { host: string; port: number };

// --- Disk ---

export type BootDiskFormat = "raw" | "qcow2";

/** Information about a single QEMU snapshot stored in a qcow2 disk image.
 *
 *  Populated by parsing QEMU monitor `info snapshots` output or
 *  `qemu-img info --output=json`.  The `vmStateSize` field gives a rough
 *  indication of how much guest state has changed — larger values typically
 *  mean more RAM pages were dirty at snapshot time. */
export interface SnapshotInfo {
	/** Numeric snapshot ID (assigned by QEMU, monotonically increasing). */
	id: string;
	/** Human-readable tag / name (the string passed to `savevm`). */
	name: string;
	/** Size of the saved VM state in bytes.  Gives a rough sense of how "heavy"
	 *  the snapshot is — proportional to the amount of dirty guest RAM at save time. */
	vmStateSize: number;
	/** When the snapshot was created (ISO 8601 string). */
	date: string;
	/** Guest VM clock at snapshot time, formatted as `HH:MM:SS.mmm`. */
	vmClock: string;
	/** Instruction count at snapshot time, or `undefined` if QEMU reported `--`. */
	icount?: number | undefined;
}

// --- Machine State ---

export interface MachineConfig {
	name: string;
	version: string;
	arch: Arch;
	cpu: number;
	mem: number;
	/** @deprecated Use `networks` instead. Kept for backward compat with old machine.json. */
	network?: NetworkMode;
	/** Network interfaces for this machine. Default: single user-mode NIC. */
	networks: NetworkConfig[];
	ports: Record<string, PortMapping>;
	packages: string[];
	/** Install all packages from all_packages.zip on first boot. */
	installAllPackages?: boolean | undefined;
	deviceMode?: DeviceModeOptions | undefined;
	/** passwordStored marks an externalized password; its display placeholder is never user data. */
	user?: { name: string; password: string; passwordStored?: true | undefined } | undefined;
	disableAdmin?: boolean | undefined;
	/** Managed-login intent, recorded at `add()`/`start()`. Same rule as
	 *  {@link StartOptions.secureLogin}: only an explicit `true` creates the account. */
	secureLogin?: boolean | undefined;
	/** Identity intent, recorded at `add()`/`start()` and by the first-boot run that
	 *  provisions (the merged value it honored), so `clean()` replays it (#265). Same
	 *  rule as {@link StartOptions.identity}: only an explicit `false` has an effect. */
	identity?: boolean | undefined;
	portBase: number;
	/** Further whole blocks this machine owns, for auto-placed extra forwards past the
	 *  one at `portBase + 9` (#407). Absent when it has none, and in machine.json written
	 *  before 0.9. */
	extraPortBases?: number[] | undefined;
	excludePorts: ServiceName[];
	extraPorts: PortMapping[];
	/** Guest→host receive slots (#299): reserved, never bound by quickchr and never a
	 *  `hostfwd`. Absent in machine.json written before receive slots existed. Can change on a running
	 *  machine (`ChrInstance.addReceivePort()`), unlike `ports`. */
	receivePorts?: ReceivePort[] | undefined;
	/** License level requested at `add()`/`start()` — intent, applied on first boot
	 *  and re-applied after `clean()`. Only the level is recorded: MikroTik.com
	 *  credentials are never persisted here and are resolved at boot (env vars, then
	 *  the secret store). */
	license?: LicenseLevel | undefined;
	/** License level read back from the guest after it was applied — a fact about the
	 *  current disk, cleared by `clean()`. */
	licenseLevel?: LicenseLevel | undefined;
	/** Boot disk size override (e.g. "512M", "2G"). Requires `qemu-img` on the host.
	 *  When set, the boot disk is converted from raw to qcow2. */
	bootSize?: string | undefined;
	/** Extra blank disk sizes (e.g. ["512M", "1G"]). Requires `qemu-img` on the host.
	 *  Extra disks are always created as qcow2 images. */
	extraDisks?: string[] | undefined;
	/** Format of the boot disk — raw by default, qcow2 when resized. */
	bootDiskFormat?: BootDiskFormat;
	/** Extra QEMU argv elements recorded by `add --qemu-arg`, reused on every boot
	 *  unless a `start` call passes its own `qemuArgs` for that session (session
	 *  replaces stored for that boot). Appended verbatim after quickchr's own args. */
	qemuArgs?: string[] | undefined;
	/** PCI slot layout the machine was created with (`PCI_LAYOUT_VERSION` in pci-layout.ts,
	 *  #257): every disk, NIC and the QGA channel at a fixed slot. Absent on machines created
	 *  before it, which keep QEMU's own placement for their lifetime. */
	pciLayout?: number | undefined;
	/** Whether the machine's `virtio-net-pci` NICs load QEMU's iPXE option ROM
	 *  (`efi-virtio.rom`, #327). Machines created since #327 record `false`: no ROM, so no
	 *  x86 SeaBIOS network boot and no `ipxe-qemu` package needed (arm64 network boot is
	 *  EDK2's own, and depends on the CPU: DESIGN.md decision 14). Absent on machines created
	 *  before it, which keep the ROM for their lifetime: a VM snapshot taken with the ROM
	 *  does not load without it (`Unknown ramblock "…/virtio-net-pci.rom"`). */
	nicOptionRom?: boolean | undefined;
}

/** One provisioning step, as recorded on {@link ProvisioningRecord.steps}. */
export type ProvisioningStep =
	| "packages"
	| "deviceMode"
	| "license"
	| "user"
	| "disableAdmin"
	| "secureLogin"
	/** `/system/identity` set to the machine name. A passenger (#265): it runs only
	 *  when another step makes quickchr provision, and never on its own. */
	| "identity"
	/** DHCP clients on real NICs, and the user NIC's client moved to distance 100
	 *  (#258). Planned at creation on {@link NetworkConfig.dhcpClient}. */
	| "dhcpClients"
	/** Static IPv4 addresses on NICs (#448). Planned at creation on
	 *  {@link NetworkConfig.staticAddress}; no route is added. */
	| "staticAddresses";

/**
 * What provisioning actually landed on the *current* guest disk (#176).
 *
 * Absent means the guest has never been provisioned. `clean()` clears it along with
 * the disk, which is what reopens the provisioning window — `lastStartedAt` cannot
 * carry this, because it records that QEMU was launched, not that the guest was
 * configured, and the two come apart at every `clean()`.
 */
export interface ProvisioningRecord {
	/** ISO timestamp of the last time quickchr applied provisioning to this disk —
	 *  a first-boot run, or a post-boot step such as `setDeviceMode()`. */
	at: string;
	/** Steps that have run on this disk, accumulated: a first-boot run stamps the set
	 *  it applied, and a post-boot step adds itself. Not a full inventory of the guest —
	 *  a step absent here was not applied *by quickchr*, which is a weaker claim than
	 *  "not present". */
	steps: ProvisioningStep[];
}

/**
 * Facts about the SSH keypair quickchr generated and installed for its managed
 * user during provisioning. Persisted on {@link MachineState} so consumers (the
 * #71 descriptor contract) can advertise SSH private-key batch auth as usable —
 * but only when `batchVerified` is true. See `test/lab/ssh-keys/REPORT.md`.
 */
export interface ManagedSshKey {
	/** Absolute path to the private key on the host (public key is `${path}.pub`). */
	privateKeyPath: string;
	/** Key algorithm. Currently always `ed25519` — grounded across quickchr's
	 *  provisioning floor and current stable in REPORT.md (issue #74). */
	algorithm: string;
	/** True only when a host-OpenSSH `BatchMode=yes` / `PasswordAuthentication=no`
	 *  login with this key actually succeeded — not merely that the key appears in
	 *  RouterOS's `/user/ssh-keys` listing. This is the signal #71 gates on. */
	batchVerified: boolean;
	/** ISO timestamp of the successful batch verification, when one happened. */
	verifiedAt?: string | undefined;
	/** SHA-256 (hex) of the private key file's bytes at that verification. The record
	 *  vouches only for that exact key: a different file at `privateKeyPath` (a repair
	 *  regenerating it, a restore) is not advertised until its own check passes. Absent
	 *  on records written before quickchr kept it. */
	privateKeyDigest?: string | undefined;
}

/** What {@link ChrInstance.setSecureLogin} did. */
export interface SecureLoginResult {
	/** The login quickchr used before the call (`admin`, an `--add-user` user, or `quickchr`). */
	previousUser: string;
	/** True when the call created the `quickchr` user; false when it already existed. */
	createdUser: boolean;
	/** The persisted managed-key fact. `batchVerified` is always true on return. */
	managedSshKey: ManagedSshKey;
}

export interface MachineState extends MachineConfig {
	createdAt: string;
	/** Last QEMU spawn. Stamped before the guest is known to have booted, so it says
	 *  nothing about whether the guest was configured — see {@link provisioning}.
	 *  Cleared by `clean()`, which replaces the disk that boot belonged to. */
	lastStartedAt?: string | undefined;
	/** Provisioning that landed on the current disk, if any (#176). */
	provisioning?: ProvisioningRecord | undefined;
	/** Last `clean()`, which reset the disk to the factory image. */
	cleanedAt?: string;
	status: "stopped" | "running" | "error";
	pid?: number | undefined;
	/** Live marker: QEMU was started with `frozen: true` (`start --frozen`) and is
	 *  held at reset (`-S`), awaiting `continue()`. Per-boot intent like
	 *  `wait: false`, not persisted config — stopping clears it, and a later
	 *  plain `start` boots normally. `status` stays `"running"` while frozen. */
	frozen?: boolean | undefined;
	/** Live marker: a booted guest was paused by `pause()` (`quickchr pause`, monitor
	 *  `stop`) and awaits `continue()`. Not `frozen`: a frozen guest never booted and
	 *  QEMU carries `-S` and a gdbstub; a paused guest was running RouterOS and its
	 *  QEMU is an ordinary launch. Cleared by `continue()`, `reset()` and anything
	 *  that stops QEMU. `status` stays `"running"` while paused. */
	paused?: boolean | undefined;
	/** Live marker: this QEMU was recorded at its spawn and is still in its startup check
	 *  (#480). The save after the check drops it; it stays if the start was interrupted. */
	launching?: boolean | undefined;
	/** Path to the machine directory. */
	machineDir: string;
	/** Accelerator resolved for the most recent boot ("kvm" | "hvf" | "tcg"). */
	lastAccel?: string;
	/** Wall-clock ms from QEMU spawn to REST-ready for the most recent boot. */
	lastBootMs?: number | undefined;
	/** Managed SSH key installed during provisioning, if any (issue #74). */
	managedSshKey?: ManagedSshKey | undefined;
}

// --- Start Options ---

/**
 * Options for creating and starting a CHR instance.
 *
 * Boot-only options (version, arch, cpu, mem, networks, disks) work with any RouterOS 7.x.
 * Post-boot provisioning options (packages, user, license, deviceMode) require RouterOS ≥ 7.20.8
 * and will throw if used with an older version.
 *
 * When `installAllPackages` is set, boot time increases significantly (full package install
 * requires SCP upload + reboot cycle, typically 60–120s extra on native acceleration).
 */
export interface StartOptions {
	/** RouterOS version to use (e.g. "7.22.1"). Takes precedence over `channel`:
	 *  passing both uses `version` and warns that `channel` was ignored.
	 *  As a convenience, a channel name (e.g. "long-term") is also accepted here and
	 *  resolves the same as `channel: "long-term"` — but this emits a warning, since
	 *  `channel` is the self-documenting field for that case. */
	version?: string | undefined;
	/** Release channel to resolve latest version from. Default: "stable". */
	channel?: Channel | undefined;
	/** Guest architecture. Default: the physical host's, from `hostChrArch()` (arm64 on
	 *  Apple Silicon, including an x64 Bun under Rosetta; x86 on Intel/AMD).
	 *  Pass `"auto"` as an explicit synonym for the default — useful when an agent or
	 *  caller wants to state the intent rather than omit the field. */
	arch?: Arch | "auto" | undefined;
	/** Instance name. Auto-generated from version+arch if omitted. Must not start with "-". */
	name?: string | undefined;
	/** Number of virtual CPUs. Default: 1. */
	cpu?: number | undefined;
	/** Memory in MiB. Default: 512 (1024 for cross-arch TCG emulation). */
	mem?: number | undefined;
	/** Run QEMU in background (true, default) or foreground with serial console on stdio (false).
	 *  This only decides where the serial console goes — it never made `start()` return
	 *  sooner. That is {@link StartOptions.wait}. */
	background?: boolean;
	/** Wait for the guest to become ready before resolving (true, default). `false`
	 *  resolves as soon as QEMU is confirmed running — past `spawnQemu`'s early-exit
	 *  check, with state and ports persisted — and leaves readiness to the caller, e.g.
	 *  `centrs retrieve --quickchr <name> /system/resource --wait 5m` (#159).
	 *
	 *  Provisioning runs against the booted guest, so it cannot be combined with
	 *  `wait: false` — including first-boot options `add()` recorded. Both are refused
	 *  (`INVALID_ARGUMENT`) rather than silently skipped, as is `background: false`,
	 *  which blocks on the serial console regardless. */
	wait?: boolean | undefined;
	/** Extra packages to install after boot.
	 *  This is quickchr provisioning, so it is validated/tested on RouterOS 7.20.8+ only. */
	packages?: string[];
	/** Install all packages from the all_packages ZIP (overrides packages[]).
	 *  On the first start of an `add()`-created machine, leaving this unset keeps what
	 *  `add()` recorded; an explicit `false` overrides it. The same holds for
	 *  `disableAdmin` and `secureLogin`.
	 *  This is quickchr provisioning, so it is validated/tested on RouterOS 7.20.8+ only. */
	installAllPackages?: boolean | undefined;
	/** Create a user after boot.
	 *  This is quickchr provisioning, so it is validated/tested on RouterOS 7.20.8+ only. */
	user?: { name: string; password: string } | undefined;
	/** Disable the default admin account after boot.
	 *  This is quickchr provisioning, so it is validated/tested on RouterOS 7.20.8+ only. */
	disableAdmin?: boolean | undefined;
	/** Create a 'quickchr' managed account with a generated password. **Only an explicit
	 *  `true` does this.** Unset and `false` are the same: the machine keeps the factory
	 *  `admin` login with an empty password (exec still works). The CLI resolves the
	 *  `secure-login` setting into this field, so it can be `true` without the flag.
	 *  This is the one statement of the rule — `MachineState.secureLogin` and
	 *  `provision()` point here.
	 *  Enabling the managed login path is quickchr provisioning, so it is validated/tested
	 *  on RouterOS 7.20.8+ only. */
	secureLogin?: boolean | undefined;
	/** Set the RouterOS `/system/identity` to the machine name when quickchr provisions
	 *  this machine (#265). **Only an explicit `false` has an effect**: it skips the
	 *  rename. Unset and `true` are the same default. The identity never makes quickchr
	 *  provision on its own: a start with no other provisioning step (no packages,
	 *  device-mode, license, user, `disableAdmin` or `secureLogin: true`) leaves the
	 *  current identity in place, and so does `set`. On a machine whose first boot has
	 *  passed, `false` asks for nothing and is accepted. The first-boot choice is kept
	 *  as {@link MachineConfig.identity}, so `clean()` replays it: an explicit `true`
	 *  overrides a stored `false`, and omitting it inherits the stored value.
	 *  CLI: `--no-identity`. */
	identity?: boolean | undefined;
	/** Convenience alias: `noAuth: true` is equivalent to `secureLogin: false` —
	 *  skip the managed `quickchr` user provisioning, leave admin password-less.
	 *  Self-documenting alternative for callers who find `secureLogin: false` cryptic.
	 *  When both are set, an explicit `secureLogin` value wins. */
	noAuth?: boolean;
	/** Starting port number for this instance's port block. Auto-allocated if omitted. */
	portBase?: number | undefined;
	/** Services to exclude from port mappings (e.g. ["winbox", "api-ssl"]). */
	excludePorts?: ServiceName[];
	/** Additional host→guest port forwards appended to the default service set —
	 *  the library equivalent of the CLI `--forward` flag. Each becomes one SLIRP
	 *  `hostfwd` directive and only works over a `"user"` NIC.
	 *
	 *  `proto` may be `"tcp"` or `"udp"`. To turn CLI-style spec strings into this
	 *  array, use {@link parseForwardSpec} (single port) or {@link expandForwardSpec}
	 *  (port ranges, e.g. dynamic UDP data ports). `WELL_KNOWN_GUEST_PORTS` /
	 *  {@link lookupGuestPort} resolve guest port + proto for common service names.
	 *
	 *  For *receiving* guest-originated UDP (no forward needed), see
	 *  {@link ChrInstance.hostGatewayIp} and `docs/networking-recipes.md`.
	 *  @example
	 *  extraPorts: [{ name: "snmp", host: 9161, guest: 161, proto: "udp" }]
	 *  @example
	 *  // dynamic UDP data ports via a range spec:
	 *  extraPorts: expandForwardSpec("btest:9200-9210:2000-2010/udp")
	 */
	extraPorts?: PortMapping[];
	/** Guest→host receive slots — the library equivalent of the CLI `--receive` flag
	 *  (#299). Reserved only (no `hostfwd`); needs a `"user"` NIC. Ports are explicit or
	 *  come from {@link WELL_KNOWN_RECEIVE_PORTS} via {@link parseReceiveSpec}, and must
	 *  not collide with any machine's forward or receive port (`PORT_CONFLICT`). On an
	 *  existing machine, slots not already recorded are added (same as
	 *  `ChrInstance.addReceivePort()`); a recorded name with a different port is refused.
	 *  @example
	 *  receivePorts: [parseReceiveSpec("tzsp")] // 37008/udp
	 */
	receivePorts?: ReceivePort[] | undefined;
	/** @deprecated Use `networks` instead. Kept for backward compatibility. */
	network?: NetworkMode;
	/** Network interfaces — the library equivalent of repeated `--add-network` flags.
	 *  Each entry becomes a NIC on the CHR, in order (so `networks[0]` is ether1).
	 *  Default (when omitted): a single `"user"` NIC.
	 *  When specified: count of entries = count of NICs (explicit control).
	 *
	 *  Keep `"user"` first for management/`hostfwd`; add a second NIC for L2 work.
	 *  See {@link NetworkSpecifier} for which specifier fits which traffic shape,
	 *  and `docs/networking-recipes.md` / `docs/mndp.md` for runnable recipes.
	 *  @example
	 *  // management + host-visible L2 (e.g. to receive MNDP on the host):
	 *  networks: ["user", { type: "socket-connect", port: hostTcpServerPort }]
	 *  @example
	 *  // an LACP bond member: RouterOS needs a reported rate and full duplex (#335)
	 *  networks: ["user", { type: "socket", name: "bond-a", speed: 10000, duplex: "full" }]
	 */
	networks?: NetworkInput[] | undefined;
	/** @deprecated Ignored — nothing ever read it, so it never installed anything (#193).
	 *  `quickchr doctor` lists missing host dependencies. To be removed in a later minor. */
	installDeps?: boolean;
	/** Print QEMU command and config without actually starting the VM. */
	dryRun?: boolean;
	/** Apply a CHR trial license after boot via /system/license/renew.
	 *  Pass a level string (e.g. "p1") to auto-resolve MikroTik credentials,
	 *  or a LicenseOptions object to supply credentials explicitly.
	 *  This is quickchr provisioning, so it is validated/tested on RouterOS 7.20.8+ only. */
	license?: LicenseInput | undefined;
	/** Configure /system/device-mode after boot. If omitted, CHR boots with RouterOS defaults (mode=advanced).
	 *  This is quickchr provisioning, so it is validated/tested on RouterOS 7.20.8+ only. */
	deviceMode?: DeviceModeOptions | undefined;
	/** Boot disk size override (e.g. "512M", "2G"). Requires `qemu-img` on the host.
	 *  Converts the boot disk to qcow2 before first boot. */
	bootSize?: string | undefined;
	/** Boot disk format. `qcow2` enables snapshots and resize; `raw` keeps the original raw image.
	 *  Raw boot disks cannot be resized. */
	bootDiskFormat?: BootDiskFormat;
	/** Extra blank disks to attach, specified as sizes (e.g. ["512M", "1G"]).
	 *  Requires `qemu-img` on the host. Extra disks are always qcow2. */
	extraDisks?: string[] | undefined;
	/** Extra milliseconds added to the computed boot timeout.
	 *  Useful on slow hosts where `defaultBootTimeout` underestimates actual boot time. */
	timeoutExtra?: number | undefined;
	/** Extra QEMU argv elements, one array entry per argv element, appended verbatim
	 *  (no splitting, no validation) after quickchr's own args.
	 *
	 *  On `add()` this is recorded to `machine.json` and reused every boot. On
	 *  `start()` of an existing machine it applies to that session only: when both
	 *  stored and session args exist, the session value replaces the stored one for
	 *  that boot (predictable; avoids duplicate-ID errors like two `-audiodev`
	 *  with the same id). When `start()` creates the machine, the value is both
	 *  used for that boot and recorded, like every other creation option.
	 *
	 *  An empty array means "not given", like `undefined`: `start({ qemuArgs: [] })`
	 *  on an existing machine boots with its stored args. To drop them, use
	 *  `quickchr set <m> --clear-qemu-args` (#370).
	 *
	 *  Ordering is load-bearing: passthrough goes last, so conflicting QEMU options
	 *  resolve last-wins (e.g. a duplicate `-M pc,...` merges over quickchr's `-M pc`).
	 *  A bad element surfaces as `SPAWN_FAILED` with the QEMU log tail. */
	qemuArgs?: string[] | undefined;
	/** Progress callback for status messages during start.
	 *  If not provided, messages go to console.log.
	 *  Debug-level messages (prefixed [debug]) are only emitted when QUICKCHR_DEBUG=1. */
	onProgress?: (message: string) => void;
	/** Boot frozen at reset (`-S`) with a gdbstub on `<machineDir>/gdb.sock`,
	 *  for harnesses that must touch the guest before RouterOS init runs (e.g.
	 *  RAM patching via gdb). Skips the boot wait entirely and resolves after
	 *  the spawn early-exit check, like `wait: false` — resume with
	 *  `continue()`. Refused with provisioning and with `background: false`.
	 *  Per-boot intent: never persisted, so a later plain `start` boots normally. */
	frozen?: boolean | undefined;
}

// --- Instance (runtime handle) ---

export interface ChrPorts {
	http: number;
	https: number;
	ssh: number;
	api: number;
	apiSsl: number;
	winbox: number;
	[key: string]: number;
}

// --- Descriptor v1 (centrs interface contract) ---
//
// Live, credential-bearing connection-handoff shape for a *running* CHR instance —
// the quickchr <-> centrs interface contract (issue #71). Full contract, per-service
// mapping rules, and scope boundaries: docs/centrs-interface.md.

/** Canonical service IDs for {@link Descriptor.services}, matching centrs' `--via`
 *  values verbatim. Exported as constants for TS ergonomics
 *  (`SERVICE_IDS.nativeApi === "native-api"`) while the serialized JSON key stays the
 *  canonical string. See docs/centrs-interface.md "Service naming decision". */
export const SERVICE_IDS = {
	restApi: "rest-api",
	nativeApi: "native-api",
	ssh: "ssh",
} as const;

/** Schema compatibility boundary for {@link Descriptor}. Changes within a version are
 *  additive-only (new optional fields/keys); bump only for a breaking restructure.
 *  See docs/centrs-interface.md "Forward-compat policy". */
export const QUICKCHR_DESCRIPTOR_VERSION = 1 as const;

/** Per-service endpoint shape, deliberately shared with centrs' internal
 *  `ServiceEndpoint` (tikoci/centrs#174) for `rest-api`/`native-api`. A consumer must
 *  gate on `available` before dialing — the `available: false` variant's extra fields
 *  are best-effort echoes, not a promise the endpoint is reachable.
 *  See docs/centrs-interface.md "ServiceEndpoint (rest-api, native-api)". */
export type ServiceEndpoint =
	| {
			available: true;
			/** Hostname/IP — always `"127.0.0.1"` for quickchr's SLiRP-forwarded loopback
			 *  ports. NOT a port; see the `PortMapping.host` naming-collision note in
			 *  docs/centrs-interface.md. */
			host: string;
			port: number;
			guestPort?: number;
			transport: "tcp" | "udp";
			/** true for https/apiSsl-backed endpoints, false otherwise. */
			tls: boolean;
			url?: string;
			source?: { provider: "quickchr"; portMappingName?: string };
			auth?: { username: string; password?: string; basic?: string; header?: string };
	  }
	| {
			available: false;
			unavailableReason: string;
			host?: string;
			port?: number;
			guestPort?: number;
			transport?: "tcp" | "udp";
			tls?: boolean;
			url?: string;
			source?: { provider: "quickchr"; portMappingName?: string };
	  };

/** SSH's per-endpoint shape. Extends the generic {@link ServiceEndpoint}'s
 *  available/host/port/transport/source discriminated union with an SSH-specific
 *  `auth` sub-shape substituted for the REST/native-api auth object — NOT an
 *  independent type. See docs/centrs-interface.md "SshServiceEndpoint". */
export type SshServiceEndpoint =
	| ({ available: true } & Omit<Extract<ServiceEndpoint, { available: true }>, "auth"> & {
				auth: {
					/** The login every service in this descriptor resolves (the stored login, as
					 *  REST and the native API use it); the snapshot's `state.user?.name ??
					 *  "admin"` when no usable credentials resolve. */
					username: string;
					/** `managedSshKey.privateKeyPath` — ONLY set when `batchVerified === true`
					 *  for the key file now at that path, and the key belongs to `username`.
					 *  Never emit an unverified path. */
					privateKeyPath?: string;
					/** Modes centrs *may* try (broader, not all vouched-for). */
					modes: Array<"private-key" | "agent-or-config" | "password">;
					/** The gate centrs enforces for `--via ssh` / `transfer --via sftp` — only
					 *  modes quickchr actually vouches for. */
					batchModes: Array<"private-key" | "agent-or-config">;
					passwordAvailable?: boolean;
				};
	  })
	| Extract<ServiceEndpoint, { available: false }>;

/** Generic extra port-forward listing beyond the three canonical `services` keys
 *  (e.g. `winbox`, or a user's `extraPorts`). Descriptor-specific shape — do not leak
 *  internal `PortMapping` field names (there, `host` is a port number; here it's a
 *  hostname). See docs/centrs-interface.md "CustomForward". */
export interface CustomForward {
	name: string;
	transport: "tcp" | "udp";
	host: string;
	hostPort: number;
	guestPort: number;
}

/** Topology-only awareness of a machine's network interfaces — declarative, not a
 *  resolved connection fact. Do not add `available`/`host`/`port` here; that would
 *  imply a resolved-connection promise quickchr can't keep for DHCP-assigned segments.
 *  See docs/centrs-interface.md "Multi-network awareness". */
export interface NetworkTopologyEntry {
	/** Matches `NetworkConfig.id` / boot order (`"net0"` = ether1). */
	id: string;
	/** Verbatim declared intent from `state.networks[].specifier`. */
	specifier: NetworkSpecifier;
}

/** Live, credential-bearing connection-handoff descriptor for a *running* CHR
 *  instance — the quickchr <-> centrs interface contract (issue #71).
 *  `descriptor()` only ever returns this running shape; stopped machines throw
 *  `MACHINE_STOPPED` as today. A missing machine name never reaches this type —
 *  `QuickCHR.get(name)` returns `undefined` for that case (a typed absent value;
 *  no separate `MACHINE_NOT_FOUND` throw from this surface).
 *  See docs/centrs-interface.md "Descriptor v1 shape". */
export interface Descriptor {
	descriptorVersion: 1;
	quickchr: { packageVersion: string };
	status: "running";

	name: string;
	version: string;
	arch: Arch;
	cpu: number;
	mem: number;
	pid: number | null;
	machineDir: string;
	createdAt: string;
	lastStartedAt: string | null;

	services: {
		"rest-api": ServiceEndpoint;
		"native-api": ServiceEndpoint;
		ssh: SshServiceEndpoint;
	};

	/** Only present when quickchr has forwards beyond the three `services` keys
	 *  above (e.g. `winbox`, or a user's `extraPorts`). */
	customForwards?: CustomForward[];
	/** Topology-only; SLiRP-forwarded connection facts stay in `services`. */
	networks?: NetworkTopologyEntry[];
	/** The host as seen from the guest (#299); `null` when the machine has no
	 *  user-mode NIC. Additive within descriptorVersion 1. */
	hostGateway?: HostGateway | null;
	/** Guest→host receive slots keyed by name (#299). Only present when the machine has
	 *  any. Bind `host:hostPort` **unconnected**; configure the guest to send to
	 *  `guestHost:guestPort`. */
	receive?: Record<string, ReceiveEndpoint>;
}

/** Return value of ChrInstance.queryLoad(). */
export interface ChrLoadSample {
	/** Host CPU percent across all virtual CPUs (0–100 × vCPU count). */
	cpuPercent: number;
	/** Balloon-reported guest memory in use, in MiB. */
	memUsedMb: number;
}

/** Options for an explicit guest shutdown. Library values do not read environment settings. */
export interface ShutdownOptions {
	/** Guest request + exit-wait budget in milliseconds (default 10,000).
	 * Lock acquisition and hard-stop escalation have separate bounded waits. */
	timeoutMs?: number;
}

export interface ShutdownResult {
	/** Observed guest exit is not a guarantee of application/storage durability. */
	outcome: "guest-exited" | "forced" | "already-stopped";
	/** Request failure can accompany successful guest exit (HTTP 400 interrupted). */
	requestError?: string;
}

/** Options for {@link ChrInstance.continue}. */
export interface ContinueOptions {
	/** Wait for REST-ready before resolving (true, default), mirroring `start()`'s
	 *  promise. `false` returns right after the monitor `cont`, leaving readiness
	 *  to the caller. A wait that never reaches REST is a genuine `BOOT_TIMEOUT`. */
	wait?: boolean;
	/** Extra milliseconds added to the computed boot timeout — the same knob as
	 *  `StartOptions.timeoutExtra`, for slow hosts where the default underestimates
	 *  the resume-to-ready time. */
	timeoutExtra?: number | undefined;
}

/** Options for `ChrInstance.reset()` — the same knobs as `continue()`. */
export type ResetOptions = ContinueOptions;

/**
 * Runtime handle for a CHR virtual machine.
 *
 * Returned by {@link QuickCHR.start}. Provides methods to interact with the running
 * (or stopped) instance: REST API calls, CLI command execution, QGA, serial console,
 * snapshots, licensing, and lifecycle management.
 *
 * After `QuickCHR.start()` resolves, the instance is REST-ready — all requested
 * provisioning (packages, license, device-mode, user creation) has completed —
 * unless it was started with `wait: false` or `frozen: true`, or is a RouterOS 6 guest (no REST:
 * `rest()` and REST `exec()` throw `REST_UNAVAILABLE`).
 */
export interface ChrInstance {
	name: string;
	state: MachineState;
	ports: ChrPorts;
	restUrl: string;
	sshPort: number;
	/** Port block base for this instance. Useful for picking L2 socket ports
	 *  that won't collide with this instance's management ports.
	 *  Each block occupies `PORTS_PER_BLOCK` (10) consecutive ports starting here.
	 *  @example
	 *  // Pick a socket port outside any running instance's block:
	 *  const socketPort = Math.max(...instances.map(i => i.portBase)) + PORTS_PER_BLOCK;
	 */
	portBase: number;
	/** Platform-appropriate network interface for capturing TZSP traffic from this instance.
	 *  `"lo0"` on macOS — QEMU user-mode (slirp) routes guest UDP through the host loopback.
	 *  `"any"` on Linux — TZSP arrives on whichever interface the host routes it to.
	 *  Pass directly to tshark: `tshark -i ${instance.captureInterface} -f "udp port 37008"`
	 *  Only meaningful when the instance has a user-mode (`"user"`) network interface. */
	captureInterface: string;
	/** QEMU user-mode (SLIRP) gateway IP — the host's address as seen from inside the VM.
	 *  Always `"10.0.2.2"` for QEMU slirp user-mode networking.
	 *
	 *  This is the general **guest→host UDP** primitive, not just for TZSP: any
	 *  datagram the guest sends to `10.0.2.2:<port>` is delivered to a host process
	 *  bound on loopback at `<port>` (capture it on {@link captureInterface}) with
	 *  **no `hostfwd` and no extra NIC**. The host socket must be left **unconnected**
	 *  (use `recvfrom`, not `connect`) — a connected socket filters out the
	 *  gateway-origin datagrams. This covers guest-originated UDP (syslog, NetFlow,
	 *  TZSP) and a guest server replying to the gateway. Recipe + lab evidence:
	 *  `docs/networking-recipes.md`, `examples/udp-gateway/`.
	 *  @example
	 *  // RouterOS TZSP sniffer streaming to the host:
	 *  await instance.exec(`/tool/sniffer/set streaming-server=${instance.hostGatewayIp}:37008`);
	 */
	hostGatewayIp: string;
	/** Guest→host receive slots keyed by name (#299), the same shape as the
	 *  descriptor's `receive`. Read from {@link state}, so it reflects
	 *  {@link addReceivePort}/{@link removeReceivePort} on this handle.
	 *  @example
	 *  const tzsp = instance.receive.tzsp; // { hostPort: 37008, guestHost: "10.0.2.2", ... }
	 *  if (!tzsp) throw new Error("no tzsp receive slot");
	 *  // filter-stream=yes keeps the sniffer from capturing its own TZSP stream.
	 *  await instance.exec(`/tool/sniffer/set streaming-enabled=yes filter-stream=yes streaming-server=${tzsp.guestHost}:${tzsp.guestPort}`);
	 *  await instance.exec("/tool/sniffer/start");
	 */
	readonly receive: Record<string, ReceiveEndpoint>;
	/** Reserve a guest→host receive slot on this machine (#299), running or stopped —
	 *  no QEMU change and no restart. Accepts a {@link ReceivePort} or a `--receive`
	 *  spec string (`"tzsp"`, `"tzsp:37009"`). Recording the same name and port again is
	 *  a no-op; the same name with a different port is `INVALID_RECEIVE_SPEC`; a port
	 *  any machine already uses is `PORT_CONFLICT` naming the next free port. Needs a
	 *  user-mode NIC. Returns the recorded slot. */
	addReceivePort(spec: ReceivePort | string): Promise<ReceivePort>;
	/** Drop a receive slot by name. Returns `false` when the machine had none by that name. */
	removeReceivePort(name: string): Promise<boolean>;
	/** Remove (by name) and add receive slots as one change, validated together and saved
	 *  once — a refused change leaves the machine's slots as they were, so moving a slot
	 *  (`{ remove: ["syslog"], add: ["syslog:5515"] }`) cannot lose it. Returns the
	 *  machine's slots afterwards. */
	changeReceivePorts(change: { add?: Array<ReceivePort | string> | undefined; remove?: string[] | undefined }): Promise<ReceivePort[]>;

	/** Add and remove NICs on this machine while it is stopped (#408), validated together
	 *  and saved once. Existing NICs keep their ids, MACs, PCI slots and first-boot plans;
	 *  a new NIC goes last. While the machine has not booted (or after `clean()`), a new
	 *  NIC takes the same DHCP and `address` options as on `add` and they apply at the
	 *  next start. On a booted machine those options are refused, and the result's
	 *  `guestCommands` say what to run in RouterOS instead. Refuses a running machine
	 *  (`MACHINE_RUNNING`), one created before fixed PCI slots, removing the user-mode NIC
	 *  or a NIC that has others after it (booted or not), and a second or non-ether1
	 *  user-mode NIC. */
	changeNetworks(change: NetworkChange): Promise<NetworkChangeResult>;
	/** Add one NIC: `changeNetworks({ add: [network] })`. */
	addNetwork(network: NetworkInput): Promise<NetworkChangeResult>;
	/** Remove one NIC: `changeNetworks({ remove: [nic] })`. */
	removeNetwork(nic: string | NetworkSpecifier): Promise<NetworkChangeResult>;

	/** Check or wait for readiness — REST, or a native-API login on RouterOS 6 (#182).
	 *  After `QuickCHR.start()` the returned instance is already ready, so this returns
	 *  immediately. Call it after `start({ wait: false })`, or as a safety check after a
	 *  manual stop/restart. */
	/** @param stats Optional out-param; each REST or native-API readiness probe is classified
	 *  into it (see diagnostics.ts BootProbeStats) so a failed wait can explain
	 *  whether the forwarded port ever answered. */
	waitForBoot(timeoutMs?: number, stats?: BootProbeStats): Promise<boolean>;
	/** Poll a condition until it returns true or the timeout elapses.
	 *  Retries every 2 s, swallowing errors from the condition function.
	 *  Returns `true` when the condition passes, `false` on timeout.
	 *
	 *  Useful for waiting on RouterOS state that isn't reflected in the boot readiness
	 *  check — e.g. waiting for a package to become active, a daemon to enable, or a
	 *  background script to complete.
	 *
	 *  @param condition  Async predicate: return `true` when the desired state is reached.
	 *  @param timeoutMs  Maximum wait in milliseconds (default: 30 000).
	 *  @example
	 *  // Wait for the Dude daemon to report enabled=yes
	 *  const ready = await instance.waitFor(async () => {
	 *    const r = await instance.exec("/dude/print");
	 *    return r.output.includes("enabled: yes");
	 *  }, 30_000);
	 */
	waitFor(condition: () => Promise<boolean>, timeoutMs?: number): Promise<boolean>;
	/** Power cut: terminate QEMU with SIGTERM, then SIGKILL if needed, and wait for it to
	 * exit (up to about 10 s). Throws `PROCESS_FAILED` when QEMU is still running after
	 * SIGKILL, and `PERMISSION_DENIED` when it belongs to another user.
	 * Pending guest configuration may be lost. Use shutdown() to request guest shutdown. */
	stop(): Promise<void>;
	/** Request /system/shutdown once over REST, wait for QEMU exit, then hard-stop
	 * if needed. Reports forced fallback explicitly; preserves disks and credentials.
	 * When the hard stop fails it throws what `stop()` throws (`PROCESS_FAILED`,
	 * `PERMISSION_DENIED`), or `STATE_ERROR` when QEMU's exit cannot be confirmed. */
	shutdown(options?: ShutdownOptions): Promise<ShutdownResult>;
	/** Resume a machine started with `frozen: true` (`start --frozen`): one monitor
	 *  `cont`, then REST-ready by default. Idempotent — when the guest is already
	 *  running (e.g. gdb continued it) this just clears the frozen marker. Throws
	 *  `MACHINE_STOPPED` when QEMU is gone. */
	continue(options?: ContinueOptions): Promise<void>;
	/** Pause the guest in place (monitor `stop`) and set the `paused` marker. QEMU,
	 *  its sockets and the NICs' carrier stay up, so a link peer sees a hung box, not
	 *  a cable pull. The guest clock stops too, so on Linux/KVM RouterOS never sees
	 *  the hang; on macOS/HVF a first pause over ~10 s after a boot can make it
	 *  reboot on resume (MANUAL.md, #377).
	 *  Resume with `continue()`. Idempotent: an already-paused guest only gets the
	 *  marker. While paused, `rest()`, `exec()` and `qga()` throw `MACHINE_PAUSED`.
	 *  Throws `MACHINE_STOPPED` when QEMU is gone. */
	pause(): Promise<void>;
	/** In-place power cycle (monitor `system_reset`): QEMU, its PID and every socket
	 *  stay up, and RouterOS cold-boots. A paused or frozen guest is resumed by the
	 *  reset and both markers are cleared — a reset always ends with RouterOS
	 *  booting. Waits for REST-ready by default, like `continue()`. Far-end carrier
	 *  is not touched; drop a peer's link with `link()` around it when the test
	 *  needs one. Throws `MACHINE_STOPPED` when QEMU is gone. */
	reset(options?: ResetOptions): Promise<void>;
	/** Delete this instance (disk + state). Stops a running QEMU first,
	 *  so it can throw what `stop()` throws (`PROCESS_FAILED`, `PERMISSION_DENIED`). */
	remove(): Promise<void>;
	/** Reset the disk to the factory image. Stops a running QEMU first, so it can throw
	 *  what `stop()` throws (`PROCESS_FAILED`, `PERMISSION_DENIED`). */
	clean(): Promise<void>;
	/** Stop and permanently delete this instance (disk + state). Equivalent to stop() then remove(). */
	destroy(): Promise<void>;

	/** Send a raw command to the QEMU monitor and return the cleaned response.
	 *
	 *  Budgeted at the 5 s fast-query default (`MONITOR_FAST_QUERY_TIMEOUT_MS`
	 *  in `channels.ts`) — right for `info *` and `cont`, too short for
	 *  snapshot work. For `savevm`/`loadvm`/`delvm` use `snapshot.save` /
	 *  `snapshot.load` / `snapshot.delete`, which pass operation-sized budgets
	 *  (#80); a raw `monitor("savevm …")` times out on loaded hosts.
	 */
	monitor(command: string): Promise<string>;
	/** Drop or restore carrier on this machine's own NIC (#334) — QEMU `set_link`.
	 *
	 *  `port` is the NIC's default RouterOS name, `etherN` (ether1 is the first entry of
	 *  `networks`), even if the guest has renamed it. Only quickchr-managed NICs are
	 *  addressable; bridge/bond names and `qemuArgs` passthrough NICs are not.
	 *
	 *  Local and runtime only:
	 *  - The far end of a socket link keeps its carrier. A cable pull is a `link()` on
	 *    both machines; one end alone is a silent member (carrier, no traffic).
	 *  - Nothing is recorded. A new QEMU launch (start, or a device-mode power cycle)
	 *    brings every NIC up; a guest reboot inside the same QEMU (a package install's
	 *    activation reboot) is not one. `stop()` is unchanged.
	 *  - Idempotent: downing a down port is a no-op.
	 *  - The guest's administrative config (`/interface disable`) is not touched.
	 *
	 *  The batch form validates every port before applying any, then applies them in
	 *  order under the machine lock. QEMU applies each port separately, so a failure
	 *  stops the batch and the error names the ports already applied; there is no
	 *  rollback. Throws `INVALID_ARGUMENT` for a bad port, state or out-of-range port,
	 *  `MACHINE_STOPPED` when QEMU is not running, `PROCESS_FAILED` when QEMU refuses.
	 *  @example
	 *  await chr.link("ether2", "down");
	 *  await chr.link({ ether2: "up", ether3: "down" });
	 */
	link(port: string, state: LinkState): Promise<void>;
	link(changes: Readonly<Record<string, LinkState>>): Promise<void>;
	/** Switch a NIC's packet capture on or off (#338) — QEMU `qom-set` on the NIC's
	 *  `filter-dump`, which exists only on a NIC created with `capture`. On any other
	 *  NIC this throws `INVALID_ARGUMENT` naming how to enable capture; a filter is never
	 *  added at run time, because its timestamps would have a different base.
	 *
	 *  Runtime only: nothing is recorded, and every start applies the NIC's
	 *  `capture.start` again. While off, frames are not written; the file stays open.
	 *  A NIC whose link is down captures nothing either way (QEMU drops the frame
	 *  first), so a silent member shows in its far end's capture.
	 *
	 *  The batch form validates every port first, then applies them in order under the
	 *  machine lock; a failure stops the batch and names the ports already switched.
	 *  Throws `MACHINE_STOPPED` when QEMU is not running, `PROCESS_FAILED` when QEMU
	 *  refuses.
	 *  @example
	 *  await chr.capture("ether2", "on");
	 *  await chr.capture({ ether2: "on", ether3: "off" });
	 */
	capture(port: string, state: CaptureState): Promise<void>;
	capture(changes: Readonly<Record<string, CaptureState>>): Promise<void>;
	/** Drop every frame one way (or both) on this machine's NIC while carrier stays up
	 *  on both ends (#369) — a half-failed optic, which `link()` can't make since it drops
	 *  carrier. QEMU `filter-redirector` into a `null` chardev, added and removed at run
	 *  time over HMP; no root, external process or reboot.
	 *
	 *  `port` is `etherN`, as for `link()`. `drop` is named from the guest: `egress` is
	 *  what it sends, `ingress` what is delivered to it, `both` is both. `null` clears the
	 *  port. Setting a port to what it already has is a no-op, and a change of direction
	 *  switches the filter in place, with no moment where frames get through.
	 *
	 *  - Neither end logs anything and both keep `running=yes`; only protocol timeouts
	 *    notice. An 802.3ad member whose egress is dropped leaves the far end's bond in
	 *    about 4–8 s, and the near end's a few seconds later (RouterOS 7.25.2).
	 *  - After an `ingress` or `both` drop is cleared the first frames can still be lost
	 *    while the peer re-resolves ARP: its requests went unanswered during the drop.
	 *  - A capture (#338) on the same NIC is the guest's view: it shows the frames the
	 *    guest sent, dropped or not, and not the ones dropped before reaching it.
	 *  - Nothing is recorded: a new QEMU launch (start, or a device-mode power cycle)
	 *    starts with no fault. A guest reboot inside the same QEMU keeps it.
	 *
	 *  The batch form validates every port first, then applies them in order under the
	 *  machine lock; a failure stops the batch and names the ports already changed. If
	 *  QEMU refuses part of a port's setup, quickchr tries to undo the rest, and names
	 *  anything it couldn't remove. Throws `INVALID_ARGUMENT`
	 *  for a bad port or fault, `MACHINE_STOPPED` when QEMU is not running,
	 *  `PROCESS_FAILED` when QEMU refuses.
	 *  @example
	 *  await chr.fault("ether3", { drop: "egress" });
	 *  await chr.fault({ ether2: { drop: "both" }, ether3: null });
	 */
	fault(port: string, fault: NicFault | null): Promise<void>;
	fault(changes: Readonly<Record<string, NicFault | null>>): Promise<void>;
	/** The faults in place now, by port (`{ ether3: { drop: "egress" } }`), read from
	 *  QEMU. Ports without one are left out. Throws `MACHINE_STOPPED` when QEMU is not
	 *  running, and `MACHINE_NOT_FOUND` when the machine was removed (or removed and
	 *  created again) since this handle was made. */
	faults(): Promise<Record<string, NicFault>>;
	/** The capture file of each capturing NIC's latest QEMU start, by port
	 *  (`{ ether2: "/…/captures/ether2-20261201T160641Z.pcap" }`). Read from the
	 *  machine's record, so it follows a restart made elsewhere. Empty when no NIC
	 *  captures or the machine has never started. Throws `MACHINE_NOT_FOUND` when the
	 *  machine was removed, or removed and created again, since this handle was made. */
	captureFiles(): Record<string, string>;
	serial(): { readable: ReadableStream; writable: WritableStream };
	/**
	 * Execute any raw QGA command.  Prefer the typed helpers (`qgaGetOsInfo`,
	 * `qgaGetNetworkInterfaces`, etc.) exported from this package for common
	 * operations.  Use this for advanced / one-off commands.
	 *
	 * x86_64 only — throws `QGA_UNSUPPORTED` on ARM64 until MikroTik ships
	 * guest-agent support for that architecture.
	 */
	qga(command: QgaCommand, args?: object): Promise<unknown>;

	rest(path: string, opts?: RequestInit): Promise<unknown>;
	/** Run a RouterOS CLI command against the instance.
	 *
	 *  **Single command per call.** RouterOS `/rest/execute` runs the input as one
	 *  script statement; a multi-line `command` string with `\n`-separated commands
	 *  may execute only the first line and silently ignore the rest depending on
	 *  RouterOS version. To run several commands, call `exec()` multiple times, or
	 *  wrap them in an explicit RouterOS script: `:do { /cmd1; /cmd2 }`.
	 *
	 *  **Soft errors.** Some RouterOS commands return HTTP 200 with an error
	 *  string in `output` (e.g. `/dude/agent/add` may resolve OK with
	 *  `"doAdd Agent not implemented"`). `exec()` does not parse output for these
	 *  patterns — inspect `result.output` if you need to assert success. For a
	 *  pass/fail result, use `centrs execute --quickchr <name> --yes <command>`.
	 */
	exec(command: string, opts?: ExecOptions): Promise<ExecResult>;
	/** Apply or renew a CHR trial license with the given MikroTik.com credentials. No
	 *  credential lookup happens here: resolve them first (`getStoredCredentials()`).
	 *  quickchr validates this provisioning flow on RouterOS 7.20.8+ only. */
	license(opts: LicenseOptions): Promise<void>;
	/** Change device-mode on a running instance (e.g. enable container, rose, etc.).
	 *  quickchr validates this provisioning flow on RouterOS 7.20.8+ only.
	 *  This requires a hard QEMU power-cycle to confirm the change — the instance
	 *  will briefly stop and restart. Wait for the returned promise before using the
	 *  instance again.
	 *  @param options  Desired device-mode flags (same as StartOptions.deviceMode).
	 *  @param logger   Optional progress logger for status/debug output. */
	setDeviceMode(options: DeviceModeOptions, logger?: ProgressLogger): Promise<void>;
	/** Give a running instance the managed login `secureLogin: true` creates at first
	 *  boot (`quickchr set <name> --secure-login`, #280): the `quickchr` user, created
	 *  when missing, with the managed SSH key, checked by a host-OpenSSH batch login. The
	 *  machine's stored login becomes `quickchr`, so `descriptor()` advertises
	 *  `private-key` auth with `privateKeyPath`. On a machine that already has the key it
	 *  only re-checks the batch login.
	 *
	 *  Only `quickchr` is ever keyed: RouterOS's default `password-authentication=
	 *  yes-if-no-key` turns off a user's SSH password login once it has a key. On an
	 *  `--add-user` machine, `quickchr` is created next to that user and becomes the
	 *  stored login; that user's password is no longer stored.
	 *
	 *  Throws `MACHINE_STOPPED` on a stopped machine, `MACHINE_PAUSED` on a paused one,
	 *  `NETWORK_UNAVAILABLE` without a user-mode NIC or an HTTP or SSH forward,
	 *  `STATE_ERROR` when the stored login is rejected (quickchr never guesses another)
	 *  or a `quickchr` user exists that quickchr holds no password for, and `EXEC_FAILED`
	 *  when the key is installed but the batch login does not verify.
	 *
	 *  A failed batch check changes `machine.json` only when the stored login is already
	 *  `quickchr`: its `managedSshKey` is then recorded with `batchVerified: false`. When
	 *  the stored login is `admin` or an `--add-user` user, nothing is recorded — no
	 *  `managedSshKey` is written and the stored login is not switched — so callers
	 *  cannot assume a `managedSshKey` record exists after `EXEC_FAILED`. Separately, a
	 *  recorded key whose private key file is missing is recorded as unverified when any
	 *  error stops the call. RouterOS 7.20.8+ only. */
	setSecureLogin(logger?: ProgressLogger): Promise<SecureLoginResult>;

	/** Copy a local file to the CHR via SCP.
	 *  Machine must be running. `remotePath` defaults to `/<basename>` (RouterOS flash root).
	 *  Uses the resolved instance credentials.
	 *  @example
	 *  await instance.upload("./dude.db", "/dude/dude.db");
	 *  await instance.upload("./config.rsc"); // → /config.rsc
	 */
	upload(localPath: string, remotePath?: string): Promise<void>;

	/** Copy a file from the CHR to the local filesystem via SCP.
	 *  Machine must be running. Uses the resolved instance credentials.
	 *  @example
	 *  await instance.download("/dude/dude.db", "./dude-snapshot.db");
	 */
	download(remotePath: string, localPath: string): Promise<void>;

	/** List extra packages available for this instance's version and arch.
	 *  Downloads and caches the all_packages ZIP on the first call. */
	availablePackages(): Promise<string[]>;
	/** Install extra package(s), reboot to activate, and wait until REST answers again.
	 *  quickchr validates this provisioning flow on RouterOS 7.20.8+ only.
	 *  Accepts a single package name or an array. Returns the names that were
	 *  actually installed. Names missing from all_packages are skipped with a
	 *  warning — and when *no* name matches, that `[]` comes back without
	 *  touching the guest: REST is only probed once something would be uploaded.
	 *  Preconditions: the machine must be running with a user-mode NIC and a
	 *  reachable REST API (`MACHINE_STOPPED`, `NETWORK_UNAVAILABLE`,
	 *  `BOOT_TIMEOUT` otherwise). A reboot the guest rejects throws before
	 *  anything is recorded (`PROCESS_FAILED` on 401/403, `REBOOT_FAILED`
	 *  otherwise). Every call that installs anything reboots, even when the
	 *  guest already has the packages — there is no read-back skip. */
	installPackage(packages: string | string[]): Promise<string[]>;

	/** Build an env-var map for spawning a subprocess against this instance.
	 *  Includes QUICKCHR_* prefixed keys plus legacy URLBASE/BASICAUTH for compat.
	 *  Resolves auth from the instance secret store, provisioned user, or admin default.
	 *
	 *  @example
	 *  Bun.spawn(["bun", "my-script.ts"], { env: { ...process.env, ...await chr.subprocessEnv() } })
	 */
	subprocessEnv(): Promise<Record<string, string>>;
	/** Build a stable machine-readable connection descriptor for a running instance —
	 *  the quickchr <-> centrs interface contract (issue #71, docs/centrs-interface.md).
	 *
	 *  Describes this handle's snapshot of the machine: every service, the SSH login and
	 *  its managed key come from the same state. A change another process makes later (a
	 *  stop, `set --secure-login`) shows in a new handle from `QuickCHR.get()`; until then
	 *  every service still names one login, and a key is never attached to another login.
	 *  A managed key is advertised only while the key it verified is at its path: not
	 *  once deleted, and not when another key replaced it. Throws `MACHINE_STOPPED`
	 *  when the snapshot is not running. */
	descriptor(): Promise<Descriptor>;

	/** Sample QEMU guest load from the monitor. Returns null when the monitor is
	 *  unavailable (machine stopped or running in foreground mode). */
	queryLoad(): Promise<ChrLoadSample | null>;

	/** Snapshot operations on this instance's boot disk.
	 *
	 *  Requires a qcow2 boot disk (`bootDiskFormat: "qcow2"` in StartOptions).
	 *  Raw disks do not support snapshots — methods throw `STATE_ERROR` if called
	 *  on a raw-disk instance.
	 *
	 *  **For running machines**, `save`/`load`/`delete` use the QEMU monitor
	 *  (`savevm`/`loadvm`/`delvm`).  `list` uses the monitor for live state.
	 *
	 *  **For stopped machines**, only `list` works (reads qcow2 metadata directly
	 *  via `qemu-img info`).  Other operations require the machine to be running.
	 *
	 *  @example
	 *  const snaps = await instance.snapshot.list();
	 *  await instance.snapshot.save("before-upgrade");
	 *  // ... do something risky ...
	 *  await instance.snapshot.load("before-upgrade");
	 */
	snapshot: {
		/** List all snapshots on this instance's boot disk.
		 *  Works on both running and stopped machines. */
		list(): Promise<SnapshotInfo[]>;
		/** Save a snapshot of the current VM state.  Requires the machine to be running.
		 *  @param name - Snapshot tag name (e.g. "before-upgrade"). Auto-generated if omitted. */
		save(name?: string): Promise<SnapshotInfo>;
		/** Load (restore) a previously saved snapshot.  Requires the machine to be running.
		 *  The VM state is replaced; existing runtime state is lost.
		 *  @param name - Snapshot tag name to restore. */
		load(name: string): Promise<void>;
		/** Delete a snapshot.  Requires the machine to be running.
		 *  @param name - Snapshot tag name to delete. */
		delete(name: string): Promise<void>;
	};
}

// --- Platform ---

export interface EfiFirmwarePaths {
	code: string;
	vars: string;
}

export type PackageManager = "brew" | "apt" | "dnf" | "pacman" | "winget" | "unknown";

export interface PlatformInfo {
	os: "darwin" | "linux" | "win32";
	hostArch: "x64" | "arm64";
	packageManager: PackageManager;
	qemuBinX86?: string | undefined;
	qemuBinArm64?: string | undefined;
	qemuImg?: string | undefined;
	efiFirmware?: EfiFirmwarePaths | undefined;
	accelAvailable: string[];
	socketVmnet?: SocketVmnetInfo | undefined;
}

// --- Doctor ---

export interface DoctorCheck {
	label: string;
	status: "ok" | "warn" | "error";
	detail: string;
}

export interface DoctorResult {
	checks: DoctorCheck[];
	ok: boolean;
}

// --- Errors ---

export type ErrorCode =
	| "MISSING_QEMU"
	| "MISSING_FIRMWARE"
	| "MISSING_BUN"
	| "MISSING_UNZIP"
	| "PORT_CONFLICT"
	| "BOOT_TIMEOUT"
	// The activating reboot for a package install did not happen: the guest
	// answered the reboot POST with a non-2xx that was not an auth rejection
	// (those are PROCESS_FAILED), or its REST API kept answering past the
	// down-detection budget. Nothing is recorded — the install did not activate.
	| "REBOOT_FAILED"
	| "QGA_UNSUPPORTED"
	| "QGA_TIMEOUT"
	| "DOWNLOAD_FAILED"
	// A transfer that received nothing for DOWNLOAD_STALL_MS. Retriable, and
	// retried before this surfaces — a wedged socket usually moves on the next
	// attempt (#116).
	| "DOWNLOAD_STALLED"
	// A transfer that kept moving but could not finish inside a budget derived
	// from its content-length and COLD_DOWNLOAD_FLOOR_BYTES_PER_S. Terminal on
	// purpose: retrying re-downloads from zero on a link already measured slower
	// than the floor, which is the "one slow transfer becomes three" behavior
	// #116 exists to remove.
	| "DOWNLOAD_TOO_SLOW"
	| "MACHINE_EXISTS"
	| "MACHINE_NOT_FOUND"
	| "MACHINE_RUNNING"
	| "MACHINE_STOPPED"
	// A guest operation (`rest()`, `exec()`, `qga()`) on a machine `pause()` paused:
	// the guest cannot answer until `continue()`, so the request is refused up front
	// instead of waiting out its timeout (#375).
	| "MACHINE_PAUSED"
	| "INVALID_VERSION"
	| "INVALID_ARCH"
	| "INVALID_NAME"
	// A flag or argument the CLI cannot honour as written — a removed flag name, or a
	// value it will not accept. Distinct from INVALID_SETTING_VALUE, which is about a
	// stored setting rather than what was typed.
	| "INVALID_ARGUMENT"
	| "INVALID_DISK_SIZE"
	| "MACHINE_LOCKED"
	| "EXEC_FAILED"
	| "PROCESS_FAILED"
	| "SPAWN_FAILED"
	| "NETWORK_UNAVAILABLE"
	| "INVALID_NETWORK"
	| "INVALID_FORWARD_SPEC"
	// A `--receive` spec / `ReceivePort` quickchr cannot record (#299).
	| "INVALID_RECEIVE_SPEC"
	| "PROVISIONING_VERSION_UNSUPPORTED"
	// A provisioning option handed to a machine whose provisioning window has closed:
	// the guest has booted, so quickchr cannot assume it still holds the default
	// configuration provisioning expects. Never silently dropped (#176).
	| "PROVISIONING_WINDOW_CLOSED"
	// An operation that needs the REST API, on a guest that has none — RouterOS 6, a
	// boot-only target (#182). Thrown up front instead of letting the request time out.
	| "REST_UNAVAILABLE"
	// A lifecycle operation on a QEMU owned by another user (signal-0 answers EPERM),
	// typically one started with `sudo quickchr start` for native vmnet. The machine is
	// running; this process cannot stop it, so nothing is changed or claimed (#259).
	| "PERMISSION_DENIED"
	| "INSUFFICIENT_DISK_SPACE"
	| "STATE_ERROR"
	| "INVALID_SIZE_STRING"
	| "INVALID_SETTING_KEY"
	| "INVALID_SETTING_VALUE";

export class QuickCHRError extends Error {
	code: ErrorCode;
	installHint?: string | undefined;

	constructor(code: ErrorCode, message: string, installHint?: string) {
		super(message);
		this.name = "QuickCHRError";
		this.code = code;
		this.installHint = installHint;
	}
}

// --- Exec ---

/** Transport used to execute a RouterOS CLI command. */
export type ExecTransport = "auto" | "rest" | "ssh" | "console" | "qga";

/** Options for ChrInstance.exec(). */
export interface ExecOptions {
	/** Transport to use. "auto" tries REST, then console only on refused/unreachable connections; never replays resets/timeouts. */
	via?: ExecTransport | undefined;
	/** Override username (default: resolved from machine config). */
	user?: string | undefined;
	/** Override password (default: resolved from machine config). */
	password?: string | undefined;
	/** Request timeout in milliseconds (default: 30 000). */
	timeout?: number | undefined;
}

/** Result of a ChrInstance.exec() call.
 *
 *  A resolved `exec()` means the command was **delivered**, not that RouterOS
 *  accepted it. `/rest/execute` answers HTTP 200 with the rejection text (e.g.
 *  `failure: invalid user name`) in the same envelope as a success, so there is no
 *  failure field here, and quickchr does not pattern-match RouterOS error text
 *  (#142). For a pass/fail result, run the command through
 *  `centrs execute --quickchr <name> --yes <command>`, which validates it first and
 *  exits non-zero on a rejection (`--yes` confirms a write command outside a TTY). */
export interface ExecResult {
	/** Command output as a string (or parsed JSON when output="json"). */
	output: string;
	/** Which transport actually carried the command. */
	via: ExecTransport;
}

// --- QGA (QEMU Guest Agent) ---

/** Result of a QGA guest-exec command (exitcode + decoded stdout/stderr). */
export interface QgaExecResult {
	exitcode: number;
	stdout: string;
	stderr: string;
}

/**
 * All QGA commands supported by RouterOS CHR (x86_64 only).
 *
 * Use with {@link ChrInstance.qga} for raw access, or call the typed QGA
 * helper functions (`qgaGetOsInfo`, `qgaGetNetworkInterfaces`, etc.).
 *
 * RouterOS implements these via its own QGA (version "2.10.50") — not stock
 * qemu-ga. The `guest-exec` command only accepts `input-data` (RouterOS script),
 * not `path`. File operations use flat RouterOS filenames only (no directories).
 *
 * QGA requires KVM — RouterOS only starts the guest agent daemon under KVM hypervisors.
 * On macOS (HVF) and Windows, the daemon never starts; calls will time out.
 * ARM64 CHR does not implement QGA at all (MikroTik feature, pending).
 */
export type QgaCommand =
	| "guest-ping"
	| "guest-info"
	| "guest-get-osinfo"
	| "guest-get-host-name"
	| "guest-get-time"
	| "guest-get-timezone"
	| "guest-network-get-interfaces"
	| "guest-fsfreeze-status"
	| "guest-fsfreeze-freeze"
	| "guest-fsfreeze-thaw"
	| "guest-shutdown"
	| "guest-exec"
	| "guest-exec-status"
	| "guest-file-open"
	| "guest-file-read"
	| "guest-file-write"
	| "guest-file-close"
	| "guest-file-flush";

/** OS information returned by {@link qgaGetOsInfo}. */
export interface QgaOsInfo {
	/** Always "routeros" */
	id: string;
	/** "RouterOS" */
	name: string;
	/** e.g. "RouterOS 7.22" */
	prettyName: string;
	/** Linux kernel release, e.g. "5.6.3-64" */
	kernelRelease: string;
	/** CPU architecture, e.g. "x86_64" */
	machine: string;
}

/** Single IP address on a network interface (from {@link qgaGetNetworkInterfaces}). */
export interface QgaNetworkIpAddress {
	type: "ipv4" | "ipv6";
	address: string;
	prefix: number;
}

/** Network interface as seen by RouterOS (from {@link qgaGetNetworkInterfaces}). */
export interface QgaNetworkInterface {
	/** RouterOS interface name, e.g. "ether1" */
	name: string;
	/** MAC address, e.g. "0e:61:47:d8:43:2a" */
	mac?: string | undefined;
	ipAddresses: QgaNetworkIpAddress[];
}

/** Timezone information returned by {@link qgaGetTimezone}. */
export interface QgaTimezone {
	/** Offset from UTC in seconds (positive = east of UTC) */
	offset: number;
	/** IANA timezone name if reported by the guest */
	zone?: string | undefined;
}

/** Filesystem freeze state returned by {@link qgaFsFreezeStatus}. */
export type QgaFsFreezeStatus = "thawed" | "frozen";

// --- CHR License ---

/** CHR license levels (speed caps), spelled the way RouterOS spells them:
 *  p1 = 1 Gbps, p10 = 10 Gbps, p-unlimited = no cap (free, the default, is 1 Mbps).
 *  These are the only values `/system/license/renew level=` accepts, and what
 *  `/system/license` reads back — grounded on CHR 7.20.8 and 7.25.1 via
 *  `/console/inspect` completion (#261). */
export type LicenseLevel = "p1" | "p10" | "p-unlimited";
export const LICENSE_LEVELS: LicenseLevel[] = ["p1", "p10", "p-unlimited"];

/** A license level as a caller may write it: a {@link LicenseLevel}, or `"unlimited"`,
 *  the spelling quickchr documented before #261. RouterOS rejects `unlimited`, so it
 *  is normalized to `"p-unlimited"` before anything is sent or recorded. */
export type LicenseLevelInput = LicenseLevel | "unlimited";

/** Options passed to /system/license/renew.
 *  `account` and `password` are optional here. As `StartOptions.license`: with both
 *  omitted, the pair comes from both MIKROTIK_WEB_ACCOUNT / MIKROTIK_WEB_PASSWORD env
 *  vars (or their _FILE forms), else the saved credential file
 *  (~/.config/quickchr/com.quickchr.mikrotik-web.json). Half a plain-value env pair
 *  falls back to the saved file as a whole; half a _FILE pair (one of the two _FILE
 *  vars set, the other value unset) is refused with INVALID_ARGUMENT instead (#323).
 *  With one field given, only its env var may supply the other, never the saved file.
 *  Never the OS keychain.
 *  `ChrInstance.license()` does no lookup: it sends what it is given, so pass both,
 *  e.g. from `getStoredCredentials()`.
 */
export interface LicenseOptions {
	account?: string | undefined;
	password?: string | undefined;
	level?: LicenseLevelInput | undefined;
}

/** License shorthand accepted by StartOptions.license.
 *  A string value (e.g. "p1") auto-resolves MikroTik credentials from env vars
 *  or the saved credential file.  An object lets the caller supply credentials explicitly.
 */
export type LicenseInput = LicenseLevelInput | LicenseOptions;

// --- Device-mode ---

/** Device-mode options for /system/device-mode/update. */
export interface DeviceModeOptions {
	/** Profile mode. Supports known modes plus unknown future values. */
	mode?: string | undefined;
	/** Feature names to set to yes (e.g. container, routerboard). */
	enable?: string[] | undefined;
	/** Feature names to set to no (e.g. zerotier, iot). */
	disable?: string[] | undefined;
}

// --- Known extra packages ---
// Baseline: exact contents of RouterOS 7.22.1 all_packages ZIP files.
// x86:   all_packages-x86-7.22.1.zip
// arm64: all_packages-arm64-7.22.1.zip
// Note: some packages are hardware-specific (switch-marvell, wifi-*) or mutually
// exclusive (wireless vs wifi-qcom vs wifi-qcom-be). All are included here because
// even on CHR (VM) they register API endpoints useful for schema generation.

/** Extra packages in all_packages-x86-7.22.1.zip (sorted). */
export const KNOWN_PACKAGES_X86 = [
	"calea",
	"container",
	"dude",
	"gps",
	"iot",
	"openflow",
	"rose-storage",
	"tr069-client",
	"ups",
	"user-manager",
	"wireless",
] as const;

/** Extra packages in all_packages-arm64-7.22.1.zip (sorted). */
export const KNOWN_PACKAGES_ARM64 = [
	"calea",
	"container",
	"dude",
	"extra-nic",
	"gps",
	"iot",
	"iot-bt-extra",
	"openflow",
	"rose-storage",
	"switch-marvell",
	"tr069-client",
	"ups",
	"user-manager",
	"wifi-qcom",
	"wifi-qcom-be",
	"wireless",
	"zerotier",
] as const;

/** Union of all known packages across architectures. */
export const KNOWN_PACKAGES = [
	"calea",
	"container",
	"dude",
	"extra-nic",
	"gps",
	"iot",
	"iot-bt-extra",
	"openflow",
	"rose-storage",
	"switch-marvell",
	"tr069-client",
	"ups",
	"user-manager",
	"wifi-qcom",
	"wifi-qcom-be",
	"wireless",
	"zerotier",
] as const;

/** Return the known packages for a specific architecture. */
export function knownPackagesForArch(arch: Arch): readonly string[] {
	return arch === "arm64" ? KNOWN_PACKAGES_ARM64 : KNOWN_PACKAGES_X86;
}
