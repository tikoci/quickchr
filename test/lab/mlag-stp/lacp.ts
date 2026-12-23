#!/usr/bin/env bun
/**
 * What the LACPDUs and BPDUs on the access switch's two uplink cables said during one step
 * (#432): which system ID each end used, when it had Sync, Collecting and Distributing set, and
 * when the pair sent BPDUs. lacp-primary-carrier.txt is its output for the 7.26rc4
 * primary-carrier steps with the pair as root.
 *
 *   bun run test/lab/mlag-stp/lacp.ts <step> <run dir>...   # each with run.json and pcap/, as stp.ts leaves it
 *
 * Times are s from the reboot request. acs1 goes to switch1 (the primary), acs2 to switch2. An
 * LACPDU is printed when it differs from the sender's last one, or comes after 1.6 s without any.
 */
import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { readPcap } from "./wire.ts";

interface Run { ids: Record<string, string>; clock: { offsetMs: number }; steps: { name: string; startedAt: string; seconds: number }[] }
const [stepName, ...dirs] = process.argv.slice(2);
if (!stepName || dirs.length === 0) throw new Error("usage: lacp.ts <step> <run dir>...");
const mac = (data: Buffer, at: number) => [...data.subarray(at, at + 6)].map(b => b.toString(16).padStart(2, "0")).join(":");
const state = (bits: number) => [[0x08, "sync"], [0x10, "coll"], [0x20, "dist"], [0x40, "defaulted"], [0x80, "expired"]]
	.filter(([bit]) => bits & (bit as number)).map(([, name]) => name).join("+") || "none";

for (const dir of dirs) {
	const run = JSON.parse(readFileSync(join(dir, "run.json"), "utf8")) as Run;
	const step = run.steps.find(s => s.name === stepName);
	if (!step) throw new Error(`${dir}: no step ${stepName}`);
	const started = Date.parse(step.startedAt);
	const access = run.ids.access?.split(".")[1]?.toLowerCase();
	const name = (id: string) => id === access ? "access" : id === run.ids.switch1?.split(".")[1]?.toLowerCase() ? "pair" : id;
	console.log(`## ${basename(dir)}, ${stepName}. Bridge IDs: pair ${run.ids.switch1}, access ${run.ids.access}`);
	const bpdus: { at: number; text: string }[] = [];
	for (const [cable, ether] of [["acs1", "ether2"], ["acs2", "ether3"]] as const) {
		const file = readdirSync(join(dir, "pcap")).find(f => f.includes(`-access-${ether}-`));
		if (!file) throw new Error(`${dir}: no capture of ${ether}`);
		const last = new Map<string, { at: number; said: string }>();
		for (const { at: ms, data } of readPcap(readFileSync(join(dir, "pcap", file)), run.clock.offsetMs)) {
			const at = (ms - started) / 1000;
			if (at < -4 || at > step.seconds) continue;
			if (data.length >= 60 && data.readUInt16BE(12) === 0x8809 && data[14] === 1) {
				const said = `${mac(data, 20)} ${state(data[32] ?? 0)}, lists ${mac(data, 40)} ${state(data[52] ?? 0)}`;
				const before = last.get(mac(data, 6));
				const quiet = before ? at - before.at : 0;
				if (before?.said !== said || quiet > 1.6) console.log(`${cable} ${at.toFixed(2).padStart(6)}  from ${mac(data, 6)}: ${said}${quiet > 1.6 ? ` (${quiet.toFixed(1)} s after its last)` : ""}`);
				last.set(mac(data, 6), { at, said });
			} else if (data.length >= 52 && data.readUInt16BE(12) <= 1500 && data[14] === 0x42 && data[15] === 0x42 && name(mac(data, 36)) !== "access") {
				bpdus.push({ at, text: `${at.toFixed(2)}@${cable}${name(mac(data, 24)) === "pair" ? "" : ` (root ${name(mac(data, 24))})`}` });
			}
		}
	}
	console.log(`BPDUs from the pair: ${bpdus.sort((a, b) => a.at - b.at).map(b => b.text).join(", ")}\n`);
}
