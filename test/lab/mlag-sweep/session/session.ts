#!/usr/bin/env bun
// cspell:ignore sess
/**
 * session — does the loop after a secondary's reboot follow the MLAG session, or the build?
 *
 * 7.26rc1 loops frames as a rebooted secondary comes back and 7.26beta8 doesn't (../REPORT.md).
 * EdPa (274744 #127): up to 7.26beta8 a CHR pair stayed `connected` while a peer rebooted, because
 * the peer port keeps carrier; since rc1 the rebooting switch says goodbye, and fallback happens as
 * on hardware. So this lab makes an older build lose the session too, and counts the loops again.
 *
 * The lab is examples/mlag's --two-pair --flood: two pairs joined by one bond, host1 on pair A
 * sending a broadcast and an unknown-unicast ping stream (10 a second each), STP off. Each step
 * reboots switch-a2, pair A's secondary, with /system/reboot:
 *   carrier     every cable keeps carrier: the step that loops on 7.26rc1 and later
 *   peer        only the peer link drops, at both ends when the guest resets (QMP), and comes back
 *               when RouterOS opens that port. Every other cable keeps carrier
 *   reset       as peer, but a hard reset (QMP system_reset): no goodbye, whatever the build
 *   held        as peer, and from the reset until HOLD_MS after the request switch-a1 hears nothing
 *               on the peer link (fault(), one way). The pair can't open a session, while what
 *               switch-a1 floods still reaches switch-a2: an older build then spends as long
 *               without a session as 7.26rc1 and later do. A bridge filter on ethertype 0x88B5
 *               can't do this: it never sees the pair's own frames (0 packets, 7.25.3 and 7.26beta8)
 *   all         as peer, but all three cables of switch-a2 drop at both ends, and each comes back when
 *               RouterOS opens its port: what EdPa asked for (274744 #130)
 *   all-reset   as all, but a hard reset: no goodbye
 *   all-late    as all, but the cables stay down until LATE_MS after the request, as if the switch
 *               took longer to boot than its peer waits after the goodbye
 *
 * Run:  bun run test/lab/mlag-sweep/session/session.ts --version 7.26rc4 --fallback yes|no --out <dir>
 *                                                     [--steps peer,carrier,...] [--lacp-strict] [--keep]
 *   --fallback  mlag-lacp-fallback on all four switches, always set: its default changed in 7.26rc4
 *   --steps     the steps in order, a step may repeat (default peer,carrier,reset,held)
 *   --lacp-strict  lacp-strict=yes min-links=1 on every MLAG bond (7.26beta4 and later)
 *
 * host1 pings host2 from its bond and from three macvlans with MACs of their own. Every bond hashes on
 * MACs, so some of the four streams cross switch-a2 and some don't; measure.ts says which.
 *
 * <dir> gets mlag.json (the form ../loops.py reads), the switches' bridge log and the pcaps, so it
 * takes one run. The numbers come from the captures (measure.ts).
 */
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { QuickCHR, type ChrInstance } from "../../../../src/index.ts";
import { check, exampleMachineName } from "../../../../examples/lib.ts";
import { Qmp } from "../../mlag-stp/qmp.ts";
import { addResults, MARKERS, SOURCES, type Change, type Record_, type Step } from "./measure.ts";

const text = { type: "string" } as const;
const { values: opt } = parseArgs({ options: { version: text, fallback: text, out: text, steps: text, "lacp-strict": { type: "boolean", default: false }, keep: { type: "boolean", default: false } } });
const version = opt.version ?? "";
check(version && opt.out, "--version and --out are required");
check(opt.fallback === "yes" || opt.fallback === "no", "--fallback must be yes or no");
const fallback = opt.fallback;
const strict = opt["lacp-strict"];
const out = resolve(opt.out ?? "");
/** When 7.26rc1 and later reconnect after a peer's goodbye: 15 s after it, and the goodbye comes 1 s after the request. */
const HOLD_MS = 16_000;
/** all-late: well after the 15 s. */
const LATE_MS = 25_000;
const KINDS = ["peer", "carrier", "reset", "held", "all", "all-reset", "all-late"] as const;
type Kind = typeof KINDS[number];
const kinds = (opt.steps ?? "peer,carrier,reset,held").split(",") as Kind[];
check(kinds.every(k => KINDS.includes(k)), `--steps takes a comma list of ${KINDS.join(", ")}`);
check(!existsSync(join(out, "pcap")), `${out} already holds a run`);
mkdirSync(join(out, "pcap"), { recursive: true });

// Machines, cables and configuration as in examples/mlag --two-pair.
const ROLES = ["switch-a1", "switch-a2", "switch-b1", "switch-b2", "host1", "host2"] as const;
type Role = typeof ROLES[number];
const SWITCHES = ROLES.filter(role => role.startsWith("switch"));
const CABLES: Record<Role, string[]> = {
	"switch-a1": ["peer-a", "ab1", "h1-a1"], // ether2 peer link, ether3 to pair B, ether4 to host1
	"switch-a2": ["peer-a", "ab2", "h1-a2"],
	"switch-b1": ["peer-b", "ab1", "h2-b1"],
	"switch-b2": ["peer-b", "ab2", "h2-b2"],
	host1: ["h1-a1", "h1-a2"],
	host2: ["h2-b1", "h2-b2"],
};
function configOf(role: Role): string[] {
	if (role === "host1" || role === "host2") return [
		`/system/identity/set name=${role}`,
		"/interface/bonding/add name=bond0 mode=802.3ad slaves=ether2,ether3 lacp-rate=1sec",
		`/ip/address/add address=10.0.10.${role.at(-1)}/24 interface=bond0`,
	];
	const [pair, n] = role.slice(-2);
	const host = pair === "a" ? "host1" : "host2";
	const lacp = strict ? " lacp-strict=yes min-links=1" : "";
	return [
		`/system/identity/set name=${role}`,
		`/interface/bonding/add name=inter-pair mode=802.3ad mlag-id=${pair === "a" ? 10 : 20} slaves=ether3 lacp-rate=1sec${lacp}`,
		`/interface/bonding/add name=${host} mode=802.3ad mlag-id=${pair === "a" ? 1 : 2} slaves=ether4 lacp-rate=1sec${lacp}`,
		`/interface/bridge/add name=bridge vlan-filtering=yes protocol-mode=none mlag-peer-port=ether2${n === "1" ? " mlag-priority=64" : ""} mlag-lacp-fallback=${fallback}`,
		"/interface/bridge/port/add bridge=bridge interface=ether2",
		"/interface/bridge/port/add bridge=bridge interface=inter-pair pvid=10",
		`/interface/bridge/port/add bridge=bridge interface=${host} pvid=10`,
		"/interface/bridge/vlan/add bridge=bridge tagged=ether2 vlan-ids=10",
		"/system/logging/action/set [find name=memory] memory-lines=20000",
	];
}

type Row = Record<string, string>;
const rows = (v: unknown): Row[] => Array.isArray(v) ? v as Row[] : v && typeof v === "object" ? [v as Row] : [];
const REJECTED = /^(failure:|syntax error|bad command name|bad parameter|expected |input does not match|no such item|invalid value|value of \S+ (?:is )?out of range)/m;
type Lab = Record<Role, ChrInstance>;

async function run(chr: ChrInstance, script: string): Promise<string> {
	const output = (await chr.exec(script, { timeout: 30_000 })).output;
	check(!REJECTED.test(output), `${chr.name}: ${script}\n${output}`);
	return output;
}
async function monitor(chr: ChrInstance, path: string, args: Row): Promise<Row[]> {
	const read = chr.rest(path, { method: "POST", body: JSON.stringify({ ...args, once: "yes" }) }).then(rows);
	return Promise.race([read, Bun.sleep(1500).then(() => { throw new Error("unanswered"); })]);
}
async function until(what: string, test: () => Promise<boolean>, timeoutMs: number, everyMs = 300): Promise<void> {
	const end = Date.now() + timeoutMs;
	while (Date.now() < end) {
		if (await test().catch(() => false)) return;
		await Bun.sleep(everyMs);
	}
	throw new Error(`gave up waiting for ${what} after ${timeoutMs / 1000} s`);
}

const prefix = exampleMachineName("sess");
const qmpPath = join(tmpdir(), `${prefix.slice(-12)}.qmp`);
const booted: ChrInstance[] = [];
/** Settles when every start has ended, well or not. */
let booting: Promise<unknown> = Promise.resolve();
async function boot(role: Role): Promise<ChrInstance> {
	const chr = await QuickCHR.start({
		name: `${prefix}-${role}`, version, mem: 256, secureLogin: true, disableAdmin: true,
		networks: ["user", ...CABLES[role].map(cable => ({
			type: "socket" as const, name: `${prefix}-${cable}`, speed: 10000, duplex: "full" as const,
			capture: { start: "on" as const, dir: join(out, "pcap") },
		}))],
		...(role === "switch-a2" ? { qemuArgs: ["-qmp", `unix:${qmpPath},server=on,wait=off`] } : {}),
	});
	booted.push(chr);
	return chr;
}

const mlagState = async (chr: ChrInstance) => (await monitor(chr, "/interface/bridge/monitor", { numbers: "bridge" }))[0]?.["mlag-state"] ?? "?";
const inBond = (m: Row) => /C/.test(m.flags ?? "") && /D/.test(m.flags ?? "") && /^[1-9]/.test(m.key ?? "");
/** Both pairs connected, and both members of each host's bond in it with one partner. */
async function whole(lab: Lab): Promise<boolean> {
	const states = await Promise.all(SWITCHES.map(role => mlagState(lab[role])));
	const bonds = await Promise.all([lab.host1, lab.host2].map(h => monitor(h, "/interface/bonding/monitor-slaves", { bond: "bond0" })));
	const inter = await Promise.all(SWITCHES.map(role => monitor(lab[role], "/interface/bonding/monitor-slaves", { bond: "inter-pair" })));
	return states.every(s => s === "connected") && inter.flat().length === 4 && inter.flat().every(inBond)
		&& bonds.every(members => members.length === 2 && members.every(inBond) && members[0]?.["partner-sys-id"] === members[1]?.["partner-sys-id"]);
}

/** mlag-state on both switches of pair A every 250 ms; keeps the changes, on the host's clock. */
function watch(lab: Lab): () => Promise<Record<string, Change[]>> {
	const seen: Record<string, Change[]> = {};
	let stop = false;
	const loops = (["switch-a1", "switch-a2"] as const).map(async role => {
		const list: Change[] = [];
		seen[role] = list;
		while (!stop) {
			const asked = Date.now();
			const value = await mlagState(lab[role]).catch(() => "unreadable");
			if (list.at(-1)?.value !== value) list.push({ at: Date.now(), value });
			await Bun.sleep(Math.max(0, asked + 250 - Date.now()));
		}
	});
	return async () => { stop = true; await Promise.all(loops); return seen; };
}

/** The last log entry saved. A reboot empties the memory log and starts its numbers again, so step() forgets switch-a2's. */
const logSeen = new Map<Role, number>();
async function saveLogs(lab: Lab, when: string): Promise<void> {
	for (const role of ["switch-a1", "switch-a2"] as const) {
		const lines = rows(await lab[role].rest("/log")).filter(l => /bridge|bond/.test(l.topics ?? ""));
		const number = (l: Row) => Number.parseInt((l[".id"] ?? "*0").slice(1), 16);
		const last = logSeen.get(role) ?? -1;
		const fresh = lines.filter(l => number(l) > last);
		logSeen.set(role, Math.max(-1, ...lines.map(number)));
		appendFileSync(join(out, "switch-log.txt"), `=== ${role}, ${when}\n${fresh.map(l => `${l.time} ${l.topics} ${l.message}`).join("\n")}\n`);
	}
}

const record: Record_ = {
	schema: 1, example: "mlag-sweep/session", outcome: "running", startedAt: new Date().toISOString(), host: `${process.platform}/${process.arch}`, routeros: "",
	options: { version, twoPair: true, flood: true, lacpStrict: strict, lacpFallback: fallback === "yes", noLacpFallback: fallback === "no", mlagInitDelaySeconds: null },
	markers: [], steps: [],
};
const save = () => writeFileSync(join(out, "mlag.json"), `${JSON.stringify(record, null, "\t")}\n`);

/** The far end of each of switch-a2's cables. */
const FAR_END = { ether2: ["switch-a1", "ether2"], ether3: ["switch-b2", "ether3"], ether4: ["host1", "ether3"] } as const;
type Port = keyof typeof FAR_END;
async function cables(lab: Lab, ports: Port[], state: "up" | "down"): Promise<void> {
	await Promise.all([
		lab["switch-a2"].link(Object.fromEntries(ports.map(port => [port, state]))),
		...ports.map(port => lab[FAR_END[port][0]].link({ [FAR_END[port][1]]: state })),
	]);
}

async function step(lab: Lab, qmp: Qmp, kind: Kind): Promise<void> {
	const stopWatch = watch(lab);
	await Bun.sleep(3000);
	const reset = qmp.nextReset();
	const requested = Date.now();
	const since = () => Date.now() - requested;
	const s: Step = { name: `reboot of pair A's secondary, ${kind}`, kind, startedAt: new Date(requested).toISOString(), windowMs: 0, settled: false, recovered: false, resetMs: null, peerDownMs: null, peerUpMs: null, portsMs: {}, mlag: {} };
	const cut: Port[] = kind === "carrier" ? [] : kind.startsWith("all") ? ["ether2", "ether3", "ether4"] : ["ether2"];
	const cablesUpMs: Record<string, number> = {};
	s.cablesUpMs = cablesUpMs;
	const raise = async (ports: Port[]) => {
		if (ports.length === 0) return;
		await cables(lab, ports, "up");
		for (const port of ports) cablesUpMs[port] = since();
		s.peerUpMs = cablesUpMs.ether2 ?? null;
	};
	record.steps.push(s);
	try {
		if (kind === "reset" || kind === "all-reset") await qmp.command("system_reset");
		else await run(lab["switch-a2"], ":execute {:delay 1s; /system/reboot}");
		check(await Promise.race([reset.then(() => true), Bun.sleep(30_000).then(() => false)]), "switch-a2 did not reset within 30 s");
		s.resetMs = since();
		logSeen.delete("switch-a2");
		if (cut.length > 0) {
			await cables(lab, cut, "down");
			s.peerDownMs = since();
		}
		if (kind === "held") await lab["switch-a1"].fault("ether2", { drop: "ingress" });
		await until("switch-a2's ports to open", async () => {
			for (const port of await qmp.openPorts()) s.portsMs[port] ??= since();
			if (kind !== "all-late") await raise(cut.filter(port => s.portsMs[port] !== undefined && cablesUpMs[port] === undefined));
			return Object.keys(s.portsMs).length === 3;
		}, 90_000, 50);
		if (kind === "all-late") {
			await Bun.sleep(Math.max(0, LATE_MS - since()));
			await raise(cut);
		}
		if (kind === "held") {
			await Bun.sleep(Math.max(0, HOLD_MS - since()));
			await lab["switch-a1"].fault("ether2", null);
			s.heldUntilMs = since();
		}
		await until("the lab to be whole", () => whole(lab), 120_000);
		s.settled = true;
		await Bun.sleep(20_000);
	} finally {
		s.windowMs = since();
		s.mlag = Object.fromEntries(Object.entries(await stopWatch()).map(([role, list]) => [role, list.map(({ at, value }) => ({ at: at - requested, value }))]));
		save();
	}
	await saveLogs(lab, s.name);
	console.log(`  ${s.name}: reset ${s.resetMs}, cables down ${s.peerDownMs}, up ${JSON.stringify(cablesUpMs)}, ports ${JSON.stringify(s.portsMs)}; switch-a1 ${s.mlag["switch-a1"]?.map(c => `${(c.at / 1000).toFixed(1)} ${c.value}`).join(" → ")}`);
}

let qmp: Qmp | undefined;
async function exercise(): Promise<void> {
	// All of them settle first, so that a failed boot leaves no other one starting behind the cleanup.
	const starts = Promise.allSettled(ROLES.map(boot));
	booting = starts;
	const boots = await starts;
	const lab = Object.fromEntries(boots.map((b, i) => { if (b.status === "rejected") throw b.reason; return [ROLES[i], b.value]; })) as Lab;
	qmp = await Qmp.open(qmpPath);
	record.routeros = rows(await lab["switch-a1"].rest("/system/resource"))[0]?.version ?? "";
	check(record.routeros.split(" ")[0] === version, `expected ${version}, booted ${record.routeros}`);
	await Promise.all(ROLES.map(async role => { for (const line of configOf(role)) await run(lab[role], line); }));
	const reads = rows(await lab["switch-a1"].rest("/interface/bridge"))[0]?.["mlag-lacp-fallback"];
	check(reads === (fallback === "yes" ? "true" : "false") || reads === fallback, `mlag-lacp-fallback reads back ${reads}`);
	const bondMac = rows(await lab.host1.rest("/interface/bonding"))[0]?.["mac-address"] ?? "";
	check(/^[0-9A-F]{2}(:[0-9A-F]{2}){5}$/i.test(bondMac), `host1's bond has no MAC: ${bondMac}`);
	for (const [n, address] of SOURCES.slice(1).entries()) {
		const own = `${bondMac.slice(0, 15)}${(Number.parseInt(bondMac.slice(15), 16) ^ (n + 1)).toString(16).padStart(2, "0")}`;
		await run(lab.host1, `/interface/macvlan/add name=alt${n + 1} interface=bond0 mac-address=${own}`);
		await run(lab.host1, `/ip/address/add address=${address}/24 interface=alt${n + 1}`);
	}
	await until("the lab to be whole", () => whole(lab), 180_000, 1000);
	// Each asks for an address nobody has, so its first ARP request ties host1's captures to this clock.
	for (const address of MARKERS) {
		record.markers.push({ address, at: Date.now() });
		await run(lab.host1, `/ping ${address} count=1`);
	}
	await run(lab.host1, "/ip/arp/add address=10.0.10.99 mac-address=02:00:00:00:10:99 interface=bond0");
	for (const target of ["10.0.10.255", "10.0.10.99"]) await run(lab.host1, `:execute {/ping ${target} interval=100ms count=1000000 src-address=10.0.10.1 interface=bond0}`);
	for (const [n, address] of SOURCES.entries()) await run(lab.host1, `:execute {/ping 10.0.10.2 interval=100ms count=1000000 src-address=${address} interface=${n === 0 ? "bond0" : `alt${n}`}}`);
	await Bun.sleep(20_000);
	await saveLogs(lab, "setup");
	console.log(`✓ ${record.routeros}, mlag-lacp-fallback=${fallback}: both pairs connected, every bond whole`);
	for (const kind of kinds) await step(lab, qmp, kind);
}

let removal: Promise<void> | undefined;
const removeAll = () => removal ??= (async () => {
	qmp?.close();
	if (opt.keep) return;
	for (const chr of booted) await chr.remove().catch(error => { console.error(`✗ ${chr.name}: ${error}`); process.exitCode = 1; });
	rmSync(qmpPath, { force: true });
})();
// QEMU runs detached, so an interrupted lab has to remove its VMs itself.
let interrupted = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => {
	if (interrupted) return;
	interrupted = true;
	console.error(`${signal}: ${opt.keep ? "leaving the VMs running" : "removing the VMs, after any start still under way"}`);
	void booting.then(removeAll).finally(() => process.exit(130));
});

try {
	await exercise();
} catch (error) {
	record.outcome = "failed";
	record.error = error instanceof Error ? error.message : String(error);
	console.error(`✗ ${record.error}`);
	process.exitCode = 1;
} finally {
	try { save(); } finally { await removeAll(); }
}
if (record.steps.length > 0) {
	try {
		await addResults(out, record);
		if (record.outcome === "running") record.outcome = "passed";
		for (const s of record.steps) console.log(`  ${s.name}: ${JSON.stringify(s.result)}`);
	} catch (error) {
		record.outcome = "failed";
		record.error = `${record.error ? `${record.error}; ` : ""}measuring: ${error instanceof Error ? error.message : String(error)}`;
		console.error(`✗ ${record.error}`);
		process.exitCode = 1;
	}
	save();
}
