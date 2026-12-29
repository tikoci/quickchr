#!/usr/bin/env bun
/**
 * firmware — one `nw firmware stage` and `apply` between two releases, on a group of two.
 *
 *   bun run test/lab/networka/firmware.ts [--from 7.24.8] [--to 7.25.3] [--runs 1] [--out file.jsonl]
 *
 * Fresh routers on --from, linked to each other and running OSPF. The package is MikroTik's own,
 * checked against its published SHA-256. Then: a plan with a wrong hash, the real stage, an apply,
 * and a second stage and apply where one router loses its cable 45 s into `apply`: after Networka has
 * read the ports, and before the reboot.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ChrInstance } from "../../../src/index.ts";
import { fetchResilient } from "../../../src/lib/net.ts";
import { argument, Lab, recorder, withRouters, type Run } from "./nw.ts";

const record = recorder();
const from = argument("from", "7.24.8");
const to = argument("to", "7.25.3");
const cache = resolve(import.meta.dir, "../../../.scratch/npk");

async function npk(version: string): Promise<{ path: string; sha256: string }> {
	mkdirSync(cache, { recursive: true });
	const name = `routeros-${version}.npk`;
	const path = join(cache, name);
	const base = `https://download.mikrotik.com/routeros/${version}/${name}`;
	if (!existsSync(path)) {
		const response = await fetchResilient(base);
		if (!response.ok) throw new Error(`${base}: ${response.status}`);
		await Bun.write(path, response);
	}
	const sha256 = new Bun.CryptoHasher("sha256").update(readFileSync(path)).digest("hex");
	const published = (await (await fetchResilient(`${base}.sha256`)).text()).trim().split(/\s+/)[0] ?? "";
	record("npk", { name, bytes: readFileSync(path).length, sha256, published: published.slice(0, 64), same: published === sha256 });
	if (published !== sha256) throw new Error(`${path} does not match MikroTik's published SHA-256; delete it and run again`);
	return { path, sha256 };
}

const running = async (chr: ChrInstance) => {
	const r = (await chr.rest("/system/resource")) as { version: string; uptime: string };
	return `${r.version}, up ${r.uptime}`;
};
const text = (run: Run) => ({ exit: run.exit, seconds: Number(run.seconds.toFixed(1)), stdout: run.stdout.trim().split("\n"), stderr: run.stderr.trim().split("\n").slice(-12) });

async function once(run: number, target: { path: string; sha256: string }): Promise<void> {
	const cable = `networka-fw-${process.pid}-${run}`;
	const networks = ["user" as const, { type: "socket" as const, name: cable }];
	await withRouters([{ role: `fw1-${run}`, version: from, networks }, { role: `fw2-${run}`, version: from, networks }], async chrs => {
		const [r1, r2] = chrs;
		if (!r1 || !r2) throw new Error("two routers expected");
		const lab = await Lab.open({ commandTimeout: 60 });
		try {
			await lab.inventory([{ name: "r1", chr: r1, auth: "key" }, { name: "r2", chr: r2, auth: "key" }], { pair: ["r1", "r2"] });
			for (const [n, chr] of [[1, r1], [2, r2]] as const) {
				await chr.exec(`/ip/address/add address=198.51.100.${n}/30 interface=ether2`);
				await chr.exec("/ip/vrf/add name=customer interfaces=none");
			}
			record("before", { run, running: await Promise.all(chrs.map(running)), deviceMode: await r1.rest("/system/device-mode") });
			const plan = (sha256: string) => {
				const packages = { routeros: { path: target.path, sha256 } };
				const file = join(lab.dir, "packages.json");
				writeFileSync(file, JSON.stringify({ release: to, boot_firmware: "keep", devices: { r1: packages, r2: packages } }));
				return file;
			};
			const wrong = await lab.nw(["firmware", "stage", "pair", plan("0".repeat(64)), join(lab.dir, "wrong.json")]);
			record("stage", { run, plan: "wrong SHA-256", ...text(wrong) });
			const stage = await lab.nw(["firmware", "stage", "pair", plan(target.sha256), join(lab.dir, "upgrade.json")], { timeout: 600_000 });
			record("stage", { run, plan: "right", ...text(stage), files: ((await r1.rest("/file")) as { name: string }[]).map(f => f.name).filter(n => n.endsWith(".npk")) });

			const intent = join(lab.dir, "recovery.yaml");
			writeFileSync(intent, JSON.stringify([["r1", "198.51.100.2"], ["r2", "198.51.100.1"]].flatMap(([device, dest]) => [
				{ name: `${device} release`, device, check: "version", expected: to },
				{ name: `${device} neighbor`, device, check: "ping", params: { dest, count: 3, interval_ms: 200 }, expected: { reachable: true } },
			])));
			// On every second run, pull one end of the cable while `apply` prepares the reboot.
			const breakIt = run % 2 === 0;
			let pulled: Promise<void> | undefined;
			if (breakIt) pulled = (async () => { await Bun.sleep(45_000); await r1.link("ether2", "down"); })();
			const apply = await lab.nw(["firmware", "apply", join(lab.dir, "upgrade.json"), "--intent", intent, "--lead", "35", "--max-clock-skew", "5", "--recovery-deadline", "180", "--yes"], { timeout: 900_000 });
			await pulled;
			await Promise.all(chrs.map(c => c.waitForBoot()));
			record("apply", { run, cablePulled: breakIt, ...text(apply), running: await Promise.all(chrs.map(running)) });
			const result = JSON.parse(readFileSync(join(lab.dir, "upgrade.json"), "utf8")) as Record<string, unknown>;
			record("record", { run, keys: Object.keys(result), verdict: result.verdict, applied: result.applied });
			record("after", {
				run,
				addresses: await Promise.all(chrs.map(async c => ((await c.rest("/ip/address")) as { address: string }[]).map(a => a.address))),
				vrf: await Promise.all(chrs.map(async c => ((await c.rest("/ip/vrf")) as { name: string }[]).map(v => v.name))),
				schedulerLeft: await Promise.all(chrs.map(async c => ((await c.rest("/system/scheduler")) as { name: string }[]).map(s => s.name))),
				npkLeft: await Promise.all(chrs.map(async c => ((await c.rest("/file")) as { name: string }[]).map(f => f.name).filter(n => n.endsWith(".npk")))),
			});
			const again = await lab.nw(["firmware", "stage", "pair", plan(target.sha256), join(lab.dir, "again.json")]);
			record("stage", { run, plan: "already installed", ...text(again) });
		} finally {
			await lab.close();
		}
	});
}

const target = await npk(to);
for (let run = 1; run <= Number(argument("runs", "2")); run++) await once(run, target);
