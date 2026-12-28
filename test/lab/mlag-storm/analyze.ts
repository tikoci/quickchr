#!/usr/bin/env bun
/**
 * Tables from the mlag-storm lab's run records (#466): one row per run, then one per cell.
 *
 *   bun run test/lab/mlag-storm/analyze.ts <runs dir | set.jsonl> [--remeasure] [--pack <set.jsonl>]
 *
 * Reads every run.json below the directory, or a packed set: one record per line, each with its
 * run's name as `id`. --pack writes one. --remeasure reads the numbers from the pcaps next to each
 * run.json again (and rewrites it), after a change to sync.ts.
 *
 * - "overlapping moves": one switch sent the MAC's opposite move before the peer had acknowledged its last (sync.ts, overlap).
 *   Every storm had one; a few runs had one and no storm.
 * - "stormed": more than STORM sync frames in some 10 s after the burst's last frame.
 * - "at 60 s": the 10 s that start 60 s after the burst's last frame, and "at end" the watch's last 10 s.
 * - "still at end": the lab went on to try something on the storm; if not, it "ended by itself". The last 10 s alone can't
 *   tell: they may hold the frames of a storm that ended in them.
 * - "both ids": of the frames with a complete update for the burst's MAC, those with it on two mlag-ids.
 * - "Clearing": the cell table counts only what was tried on a storm that still ran, and leaves out an attempt marked "unclear".
 * - "CPU": the highest reading of switch1 / switch2 from the burst to the end of the watch, %; "–" when it never answered.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { measure, readCaptures, STORM, type Loss, type Marks, type Result } from "./sync.ts";

interface Run {
	version: string; control: boolean; ending: string; stp: string; burstSeconds: number; host: string; fallback: string; marks: Marks;
	health: { at: number; role: string; cpu: number | null; mlag: string | null }[]; warnings: { role: string; line: string }[];
	result?: Result; outcome: string; error: string;
}
const [source, ...options] = process.argv.slice(2);
if (!source) throw new Error("usage: analyze.ts <runs dir | set.jsonl> [--remeasure] [--pack <set.jsonl>]");
const pack = options.includes("--pack") ? options[options.indexOf("--pack") + 1] : undefined;
if (options.includes("--pack") && !pack) throw new Error("--pack needs a file");

function readDir(dir: string): { id: string; run: Run }[] {
	return readdirSync(dir, { recursive: true }).map(String).filter(f => basename(f) === "run.json").map(f => {
		const path = join(dir, f);
		const run = JSON.parse(readFileSync(path, "utf8")) as Run;
		if (options.includes("--remeasure") && run.outcome === "complete" && existsSync(join(dirname(path), "pcap"))) {
			run.result = measure(readCaptures(join(dirname(path), "pcap")), run.marks, run.control);
			writeFileSync(path, `${JSON.stringify(run, null, "\t")}\n`);
		}
		return { id: basename(dirname(path)), run };
	});
}
const readSet = (file: string) => readFileSync(file, "utf8").trim().split("\n").map(line => { const { id, ...run } = JSON.parse(line) as Run & { id: string }; return { id, run }; });
const runs = (source.endsWith(".jsonl") ? readSet(source) : readDir(source)).sort((a, b) => a.id < b.id ? -1 : 1);
if (pack) writeFileSync(pack, runs.map(({ id, run }) => `${JSON.stringify({ id, ...run })}\n`).join(""));

/** As the bridge read back; 7.24.8 has no such setting. */
const FALLBACK: Record<string, string> = { true: "yes", false: "no" };
/** Whether a switch gave some host another LACP system ID after the burst began: when, s. */
const idChanges = (r: Result) => r.systemIds && (["switch1", "switch2"] as const).flatMap(role => [...new Set((r.systemIds?.[role] ?? []).filter(c => c.atS > 0).map(c => c.atS))].map(at => `${role} ${at}`));
const lost = (l: Loss) => `${l.lost}/${l.sent}`;
/** Heartbeat timeouts from the burst to the watch's end. A CHR's clock is its host's, in UTC. */
const heartbeats = (run: Run) => run.warnings.filter(w => {
	const at = Date.parse(`${w.line.slice(0, 19).replace(" ", "T")}Z`);
	return /heartbeat/i.test(w.line) && at >= run.marks.burst - 1000 && at <= run.marks.watchEnd;
}).length;
function cpu(run: Run, role: string): number | "–" {
	const read = run.health.flatMap(h => h.role === role && h.cpu !== null && h.at >= run.marks.burst && h.at <= run.marks.watchEnd ? [h.cpu] : []);
	return read.length ? Math.max(...read) : "–";
}
/** Whether the storm outlived the watch. */
const outlived = (result: Result) => result.attempts.some(a => a.onStorm);
/** Not cleared by its 10 s reading, but the storm was over by the next attempt: neither a yes nor a no. */
function unclear(result: Result, attempt: Result["attempts"][number]): boolean {
	return !attempt.cleared && result.attempts[result.attempts.indexOf(attempt) + 1]?.onStorm === false;
}
const cells = new Map<string, { id: string; run: Run; result: Result }[]>();
console.log("| Run | Burst frames (s1+s2), s | Closest to a host1 frame, ms | Before | Each 10 s from the burst | At 60 s | At end | First overlapping moves | Both ids / frames with the MAC | host1's last ping, s | Lost: host1 during, after the burst | Lost: host2 | CPU, % | Heartbeat timeouts | Peer session reset at, s | Last frame with both ids, s | LACP system ID changed at, s | Longest gap from the burst, s: host1, host2 | Clearing |");
console.log(`|${" --- |".repeat(19)}`);
for (const { id, run } of runs) {
	const r = run.result;
	if (!r) { console.log(`| ${id} | ${run.outcome}: ${run.error} |${" |".repeat(17)}`); continue; }
	const key = [run.version, FALLBACK[run.fallback] ?? "–", run.stp, run.control ? "control" : `duplicate, then ${run.ending === "use" ? "in use" : "silent"}`, `${run.burstSeconds} s`].join(" | ");
	cells.set(key, [...cells.get(key) ?? [], { id, run, result: r }]);
	console.log(`| ${[id, `${r.burst.switch1}+${r.burst.switch2}, ${r.burst.seconds}`, r.interleaved.closestMs ?? "–", r.before, r.after.join(" "), r.at60, r.atEnd,
		r.overlap ? `${r.overlap.atS} s, ${r.overlap.sameFrame ? "one frame" : `two frames ${r.overlap.gapMs} ms apart`}` : "none",
		`${r.frames.bothIds}/${r.frames.withMac}`, r.host1LastS ?? "–", `${lost(r.pings.host1.during)}, ${lost(r.pings.host1.after)}`,
		`${lost(r.pings.host2.during)}, ${lost(r.pings.host2.after)}`, `${cpu(run, "switch1")} / ${cpu(run, "switch2")}`, heartbeats(run), r.sessionResets.join(", ") || "–", r.lastBothS ?? "–",
		idChanges(r)?.join(", ") || (r.systemIds ? "no" : "–"), r.longestGapMs ? `${(r.longestGapMs.host1 / 1000).toFixed(1)}, ${(r.longestGapMs.host2 / 1000).toFixed(1)}` : "–",
		r.attempts.map(a => `${a.name}: ${!a.onStorm ? "the storm had already ended" : unclear(r, a) ? "unclear" : a.cleared ? "**cleared**" : "no"} (${a.lastRate}${a.sessionReset ? ", session reset" : ""})`).join("; ") || "–"].join(" | ")} |`);
}
console.log("\n| Build | Fallback | STP | Case | Burst | Overlapping moves | Stormed | Still at 60 s | Still at end | Most in 10 s | Runs where host1 lost pings after the burst | Ended by itself, of them with a session reset | Runs with a heartbeat timeout | Bounce of host1's bond cleared it | Then of host2's | Then a reboot | LACP system ID changed | Runs where host2 lost pings from the burst on |");
console.log(`|${" --- |".repeat(18)}`);
for (const [key, list] of [...cells].sort(([a], [b]) => a.localeCompare(b))) {
	const n = (test: (x: { run: Run; result: Result }) => boolean) => `${list.filter(test).length}/${list.length}`;
	const cleared = (what: RegExp) => { const tried = list.flatMap(x => x.result.attempts.filter(a => what.test(a.name) && a.onStorm && !unclear(x.result, a))); return tried.length ? `${tried.filter(a => a.cleared).length}/${tried.length}` : "–"; };
	const ended = (results: Result[]) => { const over = results.filter(r => r.stormed && !outlived(r)); return over.length ? `${over.length}, ${over.filter(r => r.sessionResets.length > 0).length}` : "–"; };
	const most = list.map(x => Math.max(...x.result.after));
	const withIds = list.flatMap(x => { const ids = idChanges(x.result); return ids ? [ids] : []; });
	console.log(`| ${[key, n(x => x.result.overlap !== null), n(x => x.result.stormed), n(x => x.result.at60 > STORM), n(x => outlived(x.result)), `${Math.min(...most)}–${Math.max(...most)}`,
		n(x => x.result.pings.host1.after.lost > 0), ended(list.map(x => x.result)), n(x => heartbeats(x.run) > 0), cleared(/host1's/), cleared(/host2's/), cleared(/reboot/),
		withIds.length ? `${withIds.filter(ids => ids.length > 0).length}/${withIds.length}` : "–", n(x => x.result.pings.host2.during.lost + x.result.pings.host2.after.lost > 0)].join(" | ")} |`);
}
console.log(`\n${runs.length} runs, ${runs.filter(r => r.run.result).length} measured.`);
