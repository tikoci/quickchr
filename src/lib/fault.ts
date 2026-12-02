/**
 * A one-way (or two-way) drop on a NIC that keeps carrier (#369):
 * `chr.fault("ether3", { drop: "egress" })` and `quickchr set <m> --fault ether3=egress`.
 *
 * QEMU's `filter-redirector` with only an `outdev`, on a `null` chardev, consumes every
 * frame in its direction and writes it nowhere. Carrier stays up on both ends and QEMU
 * logs nothing (`test/lab/link-impairment/REPORT.md`, "Blackhole"). One filter and one
 * sink per port, `fault<N>` and `fault<N>-sink` for netdev `net<N>`: a chardev takes
 * one frontend, and `queue` is switched in place with `qom-set`, so a change of
 * direction never lets frames through. The filter goes at the head of the NIC's chain,
 * the wire side, so a capture (#338) on the same NIC is the guest's view: it shows the
 * frames the guest sent and not the ones it never received.
 *
 * This module is pure — validation, ids, HMP commands and reply parsing. The locked
 * runtime application lives in `quickchr.ts` (`applyFaultChanges`).
 */

import { nicForPort, normalizePort } from "./link.ts";
import type { FaultDrop, NetworkConfig, NicFault } from "./types.ts";
import { QuickCHRError } from "./types.ts";

/** One requested change, normalized. `null` clears the port. */
export interface FaultChange {
	port: string;
	drop: FaultDrop | null;
}

/** A change resolved to the QEMU ids that carry it. */
export interface FaultTarget extends FaultChange {
	netdev: string;
	filterId: string;
	sinkId: string;
}

const DROPS: readonly FaultDrop[] = ["egress", "ingress", "both"];

/** `queue=` is named from the netdev's side: `rx` holds the guest's outgoing frames. */
const QUEUE_OF: Readonly<Record<FaultDrop, string>> = { egress: "rx", ingress: "tx", both: "all" };

function describe(value: unknown): string {
	try {
		return JSON.stringify(value) ?? String(value);
	} catch {
		return String(value);
	}
}

function normalizeDrop(port: string, value: unknown): FaultDrop {
	const lower = typeof value === "string" ? value.trim().toLowerCase() : value;
	if (DROPS.includes(lower as FaultDrop)) return lower as FaultDrop;
	throw new QuickCHRError(
		"INVALID_ARGUMENT",
		`Fault drop for ${port} must be "egress", "ingress" or "both", not ${describe(value)}.`,
	);
}

/** `{ drop }` or `null`; anything else is refused with the accepted shape. */
function normalizeFault(port: string, value: unknown): FaultDrop | null {
	if (value === null) return null;
	if (typeof value !== "object" || Array.isArray(value)) {
		throw new QuickCHRError(
			"INVALID_ARGUMENT",
			`Fault for ${port} must be { drop: "egress" | "ingress" | "both" } or null to clear it, not ${describe(value)}.`,
		);
	}
	const { drop, ...rest } = value as Record<string, unknown>;
	const unknown = Object.keys(rest);
	if (unknown.length > 0) {
		throw new QuickCHRError("INVALID_ARGUMENT", `Fault for ${port} has unknown option ${unknown.map((k) => `"${k}"`).join(", ")} (supported: drop).`);
	}
	return normalizeDrop(port, drop);
}

/** Validate either call form of `fault()` into an ordered change list. A port named
 *  twice keeps its last value at its first position, as `link()` does. */
export function normalizeFaultChanges(
	portOrChanges: string | Readonly<Record<string, NicFault | null>>,
	fault?: NicFault | null,
): FaultChange[] {
	let entries: Array<[unknown, unknown]>;
	if (typeof portOrChanges === "string") {
		if (fault === undefined) {
			throw new QuickCHRError("INVALID_ARGUMENT", "fault(port) needs a fault: { drop: \"egress\" | \"ingress\" | \"both\" }, or null to clear it.");
		}
		entries = [[portOrChanges, fault]];
	} else if (portOrChanges && typeof portOrChanges === "object" && !Array.isArray(portOrChanges)) {
		if (fault !== undefined) {
			throw new QuickCHRError("INVALID_ARGUMENT", "fault() takes either (port, fault) or one { port: fault } object, not both.");
		}
		entries = Object.entries(portOrChanges);
	} else {
		throw new QuickCHRError("INVALID_ARGUMENT", "fault() takes (port, fault) or a { port: fault } object, e.g. fault(\"ether3\", { drop: \"egress\" }).");
	}
	if (entries.length === 0) throw new QuickCHRError("INVALID_ARGUMENT", "fault() was given no ports to change.");
	const byPort = new Map<string, FaultDrop | null>();
	for (const [rawPort, rawFault] of entries) {
		const port = normalizePort(rawPort, "Fault");
		byPort.set(port, normalizeFault(port, rawFault));
	}
	return [...byPort].map(([port, drop]) => ({ port, drop }));
}

/** Parse the CLI's repeated `--fault <port>=egress|ingress|both|none` values into the
 *  batch form. Every value is parsed before anything applies. */
export function parseFaultAssignments(values: readonly string[]): Record<string, NicFault | null> {
	const out: Record<string, NicFault | null> = {};
	for (const value of values) {
		const eq = value.indexOf("=");
		if (eq < 0 || value.indexOf("=", eq + 1) >= 0) {
			throw new QuickCHRError("INVALID_ARGUMENT", `--fault takes <port>=egress|ingress|both|none (e.g. --fault ether3=egress), not "${value}".`);
		}
		const port = normalizePort(value.slice(0, eq), "Fault");
		const raw = value.slice(eq + 1).trim().toLowerCase();
		out[port] = raw === "none" ? null : { drop: normalizeDrop(port, raw) };
	}
	return out;
}

/** The filter's QEMU object id and its sink chardev's id, for netdev `net<N>`. */
export function faultIds(netdev: string): { filterId: string; sinkId: string } {
	const n = netdev.replace(/^net/, "");
	return { filterId: `fault${n}`, sinkId: `fault${n}-sink` };
}

/** Map each change to its NIC's netdev and the fault's ids. */
export function resolveFaultTargets(
	changes: readonly FaultChange[],
	networks: readonly NetworkConfig[],
	machine: string,
): FaultTarget[] {
	return changes.map((change) => {
		const netdev = nicForPort(change.port, networks, machine).id;
		return { ...change, netdev, ...faultIds(netdev) };
	});
}

/** HMP command that lists every netdev's filters with their properties, in chain order.
 *  One command is one snapshot: QEMU runs a monitor command whole, so a batch applied
 *  from another monitor connection can't be half-seen within it. */
export const FAULT_SNAPSHOT_COMMAND = "info network";

/** HMP command that lists chardevs with their types. */
export const CHARDEV_LIST_COMMAND = "qom-list /chardevs";

/** One filter as `info network` prints it (`  - fault2: type=filter-redirector,…,netdev=net2,queue=rx`). */
export interface FilterInfo {
	type: string;
	props: Record<string, string>;
}

/** Every filter in an `info network` reply, by id. Values are split at commas, which
 *  is exact for the redirector's ids and enums (a `filter-dump` file path may break,
 *  but only its `type` is read). */
export function parseFilters(reply: string): Map<string, FilterInfo> {
	const filters = new Map<string, FilterInfo>();
	for (const line of reply.split(/\r?\n/)) {
		const m = /^\s*- ([^:\s]+): type=([^,\s]+)(.*)$/.exec(line);
		if (!m?.[1] || !m[2]) continue;
		const props: Record<string, string> = {};
		for (const pair of (m[3] ?? "").split(",")) {
			const eq = pair.indexOf("=");
			if (eq > 0) props[pair.slice(0, eq)] = pair.slice(eq + 1).trim();
		}
		filters.set(m[1], { type: m[2], props });
	}
	return filters;
}

/** Chardev ids and types from a `qom-list /chardevs` reply (`fault2-sink (child<chardev-null>)`). */
export function parseChardevList(reply: string): Map<string, string> {
	const ids = new Map<string, string>();
	for (const line of reply.split(/\r?\n/)) {
		const m = /^(\S+) \(child<(chardev-[^>]+)>\)$/.exec(line.trim());
		if (m?.[1] && m[2]) ids.set(m[1], m[2]);
	}
	return ids;
}

/** The fault quickchr has in place on a port, from a filter and chardev snapshot: `null`
 *  for none, or a conflict when the filter id is held by something quickchr would not
 *  have made — a `qemuArgs` filter named `fault<N>`, a sink that isn't a `null` chardev,
 *  or a filter switched off outside `fault()` — which it neither reports nor touches. */
export function faultInPlace(
	ids: { netdev: string; filterId: string; sinkId: string },
	filters: ReadonlyMap<string, FilterInfo>,
	chardevs: ReadonlyMap<string, string>,
): { drop: FaultDrop | null } | { conflict: string } {
	const f = filters.get(ids.filterId);
	if (!f) return { drop: null };
	const ours = f.type === "filter-redirector" && f.props.netdev === ids.netdev && f.props.outdev === ids.sinkId && !f.props.indev &&
		chardevs.get(ids.sinkId) === "chardev-null";
	const drop = DROPS.find((d) => QUEUE_OF[d] === f.props.queue);
	if (ours && drop && f.props.status === "off") {
		return {
			conflict: `Filter "${ids.filterId}" was switched off outside fault() (status=off), so it drops nothing. ` +
				`Switch it back with monitor("qom-set /objects/${ids.filterId} status on") before changing it with fault()`,
		};
	}
	if (ours && drop) return { drop };
	if (f.type === "filter-redirector" && f.props.outdev === ids.sinkId && chardevs.get(ids.sinkId) !== "chardev-null") {
		return {
			conflict: `QEMU's filter "${ids.filterId}" writes to "${ids.sinkId}", which is ${chardevs.has(ids.sinkId) ? `a ${chardevs.get(ids.sinkId)}` : "missing"}, ` +
				"not the null chardev fault() creates; fault() leaves both alone. Rename them in the machine's qemuArgs",
		};
	}
	return {
		conflict: `QEMU already has a filter "${ids.filterId}" that quickchr did not create (type=${f.type}, netdev=${f.props.netdev ?? "?"}); ` +
			"fault() leaves it alone. Rename it in the machine's qemuArgs",
	};
}

/** Whether a port's sink id is free, held by a sink an earlier failure left behind
 *  (a `null` chardev no filter uses: removed before reuse), or held by something else. */
export function sinkState(
	sinkId: string,
	chardevs: ReadonlyMap<string, string>,
	filters: ReadonlyMap<string, FilterInfo>,
): "free" | "stale" | { conflict: string } {
	const type = chardevs.get(sinkId);
	if (type === undefined) return "free";
	const user = [...filters].find(([, f]) => f.props.outdev === sinkId || f.props.indev === sinkId)?.[0];
	if (type === "chardev-null" && user === undefined) return "stale";
	return {
		conflict: `QEMU already has a chardev "${sinkId}" (${type}${user ? `, used by filter ${user}` : ""}) that quickchr did not create; ` +
			"fault() leaves it alone. Rename it in the machine's qemuArgs",
	};
}

/** One HMP command in a fault change, and what it does (for messages). */
export interface FaultStep {
	command: string;
	kind: "add-sink" | "add-filter" | "set-queue" | "del-filter" | "remove-sink";
}

/** The HMP steps that take a port from `current` to `target.drop`. Empty when it is
 *  already there. `staleSink` is a sink chardev left behind by an earlier failure,
 *  removed before a new one is added, or on its own by a clear. */
export function planFaultSteps(target: FaultTarget, current: FaultDrop | null, staleSink: boolean): FaultStep[] {
	const want = target.drop;
	// A clear retried after QEMU kept the sink: the filter is gone, the sink isn't.
	if (want === null && current === null) return staleSink ? [{ kind: "remove-sink", command: `chardev-remove ${target.sinkId}` }] : [];
	if (want === current) return [];
	if (want === null) {
		return [
			{ kind: "del-filter", command: `object_del ${target.filterId}` },
			{ kind: "remove-sink", command: `chardev-remove ${target.sinkId}` },
		];
	}
	if (current !== null) {
		return [{ kind: "set-queue", command: `qom-set /objects/${target.filterId} queue ${QUEUE_OF[want]}` }];
	}
	return [
		...(staleSink ? [{ kind: "remove-sink" as const, command: `chardev-remove ${target.sinkId}` }] : []),
		{ kind: "add-sink", command: `chardev-add null,id=${target.sinkId}` },
		{
			kind: "add-filter",
			command: `object_add filter-redirector,id=${target.filterId},netdev=${target.netdev},queue=${QUEUE_OF[want]},outdev=${target.sinkId},position=head`,
		},
	];
}

/** `ether3=egress, ether2=none` — for messages and the CLI's report. */
export function formatFaultChanges(changes: readonly FaultChange[]): string {
	return changes.map((c) => `${c.port}=${c.drop ?? "none"}`).join(", ");
}

/** `dropping egress` / `dropping both ways` — for status output. */
export function describeDrop(drop: FaultDrop): string {
	return drop === "both" ? "dropping both ways" : `dropping ${drop}`;
}
