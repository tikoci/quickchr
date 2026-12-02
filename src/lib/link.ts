/**
 * Link state by port name (#334): `chr.link("ether2", "down")` and
 * `quickchr set <m> --link ether2=down`.
 *
 * A thin, typed front for QEMU's HMP `set_link <netdev> on|off`. It drops or restores
 * carrier on one local NIC of a running QEMU. Nothing is persisted: a new QEMU launch
 * starts every NIC with its link up, and the far end of a socket link is untouched,
 * so a cable pull is a call on each machine (DESIGN.md, "Link state").
 *
 * This module is pure — validation, port resolution and monitor-reply checks. The
 * locked runtime application lives in `quickchr.ts` (`applyLinkChanges`).
 */

import type { LinkState, NetworkConfig } from "./types.ts";
import { QuickCHRError } from "./types.ts";

/** One requested change, normalized: lower-case `etherN` and a valid state. */
export interface LinkChange {
	port: string;
	state: LinkState;
}

/** A change resolved to the QEMU netdev that carries it. */
export interface LinkTarget extends LinkChange {
	netdev: string;
}

const PORT_RE = /^ether([1-9]\d{0,3})$/;

/** Validate a port name into lower-case `etherN`. `what` names the call in errors
 *  (`Link`, `Capture`). Shared with `capture.ts` (#338). */
export function normalizePort(port: unknown, what = "Link"): string {
	if (typeof port !== "string") {
		throw new QuickCHRError("INVALID_ARGUMENT", `${what} port must be a string like "ether2", not ${typeof port}.`);
	}
	const lower = port.trim().toLowerCase();
	if (!PORT_RE.test(lower)) {
		throw new QuickCHRError(
			"INVALID_ARGUMENT",
			`Unknown ${what.toLowerCase()} port "${port}": name a quickchr NIC by its default RouterOS name, etherN (ether1 is the first NIC). ` +
			"Bridge, bond and renamed guest names are not looked up.",
		);
	}
	return lower;
}

/** `networks` index of a normalized `etherN`. */
export function portIndex(port: string): number {
	return Number(PORT_RE.exec(port)?.[1]) - 1;
}

function normalizeState(port: string, state: unknown): LinkState {
	const lower = typeof state === "string" ? state.trim().toLowerCase() : state;
	if (lower === "up" || lower === "down") return lower;
	throw new QuickCHRError(
		"INVALID_ARGUMENT",
		`Link state for ${port} must be "up" or "down", not ${JSON.stringify(state) ?? String(state)}.`,
	);
}

/** Validate either call form of `link()` into an ordered change list. A port named
 *  twice (`Ether2` and `ether2` in one object) keeps its last value, at the position
 *  of its first mention — the same rule as repeated `--link` flags. */
export function normalizeLinkChanges(
	portOrChanges: string | Readonly<Record<string, LinkState>>,
	state?: LinkState,
): LinkChange[] {
	let entries: Array<[unknown, unknown]>;
	if (typeof portOrChanges === "string") {
		entries = [[portOrChanges, state]];
	} else if (portOrChanges && typeof portOrChanges === "object" && !Array.isArray(portOrChanges)) {
		if (state !== undefined) {
			throw new QuickCHRError("INVALID_ARGUMENT", "link() takes either (port, state) or one { port: state } object, not both.");
		}
		entries = Object.entries(portOrChanges);
	} else {
		throw new QuickCHRError("INVALID_ARGUMENT", "link() takes (port, state) or a { port: state } object, e.g. link(\"ether2\", \"down\").");
	}
	if (entries.length === 0) {
		throw new QuickCHRError("INVALID_ARGUMENT", "link() was given no ports to change.");
	}
	const byPort = new Map<string, LinkState>();
	for (const [rawPort, rawState] of entries) {
		const port = normalizePort(rawPort);
		byPort.set(port, normalizeState(port, rawState));
	}
	return [...byPort].map(([port, s]) => ({ port, state: s }));
}

/** Parse the CLI's repeated `--link <port>=<up|down>` values into the batch form.
 *  Every value is parsed before anything applies; a malformed one refuses the call. */
export function parseLinkAssignments(values: readonly string[]): Record<string, LinkState> {
	const out: Record<string, LinkState> = {};
	for (const value of values) {
		const eq = value.indexOf("=");
		if (eq < 0 || value.indexOf("=", eq + 1) >= 0) {
			throw new QuickCHRError("INVALID_ARGUMENT", `--link takes <port>=up|down (e.g. --link ether2=down), not "${value}".`);
		}
		const port = normalizePort(value.slice(0, eq));
		const linkState = normalizeState(port, value.slice(eq + 1));
		// Reassignment keeps the key's first-mention position; the last value wins.
		out[port] = linkState;
	}
	return out;
}

/** The quickchr NIC a normalized `etherN` names: `networks[N-1]`. A port past the last
 *  quickchr NIC is refused — QEMU passthrough NICs from `qemuArgs` are not quickchr's
 *  to address. Shared by `link()`, `capture()` (#338) and `fault()` (#369). */
export function nicForPort(port: string, networks: readonly NetworkConfig[], machine: string): NetworkConfig {
	const nic = networks[portIndex(port)];
	if (nic) return nic;
	const have = networks.length === 0
		? "it has no quickchr NICs"
		: `it has ${networks.length} quickchr NIC${networks.length === 1 ? "" : "s"} (ether1${networks.length > 1 ? `–ether${networks.length}` : ""})`;
	throw new QuickCHRError("INVALID_ARGUMENT", `Machine "${machine}" has no ${port}: ${have}.`);
}

/** Map each change to the netdev of the quickchr NIC at that position. */
export function resolveLinkTargets(
	changes: readonly LinkChange[],
	networks: readonly NetworkConfig[],
	machine: string,
): LinkTarget[] {
	return changes.map((change) => ({ ...change, netdev: nicForPort(change.port, networks, machine).id }));
}

/** The HMP command for one target. */
export function setLinkCommand(target: LinkTarget): string {
	return `set_link ${target.netdev} ${target.state === "up" ? "on" : "off"}`;
}

/** HMP answers a successful `set_link` with nothing; any text is QEMU refusing it
 *  (QEMU 11.1.2: `Error: Device 'missing' not found`). */
export function setLinkFailure(response: string): string | undefined {
	const text = response.trim();
	return text === "" ? undefined : text;
}

/** `ether2=down, ether3=up` — for messages and the CLI's report. */
export function formatLinkChanges(changes: readonly LinkChange[]): string {
	return changes.map((c) => `${c.port}=${c.state}`).join(", ");
}
