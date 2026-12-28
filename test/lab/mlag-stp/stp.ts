#!/usr/bin/env bun
/**
 * mlag-stp — an MLAG pair running RSTP or MSTP with an access switch below it (#432).
 *
 * examples/mlag runs with spanning tree off, so it can't see an STP fix. This lab has the access
 * switch the forum's UC2 needs (274744 #73, tests 3 and 4) and reads the BPDUs off the wire:
 *
 *        host1 ══ bond (LACP, mlag-id 1) ══ switch1 ── peer link ── switch2
 *                                              ╚══ bond (mlag-id 2) ══╝
 *                                                   access ── host2
 *
 * Every switch-to-switch and host cable carries VLANs 10 and 20 tagged. --protocol picks what
 * switch1, switch2 and access run: rstp; mstp, one region with no MSTI, so the CIST alone; or
 * mstp2, the same with an MSTI for each VLAN and the root of all three in one place.
 *
 * --lab plain is the baseline without MLAG: the same machines, cables, VLANs and protocols, but
 * no MLAG and no bonds on the switches, so the three are a triangle that spanning tree has to cut.
 * switch1 is the root and switch2 the next; host1 hangs off switch2, and access blocks its cable to it.
 *
 * The access switch's uplink and the pair's bond to it are
 * edge=no point-to-point=auto; the host ports are edge=yes, so only the switch-to-switch link
 * depends on RSTP. switch1 is the MLAG primary. Every bond is lacp-rate=1sec.
 *
 * host2 sends four 100 ms ping streams to host1, two in each VLAN (four source MACs, so the layer-2
 * hashes spread them over both legs). Everything timed comes from the captures on the access switch's three
 * cables (one QEMU, so one clock, matched to the host's by calibrate()):
 *   - each stream's gaps, from the ICMP frames on its port to host2;
 *   - every BPDU on both access uplink cables: root, bridge and port ID, role and flags.
 * The access switch's own view (its root, its uplink's role and state) is read every 250 ms, and
 * the surviving switch's MLAG state with it.
 *
 * Two kinds of reboot, both `/system/reboot`:
 *   carrier     a CHR's own: every cable keeps carrier throughout
 *   ports       the switch's cables drop at both ends when the guest resets, and each comes back
 *               when RouterOS opens that port. QEMU says when: the QMP RESET event, and
 *               query-rx-filter (a reset NIC has an empty multicast table until its driver opens
 *               it). mischa01101 (274744 #84) reproduced sirbryan's hardware result this way.
 *
 * Run:  bun run test/lab/mlag-stp/stp.ts --version 7.26rc4 --root pair|access --fallback yes|no
 *                                        [--protocol rstp|mstp|mstp2] [--lab mlag|plain] --out <dir> [--steps a,b] [--keep]
 *   --root      which side has bridge priority 0x1000 (the other has 0x8000), for every MSTI too.
 *               --lab plain takes neither --root nor --fallback
 *   --protocol  default rstp
 *   --fallback  mlag-lacp-fallback on both switches, always set: its default changed in 7.26rc4
 *   --out       gets run.json, stp-log.txt and the pcaps
 */
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { QuickCHR, type ChrInstance } from "../../../src/index.ts";
import { check, exampleMachineName } from "../../../examples/lib.ts";
import { Qmp } from "./qmp.ts";
import { bpduSilence, bpduTimeline, firstArpFor, gapsOf, icmpStreams, readPcap, type Bpdu, type Gap } from "./wire.ts";

const argv = process.argv.slice(2);
const opt = (name: string) => { const i = argv.indexOf(`--${name}`); return i < 0 ? undefined : argv[i + 1]; };
const version = opt("version") ?? "";
const topology = (opt("lab") ?? "mlag") as "mlag" | "plain";
const plain = topology === "plain";
const protocol = (opt("protocol") ?? "rstp") as "rstp" | "mstp" | "mstp2";
const root = (plain ? "pair" : opt("root")) as "pair" | "access";
const fallback = (plain ? "–" : opt("fallback")) as "yes" | "no" | "–";
const out = resolve(opt("out") ?? "");
const keep = argv.includes("--keep");
check(version && opt("out"), "--version and --out are required");
check(["pair", "access"].includes(root), "--root must be pair or access");
check(plain || ["yes", "no"].includes(fallback), "--fallback must be yes or no");
check(["mlag", "plain"].includes(topology), "--lab must be mlag or plain");
check(!plain || (!opt("root") && !opt("fallback")), "--lab plain takes neither --root nor --fallback");
check(["rstp", "mstp", "mstp2"].includes(protocol), "--protocol must be rstp, mstp or mstp2");

const ROLES = ["switch1", "switch2", "access", "host1", "host2"] as const;
type Role = typeof ROLES[number];
const CABLES: Record<Role, string[]> = {
	switch1: ["peer", "h1s1", "acs1"], // ether2 peer link, ether3 to host1, ether4 to access
	switch2: ["peer", "h1s2", "acs2"],
	access: ["acs1", "acs2", "h2ac"], // ether2 to switch1, ether3 to switch2, ether4 to host2
	host1: ["h1s1", "h1s2"],
	host2: ["h2ac"],
};
const PRIORITY = { pair: root === "pair" ? "0x1000" : "0x8000", access: root === "access" ? "0x1000" : "0x8000" };
const VLANS = [10, 20];
const MSTIS = protocol === "mstp2" ? [1, 2] : [];
/** Each stream's VLAN: two streams in each. */
const STREAMS = VLANS.flatMap(vlan => [vlan, vlan]);
const STP_LOG = [
	"/system/logging/action/set [find name=memory] memory-lines=20000",
	"/system/logging/add topics=bridge,stp action=memory",
];
/** The bridge, its MSTIs and its VLAN table: the same on every switch, but for the priority and the ports. */
function bridgeConfig(priority: string, tagged: string, mlag = ""): string[] {
	return [
		`/interface/bridge/add name=bridge vlan-filtering=yes protocol-mode=${protocol === "rstp" ? "rstp" : "mstp region-name=lab region-revision=1"} priority=${priority}${mlag}`,
		...MSTIS.map(i => `/interface/bridge/msti/add bridge=bridge identifier=${i} vlan-mapping=${VLANS[i - 1]} priority=${priority}`),
		`/interface/bridge/vlan/add bridge=bridge tagged=${tagged} vlan-ids=${VLANS.join(",")}`,
	];
}
const linkPort = (name: string) => `/interface/bridge/port/add bridge=bridge interface=${name} edge=no point-to-point=auto`;
const hostPort = (name: string) => `/interface/bridge/port/add bridge=bridge interface=${name} edge=yes`;

function switchConfig(n: number): string[] {
	if (plain) return [
		`/system/identity/set name=switch${n}`,
		...STP_LOG,
		...bridgeConfig(n === 1 ? "0x1000" : "0x2000", "ether2,ether3,ether4"),
		linkPort("ether2"),
		linkPort("ether4"),
		...(n === 2 ? [hostPort("ether3")] : []),
	];
	return [
		`/system/identity/set name=switch${n}`,
		...STP_LOG,
		"/interface/bonding/add name=host1 mode=802.3ad mlag-id=1 slaves=ether3 lacp-rate=1sec",
		"/interface/bonding/add name=access mode=802.3ad mlag-id=2 slaves=ether4 lacp-rate=1sec",
		...bridgeConfig(PRIORITY.pair, "ether2,host1,access", ` mlag-peer-port=ether2${n === 1 ? " mlag-priority=64" : ""} mlag-lacp-fallback=${fallback}`),
		"/interface/bridge/port/add bridge=bridge interface=ether2",
		hostPort("host1"),
		linkPort("access"),
	];
}
/** The access switch's ports towards the other two. */
const UPLINKS = plain ? ["ether2", "ether3"] : ["uplink"];
const CONFIG: Record<Role, string[]> = {
	switch1: switchConfig(1),
	switch2: switchConfig(2),
	access: [
		"/system/identity/set name=access",
		...STP_LOG,
		...(plain ? [] : ["/interface/bonding/add name=uplink mode=802.3ad slaves=ether2,ether3 lacp-rate=1sec"]),
		...bridgeConfig(PRIORITY.access, `${UPLINKS.join(",")},ether4`),
		...UPLINKS.map(linkPort),
		hostPort("ether4"),
	],
	host1: [
		"/system/identity/set name=host1",
		...(plain ? [] : ["/interface/bonding/add name=bond0 mode=802.3ad slaves=ether2,ether3 lacp-rate=1sec"]),
		...VLANS.map(vlan => `/interface/vlan/add name=vlan${vlan} interface=${plain ? "ether3" : "bond0"} vlan-id=${vlan}`),
		...STREAMS.map((vlan, i) => `/ip/address/add address=10.0.1${i + 1}.1/24 interface=vlan${vlan}`),
	],
	host2: [
		"/system/identity/set name=host2",
		...VLANS.map(vlan => `/interface/vlan/add name=vlan${vlan} interface=ether2 vlan-id=${vlan}`),
		...STREAMS.flatMap((vlan, i) => [
			`/interface/macvlan/add name=s${i + 1} interface=vlan${vlan} mode=private`,
			// One subnet per stream, so each leaves by its own macvlan and MAC.
			`/ip/address/add address=10.0.1${i + 1}.2/24 interface=s${i + 1}`,
		]),
	],
};

type Row = Record<string, string>;
const rows = (v: unknown): Row[] => Array.isArray(v) ? v as Row[] : v && typeof v === "object" ? [v as Row] : [];
const REJECTED = /^(failure:|syntax error|bad command name|bad parameter|expected |input does not match|no such item|invalid value|value of \S+ (?:is )?out of range)/m;
type Lab = Record<Role, ChrInstance>;
/** Bridge port IDs (REST takes no `[find]`): the access switch's uplinks, and switch1's port to it. */
const portId = { uplinks: [] as string[], access: "" };

async function run(chr: ChrInstance, script: string): Promise<string> {
	const output = (await chr.exec(script, { timeout: 30_000 })).output;
	check(!REJECTED.test(output), `${chr.name}: ${script}\n${output}`);
	return output;
}
async function monitor(chr: ChrInstance, path: string, args: Row): Promise<Row> {
	const read = chr.rest(path, { method: "POST", body: JSON.stringify({ ...args, once: "yes" }) }).then(v => rows(v)[0] ?? {});
	return Promise.race([read, Bun.sleep(1500).then(() => { throw new Error("unanswered"); })]);
}
interface UplinkState { name: string; port: string; msti: string; role: string; forwarding: boolean | undefined }
/**
 * The access switch's uplinks as it reads them, in the CIST (or RSTP) and in each MSTI. RouterOS makes
 * the per-MSTI entries itself, drops them with the port's carrier and makes new ones, so their IDs are
 * looked up every time, and a port without one reads as "none".
 */
async function uplinks(access: ChrInstance): Promise<UplinkState[]> {
	const read = async (path: string, numbers: string, port: string, msti: string): Promise<UplinkState> => {
		const p: Row = numbers ? await monitor(access, path, { numbers }).catch(() => ({ role: "unreadable" })) : { role: "none" };
		return { name: `${plain ? `access ${port}` : "access uplink"}${msti ? ` msti ${msti}` : ""}`, port, msti, role: p.role ?? "?", forwarding: p.forwarding === undefined ? undefined : p.forwarding === "true" };
	};
	const entries = MSTIS.length > 0 ? rows(await access.rest("/interface/bridge/port/mst-override")) : [];
	return Promise.all([
		...portId.uplinks.map((id, i) => read("/interface/bridge/port/monitor", id, UPLINKS[i] as string, "")),
		...UPLINKS.flatMap(port => MSTIS.map(String).map(msti => read("/interface/bridge/port/mst-override/monitor",
			entries.find(e => e.interface === port && e.identifier === msti)?.[".id"] ?? "", port, msti))),
	]);
}
/** MLAG: the uplink forwards in every instance. Plain: one uplink forwards as the root port, and the other is blocked, in every instance. */
const uplinksReady = (list: UplinkState[]) => plain
	? list.every(u => /root|alternate/.test(u.role)) && list.filter(u => u.forwarding).length === 1 + MSTIS.length && list.every(u => u.forwarding === /root/.test(u.role))
	: list.every(u => u.forwarding);
async function until(what: string, test: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
	const end = Date.now() + timeoutMs;
	while (Date.now() < end) {
		if (await test().catch(() => false)) return true;
		await Bun.sleep(300);
	}
	console.log(`  (gave up waiting for ${what} after ${timeoutMs / 1000} s)`);
	return false;
}

// ── Lab ───────────────────────────────────────────────────────────────────────

const prefix = exampleMachineName("mstp");
const pcapDir = join(out, "pcap");
mkdirSync(pcapDir, { recursive: true });
const qmpPath = (role: Role) => join(tmpdir(), `${prefix.slice(-12)}-${role}.qmp`);
const booted: ChrInstance[] = [];
const qmps: Partial<Record<Role, Qmp>> = {};

async function boot(role: Role): Promise<ChrInstance> {
	const chr = await QuickCHR.start({
		name: `${prefix}-${role}`,
		version,
		mem: 256,
		secureLogin: true,
		disableAdmin: true,
		networks: ["user", ...CABLES[role].map(cable => ({
			type: "socket" as const, name: `${prefix}-${cable}`, speed: 10000, duplex: "full" as const,
			...(role === "access" ? { capture: { start: "on" as const, dir: pcapDir } } : {}),
		}))],
		qemuArgs: ["-qmp", `unix:${qmpPath(role)},server=on,wait=off`],
	});
	booted.push(chr);
	return chr;
}

function endsOf(cable: string): { role: Role; ether: string }[] {
	return ROLES.flatMap(role => { const i = CABLES[role].indexOf(cable); return i < 0 ? [] : [{ role, ether: `ether${i + 2}` }]; });
}
async function setCables(lab: Lab, cables: string[], state: "up" | "down"): Promise<void> {
	const byRole = new Map<Role, Record<string, "up" | "down">>();
	for (const end of cables.flatMap(endsOf)) byRole.set(end.role, { ...byRole.get(end.role), [end.ether]: state });
	await Promise.all([...byRole].map(([role, ports]) => lab[role].link(ports)));
}

interface RebootTimes { resetMs?: number; downMs?: number; portsMs?: Record<string, number>; restMs?: number }
async function reboot(lab: Lab, role: Role, kind: "carrier" | "ports", times: RebootTimes, started: number): Promise<void> {
	const qmp = qmps[role];
	check(qmp, `no QMP for ${role}`);
	const reset = qmp.nextReset();
	await run(lab[role], ":execute {:delay 1s; /system/reboot}");
	const seen = await Promise.race([reset.then(() => true), Bun.sleep(30_000).then(() => false)]);
	check(seen, `${role} did not reset within 30 s of /system/reboot`);
	times.resetMs = Date.now() - started;
	if (kind === "ports") {
		await setCables(lab, CABLES[role], "down");
		times.downMs = Date.now() - started;
		times.portsMs = {};
		const ports = times.portsMs;
		const opened = await until(`${role}'s ports to open`, async () => {
			const fresh = (await qmp.openPorts()).filter(port => !(port in ports));
			await setCables(lab, fresh.map(port => CABLES[role][Number(port.slice(5)) - 2] as string), "up");
			for (const port of fresh) ports[port] = Date.now() - started;
			return Object.keys(ports).length === CABLES[role].length;
		}, 60_000);
		check(opened, `${role}: only ${Object.keys(ports).join(", ")} opened`);
	}
	check(await until(`${role} to answer REST`, async () => { await monitor(lab[role], "/interface/bridge/monitor", { numbers: "bridge" }); return true; }, 90_000), `${role} did not come back`);
	times.restMs = Date.now() - started;
}

// ── What the switches say ─────────────────────────────────────────────────────

interface Change { ms: number; value: string }
/** Reads the access switch (root, uplink role/state) and both switches (MLAG state, root) every 250 ms; keeps the changes. */
function watch(lab: Lab, started: number): () => Promise<Record<string, Change[]>> {
	const seen: Record<string, Change[]> = {};
	const note = (key: string, value: string) => {
		const list = seen[key] ?? [];
		seen[key] = list;
		if (list.at(-1)?.value !== value) list.push({ ms: Date.now() - started, value });
	};
	let stop = false;
	const loop = async (role: Role) => {
		while (!stop) {
			const at = Date.now();
			try {
				const bridge = await monitor(lab[role], "/interface/bridge/monitor", { numbers: "bridge" });
				note(`${role} root`, bridge["root-bridge-id"] ?? "?");
				if (role === "access") {
					for (const u of await uplinks(lab.access)) note(u.name, `${u.role} forwarding=${u.forwarding ?? "?"}`);
				} else if (!plain) note(`${role} mlag`, `${bridge["mlag-state"] ?? "?"} ${bridge["mlag-active-role"] ?? ""}`.trim());
			} catch {
				note(`${role} root`, "unreadable");
				if (role === "access") for (const key of Object.keys(seen).filter(k => k.startsWith("access ") && k !== "access root")) note(key, "unreadable");
			}
			await Bun.sleep(Math.max(0, at + 250 - Date.now()));
		}
	};
	const loops = (["access", "switch1", "switch2"] as Role[]).map(loop);
	return async () => { stop = true; await Promise.all(loops); return seen; };
}

const logSeen = new Map<Role, number>();
async function newStpLines(lab: Lab, role: Role): Promise<string[]> {
	const lines = rows(await lab[role].rest("/log").catch(() => [])).filter(l => /bridge/.test(l.topics ?? ""));
	const last = logSeen.get(role) ?? -1;
	const fresh = lines.filter(l => Number.parseInt((l[".id"] ?? "*0").slice(1), 16) > last);
	const newest = Math.max(-1, ...lines.map(l => Number.parseInt((l[".id"] ?? "*0").slice(1), 16)));
	logSeen.set(role, newest);
	return fresh.map(l => `${l.time} ${l.topics} ${l.message}`);
}

// ── Steps ─────────────────────────────────────────────────────────────────────

interface Step {
	name: string;
	startedAt: string;
	error?: string;
	reboot?: RebootTimes;
	seconds: number;
	/** Per stream: every stretch without a reply that lost a probe, ms from the fault's request. */
	streams: { stream: string; sent: number; lost: number; gaps: Gap[]; upAtEnd: boolean }[];
	changes: Record<string, Change[]>;
	/** Each change in what a switch's BPDUs say on each access uplink cable, and the longest silence. */
	bpdus: Record<string, Bpdu[]>;
	/** The longest time neither cable carried a BPDU from the pair, ms. */
	bpduSilence: number;
	settled: boolean;
}
const record = {
	version, lab: topology, protocol, root, fallback, startedAt: new Date().toISOString(), routeros: "", ids: {} as Record<string, string>,
	settings: {} as Record<string, Row>, initial: {} as Record<string, unknown>, clock: {} as Record<string, number>, steps: [] as Step[], outcome: "running", error: "",
};
const save = () => writeFileSync(join(out, "run.json"), `${JSON.stringify(record, null, "\t")}\n`);

/** The access switch's captures: a guest reboot keeps its QEMU, so each is one file for the whole run. */
let captures: Record<"acs1" | "acs2" | "h2ac", string>;
/**
 * Host clock minus capture clock, ms. QEMU's filter-dump counts from the whole second its
 * filter was made in, so a capture runs up to a second behind the host. host2 pings five
 * addresses nobody has, and each one's first ARP request is found in the capture. The smallest
 * difference is the one with the least REST latency in it.
 */
let clockOffset = 0;
async function calibrate(lab: Lab): Promise<void> {
	const asked: [string, number][] = [];
	for (let i = 201; i <= 205; i++) {
		asked.push([`10.0.11.${i}`, Date.now()]);
		await run(lab.host2, `/ping 10.0.11.${i} count=1`);
	}
	await Bun.sleep(200);
	const frames = readPcap(readFileSync(captures.h2ac));
	const offsets = asked.flatMap(([address, at]) => { const seen = firstArpFor(frames, address); return seen === null ? [] : [at - seen]; });
	check(offsets.length >= 3, `clock calibration: only ${offsets.length} of 5 ARP markers in the capture`);
	clockOffset = Math.max(...offsets);
	record.clock = { offsetMs: Math.round(clockOffset), spreadMs: Math.round(Math.max(...offsets) - Math.min(...offsets)) };
}
function measureWire(started: number, ended: number): Pick<Step, "streams" | "bpdus"> {
	const pinged = new Map(icmpStreams(readPcap(readFileSync(captures.h2ac), clockOffset)).map(s => [s.stream, s.probes]));
	// All four, also one that never got as far as sending a request.
	const streams = STREAMS.map((_, i) => `10.0.1${i + 1}.2`).map(stream => {
		const { gaps, sent, lost, upAtEnd } = gapsOf(pinged.get(stream) ?? [], started, ended);
		return { stream, sent, lost, gaps, upAtEnd };
	});
	const bpdus: Record<string, Bpdu[]> = {};
	for (const cable of ["acs1", "acs2"] as const) {
		bpdus[cable] = bpduTimeline(readPcap(readFileSync(captures[cable]), clockOffset), started, ended);
	}
	return { streams, bpdus };
}

const connected = async (lab: Lab) => (await Promise.all([lab.switch1, lab.switch2].map(c => monitor(c, "/interface/bridge/monitor", { numbers: "bridge" })))).every(b => b["mlag-state"] === "connected");
/** Whether the three switches agree on the root the lab gave them. */
async function sameRoot(lab: Lab): Promise<boolean> {
	const ids = await Promise.all([lab.switch1, lab.switch2, lab.access].map(async c => (await monitor(c, "/interface/bridge/monitor", { numbers: "bridge" }))["root-bridge-id"]));
	return ids.every(id => id?.startsWith("0x1000.") && id === ids[0]);
}
const settled = async (lab: Lab) => (plain ? await sameRoot(lab) : await connected(lab)) && uplinksReady(await uplinks(lab.access));

async function step(lab: Lab, name: string, tailSeconds: number, act: (started: number, s: Partial<Step>) => Promise<void>): Promise<void> {
	const partial: Partial<Step> = {};
	const started = Date.now();
	const stopWatch = watch(lab, started);
	let ok = false;
	await Bun.sleep(1000);
	const fault = Date.now();
	try {
		await act(fault, partial);
		// The rejoin is part of what the step measures: MLAG reconnects about 15 s after the
		// reboot notice, and the fault on 7.26rc1 came when it did. So wait for the pair to be
		// whole, then keep measuring for the tail.
		ok = await until("the pair and the uplink to settle", () => settled(lab), 60_000);
		await Bun.sleep(tailSeconds * 1000);
		ok = ok && await settled(lab).catch(() => false);
	} catch (error) {
		partial.error = error instanceof Error ? error.message : String(error);
	}
	const ended = Date.now();
	const changes = await stopWatch();
	for (const list of Object.values(changes)) for (const c of list) c.ms -= fault - started;
	const result: Step = {
		name, startedAt: new Date(fault).toISOString(), ...partial, seconds: Math.round((ended - fault) / 1000),
		...measureWire(fault, ended), changes, settled: ok,
		bpduSilence: bpduSilence((["acs1", "acs2"] as const).map(c => readPcap(readFileSync(captures[c]), clockOffset)), record.ids.access ?? "", fault, ended),
	};
	record.steps.push(result);
	save();
	for (const role of ["access", "switch1", "switch2"] as Role[]) {
		const lines = await newStpLines(lab, role);
		appendFileSync(join(out, "stp-log.txt"), `=== ${name} — ${role}\n${lines.join("\n")}\n`);
	}
	const worst = result.streams.map(s => `${(Math.max(0, ...s.gaps.map(g => g.ms)) / 1000).toFixed(1)}${s.upAtEnd ? "" : "+down"}`).join(" / ");
	console.log(`  ${name}: longest gap per stream ${worst} s; settled=${ok}${partial.error ? `; ERROR ${partial.error}` : ""}`);
	console.log(`    access root: ${(changes["access root"] ?? []).map(c => `${(c.ms / 1000).toFixed(1)}s ${c.value}`).join(" → ")}`);
	for (const [key, list] of Object.entries(changes)) if (key.startsWith("access ") && key !== "access root") console.log(`    ${key}: ${list.map(c => `${(c.ms / 1000).toFixed(1)}s ${c.value}`).join(" → ")}`);
	check(!partial.error, partial.error ?? "");
}

const wanted = opt("steps")?.split(",");
async function exercise(): Promise<void> {
	// All of them settle first, so that a failed boot leaves no other one starting behind the cleanup.
	const boots = await Promise.allSettled(ROLES.map(boot));
	const chrs = boots.map(b => { if (b.status === "rejected") throw b.reason; return b.value; });
	const lab = Object.fromEntries(ROLES.map((role, i) => [role, chrs[i]])) as Lab;
	for (const role of ROLES) qmps[role] = await Qmp.open(qmpPath(role));
	record.routeros = rows(await lab.switch1.rest("/system/resource"))[0]?.version ?? "";
	check(record.routeros.split(" ")[0] === version, `expected ${version}, booted ${record.routeros}`);
	captures = {
		acs1: lab.access.captureFiles().ether2 as string,
		acs2: lab.access.captureFiles().ether3 as string,
		h2ac: lab.access.captureFiles().ether4 as string,
	};
	const configuredAt = Date.now();
	await Promise.all(ROLES.map(async role => { for (const line of CONFIG[role]) await run(lab[role], line); }));
	for (const role of ["switch1", "switch2", "access"] as Role[]) record.settings[role] = rows(await lab[role].rest("/interface/bridge"))[0] ?? {};
	check(plain || record.settings.switch1?.["mlag-lacp-fallback"] === (fallback === "yes" ? "true" : "false"), `mlag-lacp-fallback reads back ${record.settings.switch1?.["mlag-lacp-fallback"]}`);
	const portNamed = async (role: Role, name: string) => rows(await lab[role].rest("/interface/bridge/port")).find(p => p.interface === name)?.[".id"] ?? "";
	portId.uplinks = await Promise.all(UPLINKS.map(name => portNamed("access", name)));
	portId.access = await portNamed("switch1", plain ? "ether4" : "access");
	check(portId.uplinks.every(Boolean) && portId.access, "no bridge port ID for the access link");
	if (protocol !== "rstp") {
		// One region needs one digest: the hash of the VLAN mapping, which each switch works out itself.
		const digests = await Promise.all([lab.switch1, lab.switch2, lab.access].map(async c => (await monitor(c, "/interface/bridge/monitor", { numbers: "bridge" }))["mst-config-digest"]));
		check(digests[0] && new Set(digests).size === 1, `the switches are not in one region: ${digests.join(", ")}`);
	}
	await calibrate(lab);
	for (let i = 1; i <= STREAMS.length; i++) await run(lab.host2, `:execute {/ping 10.0.1${i}.1 src-address=10.0.1${i}.2 interval=100ms count=1000000}`);

	// The initial state is itself a result with the access switch as root: before the agreement
	// fix its uplink never forwards, so this must not be a precondition.
	if (!plain) check(await until("MLAG to connect", () => connected(lab), 90_000), "MLAG never connected");
	const forwarded = await until("the access uplink to forward", async () => uplinksReady(await uplinks(lab.access)), 45_000);
	await Bun.sleep(5000);
	record.initial = {
		uplinkForwards: forwarded,
		secondsAfterConfig: Math.round((Date.now() - configuredAt) / 1000),
		uplinks: await uplinks(lab.access),
		pairPort: await monitor(lab.switch1, "/interface/bridge/port/monitor", { numbers: portId.access }),
		wire: measureWire(configuredAt, Date.now()),
	};
	for (const role of ["switch1", "switch2", "access"] as Role[]) {
		const bridge = await monitor(lab[role], "/interface/bridge/monitor", { numbers: "bridge" });
		record.ids[role] = bridge["bridge-id"] ?? "?";
		record.ids[`${role} root`] = bridge["root-bridge-id"] ?? "?";
		await newStpLines(lab, role);
	}
	save();
	console.log(`✓ ${record.routeros}, ${protocol}, ${plain ? "no MLAG, switch1" : root} as root, fallback=${fallback}: uplink forwards after configuration: ${forwarded}`);
	console.log(`  bridge IDs ${JSON.stringify(record.ids)}`);

	const cableReplug: [string, () => Promise<void>] = ["cable-replug", () => step(lab, "cable-replug", 15, async () => { await setCables(lab, ["acs1"], "down"); await Bun.sleep(8000); await setCables(lab, ["acs1"], "up"); })];
	const steps: [string, () => Promise<void>][] = plain
		? [
			["primary-ports", () => step(lab, "primary-ports", 20, async (t, s) => { s.reboot = {}; await reboot(lab, "switch1", "ports", s.reboot, t); })],
			["primary-carrier", () => step(lab, "primary-carrier", 20, async (t, s) => { s.reboot = {}; await reboot(lab, "switch1", "carrier", s.reboot, t); })],
			cableReplug,
		]
		: root === "pair"
		? [
			["primary-ports", () => step(lab, "primary-ports", 20, async (t, s) => { s.reboot = {}; await reboot(lab, "switch1", "ports", s.reboot, t); })],
			["primary-carrier", () => step(lab, "primary-carrier", 20, async (t, s) => { s.reboot = {}; await reboot(lab, "switch1", "carrier", s.reboot, t); })],
			["secondary-ports", () => step(lab, "secondary-ports", 20, async (t, s) => { s.reboot = {}; await reboot(lab, "switch2", "ports", s.reboot, t); })],
			["secondary-carrier", () => step(lab, "secondary-carrier", 20, async (t, s) => { s.reboot = {}; await reboot(lab, "switch2", "carrier", s.reboot, t); })],
		]
		: [
			["access-reboot", () => step(lab, "access-reboot", 15, async (t, s) => { s.reboot = {}; await reboot(lab, "access", "ports", s.reboot, t); })],
			cableReplug,
			["uplink-replug", () => step(lab, "uplink-replug", 15, async () => { await setCables(lab, ["acs1", "acs2"], "down"); await Bun.sleep(8000); await setCables(lab, ["acs1", "acs2"], "up"); })],
			["primary-ports", () => step(lab, "primary-ports", 20, async (t, s) => { s.reboot = {}; await reboot(lab, "switch1", "ports", s.reboot, t); })],
		];
	for (const [name, go] of steps) if (!wanted || wanted.includes(name)) await go();
	record.outcome = "complete";
}

try {
	await exercise();
} catch (error) {
	record.outcome = "failed";
	record.error = error instanceof Error ? error.message : String(error);
	console.error(`✗ ${record.error}`);
	process.exitCode = 1;
} finally {
	try { save(); } catch (error) { console.error(`✗ run.json: ${error}`); process.exitCode = 1; }
	for (const qmp of Object.values(qmps)) qmp.close();
	if (!keep) {
		for (const chr of booted) await chr.remove().catch(error => { console.error(`✗ ${chr.name}: ${error}`); process.exitCode = 1; });
		for (const role of ROLES) rmSync(qmpPath(role), { force: true });
	}
}
