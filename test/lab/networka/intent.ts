#!/usr/bin/env bun
/**
 * intent — do `nw intent` checks notice a network that quickchr broke on purpose?
 *
 *   bun run test/lab/networka/intent.ts [--version 7.25.3] [--out file.jsonl]
 *
 *   r1 ether2 ── 198.51.100.0/30, OSPF ── ether2 r2 (lo-lab 203.0.113.2/32)
 *
 * ether1 of both is the management NIC, so SSH survives every fault. Each phase changes one
 * thing and runs the same intent file. The truth is read through quickchr, over REST and never
 * through Networka, before and after each run (the two pings with `/rest/execute`). `falsePass` names
 * each check that passed although both readings say otherwise, and `unverified` each one that passed
 * while a reading was missing. Then an unreadable device, in three ways, has to give `error`, never
 * `pass`.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ChrInstance } from "../../../src/index.ts";
import { argument, Lab, recorder, withRouters } from "./nw.ts";

const record = recorder();
const version = argument("version", "7.25.3");
const cable = `networka-lab-${process.pid}`;
const networks = ["user" as const, { type: "socket" as const, name: cable }];

interface Item { name: string; device: string; check: string; params?: Record<string, unknown>; expected: unknown; control?: string }

const LINK: Item = { name: "r2 answers on the link", device: "r1", check: "ping", params: { dest: "198.51.100.2", count: 3, interval_ms: 200 }, expected: { reachable: true } };
const FILE: Item[] = [
	{ name: "ether2 has carrier", device: "r1", check: "interface_up", params: { interface: "ether2" }, expected: true },
	LINK,
	{ name: "loopback answers", device: "r1", control: LINK.name, check: "ping", params: { dest: "203.0.113.2", count: 3, interval_ms: 200 }, expected: { reachable: true } },
	{ name: "loopback goes via r2", device: "r1", check: "active_gateway", params: { table: "main", prefix: "203.0.113.2/32" }, expected: "198.51.100.2%ether2" },
	{ name: "one full OSPF neighbor", device: "r1", check: "property_count", params: { menu: "/routing/ospf/neighbor", where: { state: "Full" } }, expected: 1 },
	{ name: "input is dropped last", device: "r1", check: "property", params: { menu: "/ip/firewall/filter", where: { comment: "drop the rest" }, name: "action" }, expected: "drop" },
	{ name: "r2 has its loopback", device: "r2", check: "property", params: { menu: "/ip/address", where: { interface: "lo-lab" }, name: "address" }, expected: "203.0.113.2/32" },
];

async function configure(chr: ChrInstance, n: 1 | 2): Promise<void> {
	for (const line of [
		`/ip/address/add address=198.51.100.${n}/30 interface=ether2`,
		...(n === 2 ? ["/interface/bridge/add name=lo-lab protocol-mode=none", "/ip/address/add address=203.0.113.2/32 interface=lo-lab"] : []),
		`/routing/ospf/instance/add name=lab version=2 router-id=198.51.100.${n}`,
		"/routing/ospf/area/add name=lab instance=lab area-id=0.0.0.0",
		"/routing/ospf/interface-template/add area=lab networks=198.51.100.0/30,203.0.113.0/24 hello-interval=1s dead-interval=4s",
		...(n === 1 ? ["/ip/firewall/filter/add chain=input action=accept src-address-list=!nobody comment=\"accept the lab\"", "/ip/firewall/filter/add chain=input action=drop comment=\"drop the rest\""] : []),
	]) {
		const { output } = await chr.exec(line);
		if (output.trim()) throw new Error(`${chr.name}: ${line}: ${output.trim()}`);
	}
}

await withRouters([{ role: "intent1", version, networks }, { role: "intent2", version, networks }], async ([r1, r2]) => {
	if (!r1 || !r2) throw new Error("two routers expected");
	const lab = await Lab.open();
	const full = async () => ((await r1.rest("/routing/ospf/neighbor")) as { state?: string }[]).filter(n => n.state === "Full").length;
	const until = async (what: string, test: () => Promise<boolean>) => {
		if (!(await r1.waitFor(test, 60_000))) throw new Error(`timed out waiting for ${what}`);
	};
	/** What REST says each check of FILE should give. `null`: REST could not read it either. */
	const truth = async (): Promise<Record<string, boolean | null>> => {
		const read = (test: Promise<boolean | null>) => Promise.race([test, Bun.sleep(4000).then(() => null)]).catch(() => null);
		const ping = async (to: string) => {
			const received = (await r1.exec(`/ping ${to} count=3 interval=200ms`, { via: "rest" })).output.match(/received=(\d)/)?.[1];
			return received === undefined ? null : Number(received) > 0;
		};
		return Object.fromEntries(await Promise.all(Object.entries({
			"ether2 has carrier": read(r1.rest("/interface/ether2").then(i => (i as { running: string }).running === "true")),
			"r2 answers on the link": read(ping("198.51.100.2")),
			"loopback answers": read(ping("203.0.113.2")),
			"loopback goes via r2": read(r1.rest("/ip/route").then(all => (all as { "dst-address": string; "immediate-gw"?: string; active?: string }[]).some(r => r["dst-address"] === "203.0.113.2/32" && r.active === "true" && r["immediate-gw"] === "198.51.100.2%ether2"))),
			"one full OSPF neighbor": read(full().then(n => n === 1)),
			"input is dropped last": read(r1.rest("/ip/firewall/filter").then(all => (all as { comment?: string; action: string }[]).filter(r => r.comment === "drop the rest").map(r => r.action).join() === "drop")),
			"r2 has its loopback": read(r2.rest("/ip/address").then(all => (all as { address: string; interface: string }[]).some(a => a.interface === "lo-lab" && a.address === "203.0.113.2/32"))),
		}).map(async ([name, value]) => [name, await value] as const)));
	};
	const run = async (phase: string, items: Item[] = FILE, args: string[] = []) => {
		const file = join(lab.dir, "intent.yaml");
		writeFileSync(file, JSON.stringify(items)); // YAML is a superset of JSON
		const save = join(lab.dir, `saved-${phase.replaceAll(/\W+/g, "-")}`);
		// Only for checks that FILE has; the others name what they expect themselves.
		const known = items.every(i => FILE.includes(i));
		const before = known ? await truth() : undefined;
		const result = await lab.nw(["intent", "run", file, "--save", save, ...args]);
		const after = known ? await truth() : undefined;
		const saved = Bun.file(join(save, "results.json"));
		const verdicts = (await saved.exists()) ? ((await saved.json()) as { items: { name: string; verdict: string; observed: unknown; reason?: string | null }[] }).items.map(r => [r.name, r.verdict, r.reason || r.observed]) : undefined;
		const replay = await lab.spawn([join(lab.dir, "venv/bin/nw"), "intent", "replay", save]);
		const passed = (verdicts ?? []).filter(([, verdict]) => verdict === "pass").map(([name]) => String(name));
		const falsePass = known ? passed.filter(name => before?.[name] === false && after?.[name] === false) : undefined;
		const unverified = known ? passed.filter(name => typeof before?.[name] !== "boolean" || typeof after?.[name] !== "boolean") : undefined;
		record("phase", { phase, exit: result.exit, seconds: Number(result.seconds.toFixed(1)), before, after, falsePass, unverified, verdicts, last: result.stdout.trim().split("\n").slice(-2), stderr: result.stderr.trim().slice(0, 300), replayExit: replay.exit });
		return result;
	};
	try {
		await lab.inventory([{ name: "r1", chr: r1, auth: "key" }, { name: "r2", chr: r2, auth: "key" }]);
		await configure(r1, 1);
		await configure(r2, 2);
		await until("OSPF and its route", async () => (await full()) === 1 && (await truth())["loopback goes via r2"] === true);
		record("setup", { version });
		await run("baseline");

		await r1.link("ether2", "down");
		await until("the link to drop", async () => (await full()) === 0);
		await run("link down");
		await r1.link("ether2", "up");
		await run("link back, waiting", FILE, ["--until-pass", "60", "--interval", "1", "--consecutive", "3"]);

		await r2.fault("ether2", { drop: "egress" });
		await Bun.sleep(1000);
		await run("one-way loss, at once");
		await until("OSPF to notice", async () => (await full()) === 0);
		await run("one-way loss, after the dead interval");
		await r2.fault("ether2", null);
		await until("OSPF", async () => (await full()) === 1);

		await r1.exec("/ip/firewall/filter/disable [find comment=\"drop the rest\"]");
		await run("drop rule disabled", FILE);
		await r1.exec("/ip/firewall/filter/enable [find comment=\"drop the rest\"]");
		await r1.exec("/ip/firewall/filter/set [find comment=\"drop the rest\"] action=accept");
		await run("drop rule accepts", FILE);
		await r1.exec("/ip/firewall/filter/remove [find comment=\"drop the rest\"]");
		await run("drop rule removed", FILE);

		// Checks a newcomer would write, and what they say about nothing.
		const nothing: Item[] = [
			{ name: "no BFD session is down (no BFD at all)", device: "r1", check: "property_count", params: { menu: "/routing/bfd/session", where: { state: "down" } }, expected: 0 },
			{ name: "no forward rules (none exist)", device: "r1", check: "property_count", params: { menu: "/ip/firewall/filter", where: { chain: "forward" } }, expected: 0 },
			{ name: "no such interface", device: "r1", check: "interface_up", params: { interface: "ether9" }, expected: true },
			{ name: "no such menu", device: "r1", check: "property_count", params: { menu: "/no/such/menu", where: { a: "b" } }, expected: 0 },
			{ name: "identity (a menu without rows)", device: "r1", check: "property", params: { menu: "/system/identity", where: { name: r1.name }, name: "name" }, expected: r1.name },
		];
		await run("questions about nothing", nothing);
		// One by one, because one of them can end the whole run.
		for (const item of nothing) await run(`alone: ${item.name}`, [item]);

		// A device that cannot be read must give `error`.
		await r2.pause();
		await run("r2 paused");
		await r2.continue();
		await until("OSPF", async () => (await full()) === 1);
		// The router ends the sessions of a user it disables, this REST call's too.
		await r2.exec("/user/disable quickchr").catch((e: unknown) => { if (!String(e).includes("Session closed")) throw e; });
		await run("r2 refuses the login", FILE.slice(-1));
		await r2.stop();
		await run("r2 off", FILE);
	} finally {
		await lab.close();
	}
});
