#!/usr/bin/env bun
/**
 * Does a static `lacp-system-id` on an MLAG pair's bonds reach the wire? (#345, from #387)
 *
 * sirbryan (forum 274744 #19, #32) set the same `lacp-system-id` on both peers' MLAG bonds and
 * saw the neighbors keep the pair's own ID: on 7.24.7, and on 7.25.2 for bonds made before the
 * upgrade. 7.25.2's changelog has "fix LACP system ID not being synchronized when bonds are
 * created before MLAG", and examples/mlag creates its bonds before MLAG.
 *
 * Three CHRs: switch1 and switch2 run MLAG (STP off, switch1 primary), host1 bonds one cable to
 * each. For each case the switches' bridge and bonds are removed and made again, and the case
 * passes when host1's two members both report the static ID as their partner's system ID (the
 * actor system ID in the LACPDUs the switches send). Cases:
 *   before     bonds made with lacp-system-id, then MLAG set on the bridge (examples/mlag's order)
 *   after      MLAG bridge first, then the bonds with lacp-system-id, during setup (switch2's
 *              peer link may not be up yet when switch1's bond is made)
 *   after-connected  MLAG bridge and peer link only; once MLAG is connected, the bonds with
 *              lacp-system-id on both switches
 *   set-later  bonds and MLAG without it (bonds first); once MLAG is connected, `set`
 *              lacp-system-id on both bonds
 *   none       no lacp-system-id: what the pair offers by itself (the control)
 *   no-mlag    each switch's bond with lacp-system-id but no mlag-id, and no MLAG on the bridge:
 *              whether the setting reaches the wire at all (host1 then sees two partners
 *              that agree only when the static ID is used; its bond never aggregates otherwise)
 * With --upgrade <channel>, "before" is configured, then both switches are upgraded in place
 * (`/system/package/update`, which needs internet through the management NIC), and host1 is
 * read again without touching the config; then every case runs on the new build.
 *
 * Run:  bun run test/lab/mlag-sweep/lacp-system-id.ts --version 7.24.7 [--upgrade stable] [--json <file>]
 */
import { writeFileSync } from "node:fs";
import { QuickCHR, type ChrInstance, type NetworkInput } from "../../../src/index.ts";
import { check, exampleMachineName, runExample } from "../../../examples/lib.ts";

const argv = process.argv.slice(2);
const opt = (name: string) => {
	const i = argv.indexOf(`--${name}`);
	return i >= 0 ? argv[i + 1] : undefined;
};
const version = opt("version") ?? "7.25.2";
const upgrade = opt("upgrade");
const jsonFile = opt("json");
const STATIC_ID = "02:00:00:00:AA:01";

type Role = "switch1" | "switch2" | "host1";
const CABLES: Record<Role, string[]> = {
	switch1: ["peer", "h1-s1"], // ether2 peer link, ether3 to host1
	switch2: ["peer", "h1-s2"],
	host1: ["h1-s1", "h1-s2"],
};
type Row = Record<string, string>;
const rows = (v: unknown): Row[] => Array.isArray(v) ? v as Row[] : v && typeof v === "object" ? [v as Row] : [];
const REJECTED = /^(failure:|syntax error|bad command name|bad parameter|expected |input does not match|no such item|invalid value)/m;

async function run(chr: ChrInstance, script: string): Promise<string> {
	const out = (await chr.exec(script, { timeout: 30_000 })).output;
	check(!REJECTED.test(out), `${chr.name}: ${script}\n${out}`);
	return out;
}

async function until(what: string, predicate: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await predicate().catch(() => false)) return true;
		await Bun.sleep(1000);
	}
	console.log(`    (timed out waiting for ${what})`);
	return false;
}

const bond = (id: boolean) =>
	`/interface/bonding/add name=host1 mode=802.3ad mlag-id=1 slaves=ether3 lacp-rate=1sec${id ? ` lacp-system-id=${STATIC_ID}` : ""}`;
const bridge = (n: number) =>
	`/interface/bridge/add name=bridge vlan-filtering=yes protocol-mode=none mlag-peer-port=ether2${n === 1 ? " mlag-priority=64" : ""}`;
const ports = [
	"/interface/bridge/port/add bridge=bridge interface=ether2",
	"/interface/bridge/port/add bridge=bridge interface=host1 pvid=10",
	"/interface/bridge/vlan/add bridge=bridge tagged=ether2 vlan-ids=10",
];
// Each case's commands, run on switch1 then switch2. A case in CONNECTED then waits for MLAG to
// connect and runs its second list on both switches: an operation on a pair already running.
const CASES: Record<string, (n: number) => string[]> = {
	before: n => [bond(true), bridge(n), ...ports],
	after: n => [bridge(n), bond(true), ...ports],
	"after-connected": n => [bridge(n), ports[0] as string, ports[2] as string],
	"set-later": n => [bond(false), bridge(n), ...ports],
	none: n => [bond(false), bridge(n), ...ports],
	"no-mlag": () => [
		`/interface/bonding/add name=host1 mode=802.3ad slaves=ether3 lacp-rate=1sec lacp-system-id=${STATIC_ID}`,
		"/interface/bridge/add name=bridge vlan-filtering=yes protocol-mode=none",
		"/interface/bridge/port/add bridge=bridge interface=host1 pvid=10",
	],
};

const CONNECTED: Record<string, string[]> = {
	// The peer link only, connected; then the host bond with the ID on both.
	"after-connected": [bond(true), ports[1] as string],
	// The bonds without an ID, connected; then the ID set on both.
	"set-later": [`/interface/bonding/set host1 lacp-system-id=${STATIC_ID}`],
};

/** `staticOnWire` is null when host1's bond never aggregated: no verdict, not a "no". */
interface Reading { case: string; build: string; switch2Build: string; partners: string[]; flags: string[]; whole: boolean; staticOnWire: boolean | null; switchBonds: Row[] }
const readings: Reading[] = [];

async function read(lab: Record<Role, ChrInstance>, label: string): Promise<void> {
	// Past a few 1 s LACPDUs from the bonds as they are now, so host1 isn't read on the old ones.
	await Bun.sleep(5000);
	let members: Row[] = [];
	const whole = await until("host1's bond to aggregate", async () => {
		members = rows(await lab.host1.rest("/interface/bonding/monitor-slaves", { method: "POST", body: JSON.stringify({ bond: "bond0", once: "yes" }) }));
		const inBond = (m: Row) => (m.flags ?? "").includes("C") && (m.flags ?? "").includes("D");
		return members.length === 2 && members.every(inBond) && members[0]?.["partner-sys-id"] === members[1]?.["partner-sys-id"];
	}, 60_000);
	const [build = "?", switch2Build = "?"] = await Promise.all((["switch1", "switch2"] as const).map(async r =>
		rows(await lab[r].rest("/system/resource"))[0]?.version ?? "?"));
	const switchBonds = await Promise.all((["switch1", "switch2"] as const).map(async r =>
		rows(await lab[r].rest("/interface/bonding"))[0] ?? {}));
	const partners = members.map(m => m["partner-sys-id"] ?? "none");
	const reading: Reading = {
		case: label, build, switch2Build, partners, flags: members.map(m => m.flags ?? "?"), whole,
		staticOnWire: whole ? partners.every(p => p.toUpperCase() === STATIC_ID) : null,
		switchBonds: switchBonds.map(b => ({ name: b.name ?? "", "mac-address": b["mac-address"] ?? "", "lacp-system-id": b["lacp-system-id"] ?? "" })),
	};
	readings.push(reading);
	console.log(`  ${label.padEnd(24)} ${build.padEnd(20)} host1 sees ${partners.join(" / ")}${whole ? "" : " (bond not whole)"} → static ID on the wire: ${reading.staticOnWire === null ? "no verdict" : reading.staticOnWire ? "yes" : "no"}`
		+ `   [switch bond MACs ${reading.switchBonds.map(b => b["mac-address"]).join(", ")}; lacp-system-id ${reading.switchBonds.map(b => b["lacp-system-id"] || "-").join(", ")}]`);
	if (jsonFile) writeFileSync(jsonFile, `${JSON.stringify({ version, upgrade: upgrade ?? null, staticId: STATIC_ID, readings }, null, 2)}\n`);
	check(build === switch2Build, `${label}: the switches run different builds (${build}, ${switch2Build})`);
	// Not fatal: the next case rebuilds the bonds, so the rest still run. The run fails at the end.
	if (!whole) console.log(`  ✗ ${label}: host1's bond did not aggregate within 60 s, so the case has no verdict`);
}

async function configure(lab: Record<Role, ChrInstance>, name: string): Promise<void> {
	for (const [i, role] of (["switch1", "switch2"] as const).entries()) {
		// Ports and VLAN entries first: removing the bridge alone leaves its ports behind for a moment.
		await run(lab[role], "/interface/bridge/vlan/remove [find dynamic=no]; /interface/bridge/port/remove [find dynamic=no]; /interface/bridge/remove [find]; :delay 1s; /interface/bonding/remove [find]; :delay 1s");
		for (const line of CASES[name]?.(i + 1) ?? []) await run(lab[role], line);
	}
}

async function mlagConnected(lab: Record<Role, ChrInstance>): Promise<void> {
	check(await until("MLAG to connect", async () => {
		const s = await Promise.all((["switch1", "switch2"] as const).map(async r =>
			rows(await lab[r].rest("/interface/bridge/monitor", { method: "POST", body: JSON.stringify({ numbers: "bridge", once: "yes" }) }))[0]?.["mlag-state"]));
		return s.every(x => x === "connected");
	}, 120_000), "MLAG did not connect within 120 s");
}

const uptime = async (chr: ChrInstance) => {
	const u = rows(await chr.rest("/system/resource"))[0]?.uptime ?? "";
	let s = 0;
	for (const [, n, unit] of u.matchAll(/(\d+)(w|d|h|m|s)/g)) s += Number(n) * ({ w: 604800, d: 86400, h: 3600, m: 60, s: 1 }[unit as string] ?? 0);
	return s;
};

/**
 * Wait for `chr` to come back from a restart begun after `before` (its uptime then, in s). Without
 * a restart its uptime keeps growing from `before` with the wall clock; after one, it is at most
 * the time since the wait began. So any reply more than 3 s below `before` plus the elapsed time
 * is from the new boot, however small `before` was and whether or not a read failed first (one
 * can fail during the download, before the reboot).
 */
async function restarted(chr: ChrInstance, before: number, what: string): Promise<void> {
	const began = performance.now();
	check(await until(what, async () => {
		const now = await uptime(chr);
		return now < before + (performance.now() - began) / 1000 - 3;
	}, 600_000), `${chr.name} did not come back`);
}

async function upgradeInPlace(chr: ChrInstance, to: string): Promise<void> {
	const before = await uptime(chr);
	const from = rows(await chr.rest("/system/resource"))[0]?.version ?? "?";
	await run(chr, `/system/package/update/set channel=${to}`);
	await run(chr, "/system/package/update/check-for-updates once");
	console.log(`  ${chr.name}: upgrading to the ${to} channel's build`);
	await run(chr, ":execute {/system/package/update/install}");
	// Download, then reboot: wait for a lower uptime.
	await restarted(chr, before, `${chr.name} to come back upgraded`);
	const now = rows(await chr.rest("/system/resource"))[0]?.version ?? "?";
	check(now !== from, `${chr.name} came back on ${now}, not upgraded`);
	console.log(`  ${chr.name}: ${from} → ${now}`);
}

if (import.meta.main) {
	await runExample(async track => {
		const prefix = exampleMachineName("mlag-system-id");
		const lab = {} as Record<Role, ChrInstance>;
		// An interrupt removes what has booted by name; runExample's teardown covers the rest.
		const names = (Object.keys(CABLES) as Role[]).map(role => `${prefix}-${role}`);
		for (const signal of ["SIGINT", "SIGTERM"] as const) {
			process.once(signal, async () => {
				for (const name of names) await QuickCHR.get(name)?.remove().catch(() => undefined);
				process.exit(130);
			});
		}
		// allSettled: a failed boot must not end the run while another is still booting, or that
		// one would register after the teardown and be left behind.
		const booted = await Promise.allSettled((Object.keys(CABLES) as Role[]).map(role => QuickCHR.start({
			name: `${prefix}-${role}`,
			version,
			secureLogin: true,
			disableAdmin: true,
			mem: 256,
			networks: ["user", ...CABLES[role].map(c => ({ type: "socket", name: `${prefix}-${c}`, speed: 10000, duplex: "full" }) as NetworkInput)],
		}).then(chr => { track(chr); lab[role] = chr; return chr; })));
		const failed = booted.filter(b => b.status === "rejected");
		check(failed.length === 0, `boot failed: ${failed.map(b => String((b as PromiseRejectedResult).reason)).join("; ")}`);
		await run(lab.host1, "/interface/bonding/add name=bond0 mode=802.3ad slaves=ether2,ether3 lacp-rate=1sec");
		console.log(`static ID ${STATIC_ID}; booted ${version}`);
		if (upgrade) {
			await configure(lab, "before");
			await mlagConnected(lab);
			await read(lab, "before (pre-upgrade)");
			// One switch at a time, the secondary first, as an operator would.
			await upgradeInPlace(lab.switch2, upgrade);
			await upgradeInPlace(lab.switch1, upgrade);
			await mlagConnected(lab);
			await read(lab, "before, upgraded");
			// And after a reboot of both on the new build, config untouched.
			for (const role of ["switch2", "switch1"] as const) {
				const t = await uptime(lab[role]);
				await run(lab[role], ":execute {:delay 1s; /system/reboot}");
				await restarted(lab[role], t, `${role} to reboot`);
			}
			await mlagConnected(lab);
			await read(lab, "before, upgraded+reboot");
		}
		for (const name of Object.keys(CASES)) {
			await configure(lab, name);
			if (name !== "no-mlag") await mlagConnected(lab);
			const then = CONNECTED[name];
			if (then) {
				for (const role of ["switch1", "switch2"] as const) for (const line of then) await run(lab[role], line);
				await mlagConnected(lab);
			}
			await read(lab, name);
		}
		const open = readings.filter(r => !r.whole).map(r => r.case);
		check(open.length === 0, `no verdict (host1's bond never whole) for: ${open.join(", ")}`);
	});
}
