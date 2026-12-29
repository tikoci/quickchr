#!/usr/bin/env bun
/**
 * intent — do `nw intent` checks notice a network that quickchr broke on purpose?
 *
 *   bun run test/lab/networka/intent.ts [--version 7.25.3] [--out file.jsonl]
 *
 *   r1 ether2 ── 198.51.100.0/30, OSPF ── ether2 r2 (lo-lab 203.0.113.2/32)
 *
 * ether1 of both is the management NIC, so SSH survives every fault. Each phase changes one
 * thing, reads the truth over REST, and runs the same intent file. Then an unreadable device, in
 * four ways, has to give `error`, never `pass`.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { removeNamedSocket, type ChrInstance } from "../../../src/index.ts";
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

try {
	await withRouters([{ role: "intent1", version, networks }, { role: "intent2", version, networks }], async ([r1, r2]) => {
		if (!r1 || !r2) throw new Error("two routers expected");
		const lab = await Lab.open();
		const full = async () => ((await r1.rest("/routing/ospf/neighbor")) as { state?: string }[]).filter(n => n.state === "Full").length;
		const until = async (what: string, test: () => Promise<boolean>) => {
			if (!(await r1.waitFor(test, 60_000))) throw new Error(`timed out waiting for ${what}`);
		};
		const truth = async () => ({
			running: ((await r1.rest("/interface/ether2")) as { running: string }).running,
			full: await full(),
			ping: (((await r1.exec("/ping 198.51.100.2 count=2 interval=200ms")).output.match(/received=(\d)/))?.[1] ?? "?"),
			route: ((await r1.rest("/ip/route")) as { "dst-address": string; "immediate-gw"?: string; active?: string }[]).filter(r => r["dst-address"] === "203.0.113.2/32" && r.active === "true").map(r => r["immediate-gw"]),
		});
		const run = async (phase: string, items: Item[] = FILE, args: string[] = [], real?: unknown) => {
			const file = join(lab.dir, "intent.yaml");
			writeFileSync(file, JSON.stringify(items)); // YAML is a superset of JSON
			const save = join(lab.dir, `saved-${phase.replaceAll(/\W+/g, "-")}`);
			const result = await lab.nw(["intent", "run", file, "--save", save, ...args]);
			const saved = Bun.file(join(save, "results.json"));
			const verdicts = (await saved.exists()) ? ((await saved.json()) as { items: { name: string; verdict: string; observed: unknown; reason?: string | null }[] }).items.map(r => [r.name, r.verdict, r.reason || r.observed]) : undefined;
			const replay = await lab.spawn([join(lab.dir, "venv/bin/nw"), "intent", "replay", save]);
			record("phase", { phase, exit: result.exit, seconds: Number(result.seconds.toFixed(1)), truth: real, verdicts, last: result.stdout.trim().split("\n").slice(-2), stderr: result.stderr.trim().slice(0, 300), replayExit: replay.exit });
			return result;
		};
		try {
			await lab.inventory([{ name: "r1", chr: r1, auth: "key" }, { name: "r2", chr: r2, auth: "key" }]);
			await configure(r1, 1);
			await configure(r2, 2);
			await until("OSPF", async () => (await full()) === 1);
			record("setup", { version });
			await run("baseline", FILE, [], await truth());

			await r1.link("ether2", "down");
			await until("the link to drop", async () => (await full()) === 0);
			await run("link down", FILE, [], await truth());
			await r1.link("ether2", "up");
			await run("link back, waiting", FILE, ["--until-pass", "60", "--interval", "1", "--consecutive", "3"]);
			record("truth", { after: "waiting", ...(await truth()) });

			await r2.fault("ether2", { drop: "egress" });
			await Bun.sleep(1000);
			await run("one-way loss, at once", FILE, [], await truth());
			await until("OSPF to notice", async () => (await full()) === 0);
			await run("one-way loss, after the dead interval", FILE, [], await truth());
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
} finally {
	removeNamedSocket(cable);
}
