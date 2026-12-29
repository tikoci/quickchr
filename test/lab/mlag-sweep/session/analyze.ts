#!/usr/bin/env bun
// cspell:ignore SCD
/**
 * Tables from the session lab's run records.
 *
 *   bun run test/lab/mlag-sweep/session/analyze.ts <runs dir>
 *
 * Reads every mlag.json below the directory: one row per step, then one per step kind, build and
 * setting, then every step by how long the pair had no session. Times are s from the reboot request (the reset, for `reset`).
 *
 * - "no session": the peer link up at both ends with switch-a2's port open, until the pair's TCP
 *   handshake on it ended (measure.ts, noSessionMs).
 * - "survivor left connected": switch-a1 read something other than `connected`, 250 ms readings.
 * - "rejoin loop": looped frames from switch-a2's ports opening until 3 s after the new session.
 *   Frames within 1.5 s of the request, at the goodbye, are counted apart ("at the goodbye").
 * - "rejoin": switch-a2's first LACPDU to host1 after the reboot to its first with Collecting and Distributing.
 * - "through switch-a2": the host1-host2 streams that crossed it, either way, before the request. The time
 *   without a reply is split where the ports are open and the cables back ("no session" starts there too).
 * - "loop's end to Sync": from the last frame of the first burst back at the sender to switch-a2's first LACPDU with Synchronization.
 */
import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Loop, Record_, Result, Step } from "./measure.ts";

const [dir] = process.argv.slice(2);
if (!dir) throw new Error("usage: analyze.ts <runs dir>");
const runs = readdirSync(dir, { recursive: true }).map(String).filter(f => basename(f) === "mlag.json")
	.map(f => ({ id: dirname(f), run: JSON.parse(readFileSync(join(dir, f), "utf8")) as Record_ })).sort((a, b) => a.id < b.id ? -1 : 1);
const sec = (ms: number) => (ms / 1000).toFixed(1);
const range = (v: number[], show = (n: number) => String(n)) => v.length === 0 ? "–" : Math.min(...v) === Math.max(...v) ? show(v[0] as number) : `${show(Math.min(...v))}–${show(Math.max(...v))}`;
const total = (loops: Loop[]) => loops.reduce((n, l) => n + l.frames, 0);
/** switch-a2's first LACPDU after the reboot, its first with Sync, and its first with Collecting and Distributing. */
function rejoinOf(r: Result) {
	const said = r.lacp.switchA2.filter(l => l.ms > 0);
	const first = said.findIndex(l => l.state === "---");
	if (first < 0) return null;
	const at = (test: (state: string) => boolean) => said.slice(first).find(l => test(l.state))?.ms ?? null;
	return { first: said[first]?.ms as number, sync: at(state => state.startsWith("S")), inUse: at(state => state === "SCD") };
}
const kindOf = (loops: Loop[], kind: Loop["kind"]) => loops.filter(l => l.kind === kind);

const cells = new Map<string, { step: Step; at: Loop[]; rejoin: Loop[]; other: Loop[] }[]>();
console.log("| Run | Step | Survivor's mlag-state | Peer link back | Session opened | No session, s | Back at sender | Twice at a host | Settled |");
console.log(`|${" --- |".repeat(9)}`);
for (const { id, run } of runs) for (const step of run.steps) {
	const r = step.result;
	if (!r) { console.log(`| ${id} | ${step.kind} | ${run.outcome}: ${run.error ?? ""} |${" |".repeat(6)}`); continue; }
	const [up, opened] = r.noSessionMs ?? [null, null];
	const at = r.loops.filter(l => l.from < 1500);
	const rejoin = r.loops.filter(l => l.from >= 1500 && up !== null && l.from >= up - 100 && (opened === null || l.from <= opened + 3000));
	const other = r.loops.filter(l => !at.includes(l) && !rejoin.includes(l));
	const setting = `${run.options.version} | ${run.options.lacpFallback ? "yes" : "no"}${run.options.lacpStrict ? ", lacp-strict" : ""}`;
	cells.set(`${step.kind} | ${setting}`, [...cells.get(`${step.kind} | ${setting}`) ?? [], { step, at, rejoin, other }]);
	const text = (kind: Loop["kind"]) => kindOf(r.loops, kind).map(l => `${l.frames} at ${sec(l.from)}–${sec(l.to)}`).join("; ") || "0";
	console.log(`| ${id} | ${step.kind} | ${(step.mlag["switch-a1"] ?? []).map(c => `${sec(c.at)} ${c.value}`).join(" → ")} | ${up === null ? "?" : sec(up)} | ${r.sessionOpenMs.map(sec).join(", ") || "no"} | ${up === null || opened === null ? "?" : sec(opened - up)} | ${text("back at sender")} | ${text("twice at a host")} | ${step.settled ? "yes" : "**no**"} |`);
}
console.log("\n| Step | Build | Fallback | Steps | Survivor left connected | No session, s | Rejoin, s | Steps that looped at the rejoin | Rejoin loop: back at sender, frames | First burst, s | Loop's end to Sync, s | Twice at a host, frames | At the goodbye, frames | At other times |");
console.log(`|${" --- |".repeat(14)}`);
for (const [key, list] of [...cells].sort(([a], [b]) => a.localeCompare(b))) {
	const own = list.map(x => kindOf(x.rejoin, "back at sender"));
	console.log(`| ${[key, list.length,
		`${list.filter(x => (x.step.mlag["switch-a1"] ?? []).some(c => c.at > 0 && c.value !== "connected")).length}/${list.length}`,
		range(list.flatMap(x => x.step.result?.noSessionMs?.[1] ? [Math.max(0, x.step.result.noSessionMs[1] - x.step.result.noSessionMs[0])] : []), sec),
		range(list.flatMap(x => { const j = x.step.result && rejoinOf(x.step.result); return j && j.inUse !== null ? [j.inUse - j.first] : []; }), sec),
		`${list.filter(x => x.rejoin.length > 0).length}/${list.length}`, range(own.map(total)),
		range(own.flatMap(l => l[0] && l[0].frames > 5 ? [l[0].to - l[0].from] : []), sec),
		range(list.flatMap(x => { const j = x.step.result && rejoinOf(x.step.result), burst = kindOf(x.rejoin, "back at sender")[0]; return burst && burst.frames > 5 && j && j.sync !== null ? [j.sync - burst.to] : []; }), sec),
		range(list.map(x => total(kindOf(x.rejoin, "twice at a host")))), range(list.map(x => total(x.at))), range(list.map(x => total(x.other)))].join(" | ")} |`);
}
console.log("\n| No session, s | Build | lacp-strict | Steps | Shortest and longest, s | Back at sender, frames | Twice at a host, frames | First burst back at the sender, s after the ports opened | Rejoin, s |");
console.log(`|${" --- |".repeat(9)}`);
const all = [...cells].flatMap(([key, list]) => list.map(x => ({ ...x, build: key.split(" | ")[1] as string, strict: key.includes("strict"), r: x.step.result as Result })));
for (const [name, low, high] of [["up to 1.5", -Infinity, 1500], ["over 1.5", 1500, Infinity]] as const) {
	for (const setting of [...new Set(all.map(x => `${x.build} | ${x.strict ? "yes" : "no"}`))].sort()) {
		const list = all.filter(x => { const [up, opened] = x.r.noSessionMs ?? [0, null]; return opened !== null && opened - up >= low && opened - up < high && setting === `${x.build} | ${x.strict ? "yes" : "no"}`; });
		if (!list.length) continue;
		const bursts = list.flatMap(x => { const b = kindOf(x.rejoin, "back at sender")[0], up = x.r.noSessionMs?.[0] ?? 0; return b && b.frames > 5 ? [[b.from - up, b.to - up]] : []; });
		console.log(`| ${[name, setting, list.length, range(list.map(x => Math.max(0, (x.r.noSessionMs?.[1] as number) - (x.r.noSessionMs?.[0] as number))), sec), range(list.map(x => total(kindOf(x.rejoin, "back at sender")))), range(list.map(x => total(kindOf(x.rejoin, "twice at a host")))),
			bursts.length ? `${range(bursts.map(b => b[0] as number), sec)} to ${range(bursts.map(b => b[1] as number), sec)}, ${bursts.length} steps` : "–",
			range(list.flatMap(x => { const j = rejoinOf(x.r); return j && j.inUse !== null ? [j.inUse - j.first] : []; }), sec)].join(" | ")} |`);
	}
}
const withStreams = [...cells].map(([key, list]) => [key, list.filter(x => x.step.result?.streams && x.step.result.noSessionMs)] as const).filter(([, list]) => list.length > 0);
if (withStreams.length > 0) {
	console.log("\n| Step | Build | Fallback | Steps | Ports open and cables back, s | Session opened, s | Streams through switch-a2 | Without a reply before the cables were back, s | After, s | Longest gap after, s | Lost after, by message and the cables it was seen on | Streams around it: longest gap, s | Back at sender after the goodbye, frames |");
	console.log(`|${" --- |".repeat(13)}`);
}
for (const [key, list] of withStreams.sort(([a], [b]) => a.localeCompare(b))) {
	const streams = list.flatMap(({ step: s }) => (s.result?.streams ?? []).map(stream => ({ ...stream, up: s.result?.noSessionMs?.[0] as number, end: s.windowMs })));
	const through = streams.filter(s => s.crossesA2);
	const between = (s: typeof through[number], from: number, to: number) => s.gaps.map(g => Math.max(0, Math.min(g.to ?? s.end, to) - Math.max(g.from, from)));
	const lost = new Map<string, number>();
	for (const s of through) for (const l of s.lost) if (l.from >= s.up) lost.set(`${l.what} ${l.seenOn}`, (lost.get(`${l.what} ${l.seenOn}`) ?? 0) + l.pings);
	console.log(`| ${[key, list.length, range(list.map(x => x.step.result?.noSessionMs?.[0] as number), sec), range(list.flatMap(x => x.step.result?.noSessionMs?.[1] ?? []), sec), through.length,
		range(through.map(s => between(s, 0, s.up).reduce((a, b) => a + b, 0)), sec), range(through.map(s => between(s, s.up, Infinity).reduce((a, b) => a + b, 0)), sec), range(through.map(s => Math.max(0, ...between(s, s.up, Infinity))), sec),
		[...lost].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([what, n]) => `${n} ${what}`).join("; ") || "–",
		range(streams.filter(s => !s.crossesA2).map(s => Math.max(0, ...s.gaps.map(g => g.ms))), sec), range(list.map(x => total(kindOf(x.step.result?.loops.filter(l => l.from >= 1500) ?? [], "back at sender"))))].join(" | ")} |`);
}
console.log(`\n${runs.length} runs, ${runs.filter(r => r.run.outcome === "passed").length} passed.`);
