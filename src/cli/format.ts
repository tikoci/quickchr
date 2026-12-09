/**
 * CLI output formatting — tables, colors, status indicators.
 */

import { listMachineNames, listOrphanMachineDirs } from "../lib/state.ts";

/** Format a "machine not found" error with helpful suggestions. */
export function machineNotFoundMessage(name: string): string {
	// listMachineNames() is directory-based, so it also returns half-created machines.
	// Offering one as "Available" is what made `remove` name a machine in the same
	// breath as refusing to find it (#155) — so orphans get their own line.
	const orphans = listOrphanMachineDirs();
	const names = listMachineNames().filter((n) => !orphans.includes(n));
	let msg = `Machine "${name}" not found.`;
	if (orphans.includes(name)) {
		msg = `Machine "${name}" has a leftover directory with no readable machine.json — a create that did not finish.`;
		msg += `\n  Clear it with: quickchr remove ${name}`;
		return msg;
	}
	if (names.length === 0) {
		msg += `\n  No machines exist. Create one: quickchr start`;
	} else if (names.length <= 5) {
		msg += `\n  Available: ${names.join(", ")}`;
	} else {
		msg += `\n  Run 'quickchr list' to see available machines.`;
	}
	if (orphans.length > 0) {
		msg += `\n  Leftover directories (no readable machine.json): ${orphans.join(", ")} — clear with 'quickchr remove <name>'`;
	}
	return msg;
}

const COLORS = {
	reset: "\x1b[0m",
	bold: "\x1b[1m",
	dim: "\x1b[2m",
	red: "\x1b[31m",
	green: "\x1b[32m",
	yellow: "\x1b[33m",
	blue: "\x1b[34m",
	cyan: "\x1b[36m",
} as const;

const NO_COLORS = Object.fromEntries(
	Object.keys(COLORS).map((k) => [k, ""]),
) as unknown as typeof COLORS;

function c(): typeof COLORS {
	// Respect NO_COLOR env and pipe detection
	if (process.env.NO_COLOR || !process.stdout.isTTY) return NO_COLORS;
	return COLORS;
}

export function statusIcon(status: string): string {
	const col = c();
	switch (status) {
		case "running": return `${col.green}●${col.reset}`;
		case "stopped": return `${col.dim}○${col.reset}`;
		case "error": return `${col.red}✗${col.reset}`;
		case "ok": return `${col.green}✓${col.reset}`;
		case "warn": return `${col.yellow}⚠${col.reset}`;
		default: return `${col.dim}?${col.reset}`;
	}
}

export function bold(text: string): string {
	const col = c();
	return `${col.bold}${text}${col.reset}`;
}

export function dim(text: string): string {
	const col = c();
	return `${col.dim}${text}${col.reset}`;
}

export function cyan(text: string): string {
	const col = c();
	return `${col.cyan}${text}${col.reset}`;
}

/** Aligned columns with no border characters (#405): upper-case headers, two spaces
 *  between columns, no trailing padding. The one table style the CLI prints, so its
 *  output copies, greps and `awk`s the same everywhere, and fits a narrow terminal.
 *  Widths are measured without ANSI, so a colored cell does not skew its column.
 *  `indent` prefixes every line. */
export function table(headers: string[], rows: string[][], opts: { indent?: string } = {}): string {
	const indent = opts.indent ?? "";
	const widths = headers.map((h, i) =>
		Math.max(h.length, ...rows.map((r) => stripAnsi(r[i] ?? "").length)),
	);
	const line = (cells: string[]) => {
		const padded = cells.map((cell, i) => {
			if (i === cells.length - 1) return cell;
			return cell + " ".repeat(Math.max(0, (widths[i] ?? 0) - stripAnsi(cell).length));
		});
		return `${indent}${padded.join("  ")}`.trimEnd();
	};
	const headerLine = line(headers.map((h) => h.toUpperCase()));
	return [bold(headerLine), ...rows.map(line)].join("\n");
}

/** Bytes as a short human size (KB, MB, GB), for table cells. */
export function formatBytes(bytes: number): string {
	if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
	if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	return `${(bytes / 1024).toFixed(1)} KB`;
}

/** Strip ANSI escape codes for width calculation. */
function stripAnsi(str: string): string {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape stripping requires matching ESC (0x1b)
	return str.replace(/\x1b\[[0-9;]*m/g, "");
}

/** Format port mappings as a compact string. */
export function formatPorts(ports: Record<string, { host: number; guest: number }>): string {
	return Object.entries(ports)
		.map(([name, p]) => `${name}:${p.host}`)
		.join(" ");
}

/** Format receive slots (#299): where the guest sends, and the host port it lands on.
 *  Empty string when there are none, so callers can skip the line. */
export function formatReceive(slots: { name: string; port: number; proto: string }[] | undefined): string {
	return (slots ?? []).map((r) => `${r.name} 10.0.2.2:${r.port} → 127.0.0.1:${r.port}/${r.proto}`).join(", ");
}

/** Format a network config array for display. */
export function formatNetworks(networks: { specifier: unknown; id: string; speed?: number | undefined; duplex?: string | undefined; capture?: { start: string; dir?: string } | undefined; dhcpClient?: { distance: number; defaultRoute: boolean } | undefined; staticAddress?: string | undefined }[]): string {
	if (!networks || networks.length === 0) return "none";
	return networks.map((n) => {
		// The same suffix `--add-network` takes (#335, #338), so a NIC reads back as it was given.
		// A library-set dir may hold a comma, which the CLI suffix can't carry: quote it,
		// so the text can't be misread as a different, valid suffix (JSON is lossless).
		const dir = n.capture?.dir === undefined ? "" : `,capture-dir=${n.capture.dir.includes(",") ? JSON.stringify(n.capture.dir) : n.capture.dir}`;
		const capture = n.capture ? `,capture=${n.capture.start}${dir}` : "";
		// The first-boot DHCP client (#258), as the option that would plan it.
		const dhcp = n.dhcpClient ? (n.dhcpClient.defaultRoute ? `,route-distance=${n.dhcpClient.distance}` : ",default-route=no") : "";
		// The first-boot static address (#448).
		const address = n.staticAddress !== undefined ? `,address=${n.staticAddress}` : "";
		const props = `${n.speed !== undefined ? `,speed=${n.speed}` : ""}${n.duplex !== undefined ? `,duplex=${n.duplex}` : ""}${capture}${dhcp}${address}`;
		return `${formatSpecifier(n.specifier)}${props}`;
	}).join(", ");
}

function formatSpecifier(spec: unknown): string {
	if (typeof spec === "string") return spec;
	if (typeof spec === "object" && spec !== null) {
		const s = spec as Record<string, unknown>;
		if (s.type === "vmnet-bridged") return `vmnet-bridge (${s.iface})`;
		if (s.type === "bridged") return `bridged (${s.iface})`;
		if (s.type === "socket-listen") return `socket:listen:${s.port}`;
		if (s.type === "socket-connect") return `socket:connect:${s.port}`;
		if (s.type === "socket-mcast") return `socket:mcast:${s.group}:${s.port}`;
		// `{type:"socket"}` is what `parseNetworkSpecifier` emits. This tested for
		// "socket-named", a type name nothing ever produced, so the branch could not
		// match and every named socket fell through to JSON.stringify — part of why
		// the field report had to open machine.json to find out what its link was
		// (#158).
		if (s.type === "socket") return `socket::${s.name}`;
		if (s.type === "tap") return `tap:${s.ifname}`;
		return JSON.stringify(spec);
	}
	return String(spec);
}

/** Format a clickable URL (some terminals support this). */
export function link(url: string, label?: string): string {
	const col = c();
	if (!process.stdout.isTTY) return label ?? url;
	return `${col.cyan}${label ?? url}${col.reset}`;
}

/** Resolve display credentials for a machine (from secret store or state). */
export async function resolveDisplayCredentials(
	state: { name: string; user?: { name: string; password: string; passwordStored?: true | undefined } | undefined },
): Promise<{ user: string; password: string }> {
	const { getInstanceCredentials, isStoredUser } = await import("../lib/credentials.ts");
	const stored = getInstanceCredentials(state.name);
	if (stored) return { user: stored.user, password: stored.password };
	// The marker, not the password value: a chosen password may equal the placeholder (#323).
	if (state.user && !isStoredUser(state.user)) {
		return { user: state.user.name, password: state.user.password };
	}
	return { user: state.user?.name ?? "admin", password: "" };
}

/** Format SSH connection string with correct user. */
export function formatSshCommand(user: string, port: number): string {
	return `ssh ${user}@127.0.0.1 -p ${port}`;
}

/** Format REST URL with credentials if available. */
export function formatRestUrl(httpPort: number, user: string, password: string): string {
	const auth = password ? `${user}:${password}@` : `${user}@`;
	return `http://${auth}127.0.0.1:${httpPort}`;
}


/** What `networks sockets create --mode mcast` says at create time — and the wizard,
 *  when it puts a machine on an existing mcast link. Plain text; the caller adds color.
 *
 *  UDP multicast works on Linux only. Windows never reaches this: the create is refused
 *  (#344), and the wizard offers no additional networks there. `warning` is set on macOS,
 *  where the mcast netdev starts but cannot send at all (#167, measured with 2 and 3 CHRs
 *  in #409). The caveat belongs here, not in a doc, because the macOS and sandbox
 *  failures leave no error anywhere — interfaces up, addresses assigned, 100% loss. The
 *  note covers the sandbox permission block (#169) and says the group is loopback-only
 *  (#409). */
export function mcastCreateCaveat(platform: NodeJS.Platform = process.platform): { warning?: string; note: string[] } {
	const note = [
		"UDP multicast is the only N-way segment, and works on Linux only. It fails",
		"silently in sandboxes that block unconnected UDP sends (some Linux CI).",
		"The group is joined and sent on loopback (127.0.0.1), not your LAN NIC;",
		"other machines on this host that use the same group and port join this",
		"segment. Prefer 'dgram' for two machines.",
	];
	if (platform !== "darwin") return { note };
	return {
		warning: "On macOS, QEMU's UDP multicast netdev carries no frames at all, not even between\n"
			+ "  two machines (#167: QEMU binds the socket to the group, and macOS refuses sends from it).\n"
			+ "  For two machines use 'dgram'.",
		note,
	};
}
