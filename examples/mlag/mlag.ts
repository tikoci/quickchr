#!/usr/bin/env bun
/**
 * mlag — an MLAG switch pair and two LACP-bonded hosts, joined by quickchr socket links.
 *
 * Four CHRs. switch1 and switch2 run MLAG with spanning tree off and a peer link between them.
 * host1 and host2 each bond one cable to each switch with LACP (802.3ad). While host1 pings
 * host2 every 100 ms, the script pulls cables, silences one end of a cable, and cuts and
 * restores the MLAG primary's power, then reports the longest gap in the pings for each step.
 *
 * The lab is a cut-down copy of the "Small" lab in narrowin/mikrotik-mlag-testsuite
 * (Apache-2.0), which runs the same design in containerlab. Its faults follow the CHR cases in
 * Larsa's "RouterOS MLAG: use cases, known issues and fixes" forum thread. See README.md.
 *
 * Run:  bun run mlag.ts [--version 7.25.2] [--cli] [--lacp-strict] [--no-lacp-fallback] [--keep]
 *   --version           pin a RouterOS build (default: the stable channel)
 *   --cli               boot and configure through the quickchr CLI instead of the library
 *   --lacp-strict       set lacp-strict=yes min-links=1 on the switches' host bonds (7.26beta4+)
 *   --no-lacp-fallback  set mlag-lacp-fallback=no on both switches (RouterOS 7.25+)
 *   --keep              leave the lab running afterwards (remove with: quickchr remove <name>)
 */
import { join } from "node:path";
import { QuickCHR, type ChrInstance, type NetworkSpecifier } from "../../src/index.ts";
import { check, exampleMachineName, runExample } from "../lib.ts";

const argv = process.argv.slice(2);
const cliMode = argv.includes("--cli");
const keep = argv.includes("--keep");
const noLacpFallback = argv.includes("--no-lacp-fallback");
const lacpStrict = argv.includes("--lacp-strict");
const versionIndex = argv.indexOf("--version");
const version = versionIndex >= 0 ? argv[versionIndex + 1] : undefined;
if (versionIndex >= 0) check(version && !version.startsWith("--"), "--version needs a value");

/**
 * QEMU's virtio-net reports no speed and half duplex unless it is told otherwise. RouterOS gives
 * a half-duplex port LACP key 0, and the bond never forms. These two globals apply to every
 * virtio-net-pci NIC of the machine, so every port reports 10 Gbit/s full duplex.
 */
const FULL_DUPLEX_10G = ["-global", "virtio-net-pci.speed=10000", "-global", "virtio-net-pci.duplex=full"];

type Role = "switch1" | "switch2" | "host1" | "host2";
const ROLES: Role[] = ["switch1", "switch2", "host1", "host2"];

/**
 * The cables. Each machine's `ether1` is a user-mode NIC for quickchr's own management; the
 * cables follow in this order, so the first is `ether2` (QEMU netdev `net1`), and so on.
 */
const CABLES: Record<Role, string[]> = {
	switch1: ["peer", "h1-s1", "h2-s1"], // ether2 peer link, ether3 to host1, ether4 to host2
	switch2: ["peer", "h1-s2", "h2-s2"],
	host1: ["h1-s1", "h1-s2"], // ether2 to switch1, ether3 to switch2
	host2: ["h2-s1", "h2-s2"],
};

/** Where one end of a cable plugs in. */
interface End { role: Role; ether: string; netdev: string }
function endsOf(cable: string): End[] {
	return ROLES.flatMap(role => {
		const index = CABLES[role].indexOf(cable);
		return index < 0 ? [] : [{ role, ether: `ether${index + 2}`, netdev: `net${index + 1}` }];
	});
}

/** Configuration after the narrowin Small lab's switch.rsc, with spanning tree off. */
const CONFIG: Record<Role, string[]> = {
	switch1: switchConfig(1),
	switch2: switchConfig(2),
	host1: hostConfig(1),
	host2: hostConfig(2),
};

function switchConfig(n: number): string[] {
	const strict = lacpStrict ? " lacp-strict=yes min-links=1" : "";
	return [
		`/system/identity/set name=switch${n}`,
		// A host bond's mlag-id must match on both switches; that is what makes the pair one
		// LACP partner. lacp-rate=1sec lets a cable rejoin in seconds rather than 30 to 90 s.
		// --lacp-strict withdraws a bond with no negotiated member, so MLAG forwards over the
		// peer link instead (narrowin's "Small strict" lab).
		`/interface/bonding/add name=host1 mode=802.3ad mlag-id=1 slaves=ether3 lacp-rate=1sec${strict}`,
		`/interface/bonding/add name=host2 mode=802.3ad mlag-id=2 slaves=ether4 lacp-rate=1sec${strict}`,
		// MLAG carries the host VLAN tagged on the peer link. mlag-priority (0..128, default 128)
		// elects the primary; the lower value wins, so switch1 is always the primary.
		`/interface/bridge/add name=bridge vlan-filtering=yes protocol-mode=none mlag-peer-port=ether2${n === 1 ? " mlag-priority=64" : ""}${noLacpFallback ? " mlag-lacp-fallback=no" : ""}`,
		"/interface/bridge/port/add bridge=bridge interface=ether2",
		"/interface/bridge/port/add bridge=bridge interface=host1 pvid=10",
		"/interface/bridge/port/add bridge=bridge interface=host2 pvid=10",
		"/interface/bridge/vlan/add bridge=bridge tagged=ether2 vlan-ids=10",
	];
}

function hostConfig(n: number): string[] {
	return [
		`/system/identity/set name=host${n}`,
		"/interface/bonding/add name=bond0 mode=802.3ad slaves=ether2,ether3 lacp-rate=1sec",
		`/ip/address/add address=10.0.10.${n}/24 interface=bond0`,
	];
}

// ── quickchr access: library or CLI ───────────────────────────────────────────

async function cli(args: string[]): Promise<string> {
	const invocation = process.env.QUICKCHR?.trim().split(/\s+/) ?? ["bun", "run", join(import.meta.dir, "../../src/cli/index.ts")];
	const child = Bun.spawn([...invocation, ...args], { stdout: "pipe", stderr: "inherit" });
	const output = await new Response(child.stdout).text();
	check(await child.exited === 0, `quickchr ${args.slice(0, 2).join(" ")} failed`);
	return output;
}

async function boot(prefix: string, role: Role): Promise<ChrInstance> {
	const name = `${prefix}-${role}`;
	const cables: NetworkSpecifier[] = CABLES[role].map(cable => ({ type: "socket", name: `${prefix}-${cable}` }));
	if (cliMode) {
		const args = ["start", name, ...(version ? ["--version", version] : ["--channel", "stable"]),
			"--no-secure-login", "--mem", "256", "--add-network", "user"];
		for (const cable of CABLES[role]) args.push("--add-network", `socket::${prefix}-${cable}`);
		for (const arg of FULL_DUPLEX_10G) args.push(`--qemu-arg=${arg}`);
		await cli(args);
		const chr = QuickCHR.get(name);
		check(chr, `${name}: the CLI started no machine`);
		return chr;
	}
	return QuickCHR.start({
		name,
		...(version ? { version } : { channel: "stable" as const }),
		secureLogin: false,
		mem: 256,
		networks: ["user", ...cables],
		qemuArgs: FULL_DUPLEX_10G,
	});
}

/** RouterOS rejection text that /rest/execute returns with HTTP 200 (quickchr #142). */
const REJECTED = /^(failure:|syntax error|bad command name|expected |input does not match|no such item|invalid value|value of \S+ out of range)/m;

async function run(chr: ChrInstance, script: string, timeoutSeconds = 30): Promise<string> {
	const output = cliMode
		? await cli(["exec", chr.name, script, "--timeout", String(timeoutSeconds)])
		: (await chr.exec(script, { timeout: timeoutSeconds * 1000 })).output;
	check(!REJECTED.test(output), `${chr.name}: ${script}\n${output}`);
	return output;
}

type Row = Record<string, string>;
function rows(value: unknown): Row[] {
	if (Array.isArray(value)) return value as Row[];
	return value && typeof value === "object" ? [value as Row] : [];
}

/** A RouterOS `monitor ... once`, read over REST. */
async function monitor(chr: ChrInstance, path: string, args: Row): Promise<Row[]> {
	return rows(await chr.rest(path, { method: "POST", body: JSON.stringify({ ...args, once: "yes" }) }));
}

async function until(what: string, predicate: () => Promise<boolean>, timeoutMs = 180_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await predicate().catch(() => false)) return;
		await Bun.sleep(1000);
	}
	throw new Error(`Timed out waiting for ${what}`);
}

// ── Cable and power faults (QEMU monitor) ─────────────────────────────────────

/**
 * `set_link` drops carrier on one NIC only: the far end of a socket link keeps `link-ok`. A real
 * cable pull is both ends; a silent failure, where one side keeps carrier but receives nothing,
 * is one end.
 */
async function setLink(lab: Lab, end: End, up: boolean): Promise<void> {
	const response = await lab[end.role].monitor(`set_link ${end.netdev} ${up ? "on" : "off"}`);
	check(!/error|not found/i.test(response), `set_link ${end.role} ${end.netdev}: ${response}`);
}

async function cable(lab: Lab, name: string, up: boolean, only?: Role): Promise<void> {
	for (const end of endsOf(name)) if (!only || end.role === only) await setLink(lab, end, up);
}

// ── Measurement ───────────────────────────────────────────────────────────────

const INTERVAL_MS = 100;

interface Outage { sent: number; lost: number; longestGapMs: number; recovered: boolean }

/**
 * Parse RouterOS `/ping` output. Every probe prints one numbered row, with a TIME when a reply
 * came back and a status such as `timeout` when none did. The longest run of rows without a reply,
 * times the interval, is the outage.
 */
function outageOf(output: string, target: string): Outage {
	const answered: boolean[] = [];
	for (const line of output.replaceAll("\r", "").split("\n")) {
		const row = line.match(/^\s*(\d+)\s+(\S+)\s*(.*)$/);
		if (!row || row[2] !== target) continue;
		answered[Number(row[1])] = /\d(ms|us)\b/.test(row[3] ?? "");
	}
	let longest = 0;
	let current = 0;
	for (const ok of answered) {
		current = ok ? 0 : current + 1;
		longest = Math.max(longest, current);
	}
	const tail = answered.slice(-10);
	return {
		sent: answered.length,
		lost: answered.filter(ok => !ok).length,
		longestGapMs: longest * INTERVAL_MS,
		recovered: tail.length === 10 && tail.every(Boolean),
	};
}

interface Step { name: string; reference: string; outage: Outage }

/**
 * Ping host2 from host1 for `seconds`, applying `fault` one second in. One `/ping` runs per
 * 50 s chunk, because RouterOS ends a `/rest/execute` call after 60 s; the chunks run back to
 * back, so only the few milliseconds between them go unmeasured. `mustRecover: false` reports a
 * stream that is still down at the end instead of failing the run.
 */
async function measure(lab: Lab, name: string, reference: string, seconds: number, fault: () => Promise<void>, mustRecover = true): Promise<Step> {
	let output = "";
	const pings = (async () => {
		let offset = 0;
		for (let left = seconds; left > 0; left -= 50) {
			const chunk = Math.min(left, 50);
			const out = await run(lab.host1, `/ping 10.0.10.2 count=${chunk * 1000 / INTERVAL_MS} interval=${INTERVAL_MS}ms`, chunk + 30);
			// Renumber each chunk's rows so the chunks read as one stream.
			output += out.replace(/^(\s*)(\d+)(\s+10\.0\.10\.2)/gm, (_, pad, seq, rest) => `${pad}${Number(seq) + offset}${rest}`);
			offset += chunk * 1000 / INTERVAL_MS;
		}
	})();
	await Bun.sleep(1000);
	await fault();
	await pings;
	const outage = outageOf(output, "10.0.10.2");
	const note = outage.recovered ? "" : " — still down at the end";
	console.log(`  ${name.padEnd(40)} longest gap ${(outage.longestGapMs / 1000).toFixed(1)} s (${outage.lost}/${outage.sent} lost)${note}`);
	check(outage.sent >= seconds * 1000 / INTERVAL_MS - 1, `${name}: only ${outage.sent} ping rows parsed`);
	if (mustRecover) check(outage.recovered, `${name}: host1 could not reach host2 at the end of the step`);
	return { name, reference, outage };
}

// ── State checks ──────────────────────────────────────────────────────────────

type Lab = Record<Role, ChrInstance>;

/** Every cable port reports 10 Gbit/s full duplex: without it, LACP gives the port key 0. */
async function checkPorts(lab: Lab): Promise<void> {
	for (const role of ROLES) {
		for (const cableName of CABLES[role]) {
			const end = endsOf(cableName).find(e => e.role === role);
			check(end, `${role}: no end for ${cableName}`);
			const port = (await monitor(lab[role], "/interface/ethernet/monitor", { numbers: end.ether }))[0];
			check(port?.rate === "10Gbps" && port["full-duplex"] === "true", `${role} ${end.ether}: expected 10Gbps full duplex, got ${JSON.stringify(port)}`);
		}
	}
	console.log("✓ every cable port reports 10Gbps full duplex");
}

/**
 * A host bond member collects and distributes once LACP has agreed with its partner. A port
 * without carrier gets key 0 but can keep its last C and D flags, so key 0 counts as out.
 */
function inBond(member: Row): boolean {
	const flags = member.flags ?? "";
	return flags.includes("C") && flags.includes("D") && member.key !== "0";
}

async function bondMembers(host: ChrInstance): Promise<Row[]> {
	return monitor(host, "/interface/bonding/monitor-slaves", { bond: "bond0" });
}

/**
 * Both cables of each host are in its bond, and both of a host's switches present the SAME LACP
 * system ID. That is what MLAG is for: the host sees one partner, so it bonds across two
 * switches. (Each MLAG bond has its own ID, so host1 and host2 see different ones.)
 */
async function checkBonds(lab: Lab): Promise<string[]> {
	let seen: Row[][] = [];
	await until("both host bonds to aggregate across both switches", async () => {
		seen = await Promise.all([bondMembers(lab.host1), bondMembers(lab.host2)]);
		return seen.every(members => members.length === 2 && members.every(inBond)
			&& members[0]?.["partner-sys-id"] && members[0]["partner-sys-id"] === members[1]?.["partner-sys-id"]);
	}).catch(error => { throw new Error(`${error.message}: ${JSON.stringify(seen)}`); });
	const ids = seen.map(members => members[0]?.["partner-sys-id"] ?? "");
	console.log(`✓ each host bonds one cable to each switch and sees one LACP partner (${ids.join(" and ")})`);
	return ids;
}

/** Read the MLAG fields of the bridge monitor: the role and the peer state. */
async function mlagState(chr: ChrInstance): Promise<Row> {
	const bridge = (await monitor(chr, "/interface/bridge/monitor", { numbers: "bridge" }))[0] ?? {};
	return Object.fromEntries(Object.entries(bridge).filter(([key]) => key.startsWith("mlag")));
}

async function ping(from: ChrInstance, to: string): Promise<number> {
	const output = await run(from, `:put [/ping ${to} count=5 interval=200ms]`);
	// The command prints the ping table, then the number of replies on the last line.
	return Number(output.trim().split("\n").at(-1));
}

// ── The lab ───────────────────────────────────────────────────────────────────

/**
 * Remove the lab by machine name. A restarted machine has a new QEMU process that the handle
 * from its first boot does not know, so teardown looks each machine up again.
 */
async function removeLab(prefix: string): Promise<void> {
	for (const role of ROLES) {
		const name = `${prefix}-${role}`;
		try {
			await QuickCHR.get(name)?.remove();
		} catch (error) {
			console.error(`✗ teardown failed for ${name}: ${error instanceof Error ? error.message : String(error)} — clear it with: quickchr remove ${name}`);
			process.exitCode = 1;
		}
	}
}

async function partnerIdsNow(lab: Lab): Promise<string[]> {
	const members = await Promise.all([bondMembers(lab.host1), bondMembers(lab.host2)]);
	return members.map(m => m.filter(inBond).map(r => r["partner-sys-id"]).join("/") || "none");
}

function compareIds(label: string, before: string[], after: string[]): void {
	after = after.map(ids => [...new Set(ids.split("/"))].join("/"));
	for (const [i, host] of ["host1", "host2"].entries()) {
		const changed = before[i] === after[i] ? "" : " (changed)";
		console.log(`  ${host} LACP partner ID ${label}: ${before[i]} → ${after[i]}${changed}`);
	}
}

/**
 * Which of host1's cables carry the stream. The LACP hash on each side picks a member per MAC
 * pair, so the path changes from run to run. Counting packets on host1's two ports across a
 * short ping burst shows the cable its requests leave on and the cable the replies come back on.
 */
async function streamCables(lab: Lab): Promise<{ tx: string; rx: string }> {
	const counters = async () => Object.fromEntries(rows(await lab.host1.rest("/interface")).map(r => [r.name, r]));
	const before = await counters();
	await run(lab.host1, "/ping 10.0.10.2 count=40 interval=100ms");
	// RouterOS refreshes interface counters about once a second, so let them catch up.
	await Bun.sleep(2000);
	const after = await counters();
	const delta = (ether: string, key: string) => Number(after[ether]?.[key]) - Number(before[ether]?.[key]);
	const busier = (key: string) => {
		const [a, b] = [delta("ether2", key), delta("ether3", key)];
		check(Number.isFinite(a) && Number.isFinite(b) && a + b >= 20, `host1 ${key} counters moved too little: ether2 ${a}, ether3 ${b}`);
		return a >= b ? CABLES.host1[0] as string : CABLES.host1[1] as string;
	};
	return { tx: busier("tx-packet"), rx: busier("rx-packet") };
}

/** The switch at the far end of one of host1's cables. */
function switchOf(cableName: string): Role {
	const end = endsOf(cableName).find(e => e.role !== "host1");
	check(end, `no switch end for ${cableName}`);
	return end.role;
}

async function exercise(prefix: string): Promise<void> {
	const flags = [version ?? "stable channel", cliMode ? "CLI" : "", lacpStrict ? "lacp-strict=yes" : "", noLacpFallback ? "mlag-lacp-fallback=no" : ""].filter(Boolean);
	console.log(`Booting switch1, switch2, host1 and host2 (${flags.join(", ")})`);
	const booted = await Promise.allSettled(ROLES.map(role => boot(prefix, role)));
	const failed = booted.flatMap((result, i) => result.status === "rejected" ? [`${ROLES[i]}: ${result.reason}`] : []);
	check(failed.length === 0, `boot failed — ${failed.join("; ")}`);
	const lab = Object.fromEntries(ROLES.map((role, i) => [role, (booted[i] as PromiseFulfilledResult<ChrInstance>).value])) as Lab;
	const routeros = rows(await lab.switch1.rest("/system/resource"))[0]?.version;
	console.log(`✓ booted RouterOS ${routeros}`);

	for (const role of ROLES) for (const line of CONFIG[role]) await run(lab[role], line);
	console.log("✓ configured: MLAG pair with STP off, an LACP bond on each host");

	await checkPorts(lab);
	const connected = async () => {
		let states: Row[] = [];
		await until("MLAG to connect on both switches", async () => {
			states = await Promise.all([mlagState(lab.switch1), mlagState(lab.switch2)]);
			return states.every(s => s["mlag-state"] === "connected");
		}).catch(error => { throw new Error(`${error.message}: ${JSON.stringify(states)}`); });
		return states;
	};
	const [s1] = await connected();
	check(s1?.["mlag-active-role"] === "primary", `switch1 (mlag-priority=64) is not the MLAG primary: ${JSON.stringify(s1)}`);
	await checkBonds(lab);
	await until("host1 to reach host2 across the MLAG pair", async () => await ping(lab.host1, "10.0.10.2") === 5);
	console.log("✓ MLAG connected, switch1 primary; host1 reaches host2");

	// switch1 is the primary (mlag-priority), so the steps name it.
	const primary: Role = "switch1";
	const toPrimary = "h1-s1";
	const toSecondary = "h1-s2";

	console.log("\nFaults, with host1 pinging host2 every 100 ms:");
	const steps: Step[] = [];
	for (const [name, label] of [[toPrimary, "primary"], [toSecondary, "secondary"]] as const) {
		steps.push(await measure(lab, `cable host1–${label} down`, "≤ 1 s", 8, () => cable(lab, name, false)));
		steps.push(await measure(lab, `cable host1–${label} back`, "≤ 4 s", 10, () => cable(lab, name, true)));
		await checkBonds(lab);
	}

	// The silent faults only matter on the cable the stream uses, so find it first.
	const path = await streamCables(lab);
	const txSwitch = switchOf(path.tx);
	const rxSwitch = switchOf(path.rx);
	console.log(`  (host1's pings leave toward ${txSwitch}; the replies come back from ${rxSwitch})`);

	// Silent at the switch: host1 keeps carrier but the switch hears nothing, so only host1's LACP
	// timeout (three missed 1 s messages) can take the member out of its bond.
	steps.push(await measure(lab, `silent member, at ${txSwitch}'s end`, "≤ 4 s", 10, () => cable(lab, path.tx, false, txSwitch)));
	steps.push(await measure(lab, `silent member at ${txSwitch}, back`, "≤ 4 s", 10, () => cable(lab, path.tx, true, txSwitch)));
	await checkBonds(lab);

	// Silent at the host: now the SWITCH keeps carrier and must rely on its own LACP timeout to
	// stop sending the replies down that cable. The forum thread has CHR reports (7.22.3,
	// 7.24rc3) of an MLAG pair that kept sending to such a member until its port went down, so a
	// stream that stays down is reported, not failed.
	steps.push(await measure(lab, `silent member, at host1's end (${rxSwitch})`, "≤ 4 s", 10, () => cable(lab, path.rx, false, "host1"), false));
	// What that switch thinks of the member while host1's end is still silent.
	const member = (await monitor(lab[rxSwitch], "/interface/bonding/monitor-slaves", { bond: "host1" }))[0] ?? {};
	console.log(`    ${rxSwitch}'s host1 bond member: flags ${member.flags ?? "?"}, key ${member.key ?? "?"}, partner ${member["partner-sys-id"] ?? "none"}`);
	steps.push(await measure(lab, `silent member at host1 (${rxSwitch}), back`, "≤ 4 s", 10, () => cable(lab, path.rx, true, "host1")));
	const partnerIds = await checkBonds(lab);

	// Power loss: a power cut stops QEMU, and the far ends of its cables lose carrier, as on
	// hardware (on a socket link they would otherwise keep link-ok).
	const farEnds = CABLES[primary].flatMap(name => endsOf(name).filter(end => end.role !== primary));
	const crossed = [txSwitch, rxSwitch].includes(primary) ? "the stream crossed it" : "the stream did not cross it";
	console.log(`  (power faults hit the primary, switch1: ${crossed})`);
	steps.push(await measure(lab, "power loss on the primary", "≤ 4 s", 10, async () => {
		if (cliMode) await cli(["stop", lab[primary].name]);
		else await lab[primary].stop();
		for (const end of farEnds) await setLink(lab, end, false);
	}));
	const survivor = await mlagState(lab.switch2);
	check(survivor["mlag-state"] !== "connected", "switch2 still reports its MLAG peer connected");
	let left: Row[][] = [];
	await until("each host bond to settle on its one remaining cable", async () => {
		left = await Promise.all([bondMembers(lab.host1), bondMembers(lab.host2)]);
		return left.every(members => members.filter(inBond).length === 1);
	}, 30_000).catch(error => { throw new Error(`${error.message}: ${JSON.stringify(left)}`); });
	console.log(`✓ switch2 MLAG state "${survivor["mlag-state"]}"; each host bond runs on its one remaining cable`);
	// Not asserted: which LACP system ID the survivor presents is RouterOS behavior.
	const lossIds = await partnerIdsNow(lab);
	compareIds("after power loss", partnerIds, lossIds);

	// Power back: boot the primary again and give its neighbors carrier. The window covers the
	// boot, mlag-init-delay (1 min by default) and LACP, which is where the thread's CHR reports
	// see their outage on a peer's return.
	steps.push(await measure(lab, "power back on the primary", "≤ 4 s", 100, async () => {
		if (cliMode) await cli(["start", lab[primary].name]);
		else await QuickCHR.start({ name: lab[primary].name });
		for (const end of farEnds) await setLink(lab, end, true);
	}));
	const back = QuickCHR.get(lab[primary].name);
	check(back, "switch1 is gone after its restart");
	lab[primary] = back;
	const [r1, r2] = await connected();
	await checkBonds(lab);
	console.log(`✓ MLAG reconnected (switch1 ${r1?.["mlag-active-role"]}, switch2 ${r2?.["mlag-active-role"]}); both host bonds whole again`);
	compareIds("after power back", partnerIds, await partnerIdsNow(lab));

	console.log("\n  step                                     gap     narrowin Small limit");
	for (const step of steps) {
		const gap = `${(step.outage.longestGapMs / 1000).toFixed(1)} s`;
		const limit = Number(step.reference.replace(/[^\d.]/g, "")) * 1000;
		const over = step.outage.longestGapMs > limit ? "  (over)" : "";
		console.log(`  ${step.name.padEnd(40)} ${gap.padEnd(7)} ${step.reference}${over}${step.outage.recovered ? "" : "  (still down)"}`);
	}
	console.log("\n✓ MLAG/LACP lab complete: LACP and MLAG work over quickchr socket links");
}

if (import.meta.main) {
	await runExample(async () => {
		const prefix = exampleMachineName("mlag");
		try {
			await exercise(prefix);
		} finally {
			if (keep) console.log(`  --keep: the lab stays up; remove it with: quickchr remove ${prefix}-<role>`);
			else await removeLab(prefix);
		}
	});
}
