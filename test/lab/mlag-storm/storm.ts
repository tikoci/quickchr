#!/usr/bin/env bun
/**
 * mlag-storm — does one MAC on two MLAG bonds start a sync storm that outlives its cause? (#466)
 *
 *   host1 ══ bond, mlag-id 1 ═╗
 *   host2 ══ bond, mlag-id 2 ═╬═ switch1 ── peer link ── switch2   (each bond has one leg to each)
 *   host3 ══ bond, mlag-id 3 ═╝
 *
 * host1 and host2 each ping host3 every 100 ms. Once the lab has settled, host2 also sends a burst
 * to host3 from a macvlan on its bond. In a `duplicate` run that macvlan has host1's MAC, so the
 * switches see one MAC on two MLAG bonds; in a `control` run it has a MAC of its own, and nothing
 * else differs. Then the lab only watches the peer link's 0x88B5 frames.
 *
 * Every number comes from the captures (sync.ts): both switches record all their cables. When the
 * sync frames still run at a storm's rate at the end of the watch, the script tries what clears it: host1's bond
 * disabled for 3 s on switch1, the same for host2's bond, then a reboot of one switch.
 *
 * Run:  bun run test/lab/mlag-storm/storm.ts --version 7.25.3 --out <dir> [options]
 *   --control            the burst comes from a MAC of its own
 *   --ending use|silent  afterwards host1 keeps using its MAC (default), or stops with the burst
 *   --burst <s>          how long host2 sends, a frame every 10 ms (default 1: about 100 frames)
 *   --stp none|rstp      spanning tree on the switches (default none)
 *   --fallback yes|no    mlag-lacp-fallback on both switches (default: the build's own, no since 7.26rc4)
 *   --watch <s>          how long to watch after the burst (default 90, at least 70)
 *   --reboot <switch>    the switch rebooted last (default switch2, the MLAG secondary)
 *   --keep               leave the lab running, also when interrupted (otherwise Ctrl-C removes it)
 *
 * <dir> gets run.json, the switches' bridge log and the pcaps, so it takes one run.
 */
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { detectAccel, QuickCHR, type ChrInstance } from "../../../src/index.ts";
import { check, exampleMachineName } from "../../../examples/lib.ts";
import { HOST1, REBOOT_DELAY_S, SPARE, measure, rateAt, readCaptures, verdictAt, type Marks, type Result } from "./sync.ts";

const text = { type: "string" } as const;
const flag = { type: "boolean", default: false } as const;
// Strict: an unknown option, or a value that looks like one, is an error.
const { values: opt, tokens } = parseArgs({
	tokens: true,
	options: { version: text, out: text, ending: text, burst: text, stp: text, fallback: text, watch: text, reboot: text, control: flag, keep: flag },
});
const names = tokens.flatMap(token => token.kind === "option" ? [token.name] : []);
for (const name of names) check(names.indexOf(name) === names.lastIndexOf(name), `--${name} is given twice`);
const version = opt.version ?? "";
check(version && opt.out, "--version and --out are required");
const out = resolve(opt.out ?? "");
const { control } = opt;
const ending = opt.ending ?? "use";
check(["use", "silent"].includes(ending), "--ending must be use or silent");
const stp = opt.stp ?? "none";
check(["none", "rstp"].includes(stp), "--stp must be none or rstp");
const { fallback } = opt;
check(fallback === undefined || ["yes", "no"].includes(fallback), "--fallback must be yes or no");
const burstSeconds = Number(opt.burst ?? 1);
const watchSeconds = Number(opt.watch ?? 90);
// The reading "at 60 s" takes 10 s, and must end before the attempts to clear the storm begin.
check(burstSeconds > 0 && watchSeconds >= 70, "--burst must be positive and --watch at least 70");
const rebooted = (opt.reboot ?? "switch2") as "switch1" | "switch2";
check(["switch1", "switch2"].includes(rebooted), "--reboot must be switch1 or switch2");

const ROLES = ["switch1", "switch2", "host1", "host2", "host3"] as const;
type Role = typeof ROLES[number];
const CABLES: Record<Role, string[]> = {
	switch1: ["peer", "h1s1", "h2s1", "h3s1"], // ether2 peer link, ether3..5 to host1..3
	switch2: ["peer", "h1s2", "h2s2", "h3s2"],
	host1: ["h1s1", "h1s2"],
	host2: ["h2s1", "h2s2"],
	host3: ["h3s1", "h3s2"],
};
const hostMac = (n: number) => `02:00:00:00:00:0${n}`;

function switchConfig(n: number): string[] {
	const edge = stp === "none" ? "" : " edge=yes";
	return [
		`/system/identity/set name=switch${n}`,
		"/system/logging/action/set [find name=memory] memory-lines=20000",
		...[1, 2, 3].map(h => `/interface/bonding/add name=host${h} mode=802.3ad mlag-id=${h} slaves=ether${h + 2} lacp-rate=1sec`),
		`/interface/bridge/add name=bridge vlan-filtering=yes protocol-mode=${stp} mlag-peer-port=ether2${n === 1 ? " mlag-priority=64" : ""}${fallback ? ` mlag-lacp-fallback=${fallback}` : ""}`,
		"/interface/bridge/port/add bridge=bridge interface=ether2",
		...[1, 2, 3].map(h => `/interface/bridge/port/add bridge=bridge interface=host${h} pvid=10${edge}`),
		"/interface/bridge/vlan/add bridge=bridge tagged=ether2 vlan-ids=10",
	];
}
/** Fixed MACs and ARP entries, and no discovery or IPv6, so a host sends from a MAC only what the lab tells it to. */
function hostConfig(n: number): string[] {
	return [
		`/system/identity/set name=host${n}`,
		"/ip/neighbor/discovery-settings/set discover-interface-list=none",
		"/ipv6/settings/set disable-ipv6=yes",
		`/interface/bonding/add name=bond0 mode=802.3ad slaves=ether2,ether3 lacp-rate=1sec forced-mac-address=${hostMac(n)}`,
		`/ip/address/add address=10.0.10.${n}/24 interface=bond0`,
		...(n === 3 ? [1, 2] : [3]).map(h => `/ip/arp/add address=10.0.10.${h} interface=bond0 mac-address=${hostMac(h)}`),
		// host3 has no address in 10.0.20.0/24, so the burst gets no answer and host3's replies stay host1's and host2's own.
		...(n === 2 ? [
			`/interface/macvlan/add name=burst interface=bond0 mode=private mac-address=${control ? SPARE : HOST1}`,
			"/ip/address/add address=10.0.20.2/24 interface=burst",
			`/ip/arp/add address=10.0.20.3 interface=burst mac-address=${hostMac(3)}`,
		] : []),
	];
}

type Row = Record<string, string>;
const rows = (v: unknown): Row[] => Array.isArray(v) ? v as Row[] : v && typeof v === "object" ? [v as Row] : [];
const REJECTED = /^(failure:|syntax error|bad command name|bad parameter|expected |input does not match|no such item|invalid value|value of \S+ (?:is )?out of range)/m;
type Lab = Record<Role, ChrInstance>;

async function run(chr: ChrInstance, script: string, timeoutMs = 30_000): Promise<string> {
	const output = (await chr.exec(script, { timeout: timeoutMs })).output;
	check(!REJECTED.test(output), `${chr.name}: ${script}\n${output}`);
	return output;
}
async function mlag(chr: ChrInstance): Promise<Row> {
	const read = chr.rest("/interface/bridge/monitor", { method: "POST", body: JSON.stringify({ numbers: "bridge", once: "yes" }) }).then(v => rows(v)[0] ?? {});
	return Promise.race([read, Bun.sleep(3000).then(() => { throw new Error("unanswered"); })]);
}
async function until(what: string, test: () => Promise<boolean>, timeoutMs: number): Promise<void> {
	const end = Date.now() + timeoutMs;
	while (Date.now() < end) {
		if (await test().catch(() => false)) return;
		await Bun.sleep(1000);
	}
	throw new Error(`gave up waiting for ${what} after ${timeoutMs / 1000} s`);
}
const connected = async (lab: Lab) => (await Promise.all([mlag(lab.switch1), mlag(lab.switch2)])).every(b => b["mlag-state"] === "connected");
const ping = (chr: ChrInstance, n: number) => run(chr, `:execute {/ping 10.0.10.3 src-address=10.0.10.${n} interval=100ms count=1000000}`);

// readCaptures() would take an earlier run's captures for this one's.
check(!existsSync(join(out, "pcap")), `${out} already holds a run`);
mkdirSync(join(out, "pcap"), { recursive: true });
const prefix = exampleMachineName("storm");
const booted: ChrInstance[] = [];
/** Settles when every start has ended, well or not. */
let booting: Promise<unknown> = Promise.resolve();
async function boot(role: Role): Promise<ChrInstance> {
	const capture = role.startsWith("switch") ? { capture: { start: "on" as const, dir: join(out, "pcap") } } : {};
	const chr = await QuickCHR.start({
		name: `${prefix}-${role}`, version, mem: 256, secureLogin: true, disableAdmin: true,
		networks: ["user", ...CABLES[role].map(cable => ({ type: "socket" as const, name: `${prefix}-${cable}`, speed: 10000, duplex: "full" as const, ...capture }))],
	});
	booted.push(chr);
	return chr;
}

interface Record_ {
	version: string; routeros: string; control: boolean; ending: string; stp: string; burstSeconds: number; watchSeconds: number;
	startedAt: string; host: string; fallback: string; marks: Marks;
	/** Each switch's CPU load (%) and MLAG state, about every 5 s; null when it did not answer. */
	health: { at: number; role: string; cpu: number | null; mlag: string | null }[];
	/** The switches' MLAG warnings, with the log's own time. */
	warnings: { role: string; line: string }[];
	result?: Result; outcome: string; error: string;
}
const record: Record_ = {
	version, routeros: "", control, ending, stp, burstSeconds, watchSeconds, startedAt: new Date().toISOString(),
	host: `${process.platform}/${process.arch}, ${await detectAccel("x86")}${process.env.GITHUB_RUN_ID ? `, GitHub run ${process.env.GITHUB_RUN_ID}` : ""}`,
	fallback: "", marks: { burst: 0, watchEnd: 0, attempts: [] }, health: [], warnings: [], outcome: "running", error: "",
};
const save = () => writeFileSync(join(out, "run.json"), `${JSON.stringify(record, null, "\t")}\n`);

function watchHealth(lab: Lab): () => Promise<void> {
	let stop = false;
	const loop = async (role: "switch1" | "switch2") => {
		while (!stop) {
			const [resource, state] = await Promise.all([
				Promise.race([lab[role].rest("/system/resource"), Bun.sleep(3000)]).catch(() => null),
				mlag(lab[role]).catch(() => null),
			]);
			const cpu = rows(resource)[0]?.["cpu-load"];
			record.health.push({ at: Date.now(), role, cpu: cpu === undefined ? null : Number(cpu), mlag: state?.["mlag-state"] ?? null });
			for (let i = 0; i < 10 && !stop; i++) await Bun.sleep(500);
		}
	};
	const loops = [loop("switch1"), loop("switch2")];
	return async () => { stop = true; await Promise.all(loops); };
}
/** The memory log doesn't survive a reboot, so this also runs just before one. */
async function saveLogs(lab: Lab, when: string): Promise<void> {
	for (const role of ["switch1", "switch2"] as const) {
		const lines = rows(await lab[role].rest("/log")).filter(l => /bridge/.test(l.topics ?? "")).map(l => `${l.time} ${l.topics} ${l.message}`);
		appendFileSync(join(out, "switch-log.txt"), `=== ${role}, ${when}\n${lines.join("\n")}\n`);
		for (const line of lines) if (/heartbeat|peer link|warning|error/i.test(line) && !record.warnings.some(w => w.role === role && w.line === line)) record.warnings.push({ role, line });
	}
}

async function exercise(): Promise<void> {
	// All of them settle first, so that a failed boot leaves no other one starting behind the cleanup.
	const starts = Promise.allSettled(ROLES.map(boot));
	booting = starts;
	const boots = await starts;
	const lab = Object.fromEntries(boots.map((b, i) => { if (b.status === "rejected") throw b.reason; return [ROLES[i], b.value]; })) as Lab;
	record.routeros = rows(await lab.switch1.rest("/system/resource"))[0]?.version ?? "";
	check(record.routeros.split(" ")[0] === version, `expected ${version}, booted ${record.routeros}`);
	await Promise.all(ROLES.map(async role => { for (const line of role.startsWith("switch") ? switchConfig(Number(role.at(-1))) : hostConfig(Number(role.at(-1)))) await run(lab[role], line); }));
	record.fallback = rows(await lab.switch1.rest("/interface/bridge"))[0]?.["mlag-lacp-fallback"] ?? "not shown";
	check(!fallback || record.fallback === (fallback === "yes" ? "true" : "false"), `mlag-lacp-fallback reads back ${record.fallback}`);
	await until("MLAG to connect", () => connected(lab), 120_000);
	await until("host1 and host2 to reach host3", async () => (await Promise.all([1, 2].map(n => run(lab[`host${n}` as Role], ":put [/ping 10.0.10.3 count=2]")))).every(o => /\b2\s*$/.test(o)), 90_000);
	await Promise.all([ping(lab.host1, 1), ping(lab.host2, 2)]);
	const stopHealth = watchHealth(lab);
	try {
		console.log(`✓ ${record.routeros} up, mlag-lacp-fallback=${record.fallback}; settling 60 s, then 30 s as the "before"`);
		await Bun.sleep(90_000);
		const { marks } = record;
		marks.burst = Date.now();
		await run(lab.host2, `/ping 10.0.20.3 src-address=10.0.20.2 interval=10ms count=${Math.round(burstSeconds * 100)}`, burstSeconds * 1000 + 30_000);
		// Without its address host1's ping has nothing to send from, so its MAC falls silent.
		if (ending === "silent") await run(lab.host1, "/ip/address/disable [find interface=bond0]");
		await Bun.sleep(watchSeconds * 1000);
		marks.watchEnd = Date.now();
		await saveLogs(lab, "end of the watch");
		save();

		const running = async () => {
			for (let reads = 0; reads < 12; reads++) {
				const now = Date.now();
				const { sync } = readCaptures(join(out, "pcap"));
				const verdict = verdictAt(sync, now);
				console.log(`  now ${rateAt(sync, now)} sync frames per 10 s: ${verdict}`);
				if (verdict !== "unclear") return verdict === "running";
				await Bun.sleep(10_000);
			}
			throw new Error("the sync frames never settled into a storm or its end");
		};
		if (await running()) {
			const attempt = async (name: string, waitSeconds: number, act: () => Promise<void>) => {
				const at = Date.now();
				await act();
				const done = Date.now();
				await Bun.sleep(waitSeconds * 1000);
				const cleared = !await running();
				marks.attempts.push({ name, at, done, end: Date.now(), cleared });
				save();
				console.log(`  ${name}: ${cleared ? "cleared it" : "still running"}`);
				return cleared;
			};
			const bounce = (bond: string) => async () => {
				await run(lab.switch1, `/interface/bonding/disable ${bond}`);
				await Bun.sleep(3000);
				await run(lab.switch1, `/interface/bonding/enable ${bond}`);
			};
			const reboot = async () => {
				await run(lab[rebooted], `:execute {:delay ${REBOOT_DELAY_S}s; /system/reboot}`);
				await Bun.sleep(5000);
				await until("MLAG to reconnect", () => connected(lab), 180_000);
			};
			if (!await attempt("bounce host1's bond on switch1", 25, bounce("host1"))
				&& !await attempt("bounce host2's bond on switch1", 25, bounce("host2"))) await attempt(`reboot ${rebooted}`, 60, reboot);
			await saveLogs(lab, "end of the run");
		}
	} finally { await stopHealth(); }
	record.outcome = "complete";
}

let removal: Promise<void> | undefined;
/** Once, however often it is called. */
const removeAll = () => removal ??= (async () => {
	if (opt.keep) return;
	for (const chr of booted) await chr.remove().catch(error => { console.error(`✗ ${chr.name}: ${error}`); process.exitCode = 1; });
})();
// QEMU runs detached, so an interrupted lab has to remove its VMs itself. A second signal must not cut that short.
let interrupted = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => {
	if (interrupted) return;
	interrupted = true;
	console.error(`${signal}: ${opt.keep ? "leaving the VMs running" : "removing the VMs, after any start still under way"}`);
	void booting.then(removeAll).finally(() => {
		record.outcome = "interrupted";
		try { save(); } finally { process.exit(130); }
	});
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
if (record.outcome === "complete") {
	record.result = measure(readCaptures(join(out, "pcap")), record.marks, control);
	save();
	console.log(JSON.stringify(record.result, null, 1));
}
