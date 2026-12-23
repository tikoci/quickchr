#!/usr/bin/env bun
/**
 * What an upgrade to 7.26rc4 does to a bridge's mlag-lacp-fallback (#432).
 *
 * 7.26rc4 changes the default from yes to no. EdPa (274744 #114): bridges made in an earlier
 * build "remain unchanged, but the export now shows the previous default value yes". One CHR
 * gets three bridges on the older build (left at the default, set to yes, set to no), is
 * upgraded in place with /system/package/update, and gets a fourth, new one.
 *
 * Run:  bun run test/lab/mlag-stp/fallback-upgrade.ts [--from 7.26rc2] [--to 7.26rc4] [--channel testing] [--json <file>]
 */
import { writeFileSync } from "node:fs";
import { QuickCHR, type ChrInstance } from "../../../src/index.ts";
import { check, exampleMachineName, runExample } from "../../../examples/lib.ts";

const argv = process.argv.slice(2);
const opt = (name: string) => { const i = argv.indexOf(`--${name}`); return i < 0 ? undefined : argv[i + 1]; };
const from = opt("from") ?? "7.26rc2";
const to = opt("to") ?? "7.26rc4";
const channel = opt("channel") ?? "testing";
type Row = Record<string, string>;

async function read(chr: ChrInstance) {
	const routeros = ((await chr.rest("/system/resource")) as Row).version;
	const bridges = Object.fromEntries((await chr.rest("/interface/bridge") as Row[]).map(b => [b.name, b["mlag-lacp-fallback"]]));
	const lines = (await chr.exec("/interface/bridge/export")).output.split("\n").map(l => l.trim()).filter(l => l.startsWith("add "));
	console.log(`${routeros}\n  read back: ${JSON.stringify(bridges)}\n${lines.map(l => `  export: ${l}`).join("\n")}`);
	return { routeros, bridges, export: lines };
}

await runExample(async track => {
	const chr = track(await QuickCHR.start({ name: exampleMachineName("fbup"), version: from, mem: 256, secureLogin: true }));
	await chr.exec("/interface/bridge/add name=old-default; /interface/bridge/add name=old-yes mlag-lacp-fallback=yes; /interface/bridge/add name=old-no mlag-lacp-fallback=no");
	const before = await read(chr);
	await chr.exec(`/system/package/update/set channel=${channel}`);
	await chr.exec("/system/package/update/check-for-updates once", { timeout: 30_000 });
	await chr.exec(":execute {/system/package/update/install}");
	const deadline = Date.now() + 150_000;
	let now = before.routeros;
	while (now === before.routeros && Date.now() < deadline) {
		await Bun.sleep(1000);
		now = await Promise.race([chr.rest("/system/resource").then(r => (r as Row).version, () => before.routeros), Bun.sleep(3000).then(() => before.routeros)]);
	}
	check(now?.split(" ")[0] === to, `expected ${to} after the upgrade, got ${now}; the ${channel} channel may have moved on`);
	await chr.exec("/interface/bridge/add name=new-default");
	const after = await read(chr);
	const json = opt("json");
	if (json) writeFileSync(json, `${JSON.stringify({ before, after }, null, "\t")}\n`);
});
