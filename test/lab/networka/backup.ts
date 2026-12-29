#!/usr/bin/env bun
/**
 * backup — do the files of `nw backup config` arrive, and does a router come back from them?
 *
 *   bun run test/lab/networka/backup.ts [--version 7.25.3] [--out file.jsonl]
 *
 * Router `one` gets a small configuration and is backed up, loses that configuration, and gets it
 * back from the binary backup through `nw upload` and the documented load. `two`, another router of
 * the same release, takes the same file, which Networka's guide advises against. `three` takes the
 * export, with /import.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ChrInstance } from "../../../src/index.ts";
import { argument, events, Lab, reason, recorder, withRouters } from "./nw.ts";

const record = recorder();
const version = argument("version", "7.25.3");
const files = async (chr: ChrInstance) => ((await chr.rest("/file")) as { name: string; size?: string }[]).map(f => f.name).filter(n => !["skins", "flash"].includes(n));

const PPP = crypto.randomUUID();
const CONFIG = [
	"/system/identity/set name=backed-up",
	"/interface/bridge/add name=lan comment=\"made by the lab\"",
	"/ip/address/add address=192.0.2.1/24 interface=lan",
	"/ip/firewall/address-list/add list=lab address=198.51.100.7",
	`/ppp/secret/add name=tunnel password=${PPP}`,
	"/system/script/add name=hello source=\":put hello\"",
];
const state = async (chr: ChrInstance) => ({
	identity: ((await chr.rest("/system/identity")) as { name: string }).name,
	bridge: ((await chr.rest("/interface/bridge")) as { name: string; comment?: string }[]).map(b => `${b.name}: ${b.comment}`),
	address: ((await chr.rest("/ip/address")) as { address: string; dynamic?: string }[]).filter(a => a.dynamic !== "true").map(a => a.address),
	list: ((await chr.rest("/ip/firewall/address-list")) as { address: string }[]).map(a => a.address),
	secret: ((await chr.rest("/ppp/secret")) as { name: string; password?: string }[]).map(s => ({ name: s.name, passwordKept: s.password === PPP })),
	scripts: ((await chr.rest("/system/script")) as { name: string }[]).map(s => s.name),
});

await withRouters([{ role: "one", version }, { role: "two", version }, { role: "three", version }], async ([one, two, three]) => {
	if (!one || !two || !three) throw new Error("three routers expected");
	const lab = await Lab.open();
	try {
		lab.secret(PPP);
		await lab.inventory([{ name: "r1", chr: one, auth: "key" }, { name: "r2", chr: two, auth: "key" }, { name: "r3", chr: three, auth: "key" }]);
		for (const line of CONFIG) await one.exec(line);
		record("before", { version, state: await state(one), files: await files(one) });

		const saved = () => readdirSync(join(lab.dir, "backups")).sort().map(d => join(lab.dir, "backups", d));
		const show = (dir: string) => readdirSync(dir).map(f => ({ file: f, bytes: statSync(join(dir, f)).size, mode: (statSync(join(dir, f)).mode & 0o777).toString(8) }));
		const kept = await lab.nw(["backup", "config", "r1"]);
		record("backup", { options: "(none)", exit: kept.exit, seconds: Number(kept.seconds.toFixed(1)), stdout: kept.stdout.trim().split("\n"), stderr: kept.stderr.trim(), files: show(saved().at(-1) ?? ""), onRouter: await files(one) });
		const first = saved().at(-1) ?? "";
		const rsc = readFileSync(join(first, "nw-export.rsc"), "utf8");
		record("export", { secretInExport: rsc.includes(PPP), hasBridge: rsc.includes("made by the lab"), head: rsc.split("\n").slice(0, 4), backupMagic: readFileSync(join(first, "nw-backup.backup")).subarray(0, 4).toString("hex"), secretInBackup: readFileSync(join(first, "nw-backup.backup")).includes(PPP) });

		const cleaned = await lab.nw(["backup", "config", "r1", "--delete-remote"]);
		record("backup", { options: "--delete-remote", exit: cleaned.exit, files: show(saved().at(-1) ?? ""), onRouter: await files(one) });

		// A user who may only read: what does a backup without a backup look like?
		const password = lab.secret(crypto.randomUUID());
		await one.exec(`/user/add name=reader group=read password="${password}"`);
		const reader = await Lab.open();
		try {
			await reader.inventory([{ name: "r1", chr: one, auth: "password", user: "reader", password }]);
			const refused = await reader.nw(["backup", "config", "r1"]);
			record("backup", { options: "read-only user", exit: refused.exit, text: reason(refused), stdout: refused.stdout.trim().split("\n").slice(-6) });
		} finally {
			await reader.close();
		}

		// `load` asks for a password and a confirmation. Plain first, then a way that needs neither.
		const restore = async (device: string) => {
			const upload = await lab.nw(["upload", device, join(first, "nw-backup.backup")]);
			record("upload", { device, exit: upload.exit, last: upload.stdout.trim().split("\n").at(-1) });
			for (const [how, command] of [["plain", "/system/backup/load name=nw-backup"], [":execute, empty password", `:execute script="/system/backup/load name=nw-backup password=\\"\\""`]] as const) {
				const load = await lab.nw(["run", device, command, "-o", "json"]);
				record("load", { device, how, exit: load.exit, seconds: Number(load.seconds.toFixed(1)), reply: events(load).list[0]?.error ?? events(load).list[0]?.output });
			}
			await Bun.sleep(5000);
		};

		// Restore 1: the original router, after it lost everything the lab had made.
		for (const line of ["/system/identity/set name=damaged", "/ip/address/remove [find interface=lan]", "/interface/bridge/remove lan", "/ip/firewall/address-list/remove [find]", "/ppp/secret/remove [find]", "/system/script/remove [find]"]) await one.exec(line);
		record("damaged", { state: await state(one) });
		await restore("r1");
		record("restored", { device: "r1", back: await one.waitFor(async () => (await state(one)).identity === "backed-up", 90_000), state: await state(one) });

		// The same file on another router. Its network may be gone, so ask over the guest agent.
		await restore("r2");
		await Bun.sleep(40_000);
		const http = await fetch(`http://127.0.0.1:${two.ports.http}/`, { signal: AbortSignal.timeout(5000) }).then(r => r.status, () => "no answer");
		record("restored", { device: "r2", http, inside: (await two.exec(":put [/system/identity/get name]; :foreach i in=[/interface/ethernet/find] do={ :put ([/interface/ethernet/get $i default-name] . \" is now \" . [/interface/ethernet/get $i name]) }; /ip/dhcp-client/print", { via: "qga" })).output.trim().split("\n") });

		// Restore 2: the export, imported on a fresh router that already has quickchr's login.
		await lab.nw(["upload", "r3", join(first, "nw-export.rsc")]);
		const imported = await lab.nw(["run", "r3", "/import file-name=nw-export.rsc", "-o", "json"]);
		record("import", { exit: imported.exit, reply: events(imported).list[0]?.error ?? events(imported).list[0]?.output, state: await state(three) });
	} finally {
		await lab.close();
	}
});
